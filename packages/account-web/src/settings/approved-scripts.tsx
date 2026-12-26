// Settings › Approved scripts: one list of the scripts the viewer sees, and the panel of the open one. You › Approved
// scripts is an Owner's or Admin's own; a Member's lists every script they see, since they have no Team page. Team ›
// Approved scripts lists the team's, every project's, and those of people and bots the viewer sees. A bot's page lists the
// bot's. The panel reads the version that waits, or else the one in use: what it runs, what it can reach, whom it is
// for, and its history; whoever may decide it does so there (`ScriptDecision`), and whoever keeps the script edits it,
// approves it for more people or stops it.
import { Badge, Button } from '@gitspace/ui';
import { useEffect, useState, type ReactNode } from 'react';
import { SCRIPT_USAGE_MAX, undeclaredVariables, widerScope, type ApprovedScriptView, type ScriptAsks, type ScriptReview, type ScriptScopeKind, type ScriptUsage, type ScriptVersionView } from '@gitspace/protocol/approved-scripts';
import { PROJECT_HOME_SCRIPT, type ProjectHomeResult } from '@gitspace/protocol/project-home';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import { EmptyState, StatusDot } from '../GitSpaceShell.js';
import { formatBytes } from '../inspector/artifact-upload.js';
import { formatRelativeTime } from '../relative-time.js';
import { SETTINGS_ITEM_PARAM, SETTINGS_PROJECT_PARAM, settingsUrl } from '../routes.js';
import { liveScriptActions, type RevokeInput, type ScriptActions } from '../scripts/script-actions.js';
import { allowedScopes, approvedFor, decidesScope, runners, ScopeChoice, ScriptDecision } from '../scripts/ScriptDecision.js';
import { Code, listed, ScriptReach, ScriptRuns, shortHash, unread, useScriptVersion } from '../scripts/ScriptVersion.js';
import type { SettingsPageProps } from './props.js';
import { useViewer } from '../SynchronizationProvider.js';
import { useDifference } from './difference.js';
import { TextArea } from './fields.js';
import { SettingsCanvas, Term, useChangeLine, useSettingsProject, type SettingsHeading } from './frame.js';
import { ItemList, ListBar, ListFilter, ListTabs, PanelSection, SidePanel, useOpenItem, type ListColumn, type ListItem } from './list.js';
import { useNeedsChange } from './needs.js';
import { Fold } from './page-parts.js';
import { PasskeyDialog } from './passkey-dialog.js';
import { ScopeBadge } from './scope.js';
import { personName } from './team-flows.js';
import { ActionDialog, Callout, ChoiceCards, FlowError, Hint, Pill, refusalOf, Row, Rows, Section, TypedName } from './team-kit.js';

type Named = { id: string; name: string };
type Scope = 'all' | 'yours' | 'team' | 'project' | 'people';
/** What the pages read: the scripts, the people who name them, what people asked, and what the viewer may approve now. */
interface Library { scripts: readonly ApprovedScriptView[]; people: readonly PersonView[]; asks: ScriptAsks; approvable: ReadonlySet<string> }
const NO_ASKS: ScriptAsks = { asks: [], stuck: [], blocked: [] };

function useLibrary(actions: ScriptActions): { library: Library | null; error: string | null; reload(): Promise<void>; keep(script: ApprovedScriptView): void } {
  const [library, setLibrary] = useState<Library | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = async () => {
    const [scripts, people, asks, approvable] = await Promise.all([actions.list(), actions.people(), actions.asks(), actions.approvable()]);
    if (typeof scripts === 'string') { setError(scripts); return; }
    const failed = [people, asks, approvable].find((read) => typeof read === 'string');
    setError(typeof failed === 'string' ? failed : null);
    setLibrary({ scripts, people: typeof people === 'string' ? [] : people, asks: typeof asks === 'string' ? NO_ASKS : asks, approvable: new Set(typeof approvable === 'string' ? [] : approvable) });
  };
  useEffect(() => { void reload(); }, [actions]);
  const keep = (script: ApprovedScriptView) => setLibrary((now) => now === null ? now : { ...now, scripts: [script, ...now.scripts.filter(({ id }) => id !== script.id)] });
  return { library, error, reload, keep };
}

