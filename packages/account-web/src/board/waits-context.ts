import { createContext, useContext, type PointerEventHandler } from 'react';
import type { InboxSources, Scope } from '../inbox/model.js';
import type { ShownRow, WaitRow } from './waits.js';

/** "Waits for you" while the Board shows it: its rows in the order shown, which of them is open, and how to go on. */
export type Waits = {
  sources: InboxSources;
  scope: Scope;
  now: number;
  /** Whether the account's workspaces have been read. */
  read: boolean;
  rows: readonly ShownRow[];
  /** The rows one goes through, one after the other. */
  todo: readonly ShownRow[];
  /** The open workspace's key, or a project's id for its own agent; null when none is open. */
  open: string | null;
  /** What comes after the open workspace; null when nothing else waits. */
  next: ShownRow | null;
  /** The open workspace was dealt with: `opening`, the next one opens by itself in a moment; otherwise it is offered. */
  done: 'opening' | 'offered' | null;
  openRow(row: WaitRow): void;
  goOn(): void;
  /** Stays in the open workspace: the next one is only offered. */
  stay(): void;
  /** Puts a workspace off, or brings it back (null). Putting the open one off opens the next. */
  putOff(row: WaitRow, later: { until: string | null } | null): Promise<void>;
  /** Somebody's pointer moves over the list: no row comes, goes or moves. */
  still: boolean;
  /** For the element that holds the list, which tells `still`. */
  reading: { onPointerMove: PointerEventHandler; onPointerLeave: PointerEventHandler; onScrollCapture(): void };
};

/** Null while the Board does not show the list. */
export const WaitsContext = createContext<Waits | null>(null);
export function useWaits(): Waits | null {
  return useContext(WaitsContext);
}

/** Told of a workspace (or a project's agent, by the project's id) that took a message, an answer or a retry from this
 * page. Nothing listens outside the account's frame. */
export const TookMessageContext = createContext<(key: string) => void>(() => {});
