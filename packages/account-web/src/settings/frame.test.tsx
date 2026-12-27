// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UserSettings } from '@gitspace/protocol';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import type { AccountRole } from '@gitspace/protocol/teams';
import type { SettingsPageProps } from './props.js';
import { SettingsPage, type SettingsFrameProps } from './pages.js';
import { CanvasTop, NavItem, SettingsCanvas } from './frame.js';
import { HandleContext, type HandleApi } from '../handle.js';

const rpc = vi.hoisted(() => ({ peopleList: vi.fn(), botRpcClient: vi.fn(), settingsGet: vi.fn(), githubGet: vi.fn(), agentGet: vi.fn(), scriptsList: vi.fn() }));
// The Profile page reads the viewer's GitHub, SSH key and Slack links; Agent preferences the viewer's own; Approved scripts the library.
vi.mock('../rpc-client.js', () => ({ rpcClient: {
  people: { list: rpc.peopleList, get: async () => ({ status: 'ok', value: { projects: [] } }) }, scripts: { list: rpc.scriptsList, asks: async () => ({ status: 'ok', value: { asks: [], stuck: [], blocked: [] } }) }, needsYou: { list: async () => ({ status: 'ok', value: { items: [], notices: [] } }) }, github: { person: { get: rpc.githubGet } },
  settings: { agent: { get: rpc.agentGet }, git: { get: async () => ({ status: 'ok', value: null }) } },
  slack: { get: async () => ({ status: 'ok', value: { app: null } }), links: { get: async () => ({ status: 'ok', value: { links: [] } }) } },
}, botRpcClient: rpc.botRpcClient }));
/** The viewer `useViewer` answers. */
const session = vi.hoisted(() => {
  const state: { role: AccountRole } = { role: 'admin' };
  return state;
});
vi.mock('../SynchronizationProvider.js', () => ({ useSynchronizedResource: () => ({ value: null, refetch: async () => undefined }), useViewer: () => ({ principalId: 'robin', accountRole: session.role, owner: { principalId: 'maya', name: 'Maya' } }), useAccountHandle: () => 'meadowlark', useAccountDirectorySnapshot: () => ({ value: undefined }) }));

const stamp = '2026-11-30T00:00:00.000Z';
// Robin's own settings; the nav names Robin through the handle, and the account handle is the Owner's (Maya's).
const settings: UserSettings = { version: 1, revision: 4, onboardingComplete: true, profile: { displayName: 'Robin M.', handle: null }, git: { authorName: '', authorEmail: '' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: stamp, updatedBy: 'browser' };
const noop = async (): Promise<void> => undefined;
const unused = async (): Promise<never> => { throw new Error('Not used by these pages'); };
const props: SettingsPageProps = {
  settings, machines: [], runtimeSettings: [], runtimeGeneration: 1, teamGitIdentity: null,
  onChange: () => undefined, onSave: noop, onSetRuntimeSetting: noop, onUpdateMachine: noop, onSetMachineAgentAttach: noop, onCreateSandbox: noop,
  cloudImages: [], cloudImageDefault: null, cloudImageError: null, onChangeCloudImage: noop, onRecoverCloudImage: noop, onSetCloudImageDefault: noop,
  onControlMachine: noop, onDestroyMachine: noop, onRemoveMachine: noop, machineViewer: null, machinePeople: [], viewerEmail: null, onSetMachineOwner: noop, devices: [], onRevokeDevice: noop, onSignOut: noop,
  canManageMcp: false, canCreateMcp: false, onMcpStatus: unused, onMcpCreate: unused, onMcpRotate: unused, onMcpDisable: unused, onMcpRegrant: unused,
  canConnectBrowser: false, onPrepareBrowserInvitation: unused, onCreateBrowserInvitation: unused, onBrowserInvitationStatus: unused, onCancelBrowserInvitation: unused, onBrowserConnected: noop,
  projects: [], onComplete: noop, runtimeSync: { status: 'synced', message: null }, deployment: null, onRefreshDeployment: noop, saving: false, error: null,
};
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
  await act(() => root.render(<HandleContext.Provider value={handle}><SettingsPage {...props} page={page} bot={bot} atMenu={false} onOpenPage={onOpenPage} onBack={() => undefined} /></HandleContext.Provider>));
  await settle();
}
const labels = (group: string) => [...document.body.querySelectorAll(`[data-settings-group="${group}"] [data-settings-nav]`)].map((item) => item.textContent);
const options = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];

