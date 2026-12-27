import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { putOffWorkspace, useInboxSources } from '../inbox/data.js';
import { useNow, usePaneActive } from '../pane.js';
import { ProjectGraphsContext } from '../sidebar/project-graph.js';
import { PHONE_WIDTH, typing } from './beside.js';
import { openBeside, readBoardLocation, readPicked } from './location.js';
import { following, keepOrder, keepRows, toDo, waitRows, type ShownRow, type WaitRow } from './waits.js';
import { TookMessageContext, WaitsContext, type Waits } from './waits-context.js';

/** Until the person touches the list it may still sort itself, while the page reads what it is made of. */
const SETTLE_MS = 3_000;
/** How long after the pointer last moved over the list its rows stay put. */
const READING_MS = 2_500;
/** How long the next workspace waits before it opens by itself. */
const NEXT_MS = 2_000;
/** On a computer the first row opens by itself, once the list has held still this long. */
const FIRST_MS = 400;
/** A page hidden longer than this shows a freshly sorted list when it comes back. */
const AWAY_MS = 10 * 60_000;

type Kept = { live: readonly WaitRow[]; open: string | null; mode: 'sorting' | 'kept' | 'still'; rows: readonly ShownRow[] };

/**
 * "Waits for you" for the Board's list, the bar over a workspace on a phone, and the workspace itself, which reports
 * what it was sent. The list is sorted when the Board opens it; from then on its rows keep their place (`keepOrder`),
 * and while the pointer moves over it nothing comes, goes or moves. After a message goes to the open workspace and it
 * no longer waits, the next one opens; anything typed or clicked meanwhile turns that into an offer.
 */
