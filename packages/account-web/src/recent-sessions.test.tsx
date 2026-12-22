// @vitest-environment happy-dom
import { act, useLayoutEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RECENT_LIMIT,
  RecentSessionsProvider,
  recordEngagedSession,
  recordVisitedPane,
  useRecentSessions,
  visibleRecentSessions,
  type RecentSessionsState,
} from './recent-sessions.js';
import { matches, type RowItem } from './sidebar/rows.js';

describe('recent-sessions engine & Starred filter', () => {
  it('keeps Recent rows slot-stable when switching among visible items and replaces the least-recently-engaged slot on overflow', () => {
    let state: RecentSessionsState = { engaged: [], limit: 3 };
    state = recordEngagedSession(state, { projectId: 'p1', workspaceId: 'ws-1' }, 1 * 60_000);
    state = recordEngagedSession(state, { projectId: 'p1', workspaceId: 'ws-2' }, 2 * 60_000);
    state = recordEngagedSession(state, { projectId: 'p1', workspaceId: 'ws-3' }, 3 * 60_000);
    const openIds = new Set(['ws-1', 'ws-2', 'ws-3', 'ws-4', 'ws-5']);
    const starred = new Set<string>();

    // Initial 3 slots filled newest-first.
    expect(visibleRecentSessions(state, starred, openIds).map((e) => e.workspaceId)).toEqual(['ws-3', 'ws-2', 'ws-1']);

    // Re-engaging ws-1 (already in slot 2) updates its timestamp WITHOUT jumping it to slot 0!
    state = recordEngagedSession(state, { projectId: 'p1', workspaceId: 'ws-1' }, 10 * 60_000);
    expect(visibleRecentSessions(state, starred, openIds).map((e) => e.workspaceId)).toEqual(['ws-3', 'ws-2', 'ws-1']);

    // Engaging a new workspace ws-4 evicts the least-recently-engaged slot (ws-2 at t=2m), keeping ws-3 and ws-1 anchored in place.
    state = recordEngagedSession(state, { projectId: 'p1', workspaceId: 'ws-4' }, 12 * 60_000);
    expect(visibleRecentSessions(state, starred, openIds).map((e) => e.workspaceId)).toEqual(['ws-3', 'ws-4', 'ws-1']);

    // Starred workspaces are still deduplicated out of Recent.
    expect(visibleRecentSessions(state, new Set(['ws-4']), openIds).map((e) => e.workspaceId)).toEqual(['ws-3', 'ws-1', 'ws-2']);
  });
  it('caps invisible LRU keep-alive panes at 4 with most recently visited first', () => {
    let panes = recordVisitedPane([], { projectId: 'p1', workspaceId: 'ws-1' }, 4, 1);
    panes = recordVisitedPane(panes, { projectId: 'p1', workspaceId: 'ws-2' }, 4, 2);
    panes = recordVisitedPane(panes, { projectId: 'p1', workspaceId: 'ws-3' }, 4, 3);
    panes = recordVisitedPane(panes, { projectId: 'p1', workspaceId: 'ws-4' }, 4, 4);
    panes = recordVisitedPane(panes, { projectId: 'p1', workspaceId: 'ws-5' }, 4, 5);
    expect(panes.map((p) => p.workspaceId)).toEqual(['ws-5', 'ws-4', 'ws-3', 'ws-2']);

    // Revisiting ws-3 moves it to front without duplicating.
    panes = recordVisitedPane(panes, { projectId: 'p1', workspaceId: 'ws-3' }, 4, 6);
    expect(panes.map((p) => p.workspaceId)).toEqual(['ws-3', 'ws-5', 'ws-4', 'ws-2']);
  });

  it('keeps RecentSessionsContext referentially stable across parent re-renders', async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    let childRenders = 0;

    function Child({ onSideEffect }: { onSideEffect: (obj: object) => void }) {
      useRecentSessions();
      childRenders += 1;
      useLayoutEffect(() => { onSideEffect({}); });
      return <div>ok</div>;
    }

    let setMirrorRef: ((v: object) => void) | null = null;
    function Parent({ children }: { children: ReactNode }) {
      const [, setMirror] = useState<object | null>(null);
      setMirrorRef = setMirror;
      return <RecentSessionsProvider currentProjectId="p1" currentWorkspaceId="ws-1">{children}</RecentSessionsProvider>;
    }

    await act(async () => {
      root.render(<Parent><Child onSideEffect={(v) => setMirrorRef?.(v)} /></Parent>);
    });
    expect(childRenders).toBeLessThan(5);
    await act(async () => root.unmount());
    container.remove();
  });

  it('matches starred filter in sidebar rows', () => {
    const base = {
      id: 'ws-1', name: 'Demo', branch: 'demo', dependsOn: [], relatedTo: [], stackedOn: null,
      position: null, aheadOfParent: null, known: true, status: undefined,
      workspace: { id: 'ws-1', projectId: 'p1', name: 'Demo', branch: 'demo', closedAt: null } as RowItem['workspace'],
      summary: undefined, state: 'waiting', phase: 'code', handleHolders: [], mine: false, starred: true, waitingOn: null,
    } satisfies RowItem;
    expect(matches(base, 'starred')).toBe(true);
    expect(matches({ ...base, starred: false }, 'starred')).toBe(false);
  });
});
