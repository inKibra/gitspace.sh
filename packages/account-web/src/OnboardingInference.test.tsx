// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AvailableModel, ProviderView, UserSettings } from '@gitspace/protocol';
import { creditRefusalSentence } from '@gitspace/protocol/credits';
import { DEFAULT_INFERENCE_PROFILE_ID, INFERENCE_PROFILE_VERSION, inferenceSettingMetadata, type InferenceProfile, type InferenceState } from '@gitspace/protocol/inference';
import type { InferenceController } from './InferenceContext.js';
import type { CreditsAnswer, GitSpaceCreditsProps } from './GitSpaceCredits.js';
import { InferencePage, onboardingInferenceGate } from './InferencePage.js';
import type { ProvidersSectionProps } from './ProvidersSection.js';
import { OnboardingPage } from './settings/onboarding.js';
import { Toasts } from './toasts.js';
import type * as Synchronization from './SynchronizationProvider.js';

vi.mock('./rpc-client.js', () => ({ rpcClient: {} }));
// The Owner sets the account up; settings from a worker that names no principals read as theirs.
vi.mock('./SynchronizationProvider.js', async (importOriginal) => ({ ...await importOriginal<typeof Synchronization>(), useViewer: () => null, useAccountHandle: () => null }));

const stamp = '2026-10-09T00:00:00.000Z';
const settings: UserSettings = { version: 1, revision: 1, onboardingComplete: false, profile: { displayName: 'Brad', handle: 'brad' }, git: { authorName: '', authorEmail: '' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: stamp, updatedBy: 'browser' };
const schema = inferenceSettingMetadata.map(({ value, description, options, ...item }) => ({ ...item, valueJson: JSON.stringify(value), description: description ?? null, options: options ?? [] }));
const claude: AvailableModel = { provider: 'anthropic', id: 'claude-sonnet', name: 'Claude Sonnet', contextWindow: 200000, images: true, unavailable: null };
const connected: ProviderView = { id: 'anthropic', credentialProvider: 'anthropic', name: 'Anthropic', available: true, loginable: true, supportsOAuth: true, supportsApiKey: true, authKind: 'oauth', hasAuth: true, source: null, accounts: [], hasUsage: false };
const noop = async (): Promise<void> => undefined;
const unused = async (): Promise<never> => { throw new Error('Not used by the onboarding inference step'); };

interface Scenario { providers: readonly ProviderView[]; models: readonly AvailableModel[]; modelsReady: boolean; defaultModel: string | null; credits?: GitSpaceCreditsProps; profileSettings?: InferenceProfile['settings']; /** The settings draft setup starts with. */ start?: UserSettings; onUpdate?(settings: InferenceProfile['settings']): void }

function Onboarding({ providers, models, modelsReady, defaultModel, credits, profileSettings, start = settings, onUpdate }: Scenario) {
  const [draft, setDraft] = useState(start);
  const current: InferenceProfile = { version: INFERENCE_PROFILE_VERSION, id: DEFAULT_INFERENCE_PROFILE_ID, name: 'Default', revision: 1, settings: profileSettings ?? (defaultModel === null ? {} : { modelRoles: { default: defaultModel } }), createdAt: stamp, updatedAt: stamp };
  const state: InferenceState = { version: INFERENCE_PROFILE_VERSION, revision: 1, profiles: [current], assignments: [] };
  const inference: InferenceController = { state, loading: false, pending: false, error: null, refresh: noop, create: async () => state, update: async (_profile, _name, next) => { onUpdate?.(next); return state; }, remove: async () => state, assign: async () => state };
  const section: ProvidersSectionProps = { providers, usage: null, usageStatus: 'idle', onShow: () => undefined, onRefreshUsage: noop, onSignIn: noop, onDisableAccount: noop, onEnableAccount: noop, onRemoveAccount: noop, onSetApiKey: noop, login: { flow: null, respond: noop, cancel: noop }, ...(credits ? { credits } : {}) };
  const gate = onboardingInferenceGate({ profile: current, models, modelsReady, modelsError: null, providers: section });
  return <Toasts><OnboardingPage
    settings={draft} machines={[]} runtimeSettings={[]} runtimeGeneration={1}
    inferenceSetup={<InferencePage onboarding initialTab="Providers" inference={inference} selectedProfileId={DEFAULT_INFERENCE_PROFILE_ID} onSelectProfile={() => undefined} projects={[]} schema={schema} schemaLoading={false} schemaError={null} onRefreshSchema={() => undefined} models={models} imageModels={[]} decisionModels={[]} modelsReady={modelsReady} modelsLoading={!modelsReady} modelsError={null} providers={section} />}
    inferenceGate={gate}
    teamGitIdentity={null} onChange={setDraft} onSave={noop} onSetRuntimeSetting={noop} onUpdateMachine={noop} onSetMachineAgentAttach={noop} onCreateSandbox={noop}
    cloudImages={[]} cloudImageDefault={null} cloudImageError={null} onChangeCloudImage={noop} onRecoverCloudImage={noop} onSetCloudImageDefault={noop}
    onControlMachine={noop} onDestroyMachine={noop} onRemoveMachine={noop} machineViewer={null} machinePeople={[]} viewerEmail={null} onSetMachineOwner={noop} devices={[]} onRevokeDevice={noop} onSignOut={noop}
    canManageMcp={false} canCreateMcp={false} onMcpStatus={unused} onMcpCreate={unused} onMcpRotate={unused} onMcpDisable={unused} onMcpRegrant={unused}
    canConnectBrowser={false} onPrepareBrowserInvitation={unused} onCreateBrowserInvitation={unused} onBrowserInvitationStatus={unused} onCancelBrowserInvitation={unused} onBrowserConnected={noop}
    projects={[]} onComplete={noop} runtimeSync={{ status: 'synced', message: null }} deployment={null} onRefreshDeployment={noop} saving={false} error={null}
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

it('takes a whole handle typed letter by letter on the first step, and goes on only with one', async () => {
  await render({ providers: [], models: [], modelsReady: true, defaultModel: null, start: { ...settings, profile: { displayName: 'Maya', handle: null } } });
  expect(button('Continue')?.disabled).toBe(true);
  for (const typed of ['c', 'cr', 'cru', 'crum', 'crumb']) {
    const field = container.querySelector<HTMLInputElement>('input[placeholder="handle"]');
    if (!field || field.disabled) throw new Error(`The handle takes no more letters before ${typed}`);
    await act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, typed); field.dispatchEvent(new Event('input', { bubbles: true })); });
  }
  expect(container.querySelector<HTMLInputElement>('input[placeholder="handle"]')?.value).toBe('crumb');
  expect(button('Continue')?.disabled).toBe(false);
});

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

