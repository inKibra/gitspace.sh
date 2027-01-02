// What each open workspace is doing, as the sidebar and the Board say it: needs you, running, waiting, finished or quiet,
// and in which words. What needs the person looking is the Inbox's own lines (`inboxOf`), so the Board, the Inbox and
// its number never disagree. Read from what the browser already holds.
import type { WorkspacePull } from '@gitspace/protocol/account-directory';
import { LINE_KINDS, type InboxLine } from '../inbox/lines.js';
import type { CardAsk, Waits } from '../inbox/useWaits.js';
import { PHASE_LABEL, PHASES, workspaceStatusColor, type WorkspaceView } from '../GitSpaceShell.js';
import { stackTree, type WorkspaceStatusColor } from '@gitspace/protocol-workspace';
import type { PileChip } from '../sidebar/parts.js';
import type { LinkedPullRequest } from '../sidebar/project-graph.js';
import { agentLine, type RowItem } from '../sidebar/rows.js';

export const WORK_STATES = ['needs', 'running', 'waiting', 'standing', 'finished', 'quiet'] as const;
/** `standing`: a project agent or a pinned workspace with nothing going on; it is never finished and never quiet. */
export type WorkState = (typeof WORK_STATES)[number];
/** What the filters pick: a state, or the person's own cut of all of them. */
export const WORK_FILTERS = [
  { id: 'all', label: 'All' }, { id: 'needs', label: 'Needs you' }, { id: 'running', label: 'Running' }, { id: 'waiting', label: 'Waiting' }, { id: 'finished', label: 'Finished' }, { id: 'quiet', label: 'Quiet' },
  { id: 'starred', label: 'Starred' }, { id: 'mine', label: 'Mine' }, { id: 'free', label: 'Free' },
] as const;
export type WorkFilter = (typeof WORK_FILTERS)[number]['id'];

/** Work nobody touched for this long, since it was made at the latest, is quiet. */
const QUIET_AFTER_MS = 7 * 24 * 60 * 60_000;

/** The chip's words and tone. */
export type WorkChip = { label: string; tone: 'question' | 'approval' | 'review' | 'stuck' | 'running' | 'still' };
/** A workspace as its card and its row show it. `says`: the largest line, what it asks or what it is about; `about`:
 * what it is about, under what it asks; `note`: what goes on, null for one that asks. `line`: its line of the Inbox;
 * `runs`: its agent works on while that waits; `ask`: the question its card answers in place. */
export interface Work {
  item: RowItem;
  project: string;
  state: WorkState;
  chip: WorkChip;
  title: string;
  says: string;
  note: string | null;
  since: Date | null;
  line: InboxLine | null;
  runs: boolean;
  ask: CardAsk | null;
  pulls: readonly LinkedPullRequest[];
}

const CHIP: Record<InboxLine['kind'], WorkChip> = {
  question: { label: 'Question', tone: 'question' }, approval: { label: 'Approval', tone: 'approval' }, review: { label: 'Review', tone: 'review' }, stuck: { label: 'Stuck', tone: 'stuck' },
};
export const STATE_CHIP: Record<Exclude<WorkState, 'needs'>, WorkChip> = {
  running: { label: 'Running', tone: 'running' }, waiting: { label: 'Waiting', tone: 'still' }, standing: { label: 'Idle', tone: 'still' }, finished: { label: 'Finished', tone: 'still' }, quiet: { label: 'Quiet', tone: 'still' },
};

/** The Inbox's line of each workspace: its own, or one it shares with others (a missing secret, a script to approve). */
export function lineOf(lines: readonly InboxLine[]): ReadonlyMap<string, InboxLine> {
  const own = new Map<string, InboxLine>(), shared = new Map<string, InboxLine>();
  for (const line of lines) {
    if (line.workspaceId !== null) own.set(line.workspaceId, line);
    for (const body of line.bodies) {
      const among = body.kind === 'account' && body.item.kind === 'secret' ? body.item.workspaces : body.kind === 'scripts' ? body.group.entries.flatMap(({ waiting }) => waiting.map(({ workspaceId }) => workspaceId)) : [];
      for (const id of among) if (!shared.has(id)) shared.set(id, line);
    }
  }
  return new Map([...shared, ...own]);
}

