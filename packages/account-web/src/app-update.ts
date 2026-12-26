// Whether this page should be reloaded for a newer release: at once when the server's contract is not the page's, and
// quietly when the page's own frontend is more than one release behind, since the server keeps the files of the last two
// former ones only (`FORMER_FRONTENDS` in account-worker) and a part this tab has not loaded yet will soon be gone.
import { FRONTEND_RELEASE_HEADER, FRONTEND_RELEASES_BEHIND_HEADER } from '@gitspace/protocol/deployment';

/** `release`: the frontend that is current while the page's own is old; null for a contract that differs. */
export interface AppUpdate { readonly release: string | null }

let update: AppUpdate | null = null;
const listeners = new Set<() => void>();
const set = (next: AppUpdate): void => {
  update = next;
  for (const listener of listeners) listener();
};

/** The release this tab last offered a reload for; it outlives the reload, so no release is offered twice. */
const OFFERED_KEY = 'gitspace.reload-offered';
function firstOffer(release: string): boolean {
  try {
    if (window.sessionStorage.getItem(OFFERED_KEY) === release) return false;
    window.sessionStorage.setItem(OFFERED_KEY, release);
  } catch { /* Without storage this page's own state still offers each release once. */ }
  return true;
}

export const appUpdate = {
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  current: () => update,
  /** Set once a call sees a server contract that differs from this page's bundle, or an answer the bundle cannot read.
   * Only a reload recovers, so once seen it stays. */
  seen() { if (update === null) set({ release: null }); },
  /** The page's frontend is old, and `release` is current. */
  behind(release: string) {
    if (update !== null && (update.release === null || update.release === release)) return;
    if (firstOffer(release)) set({ release });
  },
};

export const FRONTEND_CHECK_MS = 30 * 60_000;
const FRONTEND_CHECK_TICK_MS = 5 * 60_000;

/** Asks the server how old the page's own entry script is, by the release that serves it. */
async function checkFrontend(): Promise<void> {
  const entry = document.querySelector('script[type="module"][src^="/assets/"]')?.getAttribute('src');
  if (!entry) return;
  const own = await fetch(entry, { method: 'HEAD', cache: 'no-store' });
  // A script no kept release has answers 404. A Worker from before the header says nothing of the age.
  if (own.status !== 404 && !(own.ok && Number(own.headers.get(FRONTEND_RELEASES_BEHIND_HEADER) ?? 0) > 1)) return;
  const page = await fetch('/', { cache: 'no-store' });
  const release = page.headers.get(FRONTEND_RELEASE_HEADER);
  // A page that still names this script would load it again: a reload changes nothing.
  if (!page.ok || release === null || (await page.text()).includes(entry)) return;
  appUpdate.behind(release);
}

/** Checks every `FRONTEND_CHECK_MS` while the page is visible, or when it next is. Returns the end of it. */
export function watchFrontend(): () => void {
  let checked = Date.now();
  const check = (): void => {
    if (document.visibilityState === 'hidden' || Date.now() - checked < FRONTEND_CHECK_MS) return;
    checked = Date.now();
    void checkFrontend().catch(() => { /* Offline, or the server is restarting: the next check asks again. */ });
  };
  const timer = window.setInterval(check, FRONTEND_CHECK_TICK_MS);
  document.addEventListener('visibilitychange', check);
  return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', check); };
}
