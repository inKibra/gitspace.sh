// The Inbox's rows from what the browser already holds (docs/INBOX-DESIGN.md §3, §6): each workspace's status row with
// its open items, the directory's machines and placements, the storage incidents and each project's open Chatter issue
// topics. Approvals are one row per content hash across workspaces; the badge counts fresh rows that block work.
import { waitingItemAddressed, type AccountDirectorySnapshot, type WorkspaceStatusRow } from '@gitspace/protocol/account-directory';
import { missingSecret } from '@gitspace/protocol-environment';
import type { ChatterTopic } from '@gitspace/protocol/chatter-contract';
import type { NeedPart, SettingsNeed } from '@gitspace/protocol/needs-you';
import type { NeedsYouItem, PrincipalNotice, StorageIncidentView, WorkspaceReviewWait, WorkspaceWaits } from '@gitspace/protocol/rpc-contract';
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

/** A row no one workspace owns: a machine that should be online and is not, an object the storage watchdog stopped or
 * flagged (one row per object, its newest incident with how many are open, about the workspace or project the object
 * belongs to when its name says so), a secret of a project that setup stops for (`secret`, one row however many
 * `workspaces` wait for it), or a row the server's Needs you holds for the viewer (`automation`: a failing
 * automation; `api-clients`: the legacy API clients revoked soon, about no project; `environment`: an Environment
 * proposal to decide; `script-prompt`: a running approved script asks the viewer something on its prompt page;
 * `bot-secret`: a bot the viewer sponsors asks to use its own secret once; `sign-in`: a program in a workspace waits
 * for the viewer to sign in on a page; the server has already chosen who sees each), or what waits for the viewer in
 * Settings (`settings`, the same row its page shows). An alert whose newest
 * occurrence is over two days old is `stale`: folded and not counted; a paused object never is, since it blocks work. */
export type AccountItem =
  | { key: string; kind: 'secret'; projectId: string; name: string; workspaces: readonly string[]; since: string | null; stale: false }
  | { key: string; kind: 'machine'; projectId: string | null; machineId: string; label: string; state: string; error: string | null; workspaces: readonly { projectId: string; workspaceId: string }[]; stale: false }
  | { key: string; kind: 'incident'; projectId: string | null; workspaceId: string | null; incident: StorageIncidentView; count: number; paused: boolean; stale: boolean }
  | { key: string; kind: 'automation'; projectId: string; item: Extract<NeedsYouItem, { kind: 'automation' }>; stale: false }
  | { key: string; kind: 'api-clients'; projectId: null; item: Extract<NeedsYouItem, { kind: 'api-clients' }>; stale: false }
  | { key: string; kind: 'environment'; projectId: string; item: Extract<NeedsYouItem, { kind: 'environment' }>; stale: false }
  | { key: string; kind: 'script-prompt'; projectId: string; item: Extract<NeedsYouItem, { kind: 'script-prompt' }>; stale: false }
  | { key: string; kind: 'bot-secret'; projectId: string; item: Extract<NeedsYouItem, { kind: 'bot-secret' }>; stale: false }
  | { key: string; kind: 'sign-in'; projectId: string; item: Extract<NeedsYouItem, { kind: 'sign-in' }>; stale: false }
  | { key: string; kind: 'settings'; projectId: string | null; need: SettingsNeed; stale: false };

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
  /** The viewer's Needs-you rows, notices not yet cleared and what waits for them in Settings, as the server read them.
   * `unread`: the parts of Settings it could not read. */
  needsYou: { items: readonly NeedsYouItem[]; notices: readonly PrincipalNotice[]; settings: readonly SettingsNeed[]; unread: readonly NeedPart[] };
  /** Who asks for the handle of the viewer's workspaces, and which workspaces they put off; null before it is read, and
   * from a server that doesn't keep it. */
  waits: WorkspaceWaits | null;
  /** The reviews the viewer is asked for, and those of workspaces they hold; none from a server that doesn't keep them. */
  reviews: readonly WorkspaceReviewWait[];
  /** Each bot on the account to its sponsor, null while it is blocked: who a workspace only bots hold asks. */
  sponsors: ReadonlyMap<string, string | null>;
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
 * but a script's version, which is always a row of Settings (`needsYou.settings`). */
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

