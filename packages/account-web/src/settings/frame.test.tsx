// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UserSettings } from '@gitspace/protocol';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import type { AccountRole } from '@gitspace/protocol/teams';
import type { SettingsPageProps } from '../SettingsPage.js';
import { SettingsPage, type SettingsFrameProps } from './pages.js';
import { HandleContext, type HandleApi } from '../handle.js';

const rpc = vi.hoisted(() => ({ peopleList: vi.fn(), botRpcClient: vi.fn(), settingsGet: vi.fn(), githubGet: vi.fn(), agentGet: vi.fn(), scriptsList: vi.fn() }));
// The Profile page lists the viewer's Slack links; Agent preferences reads the viewer's own; Approved scripts the library.
vi.mock('../rpc-client.js', () => ({ rpcClient: { people: { list: rpc.peopleList }, scripts: { list: rpc.scriptsList }, settings: { agent: { get: rpc.agentGet } }, slack: { links: { get: async () => ({ status: 'ok', value: { links: [] } }) } } }, botRpcClient: rpc.botRpcClient }));
/** The viewer `useViewer` answers. */
const session = vi.hoisted(() => {
  const state: { role: AccountRole } = { role: 'admin' };
  return state;
});
vi.mock('../SynchronizationProvider.js', () => ({ useViewer: () => ({ principalId: 'robin', accountRole: session.role, owner: { principalId: 'maya', name: 'Maya' } }), useAccountHandle: () => 'meadowlark' }));

const stamp = '2026-11-30T00:00:00.000Z';
// Robin's own settings; the nav names Robin through the handle, and the account handle is the Owner's (Maya's).
const settings: UserSettings = { version: 1, revision: 4, onboardingComplete: true, profile: { displayName: 'Robin M.', handle: null }, git: { authorName: '', authorEmail: '' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: stamp, updatedBy: 'browser' };
const noop = async (): Promise<void> => undefined;
const unused = async (): Promise<never> => { throw new Error('Not used by these pages'); };
const props: SettingsPageProps = {
  settings, machines: [], runtimeSettings: [], runtimeGeneration: 1, inferenceSetup: null, inferenceGate: 'ready', teamGitIdentity: null,
  onChange: () => undefined, onSave: noop, onSetRuntimeSetting: noop, onUpdateMachine: noop, onSetMachineAgentAttach: noop, onCreateSandbox: noop,
  cloudImages: [], cloudImageDefault: null, cloudImageError: null, onChangeCloudImage: noop, onRecoverCloudImage: noop, onSetCloudImageDefault: noop,
  onControlMachine: noop, onDestroyMachine: noop, onRemoveMachine: noop, machineViewer: null, machinePeople: [], onSetMachineOwner: noop, devices: [], onRevokeDevice: noop, onSignOut: noop,
  composioSetup: null, onPutComposioSetup: noop, onDeleteComposioSetup: noop,
  canManageMcp: false, canCreateMcp: false, onMcpStatus: unused, onMcpCreate: unused, onMcpRotate: unused, onMcpDisable: unused, onMcpRegrant: unused,
  canConnectBrowser: false, onPrepareBrowserInvitation: unused, onCreateBrowserInvitation: unused, onBrowserInvitationStatus: unused, onCancelBrowserInvitation: unused, onBrowserConnected: noop,
  projects: [], onComplete: noop, runtimeSync: { status: 'synced', message: null }, deployment: null, onBackToDefault: noop, onCheckCanonical: noop,
  github: null, onStartGitHubApp: unused, onStartGitHubInstall: unused, onRotateGitHubKey: unused, onGitHubAction: unused, saving: false, error: null,
};
const surfaces: SettingsFrameProps['surfaces'] = { inference: <p>Inference surface</p>, plugins: <p>Plugins surface</p>, browsers: <p>Browsers surface</p>, skills: <p>Skills surface</p>, secrets: <p>Secrets surface</p> };
const person = (principalId: string, displayName: string, accountRole: AccountRole): PersonView => ({
  principalId, kind: 'person', displayName, email: `${principalId}@crumbco.example`, accountRole, status: 'active', createdAt: stamp, passkeys: 1, lastPasskeyUse: null, bot: null,
});
const theo = person('theo', 'Theo Park', 'admin');
const releaseBot: PersonView = { ...person('b-release', 'Release bot', 'member'), kind: 'bot', email: null, passkeys: 0, bot: { handle: 'release-bot', description: 'Cuts releases', sponsor: { principalId: 'theo', name: 'Theo Park' }, blocked: null } };
const ok = <T,>(value: T) => ({ status: 'ok', value });

let root: Root;
let container: HTMLDivElement;
const onOpenPage = vi.fn();
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  for (const mock of [...Object.values(rpc), onOpenPage]) mock.mockReset();
  session.role = 'admin';
  rpc.peopleList.mockResolvedValue(ok([theo, releaseBot]));
  rpc.botRpcClient.mockReturnValue({ settings: { get: rpc.settingsGet }, github: { person: { get: rpc.githubGet } } });
  rpc.settingsGet.mockResolvedValue(ok({ ...settings, git: { authorName: 'Release bot', authorEmail: 'release-bot@bots.crumbco.gitspace.sh' } }));
  rpc.githubGet.mockResolvedValue(ok({ tokens: [], login: null, source: null, appName: null }));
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
async function click(element: Element | null | undefined) {
  if (!(element instanceof HTMLElement)) throw new Error('No such element');
  await act(() => element.click());
  await settle();
}
async function render(page: SettingsFrameProps['page'], bot: string | null) {
  const handle: HandleApi = { principalId: 'robin', viewerName: 'Robin Meadowlark', nameOf: () => 'Someone', sponsors: new Map(), mayAssign: () => true, claim: async () => [], release: async () => [] };
  await act(() => root.render(<HandleContext.Provider value={handle}><SettingsPage {...props} page={page} bot={bot} surfaces={surfaces} onOpenPage={onOpenPage} onBack={() => undefined} /></HandleContext.Provider>));
  await settle();
}
const labels = (group: string) => [...document.body.querySelectorAll(`[data-settings-group="${group}"] [data-settings-nav]`)].map((item) => item.textContent);
const options = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];

