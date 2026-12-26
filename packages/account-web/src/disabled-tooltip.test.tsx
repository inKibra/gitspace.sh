// @vitest-environment happy-dom
import { Button, Tooltip } from '@gitspace/ui';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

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
  vi.unstubAllGlobals();
});

it('shows why a button is disabled on a wrapper that can be reached, and a press on it opens nothing behind it', async () => {
  const behind = vi.fn(), release = vi.fn();
  const show = (why: string | null) => act(async () => root.render(<div onClick={behind}>
    <Tooltip content={why ?? 'Release machines'} delayDuration={0}><Button disabled={why !== null} onClick={(event) => { event.stopPropagation(); release(); }}>Release</Button></Tooltip>
  </div>));
  await show('Theo holds Rye menu: ask for the handle');
  const button = container.querySelector('button');
  expect(button?.disabled).toBe(true);
  // The browser gives a disabled button no pointer events: what is around it has to take them.
  const target = button?.parentElement;
  expect(target?.tabIndex).toBe(0);
  await act(async () => target?.focus());
  await vi.waitFor(() => expect(document.body.textContent).toContain('Theo holds Rye menu'));
  await act(async () => target?.click());
  expect(behind).not.toHaveBeenCalled();
  await show(null);
  await act(async () => container.querySelector('button')?.click());
  expect(release).toHaveBeenCalledOnce();
});
