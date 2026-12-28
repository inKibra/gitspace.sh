// @vitest-environment happy-dom
import { emptyWorkspaceStatus } from '@gitspace/protocol-workspace';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SidebarSpaceSummary } from '../AppSidebar.js';
import type { InboxLine } from '../inbox/lines.js';
import { rowItem } from '../sidebar/rows.js';
import { WorkCard } from './WorkCard.js';
import { workOf } from './work.js';

const calls = vi.hoisted(() => ({ answer: vi.fn(async () => ({ status: 'ok' })), file: vi.fn(async () => ({ status: 'ok', value: { url: 'https://files.test/till.png', expiresAt: '2999-01-01T00:00:00.000Z' } })) }));
vi.mock('../rpc-client.js', () => ({ rpcClient: { runtime: { answer: calls.answer }, inspector: { artifacts: { file: calls.file } } } }));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => { await act(() => root.unmount()); container.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

const NOW = Date.parse('2026-12-27T21:30:00.000Z');
async function show(id: string, summary: Partial<SidebarSpaceSummary>, question: string | null, onAct = vi.fn()) {
  const item = rowItem({ id, projectId: 'crumb', name: id, branch: id, closedAt: null, phase: 'code', summary: { holder: { kind: 'cloud' }, closedAt: null, freshness: 'fresh', status: { ...emptyWorkspaceStatus, primaryColor: question ? 'orange' : 'blue' }, stateSince: new Date(NOW - 60_000), ...summary } }, undefined, null);
  const line: InboxLine[] = question ? [{ key: id, kind: 'question', label: null, title: question, projectId: 'crumb', workspaceId: id, workspace: id, about: null, since: null, holdsUp: [], more: 0, bodies: [] }] : [];
  const [work] = workOf([{ name: 'Crumb & Co', items: [item], pullRequests: {} }], { lines: line, asks: new Map(question ? [[id, { questionId: 'q1', choices: ['Raise them', 'Leave them'] }]] : []) }, null, NOW);
  if (!work) throw new Error('No work');
  await act(() => root.render(<WorkCard work={work} now={NOW} project="Crumb & Co" stack={null} menu={null} volume={null} lifted={false} kin={false} elsewhere={false} onAct={onAct} />));
}
const press = async (label: string) => { const found = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === label); if (!found) throw new Error(`No ${label}`); await act(async () => found.click()); };

it('answers its question with one of the choices, after the time to take it back', async () => {
  await show('till', {}, 'Raise the prices?');
  await press('Raise them');
  expect(container.textContent).toContain('You: Raise them');
  await press('Undo');
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  expect(calls.answer).not.toHaveBeenCalled();
  await press('Leave them');
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  expect(calls.answer).toHaveBeenCalledExactlyOnceWith({ projectId: 'crumb', workspaceId: 'till', questionId: 'q1', answer: ['Leave them'] });
  expect(container.textContent).toContain('Answered');
});

it('shows how far the work is, what GitHub says of its pull request, and its newest picture once it is on screen', async () => {
  let seen: (entries: { isIntersecting: boolean }[]) => void = () => undefined;
  vi.stubGlobal('IntersectionObserver', class { constructor(callback: typeof seen) { seen = callback; } observe() {} disconnect() {} });
  await show('oven', {
    work: { outcome: 'The ovens page is live.', repliedAt: null, todo: { done: 2, total: 5, running: null, more: 0, next: 'Refunds' } }, goal: { title: 'Ovens on one page', emoji: null, met: 1, ready: 2, total: 4, step: null },
    picture: { url: 'drive://workspace/till.png', hash: 'sha256:a', size: 9000, at: '2026-12-27T20:00:00.000Z' },
    pulls: [{ number: 7, title: 'Ovens', draft: false, checks: { passed: 4, total: 6 }, conflicts: true, review: 'approved', base: 'main', files: 3, added: 1, removed: 1 }],
  }, null);
  for (const text of ['Ovens on one page', 'The ovens page is live.', '2 of 5 done', 'next: Refunds', '1 of 4, 2 ready', '#7', 'Conflicts with main', '4 of 6 checks', 'Approved']) expect(container.textContent).toContain(text);
  expect(calls.file).not.toHaveBeenCalled();
  await act(async () => seen([{ isIntersecting: true }]));
  expect(calls.file).toHaveBeenCalledExactlyOnceWith({ spaceId: 'oven', url: 'drive://workspace/till.png', hash: 'sha256:a' });
  expect(container.querySelector('img')?.getAttribute('src')).toBe('https://files.test/till.png');
});