it('hides Settings for from someone who manages no bot (Q-B9)', async () => {
  session.role = 'member';
  await render('profile', null);
  expect(document.body.querySelector('[data-settings-for]')).toBeNull();
  // A Member manages no bot, so the bots are never read.
  expect(rpc.peopleList).not.toHaveBeenCalled();
  // An Admin of a team with no bot manages none either.
  session.role = 'admin';
  rpc.peopleList.mockResolvedValue(ok([theo]));
  await render('profile', null);
  expect(rpc.peopleList).toHaveBeenCalledOnce();
  expect(document.body.querySelector('[data-settings-for]')).toBeNull();
});

it('shows a Member their own Agent preferences under You, with no Settings for', async () => {
  session.role = 'member';
  rpc.agentGet.mockResolvedValue(ok({ text: 'Answer tersely.', revision: 1, updatedAt: stamp, updatedBy: 'browser' }));
  await render('agent', null);
  expect(document.body.querySelector('[data-settings-for]')).toBeNull();
  expect(labels('you')).toContain('Agent preferences');
  expect(labels('you')).not.toContain('My approved scripts');
  expect(labels('team')).toContain('Approved scripts');
  expect(document.body.querySelector('[data-settings-page="agent"] h1')?.textContent).toBe('Agent preferences');
  expect(document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Agent preferences"]')?.value).toBe('Answer tersely.');
  expect(rpc.botRpcClient).not.toHaveBeenCalled();
});

it('switches Settings to a bot the viewer manages: its own pages in place of yours, then back', async () => {
  await render('mcp', null);
  await click(document.body.querySelector('[aria-label="Settings for"]'));
  expect(options().map((option) => option.textContent)).toEqual(['Robin Meadowlark (you)', 'Release bot · sponsored by Theo Park']);
  // MCP clients are part of a bot's Sign-ins.
  await click(options()[1]);
  expect(onOpenPage).toHaveBeenLastCalledWith('passkeys', 'b-release');

  await render('git', 'b-release');
  expect(document.body.querySelector('[data-settings-group="you"]')).toBeNull();
  expect(labels('bot')).toEqual(['Profile', 'Git identity', 'Defaults', 'Agent preferences', 'Inference', 'Release bot’s secrets', 'Approved scripts', 'Sign-ins']);
  expect(document.body.querySelector('[data-settings-group="bot"]')?.textContent).toContain('Bot · Release bot');
  expect(document.body.querySelector('[data-settings-for-bot="b-release"] h1')?.textContent).toBe('Git identity');
  expect(rpc.botRpcClient).toHaveBeenCalledWith('b-release');
  expect(document.body.querySelector('[data-settings-nav="defaults"]')?.getAttribute('href')).toBe('/settings?page=defaults&bot=b-release');
  // The team's pages stay the team's.
  await click(document.body.querySelector('[data-settings-group="team"] [data-settings-nav="people"]'));
  expect(onOpenPage).toHaveBeenLastCalledWith('people', null);
  await click(document.body.querySelector('[aria-label="Settings for"]'));
  await click(options()[0]);
  expect(onOpenPage).toHaveBeenLastCalledWith('git', null);
});

it('lists a bot’s approved scripts on its Approved scripts page, through the viewer’s own library', async () => {
  const version = { n: 1, state: 'approved', contentHash: `sha256:${'1'.repeat(64)}`, versionHash: 'sha256:v1', body: 'echo cut', manifest: { secrets: [], inputs: [], prompts: [], network: [], profile: null },
    requestedScope: 'personal', submittedBy: 'b-release', submittedVia: 'agent in release', projectId: 'crumb', workspaceId: 'release', conversationId: null, submittedAt: stamp, forwardedTo: [], decidedBy: 'theo', decidedAt: stamp, note: null };
  const script = (id: string, name: string, scopeId: string) => ({ id, name, description: name, scope: 'personal', scopeId, createdBy: scopeId, createdAt: stamp, revokedAt: null, revokedBy: null, revokeReason: null, versions: [version] });
  rpc.scriptsList.mockResolvedValue(ok([script('s-bot', 'cut-release', 'b-release'), script('s-robin', 'tail-logs', 'robin')]));
  await render('approved-scripts', 'b-release');
  expect(document.body.querySelector('[data-settings-for-bot="b-release"] h1')?.textContent).toBe('Approved scripts');
  expect([...new Set([...document.body.querySelectorAll('[data-script-row]')].map((row) => row.getAttribute('data-script-row')))]).toEqual(['s-bot']);
  expect(document.body.textContent).toContain('Release bot’s approved scripts');
});

it('tells someone who manages no bot why its pages don’t open', async () => {
  session.role = 'member';
  await render('profile', 'b-release');
  expect(document.body.textContent).toContain('You can’t open this bot’s settings');
  expect(document.body.textContent).toContain('Your account role (Member) can\'t manage bots: its sponsor, Owners and Admins manage a bot');
  expect(rpc.botRpcClient).not.toHaveBeenCalled();
});

it('opens Approved scripts on Team for Owners and Admins and on Yours for a Member, or on the side the address names', async () => {
  const version = { n: 1, state: 'approved', contentHash: `sha256:${'2'.repeat(64)}`, versionHash: 'sha256:v1', body: 'echo hi', manifest: { secrets: [], inputs: [], prompts: [], network: [], profile: null },
    requestedScope: 'team', submittedBy: 'robin', submittedVia: 'agent in crumb', projectId: 'crumb', workspaceId: 'crumb', conversationId: null, submittedAt: stamp, forwardedTo: [], decidedBy: 'theo', decidedAt: stamp, note: null };
  const script = (id: string, name: string, scope: 'team' | 'personal', scopeId: string) => ({ id, name, description: name, scope, scopeId, createdBy: 'robin', createdAt: stamp, revokedAt: null, revokedBy: null, revokeReason: null, versions: [version] });
  rpc.scriptsList.mockResolvedValue(ok([script('s-team', 'deploy', 'team', 'team'), script('s-robin', 'tail-logs', 'personal', 'robin')]));
  const side = () => document.body.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.includes('Yours') ? 'Yours' : 'Team';
  const rows = () => [...new Set([...document.body.querySelectorAll('[data-script-row]')].map((row) => row.getAttribute('data-script-row')))];
  for (const role of ['owner', 'admin', 'member'] as const) {
    session.role = role;
    window.history.replaceState(null, '', '/settings?page=approved-scripts');
    await act(() => root.unmount());
    root = createRoot(container);
    await render('approved-scripts', null);
    expect(side()).toBe(role === 'member' ? 'Yours' : 'Team');
    // Team lists the team's scripts, badged Team; Yours the viewer's own first, then the team's they may run, each badged.
    expect(rows()).toEqual(role === 'member' ? ['s-robin', 's-team'] : ['s-team']);
    expect(document.body.querySelector('[data-script-row="s-team"]')?.textContent).toContain('Team');
    if (role === 'member') expect(document.body.querySelector('[data-script-row="s-robin"]')?.textContent).toContain('For robin');
  }
  // The old My approved scripts address becomes this page on Yours, for an Admin too.
  session.role = 'admin';
  window.history.replaceState(null, '', '/settings?page=approved-scripts&whose=yours');
  await act(() => root.unmount());
  root = createRoot(container);
  await render('approved-scripts', null);
  expect(side()).toBe('Yours');
  // Choosing a side writes it to the address.
  await click([...document.body.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent?.includes('Team')));
  expect(new URL(window.location.href).searchParams.get('whose')).toBe('team');
  expect(rows()).toEqual(['s-team']);
});
