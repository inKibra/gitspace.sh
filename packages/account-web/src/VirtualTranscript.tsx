import { TRANSCRIPT_CACHE_ROWS, type ExecutionBlock, type TranscriptRow, type TransportBlock } from '@gitspace/blocks';
import { Button } from '@gitspace/ui';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { PresenceRow } from './chat/PresenceRow.js';
import { ToolGroup, toolRuns, type GroupCall } from './chat/ToolGroup.js';
import { TranscriptItemView, type TranscriptItemState, type TranscriptReadingPosition } from './chat/TranscriptItemView.js';
import { TransportNotice, type TurnTranscriptProps } from './chat/TurnTranscript.js';
import { dayBreaks, DayDivider, fullTime, itemAt } from './chat/time.js';
import { QuestionCardsContext } from './QuestionCards.js';
import { useTranscriptHistory, type TranscriptHistory } from './useTranscriptHistory.js';
import { TranscriptContentCache } from './transcriptContentCache.js';
import { CommentMarginLayout } from './comments/CommentMargin.js';
import { usePaneActive } from './pane.js';
import { GhostEntry } from './ghost/GhostEntry.js';

export interface VirtualTranscriptProps {
  history: TranscriptHistory;
  transport: TransportBlock[];
  onAnswer?: TurnTranscriptProps['onAnswer'];
  /** Execution history stays in its card and never recursively groups rows. */
  inline?: boolean;
  viewKey?: object;
  position?: TranscriptReadingPosition;
  onPositionChange?(position: TranscriptReadingPosition): void;
  /** Shown after the last row: the person's messages still being sent. */
  tail?: ReactNode;
}

const OVERSCAN_ROWS = 6;
const MAX_PINNED_ROWS = 64;
const INTERACTION_CACHE_BYTES = 512 * 1024;
const interactionEncoder = new TextEncoder();
const EMPTY_STATE: TranscriptItemState = {};
/** What the window lays out: one transcript row, or a run of consecutive tool-call rows of one turn drawn as one group.
 * Its id and ordinal are its first row's, so anchors, positions and interaction state keep pointing at real rows.
 * `turnAt`: when its turn started (its first loaded row with a time); `divider`: the day it opens, on the first row of
 * the first loaded turn with a time and of each turn whose day differs from the turn before. */
interface DisplayRow { id: string; ordinal: number; turnId: string; turnStatus: TranscriptRow['turnStatus']; rows: readonly TranscriptRow[]; tools: boolean; turnAt?: string; divider?: Date }
/** `index` finds the display row holding a transcript row. */
interface Layout { rows: readonly DisplayRow[]; offsets: number[]; total: number; index: Map<string, number> }
interface Anchor { id: string; ordinal: number; offset: number }
interface PinnedRow { row: DisplayRow; top: number }
interface InteractionEntry { state: TranscriptItemState; bytes: number }

interface ViewState {
  generation: string | null;
  measurements: RefObject<Map<string, number>>;
  interactions: RefObject<Map<string, InteractionEntry>>;
  interactionBytes: RefObject<number>;
  anchor: RefObject<Anchor | null>;
  following: RefObject<boolean>;
  seenTotal: RefObject<number>;
  content: TranscriptContentCache;
}
// ScrollArea replaces its child tree when pointer mode changes. The hook's stable
// callback weakly owns bounded content and interaction state across that replacement.
const viewStates = new WeakMap<object, ViewState>();

function estimateHeight(row: DisplayRow): number {
  if (row.tools) return 52;
  if (row.rows.length > 1) return 26;
  const item = row.rows[0]!.item;
  if (item.type === 'ask' && item.status === 'pending') return 280;
  if (item.type === 'workspace-report') return 26;
  if (item.type === 'message' || item.type === 'markdown' || item.type === 'code') return Math.min(640, 64 + Math.ceil(item.text.length / 90) * 20);
  if (item.type === 'image') return 264;
  return 72;
}

function rowAt(layout: Layout, top: number): number {
  let low = 0;
  let high = layout.rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (layout.offsets[middle + 1]! <= top) low = middle + 1;
    else high = middle;
  }
  return Math.min(low, Math.max(0, layout.rows.length - 1));
}

