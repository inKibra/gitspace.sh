// Opens a visual full-screen: a map, a diagram or a block. Pressing the visual anywhere that is not one of its own
// controls, or its expand button (shown on hover and focus), opens a dialog titled with the visual's label; Esc, the
// close button and the backdrop close it. A diagram or map ('zoom') shows at its natural size in a view that pans and
// zooms (viewer/PanZoom.tsx). A block ('fill') draws again at the dialog's size. Where the visual is a block of a
// message, its comments are in a panel beside it (comments/LightboxComments.tsx).
import { Button, Dialog, DialogContent, DialogTitle } from '@gitspace/ui';
import { Maximize01 } from '@untitledui/icons';
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { LightboxComments } from './comments/LightboxComments.js';
import { PanZoom } from './viewer/PanZoom.js';

/** How long a press waits to see whether it is the first click of a double or triple click (selecting text). */
const PRESS_OPEN_MS = 300;
/** Pressing one of these inside a visual does what it does instead of opening the lightbox. */
const CONTROLS = 'a, button, input, select, textarea, label, summary, [role="button"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="option"], [role="slider"], [contenteditable="true"]';

/** A visual that opens full-screen. `children` is the visual in place; `expanded`, when given, is what the dialog shows
 * (given a way to close it); else it shows `children` again. `actions` show beside the expand button. */
export function Lightbox({ label, mode, children, expanded, actions, className = '' }: {
  /** Names the visual: the dialog's title and the expand button's label. */
  label: string;
  /** 'zoom' pans and zooms the visual at its natural size; 'fill' draws it again at the dialog's size. */
  mode: 'zoom' | 'fill';
  children: ReactNode;
  expanded?: ReactNode | ((close: () => void) => ReactNode);
  actions?: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const pending = useRef<number | null>(null);
  useEffect(() => () => { if (pending.current !== null) window.clearTimeout(pending.current); }, []);
  // A press opens the visual once it is clearly a single click: a double or triple click selects text (to comment on
  // it) and cancels it, as does a selection made by the time it would open.
  const press = (event: MouseEvent<HTMLDivElement>): void => {
    if (pending.current !== null) { window.clearTimeout(pending.current); pending.current = null; }
    const target = event.target;
    // A press inside the dialog reaches here through React's tree, not the page's; it is the dialog's own.
    if (event.defaultPrevented || !(target instanceof Element) || !event.currentTarget.contains(target)) return;
    const control = target.closest(CONTROLS);
    if ((control && event.currentTarget.contains(control)) || window.getSelection()?.toString() || event.detail > 1) return;
    pending.current = window.setTimeout(() => {
      pending.current = null;
      if (!window.getSelection()?.toString()) setOpen(true);
    }, PRESS_OPEN_MS);
  };
  const shown = typeof expanded === 'function' ? expanded(() => setOpen(false)) : expanded ?? children;
  return <div data-lightbox={label} className={`group/lightbox relative min-w-0 ${className}`}>
    <div className="cursor-zoom-in" onClick={press}>{children}</div>
    <div className="absolute right-2 top-2 z-10 flex items-center gap-1 opacity-0 transition-opacity group-focus-within/lightbox:opacity-100 group-hover/lightbox:opacity-100 [@media(hover:none)]:gap-3">
      {actions}
      <Button variant="secondary" size="icon-compact" type="button" aria-label={`Expand ${label}`} aria-haspopup="dialog" onClick={() => setOpen(true)}><Maximize01 width={14} height={14} /></Button>
    </div>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent size="lg" data-lightbox-dialog={mode} className="flex h-[calc(100dvh-2rem)] !max-w-[calc(100vw-2rem)] flex-col gap-2 overflow-hidden p-4">
        <DialogTitle className="pr-10">{label}</DialogTitle>
        <LightboxComments>{mode === 'zoom' ? <PanZoom label={label}>{shown}</PanZoom> : <div className="min-h-0 flex-1 overflow-auto">{shown}</div>}</LightboxComments>
      </DialogContent>
    </Dialog>
  </div>;
}
