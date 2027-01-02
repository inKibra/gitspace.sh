// A computer of the workspace that went offline or came back. Conversations have a notice for each time until rc.197; since
// then their agent is told once, with what else changed around it.
import type { TranscriptItem } from '@gitspace/blocks';
import { parseAt } from './time.js';

const NOTICE = /^Machine (.+?) (?:(went offline)\. Commands on it fail|is back online; commands)/u;
export interface Presence { machine: string; away: boolean }
/** One time a computer was offline; `from` or `to` null where the conversation doesn't say. */
export interface Absence { machine: string; from: Date | null; to: Date | null }

/** What a notice says of a computer; null for any other item. */
export function presenceOf(item: TranscriptItem): Presence | null {
  if (item.type !== 'interruption' || item.reason !== 'machine') return null;
  const said = NOTICE.exec(item.detail ?? '');
  return said?.[1] === undefined ? null : { machine: said[1], away: said[2] !== undefined };
}

/** What notices in a row say together: how each computer is after the last, and every time one was offline, in order. */
export function absencesOf(items: readonly TranscriptItem[]): { now: Presence[]; absences: Absence[] } {
  const now = new Map<string, Presence>(), open = new Map<string, Absence>(), absences: Absence[] = [];
  for (const item of items) {
    const presence = presenceOf(item);
    if (!presence || item.type !== 'interruption') continue;
    const { machine, away } = presence, at = parseAt(item.at), left = open.get(machine);
    now.set(machine, presence);
    if (!away && left) {
      left.to = at;
      open.delete(machine);
      continue;
    }
    const absence: Absence = away ? { machine, from: at, to: null } : { machine, from: null, to: at };
    if (away) open.set(machine, absence);
    absences.push(absence);
  }
  return { now: [...now.values()], absences };
}
