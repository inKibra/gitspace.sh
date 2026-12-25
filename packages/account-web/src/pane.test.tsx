// @vitest-environment happy-dom
import { act, useMemo, useRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Dialog, DialogContent, DialogTitle, RegionShown } from '@gitspace/ui';
import { LiveNotices, useLiveChanges } from './live-notices.js';
import { PaneContext, useNow, usePaneLink } from './pane.js';

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!Element.prototype.getAnimations) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function Shown({ search, children }: { search: string | null; children: ReactNode }) {
  const element = useRef<HTMLDivElement>(null);
  const pane = useMemo(() => ({ search, root: element }), [search]);
  return <div ref={element}><PaneContext.Provider value={pane}><RegionShown.Provider value={search !== null}>{children}</RegionShown.Provider></PaneContext.Provider></div>;
}

it('counts a hidden pane’s notices once, when it shows again', async () => {
  const notices = new LiveNotices();
  const key = { project: 'crumb', workspace: 'oven', resource: 'runtime' };
  function Count() { return <p>{useLiveChanges(key, notices) ?? 'none'}</p>; }
  await act(async () => root.render(<Shown search=""><Count /></Shown>));
  await act(async () => notices.receive({ ...key, version: 1 }));
  expect(container.textContent).toBe('1');
  await act(async () => root.render(<Shown search={null}><Count /></Shown>));
  for (const version of [2, 3]) await act(async () => notices.receive({ ...key, version }));
  expect(container.textContent).toBe('1');
  await act(async () => root.render(<Shown search=""><Count /></Shown>));
  expect(container.textContent).toBe('2');
});

it('runs no clock and reads no link while hidden', async () => {
  vi.useFakeTimers();
  function View() { return <p>{useNow(1_000)} {usePaneLink()?.get('entry') ?? 'no link'}</p>; }
  await act(async () => root.render(<Shown search="?entry=1024"><View /></Shown>));
  expect(container.textContent).toContain('1024');
  expect(vi.getTimerCount()).toBe(1);
  await act(async () => root.render(<Shown search={null}><View /></Shown>));
  expect(container.textContent).toContain('no link');
  expect(vi.getTimerCount()).toBe(0);
});

it('hides a dialog, which draws over the whole page, with its pane, and shows it again with it', async () => {
  const dialog = <Dialog open onOpenChange={() => {}}><DialogContent><DialogTitle>Rename the oven</DialogTitle></DialogContent></Dialog>;
  await act(async () => root.render(<Shown search="">{dialog}</Shown>));
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  await act(async () => root.render(<Shown search={null}>{dialog}</Shown>));
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]:not([data-closed])')).toBeNull());
  await act(async () => root.render(<Shown search="">{dialog}</Shown>));
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Rename the oven');
});
