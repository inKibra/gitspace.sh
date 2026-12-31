// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest';
import { STEP_UP_HEADER, type DeviceCapability, type DeviceScope, type StepUpAction } from '@gitspace/protocol/device-grant';
import { MCP_OAUTH_CONSENT_API, mcpOAuthConsentDecisionSchema, type McpOAuthConsentView } from '@gitspace/protocol/mcp-authorization';
import { sliceCeiling } from '@gitspace/protocol/mcp-slice';
import { DEFAULT_PROJECT_ROLES } from '@gitspace/protocol/teams';
import type { StepUp } from './passkeys.js';
import { OAuthConsentPage, type OAuthConsentProjects } from './OAuthConsentPage.js';
import { button, offers, pick, picked, press, settle, switchOf, type, usePageTests } from './settings/page-test-kit.js';

const rpc = vi.hoisted(() => ({ connections: vi.fn(), assistant: vi.fn() }));
vi.mock('./rpc-client.js', () => ({ rpcClient: { mcp: { connections: { list: rpc.connections }, assistant: { get: rpc.assistant } } } }));

// The page's signed fetch and invitation signing, answered by each test.
const api = vi.hoisted(() => ({
  handle: async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => { throw new Error('No API in this test'); },
  drafts: new Array<{ label: string; scope: DeviceScope; capabilities: DeviceCapability[]; ttlMs: number | null }>(),
  /** The bot each signed invitation named (null: the person's own). */
  bots: new Array<string | null>(),
}));
vi.mock('./device.js', () => ({
  DeviceRejectedError: class extends Error {},
  loadDevice: async () => ({ userId: 'u-account', deviceId: 'browser-1' }),
  createDeviceSignedFetch: () => (input: RequestInfo | URL, init?: RequestInit) => api.handle(input, init),
  prepareClientInvite: async (_device: unknown, draft: { label: string; scope: DeviceScope; capabilities: DeviceCapability[]; ttlMs: number | null }, _inviteId?: string, bot: string | null = null) => {
    api.drafts.push(draft);
    api.bots.push(bot);
    const signer: { kind: 'device'; deviceId: string } = { kind: 'device', deviceId: '00000000-0000-4000-8000-000000000002' };
    return {
      invite: { version: 1, userId: 'u-account', inviteId: '00000000-0000-4000-8000-000000000001', kind: 'client', label: draft.label, scope: draft.scope, capabilities: draft.capabilities, canDelegate: false, issuedAt: 1, expiresAt: 2, grantTtlMs: draft.ttlMs, enrollUrl: 'https://alice.gitspace.sh/v1/devices/enroll' },
      signature: 'A'.repeat(88), issuer: bot === null ? signer : { kind: 'principal', principalId: bot, signer },
    };
  },
}));
const stepUps = vi.hoisted(() => ({ passkeyAvailable: true, requested: new Array<StepUpAction>() }));
vi.mock('./passkeys.js', () => ({
  requestStepUp: async (action: StepUpAction): Promise<StepUp> => {
    stepUps.requested.push(action);
    return {
      action, required: true, passkeyAvailable: stepUps.passkeyAvailable, expiresAt: Date.now() + 120_000,
      withPasskey: async () => `${action.purpose}:passkey`, withRecoveryKey: async (key: string) => `${action.purpose}:${key}`,
    };
  },
}));

