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
  it('records only engaged sessions, deduplicates against starred, and respects configurable limit (3/5/10)', () => {
    let state: RecentSessionsState = { engaged: [], limit: DEFAULT_RECENT_LIMIT };
    for (let i = 1; i <= 7; i++) {
      state = recordEngagedSession(state, { projectId: 'p1', workspaceId: `ws-${i}` }, i * 60_000);
    }
    const openIds = new Set(['ws-1', 'ws-2', 'ws-3', 'ws-4', 'ws-5', 'ws-6', 'ws-7']);
    const starred = new Set(['ws-7', 'ws-5']);

    // Default limit 5, newest first, excluding ws-7 and ws-5 (already in Starred).
    expect(visibleRecentSessions(state, starred, openIds).map((e) => e.workspaceId)).toEqual([
      'ws-6', 'ws-4', 'ws-3', 'ws-2', 'ws-1',
    ]);

    // Lowering limit to 3 trims immediately.
    expect(visibleRecentSessions({ ...state, limit: 3 }, starred, openIds).map((e) => e.workspaceId)).toEqual([
      'ws-6', 'ws-4', 'ws-3',
    ]);

    // Re-engaging ws-2 promotes it to the top.
    state = recordEngagedSession(state, { projectId: 'p1', workspaceId: 'ws-2' }, 10 * 60_000);
    expect(visibleRecentSessions({ ...state, limit: 3 }, starred, openIds).map((e) => e.workspaceId)).toEqual([
      'ws-2', 'ws-6', 'ws-4',
    ]);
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
