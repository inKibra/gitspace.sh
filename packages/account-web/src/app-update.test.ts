// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"handleDisabledFileLoadingAsSuccess":true}}
import { FRONTEND_RELEASE_HEADER, FRONTEND_RELEASES_BEHIND_HEADER } from '@gitspace/protocol/deployment';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as AppUpdate from './app-update.js';
import { reloadHeld, watchWriting } from './reload-holds.js';

const ENTRY = '/assets/index-own.js';
/** What the server answers: the release now current, whether its page names the tab's own script, and how old that is. */
let server: { release: string; current: boolean; behind: number | 'gone' | 'unsaid' };
let requests: string[];
let visibility: 'visible' | 'hidden';
let stop: (() => void) | undefined;
const reload = vi.fn(), held = vi.fn(() => false);
/** The page as a load of it starts: no state but the tab's storage. */
async function load(): Promise<typeof AppUpdate> {
  stop?.();
  vi.resetModules();
  // Loaded again for each page load the test makes, so not a static import.
  const page = await import('./app-update.js');
  stop = page.watchFrontend(held, reload);
  return page;
}
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const turn = async (to: typeof visibility): Promise<void> => { visibility = to; document.dispatchEvent(new Event('visibilitychange')); await wait(0); };
const PERIOD = 31 * 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  window.sessionStorage.clear();
  document.head.innerHTML = `<script type="module" src="${ENTRY}"></script>`;
  requests = [];
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  server = { release: 'spring', current: true, behind: 0 };
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    requests.push(path);
    if (path !== ENTRY) return new Response(`<script src="${server.current ? ENTRY : '/assets/index-new.js'}"></script>`, { headers: { [FRONTEND_RELEASE_HEADER]: server.release } });
    if (server.behind === 'gone') return new Response(null, { status: 404 });
    return new Response(null, { headers: server.behind === 'unsaid' ? {} : { [FRONTEND_RELEASES_BEHIND_HEADER]: String(server.behind) } });
  }));
});
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); reload.mockReset(); held.mockReset(); document.head.innerHTML = ''; document.body.innerHTML = ''; });

it('knows a newer release once the server has one, and none where a reload would change nothing', async () => {
  const { appUpdate } = await load();
  // A Worker from before the header does not say; a page that names the tab's own script would load it again.
  for (const same of [{ release: 'spring', current: true, behind: 0 }, { release: 'summer', current: false, behind: 'unsaid' }, { release: 'spring', current: true, behind: 'gone' }] satisfies (typeof server)[]) {
    server = same;
    await wait(PERIOD);
    expect(appUpdate.current().release).toBeNull();
  }
  server = { release: 'summer', current: false, behind: 1 };
  await wait(PERIOD);
  expect(appUpdate.current()).toEqual({ release: 'summer', unreadable: false });
  expect(reload).not.toHaveBeenCalled();
});

it('looks on after the contract changed until the frontend that goes with it is there', async () => {
  const { appUpdate } = await load();
  appUpdate.changed();
  await wait(20_000);
  expect(appUpdate.current().release).toBeNull();
  server = { release: 'summer', current: false, behind: 1 };
  await wait(20_000);
  expect(appUpdate.current()).toEqual({ release: 'summer', unreadable: false });
  const asked = requests.length;
  await wait(5 * 60_000);
  expect(requests).toHaveLength(asked);
});

it('loads the newer release once the tab was out of sight for a minute, never while it is looked at or something would be lost', async () => {
  const { appUpdate } = await load();
  server = { release: 'summer', current: false, behind: 1 };
  appUpdate.look();
  await wait(10 * 60_000);
  expect(reload).not.toHaveBeenCalled();
  // A look at another tab.
  await turn('hidden');
  await wait(30_000);
  await turn('visible');
  await wait(5 * 60_000);
  expect(reload).not.toHaveBeenCalled();
  held.mockReturnValue(true);
  await turn('hidden');
  await wait(5 * 60_000);
  expect(reload).not.toHaveBeenCalled();
  held.mockReturnValue(false);
  await wait(20_000);
  expect(reload).toHaveBeenCalledTimes(1);
});

it('does not load again and again when the old page comes back', async () => {
  server = { release: 'summer', current: false, behind: 1 };
  visibility = 'hidden';
  for (const reloads of [1, 1]) {
    const { appUpdate } = await load();
    appUpdate.look();
    await wait(5 * 60_000);
    expect(reload).toHaveBeenCalledTimes(reloads);
  }
  server = { release: 'autumn', current: false, behind: 'gone' };
  await wait(PERIOD);
  expect(reload).toHaveBeenCalledTimes(2);
});

it('holds the reload over a dialog and over words typed outside the message box, until they are gone', () => {
  document.body.innerHTML = '<div data-slot="input-message"><textarea id="message"></textarea></div><input id="name">';
  const end = watchWriting();
  const write = (id: string, value: string): void => {
    const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`)!;
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  };
  // The message box keeps its words itself.
  write('message', 'Bake more rye');
  expect(reloadHeld()).toBe(false);
  write('name', 'Rye');
  expect(reloadHeld()).toBe(true);
  write('name', '');
  expect(reloadHeld()).toBe(false);
  document.body.insertAdjacentHTML('beforeend', '<div role="dialog"></div>');
  expect(reloadHeld()).toBe(true);
  end();
});
