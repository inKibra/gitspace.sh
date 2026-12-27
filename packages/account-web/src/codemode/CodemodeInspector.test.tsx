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
const allow: CodemodeAllow = { models: 'judge', webSearch: false, webFetch: false, generateImage: false, artifacts: 'none', github: 'read', workspaces: 'wake' };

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

it('renders inline Space API approval card and delivers Approve and Request changes decisions via QuestionCards', async () => {
  const { CodemodeApprovalCard } = await import('./CodemodeApprovalCard.js');
  const answer = vi.fn().mockResolvedValue(undefined);
  const cards = { questions: [], answer, request: vi.fn() };
  const question = {
    id: 'space-api:sha256:abc:1',
    conversationId: 'main',
    kind: 'approval' as const,
    prompt: 'Approve Space API proposal: Orders Vaulted API',
    choices: ['Approve', 'Reject'],
    answer: null,
    tool: {
      name: 'space_api',
      args: {
        projectId: 'proj-1',
        spaceId: 'ws-1',
        versionHash: 'sha256:abcdef0123456789',
        reason: 'Expose /judge-diff without API keys',
        draft: {
          description: 'Orders Vaulted API',
          routes: ['/judge-diff'],
          visibility: 'workspace',
          code: 'export async function onRequest(req, s, ctx) { return { state: s ?? {}, response: await ctx.webFetch({ url: "https://example.com" }) }; }',
          allow: { models: 'judge', webSearch: false, webFetch: true, generateImage: false, artifacts: 'none', github: 'none', workspaces: 'none' },
          maxModelCalls: 4,
          timeoutMs: 15_000,
          explanation,
        },
      },
    },
  };
  act(() => { root.render(<CodemodeApprovalCard question={question} cards={cards} />); });
  expect(container.textContent).toContain('Space API proposal · Orders Vaulted API');
  expect(container.textContent).toContain('Reaches any public address');
  expect(container.textContent).toContain('Static check passed');
  // A change to an approved automation says so, and names every host it reaches on its own.
  const { code } = question.tool.args.draft, allow = { ...question.tool.args.draft.allow, webFetchHosts: ['status.example.com', 'ovens.example.com'] };
  const change = { ...question, id: 'change', tool: { name: 'space_automations', args: { projectId: 'proj-1', automationId: 'a-2', revision: 1, name: 'Oven checks', changes: 'Oven checks', previousCode: 'old', action: { kind: 'codemode', code, allow } } } };
  act(() => { root.render(<CodemodeApprovalCard question={change} cards={cards} />); });
  for (const words of ['New version of Oven checks', 'The approved one goes on until you use this.', 'Reaches status.example.com', 'Reaches ovens.example.com', 'Use this version']) expect(container.textContent).toContain(words);
  act(() => { root.render(<CodemodeApprovalCard question={question} cards={cards} />); });

  const reqBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Request changes');
  expect(reqBtn).toBeDefined();
  act(() => { reqBtn!.click(); });
  const ta = container.querySelector('textarea[aria-label="Requested changes"]') as HTMLTextAreaElement;
  expect(ta).not.toBeNull();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, 'Limit to /status first');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const sendBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Send feedback to agent');
  await act(async () => { sendBtn!.click(); });
  expect(answer).toHaveBeenCalledWith('space-api:sha256:abc:1', { approved: false, note: 'Limit to /status first' });
});
