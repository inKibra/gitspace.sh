import { Tooltip, useSidebar } from '@gitspace/ui';
import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

/** The narrowest the list goes, and how far past it a drag folds the sidebar away (the kit rail's clamp). */
const MIN = 160;
const COLLAPSE_SLOP = 56;

interface Drag { x: number; width: number; last: number; moved: boolean; collapsed: boolean }

/**
 * The sidebar's right edge. Dragged, it resizes the sidebar live, past the kit rail's clamp up to the window's edge:
 * it keeps the width it is released at (`onRelease`), or becomes the Board where that leaves the workspace less than `room`. Dragged well past the narrowest it folds the sidebar away, and a press that never
 * moved folds it too, as the kit rail does. While it moves the width spring is off, so the panel follows the pointer.
 */
export function SidebarEdge({ room, onRelease }: { room: number; onRelease(width: number): void }) {
  const { setIsResizing, setWidth, setOpen, toggleSidebar } = useSidebar();
  const [active, setActive] = useState(false), [opens, setOpens] = useState(false);
  const drag = useRef<Drag | null>(null);
  const down = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const panel = event.currentTarget.closest<HTMLElement>('[data-slot="sidebar"]');
    if (!panel || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, width: panel.offsetWidth, last: panel.offsetWidth, moved: false, collapsed: false };
  };
  const move = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const current = drag.current;
    if (!current) return;
    const raw = current.width + event.clientX - current.x;
    if (!current.moved && Math.abs(raw - current.width) < 4) return;
    if (!current.moved) { current.moved = true; setActive(true); setIsResizing(true); }
    if (raw < MIN - COLLAPSE_SLOP) {
      if (!current.collapsed) { current.collapsed = true; setOpen(false); }
      return;
    }
    if (current.collapsed) { current.collapsed = false; setOpen(true); }
    current.last = Math.max(MIN, Math.min(window.innerWidth, raw));
    setWidth(`${current.last}px`);
    setOpens(window.innerWidth - current.last < room);
  };
  const end = (): Drag | null => {
    const current = drag.current;
    drag.current = null;
    setActive(false);
    setIsResizing(false);
    return current;
  };
  const up = (): void => {
    const current = end();
    if (!current) return;
    if (!current.moved) { toggleSidebar(); return; }
    if (current.collapsed) { setWidth(`${MIN}px`); return; }
    onRelease(current.last);
  };
  // A cancelled pointer (a touch interrupted, capture lost) ends the drag where it stands, folding nothing.
  const cancel = (): void => {
    const current = end();
    if (current?.moved && !current.collapsed) onRelease(current.last);
  };
  return <Tooltip content={<span>{opens && active ? 'Release for the Board' : 'Drag: wider shows more, all the way is the Board'} <kbd className="ml-1 rounded border border-border px-1 font-mono text-[10px]">B</kbd></span>} side="right" followCursor="y" forceOpen={active ? opens : undefined}>
    <div role="separator" aria-orientation="vertical" aria-label="Resize the sidebar; all the way to the right it is the Board" data-sidebar-edge=""
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel}
      className={`absolute inset-y-0 right-0 z-30 w-2 cursor-col-resize touch-none after:absolute after:inset-y-0 after:right-0 after:w-px after:transition-colors after:duration-80 hover:after:bg-foreground/25 ${active ? 'after:bg-[#6B97FF]' : 'after:bg-transparent'}`} />
  </Tooltip>;
}
