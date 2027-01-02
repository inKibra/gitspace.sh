// Teams roles at two levels, with no shared names (TEAMS-DESIGN §3, §4). An account role (fixed: Owner, Admin, Member)
// decides only the account pages. A project role (one per project membership) decides everything inside that project;
// Lead is fixed with every permission, the defaults are editable, and teams add custom roles. Owners are implicitly
// Lead in every project. Pure data and functions: the worker enforces with them and the web mirrors them for disabled
// states and refusal text.
import { z } from 'zod';
import { WorkspacePhaseSchema, type WorkspacePhase } from '@gitspace/protocol-workspace';
import type { GitSpaceProcedurePath } from './account-rpc.js';
import { ChatterTopicActionSchema } from './chatter-contract.js';
import { skillListScopeSchema, type SkillListScope } from './skills-contract.js';
import type { RuntimeSessionCommand } from '@gitspace/protocol-runtime/session-controls';
import { decodeDeviceInviteToken, type StepUpAction, type StepUpPurpose } from './device-grant.js';
import { CUT_OFF_KINDS, cutOffDigest } from './people-contract.js';
export type { AuditGroup } from './audit.js';

export type AccountRole = 'owner' | 'admin' | 'member';
export const ACCOUNT_ROLES: readonly AccountRole[] = ['owner', 'admin', 'member'];
const ACCOUNT_ROLE_SET: ReadonlySet<unknown> = new Set(ACCOUNT_ROLES);
export function isAccountRole(value: unknown): value is AccountRole {
  return ACCOUNT_ROLE_SET.has(value);
}

export type AccountAction =
  | 'account.view' | 'account.team' | 'account.bots' | 'account.owners' | 'account.roles' | 'account.inference'
  | 'account.connections' | 'account.credentials' | 'account.resources' | 'account.source' | 'account.audit'
  | 'account.instructions' | 'account.billing';

export type ProjectAction =
  | 'members.manage' | 'project.settings'
  | 'workspace.create' | 'workspace.claim' | 'workspace.ask' | 'workspace.takeover' | 'workspace.assign'
  | 'workspace.archive' | 'workspace.delete' | 'notes.delete'
  | 'phase.plan' | 'phase.code' | 'phase.review' | 'phase.ship'
  | 'environment.approve' | 'services.share'
  | 'secrets.view' | 'secrets.edit' | 'secrets.rules' | 'connections.edit'
  | 'automations.propose' | 'automations.enable'
  | 'chatter.post' | 'chatter.pin' | 'chatter.close';

export interface PermissionRow<A extends AccountAction | ProjectAction> {
  readonly action: A;
  readonly label: string;
  /** Completes "… can't <phrase>". */
  readonly phrase: string;
}
export interface PermissionGroup<A extends AccountAction | ProjectAction> {
  readonly title: string;
  readonly description: string;
  readonly rows: readonly PermissionRow<A>[];
}

/** The project matrix's rows, grouped as the role editor shows them. */
export const PROJECT_PERMISSIONS: readonly PermissionGroup<ProjectAction>[] = [
  { title: 'Members and settings', description: 'Who is in the project and with which project role, and the project’s own settings.', rows: [
    { action: 'members.manage', label: 'Manage members: add, remove, set project roles', phrase: 'manage members' },
    { action: 'project.settings', label: 'Edit project settings: repositories, base branch, inference profile, plugins, Environment revisions', phrase: 'edit project settings' },
  ] },
  { title: 'Workspaces', description: 'Who may start work and who may hold the handle.', rows: [
    { action: 'workspace.create', label: 'Create workspaces', phrase: 'create workspaces' },
    { action: 'workspace.claim', label: 'Claim a free workspace', phrase: 'claim workspaces' },
    { action: 'workspace.ask', label: 'Ask a holder for the handle', phrase: 'ask for the handle' },
    { action: 'workspace.takeover', label: 'Take over a held workspace', phrase: 'take over a held workspace' },
    { action: 'workspace.assign', label: 'Assign holders', phrase: 'assign holders' },
    { action: 'workspace.archive', label: 'Archive workspaces', phrase: 'archive workspaces' },
    { action: 'workspace.delete', label: 'Delete workspaces', phrase: 'delete workspaces' },
    { action: 'notes.delete', label: 'Delete others’ notes', phrase: 'delete others’ notes' },
  ] },
  { title: 'Phase moves', description: 'Per target phase, checked against whoever started the turn.', rows: [
    { action: 'phase.plan', label: 'Move into Plan', phrase: 'move into Plan' },
    { action: 'phase.code', label: 'Move into Work', phrase: 'move into Work' },
    { action: 'phase.review', label: 'Move into Review', phrase: 'move into Review' },
    { action: 'phase.ship', label: 'Move into Ship', phrase: 'move into Ship' },
  ] },
  { title: 'Environment', description: 'Approve environment requests: workspace scripts and browser sites. Anyone with a role in the project may propose an Environment revision.', rows: [
    { action: 'environment.approve', label: 'Approve environment requests', phrase: 'approve environment requests' },
  ] },
  { title: 'Services', description: 'A link anybody can open, a private link, or GitHub access while every repository of the project is public. Sharing with people who can read a private repository needs only the right to claim workspaces.', rows: [
    { action: 'services.share', label: 'Share a running service outside the team', phrase: 'share a running service outside the team' },
  ] },
  { title: 'Secrets & connections', description: 'Values are write-only; seeing means names, rules and use.', rows: [
    { action: 'secrets.view', label: 'See project secrets and their rules', phrase: 'see project secrets' },
    { action: 'secrets.edit', label: 'Add, rotate and replace project secrets', phrase: 'edit project secrets' },
    { action: 'secrets.rules', label: 'Edit the rules of project secrets: who uses them and how they reach work', phrase: 'edit secret rules' },
    { action: 'connections.edit', label: 'Turn the team’s plugins and skills on and off', phrase: 'turn the team’s plugins and skills on or off' },
  ] },
  { title: 'Automations', description: 'Agents can propose automations too; enabling one is a person’s call.', rows: [
    { action: 'automations.propose', label: 'Propose automations', phrase: 'propose automations' },
    { action: 'automations.enable', label: 'Enable and pause automations', phrase: 'enable automations' },
  ] },
  { title: 'Chatter', description: 'Topic actions in the project’s Chatter.', rows: [
    { action: 'chatter.post', label: 'Post', phrase: 'post in Chatter' },
    { action: 'chatter.pin', label: 'Pin and rename topics', phrase: 'pin topics' },
    { action: 'chatter.close', label: 'Close topics', phrase: 'close topics' },
  ] },
];

/** The account matrix's rows: account pages, and the one thing an account role does in every project, its Instructions. */
export const ACCOUNT_PERMISSIONS: PermissionGroup<AccountAction> = { title: 'Team', description: 'Team pages, and every project’s Instructions. Anything else someone may do inside a project comes from their project role there.', rows: [
  { action: 'account.view', label: 'See team pages (read only) and their own sections', phrase: 'see team pages' },
  { action: 'account.team', label: 'Invite and remove users, set team roles, allowed email domains, create projects', phrase: 'manage the team' },
  { action: 'account.bots', label: 'Create bots, reassign and suspend bots', phrase: 'manage bots' },
  { action: 'account.roles', label: 'Edit project roles', phrase: 'edit project roles' },
  { action: 'account.inference', label: 'Edit inference profiles and providers', phrase: 'edit inference profiles' },
  { action: 'account.connections', label: 'Manage team plugins, skills and the Slack app', phrase: 'manage team plugins and skills' },
  { action: 'account.credentials', label: 'Manage team secrets and their rules', phrase: 'manage team secrets' },
  { action: 'account.resources', label: 'Manage team machines and browsers', phrase: 'manage team machines and browsers' },
  { action: 'account.source', label: 'Manage source, releases and the GitHub App', phrase: 'manage source, releases and the GitHub App' },
  { action: 'account.audit', label: 'Read the audit log', phrase: 'read the audit log' },
  { action: 'account.instructions', label: 'Edit any project’s Instructions (its Environment revisions), a member of it or not', phrase: 'edit any project’s Instructions' },
  { action: 'account.owners', label: 'Make, change or remove Owners', phrase: 'change Owners' },
  { action: 'account.billing', label: 'Billing', phrase: 'see billing' },
] };

const ROLE_NAMES: Readonly<Record<AccountRole, string>> = { owner: 'Owner', admin: 'Admin', member: 'Member' };
const ADMIN_ACTIONS: readonly AccountAction[] = ['account.view', 'account.team', 'account.bots', 'account.roles', 'account.inference', 'account.connections', 'account.credentials', 'account.resources', 'account.audit', 'account.instructions'];
/** Fixed; not editable. */
export const ACCOUNT_ROLE_ACTIONS: Readonly<Record<AccountRole, ReadonlySet<AccountAction>>> = {
  owner: new Set(ACCOUNT_PERMISSIONS.rows.map((row) => row.action)),
  admin: new Set(ADMIN_ACTIONS),
  member: new Set<AccountAction>(['account.view']),
};
export function accountRoleName(role: AccountRole): string {
  return ROLE_NAMES[role];
}

export type DefaultProjectRoleId = 'lead' | 'engineer' | 'designer' | 'contributor' | 'viewer';
export interface ProjectRole {
  /** A default's id, or `custom-<uuid>`. */
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** Lead: every permission, not editable. */
  readonly fixed: boolean;
  /** Made by the team; the defaults can be edited but not deleted. */
  readonly custom: boolean;
  readonly allowed: ReadonlySet<ProjectAction>;
}
const PROJECT_ALL = PROJECT_PERMISSIONS.flatMap((group) => group.rows.map((row) => row.action));
const PROJECT_ACTION_SET: ReadonlySet<string> = new Set(PROJECT_ALL);
export function isProjectAction(value: string): value is ProjectAction {
  return PROJECT_ACTION_SET.has(value);
}
const BASE: readonly ProjectAction[] = ['workspace.create', 'workspace.claim', 'workspace.ask', 'workspace.archive', 'phase.plan', 'automations.propose', 'chatter.post'];
export const DEFAULT_PROJECT_ROLES: Readonly<Record<DefaultProjectRoleId, ProjectRole>> = {
  lead: { id: 'lead', name: 'Lead', description: 'Fixed, with every permission, including managing members and their project roles.', fixed: true, custom: false, allowed: new Set(PROJECT_ALL) },
  engineer: { id: 'engineer', name: 'Engineer', description: 'Builds: moves into Plan, Work and Review, approves environment requests, adds and rotates secrets.', fixed: false, custom: false,
    allowed: new Set<ProjectAction>([...BASE, 'phase.code', 'phase.review', 'environment.approve', 'secrets.view', 'secrets.edit', 'chatter.pin', 'chatter.close']) },
  designer: { id: 'designer', name: 'Designer', description: 'Plans and reviews; may not move into Work or Ship.', fixed: false, custom: false,
    allowed: new Set<ProjectAction>([...BASE, 'phase.review', 'secrets.view', 'chatter.pin']) },
  contributor: { id: 'contributor', name: 'Contributor', description: 'Claims free workspaces, plans and codes; asks for held ones.', fixed: false, custom: false,
    allowed: new Set<ProjectAction>([...BASE, 'phase.code']) },
  viewer: { id: 'viewer', name: 'Viewer', description: 'Reads, posts in Chatter, asks for the handle.', fixed: false, custom: false,
    allowed: new Set<ProjectAction>(['workspace.ask', 'chatter.post']) },
};

