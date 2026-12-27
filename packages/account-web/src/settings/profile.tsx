// Who someone is, on one page: their name and appearance, the author of their commits, their GitHub, the SSH key their own
// machines use, and the Slack users who are them. One Save changes keeps the name, the author and the GitHub login;
// everything else acts at once. First-run setup draws the same sections in two of its steps, and a bot's Profile
// (`bot-settings.tsx`) the author's and the token's rows.
import { Button, InputCopy, Select, SelectContent, SelectItem, SelectTrigger } from '@gitspace/ui';
import { LinkExternal01 } from '@untitledui/icons';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { gitSpaceIdentity, userGitSettingsSchema, type UserSettings } from '@gitspace/protocol';
import { GitHubLoginSchema, type GitHubPerson, type GitHubPersonTokenKind, type GitHubPersonTokenView } from '@gitspace/protocol/github';
import { whyAccount } from '@gitspace/protocol/teams';
import { RuntimeGitIdentitySchema } from '@gitspace/protocol-runtime';
import { applyAppearance } from '../appearance.js';
import { glyph } from '../glyph.js';
import { formatRelativeTime } from '../relative-time.js';
import { navigateProductUrl, settingsForUrl, type SettingsPageId } from '../routes.js';
import { rpcClient } from '../rpc-client.js';
import type { SettingsPageProps } from './props.js';
import { useViewer } from '../SynchronizationProvider.js';
import { KeepCommitAuthor } from './first-steps.js';
import { PartIndex, SettingsCanvas, Term, useChangeLine, type SettingsHeading } from './frame.js';
import { SlackLinks } from './slack-link.js';
import { SquareRow } from './square-row.js';
import { FlowDialog, FlowError, Hint, Row, RowField, Rows, Section, refusalOf } from './team-kit.js';

const LOGIN_RULE = 'A GitHub login has letters, digits and hyphens, at most 39, and starts with a letter or digit.';
const APPEARANCES: ReadonlyArray<{ id: UserSettings['defaults']['appearance']; label: string }> = [
  { id: 'system', label: 'Follow the system' }, { id: 'light', label: 'Light' }, { id: 'dark', label: 'Dark' },
];

function openPage(page: SettingsPageId): void {
  navigateProductUrl(settingsForUrl(page, null));
}

// ── The author of commits ──

/** What a page's typed fields are wrong about, by field. */
export interface AuthorErrors { name?: string; email?: string }
/** Why `git` can't be a commit's author, by field; null when it can. */
export function authorErrors(git: UserSettings['git']): AuthorErrors | null {
  const name = git.authorName.trim() ? undefined : 'Type a name.';
  const email = git.authorEmail.trim() && userGitSettingsSchema.shape.authorEmail.safeParse(git.authorEmail).success ? undefined : 'Type a whole email address.';
  return name || email ? { name, email } : null;
}
export function AuthorRows({ git, onGit, errors }: { git: UserSettings['git']; onGit(git: UserSettings['git']): void; errors: AuthorErrors | null }) {
  return <Rows label="Commit author">
    <Row title="Author name"><RowField label="Author name" placeholder="Your name" value={git.authorName} error={errors?.name} onChange={(authorName) => onGit({ ...git, authorName })} /></Row>
    <Row title="Author email" description="GitHub shows a commit as someone’s when it knows this address."><RowField label="Author email" type="email" placeholder="you@example.com" value={git.authorEmail} error={errors?.email} onChange={(authorEmail) => onGit({ ...git, authorEmail })} /></Row>
  </Rows>;
}

/** The author of the viewer's commits: the one they set, else the one GitSpace makes of their profile (`own` false).
 * `git`: what the fields show, null while they show nothing. `github`: the viewer has a connected GitHub account. */