function MeasuredRow({ row, top, gap, onMeasure, onNode, children }: {
  row: DisplayRow; top: number; gap: number;
  onMeasure(id: string, height: number): void; onNode(id: string, node: HTMLDivElement | null): void;
  children: ReactNode;
}) {
  const element = useRef<HTMLDivElement | null>(null);
  const bind = useCallback((node: HTMLDivElement | null) => { element.current = node; onNode(row.id, node); }, [onNode, row.id]);
  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return;
    const measure = () => onMeasure(row.id, node.getBoundingClientRect().height);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [row.id, onMeasure]);
  const started = fullTime(row.turnAt);
  return <div ref={bind} data-transcript-row={row.id} data-turn-id={row.turnId} data-status={row.turnStatus} title={started ? `Turn started ${started}` : undefined} className="absolute inset-x-0 min-w-0" style={{ top, paddingBottom: gap }}>
    {row.divider ? <div className="pb-6"><DayDivider date={row.divider} /></div> : null}
    {children}
  </div>;
}

/** Uses the existing ScrollArea viewport: no nested scroller or scroll event cancellation. */
export function VirtualTranscript(props: VirtualTranscriptProps) {
  const [identity, setIdentity] = useState(() => ({ source: props.history.setViewport, generation: props.history.generation, key: 0 }));
  if (identity.source !== props.history.setViewport || identity.generation !== props.history.generation) {
    setIdentity({ source: props.history.setViewport, generation: props.history.generation, key: identity.key + 1 });
  }
  return <TranscriptWindow key={identity.key} {...props} />;
}

