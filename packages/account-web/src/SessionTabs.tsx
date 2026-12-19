import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DropdownContent, DropdownMenu, DropdownSeparator, DropdownTrigger, MenuItem, Tooltip } from '@gitspace/ui';
import { Pin01, Plus, Star01, XClose } from '@untitledui/icons';
import { sidebarWorkspaceSummary, type SidebarProject } from './AppSidebar.js';
import { StatusDot, workspaceStatusColor } from './GitSpaceShell.js';
import { usePersonalStars } from './personal-stars.js';

export interface SessionTab {
  readonly key: string;
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly pinned: boolean;
  /** False while merely peeking/triaging (can be replaced by the next click); true once the user engages or pins it. */
  readonly engaged: boolean;
  readonly lastActiveAt: number;
}

export interface SessionTabTarget {
  readonly projectId: string;
  readonly workspaceId: string | null;
}

export interface SessionTabsState {
  readonly tabs: readonly SessionTab[];
  readonly activeKey: string | null;
}

export const SESSION_TABS_STORAGE_KEY = 'gitspace.session-tabs.v1';
export const SESSION_TABS_KEEP_ALIVE_MAX = 4;

export function sessionTabKey(projectId: string, workspaceId: string | null): string {
  return `${projectId}:${workspaceId ?? ''}`;
}

function partitionPinned(tabs: readonly SessionTab[]): SessionTab[] {
  const pinned: SessionTab[] = [];
  const rest: SessionTab[] = [];
  for (const tab of tabs) (tab.pinned ? pinned : rest).push(tab);
  return [...pinned, ...rest];
}

/** Opens or focuses a session tab. Reuses the active unpinned preview slot unless `forceNew` or the active tab is engaged/pinned. */
export function openSessionTab(
  state: SessionTabsState,
  target: SessionTabTarget,
  options: { forceNew?: boolean; engage?: boolean; now?: number } = {},
): SessionTabsState {
  if (!target.projectId) return state;
  const now = options.now ?? Date.now();
  const key = sessionTabKey(target.projectId, target.workspaceId);
  const existingIndex = state.tabs.findIndex((tab) => tab.key === key);
  if (existingIndex !== -1) {
    const updated = state.tabs.map((tab, idx) =>
      idx === existingIndex
        ? { ...tab, lastActiveAt: now, engaged: tab.engaged || options.engage === true }
        : tab,
    );
    return { tabs: updated, activeKey: key };
  }

  const nextTab: SessionTab = {
    key,
    projectId: target.projectId,
    workspaceId: target.workspaceId,
    pinned: false,
    engaged: options.forceNew === true || options.engage === true,
    lastActiveAt: now,
  };

  if (!options.forceNew && state.activeKey) {
    const activeIndex = state.tabs.findIndex((tab) => tab.key === state.activeKey);
    const active = activeIndex !== -1 ? state.tabs[activeIndex] : undefined;
    if (active && !active.pinned && !active.engaged) {
      const replaced = state.tabs.map((tab, idx) => (idx === activeIndex ? nextTab : tab));
      return { tabs: replaced, activeKey: key };
    }
  }

  return { tabs: partitionPinned([...state.tabs, nextTab]), activeKey: key };
}

/** Promotes a preview tab so subsequent sidebar clicks open a new tab instead of replacing it. */
export function engageSessionTab(state: SessionTabsState, key: string | null): SessionTabsState {
  if (!key) return state;
  const target = state.tabs.find((tab) => tab.key === key);
  if (!target || target.engaged) return state;
  return {
    ...state,
    tabs: state.tabs.map((tab) => (tab.key === key ? { ...tab, engaged: true } : tab)),
  };
}

export function togglePinSessionTab(state: SessionTabsState, key: string): SessionTabsState {
  if (!state.tabs.some((tab) => tab.key === key)) return state;
  const updated = state.tabs.map((tab) =>
    tab.key === key ? { ...tab, pinned: !tab.pinned, engaged: true } : tab,
  );
  return { ...state, tabs: partitionPinned(updated) };
}

