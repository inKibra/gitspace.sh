import type { TranscriptItem } from '@gitspace/blocks';
import { badgeColors } from '@gitspace/ui';
import { ChevronRight } from '@untitledui/icons';
import { Fragment } from 'react';
import { absencesOf } from './presence.js';
import { ItemTime, parseAt, shortDay, shortTime } from './time.js';
import { duration } from './ToolGroup.js';

/** Computers that went offline and came back, as one quiet line: how each is after the last notice and how often it was
 * gone. Every time unfolds when clicked. The line's own time names the year, so a day names one only where it differs. */
export function PresenceRow({ items }: { items: readonly TranscriptItem[] }) {
  const { now, absences } = absencesOf(items), last = items.at(-1), at = last?.type === 'interruption' ? last.at : undefined, end = parseAt(at) ?? undefined;
  const first = absences[0]?.from ?? absences[0]?.to ?? null, dayAndTime = (date: Date): string => `${shortDay(date, end)} · ${shortTime(date, date)}`;
  const says = <>{now.map(({ machine, away }, index) => <Fragment key={machine}>{index ? ', ' : ''}<span className="font-medium text-foreground/80">{machine}</span> {away ? 'is offline' : 'is back online'}</Fragment>)}</>;
  return <div data-presence className="flex min-w-0 items-start gap-2 px-1 text-caption text-muted-foreground">
    <span className="status-dot mt-1 shrink-0" style={{ color: now.every(({ away }) => !away) ? badgeColors.green : badgeColors.gray }} />
    {absences.length < 2 ? <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{says}</span>
      : <details className="group/presence min-w-0 flex-1"><summary className="flex cursor-pointer list-none items-start gap-1 hover:text-foreground [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 [overflow-wrap:anywhere]">{says} · {now.every(({ away }) => away) ? '' : 'offline '}{absences.length} times{first ? ` since ${shortDay(first, end)}` : ''}</span>
        <ChevronRight width={14} height={14} strokeWidth={1.5} aria-hidden className="mt-0.5 shrink-0 transition-transform duration-80 group-open/presence:rotate-90" />
      </summary>
        <ul className="mt-1 max-h-60 overflow-auto tabular-nums">{absences.map(({ machine, from, to }, index) => <li key={index} className="flex min-w-0 flex-wrap gap-x-3 py-0.5">
          {now.length > 1 ? <span className="min-w-0 truncate">{machine}</span> : null}
          <span>{from ? to ? `${dayAndTime(from)} – ${shortTime(to, from)}` : `since ${dayAndTime(from)}` : to ? `until ${dayAndTime(to)}` : ''}</span>
          {from && to ? <span className="opacity-70">{duration(to.getTime() - from.getTime())}</span> : null}
        </li>)}</ul>
      </details>}
    <ItemTime at={at} className="mt-px" />
  </div>;
}