const requestId = '6b0f3a4e-0000-4000-8000-00000000c0de';
let view: McpOAuthConsentView;
let decisions: { body: unknown; stepUp: string | null }[];
let created: string[];
let assigned: string[];
const { show, again } = usePageTests('/oauth/consent');
const plugin = (id: string, label: string, scope: 'personal' | 'team', extra: object = {}) => ({ id, label, scope, enabled: true, target: { kind: 'cloud' }, transport: { type: 'streamable-http' }, ...extra });
/** What a coding tool starts with, of the groups. */
const START_GROUPS = { work: 'change', review: 'change', browser: 'change', automations: 'change', environment: 'change', machines: 'change', mail: 'change', people: 'look', settings: 'look' };
const projects: OAuthConsentProjects = {
  list: async () => [{ id: 'orchard-1', name: 'Orchard' }, { id: 'pantry-2', name: 'Pantry' }],
  create: async (name) => { created.push(name); return { id: 'fresh-3', name }; },
};
beforeEach(() => {
  rpc.connections.mockReset().mockResolvedValue({ status: 'ok', value: [plugin('p-calendar', 'Google Calendar', 'team'), plugin('p-linear', 'Linear', 'personal'), plugin('p-notes', 'Notes', 'personal'), plugin('p-local', 'Local files', 'personal', { target: { kind: 'machine', machineId: 'm-1' } })] });
  rpc.assistant.mockReset().mockResolvedValue({ status: 'ok', value: { kept: ['p-notes'] } });
  view = {
    requestId, client: { clientId: 'https://agents.example/oauth/client.json', name: 'Agents', logoUri: 'https://agents.example/logo.png', clientUri: 'https://agents.example', host: 'agents.example', registration: 'metadata-document' },
    redirectUri: 'https://agents.example/callback', redirectHost: 'agents.example', loopback: false, requestedCapabilities: ['rpc.read', 'rpc.write', 'session.prompt'], expiresAt: Date.now() + 600_000,
  };
  decisions = []; created = []; assigned = []; api.drafts = []; api.bots = [];
  stepUps.passkeyAvailable = true; stepUps.requested = [];
  vi.spyOn(window.location, 'assign').mockImplementation((url: string | URL) => { assigned.push(String(url)); });
  api.handle = async (input, init) => {
    const body: unknown = JSON.parse(String(init?.body));
    if (String(input) === `${MCP_OAUTH_CONSENT_API}/view`) {
      expect(body).toEqual({ userId: 'u-account', requestId });
      return Response.json({ status: 'ok', value: view });
    }
    expect(String(input)).toBe(`${MCP_OAUTH_CONSENT_API}/decide`);
    decisions.push({ body: mcpOAuthConsentDecisionSchema.parse(body), stepUp: new Headers(init?.headers).get(STEP_UP_HEADER) });
    return Response.json({ status: 'ok', value: { redirectUrl: 'https://agents.example/callback?code=gsoc_x&state=s&iss=https%3A%2F%2Falice.gitspace.sh' } });
  };
});
async function render() {
  await show(<OAuthConsentPage requestId={requestId} projects={projects} />);
  await settle();
}
const find = (selector: string) => document.body.querySelector<HTMLElement>(selector);
const said = () => find('[data-oauth-decision] p')?.textContent;
const MORE = 'More, each with your passkey';

it('shows who asks and where the answer goes, and gives most apps the way through the personal agent, as the person leaves it', async () => {
  await render();
  expect(find('[data-oauth-client-name]')?.textContent).toBe('Agents');
  expect(find('[data-oauth-client-host]')?.textContent).toBe('agents.example');
  expect(find('[data-oauth-redirect-host]')?.textContent).toBe('agents.example');
  expect(find('img')?.getAttribute('src')).toBe('https://agents.example/logo.png');
  expect(find('[data-choice="agent"]')?.getAttribute('aria-checked')).toBe('true');
  expect(find('[data-choice="agent"]')?.textContent).toContain('Best for Agents.');
  // Only what the personal agent can use: not one kept from it, nor one that runs on a computer.
  expect(document.body.textContent).toContain('Linear, with your logins. The team’s Google Calendar.');
  expect(find('[data-capability-refusal]')).toBeNull();
  expect(said()).toBe('Agents may look and make changes in the whole team, through your personal agent, for 30 days.');
  await press(switchOf('Make changes'));
  // Without a ceiling the server takes a grant that never ends.
  expect((await offers('It stops after')).map((option) => option.textContent)).toContain('Until revoked');
  await press([...document.body.querySelectorAll('[role="option"]')].find((option) => option.textContent === '90 days'));
  expect(said()).toBe('Agents may look in the whole team, through your personal agent, for 90 days.');
  await press(button('Connect'));
  expect(api.drafts).toEqual([{ label: 'Agents', scope: { kind: 'user' }, capabilities: ['rpc.read', 'session.prompt'], ttlMs: 90 * 86_400_000 }]);
  expect(decisions).toMatchObject([{ body: { userId: 'u-account', requestId, decision: 'allow', way: { kind: 'agent', plugins: true }, invite: { invite: { capabilities: ['rpc.read', 'session.prompt'] } } }, stepUp: null }]);
  expect(stepUps.requested).toEqual([]);
  expect(assigned).toEqual(['https://agents.example/callback?code=gsoc_x&state=s&iss=https%3A%2F%2Falice.gitspace.sh']);
});

