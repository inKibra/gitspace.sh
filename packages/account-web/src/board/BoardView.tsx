import { Button, Tooltip, useIcon } from '@gitspace/ui';
import { Columns03 } from '@untitledui/icons';
import { useEffect, useState, type ReactNode } from 'react';
import { STATUS_COLOR } from '../GitSpaceShell.js';
import { ACCENT } from '../sidebar/parts.js';
import { useInboxCount } from '../inbox/index.js';
import type { BoardView } from './location.js';

/** The page's width, following the window. */
export function useViewportWidth(): number {
  const [width, setWidth] = useState(() => typeof window === 'undefined' ? 0 : window.innerWidth);
  useEffect(() => {
    const resize = (): void => setWidth(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  return width;
}

/** The rail's first entry: the Board, with the orange count of what needs the person; active while it is open. */
export function BoardRailButton({ needs, active, onClick }: { needs: number; active: boolean; onClick(): void }) {
  return <Tooltip content={needs ? `Board · ${needs} need you` : 'Board'} side="bottom">
    <button type="button" aria-label={needs ? `Board, ${needs} need you` : 'Board'} aria-current={active ? 'page' : undefined} onClick={onClick} data-rail="board"
      className={`flex h-7 shrink-0 items-center gap-1 rounded-lg pl-1.5 pr-1 hover:bg-hover hover:text-foreground ${active ? 'bg-active text-foreground' : 'text-muted-foreground'}`}>
      <Columns03 width={16} height={16} strokeWidth={1.5} />
      {needs ? <span className="flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10.5px] font-semibold tabular-nums leading-none text-white" style={{ background: STATUS_COLOR.orange }}>{needs}</span> : null}
    </button>
  </Tooltip>;
}

/** The Board entry counting the Inbox's rows (decision 2a), the same count Needs you shows; only under the account's
 * `InboxProvider`. */
export function InboxBoardRailButton({ active, onClick }: { active: boolean; onClick(): void }) {
  return <BoardRailButton needs={useInboxCount(null)} active={active} onClick={onClick} />;
}

/** The board's heading beside the rail: its two views, "Waits for you" and "All work", where the account has an Inbox
 * (`view` null: it hasn't, and the board is all work), and `children`, the view's own. At the right, while a drag widens
 * the list past the snap width, what releasing does; on the whole board (no workspace beside it), Sidebar view, the
 * list again (`onSidebarView`). Beside a workspace, that workspace's own sidebar toggle does it. */
export function BoardHeader({ view, onShow, reflowing, onSidebarView, children }: { view: BoardView | null; onShow(view: BoardView): void; reflowing: boolean; onSidebarView: (() => void) | null; children?: ReactNode }) {
  const PanelLeft = useIcon('panel-left');
  return <div className="flex min-w-0 flex-1 items-center gap-2">
    {view === null ? <span className="flex items-center gap-2 text-[13px] font-semibold text-foreground"><Columns03 width={15} height={15} strokeWidth={1.5} className="shrink-0 text-muted-foreground" />Board</span>
      : <div role="group" aria-label="Board view" className="flex shrink-0 items-center gap-0.5 text-[12.5px] font-medium text-muted-foreground">
        {([['waits', 'Waits for you'], ['all', 'All work']] satisfies [BoardView, string][]).map(([option, label]) => <button key={option} type="button" aria-pressed={view === option} onClick={() => { if (view !== option) onShow(option); }}
          className={`h-7 rounded-lg px-2 ${view === option ? 'bg-active text-foreground' : 'hover:bg-hover hover:text-foreground'}`}>{label}</button>)}
      </div>}
    {children}
    <span className="flex-1" />
    {reflowing ? <span className="shrink-0 rounded-full px-2.5 py-1 text-[11.5px] font-medium text-white" style={{ background: ACCENT }}>Release to show all work</span>
      : onSidebarView ? <Tooltip content="Sidebar view" side="bottom"><Button variant="ghost" size="icon-compact" aria-label="Sidebar view" onClick={onSidebarView}><PanelLeft /></Button></Tooltip> : null}
  </div>;
}
