// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WorkspaceSave, WorkspaceSaveSpeed } from '@gitspace/protocol/rpc-contract';
import type * as LiveNotices from './live-notices.js';
import { WorkspaceSaves } from './WorkspaceSaves.js';

const at = '2026-12-27T08:00:00.000Z';
const answers = vi.hoisted((): { speeds: WorkspaceSaveSpeed[]; saves: WorkspaceSave[]; asked: string[] } => ({ speeds: [], saves: [], asked: [] }));
vi.mock('./rpc-client.js', () => ({ rpcClient: { workspace: { saves: { list: 'list', read: 'read' } } } }));
vi.mock('result-rpc/react', () => ({
  useResultQuery: (procedure: string, input: { workspaceId?: string }) => {
    if (input.workspaceId) answers.asked.push(input.workspaceId);
    return { state: 'success', value: procedure === 'list' ? answers.speeds : answers.saves, fetch: 'idle', refetch: async () => {} };
  },
}));
vi.mock('./SynchronizationProvider.js', () => ({ useEventRefresh: () => {} }));
vi.mock('./live-notices.js', async (importOriginal) => ({ ...await importOriginal<typeof LiveNotices>(), useLiveChanges: () => null }));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  answers.asked.length = 0;
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('marks slow workspaces and shows a save\'s steps, with what else ran, once its workspace is opened', async () => {
  answers.speeds = [
    { projectId: 'storefront', workspaceId: 'oven-timer', at, medianMs: 24_500, slowestMs: 30_900, saves: 5, slow: true },
    { projectId: 'storefront', workspaceId: 'loyalty', at, medianMs: 1_200, slowestMs: 2_000, saves: 5, slow: false },
  ];
  answers.saves = [{ at, by: 'machine', ok: false, totalMs: 14_200, steps: [
    { step: 'verify', ms: 600, artifacts: 500, blocked: 0, others: {} },
    { step: 'receivePack', ms: 13_600, artifacts: 12_100, blocked: 900, others: { 'code search': 13_000 } },
  ] }];
  await act(() => root.render(<WorkspaceSaves />));
  const rows = [...container.querySelectorAll('[aria-label="Workspaces by save time"] > li')].map(row => row.textContent ?? '');
  expect(rows).toHaveLength(2);
  expect(rows[0]).toContain('oven-timerSlow');
  expect(rows[0]).toContain('usually 24.5 s, at most 30.9 s');
  expect(rows[1]).not.toContain('Slow');
  expect(container.textContent).toContain('1 slow · 2 workspaces');
  expect(answers.asked).toEqual([]);

  await act(() => { container.querySelector('button')?.click(); });
  expect(new Set(answers.asked)).toEqual(new Set(['oven-timer']));
  expect(container.querySelector('summary')?.textContent).toContain('14.2 s · from a machine · failed · 12.6 s waiting for Artifacts, 0.9 s busy');
  expect([...container.querySelectorAll('tbody tr')].map(row => [...row.children].map(cell => cell.textContent))).toEqual([
    ['verify', '0.6 s', '0.5 s', '0.0 s', ''],
    ['receivePack', '13.6 s', '12.1 s', '0.9 s', 'code search 13.0 s'],
  ]);
});

it('says when nothing was saved yet', async () => {
  answers.speeds = [];
  await act(() => root.render(<WorkspaceSaves />));
  expect(container.textContent).toContain('No saves yet');
});
