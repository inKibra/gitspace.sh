import type {
  TranscriptContentPage,
  TranscriptContentRequest,
  TranscriptPage,
  TranscriptPageRequest,
  TranscriptRow,
} from '@gitspace/blocks';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePaneActive } from './pane.js';
import { rpcErrorMessage } from './rpc-error-message.js';
import type { SavedCopy } from './first-paint-cache.js';
import {
  EMPTY_TRANSCRIPT_CACHE,
  mergeTranscriptPage,
  savedTranscript,
  type SavedTranscript,
  type TranscriptHistoryCache,
  type TranscriptViewport,
} from './transcriptHistoryCache.js';

export interface TranscriptHistorySource {
  /** Changes only when the workspace, session, or live/checkpoint source changes. */
  key: string;
  /** Invalidations coalesce without starving a page already in flight. */
  revision: unknown;
  /** Follows `revision` while the view's pane is hidden too, so the rows are current when it shows; else it catches up
   * then. */
  whileHidden?: true;
  page(request: TranscriptPageRequest, signal: AbortSignal): Promise<TranscriptPage>;
  content(request: TranscriptContentRequest, signal: AbortSignal): Promise<TranscriptContentPage>;
  /** This browser's saved copy: shown until the first page answers, then replaced by pages and kept current. */
  saved?: SavedCopy<SavedTranscript>;
}

export interface TranscriptHistory {
  rows: readonly TranscriptRow[];
  generation: string | null;
  /** A new object requests a scroll after an explicit jump has loaded; `flash` marks the row a jump to an ordinal landed
   * on, for the reader to see. */
  navigation: { rowId: string | null; flash?: true } | null;
  loading: boolean;
  initialLoading: boolean;
  error: string | null;
  /** `rows` are this browser's saved copy and no page has answered yet: not the live transcript. */
  saved: boolean;
  refresh(): void;
  hasBefore: boolean;
  hasAfter: boolean;
  total: number;
  loadOlder(): void;
  loadNewer(): void;
  jumpToLatest(): void;
  jumpToRow(id: string): void;
  /** Scrolls to the first row at or after `ordinal` (`entry * 1024 + n`) and flashes it. */
  jumpToOrdinal(ordinal: number): void;
  setViewport(firstId: string | null, lastId: string | null, following: boolean): void;
  content(rowId: string, offset: number, signal: AbortSignal): Promise<TranscriptContentPage>;
  executionPage(executionId: string, request: TranscriptPageRequest, signal: AbortSignal): Promise<TranscriptPage>;
}

/** The source's revision moves on every commit in the workspace (several a second while an agent writes); it reloads
 * the transcript at most this often. What the reader asks for (older or newer rows, the latest, a retry) loads at once. */
const ACTIVITY_RELOAD_MS = 1000;

type Navigation = 'older' | 'newer' | 'latest' | { rowId: string } | { ordinal: number };
interface HistorySession {
  identity: { key: string | null };
  refresh(): void;
  /** The source changed: reloads now, or once at the end of the current throttle interval. */
  activity(): void;
  navigate(destination: Navigation): void;
  setViewport(firstId: string | null, lastId: string | null, following: boolean): void;
  content(rowId: string, offset: number, signal: AbortSignal): Promise<TranscriptContentPage>;
  executionPage(executionId: string, request: TranscriptPageRequest, signal: AbortSignal): Promise<TranscriptPage>;
  /** Shows a saved copy read after mount, unless a page or another copy is already shown. */
  adopt(cache: TranscriptHistoryCache): void;
}
interface HistoryState {
  identity: HistorySession['identity'];
  cache: TranscriptHistoryCache;
  navigation: TranscriptHistory['navigation'];
  loading: boolean;
  hasSnapshot: boolean;
  error: string | null;
  saved: boolean;
}

