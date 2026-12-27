// @vitest-environment happy-dom
// What opens in the Inspector's viewer, as a person sees it: each kind of file, next and previous, the whole window, and
// the sealed frame a page runs in.
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DriveFileView } from '../inspector/DriveSurface.js';
import { Inspector, type InspectorProps } from '../inspector/Inspector.js';
import { InspectorLayout, type InspectorArtifactContent } from '../inspector/inspector-shared.js';
import { viewWindowUrl } from '../routes.js';
import { Toasts } from '../toasts.js';
import { changedAreas } from './changed.js';
import { cellNumber, parseDelimited } from './delimited.js';
import { fileKind } from './file-kind.js';
import { requestFromShowParam, SHOW_PARAM, type LiveView } from './live-view.js';
import { sealed } from './SealedPage.js';

vi.mock('@pierre/trees/react', () => ({
  useFileTree: ({ paths, onSelectionChange }: { paths: string[]; onSelectionChange(paths: string[]): void }) => ({ model: { resetPaths() {}, setGitStatus() {}, open: () => onSelectionChange(paths.slice(0, 1)) } }),
  FileTree: ({ model }: { model: { open(): void } }) => <button onClick={model.open}>Open the first file</button>,
}));

const date = '2026-11-01T10:00:00.000Z';
const unavailable = async (): Promise<never> => { throw new Error('Unexpected action'); };
let root: Root;
let container: HTMLDivElement;
let animationDescriptor: PropertyDescriptor | undefined;
let whole: boolean;
let files: Record<string, Partial<InspectorArtifactContent> | Error>;
let props: Partial<InspectorProps>;

function Pane() {
  const [isWhole, setWhole] = useState(false);
  whole = isWhole;
  const names = Object.keys(files);
  const hash = `sha256:${'0'.repeat(64)}`;
  const listed = names.map((path): DriveFileView => ({ url: `drive://workspace/${path}`, path, hash, size: 10, mediaType: null, scope: 'workspace', workspaceId: 'winter-menu', writtenAt: date }));
  return <Toasts><InspectorLayout.Provider value={{ full: false, onFull: () => undefined, room: { whole: isWhole, alone: false, onWhole: setWhole } }}><Inspector
    overview={{ projectId: 'riverbend', spaceId: 'winter-menu', revision: 1, goal: null, workflow: null, rubric: null, journal: { entries: 0, openPhaseRunId: null, recent: [] }, review: { total: 0, unresolved: 0 }, changeGuide: null }}
    initialView="artifacts" workspaces={[]} onSelectWorkspace={() => undefined} repositoryEntries={[]} repositoryMode="current" onRepositoryModeChange={() => undefined} repositoryFile={null} repositoryDiff={null}
    journalEntries={[]} threads={[]} services={[]} subagents={[]} usage={{ sessionId: null, report: null, status: 'idle', load() {}, refresh() {} }}
    agentSetup={{ sessionId: null, report: null, status: 'idle', load: unavailable, refresh: unavailable, save: unavailable }} reviewerId="maya"
    drive={{ files: listed, own: 'workspace', captures: new Map(), remove: unavailable }}
    artifactReferences={listed.map(({ url, path }) => ({ kind: 'artifact', url, hash, label: path, mediaType: null, generation: 1 }))}
    onRequestArtifact={async ({ url, label }) => {
      const given = files[label];
      if (!given || given instanceof Error) throw given ?? new Error('No such file');
      return { url, source: null, mediaType: null, previewUrl: `https://files.example/${label}`, ...given };
    }}
    onRequestRepositoryFile={() => undefined} onRequestRepositoryDiff={() => undefined} onLoadGuideDiff={unavailable} onMarkGuideSectionRead={unavailable}
    {...props}
  /></InspectorLayout.Provider></Toasts>;
}
/** Lets what is loaded on demand arrive: the viewer first, then the part of it for the file's kind. */
async function arrive(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) await act(async () => vi.dynamicImportSettled());
}
async function press(target: Element | null | undefined): Promise<void> {
  expect(target).toBeInstanceOf(HTMLElement);
  await act(async () => { if (target instanceof HTMLElement) target.click(); });
  await arrive();
}
const viewer = () => container.querySelector('[data-viewer]');
const inBar = (name: string) => [...viewer()?.querySelectorAll('[role="toolbar"] button') ?? []].find((node) => node.textContent === name || node.getAttribute('aria-label') === name);
async function openFile(name: string): Promise<void> {
  await act(async () => root.render(<Pane />));
  await press([...container.querySelectorAll('ul[aria-label="Files"] button')].find((node) => node.textContent?.startsWith(name)));
}
async function key(name: string, target: EventTarget = document.body): Promise<void> {
  await act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); });
  await arrive();
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  files = {};
  props = {};
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});