/** A pull request's title without the prefix commits carry (`fix(menu): …`), starting with a capital. */
function plainTitle(title: string): string {
  const rest = title.replace(/^[a-z]+(?:\([^)]*\))?!?:\s+/u, '');
  return rest === title ? title : `${rest.charAt(0).toUpperCase()}${rest.slice(1)}`;
}

/** What a workspace is about: its goal, its Review Guide, its open pull request, what a person last wrote there, else its
 * name. */
export function titleOf(item: RowItem, pulls: readonly LinkedPullRequest[]): string {
  const open = pulls.find(({ state }) => state === 'open' || state === 'draft') ?? pulls[0];
  return item.summary?.goal?.title || item.summary?.guide || (open && plainTitle(open.title)) || item.summary?.asked?.text || item.name;
}

const live = ({ state }: LinkedPullRequest): boolean => state === 'open' || state === 'draft';
const named = ({ number, repository }: LinkedPullRequest): string => `${repository === undefined ? '' : repository.slice(repository.indexOf('/') + 1)}#${number}`;

/** An open pull request as its workspace's row has it: before the project's links are read. */
const linkedPull = ({ number, repository, title, draft, checks }: WorkspacePull): LinkedPullRequest => ({ number, repository, title, url: null, state: draft ? 'draft' : 'open', checks: checks.total === 0 ? 'none' : checks.passed === checks.total ? 'passing' : null });

/** What GitHub says of a pull request beside its state, where it isn't simply fine: what a card says after its chip. */
export function pullSays(pull: LinkedPullRequest, known: readonly WorkspacePull[]): { text: string; bad: boolean }[] {
  const facts = live(pull) ? known.find(({ number, repository }) => number === pull.number && (repository === undefined || pull.repository === undefined || repository === pull.repository)) : undefined;
  if (!facts) return [];
  const { checks, conflicts, review } = facts, open = checks.passed < checks.total;
  return [
    ...conflicts ? [{ text: `Conflicts with ${facts.base}`, bad: true }] : [],
    ...open ? [{ text: `${checks.passed} of ${checks.total} checks`, bad: pull.checks === 'failing' }] : [],
    ...review === 'none' ? [] : [{ text: review === 'approved' ? 'Approved' : 'Changes wanted', bad: review === 'changes' }],
    { text: `${facts.files} ${facts.files === 1 ? 'file' : 'files'}`, bad: false },
  ];
}

/** What an idle workspace waits for besides the person looking; null when nothing. */
function waitsFor(item: RowItem, pulls: readonly LinkedPullRequest[], others: ReadonlyMap<string, RowItem>, pullsOf: (id: string) => readonly LinkedPullRequest[], nameOf: ((principalId: string) => string) | null): string | null {
  if (item.waitingOn) return `Waiting on ${item.waitingOn.length && nameOf ? new Intl.ListFormat('en', { type: 'conjunction' }).format(item.waitingOn.map(nameOf)) : 'a Lead'}`;
  const [pull] = pulls.filter(live), under = item.stackedOn === null ? undefined : others.get(item.stackedOn), below = under && pullsOf(under.id).find(live);
  if (pull && under && below) return `Its pull request builds on ${named(below)}, ${under.name}, which isn’t merged yet.`;
  if (pull?.checks === 'pending') return `The checks of ${named(pull)} still run.`;
  const on = item.dependsOn.flatMap((id) => others.get(id)?.name ?? []);
  return on.length ? `Waits on ${new Intl.ListFormat('en', { type: 'conjunction' }).format(on)}.` : null;
}

/** Every open workspace of `projects` at `now`. `waits`: null outside the account's Inbox, where the status colour says
 * who needs the person. */
