// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { verticalSliceFixture } from '../App.js';
import type { BlockState } from '../blocks/BlockActions.js';
import { StandaloneComposer as Composer } from '../Composer.js';
import type { GitSpaceShellProps, SessionControlsProps } from '../GitSpaceShell.js';
import { ComposerStagingProvider, useComposerStaging, workspaceBlockActions, type ComposerStaging } from './staging.js';
import type { StagedComment } from '@gitspace/protocol-runtime/comments';
import { CommentLayerProvider } from '../comments/CommentLayer.js';
import { QuestionCardsContext, type QuestionCards } from '../QuestionCards.js';
import { SessionControlSchema, type RuntimeSessionCommand } from '@gitspace/protocol-runtime/session-controls';

vi.mock('../device-session.js', () => ({ currentDevice: vi.fn(async () => null), deviceRejected: vi.fn() }));

let root: Root;
let container: HTMLDivElement;
let staging: ComposerStaging | null = null;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  staging = null;
  vi.unstubAllGlobals();
});

function Probe() {
  staging = useComposerStaging();
  return null;
}

/** A block's GitSpace-owned state, recording what staging wrote to it. */
function block() {
  return { setStaged: vi.fn<BlockState['setStaged']>(), setSent: vi.fn<BlockState['setSent']>(), setAnswered: vi.fn<BlockState['setAnswered']>(), notify: vi.fn<BlockState['notify']>(), set: vi.fn<BlockState['set']>() };
}

function render(onSend: NonNullable<GitSpaceShellProps['onSend']>) {
  return act(() => root.render(<ComposerStagingProvider>
    <Probe />
    <Composer workspace={verticalSliceFixture.workspace} running={false} pending={false} onSend={onSend} />
  </ComposerStagingProvider>));
}

