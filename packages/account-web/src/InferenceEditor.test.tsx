// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RuntimeSettingsEditor, type RuntimeSettingView } from './SettingsPage.js';

let root: Root;
let container: HTMLDivElement;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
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

it('preserves an unsaved configuration draft and rejects its stale revision instead of overwriting a remote edit', async () => {
  let currentRevision = 1;
  let stored = ['private/original-model'];
  const render = async (revision: number) => {
    const item: RuntimeSettingView = { path: 'enabledModels', label: 'Enabled models', tab: 'models', description: null, kind: 'array', valueJson: JSON.stringify(stored), options: [], credential: false };
    await act(() => root.render(<RuntimeSettingsEditor sections={['Models']} tab="Models" runtimeSettings={[item]} runtimeGeneration={revision} saving={false} onSetRuntimeSetting={async (_path, value) => {
      if (revision !== currentRevision) throw new Error('Concurrent edit: refresh before saving');
      stored = value as typeof stored;
    }} />));
  };
  await render(1);
  const input = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Enabled models"]')!;
  const draft = '["private/my-draft"]';
  await act(() => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, draft);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  currentRevision = 2;
  stored = ['private/remote-edit'];
  await render(2);
  expect(input.value).toBe(draft);
  await act(async () => input.blur());
  expect(stored).toEqual(['private/remote-edit']);
  expect(input.value).toBe(draft);
  expect(input.getAttribute('aria-invalid')).toBe('true');
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  const discard = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Discard draft')!;
  await act(() => discard.click());
  expect(input.value).toContain('private/remote-edit');
  expect(input.getAttribute('aria-invalid')).toBe('false');
});

it('only marks a configured model unavailable after its catalog has loaded', async () => {
  const item: RuntimeSettingView = { path: 'modelRoles', label: 'Model roles', tab: 'models', description: null, kind: 'record', valueJson: JSON.stringify({ default: 'private/saved-model' }), options: [], credential: false };
  const render = async (modelsReady: boolean) => {
    await act(() => root.render(<RuntimeSettingsEditor sections={['Models']} tab="Models" runtimeSettings={[item]} runtimeGeneration={1} models={[]} modelsReady={modelsReady} saving={false} onSetRuntimeSetting={async () => undefined} />));
  };
  await render(false);
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector<HTMLInputElement>('[aria-label="Model for Default"]')?.value).toBe('private/saved-model');
  expect(container.querySelector<HTMLInputElement>('[aria-label="Model for Default"]')?.disabled).toBe(true);
  await render(true);
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  expect(container.querySelector<HTMLInputElement>('[aria-label="Model for Default"]')?.disabled).toBe(false);
});

it('shows a service stored as off as Off, a choice of every Services row', async () => {
  const item = (path: string, value: string): RuntimeSettingView => ({ path, label: path, tab: 'services', description: null, kind: 'string', valueJson: JSON.stringify(value), options: [], credential: false });
  await act(() => root.render(<RuntimeSettingsEditor sections={['Services']} tab="Services" runtimeSettings={[item('search', 'off'), item('dictation', 'off'), item('images', 'off')]} runtimeGeneration={1} models={[]} modelsReady saving={false} onSetRuntimeSetting={async () => undefined} />));
  for (const label of ['Web search', 'Dictation', 'Images']) expect(container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)?.value).toBe('Off');
  // Off is a choice, not a model this profile cannot run.
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it('offers Decisions on Cloudflare and on the profile\'s own decision models', async () => {
  const render = async (value: string, decisionModels: { provider: string; id: string; name: string; contextWindow: null; images: boolean }[]) => {
    const item: RuntimeSettingView = { path: 'decisions', label: 'Decisions', tab: 'services', description: null, kind: 'string', valueJson: JSON.stringify(value), options: [], credential: false };
    await act(() => root.render(<RuntimeSettingsEditor sections={['Services']} tab="Services" runtimeSettings={[item]} runtimeGeneration={1} models={[]} decisionModels={decisionModels} modelsReady saving={false} onSetRuntimeSetting={async () => undefined} />));
  };
  const jev = { provider: 'typesafe', id: 'jev-latest', name: 'Jev', contextWindow: null, images: true };
  const picker = () => container.querySelector<HTMLInputElement>('[aria-label="Decisions"]');
  await render('cloudflare/clef-flash', []);
  expect(picker()?.value).toBe('Cloudflare · Clef-flash · fastest');
  expect(container.textContent).toContain('GitSpace\'s Cloudflare account');
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await render('typesafe/jev-latest', [jev]);
  expect(picker()?.value).toBe('Jev');
  expect(container.querySelector('[role="alert"]')).toBeNull();
  // A decision model the profile's credentials no longer reach is shown as such.
  await render('typesafe/jev-latest', []);
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
});

it("lists only the Cloudflare models the install's AI offers, and labels a saved one it does not offer with the reason", async () => {
  const item = (path: string, value: string): RuntimeSettingView => ({ path, label: path, tab: 'services', description: null, kind: 'string', valueJson: JSON.stringify(value), options: [], credential: false });
  const voiceOnly = { dictation: ['nova-3'], speech: ['aura-2-en'], images: [], decisions: [] };
  const options = async (label: string, value: string, ai: typeof voiceOnly | null) => {
    await act(() => root.render(<RuntimeSettingsEditor sections={['Services']} tab="Services" runtimeSettings={[item(label.toLowerCase(), value)]} runtimeGeneration={1} models={[]} modelsReady ai={ai} saving={false} onSetRuntimeSetting={async () => undefined} />));
    const input = container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
    await act(() => { input.focus(); input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    const shown = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].map((option) => option.textContent);
    await act(() => root.render(<></>));
    return shown;
  };
  // Hosted: every Cloudflare model, as before.
  expect(await options('Dictation', 'cloudflare/nova-3', null)).toEqual(['Off', 'Cloudflare · Nova-3 · live', 'Cloudflare · Whisper · after you stop']);
  expect(await options('Images', 'off', null)).toEqual(['Off', 'Cloudflare · FLUX.2 [klein] 9B', 'Cloudflare · FLUX.2 [klein] 4B', 'Cloudflare · FLUX.2 [dev]', 'Cloudflare · FLUX.1 [schnell] · no input images']);
  // An install offering only Aura-2 and Nova-3.
  expect(await options('Dictation', 'cloudflare/nova-3', voiceOnly)).toEqual(['Off', 'Cloudflare · Nova-3 · live']);
  expect(await options('Images', 'off', voiceOnly)).toEqual(['Off']);
  expect(await options('Decisions', 'off', voiceOnly)).toEqual(['Off']);
  // A saved selection it does not offer stays selected, labelled, with the reason.
  await act(() => root.render(<RuntimeSettingsEditor sections={['Services']} tab="Services" runtimeSettings={[item('dictation', 'cloudflare/whisper')]} runtimeGeneration={1} models={[]} modelsReady ai={voiceOnly} saving={false} onSetRuntimeSetting={async () => undefined} />));
  expect(container.querySelector<HTMLInputElement>('[aria-label="Dictation"]')?.value).toBe('cloudflare/whisper (not available here)');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("This install's AI doesn't offer dictation after recording (@cf/openai/whisper-large-v3-turbo).");
});
