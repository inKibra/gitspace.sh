// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ListedAccountSecret, ListedProjectSecret, PersonalSecret, SecretAsk, SecretRuleView } from '@gitspace/protocol/rpc-contract';
import type { AccountRole } from '@gitspace/protocol/teams';
import { ProjectSecretsPage, type ProjectSecretsProps } from './ProjectSecretsPage.js';
import { Toasts } from './toasts.js';
import { PersonalSecretsPage, type PersonalSecretsApi } from './settings/my-secrets.js';

const passkey = vi.hoisted(() => ({ requestStepUp: vi.fn(), withPasskey: vi.fn() }));
vi.mock('./passkeys.js', () => ({ requestStepUp: passkey.requestStepUp }));
vi.mock('./rpc-client.js', () => ({ rpcClient: {}, stepUpRpcClient: vi.fn() }));
vi.mock('./device-session.js', () => ({ currentDevice: async () => null, deviceRejected: vi.fn() }));

const stamp = '2026-11-01T00:00:00.000Z';
const ROLES = [{ roleId: 'lead', name: 'Lead' }, { roleId: 'engineer', name: 'Engineer' }, { roleId: 'viewer', name: 'Viewer' }];
const legacy = (projectId: string): SecretRuleView => ({ stored: false, revision: 0, rule: { accountRoles: [], projectRoles: [{ projectId, roles: ['lead', 'engineer', 'viewer'] }], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false } });
const team: ListedAccountSecret = { name: 'SHARED', revision: 1, updatedAt: stamp, updatedBy: 'ada', grants: [{ projectId: 'crumb', projectSpaceEnabled: true, workspacesEnabled: true }], rule: legacy('crumb') };
const deployKey: ListedProjectSecret = { projectId: 'crumb', name: 'DEPLOY_KEY', revision: 1, updatedAt: stamp, updatedBy: 'ada', rule: legacy('crumb') };
const shellKey: ListedProjectSecret = { ...deployKey, name: 'SHELL_KEY', rule: { stored: true, revision: 2, rule: { accountRoles: [], projectRoles: [{ projectId: 'crumb', roles: ['lead'] }], whileHolding: true, delivery: { kind: 'shell', minutes: 15 }, shellForbidden: false } } };

const figma: SecretAsk = { projectId: 'crumb', name: 'FIGMA_TOKEN', description: 'Your Figma personal access token', updatedAt: stamp, updatedBy: 'ada', filled: 2,
  rule: { accountRoles: [], projectRoles: [{ projectId: 'crumb', roles: ['lead', 'engineer'] }], whileHolding: true, delivery: { kind: 'shell', minutes: 15 }, shellForbidden: false } };
const asks = { list: vi.fn<ProjectSecretsProps['asks']['list']>(), set: vi.fn<ProjectSecretsProps['asks']['set']>(), remove: vi.fn<ProjectSecretsProps['asks']['remove']>(), setRule: vi.fn<ProjectSecretsProps['asks']['setRule']>() };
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
  passkey.requestStepUp.mockReset();
  asks.list.mockReset().mockResolvedValue([figma]);
  asks.set.mockReset().mockImplementation(async (projectId, name, description) => ({ ...figma, projectId, name, description, filled: 0 }));
  asks.remove.mockReset().mockResolvedValue(undefined);
  asks.setRule.mockReset().mockImplementation(async (_projectId, _name, rule) => ({ ask: { ...figma, rule }, cleared: 0 }));
  passkey.withPasskey.mockReset();
  passkey.withPasskey.mockResolvedValue('proof-1');
  passkey.requestStepUp.mockImplementation(async (action: unknown) => ({ action, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000, withPasskey: passkey.withPasskey, withRecoveryKey: vi.fn() }));
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});