async function type(text: string) {
  const textarea = container.querySelector('textarea')!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function send() {
  await act(async () => { container.querySelector<HTMLButtonElement>('button:is([aria-label="Send"], [aria-label="Queue message"])')!.click(); });
  for (let turn = 0; turn < 5; turn += 1) await act(async () => {});
}

function chips(): string[] {
  return [...container.querySelectorAll('[aria-label="Staged in your message"] > li')].map((chip) => chip.getAttribute('aria-label') ?? '');
}

it('shows a staged choice as a chip, swaps it when the same key is staged again, and un-stages the block when the chip is removed', async () => {
  await render(async () => undefined);
  const storage = block();
  await act(() => staging!.stage({ key: 'storage', kind: 'decision', label: 'SQLite', detail: 'Storage engine', payload: null }, { state: storage, key: 'engine' }));
  await act(() => staging!.stage({ key: 'storage', kind: 'decision', label: 'Postgres', detail: 'Storage engine', payload: null }, { state: storage, key: 'engine' }));

  expect(chips()).toEqual(['Decision Postgres']);
  expect(storage.setStaged.mock.calls).toEqual([['engine', 'SQLite'], ['engine', 'Postgres']]);
  expect(container.querySelector('textarea')?.getAttribute('placeholder')).toBe('Say why, or add context; your choices go with it…');

  await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Remove decision Postgres"]')!.click(); });
  expect(chips()).toEqual([]);
  expect(storage.setStaged).toHaveBeenLastCalledWith('engine', null);
});

it('sends the chips without text as one message of their lines, and their blocks show them sent', async () => {
  const onSend = vi.fn<NonNullable<GitSpaceShellProps['onSend']>>(async () => undefined);
  await render(onSend);
  const decision = block();
  const question = block();
  await act(() => {
    staging!.stage({ key: 'storage', kind: 'decision', label: 'Postgres', detail: 'Storage engine', payload: null }, { state: decision, key: 'engine' });
    staging!.stage({ key: 'q', kind: 'answer', label: 'Weekly', detail: 'How often?', payload: { questionId: 'cadence', answer: 'weekly' } }, { state: question, key: 'cadence', answers: true });
  });
  await send();

  expect(onSend).toHaveBeenCalledOnce();
  expect(onSend.mock.calls[0]?.[0]).toBe('Decided: Postgres (Storage engine)\nAnswered: Weekly (How often?)\n~~~json\n{\n  "questionId": "cadence",\n  "answer": "weekly"\n}\n~~~');
  expect(decision.setSent).toHaveBeenLastCalledWith('engine', 'Postgres');
  expect(decision.setStaged).toHaveBeenLastCalledWith('engine', null);
  expect(question.setAnswered).toHaveBeenCalledWith('Weekly');
  expect(chips()).toEqual([]);
});

it('puts the text first and the chips\' lines after it in the one message, and keeps the chips when the send fails', async () => {
  const onSend = vi.fn<NonNullable<GitSpaceShellProps['onSend']>>(async () => { throw new Error('The agent is offline.'); });
  await render(onSend);
  const review = block();
  await act(() => staging!.stage({ key: 'batch', kind: 'review', label: '2 comments', payload: null }, { state: review, key: 'batch' }));
  await type('Address these first');
  await send();

  expect(onSend.mock.calls.map(([text]) => text)).toEqual(['Address these first\n\nReview batch: 2 comments']);
  expect(chips()).toEqual(['Review batch 2 comments']);
  expect(review.setSent).not.toHaveBeenCalledWith('batch', '2 comments');
});

it('hands the staged decisions to the send with the message, and none for answer or review chips', async () => {
  const onSend = vi.fn<NonNullable<GitSpaceShellProps['onSend']>>(async () => undefined);
  await render(onSend);
  await act(() => {
    staging!.stage({ key: 'storage', kind: 'decision', label: 'Postgres', detail: 'Storage engine', payload: { sectionId: 'storage' } }, { state: block(), key: 'engine' });
    staging!.stage({ key: 'cache', kind: 'decision', label: 'No cache', payload: null }, { state: block(), key: 'cache' });
    staging!.stage({ key: 'q', kind: 'answer', label: 'Weekly', payload: null }, { state: block(), key: 'cadence' });
  });
  await type('It already runs in production');
  await send();
  expect(onSend.mock.calls[0]?.[3]).toEqual([
    { title: 'Storage engine', choice: 'Postgres', sectionId: 'storage', payload: { sectionId: 'storage' } },
    { title: 'No cache' },
  ]);

  await act(() => {
    staging!.stage({ key: 'q', kind: 'answer', label: 'Weekly', payload: null }, { state: block(), key: 'cadence' });
    staging!.stage({ key: 'batch', kind: 'review', label: '2 comments', payload: null }, { state: block(), key: 'batch' });
  });
  await send();
  expect(onSend.mock.calls[1]?.[0]).toBe('Answered: Weekly\nReview batch: 2 comments');
  expect(onSend.mock.calls[1]?.[3]).toEqual([]);
});

it('stages a block\'s choices under keys of their own block, and a failed sign-off unticks its row', async () => {
  await render(async () => undefined);
  const setAcceptance = vi.fn(async () => { throw new Error('The goal changed.'); });
  const actions = workspaceBlockActions({ staging, setAcceptance });
  const first = block();
  const second = block();
  await act(async () => {
    await actions.record_decision?.({ question: 'Storage engine', choice: 'Postgres', rationale: null }, first);
    await actions.record_decision?.({ question: 'Storage engine', choice: 'SQLite', rationale: null }, second);
  });
  expect(chips()).toEqual(['Decision Postgres', 'Decision SQLite']);

  await expect(actions.accept_requirement?.({ id: 'req-1', accepted: true, label: null, checkedPath: '/rows/0/checked' }, first)).rejects.toThrow('The goal changed.');
  expect(setAcceptance).toHaveBeenCalledWith('req-1', true);
  expect(first.set).toHaveBeenCalledWith('/rows/0/checked', false);
});

it('shows the workspace\'s staged answer as a chip with its question; a send with only that answer carries it, and removing the chip takes it back', async () => {
  const onSend = vi.fn<NonNullable<GitSpaceShellProps['onSend']>>(async () => undefined);
  const requested: RuntimeSessionCommand[] = [];
  const cards: QuestionCards = {
    questions: [{ id: 'block-ask:m1:bucket', conversationId: 'main', kind: 'ask', prompt: 'Which bucket?', choices: ['assets', 'uploads'], answer: null }],
    async request(command) { requested.push(command); return { control: SessionControlSchema.parse({ sessionId: 'main', role: null, roleLabel: null, roles: [], provider: null, models: [], model: null, thinking: null, fastMode: false, planMode: false, context: null, cost: 0, todos: [], queue: { steering: [], followUp: [] }, historyAnchorId: null, history: [], goal: null, pendingAsk: null }) }; },
    async answer() { throw new Error('no answer expected'); },
  };
  const answer = [{ id: 'bucket', selectedOptions: ['uploads'], customInput: null }];
  await act(() => root.render(<QuestionCardsContext.Provider value={cards}><ComposerStagingProvider answers={[{ questionId: 'block-ask:m1:bucket', answer, stagedAt: '2026-11-16T10:00:00.000Z', deviceId: 'browser' }]}>
    <Probe />
    <Composer workspace={verticalSliceFixture.workspace} running={false} pending={false} onSend={onSend} />
  </ComposerStagingProvider></QuestionCardsContext.Provider>));
  expect(chips()).toEqual(['Answer uploads']);
  expect(container.textContent).toContain('to “Which bucket?”');
  await send();
  expect(onSend).toHaveBeenCalledOnce();
  const [text, , , , , answers] = onSend.mock.calls[0]!;
  expect(text).toBe('');
  expect(answers).toEqual([{ questionId: 'block-ask:m1:bucket', answer }]);
  await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Remove answer uploads"]')!.click(); });
  expect(requested).toEqual([{ type: 'unstageAnswer', questionId: 'block-ask:m1:bucket' }]);
});

it.each([false, true])('in a workspace nobody holds, keeps an answer here until Send made it the sender\'s; when somebody else was first, all of it stays and says who (its agent running: %s)', async (running) => {
  const steps: string[] = [];
  const onSend = vi.fn<NonNullable<GitSpaceShellProps['onSend']>>(async (text, _behavior, _draft, _decisions, _comments, answers) => { steps.push(`prompt ${text} ${answers?.map(({ questionId }) => questionId).join()}`); });
  const control = SessionControlSchema.parse({ sessionId: 'main', role: null, roleLabel: null, roles: [], provider: null, models: [], model: null, thinking: null, fastMode: false, planMode: false, context: null, cost: 0, todos: [], queue: { steering: [], followUp: [] }, historyAnchorId: null, history: [], goal: null, pendingAsk: null });
  const cards: QuestionCards = {
    questions: [{ id: 'q-merge', conversationId: 'main', kind: 'ask', prompt: 'Merge it?', choices: ['Merge', 'Not yet'], answer: null }],
    async request(command) { steps.push(command.type); return { control }; }, async answer() { throw new Error('no answer expected'); },
  };
  const take = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('Theo holds Saturday prices: ask for the handle')).mockImplementation(async () => { steps.push('take'); });
  const done = async () => undefined;
  const controls: SessionControlsProps = {
    value: control, onCycleRole: done, onSetModel: done, onSetThinking: done, onSetFast: done, onSetGoal: done, onCompact: done, onClearQueue: done, onStop: done, onNavigateTree: done,
    onRemoveQueuedMessage: done, onPromoteQueuedMessage: done, onDismissAutomationRun: done,
  };
  await act(() => root.render(<QuestionCardsContext.Provider value={cards}><ComposerStagingProvider take={take} free>
    <Probe /><Composer workspace={verticalSliceFixture.workspace} controls={controls} running={running} pending={false} onSend={onSend} />
  </ComposerStagingProvider></QuestionCardsContext.Provider>));
  expect(container.querySelector('[data-take-free]')?.textContent).toBe('Nobody holds this. Sending makes it yours.');
  await act(async () => { await staging?.stageAnswer('q-merge', [{ id: 'q-merge', selectedOptions: ['Merge'], customInput: null }]); });
  await type('Before noon, please');
  await send();
  expect(steps).toEqual([]);
  expect(chips()).toEqual(['Answer Merge']);
  expect(container.querySelector('textarea')?.value).toBe('Before noon, please');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('Theo holds Saturday prices: ask for the handle');
  await send();
  expect(steps).toEqual(['take', 'stageAnswer', 'prompt Before noon, please q-merge']);
  expect([chips(), container.querySelector('textarea')?.value]).toEqual([[], '']);
});

