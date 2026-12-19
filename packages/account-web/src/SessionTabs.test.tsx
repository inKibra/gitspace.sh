// @vitest-environment happy-dom
import { act, useLayoutEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import {
  closeOtherSessionTabs,
  closeSessionTab,
  engageSessionTab,
  keepAliveTabKeys,
  openSessionTab,
  reorderSessionTabs,
  SessionTabsProvider,
  sessionTabKey,
  togglePinSessionTab,
  useSessionTabs,
  type SessionTabsState,
} from './SessionTabs.js';
import { matches, type RowItem } from './sidebar/rows.js';

describe('SessionTabs state engine', () => {
  it('reuses a single preview slot while peeking, then opens new tabs once engaged', () => {
    let state: SessionTabsState = { tabs: [], activeKey: null };
    state = openSessionTab(state, { projectId: 'p1', workspaceId: 'ws-1' }, { now: 100 });
    expect(state.tabs.map((t) => t.key)).toEqual(['p1:ws-1']);
    expect(state.tabs[0]?.engaged).toBe(false);

    // Peeking at ws-2 replaces ws-1 instead of creating clutter.
    state = openSessionTab(state, { projectId: 'p1', workspaceId: 'ws-2' }, { now: 200 });
    expect(state.tabs.map((t) => t.key)).toEqual(['p1:ws-2']);
    expect(state.activeKey).toBe('p1:ws-2');

    // Engaging ws-2 locks it in; clicking ws-3 now opens a new tab beside it.
    state = engageSessionTab(state, state.activeKey);
    expect(state.tabs[0]?.engaged).toBe(true);
    state = openSessionTab(state, { projectId: 'p1', workspaceId: 'ws-3' }, { now: 300 });
    expect(state.tabs.map((t) => t.key)).toEqual(['p1:ws-2', 'p1:ws-3']);
    expect(state.activeKey).toBe('p1:ws-3');

    // Clicking an already-open workspace focuses it without duplicating.
    state = openSessionTab(state, { projectId: 'p1', workspaceId: 'ws-2' }, { now: 400 });
    expect(state.tabs.map((t) => t.key)).toEqual(['p1:ws-2', 'p1:ws-3']);
    expect(state.activeKey).toBe('p1:ws-2');
  });

  it('forceNew opens a new engaged tab and pinning keeps tabs partitioned on the left', () => {
    let state: SessionTabsState = { tabs: [], activeKey: null };
    state = openSessionTab(state, { projectId: 'p1', workspaceId: 'ws-1' }, { forceNew: true, now: 10 });
    state = openSessionTab(state, { projectId: 'p1', workspaceId: 'ws-2' }, { forceNew: true, now: 20 });
    state = openSessionTab(state, { projectId: 'p1', workspaceId: 'ws-3' }, { forceNew: true, now: 30 });

    state = togglePinSessionTab(state, 'p1:ws-3');
    expect(state.tabs.map((t) => [t.key, t.pinned])).toEqual([
      ['p1:ws-3', true],
      ['p1:ws-1', false],
      ['p1:ws-2', false],
    ]);

    // Reordering inside the unpinned partition works; crossing into pinned is ignored.
    state = reorderSessionTabs(state, 'p1:ws-2', 'p1:ws-1');
    expect(state.tabs.map((t) => t.key)).toEqual(['p1:ws-3', 'p1:ws-2', 'p1:ws-1']);
    state = reorderSessionTabs(state, 'p1:ws-1', 'p1:ws-3');
    expect(state.tabs.map((t) => t.key)).toEqual(['p1:ws-3', 'p1:ws-2', 'p1:ws-1']);

    // closeOtherSessionTabs keeps pinned tabs alongside the kept tab.
    state = closeOtherSessionTabs(state, 'p1:ws-1');
    expect(state.tabs.map((t) => t.key)).toEqual(['p1:ws-3', 'p1:ws-1']);
  });

  it('picks MRU neighbor on close and caps keepAliveTabKeys at 4 including activeKey', () => {
    let state: SessionTabsState = { tabs: [], activeKey: null };
    for (let i = 1; i <= 6; i++) {
      state = openSessionTab(state, { projectId: 'p1', workspaceId: `ws-${i}` }, { forceNew: true, now: i * 100 });
    }
    // Activate ws-2 with timestamp 50 so it is oldest, yet keepAlive MUST still include activeKey.
    state = {
      ...state,
      activeKey: sessionTabKey('p1', 'ws-2'),
      tabs: state.tabs.map((t) => (t.key === 'p1:ws-2' ? { ...t, lastActiveAt: 50 } : t)),
    };
    expect(keepAliveTabKeys(state, 4)).toEqual(['p1:ws-2', 'p1:ws-6', 'p1:ws-5', 'p1:ws-4']);

    // Closing active tab selects the highest lastActiveAt tab (ws-6).
    const afterClose = closeSessionTab(state, 'p1:ws-2');
    expect(afterClose.activeKey).toBe('p1:ws-6');
  });

  it('matches starred filter in sidebar rows', () => {
    const base = {
      id: 'ws-1',
      name: 'Demo',
      branch: 'demo',
      dependsOn: [],
      relatedTo: [],
      stackedOn: null,
      position: null,
      aheadOfParent: null,
      known: true,
      status: undefined,
      workspace: { id: 'ws-1', projectId: 'p1', name: 'Demo', branch: 'demo', closedAt: null } as RowItem['workspace'],
      summary: undefined,
      state: 'waiting',
      phase: 'code',
      handleHolders: [],
      mine: false,
      starred: true,
      waitingOn: null,
    } satisfies RowItem;
    expect(matches(base, 'starred')).toBe(true);
    expect(matches({ ...base, starred: false }, 'starred')).toBe(false);
  });

  it('keeps SessionTabsContext value referentially stable across parent re-renders with inline callbacks', async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    let childRenders = 0;

    function Child({ onSideEffect }: { onSideEffect: (obj: object) => void }) {
      useSessionTabs();
      childRenders += 1;
      useLayoutEffect(() => { onSideEffect({}); });
      return <div>ok</div>;
    }

    let setMirrorRef: ((v: object) => void) | null = null;
    function Parent({ children }: { children: ReactNode }) {
      const [, setMirror] = useState<object | null>(null);
      setMirrorRef = setMirror;
      return <SessionTabsProvider
        currentProjectId="p1"
        currentWorkspaceId="ws-1"
        onNavigateTab={() => {}}
        onAllTabsClosed={() => {}}
      >
        {children}
      </SessionTabsProvider>;
    }

    await act(async () => {
      root.render(<Parent><Child onSideEffect={(v) => setMirrorRef?.(v)} /></Parent>);
    });
    expect(childRenders).toBeLessThan(5);
    await act(async () => root.unmount());
    container.remove();
  });
});
