// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"handleDisabledFileLoadingAsSuccess":true}}
import { FRONTEND_RELEASE_HEADER, FRONTEND_RELEASES_BEHIND_HEADER } from '@gitspace/protocol/deployment';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as AppUpdate from './app-update.js';

const ENTRY = '/assets/index-own.js';
/** What the server answers: the release now current, whether its page names the tab's own script, and how old that is. */
let server: { release: string; current: boolean; behind: number | 'gone' | 'unsaid' };
let requests: string[];
let stop: (() => void) | undefined;
/** The page as a load of it starts: no state but the tab's storage. */
async function load(): Promise<typeof AppUpdate> {
  stop?.();
  vi.resetModules();
  // Loaded again for each page load the test makes, so not a static import.
  const page = await import('./app-update.js');
  stop = page.watchFrontend();
  return page;
}
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const PERIOD = 35 * 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  window.sessionStorage.clear();
  document.head.innerHTML = `<script type="module" src="${ENTRY}"></script>`;
  requests = [];
  server = { release: 'spring', current: true, behind: 0 };
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    requests.push(path);
    if (path !== ENTRY) return new Response(`<script src="${server.current ? ENTRY : '/assets/index-new.js'}"></script>`, { headers: { [FRONTEND_RELEASE_HEADER]: server.release } });
    if (server.behind === 'gone') return new Response(null, { status: 404 });
    return new Response(null, { headers: server.behind === 'unsaid' ? {} : { [FRONTEND_RELEASES_BEHIND_HEADER]: String(server.behind) } });
  }));
});
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); document.head.innerHTML = ''; });

it('offers a reload once the tab’s frontend is neither the current one nor the one before', async () => {
  const { appUpdate } = await load();
  await wait(PERIOD);
  expect(appUpdate.current()).toBeNull();
  server = { release: 'summer', current: false, behind: 1 };
  await wait(PERIOD);
  expect(appUpdate.current()).toBeNull();
  // A Worker from before the header does not say.
  server = { release: 'autumn', current: false, behind: 'unsaid' };
  await wait(PERIOD);
  expect(appUpdate.current()).toBeNull();
  server.behind = 2;
  await wait(PERIOD);
  expect(appUpdate.current()).toEqual({ release: 'autumn' });
});

it('offers no release twice, also when a reload loads the old page again, and offers the next one', async () => {
  server = { release: 'autumn', current: false, behind: 2 };
  const first = await load();
  await wait(PERIOD);
  expect(first.appUpdate.current()).toEqual({ release: 'autumn' });
  const again = await load();
  expect(again.appUpdate.current()).toBeNull();
  await wait(PERIOD);
  expect(again.appUpdate.current()).toBeNull();
  server = { release: 'winter', current: false, behind: 'gone' };
  await wait(PERIOD);
  expect(again.appUpdate.current()).toEqual({ release: 'winter' });
});

it('stays quiet when a reload would change nothing, and while the page is hidden', async () => {
  // The page served now names the tab's own script, whatever the age says.
  server = { release: 'spring', current: true, behind: 'gone' };
  const { appUpdate } = await load();
  await wait(PERIOD);
  expect(requests).toEqual([ENTRY, '/']);
  expect(appUpdate.current()).toBeNull();
  server = { release: 'autumn', current: false, behind: 2 };
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await wait(4 * PERIOD);
  expect(requests).toHaveLength(2);
  visibility.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  await wait(0);
  expect(appUpdate.current()).toEqual({ release: 'autumn' });
});

it('keeps the notice of a contract that differs, which only a reload ends', async () => {
  const { appUpdate } = await load();
  appUpdate.seen();
  server = { release: 'autumn', current: false, behind: 2 };
  await wait(PERIOD);
  expect(appUpdate.current()).toEqual({ release: null });
});
