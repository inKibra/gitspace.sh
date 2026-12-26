// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { INSTALL_UPGRADES_SENTENCE, type DeploymentStatusView, type DeviceView, type LaunchProgressView, type UserSettings } from '@gitspace/protocol';
import type { AccountRole } from '@gitspace/protocol/teams';
import { deploymentStatusFixture, failedUpdateFixture } from './App.js';
import { parseRoleModel, RuntimeSettingsEditor, SourceSettings, type RuntimeSettingView, type SettingsMachineView, type SettingsPageProps } from './SettingsPage.js';
import { SettingsPage, type SettingsFrameProps } from './settings/pages.js';
import { SETTINGS_PAGE_LABELS } from './routes.js';
import { HandleContext, type HandleApi } from './handle.js';

vi.mock('./rpc-client.js', () => ({ rpcClient: { people: { list: async () => ({ status: 'ok', value: [] }) } } }));
/** The viewer `useViewer` answers. */
const session = vi.hoisted(() => {
  const state: { role: AccountRole } = { role: 'owner' };
  return state;
});
vi.mock('./SynchronizationProvider.js', () => ({ useViewer: () => ({ principalId: 'robin', accountRole: session.role, owner: { principalId: 'robin', name: 'Robin' } }), useAccountHandle: () => 'meadowlark' }));