export function CommitsSection({ settings, git, onGit, onSame, errors, viewerEmail, github, onGitHubEmail }: {
  settings: UserSettings; git: UserSettings['git'] | null; onGit(git: UserSettings['git']): void; onSame(): void; errors: AuthorErrors | null; viewerEmail: string | null; github: boolean; onGitHubEmail(): Promise<void>;
}) {
  const viewer = useViewer();
  const [asking, setAsking] = useState(false);
  const made = viewer === null ? null : gitSpaceIdentity(viewer.principalId, settings.profile, window.location.host);
  const shown = git ?? (RuntimeGitIdentitySchema.safeParse({ name: settings.git.authorName, email: settings.git.authorEmail }).success ? settings.git : null);
  return <Section part="git" title="On your commits" description={<>On commits from messages you send, and in workspaces you’re <Term of="driving">driving</Term>.</>}>
    {shown ? <>
      <AuthorRows git={shown} onGit={onGit} errors={errors} />
      <div><Button variant="tertiary" size="compact" onClick={onSame}>Use my profile’s instead</Button></div>
    </> : <>
      <Rows label="Commit author"><Row title="Same as your profile" description={made ? <>{made.name} <span className="font-mono">{made.email}</span></> : null}>
        <Button variant="tertiary" size="compact" aria-label="Change the name and email on your commits" onClick={() => onGit({ authorName: settings.profile.displayName, authorEmail: viewerEmail ?? '' })}>Change</Button>
      </Row></Rows>
      <Hint>GitHub doesn’t know this address, so it can’t show these commits as yours.</Hint>
      {github ? <div><Button variant="tertiary" size="compact" loading={asking} disabled={asking} onClick={() => { setAsking(true); void onGitHubEmail().finally(() => setAsking(false)); }}>Use your GitHub email</Button></div> : null}
    </>}
    <KeepCommitAuthor />
  </Section>;
}

// ── GitHub ──

type PersonAnswer = Promise<{ status: 'ok'; value: GitHubPerson } | { status: 'error'; error: unknown }>;
/** GitHub's sign-in returned to this page: its `state` to finish, or why it was refused. Read once, then dropped from
 * the address. */
function takeSignIn(): { state: string | null; refused: string | null } {
  const url = new URL(window.location.href);
  const state = url.searchParams.get('github-sign-in');
  const refused = url.searchParams.get('github') === 'error' ? url.searchParams.get('message') ?? 'GitHub did not finish the sign-in.' : null;
  if (state === null && refused === null) return { state, refused };
  for (const name of ['github-sign-in', 'github', 'message']) url.searchParams.delete(name);
  window.history.replaceState(window.history.state, '', url.href);
  return { state, refused };
}

export interface PersonGitHub {
  /** Null until read. */
  person: GitHubPerson | null;
  /** The call under way. */
  busy: string | null;
  error: string | null;
  /** Makes one of the person's calls, and keeps what it answers; false when it was refused, which `error` then says. */
  run(operation: string, call: () => PersonAnswer): Promise<boolean>;
}
/** A person's or bot's own GitHub (`github.person.*`) through `client`. */
export function usePersonGitHub(client: typeof rpcClient): PersonGitHub {
  const [person, setPerson] = useState<GitHubPerson | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (operation: string, call: () => PersonAnswer): Promise<boolean> => {
    setBusy(operation);
    setError(null);
    const answer = await call();
    setBusy(null);
    if (answer.status === 'error') { setError(refusalOf(answer.error, operation)); return false; }
    setPerson(answer.value);
    return true;
  };
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const { state, refused } = takeSignIn();
    void run(state === null ? 'Read GitHub' : 'Connect GitHub', () => state === null ? client.github.person.get({}) : client.github.person.connect({ state }))
      .then(async (read) => {
        // A sign-in that can't be finished leaves what was connected before.
        if (!read && state !== null) { const kept = await client.github.person.get({}); if (kept.status === 'ok') setPerson(kept.value); }
        if (refused !== null) setError(refused);
      });
  }, [client]);
  return { person, busy, error, run };
}

function connectedAs(token: GitHubPersonTokenView): string {
  return `@${token.login} · connected ${formatRelativeTime(new Date(token.connectedAt))}`;
}
/** Asks before GitSpace forgets a connected token. `whose`: "your", or a bot's name in the possessive. */
function DisconnectDialog({ kind, whose, github, client, onDone, onClose }: { kind: GitHubPersonTokenKind; whose: string; github: PersonGitHub; client: typeof rpcClient; onDone(): void; onClose(): void }) {
  const signIn = kind === 'app-user';
  const disconnect = async () => {
    if (!await github.run('Disconnect GitHub', () => client.github.person.disconnect({ kind }))) return;
    onDone();
    onClose();
  };
  return <FlowDialog id="github-disconnect" title={signIn ? `Disconnect ${whose} GitHub sign-in?` : `Disconnect ${whose} token?`} onClose={onClose}
    footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="primary" loading={github.busy !== null} disabled={github.busy !== null} onClick={() => void disconnect()}>Disconnect</Button></>}>
    <p className="text-body text-foreground">GitSpace forgets it here. {signIn ? 'Agents reach GitHub with your token instead, if you saved one, or as the team’s App.' : 'Agents reach GitHub as the team’s App instead.'}</p>
    <Hint>GitHub keeps its side until you remove it there.</Hint>
    {github.error ? <FlowError>{github.error}</FlowError> : null}
  </FlowDialog>;
}