/** The version agents run, the newest approved one; null when none is. */
const inUse = (script: ApprovedScriptView): ScriptVersionView | null => script.versions.find(({ state }) => state === 'approved') ?? null;
const waiting = (script: ApprovedScriptView): ScriptVersionView | null => script.versions.find(({ state }) => state === 'pending') ?? null;

/** Whose a script is, named. */
interface Belongs { whose: string; badge: ReactNode }
function belongsTo(script: ApprovedScriptView, viewerId: string | undefined, nameOf: (principalId: string) => string, projects: readonly Named[]): Belongs {
  if (script.scope === 'team') return { whose: 'Team', badge: <ScopeBadge whose="team" /> };
  if (script.scope === 'project') {
    const name = projects.find(({ id }) => id === script.scopeId)?.name ?? script.scopeId;
    return { whose: name, badge: <Badge color="teal">{name}</Badge> };
  }
  return script.scopeId === viewerId ? { whose: 'Yours', badge: <ScopeBadge whose="yours" /> } : { whose: nameOf(script.scopeId), badge: <ScopeBadge whose={{ name: nameOf(script.scopeId) }} /> };
}

/** A script's state in a word or two: whether agents run it, then what waits and on whom. `yours`: it waits for the
 * viewer. */
interface Status { text: string; yours: boolean }
function statusOf(script: ApprovedScriptView, { asks, approvable }: Pick<Library, 'asks' | 'approvable'>, viewerId: string | undefined, nameOf: (principalId: string) => string): Status[] {
  const use = inUse(script);
  const pending = waiting(script);
  const about = asks.asks.filter(({ scriptId }) => scriptId === script.id);
  const toMe = about.filter(({ state, from }) => state === 'open' && from.principalId !== viewerId);
  const helpSent = about.find(({ kind, from, state }) => kind === 'help' && from.principalId === viewerId && state === 'open');
  const asker = toMe.find(({ kind }) => kind === 'value');
  const wait: Status | null = pending === null ? null
    : approvable.has(script.id) ? { text: `Approve v${pending.n}`, yours: true }
      : toMe.some(({ kind }) => kind === 'check') ? { text: `Check v${pending.n}`, yours: true }
        : asker ? { text: `Answer ${asker.from.name}`, yours: true }
          : helpSent ? { text: `Asked ${listed(helpSent.to.map(({ name }) => name))}`, yours: false }
            : asks.stuck.some(({ scriptId }) => scriptId === script.id) ? { text: 'Stuck', yours: true }
              : { text: `Waiting for ${script.scope === 'team' ? 'an Owner' : script.scope === 'project' ? 'a Lead' : nameOf(script.scopeId)}`, yours: false };
  const now: Status | null = use ? { text: asks.blocked.includes(script.id) ? 'You can’t run it' : 'In use', yours: false }
    : wait ? null : { text: script.revokedAt !== null || script.versions[0]?.state === 'revoked' ? 'Stopped' : 'Not approved', yours: false };
  return [now, wait].filter((line) => line !== null);
}

interface ScriptItem extends ListItem, Belongs { script: ApprovedScriptView; status: readonly Status[]; secrets: readonly string[] }
type Flow = { kind: 'edit' | 'stop' | 'promote'; script: ApprovedScriptView; review: ScriptReview };

