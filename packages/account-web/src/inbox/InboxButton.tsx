import { Tooltip } from '@gitspace/ui';
import { Inbox01 } from '@untitledui/icons';
import { STATUS_COLOR } from '../GitSpaceShell.js';
import { useInbox } from './useInbox.js';

/** The rail's second entry: the Inbox, with how many lines wait in it, in every project; active while it is open. */
export function InboxButton({ active, onClick }: { active: boolean; onClick(): void }) {
  const { count } = useInbox(null), label = count ? `Inbox, ${count} need you` : 'Inbox';
  return <Tooltip content={count ? `Inbox · ${count} need you` : 'Inbox'} side="bottom">
    <button type="button" aria-label={label} aria-current={active ? 'page' : undefined} onClick={onClick} data-rail="inbox"
      className={`flex h-7 min-w-7 shrink-0 items-center justify-center gap-1 rounded-lg px-1.5 hover:bg-hover hover:text-foreground ${active ? 'bg-active text-foreground' : 'text-muted-foreground'}`}>
      <Inbox01 width={16} height={16} strokeWidth={1.5} />
      {count ? <span className="flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10.5px] font-semibold tabular-nums leading-none text-white" style={{ background: STATUS_COLOR.orange }}>{count}</span> : null}
    </button>
  </Tooltip>;
}
