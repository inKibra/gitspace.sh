// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UserSettings } from '@gitspace/protocol';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import { DEFAULT_PROJECT_ROLES } from '@gitspace/protocol/teams';
import { sliceCeiling } from '@gitspace/protocol/mcp-slice';
import type { McpConnectionView } from '@gitspace/protocol/mcp-access';
import { InferenceContext } from '../InferenceContext.js';
import type { SettingsMachineView } from './props.js';
import { BotSettingsPage, botPageOf } from './bot-settings.js';
import { inferenceServer, readOnlyInference } from './inference-fixture.js';

const rpc = vi.hoisted(() => ({
  botRpcClient: vi.fn(), getPerson: vi.fn(), updateBot: vi.fn(), requestStepUp: vi.fn(), withPasskey: vi.fn(), mcpAccess: vi.fn(),
  settingsGet: vi.fn(), settingsUpdate: vi.fn(), providersList: vi.fn(), providersUsage: vi.fn(), apiKeySet: vi.fn(), loginStart: vi.fn(), githubGet: vi.fn(), tokenSet: vi.fn(),
  agentGet: vi.fn(), agentSet: vi.fn(), inferenceModels: vi.fn(), teamProviders: vi.fn(),
}));
vi.mock('../rpc-client.js', () => ({
  rpcClient: { people: { get: rpc.getPerson }, bots: { update: rpc.updateBot }, inference: { models: rpc.inferenceModels }, providers: { list: rpc.teamProviders } },
  botRpcClient: rpc.botRpcClient,
}));
vi.mock('../passkeys.js', () => ({ requestStepUp: rpc.requestStepUp }));
vi.mock('../mcp-access.js', () => ({ requestMcpAccess: rpc.mcpAccess }));