/** `whose`: the viewer's page, the team's, or a bot's, by its name. */
export function ScriptsPage({ whose, projects, heading, actions = liveScriptActions }: Pick<SettingsPageProps, 'projects'> & { whose: 'yours' | 'team' | { bot: string; name: string }; heading: SettingsHeading; actions?: ScriptActions }) {
  const viewer = useViewer();
  const { library, error, reload, keep } = useLibrary(actions);
  useNeedsChange(['approved-scripts', 'my-scripts'], () => void reload());
  const { project, picker } = useSettingsProject(projects);
  const { item: openId, open, close } = useOpenItem();
  const { line, said } = useChangeLine((cause) => refusalOf(cause, 'Undo the change'));
  const { button, answer } = useDifference(heading.learnMore);
  const [picked, setPicked] = useState<Scope>('all');
  const [filter, setFilter] = useState('');
  const [flow, setFlow] = useState<Flow | null>(null);
  const staff = viewer !== null && viewer.accountRole !== 'member';
  const bot = typeof whose === 'string' ? null : whose;
  // A page of one owner's scripts: a bot's, or the own page of someone who has a Team page too.
  const owner = bot ? bot.bot : whose === 'yours' && staff ? viewer.principalId : null;
  const nameOf = (principalId: string): string => {
    const found = library?.people.find((person) => person.principalId === principalId);
    return found ? personName(found) : principalId;
  };
  const items = library?.scripts.filter(({ scope, scopeId, versions }) => owner !== null ? scope === 'personal' && scopeId === owner
    : project === null || scope === 'team' || (scope === 'project' ? scopeId === project : versions.some(({ projectId }) => projectId === project))).map((script): ScriptItem => ({
    id: script.id, name: script.name, detail: script.description, script, ...belongsTo(script, viewer?.principalId, nameOf, projects),
    status: statusOf(script, library, viewer?.principalId, nameOf), secrets: (waiting(script) ?? inUse(script) ?? script.versions[0])?.manifest.secrets ?? [],
  })) ?? [];
  const query = filter.trim().toLowerCase();
  const found = items.filter((item) => [item.name, item.script.description, item.whose, ...item.secrets].join(' ').toLowerCase().includes(query));
  const tabs: readonly { id: Scope; label: string }[] = owner !== null ? [] : staff ? [{ id: 'all', label: 'All' }, { id: 'team', label: 'Team' }, { id: 'project', label: 'Projects' }, { id: 'people', label: 'Yours and bots’' }]
    : [{ id: 'all', label: 'All' }, { id: 'yours', label: 'Yours' }, { id: 'team', label: 'Team' }, { id: 'project', label: 'Project-only' }];
  const scope = tabs.some(({ id }) => id === picked) ? picked : 'all';
  const within = (id: Scope) => found.filter(({ script }) => id === 'all' || (id === 'yours' ? script.scope === 'personal' && script.scopeId === viewer?.principalId : script.scope === (id === 'people' ? 'personal' : id)));
  const mine = (item: ScriptItem) => item.status.some(({ yours }) => yours) ? 0 : 1;
  const shown = within(scope).sort((left, right) => mine(left) - mine(right) || left.name.localeCompare(right.name));
  const lines = (item: ScriptItem) => <div className="flex flex-col items-start gap-1">{item.status.map(({ text, yours }) => yours ? <Pill key={text} tone="amber">{text}</Pill>
    : <span key={text} className="inline-flex items-center gap-1.5">{text === 'In use' ? null : <StatusDot color="dim" />}{text}</span>)}</div>;
  const columns: ListColumn<ScriptItem>[] = [
    ...(owner === null ? [{ id: 'whose', label: 'Belongs to', width: 140, cell: (item: ScriptItem) => item.badge, by: (item: ScriptItem) => item.whose }] : []),
    // A narrow list has no Belongs to column, so whose it is sits under the status there.
    { id: 'status', label: 'Status', width: 135, stays: true, by: (item) => `${mine(item)}${item.status.map(({ text }) => text).join()}`, cell: (item) => <>{lines(item)}{owner === null ? <div className="hidden pt-1 @max-[620px]:block">{item.badge}</div> : null}</> },
    { id: 'secrets', label: 'Secrets', width: 150, by: (item) => item.secrets.join(), cell: (item) => item.secrets.length ? <span className="font-mono text-caption" title={item.secrets.join(', ')}>{item.secrets.join(', ')}</span> : 'None' },
  ];
  const at = library?.scripts.find(({ id }) => id === openId);
  const changed = (text: string, script: ApprovedScriptView | null) => {
    setFlow(null);
    if (script) keep(script);
    said(text);
    void reload();
    if (script && script.id !== openId) open(script.id);
  };
  const empty = owner !== null || scope === 'yours'
    ? bot ? <EmptyState title={`${bot.name} has no scripts of its own yet.`} description="Its sponsor is asked when its agent needs one." />
      : <EmptyState title="No scripts of your own yet." description="An agent asks you when it needs one." />
    : <EmptyState title="Nothing to do yet." description="When an agent needs a secret, it submits a script, and you may be asked to approve it here." />;
  return <SettingsCanvas {...heading} description={<>{heading.description} {button}</>} learnMore={undefined} picker={owner === null ? picker : undefined} line={line}
    panel={at && viewer ? <ScriptPanel key={at.id} script={at} viewerId={viewer.principalId} library={library} belongs={belongsTo(at, viewer.principalId, nameOf, projects)} nameOf={nameOf} actions={actions}
      onDone={changed} onFlow={setFlow} line={line} onClose={close} /> : null}>
    {answer}
    {error ? <div className="mb-3 flex flex-wrap items-center gap-2"><FlowError>{error}</FlowError><Button variant="tertiary" size="compact" onClick={() => void reload()}>Try again</Button></div> : null}
    <ListBar>
      {library && tabs.length ? <ListTabs<Scope> label="Belongs to" tabs={tabs.map((tab) => ({ ...tab, count: within(tab.id).length }))} current={scope} onPick={setPicked} /> : null}
      <ListFilter rows={items.length} value={filter} onChange={setFilter} label="Filter scripts" />
    </ListBar>
    {library === null ? error ? null : <Hint>Loading approved scripts…</Hint>
      : shown.length ? <ItemList label="Approved scripts" nameLabel="Script" mono columns={columns} groups={[{ title: null, items: shown }]} openId={openId} onOpen={open} />
        : query ? <EmptyState title={`No script matches “${filter.trim()}”`} action={<Button variant="tertiary" size="compact" onClick={() => setFilter('')}>Clear filter</Button>} /> : empty}
    {whose === 'team' && library ? <div className="mt-3"><Hint>Other people’s own scripts aren’t listed here, unless they ask you about one.</Hint></div> : null}
    {flow?.kind === 'edit' ? <EditDialog script={flow.script} actions={actions} onDone={changed} onClose={() => setFlow(null)} /> : null}
    {flow?.kind === 'stop' ? <StopDialog script={flow.script} actions={actions} onDone={changed} onClose={() => setFlow(null)} /> : null}
    {flow?.kind === 'promote' ? <PromoteDialog script={flow.script} review={flow.review} others={library?.scripts ?? []} actions={actions} onDone={changed} onClose={() => setFlow(null)} /> : null}
  </SettingsCanvas>;
}