/** The row of a fine-grained token, which acts at once. `help`: what it is for, while there is none. */
export function TokenRow({ github, client, whose, help, onSaid, index }: { github: PersonGitHub; client: typeof rpcClient; whose: string; help: ReactNode; onSaid(text: string): void; index?: number }) {
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const saved = github.person?.tokens.find((entry) => entry.kind === 'fine-grained');
  const connect = async () => {
    if (!token.trim().startsWith('github_pat_')) { setError('Paste a token that starts with github_pat_.'); return; }
    if (await github.run('Connect the token', () => client.github.person.token.set({ token: token.trim() }))) { setToken(''); onSaid('The token is connected.'); }
  };
  return <Row index={index} title="Fine-grained token" description={saved ? connectedAs(saved) : help}>
    {saved ? <Button variant="tertiary" size="compact" aria-label="Disconnect the fine-grained token…" disabled={github.busy !== null} onClick={() => setAsking(true)}>Disconnect…</Button>
      : <span className="flex flex-wrap items-center gap-2">
        <RowField label="Fine-grained token" type="password" placeholder="github_pat_…" value={token} error={error} onChange={(value) => { setToken(value); setError(null); }} />
        <Button variant="tertiary" size="compact" loading={github.busy === 'Connect the token'} disabled={github.busy !== null || token.trim() === ''} onClick={() => void connect()}>Connect token</Button>
      </span>}
    {asking ? <DisconnectDialog kind="fine-grained" whose={whose} github={github} client={client} onDone={() => onSaid('The token is disconnected.')} onClose={() => setAsking(false)} /> : null}
  </Row>;
}

/** The viewer's GitHub. `login`: what they typed as their login, null while they typed nothing. `onSaveLogin` puts a
 * Save beside the field, where the page has no Save of its own. */
