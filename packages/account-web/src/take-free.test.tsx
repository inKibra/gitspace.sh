// @vitest-environment happy-dom
import { emptyWorkspaceStatus } from '@gitspace/protocol-workspace';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { HandleContext, type HandleApi } from './handle.js';
import { MachineRefusalsContext } from './machine-refusals.js';
import { useTakeFree, type TakeFree } from './take-free.js';
import { workspaceStatuses } from './workspace-statuses.js';

vi.mock('./rpc-client.js', () => ({ rpcClient: {} }));
afterEach(() => vi.unstubAllGlobals());

it('claims a free workspace once, also for a send that goes on after the status row came, and keeps the box when somebody else was first', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const claim = vi.fn<HandleApi['claim']>(async () => ['maya']);
  const handle: HandleApi = { principalId: 'maya', viewerName: 'Maya', nameOf: (id) => id, sponsors: new Map(), mayAssign: () => true, claim, release: async () => [] };
  const holds = (...holders: string[]) => act(async () => workspaceStatuses.receive({ type: 'status', projectId: 'riverbend', workspaceId: 'prices', status: emptyWorkspaceStatus, ...(holders.length ? { holders } : {}) }));
  const root = createRoot(document.createElement('div'));
  let shown: TakeFree = { take: null, missed: false };
  function Probe() { shown = useTakeFree('prices'); return null; }
  await holds();
  await act(() => root.render(<HandleContext.Provider value={handle}><MachineRefusalsContext.Provider value={(_id, holders) => ({ change: null, start: () => null, letGo: () => null, drive: null, free: holders.length === 0, terminal: () => null })}><Probe /></MachineRefusalsContext.Provider></HandleContext.Provider>));

  const { take } = shown;
  await act(async () => { await take?.(); await take?.(); });
  await holds('maya');
  await act(async () => { await take?.(); });
  expect(claim).toHaveBeenCalledExactlyOnceWith('prices');
  expect(shown).toEqual({ take: null, missed: false });

  await holds();
  claim.mockRejectedValueOnce(new Error('Theo holds Saturday prices: ask for the handle'));
  await act(async () => { await expect(shown.take?.()).rejects.toThrow('Theo holds'); });
  await holds('theo');
  expect(shown).toEqual({ take: null, missed: true });
  await act(() => root.unmount());
});
