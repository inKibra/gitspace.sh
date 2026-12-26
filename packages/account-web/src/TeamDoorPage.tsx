// The team's address for a browser that is not signed in, while people may join with GitHub (docs/TEAMS-DESIGN.md,
// "Joining with GitHub"): start, GitHub's answer, the projects they got, their first passkey, and in with it.
import { Button } from '@gitspace/ui';
import type { JoinAnswer } from '@gitspace/protocol/people-contract';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { BrowserDevice } from './device.js';
import { setCurrentDevice } from './device-session.js';
import { finishGitHubJoin, startGitHubJoin, type Joined } from './github-join.js';
import { passkeysSupported, preparePasskeyEnrollment, preparePasskeySignIn } from './passkeys.js';
import { rpcClient } from './rpc-client.js';
import { rpcErrorMessage } from './rpc-error-message.js';
import { joined, roleDoes } from './settings/people-words.js';
import { Row, Rows } from './settings/team-kit.js';
import { stepUpErrorMessage, TAP, useRenewing } from './StepUpPrompt.js';
import { STANDALONE_PAGE } from './standalonePage.js';

type Refused = Extract<JoinAnswer, { status: 'refused' }>;
type In = Extract<Joined, { status: 'in' }>;
/** `ready`: their passkey is made, and signs this browser in next; `signedIn`: it did, and the browser they joined with is
 * still to end. */
type Step =
  | { step: 'start' } | { step: 'invited' } | { step: 'finishing' }
  | { step: 'refused'; answer: Refused }
  | { step: 'in'; joined: In } | { step: 'ready'; first: BrowserDevice } | { step: 'signedIn'; first: BrowserDevice; device: BrowserDevice };

const WIDE = `w-full ${TAP}`;

/** Why GitHub's answer let nobody in, and what helps. */
export function refusalText({ reason, organization, owners }: Refused): { title: string; text: string } {
  const owner = owners.length > 0 ? joined(owners, 'or') : 'an Owner of this team';
  switch (reason) {
    case 'none': return { title: 'You’re not in an organization that can join', text: 'Ask whoever sent you here for an invitation, or to be added to their organization on GitHub.' };
    case 'no-project': return { title: 'No project is open to you yet', text: `You’re in @${organization}, but can’t use all the repositories of any project. Ask ${owner} to give you access on GitHub, or an invitation.` };
    case 'read-only': return { title: 'You can read, but not write', text: `Here, a project is open only to people who can write to its repositories. Ask ${owner} to change that on GitHub, or for an invitation.` };
    case 'removed': return { title: 'You were removed from this team', text: `Ask ${owner} for an invitation.` };
    case 'member': return { title: 'You’re on the team already', text: 'Sign in with your passkey. If you have none, ask an Owner of this team for a sign-in link.' };
    case 'off': return { title: 'Nobody can join with GitHub now', text: 'Ask whoever sent you here for an invitation.' };
    case 'expired': return { title: 'That took too long', text: 'Joining lasts ten minutes, in the browser you start it in. Start again here.' };
    case 'cancelled': return { title: 'GitHub didn’t say who you are', text: 'You didn’t let it. GitSpace only asks for your name there, and keeps no access to your account.' };
    case 'unreachable': return { title: 'GitHub didn’t answer', text: 'Nothing changed. Try again in a moment.' };
  }
}

function Door({ address, title, children }: { address: string; title: string; children: ReactNode }) {
  return <main className={`${STANDALONE_PAGE} items-center px-6 pt-[14vh] pb-[max(1.5rem,env(safe-area-inset-bottom))]`}>
    <div className="flex w-full max-w-[400px] flex-col gap-4">
      <p className="font-mono text-caption text-muted-foreground">{address}</p>
      <h1 className="text-[28px] font-semibold leading-[1.2] [text-wrap:balance]">{title}</h1>
      {children}
    </div>
  </main>;
}
function Problem({ children }: { children: string | null }) {
  return children ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{children}</p> : null;
}

