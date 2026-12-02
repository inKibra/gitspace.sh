// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AvailableModel, ProviderView, UserSettings } from '@gitspace/protocol';
import { DEFAULT_INFERENCE_PROFILE_ID, INFERENCE_PROFILE_VERSION, inferenceSettingMetadata, type InferenceProfile, type InferenceState } from '@gitspace/protocol/inference';
import type { InferenceController } from './InferenceContext.js';
import { InferencePage, onboardingInferenceGate } from './InferencePage.js';
import type { ProvidersSectionProps } from './ProvidersSection.js';
import { OnboardingPage } from './SettingsPage.js';
import { Toasts } from './toasts.js';

vi.mock('./rpc-client.js', () => ({ rpcClient: {} }));

const stamp = '2026-10-09T00:00:00.000Z';
const settings: UserSettings = { version: 1, revision: 1, onboardingComplete: false, profile: { displayName: 'Brad', handle: 'brad' }, git: { authorName: '', authorEmail: '' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: stamp, updatedBy: 'browser' };
const schema = inferenceSettingMetadata.map(({ value, description, options, ...item }) => ({ ...item, valueJson: JSON.stringify(value), description: description ?? null, options: options ?? [] }));
const claude: AvailableModel = { provider: 'anthropic', id: 'claude-sonnet', name: 'Claude Sonnet', contextWindow: 200000, images: true, unavailable: null };
const connected: ProviderView = { id: 'anthropic', credentialProvider: 'anthropic', name: 'Anthropic', available: true, loginable: true, supportsOAuth: true, supportsApiKey: true, authKind: 'oauth', hasAuth: true, source: null, accounts: [], hasUsage: false };
const noop = async (): Promise<void> => undefined;
const unused = async (): Promise<never> => { throw new Error('Not used by the onboarding inference step'); };

interface Scenario { providers: readonly ProviderView[]; models: readonly AvailableModel[]; modelsReady: boolean; defaultModel: string | null }

function Onboarding({ providers, models, modelsReady, defaultModel }: Scenario) {
  const current: InferenceProfile = { version: INFERENCE_PROFILE_VERSION, id: DEFAULT_INFERENCE_PROFILE_ID, name: 'Default', revision: 1, settings: defaultModel === null ? {} : { modelRoles: { default: defaultModel } }, createdAt: stamp, updatedAt: stamp };
  const state: InferenceState = { version: INFERENCE_PROFILE_VERSION, revision: 1, profiles: [current], assignments: [] };
  const inference: InferenceController = { state, loading: false, pending: false, error: null, refresh: noop, create: async () => state, update: async () => state, remove: async () => state, assign: async () => state };
  const section: ProvidersSectionProps = { providers, usage: null, usageStatus: 'idle', onShow: () => undefined, onRefreshUsage: noop, onSignIn: noop, onDisableAccount: noop, onEnableAccount: noop, onRemoveAccount: noop, onSetApiKey: noop, login: { flow: null, respond: noop, cancel: noop } };
  const gate = onboardingInferenceGate({ profile: current, models, modelsReady, modelsError: null, providers: section });
  return <Toasts><OnboardingPage
    settings={settings} machines={[]} runtimeSettings={[]} runtimeGeneration={1}
    inferenceSetup={<InferencePage onboarding initialTab="Providers" inference={inference} selectedProfileId={DEFAULT_INFERENCE_PROFILE_ID} onSelectProfile={() => undefined} projects={[]} schema={schema} schemaLoading={false} schemaError={null} onRefreshSchema={() => undefined} models={models} imageModels={[]} decisionModels={[]} modelsReady={modelsReady} modelsLoading={!modelsReady} modelsError={null} providers={section} />}
    inferenceGate={gate}
    gitIdentity={null} onChange={() => undefined} onSave={noop} onSetRuntimeSetting={noop} onUpdateMachine={noop} onSetMachineAgentAttach={noop} onCreateSandbox={noop}
    cloudImages={[]} cloudImageDefault={null} cloudImageError={null} onChangeCloudImage={noop} onRecoverCloudImage={noop} onSetCloudImageDefault={noop}
    onControlMachine={noop} onDestroyMachine={noop} onRemoveMachine={noop} machineViewer={null} machinePeople={[]} onSetMachineOwner={noop} devices={[]} onRevokeDevice={noop} onSignOut={noop}
    composioSetup={null} onPutComposioSetup={noop} onDeleteComposioSetup={noop}
    canManageMcp={false} canCreateMcp={false} onMcpStatus={unused} onMcpCreate={unused} onMcpRotate={unused} onMcpDisable={unused} onMcpRegrant={unused}
    canConnectBrowser={false} onPrepareBrowserInvitation={unused} onCreateBrowserInvitation={unused} onBrowserInvitationStatus={unused} onCancelBrowserInvitation={unused} onBrowserConnected={noop}
    projects={[]} onComplete={noop} runtimeSync={{ status: 'synced', message: null }} deployment={null} onBackToDefault={noop} onCheckCanonical={noop} saving={false} error={null}
    github={null} onStartGitHubApp={unused} onStartGitHubInstall={unused} onRotateGitHubKey={unused} onGitHubAction={unused}
  /></Toasts>;
}

let root: Root;
let container: HTMLDivElement;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // Happy DOM has no Web Animations implementation; these fixtures have no active animations.
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});

