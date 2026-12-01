// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PersonView, ProjectRoleView } from '@gitspace/protocol/rpc-contract';
import { DEFAULT_PROJECT_ROLES, type AccountRole } from '@gitspace/protocol/teams';
import { sliceCeiling } from '@gitspace/protocol/mcp-slice';
import type { McpConnectionView } from '@gitspace/protocol/mcp-access';
import { BotsSection } from './bots.js';

const rpc = vi.hoisted(() => ({ roles: vi.fn(), getPerson: vi.fn(), create: vi.fn(), steppedCreate: vi.fn(), stepUpRpcClient: vi.fn(), requestStepUp: vi.fn(), withPasskey: vi.fn(), mcpAccess: vi.fn() }));
vi.mock('../rpc-client.js', () => ({
  rpcClient: { projectRoles: { list: rpc.roles }, people: { get: rpc.getPerson }, bots: { create: rpc.create } },
  stepUpRpcClient: rpc.stepUpRpcClient,
}));
vi.mock('../passkeys.js', () => ({ requestStepUp: rpc.requestStepUp }));
vi.mock('../mcp-access.js', () => ({ requestMcpAccess: rpc.mcpAccess }));

const stamp = '2026-11-01T00:00:00.000Z';
const person = (principalId: string, displayName: string, accountRole: AccountRole, extra: Partial<PersonView> = {}): PersonView => ({
  principalId, kind: 'person', displayName, email: `${principalId}@crumbco.example`, accountRole, status: 'active', createdAt: stamp, passkeys: 1, lastPasskeyUse: null, bot: null, ...extra,
});
const theo = person('theo', 'Theo Park', 'admin');
const maya = person('maya', 'Maya Chen', 'owner');
const rina = person('rina', 'Rina Ortiz', 'member');
const releaseBot: PersonView = { ...person('b-release', 'Release bot', 'member'), kind: 'bot', email: null, passkeys: 0, bot: { handle: 'release-bot', description: 'Cuts releases', sponsor: { principalId: 'theo', name: 'Theo Park' }, blocked: null } };
const roleView = (id: keyof typeof DEFAULT_PROJECT_ROLES): ProjectRoleView => {
  const role = DEFAULT_PROJECT_ROLES[id];
  return { roleId: role.id, name: role.name, description: role.description, fixed: role.fixed, custom: false, allowed: [...role.allowed], holders: 0 };
};
const projects = [{ id: 'crumb', name: 'Crumb' }, { id: 'ledger', name: 'Ledger' }];
const ok = <T,>(value: T) => ({ status: 'ok', value });

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  for (const mock of Object.values(rpc)) mock.mockReset();
  rpc.roles.mockResolvedValue(ok([roleView('lead'), roleView('engineer'), roleView('contributor')]));
  // Theo is an Engineer in Crumb and in no other project.
  rpc.getPerson.mockResolvedValue(ok({ person: theo, projects: [{ projectId: 'crumb', project: 'Crumb', roleId: 'engineer', role: 'Engineer', joinedVia: 'direct' }] }));
  rpc.withPasskey.mockResolvedValue('proof-1');
  rpc.requestStepUp.mockImplementation(async (action: unknown) => ({ action, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000, withPasskey: rpc.withPasskey, withRecoveryKey: vi.fn() }));
  rpc.stepUpRpcClient.mockReturnValue({ bots: { create: rpc.steppedCreate } });
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function settle() {
  for (let round = 0; round < 4; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
const button = (text: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].findLast((entry) => entry.textContent?.trim() === text);
const option = (text: string) => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].findLast((entry) => entry.textContent === text);
async function click(element: HTMLElement | null | undefined) {
  if (!element) throw new Error('No such element');
  await act(() => element.click());
  await settle();
}
async function type(label: string, value: string) {
  const input = [...document.body.querySelectorAll('label')].find((candidate) => candidate.lastElementChild?.textContent === label)?.parentElement?.querySelector('input');
  if (!(input instanceof HTMLInputElement)) throw new Error(`Missing input ${label}`);
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const alert = () => document.body.querySelector('[data-flow-error]')?.textContent ?? null;

it('lists each bot with its handle, sponsor and purpose, and refuses Create bot to a Member', async () => {
  await act(() => root.render(<BotsSection people={[maya, theo, rina, releaseBot]} viewerId="rina" role="member" projects={projects} onChanged={() => {}} />));
  expect(document.body.querySelector('[data-bot-row="b-release"]')?.textContent).toBe('Release botBotrelease-bot');
  expect(document.body.textContent).toContain('Sponsored by Theo Park · Cuts releases');
  expect(document.body.querySelector('[data-person-row]')).toBeNull();
  expect(button('Create bot')?.closest('[data-refused]')?.getAttribute('data-refused')).toBe('Your account role (Member) can\'t manage bots');
});

it('creates a bot: suggests its handle, takes only an Owner or Admin as sponsor, offers roles within the creator’s own, and confirms with a passkey naming handle and sponsor', async () => {
  const onChanged = vi.fn();
  rpc.steppedCreate.mockImplementation(async (input: { handle: string }) => ok({ ...releaseBot, principalId: 'b-deps', displayName: 'Deps', bot: { handle: input.handle, description: '', sponsor: { principalId: 'maya', name: 'Maya Chen' }, blocked: null } }));
  await act(() => root.render(<BotsSection people={[maya, theo, rina, releaseBot]} viewerId="theo" role="admin" projects={projects} onChanged={onChanged} />));
  await click(button('Create bot'));
  await type('Name', 'Release');
  await click(button('Next'));
  expect(alert()).toBe('release-bot is taken: pick another');
  await type('Name', 'Deps');
  await click(button('Next'));
  // Rina is a Member: she can't sponsor. Theo (the viewer) is picked; Maya is chosen instead.
  const rinaCard = document.body.querySelector<HTMLButtonElement>('[data-choice="rina"]');
  expect(rinaCard?.disabled).toBe(true);
  expect(rinaCard?.textContent).toContain('A bot’s sponsor must be an Admin or Owner: Rina Ortiz is a Member');
  expect(document.body.querySelector('[data-choice="b-release"]')).toBeNull();
  await click(document.body.querySelector<HTMLButtonElement>('[data-choice="maya"]'));
  await click(button('Next'));
  // Theo is in Crumb only, as an Engineer: Lead is above his own role.
  expect(document.body.querySelector('[data-project-pick="ledger"]')).toBeNull();
  await click(document.body.querySelector<HTMLElement>('[aria-label="Project role in Crumb"]'));
  expect(option('Lead')?.hasAttribute('data-disabled')).toBe(true);
  await click(option('Engineer'));
  await click(button('Next'));
  expect(document.body.textContent).toContain('Sponsor: Maya Chen');
  expect(document.body.textContent).toContain('Projects: Engineer in Crumb');
  expect(rpc.requestStepUp).toHaveBeenCalledWith({ purpose: 'bot.create', targets: ['deps-bot', 'maya'] });
  await click(button('Create bot with passkey'));
  expect(rpc.stepUpRpcClient).toHaveBeenCalledWith('proof-1');
  expect(rpc.steppedCreate).toHaveBeenCalledWith({ name: 'Deps', handle: 'deps-bot', description: '', sponsorId: 'maya', projects: [{ projectId: 'crumb', roleId: 'engineer' }] });
  expect(rpc.create).not.toHaveBeenCalled();
  expect(document.body.querySelector('[data-flow-success]')?.textContent).toContain('Deps (deps-bot) is on the team');
  expect(onChanged).toHaveBeenCalledOnce();
});

const signIn = (connectionId: string, label: string, kind: McpConnectionView['kind'], extra: Partial<McpConnectionView> = {}): McpConnectionView => ({
  connectionId, label, kind, clientId: kind === 'client-secret' ? `gsc_${connectionId}` : null, active: true, deviceId: `d-${connectionId}`, scope: { kind: 'project', projectId: 'crumb' },
  capabilities: ['rpc.read'], expiresAt: Date.parse('2027-01-01T00:00:00Z'), createdAt: stamp, updatedAt: stamp, oauth: null, ...extra,
});
const botCeiling = sliceCeiling({ accountRole: 'member', holder: 'Release bot', memberships: [{ projectId: 'crumb', projectName: 'Crumb', role: DEFAULT_PROJECT_ROLES.engineer }] });
const status = (connections: McpConnectionView[], extra: { token?: string; connectionId?: string } = {}) => ({ revision: 4, endpoint: 'https://crumbco.gitspace.sh/mcp', connections, ceiling: botCeiling, ...extra });
it('refuses a Member the bot’s sign-ins', async () => {
  await act(() => root.render(<BotsSection people={[maya, theo, rina, releaseBot]} viewerId="rina" role="member" projects={projects} onChanged={() => {}} />));
  expect(document.body.querySelector('[data-bot-signins="b-release"]')?.closest('[data-refused]')?.getAttribute('data-refused')).toBe('Your account role (Member) can\'t manage bots');
});

it('lists a bot’s sign-ins and makes a client secret within its roles with a passkey naming the bot, showing the id and secret once', async () => {
  const connected = signIn('app', 'Claude Code', 'oauth', { oauth: { client: { clientId: 'gsdc_1', name: 'Claude Code', logoUri: null, clientUri: null, host: null, registration: 'dynamic' }, redirectHost: 'localhost:4321' } });
  rpc.mcpAccess.mockResolvedValueOnce(status([connected]));
  await act(() => root.render(<BotsSection people={[maya, theo, rina, releaseBot]} viewerId="theo" role="admin" projects={projects} onChanged={() => {}} />));
  await click(document.body.querySelector<HTMLButtonElement>('[data-bot-signins="b-release"]'));
  expect(rpc.mcpAccess).toHaveBeenCalledWith({ operation: 'status', bot: 'b-release' });
  expect(document.body.querySelector('[data-bot-signin="app"]')?.textContent).toBe('Claude CodeConnected app');
  expect(document.body.textContent).toContain('Connected from localhost:4321 · Crumb');
  expect(document.body.textContent).toContain('pick Release bot under “Connect as” on GitSpace’s consent page');

  await click(button('New client secret'));
  expect(document.body.querySelector<HTMLInputElement>('input[placeholder="release-ci"]')?.value).toBe('release-bot-ci');
  await click(button('Next'));
  // Only Crumb, where Release bot is an Engineer; never the whole account.
  expect(document.body.textContent).toContain('Release bot’s account role (Member) can\'t grant the whole account: pick projects. Only projects Release bot is in; in each, the client acts with its project role there.');
  await click(button('Next'));
  expect(rpc.requestStepUp).toHaveBeenLastCalledWith({ purpose: 'bot.client-secret', targets: ['b-release', expect.any(String)] });
  rpc.mcpAccess.mockResolvedValueOnce(status([connected, signIn('ci', 'release-bot-ci', 'client-secret')], { token: 'gscs_shown-once', connectionId: 'ci' }));
  await click(button('Create with passkey'));
  expect(rpc.mcpAccess).toHaveBeenLastCalledWith({ operation: 'create', bot: 'b-release', expectedRevision: 4, draft: {
    label: 'release-bot-ci', scope: { kind: 'project', projectId: 'crumb' }, capabilities: ['rpc.read'], ttlMs: 30 * 86_400_000, inviteId: expect.any(String), stepUp: 'proof-1',
  } });
  const shown = document.body.querySelector('[data-flow="client-secret"]')?.textContent ?? '';
  for (const value of ['Client id', 'gsc_ci', 'Client secret', 'gscs_shown-once', 'https://crumbco.gitspace.sh/oauth/token']) expect(shown).toContain(value);
});

it('rotates a client secret with a passkey naming the bot and the secret, and revokes a sign-in without one', async () => {
  const secret = signIn('ci', 'release-bot-ci', 'client-secret');
  rpc.mcpAccess.mockResolvedValueOnce(status([secret]));
  await act(() => root.render(<BotsSection people={[maya, theo, rina, releaseBot]} viewerId="theo" role="admin" projects={projects} onChanged={() => {}} />));
  await click(document.body.querySelector<HTMLButtonElement>('[data-bot-signins="b-release"]'));
  await click(button('Rotate secret'));
  expect(rpc.requestStepUp).toHaveBeenLastCalledWith({ purpose: 'bot.client-secret', targets: ['b-release', 'ci'] });
  rpc.mcpAccess.mockResolvedValueOnce(status([secret], { token: 'gscs_new', connectionId: 'ci' }));
  await click(button('Rotate with passkey'));
  expect(rpc.mcpAccess).toHaveBeenLastCalledWith({ operation: 'rotate', bot: 'b-release', expectedRevision: 4, connectionId: 'ci', stepUp: 'proof-1' });
  expect(document.body.querySelector('[data-flow="rotate-secret"]')?.textContent).toContain('gscs_new');
  await click(button('Done'));
  const asked = rpc.requestStepUp.mock.calls.length;
  await click(button('Revoke'));
  rpc.mcpAccess.mockResolvedValueOnce(status([]));
  await click(button('Revoke'));
  expect(rpc.mcpAccess).toHaveBeenLastCalledWith({ operation: 'disable', bot: 'b-release', expectedRevision: 4, connectionId: 'ci' });
  expect(rpc.requestStepUp.mock.calls.length).toBe(asked);
  expect(document.body.textContent).toContain('No sign-ins yet');
});