it('starts a coding tool straight at the tools, and sends each group and plugin as chosen', async () => {
  view = { ...view, client: { ...view.client, name: 'Claude Code' } };
  await render();
  expect(find('[data-choice="tools"]')?.getAttribute('aria-checked')).toBe('true');
  expect(['Workspaces and agents', 'People and access', 'Settings and spending', 'Linear'].map(picked)).toEqual(['Look and change', 'Look only', 'Look only', 'Look and change']);
  expect(picked('Notes')).toBeNull();
  await pick('Mail', 'Off');
  await pick('Google Calendar', 'Look only');
  await press(button('Connect'));
  const { mail: _mail, ...groups } = START_GROUPS;
  expect(decisions).toMatchObject([{ body: { invite: { invite: { capabilities: ['rpc.read', 'rpc.write', 'session.prompt', 'fleet.control'] } } } }]);
  expect(decisions[0]?.body).toHaveProperty('way', { kind: 'tools', groups, plugins: { 'p-linear': 'change', 'p-calendar': 'look' } });
  await again();
  await render();
  await press(button('All off'));
  expect(button('Connect')?.disabled).toBe(true);
});

it('marks an app that registered itself as unverified and warns when its answer goes to this computer; Don’t connect sends no invitation', async () => {
  view = { ...view, client: { ...view.client, clientId: 'gsdc_1', logoUri: null, host: null, registration: 'dynamic' }, redirectUri: 'http://127.0.0.1:43123/callback', redirectHost: '127.0.0.1:43123', loopback: true };
  await render();
  expect(find('[data-oauth-unverified]')?.textContent).toContain('Unverified');
  expect(find('[data-oauth-redirect-host]')?.textContent).toBe('127.0.0.1:43123');
  expect(document.body.textContent).toContain('That address is this computer');
  await press(button('Don’t connect'));
  expect(api.drafts).toEqual([]);
  expect(decisions).toEqual([{ body: { userId: 'u-account', requestId, decision: 'deny' }, stepUp: null }]);
});

it('limits the grant to the chosen projects, making a new one for the app, and to one project as a project scope', async () => {
  await render();
  await pick('Projects', 'Only some');
  expect(button('Connect')?.disabled).toBe(true);
  await press(button('Orchard'));
  await press(button('Pantry'));
  await type(find('input[placeholder="Project name"]'), 'Agent sandbox');
  expect(said()).toContain('in Orchard, Pantry and Agent sandbox');
  await press(button('Connect'));
  expect(created).toEqual(['Agent sandbox']);
  expect(api.drafts.at(-1)?.scope).toEqual({ kind: 'projects', projectIds: ['orchard-1', 'pantry-2', 'fresh-3'] });
  await again();
  await render();
  await pick('Projects', 'Only some');
  await press(button('Pantry'));
  await press(button('Connect'));
  expect(api.drafts.at(-1)?.scope).toEqual({ kind: 'project', projectId: 'pantry-2' });
});

