// @vitest-environment happy-dom
// Comments on lines of a repository file, on the file itself and on its changes, as a person makes and finds them.
import type { RepositoryDiffView, RepositoryFileView, RepositoryMode, ReviewThreadView } from '@gitspace/protocol';
import { keepLines, type CommentTarget } from '@gitspace/protocol-runtime/comments';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CommentLayer, type CommentLayerValue, type CommentNote } from '../comments/context.js';
import { Toasts } from '../toasts.js';
import { RepositoryPane } from './DocumentPane.js';

const PATH = 'src/oven.ts';
const HEAD = 'b'.repeat(40), BASE = 'a'.repeat(40), EARLIER = 'e'.repeat(40);
const BLOB = { base: '1'.repeat(40), head: '2'.repeat(40) };
const WAS = 'const oven = 230;\nconst fan = true;\nbake(rye);\nrest(rye);\n';
const NOW = '// Winter\nconst oven = 230;\nbake(rye);\nrest(rye);\n';
const PATCH = `diff --git a/${PATH} b/${PATH}\n--- a/${PATH}\n+++ b/${PATH}\n@@ -1,4 +1,4 @@\n+// Winter\n const oven = 230;\n-const fan = true;\n bake(rye);\n rest(rye);\n`;

let root: Root;
let container: HTMLDivElement;
const stage = vi.fn<CommentLayerValue['stage']>(async () => undefined);
const onShowVersion = vi.fn();
let modes: RepositoryMode[];

const file = (content = NOW, path = PATH): RepositoryFileView => ({ spaceId: 'winter-menu', generation: 1, mode: 'current', path, kind: 'file', content, encoding: 'utf-8', binary: false, blobId: BLOB.head, commitId: HEAD, headCommit: HEAD, status: 'modified' });
const diff: RepositoryDiffView = {
  spaceId: 'winter-menu', generation: 1, mode: 'base', path: PATH, patch: PATCH, baseCommit: BASE, headCommit: HEAD,
  files: [{ path: PATH, oldPath: null, oldBlobId: BLOB.base, newBlobId: BLOB.head, status: 'modified', additions: 1, deletions: 1, binary: false, repoId: 'origin', baseCommit: BASE, headCommit: HEAD }],
};
const said = (id: string, note: string, target: Omit<Extract<CommentTarget, { kind: 'lines' }>, 'kind' | 'exhibit'>, commit = EARLIER): CommentNote =>
  ({ id, anchor: { document: { kind: 'repo', path: PATH, commit }, target: { kind: 'lines', exhibit: 'repo', ...target }, quote: target.text?.lines ?? '' }, note, state: 'sent', replies: [] });

