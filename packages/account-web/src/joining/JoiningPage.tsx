// The pages somebody new goes through after they joined (`settings.joining`), before they see anything else: one thing
// each, kept as it is done. What the team made a Must can't be skipped; the rest waits in the square. A page they have
// nothing to do on isn't there.
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import type { Joining, PlanEntry } from '@gitspace/protocol/onboarding';
import type { UserSettings } from '@gitspace/protocol';
import { Button, ThinkingIndicator } from '@gitspace/ui';
import { Check, LinkExternal01 } from '@untitledui/icons';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { glyph } from '../glyph.js';
import { useNeedsYouRead, useRefreshNeedsYou } from '../inbox/data.js';
import { liveNotices, liveState } from '../live-notices.js';
import { rpcClient } from '../rpc-client.js';
import { useSettingsNeeds } from '../settings/needs.js';
import { AskTheTeam, OwnProviders } from '../settings/own-providers.js';
import { valueOf } from '../settings/page-parts.js';
import { authorErrors, usePersonGitHub, type PersonGitHub } from '../settings/profile.js';
import { Field, FlowError, Hint, refusalOf, Row, RowField, Rows } from '../settings/team-kit.js';
import { named } from '../square/deck.js';
import { McpAddress } from '../square/McpAddress.js';
import { STANDALONE_PAGE } from '../standalonePage.js';
import { useSynchronizedResource, useViewer } from '../SynchronizationProvider.js';

const joiningSource = liveState('settings:joining', ['people', 'inference', 'needs-you'].map(accountLiveKey), (signal) => rpcClient.settings.joining.get({}, { signal }), liveNotices, false);
/** How often the MCP page asks whether an app connected: that sends no notice. */
const LOOK_AGAIN_MS = 4_000;

/** A page's name, where it is told of on another. */
export const PAGE_NAMES: Readonly<Record<string, string>> = { you: 'You', github: 'Your git', inference: 'Your providers', secrets: 'Your keys', mcp: 'GitSpace from your tools', ready: 'Ready', answer: 'A first answer', start: 'A first workspace' };

const Settled = ({ children }: { children: ReactNode }) => <span role="status" className="inline-flex items-center gap-1.5 text-body font-medium text-[color-mix(in_oklab,#22c55e_70%,var(--foreground))]"><Check width={15} height={15} strokeWidth={2.4} aria-hidden />{children}</span>;

/** The two fields of a commit's author, and GitHub, which fills them in. */
function GitPage({ github, git, onGit }: { github: PersonGitHub; git: UserSettings['git']; onGit(git: UserSettings['git']): void }) {
  const { person, busy } = github, token = person?.tokens[0];
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef({ git, onGit });
  latest.current = { git, onGit };
  const filled = useRef(false);
  useEffect(() => {
    if (token === undefined || filled.current || latest.current.git.authorEmail !== '') return;
    filled.current = true;
    void rpcClient.github.person.email({}).then((answer) => { if (answer.status === 'ok' && latest.current.git.authorEmail === '') latest.current.onGit({ ...latest.current.git, authorEmail: answer.value.email }); });
  }, [token]);
  const signIn = async () => {
    setLeaving(true); setError(null);
    const opened = await rpcClient.github.person.signIn({});
    if (opened.status === 'error') { setError(refusalOf(opened.error, 'Connect GitHub')); setLeaving(false); return; }
    window.location.assign(opened.value.url);
  };
  return <>
    {token ? <Rows label="GitHub"><Row title={`@${token.login}`} description="Your GitHub"><Settled>Connected</Settled></Row></Rows>
      : person === null && !github.error ? <Hint>Asking GitHub…</Hint>
      : person?.appName ? <div className="flex flex-col gap-1.5"><Button variant="primary" className="w-full justify-center" loading={leaving} disabled={leaving || busy !== null} onClick={() => void signIn()}>Connect GitHub</Button><Hint>Your email then comes from there, and your agents push as you.</Hint></div> : null}
    {error ?? github.error ? <FlowError>{error ?? github.error}</FlowError> : null}
    {!token && person?.appName ? <p className="text-center text-caption text-muted-foreground">Or type them</p> : null}
    <Field label="Name" autoComplete="name" value={git.authorName} onChange={(authorName) => onGit({ ...git, authorName })} />
    <Field label="Email" type="email" autoComplete="email" value={git.authorEmail} onChange={(authorEmail) => onGit({ ...git, authorEmail })} />
  </>;
}

