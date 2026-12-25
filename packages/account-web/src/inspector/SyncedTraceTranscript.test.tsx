import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SyncedTraceRecord } from '@gitspace/protocol/trace-sync';
import { SyncedTraceTranscript, syncedTraceToTranscriptTurns } from './SyncedTraceTranscript.js';

const sampleTrace: SyncedTraceRecord = {
  id: 'commit-e3a91c2',
  projectId: 'proj-1',
  spaceId: 'ws-1',
  schemaVersion: 1,
  sourceCli: 'claude-code',
  model: 'claude-sonnet',
  authorId: 'u-alice',
  authorLabel: 'Alice · claude-code',
  authProof: 'Commit author verified · no handle lock required',
  anchor: {
    kind: 'commit',
    sha: 'e3a91c2000000000000000000000000000000000',
    message: 'fix(checkout): preserve offer_id across retries',
  },
  turns: [
    {
      id: 't1',
      startedAt: '2026-12-24T01:00:00.000Z',
      prompt: 'Keep offer_id across timeout retries',
      thinking: 'Check retry wrapper in checkout client',
      tools: [
        { id: 'c1', tool: 'bash', target: 'vitest CheckoutCard.test.tsx', status: 'done', output: '24 passed' },
      ],
      assistant: 'Fixed retry handler and verified all 24 tests pass.',
    },
  ],
  scrubReceipt: {
    scrubbedCount: 2,
    droppedFileReads: 3,
    droppedSensitivePaths: 1,
    droppedSensitiveCommands: 0,
    truncatedOutputs: 0,
    failedLinesDropped: 0,
    categories: ['jwt', 'sensitive_path'],
  },
  agentTrace: [],
  journalEntryId: 'trace-commit-e3a91c2',
  createdAt: '2026-12-24T01:00:00.000Z',
};

describe('SyncedTraceTranscript', () => {
  it('maps synced trace turns into TurnTranscript turns and renders live header + receipt', () => {
    const turns = syncedTraceToTranscriptTurns(sampleTrace);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.user?.text).toBe('Keep offer_id across timeout retries');
    expect(turns[0]?.items.map((item) => item.type)).toEqual(['thinking', 'tool-call', 'message']);

    const html = renderToStaticMarkup(<SyncedTraceTranscript trace={sampleTrace} onBack={vi.fn()} />);
    expect(html).toContain('Back to Journal');
    expect(html).toContain('e3a91c20');
    expect(html).toContain('claude-code');
    expect(html).toContain('Scrubbed before ingest');
    expect(html).toContain('2 secret(s) redacted');
    expect(html).toContain('Keep offer_id across timeout retries');
    expect(html).toContain('Fixed retry handler and verified all 24 tests pass.');
  });
});
