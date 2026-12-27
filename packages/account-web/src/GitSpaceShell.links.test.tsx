// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { planQuestions } from '@gitspace/blocks';
import type { WorkspaceNote } from '@gitspace/protocol/rpc-contract';
import type { CommentAnchor } from '@gitspace/protocol-runtime/comments';
import type { RuntimeQuestion } from '@gitspace/protocol-runtime';
import { verticalSliceFixture } from './App.js';
import { GitSpaceShell, type GitSpaceShellProps } from './GitSpaceShell.js';
import { QuestionCardsContext, type QuestionCards } from './QuestionCards.js';
import { WorkspaceNotes, type WorkspaceNotesValue } from './notes-context.js';
import type { TranscriptHistory } from './useTranscriptHistory.js';

const plan: RuntimeQuestion = { id: 'question:task-2', conversationId: 'main', kind: 'approval', prompt: '## Loyalty stamps\n\nOne stamp per paid order.', choices: ['Approve', 'Reject'], answer: null };
const attach: RuntimeQuestion = { id: 'machine-attach:m-1:a', conversationId: 'main', kind: 'approval', prompt: 'Attach Desktop to this workspace? Agents may not attach it on their own.', choices: ['Approve', 'Reject'], answer: null, tool: { name: 'machines', args: { op: 'attach', machine: 'm-1' } } };
const rejects = async () => { throw new Error('not used'); };

let root: Root;
let container: HTMLDivElement;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
});
/** The workspace opened from `link`, its main conversation's cards answering `questions`. */
async function open(link: string, questions: RuntimeQuestion[], props: Partial<GitSpaceShellProps>): Promise<void> {
  window.history.replaceState(null, '', link);
  const cards: QuestionCards = { questions, request: rejects, answer: rejects };
  await act(async () => root.render(<QuestionCardsContext.Provider value={cards}><GitSpaceShell {...verticalSliceFixture} {...props} /></QuestionCardsContext.Provider>));
}

it('a link naming a card in the main conversation jumps the transcript to its row', async () => {
  const transcript: TranscriptHistory = {
    generation: 'generation', loading: false, initialLoading: false, error: null, saved: false, navigation: null, hasBefore: true, hasAfter: false, total: 3,
    rows: [
      { id: 'row-1', ordinal: 1024, turnId: 'turn-1', turnStatus: 'done', truncated: false, contentBytes: 10, item: { id: 'message-1', type: 'message', role: 'user', text: 'Plan loyalty stamps' } },
      { id: 'row-2', ordinal: 2048, turnId: 'turn-1', turnStatus: 'done', truncated: false, contentBytes: 10, item: { id: 'main:ask:call-2', type: 'ask', kind: 'plan', toolCallId: 'call-2', questionId: plan.id, status: 'pending', questions: planQuestions(plan.prompt) } },
      { id: 'row-3', ordinal: 3072, turnId: 'turn-2', turnStatus: 'done', truncated: false, contentBytes: 10, item: { id: 'message-2', type: 'message', role: 'assistant', text: 'Waiting for your approval.' } },
    ],
    refresh: vi.fn(), loadOlder: vi.fn(), loadNewer: vi.fn(), jumpToLatest: vi.fn(), jumpToRow: vi.fn(), jumpToOrdinal: vi.fn(), setViewport: vi.fn(),
    content: vi.fn(async () => ({ text: '{}', offset: 0, nextOffset: null, totalCharacters: 2 })),
    executionPage: vi.fn(async () => ({ generation: 'generation', revision: 0, rows: [], hasBefore: false, hasAfter: false, total: 0 })),
  };
  await open(`/?project=project&workspace=workspace&question=${encodeURIComponent(plan.id)}`, [plan], { transcript });
  expect(transcript.jumpToOrdinal).toHaveBeenCalledTimes(1);
  expect(transcript.jumpToOrdinal).toHaveBeenCalledWith(2048);
});

it('a link naming a tool approval lights up its approval above the composer', async () => {
  const sessionControls: NonNullable<GitSpaceShellProps['sessionControls']> = {
    value: {
      sessionId: 'session-a', role: null, roleLabel: null, roles: [], provider: 'anthropic', models: [], model: null, thinking: null, fastMode: false, planMode: false, context: null, cost: 0, todos: [], queue: { steering: [], followUp: [] }, goal: null, history: [], historyAnchorId: null,
      pendingAsk: { id: attach.id, source: 'gitspace', links: [], questions: [{ id: 'decision', question: attach.prompt, header: 'Approval required', multi: false, recommended: null, written: false, options: [{ label: 'Approve', description: null, preview: null }, { label: 'Reject', description: null, preview: null }] }] },
    },
    onCycleRole: rejects, onSetModel: rejects, onSetThinking: rejects, onSetFast: rejects, onSetGoal: rejects, onCompact: rejects, onClearQueue: rejects, onRemoveQueuedMessage: rejects, onPromoteQueuedMessage: rejects, onDismissAutomationRun: rejects, onStop: rejects, onNavigateTree: rejects,
  };
  await open(`/?project=project&workspace=workspace&question=${encodeURIComponent(attach.id)}`, [attach], { sessionControls });
  const panel = container.querySelector(`[data-question="${CSS.escape(attach.id)}"]`);
  expect(panel?.textContent).toContain('Attach Desktop to this workspace?');
  expect(panel?.classList.contains('ghost-flash')).toBe(true);
});

it('a link naming the Environment panel opens the Inspector on it', async () => {
  const renderInspector = vi.fn<NonNullable<GitSpaceShellProps['renderInspector']>>(() => <p>Inspector</p>);
  await open('/?project=project&workspace=workspace&panel=environment', [], { renderInspector });
  expect(renderInspector).toHaveBeenCalled();
  expect(renderInspector.mock.calls.at(-1)?.[1]).toBe('environment');
});

