// @vitest-environment happy-dom
import type { ToolCallBlock, TurnBlock } from '@gitspace/blocks';
import type { ScriptReview } from '@gitspace/protocol/approved-scripts';
import type { RuntimeQuestion } from '@gitspace/protocol-runtime';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QuestionCardsContext, type QuestionCards } from '../QuestionCards.js';
import { TurnTranscript } from './TurnTranscript.js';

// The versions the card asked the account for, and what it answers: a review, or the refusal a person who can't see
// the script gets.
const account = vi.hoisted(() => ({ asked: new Array<{ scriptId: string; n: number }>(), review: null as unknown, refusal: null as string | null }));
vi.mock('../rpc-client.js', () => ({
  rpcClient: { scripts: { review: async (input: { scriptId: string; n: number }) => {
    account.asked.push(input);
    return account.refusal === null ? { status: 'ok', value: account.review }
      : { status: 'error', error: { _tag: 'gitspace/operation-failed', data: { operation: 'review script', message: account.refusal } } };
  }, standing: async () => ({ status: 'ok', value: { viewer: 'maya', files: [], unkept: [], asks: [], colleagues: [], stuck: null } }) } },
  stepUpRpcClient: () => ({}),
}));

function reviewOf(state: 'pending' | 'approved'): ScriptReview {
  return {
    script: {
      id: 'script-7', name: 'read-run-log', description: 'Reads one CI run’s failed log', scope: 'project', scopeId: 'crumb', createdBy: 'maya', createdAt: '2026-12-01T10:00:00.000Z', revokedAt: null, revokedBy: null, revokeReason: null,
      versions: [{
        n: 1, state, contentHash: `sha256:${'1'.repeat(64)}`, versionHash: 'sha256:v1', body: 'gh run view "$RUN_ID" --log-failed',
        manifest: { secrets: ['GITHUB_TOKEN'], inputs: [{ name: 'RUN_ID', kind: 'pattern', pattern: '^[0-9]+$', example: '42' }], prompts: [], network: ['api.github.com'], profile: null },
        requestedScope: 'project', submittedBy: 'maya', submittedVia: 'agent in ci-fix', projectId: 'crumb', workspaceId: 'ci-fix', conversationId: '1',
        submittedAt: '2026-12-01T10:00:00.000Z', forwardedTo: [], decidedBy: state === 'approved' ? 'maya' : null, decidedAt: state === 'approved' ? '2026-12-01T10:05:00.000Z' : null, note: null,
      }],
    },
    n: 1, viewer: 'Maya', projectName: 'Crumb', workspaceName: 'ci-fix', submittedBy: 'Maya', personalFor: { principalId: 'maya', name: 'Maya' },
    scopes: [{ scope: 'personal', refusal: null, secretBlock: false }, { scope: 'project', refusal: null, secretBlock: false }, { scope: 'team', refusal: 'Only Owners and Admins approve for the team', secretBlock: false }],
    secrets: [{ name: 'GITHUB_TOKEN', refusal: null, rule: 'Everyone in Crumb' }], previous: null, canForward: false,
  };
}

const call = (id: string, args: unknown, text: string): ToolCallBlock => ({
  id: `turn:tool:${id}`, type: 'tool-call', toolCallId: id, tool: 'script', status: 'done', startedAt: '2026-12-01T10:00:00.000Z', endedAt: '2026-12-01T10:00:01.000Z',
  args, result: [{ id: `turn:tool:${id}:result`, type: 'code', text }],
});
const submit = call('submit', { method: 'submit', name: 'read-run-log' }, JSON.stringify({ scriptId: 'script-7', n: 1, state: 'pending', approvers: ['Maya', 'Sam'], approvalUrl: 'https://crumbco.gitspace.test/approve/script-7/1' }));
const list = call('list', { method: 'list' }, JSON.stringify([{ scriptId: 'script-7', name: 'read-run-log', versions: [{ n: 1, state: 'pending' }] }]));
/** The version's question in the workspace: open while it waits, answered once it is decided. */
const question = (answer: string | null): RuntimeQuestion => ({
  id: 'script:script-7@1', conversationId: '1', kind: 'script-approval', prompt: 'read-run-log v1 is waiting for approval to run by name.', choices: [], answer, askedAt: '2026-12-01T10:00:01.000Z',
  script: { scriptId: 'script-7', n: 1, name: 'read-run-log' },
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  account.asked = [];
  account.review = reviewOf('pending');
  account.refusal = null;
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

async function render(items: TurnBlock['items'], questions: readonly RuntimeQuestion[] | null = null): Promise<void> {
  const transcript = <TurnTranscript turns={[{ id: 'turn', type: 'turn', status: 'done', sideAgents: [], items }]} transport={[]} />;
  const cards: QuestionCards | null = questions === null ? null : { questions, request: async () => { throw new Error('Unexpected command'); }, answer: async () => { throw new Error('Unexpected answer'); }, watch: () => null };
  await act(async () => root.render(cards ? <QuestionCardsContext.Provider value={cards}>{transcript}</QuestionCardsContext.Provider> : transcript));
  await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
const card = () => container.querySelector('[data-script-card="script-7"]');

it('shows the approval card of the version an agent submitted under its call, where the agent asked', async () => {
  await render([submit]);
  expect(account.asked).toEqual([{ scriptId: 'script-7', n: 1 }]);
  expect(card()?.getAttribute('data-script-version')).toBe('1');
  expect(card()?.textContent).toContain('Waiting for approval');
  expect(card()?.textContent).toContain('Approve for Crumb with passkey');
});

it('shows no card for a script call that submitted nothing, and keeps it in its tool group', async () => {
  await render([list]);
  expect(account.asked).toEqual([]);
  expect(container.querySelector('[data-script-card]')).toBeNull();
  expect(container.querySelector('[data-tool-group]')).not.toBeNull();
});

it('tells someone who can\'t see the script who it waits on while it waits, and nothing once it is decided', async () => {
  account.refusal = 'No approved script has that id';
  await render([submit], [question(null)]);
  expect(card()).toBeNull();
  expect(container.querySelector('[data-script-waiting="script-7"]')?.textContent).toBe('Waiting on Maya, Sam to approve this script.');
  await render([submit], [question('approved')]);
  expect(container.querySelector('[data-script-waiting]')).toBeNull();
});

it('reads the version again when it is decided somewhere else, so the card shows the decision', async () => {
  await render([submit], [question(null)]);
  expect(card()?.textContent).toContain('Waiting for approval');
  // An approver decides on the approval page: the workspace's question for the version is answered.
  account.review = reviewOf('approved');
  await render([submit], [question('approved')]);
  expect(account.asked).toHaveLength(2);
  expect(card()?.textContent).toContain('Approved');
  expect(card()?.textContent).not.toContain('with passkey');
});
