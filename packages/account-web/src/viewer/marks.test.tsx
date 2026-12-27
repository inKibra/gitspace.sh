// @vitest-environment happy-dom
// Comments on places of a picture or page, as a person makes and finds them in the viewer.
import type { CommentAnchor, CommentTarget } from '@gitspace/protocol-runtime/comments';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CommentLayer, type CommentLayerValue, type CommentNote } from '../comments/context.js';
import { Writing, WrittenWords } from '../written-words.js';
import { FileView, type ViewedFile } from './FileView.js';
import { MarkControls, Marked, MarkOverlay, useMarks, type Marking } from './marks.js';
import { markable } from './page-marks.js';
import type { PageWidth } from './ViewerFrame.js';

const PATH = 'drive://workspace/pictures/poster.jpg';
const HASH = `sha256:${'2'.repeat(64)}`;
const EARLIER = `sha256:${'1'.repeat(64)}`;
const anchorAt = (hash: string, area: Extract<CommentTarget, { kind: 'area' }>['area']): CommentAnchor => ({ document: { kind: 'drive', path: PATH, hash }, target: { kind: 'area', block: 'drive', area }, quote: 'poster.jpg' });
const said = (id: string, hash: string, note: string, more: Partial<CommentNote> = {}): CommentNote => ({ id, anchor: anchorAt(hash, { x: 0.5, y: 0.5, w: 0, h: 0 }), note, state: 'sent', replies: [], ...more });

let root: Root;
let container: HTMLDivElement;
let written: WrittenWords;
const stage = vi.fn<CommentLayerValue['stage']>(async () => undefined);
const onShowVersion = vi.fn();

function Viewed({ file, marking }: { file: ViewedFile; marking: Partial<Marking> }) {
  const [width, setWidth] = useState<PageWidth>('computer');
  const marks = useMarks({ file: { path: PATH, hash: HASH }, focus: null, saveCutout: null, onShowVersion, ...marking });
  return <>{marks ? <MarkControls marks={marks} /> : null}<FileView file={file} source={false} width={width} marks={marks} onWidth={setWidth} /></>;
}
const SOURCE: Partial<Record<ViewedFile['kind'], string>> = { page: '<!doctype html><h1>Winter loaves</h1>', table: 'Loaf,Price\nRye,10.50\nHoney wheat,9\nSpelt,100', text: 'const a = 1;\nconst b = 2;\nconst c = 3;', json: '{"a/b":1,"ovens":[{"door":{"state":"fine"}},{"door":{"state":"sticks"}}]}' };
async function show(notes: readonly CommentNote[], kind: ViewedFile['kind'] = 'picture', marking: Partial<Marking> = {}, mode: CommentLayerValue['mode'] = 'comment'): Promise<void> {
  const layer: CommentLayerValue = { conversationId: 'main', mode, free: false, notes, open: new Set(), turnOf: () => undefined, author: 'Maya', stage, edit: async () => undefined, remove: async () => undefined, showDrive: () => () => undefined };
  const file: ViewedFile = { name: 'poster.jpg', uri: PATH, kind, comments: null, content: { url: PATH, source: SOURCE[kind] ?? null, mediaType: null, previewUrl: 'https://files.example/poster.jpg' } };
  await act(async () => root.render(<Writing.Provider value={written}><CommentLayer.Provider value={layer}><Viewed file={file} marking={marking} /></CommentLayer.Provider></Writing.Provider>));
}
const button = (name: string): HTMLButtonElement | undefined => [...document.querySelectorAll('button')].find((each) => (each.getAttribute('aria-label') ?? each.textContent) === name);
async function press(name: string): Promise<void> {
  expect(button(name), name).toBeDefined();
  await act(async () => button(name)?.click());
}
/** Presses the picture, 200 by 100 pixels, at one point and lets go at another. */
async function drag(from: [number, number], to: [number, number] = from): Promise<void> {
  const overlay = container.querySelector<HTMLElement>('[data-mark-overlay]');
  if (!overlay) throw new Error('Nothing takes marks');
  overlay.getBoundingClientRect = () => new DOMRect(0, 0, 200, 100);
  overlay.setPointerCapture = () => undefined;
  const at = (type: string, [clientX, clientY]: [number, number]) => act(async () => { overlay.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX, clientY })); });
  await at('pointerdown', from);
  await at('pointermove', to);
  await at('pointerup', to);
}
async function write(text: string): Promise<void> {
  const box = document.querySelector<HTMLTextAreaElement>('[data-comment-editor] textarea');
  if (!box) throw new Error('No box to write in');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => box.closest('[data-comment-editor]')?.querySelector<HTMLButtonElement>('button')?.click());
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  Element.prototype.scrollIntoView = () => undefined;
  stage.mockClear();
  onShowVersion.mockClear();
  written = new WrittenWords();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it('puts a comment on the point clicked, with its words written beside the picture', async () => {
  await show([]);
  await press('Comment');
  expect(container.querySelector('aside')?.textContent).toContain('Click a place, or drag over an area.');
  await drag([60, 20]);
  expect(container.querySelector('aside [data-comment-editor]')).not.toBeNull();
  await write('Make this shorter');
  expect(stage).toHaveBeenCalledWith({ row: 'drive', document: { kind: 'drive', path: PATH, hash: HASH } }, { kind: 'area', block: 'drive', area: { x: 0.3, y: 0.2, w: 0, h: 0 } }, 'poster.jpg', 'Make this shorter');
  // One comment, then the picture pans again.
  expect(container.querySelector('[data-mark-overlay="placing"]')).toBeNull();
});

