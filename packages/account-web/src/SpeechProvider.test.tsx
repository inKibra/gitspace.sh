// @vitest-environment happy-dom
import { act, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as DeviceModule from './device.js';
import type * as DeviceSessionModule from './device-session.js';
import { setCurrentDevice } from './device-session.js';
import { InferenceContext, type InferenceController } from './InferenceContext.js';
import { oneProfile, readOnlyInference } from './settings/inference-fixture.js';
import { SpeechContext, type Speech } from './speech.js';
import { SpeechProvider, browserVoiceKey } from './SpeechProvider.js';

const clip = vi.hoisted(() => vi.fn(async (_input: unknown) => ({ status: 'ok' as const, value: { url: 'https://test.gitspace.sh/files/clip', durationMs: 2100, duration: 'measured' as const } })));
vi.mock('./rpc-client.js', () => ({ rpcClient: { speech: { clip } } }));
/** When set, this browser's device storage does not answer, as IndexedDB in a private window or with site data blocked. */
const storage = vi.hoisted(() => ({ unreadable: false }));
// A mock factory runs before this file's imports, so it reads the real modules through Vitest.
vi.mock('./device-session.js', async (importOriginal) => {
  const original = await importOriginal<typeof DeviceSessionModule>();
  const { DeviceStorageError } = await vi.importActual<typeof DeviceModule>('./device.js');
  return { ...original, currentDevice: () => storage.unreadable ? Promise.reject(new DeviceStorageError('This browser does not let GitSpace store its sign-in key.')) : original.currentDevice() };
});

let root: Root;
let container: HTMLDivElement;
let speech: Speech | null = null;
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  window.localStorage.clear();
  clip.mockClear();
  speech = null;
  storage.unreadable = false;
  const keyPair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  setCurrentDevice({ deviceId: 'browser-1', label: 'Browser', publicKey: 'key', keyPair, enrolledAt: 0, userId: 'account-1', enrollUrl: 'https://test.gitspace.sh', canDelegate: false });
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function Probe() { speech = useContext(SpeechContext); return null; }
/** The project is on Work; the team's default profile has no voice. */
function inference(speech: string | undefined): InferenceController {
  const fallback = oneProfile({ speech: 'off' }), work = oneProfile(speech === undefined ? {} : { speech }, [], 'work');
  return readOnlyInference({ ...fallback, profiles: [...fallback.profiles, ...work.profiles], assignments: [{ projectId: 'project-1', profileId: 'work', revision: 1, followsDefault: false }] });
}
const render = (speechSetting: string | undefined) => act(async () => root.render(<InferenceContext.Provider value={inference(speechSetting)}><SpeechProvider projectId="project-1" workspaceId="workspace-1"><Probe /></SpeechProvider></InferenceContext.Provider>));

it('speaks in the project profile’s voice until this browser picks another, and remembers that choice per account', async () => {
  await render('cloudflare/@cf/deepgram/aura-2-en:athena');
  expect(speech?.voice).toEqual({ id: 'cloudflare/@cf/deepgram/aura-2-en:athena', label: 'Athena' });
  expect(speech?.voices).toHaveLength(40);
  await act(async () => speech!.setBrowserVoice('cloudflare/@cf/deepgram/aura-2-en:zeus'));
  expect(speech?.voice).toEqual({ id: 'cloudflare/@cf/deepgram/aura-2-en:zeus', label: 'Zeus' });
  expect(window.localStorage.getItem(browserVoiceKey('account-1'))).toBe('cloudflare/@cf/deepgram/aura-2-en:zeus');
  // Another page load reads the browser's choice back.
  await act(() => root.unmount());
  root = createRoot(container);
  await render('cloudflare/@cf/deepgram/aura-2-en:athena');
  expect(speech?.voice?.id).toBe('cloudflare/@cf/deepgram/aura-2-en:zeus');
  await act(async () => speech!.setBrowserVoice(null));
  expect(speech?.voice?.id).toBe('cloudflare/@cf/deepgram/aura-2-en:athena');
});

it('keeps the project profile’s voice, raising nothing, when this browser’s storage cannot be read', async () => {
  storage.unreadable = true;
  window.localStorage.setItem(browserVoiceKey('account-1'), 'cloudflare/@cf/deepgram/aura-2-en:zeus');
  await render('cloudflare/@cf/deepgram/aura-2-en:athena');
  expect(speech?.voice).toEqual({ id: 'cloudflare/@cf/deepgram/aura-2-en:athena', label: 'Athena' });
});

it('asks for a line once per voice and text, in the voice heard, and has no voice when the profile turned Speech off', async () => {
  window.localStorage.setItem(browserVoiceKey('account-1'), 'cloudflare/@cf/deepgram/aura-2-en:luna');
  await render(undefined);
  const signal = new AbortController().signal;
  const [first, second] = await Promise.all([speech!.clip('The slot is held.', signal), speech!.clip('The slot is held.', signal)]);
  expect(first).toEqual({ url: 'https://test.gitspace.sh/files/clip', durationMs: 2100 });
  expect(second).toEqual(first);
  expect(clip).toHaveBeenCalledTimes(1);
  expect(clip).toHaveBeenCalledWith({ workspace: { projectId: 'project-1', workspaceId: 'workspace-1' }, text: 'The slot is held.', voice: 'cloudflare/@cf/deepgram/aura-2-en:luna' });
  await render('off');
  expect(speech?.voice).toBeNull();
  expect(await speech!.clip('The slot is held.', signal)).toBeNull();
  expect(clip).toHaveBeenCalledTimes(1);
});
