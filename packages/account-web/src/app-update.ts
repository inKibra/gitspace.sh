// Whether the server is on a newer release than this page's bundle. Only a reload recovers, so once seen it stays.
let updated = false;
const listeners = new Set<() => void>();

/** Set once a call sees a server contract that differs from this page's bundle, or an answer the bundle cannot read. */
export const appUpdate = {
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  current: () => updated,
  /** The server is newer than this page: the reload notice shows from now on. */
  seen() {
    if (updated) return;
    updated = true;
    for (const listener of listeners) listener();
  },
};
