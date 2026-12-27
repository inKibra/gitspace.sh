// @vitest-environment happy-dom
// What somebody writes and has not sent, over a reload, beside another open tab, and after a sign-out.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CommentScope, NoteEditor } from './comments/CommentLayer.js';
import { CommentLayer, DocumentNavigation, type CommentLayerValue } from './comments/context.js';
import { UnfinishedComments } from './comments/UnfinishedComments.js';
import type { BrowserDevice } from './device.js';
import { currentDevice, deviceRejected, setCurrentDevice } from './device-session.js';
import { MESSAGES, useWritten, wordStorage, Writing, WrittenWords } from './written-words.js';

const MAYA = ['maya', 'laptop', 'riverbend', 'winter-menu'];
const poster = { document: { kind: 'drive' as const, path: 'drive://workspace/pictures/poster.jpg', hash: `sha256:${'1'.repeat(64)}` }, target: { kind: 'area' as const, block: 'drive', area: { x: 0.3, y: 0.2, w: 0, h: 0 } } };
const answer = { document: { kind: 'turn' as const, conversationId: 'main', turnId: 'turn-1' }, target: { kind: 'text' as const, within: 'message:a1', exact: 'Rye is ready at six', prefix: '', suffix: '' } };

const device: BrowserDevice = { deviceId: 'laptop', label: 'Laptop', publicKey: '', enrolledAt: 0, userId: 'maya', enrollUrl: 'https://riverbend.example', canDelegate: false,
  keyPair: await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']) };
/** The names of the pages that are there. */
let held: Set<string>;
const stage = vi.fn<CommentLayerValue['stage']>(async () => undefined);
const showFile = vi.fn();
const layer: CommentLayerValue = { conversationId: 'main', mode: 'comment', free: false, notes: [], open: new Set(), turnOf: () => undefined, author: 'Maya', stage, edit: async () => undefined, remove: async () => undefined, showDrive: () => () => undefined };

function Note() {
  const [words, write] = useWritten('note');
  return <input aria-label="New note" value={words ?? ''} onChange={(event) => write(event.currentTarget.value || null)} />;
}

/** One page of the browser with the workspace open, and whatever editors are open in it. */
interface Page { root: Root; container: HTMLElement; written: WrittenWords; locks: string[] }
const pages: Page[] = [];
async function openPage(editing: readonly { document: typeof poster.document | typeof answer.document; target: typeof poster.target | typeof answer.target; quote: string }[] = [], owner = MAYA): Promise<Page> {
  const container = document.createElement('div');
  document.body.append(container);
  const before = new Set(held);
  const written = new WrittenWords();
  const page: Page = { root: createRoot(container), container, written, locks: [] };
  pages.push(page);
  await act(async () => page.root.render(<Writing.Provider value={written}><CommentLayer.Provider value={layer}><DocumentNavigation.Provider value={showFile}><CommentScope.Provider value={null}>
    {editing.map((on, index) => <NoteEditor key={index} quote={on.quote} label="Place" at={{ place: new DOMRect(), margin: null }} on={on} onSave={async () => undefined} onClose={() => undefined} />)}
    <UnfinishedComments /><Note />
  </CommentScope.Provider></DocumentNavigation.Provider></CommentLayer.Provider></Writing.Provider>));
  await act(async () => { written.keepAs(owner); });
  page.locks = [...held].filter((name) => !before.has(name));
  return page;
}
/** The page goes at once, as at a reload: nothing of it runs any more. */
function kill(page: Page): void { for (const name of page.locks) held.delete(name); }
async function type(box: Element | null | undefined, text: string): Promise<void> {
  if (!(box instanceof HTMLTextAreaElement || box instanceof HTMLInputElement)) throw new Error('No box to write in');
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), 'value')?.set?.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const editors = (): HTMLTextAreaElement[] => [...document.querySelectorAll<HTMLTextAreaElement>('[data-comment-editor] textarea')];
const left = ({ container }: Page): HTMLElement[] => [...container.querySelectorAll<HTMLElement>('[aria-label="Not finished"] [data-comment-editor]')];
const press = (within: HTMLElement | undefined, name: string) => act(async () => { [...within?.querySelectorAll('button') ?? []].find(({ textContent }) => textContent === name)?.click(); });
const stored = (): string[] => Object.keys(localStorage);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  held = new Set();
  vi.stubGlobal('navigator', Object.create(navigator, { locks: { value: {
    request: async (name: string, hold: () => Promise<void>) => { held.add(name); await hold(); held.delete(name); },
    query: async () => ({ held: [...held].map((name) => ({ name })) }),
  } } }));
  localStorage.clear();
  setCurrentDevice(device);
  stage.mockClear();
  showFile.mockClear();
});
afterEach(async () => {
  for (const { root, container } of pages.splice(0)) { await act(async () => root.unmount()); container.remove(); }
  vi.unstubAllGlobals();
});

