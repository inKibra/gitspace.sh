// @vitest-environment happy-dom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DeviceView } from '@gitspace/protocol';
import type { AutomationView } from '@gitspace/protocol/automations-contract';
import { BROWSER_GRANT_CAPABILITIES, decodeDeviceInviteToken } from '@gitspace/protocol/device-grant';
import { SIGN_IN_LINK_TTL_MS, cutOffDigest, type JoinOrganization, type JoinPreview, type JoinState, type KeptOut, type LeftBehind, type TeamNews } from '@gitspace/protocol/people-contract';
import { rpcErrors, type PersonConnections, type PersonView, type ProjectMember, type ProjectRoleView, type TeamInvite } from '@gitspace/protocol/rpc-contract';
import { DEFAULT_PROJECT_ROLES, PROJECT_PERMISSIONS, TEAM_INVITE_TTL_MS, type AccountRole } from '@gitspace/protocol/teams';
import { JOIN_TEAM, signedJoinRules } from '../../../protocol/test/signed-join-rule.js';
import type { BrowserDevice } from '../device.js';
import type * as LiveNotices from '../live-notices.js';
import type * as Passkeys from '../passkeys.js';
import { momentText } from './page-parts.js';
import { PeopleSettings } from './people.js';
import { ABILITIES } from './people-words.js';

/** Every call the page makes, by procedure path, with the passkey's proof it carried. A path answers what `answers`
 * gives it; one without an answer fails its test. */
const rpc = vi.hoisted(() => {
  const calls: { path: string; input: unknown; proof: string | null }[] = [];
  const answers = new Map<string, (input: unknown) => unknown>();
  const client = (proof: string | null, path = ''): object => new Proxy(function procedure() {}, {
    get: (_target, name) => typeof name === 'string' && name !== 'then' ? client(proof, path ? `${path}.${name}` : name) : undefined,
    apply: async (_target, _this, args: unknown[]) => {
      calls.push({ path, input: args[0], proof });
      const answer = answers.get(path);
      if (!answer) throw new Error(`No answer for ${path}`);
      return answer(args[0]);
    },
  });
  return { calls, answers, client, requestStepUp: vi.fn() };
});
const session = vi.hoisted(() => {
  const state: { principalId: string; accountRole: 'owner' | 'admin' | 'member'; device: unknown; driving: Record<string, string[]>; joinable: { projectId: string; name: string; memberCount: number }[]; team: string | null } = { principalId: 'maya', accountRole: 'owner', device: null, driving: {}, joinable: [], team: null };
  return Object.assign(state, { refetch: vi.fn(async () => undefined) });
});
vi.mock('../rpc-client.js', () => ({ rpcClient: rpc.client(null), stepUpRpcClient: (proof: string) => rpc.client(proof) }));
vi.mock('../passkeys.js', async (importOriginal) => ({ ...await importOriginal<typeof Passkeys>(), requestStepUp: rpc.requestStepUp }));
vi.mock('../device-session.js', () => ({ currentDevice: async () => session.device, deviceRejected: vi.fn() }));
vi.mock('../live-notices.js', async (importOriginal) => ({ ...await importOriginal<typeof LiveNotices>(), useLiveChanges: () => null }));
vi.mock('../browser-relay-client.js', () => ({ accountBrowserStatus: async () => ({ pairings: [{ pairingId: 'chrome-mina', name: 'Mina’s Chrome', owner: { principalId: 'mina', name: 'Mina Sato' } }], cloudWorkspaces: 0, teamManager: true }) }));
vi.mock('../workspace-statuses.js', () => ({ workspaceStatuses: { subscribe: () => () => undefined, revision: () => 0, get: (id: string) => session.driving[id] ? { holders: session.driving[id] } : undefined } }));
vi.mock('../SynchronizationProvider.js', () => ({
  useViewer: () => ({ principalId: session.principalId, accountRole: session.accountRole, owner: { principalId: 'maya', name: 'Maya Park' }, team: session.team }),
  useAccountSettings: () => ({ refetch: session.refetch }),
  useAccountDirectorySnapshot: () => ({ value: { projects: [], joinable: session.joinable, workspaces: [{ id: 'winter-menu', projectId: 'riverbend', name: 'Winter menu', archivedAt: null }, { id: 'old-menu', projectId: 'riverbend', name: 'Old menu', archivedAt: '2026-11-01T00:00:00.000Z' }] } }),
  useSynchronizationOwner: () => ({ channel: () => ({ refresh: async () => undefined }) }), useSynchronizedResource: vi.fn(),
}));

/** The address a row of Needs you opens. */
const asked = (item: string, does: string, page = 'people') => window.history.replaceState(null, '', `/settings?page=${page}&item=${item}&do=${does}`);
const stamp = '2026-11-30T00:00:00.000Z';
const person = (principalId: string, displayName: string, accountRole: AccountRole, extra: Partial<PersonView> = {}): PersonView => ({
  principalId, kind: 'person', displayName, email: `${principalId}@crumbco.example`, accountRole, status: 'active', createdAt: stamp, passkeys: 1, lastPasskeyUse: null, bot: null, ...extra,
});
const releaseBot = person('b-release', 'Release bot', 'member', { kind: 'bot', email: null, passkeys: 0, bot: { handle: 'release-bot', description: 'Writes the release notes', sponsor: { principalId: 'theo', name: 'Theo Lind' }, blocked: null } });
const people = [person('maya', 'Maya Park', 'owner'), person('theo', 'Theo Lind', 'admin'), person('mina', 'Mina Sato', 'member'), person('sam', 'Sam Ode', 'member'), person('ines', 'Ines Faro', 'member'), releaseBot];
const roles: ProjectRoleView[] = Object.values(DEFAULT_PROJECT_ROLES).map((role) => ({ roleId: role.id, name: role.name, description: role.description, fixed: role.fixed, custom: role.custom, allowed: [...role.allowed], holders: 0 }));
function member(principalId: string, roleId: string, extra: Partial<ProjectMember> = {}): ProjectMember {
  const known = people.find((entry) => entry.principalId === principalId);
  return { principalId, displayName: known?.displayName ?? null, accountRole: known?.accountRole ?? 'member', roleId, role: roles.find((role) => role.roleId === roleId)?.name ?? roleId, joinedVia: roleId === 'lead' && known?.accountRole === 'owner' ? 'owner' : 'direct', addedBy: 'maya', addedAt: stamp, ...extra };
}
/** Who is in each project: Theo and Mina lead one each, Ines is only in Storefront. */
const riverbend = [member('maya', 'lead'), member('theo', 'lead'), member('mina', 'engineer'), member('sam', 'viewer'), member('b-release', 'contributor')];
const storefront = [member('maya', 'lead'), member('mina', 'lead'), member('ines', 'contributor')];
const projects = [{ id: 'riverbend', name: 'Riverbend Bakery' }, { id: 'storefront', name: 'Storefront' }];
const invite = (inviteId: string, email: string, days: number): TeamInvite => ({ inviteId, principalId: `p-${inviteId}`, email, accountRole: 'member', projects: [{ projectId: 'storefront', roleId: 'viewer' }], status: 'pending', createdBy: 'maya', createdAt: stamp, expiresAt: new Date(Date.now() + days * 86_400_000).toISOString() });
const left = (extra: Partial<LeftBehind> = {}): LeftBehind => ({
  principalId: 'nora', name: 'Nora Bell', email: 'nora@crumbco.example', leftAt: stamp, by: { principalId: 'maya', name: 'Maya Park' }, organization: null, done: [{ what: 'signed-out', names: [] }, { what: 'plugins', names: ['Linear'] }, { what: 'a-later-step', names: [] }], unfinished: [],
  machines: [], automations: [], workspaces: [], withoutLead: [], stored: { scripts: [], skills: [], secrets: [] }, ...extra,
});
const automation = (id: string, name: string, extra: Partial<AutomationView> = {}): AutomationView => ({
  id, projectId: 'riverbend', revision: 7, name, trigger: { kind: 'schedule', cron: '0 6 * * *' }, conditions: [], action: { kind: 'messageProjectAgent', instruction: 'List what was baked.', when: 'steer' }, enabled: true, createdBy: 'person', enabledBy: { principalId: 'mina', name: 'Mina Sato' },
  isDefault: false, proposal: null, nextRunAt: null, lastRun: null, createdAt: new Date(stamp), updatedAt: new Date(stamp), ...extra,
});
const connections: PersonConnections = {
  devices: [{ deviceId: 'd-laptop', kind: 'browser', label: 'Chrome on Mina’s laptop', boundAt: stamp, lastUsed: null, current: false }, { deviceId: 'd-phone', kind: 'browser', label: 'Safari on a phone', boundAt: stamp, lastUsed: null, current: false }],
  passkeys: [{ credentialId: 'key-1', label: 'Mina’s passkey', createdAt: stamp, lastUsedAt: null }],
  mcpClients: [{ connectionId: 'mcp-1', label: 'Claude', capabilities: [], projectIds: null, createdAt: stamp, expiresAt: null, oauth: true }],
  pluginSignIns: [{ connectionId: 'plugin-1', label: 'Linear', via: 'oauth', status: 'ready' }],
};
const organization = (extra: Partial<JoinOrganization> = {}): JoinOrganization => ({ organizationId: 41, login: 'crumbco', installationId: 9, state: 'ready', appAsks: true, kept: false, on: false, confirmed: true, writers: false, joined: 0, ...extra });
const joinWith = (...organizations: JoinOrganization[]): JoinState => ({ app: { name: 'Crumb GitSpace', settingsUrl: 'https://github.com/settings/apps/crumb/permissions' }, organizations, waiting: [], keptOut: [] });

