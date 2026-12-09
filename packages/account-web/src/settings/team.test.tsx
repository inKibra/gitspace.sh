// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rpcErrors, type AllowedDomain, type DeviceView, type PersonView, type ProjectRoleView, type TeamInvite } from '@gitspace/protocol/rpc-contract';
import { BROWSER_GRANT_CAPABILITIES, decodeDeviceInviteToken } from '@gitspace/protocol/device-grant';
import { DEFAULT_PROJECT_ROLES, TEAM_INVITE_TTL_MS, whyRevokeCredential, type AccountRole } from '@gitspace/protocol/teams';
import type { BrowserDevice } from '../device.js';
import type { Viewer } from '../SynchronizationProvider.js';
import { InvitePeopleAction, PeopleAndRoles } from './team.js';

const rpc = vi.hoisted(() => ({
  people: vi.fn(), domains: vi.fn(), roles: vi.fn(), setAccountRole: vi.fn(), remove: vi.fn(), addDomain: vi.fn(), removeDomain: vi.fn(),
  createRole: vi.fn(), updateRole: vi.fn(), deleteRole: vi.fn(), steppedSetAccountRole: vi.fn(), steppedRemove: vi.fn(), stepUpRpcClient: vi.fn(),
  requestStepUp: vi.fn(), withPasskey: vi.fn(), getPerson: vi.fn(), invites: vi.fn(), createInvite: vi.fn(), resendInvite: vi.fn(), revokeInvite: vi.fn(),
  steppedCreateInvite: vi.fn(), steppedResendInvite: vi.fn(), revokeDevice: vi.fn(),
}));
/** The viewer `useViewer` answers and the browser device `currentDevice` answers. */
const session = vi.hoisted(() => {
  const state: { viewer: Viewer | null; device: BrowserDevice | null } = { viewer: null, device: null };
  return state;
});
vi.mock('../rpc-client.js', () => ({
  rpcClient: {
    people: { list: rpc.people, get: rpc.getPerson, setAccountRole: rpc.setAccountRole, remove: rpc.remove },
    team: { domains: { list: rpc.domains, add: rpc.addDomain, remove: rpc.removeDomain } },
    projectRoles: { list: rpc.roles, create: rpc.createRole, update: rpc.updateRole, delete: rpc.deleteRole },
    invites: { list: rpc.invites, create: rpc.createInvite, resend: rpc.resendInvite, revoke: rpc.revokeInvite },
  },
  stepUpRpcClient: rpc.stepUpRpcClient,
}));
vi.mock('../passkeys.js', () => ({ requestStepUp: rpc.requestStepUp }));
vi.mock('../SynchronizationProvider.js', () => ({ useViewer: () => session.viewer }));
vi.mock('../device-session.js', () => ({ currentDevice: async () => session.device, deviceRejected: vi.fn() }));

// This browser: a delegating device whose view says it may connect browsers, so it signs invitation links.
const keyPair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
if (!('privateKey' in keyPair)) throw new Error('Ed25519 generates a key pair');
const device: BrowserDevice = {
  deviceId: '00000000-0000-4000-8000-0000000000b1', label: 'Browser', publicKey: '', keyPair, enrolledAt: 0, userId: `u-${'a'.repeat(32)}`, enrollUrl: window.location.origin, canDelegate: true,
};
const view: DeviceView = {
  deviceId: device.deviceId, principalId: 'ada', kind: 'browser', label: 'Browser', scope: 'user', capabilities: [...BROWSER_GRANT_CAPABILITIES], boundAt: '2026-11-01T00:00:00.000Z', expiresAt: null, revokedAt: null, active: true, current: true, revokesAt: null,
};
const projects = [{ id: 'crumb', name: 'Crumb' }, { id: 'docs', name: 'Docs' }];