const widerScopes = (script: ApprovedScriptView, review: ScriptReview): ScriptScopeKind[] => allowedScopes(review).filter((scope) => widerScope(scope, script.scope));

function ScriptPanel({ script, viewerId, library, belongs, nameOf, actions, onDone, onFlow, line, onClose }: {
  script: ApprovedScriptView; viewerId: string; library: Library | null; belongs: Belongs; nameOf(principalId: string): string; actions: ScriptActions;
  onDone(text: string, script: ApprovedScriptView | null): void; onFlow(flow: Flow): void; line: ReactNode; onClose(): void;
}) {
  const use = inUse(script);
  const pending = waiting(script);
  const version = pending ?? use ?? script.versions[0];
  const read = useScriptVersion(script.id, version?.n ?? null, actions);
  // The version as the list last read it can be newer than the review.
  const review = read.review?.n === version?.n ? read.review : null;
  const panel = { id: script.id, title: script.name, mono: true, badge: belongs.badge, detail: <span>The agent says: {script.description}</span>, line, onClose };
  if (version === undefined || review === null) return <SidePanel {...panel}>{read.error ? <FlowError>{read.error}</FlowError> : <Hint>Loading the script…</Hint>}</SidePanel>;
  const sponsor = library?.people.find(({ principalId }) => principalId === script.scopeId)?.bot?.sponsor?.principalId;
  // Who keeps a script edits and stops it: whose it is or their bot's sponsor, else whoever decides its scope.
  const keeps = script.revokedAt === null && (script.scope === 'personal' ? script.scopeId === viewerId || sponsor === viewerId : decidesScope(review, script.scope));
  const lacks = use && !pending && library?.asks.blocked.includes(script.id) ? review.secrets.find(({ refusal }) => refusal !== null) : undefined;
  const wider = use && !pending ? widerScopes(script, review) : [];
  const gate = wider.length ? unread(read) : null;
  const ownerName = script.scope === 'personal' && script.scopeId !== viewerId ? nameOf(script.scopeId) : null;
  const forNow = script.scope === 'team' ? 'Agents in every project.' : script.scope === 'project' ? `Every agent in ${belongs.whose}.`
    : ownerName === null ? <>Only your agents, in <Term of="workspace">workspaces</Term> you’re <Term of="driving">driving</Term>.</> : `Only ${ownerName}’s agents, in workspaces ${ownerName} is driving.`;
  return <ScriptDecision read={read} review={review} version={version} actions={actions} onDone={onDone}>{({ callouts, who, footer, missing, decides }) => <SidePanel {...panel} footer={footer || keeps || wider.length ? <>
    {footer}
    {pending || !use ? null : <>
      {keeps ? <Button variant="tertiary" size="compact" onClick={() => onFlow({ kind: 'edit', script, review })}>Edit…</Button> : null}
      {wider.length ? <Button variant="tertiary" size="compact" disabled={gate !== null} onClick={() => onFlow({ kind: 'promote', script, review })}>Approve for more people…</Button> : null}
      {gate === null ? null : <span data-script-gate="" className="text-caption text-muted-foreground [overflow-wrap:anywhere]">{gate}</span>}
    </>}
    {keeps && use ? <Button variant="ghost" size="compact" className="ml-auto text-destructive" onClick={() => onFlow({ kind: 'stop', script, review })}>Stop agents running it…</Button> : null}
  </> : undefined}>
    {callouts}
    {lacks ? <Callout title="Your agents can’t run it."><span>It needs {lacks.name}, which {lacks.rule === null ? `isn’t set in ${review.projectName}` : 'you can’t use'}.</span></Callout> : null}
    <ScriptRuns read={read} review={review} version={version} decides={decides || wider.length > 0} />
    <ScriptReach review={review} version={version} missing={missing} />
    {who ?? <PanelSection title="Who it is for"><p>{script.revokedAt !== null ? `Nobody. ${nameOf(script.revokedBy ?? '')} stopped it ${formatRelativeTime(new Date(script.revokedAt))}.` : forNow}</p>
      {script.revokeReason ? <Hint>“{script.revokeReason}”</Hint> : null}
      {use && !pending && !keeps && script.scope !== 'personal' ? <Hint>{script.scope === 'team' ? 'An Owner or an Admin' : `A Lead of ${belongs.whose}, an Owner or an Admin`} can change or stop it.</Hint> : null}</PanelSection>}
    <Fold label="History"><History script={script} nameOf={nameOf} actions={actions} /></Fold>
  </SidePanel>}</ScriptDecision>;
}

