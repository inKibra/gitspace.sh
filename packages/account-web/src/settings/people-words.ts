// The words People & roles uses for roles, people and times: what each role allows as people say it, who someone can ask,
// and when an invite ends.
import type { ProjectRoleView } from '@gitspace/protocol/rpc-contract';
import { ACCOUNT_PERMISSIONS, ACCOUNT_ROLE_ACTIONS, DEFAULT_PROJECT_ROLES, isProjectAction, type AccountAction, type AccountRole, type ProjectAction, type ProjectRole } from '@gitspace/protocol/teams';

/** "Oven Ops, Storefront and Riverbend Bakery". */
export function joined(items: readonly string[], word: 'and' | 'or' = 'and'): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} ${word} ${items.at(-1) ?? ''}`;
}
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}
export const countPeople = (count: number): string => plural(count, 'person', 'people');
/** "a Viewer", "an Engineer". */
export function withArticle(name: string): string {
  return `${/^[AEIOU]/iu.test(name) ? 'an' : 'a'} ${name}`;
}
export function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// ── Team roles ──

export const TEAM_ROLE_TEXT: Readonly<Record<AccountRole, string>> = {
  owner: 'Can do everything, in every project, and change other Owners.',
  admin: 'Runs the team pages: people, models, secrets and machines. Can join any project as Lead, edit any project’s instructions and approve its scripts.',
  member: 'Has no team pages. In each project, their role there decides.',
};
const TEAM_ACTION_TEXT: Readonly<Record<AccountAction, string>> = {
  'account.view': 'See the team’s settings that reach their own work',
  'account.team': 'Invite and remove people, set team roles and allowed email domains, create projects',
  'account.bots': 'Create bots, and take them over',
  'account.roles': 'Edit project roles',
  'account.inference': 'Edit inference profiles and providers',
  'account.connections': 'Manage team plugins, skills and the Slack app',
  'account.credentials': 'Manage team secrets and their rules',
  'account.resources': 'Manage team machines and browsers',
  'account.audit': 'Read the audit log',
  'account.instructions': 'Edit any project’s Instructions, in it or not',
  'account.source': 'Manage source, releases and the GitHub App',
  'account.owners': 'Make, change or remove Owners',
  'account.billing': 'Billing',
};
/** The team permissions, those an Admin has first. */
const TEAM_ACTIONS: readonly AccountAction[] = ACCOUNT_PERMISSIONS.rows.map(({ action }) => action).toSorted((left, right) => Number(ACCOUNT_ROLE_ACTIONS.admin.has(right)) - Number(ACCOUNT_ROLE_ACTIONS.admin.has(left)));
/** What team roles decide, with whether an Admin and a Member may do it too; an Owner does all of it. */
export const TEAM_CAN: readonly { label: string; admin: boolean; member: boolean }[] = TEAM_ACTIONS.map((action) => ({ label: TEAM_ACTION_TEXT[action], admin: ACCOUNT_ROLE_ACTIONS.admin.has(action), member: ACCOUNT_ROLE_ACTIONS.member.has(action) }));
/** What someone can do on the team pages as `to` and not as `from`. */
export function teamGains(from: AccountRole, to: AccountRole): string[] {
  return TEAM_ACTIONS.filter((action) => ACCOUNT_ROLE_ACTIONS[to].has(action) && !ACCOUNT_ROLE_ACTIONS[from].has(action)).map((action) => TEAM_ACTION_TEXT[action]);
}

// ── Project roles ──

/** The project permissions as people say them, grouped by what people do. */
export const ABILITIES: readonly { title: string; rows: readonly { action: ProjectAction; label: string; help?: string }[] }[] = [
  { title: 'Work', rows: [
    { action: 'workspace.create', label: 'Create workspaces' }, { action: 'workspace.claim', label: 'Drive a workspace nobody is driving' }, { action: 'workspace.ask', label: 'Ask to drive someone else’s workspace' },
    { action: 'workspace.takeover', label: 'Take over someone else’s workspace' }, { action: 'workspace.assign', label: 'Choose who drives a workspace' }, { action: 'workspace.archive', label: 'Archive workspaces' },
    { action: 'workspace.delete', label: 'Delete workspaces' }, { action: 'notes.delete', label: 'Delete other people’s notes' }, { action: 'phase.plan', label: 'Move work into Plan' }, { action: 'phase.code', label: 'Move work into Work' },
  ] },
  { title: 'Chatter', rows: [
    { action: 'chatter.post', label: 'Post in Chatter, and leave notes on workspaces' }, { action: 'chatter.pin', label: 'Pin and rename topics' }, { action: 'chatter.close', label: 'Close topics' },
  ] },
  { title: 'Review', rows: [{ action: 'phase.review', label: 'Move work into Review' }, { action: 'environment.approve', label: 'Approve workspace scripts and browser sites' }] },
  { title: 'Ship', rows: [
    { action: 'phase.ship', label: 'Move work into Ship', help: 'Owners and Admins always can, whatever their project role.' }, { action: 'services.share', label: 'Share a running service outside the team', help: 'Public and private links to a running service.' },
    { action: 'automations.propose', label: 'Suggest automations' }, { action: 'automations.enable', label: 'Turn automations on and off' },
  ] },
  { title: 'Secrets and plugins', rows: [
    { action: 'secrets.view', label: 'See which secrets the project has, and who can use them' }, { action: 'secrets.edit', label: 'Add, replace and delete secrets' },
    { action: 'secrets.rules', label: 'Choose who can use a secret' }, { action: 'connections.edit', label: 'Turn plugins on and off' },
  ] },
  { title: 'People and settings', rows: [{ action: 'members.manage', label: 'Add people and change their roles' }, { action: 'project.settings', label: 'Change the project’s settings, and approve its scripts and instructions' }] },
];
export const LEAD = DEFAULT_PROJECT_ROLES.lead.id;
const DOES: readonly (readonly [ProjectAction, string])[] = [['phase.plan', 'plan'], ['phase.code', 'build'], ['phase.review', 'review'], ['phase.ship', 'ship'], ['secrets.edit', 'change its secrets'], ['members.manage', 'add people']];
/** What a project role lets someone do, after "can". `staff`: an Owner or Admin holds it, who ships whatever their role. */
export function roleDoes(role: Pick<ProjectRoleView, 'fixed' | 'allowed'>, staff = false): string {
  if (role.fixed) return 'do everything there, including adding people';
  const can = DOES.filter(([action]) => role.allowed.includes(action)).map(([, text]) => text);
  if (!can.length) return `read everything${role.allowed.includes('chatter.post') ? ' and post in Chatter' : ''}, but not start work`;
  return `${joined(can)}${!staff && role.allowed.includes('phase.code') && !role.allowed.includes('phase.ship') ? ', but not ship' : ''}`;
}
/** A project role as the rules read it. */
export function projectRole(view: ProjectRoleView): ProjectRole {
  return { id: view.roleId, name: view.name, description: view.description, fixed: view.fixed, custom: view.custom, allowed: new Set(view.allowed.filter(isProjectAction)) };
}
/** What someone invited will be able to do. `projects`: each with the role they get there. */
export function inviteSays(accountRole: AccountRole, projects: readonly { project: string; role: ProjectRoleView }[]): string {
  if (accountRole === 'owner') return 'They can do everything, in every project.';
  const roles = [...new Map(projects.map(({ role }) => [role.roleId, role])).values()];
  const by = roles.map((role) => `In ${joined(projects.filter((entry) => entry.role.roleId === role.roleId).map(({ project }) => project))} they can ${roleDoes(role, accountRole === 'admin')}.`);
  return [...(accountRole === 'admin' ? ['They run the team pages, can join any project as Lead, and can move work into Ship in every project they are in.'] : []),
    ...(by.length ? by : ['They won’t see a project until you add them to one.'])].join(' ');
}

// ── Times ──

const DAY_MS = 24 * 60 * 60_000;
/** The whole days an invite has left, by the calendar; negative once it ended. */
export function daysLeft(expiresAt: string, now = Date.now()): number {
  const end = Date.parse(expiresAt);
  if (end <= now) return -1;
  return Math.round((new Date(end).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / DAY_MS);
}
export function inviteEnds(expiresAt: string): string {
  const days = daysLeft(expiresAt);
  return days < 0 ? 'Expired' : days === 0 ? 'Expires today' : days === 1 ? 'Expires tomorrow' : `Expires in ${days} days`;
}