const stamp = '2026-11-01T00:00:00.000Z';
const person = (principalId: string, displayName: string, accountRole: AccountRole, extra: Partial<PersonView> = {}): PersonView => ({
  principalId, kind: 'person', displayName, email: `${principalId}@studio.example.com`, accountRole, status: 'active', createdAt: stamp, passkeys: 1, lastPasskeyUse: null, bot: null, ...extra,
});
const ada = person('ada', 'Ada Vance', 'owner', { passkeys: 2 });
const ben = person('ben', 'Ben Ortiz', 'admin');
const cleo = person('cleo', 'Cleo Park', 'member');
const roleView = (id: keyof typeof DEFAULT_PROJECT_ROLES, holders = 0): ProjectRoleView => {
  const role = DEFAULT_PROJECT_ROLES[id];
  return { roleId: role.id, name: role.name, description: role.description, fixed: role.fixed, custom: false, allowed: [...role.allowed], holders };
};
const qa: ProjectRoleView = { roleId: 'custom-qa', name: 'QA', description: 'Tests.', fixed: false, custom: true, allowed: ['chatter.post'], holders: 2 };
const ok = <T,>(value: T) => ({ status: 'ok', value });
const refused = (message: string) => ({ status: 'error', error: rpcErrors.operationFailed({ operation: 'change', message }) });

let root: Root;
let container: HTMLDivElement;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  for (const mock of Object.values(rpc)) mock.mockReset();
  rpc.domains.mockResolvedValue(ok<AllowedDomain[]>([{ domain: 'studio.example.com', addedBy: 'ada', addedAt: stamp }]));
  rpc.roles.mockResolvedValue(ok([roleView('lead'), roleView('engineer', 3), roleView('contributor'), qa]));
  rpc.withPasskey.mockResolvedValue('proof-1');
  rpc.requestStepUp.mockImplementation(async (action: unknown) => ({ action, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000, withPasskey: rpc.withPasskey, withRecoveryKey: vi.fn() }));
  rpc.stepUpRpcClient.mockReturnValue({ people: { setAccountRole: rpc.steppedSetAccountRole, remove: rpc.steppedRemove }, invites: { create: rpc.steppedCreateInvite, resend: rpc.steppedResendInvite } });
  rpc.invites.mockResolvedValue(ok([]));
  session.viewer = null;
  session.device = device;
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});