const STATE: Readonly<Record<ScriptVersionView['state'], string>> = { pending: 'Waiting', approved: 'Approved, until you stop it', declined: 'Declined', changes: 'Changes asked', revoked: 'Stopped' };
const DECIDED: Readonly<Record<ScriptVersionView['state'], string>> = { pending: 'submitted', approved: 'approved', declined: 'declined', changes: 'sent back', revoked: 'approved' };
const RUN_STATE: Readonly<Record<ScriptUsage['state'], string>> = { 'waiting-sponsor': 'Waiting for its sponsor', running: 'Running', paused: 'Paused', ended: 'Ended', failed: 'Failed', refused: 'Refused' };

/** How long a run took ("2m 5s"), or that it hasn't ended. */
function duration(run: ScriptUsage): string {
  if (run.endedAt === null) return 'Not ended';
  const seconds = Math.max(0, Math.round((Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** What a run made for the project home: its size and the commits it ran on, or that new workspaces keep the last one;
 * and the end of what it printed. */
function HomeResult({ runId, result }: { runId: string; result: ProjectHomeResult }) {
  const { made } = result;
  const commits = Object.values(result.commits).map((commit) => commit.slice(0, 7)).join(', ');
  return <div data-script-home={runId} className="col-span-2 flex flex-col gap-1 text-caption text-muted-foreground">
    <span>{made ? `New workspaces there start with ${formatBytes(made.bytes)} in ${made.files.toLocaleString()} ${made.files === 1 ? 'file' : 'files'}, made from ${commits}.`
      : `Changed nothing: new workspaces there keep what the last good run made, if there was one.${result.error ? ` Why: ${result.error}` : ''}`}</span>
    {result.output ? <Fold label="Output"><Code>{result.output}</Code></Fold> : null}
  </div>;
}

/** Every version with what it ran, and the last runs in projects the viewer sees. */
function History({ script, nameOf, actions }: { script: ApprovedScriptView; nameOf(principalId: string): string; actions: ScriptActions }) {
  const [version, setVersion] = useState<number | null>(null);
  const [runs, setRuns] = useState<readonly ScriptUsage[] | string | null>(null);
  useEffect(() => {
    let live = true;
    void actions.usage(script.id).then((found) => { if (live) setRuns(found); });
    return () => { live = false; };
  }, [script, actions]);
  const use = inUse(script);
  return <>
      <h4 className="text-caption font-medium text-muted-foreground">Versions</h4>
      <ul className="flex flex-col gap-2 text-body">{script.versions.map((entry) => <li key={entry.n} data-script-version={entry.n} className="flex flex-col gap-1">
        <span className="flex flex-wrap items-baseline justify-between gap-x-3">
          <button type="button" className="rounded-sm text-left underline underline-offset-2" aria-expanded={version === entry.n} onClick={() => setVersion(version === entry.n ? null : entry.n)}>v{entry.n} · {entry === use ? 'In use' : STATE[entry.state]}</button>
          <span className="text-caption text-muted-foreground">{DECIDED[entry.state]} by {nameOf(entry.decidedBy ?? entry.submittedBy)}, {formatRelativeTime(new Date(entry.decidedAt ?? entry.submittedAt))}</span></span>
        {entry.note ? <Hint>“{entry.note}”</Hint> : null}
        {version === entry.n ? <><Code>{entry.body}</Code>
          <Hint>Submitted by {nameOf(entry.submittedBy)}{entry.submittedVia ? ` (${entry.submittedVia})` : ''}. Content <span className="font-mono">{shortHash(entry.contentHash)}</span></Hint></> : null}
      </li>)}</ul>
      <h4 className="text-caption font-medium text-muted-foreground">Runs</h4>
      {runs === null ? <Hint>Reading its runs…</Hint> : typeof runs === 'string' ? <FlowError>{runs}</FlowError> : runs.length === 0 ? <Hint>No runs yet in the projects you can see.</Hint> : <>
        <ul data-script-runs="" className="flex flex-col gap-2 text-body">{runs.map((run) => <li key={run.runId} data-script-run={run.runId} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3">
          <span className="truncate">{run.home ? `GitSpace, as ${run.by.name}` : run.by.name}, v{run.n}</span><span>{run.state === 'failed' || run.state === 'refused' || (run.exitCode ?? 0) !== 0 ? <span className="inline-flex items-center gap-1.5"><StatusDot color="red" />{run.state === 'ended' ? 'Failed' : RUN_STATE[run.state]}</span> : RUN_STATE[run.state]}{run.exitCode === null ? '' : `, exit code ${run.exitCode}`}</span>
          <span className="truncate text-caption text-muted-foreground">{run.home ? run.home.machine : run.workspace.name}</span><span className="text-right text-caption text-muted-foreground" title={new Date(run.startedAt).toLocaleString()}>{formatRelativeTime(new Date(run.startedAt))} · {duration(run)}</span>
          {run.home?.result ? <HomeResult runId={run.runId} result={run.home.result} /> : null}
        </li>)}</ul>
        {runs.length >= SCRIPT_USAGE_MAX ? <Hint>The last {SCRIPT_USAGE_MAX} runs.</Hint> : null}
      </>}
  </>;
}

type Done = (text: string, script: ApprovedScriptView | null) => void;
const kept = (script: ApprovedScriptView) => ({ scriptId: script.id, scope: script.scope, ...(script.scope === 'project' ? { projectId: script.scopeId } : {}) });

/** A new body for the script: another version that waits for approval while agents run the one in use. */
function EditDialog({ script, actions, onDone, onClose }: { script: ApprovedScriptView; actions: ScriptActions; onDone: Done; onClose(): void }) {
  const base = inUse(script) ?? script.versions[0];
  const [body, setBody] = useState(base?.body ?? '');
  if (base === undefined) return null;
  const { secrets, inputs } = base.manifest;
  return <ActionDialog id="script-edit" title={`Edit ${script.name}`} description={`Saving makes v${(script.versions[0]?.n ?? 0) + 1}, which needs approval. Agents run v${base.n} until then.`} label="Submit for approval" ready={body.trim() !== ''} onClose={onClose} act={async () => {
    if (body.trim() === base.body.trim()) return `Nothing changed: it is the same as v${base.n}.`;
    const extra = undeclaredVariables({ body, manifest: base.manifest });
    if (extra.length) return `It reads ${listed(extra.map((name) => `$${name}`))}, which ${extra.length > 1 ? 'aren’t' : 'isn’t'} among its secrets or inputs. An agent has to submit that.`;
    const edited = await actions.edit({ ...kept(script), body });
    if (typeof edited === 'string') return edited;
    onDone(`${script.name} v${waiting(edited)?.n ?? ''} is waiting for approval.`, edited);
    return null;
  }}>
    <TextArea label="What it runs" rows={8} value={body} onChange={setBody} />
    <Hint>Its secrets ({secrets.join(', ') || 'none'}), inputs ({inputs.map(({ name }) => name).join(', ') || 'none'}) and the files it runs stay as they are.</Hint>
  </ActionDialog>;
}

/** Stops one approved version or the whole script, with its typed name and a passkey. */
function StopDialog({ script, actions, onDone, onClose }: { script: ApprovedScriptView; actions: ScriptActions; onDone: Done; onClose(): void }) {
  const approved = script.versions.filter(({ state }) => state === 'approved');
  const [what, setWhat] = useState(approved.length > 1 ? String(approved.at(-1)?.n ?? 'all') : 'all');
  const [typed, setTyped] = useState('');
  const all = what === 'all';
  const input: RevokeInput = { ...kept(script), ...(all ? {} : { n: Number(what) }) };
  return <PasskeyDialog id="script-stop" title={`Stop agents running ${script.name}?`} label="Stop with passkey" procedure="scripts.revoke" input={typed.trim() === script.name ? input : null} onClose={onClose} act={async (proof) => {
    const stopped = await actions.revoke(input, proof);
    if (typeof stopped === 'string') return stopped;
    onDone(all ? `Agents can’t run ${script.name} any more.` : `v${what} of ${script.name} is stopped.`, stopped);
    return null;
  }}>
    <ChoiceCards label="What stops" value={what} onChange={setWhat} choices={[
      ...approved.map(({ n }) => ({ id: String(n), title: `Only v${n}`, detail: approved.length > 1 ? `Agents use v${approved.find((other) => other.n !== n)?.n ?? ''} from then on` : 'It is the only approved version, so agents can’t run the script until a new one is approved' })),
      { id: 'all', title: 'The whole script', detail: `Every approved version stops${waiting(script) ? ', and the waiting one is declined' : ''}. An agent that asks for it is told who stopped it` },
    ]} />
    <p className="text-body text-foreground">Runs already going finish. You can’t bring a stopped version back; an agent has to submit it again.</p>
    <TypedName name={script.name} value={typed} onChange={setTyped} />
  </PasskeyDialog>;
}

/** Approves the version in use for a wider scope: a copy lands in that scope's script of the same name, and this one
 * stays. */
function PromoteDialog({ script, review, others, actions, onDone, onClose }: { script: ApprovedScriptView; review: ScriptReview; others: readonly ApprovedScriptView[]; actions: ScriptActions; onDone: Done; onClose(): void }) {
  const scopes = widerScopes(script, review);
  const [picked, setPicked] = useState(scopes[0]);
  const version = script.versions.find(({ n }) => n === review.n);
  if (picked === undefined || version === undefined) return null;
  const input = { scriptId: script.id, n: version.n, versionHash: version.versionHash, scope: picked, revokeOld: false, ...(picked === 'project' ? { projectId: version.projectId } : {}) };
  const there = others.find((other) => other.name === script.name && other.scope === picked && other.scopeId === (picked === 'project' ? version.projectId : ''));
  const label = approvedFor(picked, review);
  return <PasskeyDialog id="script-promote" title={`Approve ${script.name} v${version.n} for more people`} description="A copy is approved for them. This one stays as it is." label="Approve with passkey" procedure="scripts.approve" input={input} onClose={onClose} act={async (proof) => {
    const landed = await actions.approve(input, proof);
    if (typeof landed === 'string') return landed;
    onDone(`${script.name} is approved for ${label}. ${runners(picked, review)} can run it.`, landed);
    return null;
  }}>
    <ScopeChoice review={review} scopes={scopes} scope={picked} onPick={setPicked} />
    {there ? <Hint>{picked === 'team' ? 'The team' : review.projectName} already has {script.name}. This becomes its v{(there.versions[0]?.n ?? 0) + 1}.</Hint> : null}
  </PasskeyDialog>;
}

/** A project's approved scripts, in its Environment: each leads to its panel in Settings › Approved scripts. */
export function ProjectScriptsSection({ projectId, projectName, actions = liveScriptActions }: { projectId: string; projectName: string; actions?: ScriptActions }) {
  const viewer = useViewer();
  const { library, error } = useLibrary(actions);
  const scripts = library?.scripts.filter(({ scope, scopeId }) => scope === 'project' && scopeId === projectId) ?? [];
  const url = settingsUrl(viewer !== null && viewer.accountRole !== 'member' ? 'approved-scripts' : 'my-scripts');
  url.searchParams.set(SETTINGS_PROJECT_PARAM, projectId);
  const linkTo = (id: string) => { const to = new URL(url); to.searchParams.set(SETTINGS_ITEM_PARAM, id); return to.href; };
  return <Section title="Approved scripts" scope="Project" description={`Commands every agent in ${projectName} may run. They can use secrets without seeing them.`}>
    {error ? <FlowError>{error}</FlowError> : library === null ? <Hint>Loading approved scripts…</Hint> : scripts.length === 0 ? <Hint>No scripts approved for {projectName} yet.</Hint>
      : <Rows label={`${projectName} scripts`}>{scripts.map((script, index) => <Row key={script.id} index={index} title={<span data-script-row={script.id} className="font-mono">{script.name}</span>}
        description={<>{script.description}<br />{statusOf(script, library, viewer?.principalId, () => '').map(({ text }) => text).join(' · ')}</>}>
        <a href={linkTo(script.id)} className="text-body text-foreground underline underline-offset-2" aria-label={`Open ${script.name}`}>Open</a>
      </Row>)}</Rows>}
    {library === null || scripts.some((script) => script.name === PROJECT_HOME_SCRIPT) ? null
      : <Hint>To give new workspaces a head start, ask an agent for a script named <span className="font-mono">{PROJECT_HOME_SCRIPT}</span> that downloads what {projectName} installs. GitSpace runs it once you approve it, and each new workspace starts with a copy of what it downloaded.</Hint>}
  </Section>;
}