it('says why an answer left the message when the agent replaced or withdrew its question, sends the rest without it, and hides the note on request', async () => {
  const onSend = vi.fn<NonNullable<GitSpaceShellProps['onSend']>>(async () => undefined);
  const requested: RuntimeSessionCommand[] = [];
  const cards: QuestionCards = {
    questions: [], async answer() { throw new Error('no answer expected'); },
    async request(command) { requested.push(command); return { control: SessionControlSchema.parse({ sessionId: 'main', role: null, roleLabel: null, roles: [], provider: null, models: [], model: null, thinking: null, fastMode: false, planMode: false, context: null, cost: 0, todos: [], queue: { steering: [], followUp: [] }, historyAnchorId: null, history: [], goal: null, pendingAsk: null }) }; },
  };
  const given = (option: string) => [{ id: 'merge', selectedOptions: [option], customInput: null }];
  await act(() => root.render(<QuestionCardsContext.Provider value={cards}><ComposerStagingProvider taken={[
    { questionId: 'old', answer: given('Merge'), prompt: 'Merge #214?', why: 'replaced' }, { questionId: 'gone', answer: given('Left'), prompt: 'Which oven?', why: 'withdrawn' },
  ]}>
    <Probe />
    <Composer workspace={verticalSliceFixture.workspace} running={false} pending={false} onSend={onSend} />
  </ComposerStagingProvider></QuestionCardsContext.Provider>));
  expect(chips()).toEqual([]);
  expect([...container.querySelectorAll('[aria-label="Taken out of your message"] > li')].map((note) => note.textContent)).toEqual([
    'The agent replaced this question with a newer one. Your answer “Merge” to “Merge #214?” is no longer in your message.',
    'The agent withdrew this question. Your answer “Left” to “Which oven?” is no longer in your message.',
  ]);
  await type('Also check the receipts.');
  await send();
  const [text, , , , , answers] = onSend.mock.calls[0]!;
  expect(text).toBe('Also check the receipts.');
  expect(answers ?? []).toEqual([]);
  await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Hide the note about Merge"]')!.click(); });
  expect(requested).toEqual([{ type: 'unstageAnswer', questionId: 'old' }]);
});