async function open(viewerId: string, role: AccountRole, people: readonly PersonView[], tab = 'people', devices: readonly DeviceView[] = [view]) {
  window.history.replaceState(null, '', `/settings?page=people&tab=${tab}`);
  rpc.people.mockResolvedValue(ok(people));
  await act(() => root.render(<PeopleAndRoles viewerId={viewerId} role={role} projects={projects} view={view} devices={devices} onRevokeDevice={rpc.revokeDevice} />));
  await act(async () => {});
}
const byLabel = (label: string) => document.body.querySelector<HTMLElement>(`[aria-label="${label}"]`);
/** Why the control labelled `label` is refused, or null when it is offered. */
const refusal = (label: string) => byLabel(label)?.closest('[data-refused]')?.getAttribute('data-refused') ?? null;
async function click(element: HTMLElement | null | undefined) {
  if (!element) throw new Error('No such element');
  await act(() => element.click());
  await act(async () => {});
}
const button = (text: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].findLast((entry) => entry.textContent?.trim() === text);
const option = (text: string) => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].findLast((entry) => entry.textContent === text);
async function type(label: string, value: string) {
  // Field labels render their text twice (one copy reserves the bold width).
  const input = [...document.body.querySelectorAll('label')].find((candidate) => candidate.lastElementChild?.textContent === label)?.parentElement?.querySelector('input');
  if (!(input instanceof HTMLInputElement)) throw new Error(`Missing input ${label}`);
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const alert = () => document.body.querySelector('[data-flow-error]')?.textContent ?? null;

it('lists each person with their account role, passkeys and last passkey use, and marks the viewer', async () => {
  await open('ada', 'owner', [ada, ben, { ...cleo, lastPasskeyUse: new Date(Date.now() - 2 * 3_600_000).toISOString() }]);
  const row = (id: string) => {
    let node = document.body.querySelector(`[data-person-row="${id}"]`)?.parentElement ?? null;
    while (node && !node.textContent?.includes('@')) node = node.parentElement;
    return node?.textContent;
  };
  expect(row('ada')).toContain('You');
  expect(row('ada')).toContain('Owner');
  expect(row('ada')).toContain('2 passkeys · never used');
  expect(row('ben')).not.toContain('You');
  expect(row('cleo')).toContain('1 passkey · last used 2h ago');
});

it('keeps the last Owner: their role and Remove are refused until a second Owner exists', async () => {
  await open('ben', 'admin', [ada, ben, cleo]);
  // An Admin is refused an Owner's change before the last-Owner rule applies.
  expect(refusal('Account role for Ada Vance')).toBe('Your account role (Admin) can\'t change Owners');
  await act(() => root.unmount());
  root = createRoot(container);
  await open('ada', 'owner', [ada, ben, cleo]);
  expect(refusal('Account role for Ada Vance')).toBe('The last Owner can’t be demoted');
  await act(() => root.unmount());
  root = createRoot(container);
  const dana = person('dana', 'Dana Hill', 'owner');
  await open('ada', 'owner', [ada, dana, cleo]);
  expect(refusal('Account role for Dana Hill')).toBeNull();
  expect(refusal('Remove Dana Hill')).toBeNull();
  expect(refusal('Remove Ada Vance')).toBe('You can’t remove yourself');
});

it('asks for a passkey to promote, then sends the change with the step-up', async () => {
  await open('ada', 'owner', [ada, ben, cleo]);
  rpc.steppedSetAccountRole.mockResolvedValue(ok({ ...cleo, accountRole: 'admin' }));
  await click(byLabel('Account role for Cleo Park'));
  await click(option('Admin'));
  expect(document.body.querySelector('[data-flow="promote"]')?.textContent).toContain('What Cleo gains');
  expect(rpc.requestStepUp).toHaveBeenCalledWith({ purpose: 'team.account-role.set', targets: ['cleo', 'admin'] });
  await click(button('Make Cleo Admin with passkey'));
  expect(rpc.withPasskey).toHaveBeenCalledOnce();
  expect(rpc.stepUpRpcClient).toHaveBeenCalledWith('proof-1');
  expect(rpc.steppedSetAccountRole).toHaveBeenCalledWith({ principalId: 'cleo', accountRole: 'admin' });
  expect(rpc.setAccountRole).not.toHaveBeenCalled();
  expect(document.body.querySelector('[data-flow-success]')?.textContent).toContain('Cleo Park’s account role is Admin (was Member)');
});

it('demotes an Admin without a passkey and shows the server’s refusal as it gave it', async () => {
  await open('ada', 'owner', [ada, ben, cleo]);
  rpc.setAccountRole.mockResolvedValue(refused('Ben Ortiz sponsors a bot'));
  await click(byLabel('Account role for Ben Ortiz'));
  await click(option('Member'));
  expect(rpc.requestStepUp).not.toHaveBeenCalled();
  await click(button('Change Ben to Member'));
  expect(rpc.setAccountRole).toHaveBeenCalledWith({ principalId: 'ben', accountRole: 'member' });
  expect(alert()).toBe('Ben Ortiz sponsors a bot');
});

it('leaves Owner changes to Owners: an Admin cannot make, change or remove an Owner', async () => {
  await open('ben', 'admin', [ada, person('dana', 'Dana Hill', 'owner'), ben, cleo]);
  expect(refusal('Account role for Dana Hill')).toBe('Your account role (Admin) can\'t change Owners');
  expect(refusal('Remove Dana Hill')).toBe('Your account role (Admin) can\'t change Owners');
  expect(refusal('Remove Cleo Park')).toBeNull();
  await click(byLabel('Account role for Cleo Park'));
  expect(option('Owner')?.hasAttribute('data-disabled')).toBe(true);
  expect(option('Admin')?.hasAttribute('data-disabled')).toBe(false);
});

it('removes an Owner only after their name is typed and the viewer’s passkey', async () => {
  const dana = person('dana', 'Dana Hill', 'owner');
  await open('ada', 'owner', [ada, dana]);
  rpc.steppedRemove.mockResolvedValue(ok({ principalId: 'dana', revokedDevices: 2, revokedPasskeys: 1 }));
  await click(byLabel('Remove Dana Hill'));
  await click(button('Next'));
  await click(button('Remove Dana with passkey'));
  expect(alert()).toBe('Type Dana to confirm.');
  await type('Type Dana to confirm', 'dana');
  await click(button('Remove Dana with passkey'));
  expect(rpc.requestStepUp).toHaveBeenCalledWith({ purpose: 'team.person.remove', targets: ['dana'] });
  expect(rpc.stepUpRpcClient).toHaveBeenCalledWith('proof-1');
  expect(rpc.steppedRemove).toHaveBeenCalledWith({ principalId: 'dana' });
  expect(document.body.querySelector('[data-flow-success]')?.textContent).toContain('2 devices and 1 passkey revoked');
});

/** Release bot, sponsored by Ben. */
const releaseBot: PersonView = {
  ...person('b-release', 'Release bot', 'member'), kind: 'bot', email: null, passkeys: 0, bot: { handle: 'release-bot', description: '', sponsor: { principalId: 'ben', name: 'Ben Ortiz' }, blocked: null },
};

it('demotes a sponsor to Member only after saying where each bot goes: to an Owner or Admin, the viewer first, or blocked', async () => {
  await open('ada', 'owner', [ada, ben, cleo, person('dana', 'Dana Hill', 'admin'), releaseBot]);
  rpc.setAccountRole.mockResolvedValue(ok({ ...ben, accountRole: 'member' }));
  await click(byLabel('Account role for Ben Ortiz'));
  await click(option('Member'));
  expect(document.body.querySelector('[data-bot-hand-over]')?.textContent).toContain('Ben sponsors Release bot. A bot’s sponsor must be an Admin or Owner');
  await click(byLabel('New sponsor for Release bot'));
  expect([...document.body.querySelectorAll('[role="option"]')].map((entry) => entry.textContent).slice(-3)).toEqual(['Ada Vance (you) · Owner', 'Dana Hill · Admin', 'Block it']);
  await click(option('Block it'));
  await click(button('Change Ben to Member'));
  expect(rpc.setAccountRole).toHaveBeenCalledWith({ principalId: 'ben', accountRole: 'member', handBotsTo: { 'b-release': 'block' } });
  expect(document.body.querySelector('[data-flow-success]')?.textContent).toContain('Release bot is blocked until an Admin or Owner takes it over.');
});

it('removes a sponsor with a Bots step that hands each bot on, and asks nothing about bots of someone who sponsors none', async () => {
  await open('ada', 'owner', [ada, ben, cleo, releaseBot]);
  rpc.remove.mockResolvedValue(ok({ principalId: 'ben', revokedDevices: 1, revokedPasskeys: 1 }));
  await click(byLabel('Remove Ben Ortiz'));
  await click(button('Next'));
  expect(document.body.querySelector('[data-bot-hand-over]')?.textContent).toContain('Release bot');
  await click(button('Next'));
  await type('Type Ben to confirm', 'ben');
  await click(button('Remove Ben'));
  expect(rpc.remove).toHaveBeenCalledWith({ principalId: 'ben', handBotsTo: { 'b-release': 'ada' } });
  expect(document.body.querySelector('[data-flow-success]')?.textContent).toContain('Release bot is now sponsored by Ada Vance.');

  await click(button('Done'));
  await click(byLabel('Remove Cleo Park'));
  await click(button('Next'));
  expect(document.body.querySelector('[data-bot-hand-over]')).toBeNull();
  rpc.remove.mockResolvedValue(ok({ principalId: 'cleo', revokedDevices: 0, revokedPasskeys: 1 }));
  await type('Type Cleo to confirm', 'cleo');
  await click(button('Remove Cleo'));
  expect(rpc.remove).toHaveBeenLastCalledWith({ principalId: 'cleo' });
});

it('refuses a public email provider before sending, and shows the server’s refusal of a domain as is', async () => {
  await open('ada', 'owner', [ada], 'invites');
  await click(button('Add domain'));
  await type('Domain', 'Gmail.com');
  await click(button('Allow domain'));
  expect(document.body.querySelector('[data-flow="allow-domain"]')?.textContent).toContain('@gmail.com is a public email provider');
  expect(rpc.addDomain).not.toHaveBeenCalled();
  rpc.addDomain.mockResolvedValue(refused('@crumb.example is reserved by another account'));
  await type('Domain', '@crumb.example');
  await click(button('Allow domain'));
  expect(rpc.addDomain).toHaveBeenCalledWith({ domain: 'crumb.example' });
  expect(document.body.querySelector('[data-flow="allow-domain"]')?.textContent).toContain('@crumb.example is reserved by another account');
});

it('names who adds a domain when none is allowed, and refuses a Member with their role', async () => {
  rpc.domains.mockResolvedValue(ok([]));
  await open('cleo', 'member', [ada, cleo], 'invites');
  expect(document.body.textContent).toContain('No domain is allowed yet, so no one can be invited. An Owner or Admin adds one here.');
  expect(document.body.querySelector('[aria-label="Allowed email domains"] [data-read-only], section[aria-label="Allowed email domains"] [data-read-only]')?.getAttribute('data-read-only'))
    .toBe('Your account role (Member) can\'t manage the team: Owners and Admins change the list');
  expect(button('Add domain')?.disabled).toBe(true);
});

it('shows a Member the people read only, with every change refused by their account role', async () => {
  await open('cleo', 'member', [ada, ben, cleo]);
  expect(document.body.querySelector('section[aria-label="People"] [data-read-only]')?.getAttribute('data-read-only'))
    .toBe('Your account role (Member) can\'t manage the team: only Owners and Admins change account roles and remove people');
  for (const name of ['Ada Vance', 'Ben Ortiz', 'Cleo Park']) {
    expect(refusal(`Account role for ${name}`)).toBe('Your account role (Member) can\'t manage the team');
    expect(refusal(`Remove ${name}`)).toBe('Your account role (Member) can\'t manage the team');
  }
  await act(() => root.unmount());
  root = createRoot(container);
  await open('cleo', 'member', [ada, ben, cleo], 'roles');
  expect(button('New role')?.disabled).toBe(true);
  expect(byLabel('Engineer: Create workspaces')?.closest('button')?.disabled).toBe(true);
  expect(byLabel('Delete QA')?.closest('button')?.disabled).toBe(true);
});

it('edits project roles: Lead is fixed, a default toggles, a new role starts from another, and a held role’s delete shows the refusal', async () => {
  await open('ada', 'owner', [ada, ben, cleo], 'roles');
  expect(byLabel('Lead: Create workspaces')?.closest('button')?.disabled).toBe(true);
  rpc.updateRole.mockResolvedValue(ok(roleView('engineer', 3)));
  await click(byLabel('Engineer: Delete workspaces'));
  expect(rpc.updateRole).toHaveBeenCalledWith(expect.objectContaining({ roleId: 'engineer', allowed: [...DEFAULT_PROJECT_ROLES.engineer.allowed, 'workspace.delete'] }));

  await click(button('New role'));
  await type('Name', 'Admin');
  await click(button('Create role'));
  expect(alert() ?? document.body.querySelector('[data-flow="new-role"]')?.textContent).toContain('Admin is already an account role');
  expect(rpc.createRole).not.toHaveBeenCalled();
  rpc.createRole.mockResolvedValue(ok({ ...qa, roleId: 'custom-support', name: 'Support', holders: 0 }));
  await type('Name', 'Support');
  await click(button('Create role'));
  expect(rpc.createRole).toHaveBeenCalledWith({ name: 'Support', description: 'Started from Contributor.', allowed: [...DEFAULT_PROJECT_ROLES.contributor.allowed] });
  await click(button('Done'));

  rpc.deleteRole.mockResolvedValue(refused('2 memberships hold QA: give them another project role first'));
  await click(byLabel('Delete QA'));
  await click(button('Delete role'));
  expect(rpc.deleteRole).toHaveBeenCalledWith({ roleId: 'custom-qa' });
  expect(alert()).toBe('2 memberships hold QA: give them another project role first');
});

// ── Invitations ──

async function settle() {
  for (let round = 0; round < 4; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
/** Settles until the link-signing button `label` is enabled. Signing runs `crypto.subtle.sign`, which Node finishes on
 * its thread pool rather than in a fixed number of timer ticks, so a loaded machine can take longer than one `settle`. */
async function settleUntilSigned(label: string) {
  await vi.waitFor(async () => {
    await settle();
    expect(button(label)?.disabled).toBe(false);
  });
}
const viewerOf = (principalId: string, accountRole: AccountRole): Viewer => ({ principalId, accountRole, owner: { principalId: 'ada', name: 'Ada Vance' } });
const invitation = (inviteId: string, email: string, accountRole: AccountRole, extra: Partial<TeamInvite> = {}): TeamInvite => ({
  inviteId, principalId: `p-${inviteId}`, email, accountRole, projects: [], status: 'pending', createdBy: 'ada', createdAt: stamp, expiresAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), ...extra,
});
/** The row of invitation `inviteId`: the nearest element around its title holding its buttons. */
function inviteRow(inviteId: string): HTMLElement | null {
  let node = document.body.querySelector(`[data-invite-row="${inviteId}"]`)?.parentElement ?? null;
  while (node && !node.querySelector('button')) node = node.parentElement;
  return node;
}
const rowButton = (inviteId: string, text: string) => [...inviteRow(inviteId)?.querySelectorAll('button') ?? []].find((entry) => entry.textContent?.trim() === text);

it('invites someone: refuses a public provider, signs a 7-day delegating link, sends it with the team.invite.create step-up and shows the link', async () => {
  session.viewer = viewerOf('ben', 'admin');
  rpc.people.mockResolvedValue(ok([ada, ben]));
  rpc.getPerson.mockResolvedValue(ok({ person: ben, projects: [{ projectId: 'crumb', project: 'Crumb', roleId: 'lead', role: 'Lead', joinedVia: 'direct' }] }));
  const link = 'https://example.gitspace.sh/#join=the-link';
  rpc.steppedCreateInvite.mockImplementation(async (input: { email: string }) => ok({ invite: invitation('inv-kim', input.email, 'member'), link }));
  window.history.replaceState(null, '', '/settings?page=people&tab=invites');
  await act(() => root.render(<><InvitePeopleAction devices={[view]} projects={projects} /><PeopleAndRoles viewerId="ben" role="admin" projects={projects} view={view} devices={[view]} onRevokeDevice={rpc.revokeDevice} /></>));
  await settle();
  expect(rpc.invites).toHaveBeenCalledTimes(1);

  await click(button('Invite people'));
  await settle();
  await type('Email address', 'kim@gmail.com');
  await click(button('Next'));
  expect(alert()).toBe('@gmail.com is a public email provider: allowing it would let anyone with a free address be invited. Invite their work address instead.');
  await type('Email address', 'Kim@studio.example.com');
  await click(button('Next'));
  const owner = document.body.querySelector<HTMLButtonElement>('[data-choice="owner"]');
  expect(owner?.disabled).toBe(true);
  expect(owner?.textContent).toContain('only Owners invite Owners');
  await click(button('Next'));
  // Ben leads Crumb, so Crumb is listed; Docs isn't his to add people to.
  expect(document.body.querySelector('[data-project-pick="docs"]')).toBeNull();
  expect(document.body.textContent).toContain('You don’t manage the members of Docs: their Leads add people there.');
  await click(byLabel('Project role in Crumb'));
  await click(option('Engineer'));
  await click(button('Next'));
  await settleUntilSigned('Create invite link with passkey');
  expect(rpc.requestStepUp).toHaveBeenCalledWith({ purpose: 'team.invite.create', targets: [expect.any(String)] });
  await click(button('Create invite link with passkey'));
  await settle();
  expect(rpc.stepUpRpcClient).toHaveBeenCalledWith('proof-1');
  expect(rpc.createInvite).not.toHaveBeenCalled();
  const sent = rpc.steppedCreateInvite.mock.calls[0]?.[0];
  expect(sent).toMatchObject({ email: 'kim@studio.example.com', accountRole: 'member', projects: [{ projectId: 'crumb', roleId: 'engineer' }] });
  const signed = decodeDeviceInviteToken(sent.invite);
  expect(signed?.invite.expiresAt).toBe((signed?.invite.issuedAt ?? 0) + TEAM_INVITE_TTL_MS);
  expect(signed?.invite).toMatchObject({ kind: 'browser', canDelegate: true, capabilities: [...BROWSER_GRANT_CAPABILITIES], scope: { kind: 'user' } });
  expect(signed?.issuer).toEqual({ kind: 'device', deviceId: device.deviceId });
  expect(rpc.requestStepUp.mock.calls[0]?.[0].targets).toEqual([signed?.invite.inviteId]);
  expect(document.body.querySelector('[data-flow-success]')?.textContent).toContain('send it to kim@studio.example.com yourself');
  expect(document.body.querySelector('[data-flow="invite"]')?.innerHTML).toContain(link);
  // The page reads its invitations again.
  expect(rpc.invites).toHaveBeenCalledTimes(2);
});

it('refuses an invitation while no email domain is allowed, naming who adds one', async () => {
  session.viewer = viewerOf('ada', 'owner');
  rpc.domains.mockResolvedValue(ok([]));
  rpc.getPerson.mockResolvedValue(ok({ person: ada, projects: [] }));
  await act(() => root.render(<InvitePeopleAction devices={[view]} projects={projects} />));
  await click(button('Invite people'));
  await settle();
  expect(document.body.textContent).toContain('No email domain is allowed yet: an Owner or Admin adds one under Invites first.');
  await type('Email address', 'kim@studio.example.com');
  await click(button('Next'));
  expect(alert()).toBe('Add an allowed email domain first: invitations go only to addresses at allowed domains');
  expect(document.body.querySelector('[data-flow="invite"]')?.getAttribute('data-flow-step')).toBe('0');
});

it('lists open invitations: resend signs a new 7-day link with a step-up and shows it, revoke ends one, and an Owner’s is an Owner’s to change', async () => {
  rpc.invites.mockResolvedValue(ok([
    invitation('inv-kim', 'kim@studio.example.com', 'member', { projects: [{ projectId: 'crumb', roleId: 'engineer' }] }),
    invitation('inv-olu', 'olu@studio.example.com', 'owner', { status: 'expired' }),
    invitation('inv-pat', 'pat@studio.example.com', 'member', { status: 'accepted' }),
  ]));
  await open('ben', 'admin', [ada, ben], 'invites');
  expect(document.body.querySelector('[data-invite-row="inv-pat"]')).toBeNull();
  expect(inviteRow('inv-kim')?.textContent).toContain('Engineer in Crumb');
  expect(rowButton('inv-olu', 'Resend')?.closest('[data-refused]')?.getAttribute('data-refused')).toBe('Your account role (Admin) can\'t change Owners');
  expect(rowButton('inv-olu', 'Revoke')?.disabled).toBe(true);

  const fresh = 'https://example.gitspace.sh/#join=fresh-link';
  rpc.steppedResendInvite.mockResolvedValue(ok({ invite: invitation('inv-kim', 'kim@studio.example.com', 'member'), link: fresh }));
  await click(rowButton('inv-kim', 'Resend'));
  await settleUntilSigned('Create new link with passkey');
  await click(button('Create new link with passkey'));
  await settle();
  const resent = rpc.steppedResendInvite.mock.calls[0]?.[0];
  expect(resent.inviteId).toBe('inv-kim');
  const signed = decodeDeviceInviteToken(resent.invite);
  expect(signed?.invite.expiresAt).toBe((signed?.invite.issuedAt ?? 0) + TEAM_INVITE_TTL_MS);
  expect(rpc.requestStepUp).toHaveBeenCalledWith({ purpose: 'team.invite.create', targets: [signed?.invite.inviteId] });
  expect(document.body.querySelector('[data-flow="invite-resend"]')?.innerHTML).toContain(fresh);
  await click(button('Done'));

  rpc.revokeInvite.mockResolvedValue(ok(invitation('inv-kim', 'kim@studio.example.com', 'member', { status: 'revoked' })));
  await click(rowButton('inv-kim', 'Revoke'));
  await click(button('Revoke invitation'));
  expect(rpc.revokeInvite).toHaveBeenCalledWith({ inviteId: 'inv-kim' });
  expect(document.body.querySelector('[data-flow-success]')?.textContent).toContain('kim@studio.example.com can’t join with it');
});

describe('signed-in browsers on People', () => {
  const browser = (deviceId: string, principalId: string, label: string, extra: Partial<DeviceView> = {}): DeviceView => ({ ...view, deviceId, principalId, label, current: false, ...extra });
  // `devices.list` gives an Owner or Admin everyone's: Ben's current one, Ada's, and Cleo's.
  const everyone = [{ ...view, principalId: 'ben' }, browser('d-ada', 'ada', 'Ada desk'), browser('d-cleo', 'cleo', 'Cleo phone', { scope: 'project:crumb' })];
  const row = (deviceId: string) => {
    let node = document.body.querySelector(`[data-signed-in-browser="${deviceId}"]`)?.parentElement ?? null;
    while (node && !node.textContent?.includes('enrolled')) node = node.parentElement;
    return node?.textContent ?? null;
  };
  const section = () => document.body.querySelector('section[aria-label="Signed-in browsers"]');

  it('shows an Owner every person’s signed-in browser with whose it is, its scope, enrollment and state', async () => {
    await open('ada', 'owner', [ada, ben, cleo], 'people', [view, browser('d-ben', 'ben', 'Ben laptop'), browser('d-cleo', 'cleo', 'Cleo phone', { scope: 'project:crumb', active: false })]);
    expect(section()?.textContent).toContain('Paired Chromes, which agents use, are under Browsers.');
    expect(row('d-ben')).toContain('Ben Ortiz');
    expect(row('d-ben')).toContain('Ben laptop');
    expect(row('d-ben')).toContain('Whole team · enrolled');
    expect(row('d-ben')).toContain('· active');
    expect(row('d-cleo')).toContain('Cleo Park');
    expect(row('d-cleo')).toContain('project:crumb · enrolled');
    expect(row('d-cleo')).toContain('· inactive');
    expect(row(view.deviceId)).toContain('Ada Vance');
    expect(row(view.deviceId)).toContain('This browser');
    expect(section()?.textContent).not.toContain('Whole account');
  });

  it('gives a Member no team list of signed-in browsers', async () => {
    await open('cleo', 'member', [ada, ben, cleo], 'people', [browser('d-cleo', 'cleo', 'Cleo phone')]);
    expect(document.body.querySelector('[data-person-row="cleo"]')).not.toBeNull();
    expect(section()).toBeNull();
    expect(document.body.textContent).not.toContain('Cleo phone');
  });

  it('revokes per role: an Admin is refused an Owner’s browser and their own current one, and revokes a Member’s', async () => {
    vi.stubGlobal('confirm', () => true);
    rpc.revokeDevice.mockResolvedValue(undefined);
    await open('ben', 'admin', [ada, ben, cleo], 'people', everyone);
    expect(refusal('Revoke Ada desk')).toBe(whyRevokeCredential({ actor: 'admin', target: 'owner', own: false }));
    expect(refusal('Revoke Ada desk')).not.toBeNull();
    expect(refusal('Revoke Browser')).toBe('This is the browser you’re using: sign out under You › Passkeys and devices');
    expect(refusal('Revoke Cleo phone')).toBeNull();
    await click(byLabel('Revoke Cleo phone'));
    expect(rpc.revokeDevice).toHaveBeenCalledWith('d-cleo');
    await act(() => root.unmount());
    root = createRoot(container);
    // An Owner revokes another Owner's.
    await open('ada', 'owner', [ada, ben, cleo, person('dana', 'Dana Hill', 'owner')], 'people', [view, browser('d-dana', 'dana', 'Dana desk')]);
    expect(refusal('Revoke Dana desk')).toBeNull();
  });

  it('shows the server’s refusal of a revoke', async () => {
    vi.stubGlobal('confirm', () => true);
    rpc.revokeDevice.mockRejectedValue(rpcErrors.operationFailed({ operation: 'revoke device', message: 'Device authority is unavailable' }));
    await open('ada', 'owner', [ada, ben, cleo], 'people', everyone);
    await click(byLabel('Revoke Cleo phone'));
    expect(alert()).toBe('Device authority is unavailable');
  });
});