export function GitHubSection({ github, login, onLogin, loginError, onSaveLogin, onSaid }: {
  github: PersonGitHub; login: string | null; onLogin(login: string | null): void; loginError: string | null; onSaveLogin?(): void; onSaid(text: string): void;
}) {
  const viewer = useViewer();
  const [leaving, setLeaving] = useState(false);
  const [asking, setAsking] = useState(false);
  const [signInError, setSignInError] = useState<string | null>(null);
  const { person, busy } = github;
  const appUser = person?.tokens.find((entry) => entry.kind === 'app-user');
  const signIn = async () => {
    setLeaving(true);
    setSignInError(null);
    const opened = await rpcClient.github.person.signIn({});
    if (opened.status === 'error') { setSignInError(refusalOf(opened.error, 'Sign in with GitHub')); setLeaving(false); return; }
    window.location.assign(opened.value.url);
  };
  const mayCreateApp = viewer !== null && whyAccount(viewer.accountRole, 'account.source') === null;
  const error = signInError ?? (asking ? null : github.error);
  return <Section part="github" title="GitHub" description={person?.tokens.length ? 'What you send agents reaches GitHub as you, and only where you can push.' : 'Connect, and what you send agents reaches GitHub as you.'}>
    <Rows label="GitHub">
      <Row title="Sign in with GitHub" description={person === null ? 'Loading…' : appUser ? connectedAs(appUser) : person.appName ? `Through ${person.appName}, for the repositories it is installed on.`
        : `The team has no GitHub App to sign in with. ${mayCreateApp ? 'You can create one.' : `Ask ${viewer?.owner.name ?? 'an Owner'} to create one.`}`}>
        {appUser ? <Button variant="tertiary" size="compact" aria-label="Disconnect your GitHub sign-in…" disabled={busy !== null} onClick={() => setAsking(true)}>Disconnect…</Button>
          : person !== null && person.appName === null && mayCreateApp ? <Button variant="tertiary" size="compact" onClick={() => openPage('github')}>Create the App</Button>
          : <Button variant="tertiary" size="compact" loading={leaving} disabled={busy !== null || leaving || !person?.appName} onClick={() => void signIn()}>Sign in with GitHub</Button>}
      </Row>
      <TokenRow github={github} client={rpcClient} whose="your" onSaid={onSaid} help={<>For repositories the App doesn’t cover, and for the <code>gh</code> command. Make one in GitHub’s developer settings.</>} />
      <Row title="Your GitHub login" description={`Automations never answer what this login posts.${person?.source === 'app-owner' ? ' It owns the team’s App.' : ''}`}>
        {appUser && login === null && person?.login === appUser.login
          ? <span className="flex items-center gap-2 text-caption text-foreground">@{appUser.login}<Button variant="tertiary" size="compact" aria-label="Change your GitHub login" onClick={() => onLogin(appUser.login)}>Change</Button></span>
          : <span className="flex flex-wrap items-center gap-2">
            <RowField label="Your GitHub login" placeholder="your-login" value={login ?? person?.login ?? ''} error={loginError} onChange={onLogin} />
            {onSaveLogin ? <Button variant="tertiary" size="compact" disabled={busy !== null || login === null} onClick={onSaveLogin}>Save</Button> : null}
          </span>}
      </Row>
    </Rows>
    {error ? <FlowError>{error}</FlowError> : null}
    {asking ? <DisconnectDialog kind="app-user" whose="your" github={github} client={rpcClient} onDone={() => onSaid('Your GitHub sign-in is disconnected.')} onClose={() => setAsking(false)} /> : null}
  </Section>;
}
/** Why `login` can't be a GitHub login; null when it can, or is empty, which forgets it. */
function loginProblem(login: string | null): string | null {
  return login === null || login.trim() === '' || GitHubLoginSchema.safeParse(login.trim()).success ? null : LOGIN_RULE;
}
/** The author GitHub links to the account it gave `email`. */
function gitHubAuthor(settings: UserSettings, github: PersonGitHub, email: string): UserSettings['git'] {
  return { authorName: settings.profile.displayName.trim() || (github.person?.login ?? ''), authorEmail: email };
}

// ── The rest ──

/** The viewer's name and appearance. Picking an appearance saves it at once. */
export function YouSection({ settings, name, onName, nameError, onAppearance, more }: { settings: UserSettings; name: string; onName(name: string): void; nameError: string | null; onAppearance(appearance: UserSettings['defaults']['appearance']): void; /** Further rows. */ more?: ReactNode }) {
  return <Section part="you" title="You">
    <Rows label="You">
      <Row title="Display name" description="Shown on your machines and shared work."><RowField label="Display name" placeholder="Your name" value={name} error={nameError} onChange={onName} /></Row>
      <Row title="Appearance" description="It changes at once, on every machine.">
        <Select value={settings.defaults.appearance} onValueChange={(value) => { const picked = APPEARANCES.find((entry) => entry.id === value); if (picked) onAppearance(picked.id); }}>
          <SelectTrigger aria-label="Appearance" /><SelectContent>{APPEARANCES.map((entry, index) => <SelectItem key={entry.id} value={entry.id} index={index}>{entry.label}</SelectItem>)}</SelectContent>
        </Select>
      </Row>
      {more}
    </Rows>
  </Section>;
}

/** The SSH key the viewer's own machines use (`settings.git.get`): their first own machine makes it. Team machines use
 * the team's, on Team › GitHub. */