const ok = <T,>(value: T) => ({ status: 'ok', value });
const refused = (message: string) => ({ status: 'error', error: rpcErrors.operationFailed({ operation: 'change', message }) });
const answers = (path: string, value: unknown) => rpc.answers.set(path, () => ok(value));
const sent = (path: string) => rpc.calls.filter((call) => call.path === path).map(({ input }) => input);
const membersAnswer = (lists: Readonly<Record<string, readonly ProjectMember[]>>) => rpc.answers.set('projects.members.list', (input) => ok(typeof input === 'object' && input !== null && 'projectId' in input && typeof input.projectId === 'string' ? lists[input.projectId] ?? [] : []));

// This browser may sign links and keys.
const keyPair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
if (!('privateKey' in keyPair)) throw new Error('Ed25519 generates a key pair');
const device: BrowserDevice = { deviceId: '00000000-0000-4000-8000-0000000000b1', label: 'Browser', publicKey: '', keyPair, enrolledAt: 0, userId: `u-${'a'.repeat(32)}`, enrollUrl: window.location.origin, canDelegate: true };
const view: DeviceView = { deviceId: device.deviceId, principalId: 'maya', kind: 'browser', label: 'Browser', scope: 'user', capabilities: [...BROWSER_GRANT_CAPABILITIES], boundAt: stamp, expiresAt: null, revokedAt: null, active: true, current: true, revokesAt: null };
const minasLaptop: ComponentProps<typeof PeopleSettings>['machines'][number] = { id: 'minas-laptop', label: 'Mina’s laptop', state: 'online', kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null, owner: 'mina' };

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  rpc.calls.length = 0;
  rpc.answers.clear();
  Object.assign(session, { principalId: 'maya', accountRole: 'owner', device, driving: {}, joinable: [], team: null });
  session.refetch.mockClear();
  answers('people.list', people);
  answers('people.presence', [{ principalId: 'theo', online: true, limited: false, since: stamp, where: null, lastSeen: stamp }, { principalId: 'mina', online: false, limited: false, since: null, where: null, lastSeen: new Date(Date.now() - 2 * 3_600_000).toISOString() }]);
  answers('projectRoles.list', roles);
  membersAnswer({ riverbend, storefront });
  answers('invites.list', []);
  answers('team.domains.list', [{ domain: 'crumbco.example', addedBy: 'maya', addedAt: stamp }]);
  answers('people.left.list', []);
  answers('people.news', []);
  answers('team.join.get', joinWith());
  answers('team.repositories.list', { changed: [], waiting: [] });
  answers('automations.list', { automations: [] });
  answers('people.connections', connections);
  answers('people.get', { person: people[2], projects: [] });
  rpc.requestStepUp.mockReset();
  rpc.requestStepUp.mockImplementation(async (action: unknown) => ({ action, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000, withPasskey: async () => 'proof', withRecoveryKey: vi.fn() }));
  window.history.replaceState(null, '', '/settings?page=people');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function settle() {
  for (let round = 0; round < 6; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
async function render(whose: 'team' | 'yours' = 'team', seen = projects) {
  await act(() => root.render(<PeopleSettings whose={whose} heading={{ kicker: 'Team', title: 'People & roles' }} projects={seen} devices={[view]} machines={[minasLaptop]} />));
  await settle();
}
/** Looks as `principalId`, on the page they have. */
async function renderAs(principalId: string, accountRole: AccountRole) {
  Object.assign(session, { principalId, accountRole });
  await render(accountRole === 'member' ? 'yours' : 'team', projects.filter(({ id }) => accountRole === 'owner' || (id === 'riverbend' ? riverbend : storefront).some((entry) => entry.principalId === principalId)));
}
const listed = () => [...container.querySelectorAll('[data-item]')].map((row) => row.getAttribute('data-item'));
const panel = () => container.querySelector<HTMLElement>('[data-side-panel]');
const dialog = () => document.body.querySelector<HTMLElement>('[data-flow]');
const line = () => container.querySelector('[data-change-line]')?.textContent;
const nameOf = (element: Element) => element.getAttribute('aria-label') ?? element.textContent?.trim();
const button = (name: string, within: ParentNode = document.body) => [...within.querySelectorAll<HTMLElement>('button, a, [role="tab"]')].findLast((entry) => nameOf(entry) === name);
async function press(element: HTMLElement | null | undefined) {
  if (!element) throw new Error('No such element');
  await act(() => element.click());
  await settle();
}
const click = (name: string) => press(button(name));
const open = (id: string) => press(container.querySelector<HTMLElement>(`[data-item="${id}"]`));
const menu = (label: string, within: ParentNode = document.body) => [...within.querySelectorAll<HTMLElement>(`[aria-label="${label}"]`)].findLast((entry) => entry.tagName === 'BUTTON');
const options = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
async function pick(label: string, option: string) {
  await press(menu(label));
  await press(options().findLast((entry) => entry.textContent === option));
}
async function type(label: string, value: string) {
  const input = [...document.body.querySelectorAll('label')].findLast((entry) => entry.lastElementChild?.textContent === label)?.parentElement?.querySelector('input');
  if (!(input instanceof HTMLInputElement)) throw new Error(`No field ${label}`);
  await act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
}
const tick = (text: string) => press([...document.body.querySelectorAll('label')].find((entry) => entry.textContent?.startsWith(text))?.querySelector('input'));
/** Waits for `name` to be offered: signing a link or a key runs on a thread pool. */
const offered = (name: string) => vi.waitFor(async () => { await settle(); expect(button(name)?.hasAttribute('disabled')).toBe(false); });
const alerts = (within: ParentNode | null) => [...within?.querySelectorAll('[role="alert"]') ?? []].map((entry) => entry.textContent);

// ── The team's name ──

it('names the team at the top of its page, puts the former name back, and takes the name away when it is emptied', async () => {
  rpc.answers.set('team.name.set', (input) => ok(input));
  await render();
  await click('Name the team…');
  expect(dialog()?.textContent).toContain('The team’s address stays the same.');
  expect(button('Save')?.hasAttribute('disabled')).toBe(true);
  await type('Team name', ' Crumb & Co ');
  await click('Save');
  expect(dialog()).toBeNull();
  expect(line()).toContain('The team is called Crumb & Co.');
  expect(session.refetch).toHaveBeenCalledOnce();
  await click('Undo');
  session.team = 'Crumb & Co';
  await render();
  await click('Rename…');
  expect(dialog()?.textContent).toContain('Leave it empty to use Maya Park.');
  await type('Team name', '');
  await click('Save');
  expect(sent('team.name.set')).toEqual([{ name: 'Crumb & Co' }, { name: null }, { name: null }]);
});

it('says in the dialog why a name is refused, and offers nobody on You › People a name to change', async () => {
  rpc.answers.set('team.name.set', () => ({ status: 'error', error: new Error('A team’s name has at most 60 characters') }));
  await render();
  await click('Name the team…');
  await type('Team name', 'x'.repeat(61));
  await click('Save');
  expect(alerts(dialog()).join()).toContain('at most 60 characters');
  await click('Cancel');
  await renderAs('sam', 'member');
  expect(button('Name the team…')).toBeUndefined();
});

// ── Who sees what ──

it('lists people, invites, bots and those who left, each in their group, with team role and projects', async () => {
  answers('invites.list', [invite('inv-lee', 'lee@crumbco.example', 5), { ...invite('inv-old', 'pat@crumbco.example', 5), status: 'accepted' }]);
  answers('people.left.list', [left({ machines: [{ machineId: 'noras-desk', label: 'Nora’s desk', online: false }] }), left({ principalId: 'omar', name: 'Omar Reed', stored: { scripts: ['tail-logs'], skills: [], secrets: [] } })]);
  await render();
  expect([...container.querySelectorAll('[data-list-group]')].map((group) => group.getAttribute('data-list-group'))).toEqual(['Left the team', 'People', 'Invites waiting', 'Bots', 'Removed']);
  expect(listed()).toEqual(['left-nora', 'ines', 'maya', 'mina', 'sam', 'theo', 'inv-lee', 'b-release', 'left-omar']);
  const row = (id: string) => [...container.querySelector(`[data-item="${id}"]`)?.children ?? []].map((cell) => cell.textContent);
  expect(row('mina')).toEqual(['Mina Satomina@crumbco.example', 'Member', 'Lead in StorefrontEngineer in Riverbend Bakery', '2h ago']);
  expect(row('maya')?.slice(1)).toEqual(['Owner', 'Lead in every project', 'Online now']);
  expect(row('b-release')?.[0]).toContain('sponsored by Theo Lind');
  expect(row('inv-lee')?.at(-1)).toBe('Expires in 5 days');
  expect(row('left-nora')?.at(-1)).toBe('To sort out');
});

it('shows only a picked project’s people, with their role there', async () => {
  window.history.replaceState(null, '', '/settings?page=people&for=storefront');
  await render();
  expect(listed()).toEqual(['ines', 'maya', 'mina']);
  expect(container.querySelector('[data-item="mina"]')?.textContent).toContain('Lead');
  expect(container.querySelector('[data-item="mina"]')?.textContent).not.toContain('Engineer');
});

it('shows a Member only who works on their projects and nothing to change, and asks for nothing the team’s pages read', async () => {
  await renderAs('sam', 'member');
  // Ines is only in Storefront, which Sam is not in.
  expect(listed()).toEqual(['maya', 'mina', 'sam', 'theo', 'b-release']);
  expect(container.querySelector('[aria-label="View"]')?.textContent).toContain('What roles can do');
  expect(container.querySelector('[aria-label="View"]')?.textContent).not.toContain('Who can join');
  expect(button('Add someone to a project…')).toBeUndefined();
  await open('mina');
  expect(menu('Role in Riverbend Bakery', panel() ?? undefined)).toBeUndefined();
  expect(panel()?.textContent).toContain('Engineer');
  expect(panel()?.textContent).toContain('To change it, ask Theo or Maya.');
  expect(panel()?.textContent).not.toContain('Signed in on');
  expect(button('Remove Mina from the team…')).toBeUndefined();
  await open('b-release');
  expect(menu('Sponsor')).toBeUndefined();
  expect(button('Open its settings')).toBeUndefined();
  expect(rpc.calls.map(({ path }) => path).filter((path) => ['invites.list', 'team.domains.list', 'people.left.list', 'people.news', 'team.join.get', 'team.repositories.list', 'people.connections'].includes(path))).toEqual([]);
});

it('lets a Lead add a Member to a project they lead and change their role, never an Admin’s or an Owner’s', async () => {
  // Mina leads Storefront, and is an Engineer in Riverbend Bakery.
  await renderAs('mina', 'member');
  await open('ines');
  expect(menu('Role in Storefront')).toBeDefined();
  expect(menu('Role in Riverbend Bakery')).toBeUndefined();
  await open('maya');
  expect(menu('Role in Storefront')).toBeUndefined();
  await open('theo');
  expect(menu('Role in Storefront')).toBeUndefined();
  answers('projects.members.add', member('sam', 'viewer'));
  await click('Add someone to a project…');
  // Theo is an Admin: a Lead gives him no role.
  await press(menu('Who'));
  expect(options().map((option) => option.textContent)).toEqual(['Sam Ode']);
  await press(options()[0]);
  await pick('Role', 'Viewer');
  await click('Add');
  expect(sent('projects.members.add')).toEqual([{ projectId: 'storefront', principalId: 'sam', roleId: 'viewer' }]);
  expect(line()).toContain('Sam is a Viewer in Storefront.');
});

it('lets an Admin change neither an Owner nor what an Owner is signed in on, nor make a sign-in link', async () => {
  answers('people.list', people.map((entry) => entry.principalId === 'mina' ? { ...entry, passkeys: 0 } : entry));
  await renderAs('theo', 'admin');
  await open('maya');
  expect(menu('Team role')).toBeUndefined();
  expect(button('Remove Maya from the team…')).toBeUndefined();
  expect(button('Revoke Safari on a phone…')?.closest('[data-refused]')).not.toBeNull();
  await open('mina');
  expect(panel()?.textContent).toContain('Mina has no passkey.');
  expect(button('Make a sign-in link…')).toBeUndefined();
  expect(panel()?.textContent).toContain('Maya can make them a sign-in link.');
});

it('lets an Admin join a project they are not in, picked at the top', async () => {
  session.joinable = [{ projectId: 'oven-ops', name: 'Oven Ops', memberCount: 3 }];
  window.history.replaceState(null, '', '/settings?page=people&for=oven-ops');
  await renderAs('theo', 'admin');
  expect(container.textContent).toContain('You’re not in Oven Ops');
  expect(container.textContent).toContain('3 people are in it.');
  rpc.answers.set('projects.members.join', () => refused('Oven Ops is being deleted'));
  await click('Join project…');
  await click('Join as Lead');
  expect(alerts(dialog())).toEqual(['Oven Ops is being deleted']);
  answers('projects.members.join', member('theo', 'lead'));
  await click('Join as Lead');
  expect(sent('projects.members.join')).toEqual([{ projectId: 'oven-ops' }, { projectId: 'oven-ops' }]);
  expect(line()).toContain('You are a Lead in Oven Ops.');
});

// ── Roles ──

it('saves a project role at once, and puts the former one back on Undo unless somebody changed it since', async () => {
  answers('projects.members.setRole', member('sam', 'contributor'));
  await render();
  await open('sam');
  await pick('Role in Riverbend Bakery', 'Contributor');
  expect(sent('projects.members.setRole')).toEqual([{ projectId: 'riverbend', principalId: 'sam', roleId: 'contributor' }]);
  expect(line()).toContain('Sam is a Contributor in Riverbend Bakery, and can plan and build, but not ship.');
  // Theo made Sam an Engineer meanwhile: Undo leaves that.
  membersAnswer({ riverbend: riverbend.map((entry) => entry.principalId === 'sam' ? member('sam', 'engineer') : entry), storefront });
  await click('Undo');
  expect(sent('projects.members.setRole')).toHaveLength(1);
  expect(line()).toContain('Someone changed Sam’s role in Riverbend Bakery since.');

  membersAnswer({ riverbend, storefront });
  await render();
  await open('mina');
  await open('sam');
  await pick('Role in Riverbend Bakery', 'Contributor');
  membersAnswer({ riverbend: riverbend.map((entry) => entry.principalId === 'sam' ? member('sam', 'contributor') : entry), storefront });
  await click('Undo');
  expect(sent('projects.members.setRole').at(-1)).toEqual({ projectId: 'riverbend', principalId: 'sam', roleId: 'viewer' });
  expect(line()).toContain('Undone.');
});

it('says a refused role on the change line and keeps the role', async () => {
  rpc.answers.set('projects.members.setRole', () => refused('Sam is a member of no team'));
  await render();
  await open('sam');
  await pick('Role in Riverbend Bakery', 'Contributor');
  expect(alerts(panel())).toContain('Sam is a member of no team');
  expect(menu('Role in Riverbend Bakery')?.textContent).toContain('Viewer');
});

it('says who decides the role of somebody who joined with GitHub, and gives it back to GitHub', async () => {
  const github = { organization: 'crumbco', login: 'samode', joinedAt: stamp };
  answers('people.list', people.map((entry) => entry.principalId === 'sam' ? { ...entry, github } : entry));
  answers('people.get', { person: people[3], projects: [], keptOut: [{ projectId: 'storefront', project: 'Storefront', by: 'theo' }] });
  membersAnswer({ riverbend: riverbend.map((entry) => entry.principalId === 'sam' ? member('sam', 'viewer', { source: { follows: true, by: null } }) : entry), storefront });
  answers('projects.members.followGitHub', { projectId: 'storefront', principalId: 'sam', roleId: null, role: null });
  answers('projects.members.setRole', member('sam', 'contributor'));
  await render();
  await open('sam');
  expect(panel()?.textContent).toContain('Joined with GitHub, from @crumbco, as samode.');
  expect(panel()?.querySelector('[data-project="riverbend"]')?.textContent).toContain('From GitHub');
  expect(panel()?.querySelector('[data-project="storefront"]')?.textContent).toContain('Set by Theo');
  await click('Use GitHub’s again in Storefront');
  expect(sent('projects.members.followGitHub')).toEqual([{ projectId: 'storefront', principalId: 'sam' }]);
  expect(line()).toContain('Sam is out of Storefront, as on GitHub.');
  // Undoing a role somebody set over GitHub's gives it back to GitHub, not to a person's choice.
  await pick('Role in Riverbend Bakery', 'Contributor');
  membersAnswer({ riverbend: riverbend.map((entry) => entry.principalId === 'sam' ? member('sam', 'contributor', { source: { follows: false, by: 'maya' } }) : entry), storefront });
  await click('Undo');
  expect(sent('projects.members.followGitHub').at(-1)).toEqual({ projectId: 'riverbend', principalId: 'sam' });
});

it('takes someone out of a project, and keeps an automation of theirs only as it was read', async () => {
  const kept = automation('a-menu', 'Morning list'), changed = automation('a-prices', 'Price check');
  answers('automations.list', { automations: [kept, changed, automation('a-other', 'Theo’s', { enabledBy: { principalId: 'theo', name: 'Theo Lind' } })] });
  answers('projects.members.remove', { projectId: 'riverbend', principalId: 'mina' });
  answers('automations.settlePaused', kept);
  session.driving = { 'winter-menu': ['mina'], 'old-menu': ['mina'] };
  await render();
  await open('mina');
  await pick('Role in Riverbend Bakery', 'Not in it');
  expect(dialog()?.textContent).toContain('Winter menu');
  expect(dialog()?.textContent).not.toContain('Old menu');
  expect(dialog()?.textContent).not.toContain('Theo’s');
  await pick('What happens to Morning list', 'Review and keep…');
  await pick('What happens to Price check', 'Turn it off');
  expect(dialog()?.textContent).toContain('List what was baked.');
  await click('Take Mina out');
  expect(sent('projects.members.remove')).toEqual([]);
  expect(alerts(dialog())).toEqual(['Read what Morning list runs and tick it, or leave it paused.']);
  await tick('I read what Morning list runs');
  // Someone edited Price check before Mina was out: it is not decided unseen.
  const pausedFor = { principalId: 'mina', name: 'Mina Sato' };
  answers('automations.list', { automations: [{ ...kept, enabled: false, pausedFor }, { ...changed, enabled: false, revision: 8, pausedFor, action: { kind: 'messageProjectAgent', instruction: 'Raise every price.', when: 'steer' } }] });
  await click('Take Mina out');
  expect(sent('projects.members.remove')).toEqual([{ projectId: 'riverbend', principalId: 'mina' }]);
  expect(sent('automations.settlePaused')).toEqual([{ projectId: 'riverbend', automationId: 'a-menu', revision: 7, keep: true }]);
  expect(line()).toContain('Mina is out of Riverbend Bakery. Price check still waits');
});

it('changes a team role with the viewer’s passkey where it is a promotion, and hands on the bots of someone made Member', async () => {
  answers('people.setAccountRole', people[2]);
  await render();
  await open('mina');
  await pick('Team role', 'Admin');
  expect(dialog()?.textContent).toContain('Invite and remove people');
  await click('Make Mina an Admin with passkey');
  expect(rpc.requestStepUp).toHaveBeenCalledWith({ purpose: 'team.account-role.set', targets: ['mina', 'admin'] });
  expect(rpc.calls.find(({ path }) => path === 'people.setAccountRole')).toEqual({ path: 'people.setAccountRole', input: { principalId: 'mina', accountRole: 'admin' }, proof: 'proof' });
  await open('theo');
  await pick('Team role', 'Member');
  await pick('Who answers for Release bot', 'Nobody: block it');
  await click('Make Theo a Member');
  expect(rpc.calls.findLast(({ path }) => path === 'people.setAccountRole')).toEqual({ path: 'people.setAccountRole', input: { principalId: 'theo', accountRole: 'member', handBotsTo: { 'b-release': 'block' } }, proof: null });
});

it('never offers the last Owner another team role, nor anyone their own', async () => {
  answers('people.list', [...people, person('ada', 'Ada Vance', 'owner')]);
  await render();
  await open('maya');
  expect(menu('Team role')).toBeUndefined();
  await open('ada');
  expect(menu('Team role')).toBeDefined();
});

it('changes what a role allows only on Save, and says how many it changes it for', async () => {
  window.history.replaceState(null, '', '/settings?page=people&tab=roles');
  answers('projectRoles.list', roles.map((role) => role.roleId === 'engineer' ? { ...role, holders: 1, allowed: [...role.allowed, 'ovens.light'] } : role));
  answers('projectRoles.update', roles[1]);
  await render();
  expect(button('Edit what Leads can do…')).toBeUndefined();
  await click('Edit what Engineers can do…');
  expect(dialog()?.textContent).toContain('This changes at once for 1 person, in Riverbend Bakery.');
  expect(button('Save role')?.hasAttribute('disabled')).toBe(true);
  await tick('Move work into Ship');
  expect(sent('projectRoles.update')).toEqual([]);
  await click('Save role');
  // A permission this page doesn't know stays.
  expect(sent('projectRoles.update')).toEqual([expect.objectContaining({ roleId: 'engineer', name: 'Engineer', allowed: [...DEFAULT_PROJECT_ROLES.engineer.allowed, 'ovens.light', 'phase.ship'] })]);
});

it('names every project permission once in What roles can do', () => {
  expect(ABILITIES.flatMap(({ rows }) => rows.map(({ action }) => action)).toSorted()).toEqual(PROJECT_PERMISSIONS.flatMap(({ rows }) => rows.map(({ action }) => action)).toSorted());
});

// ── Coming and going ──

it('invites with a link this browser signed, to an address it may allow first, and shows the link once', async () => {
  answers('invites.create', { invite: invite('inv-lee', 'lee@ovenworks.example', 7), link: 'https://crumbco.gitspace.sh/#join=the-link' });
  answers('team.domains.add', { domain: 'ovenworks.example', addedBy: 'maya', addedAt: stamp });
  await render();
  await click('Invite someone…');
  await type('Email', 'Lee@ovenworks.example');
  await pick('Role in Storefront', 'Viewer');
  expect(dialog()?.textContent).toContain('In Storefront they can read everything and post in Chatter, but not start work.');
  await offered('Create invite with passkey');
  await click('Create invite with passkey');
  expect(sent('invites.create')).toEqual([]);
  expect(dialog()?.textContent).toContain('@ovenworks.example isn’t allowed yet.');
  await click('Allow @ovenworks.example');
  expect(sent('team.domains.add')).toEqual([{ domain: 'ovenworks.example' }]);
  await click('Create invite with passkey');
  const call = rpc.calls.find(({ path }) => path === 'invites.create');
  expect(call).toMatchObject({ proof: 'proof', input: { email: 'lee@ovenworks.example', accountRole: 'member', projects: [{ projectId: 'storefront', roleId: 'viewer' }] } });
  const token = typeof call?.input === 'object' && call.input !== null && 'invite' in call.input && typeof call.input.invite === 'string' ? call.input.invite : '';
  const signed = decodeDeviceInviteToken(token);
  expect(signed?.issuer).toEqual({ kind: 'device', deviceId: device.deviceId });
  expect((signed?.invite.expiresAt ?? 0) - (signed?.invite.issuedAt ?? 0)).toBe(TEAM_INVITE_TTL_MS);
  expect(rpc.requestStepUp).toHaveBeenCalledWith({ purpose: 'team.invite.create', targets: [signed?.invite.inviteId] });
  expect(dialog()?.innerHTML).toContain('https://crumbco.gitspace.sh/#join=the-link');
});

it('refuses to invite somebody on the team, or a whole public provider', async () => {
  await render();
  await click('Invite someone…');
  await offered('Create invite with passkey');
  await type('Email', 'mina@crumbco.example');
  await click('Create invite with passkey');
  expect(dialog()?.textContent).toContain('They are on the team already.');
  await type('Email', 'lee@gmail.com');
  await click('Create invite with passkey');
  expect(button('Allow lee@gmail.com')).toBeDefined();
  expect(button('Allow @gmail.com')).toBeUndefined();
  expect(sent('invites.create')).toEqual([]);
});

it('says an invite is running out, and makes a new link or cancels it', async () => {
  answers('invites.list', [invite('inv-lee', 'lee@crumbco.example', -1)]);
  answers('invites.revoke', invite('inv-lee', 'lee@crumbco.example', -1));
  asked('inv-lee', 'cancel-invite');
  await render();
  expect(panel()?.textContent).toContain('This invite has expired.');
  expect(sent('invites.revoke')).toEqual([]);
  await click('Cancel invite');
  expect(sent('invites.revoke')).toEqual([{ inviteId: 'inv-lee' }]);
});

it('removes someone once their name is typed, with who takes their bots, their agents and their GitHub login, and opens what they left', async () => {
  answers('team.join.get', joinWith(organization({ on: true })));
  answers('people.remove', { principalId: 'theo', revokedDevices: 1, revokedPasskeys: 1 });
  session.driving = { 'winter-menu': ['theo'] };
  await render();
  await open('theo');
  await click('Remove Theo from the team…');
  expect(dialog()?.textContent).toContain('Riverbend Bakery will have no Lead.');
  expect(dialog()?.textContent).toContain('1 workspace is free for others to take');
  expect(button('Remove Theo')?.hasAttribute('disabled')).toBe(true);
  await type('Type Theo to confirm', 'Theo');
  expect(dialog()?.textContent).toContain('GitSpace doesn’t know for sure who Theo is on GitHub.');
  await type('Their GitHub login, so they can’t join with it', 'theo lind');
  await click('Remove Theo');
  expect(sent('people.remove')).toEqual([]);
  await type('Their GitHub login, so they can’t join with it', '@theolind');
  answers('people.left.list', [left({ principalId: 'theo', name: 'Theo Lind' })]);
  await click('Remove Theo');
  expect(rpc.calls.find(({ path }) => path === 'people.remove')).toEqual({ path: 'people.remove', input: { principalId: 'theo', stopAgents: true, handBotsTo: { 'b-release': 'maya' }, githubLogin: 'theolind' }, proof: null });
  expect(panel()?.textContent).toContain('What Theo left');
});

it('asks no GitHub login while nobody can join with GitHub, or when GitSpace knows it', async () => {
  await render();
  await open('sam');
  await click('Remove Sam from the team…');
  expect(dialog()?.textContent).not.toContain('Their GitHub login');
  await click('Cancel');
  answers('team.join.get', joinWith(organization({ on: true })));
  answers('people.list', people.map((entry) => entry.principalId === 'ines' ? { ...entry, github: { organization: 'crumbco', login: 'inesfaro', joinedAt: stamp } } : entry));
  await act(() => root.unmount());
  root = createRoot(container);
  await render();
  await open('ines');
  await click('Remove Ines from the team…');
  expect(dialog()?.textContent).not.toContain('Their GitHub login');
  expect(dialog()?.textContent).toContain('Ines can’t join with GitHub again as inesfaro. An invite still works');
  // Somebody invited, who signed in with GitHub since.
  await click('Cancel');
  answers('people.list', people.map((entry) => entry.principalId === 'sam' ? { ...entry, provenGithub: 'samode' } : entry));
  await act(() => root.unmount());
  root = createRoot(container);
  await render();
  await open('sam');
  await click('Remove Sam from the team…');
  expect(dialog()?.textContent).not.toContain('Their GitHub login');
  expect(dialog()?.textContent).toContain('Sam can’t join with GitHub again as samode.');
});

/** Until when the viewer can't make Mina a sign-in link, who ended her last passkey, and which Owners can now. */
const linkWait = (endedBy: { principalId: string; name: string } | null, ...owners: { principalId: string; name: string }[]) => ({ until: '2026-12-03T14:05:00.000Z', endedBy, owners });
const [mayaPark, inesFaro] = [{ principalId: 'maya', name: 'Maya Park' }, { principalId: 'ines', name: 'Ines Faro' }];

it('cuts off exactly what is ticked of a lost device, and goes on to a sign-in link with the recovery key when asked to', async () => {
  answers('people.cutOff', { principalId: 'mina', passkeysLeft: 0, failed: ['minas-laptop'] });
  await render();
  await open('mina');
  await click('Lost a device…');
  await pick('Which device?', 'Chrome on Mina’s laptop');
  await tick('Mina’s laptop');
  await tick('Mina’s Chrome');
  await tick('Mina’s passkey');
  expect(dialog()?.textContent).toContain('This is Mina’s last passkey.');
  expect(dialog()?.textContent).toContain('Since you end it, only another Owner can make Mina a sign-in link in the next three days, or you with the recovery key.');
  const next = dialog()?.querySelector<HTMLElement>('[role="switch"]');
  expect(next?.getAttribute('aria-checked')).toBe('false');
  await press(next);
  answers('people.connections', { ...connections, passkeys: [], signInLinkWait: linkWait(mayaPark) });
  await click('Cut it off with passkey');
  const cut = { devices: ['d-laptop'], passkeys: ['key-1'], mcpClients: [], machines: ['minas-laptop'], chromes: ['chrome-mina'] };
  expect(rpc.requestStepUp).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'team.device.lost', targets: ['mina', cutOffDigest(cut)] }));
  expect(rpc.calls.find(({ path }) => path === 'people.cutOff')).toEqual({ path: 'people.cutOff', input: { principalId: 'mina', ...cut }, proof: 'proof' });
  expect(line()).toContain('Mina’s laptop could not be');
  expect(dialog()?.textContent).toContain('You ended Mina’s last passkey.');
});

