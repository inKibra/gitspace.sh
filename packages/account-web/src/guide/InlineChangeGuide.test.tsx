// @vitest-environment happy-dom
import type { ChangeGuideView, RepositoryDiffView } from '@gitspace/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolGroup } from '../chat/ToolGroup.js';
import { InlineGuideContext, type InlineGuideBridge } from './InlineChangeGuide.js';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const guide: ChangeGuideView = {
  projectId: 'proj',
  spaceId: 'ws',
  revision: 2,
  headCommit: head,
  baseRef: 'main',
  baseCommit: base,
  title: 'Isolate malformed care briefs',
  intro: '**Why:** one bad brief silenced all clinic calls. **So what:** 5/6 healthy offers keep flowing.',
  reviewerStates: [],
  createdAt: '2026-12-21T00:00:00.000Z',
  createdBy: 'agent',
  sections: [
    {
      id: 'wire',
      title: 'Per-brief fault isolation',
      kind: 'behavior',
      summary: 'Each care brief parses independently.',
      why: 'A single corrupt brief can no longer drop all healthy offers on a patient call.',
      explanation: 'parseCatalogBriefs catches per-entry Zod errors and logs only { programId, fieldPaths }.',
      requirementIds: [],
      exhibits: [{ path: 'src/wire.ts', blobId: null, note: '', slowRead: false }],
    },
  ],
};

const fakeDiff = (path: string): RepositoryDiffView => ({
  spaceId: 'ws',
  generation: 1,
  mode: 'base',
  path,
  baseCommit: base,
  headCommit: head,
  patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`,
  files: [{ path, oldPath: null, status: 'modified', additions: 1, deletions: 1, binary: false, oldBlobId: base, newBlobId: head, repoId: 'origin', baseCommit: base, headCommit: head }],
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('InlineChangeGuide inside Main Chat ToolGroup', () => {
  it('renders the full story-first GuideDocument inline in Main Chat when codemode writes space_guide', async () => {
    const bridge: InlineGuideBridge = {
      load: vi.fn(async () => ({ guide, goal: null })),
      loadDiff: vi.fn(async (path) => fakeDiff(path)),
    };
    await act(async () => {
      root.render(
        <InlineGuideContext.Provider value={bridge}>
          <ToolGroup
            calls={[
              {
                complete: true,
                block: {
                  id: 'call-guide-1',
                  type: 'tool-call',
                  toolCallId: 'tc-1',
                  tool: 'codemode',
                  status: 'done',
                  details: {
                    calls: [
                      { tool: 'space_guide', args: '{"method":"put","expectedRevision":1}', status: 'completed', durationMs: 220 },
                    ],
                  },
                },
              },
            ]}
          />
        </InlineGuideContext.Provider>,
      );
    });

    expect(container.querySelector('[data-inline-change-guide="2"]')).not.toBeNull();
    expect(container.textContent).toContain('Why & what changed');
    expect(container.textContent).toContain('Isolate malformed care briefs');
    expect(container.textContent).toContain('Why it matters.');
    expect(container.querySelector('[data-walkthrough-inline]')).not.toBeNull();
    expect(container.querySelector('details summary')?.textContent).toContain('file footprint');
    // Raw file diffs stay collapsed by default so async diff fetches never expand and hijack scroll.
    expect(container.querySelector('[data-block-type="Exhibit"]')).toBeNull();
    expect(container.querySelector('[data-raw-diffs-toggle="wire"]')).not.toBeNull();
  });

  it('also renders InlineChangeGuide for truncated codemode space_guide rows whose details were stripped (PR #1288)', async () => {
    const bridge: InlineGuideBridge = {
      load: vi.fn(async () => ({ guide, goal: null })),
      loadDiff: vi.fn(async (path) => fakeDiff(path)),
    };
    await act(async () => {
      root.render(
        <InlineGuideContext.Provider value={bridge}>
          <ToolGroup
            calls={[
              {
                complete: true,
                block: {
                  id: 'call-guide-truncated',
                  type: 'tool-call',
                  toolCallId: 'tc-2',
                  tool: 'codemode',
                  status: 'done',
                  details: null,
                  result: [{ id: 'res-1', type: 'code', text: '{"revision":4}' }],
                },
              },
            ]}
          />
        </InlineGuideContext.Provider>,
      );
    });

    expect(container.querySelector('[data-inline-change-guide="2"]')).not.toBeNull();
  });
});
