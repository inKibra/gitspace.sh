// The Inbox's rows from what the browser already holds (docs/INBOX-DESIGN.md §3, §6): each workspace's status row with
// its open items, the directory's machines and placements, the storage incidents and each project's open Chatter issue
// topics. Approvals are one row per content hash across workspaces; the badge counts fresh rows that block work.
import { waitingItemAddressed, type AccountDirectorySnapshot, type WorkspaceStatusRow } from '@gitspace/protocol/account-directory';
import type { ScriptAsks } from '@gitspace/protocol/approved-scripts';
import type { ChatterTopic } from '@gitspace/protocol/chatter-contract';
import type { NeedsYouItem, PrincipalNotice, SecretAskTold, StorageIncidentView } from '@gitspace/protocol/rpc-contract';
import type { ProjectAction } from '@gitspace/protocol/teams';
import type { WaitingItem } from '@gitspace/protocol-workspace';

/** A row waiting longer than this leaves the count; it stays listed. */
export const STALE_AFTER_MS = 2 * 24 * 60 * 60_000;

/** One open item of one workspace, keyed for the tab's held actions. */
export interface WorkspaceItem { key: string; projectId: string; workspaceId: string; item: WaitingItem }

/** One execution waiting for approval, by content hash: where it is declared and which agents' questions wait on it. */
export interface ApprovalEntry {
  key: string;
  projectId: string;
  hash: string;
  label: string;
  fileName: string | null;
  phase: string | null;
  declaredIn: readonly string[];
  waiting: readonly { workspaceId: string; questionId: string; since: string | null }[];
}
/** The approvals declared in one place of a project: on its base branch, or in one workspace. */
export interface ApprovalGroup { key: string; projectId: string; place: { kind: 'base' } | { kind: 'workspace'; workspaceId: string }; entries: readonly ApprovalEntry[] }

/** A row no one workspace owns: no model provider connected (`inference`, about no project), a machine that should be
 * online and is not, an object the storage watchdog stopped
 * or flagged (one row per object, its newest incident with how many are open, about the workspace or project the
 * object belongs to when its name says so), or a row the server's Needs you holds for the viewer (`automation`: a
 * failing automation; `bot`: a bot blocked because its sponsor left or lost Admin, about no project; `api-clients`: the
 * legacy API clients revoked soon, about no project; `slack-update`: the team's Slack app to update and reinstall,
 * about no project; `environment`: an Environment proposal to decide; `script`: an approved-script version to decide or
 * forwarded to the viewer; `machine-profile`: a Lead's machine profile proposal to decide, about no project;
 * `profile-machine`: a profile version to decide on the viewer's own machine, about no project;
 * `script-prompt`: a running approved script asks the viewer something on its prompt page; `bot-secret`: a bot the
 * viewer sponsors asks to use its own secret once; the server has already chosen who sees each), or somebody who told
 * the viewer they have none of a secret their project asks for (`secret-ask`). An alert whose newest
 * occurrence is over two days old is `stale`: folded and not counted; a paused object never is, since it blocks work. */
export type AccountItem =
  | { key: string; kind: 'inference'; projectId: null; stale: false }
  | { key: string; kind: 'machine'; projectId: string | null; machineId: string; label: string; state: string; error: string | null; workspaces: readonly { projectId: string; workspaceId: string }[]; stale: false }
  | { key: string; kind: 'incident'; projectId: string | null; workspaceId: string | null; incident: StorageIncidentView; count: number; paused: boolean; stale: boolean }
  | { key: string; kind: 'automation'; projectId: string; item: Extract<NeedsYouItem, { kind: 'automation' }>; stale: false }
  | { key: string; kind: 'bot'; projectId: null; item: Extract<NeedsYouItem, { kind: 'bot' }>; stale: false }
  | { key: string; kind: 'api-clients'; projectId: null; item: Extract<NeedsYouItem, { kind: 'api-clients' }>; stale: false }
  | { key: string; kind: 'slack-update'; projectId: null; item: Extract<NeedsYouItem, { kind: 'slack-update' }>; stale: false }
  | { key: string; kind: 'environment'; projectId: string; item: Extract<NeedsYouItem, { kind: 'environment' }>; stale: false }
  | { key: string; kind: 'script'; projectId: string; item: Extract<NeedsYouItem, { kind: 'script' }>; stale: false }
  | { key: string; kind: 'machine-profile'; projectId: null; item: Extract<NeedsYouItem, { kind: 'machine-profile' }>; stale: false }
  | { key: string; kind: 'profile-machine'; projectId: null; item: Extract<NeedsYouItem, { kind: 'profile-machine' }>; stale: false }
  | { key: string; kind: 'script-prompt'; projectId: string; item: Extract<NeedsYouItem, { kind: 'script-prompt' }>; stale: false }
  | { key: string; kind: 'bot-secret'; projectId: string; item: Extract<NeedsYouItem, { kind: 'bot-secret' }>; stale: false }
  | { key: string; kind: 'secret-ask'; projectId: string; told: SecretAskTold; stale: false };