/** Signs this browser in with a passkey. It is prepared ahead, so the click runs WebAuthn straight away, as Safari requires. */
function PasskeyButton({ label, onSignIn }: { label: string; onSignIn(device: BrowserDevice): void }) {
  const prepared = useRenewing('sign-in', () => preparePasskeySignIn(window.location.origin), signIn => signIn.expiresAt, 'GitSpace could not start passkey sign-in. Reload this page to try again.');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signIn = () => {
    if (!prepared.value || busy) return;
    const pending = prepared.value.signIn();
    setBusy(true);
    setError(null);
    pending.then(onSignIn, (cause: unknown) => { setError(stepUpErrorMessage(cause, 'Passkey sign-in failed. Try again.')); prepared.renew(); }).finally(() => setBusy(false));
  };
  return <><Button variant="primary" className={WIDE} loading={busy} disabled={busy || !prepared.value} onClick={signIn}>{label}</Button><Problem>{prepared.error ?? error}</Problem></>;
}

/** Makes the first passkey of whoever joined. The browser GitHub's answer admitted signs for it. */
function CreatePasskeyButton({ onCreated }: { onCreated(): void }) {
  const prepared = useRenewing('join-passkey', preparePasskeyEnrollment, enrollment => enrollment.expiresAt, 'GitSpace could not start passkey creation. Reload this page to try again.');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = () => {
    if (!prepared.value || busy) return;
    const pending = prepared.value.create('Passkey', null);
    setBusy(true);
    setError(null);
    pending.then(onCreated, (cause: unknown) => { setError(stepUpErrorMessage(cause, 'Could not create the passkey. Try again.')); prepared.renew(); }).finally(() => setBusy(false));
  };
  return <><Button variant="primary" className={WIDE} loading={busy} disabled={busy || !prepared.value} onClick={create}>Create passkey</Button><Problem>{prepared.error ?? error}</Problem></>;
}

