// The Inbox as data: one line for each thing that waits for the person looking, with what opens under it; then what they
// put off, and the merged work left to archive. The number on the Inbox's button is how
// many lines there are. Read from what the browser already holds: the directory's workspaces, their status rows with the
// open items, their pull requests, and what waits in Settings.
import type { WorkspaceStatusRow } from '@gitspace/protocol/account-directory';
import type { WaitingItem, WorkspacePhase } from '@gitspace/protocol-workspace';
import { accountItems, approvalGroups, entrySince, handleRequests, liveWorkspace, putOff, roleAllows, secretOf, workspaceItems, type AccountItem, type ApprovalGroup, type InboxSources, type Scope } from './model.js';
import { reviewAsks, reviewStands } from '../review-stands.js';
import type { LinePart } from './line-part.js';
import type { LinkedPullRequest } from '../sidebar/project-graph.js';

/** The kinds of lines, in the order the Inbox shows them. */
export const LINE_KINDS = ['question', 'approval', 'review', 'stuck'] as const;
export type LineKind = (typeof LINE_KINDS)[number];

/** A part of what opens under a line. `workspace`: a part of its workspace's own page; `script`: a version of an
 * approved script; `scripts`: environment scripts declared in one place; `account`: a row about no single workspace. */
export type LineBody =
  | { kind: 'workspace'; part: LinePart }
  | { kind: 'script'; scriptId: string; n: number }
  | { kind: 'scripts'; group: ApprovalGroup }
  | { kind: 'account'; item: AccountItem };

/** `label`: what the line is, where its kind says too little. `workspace`: its name, null for a line about none;
 * `workspaceId`: the project's id for its own agent. `about`: what the work is, or who asks. `holdsUp`: the workspaces
 * that wait on this one. `more`: what else waits in it, which opens with it. */
export interface InboxLine {
  key: string;
  kind: LineKind;
  label: string | null;
  title: string;
  projectId: string | null;
  workspaceId: string | null;
  workspace: string | null;
  about: string | null;
  since: string | null;
  holdsUp: readonly string[];
  more: number;
  bodies: readonly LineBody[];
}
/** Merged work: `archivable` when nothing of its goal is left; `left` says what is. */
export interface MergedLine { key: string; name: string; projectId: string; left: string | null; archivable: boolean }
/** `later`: put off, with when it comes back (null: when something about it changes). */
export interface Inbox {
  lines: readonly InboxLine[];
  later: readonly (InboxLine & { until: string | null })[];
  merged: readonly MergedLine[];
}
/** Each project's linked pull requests by workspace; null until read. */
export type PullsOf = (projectId: string) => Readonly<Record<string, readonly LinkedPullRequest[]>> | null;

/** Work without a pull request that nobody looked at for this long after its agent's last turn asks nothing any more. */
const UNREVIEWED_MS = 7 * 24 * 60 * 60_000;

/** Markdown as one plain line. */
export function plain(text: string): string {
  return text.replace(/^#+\s+/gmu, '').replaceAll(/\*\*|`/gu, '').replace(/\s+/gu, ' ').trim();
}
/** The first sentence of `text`, as one plain line. */
function sentence(text: string): string {
  const line = plain(text);
  return /^.+?[.!?](?=\s|$)/u.exec(line)?.[0] ?? line;
}

/** What an open item asks, in one line, and which kind of line it makes; null for those that make lines of their own. */
function asks(item: WaitingItem): Pick<InboxLine, 'kind' | 'label' | 'title'> | null {
  const title = plain(item.title), first = sentence(item.title);
  switch (item.kind) {
    case 'ask': return { kind: 'question', label: null, title };
    // A plan's title is its text, whose first line is its own title.
    case 'plan': return { kind: 'approval', label: 'Plan', title: plain(item.title.trim().split('\n')[0] ?? '') };
    case 'approval': return { kind: 'approval', label: null, title };
    case 'takeover': return { kind: 'question', label: 'Browser', title: first };
    case 'secure-input': return { kind: 'question', label: 'Sign-in', title: first };
    case 'mcp-elicitation': return { kind: 'question', label: null, title };
    case 'failed': return { kind: 'stuck', label: null, title: providerSays(item.title) };
    case 'setup-failed': return secretOf(item) === null ? { kind: 'stuck', label: null, title: `Setup stopped: ${plain(item.lastLine) || title}` } : null;
    case 'conflict': return { kind: 'stuck', label: null, title: `${item.paths} ${item.paths === 1 ? 'file conflicts' : 'files conflict'} with a machine's` };
    case 'lifecycle-approval': case 'script': return null;
  }
}
/** A model provider's own sentence in a failure that is its answer: `400: {"message":"…"}`. */
function providerSays(failure: string): string {
  const said = /"message"\s*:\s*"((?:[^"\\]|\\.)+)"/u.exec(failure)?.[1];
  return plain(said === undefined ? failure : said.replaceAll('\\"', '"').replaceAll('\\n', ' '));
}

