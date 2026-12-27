// @vitest-environment happy-dom
import type { ToolCallBlock } from '@gitspace/blocks';
import type { ChangeGuideView, InspectorOverview, RepositoryDiffView } from '@gitspace/protocol';
import { inspectorMarkGuideSectionReadContract, inspectorOverviewContract } from '@gitspace/protocol/rpc-contract';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { serialize } from 'result-rpc';
import type * as Client from 'result-rpc/client';
import { ResultRpcProvider } from 'result-rpc/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolGroup } from '../chat/ToolGroup.js';
import { rpcClient } from '../rpc-client.js';
import { GuideDocument } from './GuideDocument.js';
import { InlineGuideContext, type InlineGuideSource } from './InlineChangeGuide.js';

/** What the account answers, and every procedure the page called. */
const account = vi.hoisted((): { calls: string[]; answer(path: string): string } => ({ calls: [], answer: () => { throw new Error('No answer'); } }));
// Imported here: a mock's factory runs before the file's own imports.
vi.mock('../rpc-client.js', async () => {
  const { createBrowserClient } = await vi.importActual<typeof Client>('result-rpc/client');
  const contract = (await import('@gitspace/protocol/rpc-contract')).gitspaceContract;
  const digest = (await import('result-rpc')).contractDigest(contract);
  return { rpcClient: createBrowserClient({ contract, transport: { request: async (envelope) => {
    account.calls.push(envelope.path);
    return { ok: true, response: { status: 200, contentType: 'application/result-rpc+devalue; sv=1', body: account.answer(envelope.path), contract: digest } };
  } } }) };
});
vi.mock('../SynchronizationProvider.js', () => ({ useViewer: () => ({ principalId: 'maya', accountRole: 'owner', owner: { principalId: 'maya', name: 'Maya' } }) }));

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const section = (id: string, title: string): ChangeGuideView['sections'][number] => ({
  id, title, kind: 'behavior', summary: 'Each order parses independently.', why: 'One bad order no longer stops the kitchen.',
  explanation: 'parseOrders catches each entry’s errors.', requirementIds: [], exhibits: [{ path: 'src/orders.ts', blobId: null, note: '', slowRead: false }],
});
let guide: ChangeGuideView;
const overview = (): InspectorOverview => ({
  projectId: 'crumb', spaceId: 'oven', revision: guide.revision, goal: null, workflow: null, rubric: null, changeGuide: guide,
  journal: { entries: 0, openPhaseRunId: null, recent: [] }, review: { total: 0, unresolved: 0 },
});
const encoded = (value: InspectorOverview): string => {
  const output = inspectorOverviewContract._def.output.encode(value);
  if (!output.ok) throw new Error('Invalid overview fixture');
  const body = serialize({ v: 1, status: 'ok', value: output.value });
  if (!body.ok) throw new Error(body.message);
  return body.value;
};
const diff = (path: string): RepositoryDiffView => ({
  spaceId: 'oven', generation: 1, mode: 'base', path, baseCommit: base, headCommit: head,
  patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`,
  files: [{ path, oldPath: null, status: 'modified', additions: 1, deletions: 1, binary: false, oldBlobId: base, newBlobId: head, repoId: 'origin', baseCommit: base, headCommit: head }],
});
const source: InlineGuideSource = { projectId: 'crumb', spaceId: 'oven', generation: 1, loadDiff: async (path) => diff(path), readFile: async (_path, commit) => commit === base ? 'old\n' : 'new\n' };

const call = (id: string, block: Partial<ToolCallBlock>): ToolCallBlock => ({ id, type: 'tool-call', toolCallId: id, tool: 'space_guide', status: 'done', endedAt: '2026-12-21T00:00:00.000Z', ...block });
const script = (id: string, method: string, status = 'completed'): ToolCallBlock => call(id, { tool: 'codemode', details: { calls: [{ tool: 'space_guide', args: JSON.stringify({ method }), status, durationMs: 220 }] } });

let container: HTMLDivElement;
let root: Root;
/** Lets the scripted account's answers arrive. */
async function settled(): Promise<void> {
  const answered = Promise.withResolvers<void>();
  setTimeout(answered.resolve, 0);
  await act(async () => { await answered.promise; });
}
async function show(blocks: readonly ToolCallBlock[], beside: ReactNode = null): Promise<void> {
  await act(async () => root.render(<ResultRpcProvider client={rpcClient}><InlineGuideContext.Provider value={source}>
    {blocks.map((block) => <ToolGroup key={block.id} calls={[{ complete: true, block }]} />)}{beside}
  </InlineGuideContext.Provider></ResultRpcProvider>));
  await settled();
}
const copies = () => [...container.querySelectorAll('[data-inline-change-guide]')];
const reads = () => account.calls.filter((path) => path === 'inspector.overview').length;
const button = (within: Element | undefined, label: string) => [...within?.querySelectorAll('button') ?? []].find((candidate) => candidate.textContent?.includes(label));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  account.calls.length = 0;
  account.answer = () => encoded(overview());
  guide = {
    projectId: 'crumb', spaceId: 'oven', revision: 2, headCommit: head, baseRef: 'main', baseCommit: base, title: 'Isolate malformed orders',
    intro: '**Why:** one bad order stopped the whole kitchen.', reviewerStates: [], createdAt: '2026-12-21T00:00:00.000Z', createdBy: 'agent',
    sections: [section('orders', 'Per-order fault isolation'), section('log', 'What the log keeps')],
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('the Review Guide in Main Chat', () => {
  it('shows the guide under a script that wrote it, its raw diffs closed', async () => {
    await show([script('wrote', 'put')]);
    expect(container.querySelector('[data-inline-change-guide="2"]')).not.toBeNull();
    for (const text of ['Why & what changed', 'Isolate malformed orders', 'Why it matters.']) expect(container.textContent).toContain(text);
    expect(container.querySelector('[data-walkthrough-inline]')).not.toBeNull();
    expect(container.querySelector('[data-block-type="Exhibit"]')).toBeNull();
    expect(container.querySelector('[data-raw-diffs-toggle="orders"]')).not.toBeNull();
  });

  it('shows it only for calls that wrote or changed it, never for a read', async () => {
    const shows = async (block: ToolCallBlock): Promise<boolean> => {
      await show([block]);
      return copies().length === 1;
    };
    for (const method of ['put', 'putSection', 'removeSection', 'moveSection']) {
      expect(await shows(call(`direct-${method}`, { args: { method } })), method).toBe(true);
      expect(await shows(script(`script-${method}`, method)), method).toBe(true);
    }
    for (const method of ['get', 'markRead']) {
      expect(await shows(call(`direct-${method}`, { args: { method } })), method).toBe(false);
      expect(await shows(script(`script-${method}`, method)), method).toBe(false);
    }
    expect(await shows(script('refused', 'put', 'failed'))).toBe(false);
    // A preview that left the arguments and calls out: a write answers with the new revision alone, a read with the guide.
    const cut = (text: string) => call(`cut-${text.length}`, { tool: 'codemode', details: null, result: [{ id: 'out', type: 'code', text }] });
    expect(await shows(cut('{"revision":4}'))).toBe(true);
    expect(await shows(cut('{"revision":4,"title":"Isolate malformed orders"}'))).toBe(false);
  });

  it('reads one overview for every copy on the page, and again only for a write newer than it', async () => {
    const written = ['one', 'two', 'three'].map((id) => script(id, 'putSection'));
    await show(written);
    expect(copies()).toHaveLength(3);
    expect(reads()).toBe(1);
    // Another copy scrolled into view shows what was read.
    await show([...written, script('four', 'put')]);
    expect(copies()).toHaveLength(4);
    expect(reads()).toBe(1);
    guide = { ...guide, revision: 3, title: 'Isolate malformed orders, and say which' };
    await show([...written, { ...script('five', 'put'), endedAt: new Date(Date.now() + 1_000).toISOString() }]);
    expect(reads()).toBe(2);
    expect(copies().map((copy) => copy.getAttribute('data-inline-change-guide'))).toEqual(['3', '3', '3', '3']);
  });

  it('marks a section read as the Inspector does, in every copy', async () => {
    account.answer = (path) => {
      if (path === 'inspector.guide.markSectionRead') guide = { ...guide, reviewerStates: [{ reviewerId: 'maya', revision: 2, headCommit: head, readSectionIds: ['orders'], decision: 'pending', note: null, updatedAt: '2026-12-21T01:00:00.000Z' }] };
      const mark = inspectorMarkGuideSectionReadContract._def.output.encode(guide);
      const body = path === 'inspector.guide.markSectionRead' && mark.ok ? serialize({ v: 1, status: 'ok', value: mark.value }) : null;
      return body?.ok ? body.value : encoded(overview());
    };
    await show([script('one', 'put'), script('two', 'putSection')]);
    expect(container.textContent).toContain('0 of 2 sections read');
    await act(async () => button(copies()[0], 'Mark read and continue')?.click());
    await settled();
    expect(account.calls).toContain('inspector.guide.markSectionRead');
    for (const copy of copies()) expect(copy.textContent).toContain('1 of 2 sections read');
  });

  it('gives no two elements the same id, and a link in the Inspector’s copy scrolls that copy', async () => {
    const scrolled: Element[] = [];
    vi.stubGlobal('requestAnimationFrame', (run: () => void) => { run(); return 0; });
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function scroll(this: Element) { scrolled.push(this); });
    const inspectorCopy = <aside><GuideDocument guide={guide} kicker="Review Guide" onLoadDiff={async (path) => diff(path)} workspace={null} captures={null} focusSection={{ id: 'log', serial: 1 }} /></aside>;
    await show([script('one', 'put'), script('two', 'put')], inspectorCopy);
    const ids = [...container.querySelectorAll('[id]')].map((element) => element.id);
    expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([]);
    expect(copies()).toHaveLength(2);
    expect(scrolled.filter((element) => element.matches('[data-section="log"]')).map((element) => element.closest('aside') !== null)).toEqual([true]);
    vi.restoreAllMocks();
  });
});