it('disconnects everybody’s apps and plugins for an Admin, which a Member isn’t offered', async () => {
  answers('people.disconnectApps', { apps: 4, plugins: 1, off: [], failed: [], kept: ['Maya Park'] });
  await renderAs('mina', 'member');
  expect(button('Disconnect everybody’s…')).toBeUndefined();
  await renderAs('theo', 'admin');
  await click('Disconnect everybody’s…');
  await click('Disconnect everybody’s');
  expect(sent('people.disconnectApps')).toEqual([{ everyone: true, apps: true, plugins: true, bots: true }]);
  expect(line()).toContain('Disconnected 4 apps and 1 plugin.');
  expect(dialog()?.textContent).toContain('What Maya Park connected stays.');
});

it('offers no link after a revoked last passkey unless asked, and tells an Admin who can make one', async () => {
  answers('people.revoke', { kind: 'passkey', id: 'key-1', revokedAt: stamp });
  await render();
  await open('mina');
  await click('Revoke Mina’s passkey…');
  expect(dialog()?.textContent).toContain('only another Owner can make Mina a sign-in link in the next three days');
  await click('Revoke with passkey');
  expect(dialog()).toBeNull();
  // The panel stays open.
  await renderAs('theo', 'admin');
  await click('Revoke Mina’s passkey…');
  expect(dialog()?.textContent).toContain('An Owner who didn’t end it can make them a sign-in link.');
  expect(dialog()?.querySelector('[role="switch"]')).toBeNull();
});

