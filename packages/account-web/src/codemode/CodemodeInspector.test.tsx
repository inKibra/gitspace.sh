// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CodemodeAllow, CodemodeChannelView, CodemodeExplanation, CodemodeStepReceipt } from '@gitspace/protocol/codemode-unit';
import { CodemodeInspector } from './CodemodeInspector.js';

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
});

const allow: CodemodeAllow = { models: 'judge', webSearch: false, generateImage: false, artifacts: 'none', github: 'read', workspaces: 'wake' };

const explanation: CodemodeExplanation = {
  summary: 'Debounces PR pushes for 90s and asks the judge before waking the review workspace.',
  pseudocode: ['On push, arm a 90s settle timer.', 'When timer fires, fetch PR snapshot and call ctx.judge().', 'Wake the review workspace only if blockers were addressed.'],
  nodes: [
    { id: 'trigger', label: 'PR push / timer', kind: 'trigger' },
    { id: 'settle', label: 'Arm 90s settle', kind: 'timer' },
    { id: 'judge', label: 'Judge blockers', kind: 'model' },
    { id: 'wake', label: 'Wake reviewer', kind: 'action' },
  ],
  edges: [
    { from: 'trigger', to: 'settle', label: 'push' },
    { from: 'trigger', to: 'judge', label: 'timer' },
    { from: 'judge', to: 'wake', label: 'score >= 0.7' },
  ],
};

it('renders branching SVG graph, pseudocode, static verification pass, live channel state, and invokes reset/fire callbacks', () => {
  const onReset = vi.fn();
  const onFire = vi.fn();
  const channels: CodemodeChannelView[] = [{
    channel: 'pr:161',
    state: { lastReviewedSha: '70b1a22', pendingSha: '1adffc7' },
    summary: 'Waiting 90s for burst pushes',
    updatedAt: Date.now() - 10_000,
    timers: [{ key: 'settle', channel: 'pr:161', fireAt: Date.now() + 80_000, payload: null }],
  }];
  const receipts: CodemodeStepReceipt[] = [{
    id: 'rec-1',
    unitId: 'auto-1',
    channel: 'pr:161',
    trigger: 'github:check_suite',
    outcome: 'debounced',
    summary: 'Armed 90s settle timer',
    durationMs: 12,
    modelCalls: 0,
    stateChanged: true,
    timerKey: 'settle',
    branchNodeId: 'settle',
    actionKind: null,
    calls: [],
    at: Date.now() - 10_000,
  }];

  act(() => {
    root.render(<CodemodeInspector
      code={'export async function onEvent(e, s, ctx) {\n  const r = await ctx.judge({ state: "ok", questions: {} });\n  return { state: s ?? {}, action: null, summary: "done" };\n}'}
      previousCode={'export async function onEvent(e, s, ctx) {\n  return { state: s ?? {}, action: null, summary: "old" };\n}'}
      allow={allow}
      maxModelCalls={4}
      timeoutMs={15_000}
      explanation={explanation}
      versionHash="a84f2c9012345678"
      channels={channels}
      receipts={receipts}
      onResetChannel={onReset}
      onFireTimer={onFire}
    />);
  });

  expect(container.textContent).toContain('Static check passed');
  expect(container.textContent).toContain('hash a84f2c90123456');
  expect(container.querySelector('svg[aria-label="Codemode branching logic graph"]')).not.toBeNull();
  expect(container.textContent).toContain('PR push / timer');
  expect(container.textContent).toContain('Debounces PR pushes for 90s');
  expect(container.textContent).toContain('Diff vs active');
  expect(container.textContent).toContain('pr:161');
  expect(container.textContent).toContain('Armed 90s settle timer');

  const fireBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Fire now');
  const resetBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Reset state');
  expect(fireBtn).toBeDefined();
  expect(resetBtn).toBeDefined();

  act(() => { fireBtn!.click(); });
  act(() => { resetBtn!.click(); });
  expect(onFire).toHaveBeenCalledWith('pr:161', 'settle');
  expect(onReset).toHaveBeenCalledWith('pr:161');
});

it('surfaces static capability violations for forbidden nested codemode or raw fetch calls', () => {
  act(() => {
    root.render(<CodemodeInspector
      code={'export async function onEvent(e, s, ctx) { await fetch("https://evil.example"); await ctx.webSearch({ query: "x" }); return { state: s }; }'}
      allow={allow}
      maxModelCalls={2}
      timeoutMs={10_000}
    />);
  });

  expect(container.textContent).toContain('static errors');
  expect(container.textContent).toContain('fetch');
  expect(container.textContent).toContain('webSearch');
});
