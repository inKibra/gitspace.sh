// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// The viewer loads these with the first file opened; loaded here, a busy computer doesn't take that from a test's time.
import './inspector/DocumentPane.js';
import './inspector/MarkdownFileDocument.js';
import { GitSpaceMarkdown } from './GitSpaceMarkdown.js';
import { ResourceNavigation } from './ResourceNavigation.js';
import type { ViewRequest } from './viewer/live-view.js';
import { BlockReferences } from './blocks/references.js';
import { Inspector } from './inspector/Inspector.js';
import type { DriveFileView } from './inspector/DriveSurface.js';
import type { InspectorArtifactContent } from './inspector/inspector-shared.js';
import { loadInspectorResource } from './resource-content.js';
import { Toasts } from './toasts.js';

let root: Root;
let container: HTMLDivElement;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  // Happy DOM has no Web Animations implementation; these fixtures have no active animations.
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  const BrowserURL = URL;
  vi.stubGlobal('URL', class extends BrowserURL {
    static createObjectURL() { return 'blob:inspector-test'; }
    static revokeObjectURL() {}
  });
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

function Harness({ read, driveFiles }: { read: (uri: string) => Promise<InspectorArtifactContent>; driveFiles?: readonly DriveFileView[] }) {
  const [request, setRequest] = useState<ViewRequest>();
  const unavailable = async (): Promise<never> => { throw new Error('Unexpected unrelated action'); };
  return <Toasts><ResourceNavigation.Provider value={setRequest}>
    <GitSpaceMarkdown>{'[Plan](drive://workspace/PLAN.md) [Output](drive://output.txt) [Missing](drive://workspace/missing.txt) [Unsafe](javascript:alert(1))'}</GitSpaceMarkdown>
    <Inspector
      overview={{ projectId: 'project', spaceId: 'workspace', revision: 0, goal: null, workflow: null, rubric: null, journal: { entries: 0, openPhaseRunId: null, recent: [] }, changeGuide: null, review: { total: 0, unresolved: 0 } }}
      workspaces={[]} onSelectWorkspace={() => { throw new Error('Unexpected workspace change'); }}
      repositoryEntries={[]} repositoryFile={null} repositoryDiff={null} journalEntries={[]} threads={[]} services={[]} subagents={[]}
      repositoryMode="current" onRepositoryModeChange={unavailable}
      usage={{ sessionId: null, report: null, status: 'idle', load: () => {}, refresh: () => {} }}
      agentSetup={{ sessionId: null, report: null, status: 'idle', load: unavailable, refresh: unavailable, save: unavailable }}
      reviewerId="reviewer" resourceRequest={request} onRequestResource={read} onRequestArtifact={unavailable}
      onRequestRepositoryFile={unavailable} onRequestRepositoryDiff={unavailable} onLoadGuideDiff={unavailable}
      onMarkGuideSectionRead={unavailable}
      drive={driveFiles ? { files: driveFiles, own: 'workspace', captures: new Map(), remove: unavailable } : undefined}
    />
  </ResourceNavigation.Provider></Toasts>;
}

async function clickLink(label: string) {
  const link = [...container.querySelectorAll('a')].find((node) => node.textContent === label);
  expect(link).toBeDefined();
  await act(async () => { link!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); await vi.dynamicImportSettled(); });
}

