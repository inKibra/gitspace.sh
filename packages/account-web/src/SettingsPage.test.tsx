// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { DeviceView, UserSettings } from '@gitspace/protocol';
import type { AccountRole } from '@gitspace/protocol/teams';
import { parseRoleModel } from './SettingsPage.js';
import type { SettingsPageProps } from './settings/props.js';
import { SettingsPage, type SettingsFrameProps } from './settings/pages.js';
import { SETTINGS_PAGE_LABELS } from './routes.js';
import { HandleContext, type HandleApi } from './handle.js';

vi.mock('./rpc-client.js', () => ({ rpcClient: { people: { list: async () => ({ status: 'ok', value: [] }) } } }));
/** The viewer `useViewer` answers. */
const session = vi.hoisted(() => {
  const state: { role: AccountRole } = { role: 'owner' };
  return state;
});
vi.mock('./SynchronizationProvider.js', () => ({ useViewer: () => ({ principalId: 'robin', accountRole: session.role, owner: { principalId: 'robin', name: 'Robin' } }), useAccountHandle: () => 'meadowlark', useAccountDirectorySnapshot: () => ({ value: undefined }) }));

describe('Settings as a full page', () => {
  const stamp = '2026-11-30T00:00:00.000Z';
  const settings: UserSettings = { version: 1, revision: 4, onboardingComplete: true, profile: { displayName: 'Robin Meadowlark', handle: 'meadowlark' }, git: { authorName: '', authorEmail: '' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: stamp, updatedBy: 'browser' };
  const noop = async (): Promise<void> => undefined;
  const unused = async (): Promise<never> => { throw new Error('Not used by these pages'); };
  const props: SettingsPageProps = {
    settings, machines: [], runtimeSettings: [], runtimeGeneration: 1, inferenceSetup: null, inferenceGate: 'ready', teamGitIdentity: null,
    onChange: () => undefined, onSave: noop, onSetRuntimeSetting: noop, onUpdateMachine: noop, onSetMachineAgentAttach: noop, onCreateSandbox: noop,
    cloudImages: [], cloudImageDefault: null, cloudImageError: null, onChangeCloudImage: noop, onRecoverCloudImage: noop, onSetCloudImageDefault: noop,
    onControlMachine: noop, onDestroyMachine: noop, onRemoveMachine: noop, machineViewer: null, machinePeople: [], viewerEmail: null, onSetMachineOwner: noop, devices: [], onRevokeDevice: noop, onSignOut: noop,
    canManageMcp: false, canCreateMcp: false, onMcpStatus: unused, onMcpCreate: unused, onMcpRotate: unused, onMcpDisable: unused, onMcpRegrant: unused,
    canConnectBrowser: false, onPrepareBrowserInvitation: unused, onCreateBrowserInvitation: unused, onBrowserInvitationStatus: unused, onCancelBrowserInvitation: unused, onBrowserConnected: noop,
    projects: [], onComplete: noop, runtimeSync: { status: 'synced', message: null }, deployment: null, onRefreshDeployment: noop, saving: false, error: null,
  };
  const surfaces: SettingsFrameProps['surfaces'] = { 'my-browsers': <p>My browsers surface</p>, inference: <p>Inference surface</p>, browsers: <p>Browsers surface</p> };
  const yourPages = ['Profile', 'Agent preferences', 'Inference', 'Plugins', 'Browsers', 'Skills', 'Secrets & values', 'Approved scripts', 'Machines', 'Passkeys and devices', 'MCP clients'];
  const teamPages = ['People & roles', 'Inference', 'Plugins', 'Browsers', 'Skills', 'Secrets & values', 'Approved scripts', 'Machines', 'Machine profiles', 'Slack', 'GitHub', 'Domains', 'Releases', 'Runtime', 'Audit log', 'Mail & Contacts'];
  const handle: HandleApi = { principalId: 'robin', viewerName: 'Robin Meadowlark', nameOf: () => 'Someone', sponsors: new Map(), mayAssign: () => true, claim: async () => [], release: async () => [] };
  const frame = (page: SettingsFrameProps['page'], overrides: Partial<SettingsFrameProps> = {}) => <HandleContext.Provider value={handle}><SettingsPage {...props} page={page} atMenu={false} surfaces={surfaces} onOpenPage={() => undefined} onBack={() => undefined} {...overrides} bot={null} /></HandleContext.Provider>;
  const labels = (html: HTMLElement, group: string) => [...html.querySelectorAll(`[data-settings-group="${group}"] [data-settings-nav]`)].map((item) => item.textContent);

  it('lists your own pages, then the team’s under its name, beside the page the address names', () => {
    const root = document.createElement('div');
    root.innerHTML = renderToStaticMarkup(frame('domains'));
    expect(root.querySelector('[data-settings-group="you"] > span')?.textContent).toBe('You · Robin Meadowlark');
    expect(labels(root, 'you')).toEqual(yourPages);
    // The team's group is titled "Team · " and the team's name (its display name), never "Account".
    expect(root.querySelector('[data-settings-group="team"] > span')?.textContent).toBe('Team · Robin');
    expect(labels(root, 'team')).toEqual(teamPages);
    expect(root.querySelector('[aria-current="page"]')?.getAttribute('data-settings-nav')).toBe('domains');
    expect(root.querySelector('[data-settings-nav="machines"]')?.getAttribute('href')).toBe('/settings?page=machines');
    expect(root.querySelector('main h1')?.textContent).toBe('Domains');
    // A team page's kicker is its group's title.
    expect(root.querySelector('main')?.textContent).toContain('Team · Robin');
    expect(root.querySelector('main')?.textContent).not.toContain('Account');
    expect(root.querySelector('main')?.textContent).toContain('meadowlark.');
  });

  it('says whose page it is over its title, and in the title of a page both groups have for who sees both', () => {
    const root = document.createElement('div');
    const shown = (page: SettingsFrameProps['page']) => {
      root.innerHTML = renderToStaticMarkup(frame(page));
      return [root.querySelector('header span')?.textContent, root.querySelector('h1')?.textContent];
    };
    expect([shown('profile'), shown('my-machines'), shown('machines')]).toEqual([['You · Robin Meadowlark', 'Profile'], ['You · Robin Meadowlark', 'Your machines'], ['Team · Robin', 'Team machines']]);
    session.role = 'member';
    expect(shown('my-machines')).toEqual(['You · Robin Meadowlark', 'Machines']);
    session.role = 'owner';
  });

  it('lists your own pages for every role, and the team’s only to Owners and Admins: a Member’s nav has no Team group', () => {
    const root = document.createElement('div');
    for (const role of ['owner', 'admin', 'member'] as const) {
      session.role = role;
      root.innerHTML = renderToStaticMarkup(frame('profile'));
      // Owners and Admins see everyone on the team's page.
      expect(labels(root, 'you'), role).toEqual(role === 'member' ? yourPages.toSpliced(yourPages.indexOf('Machines') + 1, 0, 'People in your projects') : yourPages);
      expect(root.querySelector('[data-settings-group="team"]'), role).toEqual(role === 'member' ? null : expect.anything());
      expect(labels(root, 'team'), role).toEqual(role === 'member' ? [] : teamPages);
    }
    session.role = 'owner';
  });

  it('lists the Audit log for Owners and Admins, and never for a Member', () => {
    const root = document.createElement('div');
    for (const role of ['owner', 'admin', 'member'] as const) {
      session.role = role;
      root.innerHTML = renderToStaticMarkup(frame('people'));
      expect(root.querySelector('[data-settings-nav="audit"]')?.getAttribute('href') ?? null).toBe(role === 'member' ? null : '/settings?page=audit');
    }
    session.role = 'owner';
  });

  it('opens a Member’s direct link to any Team page on who manages it, never its controls', () => {
    const root = document.createElement('div');
    session.role = 'member';
    for (const page of ['people', 'inference', 'plugins', 'browsers', 'skills', 'secrets', 'approved-scripts', 'machines', 'machine-profiles', 'team-slack', 'github', 'domains', 'source', 'runtime', 'audit', 'mail'] as const) {
      root.innerHTML = renderToStaticMarkup(frame(page));
      expect(root.querySelector('main')?.textContent, page).toContain('Owners and Admins manage this');
      expect(root.querySelector('main')?.textContent, page).toContain('Team · Robin');
      expect(root.querySelector('main h1')?.textContent, page).toBe(SETTINGS_PAGE_LABELS[page]);
      expect(root.querySelector('[data-settings-page] button'), page).toBeNull();
      expect(root.querySelector('main')?.textContent, page).not.toContain('surface');
    }
    // A resource they have a page of too leads there.
    root.innerHTML = renderToStaticMarkup(frame('machines'));
    expect(root.querySelector('[data-settings-page] a')?.getAttribute('href')).toBe('/settings?page=my-machines');
    root.innerHTML = renderToStaticMarkup(frame('my-browsers'));
    expect(root.querySelector('main')?.textContent).toContain('My browsers surface');
    session.role = 'admin';
    root.innerHTML = renderToStaticMarkup(frame('domains'));
    expect(root.querySelector('main')?.textContent).not.toContain('Owners and Admins manage this');
    session.role = 'owner';
  });

  it('shows a moved page as its own surface, and Save changes only where typed text has to be saved', () => {
    const browsers = renderToStaticMarkup(frame('browsers'));
    expect(browsers).toContain('Browsers surface');
    expect(browsers).not.toContain('Save changes');
    expect(renderToStaticMarkup(frame('profile'))).toContain('Save changes');
    expect(renderToStaticMarkup(frame('source'))).not.toContain('Save changes');
  });

  it('offers Run setup again on Team › Runtime, not on You › Profile', () => {
    expect(renderToStaticMarkup(frame('profile'))).not.toContain('Run setup again');
    expect(renderToStaticMarkup(frame('runtime'))).toContain('Run setup again');
    session.role = 'member';
    expect(renderToStaticMarkup(frame('runtime'))).not.toContain('Run setup again');
    session.role = 'owner';
  });

  it('opens a page from its nav entry and leaves through Back to work', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    // The page's scroll area asks for animations happy-dom does not implement.
    const animations = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
    if (!animations) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
    const onOpenPage = vi.fn();
    const onBack = vi.fn();
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(frame('domains', { onOpenPage, onBack })));
    await act(async () => { container.querySelector<HTMLElement>('[data-settings-nav="machines"]')?.click(); });
    expect(onOpenPage).toHaveBeenCalledWith('machines', null);
    await act(async () => { container.querySelector<HTMLElement>('[data-back]')?.click(); });
    expect(onBack).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    if (!animations) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  });

  describe('legacy API clients on Passkeys and devices', () => {
    const revokesAt = '2026-12-31T12:00:00.000Z';
    const device = (deviceId: string, kind: DeviceView['kind'], label: string, revokes: string | null, principalId = 'robin'): DeviceView => ({
      deviceId, principalId, kind, label, scope: 'user', capabilities: ['rpc.read'], boundAt: stamp, expiresAt: null, revokedAt: null, active: true, current: kind === 'browser' && principalId === 'robin', revokesAt: revokes,
    });
    // A browser, a legacy API client, and an MCP client, which is no API client.
    const devices = [device('d-browser', 'browser', 'Studio laptop', null), device('d-release', 'client', 'release-ci', revokesAt), device('d-mcp', 'client', 'Claude Code', null)];

    it('shows an Owner only their own signed-in browsers and API clients, under Signed-in browsers, scoped Whole team', () => {
      session.role = 'owner';
      const root = document.createElement('div');
      // `devices.list` gives an Owner everyone's: Ana's browser and legacy client come with Robin's.
      root.innerHTML = renderToStaticMarkup(frame('passkeys', { devices: [...devices, device('d-ana', 'browser', 'Ana laptop', null, 'ana'), device('d-ana-ci', 'client', 'ana-ci', revokesAt, 'ana')] }));
      expect(root.textContent).toContain('Studio laptop');
      expect(root.textContent).not.toContain('Ana laptop');
      expect(root.textContent).not.toContain('ana-ci');
      expect(root.textContent).toContain('Signed-in browsers · 1');
      expect(root.textContent).toContain('Whole team · signed in');
    });

    it('lists only the legacy API clients, each with the date it is revoked, offers no way to make one, and goes when none is left', () => {
      const root = document.createElement('div');
      root.innerHTML = renderToStaticMarkup(frame('passkeys', { devices }));
      expect(new Set([...root.querySelectorAll('[data-legacy-client]')].map((row) => `${row.getAttribute('data-legacy-client')}:${row.textContent}`))).toEqual(new Set(['d-release:release-ci']));
      expect(root.textContent).toContain(`stops on ${new Date(revokesAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}`);
      expect(root.textContent).toContain('GitSpace doesn’t make these any more');
      expect(root.textContent).not.toContain('New API client');
      expect(root.textContent).not.toContain('Claude Code');
      root.innerHTML = renderToStaticMarkup(frame('passkeys', { devices: devices.filter((entry) => entry.revokesAt === null) }));
      expect(root.textContent).not.toContain('API clients');
    });

    it('offers Make a bot for this to Owners and Admins, opening Create bot on People & roles with the client’s name; a Member only revokes', async () => {
      session.role = 'member';
      const markup = document.createElement('div');
      markup.innerHTML = renderToStaticMarkup(frame('passkeys', { devices }));
      expect(markup.querySelector('[data-make-bot]')).toBeNull();
      expect(markup.textContent).toContain('An Owner or Admin can make a bot to replace one');
      session.role = 'admin';
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      const animations = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
      if (!animations) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
      window.history.replaceState(null, '', '/settings?page=passkeys');
      const container = document.createElement('div');
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => root.render(frame('passkeys', { devices })));
      await act(async () => { container.querySelector<HTMLElement>('[data-make-bot="d-release"]')?.click(); });
      expect(window.location.pathname).toBe('/settings');
      const params = new URLSearchParams(window.location.search);
      expect([params.get('page'), params.get('new-bot')]).toEqual(['people', 'release-ci']);
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
      if (!animations) Reflect.deleteProperty(Element.prototype, 'getAnimations');
      session.role = 'owner';
    });
  });
});

it('recognizes Bedrock model revisions and separates only supported effort suffixes', () => {
  const model = { provider: 'amazon-bedrock', id: 'anthropic.claude-v1:0', name: 'Claude', contextWindow: 200000, images: true, unavailable: null };
  const selector = `${model.provider}/${model.id}`;
  expect(parseRoleModel(selector, [model])).toEqual({ modelKey: selector, thinking: 'auto', known: true });
  expect(parseRoleModel(`${selector}:medium`, [model])).toEqual({ modelKey: selector, thinking: 'medium', known: true });
  expect(parseRoleModel(`${selector}:unknown`, [model])).toEqual({ modelKey: `${selector}:unknown`, thinking: 'auto', known: false });
});