/** One open issue: a Chatter issue topic, or the topics of the same key open in several projects, one row. Each place is
 * a project's topic with the workspace that posted in it last. `workspaces`: every workspace that posted, newest first
 * (a GitSpace runtime-failure post's author id is its workspace). Posts and repeats are summed. */
export interface IssueItem {
  key: string;
  topicKey: string;
  display: string;
  places: readonly { projectId: string; topic: ChatterTopic; workspaceId: string | null }[];
  workspaces: readonly string[];
  posts: number;
  repeats: number;
  gitspace: boolean;
  marked: boolean;
}

export interface InboxSources {
  rows: readonly WorkspaceStatusRow[];
  directory: Pick<AccountDirectorySnapshot, 'projects' | 'workspaces' | 'placements' | 'machines'> | null;
  incidents: readonly StorageIncidentView[];
  topics: ReadonlyMap<string, readonly ChatterTopic[]>;
  /** Machines whose offline row the person dismissed, until they are online again. */
  dismissedMachines: ReadonlySet<string>;
  /** The principal looking; null before it is known, and then every item is addressed to them. */
  viewer: string | null;
  /** Whether the viewer's team role inspects, pauses and resumes objects (`account.resources`): Owners and Admins. */
  managesStorage: boolean;
  /** The viewer's Needs-you rows and notices not yet cleared, as the server read them. */
  needsYou: { items: readonly NeedsYouItem[]; notices: readonly PrincipalNotice[] };
  /** Each bot on the account to its sponsor, null while it is blocked: who a workspace only bots hold asks. */
  sponsors: ReadonlyMap<string, string | null>;
  /** Whether the team's default inference profile or the viewer's own accounts have a provider signed in; null until read, or
   * when the read failed. */
  providerConnected: boolean | null;
  /** Who has none of a secret a project asks for, and waits for the viewer to say what to do. */
  secretAsks: readonly SecretAskTold[];
  /** What people asked each other about the scripts among the rows, and which of them the viewer's agents are stuck on. */
  scriptAsks: ScriptAsks;
}

/** The project ids a view shows; null shows every one. */
export type Scope = ReadonlySet<string> | null;

/** Whether a row is in the scope; an account row about no project is in every scope. */
function inScope(scope: Scope, projectId: string | null): boolean {
  return scope === null || projectId === null || scope.has(projectId);
}

export function fresh(since: string | null, now: number): boolean {
  return since === null || now - Date.parse(since) <= STALE_AFTER_MS;
}

/** Workspaces of live projects: an archived or deleting project's rows are hidden, as the sidebar hides them. */
function liveProjects(sources: InboxSources): ReadonlySet<string> | null {
  if (!sources.directory) return null;
  return new Set(sources.directory.projects.filter(project => project.archivedAt === null && project.lifecycle !== 'deleting').map(project => project.id));
}

/** Whether the viewer's role in a project allows an action; a project without `viewerRole` (a worker before roles on
 * the directory) allows it, and the server alone decides. */
export function roleAllows(sources: InboxSources, projectId: string, action: ProjectAction): boolean {
  const role = sources.directory?.projects.find(project => project.id === projectId)?.viewerRole;
  return !role || role.allowed.includes(action);
}

/** Whether an open item is addressed to the viewer (`waitingItemAddressed`); before the viewer is known, every item is
 * but a script's version, whose row is always its approver's Needs-you row (`accountItems`). */