describe('Markdown resource navigation', () => {
  it('opens authenticated published artifacts and runtime files in the actual Inspector and displays missing-resource failures', async () => {
    const transport = {
      artifactFile: async ({ spaceId, url }: { spaceId: string; url: string }) => {
        if (spaceId !== 'workspace') throw new Error('Wrong workspace');
        if (url !== 'drive://workspace/PLAN.md') throw new Error('Artifact does not exist');
        return { url: '/files/plan', downloadUrl: '/files/plan?download=1', size: 30, mediaType: 'text/markdown' };
      },
      readArtifact: async function* ({ spaceId, url }: { spaceId: string; url: string }) {
        if (spaceId !== 'workspace') throw new Error('Wrong workspace');
        if (url !== 'drive://workspace/PLAN.md') { yield { status: 'error' as const, error: new Error('Artifact does not exist') }; return; }
        const text = '# Real plan\n\nThe resource body';
        yield { status: 'ok' as const, value: { type: 'metadata' as const, url, text: true, mediaType: 'text/markdown', size: text.length } };
        yield { status: 'ok' as const, value: { type: 'chunk' as const, base64: btoa(text) } };
      },
      readResource: async function* ({ sessionId, url }: { sessionId: string | null; url: string }) {
        if (sessionId !== 'session-a') throw new Error('Wrong originating session');
        const text = 'Published tool output';
        yield { status: 'ok' as const, value: { type: 'metadata' as const, url, text: true, mediaType: 'text/markdown', size: text.length } };
        yield { status: 'ok' as const, value: { type: 'chunk' as const, base64: btoa(text) } };
      },
    };
    await act(async () => root.render(<Harness read={(uri) => loadInspectorResource(transport, { spaceId: 'workspace', projectId: 'project', generation: 3, sessionId: 'session-a', runtimeAvailable: true }, uri)} />));
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    await clickLink('Plan');
    // The first file loads the part of the viewer that draws it.
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.querySelector('[aria-label="Workspace Inspector"]')?.textContent).toContain('The resource body');
    });
    await clickLink('Output');
    expect(container.querySelector('[aria-label="Workspace Inspector"]')?.textContent).toContain('Published tool output');
    await clickLink('Missing');
    expect(container.querySelector('[aria-label="Workspace Inspector"]')?.textContent).toContain('Artifact does not exist');
    expect(container.querySelector('[aria-label="Workspace Inspector"]')?.textContent).toContain('drive://workspace/missing.txt');
  });

  it('does not let a stale resource response replace the latest selection', async () => {
    const pending = Promise.withResolvers<InspectorArtifactContent>();
    const dispose = vi.fn();
    await act(async () => root.render(<Harness read={(uri) => uri.endsWith('PLAN.md') ? pending.promise : Promise.resolve({ url: uri, source: 'Latest output', mediaType: 'text/markdown', previewUrl: '' })} />));
    await clickLink('Plan');
    await clickLink('Output');
    await act(async () => pending.resolve({ url: 'drive://workspace/PLAN.md', source: 'Stale plan', mediaType: 'text/markdown', previewUrl: '', dispose }));
    expect(dispose).toHaveBeenCalledOnce();
    const inspector = container.querySelector('[aria-label="Workspace Inspector"]');
    expect(inspector?.textContent).toContain('Latest output');
    expect(inspector?.textContent).not.toContain('Stale plan');
  });

  it('disposes the displayed resource when replaced and when the Inspector unmounts', async () => {
    const planDispose = vi.fn();
    const outputDispose = vi.fn();
    await act(async () => root.render(<Harness read={async (uri) => ({ url: uri, source: null, mediaType: 'audio/wav', previewUrl: uri.endsWith('PLAN.md') ? 'blob:plan' : 'blob:output', dispose: uri.endsWith('PLAN.md') ? planDispose : outputDispose })} />));
    await clickLink('Plan');
    expect(container.querySelector('audio')?.getAttribute('src')).toBe('blob:plan');
    await clickLink('Output');
    expect(planDispose).toHaveBeenCalledOnce();
    expect(container.querySelector('audio')?.getAttribute('src')).toBe('blob:output');
    await act(async () => root.render(null));
    expect(outputDispose).toHaveBeenCalledOnce();
  });

  it('reads an open drive file again once the drive lists new bytes at its path', async () => {
    let reads = 0;
    const read = async (uri: string): Promise<InspectorArtifactContent> => ({ url: uri, source: `Plan, read ${++reads}`, mediaType: 'text/plain', previewUrl: '' });
    const plan = (hash: string): DriveFileView => ({ url: 'drive://workspace/PLAN.md', path: 'PLAN.md', hash, size: 10, mediaType: 'text/markdown', scope: 'workspace', workspaceId: null, writtenAt: null });
    await act(async () => root.render(<Harness read={read} driveFiles={[plan(`sha256:${'a'.repeat(64)}`)]} />));
    await clickLink('Plan');
    expect(container.querySelector('[aria-label="Workspace Inspector"]')?.textContent).toContain('Plan, read 1');
    await act(async () => root.render(<Harness read={read} driveFiles={[plan(`sha256:${'a'.repeat(64)}`)]} />));
    expect(reads).toBe(1);
    await act(async () => root.render(<Harness read={read} driveFiles={[plan(`sha256:${'b'.repeat(64)}`)]} />));
    expect(container.querySelector('[aria-label="Workspace Inspector"]')?.textContent).toContain('Plan, read 2');
  });

  it('keeps external-link confirmation and rejects raw tags that try to bypass it', async () => {
    await act(async () => root.render(<GitSpaceMarkdown>{'<gitspace-resource href="https://example.com/unsafe">Forged</gitspace-resource>\n\n[External](https://example.com)'}</GitSpaceMarkdown>));
    expect(container.querySelector('a[href="https://example.com/unsafe"]')).toBeNull();
    const external = [...container.querySelectorAll('button')].find((node) => node.textContent === 'External');
    expect(external).toBeDefined();
    await act(async () => { external!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
    expect(document.querySelector('[data-streamdown="link-safety-modal"]')).not.toBeNull();
  });

  it('renders workspace:// links (Markdown and bare) with real copyable URLs, opens in-app on click, and lets Cmd-click open a new tab', async () => {
    const opened: string[] = [];
    const targets = {
      projectId: 'proj-a',
      workspaces: { 'ws-784': { name: 'PR #784', color: 'green' as const, label: 'Working' } },
      pullRequests: {},
      repositoryUrl: null,
      openWorkspace: null,
      openProject: null,
    };
    await act(async () => root.render(
      <BlockReferences.Provider value={targets}>
        <ResourceNavigation.Provider value={(req) => { if ('uri' in req) opened.push(req.uri); }}>
          <GitSpaceMarkdown>{'See [PR #784](workspace://ws-784), [project agent](workspace://project), [Other](workspace://proj-b/ws-2), and bare workspace://ws-784.'}</GitSpaceMarkdown>
        </ResourceNavigation.Provider>
      </BlockReferences.Provider>,
    ));
    const links = [...container.querySelectorAll('a')];
    const prLink = links.find((node) => node.textContent === 'PR #784');
    const projLink = links.find((node) => node.textContent === 'project agent');
    const crossLink = links.find((node) => node.textContent === 'Other');
    const bareLink = links.find((node) => node.textContent === 'workspace://ws-784');
    expect(prLink?.getAttribute('href')).toBe('/?project=proj-a&workspace=ws-784');
    expect(projLink?.getAttribute('href')).toBe('/?project=proj-a');
    expect(crossLink?.getAttribute('href')).toBe('/?project=proj-b&workspace=ws-2');
    expect(bareLink?.getAttribute('href')).toBe('/?project=proj-a&workspace=ws-784');

    // Plain left-click triggers in-app navigation and prevents full reload.
    let prevented = false;
    await act(async () => {
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      prLink!.dispatchEvent(ev);
      prevented = ev.defaultPrevented;
    });
    expect(prevented).toBe(true);
    expect(opened).toEqual(['workspace://ws-784']);

    // Cmd+click does NOT prevent default and does NOT fire in-app open, so browser opens a new tab.
    let metaPrevented = false;
    await act(async () => {
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey: true });
      projLink!.dispatchEvent(ev);
      metaPrevented = ev.defaultPrevented;
    });
    expect(metaPrevented).toBe(false);
    expect(opened).toEqual(['workspace://ws-784']);

    await clickLink('project agent');
    await clickLink('Other');
    expect(opened).toEqual(['workspace://ws-784', 'workspace://project', 'workspace://proj-b/ws-2']);
  });
});
