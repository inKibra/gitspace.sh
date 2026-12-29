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
import { SidebarProvider } from '@gitspace/ui';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppSidebar, type AppSidebarProps } from './AppSidebar.js';
import { storePicked } from './board/location.js';
import { shows, workOf } from './board/work.js';
import type { RowItem } from './sidebar/rows.js';

/** Works in `workspaceId` of `projectId` at minute `minute`, with Recent showing `listed`. */
function worked(state: RecentSessionsState, projectId: string, workspaceId: string, minute: number, listed: ReadonlySet<string>, starred: ReadonlySet<string> = new Set()): RecentSessionsState {
  const shown = visibleRecentSessions(state, starred, listed).map(({ key }) => key);
  return recordEngagedSession(state, { projectId, workspaceId }, { shown, lists: (id) => listed.has(id) && !starred.has(id) }, minute * 60_000);
}
const rows = (state: RecentSessionsState, listed: ReadonlySet<string>, starred: ReadonlySet<string> = new Set()) => visibleRecentSessions(state, starred, listed).map(({ workspaceId }) => workspaceId);

describe('recent-sessions engine & Starred filter', () => {
  it('keeps Recent rows slot-stable when switching among visible items and replaces the least-recently-engaged slot on overflow', () => {
    const listed = new Set(['ws-1', 'ws-2', 'ws-3', 'ws-4', 'ws-5']);
    let state: RecentSessionsState = { engaged: [], limit: 3 };
    for (const n of [1, 2, 3]) state = worked(state, 'p1', `ws-${n}`, n, listed);
    // Initial 3 slots filled newest-first.
    expect(rows(state, listed)).toEqual(['ws-3', 'ws-2', 'ws-1']);
    // Re-engaging ws-1 (already in slot 2) updates its timestamp WITHOUT jumping it to slot 0!
    state = worked(state, 'p1', 'ws-1', 10, listed);
    expect(rows(state, listed)).toEqual(['ws-3', 'ws-2', 'ws-1']);
    // Engaging a new workspace ws-4 evicts the least-recently-engaged slot (ws-2 at t=2m), keeping ws-3 and ws-1 anchored in place.
    state = worked(state, 'p1', 'ws-4', 12, listed);
    expect(rows(state, listed)).toEqual(['ws-3', 'ws-4', 'ws-1']);
    // Starred workspaces are still deduplicated out of Recent.
    expect(rows(state, listed, new Set(['ws-4']))).toEqual(['ws-3', 'ws-1', 'ws-2']);
  });

  it('of a selected project keeps its own rows in their places, whatever is worked in elsewhere', () => {
    const bread = new Set(['b-1', 'b-2', 'b-3', 'b-4']), all = new Set([...bread, ...Array.from({ length: 30 }, (_, n) => `c-${n}`)]);
    let state: RecentSessionsState = { engaged: [], limit: 3 };
    for (const n of [1, 2, 3, 4]) state = worked(state, 'bread', `b-${n}`, n, bread);
    const before = rows(state, bread);
    // A busy project beside it neither moves its rows nor pushes them out.
    for (let n = 0; n < 30; n++) state = worked(state, 'cakes', `c-${n}`, 10 + n, bread);
    expect(rows(state, bread)).toEqual(before);
    // Nor does it push them out while all projects are listed.
    const seen = Array.from({ length: 30 }, (_, n) => n).reduce((busy, n) => worked(busy, 'cakes', `c-${n}`, 100 + n, all), state);
    expect(rows(seen, bread).toSorted()).toEqual(before.toSorted());
    // One of its rows, far below in the order of all projects, stays where it is when it is worked in.
    state = worked(state, 'bread', before[2] ?? '', 60, bread);
    expect(rows(state, bread)).toEqual(before);
    // A starred one that is worked in moves nothing either.
    const starred = new Set([before[0] ?? '']), kept = rows(state, bread, starred);
    state = worked(state, 'bread', before[0] ?? '', 70, bread, starred);
    expect(rows(state, bread, starred)).toEqual(kept);
  });

  it('the sidebar’s Recent is of the projects selected in it, and of all while none is', () => {
    window.localStorage.clear();
    window.localStorage.setItem('gitspace.recent-sessions.v1', JSON.stringify({ limit: 5, engaged: [['cakes', 'icing'], ['bread', 'oven'], ['bread', 'till']].map(([projectId, workspaceId], n) => ({ projectId, workspaceId, engagedAt: 100 - n })) }));
    const project = (id: string, workspaces: string[]): AppSidebarProps['projects'][number] => ({ id, name: id, lifecycle: 'active', workspaces: workspaces.map((name) => ({ id: name, projectId: id, name, branch: name, closedAt: null })) });
    const recent = () => {
      const html = renderToStaticMarkup(<RecentSessionsProvider><SidebarProvider persist={false}><AppSidebar view="agent" onView={() => undefined} selected={null} machines={[]} onSelectWorkspace={() => undefined} deployment={null}
        projects={[project('bread', ['oven', 'till']), project('cakes', ['icing'])]} /></SidebarProvider></RecentSessionsProvider>);
      return [...new DOMParser().parseFromString(html, 'text/html').querySelectorAll('section[aria-label="Recent"] [data-workspace-shortcut]')].map((row) => row.getAttribute('data-workspace-shortcut'));
    };
    expect(recent()).toEqual(['icing', 'oven', 'till']);
    storePicked(['bread']);
    expect(recent()).toEqual(['oven', 'till']);
    window.localStorage.clear();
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