it('puts a comment on the area dragged over in any direction, on the whole of it, and leaves with Escape', async () => {
  await show([]);
  await press('Comment');
  await drag([100, 60], [20, 10]);
  await write('Too much here');
  expect(stage.mock.calls[0]?.[1]).toEqual({ kind: 'area', block: 'drive', area: { x: 0.1, y: 0.1, w: 0.4, h: 0.5 } });
  await press('Comment');
  await press('The whole picture');
  await write('Warmer colours');
  expect(stage.mock.calls[1]?.slice(1, 3)).toEqual([{ kind: 'area', block: 'drive', area: { x: 0, y: 0, w: 1, h: 1 } }, 'The whole picture']);
  await press('Comment');
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })); });
  expect(container.querySelector('aside')).toBeNull();
});

it('keeps the words being written when the file gets a new version, and puts them on the version they are about', async () => {
  await show([], 'picture', { file: { path: PATH, hash: EARLIER } });
  await press('Comment');
  await drag([60, 20]);
  const box = () => container.querySelector<HTMLTextAreaElement>('[data-comment-editor] textarea');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box(), 'Make this');
    box()?.dispatchEvent(new Event('input', { bubbles: true }));
  });
  // The file is read again: for that moment nothing of it is drawn.
  await show([], 'picture', { file: null });
  expect(box()).toBeNull();
  await show([], 'picture', { file: { path: PATH, hash: HASH } });
  expect(box()?.value).toBe('Make this');
  expect(container.querySelector('[data-comment-editor]')?.textContent).toContain('an earlier version of this picture');
  await write('Make this shorter');
  expect(stage).toHaveBeenCalledWith({ row: 'drive', document: { kind: 'drive', path: PATH, hash: EARLIER } }, expect.anything(), 'poster.jpg', 'Make this shorter');
});