it('counts what needs the viewer in a page’s nav entry, in words too, and heads the page with it', async () => {
  const entry = (id: string, count: number) => <NavItem id={id} label="Secrets & values" icon={() => null} href={`/settings?page=${id}`} active={false} count={count} onOpen={() => undefined} />;
  await act(() => root.render(<>
    {entry('none', 0)}{entry('one', 1)}{entry('three', 3)}
    <NavItem id="steps" label="Get ready" icon={() => null} href="/settings?page=start" active={false} note="2 of 7" onOpen={() => undefined} />
    <CanvasTop.Provider value={<p>Three things wait</p>}><SettingsCanvas kicker="You" title="Secrets & values"><p>The list</p></SettingsCanvas></CanvasTop.Provider>
  </>));
  const names = ['none', 'one', 'three', 'steps'].map((id) => { const link = document.body.querySelector(`[data-settings-nav="${id}"]`); return link?.getAttribute('aria-label') ?? link?.textContent; });
  expect(names).toEqual(['Secrets & values', 'Secrets & values, 1 needs you', 'Secrets & values, 3 need you', 'Get ready, 2 of 7']);
  expect(document.body.querySelector('[data-settings-nav="three"] [data-count]')?.textContent).toBe('3');
  expect(document.body.textContent).toMatch(/Secrets & valuesThree things waitThe list$/);
});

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
  expect(labels('you')).toContain('Approved scripts');
  expect(labels('team')).toEqual([]);
  expect(document.body.querySelector('[data-settings-page="agent"] h1')?.textContent).toBe('Agent preferences');
  expect(document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Agent preferences"]')?.value).toBe('Answer tersely.');
  expect(rpc.botRpcClient).not.toHaveBeenCalled();
});

it('switches Settings to a bot the viewer manages: its own pages in place of yours, then back', async () => {
  await render('mcp', null);
  await click(document.body.querySelector('[aria-label="Settings for"]'));
  expect(options().map((option) => option.textContent)).toEqual(['Robin Meadowlark (you)', 'Release bot, a bot of Theo Park’s']);
  // MCP clients are part of a bot's Sign-ins.
  await click(options()[1]);
  expect(onOpenPage).toHaveBeenLastCalledWith('passkeys', 'b-release');

  await render('profile', 'b-release');
  expect(document.body.querySelector('[data-settings-group="you"]')).toBeNull();
  expect(labels('bot')).toEqual(['Profile', 'Agent preferences', 'Inference', 'Release bot’s secrets', 'Approved scripts', 'Machines', 'Sign-ins']);
  expect(document.body.querySelector('[data-settings-group="bot"]')?.textContent).toContain('Bot · Release bot');
  expect(document.body.querySelector('[data-settings-for-bot="b-release"] h1')?.textContent).toBe('Profile');
  expect(rpc.botRpcClient).toHaveBeenCalledWith('b-release');
  expect(document.body.querySelector('[data-settings-nav="my-machines"]')?.getAttribute('href')).toBe('/settings?page=my-machines&bot=b-release');
  // The team's pages stay the team's.
  await click(document.body.querySelector('[data-settings-group="team"] [data-settings-nav="people"]'));
  expect(onOpenPage).toHaveBeenLastCalledWith('people', null);
  await click(document.body.querySelector('[aria-label="Settings for"]'));
  await click(options()[0]);
  expect(onOpenPage).toHaveBeenLastCalledWith('profile', null);
});