export function WaitsProvider({ location, onBoard, children }: { location: URL; onBoard: boolean; children: ReactNode }) {
  const board = readBoardLocation(location);
  const listing = onBoard && board.view === 'waits';
  const projectId = location.searchParams.get('project');
  const open = listing && projectId ? location.searchParams.get('workspace') ?? projectId : null;
  const sources = useInboxSources();
  const graphs = useContext(ProjectGraphsContext);
  const now = useNow(60_000, listing);
  const onScreen = usePaneActive();
  const named = listing ? (board.projects ?? readPicked()).filter((id) => sources.directory?.projects.some((project) => project.id === id && project.archivedAt === null)).join(',') : '';
  const scope = useMemo(() => named ? new Set(named.split(',')) : null, [named]);
  const live = useMemo(() => listing ? waitRows(sources, (id) => graphs[id]?.pullRequests ?? null, scope, now) : [], [listing, sources, graphs, scope, now]);
  const read = sources.directory !== null && sources.viewer !== null;

  // The order. A changed source changes the list in the same render, so no frame shows it half made.
  const [settled, setSettled] = useState(false);
  const [reading, setReading] = useState(false);
  const mode = !settled ? 'sorting' : reading ? 'still' : 'kept';
  const [kept, setKept] = useState<Kept>({ live: [], open: null, mode: 'sorting', rows: [] });
  let rows = kept.rows;
  if (kept.live !== live || kept.open !== open || kept.mode !== mode) {
    rows = mode === 'sorting' ? keepOrder([], live, null) : mode === 'still' ? keepRows(rows, live) : keepOrder(rows, live, open);
    setKept({ live, open, mode, rows });
  }
  const filled = rows.length > 0;
  // Opened again, or narrowed to other projects, the list is sorted anew.
  useEffect(() => setSettled(false), [listing, named]);
  useEffect(() => {
    if (!listing || !read || !filled || settled) return;
    const timer = window.setTimeout(() => setSettled(true), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [listing, read, filled, settled]);
  useEffect(() => {
    if (!listing) return;
    let hiddenAt: number | null = null;
    const change = (): void => {
      if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
      if (hiddenAt !== null && Date.now() - hiddenAt > AWAY_MS) setSettled(false);
      hiddenAt = null;
    };
    document.addEventListener('visibilitychange', change);
    return () => document.removeEventListener('visibilitychange', change);
  }, [listing]);
  const readingTimer = useRef<number | undefined>(undefined);
  const reads = useMemo((): Waits['reading'] => {
    const moved = (): void => {
      setSettled(true);
      setReading(true);
      window.clearTimeout(readingTimer.current);
      readingTimer.current = window.setTimeout(() => setReading(false), READING_MS);
    };
    return {
      onPointerMove: moved, onScrollCapture: moved,
      onPointerLeave: () => { window.clearTimeout(readingTimer.current); setReading(false); },
    };
  }, []);
  useEffect(() => () => window.clearTimeout(readingTimer.current), []);

  const todo = toDo(rows);
  const next = following(rows, open);
  const show = (row: WaitRow, history: 'push' | 'replace' = 'push'): void => {
    setSettled(true);
    openBeside(row.projectId, row.workspaceId, row, history);
  };

  // The first row opens by itself where there is room beside the list.
  const first = todo[0];
  const firstKey = first?.key ?? null;
  useEffect(() => {
    if (!listing || !onScreen || open !== null || !read || !first || window.innerWidth < PHONE_WIDTH) return;
    const timer = window.setTimeout(() => show(first, 'replace'), FIRST_MS);
    return () => window.clearTimeout(timer);
  }, [listing, onScreen, open, read, firstKey]);

  // Going on. `took`: the workspace this page last sent something to; `over`: the one that no longer waits.
  const [took, setTook] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [stayed, setStayed] = useState<string | null>(null);
  const tookMessage = useCallback((key: string) => setTook(key), []);
  const openRow = open === null ? undefined : rows.find((row) => row.key === open);
  const liveRow = live.find((row) => row.key === open);
  // Its row left the list, or it took a message and waits again for something else. A row never kept (answered while the
  // page still read) counts by its message alone.
  const finished = open !== null && (liveRow ? took === open && openRow !== undefined && liveRow.group !== openRow.group
    : openRow ? openRow.group !== 'merged' && openRow.group !== 'older' : took === open);
  useEffect(() => { if (finished) setOver(open); }, [finished, open]);
  useEffect(() => { setTook(null); setOver(null); setStayed(null); }, [open]);
  const done = open === null || over !== open ? null : took === open && stayed !== open && next ? 'opening' : 'offered';
  const nextRow = useRef(next);
  nextRow.current = next;
  useEffect(() => {
    if (done !== 'opening' || !onScreen) return;
    const timer = window.setTimeout(() => {
      if (nextRow.current && document.visibilityState === 'visible') show(nextRow.current);
      else setStayed(open);
    }, NEXT_MS);
    const busy = (event: Event): void => {
      if (!(event.target instanceof Element) || !event.target.closest('[data-waits-bar]')) setStayed(open);
    };
    window.addEventListener('keydown', busy, { capture: true });
    window.addEventListener('pointerdown', busy, { capture: true });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', busy, { capture: true });
      window.removeEventListener('pointerdown', busy, { capture: true });
    };
  }, [done, onScreen, open]);

  // J opens the next one, K the one before.
  useEffect(() => {
    if (!listing || !onScreen) return;
    const key = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || typing(event.target)) return;
      const letter = event.key.toLowerCase();
      if (letter !== 'j' && letter !== 'k') return;
      const at = todo.findIndex((row) => row.key === open), target = letter === 'j' ? next : at > 0 ? todo[at - 1] : undefined;
      if (!target) return;
      event.preventDefault();
      show(target);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  const waits: Waits | null = listing ? {
    sources, scope, now, read, rows, todo, open, next, done, still: mode === 'still', reading: reads,
    openRow: show, goOn: () => { if (next) show(next); }, stay: () => setStayed(open),
    putOff: async (row, later) => {
      await putOffWorkspace(row.key, later && { until: later.until, since: sources.rows.find(({ workspaceId }) => workspaceId === row.key)?.since ?? null });
      if (later && row.key === open && nextRow.current) show(nextRow.current);
    },
  } : null;
  return <TookMessageContext.Provider value={tookMessage}><WaitsContext.Provider value={waits}>{children}</WaitsContext.Provider></TookMessageContext.Provider>;
}