export function SshKeySection() {
  const [identity, setIdentity] = useState<{ generation: number; publicKey: string; fingerprint: string } | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void rpcClient.settings.git.get({}).then((result) => {
      if (result.status === 'error') setError(refusalOf(result.error, 'Read your SSH key'));
      else setIdentity(result.value);
    });
  }, []);
  return <Section part="ssh" title="SSH key" description="Your own machines reach Git hosts with it. Add it to your GitHub account as an authentication key.">
    {error ? <FlowError>{error}</FlowError>
      : identity === undefined ? <Hint>Loading…</Hint>
      : identity === null ? <Rows label="SSH key"><Row title="No SSH key of yours yet" description="The first machine of your own makes it."><Button variant="tertiary" size="compact" onClick={() => openPage('my-machines')}>Open Machines</Button></Row></Rows>
      : <div data-own-ssh-key={identity.fingerprint} className="flex flex-col gap-3">
        <Rows label="SSH key"><Row title="GitSpace Ed25519" description={<><span className="font-mono">{identity.fingerprint}</span> · generation {identity.generation}</>} /></Rows>
        <InputCopy value={identity.publicKey} label="Your public key" />
        <div><Button variant="tertiary" size="compact" trailingIcon={glyph(LinkExternal01)} asChild><a href="https://github.com/settings/ssh/new" target="_blank" rel="noopener noreferrer">Add it on GitHub</a></Button></div>
      </div>}
  </Section>;
}

const PARTS = [{ id: 'you', label: 'You' }, { id: 'git', label: 'On your commits' }, { id: 'github', label: 'GitHub' }, { id: 'ssh', label: 'SSH key' }, { id: 'slack', label: 'Slack' }];

/** You › Profile. What is typed stays here until Save changes, so a change that applies at once never saves it. */
export function ProfilePage({ heading, settings: kept, viewerEmail, onSave }: Pick<SettingsPageProps, 'settings' | 'viewerEmail' | 'onSave'> & { heading: SettingsHeading }) {
  // The appearance just picked, until it is saved.
  const [appearance, setAppearance] = useState<UserSettings['defaults']['appearance'] | null>(null);
  const settings = appearance === null ? kept : { ...kept, defaults: { ...kept.defaults, appearance } };
  const github = usePersonGitHub(rpcClient);
  const [name, setName] = useState<string | null>(null);
  const [git, setGit] = useState<UserSettings['git'] | null>(null);
  const [login, setLogin] = useState<string | null>(null);
  const [errors, setErrors] = useState<{ name: string | null; author: AuthorErrors | null; login: string | null }>({ name: null, author: null, login: null });
  const [saving, setSaving] = useState(false);
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Save your profile'));
  // An Undo pressed later puts its values back over the settings of that moment, with that moment's `onSave`: each one
  // saves over the revision it was made with.
  const latest = useRef({ settings, onSave });
  latest.current = { settings, onSave };
  const keep = (change: { displayName?: string; git?: UserSettings['git'] }) => {
    const now = latest.current;
    return now.onSave({ ...now.settings, profile: { ...now.settings.profile, displayName: change.displayName ?? now.settings.profile.displayName }, git: change.git ?? now.settings.git });
  };
  const keepLogin = async (value: string | null) => {
    const kept = await rpcClient.github.person.set({ login: value });
    if (kept.status === 'error') throw kept.error;
    await github.run('Read GitHub', async () => kept);
  };
  const before = { displayName: settings.profile.displayName, git: settings.git, login: github.person?.login ?? null, source: github.person?.source ?? null };
  const nameChanged = name !== null && name.trim() !== before.displayName;
  const gitChanged = git !== null && (git.authorName.trim() !== before.git.authorName || git.authorEmail.trim() !== before.git.authorEmail);
  const loginChanged = login !== null && login.trim() !== (before.login ?? '');

  const save = async () => {
    const wrong = { name: nameChanged && name.trim() === '' ? 'Type a name.' : null, author: gitChanged ? authorErrors(git) : null, login: loginProblem(login) };
    setErrors(wrong);
    if (wrong.name || wrong.author || wrong.login) return;
    setSaving(true);
    try {
      if (nameChanged || gitChanged) await keep({ ...(nameChanged ? { displayName: name.trim() } : {}), ...(gitChanged ? { git: { authorName: git.authorName.trim(), authorEmail: git.authorEmail.trim() } } : {}) });
      setName(null);
      setGit(null);
      if (loginChanged) await keepLogin(login.trim() === '' ? null : login.trim());
      setLogin(null);
      said('Your profile is saved.', async () => {
        if (nameChanged || gitChanged) await keep(before);
        // A login GitSpace took from the team's App was never saved.
        if (loginChanged) await keepLogin(before.source === 'settings' ? before.login : null);
      });
    } catch (error) { failed(refusalOf(error, 'Save your profile')); }
    finally { setSaving(false); }
  };
  /** Saves an author at once. */
  const signAs = async (author: UserSettings['git'], text: string) => {
    try {
      await keep({ git: author });
      setGit(null);
      said(text, () => keep({ git: before.git }));
    } catch (error) { failed(refusalOf(error, 'Save your commit author')); }
  };
  const pickAppearance = async (picked: UserSettings['defaults']['appearance']) => {
    setAppearance(picked);
    applyAppearance(picked);
    try { await onSave({ ...kept, defaults: { ...kept.defaults, appearance: picked } }); said('Appearance is saved.'); }
    catch (error) { applyAppearance(kept.defaults.appearance); failed(refusalOf(error, 'Save your appearance')); }
    finally { setAppearance(null); }
  };
  const takeGitHubEmail = async () => {
    const answer = await rpcClient.github.person.email({});
    if (answer.status === 'error') { failed(refusalOf(answer.error, 'Read your GitHub email')); return; }
    await signAs(gitHubAuthor(settings, github, answer.value.email), 'Your commits carry your GitHub email.');
  };
  const followProfile = () => {
    setGit(null);
    setErrors((now) => ({ ...now, author: null }));
    if (before.git.authorName || before.git.authorEmail) void signAs({ authorName: '', authorEmail: '' }, 'Your commits carry the name from your profile.');
  };
  return <SettingsCanvas {...heading} line={line}>
    <PartIndex parts={PARTS} action={<Button variant="primary" loading={saving} disabled={saving || !(nameChanged || gitChanged || loginChanged)} onClick={() => void save()}>Save changes</Button>} />
    <div className="flex flex-col gap-11">
      <YouSection settings={settings} name={name ?? before.displayName} nameError={errors.name} onName={(value) => { setName(value); setErrors((now) => ({ ...now, name: null })); }}
        onAppearance={(picked) => void pickAppearance(picked)} more={<SquareRow />} />
      <CommitsSection settings={settings} git={git} errors={errors.author} viewerEmail={viewerEmail} github={(github.person?.tokens.length ?? 0) > 0} onGitHubEmail={takeGitHubEmail} onSame={followProfile}
        onGit={(value) => { setGit(value); setErrors((now) => ({ ...now, author: null })); }} />
      <GitHubSection github={github} login={login} loginError={errors.login} onSaid={said} onLogin={(value) => { setLogin(value); setErrors((now) => ({ ...now, login: null })); }} />
      <SshKeySection />
      <SlackLinks onSaid={said} />
    </div>
  </SettingsCanvas>;
}

