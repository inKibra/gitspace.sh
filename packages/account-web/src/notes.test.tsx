// @vitest-environment happy-dom
import type { TranscriptItem, TranscriptRow } from '@gitspace/blocks';
import type { WorkspaceNote } from '@gitspace/protocol/rpc-contract';
import type { RuntimeSessionResult } from '@gitspace/protocol-runtime/session-controls';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ComposerStagingProvider, StagedChips, useComposerStaging, type ComposerStaging, type ShownNote } from './chat/staging.js';
import { CommentLayerProvider, CommentMessage } from './comments/CommentLayer.js';
import { CommentMarginLayout, pileLabel } from './comments/CommentMargin.js';
import type { CommentNote } from './comments/context.js';
import { HandleContext, type HandleApi } from './handle.js';
import type * as SynchronizationModule from './SynchronizationProvider.js';
import { LiveNotesProvider, NoteBar, NotesStrip } from './notes.js';
import { StackToasts } from './sidebar/stack-toast.js';
import { workspaceStatuses } from './workspace-statuses.js';

const calls = vi.hoisted(() => ({ list: vi.fn(), add: vi.fn(), edit: vi.fn(), delete: vi.fn(), reply: vi.fn(), dismiss: vi.fn(), include: vi.fn(), takeBack: vi.fn() }));
vi.mock('./rpc-client.js', () => ({ rpcClient: { workspace: { notes: calls, handle: { ask: vi.fn() } } } }));
vi.mock('./SynchronizationProvider.js', async (original) => ({ ...await original<typeof SynchronizationModule>(), useAccountDirectorySnapshot: () => ({ value: undefined }) }));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  window.localStorage.clear();
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const NAMES: Readonly<Record<string, string>> = { 'principal-maya': 'Maya Ito', 'principal-jules': 'Jules Park', 'principal-ada': 'Ada Lin', 'principal-mina': 'mina@riverbend-bakery.example', 'principal-oven': 'Oven Bot of Riverbend Bakery' };
const handleApi = (principalId: string): HandleApi => ({
  principalId, viewerName: NAMES[principalId] ?? null, nameOf: (id) => id === principalId ? 'You' : NAMES[id] ?? 'Someone', sponsors: new Map(), mayAssign: () => true, claim: async () => [principalId], release: async () => [],
});
const idle = { primaryColor: 'blue' as const, agents: { green: 0, blue: 1, orange: 0, red: 0 }, machines: { attached: 0, online: 0, ready: 0 }, sync: { conflicts: 0, problems: 0 } };
const WINDOW = 'pi:c:turn:3072';
const note = (id: string, author: string, text: string, extra: Partial<WorkspaceNote> = {}): WorkspaceNote => ({
  noteId: id, author, via: null, text, turn: { conversationId: 'c', turnId: WINDOW }, anchor: null, createdAt: '2026-12-01T00:00:00.000Z', editedAt: null,
  state: 'open', decidedBy: null, includedText: null, decidedAt: null, replies: [], ...extra,
});
const listed = (notes: readonly WorkspaceNote[]) => ({ status: 'ok' as const, value: { notes } });
const settle = () => act(async () => { for (let turn = 0; turn < 5; turn++) await Promise.resolve(); });
const click = (target: Element | null | undefined) => act(async () => { if (target instanceof HTMLElement) target.click(); });
const button = (text: string) => [...container.querySelectorAll('button')].find((each) => each.textContent === text || each.getAttribute('aria-label') === text);
async function type(target: HTMLTextAreaElement | null, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(target, text);
    target?.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
/** The text a person sees in `element`: none of what is `hidden`, `aria-hidden`, or classed hidden, invisible or
 * screen-reader only. */
function shownText(element: Element | null): string {
  if (!element || element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true' || ['hidden', 'invisible', 'sr-only'].some((name) => element.classList.contains(name))) return '';
  return [...element.childNodes].map((child) => child instanceof Element ? shownText(child) : child.nodeType === Node.TEXT_NODE ? child.textContent ?? '' : '').join('');
}

let staging: ComposerStaging | null = null;
function Probe() {
  staging = useComposerStaging();
  return staging ? <StagedChips staging={staging} /> : null;
}

async function render(viewer: string, holders: readonly string[]) {
  workspaceStatuses.receive({ type: 'status', projectId: 'p-crumb', workspaceId: 'w-holds', status: idle, holders: [...holders] });
  await act(() => root.render(<HandleContext.Provider value={handleApi(viewer)}><StackToasts>
    <LiveNotesProvider projectId="p-crumb" workspaceId="w-holds" archived={false} windowStart={WINDOW}>
      <ComposerStagingProvider><NotesStrip workspaceId="w-holds" /><Probe />{holders.includes(viewer) ? null : <NoteBar workspaceId="w-holds" workspaceName="Slot holds" />}</ComposerStagingProvider>
    </LiveNotesProvider>
  </StackToasts></HandleContext.Provider>));
  await settle();
}

it('shows a holder the current turn\'s notes collapsed, and Include stages a chip whose edit is what the message carries', async () => {
  const older = note('note-old', 'principal-ada', 'From an older turn', { turn: { conversationId: 'c', turnId: 'pi:c:turn:1024' } });
  calls.list.mockResolvedValue(listed([note('note-1', 'principal-jules', 'Use the slot holds table'), note('note-2', 'principal-ada', 'Add a test'), older]));
  await render('principal-maya', ['principal-maya']);
  expect(container.querySelector('[data-notes-summary]')?.textContent).toBe('2 notes · Jules and Ada');
  expect(container.querySelector('[data-notes-cards]')).toBeNull();
  expect(container.querySelector('[data-note-bar]')).toBeNull();
  await click(container.querySelector('[data-notes-strip] button[aria-expanded]'));
  expect([...container.querySelectorAll('[data-note]')].map((card) => card.getAttribute('data-note'))).toEqual(['note-1', 'note-2']);
  calls.include.mockResolvedValueOnce({ status: 'ok', value: { note: note('note-1', 'principal-jules', 'Use the slot holds table', { state: 'included', decidedBy: 'principal-maya' }), writer: 'Jules Park' } });
  calls.list.mockResolvedValue(listed([note('note-1', 'principal-jules', 'Use the slot holds table', { state: 'included', decidedBy: 'principal-maya' }), note('note-2', 'principal-ada', 'Add a test'), older]));
  await click([...(container.querySelector('[data-note="note-1"]')?.querySelectorAll('button') ?? [])].find((each) => each.textContent === 'Include in my message'));
  await settle();
  expect(calls.include).toHaveBeenCalledWith({ workspaceId: 'w-holds', noteId: 'note-1' });
  expect(container.querySelector('[data-note="note-1"]')?.textContent).toContain('In your next message');
  const chip = button('Edit note Jules Park: Use the slot holds table');
  expect(chip).toBeDefined();
  await click(chip);
  await type(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="What the agent reads for this note"]'), 'Use slot_holds, not bookings');
  expect(staging?.message('Go ahead')).toBe('Go ahead\n\nNote from Jules Park:\nUse slot_holds, not bookings');
  // The send has the workspace keep the edit still waiting before the message goes.
  const edited = note('note-1', 'principal-jules', 'Use the slot holds table', { state: 'included', decidedBy: 'principal-maya', includedText: 'Use slot_holds, not bookings' });
  calls.include.mockResolvedValueOnce({ status: 'ok', value: { note: edited, writer: 'Jules Park' } });
  const sent: ShownNote[][] = [];
  await act(async () => { if (staging) await staging.deliver('Go ahead', staging.carries(), async (_message, _decisions, _comments, _answers, notes) => { sent.push([...notes]); }); });
  expect(calls.include).toHaveBeenLastCalledWith({ workspaceId: 'w-holds', noteId: 'note-1', text: 'Use slot_holds, not bookings' });
  expect(sent).toEqual([[{ noteId: 'note-1', text: 'Use slot_holds, not bookings', writer: 'Jules Park', anchor: null }]]);
});

it('gives someone without the handle the note bar, and shows a reply under their note', async () => {
  calls.list.mockResolvedValue(listed([note('note-1', 'principal-jules', 'Use the slot holds table')]));
  await render('principal-jules', ['principal-maya']);
  const bar = container.querySelector('[data-note-bar]');
  expect(bar?.textContent).toContain('Maya Ito holds this workspace');
  expect(bar?.textContent).toContain('Ask for handle');
  expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="New note"]')?.placeholder).toBe('Leave a note for Maya…');
  expect(container.querySelector('[data-notes-summary]')?.textContent).toBe('Notes · 1 · 1 yours');
  calls.add.mockResolvedValueOnce({ status: 'ok', value: note('note-2', 'principal-jules', 'Check expiry') });
  await type(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="New note"]'), 'Check expiry');
  await click(button('Add note'));
  expect(calls.add).toHaveBeenCalledWith({ workspaceId: 'w-holds', text: 'Check expiry' });
  // Maya replies; the strip says so and the writer sees the reply under their note.
  calls.list.mockResolvedValue(listed([note('note-1', 'principal-jules', 'Use the slot holds table', { replies: [{ replyId: 'r1', author: 'principal-maya', via: null, text: 'Will do', createdAt: '2026-12-01T00:01:00.000Z' }] })]));
  await act(async () => { await calls.list.mock.results.at(-1)?.value; });
  await type(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="New note"]'), 'x');
  calls.add.mockResolvedValueOnce({ status: 'ok', value: note('note-3', 'principal-jules', 'x') });
  await click(button('Add note'));
  await settle();
  expect(container.querySelector('[data-notes-strip]')?.textContent).toContain('New reply');
  await click(container.querySelector('[data-notes-strip] button[aria-expanded]'));
  expect(shownText(container.querySelector('[data-note="note-1"] [data-note-reply="r1"]'))).toBe('Maya Ito · Will do');
  expect(button('Include in my message')).toBeUndefined();
  expect(button('Edit your note')).toBeDefined();
});

it('keeps a holder\'s edit of an included note in the workspace, so its chip comes back edited after a reload', async () => {
  const included = { state: 'included' as const, decidedBy: 'principal-maya' };
  calls.list.mockResolvedValue(listed([note('note-1', 'principal-jules', 'Use the slot holds table', included)]));
  calls.include.mockResolvedValue({ status: 'ok', value: { note: note('note-1', 'principal-jules', 'Use the slot holds table', { ...included, includedText: 'Use slot_holds' }), writer: 'Jules Park' } });
  await render('principal-maya', ['principal-maya']);
  await click(button('Edit note Jules Park: Use the slot holds table'));
  await type(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="What the agent reads for this note"]'), 'Use slot_holds');
  expect(calls.include).not.toHaveBeenCalled();
  await act(() => { const { promise, resolve } = Promise.withResolvers<void>(); setTimeout(resolve, 600); return promise; });
  expect(calls.include).toHaveBeenCalledWith({ workspaceId: 'w-holds', noteId: 'note-1', text: 'Use slot_holds' });
  // A reload reads the note again, with the edit the workspace kept.
  await act(() => root.unmount());
  root = createRoot(container);
  calls.list.mockResolvedValue(listed([note('note-1', 'principal-jules', 'Use the slot holds table', { ...included, includedText: 'Use slot_holds' })]));
  await render('principal-maya', ['principal-maya']);
  expect(button('Edit note Jules Park: Use slot_holds')).toBeDefined();
  expect(staging?.message('Go ahead')).toBe('Go ahead\n\nNote from Jules Park:\nUse slot_holds');
});

function row(turnId: string, item: TranscriptItem, ordinal: number): TranscriptRow {
  return { id: item.id, ordinal, turnId, turnStatus: 'done', item, truncated: false, contentBytes: 0 };
}
// An earlier turn, and the turn of the person's last message, where the comment window starts.
const EARLIER = 'pi:c:turn:1024';
const ROWS = [
  row(EARLIER, { id: 'a:user', type: 'message', role: 'user', text: 'Which cache?' }, 1024),
  row(EARLIER, { id: 'a:answer', type: 'message', role: 'assistant', text: 'Use KV.' }, 2048),
  row(WINDOW, { id: 'b:user', type: 'message', role: 'user', text: 'Why?' }, 3072),
  row(WINDOW, { id: 'b:answer', type: 'message', role: 'assistant', text: 'Reads stay at the edge.' }, 4096),
];
const refuse = async (): Promise<RuntimeSessionResult> => { throw new Error('Unexpected request'); };

/** The chat's two agent messages in the comment layer and its margin, as `viewer` with `holders` holding the handle. */
async function renderChat(viewer: string, holders: readonly string[]) {
  workspaceStatuses.receive({ type: 'status', projectId: 'p-crumb', workspaceId: 'w-holds', status: idle, holders: [...holders] });
  await act(() => root.render(<HandleContext.Provider value={handleApi(viewer)}><StackToasts>
    <LiveNotesProvider projectId="p-crumb" workspaceId="w-holds" archived={false} windowStart={WINDOW}>
      <CommentLayerProvider conversationId="c" document={{ staged: [], lookupRevision: 0, window: WINDOW }} rows={ROWS} request={refuse}>
        <CommentMarginLayout columnMax={720}>
          {['a:answer', 'b:answer'].map((id) => <CommentMessage key={id} row={id}><p>{id === 'a:answer' ? 'Use KV.' : 'Reads stay at the edge.'}</p></CommentMessage>)}
        </CommentMarginLayout>
      </CommentLayerProvider>
    </LiveNotesProvider>
  </StackToasts></HandleContext.Provider>));
  await settle();
}

/** A window wide enough for the margin column, with the earlier answer at 40 px and the current one at 400 px. */
function wideMargin(width = 2000): void {
  vi.stubGlobal('ResizeObserver', class implements ResizeObserver {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(): void { this.callback([], this); }
    unobserve(): void {}
    disconnect(): void {}
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
  const TOPS: Readonly<Record<string, number>> = { 'a:answer': 40, 'b:answer': 400 };
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return new DOMRect(0, TOPS[this.getAttribute('data-comment-target') ?? ''] ?? 0, 100, 20);
  });
}

it('keeps the text in the middle of the page, and moves it only by what a margin with comments in it lacks', async () => {
  // 1,100 px: 190 free on each side of the 720 px column, 82 less than the margin needs.
  wideMargin(1100);
  calls.list.mockResolvedValue(listed([]));
  await renderChat('principal-maya', ['principal-maya']);
  const row = () => container.querySelector<HTMLElement>('[data-comment-row]');
  expect([row()?.style.maxWidth, row()?.style.left, container.querySelector('[data-comment-margin]')]).toEqual(['720px', '', null]);
  await act(() => root.unmount());
  root = createRoot(container);
  calls.list.mockResolvedValue(listed([note('note-old', 'principal-ada', 'Was KV right?', { turn: { conversationId: 'c', turnId: EARLIER } })]));
  await renderChat('principal-maya', ['principal-maya']);
  expect([row()?.style.maxWidth, row()?.style.left]).toEqual(['720px', '-82px']);
});

it('shows a note on an older turn as a margin pill beside that turn\'s answer, and a current one only in the strip', async () => {
  wideMargin();
  calls.list.mockResolvedValue(listed([
    note('note-old', 'principal-ada', 'Was KV right?', { turn: { conversationId: 'c', turnId: EARLIER } }),
    note('note-now', 'principal-jules', 'Check the edge reads'),
  ]));
  await renderChat('principal-maya', ['principal-maya']);
  const pills = [...container.querySelectorAll('[data-comment-margin="wide"] [data-comment-pill]')];
  expect(pills.map((pill) => [pill.getAttribute('data-comment-pill'), pill.getAttribute('data-comment-id')])).toEqual([['note', 'note-old']]);
  expect(pills[0]?.getAttribute('aria-label')).toBe('Note from Ada Lin: Was KV right? · note');
  expect(pills[0]?.parentElement?.style.top).toBe('40px');
});

it('labels a margin pile of notes as notes', async () => {
  wideMargin();
  const earlier = { turn: { conversationId: 'c', turnId: EARLIER } };
  calls.list.mockResolvedValue(listed([note('note-1', 'principal-ada', 'Was KV right?', earlier), note('note-2', 'principal-jules', 'Or D1?', earlier), note('note-3', 'principal-ada', 'Check the limits', earlier)]));
  await renderChat('principal-maya', ['principal-maya']);
  const pile = container.querySelector('[data-comment-margin="wide"] [data-comment-stack]');
  expect(pile?.getAttribute('aria-label')).toBe('3 notes: show them');
  expect(pile?.textContent).toContain('3 notes');
  expect(pile?.textContent).not.toContain('comments');
});

it('names a pile by what it holds: comments, notes, or both', () => {
  const anchor = { document: { kind: 'turn', conversationId: 'c', turnId: WINDOW }, target: { kind: 'text', within: 'message:b', exact: 'edge', prefix: '', suffix: '' }, quote: 'edge' } satisfies CommentNote['anchor'];
  const pile = (...states: CommentNote['state'][]): CommentNote[] => states.map((state, index) => ({ id: `n-${index}`, anchor, note: null, state, replies: [] }));
  expect(pileLabel(pile('note', 'note', 'note'))).toBe('3 notes');
  expect(pileLabel(pile('staged', 'sent'))).toBe('2 comments');
  expect(pileLabel(pile('staged', 'note', 'note'))).toBe('1 comment · 2 notes');
  expect(pileLabel(pile('sent', 'note'))).toBe('1 comment · 1 note');
});

// happy-dom lays nothing out, so this checks what the card holds; that the name keeps its width beside a long state
// line is shown by a screenshot.
it('keeps a long writer name in a dismissed note\'s card, beside the state line, and asks for a reply by their email\'s name', async () => {
  calls.list.mockResolvedValue(listed([note('note-1', 'principal-mina', 'Proof the rye overnight', { state: 'dismissed', decidedBy: 'principal-oven' })]));
  await render('principal-maya', ['principal-maya']);
  await click(container.querySelector('[data-notes-strip] button[aria-expanded]'));
  const card = container.querySelector('[data-note="note-1"]');
  expect(card?.querySelector('[data-note-writer]')?.textContent).toBe('mina@riverbend-bakery.example');
  expect(card?.querySelector('[data-note-writer]')?.getAttribute('title')).toBe('mina@riverbend-bakery.example');
  expect(card?.querySelector('[data-note-state-line]')?.textContent).toBe('Dismissed by Oven Bot of Riverbend Bakery');
  expect(card?.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to mina"]')?.placeholder).toBe('Reply to mina…');
});

/** Selects the whole text of a message and lets the comment layer see it. */
async function select(rowId: string) {
  const text = container.querySelector(`[data-comment-target="${rowId}"] p`);
  const range = document.createRange();
  if (text) range.selectNodeContents(text);
  await act(async () => {
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
}

it('gives a holder Comment on a selection and someone without the handle + Note, which leaves a note anchored on it', async () => {
  calls.list.mockResolvedValue(listed([]));
  await renderChat('principal-maya', ['principal-maya']);
  await select('b:answer');
  expect(container.querySelector('[aria-label="Comment on the selection"]')?.textContent).toBe('Comment');
  expect(container.querySelector('[aria-label="Note on the selection"]')).toBeNull();
  await act(() => root.unmount());
  root = createRoot(container);
  await renderChat('principal-jules', ['principal-maya']);
  await select('b:answer');
  expect(container.querySelector('[aria-label="Comment on the selection"]')).toBeNull();
  const plus = container.querySelector('[aria-label="Note on the selection"]');
  expect(plus?.textContent).toBe('+ Note');
  await click(plus);
  await type(document.querySelector<HTMLTextAreaElement>('[data-comment-editor] textarea[aria-label="Your note"]'), 'Which edge?');
  calls.add.mockResolvedValueOnce({ status: 'ok', value: note('note-1', 'principal-jules', 'Which edge?') });
  await click([...document.querySelectorAll('[data-comment-editor] button')].find((each) => each.textContent === 'Add note'));
  expect(calls.add).toHaveBeenCalledWith({
    workspaceId: 'w-holds', text: 'Which edge?',
    anchor: { document: { kind: 'turn', conversationId: 'c', turnId: WINDOW }, target: expect.objectContaining({ kind: 'text' }), quote: 'Reads stay at the edge.' },
  });
});
