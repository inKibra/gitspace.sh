// @vitest-environment happy-dom
import type { TranscriptItem, TranscriptRow } from '@gitspace/blocks';
import { RuntimeSessionCommandSchema, SessionControlSchema, type RuntimeSessionCommand, type RuntimeSessionResult } from '@gitspace/protocol-runtime/session-controls';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommentLayerProvider, CommentMessage, gutterSlot, openRows, SentComments } from './CommentLayer.js';
import { WorkspaceNotes, type WorkspaceNotesValue } from '../notes-context.js';
import type { WorkspaceNote } from '@gitspace/protocol/rpc-contract';
import { SmallMarks } from '../viewer/small-marks.js';

function row(turnId: string, item: TranscriptItem, ordinal: number): TranscriptRow {
  return { id: item.id, ordinal, turnId, turnStatus: 'done', item, truncated: false, contentBytes: 0 };
}

// Turns are named after the ordinal of the input that opened them: an earlier message, the person's last message, and
// a background job's notice after it.
const earlier = 'pi:c:turn:1024';
const last = 'pi:c:turn:3072';
const notice = 'pi:c:turn:6144';
const older = [
  row(earlier, { id: 'a:user', type: 'message', role: 'user', text: 'Which cache?' }, 1024),
  row(earlier, { id: 'a:answer', type: 'message', role: 'assistant', text: 'Use KV.' }, 2048),
];
const since = [
  row(last, { id: 'b:user', type: 'message', role: 'user', text: 'Why?' }, 3072),
  row(last, { id: 'b:think', type: 'thinking', text: 'They want reasons.' }, 3073),
  row(last, { id: 'b:before', type: 'message', role: 'assistant', text: 'Let me check the reads.' }, 4096),
  row(last, { id: 'b:call', type: 'tool-call', toolCallId: 'call', tool: 'bash', status: 'done' }, 4097),
  row(last, { id: 'b:answer', type: 'message', role: 'assistant', text: 'Reads stay at the edge.' }, 5120),
  row(notice, { id: 'c:event', type: 'interruption', reason: 'event', kind: 'command-completed', title: 'Background command build', detail: 'exit 0' }, 6144),
  row(notice, { id: 'c:reply', type: 'message', role: 'assistant', text: 'The build is green.' }, 7168),
];

describe('comments go on what the agent wrote since the last message', () => {
  it('takes the agent\'s messages and tool calls from the last message on, through a notice and the reply to it, not its thinking or an earlier turn', () => {
    expect([...openRows([...older, ...since], last)].sort()).toEqual(['b:answer', 'b:before', 'b:call', 'c:reply']);
  });

  it('takes nothing before the first message, nor a message still being written', () => {
    expect(openRows([...older, ...since], null).size).toBe(0);
    const streaming = row(notice, { id: 'c:pending', type: 'message', role: 'assistant', text: 'Reads st', pending: true }, 7169);
    expect(openRows([...older, ...since, streaming], last).has('c:pending')).toBe(false);
  });

  it('takes a proposed plan, which is drawn as a message, and no other question card', () => {
    const plan = row(last, { id: 'b:plan', type: 'ask', kind: 'plan', toolCallId: 'plan', status: 'pending', questions: [{ id: 'decision', prompt: '## Cache reads\n\nKeep reads at the edge.' }] }, 5121);
    const question = row(last, { id: 'b:ask', type: 'ask', toolCallId: 'ask', status: 'pending', questions: [{ id: 'cache', prompt: 'Which cache?' }] }, 5122);
    const earlierPlan = row(earlier, { id: 'a:plan', type: 'ask', kind: 'plan', toolCallId: 'old-plan', status: 'answered', questions: [{ id: 'decision', prompt: '## Cache writes' }] }, 2049);
    const open = openRows([...older, earlierPlan, ...since, plan, question], last);
    expect(open.has('b:plan')).toBe(true);
    expect(open.has('b:ask')).toBe(false);
    expect(open.has('a:plan')).toBe(false);
  });
});

