// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PersonalStarsProvider, usePersonalStars } from './personal-stars.js';

/** The account's stars, and the answers to `people.stars` a test holds back. */
const account = vi.hoisted((): { stars: string[]; held: Array<() => void> | null } => ({ stars: [], held: null }));
vi.mock('./rpc-client.js', () => ({ rpcClient: { people: {
  stars: async () => {
    const value = { workspaceIds: [...account.stars] };
    if (account.held) {
      const { promise, resolve } = Promise.withResolvers<void>();
      account.held.push(resolve);
      await promise;
    }
    return { status: 'ok', value };
  },
  setStar: async ({ workspaceId, starred }: { workspaceId: string; starred: boolean }) => {
    account.stars = [...(starred ? [workspaceId] : []), ...account.stars.filter((id) => id !== workspaceId)];
    return { status: 'ok', value: { workspaceIds: [...account.stars] } };
  },
} } }));

let root: Root;
let container: HTMLDivElement;
function Stars() {
  const { starredOrder, toggleStar } = usePersonalStars();
  return <button onClick={() => toggleStar('till')}>{starredOrder.join(' ') || 'none'}</button>;
}
const open = () => act(async () => root.render(<PersonalStarsProvider><Stars /></PersonalStarsProvider>));
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  window.localStorage.clear();
  account.stars = ['oven'];
  account.held = null;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('shows a star another window of this browser set, at once', async () => {
  await open();
  expect(container.textContent).toBe('oven');
  window.localStorage.setItem('gitspace.personal-stars.v1', '["till","oven"]');
  await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: 'gitspace.personal-stars.v1' })); });
  expect(container.textContent).toBe('till oven');
});

it('reads the stars again when the window is used again, for one set in another browser', async () => {
  await open();
  account.stars = ['rota', 'oven'];
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(container.textContent).toBe('rota oven');
});

it('keeps a star set while a read is on its way', async () => {
  await open();
  account.held = [];
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await act(async () => container.querySelector('button')?.click());
  await act(async () => { for (const answer of account.held ?? []) answer(); });
  expect(container.textContent).toBe('till oven');
});