it('asks for the passkey on Connect when a powerful permission is on, and takes the recovery key when no passkey is enrolled', async () => {
  await render();
  expect(switchOf('Decide as you')).toBeNull();
  await press(button(MORE));
  await press(switchOf('Decide as you'));
  expect(stepUps.requested).toEqual([{ purpose: 'mcp-oauth.grant', targets: [requestId] }]);
  expect(document.body.textContent).toContain('What you chose needs your passkey');
  expect(said()).toContain('It also gets: Decide as you.');
  await press(button('Connect with passkey'));
  expect(decisions.at(-1)?.stepUp).toBe('mcp-oauth.grant:passkey');
  await again();
  stepUps.passkeyAvailable = false;
  // One the app asks for starts on, in sight.
  view = { ...view, requestedCapabilities: ['rpc.read', 'account.admin'] };
  await render();
  expect(switchOf('Team administration')?.getAttribute('aria-checked')).toBe('true');
  expect(document.body.textContent).toContain('This account has no passkey yet, so confirm with your recovery key.');
  expect(button('Connect')?.disabled).toBe(true);
  await type(find('input[placeholder="gsr_…"]'), 'gsr_answer');
  await press(button('Confirm with recovery key'));
  expect(document.body.textContent).toContain('Recovery key accepted.');
  await press(button('Connect'));
  expect(decisions.at(-1)?.stepUp).toBe('mcp-oauth.grant:gsr_answer');
});

it('offers a Member only their projects with their role there, never gives what their roles refuse, and requires an expiry', async () => {
  view = {
    ...view, client: { ...view.client, name: 'Codex' }, requestedCapabilities: ['rpc.read', 'fleet.control', 'lifecycle.control'],
    ceiling: sliceCeiling({ accountRole: 'member', memberships: [
      { projectId: 'orchard-1', projectName: 'Orchard', role: DEFAULT_PROJECT_ROLES.designer },
      { projectId: 'pantry-2', projectName: 'Pantry', role: DEFAULT_PROJECT_ROLES.engineer },
    ] }),
  };
  await render();
  expect(picked('Projects')).toBeNull();
  expect(find('[data-whole-account-refusal]')?.textContent).toBe('Your team role (Member) can\'t grant the whole team: pick projects');
  expect(find('input[placeholder="Project name"]')).toBeNull();

  expect(picked('Machines')).toBe('Look only');
  expect(find('[data-capability-refusal="fleet.control"]')?.textContent).toBe('Your team role (Member) can\'t grant fleet.control: only Owners and Admins can');
  await press(button('Orchard, as Designer'));
  expect(switchOf('Lifecycle control')?.getAttribute('aria-disabled')).toBe('true');
  expect(find('[data-capability-refusal="lifecycle.control"]')?.textContent).toBe('Your project role in Orchard (Designer) can\'t approve environment requests');
  await press(button('Pantry, as Engineer'));
  expect(switchOf('Lifecycle control')?.getAttribute('aria-checked')).toBe('true');
  await press(button('Pantry, as Engineer'));

  expect(picked('It stops after')).toBe('30 days');
  expect((await offers('It stops after')).map((option) => option.textContent)).toEqual(['1 day', '7 days', '30 days', '90 days', '1 year']);
  await press([...document.body.querySelectorAll('[role="option"]')].find((option) => option.textContent === '1 year'));
  await press(button('Connect'));
  expect(api.drafts).toEqual([{ label: 'Codex', scope: { kind: 'project', projectId: 'orchard-1' }, capabilities: ['rpc.read', 'rpc.write', 'session.prompt'], ttlMs: 365 * 86_400_000 }]);
  expect(decisions[0]?.body).toHaveProperty('way.groups', { ...START_GROUPS, machines: 'look' });
});

