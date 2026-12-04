// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AiServiceModel, AiServices } from '@gitspace/protocol/inference';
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

it('offers Decisions on the install\'s AI and on the profile\'s own decision models', async () => {
  const render = async (value: string, decisionModels: { provider: string; id: string; name: string; contextWindow: null; images: boolean }[]) => {
    const item: RuntimeSettingView = { path: 'decisions', label: 'Decisions', tab: 'services', description: null, kind: 'string', valueJson: JSON.stringify(value), options: [], credential: false };
    await act(() => root.render(<RuntimeSettingsEditor sections={['Services']} tab="Services" runtimeSettings={[item]} runtimeGeneration={1} models={[]} decisionModels={decisionModels} modelsReady saving={false} onSetRuntimeSetting={async () => undefined} />));
  };
  const jev = { provider: 'typesafe', id: 'jev-latest', name: 'Jev', contextWindow: null, images: true };
  const picker = () => container.querySelector<HTMLInputElement>('[aria-label="Decisions"]');
  // The install's AI has not answered: its default.
  await render('cloudflare/@cf/cloudflare/clef-flash', []);
  expect(picker()?.value).toBe('@cf/cloudflare/clef-flash');
  expect(container.textContent).toContain("A decision model of this install's AI");
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await render('typesafe/jev-latest', [jev]);
  expect(picker()?.value).toBe('Jev');
  expect(container.querySelector('[role="alert"]')).toBeNull();
  // A decision model the profile's credentials no longer reach is shown as such.
  await render('typesafe/jev-latest', []);
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
});

it("lists the models the install's AI offers each service, and labels a saved one it does not offer, or cannot be called, with the reason", async () => {
  const item = (path: string, value: string): RuntimeSettingView => ({ path, label: path, tab: 'services', description: null, kind: 'string', valueJson: JSON.stringify(value), options: [], credential: false });
  const offer = (...models: AiServiceModel[]) => ({ models, refused: [] });
  const flux = { model: '@cf/deepgram/flux', reason: "GitSpace can't use @cf/deepgram/flux for dictation: it streams Deepgram Flux's turn events, which dictation doesn't read, and takes no recording." };
  // Workers AI's catalog, in part.
  const hosted: AiServices = {
    dictation: { models: [{ model: '@cf/openai/whisper', label: 'openai/whisper', live: false }, { model: '@cf/deepgram/nova-3', label: 'deepgram/nova-3', live: true }], refused: [flux] },
    speech: offer(), images: offer({ model: '@cf/black-forest-labs/flux-2-klein-9b', label: 'black-forest-labs/flux-2-klein-9b' }, { model: '@cf/leonardo/phoenix-1.0', label: 'leonardo/phoenix-1.0' }), decisions: offer(),
  };
  // A Cell install on AWS alone.
  const cell: AiServices = {
    dictation: offer({ model: 'transcribe/streaming', label: 'transcribe/streaming', live: true }), speech: offer({ model: 'polly/generative', label: 'polly/generative' }),
    images: offer({ model: 'amazon.nova-canvas-v1:0', label: 'amazon.nova-canvas-v1:0' }), decisions: offer({ model: 'example/classifier', label: 'example/classifier' }),
  };
  const options = async (label: string, value: string, ai: AiServices | null) => {
    await act(() => root.render(<RuntimeSettingsEditor sections={['Services']} tab="Services" runtimeSettings={[item(label.toLowerCase(), value)]} runtimeGeneration={1} models={[]} modelsReady ai={ai} saving={false} onSetRuntimeSetting={async () => undefined} />));
    const input = container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
    await act(() => { input.focus(); input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    const shown = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].map((option) => option.textContent);
    await act(() => root.render(<></>));
    return shown;
  };
  // Not known yet: the default.
  expect(await options('Dictation', 'cloudflare/@cf/deepgram/nova-3', null)).toEqual(['Off', '@cf/deepgram/nova-3']);
  // Offered models first, then each refused one, with why, not choosable.
  expect(await options('Dictation', 'cloudflare/@cf/deepgram/nova-3', hosted)).toEqual(['Off', 'openai/whisper · after you stop', 'deepgram/nova-3 · live', `@cf/deepgram/flux· Not available: ${flux.reason}`]);
  const saved: string[] = [];
  await act(() => root.render(<RuntimeSettingsEditor sections={['Services']} tab="Services" runtimeSettings={[item('dictation', 'cloudflare/@cf/deepgram/nova-3')]} runtimeGeneration={1} models={[]} modelsReady ai={hosted} saving={false} onSetRuntimeSetting={async (_path, value) => { saved.push(String(value)); }} />));
  const dictation = container.querySelector<HTMLInputElement>('[aria-label="Dictation"]')!;
  await act(() => { dictation.focus(); dictation.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
  const refused = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent?.startsWith('@cf/deepgram/flux'))!;
  expect(refused.getAttribute('aria-disabled')).toBe('true');
  await act(() => { refused.click(); });
  expect(saved).toEqual([]);
  await act(() => root.render(<></>));
  expect(await options('Images', 'off', hosted)).toEqual(['Off', 'black-forest-labs/flux-2-klein-9b', 'leonardo/phoenix-1.0']);
  expect(await options('Dictation', 'off', cell)).toEqual(['Off', 'transcribe/streaming · live']);
  expect(await options('Images', 'off', cell)).toEqual(['Off', 'amazon.nova-canvas-v1:0']);
  expect(await options('Decisions', 'off', cell)).toEqual(['Off', 'example/classifier']);
  // A saved selection it does not offer stays selected, labelled, with the reason; so does one it lists but GitSpace cannot call.
  await act(() => root.render(<RuntimeSettingsEditor sections={['Services']} tab="Services" runtimeSettings={[item('dictation', 'cloudflare/@cf/openai/whisper-large-v3-turbo')]} runtimeGeneration={1} models={[]} modelsReady ai={cell} saving={false} onSetRuntimeSetting={async () => undefined} />));
  expect(container.querySelector<HTMLInputElement>('[aria-label="Dictation"]')?.value).toBe('cloudflare/@cf/openai/whisper-large-v3-turbo (not available here)');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("This install's AI doesn't offer @cf/openai/whisper-large-v3-turbo for dictation.");
  await act(() => root.render(<RuntimeSettingsEditor sections={['Services']} tab="Services" runtimeSettings={[item('dictation', 'cloudflare/@cf/deepgram/flux')]} runtimeGeneration={1} models={[]} modelsReady ai={hosted} saving={false} onSetRuntimeSetting={async () => undefined} />));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(flux.reason);
  expect(container.querySelector<HTMLInputElement>('[aria-label="Dictation"]')?.value).toBe('cloudflare/@cf/deepgram/flux (not available here)');
  expect(await options('Dictation', 'cloudflare/@cf/deepgram/flux', hosted)).toEqual(['cloudflare/@cf/deepgram/flux (not available here)', 'Off', 'openai/whisper · after you stop', 'deepgram/nova-3 · live']);
});