export function closeSessionTab(state: SessionTabsState, key: string): SessionTabsState {
  const index = state.tabs.findIndex((tab) => tab.key === key);
  if (index === -1) return state;
  const remaining = state.tabs.filter((tab) => tab.key !== key);
  if (state.activeKey !== key) return { tabs: remaining, activeKey: state.activeKey };
  if (remaining.length === 0) return { tabs: [], activeKey: null };
  // Prefer the most recently used remaining tab for natural back-and-forth flow.
  const nextActive = remaining.reduce((best, candidate) => (candidate.lastActiveAt > best.lastActiveAt ? candidate : best), remaining[0]!);
  return { tabs: remaining, activeKey: nextActive.key };
}

export function closeOtherSessionTabs(state: SessionTabsState, keepKey: string): SessionTabsState {
  const remaining = state.tabs.filter((tab) => tab.key === keepKey || tab.pinned);
  const nextActive = remaining.some((tab) => tab.key === keepKey) ? keepKey : (remaining[0]?.key ?? null);
  return { tabs: remaining, activeKey: nextActive };
}

export function reorderSessionTabs(state: SessionTabsState, fromKey: string, toKey: string): SessionTabsState {
  if (fromKey === toKey) return state;
  const fromIndex = state.tabs.findIndex((tab) => tab.key === fromKey);
  const toIndex = state.tabs.findIndex((tab) => tab.key === toKey);
  if (fromIndex === -1 || toIndex === -1) return state;
  const from = state.tabs[fromIndex]!;
  const to = state.tabs[toIndex]!;
  if (from.pinned !== to.pinned) return state;
  const next = [...state.tabs];
  next.splice(fromIndex, 1);
  next.splice(toIndex, 0, from);
  return { ...state, tabs: next };
}

/** Returns up to `max` tab keys (always including `activeKey`) ordered by recency to stay mounted in LRU keep-alive. */
export function keepAliveTabKeys(state: SessionTabsState, max = SESSION_TABS_KEEP_ALIVE_MAX): string[] {
  const sorted = [...state.tabs].sort((a, b) => {
    if (a.key === state.activeKey) return -1;
    if (b.key === state.activeKey) return 1;
    return b.lastActiveAt - a.lastActiveAt;
  });
  return sorted.slice(0, max).map((tab) => tab.key);
}

export function loadSessionTabs(): SessionTabsState {
  try {
    const raw = window.localStorage.getItem(SESSION_TABS_STORAGE_KEY);
    if (!raw) return { tabs: [], activeKey: null };
    const parsed = JSON.parse(raw) as { tabs?: unknown; activeKey?: unknown };
    if (!Array.isArray(parsed.tabs)) return { tabs: [], activeKey: null };
    const tabs: SessionTab[] = [];
    const seen = new Set<string>();
    for (const item of parsed.tabs) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.projectId !== 'string' || !rec.projectId) continue;
      const workspaceId = typeof rec.workspaceId === 'string' && rec.workspaceId ? rec.workspaceId : null;
      const key = sessionTabKey(rec.projectId, workspaceId);
      if (seen.has(key)) continue;
      seen.add(key);
      tabs.push({
        key,
        projectId: rec.projectId,
        workspaceId,
        pinned: rec.pinned === true,
        engaged: rec.engaged === true || rec.pinned === true,
        lastActiveAt: typeof rec.lastActiveAt === 'number' ? rec.lastActiveAt : 0,
      });
    }
    const activeKey = typeof parsed.activeKey === 'string' && seen.has(parsed.activeKey) ? parsed.activeKey : (tabs[0]?.key ?? null);
    return { tabs: partitionPinned(tabs), activeKey };
  } catch {
    return { tabs: [], activeKey: null };
  }
}