function phraseOf(action: AccountAction | ProjectAction): string {
  for (const group of [...PROJECT_PERMISSIONS, ACCOUNT_PERMISSIONS]) {
    const row = group.rows.find((entry) => entry.action === action);
    if (row) return row.phrase;
  }
  return action;
}

/** Null when `role` may do `action`, else "Your account role (Member) can't edit inference profiles". A null role is
 * not a user of this account. `subject` names someone other than the viewer. */
export function whyAccount(role: AccountRole | null, action: AccountAction, subject?: string): string | null {
  if (role === null) return 'Not on this team';
  return ACCOUNT_ROLE_ACTIONS[role].has(action) ? null : `${subject === undefined ? 'Your' : `${subject}’s`} team role (${ROLE_NAMES[role]}) can't ${phraseOf(action)}`;
}

/** Null when `role` may do `action` in `project`, else "Your project role in Crumb (Designer) can't move into Work".
 * A null role is not a member; Owners pass Lead. */
export function whyProject(role: ProjectRole | null, project: string, action: ProjectAction, subject?: string): string | null {
  if (role === null) return subject === undefined ? `You’re not a member of ${project}` : `${subject} isn’t a member of ${project}`;
  return role.allowed.has(action) ? null : `${subject === undefined ? 'Your' : `${subject}’s`} project role in ${project} (${role.name}) can't ${phraseOf(action)}`;
}

/** Who may change a project's members: its Leads (Manage members), and Owners and Admins in projects they are in. An
 * Admin outside a project joins it first. */
export function whyMembers(actor: { accountRole: AccountRole; projectRole: ProjectRole | null }, project: string): string | null {
  const team = whyAccount(actor.accountRole, 'account.team') === null;
  if (team && actor.projectRole !== null) return null;
  if (team) return `You’re not a member of ${project}: join it first`;
  return whyProject(actor.projectRole, project, 'members.manage');
}

/** Who may save a project's Instructions (its Environment revisions), roll them back and decide proposals: its Leads
 * (Edit project settings), and Owners and Admins in every project of the team, members of it or not. */
export function whyInstructions(actor: { accountRole: AccountRole; projectRole: ProjectRole | null }, project: string): string | null {
  if (whyAccount(actor.accountRole, 'account.instructions') === null) return null;
  return whyProject(actor.projectRole, project, 'project.settings');
}

/** Who may move a workspace into Ship: Owners and Admins, and project roles with `phase.ship` (Lead by default). */
export function whyShip(actor: { accountRole: AccountRole; projectRole: ProjectRole | null }, project: string, subject?: string): string | null {
  if (actor.accountRole === 'owner' || actor.accountRole === 'admin') return null;
  return whyProject(actor.projectRole, project, 'phase.ship', subject);
}

/** Null when `actor` may move a workspace into `phase` in `project`, else the refusal text. Ship allows Owners, Admins,
 * and project roles with `phase.ship` (Lead by default); other phases follow the project role alone. */
export function whyPhaseMove(actor: { accountRole: AccountRole; projectRole: ProjectRole | null }, project: string, phase: WorkspacePhase, subject?: string): string | null {
  if (phase === 'ship') return whyShip(actor, project, subject);
  return whyProject(actor.projectRole, project, `phase.${phase}`, subject);
}

/** Someone holding a workspace's handle, named as refusals name them. */
export interface HandleHolder {
  readonly principalId: string;
  readonly name: string;
}
/** What a person does to a workspace's handle (TEAMS-DESIGN §6). */
export type HandleChange = 'claim' | 'release' | 'takeover' | 'assign' | 'ask';
/** The project action each change needs. Letting go of one's own handle needs none; letting go for someone else needs
 * `workspace.assign` (Q-H3). */
const HANDLE_ACTION: Readonly<Record<HandleChange, ProjectAction>> = {
  claim: 'workspace.claim', release: 'workspace.assign', takeover: 'workspace.takeover', assign: 'workspace.assign', ask: 'workspace.ask',
};
/** A handle change as its rules read it. `target`: whom `assign` adds, or whom `release` lets go for when not the
 * actor; `role` is theirs in the project. */
export interface HandleAttempt {
  readonly change: HandleChange;
  readonly actor: { readonly principalId: string; readonly role: ProjectRole | null };
  readonly project: string;
  readonly workspace: string;
  readonly holders: readonly HandleHolder[];
  readonly target?: HandleHolder & { readonly role: ProjectRole | null };
}

/** "Rina holds", "Rina and Theo hold", "Rina, Theo and Maya hold". */
function holdersHold(holders: readonly HandleHolder[]): string {
  const names = holders.map((holder) => holder.name);
  const listed = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join('');
  return `${listed} ${names.length > 1 ? 'hold' : 'holds'}`;
}

/** Null when the change may be made, else why not: "Rina holds slot-holds: ask for the handle". A person who is not
 * a member is refused by role first. */
export function whyHandle(attempt: HandleAttempt): string | null {
  const { change, actor, project, workspace, holders, target } = attempt;
  const holds = (principalId: string) => holders.some((holder) => holder.principalId === principalId);
  if (change === 'release' && (target === undefined || target.principalId === actor.principalId)) {
    if (actor.role === null) return whyProject(null, project, 'workspace.claim');
    return holds(actor.principalId) ? null : `You don’t hold ${workspace}`;
  }
  const role = whyProject(actor.role, project, HANDLE_ACTION[change]);
  if (role !== null) return role;
  if (change === 'release') return target === undefined || holds(target.principalId) ? null : `${target.name} doesn’t hold ${workspace}`;
  if (change === 'assign') {
    if (target === undefined) return 'Choose whom to assign';
    if (holds(target.principalId)) return `${target.name} already holds ${workspace}`;
    return whyProject(target.role, project, 'workspace.claim', target.name);
  }
  if (holds(actor.principalId)) return `You already hold ${workspace}`;
  if (change === 'claim') return holders.length === 0 ? null : `${holdersHold(holders)} ${workspace}: ask for the handle`;
  return holders.length === 0 ? `${workspace} is free: claim it` : null;
}

/** Null when the actor may drive the workspace's agent (prompt, steer, answer, stop), else why not: their role may
 * not hold workspaces, the workspace is free, or someone else holds it. */
export function driveRefusal(attempt: Omit<HandleAttempt, 'change' | 'target'>): string | null {
  const { actor, project, workspace, holders } = attempt;
  const role = whyProject(actor.role, project, 'workspace.claim');
  if (role !== null) return role;
  if (holders.some((holder) => holder.principalId === actor.principalId)) return null;
  return holders.length === 0 ? `${workspace} is free: claim it to prompt` : `${holdersHold(holders)} ${workspace}: ask for the handle`;
}

/**
 * Null when the actor may change what machines do in a workspace (attach or detach one, start or stop its services,
 * discard or restore its files), else why not: whoever holds the workspace may. A project's own space (`base`) is where a
 * machine keeps the project's copy of its repository, a project setting: while nobody holds it, a role that edits project
 * settings may too.
 */
export function machinesRefusal(attempt: Omit<HandleAttempt, 'change' | 'target'> & { readonly base: boolean }): string | null {
  const { actor, project, workspace, holders, base } = attempt;
  if (base && holders.length === 0 && whyProject(actor.role, project, 'project.settings') === null) return null;
  const refusal = driveRefusal(attempt);
  return refusal !== null && holders.length === 0 && whyProject(actor.role, project, 'workspace.claim') === null ? `${workspace} is free: claim it first` : refusal;
}

/** Why someone's own computer joins or starts nothing in a workspace `name`, its owner, does not hold. */
export function ownComputerText(label: string, name: string): string {
  return `${label} is ${name}’s own computer: it joins only workspaces ${name} holds, and starts nothing in any other. ${name} can claim this one, or use a team machine.`;
}

/** The handle is enforced only while the account has this many active people; a solo account drives as before (Q-H1). */
export const HANDLE_ENFORCED_PEOPLE = 2;
/** A handle request no holder answered reads as expired this long after it was made: about a day (Q-H8). */
export const HANDLE_REQUEST_TTL_MS = 24 * 60 * 60_000;
/** How far back a prompt seeds a holder when enforcement first applies (Q-H1). */
export const HANDLE_SEED_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** Who holds a free workspace when enforcement first applies to it: its last person to prompt within the seed window,
 * else no one. `prompts`: its people's prompts (turn starters), never automation turns; `at` in epoch ms. Null while
 * enforcement does not apply (fewer than `HANDLE_ENFORCED_PEOPLE` active people) or the workspace was seeded. */
export function handleSeed(input: { activePeople: number; seeded: boolean; prompts: readonly { principalId: string; at: number }[]; now: number }): string | null {
  if (input.activePeople < HANDLE_ENFORCED_PEOPLE || input.seeded) return null;
  const recent = input.prompts.filter((prompt) => prompt.at <= input.now && input.now - prompt.at <= HANDLE_SEED_WINDOW_MS);
  return recent.reduce<{ principalId: string; at: number } | null>((latest, prompt) => latest === null || prompt.at > latest.at ? prompt : latest, null)?.principalId ?? null;
}

/** How a `runtime.session` command is gated. `read`: any member, with a reading device. `workspace`: the role that may
 * hold workspaces, with no handle (browser views and share links, Q-H12). `comment`: the role that may comment (Q-H7,
 * Q-H14). `drive`: the handle (`driveRefusal`). `phase`: the target phase's action, and the handle or `workspace.assign`
 * (carried Q3). `settings`: `project.settings`. `instructions`: `environment.approve`. */
export type SessionCommandClass = 'read' | 'workspace' | 'comment' | 'drive' | 'phase' | 'settings' | 'instructions';
/** Each session command's gate; a new command does not compile until it has one. */
export const SESSION_COMMAND_CLASS = {
  control: 'read', agentSetup: 'read', historyAnchorId: 'read', historyPage: 'read', transcriptPage: 'read', transcriptContent: 'read', usage: 'read', run: 'read',
  browserStatus: 'workspace', browserOverview: 'workspace', browserPreview: 'workspace', browserCaptures: 'workspace', browserCaptureShares: 'workspace',
  browserShares: 'workspace', browserComments: 'workspace', commentLookup: 'workspace', browserArtifact: 'workspace',
  browserShareCreate: 'workspace', browserShareRevoke: 'workspace', browserCaptureShareCreate: 'workspace', browserCaptureShareRevoke: 'workspace',
  stageComment: 'comment', editComment: 'comment', unstageComment: 'comment',
  browserCommentAdd: 'comment', browserCommentReply: 'comment', browserCommentResolve: 'comment', browserCommentShow: 'comment',
  prompt: 'drive', stageAnswer: 'drive', unstageAnswer: 'drive', answerAsk: 'drive', dismissQuestion: 'drive', navigateTree: 'drive',
  setModel: 'drive', setThinking: 'drive', setFast: 'drive', setGoal: 'drive', cycleRole: 'drive', compact: 'drive',
  removeQueuedMessage: 'drive', promoteQueuedMessage: 'drive', clearQueue: 'drive', persist: 'drive', handoff: 'drive', resume: 'drive', continue: 'drive', stop: 'drive',
  browserTakeOver: 'drive', browserResume: 'drive', browserStop: 'drive', browserCloseTab: 'drive', browserFocusTab: 'drive', browserTabGroup: 'drive',
  browserEverything: 'drive', browserShareConnect: 'drive', browserCaptureStart: 'drive', browserCaptureStop: 'drive',
  browserRevoke: 'drive', browserReconcile: 'drive', browserDiscard: 'drive',
  setWorkspacePhase: 'phase',
  saveAgentDefinition: 'settings', reloadSettings: 'settings', inferenceChanged: 'settings',
  instructionsChanged: 'instructions',
} as const satisfies Readonly<Record<RuntimeSessionCommand['type'], SessionCommandClass>>;

