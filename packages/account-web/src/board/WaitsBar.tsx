import { Button, Tooltip } from '@gitspace/ui';
import { ChevronLeft } from '@untitledui/icons';
import { closeBeside } from './location.js';
import { useWaits } from './waits-context.js';

/** Where one is in "Waits for you", and Next: over the list, and on a phone over the workspace. Once the open workspace
 * no longer waits it names the next one, which opens by itself after a message; Stay keeps this one. */
export function WaitsBar() {
  const waits = useWaits();
  if (!waits || waits.open === null) return null;
  const { todo, open, next, done } = waits;
  const at = todo.findIndex((row) => row.key === open);
  if (!next && done === null && at < 0) return null;
  return <div data-waits-bar="" className="flex h-8 min-w-0 flex-1 items-center gap-1.5 text-[12px] text-muted-foreground">
    <span role="status" className="min-w-0 flex-1 truncate">
      {done && next ? <>Next: <span className="font-medium text-foreground">{next.name}</span></> : done ? 'Nothing else waits for you' : at < 0 ? `${todo.length} left` : `${at + 1} of ${todo.length}`}
    </span>
    {done === 'opening' ? <Button variant="ghost" size="compact" onClick={waits.stay}>Stay</Button> : null}
    {next ? <Tooltip content={<span>Next <kbd className="ml-1 rounded border border-border px-1 font-mono text-[10px]">J</kbd></span>} side="bottom"><Button variant={done ? 'primary' : 'secondary'} size="compact" aria-label={`Next: ${next.name}`} onClick={waits.goOn}>Next</Button></Tooltip> : null}
  </div>;
}

/** On a phone the workspace fills the page: back to the Board, and on to the next one that waits. */
export function PhoneBoardBar() {
  return <div data-board-bar="" className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-1 md:hidden">
    <button type="button" onClick={closeBeside} className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-lg pl-1 pr-2 text-[13px] font-medium text-foreground hover:bg-hover"><ChevronLeft width={16} height={16} strokeWidth={1.75} />Board</button>
    <WaitsBar />
  </div>;
}