export function workOf(projects: readonly { name: string; items: readonly RowItem[]; pullRequests: Readonly<Record<string, readonly LinkedPullRequest[]>> }[], waits: Waits | null, nameOf: ((principalId: string) => string) | null, now: number): Work[] {
  const lines = waits && lineOf(waits.lines);
  return projects.flatMap(({ name, items, pullRequests }) => {
    const others = new Map(items.map((item) => [item.id, item])), pullsOf = (id: string) => pullRequests[id] ?? (others.get(id)?.summary?.pulls ?? []).map(linkedPull);
    return items.map((item): Work => {
      const pulls = pullsOf(item.id), line = lines?.get(item.id) ?? null, title = titleOf(item, pulls), summary = item.summary, stateSince = summary?.stateSince ?? null;
      const work = { item, project: name, title, says: title, line, runs: false, ask: null, pulls };
      if (line) return { ...work, runs: item.state === 'running' && summary?.freshness !== 'stale', ask: line.kind === 'question' ? waits?.asks.get(item.id) ?? null : null, state: 'needs', chip: line.label === null ? CHIP[line.kind] : { ...CHIP[line.kind], label: line.label }, says: line.kind === 'review' ? plainTitle(line.title) : line.title, note: null, since: line.since === null ? null : new Date(line.since) };
      // The browser can't confirm that it still runs.
      if (summary?.freshness === 'stale' && summary.status?.primaryColor === 'green') return { ...work, state: 'running', chip: { label: 'Status unavailable', tone: 'still' }, note: agentLine(summary), since: null };
      if (!waits && (item.state === 'needs-you' || item.state === 'failed')) return { ...work, state: 'needs', chip: item.state === 'failed' ? CHIP.stuck : CHIP.question, note: summary?.preview ?? null, since: summary?.waitingSince ?? stateSince };
      const runs = summary?.status?.runs, last = agentLine(summary), todo = summary?.work?.todo ?? null;
      // What it works on now, or what it left running; else its last words.
      if (item.state === 'running') return { ...work, state: 'running', chip: STATE_CHIP.running, note: (runs ? null : todo?.running) ?? last, since: runs?.since ? new Date(runs.since) : stateSince };
      const came = (summary?.closedAt ? null : summary?.work?.outcome) ?? last;
      const at = stateSince ?? (item.workspace.definition ? new Date(item.workspace.definition.createdAt) : null), quiet = at === null || now - at.getTime() > QUIET_AFTER_MS, held = quiet ? null : waitsFor(item, pulls, others, pullsOf, nameOf);
      const state = item.waitingOn || held ? 'waiting' : item.pinned ? 'standing' : quiet ? 'quiet' : 'finished';
      return { ...work, state, chip: STATE_CHIP[state], note: held ?? (item.waitingOn ? waitsFor(item, pulls, others, pullsOf, nameOf) : came), since: stateSince };
    });
  });
}

export function shows(work: Work, filter: WorkFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'starred') return work.item.starred;
  if (filter === 'mine') return work.item.mine;
  if (filter === 'free') return work.item.handleHolders.length === 0;
  return work.state === filter || filter === 'running' && work.runs;
}

/** What needs the person, then what runs, waits, is finished, is quiet; within one, by the Inbox's order of kinds, then
 * by when it began, the newest first. Never by what an agent just said, so nothing moves while it works. */
export function byWork(a: Work, b: Work): number {
  const kind = ({ line }: Work): number => line ? LINE_KINDS.indexOf(line.kind) : 0;
  return WORK_STATES.indexOf(a.state) - WORK_STATES.indexOf(b.state) || kind(a) - kind(b) || (b.since?.getTime() ?? 0) - (a.since?.getTime() ?? 0) || a.item.name.localeCompare(b.item.name);
}

/** A stack as it is drawn: its head, then everything stacked on it, depth-first, the furthest phase first; a workspace in
 * no stack stands alone. `key` names it in this browser. `lead`: the most urgent of those the filter shows, by which it is
 * ordered. */
export interface Run { key: string; head: Work; members: readonly Work[]; lead: Work }