describe('Settings as a full page', () => {
  const stamp = '2026-11-30T00:00:00.000Z';
  const settings: UserSettings = { version: 1, revision: 4, onboardingComplete: true, profile: { displayName: 'Robin Meadowlark', handle: 'meadowlark' }, git: { authorName: '', authorEmail: '' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: stamp, updatedBy: 'browser' };
  const noop = async (): Promise<void> => undefined;
  const unused = async (): Promise<never> => { throw new Error('Not used by these pages'); };
  const props: SettingsPageProps = {
    settings, machines: [], runtimeSettings: [], runtimeGeneration: 1, inferenceSetup: null, inferenceGate: 'ready', teamGitIdentity: null,
    onChange: () => undefined, onSave: noop, onSetRuntimeSetting: noop, onUpdateMachine: noop, onSetMachineAgentAttach: noop, onSetMachineCommandSandbox: noop, onCreateSandbox: noop,
    cloudImages: [], cloudImageDefault: null, cloudImageError: null, onChangeCloudImage: noop, onRecoverCloudImage: noop, onSetCloudImageDefault: noop,
    onControlMachine: noop, onDestroyMachine: noop, onRemoveMachine: noop, machineViewer: null, machinePeople: [], onSetMachineOwner: noop, devices: [], onRevokeDevice: noop, onSignOut: noop,
    composioSetup: null, onPutComposioSetup: noop, onDeleteComposioSetup: noop,
    canManageMcp: false, canCreateMcp: false, onMcpStatus: unused, onMcpCreate: unused, onMcpRotate: unused, onMcpDisable: unused, onMcpRegrant: unused,
    canConnectBrowser: false, onPrepareBrowserInvitation: unused, onCreateBrowserInvitation: unused, onBrowserInvitationStatus: unused, onCancelBrowserInvitation: unused, onBrowserConnected: noop,
    projects: [], onComplete: noop, runtimeSync: { status: 'synced', message: null }, deployment: null, onBackToDefault: noop, onCheckCanonical: noop,
    github: null, onStartGitHubApp: unused, onStartGitHubInstall: unused, onRotateGitHubKey: unused, onGitHubAction: unused, saving: false, error: null,
  };
  const surfaces: SettingsFrameProps['surfaces'] = { 'my-plugins': <p>My plugins surface</p>, 'my-browsers': <p>My browsers surface</p>, 'my-skills': <p>My skills surface</p>, inference: <p>Inference surface</p>, plugins: <p>Plugins surface</p>, browsers: <p>Browsers surface</p>, skills: <p>Skills surface</p>, secrets: <p>Secrets surface</p> };
  const yourPages = ['Profile', 'Git identity', 'Defaults', 'Agent preferences', 'Inference', 'Plugins', 'Browsers', 'Skills', 'Secrets & values', 'Approved scripts', 'Machines', 'Passkeys and devices', 'MCP clients', 'Slack'];
  const handle: HandleApi = { principalId: 'robin', viewerName: 'Robin Meadowlark', nameOf: () => 'Someone', sponsors: new Map(), mayAssign: () => true, claim: async () => [], release: async () => [] };
  const frame = (page: SettingsFrameProps['page'], overrides: Partial<SettingsFrameProps> = {}) => <HandleContext.Provider value={handle}><SettingsPage {...props} page={page} surfaces={surfaces} onOpenPage={() => undefined} onBack={() => undefined} {...overrides} bot={null} /></HandleContext.Provider>;
  const labels = (html: HTMLElement, group: string) => [...html.querySelectorAll(`[data-settings-group="${group}"] [data-settings-nav]`)].map((item) => item.textContent);

  it('lists your own pages, then the team’s under its name, beside the page the address names', () => {
    const root = document.createElement('div');
    root.innerHTML = renderToStaticMarkup(frame('domains'));
    expect(root.querySelector('[data-settings-group="you"] > span')?.textContent).toBe('User · You (Robin Meadowlark)');
    expect(labels(root, 'you')).toEqual(yourPages);
    // The team's group is titled "Team · " and the team's name (its display name), never "Account".
    expect(root.querySelector('[data-settings-group="team"] > span')?.textContent).toBe('Team · Robin');
    expect(labels(root, 'team')).toEqual(['People & roles', 'Inference', 'Plugins', 'Browsers', 'Skills', 'Secrets & values', 'Mail & Contacts', 'Approved scripts', 'Machines', 'Machine profiles', 'GitHub', 'Domains', 'Source', 'Runtime', 'Audit log']);
    expect(root.querySelector('[aria-current="page"]')?.getAttribute('data-settings-nav')).toBe('domains');
    expect(root.querySelector('[data-settings-nav="machines"]')?.getAttribute('href')).toBe('/settings?page=machines');
    expect(root.querySelector('main h1')?.textContent).toBe('Domains');
    // A team page's kicker is its group's title.
    expect(root.querySelector('main')?.textContent).toContain('Team · Robin');
    expect(root.querySelector('main')?.textContent).not.toContain('Account');
    expect(root.querySelector('main')?.textContent).toContain('meadowlark.');
  });

  it('titles the groups “User · You (<name>)” and “Team · <team name>”, and kicks each page with its group', () => {
    const root = document.createElement('div');
    root.innerHTML = renderToStaticMarkup(frame('profile'));
    expect(root.querySelector('[data-settings-group="you"] > span')?.textContent).toBe('User · You (Robin Meadowlark)');
    expect(root.querySelector('[data-settings-group="team"] > span')?.textContent).toBe('Team · Robin');
    expect(root.querySelector('main')?.textContent).toContain('User · You (Robin Meadowlark)');
    root.innerHTML = renderToStaticMarkup(frame('my-secrets'));
    expect(root.querySelector('main')?.textContent).toContain('User · You (Robin Meadowlark)');
    expect(root.querySelector('main')?.textContent).toContain('Your own values');
    root.innerHTML = renderToStaticMarkup(frame('domains'));
    expect(root.querySelector('main')?.textContent).toContain('Team · Robin');
  });

  it('lists your own pages for every role, and the team’s only to Owners and Admins: a Member’s nav has no Team group', () => {
    const root = document.createElement('div');
    for (const role of ['owner', 'admin', 'member'] as const) {
      session.role = role;
      root.innerHTML = renderToStaticMarkup(frame('profile'));
      expect(labels(root, 'you'), role).toEqual(yourPages);
      expect(root.querySelector('[data-settings-group="team"]'), role).toEqual(role === 'member' ? null : expect.anything());
      expect(labels(root, 'team'), role).toEqual(role === 'member' ? [] : ['People & roles', 'Inference', 'Plugins', 'Browsers', 'Skills', 'Secrets & values', 'Mail & Contacts', 'Approved scripts', 'Machines', 'Machine profiles', 'GitHub', 'Domains', 'Source', 'Runtime', 'Audit log']);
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
    for (const page of ['people', 'inference', 'plugins', 'browsers', 'skills', 'secrets', 'approved-scripts', 'machines', 'machine-profiles', 'github', 'domains', 'source', 'runtime', 'audit'] as const) {
      root.innerHTML = renderToStaticMarkup(frame(page));
      expect(root.querySelector('main')?.textContent, page).toContain('Owners and Admins manage this');
      expect(root.querySelector('main')?.textContent, page).toContain('Team · Robin');
      expect(root.querySelector('main h1')?.textContent, page).toBe(SETTINGS_PAGE_LABELS[page]);
      expect(root.querySelector('main button'), page).toBeNull();
      expect(root.querySelector('main')?.textContent, page).not.toContain('surface');
    }
    // Their own half of a team page opens.
    root.innerHTML = renderToStaticMarkup(frame('my-browsers'));
    expect(root.querySelector('main')?.textContent).toContain('My browsers surface');
    session.role = 'admin';
    root.innerHTML = renderToStaticMarkup(frame('domains'));
    expect(root.querySelector('main')?.textContent).not.toContain('Owners and Admins manage this');
    session.role = 'owner';
  });

  it('shows a moved page as its own surface, and Save changes only where a page edits the settings draft', () => {
    const plugins = renderToStaticMarkup(frame('plugins'));
    expect(plugins).toContain('Plugins surface');
    expect(plugins).not.toContain('Save changes');
    expect(renderToStaticMarkup(frame('profile'))).toContain('Save changes');
    expect(renderToStaticMarkup(frame('source'))).not.toContain('Save changes');
  });

  it('offers Run setup again on Team › Runtime, not on You › Defaults', () => {
    expect(renderToStaticMarkup(frame('defaults'))).not.toContain('Run setup again');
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
      expect([...root.querySelectorAll('h2')].map((heading) => heading.textContent)).toContain('Signed-in browsers');
      expect(root.textContent).toContain('Browsers signed in to GitSpace with a passkey or a link, each with its own key. The paired Chromes agents use are under Settings › Browsers.');
      expect(root.textContent).toContain('Whole team · enrolled');
      expect(root.textContent).not.toContain('Whole account');
    });

    it('lists only the legacy API clients, each with the date it is revoked, offers no way to make one, and goes when none is left', () => {
      const root = document.createElement('div');
      root.innerHTML = renderToStaticMarkup(frame('passkeys', { devices }));
      expect(new Set([...root.querySelectorAll('[data-legacy-client]')].map((row) => `${row.getAttribute('data-legacy-client')}:${row.textContent}`))).toEqual(new Set(['d-release:release-ci']));
      expect(root.textContent).toContain(`revoked ${new Date(revokesAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`);
      expect(root.textContent).toContain('GitSpace no longer creates API clients');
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

it('keeps inference-owned runtime controls out of shared Advanced', () => {
  const item = (path: string, label: string): RuntimeSettingView => ({ path, label, tab: 'runtime', description: null, kind: 'boolean', valueJson: 'true', options: [], credential: false });
  const html = renderToStaticMarkup(<RuntimeSettingsEditor sections={['Advanced']} tab="Advanced" runtimeGeneration={1} saving={false} onSetRuntimeSetting={async () => undefined} runtimeSettings={[item('modelRoles', 'Profile model roles'), item('enabledModels', 'Profile enabled models'), item('providers.custom', 'Profile provider control'), item('compaction.enabled', 'Automatic compaction')]} />);
  expect(html).toContain('Automatic compaction');
  expect(html).not.toContain('Profile model roles');
  expect(html).not.toContain('Profile enabled models');
  expect(html).not.toContain('Profile provider control');
});

describe('SourceSettings', () => {
  const noop = async () => undefined;
  const studioMachine: SettingsMachineView = { id: 'studio', label: 'Studio desk', state: 'online', kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 1, operationId: null, error: null };
  /** Whether the Back to default button is disabled, read from its own opening tag. */
  const backToDefaultDisabled = (html: string): boolean => {
    const start = html.lastIndexOf('<button', html.indexOf('Back to default<'));
    return html.slice(start, html.indexOf('>', start)).includes('disabled=""');
  };

  it('distinguishes the answering Worker from a different platform record', () => {
    const deployment = { ...deploymentStatusFixture, current: {
      ...deploymentStatusFixture.current,
      worker: { sha: 'answering-worker', version: 'answering-worker' },
      platformWorker: { sha: 'platform-record', version: 'platform-record' },
    } };
    const html = renderToStaticMarkup(<SourceSettings deployment={deployment} machines={[]} machineViewer={null} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />);
    expect(html).toContain('answering-worker');
    expect(html).toContain('Platform record');
    expect(html).toContain('platform-record');
  });

  it('offers Back to default only while a target runs something other than the default release', () => {
    const defaultRelease = deploymentStatusFixture.defaultRelease;
    const following = { ...deploymentStatusFixture, desired: { worker: null, machine: null, frontend: null, updatedAt: deploymentStatusFixture.desired.updatedAt } };
    expect(backToDefaultDisabled(renderToStaticMarkup(<SourceSettings deployment={following} machines={[]} machineViewer={null} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />))).toBe(true);
    const selectedDefault = { ...following, desired: { ...following.desired, worker: defaultRelease, frontend: defaultRelease } };
    expect(backToDefaultDisabled(renderToStaticMarkup(<SourceSettings deployment={selectedDefault} machines={[]} machineViewer={null} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />))).toBe(true);
    const frontendTrial = { ...following, desired: { ...following.desired, frontend: 'frontend-release' } };
    expect(backToDefaultDisabled(renderToStaticMarkup(<SourceSettings deployment={frontendTrial} machines={[]} machineViewer={null} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />))).toBe(false);
  });

  it('follows Back to default as the launch of the default release, and shows its failure until the selections change', () => {
    const defaultRelease = deploymentStatusFixture.defaultRelease ?? '';
    const launch: LaunchProgressView = { launchId: 'launch-default', source: { kind: 'release', sha: defaultRelease }, targets: ['worker', 'machine', 'frontend'], sha: defaultRelease, phase: 'launch', message: 'launching', status: 'running', error: null, startedAt: '2026-08-30T10:06:00.000Z', updatedAt: '2026-08-30T10:06:30.000Z' };
    const running = renderToStaticMarkup(<SourceSettings deployment={{ ...deploymentStatusFixture, launch }} machines={[]} machineViewer={null} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />);
    expect(running).toContain('Going back to default');
    expect(backToDefaultDisabled(running)).toBe(true);
    const failed: DeploymentStatusView = { ...deploymentStatusFixture, launch: { ...launch, status: 'failed', error: 'Platform reported c0ffee unhealthy' } };
    const shown = renderToStaticMarkup(<SourceSettings deployment={failed} machines={[]} machineViewer={null} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />);
    expect(shown).toContain('Back to default failed: Platform reported c0ffee unhealthy');
    expect(backToDefaultDisabled(shown)).toBe(false);
    const relaunched = renderToStaticMarkup(<SourceSettings deployment={{ ...failed, desired: { ...failed.desired, updatedAt: '2026-08-30T10:07:00.000Z' } }} machines={[]} machineViewer={null} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />);
    expect(relaunched).not.toContain('Back to default failed');
  });

  it('shows a target a release was never launched to as not launched', () => {
    const release = deploymentStatusFixture.releases[0]!;
    const deployment: DeploymentStatusView = { ...deploymentStatusFixture, releases: [{ ...release, status: { ...release.status, worker: 'skipped', frontend: 'skipped' } }] };
    const html = renderToStaticMarkup(<SourceSettings deployment={deployment} machines={[]} machineViewer={null} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />);
    expect(html).toContain('Worker · not launched');
    expect(html).toContain('Frontend · not launched');
  });

  it('on a direct install shows that it upgrades from its deploy in place of Back to default, and the commit it was deployed with', () => {
    const install: DeploymentStatusView = { ...deploymentStatusFixture, upgrades: 'install', desired: { ...deploymentStatusFixture.desired, worker: null, machine: 'machine-trial', frontend: null } };
    const html = renderToStaticMarkup(<SourceSettings deployment={install} machines={[]} machineViewer={null} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />);
    expect(html).not.toContain('Back to default');
    expect(html).toContain('>Upgrades<');
    expect(html).toContain(INSTALL_UPGRADES_SENTENCE);
    expect(html).toContain('The release this install was last deployed with.');
    expect(html).toContain(' · c0ffee00c0');
    // An account that upgrades by launching, or does not say, keeps Back to default and has no Upgrades row.
    const launching: Array<DeploymentStatusView['upgrades']> = ['account', undefined];
    for (const upgrades of launching) {
      const hosted = renderToStaticMarkup(<SourceSettings deployment={{ ...install, upgrades }} machines={[]} machineViewer={null} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />);
      expect(hosted).toContain('Back to default');
      expect(hosted).not.toContain('>Upgrades<');
    }
  });

  it('says it asks this team what it runs while status loads', () => {
    expect(renderToStaticMarkup(<SourceSettings deployment={null} machines={[]} machineViewer={null} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />)).toContain('Asking this team what it runs.');
  });

  it('names a machine that failed a release, with its reason, and shows it still runs its release', () => {
    const html = renderToStaticMarkup(<SourceSettings deployment={failedUpdateFixture} machines={[studioMachine]} machineViewer={null} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />);
    expect(html).toContain('Studio desk failed: This release runs on Bun 1.4.4; this machine runs Bun 1.4.0');
    expect(html).toContain('On v0.2.0-rc.94 · Update to v0.2.0-rc.95 failed: This release runs on Bun 1.4.4; this machine runs Bun 1.4.0');
    expect(html).not.toContain('Machine studio');
  });

});