it('lets someone whose role only reads give no more than looking, straight at the tools', async () => {
  view = { ...view, ceiling: sliceCeiling({ accountRole: 'member', memberships: [{ projectId: 'orchard-1', projectName: 'Orchard', role: DEFAULT_PROJECT_ROLES.viewer }] }) };
  await render();
  await press(button('Orchard, as Viewer'));
  // The personal agent is talked to, which this role may not.
  expect(find('[data-capability-refusal="session.prompt"]')).not.toBeNull();
  expect(switchOf('Make changes')?.getAttribute('aria-disabled')).toBe('true');
  expect(button('Connect')?.disabled).toBe(true);
  await press(find('[data-choice="tools"]'));
  expect(button('Everything')).toBeUndefined();
  // The cloud browser has nothing to only look at, so it is off.
  expect(picked('A cloud browser')).toBe('Off');
  expect((await offers('A cloud browser')).map((option) => option.textContent)).toEqual(['Off']);
  await press(document.body.querySelector('[role="option"]'));
  await press(button('Connect'));
  expect(api.drafts.at(-1)?.capabilities).toEqual(['rpc.read']);
  expect(decisions[0]?.body).toHaveProperty('way', { kind: 'tools', groups: { work: 'look', review: 'look', automations: 'look', environment: 'look', machines: 'look', mail: 'look', people: 'look', settings: 'look' }, plugins: { 'p-linear': 'look', 'p-calendar': 'look' } });
});

it('connects the app as a bot its viewer manages: that bot’s projects and roles bound it, it gets no plugins, and the invitation names the bot', async () => {
  const owner = sliceCeiling({ accountRole: 'owner', memberships: [{ projectId: 'orchard-1', projectName: 'Orchard', role: DEFAULT_PROJECT_ROLES.lead }, { projectId: 'pantry-2', projectName: 'Pantry', role: DEFAULT_PROJECT_ROLES.lead }] });
  const releaseBot = sliceCeiling({ accountRole: 'member', holder: 'Release bot', memberships: [{ projectId: 'pantry-2', projectName: 'Pantry', role: DEFAULT_PROJECT_ROLES.designer }] });
  view = { ...view, requestedCapabilities: ['rpc.read', 'lifecycle.control'], ceiling: owner, bots: [{ principalId: 'b-release', name: 'Release bot', handle: 'release-bot', ceiling: releaseBot }] };
  await render();
  expect(picked('Connect as')).toBe('You');
  expect(find('h1')?.textContent).toBe('Connect Agents to GitSpace?');
  await pick('Connect as', 'Release bot (bot)');
  expect(find('h1')?.textContent).toBe('Connect Agents to GitSpace as Release bot?');
  expect(find('[data-whole-account-refusal]')?.textContent).toBe('Release bot’s team role (Member) can\'t grant the whole team: pick projects');
  expect(find('input[placeholder="Project name"]')).toBeNull();
  expect(switchOf('Use your plugins')).toBeNull();
  expect(document.body.textContent).toContain('It can never do more than Release bot can in a project.');
  expect(button('Orchard, as Lead')).toBeUndefined();
  await press(button('Pantry, as Designer'));
  expect(find('[data-capability-refusal="lifecycle.control"]')?.textContent).toBe('Release bot’s project role in Pantry (Designer) can\'t approve environment requests');
  await press(button('Connect'));
  expect(api.drafts).toEqual([{ label: 'Agents', scope: { kind: 'project', projectId: 'pantry-2' }, capabilities: ['rpc.read', 'rpc.write', 'session.prompt'], ttlMs: 30 * 86_400_000 }]);
  expect(api.bots).toEqual(['b-release']);
  expect(decisions).toMatchObject([{ body: { decision: 'allow', principalId: 'b-release', way: { kind: 'agent', plugins: false }, invite: { issuer: { kind: 'principal', principalId: 'b-release' } } } }]);
});

it('connects as the person when they pick You again, with their own projects back', async () => {
  const releaseBot = sliceCeiling({ accountRole: 'member', holder: 'Release bot', memberships: [] });
  view = { ...view, bots: [{ principalId: 'b-release', name: 'Release bot', handle: 'release-bot', ceiling: releaseBot }] };
  await render();
  await pick('Connect as', 'Release bot (bot)');
  await pick('Connect as', 'You');
  expect(picked('Projects')).toBe('The whole team');
  await press(button('Connect'));
  expect(api.bots).toEqual([null]);
  expect(decisions).toMatchObject([{ body: { decision: 'allow', invite: { issuer: { kind: 'device' } } } }]);
  expect(decisions[0]?.body).not.toHaveProperty('principalId');
});
