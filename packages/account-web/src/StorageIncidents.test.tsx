// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AccountRole } from '@gitspace/protocol/teams';
import type { StorageIncidentView } from '@gitspace/protocol/rpc-contract';
import type * as Synchronization from './SynchronizationProvider.js';
import type * as LiveNotices from './live-notices.js';
import { StorageIncidents } from './StorageIncidents.js';

const at = '2026-12-14T09:00:00.000Z';
const incidents: StorageIncidentView[] = [
  { objectId: 'obj-slot-holds', className: 'SpaceAuthorityDO', name: 'crumbco:slot-holds', kind: 'alert', reason: 'rows written', at, resolvedAt: null },
  { objectId: 'obj-loyalty', className: 'SpaceAuthorityDO', name: 'crumbco:loyalty', kind: 'quarantine', reason: 'rows written', at, resolvedAt: null },
];
const session = vi.hoisted((): { role: AccountRole } => ({ role: 'owner' }));
vi.mock('./rpc-client.js', () => ({ rpcClient: { storageIncidents: { list: 'storageIncidents.list' } } }));
vi.mock('result-rpc/react', () => ({
  useResultQuery: () => ({ state: 'success', value: incidents, fetch: 'idle', refetch: async () => {} }),
}));
vi.mock('./SynchronizationProvider.js', async () => ({
  useViewer: (): Synchronization.Viewer => ({ principalId: 'mina', accountRole: session.role, owner: { principalId: 'maya', name: 'Maya' }, team: null }),
  useEventRefresh: (await vi.importActual<typeof Synchronization>('./SynchronizationProvider.js')).useEventRefresh,
}));
vi.mock('./live-notices.js', async (importOriginal) => ({ ...await importOriginal<typeof LiveNotices>(), useLiveChanges: () => null }));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const controls = () => [...container.querySelectorAll('button')].map(element => element.textContent?.trim()).filter(label => label === 'Inspect' || label === 'Dismiss' || label === 'Pause' || label === 'Resume').sort();

it('shows Inspect, Pause, Dismiss and Resume on the monitoring page to Owners and Admins, and none to a Member', async () => {
  for (const role of ['owner', 'admin'] satisfies AccountRole[]) {
    session.role = role;
    await act(() => root.render(<StorageIncidents key={role} />));
    expect(controls()).toEqual(['Dismiss', 'Inspect', 'Inspect', 'Pause', 'Resume']);
  }
  session.role = 'member';
  await act(() => root.render(<StorageIncidents key="member" />));
  expect(container.textContent).toContain('crumbco:slot-holds');
  expect(container.textContent).toContain('until an Owner or Admin resumes it');
  expect(controls()).toEqual([]);
});
