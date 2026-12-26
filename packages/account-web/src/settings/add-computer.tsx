// Add a computer: whose it is, the command that pairs it, the key its terminal must show before this browser approves it,
// and the wait while it installs. The command works for ten minutes. Closing before the computer is approved cancels it.
import { Button, InputCopy } from '@gitspace/ui';
import { credentialAuthorityGrantPayload, encodeMachinePairingToken, type DeviceGrantRecord, type MachinePairingToken } from '@gitspace/protocol';
import { credentialProtocolBase64, type CredentialAuthorityGrant, type SignedCredentialAuthorityGrant } from '@gitspace/protocol/credential-vault';
import { useEffect, useState } from 'react';
import { createDeviceSignedFetch, DeviceRejectedError, loadDevice } from '../device.js';
import type { SettingsMachineView } from '../SettingsPage.js';
import { Callout, ChoiceCards, FlowDialog, FlowError, Hint } from './team-kit.js';

type Pairing = Omit<MachinePairingToken, 'version'>;
interface PairingStatus {
  pairingId: string;
  state: 'created' | 'claimed' | 'approved' | 'enrolled' | 'cancelled';
  expiresAt: number;
  machine: { machineId: string; label: string; signingPublicKey: string; exchangePublicKey: string } | null;
  grant: CredentialAuthorityGrant | null;
  issuerChain: DeviceGrantRecord[];
}
const signedFetch = createDeviceSignedFetch(loadDevice, code => { throw new DeviceRejectedError(code); });
async function requestPairing<T>(action: string, payload: object, signal?: AbortSignal): Promise<T> {
  const device = await loadDevice();
  if (!device) throw new Error('Reconnect this browser to your account before adding a machine.');
  const response = await signedFetch(new URL(`/v1/machine-pairings/${action}`, window.location.origin), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...payload, userId: device.userId }), signal });
  const result: { status: string; value: T; error?: { message?: string } } = await response.json();
  if (!response.ok || result.status !== 'ok') throw new Error(result.error?.message ?? `Pairing request failed (HTTP ${response.status})`);
  return result.value;
}
const STEPS = ['Whose it is', 'Pair it', 'Install'] as const;

/** `teamAllowed`: the viewer may pair a team machine (Owners and Admins); everyone may pair their own. `mine`: it opens
 * on the viewer's own, else on the team's where allowed. `onAdded`: Done, once the computer is approved. */