/** First-run setup's Git step: the same sections over the setup's own draft (`settings`), which its Continue saves. */
export function GitSetup({ settings, viewerEmail, onChange }: Pick<SettingsPageProps, 'settings' | 'viewerEmail' | 'onChange'>) {
  const github = usePersonGitHub(rpcClient);
  const [editing, setEditing] = useState(false);
  const [login, setLogin] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const saveLogin = async () => {
    if (login === null || loginProblem(login)) return;
    if (await github.run('Save your GitHub login', () => rpcClient.github.person.set({ login: login.trim() === '' ? null : login.trim() }))) { setLogin(null); setNotice('Your GitHub login is saved.'); }
  };
  const takeGitHubEmail = async () => {
    const answer = await rpcClient.github.person.email({});
    setError(answer.status === 'error' ? refusalOf(answer.error, 'Read your GitHub email') : null);
    if (answer.status === 'ok') onChange({ ...settings, git: gitHubAuthor(settings, github, answer.value.email) });
  };
  return <>
    <CommitsSection settings={settings} git={editing ? settings.git : null} errors={null} viewerEmail={viewerEmail} github={(github.person?.tokens.length ?? 0) > 0} onGitHubEmail={takeGitHubEmail}
      onGit={(git) => { setEditing(true); onChange({ ...settings, git }); }} onSame={() => { setEditing(false); onChange({ ...settings, git: { authorName: '', authorEmail: '' } }); }} />
    {error ? <FlowError>{error}</FlowError> : null}
    <GitHubSection github={github} login={login} onLogin={setLogin} loginError={loginProblem(login)} onSaveLogin={() => void saveLogin()} onSaid={setNotice} />
    {notice ? <p role="status" className="text-caption text-foreground">{notice}</p> : null}
    <SshKeySection />
  </>;
}
