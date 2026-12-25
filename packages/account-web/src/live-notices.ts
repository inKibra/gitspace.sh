import { useEffect, useRef, useState } from 'react';
import { liveKeyId, liveKeySchema, MAX_LIVE_SUBSCRIPTIONS, type LiveKey, type LiveNotice } from '@gitspace/protocol/live-notice';
import type { StreamEvent } from '@gitspace/protocol-sync';
import { usePaneActive, usePaneReturn } from './pane.js';
import type { SynchronizationSource } from './synchronization.js';

/** `null`: the socket (re)opened, so notices sent while it was down are lost and every watcher refetches.
 * `firstSocket`: this is the tab's first socket, so every watcher's first read was issued before it opened. */
type NoticeListener = (version: number | null, firstSocket: boolean) => void;
type LiveRead<T> = (after: number | null, signal: AbortSignal) => Promise<{ status: 'ok'; value: readonly StreamEvent<T>[] } | { status: 'error'; error: Error }>;
/** What the subscriptions use of the account directory socket: its state and text frames. */
interface LiveSocket { readonly readyState: number; send(message: string): void }
/** The tab's subscriptions, multiplexed over whichever account directory socket is open, and the workspace the tab shows,
 * which the person's presence reports. Keys and the workspace outlive sockets. */
export class LiveNotices {
  private readonly watched = new Map<string, { key: LiveKey; listeners: Set<NoticeListener> }>();
  private socket: LiveSocket | null = null;
  private opened = false;
  private where: string | null = null;

  /** Throws on a key the account refuses: one invalid key in a subscription closes the tab's directory socket, so on
   * every reconnect it would cut every other key's notices too. */
  watch(key: LiveKey, listener: NoticeListener): () => void {
    liveKeySchema.parse(key);
    const id = liveKeyId(key);
    let entry = this.watched.get(id);
    if (!entry) {
      entry = { key, listeners: new Set() };
      this.watched.set(id, entry);
      this.send('subscribe', [key]);
    }
    entry.listeners.add(listener);
    return () => {
      const current = this.watched.get(id);
      if (!current?.listeners.delete(listener) || current.listeners.size > 0) return;
      this.watched.delete(id);
      this.send('unsubscribe', [current.key]);
    };
  }

  /** The socket is open: subscribe every watched key again, have every watcher refetch, and report the workspace shown. */
  attach(socket: LiveSocket): void {
    this.socket = socket;
    const firstSocket = !this.opened;
    this.opened = true;
    const keys = [...this.watched.values()].map(entry => entry.key);
    for (let start = 0; start < keys.length; start += MAX_LIVE_SUBSCRIPTIONS) this.send('subscribe', keys.slice(start, start + MAX_LIVE_SUBSCRIPTIONS));
    for (const entry of [...this.watched.values()]) for (const listener of [...entry.listeners]) listener(null, firstSocket);
    if (this.where !== null) this.sendWhere();
  }

  /** The workspace the tab shows now; null on a page without one. */
  reportWhere(workspace: string | null): void {
    if (workspace === this.where) return;
    this.where = workspace;
    this.sendWhere();
  }

  detach(socket: LiveSocket): void {
    if (this.socket === socket) this.socket = null;
  }

  receive(notice: LiveNotice): void {
    const entry = this.watched.get(liveKeyId(notice));
    for (const listener of [...entry?.listeners ?? []]) listener(notice.version, false);
  }

  private send(type: 'subscribe' | 'unsubscribe', keys: LiveKey[]): void {
    // 1 = OPEN. A closed or connecting socket learns every key on `attach`.
    if (this.socket?.readyState === 1 && keys.length > 0) this.socket.send(JSON.stringify({ type, keys }));
  }

  private sendWhere(): void {
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify({ type: 'presence', workspace: this.where }));
  }
}

export const liveNotices = new LiveNotices();

