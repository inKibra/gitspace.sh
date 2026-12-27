// What the workspace page and the closed Inspector's card share: what waits in the Inspector, whether the card is folded and
// which page was open last, as this browser keeps them, and whether the card has a place of its own.
import { createContext, useLayoutEffect, useState, useSyncExternalStore, type RefObject } from 'react';
import type { InspectorPermanentView } from './Inspector.js';

/** Where the Inspector is asked to open. `review`: the Review Guide, or the changed files where there is none; `app`: the
 * apps' tab, at this one. */
export type InspectorSection = InspectorPermanentView | 'review' | { app: string };
/** Something in the Inspector that waits for the viewer. `page`: where a click opens it; `tab`: the page whose icon says so. */
export type InspectorWait = { key: string; text: string; page: InspectorSection; tab: InspectorPermanentView };

/** What waits for the viewer in this workspace's Inspector. `outdated`: the goal changed since the page read it. */
export const InspectorWaitsContext = createContext<{ waits: readonly InspectorWait[]; outdated: boolean }>({ waits: [], outdated: false });

const FOLDED_KEY = 'gitspace.inspector.card-folded';
const foldListeners = new Set<() => void>();
function readFolded(): boolean {
  try { return window.localStorage.getItem(FOLDED_KEY) !== null; } catch { return false; /* private mode */ }
}
function subscribeFolded(listener: () => void): () => void {
  foldListeners.add(listener);
  window.addEventListener('storage', listener);
  return () => { foldListeners.delete(listener); window.removeEventListener('storage', listener); };
}
/** Whether this browser folded the card to the Inspector's icons, in every workspace, until somebody opens it. */
export function useCardFolded(): [boolean, (folded: boolean) => void] {
  const folded = useSyncExternalStore(subscribeFolded, readFolded, () => false);
  return [folded, (next) => {
    try { if (next) window.localStorage.setItem(FOLDED_KEY, 'yes'); else window.localStorage.removeItem(FOLDED_KEY); } catch { /* private mode */ }
    for (const listener of [...foldListeners]) listener();
  }];
}

const PAGE_KEY = 'gitspace.inspector.page:';
/** The id of the page the Inspector showed last in this workspace; null where it was never open. */
export function readLastPage(workspaceId: string): string | null {
  try { return window.localStorage.getItem(`${PAGE_KEY}${workspaceId}`); } catch { return null; /* private mode */ }
}
export function keepLastPage(workspaceId: string, page: InspectorPermanentView): void {
  try { window.localStorage.setItem(`${PAGE_KEY}${workspaceId}`, page); } catch { /* private mode */ }
}

/** At this window width and below the Inspector lies over the conversation (`styles.css`). */
const OVERLAID = 1100;
/** The card's own width, and the narrowest conversation it stands beside. */
const CARD = 212, CONVERSATION = 560;
/** Whether the closed Inspector's card has a place beside the conversation in `content`, the row both stand in. `docked`:
 * the ghosts take their part of that row. A hidden page keeps its answer. */
export function useCardRoom(content: RefObject<HTMLElement | null>, docked: boolean): boolean {
  const [room, setRoom] = useState(false);
  useLayoutEffect(() => {
    const row = content.current;
    if (!row) return;
    const measure = (): void => {
      if (row.clientWidth === 0) return;
      const dock = docked ? row.querySelector<HTMLElement>(':scope > .ghost-dock')?.offsetWidth ?? 0 : 0;
      setRoom(window.innerWidth > OVERLAID && row.clientWidth - dock >= CARD + CONVERSATION);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [content, docked]);
  return room;
}
