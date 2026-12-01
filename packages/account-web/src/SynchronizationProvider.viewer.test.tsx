// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SynchronizationContext, useViewer } from './SynchronizationProvider.js';
import { SynchronizationOwner } from './synchronization.js';

const settings = vi.hoisted(() => ({ state: vi.fn() }));
vi.mock('./rpc-client.js', () => ({ rpcClient: { settings } }));

const user = {
  version: 1, revision: 1, onboardingComplete: true, profile: { displayName: '  Avery Quill ', handle: 'avery' }, git: { authorName: '', authorEmail: '' },
  defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: '2026-11-30T00:00:00.000Z', updatedBy: 'browser',
};
const runtime = { generation: 0, content: '', checksum: `sha256:${'0'.repeat(64)}`, updatedAt: '2026-11-30T00:00:00.000Z', updatedBy: 'browser' };
let root: Root;
let container: HTMLDivElement;
let owner: SynchronizationOwner;

function Shown() {
  const viewer = useViewer();
  return <p>{viewer ? `${viewer.principalId} · ${viewer.owner.principalId} · ${viewer.owner.name ?? 'unnamed'}` : 'unknown'}</p>;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  settings.state.mockReset();
  owner = new SynchronizationOwner();
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); owner.dispose(); container.remove(); vi.unstubAllGlobals(); });

it.each([
  ['the principal this browser acts as and the owner by their profile\'s display name', user, 'principal-member · principal-owner · Avery Quill'],
  ['the owner by their handle when their profile has no display name', { ...user, profile: { displayName: ' ', handle: 'avery' } }, 'principal-member · principal-owner · avery'],
  ['the owner unnamed when their profile has neither', { ...user, profile: { displayName: '', handle: null } }, 'principal-member · principal-owner · unnamed'],
])('settings name the viewer: %s', async (_case, owned, shown) => {
  settings.state.mockResolvedValue({ status: 'ok', value: { user: owned, runtime, git: null, accountId: 'principal-owner', principalId: 'principal-member' } });
  await act(async () => root.render(<SynchronizationContext.Provider value={owner}><Shown /></SynchronizationContext.Provider>));
  await vi.waitFor(() => expect(container.textContent).toBe(shown));
});

it('names no viewer when settings come from a worker before principals', async () => {
  settings.state.mockResolvedValue({ status: 'ok', value: { user, runtime, git: null } });
  await act(async () => root.render(<SynchronizationContext.Provider value={owner}><Shown /></SynchronizationContext.Provider>));
  await vi.waitFor(() => expect(settings.state).toHaveBeenCalled());
  await act(async () => {});
  expect(container.textContent).toBe('unknown');
});