/** Yields once now, then once per burst of notices for `keys` or socket reopen, and once after `fallbackMs` passes
 * without either when it names a wait: a reader that must not stall on one lost notice. Notices arriving while the
 * consumer works between yields queue exactly one more yield: one refetch in flight plus at most one more.
 * `repeatOnFirstSocket: false` does not yield when the tab's first socket opens: the read that yield would repeat was
 * issued moments before, and a change between that read and the subscription arrives with its key's next notice. */
export async function* liveTicks(keys: readonly LiveKey[], signal: AbortSignal, notices: LiveNotices = liveNotices, fallbackMs: () => number | null = () => null, repeatOnFirstSocket = true): AsyncGenerator<void> {
  let pending = true;
  let wake: (() => void) | null = null;
  const notify = () => { pending = true; wake?.(); };
  const stops = keys.map(key => notices.watch(key, (version, firstSocket) => { if (version !== null || !firstSocket || repeatOnFirstSocket) notify(); }));
  signal.addEventListener('abort', notify);
  try {
    while (!signal.aborted) {
      if (!pending) {
        const ready = Promise.withResolvers<void>();
        wake = ready.resolve;
        const wait = fallbackMs();
        const fallback = wait === null ? undefined : setTimeout(notify, wait);
        await ready.promise;
        clearTimeout(fallback);
        wake = null;
        continue;
      }
      pending = false;
      yield;
    }
  } finally {
    signal.removeEventListener('abort', notify);
    for (const stop of stops) stop();
  }
}

/** Cursors for state reads: increasing across every source, so a newer read always replaces an older one. */
let stateCursor = 0;
/** A resource whose current state is read again on every notice burst for `keys`; nothing is replayed.
 * `repeatOnFirstSocket` as for `liveTicks`. */
export function liveState<T>(resource: string, keys: readonly LiveKey[], read: (signal: AbortSignal) => Promise<{ status: 'ok'; value: T } | { status: 'error'; error: Error }>, notices: LiveNotices = liveNotices, repeatOnFirstSocket = true): SynchronizationSource<T> {
  return async function* (_after, signal) {
    for await (const _tick of liveTicks(keys, signal, notices, () => null, repeatOnFirstSocket)) {
      const result = await read(signal);
      if (signal.aborted) return;
      if (result.status === 'error') {
        yield result;
        return;
      }
      const cursor = ++stateCursor;
      yield { status: 'ok', value: { type: 'snapshot', resource, cursor, revision: cursor, previous: null, value: result.value } };
    }
  };
}

/** A count of `key`'s notices (and socket reopens) since mount; `null` until the first. A null key watches nothing. While
 * the view's pane is hidden the count stands still, then moves once for everything that came. */
export function useLiveChanges(key: LiveKey | null, notices: LiveNotices = liveNotices): number | null {
  const [count, setCount] = useState<number | null>(null);
  const id = key ? liveKeyId(key) : null;
  const active = useRef(true);
  active.current = usePaneActive();
  const missed = useRef(false);
  useEffect(() => {
    missed.current = false;
    return key ? notices.watch(key, () => {
      if (active.current) setCount(previous => (previous ?? 0) + 1);
      else missed.current = true;
    }) : undefined;
  }, [id, notices]);
  usePaneReturn(() => {
    if (!missed.current) return;
    missed.current = false;
    setCount(previous => (previous ?? 0) + 1);
  });
  return count;
}

/** A synchronized resource read with a cursor query: refetched after its cursor on every notice burst for `keys`. */
export function liveSource<T>(keys: readonly LiveKey[], read: LiveRead<T>, notices: LiveNotices = liveNotices): SynchronizationSource<T> {
  return async function* (after, signal) {
    let cursor = after;
    for await (const _tick of liveTicks(keys, signal, notices)) {
      const result = await read(cursor, signal);
      if (signal.aborted) return;
      if (result.status === 'error') {
        yield result;
        return;
      }
      if (result.value.length === 0) yield { status: 'open' };
      for (const event of result.value) {
        yield { status: 'ok', value: event };
        cursor = event.cursor;
      }
    }
  };
}