/** The keys their projects ask them for. */
function KeysPage({ done, onChanged }: { done: boolean; onChanged(): void }) {
  const { rows, waiting } = useSettingsNeeds(), refresh = useRefreshNeedsYou(), read = useNeedsYouRead();
  const asked = rows.filter(({ ask }) => ask !== null), told = waiting.filter(({ id }) => id.startsWith('mine:'));
  return <>
    <div className="flex flex-col divide-y divide-border">{asked.map((need) => need.ask === null ? null : <KeyRow key={need.id} name={need.ask.name} title={need.title} text={need.text} note={need.note} ask={need.ask} none={need.more !== null} onChanged={async () => { await refresh(); onChanged(); }} />)}</div>
    {told.map((need) => <Hint key={need.id}>{need.text}</Hint>)}
    {asked.length + told.length > 0 ? null : done ? <Settled>All saved</Settled> : read === 'failed' ? <><FlowError>GitSpace couldn’t read what your projects ask for.</FlowError><div><Button variant="tertiary" size="compact" onClick={() => void refresh()}>Try again</Button></div></> : <Hint>Reading what is asked…</Hint>}
  </>;
}
function KeyRow({ name, title, text, note, ask, none, onChanged }: { name: string; title: string; text: string; note: string | null; ask: { projectId: string; name: string }; none: boolean; onChanged(): Promise<void> }) {
  const [value, setValue] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const run = async (what: string, call: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await call(); await onChanged(); } catch (cause) { setError(refusalOf(cause, what)); } finally { setBusy(false); }
  };
  return <form aria-label={title} className="flex flex-col gap-2 py-3 first:pt-0" onSubmit={(event) => { event.preventDefault(); if (value) void run(`Save your ${name}`, () => valueOf(rpcClient.secrets.personal.set({ ...ask, value }))); }}>
    <div className="[overflow-wrap:anywhere]"><p className="text-body font-medium text-foreground">{title}</p>{note ? <p className="text-caption text-foreground">{note}</p> : null}<p className="text-caption text-muted-foreground">{text}</p></div>
    <div className="flex flex-wrap items-start gap-2">
      <RowField className="min-w-44 flex-1" type="password" label={name} placeholder="Paste it here" value={value} error={error} onChange={(next) => { setValue(next); setError(null); }} />
      <Button type="submit" variant="primary" disabled={busy || !value}>Save</Button>
      {none ? <Button type="button" variant="ghost" disabled={busy} onClick={() => void run('Say that you have none', () => valueOf(rpcClient.secrets.personal.decline({ ...ask, note: '' })))}>I have none</Button> : null}
    </div>
  </form>;
}

/** A step of the team's own. */
export function OwnStep({ entry, done, onDone }: { entry: PlanEntry; done: boolean; onDone(done: boolean): void }) {
  return <>
    {entry.link === null ? null : <div><Button variant="tertiary" trailingIcon={glyph(LinkExternal01)} asChild><a href={entry.link} target="_blank" rel="noopener noreferrer">Open {new URL(entry.link).host}</a></Button></div>}
    <label className="flex min-h-9 items-center gap-2 text-body font-medium text-foreground"><input type="checkbox" className="size-4" checked={done} onChange={(event) => onDone(event.target.checked)} />I’ve done it</label>
  </>;
}

export type JoinedTo = { kind: 'board' } | { kind: 'workspace'; projectId: string; workspaceId: string } | { kind: 'create' };
export interface JoiningPageProps {
  settings: UserSettings; projects: readonly { id: string; name: string }[];
  /** They may start a workspace now. */
  creates: boolean;
  /** Reads the settings again. */
  onSettings(): Promise<void>;
  /** They are through, and go on to one of these. */
  onDone(to: JoinedTo): void;
}
export function JoiningPage(props: JoiningPageProps) {
  const read = useSynchronizedResource('settings:joining', joiningSource), view = read.value ?? null;
  const refresh = useCallback(async () => { await read.refetch(); }, [read.refetch]);
  // Through already, in another tab: this one's settings are from before.
  const over = read.value === null, { onSettings } = props;
  useEffect(() => { if (over) void onSettings(); }, [over]);
  if (view === null) return <main className={`${STANDALONE_PAGE} items-center justify-center gap-3 px-6`}>
    {read.transportError ? <><FlowError>{refusalOf(read.transportError, 'Read what to set up')}</FlowError><Button variant="tertiary" onClick={() => void refresh()}>Try again</Button></> : <ThinkingIndicator />}
  </main>;
  return <Pages {...props} view={view} refresh={refresh} />;
}