describe('a page', () => {
  const html = '<!doctype html><script>parent.document.title = "taken"</script><h1>Winter menu</h1>';

  it('runs sealed: scripts only, in an origin of its own, from its text and never from an address', async () => {
    files = { 'menu.html': { source: html } };
    await openFile('menu.html');
    const frame = viewer()?.querySelector('iframe');
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame?.getAttribute('srcdoc')).toBe(sealed(html));
    expect(frame?.hasAttribute('src')).toBe(false);
    expect(frame?.hasAttribute('allow')).toBe(false);
  });

  it('may put no other site in its frame, and its own text can’t end the frame around it', () => {
    const around = new DOMParser().parseFromString(sealed('<!DOCTYPE html>\n<p title="a &amp; b">"></iframe><h1>Out</h1>'), 'text/html');
    expect(around.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content')).toBe('frame-src blob:');
    expect(around.querySelector('h1')).toBeNull();
    const page = around.querySelector('iframe');
    expect(page?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(page?.getAttribute('srcdoc')).toMatch(/^<!DOCTYPE html><script>/u);
    expect(page?.getAttribute('srcdoc')?.endsWith('\n<p title="a &amp; b">"></iframe><h1>Out</h1>')).toBe(true);
  });

  it('says where a link goes and what isn’t shown, and leaves the way there to the person', async () => {
    const go = vi.fn();
    vi.stubGlobal('open', go);
    files = { 'menu.html': { source: html } };
    await openFile('menu.html');
    const page = { postMessage() {} };
    const say = async (message: object, source: unknown = page): Promise<string | null | undefined> => {
      const event = new MessageEvent('message', { data: { gitspacePage: 1, ...message } });
      Object.defineProperty(event, 'source', { value: source });
      await act(async () => { window.dispatchEvent(event); });
      return viewer()?.querySelector('[role="status"]')?.textContent;
    };
    const frame = viewer()?.querySelector('iframe');
    if (!frame) throw new Error('No page');
    Object.defineProperty(frame, 'contentWindow', { configurable: true, value: page });
    expect(await say({ kind: 'link', href: 'https://flour.example/prices' }, {})).toBeUndefined();
    expect(await say({ kind: 'link', href: 'javascript:alert(1)' })).toBe('“javascript:alert(1)” can’t be opened from inside a page.');
    expect(await say({ kind: 'link', href: 'prices.html' })).toBe('“prices.html” can’t be opened from inside a page.');
    expect(await say({ kind: 'inside', site: 'https://maps.example' })).toBe('maps.example isn’t shown in this page.OpenShow it here');
    // A name that would let in more than itself is never offered.
    expect(await say({ kind: 'inside', site: 'https://*' })).toBe('* isn’t shown in this page.Open');
    expect(await say({ kind: 'link', href: 'https://flour.example/prices' })).toBe('This link goes to flour.example.Open');
    expect(go).not.toHaveBeenCalled();
    await press([...viewer()?.querySelectorAll('[role="status"] button') ?? []].find((node) => node.textContent === 'Open'));
    expect(go).toHaveBeenCalledWith('https://flour.example/prices', '_blank', 'noopener,noreferrer');
    expect(viewer()?.querySelector('[role="status"]')).toBeNull();
    expect(await say({ kind: 'gone', site: 'https://flour.example' })).toBe('The page left for flour.example, which can’t be shown here.OpenBack to the page');
    await press([...viewer()?.querySelectorAll('[role="status"] button') ?? []].find((node) => node.textContent === 'Back to the page'));
    expect(viewer()?.querySelector('iframe')).not.toBe(frame);
    expect(viewer()?.querySelector('[role="status"]')).toBeNull();
  });

  it('shows as on a computer, as on a phone, and as its source', async () => {
    files = { 'menu.html': { source: html } };
    await openFile('menu.html');
    expect(viewer()?.querySelector('[data-page-width]')?.getAttribute('data-page-width')).toBe('computer');
    await press(inBar('Phone'));
    expect(viewer()?.querySelector('[data-page-width]')?.getAttribute('data-page-width')).toBe('phone');
    await press(inBar('Source'));
    expect(viewer()?.querySelector('iframe')).toBeNull();
    expect(inBar('Phone')).toBeUndefined();
    await press(inBar('Source'));
    expect(viewer()?.querySelector('iframe')).not.toBeNull();
  });
});

describe('other files', () => {
  it('shows a table whose columns sort, as numbers where they are numbers', async () => {
    files = { 'loaves.csv': { source: 'Loaf,Price\nRye,10.50\n"Honey, wheat",9\nSpelt,100' } };
    await openFile('loaves.csv');
    const column = (at: number) => [...viewer()?.querySelectorAll('tbody tr') ?? []].map((row) => row.children[at]?.textContent);
    expect(column(1)).toEqual(['Rye', 'Honey, wheat', 'Spelt']);
    await press([...viewer()?.querySelectorAll('th button') ?? []].find((node) => node.textContent === 'Price'));
    expect(column(2)).toEqual(['9', '10.50', '100']);
    // Each row keeps its number in the file.
    expect(column(0)).toEqual(['2', '1', '3']);
  });

  it('shows JSON as a tree that folds, and text that isn’t JSON as text, saying so', async () => {
    files = { 'a.json': { source: '{"oven":{"door":"sticks"}}' }, 'b.json': { source: '{"oven":' } };
    await openFile('a.json');
    expect(viewer()?.textContent).toContain('sticks');
    await press(viewer()?.querySelector('button[aria-expanded="true"]'));
    expect(viewer()?.textContent).not.toContain('sticks');
    await press(inBar('Next'));
    expect(viewer()?.querySelector('[role="note"]')?.textContent).toContain('This isn’t valid JSON, so it shows as text.');
  });

  it('says why a file has no view, with the file to download', async () => {
    files = { 'a.bin': { mediaType: 'application/x-unknown' }, 'b.csv': { oversized: true, downloadUrl: 'https://files.example/b?download=1' }, 'c.png': { mediaType: 'image/png' }, 'd.txt': new Error('The drive did not answer') };
    await openFile('a.bin');
    expect(viewer()?.textContent).toContain('No view for this kind of file');
    expect(viewer()?.querySelector('a[download]')?.getAttribute('href')).toBe('https://files.example/a.bin');
    await press(inBar('Next'));
    expect(viewer()?.textContent).toContain('Too large to show');
    expect(viewer()?.querySelector('a[download]')?.getAttribute('href')).toBe('https://files.example/b?download=1');
    await press(inBar('Next'));
    await act(async () => { viewer()?.querySelector('img')?.dispatchEvent(new Event('error')); });
    expect(viewer()?.textContent).toContain('This file can’t be shown');
    await press(inBar('Next'));
    expect(viewer()?.textContent).toContain('This file could not load');
    files['d.txt'] = { source: '' };
    await press([...viewer()?.querySelectorAll('button') ?? []].find((node) => node.textContent === 'Try again'));
    expect(viewer()?.textContent).toContain('This file is empty.');
  });
});

describe('what changed', () => {
  const strip = () => container.querySelector('[role="group"][aria-label="What changed"]');
  const inStrip = (name: string) => strip()?.querySelector(`button[aria-label="${name}"]`);
  const at = (day: number) => new Date(2025, 10, day, 21, 12).toISOString();
  /** The drive's earlier versions of `menu.md`, newest first. */
  const earlier = [{ hash: 'sha256:b', writtenAt: at(26), text: 'Order by ten\nPick up at four\n' }, { hash: 'sha256:a', writtenAt: at(2), text: 'Pick up at four\nAsk Sam\n' }];
  const versioned = (text: string): Partial<InspectorProps> => ({
    onRequestVersions: async (_uri, before, limit) => {
      const older = earlier.slice(before ? earlier.findIndex(({ hash }) => hash === before.hash) + 1 : 0);
      return { versions: older.slice(0, limit), more: older.length > limit };
    },
    onRequestResource: async (url, _signal, hash) => ({ url, mediaType: null, previewUrl: `https://files.example/${hash}`, source: earlier.find((version) => version.hash === hash)?.text ?? text }),
  });

  it('says what differs from the version before, and goes further back with the time of each', async () => {
    files = { 'menu.md': { source: 'Order by noon\nPick up at four\n' } };
    props = versioned('Order by noon\nPick up at four\n');
    await openFile('menu.md');
    await press(inBar('What changed'));
    expect(strip()?.textContent).toBe('1 line changed since the version of Nov 26, 2025 · 21:12');
    expect(inStrip('Later version')?.hasAttribute('disabled')).toBe(true);
    await press(inStrip('Earlier version'));
    expect(strip()?.textContent).toBe('1 line added, 1 removed since the version of Nov 2, 2025 · 21:12');
    expect(inStrip('Earlier version')?.hasAttribute('disabled')).toBe(true);
    await press(inStrip('Later version'));
    expect(strip()?.textContent).toContain('Nov 26');
    await press(inBar('What changed'));
    expect(strip()).toBeNull();
  });

  it('shows a picture as it was and as it is', async () => {
    files = { 'poster.png': { mediaType: 'image/png' } };
    props = versioned('');
    await openFile('poster.png');
    await press(inBar('What changed'));
    const seen = () => [...viewer()?.querySelectorAll('img') ?? []].filter((image) => !image.classList.contains('hidden')).map((image) => image.src);
    expect(seen()).toEqual([`https://files.example/sha256:${'0'.repeat(64)}`]);
    await press([...strip()?.querySelectorAll('button') ?? []].find((button) => button.textContent === 'Before'));
    expect(seen()).toEqual(['https://files.example/sha256:b']);
  });

  it('is not offered for a new file, nor by a server that knows no versions', async () => {
    files = { 'menu.md': { source: 'New' } };
    props = { ...versioned('New'), onRequestVersions: async () => ({ versions: [], more: false }) };
    await openFile('menu.md');
    expect(inBar('What changed')).toBeUndefined();
    props = { ...props, onRequestVersions: unavailable };
    await act(async () => root.unmount());
    root = createRoot(container);
    await openFile('menu.md');
    expect(viewer()?.textContent).toContain('New');
    expect(inBar('What changed')).toBeUndefined();
  });

  it('says when the version a comment is on was written, and compares it with the newest', async () => {
    files = { 'menu.md': { source: 'Order by noon\nPick up at four\n' } };
    props = { ...versioned('Order by noon\nPick up at four\n'), resourceRequest: { uri: 'drive://workspace/menu.md', hash: 'sha256:a' } };
    await act(async () => root.render(<Pane />));
    await arrive();
    expect(viewer()?.querySelector('[role="note"]')?.textContent).toBe('The version of Nov 2, 2025 · 21:12, not the newest.');
    expect(viewer()?.textContent).toContain('Ask Sam');
    await press(inBar('What changed'));
    expect(strip()?.textContent).toBe('1 line added, 1 removed since the version of Nov 2, 2025 · 21:12');
    await press(inStrip('Later version'));
    expect(strip()?.textContent).toContain('Nov 26');
  });

  it('finds the areas where two pictures differ, and says when most of one does', () => {
    const width = 160, height = 80;
    const picture = (...dark: readonly (readonly [x: number, y: number, w: number, h: number])[]) => {
      const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
      for (const [left, top, w, h] of dark) for (let y = top; y < top + h; y += 1) pixels.fill(0, (y * width + left) * 4, (y * width + left + w) * 4);
      return pixels;
    };
    expect(changedAreas(picture(), picture(), width)).toEqual({ areas: [], most: false });
    // A digit in one corner; a line of two words, near enough to be one place, in another.
    const { areas } = changedAreas(picture(), picture([1, 1, 4, 5], [100, 60, 20, 6], [128, 60, 20, 6]), width);
    expect(areas.map(({ x, y, w, h }) => [x, y, w, h].map((part) => Math.round(part * 100)))).toEqual([[0, 0, 5, 10], [60, 70, 35, 20]]);
    expect(changedAreas(picture(), picture([0, 0, 160, 50]), width)).toEqual({ areas: [], most: true });
  });
});

describe('moving through files', () => {
  it('goes to the next and previous of the list it was opened from, in one tab, by button and by arrow key', async () => {
    files = { 'a.json': { source: '1' }, 'b.json': { source: '2' }, 'c.json': { source: '3' } };
    await openFile('b.json');
    const at = () => [viewer()?.getAttribute('aria-label'), viewer()?.querySelector('[aria-live]')?.textContent];
    expect(at()).toEqual(['b.json', '2 of 3']);
    await press(inBar('Next'));
    expect(at()).toEqual(['c.json', '3 of 3']);
    await key('ArrowRight');
    expect(at()).toEqual(['a.json', '1 of 3']);
    await key('ArrowLeft');
    expect(at()).toEqual(['c.json', '3 of 3']);
    expect([...container.querySelectorAll('[data-open-file]')].map((node) => node.textContent)).toEqual(['c.json']);
    const box = document.createElement('input');
    container.append(box);
    await key('ArrowLeft', box);
    expect(at()).toEqual(['c.json', '3 of 3']);
    box.remove();
  });

  it('takes the whole window with F and gives it back with Escape, without starting the page again', async () => {
    files = { 'menu.html': { source: '<h1>Winter menu</h1>' } };
    await openFile('menu.html');
    const frame = viewer()?.querySelector('iframe');
    await key('f');
    expect(whole).toBe(true);
    expect(inBar('Back')).toBeDefined();
    expect(viewer()?.querySelector('iframe')).toBe(frame);
    await key('Escape');
    expect(whole).toBe(false);
    expect(viewer()?.querySelector('iframe')).toBe(frame);
    await press(inBar('Whole window'));
    await press(inBar('Back'));
    expect(whole).toBe(false);
  });
});

describe('a repository file', () => {
  it('opens a page as the code it is, and draws it when asked', async () => {
    props = {
      initialView: 'files',
      repositoryEntries: [{ spaceId: 'winter-menu', generation: 1, mode: 'current', path: 'index.html', name: 'index.html', kind: 'file', status: 'clean', oldPath: null, blobId: null, size: null }],
      repositoryFile: { spaceId: 'winter-menu', generation: 1, mode: 'current', path: 'index.html', kind: 'file', status: 'clean', commitId: 'a'.repeat(40), headCommit: 'a'.repeat(40), blobId: 'b'.repeat(40), content: '<h1>Site</h1>', encoding: 'utf-8', binary: false },
    };
    await act(async () => root.render(<Pane />));
    await press([...container.querySelectorAll('button')].find((node) => node.textContent === 'Open the first file'));
    expect(viewer()?.querySelector('iframe')).toBeNull();
    expect(inBar('Source')?.getAttribute('aria-pressed')).toBe('true');
    await press(inBar('Source'));
    expect(viewer()?.querySelector('iframe')?.getAttribute('srcdoc')).toBe(sealed('<h1>Site</h1>'));
  });

  it('says why it could not be read, in its place, and tries again', async () => {
    const read = vi.fn();
    props = {
      initialView: 'files', onRequestRepositoryFile: read,
      repositoryEntries: [{ spaceId: 'winter-menu', generation: 1, mode: 'current', path: 'index.html', name: 'index.html', kind: 'file', status: 'clean', oldPath: null, blobId: null, size: null }],
      repositoryFailure: { path: 'index.html', mode: 'current', why: 'The machine is away.' },
    };
    await act(async () => root.render(<Pane />));
    await press([...container.querySelectorAll('button')].find((node) => node.textContent === 'Open the first file'));
    expect(viewer()?.textContent).toContain('This file could not load');
    expect(viewer()?.textContent).toContain('The machine is away.');
    read.mockClear();
    await press([...viewer()?.querySelectorAll('button') ?? []].find((node) => node.textContent === 'Try again'));
    expect(read).toHaveBeenCalledWith('index.html', 'current');
  });
});

describe('a window of its own', () => {
  it('names a file or a live view in its address, and refuses what it doesn’t know', () => {
    const file = viewWindowUrl('riverbend', 'winter-menu', { uri: 'drive://workspace/menu.html' });
    expect(file.searchParams.get('workspace')).toBe('winter-menu');
    expect(requestFromShowParam(file.searchParams.get(SHOW_PARAM))).toEqual({ uri: 'drive://workspace/menu.html' });
    const view: LiveView = { kind: 'service', machineId: 'build-box', source: 'declared', name: 'web', port: null };
    expect(requestFromShowParam(viewWindowUrl('riverbend', 'riverbend', { view }).searchParams.get(SHOW_PARAM))).toEqual({ view });
    for (const odd of [null, '', 'https://elsewhere.example', 'workspace://other', '{"kind":"door"}', '{']) expect(requestFromShowParam(odd)).toBeNull();
  });
});

it('tells a file’s kind from its type, and from its name where the type says too little', () => {
  expect(fileKind('notes', 'text/markdown; charset=utf-8', true)).toBe('markdown');
  expect(fileKind('data.csv', 'text/plain', true)).toBe('table');
  expect(fileKind('flow.mmd', null, true)).toBe('drawing');
  expect(fileKind('order.pdf', 'application/octet-stream', false)).toBe('pdf');
  expect(fileKind('logo.svg', null, true)).toBe('picture');
  expect(fileKind('.gitignore', null, true)).toBe('text');
  expect(fileKind('oven.csv', null, false)).toBe('other');
});

it('reads separated values as they are quoted, whatever separates them', () => {
  expect(parseDelimited('\uFEFFa;b\r\n"x;1";"say ""hi""\nthere"\r\n')).toEqual([['a', 'b'], ['x;1', 'say "hi"\nthere']]);
  expect(parseDelimited('a,b\n1,"never closed')).toEqual([['a', 'b'], ['1', 'never closed']]);
  expect(parseDelimited('')).toEqual([]);
  expect(cellNumber('1,204.5')).toBe(1204.5);
  expect(cellNumber('2026-11-01')).toBeNull();
});