describe('the chat after a notice', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => { await act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

  /** Selects the whole text of a message and lets the layer see it. */
  async function select(rowId: string) {
    const text = container.querySelector(`[data-comment-target="${rowId}"] p`)!;
    const range = document.createRange();
    range.selectNodeContents(text);
    await act(async () => {
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
  }

  it('keeps the answer to the last message commentable after a notice row, and locks an earlier answer with a note', async () => {
    const request = async (): Promise<RuntimeSessionResult> => { throw new Error('Unexpected request'); };
    await act(async () => root.render(<CommentLayerProvider conversationId="c" document={{ staged: [], lookupRevision: 0, window: last }} rows={[...older, ...since]} request={request}>
      {['a:answer', 'b:answer', 'c:reply'].map((id) => <CommentMessage key={id} row={id}><p>{id === 'a:answer' ? 'Use KV.' : 'Reads stay at the edge.'}</p></CommentMessage>)}
    </CommentLayerProvider>));
    await select('b:answer');
    expect(container.querySelector('[aria-label="Comment on the selection"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Comments go on what the agent wrote since the last message');
    await select('a:answer');
    expect(container.querySelector('[aria-label="Comment on the selection"]')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toBe('Comments go on what the agent wrote since the last message');
  });

  it('makes a workspace nobody holds the viewer\'s before the comment goes, says so first, and sends nothing when it cannot', async () => {
    const steps: string[] = [];
    const request = async (command: RuntimeSessionCommand): Promise<RuntimeSessionResult> => { steps.push(command.type); return {} as RuntimeSessionResult; };
    const take = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('Theo holds Saturday prices: ask for the handle')).mockImplementation(async () => { steps.push('take'); });
    await act(async () => root.render(<CommentLayerProvider conversationId="c" document={{ staged: [], lookupRevision: 0, window: last }} rows={since} request={request} take={take} free>
      <CommentMessage row="b:answer"><p>Reads stay at the edge.</p></CommentMessage>
    </CommentLayerProvider>));
    steps.length = 0;
    await select('b:answer');
    await act(async () => container.querySelector<HTMLElement>('[aria-label="Comment on the selection"]')!.click());
    const editor = document.querySelector<HTMLElement>('[data-comment-editor]')!, box = editor.querySelector('textarea')!;
    expect(editor.querySelector('[data-take-free]')?.textContent).toBe('Nobody holds this. Commenting makes it yours.');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'Which edge?');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const save = [...editor.querySelectorAll('button')].find((button) => button.textContent === 'Comment')!;
    await act(async () => save.click());
    expect(editor.querySelector('[role="alert"]')?.textContent).toBe('Theo holds Saturday prices: ask for the handle');
    expect(steps).toEqual([]);
    await act(async () => save.click());
    expect(steps).toEqual(['take', 'stageComment']);
  });

  it('shows a comment on a place of a picture in the message that carried it, by who else wrote it, its file, its place and its quote', async () => {
    const unused = async (): Promise<never> => { throw new Error('Unexpected call'); };
    const notes = (myName: string): WorkspaceNotesValue => ({
      notes: [], me: 'me', holders: [], holding: true, writing: false, posting: true, lead: false, archived: false, nameOf: (id) => id, myName, current: () => false, included: [],
      add: unused, edit: unused, remove: unused, reply: unused, dismiss: unused, include: unused, takeBack: unused, setIncludedText: () => undefined, flushEdits: unused,
    });
    const show = (myName: string) => act(async () => root.render(<WorkspaceNotes.Provider value={notes(myName)}><SentComments comments={[{
      id: 'cm-0123456789ab', note: 'Make this shorter', by: 'Ines',
      anchor: { document: { kind: 'drive', path: 'drive://workspace/pages/menu.html', hash: 'sha256:1' }, target: { kind: 'area', block: 'drive', area: { x: 0.29, y: 0.16, w: 0, h: 0 } }, quote: 'Winter loaves are here' },
    }]} /></WorkspaceNotes.Provider>));
    await show('Maya');
    expect(container.querySelector('[data-sent-comment] button')?.textContent).toBe('From Ines · menu.html · Place');
    expect(container.querySelector('blockquote')?.textContent).toBe('Winter loaves are here');
    expect(container.textContent).toContain('Make this shorter');
    await show('Ines');
    expect(container.querySelector('[data-sent-comment] button')?.textContent).toBe('menu.html · Place');
  });

  it('names the repository file and the lines a comment is on', async () => {
    await act(async () => root.render(<SentComments comments={[{
      id: 'cm-0123456789ab', note: 'Why?',
      anchor: { document: { kind: 'repo', path: 'src/100%/oven.ts', commit: 'a'.repeat(40) }, target: { kind: 'lines', exhibit: 'repo', side: 'base', start: 8, end: 9, blobId: null }, quote: 'const fan = true;' },
    }]} />));
    expect(container.querySelector('[data-sent-comment] button')?.textContent).toBe('oven.ts · Lines 8–9 before the change');
  });

  it('shows a note on a file though the agent has had no turn here', async () => {
    const file = { path: 'drive://workspace/menu.jpg', hash: 'sha256:1' }, unused = async (): Promise<never> => { throw new Error('Unexpected call'); };
    const note: WorkspaceNote = {
      noteId: 'note-1', author: 'mina', via: null, text: 'Larger date', turn: null, createdAt: '2026-12-27T10:00:00.000Z', editedAt: null, state: 'open', decidedBy: null, decidedAt: null, includedText: null, replies: [],
      anchor: { document: { kind: 'drive', ...file }, target: { kind: 'area', block: 'drive', area: { x: 0.5, y: 0.5, w: 0, h: 0 } }, quote: 'Monday' },
    };
    const notes: WorkspaceNotesValue = {
      notes: [note, { ...note, noteId: 'note-2', anchor: null }], me: 'theo', holders: ['theo'], holding: true, writing: false, posting: true, lead: false, archived: false, nameOf: (id) => id, myName: 'Theo', current: () => false, included: [],
      add: unused, edit: unused, remove: unused, reply: unused, dismiss: unused, include: unused, takeBack: unused, setIncludedText: () => undefined, flushEdits: unused,
    };
    await act(async () => root.render(<WorkspaceNotes.Provider value={notes}><CommentLayerProvider conversationId="c" document={{ staged: [], lookupRevision: 0, window: null }} rows={[]} request={unused}><SmallMarks file={file} /></CommentLayerProvider></WorkspaceNotes.Provider>));
    expect(container.querySelector('[data-small-marks]')?.getAttribute('data-small-marks')).toBe('1');
  });

  it('shows the comments on every one of 300 pictures, asking no lookup for more files than it takes', async () => {
    const pictures = Array.from({ length: 300 }, (_, at) => ({ path: `drive://workspace/shop/${String(at).padStart(3, '0')}.jpg`, hash: 'sha256:1' }));
    const on = (at: number) => ({ id: `cm-${String(at).padStart(12, '0')}`, conversationId: 'c', message: 'a:user', anchor: { document: { kind: 'drive' as const, ...pictures[at]! }, target: { kind: 'area' as const, block: 'drive', area: { x: 0.5, y: 0.5, w: 0, h: 0 } }, quote: 'A loaf' } });
    const comments = [on(3), on(20), on(255), on(256), on(299)];
    // The agent answered the last picture's comment in a turn that is loaded.
    const answer = { row: 'b:answer', comment: on(299).id };
    let lookups = 0;
    const control = SessionControlSchema.parse({ sessionId: 'c', role: null, roleLabel: null, roles: [], provider: null, models: [], model: null, thinking: null, fastMode: false, planMode: false, context: null, cost: 0, todos: [], queue: { steering: [], followUp: [] }, historyAnchorId: null, history: [], goal: null, pendingAsk: null });
    const request = async (sent: unknown): Promise<RuntimeSessionResult> => {
      // As the server reads it: refused when it asks for too much.
      const command = RuntimeSessionCommandSchema.parse(sent);
      if (command.type !== 'commentLookup') return { control };
      lookups += 1;
      const loaded = command.turnIds.includes(last);
      const found = comments.filter((comment) => command.drivePaths?.includes(comment.anchor.document.path) || (loaded && comment.id === answer.comment));
      return { control, commentLookup: { comments: found, replies: loaded || found.some(({ id }) => id === answer.comment) ? [answer] : [] } };
    };
    await act(async () => root.render(<CommentLayerProvider conversationId="c" document={{ staged: [], lookupRevision: 0, window: last }} rows={[...older, ...since]} request={request}>
      {pictures.map((picture) => <figure key={picture.path} data-picture={picture.path}><SmallMarks file={picture} /></figure>)}
    </CommentLayerProvider>));
    expect([...container.querySelectorAll('[data-small-marks]')].map((marks) => [marks.closest('[data-picture]')?.getAttribute('data-picture'), marks.getAttribute('data-small-marks')])).toEqual(comments.map((comment) => [comment.anchor.document.path, '1']));
    expect(container.querySelectorAll('.bg-white')).toHaveLength(1);
    // One before the pictures were there, and two parts.
    expect(lookups).toBeLessThanOrEqual(3);
  });

  it('asks at most four times a second while somebody scrolls through pictures, about each one once, and about those shown again when something new is said', async () => {
    vi.useFakeTimers();
    const control = SessionControlSchema.parse({ sessionId: 'c', role: null, roleLabel: null, roles: [], provider: null, models: [], model: null, thinking: null, fastMode: false, planMode: false, context: null, cost: 0, todos: [], queue: { steering: [], followUp: [] }, historyAnchorId: null, history: [], goal: null, pendingAsk: null });
    const asked: { at: number; paths: readonly string[]; turns: number }[] = [];
    let refuse = false;
    const request = async (command: RuntimeSessionCommand): Promise<RuntimeSessionResult> => {
      if (command.type !== 'commentLookup') return { control };
      const paths = command.drivePaths ?? [];
      asked.push({ at: Date.now(), paths, turns: command.turnIds.length });
      if (refuse) throw new Error('The network is away');
      return { control, commentLookup: { comments: paths.map((path) => ({ id: `cm-${path}`, conversationId: 'c', message: 'a:user', anchor: { document: { kind: 'drive', path, hash: 'sha256:1' }, target: { kind: 'area', block: 'drive', area: { x: 0.5, y: 0.5, w: 0, h: 0 } }, quote: 'A loaf' } })), replies: [] } };
    };
    const picture = (at: number) => `drive://workspace/shop/${at}.jpg`;
    const show = (from: number, revision = 0) => act(async () => root.render(<CommentLayerProvider conversationId="c" document={{ staged: [], lookupRevision: revision, window: last }} rows={[...older, ...since]} request={request}>
      {Array.from({ length: 20 }, (_, at) => picture(from + at)).map((path) => <figure key={path}><SmallMarks file={{ path, hash: 'sha256:1' }} /></figure>)}
    </CommentLayerProvider>));
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      // Down through 200 pictures in two seconds, five new ones every 50 ms.
      const start = Date.now();
      for (let step = 0; step <= 40; step += 1) { await show(step * 5); await wait(50); }
      await wait(250);
      expect(asked.filter(({ at }) => at - start < 1000).length).toBeLessThanOrEqual(5);
      expect(asked.length).toBeLessThanOrEqual(11);
      const paths = asked.flatMap((each) => each.paths);
      expect(new Set(paths).size).toBe(paths.length);
      expect(asked.at(-1)?.paths).toContain(picture(219));
      expect(asked.filter(({ turns }) => turns > 0)).toHaveLength(1);
      expect(container.querySelectorAll('[data-small-marks]')).toHaveLength(20);
      // Back up over what was asked: nothing to ask.
      const down = asked.length;
      await show(195);
      await wait(1000);
      expect(asked).toHaveLength(down);
      expect(container.querySelectorAll('[data-small-marks]')).toHaveLength(20);
      // Something new was said: what is shown is asked about again, and only that.
      await show(195, 1);
      await wait(250);
      expect(asked).toHaveLength(down + 1);
      expect(asked.at(-1)?.paths).toHaveLength(20);
      // A question that failed is asked with the next one, and what was known stays.
      refuse = true;
      await show(200, 1);
      await wait(250);
      refuse = false;
      expect(container.querySelectorAll('[data-small-marks]')).toHaveLength(15);
      await show(201, 1);
      await wait(250);
      expect(asked.at(-1)?.paths).toHaveLength(6);
      expect(container.querySelectorAll('[data-small-marks]')).toHaveLength(20);
    } finally { vi.useRealTimers(); }
  });
});

describe('comment icons sit in the gutter right of the column', () => {
  // A column whose right edge is at 800, a gutter 28 px wide past it, and a first line of text running to the edge.
  const gutter = { top: 100, left: 800, width: 28, height: 600 };
  const line = { top: 340, left: 24, right: 800, width: 776, height: 24 };

  it('keeps the icon clear of a full-width line, inside the gutter, level with the line', () => {
    const slot = gutterSlot(gutter, line);
    const icon = { left: gutter.left + slot.left, top: gutter.top + slot.top, size: 16 };
    expect(icon.left).toBeGreaterThanOrEqual(line.right);
    expect(icon.left + icon.size).toBeLessThanOrEqual(gutter.left + gutter.width);
    expect(icon.top + icon.size / 2).toBe(line.top + line.height / 2);
  });
});