function Pages({ view, refresh, settings, projects, creates, onSettings, onDone }: JoiningPageProps & { view: Joining; refresh(): Promise<void> }) {
  const viewer = useViewer(), owner = viewer?.owner.name ?? 'The team', team = viewer?.team ?? 'your team';
  const [at, setAt] = useState(view.at), index = Math.max(0, view.pages.findIndex(({ id }) => id === at)), page = view.pages[index];
  const [name, setName] = useState(settings.profile.displayName);
  const [git, setGit] = useState<UserSettings['git']>({ authorName: settings.git.authorName || settings.profile.displayName, authorEmail: settings.git.authorEmail });
  const [ticked, setTicked] = useState<Readonly<Record<string, boolean>>>({});
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const github = usePersonGitHub(rpcClient), heading = useRef<HTMLHeadingElement>(null);
  const id = page?.id ?? 'you';
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [id]);
  useEffect(() => {
    if (id !== 'mcp' || page?.done) return;
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, LOOK_AGAIN_MS);
    return () => window.clearInterval(timer);
  }, [id, page?.done, refresh]);
  if (page === undefined) return null;
  const done = id === 'you' ? name.trim() !== '' : id === 'github' ? (github.person?.tokens.length ?? 0) > 0 || authorErrors(git) === null : page.own ? ticked[id] ?? page.done : page.done;

  const go = (to: number) => { const next = view.pages[to]; if (next === undefined) return; setAt(next.id); setError(null); void rpcClient.settings.joining.set({ kind: 'at', page: next.id }); };
  /** Saves what was typed on this page, if anything changed. */
  const save = async () => {
    const profile = { ...settings.profile, displayName: name.trim() }, author = id === 'github' && authorErrors(git) === null ? { authorName: git.authorName.trim(), authorEmail: git.authorEmail.trim() } : settings.git;
    if (profile.displayName === settings.profile.displayName && author.authorName === settings.git.authorName && author.authorEmail === settings.git.authorEmail) return;
    await valueOf(rpcClient.settings.update({ expectedRevision: settings.revision, onboardingComplete: settings.onboardingComplete, profile, git: author, defaults: settings.defaults }));
    if (id === 'you' && git.authorName === settings.profile.displayName) setGit({ ...git, authorName: profile.displayName });
    await onSettings();
  };
  const act = async (what: string, call: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await call(); } catch (cause) { setError(refusalOf(cause, what)); } finally { setBusy(false); }
  };
  const next = () => void act('Save this', async () => { await save(); go(index + 1); void refresh(); });
  const finish = (to: JoinedTo) => void act('Go on', async () => { await valueOf(rpcClient.settings.joining.set({ kind: 'finish' })); onDone(to); await onSettings(); });
  const tick = (step: string, is: boolean) => { setTicked((now) => ({ ...now, [step]: is })); void act('Keep that', async () => { await valueOf(rpcClient.settings.joining.set({ kind: 'tick', id: step, done: is })); await refresh(); }); };

  const left = view.pages.filter((entry) => !entry.done && !(ticked[entry.id] ?? false) && entry.id !== 'ready' && !entry.must);
  const { workspace } = view;
  const [title, text, body] = ((): [string, string, ReactNode] => {
    if (page.own) return [page.own.title, `${page.own.text ? `${page.own.text.replace(/([^.!?])$/u, '$1.')} ` : ''}${page.own.by.name} asks you to do this.`, <OwnStep entry={page.own} done={done} onDone={(is) => tick(id, is)} />];
    switch (id) {
      case 'you': return ['You', 'This is how the others see you.', <Field label="Your name" autoComplete="name" value={name} onChange={setName} onEnter={() => { if (done && !busy) next(); }} />];
      case 'github': return ['Your git', 'Agents commit as you. This is the name and email on their commits.', <GitPage github={github} git={git} onGit={setGit} />];
      case 'inference': return ['Your providers', `What your agents think with. ${team} doesn’t cover all of your projects, so connect your own.`, <>
        <OwnProviders projects={projects} onChanged={() => void refresh()} />
        {page.done && !view.asked ? null : <AskTheTeam owner={owner} asked={view.asked} onAsked={() => void refresh()} />}</>];
      case 'secrets': return ['Your keys', 'What your projects ask you for. Agents use them as you, and never see them.', <KeysPage done={page.done} onChanged={() => void refresh()} />];
      case 'mcp': return ['GitSpace from your tools', 'Ask what needs you, answer agents and start work from the app you have open anyway.', <>
        <McpAddress address={`${window.location.origin}/mcp`} />
        {page.done ? <Settled>Connected</Settled> : <Hint>This page notices when it is connected.</Hint>}</>];
      default: return [`You’re ready${name.trim() ? `, ${name.trim().split(/\s+/u)[0]}` : ''}`, view.works && workspace ? 'Two things to begin with. Either will do.' : view.starts ? 'Say what you’d like done, and an agent starts on it.' : 'You can read what the others work on.', <>
        <div className="flex flex-col gap-2">
          {view.works && workspace ? <Way title="Go to the workspace you were given" text="Its agent waits for you there" onClick={() => finish({ kind: 'workspace', ...workspace })} busy={busy} /> : null}
          {creates ? <Way title="Start something of your own" text="Say what you’d like done. An agent does it, and asks when it needs you" onClick={() => finish({ kind: 'create' })} busy={busy} /> : null}
        </div>
        {left.length ? <Hint>You skipped {named(left.map((entry) => `“${entry.own?.title ?? PAGE_NAMES[entry.id] ?? entry.id}”`))}. You find {left.length > 1 ? 'them' : 'it'} {window.innerWidth < 768 ? 'at the end of your Inbox' : 'in the square at the bottom left'}.</Hint> : null}</>];
    }
  })();
  const last = id === 'ready', must = page.must && !done;
  return <main data-joining={id} className={`${STANDALONE_PAGE} items-center overflow-y-auto px-4 pt-[max(1rem,8vh)] pb-[max(1.5rem,env(safe-area-inset-bottom))]`}>
    <div className="flex w-full max-w-[480px] flex-col">
      <header className="flex items-center justify-between pb-3 text-caption font-medium text-muted-foreground"><span className="font-semibold text-foreground">GitSpace</span><span className="tabular-nums">{index + 1} of {view.pages.length}</span></header>
      <div aria-hidden className="flex gap-1">{view.pages.map((entry, place) => <i key={entry.id} className={`h-1 flex-1 rounded-full ${place <= index ? 'bg-foreground' : 'bg-border'}`} />)}</div>
      <div className="flex min-h-72 flex-col gap-4 py-8">
        <div className="flex flex-col gap-1.5"><h1 ref={heading} tabIndex={-1} className="text-[26px] font-semibold leading-tight tracking-tight text-foreground outline-none [overflow-wrap:anywhere] [text-wrap:balance]">{title}</h1><p className="text-body text-muted-foreground [text-wrap:pretty]">{text}</p></div>
        {body}
        {error ? <FlowError>{error}</FlowError> : null}
      </div>
      <footer className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
        {index > 0 ? <Button variant="tertiary" disabled={busy} onClick={() => go(index - 1)}>Back</Button> : null}
        {/* The first page says what it needs itself. */}
        <span className="min-w-0 flex-1 text-right text-caption text-muted-foreground">{must && id !== 'you' ? `${page.own?.by.name ?? owner} asks you for this one.` : ''}</span>
        {last ? <Button variant={creates || view.works && workspace ? 'tertiary' : 'primary'} disabled={busy} onClick={() => finish({ kind: 'board' })}>Go to the Board</Button>
          : done || must ? <Button variant="primary" loading={busy} disabled={busy || !done} onClick={next}>Next</Button>
          : <Button variant="tertiary" disabled={busy} onClick={() => go(index + 1)}>Skip for now</Button>}
      </footer>
    </div>
  </main>;
}
function Way({ title, text, busy, onClick }: { title: string; text: string; busy: boolean; onClick(): void }) {
  return <button type="button" disabled={busy} onClick={onClick} className="flex flex-col gap-0.5 rounded-2xl border border-border bg-card px-4 py-3 text-left hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-60"><span className="text-body font-semibold text-foreground">{title}</span><span className="text-caption text-muted-foreground">{text}</span></button>;
}