it('says until when a sign-in link waits for whoever ended the last passkey, and takes the recovery key instead', async () => {
  answers('people.list', people.map((entry) => entry.principalId === 'mina' ? { ...entry, passkeys: 0 } : entry));
  answers('people.connections', { ...connections, passkeys: [], signInLinkWait: linkWait(mayaPark, inesFaro) });
  answers('people.signInLink', { principalId: 'mina', link: 'https://crumbco.gitspace.sh/#enroll=one-day', expiresAt: stamp });
  rpc.requestStepUp.mockImplementation(async (action: unknown) => ({ action, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000, withPasskey: async () => 'proof', withRecoveryKey: async () => 'recovery proof' }));
  await render();
  await open('mina');
  await click('Make a sign-in link…');
  await vi.waitFor(async () => { await settle(); expect(dialog()?.querySelector('input[type="password"]')).not.toBeNull(); });
  expect(dialog()?.textContent).toContain(`You can make it from ${momentText('2026-12-03T14:05:00.000Z')}.`);
  expect(dialog()?.textContent).toContain('You ended Mina’s last passkey.');
  expect(dialog()?.textContent).toContain('Ask Ines Faro: another Owner can make it now');
  expect(button('Make link with passkey')).toBeUndefined();
  await type('Recovery key', 'gsr_key');
  await click('Confirm with recovery key');
  expect(rpc.calls.find(({ path }) => path === 'people.signInLink')?.proof).toBe('recovery proof');
  expect(dialog()?.innerHTML).toContain('#enroll=one-day');
});