it('says the same of an answer that waited in the page because nobody holds the workspace, and hides it without asking the workspace', async () => {
  const request = vi.fn<QuestionCards['request']>(async () => { throw new Error('no request expected'); });
  const show = (closed?: { reason: 'expired'; at: string; withdrawn: true }) => act(() => root.render(<QuestionCardsContext.Provider value={{
    questions: [{ id: 'q-merge', conversationId: 'main', kind: 'ask', prompt: 'Merge it?', choices: ['Merge', 'Not yet'], answer: null, closed }], request, async answer() { throw new Error('no answer expected'); },
  }}><ComposerStagingProvider free><Probe /><Composer workspace={verticalSliceFixture.workspace} running={false} pending={false} onSend={async () => undefined} /></ComposerStagingProvider></QuestionCardsContext.Provider>));
  await show();
  await act(async () => { await staging?.stageAnswer('q-merge', [{ id: 'q-merge', selectedOptions: ['Merge'], customInput: null }]); });
  expect(chips()).toEqual(['Answer Merge']);
  await show({ reason: 'expired', at: '2026-12-27T08:00:00.000Z', withdrawn: true });
  expect(chips()).toEqual([]);
  const note = () => container.querySelector('[aria-label="Taken out of your message"] > li')?.textContent;
  expect(note()).toBe('The agent withdrew this question. Your answer “Merge” to “Merge it?” is no longer in your message.');
  await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Hide the note about Merge"]')!.click(); });
  expect([note(), request.mock.calls]).toEqual([undefined, []]);
});

it('sends what stood in the message box when Send was pressed: what a co-holder adds or changes while it is on its way waits for the next message', async () => {
  const onSend = vi.fn<NonNullable<GitSpaceShellProps['onSend']>>(async () => undefined);
  const going = Promise.withResolvers<void>();
  const comment = (id: string, note: string): StagedComment => ({ id, note, by: 'Theo', anchor: { document: { kind: 'repo', path: 'src/oven.ts', commit: 'c'.repeat(40) }, target: { kind: 'entity', ref: 'repo' }, quote: 'oven.ts' }, stagedAt: '2026-12-27T08:00:00.000Z', deviceId: null });
  const show = (staged: readonly StagedComment[]) => act(() => root.render(<CommentLayerProvider conversationId="main" document={{ staged, lookupRevision: 0, window: null }} rows={[]} request={async () => { throw new Error('no request expected'); }}>
    <ComposerStagingProvider take={() => going.promise}><Probe /><Composer workspace={verticalSliceFixture.workspace} running={false} pending={false} onSend={onSend} /></ComposerStagingProvider>
  </CommentLayerProvider>));
  await show([comment('cm-000000000001', 'Bake it longer')]);
  expect(chips()).toEqual(['Comment Bake it longer']);
  await type('Do this');
  await send();
  await show([comment('cm-000000000001', 'Bake it longer and deploy'), comment('cm-000000000002', 'Delete the old menu')]);
  await act(async () => { going.resolve(); });
  for (let turn = 0; turn < 5; turn += 1) await act(async () => {});
  expect(onSend.mock.calls.map((call) => call[4])).toEqual([[{ id: 'cm-000000000001', note: 'Bake it longer' }]]);
});
