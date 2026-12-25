// A workspace pane: the open workspace's view, or one of the last few kept mounted behind it so that going back shows it
// at once (LiveApp). A hidden pane keeps its state, its runtime replica, its transcript and its draft current, and
// nothing else: what only serves the screen (toasts, the address bar's links, focus, listeners on the page, timers,
// reads on a notice) stops while `usePaneActive` is false, and what it missed is made up once when it shows again.
import { createContext, useContext, useEffect, useMemo, useRef, useState, type RefObject } from 'react';

export interface Pane {
  /** The address bar's query while the pane is on screen; null while it is hidden. */
  search: string | null;
  /** The pane's own element, which its document queries stay inside. */
  root: RefObject<HTMLElement | null>;
}

/** Null outside a kept pane: such a view is always on screen, and the whole page is its own. */
export const PaneContext = createContext<Pane | null>(null);

/** Whether this view is on screen. */
export function usePaneActive(): boolean {
  return useContext(PaneContext)?.search !== null;
}

/** The address bar's query as this view's own link; null while its pane is hidden, when the address is another's. */
export function usePaneLink(): URLSearchParams | null {
  const pane = useContext(PaneContext);
  const search = pane ? pane.search : typeof window === 'undefined' ? null : window.location.search;
  return useMemo(() => search === null ? null : new URLSearchParams(search), [search]);
}

/** Where this view looks for its own elements: its pane, since a hidden pane can hold elements of the same name. */
export function usePaneRoot(): () => ParentNode {
  const pane = useContext(PaneContext);
  return useMemo(() => () => pane?.root.current ?? document, [pane?.root]);
}

/** The time, ticking every `ms` while `running` and on screen. */
export function useNow(ms: number, running = true): number {
  const [now, setNow] = useState(() => Date.now());
  const ticking = usePaneActive() && running;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms, ticking]);
  return now;
}

/** Runs `effect` when the view shows again after being hidden, never on its first show. */
export function usePaneReturn(effect: () => void): void {
  const active = usePaneActive();
  const hidden = useRef(false);
  const latest = useRef(effect);
  latest.current = effect;
  useEffect(() => {
    if (!active) { hidden.current = true; return; }
    if (!hidden.current) return;
    hidden.current = false;
    latest.current();
  }, [active]);
}