function TranscriptWindow({ history, transport, onAnswer, inline = false, viewKey, position, onPositionChange, tail }: VirtualTranscriptProps) {
  const root = useRef<HTMLDivElement | null>(null);
  const list = useRef<HTMLDivElement | null>(null);
  const viewport = useRef<HTMLElement | null>(null);
  const latest = useRef(history);
  latest.current = history;
  const positionListener = useRef(onPositionChange);
  positionListener.current = onPositionChange;
  const [persistent] = useState(() => {
    const key = viewKey ?? history.setViewport;
    const previous = viewStates.get(key);
    if (previous?.generation === history.generation) return previous;
    const next: ViewState = {
      generation: history.generation,
      measurements: { current: new Map() }, interactions: { current: new Map() },
      interactionBytes: { current: 0 },
      anchor: { current: position?.generation === history.generation ? { id: position.rowId, ordinal: position.ordinal, offset: position.offset } : null },
      following: { current: position?.generation === history.generation ? position.following : true }, seenTotal: { current: history.total },
      content: new TranscriptContentCache(history.generation),
    };
    // Replay can rebuild the projection generation without changing runtime
    // identities. Keep user choices, never payloads from the old generation.
    if (previous) for (const [id, entry] of previous.interactions.current) {
      if (!inline && entry.state.executionOpen === undefined) continue;
      const state = { ...entry.state };
      if (state.executionPosition) state.executionPosition = { ...state.executionPosition, generation: history.generation };
      const bytes = interactionEncoder.encode(id).byteLength + interactionEncoder.encode(JSON.stringify(state)).byteLength;
      next.interactions.current.set(id, { state, bytes });
      next.interactionBytes.current += bytes;
    }
    viewStates.set(key, next);
    return next;
  });
  const { measurements, interactions, anchor, following, seenTotal, content: contentCache } = persistent;
  const nodes = useRef(new Map<string, HTMLDivElement>());
  const pinned = useRef(new Map<string, PinnedRow>());
  const touch = useRef<{ top: number; moved: boolean } | null>(null);
  const programmedTop = useRef<number | null>(null);
  const [isFollowing, setFollowing] = useState(following.current);
  const [view, setView] = useState({ top: Number.POSITIVE_INFINITY, height: 600 });
  const [measurementVersion, invalidateMeasurements] = useState(0);
  const [, invalidateInteractions] = useState(0);
  const [, invalidateContent] = useState(0);
  useLayoutEffect(() => {
    const unsubscribe = contentCache.subscribe(() => invalidateContent((value) => value + 1));
    return () => { unsubscribe(); contentCache.suspend(inline); };
  }, [contentCache, inline]);
  const lastReported = useRef('');
  const lastBoundary = useRef('');
  const appliedNavigation = useRef<TranscriptHistory['navigation']>(null);
  const cards = useContext(QuestionCardsContext);
  const displayRows = useMemo(() => {
    const runs = toolRuns(history.rows, cards);
    const turnAt = new Map<string, string | undefined>();
    for (const row of history.rows) if (turnAt.get(row.turnId) === undefined) turnAt.set(row.turnId, itemAt(row.item));
    const breaks = dayBreaks([...turnAt].map(([id, at]) => ({ id, at })));
    let previousTurn: string | null = null;
    return runs.map((run): DisplayRow => {
      const rows = run.entries, first = rows[0]!;
      const opensTurn = first.turnId !== previousTurn;
      previousTurn = first.turnId;
      const divider = opensTurn ? breaks.get(first.turnId) : undefined;
      const at = turnAt.get(first.turnId);
      return { id: first.id, ordinal: first.ordinal, turnId: first.turnId, turnStatus: first.turnStatus, rows, tools: run.tools, ...(at ? { turnAt: at } : {}), ...(divider ? { divider } : {}) };
    });
  }, [history.rows, cards]);
  const layout = useMemo<Layout>(() => {
    const offsets = [0];
    const index = new Map<string, number>();
    displayRows.forEach((row, position) => {
      offsets.push(offsets[offsets.length - 1]! + (measurements.current.get(row.id) ?? (row.divider ? 44 : 0) + estimateHeight(row)));
      for (const member of row.rows) index.set(member.id, position);
    });
    return { rows: displayRows, offsets, total: offsets[offsets.length - 1]!, index };
  }, [displayRows, measurementVersion]);
  const committed = useRef(layout);

  const listTop = useCallback(() => {
    const element = viewport.current;
    return element && list.current ? list.current.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop : 0;
  }, []);
  const setFollow = useCallback((value: boolean) => {
    if (value) seenTotal.current = latest.current.total;
    following.current = value;
    setFollowing(value);
  }, []);
  // A hidden pane has no layout: the place it was left at is held, not measured, until it shows again.
  const active = usePaneActive();
  const onScreen = useRef(active);
  onScreen.current = active;
  const sample = useCallback(() => {
    const element = viewport.current;
    if (!element || !onScreen.current) return;
    const current = committed.current;
    const top = element.scrollTop - listTop();
    const height = element.clientHeight;
    setView((previous) => previous.top === top && previous.height === height ? previous : { top, height });
    const first = rowAt(current, top);
    const last = rowAt(current, top + height);
    const row = current.rows[first];
    anchor.current = row ? { id: row.id, ordinal: row.ordinal, offset: top - current.offsets[first]! } : null;
    if (row) positionListener.current?.({ generation: latest.current.generation, rowId: row.id, ordinal: row.ordinal, offset: top - current.offsets[first]!, following: following.current });
    const firstId = row?.id ?? null;
    const lastId = current.rows[last]?.rows.at(-1)?.id ?? null;
    const report = JSON.stringify([firstId, lastId, following.current]);
    if (report !== lastReported.current) {
      lastReported.current = report;
      latest.current.setViewport(firstId, lastId, following.current);
    }
  }, [listTop]);
  const restore = useCallback(() => {
    const element = viewport.current;
    if (!element || touch.current || !onScreen.current) return;
    const current = committed.current;
    let next = element.scrollTop;
    if (following.current && !latest.current.hasAfter) next = Math.max(0, element.scrollHeight - element.clientHeight);
    else if (anchor.current && current.rows.length) {
      const held = anchor.current;
      let index = current.index.get(held.id) ?? -1;
      if (index < 0) index = current.rows.findIndex((row) => row.ordinal >= held.ordinal);
      if (index < 0) index = current.rows.length - 1;
      next = listTop() + current.offsets[index]! + held.offset;
    }
    next = Math.max(0, Math.min(next, Math.max(0, element.scrollHeight - element.clientHeight)));
    if (Math.abs(element.scrollTop - next) > 0.5) {
      element.scrollTop = next;
      programmedTop.current = element.scrollTop;
    }
  }, [listTop]);
  const onMeasure = useCallback((id: string, height: number) => {
    if (height <= 0 || Math.abs((measurements.current.get(id) ?? 0) - height) < 0.5) return;
    measurements.current.set(id, height);
    invalidateMeasurements((value) => value + 1);
  }, []);
  const measureRows = useCallback(() => {
    let changed = false;
    for (const [id, node] of nodes.current) {
      const height = node.getBoundingClientRect().height;
      if (height <= 0 || Math.abs((measurements.current.get(id) ?? 0) - height) < 0.5) continue;
      measurements.current.set(id, height);
      changed = true;
    }
    if (changed) invalidateMeasurements((value) => value + 1);
  }, []);
  const trimInteractions = useCallback(() => {
    if (interactions.current.size <= TRANSCRIPT_CACHE_ROWS && persistent.interactionBytes.current <= INTERACTION_CACHE_BYTES) return;
    for (const [id, entry] of interactions.current) {
      // Keep explicitly expanded execution histories and active edits. Their
      // payload windows are independently bounded and released on unmount.
      if (pinned.current.has(id) || entry.state.executionOpen === true) continue;
      interactions.current.delete(id);
      persistent.interactionBytes.current -= entry.bytes;
      if (interactions.current.size <= TRANSCRIPT_CACHE_ROWS && persistent.interactionBytes.current <= INTERACTION_CACHE_BYTES) break;
    }
  }, [interactions, persistent]);
  const onNode = useCallback((id: string, node: HTMLDivElement | null) => {
    if (node) {
      nodes.current.set(id, node);
      const entry = interactions.current.get(id);
      if (entry) {
        interactions.current.delete(id);
        interactions.current.set(id, entry);
      }
    }
    else nodes.current.delete(id);
  }, []);
  const onStateChange = useCallback((id: string, patch: Partial<TranscriptItemState>) => {
    if (!latest.current.rows.some((row) => row.id === id) && !pinned.current.has(id) && !interactions.current.has(id)) return;
    const previous = interactions.current.get(id);
    const state = { ...previous?.state, ...patch };
    const bytes = interactionEncoder.encode(id).byteLength + interactionEncoder.encode(JSON.stringify(state)).byteLength;
    interactions.current.delete(id);
    interactions.current.set(id, { state, bytes });
    persistent.interactionBytes.current += bytes - (previous?.bytes ?? 0);
    trimInteractions();
    invalidateInteractions((value) => value + 1);
  }, [interactions, persistent, trimInteractions]);

  useLayoutEffect(() => {
    if (following.current) seenTotal.current = history.total;
    committed.current = layout;
    if (history.navigation && history.navigation !== appliedNavigation.current) {
      const position = history.navigation.rowId === null ? undefined : layout.index.get(history.navigation.rowId);
      const target = position === undefined ? undefined : layout.rows[position];
      if (history.navigation.rowId === null || target) {
        appliedNavigation.current = history.navigation;
        setFollow(history.navigation.rowId === null);
        anchor.current = target ? { id: target.id, ordinal: target.ordinal, offset: 0 } : null;
      }
    }
    const retained = new Set(layout.rows.map((row) => row.id));
    for (const id of pinned.current.keys()) retained.add(id);
    for (const id of measurements.current.keys()) if (!retained.has(id)) measurements.current.delete(id);
    // Guard measurements even when an alternate caller supplies an oversized cache.
    while (measurements.current.size > TRANSCRIPT_CACHE_ROWS + MAX_PINNED_ROWS) {
      const disposable = [...measurements.current.keys()].find((id) => !pinned.current.has(id) && !nodes.current.has(id));
      if (!disposable) break;
      measurements.current.delete(disposable);
    }
    trimInteractions();
    restore();
    sample();
  }, [layout, history.hasAfter, history.total, history.navigation, restore, sample, setFollow, trimInteractions]);

  useLayoutEffect(() => {
    const element = root.current?.closest<HTMLElement>('[data-slot=scroll-area-viewport]');
    if (!element) return;
    viewport.current = element;
    const onScroll = () => {
      if (!onScreen.current) return;
      // Inner execution scrolling must not change the main transcript's anchor.
      // Native scroll events do not bubble; each window owns its nearest viewport.
      const internal = programmedTop.current !== null && Math.abs(element.scrollTop - programmedTop.current) < 1;
      programmedTop.current = null;
      if (!internal) {
        if (touch.current) touch.current.moved ||= element.scrollTop !== touch.current.top;
        setFollow(!latest.current.hasAfter && element.scrollHeight - element.scrollTop - element.clientHeight < 48);
      }
      sample();
    };
    const onTouchStart = () => { touch.current = { top: element.scrollTop, moved: false }; };
    const onTouchEnd = () => {
      const gesture = touch.current;
      touch.current = null;
      if (gesture && (gesture.moved || element.scrollTop !== gesture.top)) {
        setFollow(!latest.current.hasAfter && element.scrollHeight - element.scrollTop - element.clientHeight < 48);
        sample();
      } else { restore(); sample(); }
    };
    const updatePinned = () => {
      const selection = document.getSelection();
      const range = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null;
      const next = new Map<string, PinnedRow>();
      for (const [id, node] of nodes.current) {
        if (!node.contains(document.activeElement) && !(range?.intersectsNode(node))) continue;
        const index = committed.current.index.get(id) ?? -1;
        const retained = index >= 0 ? { row: committed.current.rows[index]!, top: committed.current.offsets[index]! } : pinned.current.get(id);
        if (retained && next.size < MAX_PINNED_ROWS) next.set(id, retained);
      }
      if (next.size !== pinned.current.size || [...next.keys()].some((id) => !pinned.current.has(id))) {
        pinned.current = next;
        trimInteractions();
        invalidateInteractions((value) => value + 1);
        sample();
      }
    };
    const onFocusOut = () => queueMicrotask(() => { if (element.isConnected) updatePinned(); });
    element.addEventListener('scroll', onScroll, { passive: true });
    element.addEventListener('touchstart', onTouchStart, { passive: true });
    element.addEventListener('touchend', onTouchEnd, { passive: true });
    element.addEventListener('touchcancel', onTouchEnd, { passive: true });
    element.addEventListener('focusin', updatePinned);
    element.addEventListener('focusout', onFocusOut);
    document.addEventListener('selectionchange', updatePinned);
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (!onScreen.current) return;
      if (element.clientWidth !== width) {
        width = element.clientWidth;
        measurements.current.clear();
        measureRows();
      }
      restore();
      sample();
    });
    observer.observe(element);
    if (root.current) observer.observe(root.current);
    restore();
    sample();
    return () => {
      observer.disconnect();
      element.removeEventListener('scroll', onScroll);
      element.removeEventListener('touchstart', onTouchStart);
      element.removeEventListener('touchend', onTouchEnd);
      element.removeEventListener('touchcancel', onTouchEnd);
      element.removeEventListener('focusin', updatePinned);
      element.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('selectionchange', updatePinned);
      viewport.current = null;
    };
  }, [restore, sample, setFollow, trimInteractions, measureRows]);

  // Shown again: rows that came or changed while hidden are measured, and the reader's place restored, before the paint.
  useLayoutEffect(() => {
    if (!active) return;
    measureRows();
    restore();
    sample();
  }, [active, measureRows, restore, sample]);

  useEffect(() => {
    if (history.loading || history.error || !history.rows.length || following.current) return;
    const direction = view.top < 320 && history.hasBefore ? 'older' : view.top + view.height > layout.total - 320 && history.hasAfter ? 'newer' : null;
    if (!direction) { lastBoundary.current = ''; return; }
    const boundary = `${direction}:${direction === 'older' ? history.rows[0]!.id : history.rows[history.rows.length - 1]!.id}`;
    if (lastBoundary.current === boundary) return;
    lastBoundary.current = boundary;
    if (direction === 'older') void history.loadOlder();
    else void history.loadNewer();
  }, [history, layout.total, view, isFollowing]);

  const jumpToLatest = () => {
    setFollow(true);
    anchor.current = null;
    lastReported.current = '';
    history.setViewport(null, null, true);
    void history.jumpToLatest();
    restore();
    sample();
  };
  const top = Number.isFinite(view.top) ? view.top : Math.max(0, layout.total - view.height);
  const first = Math.max(0, rowAt(layout, top) - OVERSCAN_ROWS);
  const last = Math.min(layout.rows.length - 1, rowAt(layout, top + view.height) + OVERSCAN_ROWS);
  const rendered = new Map<string, { row: DisplayRow; top: number; gap: number }>();
  for (let index = first; index <= last; index++) {
    const row = layout.rows[index]!;
    const next = layout.rows[index + 1];
    // Workspace reports in a row stack tightly, one line each.
    const gap = row.rows[0]!.item.type === 'workspace-report' && next?.rows[0]!.item.type === 'workspace-report' ? 2 : next?.turnId === row.turnId ? 8 : 24;
    rendered.set(row.id, { row, top: layout.offsets[index]!, gap });
  }
  for (const [id, held] of pinned.current) {
    if (rendered.has(id)) continue;
    const index = layout.index.get(id);
    const current = index === undefined ? undefined : layout.rows[index];
    rendered.set(id, current?.id === id ? { row: current, top: layout.offsets[index!]!, gap: 8 } : { row: held.row, top: -1_000_000, gap: 8 });
  }
  // A group keeps its state under its first row; one whose first row changed (older calls loaded) finds its members'.
  const shown = [...rendered.values()].sort((a, b) => a.row.ordinal - b.row.ordinal).map((entry) => ({ ...entry, state: interactions.current.get(entry.row.id)?.state
    ?? (entry.row.tools ? entry.row.rows.map((member) => interactions.current.get(member.id)?.state).find((state) => state !== undefined) : undefined) ?? EMPTY_STATE }));
  // A group loads complete content only for its selected call; closed groups and other calls draw their previews. A
  // compaction row loads its whole summary only once opened.
  const needed = shown.flatMap(({ row, state }) => !row.tools ? row.rows.filter((member) => state.open || member.item.type !== 'interruption' || member.item.reason !== 'compacted')
    : state.open ? row.rows.filter((member) => member.item.id === state.selectedCall) : []);
  useLayoutEffect(() => {
    contentCache.setNeeded(needed, (id, offset, signal) => latest.current.content(id, offset, signal));
  });
  const content: ReactNode[] = shown.map(({ row, top: rowTop, gap, state }) => {
    let body: ReactNode;
    if (row.tools) {
      const calls = row.rows.flatMap((member): GroupCall[] => {
        if (member.item.type !== 'tool-call') return [];
        // Cached complete items (the selected call's, or any loaded before) replace previews without a new read.
        const complete = member.truncated ? contentCache.get(member) : { item: member.item };
        const full = complete.item?.type === 'tool-call' ? complete.item : null;
        return [{ block: full ?? member.item, complete: full !== null, error: complete.error, onRetry: () => contentCache.retry(member) }];
      });
      body = <ToolGroup calls={calls} state={state} onStateChange={(patch) => onStateChange(row.id, { ...state, ...patch })} />;
    } else if (row.rows.length > 1) body = <PresenceRow items={row.rows.map(({ item }) => item)} />;
    else {
      const member = row.rows[0]!;
      const complete = member.truncated ? contentCache.get(member) : { item: member.item };
      // A compaction row draws its preview while its summary is not loaded.
      const item = complete.item ?? (member.item.type === 'interruption' && member.item.reason === 'compacted' ? member.item : undefined);
      body = <>
        {item ? <TranscriptItemView item={item} active={row.turnStatus === 'running'} state={state} onStateChange={(patch) => onStateChange(row.id, patch)} onAnswer={onAnswer}
          renderExecutionHistory={inline ? undefined : (block, executionState, onChange) => <ExecutionHistory key={block.executionId} block={block} parent={history} state={executionState} onStateChange={onChange} onAnswer={onAnswer} />} /> : null}
        {!complete.item && !complete.error && (!item || state.open) ? <p role="status" className="py-4 text-body text-muted-foreground">Loading content…</p> : null}
        {complete.error ? <div role="alert" className="mt-2 text-body text-destructive">{complete.error}<Button variant="ghost" onClick={() => contentCache.retry(member)}>Retry content</Button></div> : null}
      </>;
    }
    // An entry of the main transcript offers "Ask a ghost about this"; a compaction row, a ghost from that point.
    const first = row.rows[0]?.item;
    const compaction = !row.tools && first?.type === 'interruption' && first.reason === 'compacted';
    return <MeasuredRow key={row.id} row={row} top={rowTop} gap={gap} onMeasure={onMeasure} onNode={onNode}>{inline ? body : <GhostEntry ordinal={row.ordinal} compaction={compaction}>{body}</GhostEntry>}</MeasuredRow>;
  });
  const column = <div ref={root} data-virtual-transcript className={`${inline ? 'min-w-0 w-full px-3 py-2' : 'mx-auto min-w-0 w-full max-w-3xl px-6 pb-[calc(var(--composer-overlay-height,0px)+1.5rem)] pt-6'} [overflow-anchor:none]`}>
    {transport.length ? <div className="mb-6 flex min-w-0 flex-col gap-1">{transport.map((block) => <TransportNotice block={block} key={block.id} />)}</div> : null}
    {inline && history.error ? <div role="alert" className="flex min-w-0 items-center gap-2 text-body text-destructive [overflow-wrap:anywhere]">{history.error}<Button variant="ghost" className="min-h-10 shrink-0" disabled={history.loading} onClick={history.refresh}>Retry history</Button></div> : null}
    <div className="flex h-12 items-center justify-center text-caption text-muted-foreground">
      {history.hasBefore ? <Button variant="ghost" className="min-h-10" disabled={history.loading} onClick={() => { setFollow(false); void history.loadOlder(); }}>{inline ? 'Load earlier calls' : 'Load earlier blocks'}</Button> : history.initialLoading ? <span role="status">Loading transcript…</span> : <span>{inline ? 'Beginning of execution history' : 'Beginning of transcript'}</span>}
    </div>
    <div ref={list} data-transcript-items className="relative min-w-0" style={{ height: layout.total }}>{content}</div>
    {tail}
    <div className="flex h-12 items-center justify-center">
      {history.hasAfter ? <Button variant="ghost" className="min-h-10" disabled={history.loading} onClick={() => void history.loadNewer()}>{inline ? 'Load later calls' : 'Load later blocks'}</Button> : null}
    </div>
    {!isFollowing || history.hasAfter ? <div className="pointer-events-none sticky z-10 flex h-0 justify-center" style={{ bottom: inline ? '1rem' : 'calc(var(--composer-overlay-height,0px) + 1rem)' }}>
      <Button variant="secondary" className="pointer-events-auto min-h-10 -translate-y-full shadow-surface-3" onClick={jumpToLatest}>{history.total > seenTotal.current ? 'New activity · Jump to latest' : history.hasAfter ? 'Newer activity · Jump to latest' : 'Jump to latest'}</Button>
    </div> : null}
  </div>;
  // The main chat keeps its comments in a margin beside the column.
  return inline ? column : <CommentMarginLayout columnMax={768}>{column}</CommentMarginLayout>;
}

