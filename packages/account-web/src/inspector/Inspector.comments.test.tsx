// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepositoryDiffView, ReviewThreadView } from '@gitspace/protocol';
import { Toasts } from '../toasts.js';
import { Inspector, type InspectorProps } from './Inspector.js';
import { RuntimeSubagentRecordSchema } from '@gitspace/protocol-runtime';

vi.mock('@pierre/diffs', async (importOriginal) => {
  const actual: object = await importOriginal();
  /** Stands in for Pierre's viewer: one button that ends a selection on the first old line. */
  class FileDiff {
    button = document.createElement('button');
    options: { onLineSelectionEnd(range: unknown): void };
    constructor(options: { onLineSelectionEnd(range: unknown): void }) { this.options = options; }
    hydrate({ fileContainer }: { fileContainer: HTMLElement }) {
      this.button.textContent = 'Select old line';
      this.button.onclick = () => this.options.onLineSelectionEnd({ side: 'deletions', start: 1, end: 1 });
      fileContainer.append(this.button);
    }
    render() { return true; }
    setThemeType() {}
    setSelectedLines() {}
    cleanUp() { this.button.remove(); }
  }
  return { ...actual, FileDiff };
});
vi.mock('@pierre/trees/react', () => ({
  useFileTree: ({ onSelectionChange }: { onSelectionChange(paths: string[]): void }) => ({ model: { resetPaths() {}, setGitStatus() {}, open: () => onSelectionChange(['file.ts']) } }),
  FileTree: ({ model }: { model: { open(): void } }) => <button onClick={model.open}>Open file.ts</button>,
}));
const date = '2026-01-01T00:00:00.000Z';
const diff: RepositoryDiffView = { spaceId: 'space', generation: 7, mode: 'base', path: 'file.ts', baseCommit: 'a'.repeat(40), headCommit: 'b'.repeat(40), patch: 'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new\n', files: [{ path: 'file.ts', oldPath: null, status: 'modified', additions: 1, deletions: 1, binary: false, oldBlobId: 'c'.repeat(40), newBlobId: 'd'.repeat(40), repoId: 'origin', baseCommit: 'a'.repeat(40), headCommit: 'b'.repeat(40) }] };
let root: Root;
let container: HTMLDivElement;
let props: InspectorProps;
let animationDescriptor: PropertyDescriptor | undefined;
const unavailable = async (): Promise<never> => { throw new Error('Unexpected action'); };
async function render() { await act(async () => root.render(<Toasts><Inspector {...props} /></Toasts>)); }
async function click(label: string) {
  const button = [...container.querySelectorAll('button')].find((node) => node.textContent === label || (node.getAttribute('role') === 'tab' && node.textContent?.includes(label)));
  expect(button).toBeDefined();
  await act(async () => { button!.click(); await vi.dynamicImportSettled(); });
}
async function draft(text: string) {
  const textarea = container.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: unknown[]) => void) {} observe() { this.callback([{ isIntersecting: true }]); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  props = {
    overview: { projectId: 'project', spaceId: 'space', revision: 1, goal: null, workflow: null, rubric: null, journal: { entries: 0, openPhaseRunId: null, recent: [] }, review: { total: 0, unresolved: 0 }, changeGuide: { projectId: 'project', spaceId: 'space', revision: 1, headCommit: diff.files[0]!.headCommit, baseRef: 'main', baseCommit: 'c'.repeat(40), title: 'Guide', createdAt: date, createdBy: 'author', reviewerStates: [], sections: [{ id: 'section', title: 'Behavior', kind: 'behavior', explanation: 'Changed behavior', why: '', requirementIds: [], exhibits: [{ path: 'file.ts', blobId: null, note: '', slowRead: false }] }] } },
    initialView: 'guide', workspaces: [], onSelectWorkspace() {}, repositoryEntries: [], repositoryMode: 'current', onRepositoryModeChange() {}, repositoryFile: null, repositoryDiff: null, journalEntries: [], threads: [], services: [], subagents: [],
    usage: { sessionId: null, report: null, status: 'idle', load() {}, refresh() {} }, agentSetup: { sessionId: null, report: null, status: 'idle', load: unavailable, refresh: unavailable, save: unavailable }, reviewerId: 'reviewer', onRequestArtifact: unavailable, onRequestRepositoryFile() {}, onRequestRepositoryDiff() {}, onLoadGuideDiff: async () => diff, onMarkGuideSectionRead: unavailable,
  };
});
afterEach(async () => { await act(() => root.unmount()); container.remove(); if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations'); vi.unstubAllGlobals(); });

describe('Inspector comments from before comments went with messages', () => {
  const commits = { generation: 7, baseCommit: diff.files[0]!.baseCommit, headCommit: diff.files[0]!.headCommit };
  const old = (id: string, anchor: ReviewThreadView['anchor'], body: string, more: Partial<ReviewThreadView> = {}): ReviewThreadView => ({
    projectId: 'project', spaceId: 'space', id, revision: 1, anchorState: 'stale', staleReason: null, decision: 'pending', resolved: false, createdAt: date, updatedAt: date, anchor, messages: [{ id, authorId: 'reviewer', body, createdAt: date }], ...more,
  });
  const threads: ReviewThreadView[] = [
    old('line', { kind: 'line', path: 'gone.ts', ...commits, blobId: 'c'.repeat(40), side: 'base', startLine: 4, endLine: 6 }, 'Why twice?', { messages: [{ id: 'one', authorId: 'reviewer', body: 'Why twice?', createdAt: date }, { id: 'two', authorId: 'conversation:main', body: 'For the retry.', createdAt: date }] }),
    old('file', { kind: 'file', path: 'file.ts', generation: 7, commitId: 'b'.repeat(40), blobId: null }, 'Too long'),
    old('hunk', { kind: 'hunk', path: 'file.ts', ...commits, hunkHeader: '@@ -1 +1 @@' }, 'Undo this'),
    old('step', { kind: 'plan-step', stepId: 'backfill' }, 'Keep the old column'),
    old('picture', { kind: 'artifact', url: 'drive://workspace/poster.jpg', hash: `sha256:${'1'.repeat(64)}`, generation: 7 }, 'Too dark'),
    old('all', { kind: 'workspace' }, 'Split this up'),
    old('settled', { kind: 'workspace' }, 'Settled long ago', { resolved: true }),
  ];
  const list = () => container.querySelector('[aria-label="Older comments"]');

  it('lists every one never settled in Files with what it was on, and opens that', async () => {
    const openFile = vi.fn();
    props = { ...props, threads, initialView: 'files', onRequestRepositoryDiff: openFile };
    await render();
    expect(list()?.textContent).toBe('6 older comments never settled');
    await click('6 older comments never settled');
    expect([...list()?.querySelectorAll('li') ?? []].map((row) => [row.querySelector('button, span')?.textContent, [...row.querySelectorAll('p')].map((line) => line.textContent)])).toEqual([
      ['gone.ts · Lines 4–6 before the change', ['Someone · Why twice?', 'Agent · For the retry.']], ['file.ts', ['Someone · Too long']], ['file.ts', ['Someone · Undo this']],
      ['A step of the plan', ['Someone · Keep the old column']], ['poster.jpg', ['Someone · Too dark']], ['The whole workspace', ['Someone · Split this up']],
    ]);
    expect(list()?.querySelector('textarea')).toBeNull();
    await click('gone.ts · Lines 4–6 before the change');
    expect(openFile).toHaveBeenCalledWith('gone.ts', 'base');
  });

  it('says nothing when there are none', async () => {
    props = { ...props, threads: threads.slice(-1), initialView: 'files' };
    await render();
    expect(list()).toBeNull();
  });

  it('opens the list at one some evidence names, a settled one too', async () => {
    const evidence = [{ kind: 'review-thread' as const, threadId: 'settled', messageId: null, label: 'What we agreed' }];
    props = { ...props, threads, initialView: 'goal', overview: { ...props.overview, goal: { projectId: 'project', spaceId: 'space', id: 'goal', revision: 1, title: 'Goal', summary: 'Summary', phase: 'code', createdAt: date, updatedAt: date, updatedBy: 'agent', requirements: [{ id: 'one', title: 'One', description: '', required: true, status: 'review', workflowNodeId: null, criterionId: null, evidence }] } } };
    await render();
    await click('What we agreed');
    expect(list()?.textContent).toContain('Settled long ago');
  });

  it('does not render a response for another comparison mode', async () => {
    props = { ...props, initialView: 'files', repositoryMode: 'working', repositoryEntries: [{ spaceId: 'space', generation: 7, mode: 'working', path: 'file.ts', name: 'file.ts', kind: 'file', status: 'modified', oldPath: null, blobId: null, size: null }], repositoryDiff: diff };
    await render(); await click('Open file.ts');
    expect(container.textContent).not.toContain('Select old line');
    props = { ...props, repositoryDiff: { ...diff, mode: 'working' } }; await render();
    expect(container.textContent).toContain('Select old line');
  });
});

describe('Inspector independent reads', () => {
  it('keeps Environment usable when Files fails and retries the failed section', async () => {
    const retry = vi.fn(() => {
      props = { ...props, sectionErrors: {}, repositoryEntries: [{ spaceId: 'space', generation: 7, mode: 'current', path: 'file.ts', name: 'file.ts', kind: 'file', status: 'clean', oldPath: null, blobId: null, size: null }] };
      root.render(<Toasts><Inspector {...props} /></Toasts>);
    });
    props = { ...props, initialView: 'environment', environment: () => <button>Configure environment</button>, sectionErrors: { files: { message: 'Repository read failed (incident repo-123)', retained: false, retry } } };
    await render();
    await click('Configure environment');
    expect(container.textContent).not.toContain('Inspector could not load');
    await click('Files');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Repository read failed (incident repo-123)');
    expect(container.textContent).not.toContain('Repository unavailable');
    await click('Retry Files');
    expect(retry).toHaveBeenCalledTimes(1);
    await click('Open file.ts');
    await click('Environment');
    await click('Configure environment');
  });

  it('keeps accepted repository data available during a failed refresh', async () => {
    const retry = vi.fn();
    props = {
      ...props, initialView: 'files',
      repositoryEntries: [{ spaceId: 'space', generation: 7, mode: 'current', path: 'file.ts', name: 'file.ts', kind: 'file', status: 'clean', oldPath: null, blobId: null, size: null }],
      sectionErrors: { files: { message: 'Repository refresh unavailable', retained: true, retry } },
    };
    await render();
    expect(container.querySelector('section[aria-label="Notifications"] [role="alert"]')?.textContent).toContain('Repository refresh unavailable');
    await click('Retry Files');
    expect(retry).toHaveBeenCalledTimes(1);
    await click('Open file.ts');
    expect(container.querySelector('[aria-label="Loading file.ts…"]')).not.toBeNull();
  });
});

it('shows saved held-back paths while offline even when the sanitized working diff has no files', async () => {
  const open = vi.fn();
  props = { ...props, initialView: 'files', runtimeAvailable: false, repositoryMode: 'working', repositoryEntries: [], lfsHeldBack: [{ path: 'assets/offline.psd', kind: 'modified' }], onRequestRepositoryDiff: open };
  await render();
  expect(container.textContent).toContain('assets/offline.psd');
  expect(container.textContent).toContain('Only on this machine');
  expect(container.textContent).toContain('LFS changes leave this machine only after a commit');
  await click('assets/offline.psd');
  expect(open).toHaveBeenCalledWith('assets/offline.psd', 'working');
});

it('does not label committed comparisons as machine-local changes', async () => {
  props = { ...props, initialView: 'files', repositoryMode: 'base', lfsHeldBack: [{ path: 'assets/offline.psd', kind: 'staged' }] };
  await render();
  expect(container.textContent).not.toContain('Only on this machine');
  expect(container.textContent).not.toContain('assets/offline.psd');
});

it('offers a scoped Stop only for active subagents and keeps their inspection read only', async () => {
  const stop = async (id: string) => {
    props = { ...props, subagents: props.subagents.map(agent => agent.type === 'side-agent' && agent.agentId === id ? { ...agent, status: 'done' } : agent) };
    root.render(<Toasts><Inspector {...props} /></Toasts>);
  };
  props = { ...props, initialView: 'subagents', subagents: [
    { id: 'agent:a', type: 'side-agent', agentId: 'a', label: 'Research A', status: 'running', messages: [{ id: 'a-text', type: 'message', role: 'assistant', text: 'Read-only child transcript' }] },
    { id: 'agent:b', type: 'side-agent', agentId: 'b', label: 'Research B', status: 'running' },
  ], onStopSubagent: stop };
  await render();
  const first = container.querySelector<HTMLButtonElement>('button[aria-label="Stop Research A"]');
  expect(first).not.toBeNull();
  await act(async () => { first!.click(); });
  expect(container.querySelector('button[aria-label="Stop Research A"]')).toBeNull();
  expect(container.querySelector('button[aria-label="Stop Research B"]')).not.toBeNull();
  expect(container.querySelector('textarea')).toBeNull();
  expect(container.textContent).toContain('Read-only child transcript');
});

it('does not advertise an empty legacy service count for the runtime inventory', async () => {
  props = { ...props, initialView: 'services', runtimeServices: <p>Services across machine caches</p> };
  await render();
  const tab = [...container.querySelectorAll('[role="tab"]')].find(item => item.textContent?.startsWith('Services'));
  expect(tab).toBeDefined();
  expect(tab?.textContent).not.toContain(' · 0');
  expect(container.textContent).toContain('Services across machine caches');
});

it('shows a compact retained revision while copying the full identity', async () => {
  const revision = '1234567890abcdef'.repeat(4);
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const runtime = RuntimeSubagentRecordSchema.parse({ parentId: 'root', name: 'Boundary reviewer', attemptId: 'spawn', role: 'scout', selection: { kind: 'role', role: 'scout' }, thinking: null, tools: ['read'], model: { provider: 'anthropic', modelId: 'claude-sonnet-4' }, definition: { name: 'Repository Scout', description: '', source: 'workspace', path: '.agents/agents/repository.md', editable: true, content: 'Review', revision, modelSelectors: ['pi/scout'], role: 'scout', provider: 'anthropic', model: 'claude-sonnet-4', thinking: null, selection: 'definition', tools: ['read'], spawns: null } });
  props = { ...props, initialView: 'subagents', subagents: [{ id: 'agent:child', type: 'side-agent', agentId: 'child', label: runtime.name, agent: runtime.role ?? undefined, model: 'anthropic / claude-sonnet-4', status: 'done', runtime }] };
  await render();
  const revisionLabel = [...container.querySelectorAll('dt')].find(element => element.textContent === 'Definition revision');
  const revisionValue = revisionLabel?.nextElementSibling;
  expect(revisionValue?.textContent).toContain(revision.slice(0, 8));
  expect(revisionValue?.textContent).not.toContain(revision);
  expect(revisionValue?.querySelector('[title]')?.getAttribute('title')).toBe(revision);
  const copy = revisionValue?.querySelector('button');
  expect(copy).not.toBeNull();
  await act(async () => { copy!.click(); });
  expect(writeText).toHaveBeenCalledWith(revision);
  expect(container.querySelector('[aria-label="Role"]')?.textContent).toContain('scout');
  expect(container.querySelector('[aria-label="Model"]')?.textContent).toContain('claude-sonnet-4');
  expect(container.querySelector('[aria-label="Model"]')?.textContent).toContain('anthropic');
  writeText.mockRestore();
});