/** Merged: every pull request is closed, and one of them merged. Work that goes on after that is in Plan or Work again. */
function merged(pulls: readonly LinkedPullRequest[], phase: WorkspacePhase | null): boolean {
  return (phase === 'ship' || phase === 'review') && pulls.some(({ state }) => state === 'merged') && pulls.every(({ state }) => state === 'merged' || state === 'closed');
}

/** Whether a workspace that asks nothing is the viewer's to go on with: they hold it, or nobody does and their role may
 * give it to somebody. */
export function yours(sources: InboxSources, row: WorkspaceStatusRow): boolean {
  return row.holders ? sources.viewer !== null && row.holders.includes(sources.viewer) : roleAllows(sources, row.projectId, 'workspace.assign');
}

/** An account row's title, where it belongs, and which kind of line it makes, with its label. */
function account(item: AccountItem, workspaceName: (id: string) => string): Pick<InboxLine, 'kind' | 'title' | 'about' | 'since'> & { label?: string } {
  switch (item.kind) {
    case 'secret': return { kind: 'stuck', title: `${item.name} is missing`, about: `${item.workspaces.map(workspaceName).join(', ')} can’t set up without it`, since: item.since };
    case 'machine': return { kind: 'stuck', title: `${item.label} is ${item.state}`, about: item.workspaces.length ? `Holds ${item.workspaces.map(({ workspaceId }) => workspaceName(workspaceId)).join(', ')}` : null, since: null };
    case 'incident': return { kind: 'stuck', title: item.paused ? 'Storage paused' : 'Storage alert', about: item.incident.reason, since: item.incident.at };
    case 'automation': return { kind: 'stuck', title: `The automation ${item.item.automation.name} failed`, about: item.item.count > 1 ? `${item.item.count} times in a row` : null, since: item.item.since };
    case 'api-clients': return { kind: 'stuck', title: 'API clients are revoked soon', about: item.item.apiClients.clients.map(({ label }) => label).join(', '), since: item.item.since };
    case 'environment': return { kind: 'approval', title: `Environment revision ${item.item.environment.n}: ${item.item.environment.summary}`, about: `${item.item.environment.by.name} proposed it`, since: item.item.since };
    case 'script-prompt': return { kind: 'question', label: item.item.scriptPrompt.kind === 'choice' ? 'Script' : 'Sign-in', title: `${item.item.scriptPrompt.script} asks: ${item.item.scriptPrompt.label}`, about: item.item.scriptPrompt.workspace, since: item.item.since };
    case 'sign-in': {
      const { ask, workspace, signsIn } = item.item.signIn;
      return { kind: 'question', label: 'Sign-in', title: `${ask?.program ?? 'A program'} wants ${signsIn ? 'you to sign in' : 'to open a page'} at ${ask?.site}`, about: workspace, since: item.item.since };
    }
    case 'bot-secret': return { kind: 'approval', title: `${item.item.botSecret.bot.name} asks to use ${item.item.botSecret.name}`, about: item.item.botSecret.workspace, since: item.item.since };
    case 'settings': return { kind: 'approval', title: item.need.title, about: item.need.text, since: null };
  }
}

/** What the work is about: what a person last wrote there, else its goal. */
function aboutWork(row: WorkspaceStatusRow, viewer: string): string | null {
  return row.asked ? `${row.asked.by === viewer ? 'You: ' : ''}“${plain(row.asked.text)}”` : row.goal?.title ?? null;
}

/** The scripts' versions that wait for the viewer's approval, with the workspace whose agent submitted each. */
export function waitingScripts(sources: InboxSources) {
  const waits = new Set(sources.needsYou.settings.filter(({ waitsFor }) => waitsFor === null).map(({ id }) => id));
  return sources.needsYou.items.flatMap((item) => item.kind === 'script' && item.script.workspaceId !== null && waits.has(`script:${item.script.scriptId}@${item.script.n}`) ? [{ ...item.script, since: item.since, workspaceId: item.script.workspaceId }] : []);
}

