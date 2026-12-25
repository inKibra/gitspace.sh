import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { credentialProtocolBase64 } from '@gitspace/protocol/credential-vault';
import {
  TRACE_SYNC_BUNDLE_PATH,
  TRACE_SYNC_CLIENT_VERSION,
  TRACE_SYNC_INGEST_PATH,
  TRACE_SYNC_MANIFEST_PATH,
  TRACE_SYNC_SCHEMA_VERSION,
} from '@gitspace/protocol/trace-sync';
import { readInspectorContext } from '../src/account-inspector-data.js';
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
import { personGitIdentity } from '../src/turn-starters.js';
import { client, project, vault, type TestClient } from './assistant-fixtures.js';
import { index, workspaces } from './board-fixtures.js';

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
      device: 'device-alice',
      projectId: 'project-crumb',
      ttlDays: 14,
    });
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    const grant = await verifyTraceSyncToken(env, token);
    expect(grant.authorId).toBe('u-alice');
    expect(grant.projectId).toBe('project-crumb');

    const bootstrap = await createTraceBootstrap(
      env,
      { authorId: 'u-bob', authorLabel: 'Bob', device: 'device-bob' },
      { client: 'claude-code', scope: 'repo', projectId: 'project-crumb', ttlDays: 30 },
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
        anchor: { kind: 'commit', sha: 'e3a91c2000000000000000000000000000000000', message: 'fix(orders): keep order_id across retries' },
        turns: [{
          id: 't1',
          prompt: 'Keep order_id across a timed-out retry',
          tools: [{ id: 'c1', tool: 'bash', target: 'vitest OrderCard.test.tsx', status: 'done', output: '24 passed' }],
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

    const { commitRecord } = saved;
    expect(commitRecord.journalEntryId).toBe('trace-commit-e3a91c2');
    expect(saved.byCommit).toHaveLength(1);
    // The list names the trace without its text; it is read whole by its id, its Journal entry or its commit.
    expect(saved.byCommit[0]).toEqual({
      summary: { ...Object.fromEntries(Object.entries(commitRecord).filter(([field]) => field !== 'turns' && field !== 'agentTrace')), turnCount: 1 },
      firstPrompt: 'Keep order_id across a timed-out retry', lastAssistant: 'Committed e3a91c2; all 24 tests pass.',
    });
    for (const name of ['commit-e3a91c2', 'trace-commit-e3a91c2', 'e3a91c2']) {
      expect(await runInDurableObject(stub, (context: SpaceContextDO) => context.getSyncedTrace(identity, name))).toEqual(commitRecord);
    }
    expect(await runInDurableObject(stub, (context: SpaceContextDO) => context.getSyncedTrace(identity, 'commit-other'))).toBeNull();
    expect(saved.journal).toHaveLength(1);
    expect(saved.journal[0]?.phaseRunId).toBe('commit-e3a91c2');
    expect(saved.journal[0]?.createdBy).toBe('u-alice:claude-code');

    // A workspace of an earlier release has no traces table: it starts, keeps its Journal and takes a trace.
    const upgraded = await runInDurableObject(stub, async (_context: SpaceContextDO, state) => {
      state.storage.sql.exec('DROP TABLE inspector_synced_traces; DELETE FROM _inspector_schema_migrations WHERE version >= 7');
      const restarted = new SpaceContextDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      return { traces: await restarted.listSyncedTraces(identity), journal: restarted.listJournal(identity), next: await restarted.putSyncedTrace(identity, { ...commitRecord, id: 'commit-next', journalEntryId: null }) };
    });
    expect(upgraded).toMatchObject({ traces: [], journal: [{ id: 'trace-commit-e3a91c2' }], next: { id: 'commit-next' } });

    // Main Chat breadcrumb formatter emits the OutsideSyncRow payload for both commit and note anchors
    const commitNotice = formatSyncedTraceNotice(commitRecord);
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
      ...commitRecord,
      id: 'note-handoff1',
      sourceCli: 'mcp',
      authorLabel: 'Bob · mcp',
      anchor: { kind: 'note', noteId: 'handoff1', label: 'Architecture handoff' },
    });
    const parsedNote = JSON.parse(noteNotice.slice('<!--gitspace:outside-sync:'.length, -'-->'.length)) as Record<string, unknown>;
    expect(parsedNote).toMatchObject({
      transcriptId: 'note-handoff1',
      anchorKind: 'note',
      anchorLabel: 'Architecture handoff',
      author: 'Bob',
      tool: 'mcp',
      tone: 'violet',
    });
  });
});