/** The Secrets page as `accountRole`, editing rules in Crumb when `lead`, with Crumb's secrets listed. */
async function open(accountRole: AccountRole, lead: boolean) {
  const setRule = vi.fn<ProjectSecretsProps['setRule']>(async (_target, change) => ({ stored: true, revision: 1, rule: change.kind === 'rule' ? change.rule : { ...shellKey.rule.rule, delivery: { kind: 'scripts' }, shellForbidden: true } }));
  const props: ProjectSecretsProps = {
    kicker: 'Crumb & Co',
    projects: [{ id: 'crumb', name: 'Crumb' }],
    access: { accountRole, editsRulesIn: (projectId) => lead && projectId === 'crumb' },
    listAccount: async () => [team], putAccount: vi.fn(), deleteAccount: vi.fn(), grant: vi.fn(), revoke: vi.fn(),
    list: async () => [deployKey, shellKey], put: vi.fn(), delete: vi.fn(),
    listValues: async () => ({ global: {}, project: {} }), putValue: vi.fn(), deleteValue: vi.fn(),
    listProjectRoles: async () => ROLES, setRule, asks,
  };
  await act(() => root.render(<Toasts><ProjectSecretsPage {...props} /></Toasts>));
  await act(async () => {});
  // Choose Crumb for its project secrets.
  const select = document.body.querySelector<HTMLElement>('[aria-label="Project for overrides"]');
  await act(() => select?.click());
  await click(button('Crumb'));
  await act(async () => {});
  return setRule;
}
function button(text: string, within: ParentNode = document.body): HTMLElement | null {
  return [...within.querySelectorAll<HTMLElement>('button, [role="option"]')].find((element) => element.textContent?.trim() === text) ?? null;
}
const byLabel = (label: string) => document.body.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const dialog = () => document.body.querySelector<HTMLElement>('[data-flow]');
async function click(element: HTMLElement | null | undefined) {
  if (!element) throw new Error('No such element');
  await act(() => element.click());
  await act(async () => {});
}

it('shows each secret’s rule line, today’s behaviour for one with none', async () => {
  await open('member', false);
  expect(document.body.querySelector('[data-rule="team:SHARED"]')?.textContent).toBe('As today: Leads, Engineers and Viewers in Crumb · whoever holds · only to approved scripts');
  expect(document.body.querySelector('[data-rule="project:SHELL_KEY"]')?.textContent).toBe('Leads in Crumb · only while holding · in a cleared shell for 15 min with a passkey');
  // An Engineer who is not an Admin edits no rule and forbids no shell.
  expect(byLabel('Edit rule for DEPLOY_KEY')).toBeNull();
  expect(button('Forbid shell')).toBeNull();
});

it('lets a project’s Lead narrow a rule through Who, delivery and review, confirmed with a passkey', async () => {
  const setRule = await open('member', true);
  // A team secret's rule is Owners' and Admins'.
  expect(byLabel('Edit rule for SHARED')).toBeNull();
  await click(byLabel('Edit rule for DEPLOY_KEY'));
  expect(dialog()?.getAttribute('data-flow')).toBe('edit-rule');
  for (const role of ['Engineer', 'Viewer']) await click(button(role, dialog() ?? document.body));
  await click(button('Next'));
  expect(dialog()?.textContent).toContain('Only Owners and Admins forbid or allow shell delivery.');
  await click(dialog()?.querySelector<HTMLElement>('[data-choice="shell"]'));
  await click(button('Next'));
  expect(dialog()?.textContent).toContain('Leads, Engineers and Viewers in CrumbLeads in Crumb');
  expect(dialog()?.textContent).toContain('GitSpace checks this rule each time it delivers DEPLOY_KEY to a lifecycle script, an MCP connection or a browser fill.');
  expect(passkey.requestStepUp).toHaveBeenCalledWith({ purpose: 'secret.rule.set', targets: ['project', 'crumb', 'DEPLOY_KEY'] });
  await click(button('Save rule with passkey'));
  expect(passkey.withPasskey).toHaveBeenCalledOnce();
  expect(setRule).toHaveBeenCalledWith({ scope: 'project', projectId: 'crumb', name: 'DEPLOY_KEY' }, {
    kind: 'rule', rule: { accountRoles: [], projectRoles: [{ projectId: 'crumb', roles: ['lead'] }], whileHolding: false, delivery: { kind: 'shell', minutes: 15 }, shellForbidden: false },
  }, 'proof-1');
  expect(dialog()?.getAttribute('data-flow-step')).toBe('done');
  expect(dialog()?.textContent).toContain('GitSpace checks it from the next time it delivers DEPLOY_KEY to a lifecycle script, an MCP connection or a browser fill.');
});

