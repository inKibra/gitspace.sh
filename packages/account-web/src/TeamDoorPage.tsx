// The team's address for a browser that is not signed in, while people may join with GitHub (docs/TEAMS-DESIGN.md,
// "Joining with GitHub"): start, GitHub's answer with the projects they would get, their passkey, waiting for a browser of
// an Owner or Admin, and in with the passkey.
import { Button } from '@gitspace/ui';
import type { JoinAnswer } from '@gitspace/protocol/people-contract';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { BrowserDevice } from './device.js';
import { askToJoin, joinState, startGitHubJoin } from './github-join.js';
import { passkeysSupported, preparePasskeySignIn } from './passkeys.js';
import { formatRelativeTime } from './relative-time.js';
import { joined, roleDoes } from './settings/people-words.js';
import { Row, Rows } from './settings/team-kit.js';
import { stepUpErrorMessage, TAP, useRenewing } from './StepUpPrompt.js';
import { STANDALONE_PAGE } from './standalonePage.js';

type Refused = Extract<JoinAnswer, { status: 'refused' }>;
type Step = { step: 'start' } | { step: 'invited' } | { step: 'reading' } | { step: 'answered'; answer: JoinAnswer };

const WIDE = `w-full ${TAP}`;
/** How often the page asks whether they are in. */
const ASK_AGAIN_MS = 5_000;

