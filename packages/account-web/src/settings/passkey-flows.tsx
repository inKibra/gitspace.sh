// Adding and revoking a passkey. Both ask for a passkey the person has first, or their recovery key; the browser's own
// sheet runs from a press of its own each time, since Safari shows it only then.
import type { PasskeyView } from '@gitspace/protocol/passkey-access';
import { Button } from '@gitspace/ui';
import { Fingerprint01 } from '@untitledui/icons';
import { useState } from 'react';
import { glyph } from '../glyph.js';
import { PasskeyError, preparePasskeyEnrollment, revokePasskey, type PasskeyEnrollment } from '../passkeys.js';
import { StepUpPrompt, stepUpErrorMessage, useRenewing } from '../StepUpPrompt.js';
import { useConfirmedChange } from './team-flows.js';
import { Callout, Field, FlowDialog, FlowError, Hint } from './team-kit.js';

/** Enrollment failures the authenticator raised before GitSpace saw anything: the challenge and step-up proof stay usable. */
const UNSPENT: Readonly<Record<string, true>> = { PASSKEY_CANCELLED: true, PASSKEY_EXISTS: true, PASSKEY_ORIGIN: true };

/** `count`: the passkeys the person has. With none, nothing is confirmed first. */
export function AddPasskeyDialog({ count, onAdded, onClose }: { count: number; onAdded(label: string): Promise<void>; onClose(): void }) {
  const enrollment = useRenewing('enroll', preparePasskeyEnrollment, (prepared) => Math.min(prepared.expiresAt, prepared.stepUp?.expiresAt ?? prepared.expiresAt), 'Could not start passkey enrollment.');
  // A confirmation answers one registration challenge: a renewed enrollment needs a new one.
  const [confirmed, setConfirmed] = useState<{ enrollment: PasskeyEnrollment; proof: string | null } | null>(null);
  const [label, setLabel] = useState(count === 0 ? 'Passkey' : `Passkey ${count + 1}`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = enrollment.value;
  const stepUp = current?.stepUp ?? null;
  const ready = current !== null && (stepUp === null || confirmed?.enrollment === current);
  const run = async (work: () => Promise<void>, failure: string): Promise<void> => {
    setBusy(true);
    setError(null);
    try { await work(); }
    catch (cause) {
      setError(stepUpErrorMessage(cause, failure));
      if (!(cause instanceof PasskeyError && UNSPENT[cause.code])) enrollment.renew();
    } finally { setBusy(false); }
  };
  const confirm = () => { if (current && stepUp) void run(async () => { setConfirmed({ enrollment: current, proof: await stepUp.withPasskey() }); }, 'The confirmation failed. Try again.'); };
  const create = () => {
    const name = label.trim();
    if (!current || !name) return;
    void run(async () => { await current.create(name, confirmed?.enrollment === current ? confirmed.proof : null); await onAdded(name); onClose(); }, 'Could not add the passkey.');
  };
  const failure = error ?? enrollment.error;
  return <FlowDialog id="add-passkey" title={count === 0 ? 'Enroll this device' : 'Add a passkey'} description="Your device, your password manager or a security key keeps it. GitSpace stores only its public half." onClose={onClose} footer={<>
    <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
    {current === null || ready ? <Button variant="primary" loading={busy} disabled={busy || !ready || !label.trim()} onClick={create}>Create passkey</Button>
      : <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={busy} disabled={busy || !label.trim()} onClick={confirm}>Confirm with a passkey you have</Button>}
  </>}>
    <Field label="Name" value={label} onChange={setLabel} placeholder="Laptop, phone, security key" />
    <Hint>{stepUp === null ? 'Your browser then asks for your fingerprint, face or key.' : ready ? 'Confirmed. Now your browser makes the new one.' : 'You confirm with a passkey you have first. Then your browser makes the new one.'}</Hint>
    {stepUp !== null && !ready ? <StepUpPrompt stepUp={stepUp} recoveryOnly onProof={(proof) => { if (current) setConfirmed({ enrollment: current, proof }); }} /> : null}
    {failure ? <FlowError>{failure}</FlowError> : null}
  </FlowDialog>;
}

/** `last`: it is the only one the person has. */
export function RevokePasskeyDialog({ passkey, last, onRevoked, onClose }: { passkey: PasskeyView; last: boolean; onRevoked(): Promise<void>; onClose(): void }) {
  const change = useConfirmedChange({ purpose: 'passkey.revoke', targets: [passkey.credentialId] }, async (proof) => {
    await revokePasskey(passkey.credentialId, proof);
    await onRevoked();
    onClose();
    return null;
  });
  return <FlowDialog id="revoke-passkey" title={`Revoke ${passkey.label || 'this passkey'}?`} onClose={onClose} footer={<>
    <Button variant="ghost" disabled={change.busy} onClick={onClose}>Cancel</Button>
    <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={change.busy} disabled={change.busy || !change.ready} onClick={change.confirm}>Revoke with passkey</Button>
  </>}>
    <p className="text-body text-foreground">It can’t sign in or confirm anything any more. Browsers it already connected stay signed in until you revoke them.</p>
    {last ? <Callout warn title="This is your last passkey."><span>Add another one first, or you can’t sign in on a new browser.</span></Callout> : null}
    {change.prompt}
    {change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
}