it('lets another Owner make the link at once, saying who ended the last passkey', async () => {
  answers('people.list', people.map((entry) => entry.principalId === 'mina' ? { ...entry, passkeys: 0 } : entry));
  answers('people.connections', { ...connections, passkeys: [], signInLinkWait: linkWait(inesFaro, mayaPark) });
  await render();
  await open('mina');
  await click('Make a sign-in link…');
  await offered('Make link with passkey');
  expect(dialog()?.textContent).toContain('Ines Faro ended Mina’s last passkey.You are another Owner, so you can make the link now.');
});

it('makes a sign-in link for one day for somebody without a passkey, saying who is told', async () => {
  answers('people.list', people.map((entry) => entry.principalId === 'mina' ? { ...entry, passkeys: 0 } : entry));
  answers('people.signInLink', { principalId: 'mina', link: 'https://crumbco.gitspace.sh/#enroll=one-day', expiresAt: stamp });
  await render();
  await open('mina');
  await click('Make a sign-in link…');
  await offered('Make link with passkey');
  expect(dialog()?.textContent).toContain('Every Owner is told when you make it and when it is used, and so is Mina once they are in.');
  await click('Make link with passkey');
  const input = rpc.calls.find(({ path }) => path === 'people.signInLink')?.input;
  const signed = decodeDeviceInviteToken(typeof input === 'object' && input !== null && 'invite' in input && typeof input.invite === 'string' ? input.invite : '');
  expect((signed?.invite.expiresAt ?? 0) - (signed?.invite.issuedAt ?? 0)).toBe(SIGN_IN_LINK_TTL_MS);
  expect(rpc.requestStepUp).toHaveBeenLastCalledWith({ purpose: 'team.sign-in-link.create', targets: ['mina', signed?.invite.inviteId] });
  expect(dialog()?.innerHTML).toContain('#enroll=one-day');
});

