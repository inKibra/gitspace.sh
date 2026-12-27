// @vitest-environment happy-dom
import { emptyWorkspaceStatus } from '@gitspace/protocol-workspace';
import { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { HandleContext, type HandleApi } from './handle.js';
import { MachineRefusalsContext } from './machine-refusals.js';
import { MessageOrNote } from './message-or-note.js';
import { useTakeFree, type TakeFree } from './take-free.js';
import { workspaceStatuses } from './workspace-statuses.js';

vi.mock('./rpc-client.js', () => ({ rpcClient: {} }));
afterEach(() => vi.unstubAllGlobals());

it('claims a free workspace once, also for a send that goes on after the status row came, and refuses by name one somebody else holds', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const claim = vi.fn<HandleApi['claim']>(async () => ['maya']);
  const handle: HandleApi = { principalId: 'maya', viewerName: 'Maya', nameOf: (id) => id, sponsors: new Map(), mayAssign: () => true, claim, release: async () => [] };
  const holds = (...holders: string[]) => act(async () => workspaceStatuses.receive({ type: 'status', projectId: 'riverbend', workspaceId: 'prices', status: emptyWorkspaceStatus, ...(holders.length ? { holders } : {}) }));
  const root = createRoot(document.createElement('div'));
  let shown: TakeFree = { take: null, free: false };
  function Probe() { shown = useTakeFree('prices'); return null; }
  await holds();
  await act(() => root.render(<HandleContext.Provider value={handle}><MachineRefusalsContext.Provider value={(_id, holders) => ({
    change: null, start: () => null, letGo: () => null, drive: holders.includes('maya') ? null : holders.length ? 'Theo holds Saturday prices: ask for the handle' : 'Saturday prices is free: claim it to prompt', free: holders.length === 0, terminal: () => null,
  })}><Probe /></MachineRefusalsContext.Provider></HandleContext.Provider>));

  const { take } = shown;
  expect(shown.free).toBe(true);
  await act(async () => { await take?.(); await take?.(); });
  await holds('maya');
  await act(async () => { await take?.(); });
  expect(claim).toHaveBeenCalledExactlyOnceWith('prices');
  expect(shown).toEqual({ take: null, free: false });

  await holds('theo');
  await expect(shown.take?.()).rejects.toThrow('Theo holds Saturday prices: ask for the handle');
  expect([shown.free, claim.mock.calls.length]).toEqual([false, 1]);
  await act(() => root.unmount());
});

it('keeps the message box while somebody writes there after the workspace was taken, and gives way to the note bar once it is empty', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div'), root = createRoot(container);
  const mounted = vi.fn();
  function Box() { useEffect(() => { mounted(); }, []); return 'BOX'; }
  const show = (text: string, held: boolean) => act(() => root.render(<MessageOrNote noteBar={held ? 'NOTE' : undefined} heldBy="Theo holds this " draft={{ text, saving: false, error: null, onChange: () => {}, onBlur: () => {}, capture: () => { throw new Error('unused'); }, accepted: () => {} }}><Box /></MessageOrNote>));
  // A held workspace opened with an old draft is for notes.
  await show('Half a thought', true);
  expect(container.textContent).toBe('NOTE');
  await show('Half a thought', false);
  await show('Half a thought', true);
  expect(container.textContent).toBe('Theo holds this BOX');
  // The same box, so its files are still in it.
  expect(mounted).toHaveBeenCalledTimes(1);
  await show('', true);
  expect(container.textContent).toBe('NOTE');
  await act(() => root.unmount());
});