function Pane({ start, view, threads }: { start: RepositoryMode; view: RepositoryFileView; threads: readonly ReviewThreadView[] }) {
  const [mode, setMode] = useState(start);
  const [source, setSource] = useState<boolean>();
  return <RepositoryPane frame={{ projectId: 'riverbend', spaceId: 'winter-menu', run: null, room: null, width: 'computer', onWidth: () => undefined, source, onSource: setSource }}
    path={view.path} mode={mode} onMode={(next) => { modes.push(next); setMode(next); }} file={mode === 'current' ? view : null} diff={mode === 'current' ? null : diff}
    failed={null} marking={{ focus: null, onShowVersion }} threads={threads}
    onRequest={async (uri) => ({ url: uri, source: uri.endsWith(`@${BASE}`) ? WAS : NOW, mediaType: null, previewUrl: '' })} />;
}
async function show(notes: readonly CommentNote[], mode: RepositoryMode = 'current', view = file(), threads: readonly ReviewThreadView[] = []): Promise<void> {
  const layer: CommentLayerValue = { conversationId: 'main', mode: 'comment', free: false, notes, open: new Set(), turnOf: () => undefined, author: 'Maya', stage, edit: async () => undefined, remove: async () => undefined, showFile: () => () => undefined };
  await act(async () => root.render(<Toasts><CommentLayer.Provider value={layer}><Pane start={mode} view={view} threads={threads} /></CommentLayer.Provider></Toasts>));
  await act(async () => vi.dynamicImportSettled());
}
const button = (name: string) => [...container.querySelectorAll('button')].find((each) => (each.getAttribute('aria-label') ?? each.textContent) === name);
async function press(name: string): Promise<void> {
  expect(button(name), name).toBeDefined();
  await act(async () => button(name)?.click());
}
/** The lines drawn, whose colours load first; a removed line has the type `change-deletion`. */
async function line(text: string): Promise<Element> {
  const find = () => [...container.querySelector('diffs-container')?.shadowRoot?.querySelectorAll('[data-line]') ?? []].find((each) => each.textContent?.trim() === text);
  await vi.waitFor(() => expect(find()).toBeDefined(), { timeout: 15_000 });
  const found = find();
  if (!found) throw new Error(`No line ${text}`);
  return found;
}
async function click(text: string): Promise<void> {
  const inside = await line(text);
  for (const type of ['pointerdown', 'pointerup']) await act(async () => {
    const event = new PointerEvent(type, { bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1 });
    const outside = event.composedPath.bind(event);
    // React hears an event from inside the shadow root at its host, with the way it came.
    event.composedPath = () => [inside, ...outside()];
    container.querySelector('diffs-container')?.dispatchEvent(event);
  });
}
async function write(text: string): Promise<void> {
  const box = container.querySelector<HTMLTextAreaElement>('[data-comment-editor] textarea');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, text);
    box?.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => box?.closest('[data-comment-editor]')?.querySelector<HTMLButtonElement>('button')?.click());
}
const under = () => [...container.querySelectorAll('[data-mark]')].map((mark) => [mark.getAttribute('aria-label'), mark.closest('[slot]')?.getAttribute('slot')]);
const section = (title: string) => container.querySelector(`section[aria-label="${title}"]`);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  Element.prototype.scrollIntoView = () => undefined;
  stage.mockClear();
  onShowVersion.mockClear();
  modes = [];
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it('puts a comment on a line of the file, with what the line and those beside it read', async () => {
  await show([]);
  await press('Comment');
  await click('bake(rye);');
  await write('And spelt?');
  expect(stage).toHaveBeenCalledWith({ row: 'repo', document: { kind: 'repo', path: PATH, commit: HEAD } },
    { kind: 'lines', exhibit: 'repo', side: 'head', start: 3, end: 3, blobId: BLOB.head, text: { above: 'const oven = 230;', lines: 'bake(rye);', below: 'rest(rye);', beside: { above: ['const oven = 230;', '// Winter'], below: ['rest(rye);', ''], once: [-1, -2, 0, 1] } } }, 'bake(rye);', 'And spelt?');
}, 20_000);

it('puts a comment on a removed line of the changes, on the file as it was', async () => {
  await show([], 'base');
  await press('Comment');
  await click('const fan = true;');
  await write('Why without the fan?');
  expect(stage).toHaveBeenCalledWith({ row: 'repo', document: { kind: 'repo', path: PATH, commit: HEAD } },
    { kind: 'lines', exhibit: 'repo', side: 'base', start: 2, end: 2, blobId: BLOB.base, text: { above: 'const oven = 230;', lines: 'const fan = true;', below: 'bake(rye);', beside: { above: ['const oven = 230;'], below: ['bake(rye);', 'rest(rye);'], once: [-1, 0, 1, 2] } } }, 'const fan = true;', 'Why without the fan?');
}, 20_000);

it('moves a comment with its lines, and says of the others where they are', async () => {
  const other = { blobId: '9'.repeat(40) };
  await show([
    // Two lines further up when it was written.
    said('cm-000000000001', 'Longer', { ...other, side: 'head', start: 2, end: 2, text: { above: 'bake(rye);', lines: 'rest(rye);', below: '' } }),
    said('cm-000000000002', 'Too hot', { ...other, side: 'head', start: 1, end: 1, text: { above: null, lines: 'const oven = 250;', below: 'bake(rye);' } }),
    said('cm-000000000003', 'Why gone?', { side: 'base', start: 2, end: 2, blobId: BLOB.base, text: keepLines(WAS, 2, 2) }),
  ]);
  await line('rest(rye);');
  expect(under()).toEqual([['Maya: Longer', 'annotation-additions-4']]);
  expect(section('On an earlier version')?.textContent).toContain('Too hot');
  await press('Show that version');
  expect(onShowVersion).toHaveBeenCalledWith(EARLIER);
  expect(section('On lines before the change')?.textContent).toContain('Why gone?');
  await press('Show the changes');
  expect(modes).toEqual(['base']);
  await line('const fan = true;');
  expect(under()).toEqual([['Maya: Longer', 'annotation-additions-4'], ['Maya: Why gone?', 'annotation-deletions-2']]);
}, 20_000);

