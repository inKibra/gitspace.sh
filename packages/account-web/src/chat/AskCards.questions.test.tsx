// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { planQuestions, type AskBlock, type TranscriptRow } from '@gitspace/blocks';
import type { RuntimeQuestion } from '@gitspace/protocol-runtime';
import type { StagedAnswer, StagedComment } from '@gitspace/protocol-runtime/comments';
import { SessionControlSchema, type RuntimeSessionCommand } from '@gitspace/protocol-runtime/session-controls';
import { verticalSliceFixture } from '../App.js';
import { CommentLayerProvider } from '../comments/CommentLayer.js';
import { StandaloneComposer } from '../Composer.js';
import type { GitSpaceShellProps, SessionControlsProps } from '../GitSpaceShell.js';
import { WorkspaceNotes, type WorkspaceNotesValue } from '../notes-context.js';
import { QuestionCardsContext, type QuestionCards } from '../QuestionCards.js';
import { AskBlockView } from './AskCards.js';
import { ComposerStagingProvider } from './staging.js';

vi.mock('../device-session.js', () => ({ currentDevice: vi.fn(async () => null), deviceRejected: vi.fn() }));

const control = SessionControlSchema.parse({ sessionId: 'main', role: null, roleLabel: null, roles: [], provider: null, models: [], model: null, thinking: null, fastMode: false, planMode: false, context: null, cost: 0, todos: [], queue: { steering: [], followUp: [] }, historyAnchorId: null, history: [], goal: null, pendingAsk: null });
const ask: AskBlock = { id: 'main:ask:call-1', type: 'ask', toolCallId: 'call-1', questionId: 'question:task-1', status: 'pending', questions: [{ id: 'question-1', prompt: 'Which bucket?', options: [{ id: 'assets', title: 'assets' }, { id: 'uploads', title: 'uploads' }] }] };
const plan: AskBlock = {
  id: 'main:ask:call-2', type: 'ask', kind: 'plan', toolCallId: 'call-2', questionId: 'question:task-2', status: 'pending', questions: planQuestions('## Loyalty stamps\n\nOne stamp per paid order.'),
  steps: [{ id: 'table', title: 'Add the stamps table', where: ['db/schema.sql'] }, { id: 'stamp', title: 'Stamp each paid order' }],
};
const asked: RuntimeQuestion = { id: 'question:task-1', conversationId: 'main', kind: 'ask', prompt: 'Which bucket?', choices: ['assets', 'uploads'], answer: null };
const proposed: RuntimeQuestion = { id: 'question:task-2', conversationId: 'main', kind: 'approval', prompt: '## Loyalty stamps\n\nOne stamp per paid order.', choices: ['Approve', 'Reject'], answer: null };
let container: HTMLDivElement;
let root: Root;
let requested: RuntimeSessionCommand[];
let answered: unknown[];
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); container = document.createElement('div'); document.body.append(container); root = createRoot(container); requested = []; answered = []; });
afterEach(async () => { await act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

function questionCards(questions: RuntimeQuestion[], refusal?: string): QuestionCards {
  return {
    questions,
    async request(command) { if (refusal) throw new Error(refusal); requested.push(command); return { control }; },
    async answer(questionId, answer) { if (refusal) throw new Error(refusal); answered.push({ questionId, answer }); },
  };
}
async function render(item: AskBlock, questions: RuntimeQuestion[], refusal?: string, staged: StagedAnswer[] = []): Promise<void> {
  await act(async () => root.render(<QuestionCardsContext.Provider value={questionCards(questions, refusal)}><ComposerStagingProvider answers={staged}><AskBlockView item={item} /></ComposerStagingProvider></QuestionCardsContext.Provider>));
}
function origin(): string | null | undefined { return container.querySelector('[data-ask-origin]')?.textContent; }
function chosen(text: string): boolean {
  const row = [...container.querySelectorAll('li')].find((item) => item.textContent?.includes(text));
  if (!row) throw new Error(`No row ${text}`);
  return row.querySelector('[aria-label="Chosen"]') !== null;
}
function button(text: string): HTMLButtonElement | undefined { return [...container.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === text); }
function radio(label: string): HTMLElement {
  const found = [...container.querySelectorAll<HTMLElement>('[role="radio"]')].find((element) => element.textContent?.includes(label));
  if (!found) throw new Error(`No option ${label}`);
  return found;
}

describe('a question in a workspace others hold', () => {
  const refuse = async (): Promise<void> => { throw new Error('Not in this test'); };
  const heldByTheo: WorkspaceNotesValue = {
    notes: [], me: 'mina', myName: 'Mina Okafor', holders: ['theo'], holding: false, writing: true, posting: true, lead: false, archived: false, nameOf: () => 'Theo Lind', current: () => true, included: [],
    add: refuse, edit: refuse, remove: refuse, reply: refuse, dismiss: refuse, include: refuse, takeBack: refuse, setIncludedText: () => undefined, flushEdits: refuse,
  };
  async function renderHeld(item: AskBlock, question: RuntimeQuestion): Promise<void> {
    await act(async () => root.render(<WorkspaceNotes.Provider value={heldByTheo}><QuestionCardsContext.Provider value={questionCards([question])}><ComposerStagingProvider answers={[]}><AskBlockView item={item} /></ComposerStagingProvider></QuestionCardsContext.Provider></WorkspaceNotes.Provider>));
  }

  it('is there to read, says who can answer and what the viewer can do, and offers nothing the workspace would refuse', async () => {
    await renderHeld(ask, asked);
    expect(origin()).toBe('Questionasked by the workspace agentWaiting for Theo');
    expect(container.textContent).toContain('Which bucket?');
    expect(container.textContent).toContain('Only Theo can answer. Ask for the handle, or leave a note below.');
    expect(radio('assets').closest('[inert]')).not.toBeNull();
    expect(button('Dismiss')).toBeUndefined();
    expect(container.textContent).not.toContain('Your answer goes with your next message.');
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true })); });
    expect(requested).toEqual([]);
  });

  it('a number key answers the question on screen, not one in a workspace kept open behind it', async () => {
    const other: AskBlock = { ...ask, id: 'main:ask:other', questionId: 'question:other' };
    const card = (item: AskBlock, hidden: boolean) => <div key={item.id} inert={hidden}><AskBlockView item={item} /></div>;
    // The hidden one is the last mounted.
    await act(async () => root.render(<QuestionCardsContext.Provider value={questionCards([asked, { ...asked, id: 'question:other' }])}><ComposerStagingProvider answers={[]}>{card(ask, false)}{card(other, true)}</ComposerStagingProvider></QuestionCardsContext.Provider>));
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true })); });
    expect(requested).toEqual([{ type: 'stageAnswer', questionId: 'question:task-1', answer: [{ id: 'question-1', selectedOptions: ['uploads'], customInput: null }] }]);
  });

  it('a plan is there to read without Approve plan', async () => {
    await renderHeld(plan, proposed);
    expect(origin()).toBe('Plan waiting for Theoasked by the workspace agent');
    expect(container.textContent).toContain('One stamp per paid order.');
    expect(button('Approve plan')).toBeUndefined();
    expect(button('Dismiss')).toBeUndefined();
  });
});