const picture: CommentAnchor = { document: { kind: 'drive', path: 'drive://workspace/poster.jpg', hash: 'sha256:1' }, target: { kind: 'area', block: 'drive', area: { x: 0.5, y: 0.5, w: 0, h: 0 } }, quote: 'poster.jpg' };
const code: CommentAnchor = { document: { kind: 'repo', path: 'src/oven times.ts', commit: 'a'.repeat(40) }, target: { kind: 'lines', exhibit: 'repo', side: 'head', start: 8, end: 8, blobId: null }, quote: 'bake(rye);' };
it.each([
  ['picture opens the picture at the note', picture, 5, { anchor: picture, serial: 1 }],
  ['repository file opens the version it is on', code, 2, { uri: `repo://src/oven%20times.ts@${'a'.repeat(40)}` }],
])('a link naming a note on a %s, once the notes are read', async (_opens, anchor, argument, asked) => {
  const note: WorkspaceNote = { noteId: 'note-1', author: 'mina', via: null, text: 'Larger date', turn: null, anchor, createdAt: '2026-12-27T10:00:00.000Z', editedAt: null, state: 'sent', decidedBy: 'maya', decidedAt: null, includedText: null, replies: [] };
  const notes = (all: readonly WorkspaceNote[]): WorkspaceNotesValue => ({
    notes: all, me: 'mina', holders: ['maya'], holding: false, writing: true, posting: true, lead: false, archived: false, nameOf: (id) => id, myName: 'Mina', current: () => false, included: [],
    add: rejects, edit: rejects, remove: rejects, reply: rejects, dismiss: rejects, include: rejects, takeBack: rejects, setIncludedText: () => undefined, flushEdits: rejects,
  });
  const renderInspector = vi.fn<NonNullable<GitSpaceShellProps['renderInspector']>>(() => <p>Inspector</p>);
  window.history.replaceState(null, '', '/?project=project&workspace=workspace&note=note-1');
  const show = (all: readonly WorkspaceNote[]) => act(async () => root.render(<WorkspaceNotes.Provider value={notes(all)}><GitSpaceShell {...verticalSliceFixture} renderInspector={renderInspector} /></WorkspaceNotes.Provider>));
  await show([]);
  expect(renderInspector).not.toHaveBeenCalled();
  await show([note]);
  expect(renderInspector.mock.calls.at(-1)?.[argument]).toMatchObject(asked);
});

it('a link naming a transcript entry (?entry=<ordinal>) jumps the transcript directly to that message', async () => {
  const transcript: TranscriptHistory = {
    generation: 'generation', loading: false, initialLoading: false, error: null, saved: false, navigation: null, hasBefore: true, hasAfter: false, total: 3,
    rows: [
      { id: 'row-1', ordinal: 1024, turnId: 'turn-1', turnStatus: 'done', truncated: false, contentBytes: 10, item: { id: 'message-1', type: 'message', role: 'user', text: 'First prompt' } },
      { id: 'row-2', ordinal: 2048, turnId: 'turn-2', turnStatus: 'done', truncated: false, contentBytes: 10, item: { id: 'message-2', type: 'message', role: 'user', text: 'Second prompt' } },
    ],
    refresh: vi.fn(), loadOlder: vi.fn(), loadNewer: vi.fn(), jumpToLatest: vi.fn(), jumpToRow: vi.fn(), jumpToOrdinal: vi.fn(), setViewport: vi.fn(),
    content: vi.fn(async () => ({ text: '{}', offset: 0, nextOffset: null, totalCharacters: 2 })),
    executionPage: vi.fn(async () => ({ generation: 'generation', revision: 0, rows: [], hasBefore: false, hasAfter: false, total: 0 })),
  };
  await open('/?project=project&workspace=workspace&entry=2048', [], { transcript });
  expect(transcript.jumpToOrdinal).toHaveBeenCalledTimes(1);
  expect(transcript.jumpToOrdinal).toHaveBeenCalledWith(2048);
});

it('clicking Copy link to message copies a shareable ?project&workspace&entry=<ordinal> URL', async () => {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const transcript: TranscriptHistory = {
    generation: 'generation', loading: false, initialLoading: false, error: null, saved: false, navigation: null, hasBefore: false, hasAfter: false, total: 1,
    rows: [
      { id: 'row-1', ordinal: 4096, turnId: 'turn-4', turnStatus: 'done', truncated: false, contentBytes: 10, item: { id: 'message-4', type: 'message', role: 'user', text: 'Share this point in time' } },
    ],
    refresh: vi.fn(), loadOlder: vi.fn(), loadNewer: vi.fn(), jumpToLatest: vi.fn(), jumpToRow: vi.fn(), jumpToOrdinal: vi.fn(), setViewport: vi.fn(),
    content: vi.fn(async () => ({ text: '{}', offset: 0, nextOffset: null, totalCharacters: 2 })),
    executionPage: vi.fn(async () => ({ generation: 'generation', revision: 0, rows: [], hasBefore: false, hasAfter: false, total: 0 })),
  };
  await open('/?project=project&workspace=workspace', [], { transcript });
  const copyBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Copy link to message"]');
  expect(copyBtn).not.toBeNull();
  await act(async () => copyBtn!.click());
  expect(writeText).toHaveBeenCalledTimes(1);
  const copied = (writeText.mock.calls as unknown as string[][])[0]![0]!;
  expect(copied).toContain('entry=4096');
  expect(copied).toContain(`project=${encodeURIComponent(verticalSliceFixture.workspace.projectId)}`);
  expect(copied).toContain(`workspace=${encodeURIComponent(verticalSliceFixture.workspace.id)}`);
});