export function AddComputer({ machines, teamAllowed, mine, onAdded, onClose }: { machines: readonly SettingsMachineView[]; teamAllowed: boolean; mine: boolean; onAdded(machineId: string, whose: 'team' | 'mine'): void; onClose(): void }) {
  const [whose, setWhose] = useState<'team' | 'mine'>(teamAllowed && !mine ? 'team' : 'mine');
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [status, setStatus] = useState<PairingStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (!pairing || status?.state === 'enrolled' || status?.state === 'cancelled') return;
    const abort = new AbortController();
    let timer: number | undefined;
    const inspect = async () => {
      if (Date.now() >= pairing.expiresAt) { setExpired(true); return; }
      try {
        const next = await requestPairing<PairingStatus>('inspect', { pairingId: pairing.pairingId }, abort.signal);
        if (abort.signal.aborted) return;
        setStatus(next);
        setError(null);
        if (next.state === 'enrolled' || next.state === 'cancelled') return;
      } catch (cause) {
        if (abort.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : 'Could not check machine pairing');
      }
      timer = window.setTimeout(() => { void inspect(); }, 2_000);
    };
    void inspect();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [pairing, status?.state]);
  const attempt = async (action: () => Promise<void>, failure: string) => {
    setBusy(true);
    setError(null);
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : failure); }
    finally { setBusy(false); }
  };
  const create = () => attempt(async () => {
    const device = await loadDevice();
    if (!device?.canDelegate) throw new Error('This browser cannot authorize machines. Recover your account in the browser to obtain a team-wide device grant.');
    const created = await requestPairing<Omit<Pairing, 'userId' | 'apiUrl'>>('create', { owner: whose });
    setPairing({ ...created, userId: device.userId, apiUrl: new URL('/', window.location.origin).href });
    setStatus(null);
    setExpired(false);
  }, 'Could not create pairing command');
  const approve = (grantToSign: CredentialAuthorityGrant, pairingId: string, issuerChain: DeviceGrantRecord[]) => attempt(async () => {
    const device = await loadDevice();
    if (!device || grantToSign.issuerDeviceId !== device.deviceId) throw new Error('The approving browser changed. Create a new pairing command.');
    const payload = Uint8Array.from(credentialAuthorityGrantPayload(grantToSign));
    const signature = credentialProtocolBase64.encode(new Uint8Array(await crypto.subtle.sign('Ed25519', device.keyPair.privateKey, payload)));
    const grant: SignedCredentialAuthorityGrant = { grant: grantToSign, signature, issuerChain };
    await requestPairing('approve', { pairingId, grant });
    setStatus((now) => now && { ...now, state: 'approved' });
  }, 'Could not approve machine');
  const approved = status?.state === 'approved' || status?.state === 'enrolled';
  const ended = expired || status?.state === 'cancelled';
  // A computer already approved is on the team: closing only leaves its install to its terminal.
  const close = () => {
    if (pairing === null || approved || ended) { onClose(); return; }
    void attempt(async () => { await requestPairing('cancel', { pairingId: pairing.pairingId }); onClose(); }, 'Could not cancel pairing');
  };
  const computer = status?.machine ?? null;
  const added = computer === null ? undefined : machines.find(({ id }) => id === computer.machineId);
  if (approved && computer !== null) {
    const online = added?.state === 'online';
    return <FlowDialog id="add-computer" steps={STEPS} step={2} done={online} title={online ? `${computer.label} is ready` : `${computer.label} is installing`} description={online ? undefined : 'Its terminal downloads GitSpace and starts it. This can take a few minutes.'} onClose={close}
      footer={<Button variant="primary" onClick={() => { onClose(); onAdded(computer.machineId, whose); }}>Done</Button>}>
      <p role="status" className="text-body text-foreground">{online ? 'It is connected, and workspaces can run on it.' : 'Keep the terminal open until it says it is ready.'}</p>
      {added?.error ? <FlowError>{added.error}</FlowError> : null}
      {online ? null : <Hint>If it was interrupted, run <code className="font-mono">gitspace machine start</code> there. <code className="font-mono">gitspace doctor</code> says what is wrong with the connection.</Hint>}
    </FlowDialog>;
  }
  if (pairing === null) return <FlowDialog id="add-computer" steps={STEPS} title="Add a computer" description="A Mac or Linux computer. On Windows, use Linux in WSL." onClose={close} footer={<>
    <Button variant="ghost" onClick={close}>Cancel</Button><Button variant="primary" loading={busy} disabled={busy} onClick={() => void create()}>Next</Button>
  </>}>
    {teamAllowed ? <ChoiceCards label="Whose is it?" value={whose} onChange={(id) => setWhose(id === 'team' ? 'team' : 'mine')} choices={[
      { id: 'mine', title: 'Mine', detail: 'It runs only workspaces you’re driving, and uses your SSH key.' }, { id: 'team', title: 'The team’s', detail: 'It runs anyone’s workspaces, and uses the team’s SSH key.' },
    ]} /> : <><p className="text-body text-foreground">It runs only workspaces you’re driving, and uses your SSH key.</p><Hint>Owners and Admins add the team’s machines.</Hint></>}
    <Hint>Install Git and OpenSSH on it first. It doesn’t need GitSpace’s source code or your recovery key.</Hint>
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
  const grant = status?.state === 'claimed' ? status.grant : null;
  return <FlowDialog id="add-computer" steps={STEPS} step={1} title="Add a computer" onClose={close} footer={<>
    <Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
    {ended ? <Button variant="primary" loading={busy} disabled={busy} onClick={() => void create()}>Make a new command</Button>
      : <Button variant="primary" loading={busy} disabled={busy || grant === null} onClick={() => { if (grant && status) void approve(grant, pairing.pairingId, status.issuerChain); }}>Approve this computer</Button>}
  </>}>
    {ended ? <p role="status" className="text-body text-foreground">The command no longer works. Stop it in the terminal if it still runs, then make a new one.</p>
      : computer === null ? <>
        <p className="text-body text-foreground">Run this in that computer’s terminal. It works until {new Date(pairing.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.</p>
        {/* This team's address installs the client of its own release. */}
        <InputCopy value={`curl -fsSL ${window.location.origin}/install | sh -s -- --pair ${encodeMachinePairingToken({ version: 1, ...pairing })}`} />
        <p role="status" className="text-caption text-muted-foreground">Waiting for the computer to answer…</p>
      </> : <Callout title={`${computer.label} answered.`}>
        <span>Its terminal should show this key:</span><code className="font-mono text-caption [overflow-wrap:anywhere]">{computer.signingPublicKey}</code>
        <span>Approve only a computer you control. It can run agents, and see this team’s work and the secrets it is given.</span>
      </Callout>}
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}
