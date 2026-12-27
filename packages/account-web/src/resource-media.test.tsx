// @vitest-environment happy-dom
import type { TurnBlock } from '@gitspace/blocks';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommentLayer, type CommentLayerValue, type CommentNote } from './comments/context.js';
import { GitSpaceMarkdown } from './GitSpaceMarkdown.js';
import { ResourceFiles, type ResourceFile } from './resource-files.js';
import { ResourceNavigation } from './ResourceNavigation.js';
import type { ViewRequest } from './viewer/live-view.js';
import { TurnTranscript } from './chat/TurnTranscript.js';

let root: Root;
let container: HTMLDivElement;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  // Happy DOM has no Web Animations implementation; these fixtures have no active animations.
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});

const opened: string[] = [];
function Message({ markdown, resolve }: { markdown: string; resolve: ((uri: string) => Promise<ResourceFile>) | null }) {
  const [, setRequest] = useState<ViewRequest>();
  return <ResourceFiles.Provider value={resolve}>
    <ResourceNavigation.Provider value={(request) => { if ('uri' in request) opened.push(request.uri); setRequest(request); }}>
      <GitSpaceMarkdown>{markdown}</GitSpaceMarkdown>
    </ResourceNavigation.Provider>
  </ResourceFiles.Provider>;
}
async function settle() { for (let round = 0; round < 5; round++) await act(async () => {}); }
async function click(element: Element | null | undefined) {
  expect(element).toBeTruthy();
  await act(async () => { element!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
}

describe('files in messages', () => {
  it('links bare addresses and inline code that is exactly one address, never placeholders or code blocks', async () => {
    opened.length = 0;
    const markdown = 'Saved to drive://workspace/report.html. Chart: `drive://workspace/chart.png`. Pattern: `drive://workspace/<path>`.\n\n```\ndrive://workspace/in-a-block.txt\n```';
    await act(async () => root.render(<Message markdown={markdown} resolve={null} />));
    await settle();
    const anchors = [...container.querySelectorAll('a')];
    expect(anchors.map((anchor) => anchor.textContent)).toEqual(['drive://workspace/report.html', 'drive://workspace/chart.png']);
    expect(anchors[1]?.querySelector('code')).toBeTruthy();
    await click(anchors[0]);
    await click(anchors[1]);
    expect(opened).toEqual(['drive://workspace/report.html', 'drive://workspace/chart.png']);
    expect(container.textContent).toContain('report.html. Chart');
  });

  it('shows images, a video poster that plays when clicked, an audio player, and a card for other files', async () => {
    const types: Record<string, string> = { png: 'image/png', mp4: 'video/mp4', mp3: 'audio/mpeg', zip: 'application/zip' };
    const resolve = vi.fn(async (uri: string): Promise<ResourceFile> => {
      const name = uri.split('/').at(-1)!;
      return { url: `/files/${name}`, downloadUrl: `/files/${name}?download=1`, size: 2048, mediaType: types[name.split('.').at(-1)!]!, expiresAt: new Date(Date.now() + 7_200_000).toISOString() };
    });
    const markdown = '![Chart](drive://workspace/chart.png)\n\n![Demo](drive://workspace/demo.mp4)\n\n![Voice](drive://workspace/voice.mp3)\n\n![Data](drive://workspace/data.zip)';
    await act(async () => root.render(<Message markdown={markdown} resolve={resolve} />));
    await settle();
    expect(container.querySelector('img[alt="Chart"]')?.getAttribute('src')).toBe('/files/chart.png');
    // Until clicked, the video loads only what its first frame needs and shows no player.
    expect(container.querySelector('video')?.getAttribute('preload')).toBe('metadata');
    expect(container.querySelector('video[controls]')).toBeNull();
    await click(container.querySelector('button[aria-label="Play Demo"]'));
    expect(container.querySelector('video[controls]')?.getAttribute('src')).toBe('/files/demo.mp4');
    expect(container.querySelector('audio[controls]')?.getAttribute('src')).toBe('/files/voice.mp3');
    expect(container.querySelector('a[aria-label="Download Data"]')?.getAttribute('href')).toBe('/files/data.zip?download=1');
    expect(resolve.mock.calls.map(([uri]) => uri)).toEqual(['drive://workspace/chart.png', 'drive://workspace/demo.mp4', 'drive://workspace/voice.mp3', 'drive://workspace/data.zip']);
  });

  it('links and shows a file of another workspace’s drive as it does one of the workspace’s own', async () => {
    opened.length = 0;
    const resolve = vi.fn(async (uri: string): Promise<ResourceFile> => ({ url: `/files/${uri.split('/').at(-1)}`, downloadUrl: `/files/${uri.split('/').at(-1)}?download=1`, size: 2048, mediaType: 'image/png', expiresAt: new Date(Date.now() + 7_200_000).toISOString() }));
    const markdown = 'Saved to drive://workspaces/ws-source/report.html.\n\n![Chart](drive://workspaces/ws-source/shots/chart.png)';
    await act(async () => root.render(<Message markdown={markdown} resolve={resolve} />));
    await settle();
    const [link] = [...container.querySelectorAll('a')];
    expect(link?.textContent).toBe('drive://workspaces/ws-source/report.html');
    await click(link);
    expect(opened).toEqual(['drive://workspaces/ws-source/report.html']);
    expect(container.querySelector('img[alt="Chart"]')?.getAttribute('src')).toBe('/files/chart.png');
    expect(resolve.mock.calls.map(([uri]) => uri)).toEqual(['drive://workspaces/ws-source/shots/chart.png']);
  });

  it('opens a picture of the drive in the viewer at the version it shows, with the marks of what was said on that version', async () => {
    const version = `sha256:${'1'.repeat(64)}`;
    const requests: ViewRequest[] = [];
    const on = (id: string, hash: string): CommentNote => ({ id, anchor: { document: { kind: 'drive', path: 'drive://workspace/chart.png', hash }, target: { kind: 'area', block: 'drive', area: { x: 0.2, y: 0.4, w: 0, h: 0 } }, quote: 'chart.png' }, note: 'Larger', state: 'sent', replies: [] });
    const unused = async (): Promise<never> => { throw new Error('Unexpected call'); };
    const layer: CommentLayerValue = { conversationId: 'main', mode: 'comment', free: false, notes: [on('cm-000000000001', version), on('cm-000000000002', `sha256:${'2'.repeat(64)}`)], open: new Set(), turnOf: () => undefined, author: 'You', stage: unused, edit: unused, remove: unused, showDrive: () => () => undefined };
    const resolve = async (): Promise<ResourceFile> => ({ url: '/files/chart.png', downloadUrl: '/files/chart.png?download=1', size: 2048, mediaType: 'image/png', expiresAt: new Date(Date.now() + 7_200_000).toISOString(), version });
    await act(async () => root.render(<CommentLayer.Provider value={layer}><ResourceFiles.Provider value={resolve}><ResourceNavigation.Provider value={(request) => { requests.push(request); }}>
      <GitSpaceMarkdown>{'![Chart](drive://workspace/chart.png)'}</GitSpaceMarkdown>
    </ResourceNavigation.Provider></ResourceFiles.Provider></CommentLayer.Provider>));
    await settle();
    expect(container.querySelector('[data-small-marks]')?.getAttribute('aria-label')).toBe('1 comment');
    await click(container.querySelector('button[aria-label="Open Chart"]'));
    expect(requests).toEqual([{ uri: 'drive://workspace/chart.png', hash: version }]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('numbers what the agent points at in a picture from top to bottom, says it beside, and hands it to the viewer', async () => {
    const version = `sha256:${'1'.repeat(64)}`;
    const requests: ViewRequest[] = [];
    const resolve = async (): Promise<ResourceFile> => ({ url: '/files/page.png', downloadUrl: '/files/page.png?download=1', size: 2048, mediaType: 'image/png', expiresAt: new Date(Date.now() + 7_200_000).toISOString(), version });
    const lower = { at: { x: 0.1, y: 0.8, w: 0.2, h: 0.05 }, text: 'Pay is new' }, right = { at: { x: 0.7, y: 0.1, w: 0.2, h: 0.05 }, text: 'The basket' }, left = { at: { x: 0.1, y: 0.11, w: 0.2, h: 0.04 }, text: 'The name' };
    await act(async () => root.render(<ResourceFiles.Provider value={resolve}><ResourceNavigation.Provider value={(request) => { requests.push(request); }}>
      <GitSpaceMarkdown>{`\`\`\`gitspace-ui Image\n${JSON.stringify({ src: 'drive://workspace/page.png', alt: 'The page', callouts: [lower, right, left] })}\n\`\`\``}</GitSpaceMarkdown>
    </ResourceNavigation.Provider></ResourceFiles.Provider>));
    await settle();
    expect([...container.querySelectorAll('ol[aria-label="Explained"] li')].map((item) => item.textContent)).toEqual(['1The name', '2The basket', '3Pay is new']);
    expect(container.querySelectorAll('button[aria-label="Open The page"] [data-callout]')).toHaveLength(3);
    await click(container.querySelector('button[aria-label="Open The page"]'));
    expect(requests).toEqual([{ uri: 'drive://workspace/page.png', hash: version, callouts: [{ ...left, n: 1 }, { ...right, n: 2 }, { ...lower, n: 3 }] }]);
  });

  it('shows a repository image pinned to a commit beside its current version, or once when unchanged', async () => {
    const commit = 'c'.repeat(40);
    const versions: Record<string, string> = { [`repo://shots/home.png@${commit}`]: 'old', 'repo://shots/home.png': 'new', [`repo://shots/logo.png@${commit}`]: 'same', 'repo://shots/logo.png': 'same' };
    const resolve = vi.fn(async (uri: string): Promise<ResourceFile> => ({ url: `blob:${uri}`, downloadUrl: `blob:${uri}`, size: 10, mediaType: 'image/png', version: versions[uri], expiresAt: new Date(Date.now() + 600_000).toISOString() }));
    await act(async () => root.render(<Message markdown={`![Home](repo://shots/home.png@${commit})\n\n![Logo](repo://shots/logo.png@${commit})`} resolve={resolve} />));
    await settle();
    const compared = container.querySelector(`[aria-label="Home: at ${commit.slice(0, 8)} and now"]`);
    expect([...compared?.querySelectorAll('img') ?? []].map((image) => image.getAttribute('src'))).toEqual([`blob:repo://shots/home.png@${commit}`, 'blob:repo://shots/home.png']);
    expect(compared?.textContent).toContain('Now');
    expect(container.querySelectorAll('img[alt^="Logo"]')).toHaveLength(1);
    expect(container.textContent).toContain(`Unchanged since ${commit.slice(0, 8)}`);
  });

  it('shows the new bytes in a later message after a file is written again under the same address; a pinned address is read once', async () => {
    const commit = 'c'.repeat(40);
    let written = 'first';
    const resolve = vi.fn(async (uri: string): Promise<ResourceFile> => {
      const url = uri.includes('@') ? `blob:${uri}` : `/files/${written}`;
      return { url, downloadUrl: url, size: 10, mediaType: 'image/png', expiresAt: new Date(Date.now() + 7_200_000).toISOString() };
    });
    const markdown = `![Home](drive://workspace/shots/home.png)\n\n![Logo](repo://shots/logo.png@${commit})`;
    await act(async () => root.render(<Message key="earlier" markdown={markdown} resolve={resolve} />));
    await settle();
    expect([...container.querySelectorAll('img[alt="Home"]')].map((image) => image.getAttribute('src'))).toEqual(['/files/first']);
    written = 'second';
    await act(async () => root.render(<><Message key="earlier" markdown={markdown} resolve={resolve} /><Message key="later" markdown={markdown} resolve={resolve} /></>));
    await settle();
    expect([...container.querySelectorAll('img[alt="Home"]')].map((image) => image.getAttribute('src'))).toEqual(['/files/first', '/files/second']);
    expect(resolve.mock.calls.filter(([uri]) => uri.includes('@'))).toHaveLength(1);
  });

  it('shows a tool call’s images while the call itself is collapsed', () => {
    const turns: TurnBlock[] = [{ id: 'turn', type: 'turn', status: 'done', sideAgents: [], items: [{
      id: 'call', type: 'tool-call', toolCallId: 'call', tool: 'read', target: 'screen.png', status: 'done',
      result: [{ id: 'image', type: 'image', url: 'data:image/png;base64,AA==', alt: 'Screen' }, { id: 'text', type: 'markdown', text: 'Read 1 image' }],
    }] }];
    const page = new DOMParser().parseFromString(renderToStaticMarkup(<TurnTranscript turns={turns} transport={[]} />), 'text/html');
    const image = page.querySelector('img[src="data:image/png;base64,AA=="]');
    expect(image).toBeTruthy();
    expect(image?.closest('[hidden]')).toBeNull();
    expect(page.body.textContent).not.toContain('Read 1 image');
  });
});

describe('pinned media in stored messages', () => {
  it('after a reload each message shows a drive image as it was when stored, marks one written again since, and a message without pins shows it as it is now', async () => {
    opened.length = 0;
    const dot = 'drive://workspace/check/dot.svg';
    const red = `sha256:${'a'.repeat(64)}`;
    const blue = `sha256:${'b'.repeat(64)}`;
    // The drive holds the blue dot now; the red one is served only by its hash.
    const resolve = vi.fn(async (_uri: string, hash: string | null): Promise<ResourceFile> => {
      const version = hash ?? blue;
      const url = `/files/${version === red ? 'red' : 'blue'}`;
      return { url, downloadUrl: url, size: 20, mediaType: 'image/svg+xml', expiresAt: new Date(Date.now() + 7_200_000).toISOString(), version };
    });
    const fence = '```';
    const message = (id: string, text: string, pins?: Record<string, string>) => ({ id, type: 'message' as const, role: 'assistant' as const, text, ...(pins ? { pins } : {}) });
    // The rows as a fresh page load reads them from the workspace.
    const turns: TurnBlock[] = [{ id: 'turn', type: 'turn', status: 'done', sideAgents: [], items: [
      message('first', `Red: ![Red dot](${dot})\n\n${fence}gitspace-ui Image\n${JSON.stringify({ src: dot, alt: 'Block dot' })}\n${fence}`, { [dot]: red }),
      message('second', `Blue: ![Blue dot](${dot})`, { [dot]: blue }),
      message('older', `Before pins: ![Old dot](${dot})`),
    ] }];
    await act(async () => root.render(<ResourceFiles.Provider value={resolve}>
      <ResourceNavigation.Provider value={(request) => { if ('uri' in request) opened.push(request.uri); }}><TurnTranscript turns={turns} transport={[]} /></ResourceNavigation.Provider>
    </ResourceFiles.Provider>));
    const source = (alt: string) => container.querySelector(`img[alt="${alt}"]`)?.getAttribute('src');
    // The block's renderer loads on demand.
    await vi.waitFor(async () => { await settle(); expect(source('Block dot')).toBeTruthy(); });
    expect([source('Red dot'), source('Block dot'), source('Blue dot'), source('Old dot')]).toEqual(['/files/red', '/files/red', '/files/blue', '/files/blue']);
    // A pinned version's URL is reused: the block drawn after the Markdown image reads it no more.
    expect(resolve.mock.calls.filter(([, hash]) => hash === red)).toHaveLength(1);
    // Only the first message's images, pinned at the red version, are marked; the mark opens the file as it is now.
    const marks = [...container.querySelectorAll('a')].filter((anchor) => anchor.textContent === 'updated since');
    expect(marks).toHaveLength(2);
    await click(marks[0]);
    expect(opened).toEqual([dot]);
  });
});