/** The Inbox of `scope` for the viewer at `now`; empty before the viewer or the account's workspaces are known. */
export function inboxOf(sources: InboxSources, pullsOf: PullsOf, scope: Scope, now: number): Inbox {
  const { viewer, directory } = sources;
  if (viewer === null || !directory) return { lines: [], later: [], merged: [] };
  const rows = new Map(sources.rows.map((row) => [row.workspaceId, row])), items = Map.groupBy(workspaceItems(sources, scope, now), ({ workspaceId }) => workspaceId);
  const requests = Map.groupBy(handleRequests(sources, scope, now), ({ workspaceId }) => workspaceId), aside = putOff(sources, now);
  const reviews = new Map(sources.reviews.map((review) => [review.workspaceId, review])), workspaces = new Map(directory.workspaces.map((workspace) => [workspace.id, workspace]));
  const holdsUp = new Map<string, string[]>();
  for (const { name, relations } of directory.workspaces) for (const on of relations?.dependsOn ?? []) holdsUp.set(on, [...holdsUp.get(on) ?? [], name]);
  const versions = waitingScripts(sources);
  const scripts = Map.groupBy(versions, ({ workspaceId }) => workspaceId), submitted = new Set(versions.map(({ scriptId, n }) => `script:${scriptId}@${n}`));
  const lines: InboxLine[] = [], done: MergedLine[] = [], over = new Set<string>();

  const look = (place: { id: string; name: string; projectId: string; phase: WorkspacePhase | null; stackedOn: string | null; agent: boolean; pinned: boolean }): void => {
    const row = rows.get(place.id);
    if (!row) return;
    const pulls = pullsOf(place.projectId)?.[place.id] ?? [];
    const line = { projectId: place.projectId, workspaceId: place.id, workspace: place.name, about: aboutWork(row, viewer), holdsUp: holdsUp.get(place.id) ?? [], label: null, more: 0 };
    // Merged work asks nothing any more: what its agent still waits for goes with it. A pinned workspace is never over.
    if (!place.pinned && merged(pulls, place.phase)) {
      over.add(place.id);
      if (!yours(sources, row)) return;
      const left = row.goal && row.goal.met < row.goal.total ? `${row.goal.met} of ${row.goal.total} requirements met` : null;
      done.push({ key: place.id, name: place.name, projectId: place.projectId, left, archivable: left === null });
      return;
    }
    // One line for a workspace: the first thing that waits there names it, and all of it opens. The main conversation's
    // come before a subagent's.
    // A failed setup waits for nobody while the agent works on.
    const open = (items.get(place.id) ?? []).filter(({ item }) => item.kind !== 'setup-failed' || row.status.primaryColor !== 'green').toSorted((a, b) => Number('conversation' in b.item && b.item.conversation.agent === null) - Number('conversation' in a.item && a.item.conversation.agent === null));
    const asked = [
      ...open.flatMap(({ item }) => { const ask = asks(item); return ask ? [{ ...ask, since: item.since ?? row.since, about: item.kind === 'ask' && item.automation ? `Started by the automation ${item.automation.name}` : line.about, body: { kind: 'workspace', part: item.kind === 'setup-failed' ? 'environment' : 'message' } satisfies LineBody }] : []; }),
      ...(scripts.get(place.id) ?? []).map(({ scriptId, n, name, since }) => ({ kind: 'approval', label: 'Script', title: `May agents run the script ${name}?`, since, about: line.about, body: { kind: 'script', scriptId, n } satisfies LineBody } as const)),
      ...(requests.get(place.id) ?? []).map(({ requester, note, createdAt }) => ({ kind: 'question', label: 'Handle', title: `${requester.name} asks for the handle`, since: createdAt, about: note ? `“${plain(note)}”` : line.about, body: { kind: 'workspace', part: 'message' } satisfies LineBody } as const)),
    ], [first] = asked;
    if (first) {
      const bodies = asked.map(({ body }) => body).filter((body, at, all) => all.findIndex((other) => JSON.stringify(other) === JSON.stringify(body)) === at);
      lines.push({ ...line, key: place.id, kind: first.kind, label: first.label, title: first.title, about: first.about, since: first.since, more: asked.length - 1, bodies });
      return;
    }
    const review = place.phase === 'ship' ? undefined : reviews.get(place.id), me = review?.people.find(({ principalId }) => principalId === viewer);
    const live = pulls.filter(({ state }) => state === 'open' || state === 'draft'), [pull] = live, body: LineBody = { kind: 'workspace', part: 'review' };
    const named = { ...line, key: place.id, kind: 'review', title: row.guide ?? pull?.title ?? row.goal?.title ?? place.name, bodies: [body] } as const;
    if (review && me?.said === null) { lines.push({ ...named, about: reviewAsks(review.askedBy, me), since: review.askedAt }); return; }
    // Its agent's turn ended and nothing stands against it: only the review is missing. Work stacked on another that is
    // still open waits for that one. Without a pull request it is ready once it is in Review, for a week.
    const on = place.stackedOn === null ? [] : pullsOf(place.projectId)?.[place.stackedOn] ?? [];
    const ready = live.length ? live.every(({ state, checks }) => state === 'open' && checks !== 'failing' && checks !== 'pending') && !on.some(({ state }) => state === 'open' || state === 'draft')
      : !place.pinned && place.phase === 'review' && row.since !== null && now - Date.parse(row.since) < UNREVIEWED_MS;
    if (ready && place.agent && row.status.primaryColor === 'blue' && yours(sources, row) && pullsOf(place.projectId) !== null) {
      lines.push({ ...named, about: (review && reviewStands(review.people.filter(({ principalId }) => principalId !== viewer))) ?? line.about, since: row.since });
      return;
    }
  };
  for (const project of directory.projects) {
    if (project.archivedAt !== null || project.lifecycle === 'deleting' || scope !== null && !scope.has(project.id)) continue;
    look({ id: project.id, name: 'Project agent', projectId: project.id, phase: null, stackedOn: null, agent: false, pinned: false });
    for (const workspace of directory.workspaces) if (workspace.projectId === project.id && workspace.kind === 'worktree' && liveWorkspace(workspace)) look({ id: workspace.id, name: workspace.name, projectId: project.id, phase: workspace.phase, stackedOn: workspace.relations?.stackedOn ?? null, agent: true, pinned: workspace.pinned ?? false });
  }

  const nameOf = (id: string): string => workspaces.get(id)?.name ?? 'the project agent';
  for (const item of accountItems(sources, scope, now)) {
    // A script a workspace's agent submitted is in that workspace's line; one of merged or archived work stays in Settings.
    if (item.stale || item.kind === 'settings' && submitted.has(item.need.id)) continue;
    lines.push({ key: item.key, projectId: item.projectId, workspaceId: null, workspace: null, holdsUp: [], label: null, more: 0, ...account(item, nameOf), bodies: [{ kind: 'account', item }] });
  }
  for (const whole of approvalGroups(sources, scope)) {
    const entries = whole.entries.flatMap((entry) => { const waiting = entry.waiting.filter(({ workspaceId }) => !over.has(workspaceId)); return waiting.length ? [{ ...entry, waiting }] : []; });
    const [first] = entries;
    if (!first) continue;
    const places = [...new Set(entries.flatMap(({ waiting }) => waiting.map(({ workspaceId }) => workspaceId)))], [place] = places;
    lines.push({
      key: `scripts:${whole.key}`, kind: 'approval', label: 'Script', more: 0, projectId: whole.projectId, workspaceId: places.length === 1 && place ? place : null, workspace: places.length === 1 && place ? place === whole.projectId ? 'Project agent' : nameOf(place) : `${places.length} workspaces`,
      title: entries.length === 1 ? `May it run ${first.fileName ?? first.label}?` : `May it run ${entries.length} scripts?`, about: first.waiting.every(({ questionId }) => questionId === null) ? 'The setup waits for it' : 'An agent waits for it',
      since: entries.map(entrySince).filter((since) => since !== null).sort()[0] ?? null, holdsUp: [], bodies: [{ kind: 'scripts', group: { ...whole, entries } }],
    });
  }
  const sorted = lines.sort((a, b) => LINE_KINDS.indexOf(a.kind) - LINE_KINDS.indexOf(b.kind) || b.holdsUp.length - a.holdsUp.length || (b.since ?? '').localeCompare(a.since ?? ''));
  const off = (line: InboxLine) => line.workspaceId === null ? undefined : aside.get(line.workspaceId);
  return { lines: sorted.filter((line) => !off(line)), later: sorted.flatMap((line) => { const put = off(line); return put ? [{ ...line, until: put.until }] : []; }), merged: done };
}

/** `next` in the order `shown` has: a line that stays keeps its place, a new one comes at the end of its kind, and the
 * open one stays when it waits no longer, as it was. */
export function keepOrder(shown: readonly InboxLine[], next: readonly InboxLine[], open: string | null): InboxLine[] {
  const live = new Map(next.map((line) => [line.key, line])), had = new Set(shown.map(({ key }) => key));
  const kept = shown.flatMap((line) => { const now = live.get(line.key) ?? (line.key === open ? line : null); return now ? [now] : []; });
  return LINE_KINDS.flatMap((kind) => [...kept, ...next.filter(({ key }) => !had.has(key))].filter((line) => line.kind === kind));
}