it('leaves the words above the message box when the file is left, and forgets them with Escape', async () => {
  const type = async (): Promise<void> => {
    await show([]);
    await press('Comment');
    await drag([60, 20]);
    const box = container.querySelector<HTMLTextAreaElement>('[data-comment-editor] textarea');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, 'Make this');
      box?.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  await type();
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })); });
  await act(async () => root.render(null));
  expect(written.unfinished()).toEqual([]);
  await type();
  expect(written.unfinished()).toEqual([]);
  await act(async () => root.render(null));
  expect(written.unfinished().map(({ comment }) => comment)).toEqual([{ document: { kind: 'drive', path: PATH, hash: HASH }, target: { kind: 'area', block: 'drive', area: { x: 0.3, y: 0.2, w: 0, h: 0 } }, quote: 'poster.jpg', words: 'Make this' }]);
});

it('shows what is said at its place, answered with the answer, and what was said on another version beside it', async () => {
  await show([
    said('cm-000000000001', HASH, 'The date is hard to read', { by: 'Ines', replies: [{ row: 'r1', text: 'The date is larger now.' }] }),
    said('cm-000000000002', EARLIER, 'No green in winter'),
  ]);
  expect([...container.querySelectorAll('[data-mark]')].map((mark) => [mark.textContent, mark.getAttribute('aria-label')])).toEqual([['I', 'Ines: The date is hard to read · answered']]);
  const aside = container.querySelector('aside');
  expect(aside?.textContent).toContain('The date is larger now.');
  expect(aside?.querySelector('[aria-label="On another version"]')?.textContent).toContain('No green in winter');
  await press('Show that version');
  expect(onShowVersion).toHaveBeenCalledWith(EARLIER);
  await press('2 comments');
  expect(container.querySelector('aside')).toBeNull();
  expect(container.querySelector('[data-mark]')).toBeNull();
});

it('looks at the comment a link opened the file for', async () => {
  const wanted = said('cm-000000000002', HASH, 'And this');
  const other = { ...said('cm-000000000001', HASH, 'This'), anchor: anchorAt(HASH, { x: 0.1, y: 0.1, w: 0, h: 0 }) };
  await show([other, wanted], 'picture', { focus: { anchor: wanted.anchor, serial: 1 } });
  expect(container.querySelector('[data-mark][aria-current="true"]')?.getAttribute('data-mark')).toBe(wanted.id);
});

it('keeps what waits in a holder\'s message from others', async () => {
  const waiting = said('cm-000000000001', HASH, 'Not said yet', { state: 'staged' });
  await show([waiting], 'picture', {}, 'note');
  expect(container.textContent).not.toContain('Not said yet');
  await show([waiting]);
  expect(container.textContent).toContain('Not said yet');
});

it('takes comments on a page once the page says how large it is, with the width it is laid out at and the words under them', async () => {
  await show([], 'page');
  expect(button('Comment')).toBeUndefined();
  const page = container.querySelector('iframe')?.contentWindow;
  if (!page) throw new Error('No page');
  const asked = vi.spyOn(page, 'postMessage').mockImplementation((message: { kind: string; id: number }) => {
    if (message.kind === 'words') window.dispatchEvent(new MessageEvent('message', { source: page, data: { gitspaceMarks: 1, kind: 'words', id: message.id, words: 'Winter loaves' } }));
  });
  await act(async () => { window.dispatchEvent(new MessageEvent('message', { source: page, data: { gitspaceMarks: 1, kind: 'view', x: 0, y: 500, width: 1280, height: 4000 } })); });
  await press('Comment');
  await drag([100, 25]);
  expect(asked).toHaveBeenCalledWith(expect.objectContaining({ kind: 'words', x: 640, y: 1000 }), '*');
  await write('Shorter');
  expect(stage.mock.calls[0]?.slice(1, 3)).toEqual([{ kind: 'area', block: 'drive', area: { x: 0.5, y: 0.25, w: 0, h: 0 }, layout: 1280 }, 'Winter loaves']);
});