export function saveSessionTabs(state: SessionTabsState): void {
  try {
    window.localStorage.setItem(SESSION_TABS_STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* ignore storage errors */
  }
}

export interface SessionTabsContextValue {
  readonly state: SessionTabsState;
  readonly mountedKeys: readonly string[];
  openTab(target: SessionTabTarget, options?: { forceNew?: boolean; engage?: boolean }): void;
  engageActive(): void;
  togglePin(key: string): void;
  closeTab(key: string): void;
  closeOthers(keepKey: string): void;
  reorder(fromKey: string, toKey: string): void;
}

const NOOP_CONTEXT: SessionTabsContextValue = {
  state: { tabs: [], activeKey: null },
  mountedKeys: [],
  openTab: () => {},
  engageActive: () => {},
  togglePin: () => {},
  closeTab: () => {},
  closeOthers: () => {},
  reorder: () => {},
};

const SessionTabsContext = createContext<SessionTabsContextValue>(NOOP_CONTEXT);

export function SessionTabsProvider({
  currentProjectId,
  currentWorkspaceId,
  onNavigateTab,
  onAllTabsClosed,
  children,
}: {
  currentProjectId: string | null;
  currentWorkspaceId: string | null;
  onNavigateTab(projectId: string, workspaceId: string | null): void;
  onAllTabsClosed(): void;
  children: ReactNode;
}) {
  const [state, setState] = useState<SessionTabsState>(() => loadSessionTabs());
  const forceNewNextRef = useRef(false);
  const onNavigateTabRef = useRef(onNavigateTab);
  onNavigateTabRef.current = onNavigateTab;
  const onAllTabsClosedRef = useRef(onAllTabsClosed);
  onAllTabsClosedRef.current = onAllTabsClosed;

  // Sync URL navigation into the tab strip (direct links, browser Back/Forward, sidebar clicks).
  useEffect(() => {
    if (!currentProjectId) return;
    const forceNew = forceNewNextRef.current;
    forceNewNextRef.current = false;
    setState((prev) => {
      const targetKey = sessionTabKey(currentProjectId, currentWorkspaceId);
      if (prev.activeKey === targetKey && prev.tabs.some((tab) => tab.key === targetKey)) return prev;
      const next = openSessionTab(prev, { projectId: currentProjectId, workspaceId: currentWorkspaceId }, { forceNew });
      saveSessionTabs(next);
      return next;
    });
  }, [currentProjectId, currentWorkspaceId]);

  const update = useCallback((updater: (prev: SessionTabsState) => SessionTabsState) => {
    setState((prev) => {
      const next = updater(prev);
      if (next !== prev) saveSessionTabs(next);
      return next;
    });
  }, []);

  const openTab = useCallback((target: SessionTabTarget, options?: { forceNew?: boolean; engage?: boolean }) => {
    if (options?.forceNew) forceNewNextRef.current = true;
    update((prev) => openSessionTab(prev, target, options));
    onNavigateTabRef.current(target.projectId, target.workspaceId);
  }, [update]);

  const engageActive = useCallback(() => {
    update((prev) => engageSessionTab(prev, prev.activeKey));
  }, [update]);

  const togglePin = useCallback((key: string) => {
    update((prev) => togglePinSessionTab(prev, key));
  }, [update]);

  const closeTab = useCallback((key: string) => {
    const nextTarget: { value: SessionTabTarget | null | 'unchanged' } = { value: 'unchanged' };
    setState((prev) => {
      const wasActive = prev.activeKey === key;
      const next = closeSessionTab(prev, key);
      saveSessionTabs(next);
      if (wasActive) {
        const chosen = next.activeKey ? next.tabs.find((tab) => tab.key === next.activeKey) ?? null : null;
        nextTarget.value = chosen ? { projectId: chosen.projectId, workspaceId: chosen.workspaceId } : null;
      }
      return next;
    });
    if (nextTarget.value === null) onAllTabsClosedRef.current();
    else if (nextTarget.value !== 'unchanged') onNavigateTabRef.current(nextTarget.value.projectId, nextTarget.value.workspaceId);
  }, []);

  const closeOthers = useCallback((keepKey: string) => {
    update((prev) => closeOtherSessionTabs(prev, keepKey));
  }, [update]);

  const reorder = useCallback((fromKey: string, toKey: string) => {
    update((prev) => reorderSessionTabs(prev, fromKey, toKey));
  }, [update]);

  // Safe browser-friendly keyboard shortcuts (Alt+1..9, Alt+[/], Alt+W).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.metaKey || event.ctrlKey) return;
      if (event.key >= '1' && event.key <= '9') {
        const tab = state.tabs[Number(event.key) - 1];
        if (!tab) return;
        event.preventDefault();
        openTab({ projectId: tab.projectId, workspaceId: tab.workspaceId });
        return;
      }
      if ((event.key === '[' || event.key === ']') && state.tabs.length > 1 && state.activeKey) {
        const idx = state.tabs.findIndex((tab) => tab.key === state.activeKey);
        if (idx === -1) return;
        event.preventDefault();
        const delta = event.key === ']' ? 1 : -1;
        const next = state.tabs[(idx + delta + state.tabs.length) % state.tabs.length]!;
        openTab({ projectId: next.projectId, workspaceId: next.workspaceId });
        return;
      }
      if (event.key.toLowerCase() === 'w' && state.activeKey) {
        const active = state.tabs.find((tab) => tab.key === state.activeKey);
        if (active && !active.pinned) {
          event.preventDefault();
          closeTab(active.key);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [state.tabs, state.activeKey, openTab, closeTab]);

  const mountedKeys = useMemo(() => keepAliveTabKeys(state, SESSION_TABS_KEEP_ALIVE_MAX), [state]);

  const value = useMemo<SessionTabsContextValue>(
    () => ({ state, mountedKeys, openTab, engageActive, togglePin, closeTab, closeOthers, reorder }),
    [state, mountedKeys, openTab, engageActive, togglePin, closeTab, closeOthers, reorder],
  );

  return <SessionTabsContext.Provider value={value}>{children}</SessionTabsContext.Provider>;
}

export function useSessionTabs(): SessionTabsContextValue {
  return useContext(SessionTabsContext);
}

/** Always-visible top session tab strip inside the main pane (`SidebarInset`). */
export function SessionTabsBar({
  projects,
  onOpenNewTab,
}: {
  projects: readonly SidebarProject[];
  onOpenNewTab(): void;
}) {
  const { state, openTab, engageActive, togglePin, closeTab, closeOthers, reorder } = useSessionTabs();
  const { isStarred, toggleStar } = usePersonalStars();
  const [draggingKey, setDraggingKey] = useState<string | null>(null);

  const resolve = useCallback((tab: SessionTab) => {
    const project = projects.find((entry) => entry.id === tab.projectId);
    const workspace = tab.workspaceId ? project?.workspaces.find((entry) => entry.id === tab.workspaceId) : undefined;
    const summary = workspace ? sidebarWorkspaceSummary(workspace) : undefined;
    const color = summary
      ? workspaceStatusColor(summary)
      : project?.base?.status
        ? workspaceStatusColor({ holder: project.base.holder, closedAt: null, status: project.base.status })
        : 'dim';
    const label = workspace ? workspace.name : project ? `${project.name} · agent` : (tab.workspaceId ?? tab.projectId);
    const projectName = project?.name ?? tab.projectId;
    return { label, projectName, color, isWorkspace: tab.workspaceId !== null };
  }, [projects]);

  const activeTab = state.activeKey ? state.tabs.find((tab) => tab.key === state.activeKey) ?? null : null;
  const activeWorkspaceId = activeTab?.workspaceId ?? null;
  const activeStarred = activeWorkspaceId !== null && isStarred(activeWorkspaceId);

  return <div
    role="tablist"
    aria-label="Open sessions"
    data-session-tabs=""
    className="flex h-9 shrink-0 items-center gap-0.5 border-b border-border bg-surface-1/80 px-1.5"
  >
    <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {state.tabs.length === 0 ? (
        <span className="px-2 text-[12px] text-muted-foreground">No open sessions · pick one from the sidebar or +</span>
      ) : state.tabs.map((tab) => {
        const active = tab.key === state.activeKey;
        const { label, projectName, color, isWorkspace } = resolve(tab);
        const starred = tab.workspaceId !== null && isStarred(tab.workspaceId);
        const preview = !tab.engaged && !tab.pinned;
        let menuIndex = 0;
        return <div
          key={tab.key}
          role="tab"
          aria-selected={active}
          data-tab-key={tab.key}
          data-tab-preview={preview ? 'true' : undefined}
          draggable
          onDragStart={() => setDraggingKey(tab.key)}
          onDragOver={(event) => { if (draggingKey && draggingKey !== tab.key) event.preventDefault(); }}
          onDrop={(event) => {
            event.preventDefault();
            if (draggingKey && draggingKey !== tab.key) reorder(draggingKey, tab.key);
            setDraggingKey(null);
          }}
          onDragEnd={() => setDraggingKey(null)}
          onMouseDown={(event) => {
            if (event.button === 1 && !tab.pinned) {
              event.preventDefault();
              closeTab(tab.key);
            }
          }}
          onDoubleClick={() => {
            if (active && preview) engageActive();
            else togglePin(tab.key);
          }}
          className={`group relative flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] transition-colors ${
            tab.pinned ? 'max-w-[148px]' : 'max-w-[216px]'
          } ${
            active
              ? 'bg-background text-foreground shadow-[inset_0_0_0_1px_var(--border)]'
              : 'text-muted-foreground hover:bg-hover hover:text-foreground'
          }`}
          title={`${label} · ${projectName}${preview ? ' (preview tab — interact or double-click to keep open)' : ''}${tab.pinned ? ' · pinned' : ''}`}
        >
          <button
            type="button"
            onClick={() => openTab({ projectId: tab.projectId, workspaceId: tab.workspaceId })}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none"
          >
            <StatusDot color={color} />
            {tab.pinned ? <Pin01 width={11} height={11} strokeWidth={2} className="shrink-0 text-muted-foreground" /> : null}
            <span className={`truncate ${preview ? 'italic' : 'font-medium'}`}>{label}</span>
            {starred ? <Star01 width={11} height={11} strokeWidth={2} className="shrink-0 fill-amber-400 text-amber-500" /> : null}
          </button>
          <DropdownMenu>
            <DropdownTrigger
              render={<button
                type="button"
                aria-label={`Tab actions for ${label}`}
                className="sr-only focus:not-sr-only"
              >
                ···
              </button>}
            />
            <DropdownContent align="start">
              <MenuItem index={menuIndex++} label={tab.pinned ? 'Unpin tab' : 'Pin tab'} onSelect={() => togglePin(tab.key)} />
              {isWorkspace && tab.workspaceId ? (
                <MenuItem index={menuIndex++} label={starred ? 'Remove star' : 'Star workspace'} onSelect={() => toggleStar(tab.workspaceId!)} />
              ) : null}
              <DropdownSeparator />
              {!tab.pinned ? <MenuItem index={menuIndex++} label="Close tab" onSelect={() => closeTab(tab.key)} /> : null}
              <MenuItem index={menuIndex++} label="Close other tabs" onSelect={() => closeOthers(tab.key)} />
            </DropdownContent>
          </DropdownMenu>
          {!tab.pinned ? (
            <button
              type="button"
              aria-label={`Close ${label}`}
              onClick={(event) => { event.stopPropagation(); closeTab(tab.key); }}
              className={`flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground ${
                active ? 'opacity-70 hover:opacity-100' : 'opacity-0 group-hover:opacity-80 focus:opacity-100'
              }`}
            >
              <XClose width={11} height={11} strokeWidth={2} />
            </button>
          ) : null}
        </div>;
      })}
      <Tooltip content="Open session in new tab" side="bottom">
        <button
          type="button"
          aria-label="Open session in new tab"
          onClick={onOpenNewTab}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
        >
          <Plus width={14} height={14} strokeWidth={1.75} />
        </button>
      </Tooltip>
    </div>
    {activeWorkspaceId ? (
      <Tooltip content={activeStarred ? 'Remove star from this workspace' : 'Star this workspace'} side="bottom">
        <button
          type="button"
          aria-label={activeStarred ? 'Remove star from this workspace' : 'Star this workspace'}
          aria-pressed={activeStarred}
          onClick={() => toggleStar(activeWorkspaceId)}
          className={`flex size-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-hover ${
            activeStarred ? 'text-amber-500' : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          <Star01 width={14} height={14} strokeWidth={1.75} className={activeStarred ? 'fill-amber-400 text-amber-500' : undefined} />
        </button>
      </Tooltip>
    ) : null}
  </div>;
}