it('shows a comment on a passage and one on a place of a picture again after a reload, to finish them there', async () => {
  const before = await openPage([{ ...answer, quote: 'Rye is ready at six' }, { ...poster, quote: 'poster.jpg' }]);
  expect(left(before)).toEqual([]);
  await type(editors()[0], 'Make it sev');
  await type(editors()[1], 'Too dark');
  await type(before.container.querySelector('[aria-label="New note"]'), 'Ask Ines');
  kill(before);

  const after = await openPage();
  expect(left(after).map((card) => [card.querySelector('span, button')?.textContent, card.querySelector('blockquote')?.textContent, card.querySelector('textarea')?.value])).toEqual([
    ['Passage', 'Rye is ready at six', 'Make it sev'], ['poster.jpg · Place', 'poster.jpg', 'Too dark'],
  ]);
  expect(after.container.querySelector<HTMLInputElement>('[aria-label="New note"]')?.value).toBe('Ask Ines');
  await press(left(after)[1], 'poster.jpg · Place');
  expect(showFile).toHaveBeenCalledWith({ ...poster, quote: 'poster.jpg' });

  await type(left(after)[0]?.querySelector('textarea'), 'Make it seven');
  await press(left(after)[0], 'Comment');
  expect(stage).toHaveBeenCalledWith({ row: '', document: answer.document }, answer.target, 'Rye is ready at six', 'Make it seven');
  await press(left(after)[0], 'Discard');
  expect(left(after)).toEqual([]);
  await type(after.container.querySelector('[aria-label="New note"]'), '');
  expect(stored()).toEqual([]);
});

it('leaves what another open tab, another person or another workspace is writing alone', async () => {
  const other = await openPage([{ ...poster, quote: 'poster.jpg' }]);
  await type(editors()[0], 'Too dark');
  expect(left(await openPage())).toEqual([]);
  kill(other);
  expect(left(await openPage([], ['mina', 'laptop', 'riverbend', 'winter-menu']))).toEqual([]);
  expect(left(await openPage([], ['maya', 'laptop', 'riverbend', 'spring-menu']))).toEqual([]);
  expect(left(await openPage())).toHaveLength(1);
});

it('leaves nothing in the browser after a sign-out, nor what is typed on the page that is still there', async () => {
  const page = await openPage([{ ...poster, quote: 'poster.jpg' }]);
  await type(editors()[0], 'Too dark');
  wordStorage()?.setItem(`${MESSAGES}["maya","laptop","riverbend","winter-menu"]`, 'Bake more rye');
  expect(stored()).toHaveLength(2);
  deviceRejected('SIGNED_OUT');
  expect(stored()).toEqual([]);
  await type(editors()[0], 'Too dark by far');
  wordStorage()?.setItem(`${MESSAGES}["maya","laptop","riverbend","winter-menu"]`, 'Bake more rye');
  expect(stored()).toEqual([]);
  expect(await currentDevice()).toBeNull();
  kill(page);
  setCurrentDevice(device);
  expect(left(await openPage())).toEqual([]);
});
