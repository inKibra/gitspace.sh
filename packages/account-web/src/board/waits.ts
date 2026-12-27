// "Waits for you", the Board's first view, as data: the workspaces that wait for the person looking, in groups, each with
// one line that says why it is here. Read from what the browser already holds: the directory's workspaces, their status
// rows with the open items, and the pull requests linked to them. What waits without being a workspace (a machine that is
// offline, an approval several workspaces share, a notice) is the Inbox's own rows, under the list.
import type { WorkspaceStatusRow } from '@gitspace/protocol/account-directory';
import type { WaitingItem, WorkspacePhase } from '@gitspace/protocol-workspace';
import { fresh, handleRequests, putOff, roleAllows, secretOf, workspaceItems, type InboxSources, type Scope } from '../inbox/model.js';
import { firstNames, reviewStands } from '../review-stands.js';
import type { LinkedPullRequest } from '../sidebar/project-graph.js';

/** The groups, in the order the list shows them. `older`: an agent's turn that ended more than two weeks ago; `later`:
 * what the person put off. */
export const WAIT_GROUPS = ['needs', 'review', 'turn', 'merged', 'older', 'later'] as const;
export type WaitGroup = (typeof WAIT_GROUPS)[number];

/** A workspace in the list. `workspaceId`: null for a project's own agent; `key`: its workspace's id, or its project's.
 * `quoted`: `why` is the agent's last words. `more`: open items besides the one `why` names. `stale`: it has waited
 * longer than the Board's number counts. `question`: the card to open the workspace at; `panel`: what to open instead,
 * its Environment or what there is to review. `archivable`: everything it was for is merged. `until`: when it comes back
 * from `later`, should nothing about it change before; null for no time. `automation`: whose message led to the question
 * `why` names, in a turn no person started. */
export type WaitRow = {
  key: string;
  name: string;
  projectId: string;
  workspaceId: string | null;
  group: WaitGroup;
  why: string;
  quoted: boolean;
  more: number;
  stale: boolean;
  /** Workspaces that wait on this one. */
  holdsUp: readonly string[];
  since: string | null;
  question: string | null;
  panel: 'environment' | 'review' | null;
  archivable: boolean;
  until: string | null;
  automation: string | null;
};

/** Each project's linked pull requests by workspace; null until read. */
export type PullsOf = (projectId: string) => Readonly<Record<string, readonly LinkedPullRequest[]>> | null;

const OLDER_AFTER_MS = 14 * 24 * 60 * 60_000;