it('refuses a rule with no role, and one that changes nothing, before any passkey', async () => {
  const setRule = await open('member', true);
  await click(byLabel('Edit rule for DEPLOY_KEY'));
  for (const role of ['Lead', 'Engineer', 'Viewer']) await click(button(role, dialog() ?? document.body));
  await click(button('Next'));
  expect(dialog()?.textContent).toContain('Pick at least one role: with none, nobody could use DEPLOY_KEY.');
  await click(button('Lead', dialog() ?? document.body));
  await click(button('Engineer', dialog() ?? document.body));
  await click(button('Viewer', dialog() ?? document.body));
  await click(button('Next'));
  await click(button('Next'));
  await click(button('Save rule with passkey'));
  expect(dialog()?.textContent).toContain('Nothing changed: change the rule, or cancel.');
  expect(passkey.withPasskey).not.toHaveBeenCalled();
  expect(setRule).not.toHaveBeenCalled();
});

it('lets an Admin who isn’t the Lead forbid a project secret’s shell, moving it to approved scripts', async () => {
  const setRule = await open('admin', false);
  expect(byLabel('Edit rule for SHELL_KEY')).toBeNull();
  // A team secret's rule is theirs to edit.
  expect(byLabel('Edit rule for SHARED')).not.toBeNull();
  const row = document.body.querySelector('[data-rule="project:SHELL_KEY"]')?.closest('tr');
  await click(button('Forbid shell', row ?? document.body));
  expect(dialog()?.getAttribute('data-flow')).toBe('forbid-shell');
  expect(dialog()?.textContent).toContain('forbidding moves it to only approved scripts');
  await click(button('Forbid shell delivery with passkey'));
  expect(setRule).toHaveBeenCalledWith({ scope: 'project', projectId: 'crumb', name: 'SHELL_KEY' }, { kind: 'shellForbidden', forbidden: true }, 'proof-1');
  expect(passkey.requestStepUp).toHaveBeenCalledWith({ purpose: 'secret.rule.set', targets: ['project', 'crumb', 'SHELL_KEY'] });
});