it('keeps a comment on what is left of its lines and says so, and never on another line that reads the same', async () => {
  const before = 'const oven = 230;\nbake(rye);\ncool(rye);\nrest(rye);\n';
  const other = { blobId: '9'.repeat(40), side: 'head' } as const;
  await show([
    said('cm-000000000001', 'All three?', { ...other, start: 2, end: 4, text: keepLines(before, 2, 4) }),
    // Written while nothing was committed: the one it was on is gone, and one further up reads the same.
    said('cm-000000000002', 'Again?', { ...other, start: 9, end: 9, text: { above: 'wait(20);', lines: 'bake(rye);', below: '}' } }, HEAD),
  ]);
  await line('rest(rye);');
  expect(under()).toEqual([['Maya: All three?', 'annotation-additions-4']]);
  expect(container.querySelector('[data-comment-id="cm-000000000001"]')?.textContent).toContain('Part of it changed');
  expect(section('On an earlier version')?.textContent).toContain('Again?');
}, 20_000);

it('shows one from before comments on its lines while the file is the one it was written on, and else apart', async () => {
  const old = (id: string, startLine: number, blobId: string, body: string, resolved = false): ReviewThreadView => ({
    projectId: 'riverbend', spaceId: 'winter-menu', id, revision: 1, anchorState: 'stale', staleReason: null, decision: 'pending', resolved, createdAt: '2025-11-03T09:00:00.000Z', updatedAt: '2025-11-03T09:00:00.000Z',
    anchor: { kind: 'line', path: PATH, generation: 1, baseCommit: BASE, headCommit: EARLIER, blobId, side: 'head', startLine, endLine: startLine }, messages: [{ id, authorId: 'conversation:main', body, createdAt: '2025-11-03T09:00:00.000Z' }],
  });
  await show([], 'current', file(), [old('same', 4, BLOB.head, 'How long?'), old('changed', 1, '9'.repeat(40), 'Too hot'), old('settled', 2, BLOB.head, 'Done', true)]);
  await line('rest(rye);');
  expect(under()).toEqual([['Agent: How long?', 'annotation-additions-4']]);
  expect(section('On an earlier version')?.textContent).toContain('Too hot');
  expect(container.textContent).not.toContain('Done');
  expect(container.querySelector('[data-comment-id="same"] time')?.textContent).toMatch(/^Older · /u);
  expect(button('Remove comment')).toBeUndefined();
}, 20_000);

it('shows the comments on lines beside a file that is drawn, and opens its source at the one looked at', async () => {
  const text = '# Oven\n\nBake the rye.\n';
  const note: CommentNote = { ...said('cm-000000000001', 'How long?', { side: 'head', start: 3, end: 3, blobId: BLOB.head }), anchor: { document: { kind: 'repo', path: 'README.md', commit: HEAD }, target: { kind: 'lines', exhibit: 'repo', side: 'head', start: 3, end: 3, blobId: BLOB.head }, quote: 'Bake the rye.' } };
  await show([note], 'current', file(text, 'README.md'));
  expect(button('Source')?.getAttribute('aria-pressed')).toBe('false');
  expect(button('Comment')).toBeUndefined();
  await act(async () => container.querySelector<HTMLElement>('[data-comment-card]')?.click());
  expect(button('Source')?.getAttribute('aria-pressed')).toBe('true');
  await line('Bake the rye.');
  expect(under()).toEqual([['Maya: How long?', 'annotation-additions-3']]);
}, 20_000);