const stamp = '2026-11-01T00:00:00.000Z';
const releaseBot: PersonView = {
  principalId: 'b-release', kind: 'bot', displayName: 'Release bot', email: null, accountRole: 'member', status: 'active', createdAt: stamp, passkeys: 0, lastPasskeyUse: null,
  bot: { handle: 'release-bot', description: 'Cuts releases', sponsor: { principalId: 'theo', name: 'Theo Park' }, blocked: null },
};
const projects = [{ id: 'crumb', name: 'Crumb' }, { id: 'ledger', name: 'Ledger' }];
const ok = <T,>(value: T) => ({ status: 'ok', value });
const settings: UserSettings = {
  version: 1, revision: 2, onboardingComplete: false, profile: { displayName: 'Release bot', handle: null },
  git: { authorName: 'Release bot', authorEmail: 'release-bot@bots.crumbco.gitspace.sh' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: stamp, updatedBy: 'theo',
};

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  for (const mock of Object.values(rpc)) mock.mockReset();
  rpc.botRpcClient.mockReturnValue({
    settings: { get: rpc.settingsGet, update: rpc.settingsUpdate, agent: { get: rpc.agentGet, set: rpc.agentSet } },
    personal: { providers: { list: rpc.providersList, usage: rpc.providersUsage, apiKey: { set: rpc.apiKeySet }, login: { start: rpc.loginStart } } },
    github: { person: { get: rpc.githubGet, token: { set: rpc.tokenSet } } },
  });
  rpc.getPerson.mockResolvedValue(ok({ person: releaseBot, projects: [{ projectId: 'crumb', project: 'Crumb', roleId: 'engineer', role: 'Engineer', joinedVia: 'direct' }] }));
  rpc.withPasskey.mockResolvedValue('proof-1');
  rpc.requestStepUp.mockImplementation(async (action: unknown) => ({ action, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000, withPasskey: rpc.withPasskey, withRecoveryKey: vi.fn() }));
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
const computer = (id: string, label: string, owner?: string): SettingsMachineView => ({ id, label, state: 'online', kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null, ...(owner === undefined ? {} : { owner }) });
async function open(page: 'profile' | 'my-machines' | 'agent' | 'my-inference' | 'passkeys', onChanged = () => {}) {
  await act(() => root.render(<BotSettingsPage bot={releaseBot} page={page} projects={projects} machines={[computer('m-1', 'Studio Mac'), computer('m-2', 'Release runner', 'b-release'), computer('m-3', 'Theo’s laptop', 'theo')]} onChanged={onChanged} />));
  await settle();
}

it('opens a bot’s own page for an address from before the You pages, which named the team page', () => {
  expect(botPageOf('inference')).toBe('my-inference');
  expect(botPageOf('secrets')).toBe('my-secrets');
  expect(botPageOf('approved-scripts')).toBe('my-scripts');
  expect(botPageOf('my-secrets')).toBe('my-secrets');
  expect(botPageOf('machines')).toBe('my-machines');
  // A page a bot lacks opens its Profile; MCP clients are part of its Sign-ins.
  expect(botPageOf('github')).toBe('profile');
  expect(botPageOf('mcp')).toBe('passkeys');
});

it('shows and saves the bot’s own agent preferences, as the bot', async () => {
  rpc.agentGet.mockResolvedValue(ok({ text: 'Write release notes in the past tense.', revision: 2, updatedAt: stamp, updatedBy: 'theo' }));
  rpc.agentSet.mockImplementation(async ({ expectedRevision, text }: { expectedRevision: number; text: string }) => ok({ text, revision: expectedRevision + 1, updatedAt: stamp, updatedBy: 'theo' }));
  await open('agent');
  expect(document.body.querySelector('h1')?.textContent).toBe('Agent preferences');
  expect(document.body.textContent).toContain('Settings for Release bot');
  const area = document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Agent preferences"]');
  expect(area?.value).toBe('Write release notes in the past tense.');
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(area, 'Tag releases as vX.Y.Z.');
    area?.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(button('Save changes'));
  expect(rpc.botRpcClient).toHaveBeenCalledWith('b-release');
  expect(rpc.agentSet).toHaveBeenCalledWith({ expectedRevision: 2, text: 'Tag releases as vX.Y.Z.' });
  expect(document.body.querySelector('[data-change-line]')?.textContent).toContain('Release bot’s agents read this from its next message.');
});

it('shows the bot’s profile under its own header, and renames it as the viewer', async () => {
  const onChanged = vi.fn();
  rpc.settingsGet.mockResolvedValue(ok(settings));
  rpc.githubGet.mockResolvedValue(ok({ tokens: [], login: null, source: null, appName: null }));
  await open('profile', onChanged);
  expect(document.body.querySelector('h1')?.textContent).toBe('Profile');
  expect(document.body.textContent).toContain('Settings for Release bot');
  for (const fact of ['release-bot', 'Theo Park', 'Crumb', 'Engineer']) expect(document.body.textContent).toContain(fact);
  rpc.updateBot.mockResolvedValue(ok({ ...releaseBot, displayName: 'Ship bot' }));
  await type('Name', 'Ship bot');
  await click(button('Save changes'));
  expect(rpc.updateBot).toHaveBeenCalledWith({ principalId: 'b-release', name: 'Ship bot', description: 'Cuts releases' });
  // Only what changed is saved.
  expect(rpc.settingsUpdate).not.toHaveBeenCalled();
  expect(onChanged).toHaveBeenCalledOnce();
  expect(rpc.botRpcClient).toHaveBeenCalledWith('b-release');
});

it('offers the bot API keys only, saved through its own client', async () => {
  const server = inferenceServer(), { team, models } = server.client.inference, own = server.client.personal.providers;
  rpc.inferenceModels.mockImplementation(models);
  rpc.teamProviders.mockImplementation(server.client.providers.list);
  rpc.providersList.mockImplementation(own.list);
  rpc.providersUsage.mockImplementation(own.usage);
  rpc.apiKeySet.mockImplementation(own.apiKey.set);
  rpc.getPerson.mockResolvedValue(ok({ person: releaseBot, projects: [{ projectId: 'storefront', project: 'Storefront', roleId: 'engineer', role: 'Engineer', joinedVia: 'direct' }] }));
  const inference = readOnlyInference((await team()).value);
  await act(() => root.render(<InferenceContext.Provider value={inference}><BotSettingsPage bot={releaseBot} page="my-inference" projects={projects} machines={[]} onChanged={() => {}} /></InferenceContext.Provider>));
  await settle();
  expect(document.body.querySelector('h1')?.textContent).toBe('Inference');
  expect(document.body.textContent).toContain('A bot can’t sign in to a subscription.');
  // Its project lists a ChatGPT subscription too, which a bot has no way in to.
  expect(document.body.textContent).toContain('OpenAI API');
  expect(document.body.textContent).not.toContain('ChatGPT subscription');
  await click(document.body.querySelector<HTMLElement>('button[aria-label="Connect its own OpenAI API…"]'));
  const key = document.body.querySelector<HTMLInputElement>('[data-flow] input');
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(key, 'made-up-key');
    key?.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(button('Connect'));
  expect(rpc.apiKeySet).toHaveBeenCalledWith({ providerId: 'openai', key: 'made-up-key' });
  expect(document.body.textContent).toContain('Its OpenAI API key is connected.');
  expect(rpc.loginStart).not.toHaveBeenCalled();
});

it('edits the bot’s commit author and sets its fine-grained token, both through its own client', async () => {
  rpc.settingsGet.mockResolvedValue(ok(settings));
  rpc.githubGet.mockResolvedValue(ok({ tokens: [], login: null, source: null, appName: 'Crumb GitSpace' }));
  await open('profile');
  rpc.settingsUpdate.mockImplementation(async (input: { git: UserSettings['git'] }) => ok({ ...settings, revision: 3, git: input.git }));
  await type('Author email', 'releases@crumbco.example');
  await click(button('Save changes'));
  expect(rpc.settingsUpdate).toHaveBeenCalledWith({ expectedRevision: 2, onboardingComplete: false, profile: settings.profile, git: { authorName: 'Release bot', authorEmail: 'releases@crumbco.example' }, defaults: settings.defaults });
  const token = ['github', 'pat', 'release'].join('_');
  rpc.tokenSet.mockResolvedValue(ok({ tokens: [{ kind: 'fine-grained', login: 'release-machine', expiresAt: null, connectedAt: stamp }], login: 'release-machine', source: 'person', appName: 'Crumb GitSpace' }));
  await type('Fine-grained token', token);
  await click(button('Connect token'));
  expect(rpc.tokenSet).toHaveBeenCalledWith({ token });
  expect(document.body.textContent).toContain('@release-machine · connected');
  // Signing in to GitHub as a human, and its login, are not a bot's.
  expect(button('Sign in with GitHub')).toBeUndefined();
});

it('starts the bot’s new work on a machine it may use, as the bot, and puts it back on Undo', async () => {
  let kept = settings;
  rpc.settingsGet.mockResolvedValue(ok(settings));
  rpc.settingsUpdate.mockImplementation(async (input: { expectedRevision: number; defaults: UserSettings['defaults'] }) => {
    expect(input.expectedRevision).toBe(kept.revision);
    kept = { ...kept, revision: kept.revision + 1, defaults: input.defaults };
    return ok(kept);
  });
  await open('my-machines');
  expect(document.body.textContent).toContain('Release runner');
  // Another person's own computer runs only their work.
  expect(document.body.textContent).not.toContain('Theo’s laptop');
  await click(document.body.querySelector<HTMLElement>('[role="switch"]'));
  expect(kept.defaults.machineId).toBe('m-2');
  await click(button('Undo'));
  expect(kept.defaults.machineId).toBeNull();
});

const signIn = (connectionId: string, label: string, kind: McpConnectionView['kind'], extra: Partial<McpConnectionView> = {}): McpConnectionView => ({
  connectionId, label, kind, clientId: kind === 'client-secret' ? `gsc_${connectionId}` : null, active: true, deviceId: `d-${connectionId}`, scope: { kind: 'project', projectId: 'crumb' },
  capabilities: ['rpc.read'], expiresAt: Date.parse('2027-01-01T00:00:00Z'), createdAt: stamp, updatedAt: stamp, oauth: null, way: null, ...extra,
});
const botCeiling = sliceCeiling({ accountRole: 'member', holder: 'Release bot', memberships: [{ projectId: 'crumb', projectName: 'Crumb', role: DEFAULT_PROJECT_ROLES.engineer }] });
const status = (connections: McpConnectionView[], extra: { token?: string; connectionId?: string } = {}) => ({ revision: 4, endpoint: 'https://crumbco.gitspace.sh/mcp', connections, ceiling: botCeiling, ...extra });

it('lists a bot’s sign-ins on its Sign-ins page and makes a client secret within its roles with a passkey naming the bot, showing the id and secret once', async () => {
  const connected = signIn('app', 'Claude Code', 'oauth', { oauth: { client: { clientId: 'gsdc_1', name: 'Claude Code', logoUri: null, clientUri: null, host: null, registration: 'dynamic' }, redirectHost: 'localhost:4321' } });
  rpc.mcpAccess.mockResolvedValueOnce(status([connected]));
  await open('passkeys');
  expect(document.body.querySelector('h1')?.textContent).toBe('Sign-ins');
  expect(rpc.mcpAccess).toHaveBeenCalledWith({ operation: 'status', bot: 'b-release' });
  expect(document.body.querySelector('[data-bot-signin="app"]')?.textContent).toBe('Claude CodeConnected app');
  expect(document.body.textContent).toContain('Connected from localhost:4321 · Crumb');
  expect(document.body.textContent).toContain('pick Release bot under “Connect as” on GitSpace’s consent page');

  await click(button('New client secret'));
  expect(document.body.querySelector<HTMLInputElement>('input[placeholder="release-ci"]')?.value).toBe('release-bot-ci');
  await click(button('Next'));
  // Only Crumb, where Release bot is an Engineer; never the whole account.
  expect(document.body.textContent).toContain('Release bot’s team role (Member) can\'t grant the whole team: pick projects. Only projects Release bot is in. In each, it can do what its role there can, never more.');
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
  await open('passkeys');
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

it('edits a bot’s sign-in with the way it works, and offers no plugins, which are a person’s', async () => {
  const connected = signIn('app', 'Claude Code', 'oauth', { capabilities: ['rpc.read', 'rpc.write', 'session.prompt'], way: { kind: 'agent', plugins: false } });
  rpc.mcpAccess.mockResolvedValueOnce(status([connected]));
  await open('passkeys');
  await click(button('Edit access'));
  const dialog = document.body.querySelector('[data-flow="mcp-edit"]');
  expect(dialog?.textContent).toContain('Through Release bot’s personal agent');
  expect(dialog?.textContent).not.toContain('plugins');
  await click(dialog?.querySelector<HTMLElement>('[data-choice="tools"]'));
  expect(dialog?.textContent).not.toContain('Your plugins');
  rpc.mcpAccess.mockResolvedValueOnce(status([connected]));
  await click(button('Save'));
  expect(rpc.mcpAccess).toHaveBeenLastCalledWith({ operation: 'regrant', bot: 'b-release', expectedRevision: 4, connectionId: 'app', draft: expect.objectContaining({
    capabilities: ['rpc.read', 'rpc.write', 'session.prompt'], stepUp: null,
    way: { kind: 'tools', groups: { work: 'change', review: 'change', browser: 'change', automations: 'change', environment: 'change', machines: 'look', mail: 'change', people: 'look', settings: 'look' }, plugins: {} },
  }) });
});
