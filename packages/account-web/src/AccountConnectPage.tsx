import { installDomains } from './install-domains.js';
import { useEffect, useState, type ReactNode } from 'react';
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, InputField, InputGroup } from '@gitspace/ui';
import { accountUrl } from '@gitspace/protocol-environment/domains';
import { accountRoleName } from '@gitspace/protocol/teams';
import { accountHandleFromUrl, teamInvitePreview, type TeamInvitePreview } from './browser-enrollment.js';
import { DeviceEnrollmentError, enrollDevice, type BrowserDevice } from './device.js';
import { setCurrentDevice } from './device-session.js';
import { passkeysSupported, preparePasskeyEnrollment, preparePasskeySignIn } from './passkeys.js';
import { rpcClient } from './rpc-client.js';
import { rpcErrorMessage } from './rpc-error-message.js';
import { stepUpErrorMessage, TAP, useRenewing } from './StepUpPrompt.js';
import { STANDALONE_PAGE } from './standalonePage.js';

/** Signs this browser in with a passkey: the sign-in is prepared ahead (and renewed before it expires) so the click runs
 * WebAuthn straight away, as Safari requires. */
function PasskeySignInCard({ onSignIn, description = 'Use a passkey you enrolled for this account. This browser gets its own revocable key.' }: { onSignIn: (device: BrowserDevice) => void; description?: string }) {
  const prepared = useRenewing('sign-in', () => preparePasskeySignIn(window.location.origin), signIn => signIn.expiresAt, 'GitSpace could not start passkey sign-in. Reload this page to try again.');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signIn = () => {
    if (!prepared.value || busy) return;
    const pending = prepared.value.signIn();
    setBusy(true);
    setError(null);
    pending.then(onSignIn, (cause: unknown) => {
      setError(stepUpErrorMessage(cause, 'Passkey sign-in failed. Try again.'));
      prepared.renew();
    }).finally(() => setBusy(false));
  };
  return <Card>
    <CardHeader><CardTitle>Sign in with a passkey</CardTitle><CardDescription>{description}</CardDescription></CardHeader>
    <CardContent className="flex flex-col gap-3">
      <Button variant="primary" className={TAP} loading={busy} disabled={busy || !prepared.value} onClick={signIn}>Sign in with a passkey</Button>
      {prepared.error ?? error ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{prepared.error ?? error}</p> : null}
    </CardContent>
  </Card>;
}

