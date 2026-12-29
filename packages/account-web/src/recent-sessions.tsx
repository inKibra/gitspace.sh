import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';

export interface RecentSessionEntry {
  readonly key: string;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly engagedAt: number;
}

export const RECENT_LIMIT_OPTIONS = [3, 5, 10] as const;
export type RecentLimit = (typeof RECENT_LIMIT_OPTIONS)[number];
export const DEFAULT_RECENT_LIMIT: RecentLimit = 5;

const STORAGE_KEY = 'gitspace.recent-sessions.v1';
/** Of each project. */
const MAX_STORED_RECENT = 20;

export function sessionKey(projectId: string, workspaceId: string | null): string {
  return `${projectId}:${workspaceId ?? ''}`;
}

export interface RecentSessionsState {
  readonly engaged: readonly RecentSessionEntry[];
  readonly limit: RecentLimit;
}

/** What Recent shows now: the keys of its rows, and whether it would list a workspace (one of the projects selected in
 * the sidebar, and not starred). */
export interface RecentView {
  readonly shown: readonly string[];
  lists(workspaceId: string): boolean;
}

/** At most `MAX_STORED_RECENT` of each project, so that one worked in less keeps its own beside a busy one. */
function kept(engaged: readonly RecentSessionEntry[]): RecentSessionEntry[] {
  const counts = new Map<string, number>();
  return engaged.filter(({ projectId }) => {
    const count = (counts.get(projectId) ?? 0) + 1;
    counts.set(projectId, count);
    return count <= MAX_STORED_RECENT;
  });
}

/** Records that a workspace was worked in. The rows of `view` keep their places, so none jumps under the pointer: one of
 * them only gets its new time, and another takes the place of the one worked in longest ago, which goes below them. One
 * that Recent doesn't list now comes first in the stored order, where it is seen once it is listed. */
export function recordEngagedSession(
  state: RecentSessionsState,
  target: { projectId: string; workspaceId: string },
  view: RecentView,
  now = Date.now(),
): RecentSessionsState {
  if (!target.projectId || !target.workspaceId) return state;
  const next: RecentSessionEntry = { key: sessionKey(target.projectId, target.workspaceId), projectId: target.projectId, workspaceId: target.workspaceId, engagedAt: now };
  const known = state.engaged.find(({ key }) => key === next.key);
  if (known && now - known.engagedAt < 10_000) return state;
  if (known && view.shown.includes(next.key)) return { ...state, engaged: state.engaged.map((entry) => entry === known ? next : entry) };
  const rest = state.engaged.filter((entry) => entry !== known), rows = rest.filter(({ key }) => view.shown.includes(key));
  if (!view.lists(target.workspaceId) || rows.length < state.limit) return { ...state, engaged: kept([next, ...rest]) };
  const oldest = rows.reduce((first, row) => row.engagedAt < first.engagedAt ? row : first), last = rows.at(-1);
  return { ...state, engaged: kept(rest.flatMap((entry) => [entry === oldest ? next : entry, ...entry === last ? [oldest] : []])) };
}

/** The rows of Recent: the first of the stored order that are among `listed` and not starred. */
export function visibleRecentSessions(
  state: RecentSessionsState,
  starredIds: ReadonlySet<string>,
  listed: ReadonlySet<string>,
): RecentSessionEntry[] {
  return state.engaged.filter(({ workspaceId }) => !starredIds.has(workspaceId) && listed.has(workspaceId)).slice(0, state.limit);
}

function loadRecentState(): RecentSessionsState {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { engaged: [], limit: DEFAULT_RECENT_LIMIT };
    const parsed = JSON.parse(raw) as { engaged?: unknown; limit?: unknown };
    const limit: RecentLimit = parsed.limit === 3 || parsed.limit === 5 || parsed.limit === 10 ? parsed.limit : DEFAULT_RECENT_LIMIT;
    const engaged: RecentSessionEntry[] = [];
    const seen = new Set<string>();
    if (Array.isArray(parsed.engaged)) {
      for (const item of parsed.engaged) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        if (typeof rec.projectId !== 'string' || !rec.projectId || typeof rec.workspaceId !== 'string' || !rec.workspaceId) continue;
        const key = sessionKey(rec.projectId, rec.workspaceId);
        if (seen.has(key)) continue;
        seen.add(key);
        engaged.push({ key, projectId: rec.projectId, workspaceId: rec.workspaceId, engagedAt: typeof rec.engagedAt === 'number' ? rec.engagedAt : 0 });
      }
    }
    return { engaged: kept(engaged), limit };
  } catch {
    return { engaged: [], limit: DEFAULT_RECENT_LIMIT };
  }
}

function saveRecentState(state: RecentSessionsState): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* ignore storage errors */
  }
}

export interface RecentSessionsContextValue {
  readonly state: RecentSessionsState;
  engage(target: { projectId: string; workspaceId: string }): void;
  setLimit(limit: RecentLimit): void;
  /** The sidebar says what its Recent shows, so its rows keep their places. */
  showing(view: RecentView): void;
}

const FALLBACK: RecentSessionsContextValue = {
  state: { engaged: [], limit: DEFAULT_RECENT_LIMIT },
  engage: () => {},
  setLimit: () => {},
  showing: () => {},
};

const RecentSessionsContext = createContext<RecentSessionsContextValue>(FALLBACK);

/** Tracks engaged-only recent sessions (persisted per browser with configurable 3/5/10 limit). */
export function RecentSessionsProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<RecentSessionsState>(() => loadRecentState());
  const view = useRef<RecentView | null>(null);

  const engage = useCallback((target: { projectId: string; workspaceId: string }) => {
    // It is called while an event is still on its way to its box: an update now would redraw the box as it was before
    // the event, and the letters or the tick would be gone. A transition would wait too, but two pending ones make a new
    // state at every redraw, which the pane answers with another.
    setTimeout(() => setState((prev) => {
      const next = recordEngagedSession(prev, target, view.current ?? { shown: prev.engaged.slice(0, prev.limit).map(({ key }) => key), lists: () => true });
      if (next !== prev) saveRecentState(next);
      return next;
    }));
  }, []);

  const setLimit = useCallback((limit: RecentLimit) => {
    setState((prev) => {
      if (prev.limit === limit) return prev;
      const next = { ...prev, limit };
      saveRecentState(next);
      return next;
    });
  }, []);

  const showing = useCallback((next: RecentView) => { view.current = next; }, []);

  const value = useMemo<RecentSessionsContextValue>(
    () => ({ state, engage, setLimit, showing }),
    [state, engage, setLimit, showing],
  );

  return <RecentSessionsContext.Provider value={value}>{children}</RecentSessionsContext.Provider>;
}

export function useRecentSessions(): RecentSessionsContextValue {
  return useContext(RecentSessionsContext);
}