/** The stacks with anything the filter shows, whole, the most urgent first. A pinned workspace heads its own. */
export function runsOf(works: readonly Work[], filter: WorkFilter): Run[] {
  const runs: Work[][] = [], byId = new Map(works.map((work) => [work.item.id, work]));
  for (const { item, stacked } of stackTree(works.map(({ item: { id, name, phase, stackedOn, pinned } }) => ({ id, name, phase, stackedOn: pinned ? null : stackedOn })))) {
    const work = byId.get(item.id);
    if (work && stacked && runs.length) runs.at(-1)?.push(work);
    else if (work) runs.push([work]);
  }
  return runs.flatMap(([head, ...members]): Run[] => {
    const [lead] = [...head ? [head] : [], ...members].filter((work) => shows(work, filter)).sort(byWork);
    return head && lead ? [{ key: `${head.item.workspace.projectId}/${head.item.id}`, head, members, lead }] : [];
  }).sort((a, b) => byWork(a.lead, b.lead));
}

/** The pile's order: what needs somebody (red, then orange, then blue), then what works (green), then the rest. */
const PILE_ORDER: Record<WorkspaceStatusColor, number> = { red: 0, orange: 1, blue: 2, green: 3, dim: 4 };

/** A folded stack's members as chips, what needs somebody first. */
export function pileOf(members: readonly Work[], filter: WorkFilter): PileChip[] {
  return members.map((work): PileChip => {
    const { summary } = work.item, color = work.state === 'needs' ? work.chip.tone === 'stuck' ? 'red' : 'orange' : summary ? workspaceStatusColor(summary) : 'dim';
    return { id: work.item.id, name: work.title, color, dimmed: !shows(work, filter) };
  }).toSorted((a, b) => PILE_ORDER[a.color] - PILE_ORDER[b.color]);
}

/** A phase: a column, or a heading of the list, with the stacks whose head is in it. `loud` has cards; `quiet`, where the
 * whole stack is, lines at its end. `own`: the workspaces in the phase itself, wherever their stack is drawn, which its
 * heading counts. */
export interface WorkPhase { key: WorkspaceView['phase'] | 'unknown'; label: string; loud: readonly Run[]; quiet: readonly Run[]; own: readonly Work[] }

/** The four phases, always, and Phase unknown while any workspace has none. */
export function phasesOf(works: readonly Work[], filter: WorkFilter): WorkPhase[] {
  const runs = runsOf(works, filter).filter(({ head }) => !head.item.pinned), phased = runsOf(works, 'all').flatMap(({ head, members }) => head.item.pinned ? [] : [head, ...members]);
  const phase = (key: WorkPhase['key'], label: string): WorkPhase => {
    const held = runs.filter(({ head }) => (head.item.phase ?? 'unknown') === key), quiet = ({ head, members }: Run): boolean => [head, ...members].every(({ state }) => state === 'quiet');
    return { key, label, loud: held.filter((run) => !quiet(run)), quiet: held.filter(quiet), own: phased.filter((work) => (work.item.phase ?? 'unknown') === key && shows(work, filter)) };
  };
  return [...PHASES.map((key) => phase(key, PHASE_LABEL[key])), ...phased.some(({ item }) => item.phase === null) ? [phase('unknown', 'Phase unknown')] : []];
}

/** The phases under each other, in the list and on a phone: Ship first, as the furthest is the nearest to done. */
export const downward = (phases: readonly WorkPhase[]): WorkPhase[] => phases.toSorted((a, b) => Number(a.key === 'unknown') - Number(b.key === 'unknown') || phases.indexOf(b) - phases.indexOf(a));

/** Where stacking `source` onto `onto` (or `top`, the top level) would put it in the list: after which row or heading, and
 * at which level; null when it is there already, or pinned. */