/** The secret a workspace's item waits for, when its setup stopped for want of one. */
export function secretOf(item: WaitingItem): string | null {
  return item.kind === 'setup-failed' ? missingSecret(item.title) : null;
}

/** The account's rows in the scope, in order: paused objects, missing secrets, no model provider connected, machines
 * that should be online and are offline or failed (with the workspaces held on them or whose setup failed there),
 * failing automations, then the alerts, newest first, stale ones last. */
export function accountItems(sources: InboxSources, scope: Scope, now: number): AccountItem[] {
  const secrets = new Map<string, Extract<AccountItem, { kind: 'secret' }>>();
  for (const { projectId, workspaceId, item } of workspaceItems(sources, scope, now)) {
    const name = secretOf(item);
    if (name === null) continue;
    const key = `secret:${projectId}:${name}`, known = secrets.get(key), workspaces = new Set([...known?.workspaces ?? [], workspaceId]);
    secrets.set(key, { key, kind: 'secret', projectId, name, workspaces: [...workspaces], since: [known?.since ?? null, item.since].filter(each => each !== null).sort()[0] ?? null, stale: false });
  }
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
  const serverRows = sources.needsYou.items.flatMap((item): AccountItem[] => item.kind === 'api-clients' ? [{ key: `needs-you:${item.id}`, kind: 'api-clients', projectId: null, item, stale: false }]
    // `settings` has these, with every other row that is dealt with in Settings.
    : item.kind === 'bot' || item.kind === 'script' || item.kind === 'slack-update' || item.kind === 'machine-profile' || item.kind === 'profile-machine' || !inScope(scope, item.projectId) ? []
    : item.kind === 'environment' ? [{ key: `needs-you:${item.id}`, kind: 'environment', projectId: item.projectId, item, stale: false }]
    : item.kind === 'script-prompt' ? [{ key: `needs-you:${item.id}`, kind: 'script-prompt', projectId: item.projectId, item, stale: false }]
    : item.kind === 'bot-secret' ? [{ key: `needs-you:${item.id}`, kind: 'bot-secret', projectId: item.projectId, item, stale: false }]
    // Another person's sign-in is shown in its workspace only.
    : item.kind === 'sign-in' ? item.signIn.ask === null || Date.parse(item.signIn.expiresAt) <= now ? [] : [{ key: `needs-you:${item.id}`, kind: 'sign-in', projectId: item.projectId, item, stale: false }]
    : [{ key: `needs-you:${item.id}`, kind: 'automation', projectId: item.projectId, item, stale: false }]);
  const settings = sources.needsYou.settings.filter(({ waitsFor, projectIds }) => waitsFor === null && (projectIds === null || projectIds.some(projectId => inScope(scope, projectId))))
    .map((need): AccountItem => ({ key: `settings:${need.id}`, kind: 'settings', projectId: need.projectIds?.length === 1 ? need.projectIds[0] ?? null : null, need, stale: false }));
  return [...incidents.filter(item => item.paused), ...secrets.values(), ...machines, ...serverRows, ...settings, ...incidents.filter(item => !item.paused && !item.stale), ...incidents.filter(item => item.stale)];
}

/** The viewer's notices in the scope, newest first: listed, never counted. A notice about a workspace is in its
 * project's scope; any other is in every scope. A request for a handle is a row of its workspace (`handleRequests`). */
export function noticeItems(sources: InboxSources, scope: Scope): PrincipalNotice[] {
  return sources.needsYou.notices.filter(notice => inScope(scope, 'workspace' in notice ? notice.workspace.projectId : null) && (notice.kind !== 'handle.requested' || sources.waits === null));
}

