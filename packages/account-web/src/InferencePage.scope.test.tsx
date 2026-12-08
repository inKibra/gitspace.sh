// @vitest-environment happy-dom
// Settings › Inference's Team | Yours: Owners and Admins open on the team's profiles, Members on their own provider
// accounts (the page that was My inference), and `?whose=` names a side.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProviderView } from '@gitspace/protocol';
import { whyAccount, type AccountRole } from '@gitspace/protocol/teams';
import { DEFAULT_INFERENCE_PROFILE_ID, INFERENCE_PROFILE_VERSION, type InferenceProfile, type InferenceState } from '@gitspace/protocol/inference';
import type { InferenceController } from './InferenceContext.js';
import { InferencePage } from './InferencePage.js';
import type { ProvidersSectionProps } from './ProvidersSection.js';
import { MyInferenceSettings } from './settings/my-inference.js';
import { Toasts } from './toasts.js';

const own = vi.hoisted(() => ({ list: vi.fn(), usage: vi.fn() }));
vi.mock('./rpc-client.js', () => ({ rpcClient: { personal: { providers: { list: own.list, usage: own.usage } } } }));

const stamp = '2026-12-08T00:00:00.000Z';
const noop = async (): Promise<void> => undefined;
const profile: InferenceProfile = { version: INFERENCE_PROFILE_VERSION, id: DEFAULT_INFERENCE_PROFILE_ID, name: 'Default', revision: 1, settings: {}, createdAt: stamp, updatedAt: stamp };
const state: InferenceState = { version: INFERENCE_PROFILE_VERSION, revision: 1, profiles: [profile], assignments: [] };
const inference: InferenceController = { state, loading: false, pending: false, error: null, refresh: noop, create: async () => state, update: async () => state, remove: async () => state, assign: async () => state };
const providers: ProvidersSectionProps = { providers: [], usage: null, usageStatus: 'idle', onShow: () => undefined, onRefreshUsage: noop, onSignIn: noop, onDisableAccount: noop, onEnableAccount: noop, onRemoveAccount: noop, onSetApiKey: noop, login: { flow: null, respond: noop, cancel: noop } };
const mine: ProviderView = { id: 'anthropic', credentialProvider: 'anthropic', name: 'Anthropic', available: true, loginable: true, supportsOAuth: true, supportsApiKey: true, authKind: 'oauth', hasAuth: true, source: null, accounts: [], hasUsage: false };

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  own.list.mockReset().mockResolvedValue({ status: 'ok', value: { providers: [mine] } });
  own.usage.mockReset().mockResolvedValue({ status: 'ok', value: { generatedAt: stamp, reports: [], errors: [] } });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function open(role: AccountRole, address = '/settings?page=inference') {
  window.history.replaceState(null, '', address);
  await act(() => root.unmount());
  root = createRoot(container);
  await act(() => root.render(<Toasts><InferencePage inference={inference} selectedProfileId={DEFAULT_INFERENCE_PROFILE_ID} onSelectProfile={() => undefined} projects={[]} schema={[]} schemaLoading={false}
    schemaError={null} onRefreshSchema={() => undefined} models={[]} imageModels={[]} decisionModels={[]} modelsReady modelsLoading={false} modelsError={null} providers={providers}
    settings={{ kicker: 'Crumb & Co', own: <MyInferenceSettings />, teamRefusal: whyAccount(role, 'account.inference') }} /></Toasts>));
  await act(async () => { await Promise.resolve(); });
}
const owner = () => document.body.querySelector('[data-inference-owner]')?.getAttribute('data-inference-owner');

it('opens Owners and Admins on the team’s profiles and a Member on their own accounts, the page that was My inference', async () => {
  for (const role of ['owner', 'admin', 'member'] as const) {
    await open(role);
    expect(document.body.textContent).toContain('Crumb & Co');
    if (role === 'member') {
      expect(owner()).toBe('Yours');
      expect(document.body.textContent).toContain('Your own provider accounts');
      expect(own.list).toHaveBeenCalledWith({});
      expect(document.body.textContent).toContain('Anthropic');
      // The team's profiles and their actions are on Team only.
      expect(document.body.querySelector('[aria-label="Inference profiles"]')).toBeNull();
      expect(document.body.textContent).not.toContain('New profile');
    } else {
      expect(owner()).toBe('Team');
      expect(document.body.querySelector('[aria-label="Inference profiles"]')?.textContent).toContain('Default');
      expect(document.body.textContent).toContain('New profile');
    }
  }
});

it('opens on the side the address names and writes the one chosen', async () => {
  await open('owner', '/settings?page=inference&whose=yours');
  expect(owner()).toBe('Yours');
  const team = [...document.body.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.includes('Team'));
  await act(() => team?.click());
  expect(owner()).toBe('Team');
  expect(new URL(window.location.href).searchParams.get('whose')).toBe('team');
});