function addressed(sources: InboxSources, row: WorkspaceStatusRow, item: WaitingItem, now: number): boolean {
  if (sources.viewer === null) return item.kind !== 'script';
  const role = sources.directory?.projects.find(project => project.id === row.projectId)?.viewerRole;
  return waitingItemAddressed({ principalId: sources.viewer, role, sponsors: sources.sponsors }, row, item, now);
}

/** Every open item addressed to the viewer at `now` of every live workspace in the scope, oldest first per workspace. */
export function workspaceItems(sources: InboxSources, scope: Scope, now: number): WorkspaceItem[] {
  const live = liveProjects(sources);
  return sources.rows.flatMap(row => live && !live.has(row.projectId) || !inScope(scope, row.projectId) ? []
    : (row.waiting?.items ?? []).filter(item => addressed(sources, row, item, now)).map(item => ({ key: `${row.workspaceId}:${item.key}`, projectId: row.projectId, workspaceId: row.workspaceId, item })));
}

/** The approvals waiting in the scope, one entry per content hash and project, grouped by where they are declared: the
 * base branch (the project's own workspace) when it declares them, otherwise the first workspace that does. */
export function approvalGroups(sources: InboxSources, scope: Scope): ApprovalGroup[] {
  const entries = new Map<string, { projectId: string; hash: string; label: string; fileName: string | null; phase: string | null; declaredIn: string[]; waiting: { workspaceId: string; questionId: string; since: string | null }[] }>();
  // An approval is addressed whatever the time, so any `now` reads the same ones.
  for (const { projectId, workspaceId, item } of workspaceItems(sources, scope, Date.now())) {
    if (item.kind !== 'lifecycle-approval' || !roleAllows(sources, projectId, 'environment.approve')) continue;
    for (const script of item.scripts) {
      const key = `approval:${projectId}:${script.hash}`;
      const entry = entries.get(key) ?? { projectId, hash: script.hash, label: script.label, fileName: script.fileName, phase: script.phase, declaredIn: [], waiting: [] };
      if (!entry.declaredIn.includes(workspaceId)) entry.declaredIn.push(workspaceId);
      entry.waiting.push({ workspaceId, questionId: item.key, since: item.since });
      entries.set(key, entry);
    }
  }
  const groups = new Map<string, ApprovalGroup & { entries: ApprovalEntry[] }>();
  for (const [key, entry] of entries) {
    const base = entry.declaredIn.includes(entry.projectId);
    const place: ApprovalGroup['place'] = base ? { kind: 'base' } : { kind: 'workspace', workspaceId: entry.declaredIn[0] ?? entry.projectId };
    const groupKey = `${entry.projectId}:${place.kind === 'base' ? 'base' : place.workspaceId}`;
    const group = groups.get(groupKey) ?? { key: groupKey, projectId: entry.projectId, place, entries: [] };
    group.entries.push({ key, ...entry });
    groups.set(groupKey, group);
  }
  return [...groups.values()];
}

/** The oldest wait on an approval: when it entered the Inbox. */
export function entrySince(entry: ApprovalEntry): string | null {
  return entry.waiting.map(wait => wait.since).filter(since => since !== null).sort()[0] ?? null;
}

/** The workspace or project an object belongs to, from the name it was made under: `<account>:<workspace or project>`,
 * or a workspace context's `[account, project, workspace]`. A project's base workspace is the project. */
function incidentPlace(name: string | null, directory: InboxSources['directory']): { projectId: string | null; workspaceId: string | null } {
  const none = { projectId: null, workspaceId: null };
  if (name === null || !directory) return none;
  if (name.startsWith('[')) {
    const parsed: unknown = JSON.parse(name);
    if (!Array.isArray(parsed) || typeof parsed[1] !== 'string' || typeof parsed[2] !== 'string') return none;
    return { projectId: parsed[1], workspaceId: parsed[2] === parsed[1] ? null : parsed[2] };
  }
  const id = name.slice(name.indexOf(':') + 1);
  const workspace = directory.workspaces.find(candidate => candidate.id === id);
  if (workspace) return { projectId: workspace.projectId, workspaceId: id === workspace.projectId ? null : id };
  return directory.projects.some(project => project.id === id) ? { projectId: id, workspaceId: null } : none;
}

