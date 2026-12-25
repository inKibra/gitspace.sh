import { env, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { credentialProtocolBase64 } from '@gitspace/protocol/credential-vault';
import {
  TRACE_SYNC_BUNDLE_PATH,
  TRACE_SYNC_CLIENT_VERSION,
  TRACE_SYNC_MANIFEST_PATH,
  TRACE_SYNC_SCHEMA_VERSION,
} from '@gitspace/protocol/trace-sync';
import { SpaceContextDO } from '../src/space-context.js';
import {
  createTraceBootstrap,
  formatSyncedTraceNotice,
  mintTraceSyncToken,
  serveTraceSyncBundle,
  serveTraceSyncManifest,
  TRACE_SYNC_CLIENT_BUNDLE_SOURCE,
  verifyTraceSyncToken,
} from '../src/trace-sync.js';

describe('account-worker trace-sync (real Miniflare env + SpaceContextDO SQLite Migration 7)', () => {
  beforeEach(async () => {
    const vaultKey = new Uint8Array(32).fill(53);
    await env.CREDENTIALS.getByName(env.ACCOUNT_ID).bootstrap({
      userId: env.ACCOUNT_ID,
      rootPublicKey: env.AUTH_PUBLIC_KEY,
      vaultKey: credentialProtocolBase64.encode(vaultKey),
    });
  });
  it('serves manifest with real SHA-256 matching bundle.mjs and supports ETag 304 caching', async () => {
    const origin = new URL(env.ACCOUNT_URL).origin;
    const res1 = await serveTraceSyncManifest(new Request(`${origin}${TRACE_SYNC_MANIFEST_PATH}`), env);
    expect(res1.status).toBe(200);
    const etag = res1.headers.get('etag');
    expect(etag).toBeTruthy();
    const manifest = await res1.json() as { schemaVersion: number; clientVersion: string; bundleUrl: string; sha256: string };
    expect(manifest.schemaVersion).toBe(TRACE_SYNC_SCHEMA_VERSION);
    expect(manifest.clientVersion).toBe(TRACE_SYNC_CLIENT_VERSION);
    expect(manifest.bundleUrl).toBe(`${origin}${TRACE_SYNC_BUNDLE_PATH}`);
    expect(manifest.sha256).toMatch(/^[a-f0-9]{64}$/u);

    const bundleRes = await serveTraceSyncBundle(new Request(manifest.bundleUrl));
    expect(bundleRes.status).toBe(200);
    expect(await bundleRes.text()).toBe(TRACE_SYNC_CLIENT_BUNDLE_SOURCE);

    const res304 = await serveTraceSyncManifest(
      new Request(`${origin}${TRACE_SYNC_MANIFEST_PATH}`, { headers: { 'if-none-match': etag! } }),
      env,
    );
    expect(res304.status).toBe(304);
  });

  it('mints and verifies sealed account-scoped trace-sync tokens and builds MCP bootstrap bundle', async () => {
    const { token, expiresAt } = await mintTraceSyncToken(env, {
      authorId: 'u-alice',
      authorLabel: 'Alice',
      authorEmail: 'alice@example.com',
      projectId: 'proj-bac',
      ttlDays: 14,
    });
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    const grant = await verifyTraceSyncToken(env, token);
    expect(grant.authorId).toBe('u-alice');
    expect(grant.authorEmail).toBe('alice@example.com');
    expect(grant.projectId).toBe('proj-bac');

    const bootstrap = await createTraceBootstrap(
      env,
      { authorId: 'u-bob', authorLabel: 'Bob', authorEmail: 'bob@example.com' },
      { client: 'claude-code', scope: 'repo', projectId: 'proj-bac', ttlDays: 30 },
    );
    expect(bootstrap.files.map((f) => f.path)).toEqual([
      '~/.gitspace/trace-config.json',
      '~/.gitspace/trace-runner.mjs',
      '.git/hooks/post-commit',
      '.git/hooks/pre-push',
      '.claude/settings.local.json',
    ]);
  });

  it('persists commit-anchored and note-anchored traces in SpaceContextDO SQLite and links Journal entries atomically', async () => {
    const identity = { projectId: 'proj-trace-test', spaceId: 'ws-trace-test' };
    const stub = env.SPACE_CONTEXT.getByName(`trace-test-${crypto.randomUUID()}`);

    const saved = await runInDurableObject(stub, async (context: SpaceContextDO) => {
      const commitRecord = await context.putSyncedTrace(identity, {
        id: 'commit-e3a91c2',
        projectId: identity.projectId,
        spaceId: identity.spaceId,
        schemaVersion: TRACE_SYNC_SCHEMA_VERSION,
        sourceCli: 'claude-code',
        model: 'claude-opus-4-6',
        authorId: 'u-alice',
        authorLabel: 'Alice · claude-code',
        authProof: 'Commit author verified · no handle lock required',
        anchor: { kind: 'commit', sha: 'e3a91c2000000000000000000000000000000000', message: 'fix(fla): keep offer_id across retries' },
        turns: [{
          id: 't1',
          prompt: 'Keep offer_id across FailedRead timeout retry',
          tools: [{ id: 'c1', tool: 'bash', target: 'vitest CheckoutCard.test.tsx', status: 'done', output: '24 passed' }],
          assistant: 'Committed e3a91c2; all 24 tests pass.',
        }],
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
        journalEntryId: null,
        createdAt: '2026-12-24T01:00:00.000Z',
      });

      const byCommit = await context.listSyncedTraces(identity, 'e3a91c2');
      const journal = context.listJournal(identity);
      return { commitRecord, byCommit, journal };
    });

    expect(saved.commitRecord.journalEntryId).toBe('trace-commit-e3a91c2');
    expect(saved.byCommit).toHaveLength(1);
    expect(saved.byCommit[0]?.turns[0]?.assistant).toContain('e3a91c2');
    expect(saved.journal).toHaveLength(1);
    expect(saved.journal[0]?.phaseRunId).toBe('commit-e3a91c2');
    expect(saved.journal[0]?.createdBy).toBe('u-alice:claude-code');

    // Main Chat breadcrumb formatter emits the OutsideSyncRow payload for both commit and note anchors
    const commitNotice = formatSyncedTraceNotice(saved.commitRecord);
    expect(commitNotice.startsWith('<!--gitspace:outside-sync:')).toBe(true);
    expect(commitNotice.endsWith('-->')).toBe(true);
    const parsedCommit = JSON.parse(commitNotice.slice('<!--gitspace:outside-sync:'.length, -'-->'.length)) as Record<string, unknown>;
    expect(parsedCommit).toMatchObject({
      transcriptId: 'commit-e3a91c2',
      anchorKind: 'commit',
      anchorLabel: 'e3a91c2',
      author: 'Alice',
      tool: 'claude-code',
      tone: 'blue',
    });

    const noteNotice = formatSyncedTraceNotice({
      ...saved.commitRecord,
      id: 'note-handoff1',
      sourceCli: 'mcp',
      authorLabel: 'Brad · mcp',
      anchor: { kind: 'note', noteId: 'handoff1', label: 'Architecture handoff' },
    });
    const parsedNote = JSON.parse(noteNotice.slice('<!--gitspace:outside-sync:'.length, -'-->'.length)) as Record<string, unknown>;
    expect(parsedNote).toMatchObject({
      transcriptId: 'note-handoff1',
      anchorKind: 'note',
      anchorLabel: 'Architecture handoff',
      author: 'Brad',
      tool: 'mcp',
      tone: 'violet',
    });
  });
});