function line(text: string): string {
  return text.replace(/^#+\s+/gmu, '').replaceAll('**', '').replace(/\s+/gu, ' ').trim();
}

/** What an open item asks, in one line. */
function asks(item: WaitingItem): string {
  const title = line(item.title);
  switch (item.kind) {
    case 'ask': return title;
    // A plan's title is its text, whose first line is its own title.
    case 'plan': return `Plan to approve: ${line(item.title.trim().split('\n')[0] ?? '')}`;
    case 'approval': return `Asks for permission: ${title}`;
    case 'lifecycle-approval': return `Waits for approval: ${title}`;
    case 'script': return `Script to approve: ${item.name} v${item.n}`;
    case 'takeover': return `Asks you to take over the browser: ${title}`;
    case 'secure-input': return `Asks for a secret: ${title}`;
    case 'mcp-elicitation': return `A plugin asks: ${title}`;
    case 'failed': return `Stopped: ${title}`;
    case 'setup-failed': return `Setup failed: ${line(item.lastLine) || title}`;
    case 'conflict': return `Sync conflict in ${item.paths} ${item.paths === 1 ? 'file' : 'files'}`;
  }
}

/** Whether an item is a card in the workspace's conversation, which a link can name. */
function hasCard(item: WaitingItem): boolean {
  return item.kind !== 'failed' && item.kind !== 'setup-failed' && item.kind !== 'conflict';
}

/** The scripts waiting for the viewer's approval, by the workspace whose agent submitted them; each is also a row of
 * Settings, whose key is in `needs` so that the list shows it once. */
export function waitingScripts(sources: InboxSources): { byWorkspace: ReadonlyMap<string, readonly { name: string; n: number }[]>; needs: ReadonlySet<string> } {
  const byWorkspace = new Map<string, { name: string; n: number }[]>(), needs = new Set<string>();
  for (const item of sources.needsYou.items) {
    if (item.kind !== 'script' || item.script.workspaceId === null) continue;
    const id = `script:${item.script.scriptId}@${item.script.n}`;
    if (!sources.needsYou.settings.some((need) => need.id === id && need.waitsFor === null)) continue;
    const waiting = sources.rows.find((row) => row.workspaceId === item.script.workspaceId)?.waiting?.items.find((open) => open.kind === 'script' && open.scriptId === item.script.scriptId && open.n === item.script.n);
    if (waiting?.kind !== 'script') continue;
    byWorkspace.set(item.script.workspaceId, [...byWorkspace.get(item.script.workspaceId) ?? [], { name: waiting.name, n: waiting.n }]);
    needs.add(`settings:${id}`);
  }
  return { byWorkspace, needs };
}

/** The workspaces of `scope` that wait for the viewer at `now`, sorted. Nothing before the viewer is known. */
export function waitRows(sources: InboxSources, pullsOf: PullsOf, scope: Scope, now: number): WaitRow[] {
  const { viewer, directory } = sources;
  if (viewer === null || !directory) return [];
  const status = new Map(sources.rows.map((row) => [row.workspaceId, row]));
  const items = Map.groupBy(workspaceItems(sources, scope, now), (entry) => entry.workspaceId);
  const scripts = waitingScripts(sources).byWorkspace;
  const requests = Map.groupBy(handleRequests(sources, scope, now), ({ workspaceId }) => workspaceId), later = putOff(sources, now);
  const reviews = new Map(sources.reviews.map((review) => [review.workspaceId, review]));
  const holdsUp = new Map<string, string[]>();
  for (const workspace of directory.workspaces) for (const on of workspace.relations?.dependsOn ?? []) holdsUp.set(on, [...holdsUp.get(on) ?? [], workspace.name]);
  const rows: WaitRow[] = [];
  const consider = (place: { name: string; projectId: string; workspaceId: string | null; phase: WorkspacePhase | null }): void => {
    const key = place.workspaceId ?? place.projectId, row = status.get(key);
    if (!row) return;
    // An approval several workspaces may wait on, and a missing secret, are cards under the list, each once.
    const open = (items.get(key) ?? []).map(({ item }) => item).filter((item) => item.kind !== 'lifecycle-approval' && secretOf(item) === null);
    const submitted = scripts.get(key) ?? [], asked = requests.get(key) ?? [], aside = later.get(key);
    const base = { key, name: place.name, projectId: place.projectId, workspaceId: place.workspaceId, quoted: false, more: 0, stale: false, holdsUp: holdsUp.get(key) ?? [], since: row.since, question: null, panel: null, archivable: false, until: null, automation: null };
    const add = (waits: WaitRow): void => { rows.push(aside ? { ...waits, group: 'later', until: aside.until } : waits); };
    const more = open.length + submitted.length + asked.length - 1;
    const first = open.find((item) => item.kind !== 'setup-failed' && 'conversation' in item && item.conversation.agent === null) ?? open[0];
    if (first) {
      // One request keeps a workspace among what the Board counts, however long the rest has waited.
      add({ ...base, group: 'needs', why: asks(first), more, since: first.since, stale: !asked.length && open.every((item) => !fresh(item.since, now)), question: hasCard(first) ? first.key : null, panel: first.kind === 'setup-failed' ? 'environment' : null, automation: first.kind === 'ask' ? first.automation?.name ?? null : null });
      return;
    }
    const script = submitted[0];
    if (script) {
      add({ ...base, group: 'needs', why: `Script to approve: ${script.name} v${script.n}`, more });
      return;
    }
    const request = asked[0];
    if (request) {
      add({ ...base, group: 'needs', why: `${request.requester.name} asks for the handle${request.note ? `: “${line(request.note)}”` : ''}`, more, since: request.createdAt });
      return;
    }
    const review = place.phase === 'ship' ? undefined : reviews.get(key);
    if (review?.people.some(({ principalId, said }) => principalId === viewer && said === null)) {
      add({ ...base, group: 'review', why: `${firstNames([review.askedBy])} asks you to look at ${review.fileCount} ${review.fileCount === 1 ? 'file' : 'files'}`, since: review.askedAt, panel: 'review' });
      return;
    }
    // Blue: the agent ended its turn.
    if (place.workspaceId === null || row.status.primaryColor !== 'blue' || row.preview === null || !yours(sources, row)) return;
    const read = pullsOf(place.projectId), pulls = read?.[key] ?? [];
    const merged = pulls.length > 0 && pulls.every(({ state }) => state === 'merged' || state === 'closed') && pulls.some(({ state }) => state === 'merged');
    const left = row.goal && row.goal.met < row.goal.total ? `${row.goal.met} of ${row.goal.total} requirements met` : null;
    // Work that goes on after a merge is in Plan or Work again: then its turn is what waits.
    if (place.phase === 'ship' && read === null || merged && (place.phase === 'ship' || place.phase === 'review')) {
      add({ ...base, group: 'merged', why: left ?? row.preview, archivable: merged && left === null });
      return;
    }
    const old = row.since !== null && now - Date.parse(row.since) > OLDER_AFTER_MS;
    const failing = pulls.find(({ state, checks }) => (state === 'open' || state === 'draft') && checks === 'failing');
    const stands = failing && place.phase === 'review' ? `A check fails on #${failing.number}` : review ? reviewStands(review.people.filter(({ principalId }) => principalId !== viewer)) : null;
    add({ ...base, group: old ? 'older' : place.phase === 'review' ? 'review' : 'turn', ...stands === null ? { why: row.preview, quoted: true } : { why: stands } });
  };
  for (const project of directory.projects) {
    if (project.archivedAt !== null || project.lifecycle === 'deleting' || scope !== null && !scope.has(project.id)) continue;
    consider({ name: 'Project agent', projectId: project.id, workspaceId: null, phase: null });
    for (const workspace of directory.workspaces) if (workspace.projectId === project.id && workspace.kind === 'worktree' && workspace.lifecycle === 'active' && workspace.archivedAt === null) consider({ name: workspace.name, projectId: project.id, workspaceId: workspace.id, phase: workspace.phase });
  }
  return rows.sort(byUrgency);
}

/** Whether a workspace that asks nothing is the viewer's to go on with: they hold it, or nobody does and their role may
 * give it to somebody. */
function yours(sources: InboxSources, row: WorkspaceStatusRow): boolean {
  return row.holders ? sources.viewer !== null && row.holders.includes(sources.viewer) : roleAllows(sources, row.projectId, 'workspace.assign');
}

/** By group. What needs the viewer: what others wait on, then what has waited longest, what waited too long to count
 * last. The rest: the latest first. */
function byUrgency(a: WaitRow, b: WaitRow): number {
  const group = WAIT_GROUPS.indexOf(a.group) - WAIT_GROUPS.indexOf(b.group);
  if (group) return group;
  const at = (row: WaitRow): number => row.since === null ? 0 : Date.parse(row.since);
  if (a.group !== 'needs') return at(b) - at(a);
  return Number(a.stale) - Number(b.stale) || Number(b.holdsUp.length > 0) - Number(a.holdsUp.length > 0) || (a.stale ? at(b) - at(a) : at(a) - at(b));
}

/** A row where the list shows it. `gone`: it no longer waits, and stays only while its workspace is open. */
export type ShownRow = WaitRow & { gone: boolean };

/** The list after `live` replaced what it was made from, without moving a row under the reader: those shown keep their
 * place, new ones come at the end of their group, and those that no longer wait leave. The open workspace's row
 * (`open`) stays where it is, also when it no longer waits, until another is opened. What the person puts off or brings
 * back moves at once. */
export function keepOrder(shown: readonly ShownRow[], live: readonly WaitRow[], open: string | null): ShownRow[] {
  const now = new Map(live.map((row) => [row.key, row]));
  const stay: ShownRow[] = [], moved: ShownRow[] = [];
  for (const row of shown) {
    const next = now.get(row.key);
    now.delete(row.key);
    if (row.key === open && !(next && putOffOrBack(row, next))) stay.push(next ? { ...next, group: row.group, gone: false } : { ...row, gone: true });
    else if (next) (next.group === row.group ? stay : moved).push({ ...next, gone: false });
  }
  const added = [...moved, ...[...now.values()].map((row) => ({ ...row, gone: false }))];
  return [...stay, ...added].sort((a, b) => WAIT_GROUPS.indexOf(a.group) - WAIT_GROUPS.indexOf(b.group));
}

/** The same list with each row's words as they are now: no row comes, goes or moves but what the person puts off or
 * brings back. */
export function keepRows(shown: readonly ShownRow[], live: readonly WaitRow[]): ShownRow[] {
  const now = new Map(live.map((row) => [row.key, row]));
  return shown.map((row) => { const next = now.get(row.key); return next ? { ...next, group: putOffOrBack(row, next) ? next.group : row.group, gone: false } : { ...row, gone: true }; });
}

function putOffOrBack(row: ShownRow, next: WaitRow): boolean {
  return (row.group === 'later') !== (next.group === 'later');
}

/** When a workspace that is put off comes back, from `now`, unless something about it changes before. */
export function laterChoices(now: number): { label: string; until: string | null }[] {
  const today = new Date(now), untilMonday = (8 - today.getDay()) % 7 || 7;
  const at = (days: number, hour: number): string => new Date(today.getFullYear(), today.getMonth(), today.getDate() + days, hour).toISOString();
  return [
    ...today.getHours() < 12 ? [{ label: 'This afternoon', until: at(0, 14) }] : [],
    { label: 'Tomorrow morning', until: at(1, 9) },
    ...untilMonday > 1 ? [{ label: 'Monday', until: at(untilMonday, 9) }] : [],
    { label: 'Something changes', until: null },
  ];
}

/** The rows one goes through, one after the other: neither what is merged, old or put off, nor what no longer waits. */
export function toDo(rows: readonly ShownRow[]): readonly ShownRow[] {
  return rows.filter((row) => !row.gone && row.group !== 'merged' && row.group !== 'older' && row.group !== 'later');
}

/** What comes after `key` in `rows` (all of them, in order): the next one to do below it, else the first. Null when
 * nothing else is left. */
export function following(rows: readonly ShownRow[], key: string | null): ShownRow | null {
  const others = toDo(rows).filter((row) => row.key !== key), at = rows.findIndex((row) => row.key === key);
  return others.find((row) => rows.indexOf(row) > at) ?? others[0] ?? null;
}