/** `returned`: GitHub just sent this browser back. `onOther`: the page with the other ways in, for people on the team. */
export function TeamDoorPage({ team, returned, onSignedIn, onOther }: { team: string; returned: boolean; onSignedIn(device: BrowserDevice): void; onOther(): void }) {
  const [at, setAt] = useState<Step>(returned ? { step: 'finishing' } : { step: 'start' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const asked = useRef(false);
  const address = window.location.host;

  const goToGitHub = async () => {
    setBusy(true);
    setError(null);
    try { window.location.assign(await startGitHubJoin()); }
    catch (cause) { setBusy(false); setError(stepUpErrorMessage(cause, 'GitSpace could not start. Try again.')); }
  };
  const finish = async () => {
    setError(null);
    setAt({ step: 'finishing' });
    try {
      const result = await finishGitHubJoin();
      if (result.status === 'refused') { setAt({ step: 'refused', answer: result }); return; }
      setCurrentDevice(result.first);
      setAt({ step: 'in', joined: result });
    } catch (cause) { setError(stepUpErrorMessage(cause, 'GitSpace did not answer. Try again.')); }
  };
  useEffect(() => {
    if (!returned || asked.current) return;
    asked.current = true;
    void finish();
  }, []);
  const endFirst = async (first: BrowserDevice, device: BrowserDevice) => {
    setBusy(true);
    setError(null);
    setAt({ step: 'signedIn', first, device });
    const result = await rpcClient.devices.revoke({ deviceId: first.deviceId });
    setBusy(false);
    if (result.status === 'ok') onSignedIn(device);
    else setError(rpcErrorMessage(result.error, 'End this browser’s first sign-in'));
  };
  const invitation = <Button variant="tertiary" className={WIDE} onClick={() => { setError(null); setAt({ step: 'invited' }); }}>I have an invitation</Button>;

  if (at.step === 'finishing') return <Door address={address} title={error ? 'GitSpace didn’t answer' : 'Reading what GitHub says…'}>
    {error ? <><Problem>{error}</Problem><Button variant="primary" className={WIDE} onClick={() => { void finish(); }}>Try again</Button></> : <p role="status" className="text-body text-muted-foreground">This takes a moment.</p>}
  </Door>;
  if (at.step === 'invited') return <Door address={address} title="Open your invitation">
    <p className="text-body">An invitation is a link that brings you here signed in. Open the one you were sent. If you can’t find it, ask whoever invited you for a new one.</p>
    <Button variant="tertiary" className={WIDE} onClick={() => setAt({ step: 'start' })}>Back</Button>
  </Door>;
  if (at.step === 'refused') {
    const { reason, login } = at.answer;
    const { title, text } = refusalText(at.answer);
    const retry = reason === 'unreachable' && login !== null;
    const again = reason === 'expired' || reason === 'cancelled' || reason === 'unreachable';
    return <Door address={address} title={title}>
      <p className="text-body">{text}</p>
      {login ? <p className="text-caption text-muted-foreground">GitHub says you are <span className="font-mono">{login}</span>.</p> : null}
      <div className="flex flex-col gap-2">
        {reason === 'member' ? <PasskeyButton label="Sign in with a passkey" onSignIn={onSignedIn} /> : null}
        {again ? <Button variant="primary" className={WIDE} loading={busy} disabled={busy} onClick={() => { void (retry ? finish() : goToGitHub()); }}>{retry ? 'Try again' : 'Continue with GitHub'}</Button> : null}
        {reason === 'member' || again ? null : invitation}
        {again || reason === 'off' ? null : <Button variant="tertiary" className={WIDE} loading={busy} disabled={busy} onClick={() => { void goToGitHub(); }}>Use another GitHub account</Button>}
      </div>
      <Problem>{error}</Problem>
    </Door>;
  }
  if (at.step === 'in') {
    const { answer, first } = at.joined;
    return <Door address={address} title="You’re in">
      {answer.projects.length > 0
        ? <Rows label="Your projects">{answer.projects.map((project, index) => <Row key={project.projectId} index={index} title={project.project} description={`You can ${roleDoes({ fixed: false, allowed: project.allowed })}.`}><span className="text-caption text-muted-foreground">{project.role}</span></Row>)}</Rows>
        : <p className="text-body">Your projects follow in a moment.</p>}
      <p className="text-body">Create a passkey to come back. It is your fingerprint, face or a security key.</p>
      <CreatePasskeyButton onCreated={() => setAt({ step: 'ready', first })} />
    </Door>;
  }
  if (at.step === 'ready') return <Door address={address} title="You’re ready">
    <p className="text-body">Your passkey signs you in, and confirms what needs care. Use it now to go in.</p>
    <PasskeyButton label="Open GitSpace" onSignIn={device => { setCurrentDevice(device); void endFirst(at.first, device); }} />
  </Door>;
  if (at.step === 'signedIn') return <Door address={address} title="You’re ready">
    <Button variant="primary" className={WIDE} loading={busy} disabled={busy} onClick={() => { void endFirst(at.first, at.device); }}>Open GitSpace</Button>
    <Problem>{error}</Problem>
  </Door>;
  const passkeys = passkeysSupported();
  return <Door address={address} title={`Join ${team}`}>
    <p className="text-body">{passkeys ? 'Is your work on GitHub? You may not need an invitation.' : 'Joining needs a passkey, which this browser can’t make. Open this page in Chrome, Edge, Firefox or Safari.'}</p>
    <div className="flex flex-col gap-2">
      {passkeys ? <Button variant="primary" className={WIDE} loading={busy} disabled={busy} onClick={() => { void goToGitHub(); }}>Continue with GitHub</Button> : null}
      {invitation}
    </div>
    <Problem>{error}</Problem>
    <p className="text-caption text-muted-foreground">On the team already? <button type="button" className="min-h-6 text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={onOther}>Sign in</button></p>
  </Door>;
}