/** The last active Owner can't be demoted or removed. `activeOwners` counts active Owners including the subject. */
export function lastOwnerRefusal(change: { activeOwners: number; current: AccountRole; next: AccountRole | 'removed' }): string | null {
  if (change.current !== 'owner' || change.next === 'owner' || change.activeOwners > 1) return null;
  return change.next === 'removed' ? 'The last Owner can’t be removed' : 'The last Owner can’t be demoted';
}

/** Rank beside Manage members: a Lead can't change an Admin's or an Owner's project role, and only an Owner changes an
 * Owner's. `target` names the person whose role would change. */
export function whyChangeMemberRole(change: { actor: AccountRole; target: AccountRole; targetName: string }): string | null {
  if (change.target === 'owner' && change.actor !== 'owner') return `${change.targetName} is an Owner: only an Owner can change an Owner’s project role`;
  if (change.target === 'admin' && change.actor === 'member') return `${change.targetName} is an Admin: a Lead can't change an Admin’s project role`;
  return null;
}

const ACCOUNT_RANK: Readonly<Record<AccountRole, number>> = { member: 0, admin: 1, owner: 2 };

/** Who may change a person's account role or remove them: an Owner or Admin (Manage the team), and only an Owner when
 * the person is, or would become, an Owner (Change Owners). */
export function whyChangeAccountRole(change: { actor: AccountRole; current: AccountRole; next: AccountRole | 'removed' }): string | null {
  return whyAccount(change.actor, change.current === 'owner' || change.next === 'owner' ? 'account.owners' : 'account.team');
}

/** A promotion, and any change to an Owner (a demotion or removal), takes the actor's passkey. */
export function accountChangeNeedsStepUp(change: { current: AccountRole; next: AccountRole | 'removed' }): boolean {
  if (change.current === 'owner') return true;
  return change.next !== 'removed' && ACCOUNT_RANK[change.next] > ACCOUNT_RANK[change.current];
}

/** What a person has connected that their page revokes: browsers, passkeys, MCP clients and plugin sign-ins. */
export type PersonCredentialKind = 'device' | 'passkey' | 'mcp-client' | 'plugin';

/** Who may revoke what a person connected: anyone their own; another person's takes Manage the team, and an Owner's
 * takes an Owner (design question 19). */
export function whyRevokeCredential(change: { actor: AccountRole; target: AccountRole; own: boolean }): string | null {
  return change.own ? null : whyAccount(change.actor, change.target === 'owner' ? 'account.owners' : 'account.team');
}

/** A device or passkey revoked from a person's page takes the actor's passkey (design question 20); an MCP client or a
 * plugin sign-in takes none. */
export function credentialRevokeNeedsStepUp(kind: PersonCredentialKind): boolean {
  return kind === 'device' || kind === 'passkey';
}