/** The account's rows in the scope, in order: paused objects, no model provider connected, machines that should be
 * online and are offline or failed (with the workspaces held on them or whose setup failed there), failing automations,
 * then the alerts, newest first, stale ones last. */
export function accountItems(sources: InboxSources, scope: Scope, now: number): AccountItem[] {
  const machines: AccountItem[] = (sources.directory?.machines ?? []).flatMap(machine => {
    if (machine.desiredState !== 'online' || (machine.state !== 'offline' && machine.state !== 'error') || sources.dismissedMachines.has(machine.id)) return [];
    const held = (sources.directory?.placements ?? []).filter(placement => placement.holderId === machine.id).map(placement => ({ projectId: placement.projectId, workspaceId: placement.spaceId }));
    const failed = sources.rows.filter(row => row.waiting?.items.some(item => item.kind === 'setup-failed' && item.machineId === machine.id)).map(row => ({ projectId: row.projectId, workspaceId: row.workspaceId }));
    const workspaces = [...held, ...failed].filter((workspace, index, all) => all.findIndex(other => other.workspaceId === workspace.workspaceId) === index);
    const projects = new Set(workspaces.map(workspace => workspace.projectId));
    const projectId = projects.size === 1 ? [...projects][0] ?? null : null;
    if (!inScope(scope, projectId)) return [];
    return [{ key: `machine:${machine.id}`, kind: 'machine', projectId, machineId: machine.id, label: machine.label, state: machine.state, error: machine.error, workspaces, stale: false }];
  });
  const byObject = new Map<string, StorageIncidentView[]>();
  for (const incident of sources.incidents) if (incident.resolvedAt === null) byObject.set(incident.objectId, [...byObject.get(incident.objectId) ?? [], incident]);
  const incidents = [...byObject.values()].flatMap((open): Extract<AccountItem, { kind: 'incident' }>[] => {
    const newest = open.toSorted((left, right) => left.at.localeCompare(right.at)).at(-1);
    if (!newest) return [];
    const place = incidentPlace(open.find(incident => incident.name !== null)?.name ?? null, sources.directory);
    if (!inScope(scope, place.projectId)) return [];
    const paused = open.some(incident => incident.kind === 'quarantine');
    return [{ key: `incident:${newest.objectId}`, kind: 'incident', ...place, incident: newest, count: open.length, paused, stale: !paused && !fresh(newest.at, now) }];
  }).sort((left, right) => right.incident.at.localeCompare(left.incident.at));
  const serverRows = sources.needsYou.items.flatMap((item): AccountItem[] => item.kind === 'bot'
    ? [{ key: `needs-you:${item.id}`, kind: 'bot', projectId: null, item, stale: false }]
    : item.kind === 'api-clients' ? [{ key: `needs-you:${item.id}`, kind: 'api-clients', projectId: null, item, stale: false }]
    : item.kind === 'slack-update' ? [{ key: `needs-you:${item.id}`, kind: 'slack-update', projectId: null, item, stale: false }]
    : item.kind === 'machine-profile' ? [{ key: `needs-you:${item.id}`, kind: 'machine-profile', projectId: null, item, stale: false }]
    : item.kind === 'profile-machine' ? [{ key: `needs-you:${item.id}`, kind: 'profile-machine', projectId: null, item, stale: false }]
    : !inScope(scope, item.projectId) ? []
    : item.kind === 'environment' ? [{ key: `needs-you:${item.id}`, kind: 'environment', projectId: item.projectId, item, stale: false }]
    : item.kind === 'script' ? [{ key: `needs-you:${item.id}`, kind: 'script', projectId: item.projectId, item, stale: false }]
    : item.kind === 'script-prompt' ? [{ key: `needs-you:${item.id}`, kind: 'script-prompt', projectId: item.projectId, item, stale: false }]
    : item.kind === 'bot-secret' ? [{ key: `needs-you:${item.id}`, kind: 'bot-secret', projectId: item.projectId, item, stale: false }]
    : [{ key: `needs-you:${item.id}`, kind: 'automation', projectId: item.projectId, item, stale: false }]);
  const inference: AccountItem[] = sources.providerConnected === false ? [{ key: 'inference:provider', kind: 'inference', projectId: null, stale: false }] : [];
  const secretAsks = sources.secretAsks.filter(told => inScope(scope, told.projectId))
    .map((told): AccountItem => ({ key: `secret-ask:${told.projectId}:${told.name}:${told.person.principalId}`, kind: 'secret-ask', projectId: told.projectId, told, stale: false }));
  return [...incidents.filter(item => item.paused), ...inference, ...machines, ...serverRows, ...secretAsks, ...incidents.filter(item => !item.paused && !item.stale), ...incidents.filter(item => item.stale)];
}