const offeredView: CreditsAnswer = { offered: true, reason: null, view: { account: { status: 'active', balanceMicros: 0, reservedMicros: 0, quarantineReason: null },
  allowance: { amountMicros: 5_000_000, period: 'month', leftMicros: 5_000_000, endsAt: '2027-01-01T00:00:00.000Z' }, caps: [], spend: [], since: '2026-11-02T00:00:00.000Z' } };
const gitspace: ProviderView = { id: 'gitspace', credentialProvider: 'gitspace', name: 'GitSpace', available: true, loginable: false, supportsOAuth: false, supportsApiKey: false, authKind: 'none', hasAuth: false, source: null, accounts: [], hasUsage: false, credits: { offered: true, reason: null } };
const gitspaceModels: AvailableModel[] = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'].map((id) => ({ provider: 'gitspace', id, name: id, contextWindow: 1_000_000, images: true, unavailable: null }));

/** The step 3 harness with GitSpace credits offered: enabling connects the `gitspace` provider and its models, and a
 * saved profile replaces the Default profile's settings, as `providers.credits.enable` and `inference.update` do. */
function CreditsOnboarding({ onEnable, onUpdate }: { onEnable(): void; onUpdate(settings: InferenceProfile['settings']): void }) {
  const [enabled, setEnabled] = useState(false);
  const [saved, setSaved] = useState<InferenceProfile['settings']>({});
  const provider: ProviderView = enabled ? { ...gitspace, hasAuth: true, authKind: 'api_key', accounts: [{ id: 'row-1', type: 'api_key', label: 'GitSpace credits', email: null, disabled: false, outUntil: null, outReason: null }] } : gitspace;
  return <Onboarding providers={[provider]} models={enabled ? gitspaceModels : []} modelsReady defaultModel={null} profileSettings={saved}
    credits={{ answer: offeredView, error: null, refusal: null, onEnable: async () => { onEnable(); setEnabled(true); } }}
    onUpdate={(settings) => { onUpdate(settings); setSaved(settings); }} />;
}

it('offers GitSpace’s models on step 3 while offered: one click turns on credits, sets Default, Deep and Fast, and reaches Continue', async () => {
  const onEnable = vi.fn<() => void>();
  const onUpdate = vi.fn<(settings: InferenceProfile['settings']) => void>();
  await act(() => root.render(<CreditsOnboarding onEnable={onEnable} onUpdate={onUpdate} />));
  for (let step = 0; step < 2; step += 1) await act(async () => button('Continue')!.click());
  const card = container.querySelector<HTMLElement>('[data-provider="gitspace"]')!;
  expect(card.textContent).toContain('Agents run on Claude, GPT and open models, paid from this team’s GitSpace credits ($5.00 free this month).');
  expect(button('Continue')?.disabled).toBe(true);
  await act(async () => button('Use GitSpace’s models')!.click());
  expect(onEnable).toHaveBeenCalledOnce();
  expect(onUpdate).toHaveBeenCalledOnce();
  expect(onUpdate.mock.calls[0]![0]).toEqual({ modelRoles: { default: 'gitspace/claude-sonnet-5-5', deep: 'gitspace/claude-opus-5-5', fast: 'gitspace/claude-haiku-5-5' } });
  expect(status()).toBe('');
  expect(button('Continue')?.disabled).toBe(false);
});

it('shows nothing new on step 3 when GitSpace credits are not offered, and keeps Skip for now', async () => {
  const notOffered: GitSpaceCreditsProps = { answer: { offered: false, reason: creditRefusalSentence({ kind: 'not-offered' }), view: null }, error: null, refusal: null, onEnable: async () => { throw new Error('not offered'); } };
  await openInferenceStep({ providers: [{ ...gitspace, available: false, credits: { offered: false, reason: creditRefusalSentence({ kind: 'not-offered' }) } }], models: [], modelsReady: true, defaultModel: null, credits: notOffered });
  expect(container.querySelector('[data-provider="gitspace"]')).toBeNull();
  expect(container.textContent).not.toContain('GitSpace’s models');
  expect(container.textContent).not.toContain('GitSpace credits');
  expect(status()).toBe('Connect a provider to continue.');
  expect(container.textContent).toContain('Agents can’t run until a provider is connected.');
  expect(button('Skip for now')).toBeDefined();
});