/** Free email providers: allowing one would let anyone with a free address be invited. */
export const PUBLIC_EMAIL_DOMAINS: readonly string[] = ['gmail.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'icloud.com', 'proton.me'];
const DOMAIN = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/u;
const EMAIL = /^[^\s@]+@([^\s@]+)$/u;

/** An allowed-list entry as people read it: `@domain` for a domain, the address itself for one address. */
export function allowedEntryLabel(entry: string): string {
  return entry.includes('@') ? entry : `@${entry}`;
}

/** Null when `entry` (lowercase, without a leading @) may be added to the allowed list `allowed`, else why not. An entry
 * is a domain, which admits every address there, or one address, which admits only itself, a public provider's too. */
export function allowedDomainRefusal(entry: string, allowed: readonly string[]): string | null {
  const addressDomain = EMAIL.exec(entry)?.[1];
  if (addressDomain !== undefined) {
    if (!DOMAIN.test(addressDomain)) return `“${entry}” isn’t an email address`;
    return allowed.includes(entry) ? `${entry} is already allowed` : null;
  }
  if (!DOMAIN.test(entry)) return `“${entry}” isn’t a domain or an address: use the part after the @, like studio.crumbco.example, or one person’s address`;
  if (allowed.includes(entry)) return `@${entry} is already allowed`;
  if (PUBLIC_EMAIL_DOMAINS.includes(entry)) return `@${entry} is a public email provider: allowing it would let anyone with a free address be invited. Allow the one address instead, like name@${entry}`;
  return null;
}

/** A team invitation's link lasts seven days (TEAMS-DESIGN question 2). */
export const TEAM_INVITE_TTL_MS = 7 * 24 * 60 * 60_000;

/** Null when `email` (lowercase) may be invited while `allowed` is the allowed list, else why not: the address itself is
 * on it, or its domain is. A public provider's domain is never on it, so its addresses need their own entry. */
export function inviteEmailRefusal(email: string, allowed: readonly string[]): string | null {
  const domain = EMAIL.exec(email)?.[1];
  if (domain === undefined || !DOMAIN.test(domain)) return `“${email}” isn’t an email address`;
  if (allowed.includes(email)) return null;
  if (allowed.length === 0) return 'Add an allowed email domain or address first: invitations go only to addresses allowed there';
  if (!allowed.includes(domain)) return PUBLIC_EMAIL_DOMAINS.includes(domain)
    ? `@${domain} is a public email provider: an Owner or Admin allows the one address ${email} first, under Who can join`
    : `@${domain} isn’t an allowed email domain: an Owner or Admin adds it first`;
  return null;
}

/** What one procedure needs beyond its device capability. `account`: an account action. `project`: a project action
 * in the procedure's project, or `'visible'` (membership only). `team`: an account action whose holders pass `project`
 * in every project of the team, members of it or not (`teamReaches`). `drive`: the caller also holds the workspace's
 * handle while the handle is enforced, an Owner too: `agent`, the call drives the workspace's agent (`driveRefusal`);
 * `machines`, it changes what machines do in the workspace (`machinesRefusal`), except to let go of the caller's own
 * computer (`letsGoOf`). An empty policy is personal or self-scoped: any principal, with the handler scoping data to the
 * caller (devices, settings, personal connections). */
export interface ProcedurePolicy {
  readonly account?: AccountAction;
  readonly project?: ProjectAction | 'visible';
  readonly team?: AccountAction;
  readonly drive?: 'agent' | 'machines';
}

const personal = {} as const satisfies ProcedurePolicy;
const view = { account: 'account.view' } as const satisfies ProcedurePolicy;
const visible = { project: 'visible' } as const satisfies ProcedurePolicy;
/** Prompting, steering, answering and stopping the agent, and the Inspector, drive and environment writes it works
 * with: a holder whose role may hold workspaces (Q-H11, Q-H12). */
const drive = { project: 'workspace.claim', drive: 'agent' } as const satisfies ProcedurePolicy;
/** Attaching or detaching a machine, starting, stopping or restarting its services, and discarding, restoring or settling
 * its changes: whoever holds the workspace. */
const machines = { project: 'workspace.claim', drive: 'machines' } as const satisfies ProcedurePolicy;
/** Organizing writes (renames, relations, share links): the role alone, with no handle (Q-H12). */
const workspaceWrite = { project: 'workspace.claim' } as const satisfies ProcedurePolicy;
const resources = { account: 'account.resources' } as const satisfies ProcedurePolicy;
const inference = { account: 'account.inference' } as const satisfies ProcedurePolicy;
/** Opening, typing into or stopping a terminal: whoever holds the workspace (`drive`), who can have its agent run the same
 * commands there, on a team machine and on their own (`ownedMachineOf`). On someone else's machine an Owner or Admin who
 * holds it. */
const terminalDrive = { account: 'account.resources', project: 'workspace.claim', drive: 'agent' } as const satisfies ProcedurePolicy;
const source = { account: 'account.source' } as const satisfies ProcedurePolicy;
const settings = { project: 'project.settings' } as const satisfies ProcedurePolicy;
const environment = { project: 'environment.approve' } as const satisfies ProcedurePolicy;
const propose = { project: 'automations.propose' } as const satisfies ProcedurePolicy;
const enable = { project: 'automations.enable' } as const satisfies ProcedurePolicy;
/** A project's Instructions: its Leads' (`project.settings`), and Owners' and Admins' in every project (`whyInstructions`). */
const instructions = { project: 'project.settings', team: 'account.instructions' } as const satisfies ProcedurePolicy;
/** Reading a project's Instructions: its members', and Owners' and Admins' in every project, who edit them. */
const instructionsRead = { project: 'visible', team: 'account.instructions' } as const satisfies ProcedurePolicy;

/** Who reads and sets a secret's rule, by the secret's scope: a team secret's are Owners' and Admins' (`account.credentials`);
 * a project secret's (and the rule for a value it asks each holder for) need `secrets.view` to read and `secrets.rules`
 * (Leads; Owners pass Lead) to set; a person's own, and their narrowing of a project's ask, are theirs. Forbidding the
 * cleared shell on any team or project secret is Owners' and Admins', Lead of its project or not. The `secrets.rule.*`
 * procedures take their policy from here by their input's scope. */
export const SECRET_RULE_POLICY = {
  team: { get: view, set: { account: 'account.credentials' } },
  project: { get: { project: 'secrets.view' }, set: { project: 'secrets.rules' } },
  personal: { get: personal, set: personal },
  shellForbidden: { account: 'account.credentials' },
} as const satisfies Readonly<Record<'team' | 'project' | 'personal', { get: ProcedurePolicy; set: ProcedurePolicy }> & { shellForbidden: ProcedurePolicy }>;

/** Who decides an approved script's version, revokes and edits it, by the scope (TEAMS-DESIGN §14): for the team, Owners
 * and Admins (`account.credentials`); for a project, its Leads (`project.settings`), and Owners and Admins in every
 * project (`account.instructions`, Q-V6); for a person, anyone, the handler checking they hold the submitting
 * workspace or sponsor the bot holding it (Q-V7). The `scripts.*` decisions take their policy from here by their
 * input's `scope`; the team's when the input names none. */
export const SCRIPT_SCOPE_POLICY = {
  team: { account: 'account.credentials' },
  project: instructions,
  personal,
} as const satisfies Readonly<Record<'team' | 'project' | 'personal', ProcedurePolicy>>;

/** Who reads and changes a skill list, by its scope (TEAMS-DESIGN §7): the team's is read by anyone and changed by
 * Owners and Admins (`account.connections`); a person's own by that person, the handler reading only theirs. The
 * `skills.*` procedures take their policy from here by their input's `scope` (`SKILL_SCOPE_PROCEDURES`). A team skill is
 * turned on or off in one project by who may there (`skills.assign`). */
export const SKILL_SCOPE_POLICY = {
  team: { read: view, change: { account: 'account.connections' } },
  personal: { read: personal, change: personal },
} as const satisfies Readonly<Record<SkillListScope, { read: ProcedurePolicy; change: ProcedurePolicy }>>;

/** Every public procedure has one policy; adding a contract requires a decision here. Machines, automations and the
 * project agent reach a workspace object directly, never through this policy, so the handle does not bind them. */
export const PROCEDURE_POLICY = {
  'runtime.snapshot': visible,
  'runtime.draft': visible,
  'runtime.submit': drive,
  'runtime.cancel': drive,
  'runtime.answer': drive,
  'runtime.browserTrust': resources,
  'runtime.watch': visible,
  'runtime.session': visible,
  // Reading either is any member's, and so is `sync now`, which only hurries what the machine does by itself
  // (`procedurePolicyFor`).
  'runtime.services': machines,
  'runtime.sync': machines,
  'runtime.attachment.cache.request': machines,
  'runtime.attachment.detach': machines,
  'machines': view,
  'machine.updateNotes': resources,
  'machine.updateAgentAttach': resources,
  'machine.createSandbox': resources,
  'machine.sleep': resources,
  'machine.resume': resources,
  'machine.destroy': resources,
  'machine.remove': resources,
  'machine.setOwner': resources,
  'machine.image.list': view,
  'machine.image.set': resources,
  'machine.image.retry': resources,
  'machine.image.cancel': resources,
  'machine.image.recover': resources,
  'machine.image.defaults.get': view,
  'machine.image.defaults.set': resources,
  // Machine profiles: everyone reads the library; Owners and Admins save (which approves the version for team
  // machines), remove and decide proposals. Proposing is a Lead's of any project, which the handler checks. A decision
  // on one machine is its owner's, or an Owner's or Admin's decline, which the handler checks against the machine.
  'machine.profiles.list': view,
  'machine.profiles.save': resources,
  'machine.profiles.remove': resources,
  'machine.profiles.propose': personal,
  'machine.profiles.approve': resources,
  'machine.profiles.decline': resources,
  'machine.profiles.approveForTeam': resources,
  'machine.profiles.machineDecision': personal,
  // Approved scripts: everyone lists and reads the scripts they may see, which the handler filters, and lists who could
  // approve a version or forwards it, which the handler checks; a decision, a revoke and an edit take the policy of the
  // input's scope (`SCRIPT_SCOPE_POLICY`).
  'scripts.list': personal,
  'scripts.get': personal,
  'scripts.approvers': personal,
  'scripts.review': personal,
  'scripts.forward': personal,
  // What people ask each other about a waiting version, and the files it runs, which each opens for themselves: the
  // handler checks who may see it, ask and answer.
  'scripts.standing': personal,
  'scripts.openFile': personal,
  'scripts.asks': personal,
  'scripts.ask': personal,
  'scripts.answer': personal,
  'scripts.approve': SCRIPT_SCOPE_POLICY.team,
  'scripts.decline': SCRIPT_SCOPE_POLICY.team,
  'scripts.requestChanges': SCRIPT_SCOPE_POLICY.team,
  'scripts.revoke': SCRIPT_SCOPE_POLICY.team,
  'scripts.edit': SCRIPT_SCOPE_POLICY.team,
  'settings.get': personal,
  'settings.git.get': personal,
  'settings.update': personal,
  'settings.reserveHandle': { account: 'account.team' },
  'settings.runtime.get': view,
  'settings.runtime.set': resources,
  'settings.state': personal,
  'settings.agent.get': personal,
  'settings.agent.set': personal,
  'settings.steps.get': personal,
  'settings.steps.set': personal,
  'settings.square.get': personal,
  'settings.square.set': personal,
  'settings.joining.get': personal,
  'settings.joining.set': personal,
  'settings.sites.get': personal,
  'settings.sites.change': personal,
  'inference.list': view,
  'inference.create': inference,
  'inference.update': inference,
  'inference.delete': inference,
  'inference.assign': inference,
  'inference.team': view,
  'inference.models': view,
  'inference.profile.create': inference,
  'inference.profile.save': inference,
  'inference.profile.default': inference,
  'inference.profile.project': inference,
  'inference.role.change': inference,
  'inference.assistant.set': inference,
  'speech.clip': personal,
  'providers.list': view,
  'providers.login.start': inference,
  'providers.login.events': inference,
  'providers.login.respond': inference,
  'providers.login.cancel': inference,
  'providers.logout': inference,
  'providers.account.disable': inference,
  'providers.account.enable': inference,
  'providers.account.remove': inference,
  'providers.apiKey.set': inference,
  'providers.keys.list': inference,
  'providers.keys.replace': inference,
  'providers.keys.remove': inference,
  'providers.credits.enable': inference,
  'providers.usage': view,
  'providers.serviceUsage': view,
  'providers.models': view,
  'credits.view': view,
  'personal.providers.list': personal,
  'personal.providers.login.start': personal,
  'personal.providers.login.events': personal,
  'personal.providers.login.respond': personal,
  'personal.providers.login.cancel': personal,
  'personal.providers.account.disable': personal,
  'personal.providers.account.enable': personal,
  'personal.providers.account.remove': personal,
  'personal.providers.apiKey.set': personal,
  'personal.providers.usage': personal,
  'personal.models.list': personal,
  'personal.models.set': personal,
  'devices.list': personal,
  'devices.revoke': personal,
  'deployment.status': view,
  'deployment.launch': source,
  'deployment.checkCanonical': view,
  'deployment.backToDefault': source,
  'deployment.launchPublished': source,
  'deployment.launchRelease': source,
  'deployment.discardLaunch': source,
  'secrets.list': { project: 'secrets.view' },
  'secrets.put': { project: 'secrets.edit' },
  'secrets.delete': { project: 'secrets.edit' },
  'secrets.account.list': view,
  'secrets.account.put': { account: 'account.credentials' },
  'secrets.account.delete': { account: 'account.credentials' },
  'secrets.account.grant': { account: 'account.credentials' },
  'secrets.account.revoke': { account: 'account.credentials' },
  // By the input's scope and change (`procedurePolicyFor`); a project secret's when the input names none.
  'secrets.rule.get': SECRET_RULE_POLICY.project.get,
  'secrets.rule.set': SECRET_RULE_POLICY.project.set,
  // The caller's own values; each handler reads and writes only theirs.
  'secrets.personal.list': personal,
  'secrets.personal.set': personal,
  'secrets.personal.delete': personal,
  'secrets.personal.rule.set': SECRET_RULE_POLICY.personal.set,
  'secrets.personal.asked': personal,
  'secrets.personal.decline': personal,
  // A bot's own secrets, for the bot under "Settings for" (`BOT_MANAGED_PROCEDURES`); each handler refuses a person.
  'secrets.bot.list': personal,
  'secrets.bot.set': personal,
  'secrets.bot.delete': personal,
  'secrets.bot.rule.set': personal,
  // Every member sees what their project asks; its Leads define the asks (`secrets.rules`).
  'secrets.asks.list': visible,
  'secrets.asks.set': SECRET_RULE_POLICY.project.set,
  'secrets.asks.delete': SECRET_RULE_POLICY.project.set,
  'secrets.asks.rule.set': SECRET_RULE_POLICY.project.set,
  // Who still owes a value, and answering them, are its Leads'. `waiting` lists what was told to the caller alone.
  'secrets.asks.people': SECRET_RULE_POLICY.project.set,
  'secrets.asks.answer': SECRET_RULE_POLICY.project.set,
  'secrets.asks.waiting': personal,
  // The handler names only secrets and uses the caller sees.
  'secrets.uses': personal,
  'configuration.values.get': visible,
  'configuration.values.put': settings,
  'configuration.values.delete': settings,
  'environment.state': visible,
  'environment.get': visible,
  'environment.putBundle': environment,
  'environment.setProfile': environment,
  'environment.putValue': environment,
  'environment.deleteValue': environment,
  'environment.approve': environment,
  'environment.revokeApproval': environment,
  'environment.runChecks': drive,
  'environment.runPhase': drive,
  'environment.cancelRun': environment,
  'environment.runLog': visible,
  'environment.serviceTokens': visible,
  'environment.mintServiceToken': environment,
  'environment.rotateServiceTokenKey': environment,
  'environment.revokeServiceToken': environment,
  'environment.serviceShares': visible,
  // The handler asks for `services.share` when the share lets in people outside the team, and lets whoever made one, or
  // may make such, end it (`service-shares.ts`).
  'environment.createServiceShare': workspaceWrite,
  'environment.revokeServiceShare': visible,
  // A Lead saves, rolls back and decides proposals (`project.settings`), and so do Owners and Admins in every project,
  // members of it or not (`whyInstructions`); anyone with a role in the project reads and proposes, which the handler
  // checks (Q-E8).
  'environment.revisions.list': instructionsRead,
  'environment.revisions.get': instructionsRead,
  'environment.revisions.save': instructions,
  'environment.revisions.rollBack': instructions,
  'environment.revisions.propose': visible,
  'environment.revisions.approve': instructions,
  'environment.revisions.decline': instructions,
  'environment.revisions.import': instructionsRead,
  'environment.revisions.reimport': instructions,
  // The caller's own connections, or the team's by the input's `scope` (`procedurePolicyFor`, `TEAM_CONNECTION_PROCEDURES`).
  'mcp.connections.list': personal,
  'mcp.connections.create': personal,
  'mcp.connections.update': personal,
  'mcp.connections.setEnabled': personal,
  'mcp.connections.delete': personal,
  'mcp.connections.status': personal,
  'mcp.connections.signIn': personal,
  'mcp.connections.test': personal,
  'mcp.assistant.get': personal,
  'mcp.assistant.set': personal,
  'mcp.tools.list': personal,
  'mcp.tools.call': personal,
  'mcp.composio.setup.get': view,
  'mcp.composio.setup.put': { account: 'account.connections' },
  'mcp.composio.setup.delete': { account: 'account.connections' },
  'mcp.composio.catalog': personal,
  'mcp.composio.authorize': personal,
  'mcp.composio.reconnect': personal,
  'mcp.composio.refresh': personal,
  'mcp.composio.tools': personal,
  'mcp.composio.updateTools': personal,
  'mcp.composio.disconnect': personal,
  // Everyone lists the incidents they see: Owners and Admins every one, anyone else those of their projects' objects
  // and their own (`visibleIncidents`). Inspecting reads an object's raw storage.
  'storageIncidents.list': view,
  'storageIncidents.resume': resources,
  'storageIncidents.pause': resources,
  'storageIncidents.inspect': resources,
  'github.state': view,
  'github.app.start': source,
  'github.app.rotateKey': source,
  'github.app.remove': source,
  'github.install.start': source,
  'github.request.cancel': source,
  'github.request.record': source,
  'github.installation.confirm': source,
  'github.installation.uninstall': source,
  'github.uninstalled.dismiss': source,
  'github.removed.clear': source,
  'github.person.set': personal,
  'github.person.get': personal,
  'github.person.email': personal,
  'github.person.signIn': personal,
  'github.person.connect': personal,
  'github.person.token.set': personal,
  'github.person.disconnect': personal,
  'github.projectAccess': visible,
  'github.repositoryAccess': view,
  'github.remoteAccess': view,
  // The team's Slack app is a team connection: reading it is anyone's in the account, changing it Owners' and Admins'.
  'slack.get': view,
  'slack.credentials.set': { account: 'account.connections' },
  'slack.install': { account: 'account.connections' },
  'slack.disconnect': { account: 'account.connections' },
  'slack.channels.set': { account: 'account.connections' },
  'slack.channels.remove': { account: 'account.connections' },
  'slack.assistantView.set': { account: 'account.connections' },
  'slack.model.set': { account: 'account.connections' },
  // A person's own Slack links: anyone's, each to themselves.
  'slack.links.get': personal,
  'slack.link.preview': personal,
  'slack.link.confirm': personal,
  'slack.link.remove': personal,
  // The assistant answers as its asker: each tool it calls meets that call's own policy.
  'assistant.ask': personal,
  'assistant.wait': personal,
  'assistant.browse': personal,
  // One's own chat with GitSpace: whoever calls gets their own, and a change its answer makes meets that call's policy.
  'assistant.chat.read': personal,
  'assistant.chat.search': personal,
  'assistant.chat.ask': personal,
  'assistant.chat.follow': personal,
  'assistant.chat.started': personal,
  'assistant.chat.delete': personal,
  'assistant.chat.clear': personal,
  // A team connection's grant, or the caller's own connection's (`scope: 'personal'`), which takes only being in the
  // project (`procedurePolicyFor`).
  'mcp.grants.list': visible,
  'mcp.grants.own': visible,
  'mcp.grants.put': { project: 'connections.edit' },
  'mcp.grants.delete': { project: 'connections.edit' },
  'mcp.discover': personal,
  'automations.list': visible,
  'automations.create': propose,
  'automations.update': propose,
  'automations.delete': propose,
  'automations.approve': enable,
  'automations.settlePaused': enable,
  'automations.runNow': enable,
  'automations.cancelRun': enable,
  'automations.retryRun': enable,
  'automations.runs': visible,
  'automations.test': propose,
  'automations.events': visible,
  'automations.authors': visible,
  'automations.runOnEvent': enable,
  'automations.link': propose,
  'automations.unlink': propose,
  'automations.updateSettings': enable,
  'automations.overview': visible,
  'automations.exceptions.list': visible,
  'automations.exceptions.set': enable,
  'automations.codemodeChannels': visible,
  'automations.codemodeReceipts': visible,
  'automations.resetCodemodeChannel': enable,
  'automations.fireCodemodeTimer': enable,
  'spaceApi.get': visible,
  'spaceApi.approve': enable,
  'spaceApi.decline': enable,
  'spaceApi.save': enable,
  'spaceApi.disable': enable,
  'spaceApi.test': propose,
  'spaceApi.call': visible,
  // The call it makes meets that call's own policy.
  'spaceApi.act': visible,
  'spaceApi.resetChannel': enable,
  'spaceApi.mintOidcToken': enable,
  'spaceApi.rotateOidcKeys': enable,
  'chatter.watch': visible,
  'chatter.post': { project: 'chatter.post' },
  'chatter.topics': visible,
  'chatter.topicAct': { project: 'chatter.pin' },
  'chatter.issues': visible,
  'chatter.fileIssue': { project: 'chatter.pin' },
  'chatter.volumes': visible,
  'chatter.setVolume': visible,
  'chatter.setProjectMute': visible,
  'chatter.hearings': visible,
  'chatter.digestPreview': visible,
  // The caller's own skills, or the team's by the input's `scope` (`procedurePolicyFor`, `SKILL_SCOPE_POLICY`).
  'skills.list': personal,
  'skills.update': personal,
  'skills.library': personal,
  'skills.read': personal,
  'skills.create': personal,
  'skills.edit': personal,
  'skills.configure': personal,
  'skills.delete': personal,
  'skills.assign': { project: 'connections.edit' },
  'inspector.view': visible,
  'inspector.transcript': visible,
  'inspector.transcriptPage': visible,
  'inspector.transcriptContent': visible,
  'inspector.availability': visible,
  'inspector.overview': visible,
  'inspector.goal.put': drive,
  'inspector.goal.attachEvidence': drive,
  'inspector.requirement.setAcceptance': drive,
  'inspector.workflow.put': drive,
  'inspector.workflow.waiveGate': settings,
  'inspector.rubric.put': drive,
  'inspector.rubric.appendJudgment': drive,
  'inspector.journal.list': visible,
  'inspector.journal.startPhase': drive,
  'inspector.journal.endPhase': drive,
  'inspector.journal.append': drive,
  'ghost.ask': visible,
  // A trace is written into the workspace's Journal and conversation, with no handle; the token a bootstrap mints is
  // checked again for its person each time it is used (`trace-sync.ts`).
  'inspector.traces.bootstrap': workspaceWrite,
  'inspector.traces.list': visible,
  'inspector.traces.get': visible,
  'inspector.traces.attach': workspaceWrite,
  'inspector.guide.put': drive,
  'inspector.guide.putSection': drive,
  'inspector.guide.removeSection': drive,
  'inspector.guide.moveSection': drive,
  'inspector.guide.markSectionRead': visible,
  'inspector.guide.diff': visible,
  'inspector.guide.revisions': visible,
  'inspector.guide.get': visible,
  'inspector.guide.shares.list': visible,
  'inspector.guide.shares.create': workspaceWrite,
  'inspector.guide.shares.revoke': visible,
  'inspector.review.list': visible,
  'inspector.repository.tree': visible,
  'inspector.repository.treePage': visible,
  'inspector.repository.status': visible,
  'inspector.repository.file': visible,
  'inspector.repository.diff': visible,
  'inspector.resources.read': visible,
  'inspector.resources.readPage': visible,
  'inspector.artifacts.read': visible,
  'inspector.artifacts.write': drive,
  'inspector.artifacts.import': drive,
  'inspector.artifacts.uploadBegin': drive,
  'inspector.artifacts.uploadChunk': drive,
  'inspector.artifacts.uploadCommit': drive,
  'inspector.artifacts.uploadAbort': drive,
  'inspector.artifacts.readPage': visible,
  'inspector.artifacts.file': visible,
  'inspector.artifacts.versions': visible,
  'inspector.artifacts.list': visible,
  'inspector.artifacts.copyToProject': drive,
  'inspector.artifacts.delete': drive,
  'inspector.artifacts.shares.list': visible,
  'inspector.artifacts.shares.create': workspaceWrite,
  'inspector.artifacts.shares.revoke': visible,
  'project.list': personal,
  'project.create': { account: 'account.team' },
  'project.ensureGitSpace': personal,
  'project.archive': settings,
  'project.restore': settings,
  'project.setBaseBranch': settings,
  'project.setRepository': settings,
  'project.repositoryChange': visible,
  'project.withdrawRepositoryChange': settings,
  'project.uncommittedFiles': visible,
  'project.updateBase': settings,
  'project.resetBase': settings,
  'project.seed': settings,
  'project.seedOperation': visible,
  'project.remote.refresh': visible,
  'project.remote.branches': visible,
  'project.remote.checkInterval': visible,
  'project.remote.setCheckInterval': settings,
  'project.remote.setFollowRewrites': settings,
  'project.remote.setAutoUpdateBase': settings,
  'project.delete': settings,
  'project.operation': visible,
  'project.operations.retry': settings,
  'project.operations.dismiss': settings,
  'space.view': visible,
  'workspace.create': { project: 'workspace.create' },
  'workspace.retryCreate': { project: 'workspace.create' },
  'workspace.archive': { project: 'workspace.archive' },
  'workspace.restore': { project: 'workspace.archive' },
  'workspace.delete': { project: 'workspace.delete' },
  'workspace.setRelations': workspaceWrite,
  'workspace.leaveStack': workspaceWrite,
  'workspace.disbandStack': workspaceWrite,
  'workspace.undoStackChange': workspaceWrite,
  'workspace.rename': workspaceWrite,
  'workspace.openWith': drive,
  'workspace.pin': workspaceWrite,
  'workspace.stackStatus': visible,
  'workspace.search': personal,
  'workspace.peek': visible,
  // The handle: reading needs membership; claiming a free workspace needs `workspace.claim`. Anyone lets go of their
  // own; letting go for someone else needs `workspace.assign` (Q-H3), which the handler checks.
  'workspace.handle.read': visible,
  'workspace.handle.claim': { project: 'workspace.claim' },
  'workspace.handle.release': visible,
  // Asking needs `workspace.ask`; deciding is a holder's, which the handler checks against the holders.
  'workspace.handle.ask': { project: 'workspace.ask' },
  'workspace.handle.decide': visible,
  'workspace.handle.takeOver': { project: 'workspace.takeover' },
  'workspace.handle.assign': { project: 'workspace.assign' },
  // The list holds only the workspaces the caller sees, which the handler narrows it to.
  'workspace.saves.list': view,
  'workspace.saves.read': visible,
  'workspace.notes.list': visible,
  // Writing a note and replying under one are the comment right (Q-H14); a holder writes no note, which the handler
  // checks. Editing and deleting one's own, dismissing, including and taking back (a holder's) and deleting another's (a
  // holder's, or `notes.delete`) depend on the note and the holders, which the handler checks.
  'workspace.notes.add': { project: 'chatter.post' },
  'workspace.notes.edit': visible,
  'workspace.notes.delete': visible,
  'workspace.notes.reply': { project: 'chatter.post' },
  'workspace.notes.dismiss': visible,
  'workspace.notes.include': visible,
  'workspace.notes.takeBack': visible,
  'workspace.data.list': visible,
  'workspace.data.putBack': drive,
  // Only holders ask (`drive`), and whoever sees the workspace may say what they think of it: whether it counts doesn't
  // come from their role. A bot may not, which the handler checks. The list holds what the caller has a part in.
  'workspace.review.list': personal,
  'workspace.review.get': visible,
  'workspace.review.since': visible,
  'workspace.review.owners': visible,
  'workspace.review.ask': drive,
  'workspace.review.mark': visible,
  'workspace.review.github': visible,
  // Terminals run on a ready machine already attached to the workspace (`runtimeTerminalMachine`): reading is any
  // project member's (`visible`); opening, typing into or stopping one is `terminalDrive`.
  'terminals.events': visible,
  'terminals.live': visible,
  'terminals.list': visible,
  'terminals.create': terminalDrive,
  'terminals.read': visible,
  'terminals.send': terminalDrive,
  'terminals.stop': terminalDrive,
  'people.list': view,
  'people.get': personal,
  // Presence is filtered per viewer. Connections and revocations are anyone's own; another person's take the handler's
  // `whyRevokeCredential`. Notices are the caller's own.
  'people.presence': view,
  'people.connections': personal,
  'people.revoke': personal,
  'people.notices': personal,
  'people.stars': personal,
  'people.setStar': personal,
  // What people left is for the Owners and Admins; an Admin reads what is in the projects they are in.
  'people.left.list': { account: 'account.team' },
  'people.left.leaveWorkspaces': { account: 'account.team' },
  'people.left.leaveProject': { account: 'account.team' },
  'people.left.deleteStored': { account: 'account.team' },
  // Whoever has the link signs in as the person: the vault asks for an Owner.
  'people.signInLink': { account: 'account.team' },
  // Anyone cuts off their own; another person's takes the vault's `whyRevokeCredential`.
  'people.cutOff': personal,
  // One's own; everybody's takes Manage the team, which the handler asks for.
  'people.disconnectApps': personal,
  'people.news': { account: 'account.team' },
  'people.clearNews': { account: 'account.team' },
  // Owners and Admins create bots and manage every bot (`whyManageBot`, Q-B9).
  'bots.create': { account: 'account.bots' },
  'bots.update': { account: 'account.bots' },
  'bots.reassign': { account: 'account.bots' },
  // A bot's sponsor lists and decides its requests to use its own secrets: the handler checks the caller is the sponsor.
  'bots.secretRequests.list': personal,
  'bots.secretRequests.decide': personal,
  // The board, and a wait on it, hold the projects the caller sees and nothing of any other.
  'board': personal,
  'waitFor': personal,
  // The handler reads who each Needs-you row is for; notices cleared and workspaces put off are the caller's own.
  'needsYou.list': personal,
  'needsYou.clear': personal,
  'needsYou.workspaces': personal,
  'needsYou.putOff': personal,
  'people.setAccountRole': { account: 'account.team' },
  'people.remove': { account: 'account.team' },
  // Leads manage members, and Owners and Admins in projects they are in: the handler applies `whyMembers`.
  'projects.members.list': visible,
  'projects.members.add': visible,
  'projects.members.setRole': visible,
  'projects.members.remove': visible,
  'projects.members.join': { account: 'account.team' },
  'projects.members.followGitHub': visible,
  // Anybody in the project proposes a site; the handler allows it at once for who may edit the project's settings.
  'projects.sites.get': visible,
  'projects.sites.put': visible,
  'projects.sites.decide': settings,
  'projects.sites.remove': visible,
  'projects.sites.answer': drive,
  'projects.testPeople.get': visible,
  'projects.testPeople.change': settings,
  'projectRoles.list': view,
  'projectRoles.create': { account: 'account.roles' },
  'projectRoles.update': { account: 'account.roles' },
  'projectRoles.delete': { account: 'account.roles' },
  // Owners and Admins, and a Lead for the projects they lead: the handler decides.
  'team.onboarding.get': view,
  'team.onboarding.set': personal,
  'team.onboarding.people': view,
  'team.onboarding.remind': personal,
  'team.name.set': { account: 'account.team' },
  'team.domains.list': view,
  'team.domains.add': { account: 'account.team' },
  'team.domains.remove': { account: 'account.team' },
  'team.join.get': { account: 'account.team' },
  'team.join.preview': { account: 'account.team' },
  'team.join.set': { account: 'account.team' },
  'team.join.keepPeople': { account: 'account.team' },
  'team.join.waiting': { account: 'account.team' },
  'team.join.admit': { account: 'account.team' },
  'team.join.letBack': { account: 'account.owners' },
  'team.join.settle': { account: 'account.team' },
  'team.repositories.list': { account: 'account.team' },
  'team.repositories.confirm': { account: 'account.team' },
  'team.repositories.preview': { account: 'account.team' },
  'team.repositories.decide': { account: 'account.team' },
  // An Owner invitation, its resend and its revocation need an Owner: the vault applies `account.owners`.
  'invites.list': { account: 'account.team' },
  'invites.create': { account: 'account.team' },
  'invites.resend': { account: 'account.team' },
  'invites.revoke': { account: 'account.team' },
  // Owners read every row; the handler redacts, for an Admin, rows of projects they are not in (Q-A5).
  'audit.list': { account: 'account.audit' },
  'audit.export': { account: 'account.audit' },
  'incidents.record': personal,
  // Workspace Mailboxes & Contacts: the handler asks an Owner or Admin for the team's contacts, and a Lead
  // (`project.settings`), Owner or Admin for a project's. A mailbox is read by the project's members, and changed or sent
  // from by a role that may hold workspaces, with no handle.
  'mail.config': view,
  'mail.contacts.list': view,
  'mail.contacts.upsert': view,
  'mail.contacts.remove': view,
  'mail.addresses.list': visible,
  'mail.addresses.create': workspaceWrite,
  'mail.addresses.close': workspaceWrite,
  'mail.messages.list': visible,
  'mail.messages.read': visible,
  'mail.messages.send': workspaceWrite,
  'mail.messages.saveAttachment': workspaceWrite,
  'mail.blocked.list': visible,
  'mail.blocked.dismiss': workspaceWrite,
} as const satisfies Readonly<Record<GitSpaceProcedurePath, ProcedurePolicy>>;

const POLICY_PATHS: Readonly<Record<string, unknown>> = PROCEDURE_POLICY;
/** Whether `path` names a public procedure, which every one in the policy table is. */
export function isGitSpaceProcedurePath(path: string): path is GitSpaceProcedurePath {
  return Object.hasOwn(POLICY_PATHS, path);
}

/** The procedures an Owner or Admin may call for a bot they manage (`whyManageBot`), from the bot's settings pages
 * ("Settings for"): the call runs as the bot, with account role Member. Never for a bot: anything that spends a passkey,
 * signing in to GitHub or a subscription as a human, devices and people. */
export const BOT_MANAGED_PROCEDURES = {
  'settings.get': true,
  'settings.git.get': true,
  'settings.update': true,
  'settings.agent.get': true,
  'settings.agent.set': true,
  'personal.providers.list': true,
  'personal.providers.account.disable': true,
  'personal.providers.account.enable': true,
  'personal.providers.account.remove': true,
  'personal.providers.apiKey.set': true,
  'personal.providers.usage': true,
  'personal.models.list': true,
  'personal.models.set': true,
  'secrets.personal.list': true,
  'secrets.personal.set': true,
  'secrets.personal.delete': true,
  'secrets.personal.rule.set': true,
  'secrets.bot.list': true,
  'secrets.bot.set': true,
  'secrets.bot.delete': true,
  'secrets.bot.rule.set': true,
  'mcp.connections.list': true,
  'mcp.connections.create': true,
  'mcp.connections.update': true,
  'mcp.connections.setEnabled': true,
  'mcp.connections.delete': true,
  'mcp.connections.status': true,
  'mcp.connections.signIn': true,
  'mcp.connections.test': true,
  'mcp.composio.catalog': true,
  'mcp.composio.authorize': true,
  'mcp.composio.reconnect': true,
  'mcp.composio.refresh': true,
  'mcp.composio.tools': true,
  'mcp.composio.updateTools': true,
  'mcp.composio.disconnect': true,
  'mcp.discover': true,
  'skills.list': true,
  'skills.update': true,
  'skills.library': true,
  'skills.read': true,
  'skills.create': true,
  'skills.edit': true,
  'skills.configure': true,
  'skills.delete': true,
  'github.person.get': true,
  'github.person.token.set': true,
  'github.person.disconnect': true,
} as const satisfies Partial<Record<GitSpaceProcedurePath, true>>;
const BOT_MANAGED_PATHS: Readonly<Record<string, true>> = BOT_MANAGED_PROCEDURES;
/** Whether a manager may call `path` for a bot. */
export function isBotManagedProcedure(path: string): boolean {
  return Object.hasOwn(BOT_MANAGED_PATHS, path);
}
/** The `/rpc` query parameter naming the bot a signed batch is for (`?as=<principalId>`): the signature covers it, and
 * every call of the batch must be one of `BOT_MANAGED_PROCEDURES`. */
export const BOT_ACT_PARAM = 'as';

const TopicActInput = z.object({ action: ChatterTopicActionSchema });
const CreateWorkspaceInput = z.object({ phase: WorkspacePhaseSchema.optional() });
const AutomationSaveInput = z.object({ draft: z.object({ enabled: z.boolean() }) });
const SecretRuleInput = z.object({ scope: z.enum(['team', 'project']), change: z.object({ kind: z.enum(['rule', 'shellForbidden']) }).optional() });
const MachineInput = z.object({ machineId: z.string() });
const ServiceInput = z.object({ command: z.object({ op: z.string(), machineId: z.string().optional() }) });
const SyncInput = z.object({ args: z.object({ method: z.string() }) });
const TeamConnectionInput = z.object({ scope: z.literal('team') });
const ScriptScopeInput = z.object({ scope: z.enum(['team', 'project', 'personal']) });
const SkillScopeInput = z.object({ scope: skillListScopeSchema });
const OwnGrantInput = z.object({ scope: z.literal('personal') });
const TeamValueInput = z.object({ scope: z.literal('global') });
/** The calls that change an environment value: a project's or a workspace's by the table's project action, the team's
 * (`scope: 'global'`), which every project inherits, by Owners and Admins (`account.credentials`). A team value names no
 * project, so no project action would be checked. */
const VALUE_PROCEDURES: Readonly<Record<string, true>> = {
  'configuration.values.put': true, 'configuration.values.delete': true, 'environment.putValue': true, 'environment.deleteValue': true,
} satisfies Partial<Record<GitSpaceProcedurePath, true>>;
/** The script procedures whose policy is their input scope's (`SCRIPT_SCOPE_POLICY`). */
const SCRIPT_SCOPE_PROCEDURES: Readonly<Record<string, true>> = {
  'scripts.approve': true, 'scripts.decline': true, 'scripts.requestChanges': true, 'scripts.revoke': true, 'scripts.edit': true,
} satisfies Partial<Record<GitSpaceProcedurePath, true>>;
/** The skill procedures whose policy is their input scope's (`SKILL_SCOPE_POLICY`), and what each does to the list. */
const SKILL_SCOPE_PROCEDURES: Readonly<Record<string, 'read' | 'change'>> = {
  'skills.list': 'read', 'skills.library': 'read', 'skills.read': 'read',
  'skills.update': 'change', 'skills.create': 'change', 'skills.edit': 'change', 'skills.configure': 'change', 'skills.delete': 'change',
} satisfies Partial<Record<GitSpaceProcedurePath, 'read' | 'change'>>;

/** The connection procedures that change a connection, start its sign-in or test one on a machine: on the caller's own
 * (`scope: 'personal'`) they need nothing more; on the team's (`scope: 'team'`) they are Owners' and Admins'
 * (`account.connections`). Reading either is anyone's, and a project's Lead turns a team connection on with
 * `mcp.grants.put`. */
const TEAM_CONNECTION_PROCEDURES: Readonly<Record<string, true>> = {
  'mcp.connections.create': true, 'mcp.connections.update': true, 'mcp.connections.setEnabled': true, 'mcp.connections.delete': true, 'mcp.connections.signIn': true, 'mcp.connections.test': true,
  'mcp.composio.authorize': true, 'mcp.composio.reconnect': true, 'mcp.composio.refresh': true, 'mcp.composio.updateTools': true, 'mcp.composio.disconnect': true,
} satisfies Partial<Record<GitSpaceProcedurePath, true>>;

/** The procedures that need no account action on the caller's own machine (P5): `machine.*`, and terminals, which still
 * need the workspace's handle (`terminalDrive`) and need no account action on a team machine either. On someone else's
 * machine they need the table's, as `machine.*` does on a team machine too. */
const MACHINE_OWNER_PROCEDURES: Readonly<Record<string, true>> = {
  'machine.updateNotes': true, 'machine.updateAgentAttach': true, 'machine.sleep': true, 'machine.resume': true, 'machine.destroy': true, 'machine.remove': true,
  'terminals.create': true, 'terminals.send': true, 'terminals.stop': true,
} satisfies Partial<Record<GitSpaceProcedurePath, true>>;

/** The machine whose owner decides the policy of a call to `path` (`procedurePolicyFor`), or null. */
export function ownedMachineOf(path: string, input: unknown): string | null {
  if (!Object.hasOwn(MACHINE_OWNER_PROCEDURES, path)) return null;
  const parsed = MachineInput.safeParse(input);
  return parsed.success ? parsed.data.machineId : null;
}

/** The machine a call to `path` lets go of a workspace on, by detaching it or stopping its services, or null. The owner of
 * that computer may, whoever holds the workspace and whatever their project role. */
export function letsGoOf(path: string, input: unknown): string | null {
  if (path === 'runtime.attachment.detach') return MachineInput.safeParse(input).data?.machineId ?? null;
  const command = path === 'runtime.services' ? ServiceInput.safeParse(input).data?.command : undefined;
  return command?.op === 'stop' || command?.op === 'stopAll' ? command.machineId ?? null : null;
}

/** Whether `viewer` sees a machine whose owner is `owner` (undefined: the team's): Owners and Admins see every machine,
 * anyone else the team's and their own. */
export function seesMachine(viewer: { principalId: string; accountRole: AccountRole }, owner: string | undefined): boolean {
  return owner === undefined || owner === viewer.principalId || whyAccount(viewer.accountRole, 'account.resources') === null;
}

/** The policy one call needs: the table's, refined by input where it depends on it. A secret's rule is read and set
 * by its scope's policy (`SECRET_RULE_POLICY`); forbidding or allowing its cleared shell is Owners' and Admins'. A
 * change to a team connection is Owners' and Admins' (`TEAM_CONNECTION_PROCEDURES`), and a skill list is read and changed
 * by its scope's policy (`SKILL_SCOPE_POLICY`). Turning the caller's own connection on in a project takes only being in it:
 * the handler takes no other connection for that. Listing services and reading their logs, and a sync that only reads or
 * hurries what the machine does by itself, are any member's. A call on the caller's own machine, or a terminal on a team
 * machine (`ownMachine`: `ownedMachineOf` names it), needs no account action. */
export function procedurePolicyFor(path: GitSpaceProcedurePath, input: unknown, ownMachine = false): ProcedurePolicy {
  if (path === 'secrets.rule.get' || path === 'secrets.rule.set') {
    const parsed = SecretRuleInput.safeParse(input);
    if (!parsed.success) return PROCEDURE_POLICY[path];
    if (path === 'secrets.rule.get') return SECRET_RULE_POLICY[parsed.data.scope].get;
    return parsed.data.change?.kind === 'shellForbidden' ? SECRET_RULE_POLICY.shellForbidden : SECRET_RULE_POLICY[parsed.data.scope].set;
  }
  if (Object.hasOwn(TEAM_CONNECTION_PROCEDURES, path) && TeamConnectionInput.safeParse(input).success) return { account: 'account.connections' };
  if (Object.hasOwn(VALUE_PROCEDURES, path) && TeamValueInput.safeParse(input).success) return { account: 'account.credentials' };
  if (path === 'mcp.grants.put' && OwnGrantInput.safeParse(input).success) return visible;
  const skill = Object.hasOwn(SKILL_SCOPE_PROCEDURES, path) ? SKILL_SCOPE_PROCEDURES[path] : undefined;
  if (skill !== undefined) {
    const parsed = SkillScopeInput.safeParse(input);
    if (parsed.success) return SKILL_SCOPE_POLICY[parsed.data.scope][skill];
  }
  if (Object.hasOwn(SCRIPT_SCOPE_PROCEDURES, path)) {
    const parsed = ScriptScopeInput.safeParse(input);
    if (parsed.success) return SCRIPT_SCOPE_POLICY[parsed.data.scope];
  }
  if (path === 'runtime.services') {
    const op = ServiceInput.safeParse(input).data?.command.op;
    if (op === 'list' || op === 'logs') return visible;
  }
  if (path === 'runtime.sync') {
    const method = SyncInput.safeParse(input).data?.args.method;
    if (method === 'status' || method === 'diff' || method === 'backups' || method === 'now') return visible;
  }
  if (ownMachine && ownedMachineOf(path, input) !== null) return personal;
  return PROCEDURE_POLICY[path];
}

/** Whether `accountRole` passes one call's project policy in every project of the team, a member of it or not
 * (`ProcedurePolicy.team`): Owners and Admins with a project's Instructions. */
export function teamReaches(path: GitSpaceProcedurePath, input: unknown, accountRole: AccountRole): boolean {
  const team = procedurePolicyFor(path, input).team;
  return team !== undefined && whyAccount(accountRole, team) === null;
}

/** The code of the refusal of a call that names a project its caller is not in, or a workspace nothing places. */
export const NOT_IN_PROJECT = 'NOT_IN_PROJECT';

/** One's own lists, which name projects and workspaces: an entry for one that is no longer seen still comes off. */
const OWN_LISTS: readonly GitSpaceProcedurePath[] = ['people.setStar', 'personal.models.set'];

/** Whether a call that names a project, or a workspace of one, is answered for someone who is not in it: what an account
 * role decides for every project of the team (an Admin joins one, gives it a team secret, reads its audit log), and one's
 * own lists. */
export function answersOutsiders(path: GitSpaceProcedurePath, input: unknown): boolean {
  const { account, project } = procedurePolicyFor(path, input);
  return OWN_LISTS.includes(path) || (project === undefined && account !== undefined && account !== 'account.view');
}

/** The project actions one call needs: the table's, refined by input where the action depends on it. Setting a topic's
 * issue state closes it (`chatter.close`); creating a workspace in a phase moves it into that phase; saving an automation
 * that is on switches it on (`automations.enable`). */
export function projectActionsFor(path: GitSpaceProcedurePath, input: unknown): readonly ProjectAction[] {
  if (path === 'chatter.topicAct') {
    const parsed = TopicActInput.safeParse(input);
    return [parsed.success && parsed.data.action.kind === 'state' ? 'chatter.close' : 'chatter.pin'];
  }
  if (path === 'workspace.create') {
    const parsed = CreateWorkspaceInput.safeParse(input);
    const phase = parsed.success ? parsed.data.phase : undefined;
    return phase === undefined ? ['workspace.create'] : ['workspace.create', `phase.${phase}`];
  }
  // Saving an automation switched on is switching it on; a draft that says neither counts as on.
  if ((path === 'automations.create' || path === 'automations.update') && AutomationSaveInput.safeParse(input).data?.draft.enabled !== false) return ['automations.propose', 'automations.enable'];
  const policy = procedurePolicyFor(path, input);
  return policy.project === undefined || policy.project === 'visible' ? [] : [policy.project];
}

/** The procedures a person confirms with their passkey on every surface (TEAMS-DESIGN §8), and the step-up purpose each
 * spends. A browser sends the step-up with the call; any other device's call waits as a pending confirmation the person
 * confirms in a browser (`/confirm/<id>`). */
export const PROCEDURE_STEP_UP = {
  'project.setBaseBranch': 'project.base-branch.set',
  'project.resetBase': 'project.base.reset',
  'project.archive': 'project.archive',
  'project.delete': 'project.delete',
  'secrets.rule.set': 'secret.rule.set',
  'secrets.asks.rule.set': 'secret.rule.set',
  'bots.create': 'bot.create',
  'scripts.approve': 'script.approve',
  'scripts.revoke': 'script.revoke',
  'machine.profiles.save': 'machine-profile.approve',
  'machine.profiles.approve': 'machine-profile.approve',
  'machine.profiles.approveForTeam': 'machine-profile.approve',
  'machine.profiles.machineDecision': 'machine-profile.machine',
  'bots.secretRequests.decide': 'secret.sponsor.approve',
  'people.setAccountRole': 'team.account-role.set',
  'people.remove': 'team.person.remove',
  'people.revoke': 'team.credential.revoke',
  'invites.create': 'team.invite.create',
  'invites.resend': 'team.invite.create',
  'people.signInLink': 'team.sign-in-link.create',
  'people.cutOff': 'team.device.lost',
  'team.join.set': 'team.github-join.set',
} as const satisfies Partial<Record<GitSpaceProcedurePath, StepUpPurpose>>;

/** One call's step-up: the action its proof names, the project it changes (none for a team secret), and the change in
 * words, given that project's name. */
export interface ProcedureStepUp {
  readonly action: StepUpAction;
  readonly projectId: string | null;
  change(projectName: string): string;
}

const StepUpProjectInput = z.object({ projectId: z.string().min(1) });
const StepUpBaseBranchInput = StepUpProjectInput.extend({ baseBranch: z.string().min(1) });
const StepUpBaseResetInput = StepUpProjectInput.extend({ to: z.enum(['origin', 'previous']), expected: z.string().min(1) });
const StepUpSecretRuleInput = z.object({
  scope: z.enum(['team', 'project']), projectId: z.string().min(1).optional(), name: z.string().min(1),
  change: z.object({ kind: z.literal('rule') }).or(z.object({ kind: z.literal('shellForbidden'), forbidden: z.boolean() })),
});
const StepUpAskRuleInput = z.object({ projectId: z.string().min(1), name: z.string().min(1) });
const StepUpBotInput = z.object({ handle: z.string().min(1), sponsorId: z.string().min(1) });
const StepUpSponsorDecisionInput = z.object({ requestId: z.string().min(1), decision: z.enum(['approved', 'denied']) });
const StepUpScriptApproveInput = z.object({ scriptId: z.string().min(1), n: z.number().int().positive(), versionHash: z.string().min(1), scope: z.enum(['team', 'project', 'personal']), projectId: z.string().min(1).optional() });
const StepUpScriptRevokeInput = z.object({ scriptId: z.string().min(1), n: z.number().int().positive().optional(), projectId: z.string().min(1).optional() });
const StepUpProfileSaveInput = z.object({ id: z.string().min(1).optional(), name: z.string().trim().min(1), hash: z.string().min(1) });
const StepUpProfileProposalInput = z.object({ proposalId: z.string().min(1), hash: z.string().min(1) });
const StepUpProfileTeamInput = z.object({ id: z.string().min(1), hash: z.string().min(1) });
const StepUpProfileMachineInput = z.object({ machineId: z.string().min(1), profileId: z.string().min(1), hash: z.string().min(1), decision: z.enum(['approved', 'declined']) });
const StepUpAccountRoleInput = z.object({ principalId: z.string().min(1), accountRole: z.enum(['owner', 'admin', 'member']) });
const StepUpRemovePersonInput = z.object({ principalId: z.string().min(1) });
const StepUpRevokeCredentialInput = z.object({ principalId: z.string().min(1), kind: z.enum(['device', 'passkey', 'mcp-client', 'plugin']), id: z.string().min(1) });
const StepUpSignInLinkInput = z.object({ principalId: z.string().min(1), invite: z.string().min(1) });
const CutOffIds = z.array(z.string().min(1));
const StepUpCutOffInput = z.object({ principalId: z.string().min(1), devices: CutOffIds, passkeys: CutOffIds, mcpClients: CutOffIds, machines: CutOffIds, chromes: CutOffIds });
const StepUpJoinInput = z.object({ organizationId: z.number().int().positive(), on: z.boolean(), writers: z.boolean() });
const StepUpInviteCreateInput = z.object({ email: z.string().min(1), accountRole: z.enum(['owner', 'admin', 'member']), invite: z.string().min(1).optional() });
const StepUpInviteResendInput = z.object({ inviteId: z.string().min(1), invite: z.string().min(1).optional() });
const STEP_UP_PATHS: Readonly<Record<string, StepUpPurpose>> = PROCEDURE_STEP_UP;

/** The step-up `path` needs for `input`, or null when it needs none. Targets: the project id (and, for a base branch,
 * the new branch); for a secret's rule `team` and its name, or `project`, the project id and its name; for the rule of
 * a project's ask `ask`, the project id and its name, so no proof for a project secret of the same name confirms it;
 * for a new bot its handle and its sponsor's principal id; for approving a script version the script id, the version,
 * its version hash and the scope, and for revoking one the script id and the version or `all`; for a machine profile
 * version approved for team machines `profile` and its id (`new:<name>` for a new profile) or `proposal` and the
 * proposal's id, then the version's content hash; for a sponsor approving one use of their bot's secret the request
 * id. Input the procedure would refuse names no target, so no proof matches it. A project-scope approval that names no
 * project takes none: its handler refuses it before any change, naming the version's project, which this can't. */
export function procedureStepUp(path: string, input: unknown): ProcedureStepUp | null {
  const purpose = STEP_UP_PATHS[path];
  if (purpose === undefined) return null;
  const refused: ProcedureStepUp = { action: { purpose, targets: [] }, projectId: null, change: () => path };
  if (path === 'people.setAccountRole') {
    const parsed = StepUpAccountRoleInput.safeParse(input);
    if (!parsed.success) return refused;
    const { principalId, accountRole } = parsed.data;
    return { action: { purpose, targets: [principalId, accountRole] }, projectId: null, change: () => `Change ${principalId}’s account role to ${accountRole}` };
  }
  if (path === 'people.remove') {
    const parsed = StepUpRemovePersonInput.safeParse(input);
    if (!parsed.success) return refused;
    const { principalId } = parsed.data;
    return { action: { purpose, targets: [principalId] }, projectId: null, change: () => `Remove ${principalId} from the account` };
  }
  if (path === 'people.revoke') {
    const parsed = StepUpRevokeCredentialInput.safeParse(input);
    if (!parsed.success) return refused;
    const { principalId, kind, id } = parsed.data;
    // MCP clients and plugin sign-ins revoke without a passkey (`credentialRevokeNeedsStepUp`).
    if (!credentialRevokeNeedsStepUp(kind)) return null;
    return { action: { purpose, targets: [principalId, kind, id] }, projectId: null, change: () => `Revoke ${kind} ${id} for ${principalId}` };
  }
  if (path === 'people.signInLink') {
    const parsed = StepUpSignInLinkInput.safeParse(input);
    const inviteId = parsed.success ? decodeDeviceInviteToken(parsed.data.invite)?.invite.inviteId ?? null : null;
    if (!parsed.success || inviteId === null) return refused;
    const { principalId } = parsed.data;
    return { action: { purpose, targets: [principalId, inviteId] }, projectId: null, change: () => `Make a sign-in link for ${principalId}` };
  }
  if (path === 'people.cutOff') {
    const parsed = StepUpCutOffInput.safeParse(input);
    if (!parsed.success) return refused;
    const { principalId, ...cut } = parsed.data;
    const count = CUT_OFF_KINDS.reduce((sum, kind) => sum + cut[kind].length, 0);
    return { action: { purpose, targets: [principalId, cutOffDigest(cut)] }, projectId: null, change: () => `Cut off ${count} ${count === 1 ? 'thing' : 'things'} of ${principalId}’s` };
  }
  if (path === 'team.join.set') {
    const parsed = StepUpJoinInput.safeParse(input);
    if (!parsed.success) return refused;
    const { organizationId, on, writers } = parsed.data;
    // Stopping it takes no passkey: nobody gets in because of it.
    if (!on) return null;
    return { action: { purpose, targets: [String(organizationId), writers ? 'writers' : 'everyone'] }, projectId: null, change: () => `Let ${writers ? 'people who can write' : 'people'} in the GitHub organization ${organizationId} join` };
  }
  if (path === 'invites.create') {
    const parsed = StepUpInviteCreateInput.safeParse(input);
    if (!parsed.success) return refused;
    const { email, accountRole, invite } = parsed.data;
    const inviteId = invite === undefined ? null : decodeDeviceInviteToken(invite)?.invite.inviteId ?? null;
    return { action: { purpose, targets: inviteId ? [inviteId] : [] }, projectId: null, change: () => `Invite ${email} as ${accountRole}` };
  }
  if (path === 'invites.resend') {
    const parsed = StepUpInviteResendInput.safeParse(input);
    if (!parsed.success) return refused;
    const { inviteId, invite } = parsed.data;
    const nextId = invite === undefined ? null : decodeDeviceInviteToken(invite)?.invite.inviteId ?? null;
    return { action: { purpose, targets: nextId ? [nextId] : [] }, projectId: null, change: () => `Resend invitation ${inviteId}` };
  }
  if (path === 'scripts.approve') {
    const parsed = StepUpScriptApproveInput.safeParse(input);
    if (!parsed.success) return refused;
    const { scriptId, n, versionHash, scope, projectId } = parsed.data;
    if (scope === 'project') {
      if (projectId === undefined) return null;
      return { action: { purpose, targets: [scriptId, String(n), versionHash, scope] }, projectId, change: (project) => `Approve version ${n} of approved script ${scriptId} for ${project}` };
    }
    const scoped = scope === 'team' ? 'the team' : 'a personal library';
    return { action: { purpose, targets: [scriptId, String(n), versionHash, scope] }, projectId: null, change: () => `Approve version ${n} of approved script ${scriptId} for ${scoped}` };
  }
  if (path === 'scripts.revoke') {
    const parsed = StepUpScriptRevokeInput.safeParse(input);
    if (!parsed.success) return refused;
    const { scriptId, n } = parsed.data;
    return { action: { purpose, targets: [scriptId, n === undefined ? 'all' : String(n)] }, projectId: parsed.data.projectId ?? null, change: () => n === undefined ? `Revoke approved script ${scriptId}` : `Revoke version ${n} of approved script ${scriptId}` };
  }
  if (path === 'machine.profiles.save') {
    const parsed = StepUpProfileSaveInput.safeParse(input);
    if (!parsed.success) return refused;
    const { id, name, hash } = parsed.data;
    return { action: { purpose, targets: ['profile', id ?? `new:${name}`, hash] }, projectId: null, change: () => `Save machine profile ${name} and approve it for team machines` };
  }
  if (path === 'machine.profiles.approve') {
    const parsed = StepUpProfileProposalInput.safeParse(input);
    if (!parsed.success) return refused;
    const { proposalId, hash } = parsed.data;
    return { action: { purpose, targets: ['proposal', proposalId, hash] }, projectId: null, change: () => `Approve machine profile proposal ${proposalId} for team machines` };
  }
  if (path === 'machine.profiles.approveForTeam') {
    const parsed = StepUpProfileTeamInput.safeParse(input);
    if (!parsed.success) return refused;
    const { id, hash } = parsed.data;
    return { action: { purpose, targets: ['profile', id, hash] }, projectId: null, change: () => `Approve machine profile ${id} for team machines` };
  }
  if (path === 'machine.profiles.machineDecision') {
    const parsed = StepUpProfileMachineInput.safeParse(input);
    if (!parsed.success) return refused;
    const { machineId, profileId, hash, decision } = parsed.data;
    // A decline takes no passkey: nothing runs because of it.
    if (decision === 'declined') return null;
    return { action: { purpose, targets: [machineId, profileId, hash] }, projectId: null, change: () => `Approve machine profile ${profileId} on machine ${machineId}` };
  }
  if (path === 'bots.secretRequests.decide') {
    const parsed = StepUpSponsorDecisionInput.safeParse(input);
    if (!parsed.success) return refused;
    // A denial takes no passkey: nothing is used because of it.
    if (parsed.data.decision === 'denied') return null;
    return { action: { purpose, targets: [parsed.data.requestId] }, projectId: null, change: () => `Approve one use of a bot’s secret (request ${parsed.data.requestId})` };
  }
  if (path === 'bots.create') {
    const parsed = StepUpBotInput.safeParse(input);
    if (!parsed.success) return refused;
    const { handle, sponsorId } = parsed.data;
    return { action: { purpose, targets: [handle, sponsorId] }, projectId: null, change: () => `Create the bot ${handle}` };
  }
  if (path === 'secrets.asks.rule.set') {
    const parsed = StepUpAskRuleInput.safeParse(input);
    if (!parsed.success) return refused;
    const { projectId, name } = parsed.data;
    return { action: { purpose, targets: ['ask', projectId, name] }, projectId, change: (project) => `Change the rule for ${project}'s ask ${name}` };
  }
  if (path === 'secrets.rule.set') {
    const parsed = StepUpSecretRuleInput.safeParse(input);
    if (!parsed.success || (parsed.data.scope === 'project' && parsed.data.projectId === undefined)) return refused;
    const { name, change } = parsed.data;
    // A team secret's call may carry a project id; its rule is the team's all the same.
    const projectId = parsed.data.scope === 'project' ? parsed.data.projectId ?? null : null;
    const subject = projectId === null ? () => `team secret ${name}` : (project: string) => `${project}'s secret ${name}`;
    return {
      action: { purpose, targets: projectId === null ? ['team', name] : ['project', projectId, name] }, projectId,
      change: (project) => change.kind === 'rule' ? `Change the rule for ${subject(project)}` : `${change.forbidden ? 'Forbid' : 'Allow'} unlocking ${subject(project)}`,
    };
  }
  if (path === 'project.resetBase') {
    const parsed = StepUpBaseResetInput.safeParse(input);
    if (!parsed.success) return refused;
    const { projectId, to, expected } = parsed.data;
    return {
      action: { purpose, targets: [projectId, to, expected] }, projectId,
      change: (project) => to === 'origin' ? `Reset ${project}'s base branch from ${expected.slice(0, 7)} to origin's rewritten history` : `Restore ${project}'s base branch to the head its last reset replaced`,
    };
  }
  if (path === 'project.setBaseBranch') {
    const parsed = StepUpBaseBranchInput.safeParse(input);
    if (!parsed.success) return refused;
    const { projectId, baseBranch } = parsed.data;
    return { action: { purpose, targets: [projectId, baseBranch] }, projectId, change: (project) => `Switch ${project}'s base branch to ${baseBranch}` };
  }
  const parsed = StepUpProjectInput.safeParse(input);
  if (!parsed.success) return refused;
  const { projectId } = parsed.data;
  return { action: { purpose, targets: [projectId] }, projectId, change: (project) => path === 'project.archive' ? `Archive project ${project}` : `Delete project ${project} and its workspaces` };
}