/** Why GitHub's answer let nobody in, and what helps. */
export function refusalText({ reason, organization, owners }: Refused): { title: string; text: string } {
  const owner = owners.length > 0 ? joined(owners, 'or') : 'an Owner of this team';
  switch (reason) {
    case 'none': return { title: 'You’re not in an organization that can join', text: 'Ask whoever sent you here for an invitation, or to be added to their organization on GitHub.' };
    case 'no-project': return { title: 'No project is open to you yet', text: `You’re in @${organization}, but can’t use all the repositories of any project. Ask ${owner} to give you access on GitHub, or an invitation.` };
    case 'read-only': return { title: 'You can read, but not write', text: `Here, a project is open only to people who can write to its repositories. Ask ${owner} to change that on GitHub, or for an invitation.` };
    case 'removed': return { title: 'You were removed from this team', text: `Ask ${owner} for an invitation.` };
    case 'member': return { title: 'You’re on the team already', text: 'Sign in with your passkey. If you have none, ask an Owner of this team for a sign-in link.' };
    case 'single-sign-on': return { title: 'Your organization has its own sign-in', text: `GitSpace can’t check @${organization}’s, so nobody joins from there. Ask ${owner} for an invitation.` };
    case 'off': return { title: 'Nobody can join with GitHub now', text: 'Ask whoever sent you here for an invitation.' };
    case 'expired': return { title: 'That took too long', text: 'After GitHub, you have ten minutes to create your passkey, in the browser you start in. Then GitSpace keeps your place for seven days. Start again here.' };
    case 'cancelled': return { title: 'GitHub didn’t say who you are', text: 'You didn’t let it. GitSpace only asks for your name there, and keeps no access to your account.' };
    case 'unreachable': return { title: 'GitHub didn’t answer', text: 'Nothing changed. Try again in a moment.' };
    case 'passkey': return { title: 'This passkey is somebody’s already', text: 'You can’t join with it. Start again, and create a new one.' };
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
function Projects({ projects }: { projects: Extract<JoinAnswer, { status: 'in' }>['projects'] }) {
  return <Rows label="Your projects">{projects.map((project, index) => <Row key={project.projectId} index={index} title={project.project} description={`You can ${roleDoes({ fixed: false, allowed: project.allowed })}.`}><span className="text-caption text-muted-foreground">{project.role}</span></Row>)}</Rows>;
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

/** `team`: its name, or its handle. `going`: GitHub just sent this browser back, or they asked before and come back to it.
 * `onOther`: the page with the other ways in, for people on the team. */
export function TeamDoorPage({ team, going, onSignedIn, onOther }: { team: string; going: boolean; onSignedIn(device: BrowserDevice): void; onOther(): void }) {
  const [at, setAt] = useState<Step>(going ? { step: 'reading' } : { step: 'start' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const read = useRef(false);
  const address = window.location.host;
  const waits = at.step === 'answered' && at.answer.status === 'waiting';

  const goToGitHub = async () => {
    setBusy(true);
    setError(null);
    try { window.location.assign(await startGitHubJoin()); }
    catch (cause) { setBusy(false); setError(stepUpErrorMessage(cause, 'GitSpace could not start. Try again.')); }
  };
  const ask = async () => {
    setError(null);
    setAt({ step: 'reading' });
    try { setAt({ step: 'answered', answer: await joinState() }); }
    catch (cause) { setError(stepUpErrorMessage(cause, 'GitSpace did not answer. Try again.')); }
  };
  useEffect(() => {
    if (!going || read.current) return;
    read.current = true;
    void ask();
  }, []);
  // An answer that does not come leaves the page waiting: the next one may.
  useEffect(() => {
    if (!waits) return;
    let live = true;
    let timer: number | undefined;
    const next = () => { timer = window.setTimeout(() => { void joinState().then((answer) => { if (live) setAt({ step: 'answered', answer }); }, () => undefined).finally(() => { if (live) next(); }); }, ASK_AGAIN_MS); };
    next();
    return () => { live = false; window.clearTimeout(timer); };
  }, [waits]);

  const invitation = <Button variant="tertiary" className={WIDE} onClick={() => { setError(null); setAt({ step: 'invited' }); }}>I have an invitation</Button>;
  const signIn = <p className="text-caption text-muted-foreground">On the team already? <button type="button" className="min-h-6 text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={onOther}>Sign in</button></p>;

  if (at.step === 'reading') return <Door address={address} title={error ? 'GitSpace didn’t answer' : 'Reading what GitHub says…'}>
    {error ? <><Problem>{error}</Problem><Button variant="primary" className={WIDE} onClick={() => { void ask(); }}>Try again</Button></> : <p role="status" className="text-body text-muted-foreground">This takes a moment.</p>}
  </Door>;
  if (at.step === 'invited') return <Door address={address} title="Open your invitation">
    <p className="text-body">An invitation is a link that brings you here signed in. Open the one you were sent. If you can’t find it, ask whoever invited you for a new one.</p>
    <Button variant="tertiary" className={WIDE} onClick={() => setAt({ step: 'start' })}>Back</Button>
  </Door>;
  if (at.step === 'start') {
    const passkeys = passkeysSupported();
    return <Door address={address} title={`Join ${team}`}>
      <p className="text-body">{passkeys ? 'Is your work on GitHub? You may not need an invitation.' : 'Joining needs a passkey, which this browser can’t make. Open this page in Chrome, Edge, Firefox or Safari.'}</p>
      <div className="flex flex-col gap-2">
        {passkeys ? <Button variant="primary" className={WIDE} loading={busy} disabled={busy} onClick={() => { void goToGitHub(); }}>Continue with GitHub</Button> : null}
        {invitation}
      </div>
      <Problem>{error}</Problem>
      {signIn}
    </Door>;
  }
  const { answer } = at;
  if (answer.status === 'may') {
    const create = () => {
      if (busy) return;
      const pending = askToJoin(answer);
      setBusy(true);
      setError(null);
      pending.then((next) => setAt({ step: 'answered', answer: next }), (cause: unknown) => setError(stepUpErrorMessage(cause, 'Could not create the passkey. Try again.'))).finally(() => setBusy(false));
    };
    return <Door address={address} title={`You can join ${team}`}>
      <Projects projects={answer.projects} />
      <p className="text-body">Create a passkey to ask in. It is your fingerprint, face or a security key, and signs you in from then on.</p>
      <Button variant="primary" className={WIDE} loading={busy} disabled={busy} onClick={create}>Create passkey</Button>
      <Problem>{error}</Problem>
      <p className="text-caption text-muted-foreground">GitHub says you are <span className="font-mono">{answer.login}</span>.</p>
      {signIn}
    </Door>;
  }
  if (answer.status === 'waiting') return <Door address={address} title="You’re almost in">
    <p role="status" className="text-body">You’re in as soon as an Owner or Admin of the team has GitSpace open. This page goes on by itself.</p>
    <p className="text-body">You can close it. Come back to this address in this browser within seven days, and it goes on from here.</p>
    <p className="text-caption text-muted-foreground">You asked {formatRelativeTime(new Date(answer.since))}, as <span className="font-mono">{answer.login}</span> on GitHub.</p>
  </Door>;
  if (answer.status === 'in') return <Door address={address} title="You’re in">
    {answer.projects.length > 0 ? <Projects projects={answer.projects} /> : <p className="text-body">Your projects follow in a moment.</p>}
    <p className="text-body">Go in with the passkey you created.</p>
    <PasskeyButton label="Open GitSpace" onSignIn={onSignedIn} />
  </Door>;
  const { reason, login } = answer;
  const { title, text } = refusalText(answer);
  const retry = reason === 'unreachable' && login !== null;
  const again = reason === 'expired' || reason === 'cancelled' || reason === 'unreachable' || reason === 'passkey';
  return <Door address={address} title={title}>
    <p className="text-body">{text}</p>
    {login ? <p className="text-caption text-muted-foreground">GitHub says you are <span className="font-mono">{login}</span>.</p> : null}
    <div className="flex flex-col gap-2">
      {reason === 'member' ? <PasskeyButton label="Sign in with a passkey" onSignIn={onSignedIn} /> : null}
      {again ? <Button variant="primary" className={WIDE} loading={busy} disabled={busy} onClick={() => { void (retry ? ask() : goToGitHub()); }}>{retry ? 'Try again' : 'Continue with GitHub'}</Button> : null}
      {reason === 'member' || again ? null : invitation}
      {again || reason === 'off' ? null : <Button variant="tertiary" className={WIDE} loading={busy} disabled={busy} onClick={() => { void goToGitHub(); }}>Use another GitHub account</Button>}
    </div>
    <Problem>{error}</Problem>
  </Door>;
}
