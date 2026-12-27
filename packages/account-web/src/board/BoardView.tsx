import { Button, Tooltip, useIcon } from '@gitspace/ui';
import { Columns03 } from '@untitledui/icons';
import { ACCENT } from '../sidebar/parts.js';

/** The rail's first entry: the Board; active while it is open. */
export function BoardRailButton({ active, onClick }: { active: boolean; onClick(): void }) {
  return <Tooltip content="Board" side="bottom">
    <button type="button" aria-label="Board" aria-current={active ? 'page' : undefined} onClick={onClick} data-rail="board"
      className={`flex size-7 shrink-0 items-center justify-center rounded-lg hover:bg-hover hover:text-foreground ${active ? 'bg-active text-foreground' : 'text-muted-foreground'}`}>
      <Columns03 width={16} height={16} strokeWidth={1.5} />
    </button>
  </Tooltip>;
}

/** What stands beside the rail on the board and on the Inbox, which names itself (`title` null). At the right, while a
 * drag widens the list past the snap width, what releasing does; else the way back to the list (`onSidebarView`). */
export function BoardHeader({ title, reflowing, onSidebarView }: { title: string | null; reflowing: boolean; onSidebarView: (() => void) | null }) {
  const PanelLeft = useIcon('panel-left');
  return <div className="flex min-w-0 flex-1 items-center gap-2">
    {title === null ? null : <span className="flex items-center gap-2 text-[13px] font-semibold text-foreground"><Columns03 width={15} height={15} strokeWidth={1.5} className="shrink-0 text-muted-foreground" />{title}</span>}
    <span className="flex-1" />
    {reflowing ? <span className="shrink-0 rounded-full px-2.5 py-1 text-[11.5px] font-medium text-white" style={{ background: ACCENT }}>Release to show the board</span>
      : onSidebarView ? <Tooltip content="Sidebar view" side="bottom"><Button variant="ghost" size="icon-compact" aria-label="Sidebar view" onClick={onSidebarView}><PanelLeft /></Button></Tooltip> : null}
  </div>;
}
