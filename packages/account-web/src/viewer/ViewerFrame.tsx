// The one frame everything is seen in: a bar, the same for every kind, and the thing under it. It takes the room it is
// given: beside the conversation, the whole window, or a window of its own. It knows nothing of what it shows.
import { Button, DropdownContent, DropdownMenu, DropdownTrigger, MenuItem, Tooltip, type IconComponent } from '@gitspace/ui';
import { ArrowLeft, ChevronLeft, ChevronRight, DotsHorizontal, Expand06, LinkExternal01, Monitor01, Phone01 } from '@untitledui/icons';
import { useEffect, useRef, type ReactNode } from 'react';
import { glyph } from '../glyph.js';
import { usePaneActive } from '../pane.js';
import type { ViewerRoom } from './room.js';

const WindowGlyph = glyph(LinkExternal01);

/** The width a page is laid out at: a computer's, made smaller to fit, or a phone's. */
export type PageWidth = 'computer' | 'phone';
export interface ViewerMenuItem { label: string; icon: IconComponent; onSelect(): void }

/** Focus here keeps F and the arrow keys: they are typed, or are the control's own. */
const OWN_KEYS = 'input, textarea, select, video, audio, [contenteditable="true"], [role="application"], [role="slider"], [role="menu"], [role="listbox"], [role="tablist"], [role="dialog"], [role="alertdialog"]';

export function ViewerFrame({ name, detail, run, controls, width, menu, windowUrl, room, children }: {
  /** Shown in the bar where no tab names the thing. */
  name: string;
  /** Its address or path, as the name's tooltip. */
  detail?: string;
  /** Where the thing is among those it was opened from. */
  run: { at: number; of: number; onStep(by: 1 | -1): void } | null;
  /** The kind's own controls. */
  controls?: ReactNode;
  /** For a page. */
  width?: { value: PageWidth; onChange(width: PageWidth): void };
  menu?: readonly ViewerMenuItem[];
  /** Opens the thing in a window of its own; null where it has no address. */
  windowUrl: URL | null;
  /** Null where the frame cannot take the window. */
  room: ViewerRoom | null;
  children: ReactNode;
}) {
  const frame = useRef<HTMLElement>(null);
  const active = usePaneActive();
  const whole = room?.whole ?? false;
  const alone = room?.alone ?? false;
  const onStep = run && run.of > 1 ? run.onStep : null;
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (event.key === 'Escape') {
        if (!room || !whole || alone || target?.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="application"]')) return;
        event.preventDefault();
        room.onWhole(false);
        return;
      }
      // The keys are the viewer's while the focus is in it, or nowhere.
      if (target?.closest(OWN_KEYS) || !(target === document.body || (target && frame.current?.contains(target)))) return;
      if (event.key.toLowerCase() === 'f' && room && !alone) { event.preventDefault(); room.onWhole(!whole); }
      else if (onStep && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) { event.preventDefault(); onStep(event.key === 'ArrowRight' ? 1 : -1); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, room, whole, alone, onStep]);
  // The button that changed the room is gone; the keys go on working from the frame.
  const shown = useRef(whole);
  useEffect(() => {
    if (shown.current === whole) return;
    shown.current = whole;
    frame.current?.focus({ preventScroll: true });
  }, [whole]);
  useEffect(() => { if (alone) document.title = `${name} · GitSpace`; }, [alone, name]);
  const items = menu ?? [];
  return <section ref={frame} tabIndex={-1} aria-label={name} data-viewer="" className="@container flex min-h-0 min-w-0 flex-1 flex-col outline-none">
    <div role="toolbar" aria-label={`${name}: view`} className="flex min-h-10 shrink-0 items-center gap-1.5 border-b border-border px-2">
      {whole && !alone && room ? <Button variant="ghost" size="compact" type="button" onClick={() => room.onWhole(false)}><ArrowLeft width={14} height={14} strokeWidth={1.5} />Back</Button> : null}
      {whole ? <strong title={detail} className="min-w-0 max-w-[40%] truncate px-1 text-body font-medium text-foreground">{name}</strong> : null}
      {run && onStep ? <span className="flex shrink-0 items-center">
        <Button variant="ghost" size="icon-compact" type="button" aria-label="Previous" onClick={() => onStep(-1)}><ChevronLeft width={16} height={16} strokeWidth={1.5} /></Button>
        <span aria-live="polite" className="whitespace-nowrap text-caption tabular-nums text-muted-foreground">{run.at + 1} of {run.of}</span>
        <Button variant="ghost" size="icon-compact" type="button" aria-label="Next" onClick={() => onStep(1)}><ChevronRight width={16} height={16} strokeWidth={1.5} /></Button>
      </span> : null}
      {controls}
      {width ? <span role="group" aria-label="Shown as on a" className="flex shrink-0 items-center">
        <Tooltip content="As on a computer" side="bottom"><Button variant="ghost" size="icon-compact" type="button" aria-label="Computer" active={width.value === 'computer'} aria-pressed={width.value === 'computer'} onClick={() => width.onChange('computer')}><Monitor01 width={15} height={15} strokeWidth={1.5} /></Button></Tooltip>
        <Tooltip content="As on a phone" side="bottom"><Button variant="ghost" size="icon-compact" type="button" aria-label="Phone" active={width.value === 'phone'} aria-pressed={width.value === 'phone'} onClick={() => width.onChange('phone')}><Phone01 width={15} height={15} strokeWidth={1.5} /></Button></Tooltip>
      </span> : null}
      <span className="min-w-0 flex-1" />
      {room && !whole ? <Tooltip content="Whole window (F)" side="bottom"><Button variant="ghost" size="icon-compact" type="button" aria-label="Whole window" onClick={() => room.onWhole(true)}><Expand06 width={15} height={15} strokeWidth={1.5} /></Button></Tooltip> : null}
      {items.length || (windowUrl && !alone) ? <DropdownMenu>
        <DropdownTrigger render={<Button variant="ghost" size="icon-compact" type="button" aria-label={`More for ${name}`}><DotsHorizontal width={16} height={16} strokeWidth={1.5} /></Button>} />
        <DropdownContent className="w-[230px]" align="end" sideOffset={4}>
          {windowUrl && !alone ? <MenuItem index={0} icon={WindowGlyph} label="Open in its own window" onSelect={() => { window.open(windowUrl.href, '_blank', 'popup,noopener,width=1100,height=820'); }} /> : null}
          {items.map((item, index) => <MenuItem key={item.label} index={index + (windowUrl && !alone ? 1 : 0)} icon={item.icon} label={item.label} onSelect={item.onSelect} />)}
        </DropdownContent>
      </DropdownMenu> : null}
    </div>
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface-1">{children}</div>
  </section>;
}