describe('an ask card that posted a workspace question', () => {
  it('is open while its question is open, or not in the snapshot yet; a pick stages the answer and answers nothing', async () => {
    await render(ask, []);
    expect(origin()).toBe('Questionasked by the workspace agentWaiting for you');
    await render(ask, [asked]);
    expect(origin()).toBe('Questionasked by the workspace agentWaiting for you');
    expect(container.textContent).toContain('Your answer goes with your next message.');
    await act(async () => { container.querySelector<HTMLElement>('[role="radio"]')!.click(); });
    expect(requested).toEqual([{ type: 'stageAnswer', questionId: 'question:task-1', answer: [{ id: 'question-1', selectedOptions: ['assets'], customInput: null }] }]);
    expect(answered).toEqual([]);
  });

  it('with its answer staged stays whole and waiting, the pick marked, and another pick replaces it', async () => {
    await render(ask, [asked], undefined, [{ questionId: 'question:task-1', answer: [{ id: 'question-1', selectedOptions: ['assets'], customInput: null }], stagedAt: '2026-11-16T10:00:00.000Z', deviceId: 'browser' }]);
    expect(origin()).toBe('Questionasked by the workspace agentWaiting for you');
    expect(container.textContent).toContain('staged · in your message');
    expect([radio('assets').getAttribute('aria-checked'), radio('uploads').getAttribute('aria-checked')]).toEqual(['true', 'false']);
    await act(async () => { radio('uploads').click(); });
    expect(requested).toEqual([{ type: 'stageAnswer', questionId: 'question:task-1', answer: [{ id: 'question-1', selectedOptions: ['uploads'], customInput: null }] }]);
  });

  it('with several questions is the question card, one question a page, staged as one answer of its parts', async () => {
    const several: AskBlock = { ...ask, questions: [...ask.questions, { id: 'question-2', prompt: 'Which region?', options: [{ id: 'east', title: 'east' }, { id: 'west', title: 'west' }] }] };
    await render(several, [asked]);
    expect(origin()).toBe('Questionsasked by the workspace agentWaiting for you');
    expect(container.querySelector('[data-plan]')).toBeNull();
    expect(button('Approve plan')).toBeUndefined();
    expect(container.textContent).toContain('Which bucket?');
    expect(container.textContent).toContain('Your answer goes with your next message.');
    await act(async () => { radio('uploads').click(); });
    expect(requested).toEqual([]);
    expect(container.textContent).toContain('Which region?');
    await act(async () => { radio('west').click(); });
    expect(requested).toEqual([{ type: 'stageAnswer', questionId: 'question:task-1', answer: [{ id: 'question-1', selectedOptions: ['uploads'], customInput: null }, { id: 'question-2', selectedOptions: ['west'], customInput: null }] }]);
    expect(answered).toEqual([]);
  });

  it('a tool\'s approval is a permission prompt: answered at once, nothing staged', async () => {
    const attach: AskBlock = { id: 'machine-attach:1', type: 'ask', toolCallId: 'machine-attach:1', questionId: 'machine-attach:1', status: 'pending', questions: [{ id: 'decision', prompt: 'Attach Lab?', written: false, options: [{ id: 'Approve', title: 'Approve' }, { id: 'Reject', title: 'Reject' }] }] };
    await render(attach, [{ id: 'machine-attach:1', conversationId: 'main', kind: 'approval', prompt: 'Attach Lab?', choices: ['Approve', 'Reject'], answer: null, tool: { name: 'machines', args: {} } }]);
    expect(container.textContent).not.toContain('Your answer goes with your next message.');
    await act(async () => { container.querySelector<HTMLElement>('[role="radio"]')!.click(); });
    expect(answered).toEqual([{ questionId: 'machine-attach:1', answer: { approved: true, note: null } }]);
    expect(requested).toEqual([]);
  });

  it('once answered shows the answer the question stored, read only, and who answered it', async () => {
    await render(ask, [{ ...asked, answer: [{ id: 'question-1', selectedOptions: ['uploads'], customInput: null }], answeredBy: { by: 'project-agent', at: '2026-11-07T10:00:00.000Z', for: 'Brad' } }]);
    expect(container.querySelector('section')?.getAttribute('aria-label')).toBe('Question, answered');
    expect(chosen('uploads')).toBe(true);
    expect(chosen('assets')).toBe(false);
    expect(origin()).toBe('Questionasked by the workspace agent· Answered by the project agent for Brad');
    expect(container.querySelector('[role="radio"]')).toBeNull();
    expect(button('Dismiss')).toBeUndefined();
  });

  it('one a stack\'s head answered names the head', async () => {
    await render(ask, [{ ...asked, answer: [{ id: 'question-1', selectedOptions: ['uploads'], customInput: null }], answeredBy: { by: 'stack-head', workspaceId: 'billing', name: 'Billing export', at: '2026-11-07T10:00:00.000Z', for: 'Brad' } }]);
    expect(origin()).toBe('Questionasked by the workspace agent· Answered by Billing export (stack head) for Brad');
  });

  it.each<[NonNullable<RuntimeQuestion['closed']>['reason'], string]>([
    ['dismissed', 'Dismissed'],
    ['stopped', 'Closed: the conversation was stopped or reset'],
    ['expired', 'Expired'],
    ['replied', 'You replied in chat'],
  ])('once closed (%s) says why and offers no answer', async (reason, label) => {
    await render(ask, [{ ...asked, closed: { reason, at: '2026-11-07T10:00:00.000Z' } }]);
    expect(container.querySelector('section')?.getAttribute('aria-label')).toBe(`Question, ${label}`);
    expect(origin()).toBe(`Questionasked by the workspace agent· ${label}`);
    expect(chosen('uploads')).toBe(false);
    expect(container.querySelector('[role="radio"]')).toBeNull();
    expect(container.querySelectorAll('button')).toHaveLength(0);
  });

  it('Dismiss closes the question unanswered', async () => {
    await render(ask, [asked]);
    await act(async () => { button('Dismiss')!.click(); });
    expect(requested).toEqual([{ type: 'dismissQuestion', id: 'question:task-1' }]);
  });

  it('a refused Dismiss says why on the card and keeps it open', async () => {
    await render(ask, [asked], 'Question question:task-1 is closed (the person dismissed it), so it can no longer be answered.');
    await act(async () => { button('Dismiss')!.click(); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('so it can no longer be answered');
    expect(button('Dismiss')?.disabled).toBe(false);
  });
});

describe('a proposed plan in a workspace conversation', () => {
  const done = async (): Promise<void> => undefined;
  const controls: SessionControlsProps = { value: control, onCycleRole: done, onSetModel: done, onSetThinking: done, onSetFast: done, onSetGoal: done, onCompact: done, onClearQueue: done, onStop: done, onNavigateTree: done, onRemoveQueuedMessage: done, onPromoteQueuedMessage: done, onDismissAutomationRun: done };
  let onSend: Mock<NonNullable<GitSpaceShellProps['onSend']>>;
  beforeEach(() => { onSend = vi.fn<NonNullable<GitSpaceShellProps['onSend']>>(async () => undefined); });

  /** The plan above the conversation's composer, as the workspace mounts them. */
  async function open(questions: RuntimeQuestion[], refusal?: string): Promise<void> {
    await act(async () => root.render(<QuestionCardsContext.Provider value={questionCards(questions, refusal)}><ComposerStagingProvider>
      <AskBlockView item={plan} />
      <StandaloneComposer workspace={verticalSliceFixture.workspace} controls={controls} running={false} pending={false} onSend={onSend} />
    </ComposerStagingProvider></QuestionCardsContext.Provider>));
  }
  function composer(): HTMLTextAreaElement {
    const textarea = container.querySelector('textarea');
    if (!textarea) throw new Error('No composer');
    return textarea;
  }
  async function type(text: string): Promise<void> {
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer(), text);
      composer().dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  async function press(target: HTMLElement | undefined): Promise<void> {
    if (!target) throw new Error('Nothing to press');
    await act(async () => { target.click(); });
    for (let turn = 0; turn < 5; turn += 1) await act(async () => {});
  }
  /** The nearest box around `element` that caps its height or scrolls it. */
  function scrollBox(element: Element | null): Element | null {
    if (!element) throw new Error('Nothing drawn');
    for (let node = element.parentElement; node && node !== container; node = node.parentElement) if (/(?:^|\s)(?:overflow-(?:y-)?(?:auto|scroll)|max-h-\S+)(?:\s|$)/u.test(node.getAttribute('class') ?? '')) return node;
    return null;
  }
  function outcome(): string | null | undefined { return container.querySelector('[data-plan-outcome]')?.textContent; }

  it('waiting is the agent\'s message at its whole length, its steps under it, and a bar with Approve plan and Dismiss: no Reject, Skip or note page', async () => {
    await open([proposed]);
    const message = container.querySelector('[data-plan-message]');
    const title = message?.querySelector('h2');
    expect(title?.textContent).toBe('Loyalty stamps');
    const text = [...message?.querySelectorAll('p') ?? []].find((paragraph) => paragraph.textContent === 'One stamp per paid order.');
    expect(text).toBeDefined();
    expect(scrollBox(title ?? null)).toBeNull();
    expect(scrollBox(text ?? null)).toBeNull();
    const steps = message?.querySelector('[aria-label="Proposed steps"]');
    expect([...steps?.querySelectorAll('li') ?? []].map((step) => step.textContent)).toEqual(['1.Add the stamps tabledb/schema.sql', '2.Stamp each paid order']);
    expect(scrollBox(steps ?? null)).toBeNull();

    expect(origin()).toBe('Plan waiting for your approvalasked by the workspace agent');
    const bar = container.querySelector('[role="group"][aria-label="Plan approval"]');
    expect([...bar?.querySelectorAll('button') ?? []].map((each) => each.textContent?.trim())).toEqual(['Dismiss', 'Approve plan']);
    expect(container.querySelector('[role="radio"]')).toBeNull();
    expect(button('Reject')).toBeUndefined();
    expect(button('Skip')).toBeUndefined();
    expect(container.textContent).not.toContain('Reject');
    expect(container.textContent).not.toContain('Anything to add?');
    expect(container.textContent).not.toContain('Your answer goes with your next message.');
    expect(composer().placeholder).toBe('Comments or changes…');
  });

  it('is waiting while its question is not in the snapshot yet; the composer asks for comments only while a plan of its conversation waits', async () => {
    await open([]);
    expect(button('Approve plan')).toBeDefined();
    expect(composer().placeholder).toBe('Ask the workspace agent…');
    await open([{ ...proposed, conversationId: 'side' }]);
    expect(composer().placeholder).toBe('Ask the workspace agent…');
    await open([{ ...proposed, tool: { name: 'machines', args: {} } }]);
    expect(composer().placeholder).toBe('Ask the workspace agent…');
  });

  it('Approve plan with an empty composer approves at once with no note: nothing is staged and no message is sent', async () => {
    await open([proposed]);
    await press(button('Approve plan'));
    expect(answered).toEqual([{ questionId: 'question:task-2', answer: { approved: true, note: null } }]);
    expect(requested).toEqual([]);
    expect(onSend).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('Approve plan with text in the composer sends the text as the approval\'s note in the one answer, and empties the composer', async () => {
    await open([proposed]);
    await type('  Keep the stamp card behind the flag.\n');
    await press(button('Approve plan'));
    expect(answered).toEqual([{ questionId: 'question:task-2', answer: { approved: true, note: 'Keep the stamp card behind the flag.' } }]);
    expect(composer().value).toBe('');
    expect(requested).toEqual([]);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('a refused approval says why under the bar, keeps the plan waiting and keeps what was typed', async () => {
    await open([proposed], 'Human approval capability required');
    await type('Keep the stamp card behind the flag.');
    await press(button('Approve plan'));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Human approval capability required');
    expect(button('Approve plan')?.disabled).toBe(false);
    expect(composer().value).toBe('Keep the stamp card behind the flag.');
    expect(answered).toEqual([]);
  });

  it('a message sent without Approve plan goes as a plain message: it carries no answer, approves nothing and stages nothing', async () => {
    await open([proposed]);
    await type('Refunds should take the stamp back.');
    await press(container.querySelector<HTMLButtonElement>('button[aria-label="Send"]') ?? undefined);
    expect(onSend).toHaveBeenCalledOnce();
    const [text, behavior, , , comments, answers] = onSend.mock.calls[0]!;
    expect([text, behavior, comments, answers]).toEqual(['Refunds should take the stamp back.', 'followUp', [], []]);
    expect(answered).toEqual([]);
    expect(requested).toEqual([]);
  });

  it('the workspace closes it as replied when that message arrives: the plan stays as the message, not approved, with nothing left to press', async () => {
    await open([{ ...proposed, closed: { reason: 'replied', at: '2026-11-17T09:05:00.000Z' } }]);
    expect(container.querySelector('[data-plan-message] h2')?.textContent).toBe('Loyalty stamps');
    expect(outcome()).toContain('Not approved');
    expect(outcome()).toContain('You replied in chat');
    expect(outcome()).not.toContain('Approved');
    expect(container.querySelector('[data-plan-outcome] time')?.getAttribute('datetime')).toBe('2026-11-17T09:05:00.000Z');
    expect(button('Approve plan')).toBeUndefined();
    expect(button('Dismiss')).toBeUndefined();
    expect(origin()).toBeUndefined();
    expect(composer().placeholder).toBe('Ask the workspace agent…');
  });

  it('once approved is the message with one line under it: Approved, when, and the note quoted', async () => {
    await open([{ ...proposed, answer: { approved: true, note: 'Ship the stamp card first.' }, answeredAt: '2026-11-17T09:00:00.000Z' }]);
    expect(container.querySelector('[data-plan-message] h2')?.textContent).toBe('Loyalty stamps');
    expect(scrollBox(container.querySelector('[data-plan-message] h2'))).toBeNull();
    expect(container.querySelector('[aria-label="Proposed steps"]')?.textContent).toContain('Add the stamps table');
    expect(container.querySelector('[data-plan-outcome] p')?.textContent?.startsWith('Approved·')).toBe(true);
    expect(container.querySelector('[data-plan-outcome] time')?.getAttribute('datetime')).toBe('2026-11-17T09:00:00.000Z');
    expect(container.querySelector('[data-plan-outcome] blockquote')?.textContent).toBe('Ship the stamp card first.');
    expect(container.querySelector('section[aria-label^="Plan approval"]')).toBeNull();
    expect(button('Approve plan')).toBeUndefined();
    expect(button('Dismiss')).toBeUndefined();
    expect(container.textContent).not.toContain('Reject');
    expect(container.textContent).not.toContain('Anything to add?');
  });

  it('names who answered when it was not the person, says Not approved with the reason, and says Dismissed for one dismissed', async () => {
    await open([{ ...proposed, answer: { approved: true, note: null }, answeredAt: '2026-11-17T09:00:00.000Z', answeredBy: { by: 'project-agent', at: '2026-11-17T09:00:00.000Z', for: 'Maya' } }]);
    expect(container.querySelector('[data-plan-outcome] p')?.textContent?.startsWith('Approved by the project agent for Maya·')).toBe(true);
    expect(container.querySelector('[data-plan-outcome] blockquote')).toBeNull();

    await open([{ ...proposed, answer: { approved: false, note: 'Keep the stamp card behind the flag.' }, answeredAt: '2026-11-17T09:00:00.000Z' }]);
    expect(container.querySelector('[data-plan-outcome] p')?.textContent?.startsWith('Not approved·')).toBe(true);
    expect(container.querySelector('[data-plan-outcome] blockquote')?.textContent).toBe('Keep the stamp card behind the flag.');

    await open([{ ...proposed, closed: { reason: 'dismissed', at: '2026-11-17T09:00:00.000Z' } }]);
    expect(container.querySelector('[data-plan-outcome] p')?.textContent?.startsWith('Dismissed·')).toBe(true);
    expect(outcome()).not.toContain('approved');
  });

  it('Dismiss closes the plan\'s question unanswered', async () => {
    await open([proposed]);
    await press(button('Dismiss'));
    expect(requested).toEqual([{ type: 'dismissQuestion', id: 'question:task-2' }]);
    expect(answered).toEqual([]);
  });

  it('takes a comment on a line of the plan while its turn is in the comment window: staged on the plan\'s row, and in the message again once the workspace has it', async () => {
    const turn = 'pi:main:turn:1024';
    const rows: TranscriptRow[] = [{ id: plan.id, ordinal: 2048, turnId: turn, turnStatus: 'done', item: plan, truncated: false, contentBytes: 0 }];
    const session: RuntimeSessionCommand[] = [];
    const request = async (command: RuntimeSessionCommand) => { session.push(command); return { control }; };
    const mount = (staged: StagedComment[]) => act(async () => root.render(<QuestionCardsContext.Provider value={questionCards([proposed])}>
      <CommentLayerProvider conversationId="main" document={{ staged, lookupRevision: 0, window: turn }} rows={rows} generation={null} request={request}><ComposerStagingProvider>
        <AskBlockView item={plan} />
        <StandaloneComposer workspace={verticalSliceFixture.workspace} controls={controls} running={false} pending={false} onSend={onSend} />
      </ComposerStagingProvider></CommentLayerProvider>
    </QuestionCardsContext.Provider>));
    await mount([]);
    const line = [...container.querySelectorAll(`[data-comment-target="${plan.id}"] p`)].find((paragraph) => paragraph.textContent === 'One stamp per paid order.');
    if (!line) throw new Error('No plan line');
    const range = document.createRange();
    range.selectNodeContents(line);
    await act(async () => {
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    await press(container.querySelector<HTMLElement>('[aria-label="Comment on the selection"]') ?? undefined);
    const editor = document.querySelector<HTMLTextAreaElement>('[data-comment-editor] textarea');
    if (!editor) throw new Error('No comment editor');
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, 'Refunds take the stamp back?');
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await press([...document.querySelectorAll<HTMLButtonElement>('[data-comment-editor] button')].find((each) => each.textContent?.trim() === 'Comment'));
    const stagedComments = session.flatMap((command) => command.type === 'stageComment' ? [command] : []);
    expect(stagedComments).toHaveLength(1);
    expect(stagedComments[0]).toMatchObject({ note: 'Refunds take the stamp back?', anchor: { document: { kind: 'turn', conversationId: 'main', turnId: turn }, target: { kind: 'text', within: `message:${plan.id}`, exact: 'One stamp per paid order.' }, quote: 'One stamp per paid order.' } });

    // The workspace's snapshot then holds the comment, as it does after a reload: it waits in the composer for the
    // next message, and sending carries it by id.
    await mount([{ id: 'cm-0123456789ab', anchor: stagedComments[0]!.anchor, note: 'Refunds take the stamp back?', stagedAt: '2026-11-17T09:00:00.000Z', deviceId: 'browser' }]);
    expect([...container.querySelectorAll('[aria-label="Staged in your message"] > li')].map((chip) => chip.getAttribute('aria-label'))).toEqual(['Comment Refunds take the stamp back?']);
    await press(container.querySelector<HTMLButtonElement>('button[aria-label="Send"]') ?? undefined);
    expect(onSend.mock.calls[0]?.[4]).toEqual([{ id: 'cm-0123456789ab', note: 'Refunds take the stamp back?' }]);
    expect(answered).toEqual([]);
  });
});