it('shows a page as on the device the comment looked at was made on, and leaves out marks made on the other', async () => {
  const onPhone: CommentNote = { ...said('cm-000000000001', HASH, 'Too small'), anchor: { ...anchorAt(HASH, { x: 0.5, y: 0.5, w: 0, h: 0 }), target: { kind: 'area', block: 'drive', area: { x: 0.5, y: 0.5, w: 0, h: 0 }, layout: 390 } } };
  await show([onPhone], 'page');
  const page = container.querySelector('iframe')?.contentWindow;
  await act(async () => { window.dispatchEvent(new MessageEvent('message', { source: page ?? null, data: { gitspaceMarks: 1, kind: 'view', x: 0, y: 0, width: 1280, height: 4000 } })); });
  expect(container.querySelector('[data-mark]')).toBeNull();
  await act(async () => container.querySelector<HTMLElement>('[data-comment-card]')?.click());
  expect(container.querySelector('[data-page-width]')?.getAttribute('data-page-width')).toBe('phone');
  expect(container.querySelector('[data-mark]')).not.toBeNull();
});

it('puts a comment on a table\'s cell, row or column, which stays on its row when the table is sorted', async () => {
  const cell: CommentNote = { ...said('cm-000000000001', HASH, 'Too low'), anchor: { document: { kind: 'drive', path: PATH, hash: HASH }, target: { kind: 'item', block: 'drive', path: 'rows/1/1', label: 'row 2, Price' }, quote: '9' } };
  await show([cell], 'table');
  await act(async () => vi.dynamicImportSettled());
  const item = (path: string) => container.querySelector<HTMLElement>(`[data-item="${path}"]`);
  const click = async (path: string) => act(async () => (item(path)?.querySelector('button') ?? item(path))?.click());
  await press('Comment');
  await click('rows/2/0');
  await write('Is this the round one?');
  await press('Comment');
  await click('rows/0');
  await write('Sold out');
  // While a place is being marked, a column's name is one too, and doesn't sort.
  await press('Comment');
  await click('columns/1');
  await write('With tax?');
  await press('Comment');
  await press('The whole table');
  await write('Add the seeded loaf');
  expect(stage.mock.calls.map(([, target, quote]) => [target, quote])).toEqual([
    [{ kind: 'item', block: 'drive', path: 'rows/2/0', label: 'row 3, Loaf' }, 'Spelt'],
    [{ kind: 'item', block: 'drive', path: 'rows/0', label: 'row 1' }, 'Rye · 10.50'],
    [{ kind: 'item', block: 'drive', path: 'columns/1', label: 'column Price' }, 'Price'],
    [{ kind: 'entity', ref: 'drive' }, 'The whole table'],
  ]);
  expect(container.querySelector('tbody tr')?.textContent).toContain('Rye');
  await press('Price');
  expect(container.querySelector('tbody tr')?.textContent).toContain('Honey wheat');
  expect(container.querySelector('tbody tr [data-mark]')?.closest('[data-item]')?.getAttribute('data-item')).toBe('rows/1/1');
});

/** A player with its length and the moment it is at, which the page's own can't have. */
async function playing(at: number): Promise<HTMLMediaElement> {
  const player = container.querySelector<HTMLMediaElement>('video, audio');
  if (!player) throw new Error('Nothing plays');
  Object.defineProperty(player, 'duration', { configurable: true, value: 100 });
  await act(async () => { player.dispatchEvent(new Event('durationchange')); player.currentTime = at; player.dispatchEvent(new Event('timeupdate')); });
  return player;
}

it('puts a comment on the moment a sound is at, and goes to the moment of one looked at', async () => {
  const early: CommentNote = { ...said('cm-000000000001', HASH, 'What is this noise?'), anchor: { ...anchorAt(HASH, { x: 0, y: 0, w: 0, h: 0 }), target: { kind: 'time', block: 'drive', seconds: 25 } } };
  await show([early], 'sound');
  const player = await playing(64.5);
  await press('Comment');
  expect(container.querySelector('[data-comment-editor]')?.textContent).toContain('At 1:04');
  await write('Say this first');
  expect(stage.mock.calls[0]?.slice(1, 3)).toEqual([{ kind: 'time', block: 'drive', seconds: 64.5 }, 'poster.jpg']);
  await act(async () => container.querySelector<HTMLElement>('[data-mark]')?.click());
  expect(player.currentTime).toBe(25);
});

