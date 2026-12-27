// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateUiSpec } from '@gitspace/protocol/gitspace-ui';
import { blockMarkdown } from '@gitspace/protocol/block-markdown';
import { ComposerStagingProvider, useComposerStaging, type ComposerStaging } from '../chat/staging.js';
import { CommentLayer, type CommentLayerValue } from '../comments/context.js';
import { ResourceFiles, type ResourceFile } from '../resource-files.js';
import { ResourceNavigation } from '../ResourceNavigation.js';
import type { ViewRequest } from '../viewer/live-view.js';
import { MediaCompareView, MediaGalleryView } from './RichMediaBlocks.js';
import { HtmlFrameView, ServiceFrameView, WorkspaceServicesContext, type WorkspaceServiceRecord, type WorkspaceServicesBridge } from './InteractiveFrames.js';

let container: HTMLDivElement;
let root: Root;
let stagingRef: ComposerStaging | null = null;

function CaptureStaging() {
  stagingRef = useComposerStaging();
  return null;
}

const fakeFile = (uri: string): ResourceFile => ({
  url: uri.endsWith('.html') ? 'https://example.test/sim.html' : uri.endsWith('.wav') ? 'https://example.test/call.wav' : 'https://example.test/shot.png',
  downloadUrl: 'https://example.test/dl',
  size: 1024,
  mediaType: uri.endsWith('.html') ? 'text/html' : uri.endsWith('.wav') ? 'audio/wav' : 'image/png',
  version: 'v1',
  expiresAt: '2027-01-01T00:00:00.000Z',
});

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  stagingRef = null;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('new visual document blocks (MediaCompare, MediaGallery, HtmlFrame, ServiceFrame)', () => {
  it('validates all four new blocks against gitspace-ui protocol schema and exports Markdown', () => {
    const specs = [
      {
        root: 'mc',
        elements: {
          mc: {
            type: 'MediaCompare',
            props: {
              kind: 'image',
              title: 'Assemble before vs. after',
              before: { src: 'drive://workspace/before.png', label: 'Before' },
              after: { src: 'drive://workspace/after.png', label: 'After' },
              mode: 'wipe',
            },
            children: [],
          },
        },
      },
      {
        root: 'mg',
        elements: {
          mg: {
            type: 'MediaGallery',
            props: {
              title: 'Call captures',
              items: [
                { src: 'drive://workspace/one.png', alt: 'First screen' },
                { src: 'capture:cap-1', kind: 'video', alt: 'Walkthrough clip' },
              ],
            },
            children: [],
          },
        },
      },
      {
        root: 'hf',
        elements: {
          hf: {
            type: 'HtmlFrame',
            props: { src: 'drive://workspace/sim.html', title: 'Fault simulator', height: 380 },
            children: [],
          },
        },
      },
      {
        root: 'sf',
        elements: {
          sf: {
            type: 'ServiceFrame',
            props: { service: 'kitchen-simulator', path: '/demo', title: 'Order Sandbox' },
            children: [],
          },
        },
      },
    ];
    for (const spec of specs) {
      expect(validateUiSpec(spec)).toEqual([]);
      expect(blockMarkdown(spec).length).toBeGreaterThan(10);
    }
  });

  it('renders MediaCompare image wipe, side-by-side, and onion-skin modes cleanly', async () => {
    await act(async () => {
      root.render(
        <ResourceFiles.Provider value={async (uri: string) => fakeFile(uri)}>
          <ComposerStagingProvider>
            <MediaCompareView
              kind="image"
              title="Catalog UI"
              before={{ src: 'drive://workspace/before.png', label: 'Before' }}
              after={{ src: 'drive://workspace/after.png', label: 'After' }}
              mode="wipe"
            />
          </ComposerStagingProvider>
        </ResourceFiles.Provider>,
      );
    });
    expect(container.querySelector('input[type="range"]')).not.toBeNull();
    const onionBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Onion-skin');
    expect(onionBtn).toBeDefined();
    await act(async () => { onionBtn!.click(); });
    expect(container.querySelector('input[aria-label*="Blend"]')).not.toBeNull();
  });

  it('renders MediaCompare audio A/B switcher and stages timestamp comments onto ComposerStaging', async () => {
    await act(async () => {
      root.render(
        <ResourceFiles.Provider value={async (uri: string) => fakeFile(uri)}>
          <ComposerStagingProvider>
            <CaptureStaging />
            <MediaCompareView
              kind="audio"
              title="Order call"
              before={{ src: 'drive://workspace/before.wav', label: 'Before', segments: [{ start: 0, end: 5, speaker: 'Agent', text: 'Anything else?' }] }}
              after={{ src: 'drive://workspace/after.wav', label: 'After', segments: [{ start: 0, end: 5, speaker: 'Agent', text: 'The special is rye bread.' }] }}
            />
          </ComposerStagingProvider>
        </ResourceFiles.Provider>,
      );
    });
    expect(container.textContent).toContain('The special is rye bread.');
    const commentBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Comment @'));
    expect(commentBtn).toBeDefined();
    await act(async () => { commentBtn!.click(); });
    expect(stagingRef?.chips).toHaveLength(1);
    expect(stagingRef?.chips[0]?.kind).toBe('comment');
  });

  it('renders MediaGallery tiles and opens carousel lightbox on click', async () => {
    await act(async () => {
      root.render(
        <ResourceFiles.Provider value={async (uri: string) => fakeFile(uri)}>
          <MediaGalleryView
            title="Visual proofs"
            items={[
              { src: 'drive://workspace/a.png', alt: 'First proof', title: 'Screen A' },
              { src: 'drive://workspace/b.png', alt: 'Second proof', title: 'Screen B' },
            ]}
          />
        </ResourceFiles.Provider>,
      );
    });
    expect(container.textContent).toContain('2 items');
    const firstTile = container.querySelector('button');
    expect(firstTile).not.toBeNull();
    await act(async () => { firstTile!.click(); });
    expect(document.body.textContent).toContain('1 / 2');
  });

  it('renders HtmlFrame in sandboxed iframe and mounts ServiceFrame iframe after clicking Start service', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('<html><body><h1>Sim</h1></body></html>', { status: 200 }));
    const stopped: WorkspaceServiceRecord = {
      machineId: 'm1' as WorkspaceServiceRecord['machineId'],
      attachmentId: 'a1',
      generation: 1,
      available: true,
      service: { name: 'kitchen-simulator', source: 'declared', terminalName: 'kitchen-simulator', state: 'stopped', url: 'https://sim.srv.test', machineUrl: null, ports: [{ name: 'http', url: 'https://sim.srv.test', machineUrl: null, servedBy: null }] },
    };
    const running: WorkspaceServiceRecord = { ...stopped, service: { ...stopped.service, state: 'ready' } };
    const bridge: WorkspaceServicesBridge = {
      spaceId: 'ws-test-1',
      list: vi.fn(async () => [stopped]),
      act: vi.fn(async () => [running]),
    };
    await act(async () => {
      root.render(
        <ResourceFiles.Provider value={async (uri: string) => fakeFile(uri)}>
          <WorkspaceServicesContext.Provider value={bridge}>
            <ComposerStagingProvider>
              <HtmlFrameView src="drive://workspace/sim.html" title="Fault Simulator" />
              <ServiceFrameView service="kitchen-simulator" path="/demo" title="Order Sandbox" />
            </ComposerStagingProvider>
          </WorkspaceServicesContext.Provider>
        </ResourceFiles.Provider>,
      );
    });

    const htmlIframe = container.querySelector('iframe[title="Fault Simulator"]');
    expect(htmlIframe?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(htmlIframe?.getAttribute('srcdoc')).toContain('<h1>Sim</h1>');

    const startBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Start kitchen-simulator'));
    expect(startBtn).toBeDefined();
    await act(async () => { startBtn!.click(); });
    expect(bridge.act).toHaveBeenCalledWith('start', stopped);
    const serviceIframe = container.querySelector('iframe[title="Order Sandbox"]');
    expect(container.querySelector('[aria-label="Sharing for sim.srv.test"]')).not.toBeNull();
    expect(serviceIframe?.getAttribute('src')).toBe('https://sim.srv.test/demo');
    // The service's login counts only in a frame that says GitSpace loads it.
    expect(serviceIframe?.getAttribute('referrerpolicy')).toBe('strict-origin');
  });

  it('opens a page of the drive in the viewer, ready to be commented on from Comment, and a repository\'s page over the chat', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('<h1>Sim</h1>', { status: 200 }));
    const unused = async (): Promise<never> => { throw new Error('Unexpected call'); };
    const layer: CommentLayerValue = { conversationId: 'main', mode: 'comment', free: false, notes: [], open: new Set(), turnOf: () => undefined, author: 'You', stage: unused, edit: unused, remove: unused, showFile: () => () => undefined };
    const requests: ViewRequest[] = [];
    const show = (src: string) => act(async () => root.render(<CommentLayer.Provider value={layer}><ResourceFiles.Provider value={async (uri: string) => fakeFile(uri)}>
      <ResourceNavigation.Provider value={(request) => { requests.push(request); }}><HtmlFrameView src={src} title="Fault Simulator" /></ResourceNavigation.Provider>
    </ResourceFiles.Provider></CommentLayer.Provider>));
    const press = (name: string) => act(async () => [...container.querySelectorAll('button')].find((each) => (each.getAttribute('aria-label') ?? each.textContent) === name)?.click());
    await show('drive://workspace/sim.html');
    await press('Open Fault Simulator');
    await press('Comment');
    expect(requests).toEqual([{ uri: 'drive://workspace/sim.html', hash: 'v1' }, { uri: 'drive://workspace/sim.html', hash: 'v1', comment: true }]);
    await show('repo://sim.html');
    await press('Open Fault Simulator');
    expect(requests).toHaveLength(2);
    expect(document.querySelector('[role="dialog"] iframe')?.getAttribute('title')).toBe('Fault Simulator');
  });

  it.each([['https://elsewhere.test/login'], ['//elsewhere.test/login']])('ServiceFrame shows the service itself for a path that names another site: %s', async (path) => {
    const running = { machineId: 'm1' as WorkspaceServiceRecord['machineId'], attachmentId: 'a1', generation: 1, available: true,
      service: { name: 'kitchen-simulator', source: 'declared', terminalName: 'kitchen-simulator', state: 'ready', url: 'https://sim.srv.test', machineUrl: null, ports: [] } } as WorkspaceServiceRecord;
    await act(async () => root.render(<WorkspaceServicesContext.Provider value={{ list: async () => [running], act: async () => [running] }}><ServiceFrameView service="kitchen-simulator" path={path} title="Order Sandbox" /></WorkspaceServicesContext.Provider>));
    expect(container.querySelector('iframe')?.getAttribute('src')).toBe('https://sim.srv.test');
  });
});