/** The viewer's notices in the scope, newest first: listed, never counted. A notice about a workspace is in its
 * project's scope; any other is in every scope. */
export function noticeItems(sources: InboxSources, scope: Scope): PrincipalNotice[] {
  return sources.needsYou.notices.filter(notice => inScope(scope, 'workspace' in notice ? notice.workspace.projectId : null));
}

/** The open issues of the projects in the scope, newest first: one per topic key, across projects. */
export function issueItems(sources: InboxSources, scope: Scope): IssueItem[] {
  const live = liveProjects(sources);
  const byKey = new Map<string, { projectId: string; topic: ChatterTopic }[]>();
  for (const [projectId, topics] of sources.topics) {
    if (live && !live.has(projectId) || !inScope(scope, projectId)) continue;
    for (const topic of topics) if (topic.state === 'open') byKey.set(topic.key, [...byKey.get(topic.key) ?? [], { projectId, topic }]);
  }
  const lastAt = (topic: ChatterTopic) => new Date(topic.lastAt).getTime();
  return [...byKey].map(([topicKey, found]): IssueItem & { at: number } => {
    const places = found.toSorted((left, right) => lastAt(right.topic) - lastAt(left.topic))
      .map(({ projectId, topic }) => ({ projectId, topic, workspaceId: topic.participants.find(author => author.kind === 'workspace' || author.kind === 'gitspace')?.id ?? null }));
    const workspaces = [...new Set(places.flatMap(place => place.topic.participants.flatMap(author => author.kind === 'workspace' || author.kind === 'gitspace' ? [author.id] : [])))];
    const sum = (count: (topic: ChatterTopic) => number) => places.reduce((total, place) => total + count(place.topic), 0);
    return {
      key: `issue:${topicKey}`, topicKey, display: places[0]?.topic.display ?? topicKey, places, workspaces, posts: sum(topic => topic.posts), repeats: sum(topic => topic.repeats),
      gitspace: places.some(place => place.topic.participants.some(author => author.kind === 'gitspace')), marked: places.some(place => place.topic.marked !== null),
      at: places[0] ? lastAt(places[0].topic) : 0,
    };
  }).sort((left, right) => right.at - left.at);
}

/**
 * What the Inbox badge and Needs you count in the scope (decision 2a): every fresh row of a workspace, each approval by
 * content hash (not once per asking workspace), and the account's rows. Issue topics are listed, never counted; a row
 * waiting longer than two days, or cleared in this tab (held for Undo or sent), leaves the count.
 */
export function inboxCount(sources: InboxSources, scope: Scope, cleared: (key: string) => boolean, now: number): number {
  const items = workspaceItems(sources, scope, now).filter(entry => entry.item.kind !== 'lifecycle-approval' && fresh(entry.item.since, now) && !cleared(entry.key)).length;
  const approvals = approvalGroups(sources, scope).flatMap(group => group.entries).filter(entry => fresh(entrySince(entry), now) && !cleared(entry.key)).length;
  const account = accountItems(sources, scope, now).filter(item => !item.stale && !cleared(item.key)).length;
  return items + approvals + account;
}

/** The workspaces with a counted row: Needs you lists these. A script waiting for the viewer's approval counts for the
 * workspace whose agent submitted it. */
export function needsYou(sources: InboxSources, cleared: (key: string) => boolean, now: number): Set<string> {
  const waiting = workspaceItems(sources, null, now).filter(entry => fresh(entry.item.since, now) && !cleared(entry.key)).map(entry => entry.workspaceId);
  const scripts = accountItems(sources, null, now).flatMap(item => item.kind === 'script' && item.item.script.workspaceId !== null && !cleared(item.key) ? [item.item.script.workspaceId] : []);
  return new Set([...waiting, ...scripts]);
}
