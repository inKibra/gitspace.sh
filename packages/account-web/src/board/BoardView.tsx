import { Button, Tooltip, useIcon } from '@gitspace/ui';
import { Columns03 } from '@untitledui/icons';
import type { ReactNode } from 'react';

/** The rail's first entry: the Board; active while it is open. */
export function BoardRailButton({ active, onClick }: { active: boolean; onClick(): void }) {
  return <Tooltip content="Board" side="bottom">
    <button type="button" aria-label="Board" aria-current={active ? 'page' : undefined} onClick={onClick} data-rail="board"
      className={`flex size-7 shrink-0 items-center justify-center rounded-lg hover:bg-hover hover:text-foreground ${active ? 'bg-active text-foreground' : 'text-muted-foreground'}`}>
      <Columns03 width={16} height={16} strokeWidth={1.5} />
    </button>
  </Tooltip>;
}

/** At the right of the rail on the Board and in the Inbox: `notice`, what goes on with the release, since the person's name
 * isn't there; then the way back to the list, where there is one beside a workspace. */
export function BoardHeader({ notice, onSidebarView }: { notice: ReactNode; onSidebarView: (() => void) | null }) {
  const PanelLeft = useIcon('panel-left');
  return <div className="flex min-w-0 flex-1 items-center justify-end gap-2">
    {notice}
    {onSidebarView ? <Tooltip content="Sidebar view" side="bottom"><Button variant="ghost" size="icon-compact" aria-label="Sidebar view" onClick={onSidebarView}><PanelLeft /></Button></Tooltip> : null}
  </div>;
}