it('revokes a browser with the viewer’s passkey and signs a plugin out without one, and shows a refusal in both places', async () => {
  rpc.answers.set('people.revoke', () => refused('That browser signed out already'));
  await render();
  await open('mina');
  await click('Revoke Safari on a phone…');
  await click('Revoke with passkey');
  expect(rpc.requestStepUp).toHaveBeenLastCalledWith({ purpose: 'team.credential.revoke', targets: ['mina', 'device', 'd-phone'] });
  expect(alerts(dialog())).toEqual(['That browser signed out already']);
  expect(line()).toContain('That browser signed out already');
  await click('Cancel');
  answers('people.revoke', { kind: 'plugin', id: 'plugin-1', revokedAt: stamp });
  await click('Sign Mina out of Linear…');
  await click('Sign out');
  expect(rpc.calls.findLast(({ path }) => path === 'people.revoke')).toEqual({ path: 'people.revoke', input: { principalId: 'mina', kind: 'plugin', id: 'plugin-1' }, proof: null });
  expect(dialog()).toBeNull();
});

// ── What someone left ──

const leftAutomation = { projectId: 'riverbend', project: 'Riverbend Bakery', automationId: 'a-menu', revision: 7, name: 'Morning list', when: 'Every day at 06:00 UTC', does: 'Messages the project agent' };
it('keeps a paused automation at the revision the dialog shows, and turns one off at the revision the list shows', async () => {
  answers('people.left.list', [left({ automations: [leftAutomation] })]);
  const paused = automation('a-menu', 'Morning list', { enabled: false, revision: 9, pausedFor: { principalId: 'nora', name: 'Nora Bell' } });
  answers('automations.list', { automations: [paused] });
  rpc.answers.set('automations.settlePaused', () => refused('Someone changed Morning list'));
  await render();
  await open('left-nora');
  await click('Turn off Morning list');
  expect(sent('automations.settlePaused')).toEqual([{ projectId: 'riverbend', automationId: 'a-menu', revision: 7, keep: false }]);
  expect(line()).toContain('Someone changed Morning list');
  await click('Review and keep Morning list…');
  expect(dialog()?.textContent).toContain('List what was baked.');
  await click('Keep it, run by me');
  expect(alerts(dialog())).toEqual(['Someone changed Morning list']);
  answers('automations.settlePaused', paused);
  await click('Keep it, run by me');
  expect(sent('automations.settlePaused').at(-1)).toEqual({ projectId: 'riverbend', automationId: 'a-menu', revision: 9, keep: true });
  expect(line()).toContain('Morning list runs again, in your name.');
});

it('lets a Lead turn off what paused when someone left their project, from its row in Needs you', async () => {
  answers('automations.list', { automations: [automation('a-shop', 'Shop window', { projectId: 'storefront', enabled: false, pausedFor: { principalId: 'sam', name: 'Sam Ode' } })] });
  answers('automations.settlePaused', automation('a-shop', 'Shop window'));
  asked('a-shop', 'turn-off', 'my-people');
  await renderAs('mina', 'member');
  // Mina leads Storefront only: Riverbend Bakery's automations are not hers to decide.
  expect(sent('automations.list')).toEqual([{ projectId: 'storefront' }]);
  expect(sent('automations.settlePaused')).toEqual([]);
  await click('Turn it off');
  expect(sent('automations.settlePaused')).toEqual([{ projectId: 'storefront', automationId: 'a-shop', revision: 7, keep: false }]);
  expect(line()).toContain('Shop window is off.');
});

it('sorts out computers, workspaces and a project without a Lead, and says what ended and what still runs', async () => {
  const theirs = left({
    unfinished: ['shares'], machines: [{ machineId: 'noras-desk', label: 'Nora’s desk', online: false }], workspaces: [{ projectId: 'riverbend', project: 'Riverbend Bakery', workspaceId: 'winter-menu', name: 'Winter menu' }],
    withoutLead: [{ projectId: 'riverbend', project: 'Riverbend Bakery' }], stored: { scripts: ['tail-logs'], skills: [], secrets: ['NPM_TOKEN'] },
  });
  answers('people.left.list', [theirs]);
  answers('machine.setOwner', {});
  answers('workspace.handle.assign', {});
  answers('people.left.leaveWorkspaces', { principalId: 'nora' });
  answers('people.left.leaveProject', { principalId: 'nora', projectId: 'riverbend' });
  answers('people.left.deleteStored', { principalId: 'nora', deleted: 2 });
  await render();
  await open('left-nora');
  expect(panel()?.textContent).toContain('Signed out of Linear');
  expect(panel()?.textContent).not.toContain('a-later-step');
  expect(panel()?.textContent).toContain('Stopping links they shared.');
  await click('Give Nora’s desk away…');
  expect(button('Give it away')?.hasAttribute('disabled')).toBe(true);
  await tick('We have this computer');
  await pick('Who gets it', 'Mina Sato');
  await click('Give it away');
  expect(sent('machine.setOwner')).toEqual([{ machineId: 'noras-desk', owner: 'mina' }]);
  await click('Choose who takes them…');
  await press(menu('Who takes Winter menu'));
  // A Viewer can't drive.
  expect(options().map((option) => option.textContent)).toEqual(['Nobody: free to take', 'Me', 'Theo Lind', 'Mina Sato']);
  await press(options()[3]);
  await click('Save');
  expect(sent('workspace.handle.assign')).toEqual([{ workspaceId: 'winter-menu', principalId: 'mina' }]);
  await press(button('Choose a Lead for Riverbend Bakery…', panel() ?? undefined));
  await pick('Lead', 'Nobody: leave it to the Owners');
  await click('Save');
  expect(sent('people.left.leaveProject')).toEqual([{ principalId: 'nora', projectId: 'riverbend' }]);
  await click('Delete now…');
  expect(button('Delete now')?.hasAttribute('disabled')).toBe(true);
  await type('Type Nora to confirm', 'Nora');
  await click('Delete now');
  expect(sent('people.left.deleteStored')).toEqual([{ principalId: 'nora' }]);
});

// ── Bots ──

it('gives a bot to somebody else to answer for, and back on Undo', async () => {
  answers('bots.reassign', releaseBot);
  await render();
  await open('b-release');
  await press(menu('Sponsor'));
  // A Member answers for no bot.
  expect(options().map((option) => option.textContent)).toEqual(['Me', 'Theo Lind']);
  await press(options()[0]);
  answers('people.list', people.map((entry) => entry.principalId === 'b-release' && entry.bot ? { ...entry, bot: { ...entry.bot, sponsor: { principalId: 'maya', name: 'Maya Park' } } } : entry));
  await click('Undo');
  expect(sent('bots.reassign')).toEqual([{ principalId: 'b-release', sponsorId: 'maya' }, { principalId: 'b-release', sponsorId: 'theo' }]);
  await click('Open its settings');
  expect(new URLSearchParams(window.location.search).get('bot')).toBe('b-release');
});

it('says why a bot is blocked, and lets the viewer take it over', async () => {
  answers('people.list', people.map((entry) => entry.bot ? { ...entry, bot: { ...entry.bot, sponsor: null, blocked: { formerSponsor: { principalId: 'nora', name: 'Nora Bell' }, reason: 'left', at: stamp, expiresAt: new Date(Date.now() + 86_400_000).toISOString() } } } : entry));
  answers('bots.reassign', releaseBot);
  await render();
  expect(container.querySelector('[data-item="b-release"]')?.textContent).toContain('Blocked');
  await act(() => root.unmount());
  root = createRoot(container);
  asked('b-release', 'take-over');
  await render();
  expect(sent('bots.reassign')).toEqual([]);
  await press(button('Take it over', dialog() ?? undefined));
  expect(sent('bots.reassign')).toEqual([{ principalId: 'b-release', sponsorId: 'maya' }]);
  expect(line()).toContain('You answer for Release bot now. It can work again.');
});