it('lists a bot’s approved scripts on its Approved scripts page, through the viewer’s own library', async () => {
  const version = { n: 1, state: 'approved', contentHash: `sha256:${'1'.repeat(64)}`, versionHash: 'sha256:v1', body: 'echo cut', manifest: { secrets: [], inputs: [], prompts: [], network: [], profile: null },
    requestedScope: 'personal', submittedBy: 'b-release', submittedVia: 'agent in release', projectId: 'crumb', workspaceId: 'release', conversationId: null, submittedAt: stamp, forwardedTo: [], decidedBy: 'theo', decidedAt: stamp, note: null };
  const script = (id: string, name: string, scopeId: string) => ({ id, name, description: name, scope: 'personal', scopeId, createdBy: scopeId, createdAt: stamp, revokedAt: null, revokedBy: null, revokeReason: null, versions: [version] });
  rpc.scriptsList.mockResolvedValue(ok([script('s-bot', 'cut-release', 'b-release'), script('s-robin', 'tail-logs', 'robin')]));
  // An address from before the You pages names the team page; the bot's own page opens.
  await render('approved-scripts', 'b-release');
  expect(document.body.querySelector('[data-settings-for-bot="b-release"]')?.getAttribute('data-settings-page')).toBe('my-scripts');
  expect(document.body.querySelector('[data-settings-for-bot="b-release"] h1')?.textContent).toBe('Approved scripts');
  expect([...document.body.querySelectorAll('[data-item]')].map((row) => row.getAttribute('data-item'))).toEqual(['s-bot']);
  expect(document.body.textContent).toContain('Settings for Release bot');
});

it('tells someone who manages no bot why its pages don’t open', async () => {
  session.role = 'member';
  await render('profile', 'b-release');
  expect(document.body.textContent).toContain('You can’t open this bot’s settings');
  expect(document.body.textContent).toContain('Your team role (Member) can\'t manage bots: its sponsor, Owners and Admins manage a bot');
  expect(rpc.botRpcClient).not.toHaveBeenCalled();
});

it('lists an Owner’s own approved scripts on You and everyone’s on Team, and a Member’s with those they may run on You', async () => {
  const version = { n: 1, state: 'approved', contentHash: `sha256:${'2'.repeat(64)}`, versionHash: 'sha256:v1', body: 'echo hi', manifest: { secrets: [], inputs: [], prompts: [], network: [], profile: null },
    requestedScope: 'team', submittedBy: 'robin', submittedVia: 'agent in crumb', projectId: 'crumb', workspaceId: 'crumb', conversationId: null, submittedAt: stamp, forwardedTo: [], decidedBy: 'theo', decidedAt: stamp, note: null };
  const script = (id: string, name: string, scope: 'team' | 'personal', scopeId: string) => ({ id, name, description: name, scope, scopeId, createdBy: 'robin', createdAt: stamp, revokedAt: null, revokedBy: null, revokeReason: null, versions: [version] });
  rpc.scriptsList.mockResolvedValue(ok([script('s-team', 'deploy', 'team', 'team'), script('s-robin', 'tail-logs', 'personal', 'robin'), script('s-bot', 'cut-release', 'personal', 'b-release')]));
  const rows = () => [...document.body.querySelectorAll('[data-item]')].map((row) => row.getAttribute('data-item'));
  for (const role of ['owner', 'member'] as const) {
    session.role = role;
    await act(() => root.unmount());
    root = createRoot(container);
    await render('my-scripts', null);
    expect(rows(), role).toEqual(role === 'owner' ? ['s-robin'] : ['s-bot', 's-team', 's-robin']);
    expect(document.body.querySelector('[data-settings-page="my-scripts"]')?.textContent, role).toContain('You · Robin Meadowlark');
  }
  session.role = 'owner';
  await act(() => root.unmount());
  root = createRoot(container);
  await render('approved-scripts', null);
  expect(rows()).toEqual(['s-bot', 's-team', 's-robin']);
});