function ExecutionHistory({ block, parent, state, onStateChange, onAnswer }: {
  block: ExecutionBlock;
  parent: TranscriptHistory;
  state: TranscriptItemState;
  onStateChange?: (patch: Partial<TranscriptItemState>) => void;
  onAnswer?: TurnTranscriptProps['onAnswer'];
}) {
  const [viewKey] = useState(() => state.executionView ?? {});
  const previousPosition = useRef(state.executionPosition);
  const history = useTranscriptHistory({
    key: JSON.stringify([parent.generation, block.executionId]),
    revision: block,
    page: (request, signal) => parent.executionPage(block.executionId, request, signal),
    content: (request, signal) => parent.content(request.rowId, request.offset, signal),
  }, {
    generation: parent.generation,
    rowId: state.executionPosition?.following === false ? state.executionPosition.rowId : null,
  });
  useEffect(() => {
    if (state.executionView !== viewKey) onStateChange?.({ executionView: viewKey, executionOpen: true });
  }, [state.executionView, viewKey, onStateChange]);
  const preservePosition = (next: TranscriptReadingPosition): void => {
    const previous = previousPosition.current;
    if (previous?.generation === next.generation && previous.rowId === next.rowId && previous.offset === next.offset && previous.following === next.following) return;
    previousPosition.current = next;
    onStateChange?.({ executionPosition: next });
  };
  return <div className="border-t border-border/40">
    <div className="h-96 min-w-0 overflow-y-auto overscroll-contain" data-slot="scroll-area-viewport" role="region" aria-label={`${block.label} execution history`} tabIndex={0}>
      {history.generation === null || history.initialLoading || history.rows.length === 0 && history.error !== null ? <div className="px-3 py-4">
        {history.error ? <div role="alert" className="text-body text-destructive [overflow-wrap:anywhere]">{history.error}<Button variant="ghost" className="min-h-10" disabled={history.loading} onClick={history.refresh}>Retry history</Button></div>
          : <p role="status" className="text-body text-muted-foreground">Loading execution history…</p>}
      </div> : <VirtualTranscript history={history} transport={[]} inline viewKey={viewKey} position={state.executionPosition} onPositionChange={preservePosition} onAnswer={onAnswer} />}
    </div>
  </div>;
}