export function landing(works: readonly Work[], source: string, onto: string): { after: string; stacked: boolean } | null {
  const target = onto === 'top' ? null : onto, before = works.find(({ item }) => item.id === source);
  if (!before || before.item.stackedOn === target) return null;
  const entries = downward(phasesOf(works.map((work) => work.item.id === source ? { ...work, item: { ...work.item, stackedOn: target } } : work), 'all'))
    .flatMap(({ key, loud, quiet }) => [{ key: `heading-${key}`, stacked: false }, ...[...loud, ...quiet].flatMap(({ head, members }) => [{ key: head.item.id, stacked: false }, ...members.map(({ item }) => ({ key: item.id, stacked: true }))])]);
  const index = entries.findIndex(({ key }) => key === source), at = entries[index], previous = entries[index - 1];
  return at && previous ? { after: previous.key, stacked: at.stacked } : null;
}

/** What stands over the phases of a project: its agent (null where the filter leaves it out), then its pinned workspaces, each
 * with its stack. */
export interface Standing { id: string; name: string; agent: Work | null; pinned: readonly Run[]; /** An operation runs on it, or it could not be read: its agent keeps a line of its own. */ marked: boolean }

/** What stands beside a phase's name. */
export function matters(phase: WorkPhase): { needs: string | null; rest: string } {
  const count = (state: WorkState): number => phase.own.filter((work) => work.state === state).length, needs = count('needs');
  return { needs: needs ? `${needs} ${needs === 1 ? 'needs' : 'need'} you` : null, rest: (['running', 'waiting', 'finished'] as const).flatMap((state) => count(state) ? [`${count(state)} ${state}`] : []).join(', ') };
}

/** How wide the panel is, as what it shows: rows, cards under each other, or the phases side by side. */
export type Stage = 'rows' | 'cards' | 'columns';
export const stageOf = (width: number): Stage => width < 420 ? 'rows' : width < 900 ? 'cards' : 'columns';

/** The narrowest a card gets before a phase gives up a column of cards, and how wide a phase with nothing in it is. */
const CARD_MIN = 288;
const EMPTY = 124;
/** A phase side by side with the others: a fixed width in pixels, or its share of what is left; its columns of cards. */
export interface Track { px: number | null; share: number; cards: number }

/** The widths of the phases side by side. The fullest get a second and a third column of cards while every card stays
 * wide enough to read; one with only quiet work gets less, one with nothing the least. */
export function tracks(width: number, phases: readonly { loud: number; quiet: number }[]): Track[] {
  const all = phases.map(({ loud, quiet }): Track => loud + quiet === 0 ? { px: EMPTY, share: 0, cards: 1 } : { px: null, share: loud ? 1 : 0.55, cards: 1 });
  const left = width - all.reduce((sum, { px }) => sum + (px ?? 0), 0), alone = all.filter(({ px }) => px === null).length === 1;
  const fits = (): boolean => { const sum = all.reduce((total, { share }) => total + share, 0); return all.every(({ share, cards }) => share < 1 || left * share / sum / cards >= CARD_MIN); };
  const fullest = all.map((track, index) => ({ track, loud: phases[index]?.loud ?? 0 })).sort((a, b) => b.loud - a.loud);
  for (const many of [4, 7]) for (const { track, loud } of fullest) {
    if (loud < (alone ? many / 2 : many)) continue;
    const { cards, share } = track;
    track.cards += 1;
    track.share = track.cards * 0.97;
    if (!fits()) { track.cards = cards; track.share = share; }
  }
  return all;
}

/** Since when, short: the time today, "yesterday" with it, else the day. */
export function sinceText(since: Date, now: number): string {
  const time = since.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }), days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(since).setHours(0, 0, 0, 0)) / 86_400_000);
  return days === 0 ? time : days === 1 ? `yesterday, ${time}` : since.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

const FILTER_KEY = 'gitspace.sidebar.show';

/** What this browser last picked to see; everything where it is missing or unreadable. */
export function readWorkFilter(): WorkFilter {
  try { const stored = window.localStorage.getItem(FILTER_KEY); return WORK_FILTERS.find(({ id }) => id === stored)?.id ?? 'all'; } catch { return 'all'; }
}

export function storeWorkFilter(filter: WorkFilter): void {
  try { window.localStorage.setItem(FILTER_KEY, filter); } catch { /* private mode */ }
}