it('creates a bot from the name an address gives: its handle free, its roles within the viewer’s own, confirmed with a passkey naming handle and sponsor', async () => {
  window.history.replaceState(null, '', '/settings?page=people&new-bot=Release');
  answers('bots.create', { ...releaseBot, principalId: 'b-deps', displayName: 'Deps' });
  // Theo is an Engineer here: Lead is above him.
  membersAnswer({ riverbend: riverbend.map((entry) => entry.principalId === 'theo' ? member('theo', 'engineer') : entry) });
  await renderAs('theo', 'admin');
  await type('What is it for?', 'Keeps dependencies fresh');
  await click('Create bot with passkey');
  expect(dialog()?.textContent).toContain('release-bot is taken: pick another');
  await type('Name', 'Deps');
  await press(menu('Role in Riverbend Bakery'));
  expect(options().find((option) => option.textContent === 'Lead')?.hasAttribute('data-disabled')).toBe(true);
  await press(options().find((option) => option.textContent === 'Contributor'));
  await vi.waitFor(async () => { await settle(); expect(rpc.requestStepUp).toHaveBeenLastCalledWith({ purpose: 'bot.create', targets: ['deps-bot', 'theo'] }); });
  await settle();
  await click('Create bot with passkey');
  expect(rpc.calls.find(({ path }) => path === 'bots.create')).toEqual({ path: 'bots.create', input: { name: 'Deps', handle: 'deps-bot', description: 'Keeps dependencies fresh', sponsorId: 'theo', projects: [{ projectId: 'riverbend', roleId: 'contributor' }] }, proof: 'proof' });
  expect(new URLSearchParams(window.location.search).get('new-bot')).toBeNull();
});

// ── Joining with GitHub ──

const preview = (writers: boolean): JoinPreview => ({
  organizationId: 41, writers, people: writers ? 1 : 4, everywhere: writers ? 1 : 3, onTeam: [{ login: 'minasato', name: 'Mina Sato' }], elsewhere: [{ project: 'Oven Ops', people: 2 }], shown: ['riverbend:7001', 'storefront:7002'],
  projects: [
    { projectId: 'riverbend', project: 'Riverbend Bakery', repositories: ['crumbco/bakery', 'crumbco/design'], outside: [], people: [{ login: 'rosablom', name: 'Rosa Blom', roleId: 'contributor', role: 'Contributor' }], short: [{ login: 'hanaweiss', name: 'Hana Weiss', lacks: ['crumbco/design'] }] },
    { projectId: 'storefront', project: 'Storefront', repositories: ['crumbco/storefront'], outside: [], people: [{ login: 'kofi', name: null, roleId: 'viewer', role: 'Viewer' }], short: [] },
  ],
});
it('shows who would join an organization’s projects, then lets them in with the viewer’s passkey', async () => {
  // The former page's tab.
  window.history.replaceState(null, '', '/settings?page=people&tab=invites');
  answers('team.join.get', joinWith(organization()));
  rpc.answers.set('team.join.preview', (input) => ok(preview(typeof input === 'object' && input !== null && 'writers' in input && input.writers === true)));
  answers('team.join.set', joinWith(organization({ on: true, writers: true })));
  await render();
  await click('Turn on joining for crumbco…');
  expect(dialog()?.textContent).toContain('3 of these 4 people get every project here.');
  expect(dialog()?.textContent).toContain('Hana can’t use crumbco/design, so doesn’t get it.');
  expect(dialog()?.textContent).toContain('Already on the team, so nothing changes: Mina Sato.');
  expect(dialog()?.textContent).toContain('Also projects you aren’t in: Oven Ops (2 people).');
  expect(button('Let 4 people join with passkey')).toBeDefined();
  await press([...document.body.querySelectorAll<HTMLElement>('[role="switch"]')].at(-1));
  await click('Let 1 person join with passkey');
  await vi.waitFor(async () => { await settle(); expect(sent('team.join.set')).toHaveLength(1); });
  expect(rpc.requestStepUp).toHaveBeenLastCalledWith({ purpose: 'team.github-join.set', targets: ['41', 'writers'] });
  expect(rpc.calls.find(({ path }) => path === 'team.join.set')).toEqual({ path: 'team.join.set', input: { organizationId: 41, on: true, writers: true, signed: expect.stringContaining('"statement":"github-join-rule"'), shown: ['riverbend:7001', 'storefront:7002'] }, proof: 'proof' });
  expect(line()).toContain('1 person from @crumbco can join.');
});

it('turns joining off without a passkey, and says both steps while the App itself doesn’t ask for Members', async () => {
  window.history.replaceState(null, '', '/settings?page=people&tab=join');
  answers('team.join.get', joinWith(organization({ on: true, writers: true, joined: 2 }), organization({ organizationId: 42, login: 'ovenworks', installationId: 77, state: 'approval', appAsks: false })));
  answers('team.join.preview', preview(true));
  answers('team.join.set', joinWith());
  await render();
  await click('Change joining for crumbco…');
  await click('Turn off…');
  await click('Turn off');
  expect(rpc.calls.find(({ path }) => path === 'team.join.set')).toEqual({ path: 'team.join.set', input: { organizationId: 41, on: false, writers: true }, proof: null });
  await click('How to fix ovenworks…');
  expect(dialog()?.innerHTML).toContain('https://github.com/settings/apps/crumb/permissions');
  expect(dialog()?.innerHTML).toContain('https://github.com/organizations/ovenworks/settings/installations/77');
});

it('says what GitHub did to who is on the team until Got it, and which organization nobody can see into', async () => {
  const news: TeamNews = { id: 5, at: stamp, kind: 'joined', principalId: 'ines', name: 'Ines Faro', login: 'inesfaro', organization: 'crumbco', projects: [{ projectId: 'storefront', project: 'Storefront', role: 'Contributor' }] };
  answers('people.news', [news]);
  answers('people.clearNews', { cleared: 1 });
  answers('people.list', people.map((entry) => entry.principalId === 'ines' ? { ...entry, github: { organization: 'ovenworks', login: 'inesfaro', joinedAt: stamp } } : entry));
  answers('team.join.get', joinWith(organization({ organizationId: 42, login: 'ovenworks', state: 'uninstalled', joined: 1 })));
  answers('team.join.keepPeople', joinWith());
  await render();
  expect(container.querySelector('[data-news="5"]')?.textContent).toBe('Ines Faro (inesfaro) joined with GitHub, from @crumbco');
  // Whoever they call themself, the list says who they are on GitHub.
  expect(container.textContent).toContain('inesfaro on GitHub, from @ovenworks');
  await click('Got it: Ines Faro (inesfaro) joined with GitHub, from @crumbco');
  expect(sent('people.clearNews')).toEqual([{ ids: [5] }]);
  await act(() => root.unmount());
  root = createRoot(container);
  asked('organization-42', 'keep-people');
  await render();
  expect(sent('team.join.keepPeople')).toEqual([]);
  await click('Leave it');
  expect(sent('team.join.keepPeople')).toEqual([{ organizationId: 42 }]);
});

it('lets in from its own row somebody who still waits, signed by this browser, and says why it could not', async () => {
  window.history.replaceState(null, '', '/settings?page=people&tab=join');
  session.device = { ...device, userId: JOIN_TEAM };
  const waiting = { requestId: '00000000-0000-4000-8000-00000000a001', login: 'samode', name: 'Sam Ode', organization: 'crumbco', since: stamp };
  answers('team.join.get', { ...joinWith(organization({ organizationId: 501, on: true })), waiting: [waiting] });
  const waits = (proof: object, held = false) => answers('team.join.waiting', { open: true, held, proof: JSON.stringify(proof), requests: [{ ...waiting, organizationId: 501, githubId: 14, passkey: { credentialId: 'sams-new-credential', publicKey: 'A'.repeat(60), algorithm: -7, backupEligible: true, transports: ['internal'] } }] });
  rpc.answers.set('team.join.admit', () => refused('GitHub did not answer'));
  await render();
  await click('Let Sam Ode in…');
  // Nobody who manages the team now signed for the organization, or GitSpace lets nobody in: this browser signs nothing.
  for (const [proof, held] of [[{ ...signedJoinRules(), rules: [] }, false], [signedJoinRules({ rule: { principalId: 'sam' } }), false], [signedJoinRules(), true]] as const) {
    waits(proof, held);
    await click('Let them in');
    expect(dialog()?.textContent).toContain('asks you to settle something first');
  }
  expect(sent('team.join.admit')).toEqual([]);
  waits(signedJoinRules());
  await click('Let them in');
  expect(dialog()?.textContent).toContain('GitHub did not answer');
  answers('team.join.admit', { requestId: waiting.requestId, status: 'in' });
  await click('Let them in');
  expect(sent('team.join.admit')).toHaveLength(2);
  expect(sent('team.join.admit')[1]).toMatchObject({ requestId: waiting.requestId, admission: expect.stringContaining('sams-new-credential') });
  expect(line()).toContain('Sam Ode is in.');
});