it('puts a comment on a place of a video\'s picture at a moment, and shows it there at that moment only', async () => {
  const place: CommentNote = { ...said('cm-000000000001', HASH, 'Too bright'), anchor: { ...anchorAt(HASH, { x: 0, y: 0, w: 0, h: 0 }), target: { kind: 'area', block: 'drive', area: { x: 0.5, y: 0.5, w: 0, h: 0 }, seconds: 25 } } };
  await show([place], 'video');
  await playing(40);
  const overPicture = () => container.querySelector('[data-mark-overlay] [data-mark]');
  expect(overPicture()).toBeNull();
  await press('Comment');
  await drag([60, 20]);
  await write('The door is open');
  await press('Comment');
  await press('This moment');
  await write('Cut here');
  expect(stage.mock.calls.map(([, target]) => target)).toEqual([
    { kind: 'area', block: 'drive', area: { x: 0.3, y: 0.2, w: 0, h: 0 }, seconds: 40 },
    { kind: 'area', block: 'drive', area: { x: 0, y: 0, w: 1, h: 1 }, seconds: 40 },
  ]);
  await act(async () => container.querySelector<HTMLElement>('[data-comment-card]')?.click());
  expect(overPicture()).not.toBeNull();
});

it('shows what the agent points at in a picture beside the comments, until it is switched off', async () => {
  await show([said('cm-000000000001', HASH, 'The date is hard to read')], 'picture', { callouts: [{ n: 1, at: { x: 0.1, y: 0.1, w: 0.2, h: 0.1 }, text: 'The date is new' }] });
  expect(container.querySelector('aside')?.textContent).toContain('The date is new');
  expect(container.querySelector('[data-mark-overlay] [data-callout="1"]')).not.toBeNull();
  await press('Explained');
  expect(container.querySelector('aside')?.textContent).not.toContain('The date is new');
  expect(container.querySelector('aside')?.textContent).toContain('The date is hard to read');
  expect(container.querySelector('[data-callout]')).toBeNull();
});

it('keeps the places of a PDF on their pages', async () => {
  const onSecond: CommentNote = { ...said('cm-000000000001', HASH, 'Add this up again'), anchor: { ...anchorAt(HASH, { x: 0, y: 0, w: 0, h: 0 }), target: { kind: 'area', block: 'drive', area: { x: 0.5, y: 0.5, w: 0, h: 0 }, page: 2 } } };
  function Pages() {
    const marks = useMarks({ file: { path: PATH, hash: HASH }, focus: null, saveCutout: null, onShowVersion });
    return marks ? <><MarkControls marks={marks} /><Marked marks={marks} what="PDF">{[1, 2].map((page) => <div key={page} data-page={page}>
      <MarkOverlay page={page} describe={async (area) => ({ target: { kind: 'area', block: 'drive', area, page }, quote: `Page ${page}` })} />
    </div>)}</Marked></> : null;
  }
  const layer: CommentLayerValue = { conversationId: 'main', mode: 'comment', free: false, notes: [onSecond], open: new Set(), turnOf: () => undefined, author: 'Maya', stage, edit: async () => undefined, remove: async () => undefined, showDrive: () => () => undefined };
  await act(async () => root.render(<CommentLayer.Provider value={layer}><Pages /></CommentLayer.Provider>));
  expect(container.querySelector('[data-page="1"] [data-mark]')).toBeNull();
  expect(container.querySelector('[data-page="2"] [data-mark]')).not.toBeNull();
  await press('Comment');
  await drag([100, 50]);
  expect(container.querySelector('aside')?.textContent).toContain('Page 1');
  await press('Cancel');
  await press('Comment');
  await press('The whole PDF');
  await write('Send it on Monday');
  expect(stage.mock.calls[0]?.slice(1, 3)).toEqual([{ kind: 'entity', ref: 'drive' }, 'The whole PDF']);
});

