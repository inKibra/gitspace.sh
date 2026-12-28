// Whether a newer frontend than this page's is there to load. The page looks for one now and then, and at once when the
// server's contract or the release it runs changes. It loads it by itself while nobody looks at the tab and nothing there
// would be lost (`reload-holds.ts`); to whoever is using it, the line beside their name offers it (`releaseLine`).
import { FRONTEND_RELEASE_HEADER, FRONTEND_RELEASES_BEHIND_HEADER } from '@gitspace/protocol/deployment';

/** `release`: the newer frontend, null while none is known; `unreadable`: a call failed because this page can't read the
 * server any more, so it can't wait for a quiet moment. */
export interface AppUpdate { readonly release: string | null; readonly unreadable: boolean }

const CURRENT: AppUpdate = { release: null, unreadable: false };
let update = CURRENT;
const listeners = new Set<() => void>();
const set = (change: Partial<AppUpdate>): void => {
  update = { ...update, ...change };
  for (const listener of listeners) listener();
};

export const FRONTEND_CHECK_MS = 30 * 60_000;
const TICK_MS = 15_000;
/** How often it looks on after the contract changed: the server is a little ahead of its frontend while a release goes live. */
const HUNTS = 20;
/** How long the tab is out of sight before it reloads: longer than a look at another tab. */
const HIDDEN_MS = 60_000;

let looked = Date.now();
let looking = false;
let hunts = 0;

/** Asks the server whether the page's own entry script is an older release's. */
async function look(): Promise<void> {
  const entry = document.querySelector('script[type="module"][src^="/assets/"]')?.getAttribute('src');
  if (!entry) return;
  const own = await fetch(entry, { method: 'HEAD', cache: 'no-store' });
  // A script no kept release has answers 404. A Worker from before the header says nothing of the age.
  if (own.status !== 404 && !(own.ok && Number(own.headers.get(FRONTEND_RELEASES_BEHIND_HEADER) ?? 0) > 0)) return;
  const page = await fetch('/', { cache: 'no-store' });
  const release = page.headers.get(FRONTEND_RELEASE_HEADER);
  // A page that still names this script would load it again: a reload changes nothing.
  if (!page.ok || release === null || (await page.text()).includes(entry)) return;
  hunts = 0;
  if (release !== update.release) set({ release });
}

export const appUpdate = {
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  current: () => update,
  /** Looks for a newer frontend now. */
  look() {
    if (looking) return;
    looking = true;
    looked = Date.now();
    void look().catch(() => { /* Offline, or the server is restarting: the next look asks again. */ }).finally(() => { looking = false; });
  },
  /** The server's contract is not this page's. Most changes only add to it, and the page goes on. */
  changed() { hunts = HUNTS; appUpdate.look(); },
  /** A call failed because this page is too old to read its answer. */
  unreadable() { if (!update.unreadable) set({ unreadable: true }); appUpdate.changed(); },
};

/** The release this tab last reloaded itself for; it outlives the reload, so one that brings the old page again is not
 * tried twice. */
const RELOADED_KEY = 'gitspace.reloaded-for';
function firstReload(release: string): boolean {
  try {
    if (window.sessionStorage.getItem(RELOADED_KEY) === release) return false;
    window.sessionStorage.setItem(RELOADED_KEY, release);
    return true;
  } catch { return false; }
}

/** Looks for a newer frontend every `FRONTEND_CHECK_MS`, and reloads the page for it once the tab was out of sight for a
 * minute, unless `held` says that something there would be lost. Returns the end of it. */
export function watchFrontend(held: () => boolean, reload: () => void = () => window.location.reload()): () => void {
  let hidden = document.visibilityState === 'hidden' ? Date.now() : null;
  const tick = (): void => {
    if (Date.now() - looked >= (hunts > 0 ? TICK_MS : FRONTEND_CHECK_MS)) {
      if (hunts > 0) hunts--;
      appUpdate.look();
    }
    if (hidden !== null && Date.now() - hidden >= HIDDEN_MS && update.release !== null && !held() && firstReload(update.release)) reload();
  };
  const seen = (): void => { hidden = document.visibilityState === 'hidden' ? Date.now() : null; tick(); };
  const timer = window.setInterval(tick, TICK_MS);
  document.addEventListener('visibilitychange', seen);
  return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', seen); };
}
