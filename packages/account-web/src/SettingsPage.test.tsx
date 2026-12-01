// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { DeploymentStatusView, LaunchProgressView, UserSettings } from '@gitspace/protocol';
import type { AccountRole } from '@gitspace/protocol/teams';
import { deploymentStatusFixture } from './App.js';
import { parseRoleModel, RuntimeSettingsEditor, SourceSettings, type RuntimeSettingView, type SettingsPageProps } from './SettingsPage.js';
import { SettingsPage, type SettingsFrameProps } from './settings/pages.js';

vi.mock('./rpc-client.js', () => ({ rpcClient: { people: { list: async () => ({ status: 'ok', value: [] }) } } }));
/** The viewer `useViewer` answers. */
const session = vi.hoisted(() => {
  const state: { role: AccountRole } = { role: 'owner' };
  return state;
});
vi.mock('./SynchronizationProvider.js', () => ({ useViewer: () => ({ principalId: 'robin', accountRole: session.role, owner: { principalId: 'robin', name: 'Robin' } }) }));

describe('Settings as a full page', () => {
  const stamp = '2026-11-30T00:00:00.000Z';
  const settings: UserSettings = { version: 1, revision: 4, onboardingComplete: true, profile: { displayName: 'Robin Meadowlark', handle: 'meadowlark' }, git: { authorName: '', authorEmail: '' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: stamp, updatedBy: 'browser' };
  const noop = async (): Promise<void> => undefined;
  const unused = async (): Promise<never> => { throw new Error('Not used by these pages'); };
  const props: SettingsPageProps = {
    settings, machines: [], runtimeSettings: [], runtimeGeneration: 1, inferenceSetup: null, inferenceReady: true, gitIdentity: null,
    onChange: () => undefined, onSave: noop, onSetRuntimeSetting: noop, onUpdateMachine: noop, onSetMachineAgentAttach: noop, onCreateSandbox: noop,
    cloudImages: [], cloudImageDefault: null, cloudImageError: null, onChangeCloudImage: noop, onRecoverCloudImage: noop, onSetCloudImageDefault: noop,
    onControlMachine: noop, onDestroyMachine: noop, onRemoveMachine: noop, machineViewer: null, machinePeople: [], onSetMachineOwner: noop, devices: [], onRevokeDevice: noop, onSignOut: noop, onCreateApiClient: async () => 'gsk_test',
    composioSetup: null, onPutComposioSetup: noop, onDeleteComposioSetup: noop,
    canManageMcp: false, canCreateMcp: false, onMcpStatus: unused, onMcpCreate: unused, onMcpRotate: unused, onMcpDisable: unused, onMcpRegrant: unused,
    canConnectBrowser: false, onPrepareBrowserInvitation: unused, onCreateBrowserInvitation: unused, onBrowserInvitationStatus: unused, onCancelBrowserInvitation: unused, onBrowserConnected: noop,
    projects: [], onComplete: noop, runtimeSync: { status: 'synced', message: null }, deployment: null, onBackToDefault: noop, onCheckCanonical: noop,
    github: null, onStartGitHubApp: unused, onStartGitHubInstall: unused, onRotateGitHubKey: unused, onGitHubAction: unused, saving: false, error: null,
  };
  const surfaces: SettingsFrameProps['surfaces'] = { inference: <p>Inference surface</p>, plugins: <p>Plugins surface</p>, skills: <p>Skills surface</p>, secrets: <p>Secrets surface</p> };
  const frame = (page: SettingsFrameProps['page'], overrides: Partial<SettingsFrameProps> = {}) => <SettingsPage {...props} page={page} surfaces={surfaces} onOpenPage={() => undefined} onBack={() => undefined} {...overrides} bot={null} />;
  const labels = (html: HTMLElement, group: string) => [...html.querySelectorAll(`[data-settings-group="${group}"] [data-settings-nav]`)].map((item) => item.textContent);

  it('lists your pages, then the account’s, beside the page the address names', () => {
    const root = document.createElement('div');
    root.innerHTML = renderToStaticMarkup(frame('domains'));
    expect(root.querySelector('[data-settings-group="you"]')?.textContent).toContain('You · Robin Meadowlark');
    expect(labels(root, 'you')).toEqual(['Profile', 'Git identity', 'Defaults', 'Passkeys and devices', 'MCP clients', 'My inference', 'My secrets']);
    expect(labels(root, 'account')).toEqual(['People & roles', 'Audit log', 'Inference', 'Plugins', 'Skills', 'Secrets & values', 'Machines', 'Machine profiles', 'Runtime', 'Domains', 'Source', 'GitHub']);
    expect(root.querySelector('[aria-current="page"]')?.getAttribute('data-settings-nav')).toBe('domains');
    expect(root.querySelector('[data-settings-nav="machines"]')?.getAttribute('href')).toBe('/settings?page=machines');
    expect(root.querySelector('main h1')?.textContent).toBe('Domains');
    expect(root.querySelector('main')?.textContent).toContain('meadowlark.');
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

  it('shows a moved page as its own surface, and Save changes only where a page edits the settings draft', () => {
    const plugins = renderToStaticMarkup(frame('plugins'));
    expect(plugins).toContain('Plugins surface');
    expect(plugins).not.toContain('Save changes');
    expect(renderToStaticMarkup(frame('profile'))).toContain('Save changes');
    expect(renderToStaticMarkup(frame('source'))).not.toContain('Save changes');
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
    const html = renderToStaticMarkup(<SourceSettings deployment={deployment} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />);
    expect(html).toContain('answering-worker');
    expect(html).toContain('Platform record');
    expect(html).toContain('platform-record');
  });

  it('offers Back to default only while a target runs something other than the default release', () => {
    const defaultRelease = deploymentStatusFixture.defaultRelease;
    const following = { ...deploymentStatusFixture, desired: { worker: null, machine: null, frontend: null, updatedAt: deploymentStatusFixture.desired.updatedAt } };
    expect(backToDefaultDisabled(renderToStaticMarkup(<SourceSettings deployment={following} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />))).toBe(true);
    const selectedDefault = { ...following, desired: { ...following.desired, worker: defaultRelease, frontend: defaultRelease } };
    expect(backToDefaultDisabled(renderToStaticMarkup(<SourceSettings deployment={selectedDefault} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />))).toBe(true);
    const frontendTrial = { ...following, desired: { ...following.desired, frontend: 'frontend-release' } };
    expect(backToDefaultDisabled(renderToStaticMarkup(<SourceSettings deployment={frontendTrial} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />))).toBe(false);
  });

  it('follows Back to default as the launch of the default release, and shows its failure until the selections change', () => {
    const defaultRelease = deploymentStatusFixture.defaultRelease ?? '';
    const launch: LaunchProgressView = { launchId: 'launch-default', source: { kind: 'release', sha: defaultRelease }, targets: ['worker', 'machine', 'frontend'], sha: defaultRelease, phase: 'launch', message: 'launching', status: 'running', error: null, startedAt: '2026-08-30T10:06:00.000Z', updatedAt: '2026-08-30T10:06:30.000Z' };
    const running = renderToStaticMarkup(<SourceSettings deployment={{ ...deploymentStatusFixture, launch }} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />);
    expect(running).toContain('Going back to default');
    expect(backToDefaultDisabled(running)).toBe(true);
    const failed: DeploymentStatusView = { ...deploymentStatusFixture, launch: { ...launch, status: 'failed', error: 'Platform reported c0ffee unhealthy' } };
    const shown = renderToStaticMarkup(<SourceSettings deployment={failed} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />);
    expect(shown).toContain('Back to default failed: Platform reported c0ffee unhealthy');
    expect(backToDefaultDisabled(shown)).toBe(false);
    const relaunched = renderToStaticMarkup(<SourceSettings deployment={{ ...failed, desired: { ...failed.desired, updatedAt: '2026-08-30T10:07:00.000Z' } }} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />);
    expect(relaunched).not.toContain('Back to default failed');
  });

  it('shows a target a release was never launched to as not launched', () => {
    const release = deploymentStatusFixture.releases[0]!;
    const deployment: DeploymentStatusView = { ...deploymentStatusFixture, releases: [{ ...release, status: { ...release.status, worker: 'skipped', frontend: 'skipped' } }] };
    const html = renderToStaticMarkup(<SourceSettings deployment={deployment} onBackToDefault={noop} onCheckCanonical={noop} saving={false} />);
    expect(html).toContain('Worker · not launched');
    expect(html).toContain('Frontend · not launched');
  });

});