/** The open requests at `now` for the handle of workspaces the viewer holds, or a bot they sponsor holds, oldest first. */
export function handleRequests(sources: InboxSources, scope: Scope, now: number): WorkspaceWaits['requests'] {
  const live = liveProjects(sources);
  return (sources.waits?.requests ?? []).filter(({ projectId, expiresAt }) => inScope(scope, projectId) && (live === null || live.has(projectId)) && Date.parse(expiresAt) > now);
}

/** The workspaces the viewer put off that stay so at `now`: until their time comes, and only while nothing about them
 * changed (`since` of their status row) and nobody asked for their handle since. */
export function putOff(sources: InboxSources, now: number): ReadonlyMap<string, WorkspaceWaits['later'][number]> {
  return new Map((sources.waits?.later ?? []).filter(({ workspaceId, until, since, at }) => (until === null || Date.parse(until) > now)
    && since === (sources.rows.find((row) => row.workspaceId === workspaceId)?.since ?? null)
    && !sources.waits?.requests.some((request) => request.workspaceId === workspaceId && request.createdAt > at)).map((later) => [later.workspaceId, later]));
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

/** The scripts waiting for the viewer's approval that a workspace's agent submitted, each with its row of Settings
 * (`key`, as `accountItems` has it). */
function submittedScripts(sources: InboxSources): { workspaceId: string; key: string }[] {
  const { items, settings } = sources.needsYou;
  return items.flatMap(item => item.kind === 'script' && item.script.workspaceId !== null && settings.some(({ id, waitsFor }) => waitsFor === null && id === `script:${item.script.scriptId}@${item.script.n}`) ? [{ workspaceId: item.script.workspaceId, key: `settings:script:${item.script.scriptId}@${item.script.n}` }] : []);
}

/**
 * What the Inbox badge and Needs you count in the scope (decision 2a): every fresh row of a workspace, each approval by
 * content hash (not once per asking workspace), each request for a handle, and the account's rows, a missing secret once
 * among them. Issue topics are listed, never counted; a row waiting longer than two days, one of a workspace the viewer
 * put off, or one cleared in this tab (held for Undo or sent), leaves the count.
 */
export function inboxCount(sources: InboxSources, scope: Scope, cleared: (key: string) => boolean, now: number): number {
  const later = putOff(sources, now), laterScripts = new Set(submittedScripts(sources).filter(({ workspaceId }) => later.has(workspaceId)).map(({ key }) => key));
  const items = workspaceItems(sources, scope, now).filter(entry => entry.item.kind !== 'lifecycle-approval' && secretOf(entry.item) === null && !later.has(entry.workspaceId) && fresh(entry.item.since, now) && !cleared(entry.key)).length;
  const requests = handleRequests(sources, scope, now).filter(({ workspaceId }) => !later.has(workspaceId)).length;
  const approvals = approvalGroups(sources, scope).flatMap(group => group.entries).filter(entry => fresh(entrySince(entry), now) && !cleared(entry.key)).length;
  const account = accountItems(sources, scope, now).filter(item => !item.stale && !laterScripts.has(item.key) && !cleared(item.key)).length;
  return items + requests + approvals + account;
}

/** The workspaces with a counted row: Needs you lists these. A script waiting for the viewer's approval counts for the
 * workspace whose agent submitted it; a sign-in and what a running script asks for the one they run in, also where the
 * viewer put it off: its agent asks something new. */
export function needsYou(sources: InboxSources, cleared: (key: string) => boolean, now: number): Set<string> {
  const later = putOff(sources, now);
  const waiting = workspaceItems(sources, null, now).filter(entry => fresh(entry.item.since, now) && !cleared(entry.key));
  const running = accountItems(sources, null, now).flatMap(item => item.kind === 'sign-in' ? [item.item.signIn.workspaceId] : item.kind === 'script-prompt' ? [item.item.scriptPrompt.workspaceId] : []);
  return new Set([...[...waiting, ...submittedScripts(sources), ...handleRequests(sources, null, now)].map(({ workspaceId }) => workspaceId).filter(workspaceId => !later.has(workspaceId)), ...running]);
}