export function AccountConnectPage({ error, onRecover, onEnroll, onPasskeySignIn }: { error: string | null; onRecover: (handle: string, key: string) => void; onEnroll: (value: string) => void; onPasskeySignIn: (device: BrowserDevice) => void }) {
  const [inferredHandle] = useState(() => accountHandleFromUrl(new URL(window.location.href)));
  const [passkeys] = useState(() => inferredHandle !== null && passkeysSupported());
  const [handle, setHandle] = useState(inferredHandle ?? '');
  const [recoveryKey, setRecoveryKey] = useState('');
  const [pasted, setPasted] = useState('');
  return <main className={`${STANDALONE_PAGE} items-center p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))]`}>
    <div className="my-auto flex w-full max-w-lg flex-col gap-6">
      <header className="flex flex-col gap-2">
        <p className="text-caption font-medium text-muted-foreground">{inferredHandle ? `${inferredHandle}.${installDomains().account}` : 'GitSpace account'}</p>
        <h1 className="text-title font-semibold [text-wrap:balance]">Connect this browser{inferredHandle ? ` to ${inferredHandle}` : ''}</h1>
        <p className="text-caption text-muted-foreground [text-wrap:pretty]">{passkeys ? 'Sign in with a passkey you enrolled, use' : 'Use'} your saved recovery key here, or open a single-use link from Settings → Passkeys and devices → Connect another browser in a connected browser.</p>
      </header>
      {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
      {passkeys ? <PasskeySignInCard onSignIn={onPasskeySignIn} /> : null}
      <Card>
        <CardHeader><CardTitle>Use your recovery key</CardTitle><CardDescription>This browser gets its own revocable key. Your recovery key stays in this browser during recovery and is never saved or sent to the server.</CardDescription></CardHeader>
        <CardContent>
          <form className="flex flex-col gap-4" onSubmit={event => {
            event.preventDefault();
            let key = recoveryKey;
            setRecoveryKey('');
            onRecover(handle, key);
            key = '';
          }}>
            <InputGroup className="w-full">
              <InputField index={0} label="Team handle" value={handle} onChange={setHandle} readOnly={inferredHandle !== null} autoComplete="username" autoCapitalize="none" spellCheck={false} required />
              <InputField index={1} label="Recovery key" type="password" value={recoveryKey} onChange={setRecoveryKey} placeholder="gsr_…" autoComplete="off" autoCapitalize="none" spellCheck={false} required />
            </InputGroup>
            <Button variant="primary" type="submit" disabled={!handle.trim() || !recoveryKey.trim()}>Connect with recovery key</Button>
            <p className="text-caption text-muted-foreground">Recovery connects directly to your existing account. It does not create an account or depend on another browser staying connected.</p>
          </form>
        </CardContent>
      </Card>
      <details className="text-caption">
        <summary className="flex min-h-10 cursor-pointer items-center font-medium">Already have an enrollment link?</summary>
        <form className="mt-3 flex flex-col gap-3" onSubmit={event => { event.preventDefault(); const value = pasted; setPasted(''); onEnroll(value); }}>
          <InputGroup className="w-full"><InputField index={0} label="Enrollment link" value={pasted} onChange={setPasted} placeholder="Paste the single-use link" autoComplete="off" autoCapitalize="none" spellCheck={false} required /></InputGroup>
          <Button variant="secondary" type="submit" disabled={!pasted.trim()}>Connect with link</Button>
        </form>
      </details>
    </div>
  </main>;
}

/** Where a team invitation link is in its join: read, closed (`title` and `detail` say why; `signIn` offers passkey
 * sign-in), redeemed into this browser's `first` device, its passkey made, or signed in on the passkey as `device`
 * with `first` still to revoke. */
type JoinPhase =
  | { step: 'loading' }
  | { step: 'closed'; title: string; detail: string; signIn: boolean }
  | { step: 'review'; preview: TeamInvitePreview }
  | { step: 'passkey'; preview: TeamInvitePreview; first: BrowserDevice }
  | { step: 'sign-in'; preview: TeamInvitePreview; first: BrowserDevice }
  | { step: 'revoke'; preview: TeamInvitePreview; first: BrowserDevice; device: BrowserDevice };

const JOIN_STEPS = ['Join', 'Create your passkey', 'Sign in'] as const;
const JOIN_STEP: Readonly<Record<'review' | 'passkey' | 'sign-in' | 'revoke', number>> = { review: 0, passkey: 1, 'sign-in': 2, revoke: 2 };

function wrongHost(team: string | null): JoinPhase {
  return { step: 'closed', signIn: false, title: 'Open this link on your team’s address', detail: team
    ? `This invitation is for ${team}. Open it at ${accountUrl(installDomains(), team)}, exactly as you received it.`
    : 'An invitation link works only on the address of the team that sent it. Open it exactly as you received it.' };
}
/** The join page's first phase for `preview`, read on the account host `here` (null on a loopback dev host). */
function phaseOf(preview: TeamInvitePreview, here: string | null): JoinPhase {
  if (here !== null && preview.team !== here) return wrongHost(preview.team);
  const from = preview.inviter ?? 'whoever invited you';
  if (preview.status === 'expired') return { step: 'closed', signIn: false, title: 'This invitation expired', detail: `Invitation links last 7 days. Ask ${from} to resend it from People & roles; the new link starts 7 more days.` };
  if (preview.status === 'accepted') return { step: 'closed', signIn: true, title: 'This invitation was already used', detail: `Each link works once. If you joined with it, sign in with the passkey you created; otherwise ask ${from} for a new invitation.` };
  if (preview.status === 'revoked') return { step: 'closed', signIn: false, title: 'This invitation was revoked', detail: `Its link no longer works. Ask ${from} to invite you again if you should still join.` };
  return { step: 'review', preview };
}

function JoinFrame({ caption, title, description, step, children }: { caption: string; title: string; description?: string; step: number | null; children: ReactNode }) {
  return <main className={`${STANDALONE_PAGE} items-center p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))]`}>
    <div className="my-auto flex w-full max-w-lg flex-col gap-6">
      <header className="flex flex-col gap-2">
        <p className="text-caption font-medium text-muted-foreground">{caption}</p>
        <h1 className="text-title font-semibold [text-wrap:balance]">{title}</h1>
        {description ? <p className="text-caption text-muted-foreground [text-wrap:pretty]">{description}</p> : null}
        {step === null ? null : <ol aria-label="Steps" className="flex flex-wrap gap-x-3 gap-y-1 text-caption">{JOIN_STEPS.map((label, index) =>
          <li key={label} aria-current={index === step ? 'step' : undefined} className={index === step ? 'font-medium text-foreground' : 'text-muted-foreground'}>{index + 1}. {label}</li>)}</ol>}
      </header>
      {children}
    </div>
  </main>;
}

/** Creates the joining person's first passkey, prepared ahead so the click runs WebAuthn straight away. The browser the
 * link admitted signs the registration; the invited person has no passkey yet, so no step-up is due. */
function JoinPasskeyCard({ onCreated }: { onCreated: () => void }) {
  const prepared = useRenewing('join-passkey', preparePasskeyEnrollment, enrollment => enrollment.expiresAt, 'GitSpace could not start passkey creation. Reload this page to try again.');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = () => {
    if (!prepared.value || busy) return;
    const pending = prepared.value.create('Passkey', null);
    setBusy(true);
    setError(null);
    pending.then(onCreated, (cause: unknown) => {
      setError(stepUpErrorMessage(cause, 'Could not create the passkey. Try again.'));
      prepared.renew();
    }).finally(() => setBusy(false));
  };
  return <Card>
    <CardHeader><CardTitle>Create your passkey</CardTitle><CardDescription>Your device, password manager or security key keeps it; GitSpace stores only its public key. It signs you in on new browsers and confirms sensitive actions.</CardDescription></CardHeader>
    <CardContent className="flex flex-col gap-3">
      <Button variant="primary" className={TAP} loading={busy} disabled={busy || !prepared.value} onClick={create}>Create passkey</Button>
      {prepared.error ?? error ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{prepared.error ?? error}</p> : null}
    </CardContent>
  </Card>;
}

/**
 * Joins a team from its invitation link (map §4): reads what the link is for, redeems it into this browser, creates the
 * person's passkey, signs in with it, and revokes the browser the link admitted. The person ends signed in on their own
 * passkey, so the inviter's browser being revoked later doesn't sign them out. `onJoined` gets the passkey's browser.
 */
export function JoinTeamPage({ join, onJoined }: { join: { token: string; inviteId: string }; onJoined: (device: BrowserDevice) => void }) {
  const [phase, setPhase] = useState<JoinPhase>({ step: 'loading' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pageUrl = new URL(window.location.href);
  const here = accountHandleFromUrl(pageUrl);
  useEffect(() => {
    // A loopback dev host has no account handle: the invitation's own host check is the server's there.
    if (here === null && !['localhost', '127.0.0.1', '[::1]'].includes(pageUrl.hostname)) { setPhase(wrongHost(null)); return; }
    let live = true;
    teamInvitePreview(join.inviteId, pageUrl).then(preview => { if (live) setPhase(phaseOf(preview, here)); }, (cause: unknown) => {
      if (!live) return;
      const code = cause instanceof DeviceEnrollmentError ? cause.code : '';
      if (code === 'ACCOUNT_HOST_MISMATCH') setPhase(wrongHost(null));
      else if (code === 'TEAM_INVITE_NOT_FOUND') setPhase({ step: 'closed', signIn: false, title: 'This invitation isn’t here', detail: `${here ?? 'This team'} has no such invitation. Open the link exactly as you received it, on the address it names.` });
      else setPhase({ step: 'closed', signIn: false, title: 'The invitation could not be read', detail: stepUpErrorMessage(cause, 'Reload this page to try again.') });
    });
    return () => { live = false; };
  }, [join.inviteId]);
  const caption = here ? `${here}.${installDomains().account}` : 'GitSpace team invitation';
  if (phase.step === 'loading') return <JoinFrame caption={caption} title="Reading your invitation…" step={null}><p role="status" className="text-caption text-muted-foreground">Checking the link with {here ?? 'the team'}.</p></JoinFrame>;
  if (phase.step === 'closed') return <JoinFrame caption={caption} title={phase.title} description={phase.detail} step={null}>
    {phase.signIn && passkeysSupported() ? <PasskeySignInCard onSignIn={onJoined} /> : null}
  </JoinFrame>;
  const { preview } = phase;
  const team = preview.teamName ?? preview.team;
  const revokeFirst = async (first: BrowserDevice, device: BrowserDevice) => {
    setBusy(true);
    setError(null);
    const result = await rpcClient.devices.revoke({ deviceId: first.deviceId });
    setBusy(false);
    if (result.status === 'ok') { onJoined(device); return; }
    setError(rpcErrorMessage(result.error, 'Revoke the browser the invitation link connected'));
    setPhase({ step: 'revoke', preview, first, device });
  };
  const redeem = async () => {
    setBusy(true);
    setError(null);
    try {
      const first = await enrollDevice(join.token, here ? pageUrl.origin : undefined);
      setCurrentDevice(first);
      setPhase({ step: 'passkey', preview, first });
    } catch (cause) {
      setError(stepUpErrorMessage(cause, 'Could not join. Try again.'));
    } finally { setBusy(false); }
  };
  const summary: ReadonlyArray<readonly [string, string]> = [
    ['Team', team], ['For', preview.email], ['Team role', accountRoleName(preview.accountRole)], ['Invited by', preview.inviter ?? 'Not named'], ['Expires', new Date(preview.expiresAt).toLocaleString()],
  ];
  return <JoinFrame caption={caption} title={`Join ${team}`} step={JOIN_STEP[phase.step]}
    description={`${preview.inviter ?? 'Someone on the team'} invited ${preview.email} as ${accountRoleName(preview.accountRole)}. You join as your own user, signed in with your own passkey.`}>
    {phase.step === 'review' ? <Card>
      <CardHeader><CardTitle>Your invitation</CardTitle><CardDescription>Joining connects this browser as {preview.email}. Then you create a passkey and sign in with it.</CardDescription></CardHeader>
      <CardContent className="flex flex-col gap-3">
        <dl data-join-summary="" className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-1.5 text-body">
          {summary.map(([key, value]) =>
            <div key={key} className="contents"><dt className="text-caption text-muted-foreground">{key}</dt><dd className="min-w-0 break-words text-foreground">{value}</dd></div>)}
        </dl>
        <Button variant="primary" className={TAP} loading={busy} disabled={busy} onClick={() => { void redeem(); }}>Join {team}</Button>
      </CardContent>
    </Card> : null}
    {phase.step === 'passkey' ? <JoinPasskeyCard onCreated={() => setPhase({ step: 'sign-in', preview, first: phase.first })} /> : null}
    {phase.step === 'sign-in' ? <PasskeySignInCard description="Sign in with the passkey you just created. This browser gets a key resting on your passkey, and the one the invitation link gave it is revoked."
      onSignIn={device => { setCurrentDevice(device); void revokeFirst(phase.first, device); }} /> : null}
    {phase.step === 'revoke' ? <Button variant="primary" className={TAP} loading={busy} disabled={busy} onClick={() => { void revokeFirst(phase.first, phase.device); }}>Try again</Button> : null}
    {error ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
  </JoinFrame>;
}
