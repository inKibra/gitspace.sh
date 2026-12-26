// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AiServices } from '@gitspace/protocol/inference';
import { InferenceContext, type InferenceController } from './InferenceContext.js';
import { oneProfile, readOnlyInference } from './settings/inference-fixture.js';
import { SPEECH_SAMPLE_TEXT, SpeechServicePicker, VoiceSetup } from './SpeechSettings.js';

const clip = vi.hoisted(() => vi.fn(async (_input: unknown) => ({ status: 'ok' as const, value: { url: 'data:audio/mpeg;base64,AAAA', durationMs: 1200, duration: 'measured' as const } })));
vi.mock('./rpc-client.js', () => ({ rpcClient: { speech: { clip } } }));

let root: Root;
let container: HTMLDivElement;
let played: string[];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  played = [];
  vi.stubGlobal('Audio', class { constructor(readonly src: string) {} addEventListener() {} pause() {} async play() { played.push(this.src); } });
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  clip.mockClear();
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const ATHENA = 'cloudflare/@cf/deepgram/aura-2-en:athena', LUNA = 'cloudflare/@cf/deepgram/aura-2-en:luna', ZEUS = 'cloudflare/@cf/deepgram/aura-2-en:zeus';
const none = { models: [], refused: [] };
const noSpeech: AiServices = { dictation: none, speech: none, images: none, decisions: none };
const options = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
async function press(label: string): Promise<void> {
  const found = document.body.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`Nothing is called ${label}`);
  await act(async () => found.click());
}
async function choose(option: string): Promise<void> {
  await press('Voice');
  const item = options().findLast((element) => element.textContent === option);
  if (!item) throw new Error(`No option ${option}`);
  await act(() => item.click());
}
/** The picker over one stored value, and what it saves. */
async function picker(value: string, more: { openAiKey?: boolean; ai?: AiServices } = {}): Promise<string[]> {
  const saved: string[] = [];
  await act(() => root.render(<></>));
  await act(() => root.render(<SpeechServicePicker value={value} profileId="work" openAiKey={more.openAiKey ?? false} ai={more.ai ?? null} onChange={(next) => { saved.push(next); }} />));
  return saved;
}

it('says how the voice sounds, plays a sample of it, and saves another voice or none', async () => {
  const saved = await picker(ATHENA);
  expect(container.textContent).toContain('Feminine, American, mature: calm, smooth, professional');
  await press('Play Athena');
  expect(clip).toHaveBeenCalledWith({ workspace: null, profileId: 'work', text: SPEECH_SAMPLE_TEXT, voice: ATHENA });
  expect(played).toEqual(['data:audio/mpeg;base64,AAAA']);
  await press('Choose a voice. Now Athena');
  await press('Use Zeus');
  expect(saved).toEqual([ZEUS]);
  await choose('Off: captions only');
  expect(saved.at(-1)).toBe('off');
});

it('offers no voice to choose while it is off, and starts with the default one when turned on', async () => {
  const saved = await picker('off');
  expect(container.textContent).not.toContain('Voice:');
  await choose('Aura 2 English · Cloudflare');
  expect(saved).toEqual([ATHENA]);
});

it('offers what the install’s AI does, OpenAI’s with a key, and says why a saved voice can’t be used', async () => {
  await picker('off', { ai: noSpeech });
  await press('Voice');
  expect(options().map(({ textContent }) => textContent)).toEqual(['Off: captions only']);
  await picker('off', { ai: noSpeech, openAiKey: true });
  await press('Voice');
  expect(options().map(({ textContent }) => textContent)).toEqual(['GPT-4o mini TTS · OpenAI API', 'Off: captions only']);
  // A model whose voices GitSpace doesn't know speaks in its own.
  const saved = await picker('off', { ai: { ...noSpeech, speech: { models: [{ model: 'polly/generative', label: 'polly/generative' }], refused: [] } } });
  await choose('Polly Generative · Cloudflare');
  expect(saved).toEqual(['cloudflare/polly/generative:default']);
  await picker(ATHENA, { ai: noSpeech });
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('This install\'s AI doesn\'t offer @cf/deepgram/aura-2-en for spoken narration.');
  expect(document.body.querySelector('[aria-label="Play Athena"]')).toBeNull();
  await press('Voice');
  expect(options().map(({ textContent }) => textContent)).toEqual(['Aura 2 English · can’t be used now', 'Off: captions only']);
});

it('lists the voices in setup, each with a sample, and saves the choice to the team’s default profile', async () => {
  const state = oneProfile({ enabledModels: ['anthropic/*'] }), [profile] = state.profiles;
  if (!profile) throw new Error('There is a default profile');
  const saved: unknown[] = [];
  const save: InferenceController['save'] = async (id, change) => { const after = change(profile); saved.push([id, after.settings]); return { before: profile, after }; };
  await act(() => root.render(<InferenceContext.Provider value={readOnlyInference(state, { save })}><VoiceSetup /></InferenceContext.Provider>));
  expect(document.body.querySelector('[aria-label="Narrate with Athena"]')?.getAttribute('aria-pressed')).toBe('true');
  await press('Play Luna');
  expect(clip).toHaveBeenCalledWith({ workspace: null, profileId: 'main', text: SPEECH_SAMPLE_TEXT, voice: LUNA });
  await press('Narrate with Luna');
  await press('Captions only, no voice');
  expect(saved).toEqual([['main', { enabledModels: ['anthropic/*'], speech: LUNA }], ['main', { enabledModels: ['anthropic/*'], speech: 'off' }]]);
});

it('offers captions only in setup when the install’s AI has no voice', async () => {
  await act(() => root.render(<InferenceContext.Provider value={readOnlyInference(oneProfile({}), { ai: noSpeech })}><VoiceSetup /></InferenceContext.Provider>));
  expect(document.body.querySelector('[aria-label="Narrate with Athena"]')).toBeNull();
  expect(document.body.querySelector('[aria-label="Captions only, no voice"]')?.getAttribute('aria-pressed')).toBe('true');
});