it('lists what a project asks each holder for to everyone, and lets only its Lead add an ask', async () => {
  await open('member', false);
  const section = byLabel('Asked of each holder');
  expect(section?.textContent).toContain('FIGMA_TOKENYour Figma personal access tokenLeads and Engineers in Crumb · only while holding · in a cleared shell for 15 min with a passkey2 people');
  expect(byLabel('Edit the rule for FIGMA_TOKEN')).toBeNull();
  expect(button('Ask holders for a value')).toBeNull();
  expect(byLabel('Stop asking for FIGMA_TOKEN')).toBeNull();
  await act(() => root.unmount());
  root = createRoot(container);

  await open('member', true);
  await click(button('Ask holders for a value'));
  expect(dialog()?.getAttribute('data-flow')).toBe('secret-ask');
  const [name, description] = [...(dialog()?.querySelectorAll<HTMLInputElement>('input') ?? [])];
  await act(async () => {
    for (const [input, text] of [[name, 'SENTRY_AUTH_TOKEN'], [description, 'Your Sentry auth token']] as const) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await click(button('Save', dialog() ?? document.body));
  expect(asks.set).toHaveBeenCalledWith('crumb', 'SENTRY_AUTH_TOKEN', 'Your Sentry auth token');
  expect(dialog()).toBeNull();
});

it('lets a project’s Lead change an ask’s rule to browser autofill on a site, confirmed with a passkey naming the ask', async () => {
  await open('member', true);
  await click(byLabel('Edit the rule for FIGMA_TOKEN'));
  expect(dialog()?.getAttribute('data-flow')).toBe('edit-rule');
  expect(dialog()?.textContent).toContain('Asked of each holder in Crumb');
  await click(button('Next'));
  await click(dialog()?.querySelector<HTMLElement>('[data-choice="autofill"]'));
  const origins = dialog()?.querySelector<HTMLInputElement>('[data-autofill-origins] input');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(origins, 'www.figma.com');
    origins?.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(button('Next'));
  expect(passkey.requestStepUp).toHaveBeenCalledWith({ purpose: 'secret.rule.set', targets: ['ask', 'crumb', 'FIGMA_TOKEN'] });
  await click(button('Save rule with passkey'));
  const rule = { accountRoles: [], projectRoles: [{ projectId: 'crumb', roles: ['lead', 'engineer'] }], whileHolding: true, delivery: { kind: 'autofill', origins: ['www.figma.com'] }, shellForbidden: false };
  expect(asks.setRule).toHaveBeenCalledWith('crumb', 'FIGMA_TOKEN', rule, 'proof-1');
  expect(dialog()?.getAttribute('data-flow-step')).toBe('done');
  expect(document.body.querySelector('[data-ask-rule="FIGMA_TOKEN"]')).not.toBeNull();
});

it('opens Owners and Admins on the team’s secrets and a Member on their own values (the page that was My secrets), or on the side the address names', async () => {
  const mine: PersonalSecret = { projectId: 'crumb', name: 'FIGMA_TOKEN', description: 'Your Figma personal access token', value: null, bound: figma.rule, narrowed: null };
  const ownApi: PersonalSecretsApi = { list: vi.fn(async () => [mine]), set: vi.fn(), remove: vi.fn(), setRule: vi.fn(), projectRoles: async () => ROLES };
  const render = async (accountRole: AccountRole, address: string) => {
    window.history.replaceState(null, '', address);
    await act(() => root.unmount());
    root = createRoot(container);
    await act(() => root.render(<Toasts><ProjectSecretsPage kicker="Crumb & Co" own={<PersonalSecretsPage api={ownApi} projects={[{ id: 'crumb', name: 'Crumb' }]} />}
      projects={[{ id: 'crumb', name: 'Crumb' }]} access={{ accountRole, editsRulesIn: () => false }}
      listAccount={async () => [team]} putAccount={vi.fn()} deleteAccount={vi.fn()} grant={vi.fn()} revoke={vi.fn()} list={async () => []} put={vi.fn()} delete={vi.fn()}
      listValues={async () => ({ global: {}, project: {} })} putValue={vi.fn()} deleteValue={vi.fn()} listProjectRoles={async () => ROLES} setRule={vi.fn()} asks={asks} /></Toasts>));
    await act(async () => {});
  };
  const owner = () => document.body.querySelector('[data-secrets-owner]')?.getAttribute('data-secrets-owner');
  for (const role of ['owner', 'admin', 'member'] as const) {
    await render(role, '/settings?page=secrets');
    expect(document.body.textContent).toContain('Crumb & Co');
    if (role === 'member') {
      expect(owner()).toBe('Yours');
      // My secrets' sections: what projects ask of you, and your values.
      expect(document.body.textContent).toContain('Waiting on you');
      expect(document.body.textContent).toContain('FIGMA_TOKEN');
      expect(document.body.querySelector('[aria-label="Account secrets"]')).toBeNull();
    } else {
      expect(owner()).toBe('Team');
      expect(document.body.querySelector('[aria-label="Account secrets"]')?.textContent).toContain('SHARED');
      expect(document.body.textContent).not.toContain('Waiting on you');
    }
  }
  await render('owner', '/settings?page=secrets&whose=yours');
  expect(owner()).toBe('Yours');
  await click([...document.body.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.includes('Team')));
  expect(owner()).toBe('Team');
  expect(new URL(window.location.href).searchParams.get('whose')).toBe('team');
});

it('has no Team | Yours in a project’s settings, which pass no own values', async () => {
  window.history.replaceState(null, '', '/settings?project=crumb&page=secrets');
  await open('member', false);
  expect(document.body.querySelector('[data-secrets-owner]')).toBeNull();
  expect(document.body.querySelector('[aria-label="Account secrets"]')).not.toBeNull();
});
