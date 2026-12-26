// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UserSettings } from '@gitspace/protocol';
import { InferenceProvider } from '../InferenceContext.js';
import { OnboardingPage } from '../SettingsPage.js';
import type * as Synchronization from '../SynchronizationProvider.js';
import { Toasts } from '../toasts.js';
import { account, inferenceServer, oneProfile } from './inference-fixture.js';

const held = vi.hoisted(() => {
  const state: { client: Record<string, unknown> } = { client: {} };
  return state;
});
vi.mock('../rpc-client.js', () => ({ rpcClient: new Proxy({}, { get: (_target, key) => held.client[String(key)] }) }));
vi.mock('../inbox/data.js', () => ({ useRefreshProviderConnected: () => async () => undefined }));
vi.mock('../SynchronizationProvider.js', async (original) => ({
  ...await original<typeof Synchronization>(), useViewer: () => null, useAccountHandle: () => null, useAiServices: () => null, useAccountDirectorySnapshot: () => ({ value: { joinable: [] } }),
  useAccountInference: () => ({ state: 'success', value: first, refetch: async () => undefined }),
}));

const settings: UserSettings = { version: 1, revision: 1, onboardingComplete: false, profile: { displayName: 'Maya', handle: 'maya' }, git: { authorName: '', authorEmail: '' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: '2026-11-30T00:00:00.000Z', updatedBy: 'browser' };
const noop = async (): Promise<void> => undefined;
const unused = async (): Promise<never> => { throw new Error('Not used by this step'); };

let first = oneProfile({});
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function settle() {
  for (let round = 0; round < 8; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
const button = (name: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].findLast((entry) => (entry.getAttribute('aria-label') ?? entry.textContent?.trim()) === name);
async function press(name: string) {
  const found = button(name);
  if (!found) throw new Error(`Nothing is called ${name}`);
  await act(async () => found.click());
  await settle();
}
const status = () => container.querySelector('[aria-label="Inference setup status"]')?.textContent ?? '';
async function openStep(start: Parameters<typeof inferenceServer>[0]) {
  const server = inferenceServer(start);
  first = server.world.team;
  held.client = server.client;
  await act(() => root.render(<Toasts><InferenceProvider><OnboardingPage
    settings={settings} machines={[]} runtimeSettings={[]} runtimeGeneration={1} teamGitIdentity={null} onChange={() => undefined} onSave={noop} onSetRuntimeSetting={noop} onUpdateMachine={noop} onSetMachineAgentAttach={noop} onCreateSandbox={noop}
    cloudImages={[]} cloudImageDefault={null} cloudImageError={null} onChangeCloudImage={noop} onRecoverCloudImage={noop} onSetCloudImageDefault={noop}
    onControlMachine={noop} onDestroyMachine={noop} onRemoveMachine={noop} machineViewer={null} machinePeople={[]} viewerEmail={null} onSetMachineOwner={noop} devices={[]} onRevokeDevice={noop} onSignOut={noop}
    composioSetup={null} onPutComposioSetup={noop} onDeleteComposioSetup={noop}
    canManageMcp={false} canCreateMcp={false} onMcpStatus={unused} onMcpCreate={unused} onMcpRotate={unused} onMcpDisable={unused} onMcpRegrant={unused}
    canConnectBrowser={false} onPrepareBrowserInvitation={unused} onCreateBrowserInvitation={unused} onBrowserInvitationStatus={unused} onCancelBrowserInvitation={unused} onBrowserConnected={noop}
    projects={[]} onComplete={noop} runtimeSync={{ status: 'synced', message: null }} deployment={null} onBackToDefault={noop} onCheckCanonical={noop} saving={false} error={null}
    github={null} onStartGitHubApp={unused} onStartGitHubInstall={unused} onRotateGitHubKey={unused} onGitHubAction={unused}
  /></InferenceProvider></Toasts>));
  await press('Continue');
  await press('Continue');
  await settle();
  return server;
}

it('waits for a connection and a main model that runs on it, then goes on to the voice', async () => {
  const server = await openStep({ team: oneProfile({}) });
  expect(status()).toBe('Connect a provider to go on.');
  expect(button('Continue')?.disabled).toBe(true);
  expect(container.textContent).toContain('Agents can’t run until a provider is connected.');
  // Connecting for the team puts the provider on the profile's list, as the server does.
  await press('Connect Anthropic API for the team…');
  const key = document.body.querySelector<HTMLInputElement>('[data-flow] input');
  await act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(key, 'made-up-key'); key?.dispatchEvent(new Event('input', { bubbles: true })); });
  await press('Connect');
  expect(server.world.calls.find(({ path }) => path === 'providers.apiKey.set')?.input).toEqual({ profileId: 'main', providerId: 'anthropic', key: 'made-up-key' });
  expect(status()).toBe('Choose a main model that is connected to go on.');
  expect(button('Continue')?.disabled).toBe(true);
  expect(button('Skip for now')).toBeUndefined();
});

it('goes on once the main model is connected, whatever its thinking level', async () => {
  await openStep({ team: oneProfile({ enabledModels: ['anthropic/*'], modelRoles: { default: 'anthropic/claude-opus-5-5:high' } }), accounts: { main: { anthropic: [account('key', 'api_key', 'API key')] } } });
  expect(status()).toBe('');
  expect(button('Continue')?.disabled).toBe(false);
  await press('Continue');
  expect(container.querySelector('[aria-label="Narration voice"]')).not.toBeNull();
});

it('does not take a main model nothing connected can run', async () => {
  await openStep({ team: oneProfile({ enabledModels: ['anthropic/*', 'openai/*'], modelRoles: { default: 'openai/gpt-6' } }), accounts: { main: { anthropic: [account('key', 'api_key', 'API key')] } } });
  expect(status()).toBe('Choose a main model that is connected to go on.');
  expect(button('Continue')?.disabled).toBe(true);
});

it('can be skipped while nothing is connected', async () => {
  await openStep({ team: oneProfile({}) });
  await press('Skip for now');
  expect(container.querySelector('[aria-label="Narration voice"]')).not.toBeNull();
});