/** Retains only a bounded, contiguous window; full content is fetched separately. */
export function useTranscriptHistory(source: TranscriptHistorySource | null, initialPosition?: { generation: string | null; rowId: string | null }): TranscriptHistory {
  const identity = useMemo(() => ({ key: source?.key ?? null }), [source?.key]);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const session = useRef<HistorySession | null>(null);
  // The saved copy is drawn in the first render: in memory when this workspace opened the page, else read once mounted.
  const [loadedCopy, setLoadedCopy] = useState<{ identity: HistorySession['identity']; saved: SavedTranscript } | null>(null);
  const restored = useMemo(() => {
    const saved = loadedCopy?.identity === identity ? loadedCopy.saved : sourceRef.current?.saved?.read();
    return saved ? mergeTranscriptPage(EMPTY_TRANSCRIPT_CACHE, saved, { generation: null, before: null, after: null, around: null }, { firstId: null, lastId: null, following: true }, true) : null;
  }, [identity, loadedCopy]);
  const restoredRef = useRef(restored);
  restoredRef.current = restored;
  const [state, setState] = useState<HistoryState>({ identity, cache: restored ?? EMPTY_TRANSCRIPT_CACHE, navigation: null, loading: source !== null, hasSnapshot: false, error: null, saved: restored !== null });
  const initial = useRef(initialPosition);
  const refresh = useCallback(() => {
    if (session.current?.identity === identity) session.current.refresh();
  }, [identity]);
  const loadOlder = useCallback(() => {
    if (session.current?.identity === identity) session.current.navigate('older');
  }, [identity]);
  const loadNewer = useCallback(() => {
    if (session.current?.identity === identity) session.current.navigate('newer');
  }, [identity]);
  const jumpToLatest = useCallback(() => {
    if (session.current?.identity === identity) session.current.navigate('latest');
  }, [identity]);
  const jumpToRow = useCallback((id: string) => {
    if (session.current?.identity === identity) session.current.navigate({ rowId: id });
  }, [identity]);
  // The view's own effects run before this hook's: a link followed on the first render waits for the session to start.
  const waitingJump = useRef<{ identity: HistorySession['identity']; ordinal: number } | null>(null);
  const jumpToOrdinal = useCallback((ordinal: number) => {
    if (session.current?.identity === identity) session.current.navigate({ ordinal });
    else waitingJump.current = { identity, ordinal };
  }, [identity]);
  const setViewport = useCallback((firstId: string | null, lastId: string | null, following: boolean) => {
    if (session.current?.identity === identity) session.current.setViewport(firstId, lastId, following);
  }, [identity]);
  const content = useCallback(async (rowId: string, offset: number, signal: AbortSignal) => {
    if (session.current?.identity !== identity) throw new DOMException('Transcript source changed', 'AbortError');
    return session.current.content(rowId, offset, signal);
  }, [identity]);
  const executionPage = useCallback(async (executionId: string, request: TranscriptPageRequest, signal: AbortSignal) => {
    if (session.current?.identity !== identity) throw new DOMException('Transcript source changed', 'AbortError');
    return session.current.executionPage(executionId, request, signal);
  }, [identity]);

  useEffect(() => {
    if (!sourceRef.current) return;
    let active = true;
    const savedCache = restoredRef.current;
    let cache = savedCache ?? { ...EMPTY_TRANSCRIPT_CACHE, generation: initial.current?.generation ?? null };
    let saved = savedCache !== null;
    let viewport: TranscriptViewport = savedCache ? { firstId: null, lastId: null, following: true } : { firstId: initial.current?.rowId ?? null, lastId: initial.current?.rowId ?? null, following: !initial.current?.rowId };
    let controller: AbortController | null = null;
    const contentControllers = new Set<AbortController>();
    let requested = false;
    let hasSnapshot = false;
    let error: string | null = null;
    let pendingNavigation: Navigation | null = null;
    let navigation: TranscriptHistory['navigation'] = null;
    let viewportRefreshRequested = false;
    let lastViewportRefresh: { generation: string | null; revision: number; anchor: string } | null = null;
    let activityPending = false;
    let lastActivityLoad = Number.NEGATIVE_INFINITY;

    const load = async (request: TranscriptPageRequest, replace: boolean, landing?: number): Promise<void> => {
      const currentSource = sourceRef.current;
      if (!active || currentSource?.key !== identity.key) return;
      const current = new AbortController();
      controller = current;
      setState({ identity, cache, navigation, loading: true, hasSnapshot, error, saved });
      try {
        const page = await currentSource.page(request, current.signal);
        if (!active || current.signal.aborted || controller !== current || sourceRef.current?.key !== identity.key) return;
        const generationChanged = cache.generation !== null && cache.generation !== page.generation;
        if (generationChanged) {
          for (const pending of contentControllers) pending.abort();
          viewport = { firstId: null, lastId: null, following: true };
        }
        // A reader can leave follow mode while a latest-page refresh is in
        // flight. Do not replace their now-visible window with a distant tail.
        const movedAnchor = !replace && !generationChanged && !viewport.following
          && request.before === null && request.after === null && request.around !== viewport.firstId
          && cache.rows.some((row) => row.id === viewport.firstId)
          && !page.rows.some((row) => cache.rows.some((previous) => previous.id === row.id));
        if (movedAnchor) requested = true;
        else cache = mergeTranscriptPage(cache, page, request, viewport, replace || generationChanged);
        if (replace || generationChanged) {
          // A jump to an ordinal lands on the first row at or after it, whatever its ID.
          const landed = landing === undefined || generationChanged ? null : page.rows.find((row) => row.ordinal >= landing)?.id ?? null;
          if (landed !== null) viewport = { firstId: landed, lastId: landed, following: false };
          navigation = landed !== null ? { rowId: landed, flash: true } : { rowId: generationChanged ? null : request.around };
        }
        hasSnapshot = true;
        saved = false;
        error = null;
        const copy = savedTranscript(cache);
        if (copy) currentSource.saved?.write(copy);
      } catch (cause) {
        if (!active || current.signal.aborted || controller !== current || sourceRef.current?.key !== identity.key) return;
        error = rpcErrorMessage(cause, 'Read transcript history');
      }
      if (!active || current.signal.aborted || controller !== current) return;
      controller = null;
      pendingNavigation = null;
      setState({ identity, cache, navigation, loading: requested, hasSnapshot, error, saved });
      if (requested) invalidate();
      else if (viewportRefreshRequested) {
        viewportRefreshRequested = false;
        refreshStaleViewport();
      }
    };
    // A reload holds the reader's place by the row at the top of what they see, with its ordinal, so the server reads
    // that row's window at once.
    const invalidate = (): void => {
      requested = true;
      if (controller) return;
      requested = false;
      const anchor = viewport.firstId ?? cache.rows[0]?.id ?? null;
      const ordinal = cache.rows.find((row) => row.id === anchor)?.ordinal;
      void load({ generation: cache.generation, before: null, after: null, around: viewport.following ? null : anchor, ...(viewport.following || ordinal === undefined ? {} : { aroundOrdinal: ordinal }) }, false);
    };
    const activity = (): void => {
      if (activityPending) return;
      const wait = lastActivityLoad + ACTIVITY_RELOAD_MS - Date.now();
      if (wait <= 0) {
        lastActivityLoad = Date.now();
        invalidate();
        return;
      }
      activityPending = true;
      setTimeout(() => {
        activityPending = false;
        if (!active) return;
        lastActivityLoad = Date.now();
        invalidate();
      }, wait);
    };
    const refreshStaleViewport = (): void => {
      const first = cache.rows.findIndex((row) => row.id === viewport.firstId);
      const last = cache.rows.findIndex((row) => row.id === viewport.lastId);
      if (first < 0 && last < 0) return;
      const start = first < 0 ? last : last < 0 ? first : Math.min(first, last);
      const end = Math.max(first, last);
      for (let index = start; index <= end; index++) {
        const stale = cache.rows[index];
        if (!stale || (cache.rowRevisions[index] ?? cache.revision) >= cache.revision) continue;
        const anchor = stale.id;
        // Repeated measurements must not duplicate a pending read or retry a
        // failed read forever at the same source revision and visible anchor.
        if (lastViewportRefresh?.generation === cache.generation && lastViewportRefresh.revision === cache.revision && lastViewportRefresh.anchor === anchor) return;
        if (controller) {
          viewportRefreshRequested = true;
          return;
        }
        lastViewportRefresh = { generation: cache.generation, revision: cache.revision, anchor };
        void load({ generation: cache.generation, before: null, after: null, around: anchor, aroundOrdinal: stale.ordinal }, false);
        return;
      }
    };
    const navigate = (destination: Navigation): void => {
      const first = cache.rows[0];
      const last = cache.rows[cache.rows.length - 1];
      // Repeated boundary observations must not restart the same request.
      if ((destination === 'older' || destination === 'newer') && pendingNavigation === destination) return;
      if (destination === 'older' && (!cache.hasBefore || !first && cache.before === null)) return;
      if (destination === 'newer' && (!cache.hasAfter || !last && cache.after === null)) return;
      controller?.abort();
      requested = false;
      viewportRefreshRequested = false;
      pendingNavigation = destination;
      const request: TranscriptPageRequest = { generation: cache.generation, before: null, after: null, around: null };
      if (destination === 'older') {
        viewport = { ...viewport, following: false };
        // A page that found no row names where the next one reads from; else the oldest row does.
        request.before = cache.before ?? first?.ordinal ?? null;
      } else if (destination === 'newer') {
        request.after = cache.after ?? last?.ordinal ?? null;
      } else if (destination === 'latest') {
        viewport = { firstId: null, lastId: null, following: true };
      } else if ('rowId' in destination) {
        request.around = destination.rowId;
        const target = cache.rows.find((row) => row.id === destination.rowId);
        if (target) request.aroundOrdinal = target.ordinal;
        viewport = { firstId: destination.rowId, lastId: destination.rowId, following: false };
      } else {
        // No row has this ID: the server reads from `aroundOrdinal` when `around` names no row.
        request.around = `ordinal:${destination.ordinal}`;
        request.aroundOrdinal = destination.ordinal;
        viewport = { firstId: null, lastId: null, following: false };
      }
      void load(request, destination === 'latest' || typeof destination === 'object', typeof destination === 'object' && 'ordinal' in destination ? destination.ordinal : undefined);
    };
    const currentSession: HistorySession = {
      identity,
      refresh: invalidate,
      activity,
      navigate,
      setViewport(firstId, lastId, following) {
        if (pendingNavigation === 'latest' || typeof pendingNavigation === 'object' && pendingNavigation !== null) return;
        viewport = { firstId, lastId, following };
        refreshStaleViewport();
      },
      async executionPage(executionId, request, signal) {
        const currentSource = sourceRef.current;
        if (!active || currentSource?.key !== identity.key || signal.aborted) {
          throw new DOMException('Transcript source changed', 'AbortError');
        }
        const current = new AbortController();
        contentControllers.add(current);
        const abort = () => current.abort();
        signal.addEventListener('abort', abort, { once: true });
        try {
          const page = await currentSource.page({ ...request, executionId }, current.signal);
          if (!active || current.signal.aborted || sourceRef.current?.key !== identity.key) {
            throw new DOMException('Transcript source changed', 'AbortError');
          }
          return page;
        } finally {
          signal.removeEventListener('abort', abort);
          contentControllers.delete(current);
        }
      },
      async content(rowId, offset, signal) {
        const currentSource = sourceRef.current;
        const generation = cache.generation;
        if (!active || currentSource?.key !== identity.key || generation === null || signal.aborted) {
          throw new DOMException('Transcript content is no longer available', 'AbortError');
        }
        // Each mounted row owns its cancellation. Source/generation disposal
        // still aborts every outstanding read together.
        const current = new AbortController();
        contentControllers.add(current);
        const abort = () => current.abort();
        signal.addEventListener('abort', abort, { once: true });
        try {
          const ordinal = cache.rows.find((row) => row.id === rowId)?.ordinal;
          const page = await currentSource.content(ordinal === undefined ? { generation, rowId, offset } : { generation, rowId, ordinal, offset }, current.signal);
          if (!active || current.signal.aborted || cache.generation !== generation || sourceRef.current?.key !== identity.key) {
            throw new DOMException('Transcript content changed', 'AbortError');
          }
          return page;
        } finally {
          signal.removeEventListener('abort', abort);
          contentControllers.delete(current);
        }
      },
      adopt(next) {
        if (!active || hasSnapshot || cache.rows.length > 0) return;
        cache = next;
        saved = true;
        viewport = { firstId: null, lastId: null, following: true };
        setState({ identity, cache, navigation, loading: controller !== null || requested, hasSnapshot, error, saved });
      },
    };
    session.current = currentSession;
    const waiting = waitingJump.current;
    waitingJump.current = null;
    if (waiting?.identity === identity) navigate({ ordinal: waiting.ordinal });
    else invalidate();
    if (!savedCache) void sourceRef.current.saved?.load().then((copy) => { if (active && copy) setLoadedCopy({ identity, saved: copy }); });
    return () => {
      active = false;
      controller?.abort();
      for (const pending of contentControllers) pending.abort();
      if (session.current === currentSession) session.current = null;
    };
  }, [identity]);
  useEffect(() => {
    if (restored && session.current?.identity === identity) session.current.adopt(restored);
  }, [identity, restored]);

  const revision = source?.revision;
  const watching = usePaneActive() || source?.whileHidden === true;
  const previousRevision = useRef({ identity, revision });
  useEffect(() => {
    if (!watching) return;
    const previous = previousRevision.current;
    previousRevision.current = { identity, revision };
    if (previous.identity === identity && !Object.is(previous.revision, revision) && session.current?.identity === identity) session.current.activity();
  }, [identity, revision, watching]);

  // Hide a replaced source synchronously, before cleanup or late completions.
  const current = state.identity === identity ? state : { cache: restored ?? EMPTY_TRANSCRIPT_CACHE, navigation: null, loading: source !== null, hasSnapshot: false, error: null, saved: restored !== null };
  return {
    rows: current.cache.rows,
    generation: current.cache.generation,
    navigation: current.navigation,
    loading: current.loading,
    initialLoading: current.loading && !current.hasSnapshot,
    error: current.error,
    saved: current.saved,
    hasBefore: current.cache.hasBefore,
    hasAfter: current.cache.hasAfter,
    total: current.cache.total,
    refresh, loadOlder, loadNewer, jumpToLatest, jumpToRow, jumpToOrdinal, setViewport, content, executionPage,
  };
}