it('shows who waits to join and who was removed, and lets only an Owner let them join again', async () => {
  window.history.replaceState(null, '', '/settings?page=people&tab=join');
  const kept: KeptOut = { principalId: 'nora', name: 'Nora Bell', login: 'norabell', githubId: 16, notFound: false, by: 'Maya Park', at: stamp };
  const state = { ...joinWith(organization({ on: true }), organization({ organizationId: 42, login: 'ovenworks', state: 'single-sign-on' })), waiting: [{ requestId: 'r-1', login: 'samode', name: 'Sam Ode', organization: 'crumbco', since: stamp }], keptOut: [kept] };
  answers('team.join.get', state);
  answers('team.join.letBack', { ...state, keptOut: [] });
  await render();
  expect(container.textContent).toContain('Sam Ode samode');
  expect(container.querySelector('[data-organization="ovenworks"]')?.textContent).toContain('Has its own sign-in');
  expect(button('Turn on joining for ovenworks…')).toBeUndefined();
  await click('Let Nora Bell join again as norabell…');
  await click('Let them join again');
  expect(sent('team.join.letBack')).toEqual([{ principalId: 'nora', login: 'norabell' }]);
  await act(() => root.unmount());
  root = createRoot(container);
  await renderAs('theo', 'admin');
  expect(button('Let Nora Bell join again as norabell…')?.closest('[data-refused]')).not.toBeNull();
});

it('says whom nobody could be found for on GitHub, and lets an Admin settle it with their login or without', async () => {
  const kept: KeptOut = { principalId: 'nora', name: 'Nora Bell', login: 'norabel', githubId: null, notFound: true, by: 'Maya Park', at: stamp };
  answers('team.join.get', { ...joinWith(organization({ on: true })), keptOut: [kept] });
  rpc.answers.set('team.join.settle', () => refused('GitHub knows nobody called norabelle'));
  asked('kept-out-nora:norabel', 'settle-kept-out');
  await renderAs('theo', 'admin');
  expect(dialog()?.textContent).toContain('GitHub knows nobody by that name.');
  await type('Their GitHub login', '@norabelle');
  await click('Keep them out');
  expect(alerts(dialog())).toEqual(['GitHub knows nobody called norabelle']);
  answers('team.join.settle', {});
  await type('Their GitHub login', 'norabell');
  await click('Keep them out');
  expect(line()).toContain('Nora Bell can’t join as norabell.');
  // The same from its row under Who can join.
  await act(() => root.unmount());
  root = createRoot(container);
  window.history.replaceState(null, '', '/settings?page=people&tab=join');
  await renderAs('theo', 'admin');
  expect(container.textContent).toContain('GitHub knows nobody by that login. Until it is settled, nobody new joins.');
  await click('Settle who Nora Bell is on GitHub…');
  await click('Nobody can say');
  expect(sent('team.join.settle')).toEqual(['norabelle', 'norabell', null].map((correct) => ({ principalId: 'nora', login: 'norabel', correct })));
});

it('asks an Owner or Admin once to confirm an organization nobody of now signed for, with who would join', async () => {
  answers('team.join.get', joinWith(organization({ on: true, confirmed: false, joined: 2 })));
  answers('team.join.preview', preview(false));
  answers('team.join.set', joinWith(organization({ on: true, joined: 2 })));
  asked('organization-41', 'confirm-join');
  await render();
  expect(dialog()?.textContent).toContain('Confirm that people in @crumbco can join?');
  expect(dialog()?.textContent).toContain('Rosa Blom');
  expect(sent('team.join.set')).toEqual([]);
  await click('Confirm with passkey');
  await vi.waitFor(async () => { await settle(); expect(sent('team.join.set')).toHaveLength(1); });
  expect(sent('team.join.set')[0]).toMatchObject({ organizationId: 41, on: true, writers: false, signed: expect.stringContaining('"principalId":"maya"') });
  expect(line()).toContain('People in @crumbco can join.');
});

it('asks whether people join a project by its own repository that came into their organization', async () => {
  const change = { changeId: 'c-2', projectId: 'storefront', project: 'Storefront', repository: 'crumbco/storefront', repositoryUrl: 'https://github.com/crumbco/storefront', organization: 'crumbco', people: null, askedBy: null, askedAt: stamp, declinedBy: null };
  answers('team.repositories.list', { changed: [], waiting: [change] });
  answers('team.repositories.preview', { known: true, number: 7002, people: [{ login: 'kofi', name: null, roleId: 'viewer', role: 'Viewer' }] });
  answers('team.repositories.decide', {});
  asked('change-storefront', 'decide-repository');
  await render();
  expect(dialog()?.textContent).toContain('It is in @crumbco now, whose members can join with GitHub.');
  expect(dialog()?.textContent).toContain('kofiViewer');
  await click('Let them join');
  expect(sent('team.repositories.decide')).toEqual([{ projectId: 'storefront', changeId: 'c-2', accept: true, number: 7002 }]);
  expect(line()).toContain('People who can use crumbco/storefront can join Storefront.');
});

it('shows an Owner or Admin who could join by a project’s other repository before they accept it, and lets them decline', async () => {
  const change = { changeId: 'c-1', projectId: 'storefront', project: 'Storefront', repository: 'crumbco/handbook', repositoryUrl: 'https://github.com/crumbco/handbook', organization: 'crumbco', people: 2, askedBy: 'Ines Faro', askedAt: stamp, declinedBy: null };
  answers('team.repositories.list', { changed: [], waiting: [change] });
  answers('team.repositories.preview', { known: true, number: 7002, people: [{ login: 'rosablom', name: 'Rosa Blom', roleId: 'contributor', role: 'Contributor' }, { login: 'kofi', name: null, roleId: 'viewer', role: 'Viewer' }] });
  asked('change-storefront', 'decide-repository');
  await render();
  expect(sent('team.repositories.preview')).toEqual([{ projectId: 'storefront', repositoryUrl: change.repositoryUrl }]);
  expect(dialog()?.textContent).toContain('Ines Faro asks for it');
  expect(dialog()?.textContent).toContain('Rosa Blom rosablomContributor');
  expect(dialog()?.textContent).toContain('kofiViewer');
  // Refused, since GitHub says something else now: it is read again.
  rpc.answers.set('team.repositories.decide', () => refused('Look again before you accept.'));
  await click('Use it');
  expect(alerts(dialog())).toEqual(['Look again before you accept.']);
  expect(sent('team.repositories.preview')).toHaveLength(2);
  answers('team.repositories.decide', {});
  await click('Use it');
  expect(sent('team.repositories.decide').at(-1)).toEqual({ projectId: 'storefront', changeId: 'c-1', accept: true, number: 7002 });
  expect(dialog()).toBeNull();
  await act(() => root.unmount());
  root = createRoot(container);
  answers('team.repositories.preview', { known: false, number: null, people: [] });
  asked('change-storefront', 'decide-repository');
  await renderAs('theo', 'admin');
  expect(alerts(dialog())[0]).toContain('GitHub didn’t say who could then join Storefront.');
  await click('Decline');
  expect(sent('team.repositories.decide').at(-1)).toEqual({ projectId: 'storefront', changeId: 'c-1', accept: false, number: null });
  expect(line()).toContain('Storefront keeps its repository.');
});

it('asks which repository is right when another one has the name, and lets an Owner or Admin say so', async () => {
  answers('team.repositories.list', { changed: [{ projectId: 'storefront', project: 'Storefront', repository: 'crumbco/storefront', number: 7003, since: stamp }], waiting: [] });
  asked('repository-storefront:crumbco/storefront', 'settle-repository');
  await render();
  expect(dialog()?.querySelector('a')?.href).toBe('https://github.com/crumbco/storefront');
  expect(sent('team.repositories.confirm')).toEqual([]);
  rpc.answers.set('team.repositories.confirm', () => refused('Look again before you confirm it.'));
  await click('Use this one');
  expect(alerts(dialog())).toEqual(['Look again before you confirm it.']);
  answers('team.repositories.confirm', {});
  await click('Use this one');
  expect(sent('team.repositories.confirm').at(-1)).toEqual({ projectId: 'storefront', repository: 'crumbco/storefront', number: 7003 });
  expect(dialog()).toBeNull();
  // Theo, an Admin, is not in Storefront: he may confirm, and changes no project he is not in.
  await act(() => root.unmount());
  root = createRoot(container);
  asked('repository-storefront:crumbco/storefront', 'settle-repository');
  await renderAs('theo', 'admin');
  expect(button('Use this one')).toBeDefined();
  expect(button('Choose another…')).toBeUndefined();
  await act(() => root.unmount());
  root = createRoot(container);
  asked('repository-storefront:crumbco/storefront', 'settle-repository');
  await renderAs('maya', 'owner');
  await click('Choose another…');
  expect(window.location.search).toContain('storefront');
  expect(sent('team.repositories.confirm')).toHaveLength(2);
});
