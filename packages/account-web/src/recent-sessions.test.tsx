// @vitest-environment happy-dom
import { act, useLayoutEffect, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RECENT_LIMIT,
  RecentSessionsProvider,
  recordEngagedSession,
  useRecentSessions,
  visibleRecentSessions,
  type RecentSessionsState,
} from './recent-sessions.js';
import { shows, workOf } from './board/work.js';
import type { RowItem } from './sidebar/rows.js';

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
      return <RecentSessionsProvider>{children}</RecentSessionsProvider>;
    }

    await act(async () => {
      root.render(<Parent><Child onSideEffect={(v) => setMirrorRef?.(v)} /></Parent>);
    });
    expect(childRenders).toBeLessThan(5);
    await act(async () => root.unmount());
    container.remove();
  });

  it('lets a tick through that puts the workspace into Recent', async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    function Pane() {
      const { state, engage } = useRecentSessions();
      const [ticked, setTicked] = useState(false);
      return <div onClickCapture={() => engage({ projectId: 'p1', workspaceId: 'ws-1' })}>
        <label><input type="checkbox" checked={ticked} onChange={(event) => setTicked(event.target.checked)} />{state.engaged.length} recent</label>
      </div>;
    }
    window.localStorage.clear();
    await act(async () => root.render(<RecentSessionsProvider><Pane /></RecentSessionsProvider>));
    const box = container.querySelector('input');
    // A browser runs what React has pending between two listeners of one event.
    container.querySelector('label')?.addEventListener('click', () => flushSync(() => {}), true);
    await act(async () => {
      box?.click();
      await new Promise((resolve) => { setTimeout(resolve, 5); });
    });
    expect(box?.checked).toBe(true);
    expect(container.textContent).toBe('1 recent');
    await act(async () => root.unmount());
    container.remove();
  });

  it('matches starred filter in sidebar rows', () => {
    const base = {
      id: 'ws-1', name: 'Demo', branch: 'demo', dependsOn: [], relatedTo: [], stackedOn: null,
      position: null, aheadOfParent: null, known: true, status: undefined,
      workspace: { id: 'ws-1', projectId: 'p1', name: 'Demo', branch: 'demo', closedAt: null } as RowItem['workspace'],
      summary: undefined, state: 'waiting', phase: 'code', handleHolders: [], mine: false, starred: true, pinned: false, waitingOn: null,
    } satisfies RowItem;
    const works = workOf([{ name: 'Demo', items: [base, { ...base, id: 'ws-2', starred: false }], pullRequests: {} }], null, null, Date.now());
    expect(works.filter((work) => shows(work, 'starred')).map(({ item }) => item.id)).toEqual(['ws-1']);
  });
});
