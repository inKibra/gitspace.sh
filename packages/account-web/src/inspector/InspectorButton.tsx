import { Button, Tooltip } from '@gitspace/ui';
import { LayoutRight } from '@untitledui/icons';
import { useContext } from 'react';
import { InspectorWaitsContext, type InspectorSection } from './mini-map.js';

/** How much waits for the viewer. */
export function WaitsNumber({ n }: { n: number }) {
  return <span aria-hidden data-waits={n} className="absolute -right-2 -top-1.5 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-orange-600 px-1 text-[10px] font-medium leading-none tabular-nums text-white">{n}</span>;
}

/** The header's button that opens and closes the Inspector. `alone`: the closed Inspector has no card beside the
 * conversation, so the button says how much waits there, and opens at the first of it. */
export function InspectorButton({ open, alone, onToggle, onOpenAt }: { open: boolean; alone: boolean; onToggle(): void; onOpenAt(section: InspectorSection): void }) {
  const { waits } = useContext(InspectorWaitsContext), first = alone ? waits[0] : undefined;
  return <Tooltip content="Inspector" side="bottom"><Button variant="ghost" size="icon-compact" aria-label={first ? `Open Inspector, ${waits.length} for you` : 'Open Inspector'} aria-pressed={open} onClick={() => { if (first) onOpenAt(first.page); else onToggle(); }}>
    <span className="relative flex"><LayoutRight width={16} height={16} strokeWidth={1.5} />{first ? <WaitsNumber n={waits.length} /> : null}</span>
  </Button></Tooltip>;
}
