import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

export interface RecentSessionEntry {
  readonly key: string;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly engagedAt: number;
}

export interface KeepAlivePane {
  readonly key: string;
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly lastVisitedAt: number;
}

export const RECENT_LIMIT_OPTIONS = [3, 5, 10] as const;
export type RecentLimit = (typeof RECENT_LIMIT_OPTIONS)[number];
export const DEFAULT_RECENT_LIMIT: RecentLimit = 5;
export const KEEP_ALIVE_MAX = 4;

const STORAGE_KEY = 'gitspace.recent-sessions.v1';
const MAX_STORED_RECENT = 20;

export function sessionKey(projectId: string, workspaceId: string | null): string {
  return `${projectId}:${workspaceId ?? ''}`;
}

export interface RecentSessionsState {
  readonly engaged: readonly RecentSessionEntry[];
  readonly limit: RecentLimit;
}

export function recordEngagedSession(
  state: RecentSessionsState,
  target: { projectId: string; workspaceId: string },
  now = Date.now(),
): RecentSessionsState {
  if (!target.projectId || !target.workspaceId) return state;
  const key = sessionKey(target.projectId, target.workspaceId);
  const first = state.engaged[0];
  // Avoid redundant state churn if the same workspace was just engaged within the last 10 seconds.
  if (first && first.key === key && now - first.engagedAt < 10_000) return state;
  const next: RecentSessionEntry = { key, projectId: target.projectId, workspaceId: target.workspaceId, engagedAt: now };
  const filtered = state.engaged.filter((entry) => entry.key !== key);
  return { ...state, engaged: [next, ...filtered].slice(0, MAX_STORED_RECENT) };
}

export function visibleRecentSessions(
  state: RecentSessionsState,
  starredIds: ReadonlySet<string>,
  openWorkspaceIds: ReadonlySet<string>,
): RecentSessionEntry[] {
  const out: RecentSessionEntry[] = [];
  for (const entry of state.engaged) {
    if (starredIds.has(entry.workspaceId)) continue;
    if (!openWorkspaceIds.has(entry.workspaceId)) continue;
    out.push(entry);
    if (out.length >= state.limit) break;
  }
  return out;
}

export function recordVisitedPane(
  panes: readonly KeepAlivePane[],
  target: { projectId: string; workspaceId: string | null },
  max = KEEP_ALIVE_MAX,
  now = Date.now(),
): KeepAlivePane[] {
  if (!target.projectId) return [...panes];
  const key = sessionKey(target.projectId, target.workspaceId);
  const rest = panes.filter((pane) => pane.key !== key);
  return [{ key, projectId: target.projectId, workspaceId: target.workspaceId, lastVisitedAt: now }, ...rest].slice(0, max);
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
    return { engaged: engaged.slice(0, MAX_STORED_RECENT), limit };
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
  readonly keepAlivePanes: readonly KeepAlivePane[];
  engage(target: { projectId: string; workspaceId: string }): void;
  setLimit(limit: RecentLimit): void;
}

const FALLBACK: RecentSessionsContextValue = {
  state: { engaged: [], limit: DEFAULT_RECENT_LIMIT },
  keepAlivePanes: [],
  engage: () => {},
  setLimit: () => {},
};

const RecentSessionsContext = createContext<RecentSessionsContextValue>(FALLBACK);

/** Tracks engaged-only recent sessions (persisted per browser with configurable 3/5/10 limit) plus an invisible LRU
 * keep-alive of the last 4 visited workspaces so sidebar switching stays instant with zero top tab chrome. */
export function RecentSessionsProvider({
  currentProjectId,
  currentWorkspaceId,
  children,
}: {
  currentProjectId: string | null;
  currentWorkspaceId: string | null;
  children: ReactNode;
}) {
  const [state, setState] = useState<RecentSessionsState>(() => loadRecentState());
  const [keepAlivePanes, setKeepAlivePanes] = useState<KeepAlivePane[]>(() =>
    currentProjectId ? recordVisitedPane([], { projectId: currentProjectId, workspaceId: currentWorkspaceId }) : [],
  );

  useEffect(() => {
    if (!currentProjectId) return;
    setKeepAlivePanes((prev) => {
      const key = sessionKey(currentProjectId, currentWorkspaceId);
      if (prev[0]?.key === key) return prev;
      return recordVisitedPane(prev, { projectId: currentProjectId, workspaceId: currentWorkspaceId });
    });
  }, [currentProjectId, currentWorkspaceId]);

  const engage = useCallback((target: { projectId: string; workspaceId: string }) => {
    setState((prev) => {
      const next = recordEngagedSession(prev, target);
      if (next !== prev) saveRecentState(next);
      return next;
    });
  }, []);

  const setLimit = useCallback((limit: RecentLimit) => {
    setState((prev) => {
      if (prev.limit === limit) return prev;
      const next = { ...prev, limit };
      saveRecentState(next);
      return next;
    });
  }, []);

  const value = useMemo<RecentSessionsContextValue>(
    () => ({ state, keepAlivePanes, engage, setLimit }),
    [state, keepAlivePanes, engage, setLimit],
  );

  return <RecentSessionsContext.Provider value={value}>{children}</RecentSessionsContext.Provider>;
}

export function useRecentSessions(): RecentSessionsContextValue {
  return useContext(RecentSessionsContext);
}