const button = (label: string): HTMLButtonElement | undefined => [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === label);
const render = (scenario: Scenario) => act(() => root.render(<Onboarding {...scenario} />));
async function openInferenceStep(scenario: Scenario): Promise<void> {
  await render(scenario);
  for (let step = 0; step < 2; step += 1) await act(async () => button('Continue')!.click());
  expect(container.textContent).toContain('Set up Default inference');
}
const selectedTab = () => container.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
const status = () => container.querySelector('[aria-label="Inference setup status"]')?.textContent ?? '';

it('blocks Continue until a provider is connected', async () => {
  await openInferenceStep({ providers: [], models: [], modelsReady: true, defaultModel: null });
  expect(button('Continue')?.disabled).toBe(true);
  expect(status()).toBe('Connect a provider to continue.');
});

it('skips Inference for now with no provider, saying agents can’t run until one is connected', async () => {
  await openInferenceStep({ providers: [], models: [], modelsReady: true, defaultModel: null });
  expect(container.textContent).toContain('Agents can’t run until a provider is connected.');
  await act(async () => button('Skip for now')!.click());
  expect(container.textContent).toContain('Pick a narration voice');
});

it('offers no skip once a provider is connected, whether Default is unset or its models are loading', async () => {
  await openInferenceStep({ providers: [connected], models: [claude], modelsReady: true, defaultModel: null });
  expect(button('Skip for now')).toBeUndefined();
  await render({ providers: [connected], models: [], modelsReady: false, defaultModel: null });
  expect(button('Skip for now')).toBeUndefined();
});

it('waits on the model catalog without flashing an error', async () => {
  await openInferenceStep({ providers: [connected], models: [], modelsReady: false, defaultModel: 'anthropic/claude-sonnet' });
  expect(button('Continue')?.disabled).toBe(true);
  expect(status()).toContain('Loading');
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it('blocks Continue while Default is unset or names a model this profile cannot run', async () => {
  await openInferenceStep({ providers: [connected], models: [claude], modelsReady: true, defaultModel: null });
  expect(button('Continue')?.disabled).toBe(true);
  expect(status()).toContain('Choose a Default model on the Models tab to continue.');
  await render({ providers: [connected], models: [claude], modelsReady: true, defaultModel: 'openai/gpt-4' });
  expect(button('Continue')?.disabled).toBe(true);
  expect(status()).toContain('Choose a Default model on the Models tab to continue.');
});

it('enables Continue once Default resolves to an available model, with or without a thinking level', async () => {
  await openInferenceStep({ providers: [connected], models: [claude], modelsReady: true, defaultModel: 'anthropic/claude-sonnet:high' });
  expect(button('Continue')?.disabled).toBe(false);
  expect(status()).toBe('');
});

it('asks for a narration voice after Inference', async () => {
  await openInferenceStep({ providers: [connected], models: [claude], modelsReady: true, defaultModel: 'anthropic/claude-sonnet' });
  await act(async () => button('Continue')!.click());
  expect(container.textContent).toContain('Pick a narration voice');
  expect(container.textContent).toContain('Agents can narrate walkthroughs; pick the voice you’ll hear.');
});

it('switches to the Models tab from the status line', async () => {
  await openInferenceStep({ providers: [connected], models: [claude], modelsReady: true, defaultModel: 'openai/gpt-4' });
  expect(selectedTab()).toContain('Providers');
  await act(async () => button('Open Models tab')!.click());
  expect(selectedTab()).toContain('Models');
});

it('lands on the Models tab when a provider connects while Default is unset', async () => {
  await openInferenceStep({ providers: [], models: [], modelsReady: true, defaultModel: null });
  expect(selectedTab()).toContain('Providers');
  await render({ providers: [connected], models: [claude], modelsReady: true, defaultModel: null });
  expect(selectedTab()).toContain('Models');
});
