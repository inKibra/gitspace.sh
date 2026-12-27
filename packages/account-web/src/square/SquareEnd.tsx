// Where the square stands when a page has no room beside its list: the page puts `<SquareEnd />` last in the list, and the
// square, mounted once for the whole app, draws itself there.
import { useEffect, useRef, useSyncExternalStore } from 'react';

let end: HTMLElement | null = null;
const listeners = new Set<() => void>();
function setEnd(next: HTMLElement | null): void {
  end = next;
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
/** The page's place at the end of its list, or null on a page that has none. */
export const useSquareEnd = (): HTMLElement | null => useSyncExternalStore(subscribe, () => end, () => null);

export function SquareEnd() {
  const element = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const own = element.current;
    setEnd(own);
    return () => { if (end === own) setEnd(null); };
  }, []);
  return <div ref={element} data-square-end="" className="empty:hidden" />;
}