describe('what a trace token may write', () => {
  const push = async (token: string, workspaceId: string, change: Record<string, unknown> = {}) => {
    const response = await SELF.fetch(new URL(TRACE_SYNC_INGEST_PATH, env.ACCOUNT_URL).href, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        schemaVersion: TRACE_SYNC_SCHEMA_VERSION, clientVersion: TRACE_SYNC_CLIENT_VERSION, sourceCli: 'claude-code', workspaceId,
        anchor: { kind: 'commit', sha: 'a'.repeat(40), message: 'Bake at noon', authorEmail: 'someone@example.com' },
        turns: [{ id: 't1', prompt: 'Bake at noon', assistant: 'Done.', tools: [] }],
        scrubReceipt: { scrubbedCount: 0, droppedFileReads: 0, droppedSensitivePaths: 0, droppedSensitiveCommands: 0, truncatedOutputs: 0, failedLinesDropped: 0, categories: [] },
        ...change,
      }),
    });
    return { status: response.status, body: await response.text() };
  };
  const tokenOf = async (from: TestClient) => (await mintTraceSyncToken(env, { authorId: from.principalId, authorLabel: 'Claude Code', device: from.deviceId, ttlDays: 30 })).token;
  const stored = async (projectId: string, workspaceId: string) => {
    const { context, identity } = await readInspectorContext(env, env.ACCOUNT_ID, workspaceId, projectId);
    const traces = [];
    for (const { summary } of await context.listSyncedTraces(identity)) {
      const trace = await context.getSyncedTrace(identity, summary.id);
      if (trace) traces.push(trace);
    }
    return traces;
  };
  const tracesIn = async (names: readonly string[]) => {
    const maya = await client();
    const { projectId } = await project(maya.principalId, 'Crumb');
    return { maya, projectId, id: await workspaces(projectId, names) };
  };

  it('writes to a workspace of its person’s projects, and says whether the commit’s author address is one of theirs', async () => {
    const { maya, projectId, id } = await tracesIn(['oven']);
    const token = await tokenOf(maya);
    const proof = async () => (await stored(projectId, id('oven'))).map((trace) => trace.authProof);
    expect(await push(token, id('oven'))).toMatchObject({ status: 200 });
    expect(await proof()).toEqual(['Commit author email is not one of theirs · no handle lock required']);
    const own = (await personGitIdentity(env, maya.principalId, true))?.email;
    expect(own).toBeTruthy();
    expect(await push(token, id('oven'), { anchor: { kind: 'commit', sha: 'a'.repeat(40), message: 'Bake at noon', authorEmail: own?.toUpperCase() } })).toMatchObject({ status: 200 });
    expect(await proof()).toEqual(['Commit author email is theirs · no handle lock required']);
  });

  it('shows a workspace of another project as none, by id and by branch, and refuses a Viewer', async () => {
    const { projectId, id } = await tracesIn(['oven']);
    const sam = await client();
    const token = await tokenOf(sam);
    expect(await push(token, id('oven'))).toMatchObject({ status: 404, body: expect.stringContaining('WORKSPACE_NOT_FOUND') });
    expect(await push(token, id('oven'), { workspaceId: undefined, branch: 'oven' })).toMatchObject({ status: 404 });
    await index().putProjectMember({ projectId, principalId: sam.principalId, roleId: 'viewer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    expect(await push(token, id('oven'))).toMatchObject({ status: 403, body: expect.stringContaining('PROJECT_ROLE_FORBIDDEN') });
    expect(await stored(projectId, id('oven'))).toEqual([]);
  });

  it('ends with the connection it came from', async () => {
    const { maya, projectId, id } = await tracesIn(['oven']);
    const token = await tokenOf(maya);
    expect(await vault().revokeDeviceGrant(maya.deviceId)).toMatchObject({ status: 'ok' });
    expect(await push(token, id('oven'))).toMatchObject({ status: 401, body: expect.stringContaining('was revoked') });
    expect(await stored(projectId, id('oven'))).toEqual([]);
  });

  it('keeps two people’s traces of one commit side by side, replaces only one’s own, and tells notes that begin alike apart', async () => {
    const { maya, projectId, id } = await tracesIn(['oven']);
    const sam = await client();
    await index().putProjectMember({ projectId, principalId: sam.principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    const [mayas, sams] = [await tokenOf(maya), await tokenOf(sam)];
    const told = async () => (await stored(projectId, id('oven'))).map((trace) => [trace.authorId, trace.turns[0]?.prompt]).sort();
    // Sam's comes first: Maya's own trace is still taken, and never lost behind it.
    expect(await push(sams, id('oven'), { turns: [{ id: 't1', prompt: 'What Sam sent', tools: [] }] })).toMatchObject({ status: 200 });
    expect(await push(mayas, id('oven'))).toMatchObject({ status: 200 });
    expect(await told()).toEqual([[maya.principalId, 'Bake at noon'], [sam.principalId, 'What Sam sent']].sort());
    expect(await push(mayas, id('oven'), { turns: [{ id: 't1', prompt: 'Bake at one', tools: [] }] })).toMatchObject({ status: 200 });
    expect(await told()).toEqual([[maya.principalId, 'Bake at one'], [sam.principalId, 'What Sam sent']].sort());
    for (const noteId of ['handoff-2026-12-01', 'handoff-2026-12-02']) expect(await push(mayas, id('oven'), { anchor: { kind: 'note', noteId, label: noteId } })).toMatchObject({ status: 200 });
    expect((await stored(projectId, id('oven'))).map((trace) => trace.id).filter((name) => name.startsWith('note-')).sort()).toEqual(['note-handoff-2026-12-01', 'note-handoff-2026-12-02']);
  });

  it('sends a trace again until GitSpace took it', () => {
    expect(TRACE_SYNC_CLIENT_BUNDLE_SOURCE).toContain('if (res.ok) entry.synced = true;');
    expect(TRACE_SYNC_CLIENT_BUNDLE_SOURCE).not.toContain('409');
  });
});