it('puts a comment on a value of a JSON file, and opens what it is in to show it', async () => {
  const deep: CommentNote = { ...said('cm-000000000001', HASH, 'Too cold'), anchor: { document: { kind: 'drive', path: PATH, hash: HASH }, target: { kind: 'item', block: 'drive', path: '/ovens/1/door/state', label: 'ovens › 2 › door › state' }, quote: 'sticks' } };
  await show([deep], 'json');
  await act(async () => vi.dynamicImportSettled());
  expect(container.querySelector('[data-mark]')).toBeNull();
  await act(async () => container.querySelector<HTMLElement>('[data-comment-card]')?.click());
  expect(container.querySelector('[data-mark]')?.closest('[data-item]')?.getAttribute('data-item')).toBe('/ovens/1/door/state');
  await press('Comment');
  await act(async () => container.querySelector<HTMLElement>('[data-item="/a~1b"]')?.click());
  await write('Rename this');
  await press('Comment');
  // A name that opens and closes is marked instead.
  await act(async () => container.querySelector<HTMLElement>('[data-item="/ovens/0"] button')?.click());
  await write('Which one is this?');
  expect(stage.mock.calls.map(([, target, quote]) => [target, quote])).toEqual([
    [{ kind: 'item', block: 'drive', path: '/a~1b', label: 'a/b' }, '1'],
    [{ kind: 'item', block: 'drive', path: '/ovens/0', label: 'ovens › 1' }, '{"door":{"state":"fine"}}'],
  ]);
});

it('puts a comment on a text\'s line, or on the lines dragged over, and shows it under the last of them', async () => {
  const lines: CommentNote = { ...said('cm-000000000001', HASH, 'Say why'), anchor: { document: { kind: 'drive', path: PATH, hash: HASH }, target: { kind: 'lines', exhibit: 'drive', side: 'head', start: 1, end: 2, blobId: null }, quote: 'const a = 1;' } };
  await show([lines], 'text');
  const line = (at: number) => container.querySelector('diffs-container')?.shadowRoot?.querySelector(`[data-line="${at}"]`) ?? null;
  // Its colours load first.
  await vi.waitFor(() => expect(line(3)).not.toBeNull(), { timeout: 15_000 });
  // React hears an event from inside the shadow root at its host, with the way it came.
  const over = async (type: string, at: number) => act(async () => {
    const event = new PointerEvent(type, { bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1 });
    const inside = line(at);
    const outside = event.composedPath.bind(event);
    event.composedPath = () => inside ? [inside, ...outside()] : outside();
    container.querySelector('diffs-container')?.dispatchEvent(event);
  });
  expect(container.querySelector('[data-mark]')?.closest('[slot]')?.getAttribute('slot')).toBe('annotation-additions-2');
  await press('Comment');
  await over('pointerdown', 3);
  await over('pointerup', 3);
  await write('Rename');
  await press('Comment');
  await over('pointerdown', 3);
  await over('pointermove', 1);
  await over('pointerup', 1);
  await write('One line');
  expect(stage.mock.calls.map(([, target, quote]) => [target, quote])).toEqual([
    [{ kind: 'lines', exhibit: 'drive', side: 'head', start: 3, end: 3, blobId: null }, 'const c = 3;'],
    [{ kind: 'lines', exhibit: 'drive', side: 'head', start: 1, end: 3, blobId: null }, 'const a = 1; const b = 2; const c = 3;'],
  ]);
}, 20_000);

it('leaves a page\'s document type first, which decides how it is laid out', () => {
  expect(markable('<!DOCTYPE html>\n<title>Menu</title>')).toMatch(/^<!DOCTYPE html><script>/u);
  expect(markable('<p>Menu</p>')).toMatch(/^<script>/u);
});
