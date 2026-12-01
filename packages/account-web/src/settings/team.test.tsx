// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { rpcErrors, type AllowedDomain, type PersonView, type ProjectRoleView } from '@gitspace/protocol/rpc-contract';
import { DEFAULT_PROJECT_ROLES, type AccountRole } from '@gitspace/protocol/teams';
import { PeopleAndRoles } from './team.js';

const rpc = vi.hoisted(() => ({
  people: vi.fn(), domains: vi.fn(), roles: vi.fn(), setAccountRole: vi.fn(), remove: vi.fn(), addDomain: vi.fn(), removeDomain: vi.fn(),
  createRole: vi.fn(), updateRole: vi.fn(), deleteRole: vi.fn(), steppedSetAccountRole: vi.fn(), steppedRemove: vi.fn(), stepUpRpcClient: vi.fn(),
  requestStepUp: vi.fn(), withPasskey: vi.fn(),
}));
vi.mock('../rpc-client.js', () => ({
  rpcClient: {
    people: { list: rpc.people, setAccountRole: rpc.setAccountRole, remove: rpc.remove },
    team: { domains: { list: rpc.domains, add: rpc.addDomain, remove: rpc.removeDomain } },
    projectRoles: { list: rpc.roles, create: rpc.createRole, update: rpc.updateRole, delete: rpc.deleteRole },
  },
  stepUpRpcClient: rpc.stepUpRpcClient,
}));
vi.mock('../passkeys.js', () => ({ requestStepUp: rpc.requestStepUp }));
vi.mock('../SynchronizationProvider.js', () => ({ useViewer: () => null }));

const stamp = '2026-11-01T00:00:00.000Z';
const person = (principalId: string, displayName: string, accountRole: AccountRole, extra: Partial<PersonView> = {}): PersonView => ({
  principalId, displayName, email: `${principalId}@studio.example.com`, accountRole, status: 'active', createdAt: stamp, passkeys: 1, lastPasskeyUse: null, ...extra,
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
  rpc.stepUpRpcClient.mockReturnValue({ people: { setAccountRole: rpc.steppedSetAccountRole, remove: rpc.steppedRemove } });
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});

async function open(viewerId: string, role: AccountRole, people: readonly PersonView[], tab = 'people') {
  window.history.replaceState(null, '', `/settings?page=people&tab=${tab}`);
  rpc.people.mockResolvedValue(ok(people));
  await act(() => root.render(<PeopleAndRoles viewerId={viewerId} role={role} />));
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
