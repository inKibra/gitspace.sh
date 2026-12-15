import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { ControlOperation } from '@gitspace/protocol';
import { RuntimeAttachmentSchema, RuntimeToolDispatchSchema, type RuntimeSnapshotCommitInput } from '@gitspace/protocol-runtime';
import { CloudRuntimeClient } from '../src/cloud-runtime-client.js';
import { ArtifactsGitRemote } from '../src/artifacts-git-remote.js';
import { createMachineExecutor, type MachineExecutorRuntime } from '../src/runtime-executor.js';

async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (status !== 0) throw new Error(stderr);
  return stdout.trim();
}

async function createSnapshotCommit(repoDir: string, parent: string, files: Record<string, string>, message: string): Promise<RuntimeSnapshotCommitInput['checkpoint']> {
  const tmpIndex = join(repoDir, '.git', `tmp-index-${crypto.randomUUID()}`);
  try {
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
    const run = async (...args: string[]) => {
      const child = Bun.spawn(['git', ...args], { cwd: repoDir, env, stdout: 'pipe', stderr: 'pipe' });
      const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      if (status !== 0) throw new Error(stderr);
      return stdout.trim();
    };
    await run('read-tree', parent);
    for (const [path, content] of Object.entries(files)) {
      const proc = Bun.spawn(['git', 'hash-object', '-w', '--stdin'], { cwd: repoDir, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
      proc.stdin.write(content);
      proc.stdin.end();
      const oid = (await new Response(proc.stdout).text()).trim();
      await proc.exited;
      await run('update-index', '--add', '--cacheinfo', `100644,${oid},${path}`);
    }
    const tree = await run('write-tree');
    const worktreeCommit = await run('commit-tree', tree, '-p', parent, '-m', message);
    const checkpointRef = `refs/gitspace/spaces/workspace/test-${crypto.randomUUID().slice(0, 8)}`;
    await git(repoDir, 'update-ref', checkpointRef, worktreeCommit);
    return {
      branch: 'main',
      headCommit: parent,
      indexCommit: worktreeCommit,
      trackedWorktreeCommit: worktreeCommit,
      indexTree: tree,
      worktreeTree: tree,
      worktreeCommit,
      checkpointRef,
    };
  } finally {
    await rm(tmpIndex, { force: true });
  }
}

async function setupSyncTest(opts?: {
  onCommit?: (candidate: RuntimeSnapshotCommitInput['checkpoint'], previous: string | null, checkout: string) => Promise<RuntimeSnapshotCommitInput['checkpoint']>;
  onFetch?: (commit: string) => Promise<void>;
  onBash?: (checkout: string, command: string) => Promise<string>;
  /** Starts the executor again on a root an earlier one closed, with the checkpoint the cloud holds for it. */
  reopen?: { root: string; checkpoint: RuntimeSnapshotCommitInput['checkpoint'] };
}) {
  const baseTmp = await realpath(tmpdir());
  const root = opts?.reopen?.root ?? await mkdtemp(join(baseTmp, 'gitspace-sync-fences-'));
  const checkout = join(root, 'spaces', 'project', 'workspace');
  if (!opts?.reopen) {
    await mkdir(checkout, { recursive: true });
    await git(checkout, 'init', '-b', 'main');
    await git(checkout, 'config', 'user.name', 'Fence Test');
    await git(checkout, 'config', 'user.email', 'fence@example.invalid');
    await writeFile(join(checkout, 'schema.ts'), 'export const v = 0;\n');
    await git(checkout, 'add', '.');
    await git(checkout, 'commit', '-m', 'initial');
  }
  const headCommit = await git(checkout, 'rev-parse', 'HEAD');

  let attachment = RuntimeAttachmentSchema.parse({
    projectId: 'project',
    workspaceId: 'workspace',
    machineId: 'machine',
    attachmentId: 'fence-att',
    generation: 0,
    checkout: { kind: 'shared', branch: 'main' },
    state: 'attaching',
    capabilities: ['read', 'write', 'edit', 'checkpoint', 'bash'],
    updatedAt: new Date().toISOString(),
  });
  let checkpoint: RuntimeSnapshotCommitInput['checkpoint'] | null = opts?.reopen?.checkpoint ?? null;
  const commits: Array<{ candidate: RuntimeSnapshotCommitInput['checkpoint']; previous: string | null; files: Record<string, string> }> = [];
  let triggerWatch: ((path: string) => Promise<void>) | null = null;
  const readTreeFiles = async (commit: string): Promise<Record<string, string>> => {
    const paths = (await git(checkout, 'ls-tree', '-r', '--name-only', commit)).split('\n').filter(Boolean);
    const out: Record<string, string> = {};
    for (const p of paths) out[p] = await git(checkout, 'show', `${commit}:${p}`);
    return out;
  };

  class LocalCloud extends CloudRuntimeClient {
    override async call<S extends z.ZodType>(operation: ControlOperation, _payload: Record<string, unknown>, schema: S): Promise<z.output<S>> {
      if (operation === 'runtime.assignments') {
        return schema.parse({ assignments: [{ grant: { attachment, executionSecret: 'secret' }, source: null, checkpoint }] });
      }
      if (operation === 'runtime.attachment.ready') {
        attachment = { ...attachment, state: 'ready' };
        return schema.parse({ attachment });
      }
      if (operation === 'runtime.heartbeat') return schema.parse({ attachment });
      throw new Error(`Unexpected operation: ${operation}`);
    }
  }

  class LocalGitRemote extends ArtifactsGitRemote {
    override async publishCheckpoint() {}
    override async fetchCheckpoint(input: Parameters<ArtifactsGitRemote['fetchCheckpoint']>[0]) {
      if (input.commit) await opts?.onFetch?.(input.commit);
      await git(input.repositoryPath, 'cat-file', '-e', `${input.commit}^{commit}`);
    }
  }

  const unavailable = async (): Promise<never> => { throw new Error('External service forbidden'); };
  const runtime: MachineExecutorRuntime = await createMachineExecutor({
    environmentRevision: async () => null,
    checkpointEvents: (_root, changed) => { triggerWatch = changed; return () => { triggerWatch = null; }; },
    environmentRoot: join(root, 'runtime'),
    managedSpaceRoot: join(root, 'spaces'),
    machineId: 'machine',
    cloud: new LocalCloud({ baseUrl: 'https://fence.invalid', userId: 'account', machineId: 'machine', signingPrivateKey: new Uint8Array(32) }),
    gitRemote: new LocalGitRemote({ credentials: unavailable }),
    prepareAttachment: async () => {},
    lifecycleRetired: async () => false,
    originEnvironment: async () => ({}),
    operations: {
      bash: async (dispatch) => {
        const cmd = (dispatch.args as { command: string }).command;
        const text = (await opts?.onBash?.(checkout, cmd)) ?? 'ok';
        return [{ type: 'text', text }];
      },
    },
    commitSnapshot: async (_local, candidate, previous) => {
      const files = await readTreeFiles(candidate.worktreeCommit);
      commits.push({ candidate, previous, files });
      const accepted = opts?.onCommit ? await opts.onCommit(candidate, previous, checkout) : candidate;
      checkpoint = accepted;
      return accepted;
    },
  });
  await runtime.sync();
  return {
    root,
    checkout,
    headCommit,
    runtime,
    commits,
    getCheckpoint: () => checkpoint,
    setCheckpoint: (next: RuntimeSnapshotCommitInput['checkpoint']) => { checkpoint = next; },
    triggerWatch: (p: string) => triggerWatch?.(p),
    dbPath: join(root, 'runtime', 'executor', 'snapshots.sqlite'),
    close: async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); },
  };
}

test('pre-bash and post-bash fences materialize cloud snapshot before bash runs and flush bash edits before bash returns', async () => {
  let seenDuringBash = '';
  const ctx = await setupSyncTest({
    onBash: async (checkout) => {
      seenDuringBash = await Bun.file(join(checkout, 'schema.ts')).text();
      await writeFile(join(checkout, 'schema.ts'), `${seenDuringBash}export const fromBash = true;\n`);
      return 'formatted';
    },
  });
  try {
    // Cloud writes C1 to schema.ts (ahead of machine checkout at C0).
    const cloudSnap = await createSnapshotCommit(ctx.checkout, ctx.headCommit, { 'schema.ts': 'export const v = 1;\n' }, 'cloud write');
    ctx.setCheckpoint(cloudSnap);
    ctx.commits.length = 0;

    const dispatch = RuntimeToolDispatchSchema.parse({
      version: 1,
      projectId: 'project',
      workspaceId: 'workspace',
      machineId: 'machine',
      attachmentId: 'fence-att',
      generation: 0,
      conversationId: 'conv-1',
      conversationKind: 'main',
      taskId: 'task-1',
      requestId: 'req-1',
      attemptId: 'att-1',
      tool: 'bash',
      args: { command: 'bun fmt' },
      snapshot: cloudSnap,
      replay: 'unsafe',
      deadlineAt: new Date(Date.now() + 30_000).toISOString(),
    });
    const result = await ctx.runtime.executor.execute(dispatch, new AbortController().signal);
    expect(result.status).toBe('completed');
    // Pre-bash fence materialized C1 onto disk BEFORE bash ran.
    expect(seenDuringBash).toBe('export const v = 1;\n');
    // Post-bash fence flushed bash's mutation to cloud BEFORE execute() returned.
    expect(ctx.commits.length).toBe(1);
    expect(ctx.commits[0]!.previous).toBe(cloudSnap.worktreeCommit);
    expect(ctx.commits[0]!.files['schema.ts']).toBe('export const v = 1;\nexport const fromBash = true;');
  } finally {
    await ctx.close();
  }
}, 20_000);

test('failed install after accepted cloud merge persists pending_install instead of rewinding committed, and drains on next sync', async () => {
  let failFetchOnce = true;
  let mergedCommitId = '';
  const ctx = await setupSyncTest({
    onFetch: async (commit) => {
      if (commit === mergedCommitId && failFetchOnce) {
        failFetchOnce = false;
        throw new Error('simulated install abort');
      }
    },
    onCommit: async (candidate, _previous, checkout) => {
      // Only return a distinct merged commit once the machine edits schema.ts
      const text = await git(checkout, 'show', `${candidate.worktreeCommit}:schema.ts`);
      if (text.includes('machineEdit')) {
        const merged = await createSnapshotCommit(checkout, candidate.headCommit ?? candidate.worktreeCommit, { 'schema.ts': 'export const v = "merged";\n' }, 'cloud merged');
        mergedCommitId = merged.worktreeCommit;
        return merged;
      }
      return candidate;
    },
  });
  try {
    const initialCommitted = ctx.getCheckpoint()!;
    ctx.commits.length = 0;

    // Trigger a bash write whose post-bash capture commits, cloud returns a merged commit, and install() fails once.
    await writeFile(join(ctx.checkout, 'schema.ts'), 'export const v = "machineEdit";\n');
    const dispatch = RuntimeToolDispatchSchema.parse({
      version: 1,
      projectId: 'project',
      workspaceId: 'workspace',
      machineId: 'machine',
      attachmentId: 'fence-att',
      generation: 0,
      conversationId: 'conv-1',
      conversationKind: 'main',
      taskId: 'task-2',
      requestId: 'req-2',
      attemptId: 'att-2',
      tool: 'bash',
      args: { command: 'true' },
      replay: 'unsafe',
      deadlineAt: new Date(Date.now() + 30_000).toISOString(),
    });
    await ctx.runtime.executor.execute(dispatch, new AbortController().signal);
    expect(ctx.commits.length).toBe(1);
    const uploadedCandidate = ctx.commits[0]!.candidate;
    expect(mergedCommitId).not.toBe('');

    // Verify Fix 4: snapshots.sqlite did NOT rewind `committed` to `uploadedCandidate`, and armed `pending_install`.
    const db = new Database(ctx.dbPath, { readonly: true });
    try {
      const row = db.query<{ committed: string | null; pending_install: string | null }, []>('SELECT committed, pending_install FROM snapshots').get();
      expect(row?.pending_install).not.toBeNull();
      const pendingInstall = JSON.parse(row!.pending_install!) as { from: { worktreeCommit: string }; target: { worktreeCommit: string } };
      expect(pendingInstall.target.worktreeCommit).toBe(mergedCommitId);
      const storedCommitted = JSON.parse(row!.committed!) as { worktreeCommit: string };
      expect(storedCommitted.worktreeCommit).toBe(initialCommitted.worktreeCommit);
      expect(storedCommitted.worktreeCommit).not.toBe(uploadedCandidate.worktreeCommit);
    } finally {
      db.close();
    }

    // Next sync drains pending_install and installs mergedCommitId onto disk without re-uploading a duplicate commit.
    ctx.commits.length = 0;
    await ctx.runtime.sync();
    expect(await Bun.file(join(ctx.checkout, 'schema.ts')).text()).toBe('export const v = "merged";\n');
    expect(ctx.commits.length).toBe(0);

    const dbAfter = new Database(ctx.dbPath, { readonly: true });
    try {
      const row = dbAfter.query<{ committed: string | null; pending_install: string | null }, []>('SELECT committed, pending_install FROM snapshots').get();
      expect(row?.pending_install).toBeNull();
      expect((JSON.parse(row!.committed!) as { worktreeCommit: string }).worktreeCommit).toBe(mergedCommitId);
    } finally {
      dbAfter.close();
    }
  } finally {
    await ctx.close();
  }
}, 20_000);

test('a snapshot journal written before pending_install opens, keeps its committed base and syncs', async () => {
  const first = await setupSyncTest();
  let reopenedRuntime: MachineExecutorRuntime | null = null;
  const worktreeCommit = (stored: string | null) => z.object({ worktreeCommit: z.string() }).parse(JSON.parse(stored ?? 'null')).worktreeCommit;
  try {
    const committed = first.getCheckpoint()!;
    await first.runtime.close();
    // The journal as the previous release wrote it: the same rows under the table without the column.
    const db = new Database(first.dbPath);
    let rows: Array<{ attachment: string; revision: number; pending: string | null; committed: string | null }>;
    try {
      rows = db.query<{ attachment: string; revision: number; pending: string | null; committed: string | null }, []>('SELECT attachment, revision, pending, committed FROM snapshots').all();
      expect(rows).toHaveLength(1);
      expect(worktreeCommit(rows[0]!.committed)).toBe(committed.worktreeCommit);
      db.exec('DROP TABLE snapshots; CREATE TABLE IF NOT EXISTS snapshots (attachment TEXT PRIMARY KEY, revision INTEGER NOT NULL, pending TEXT, committed TEXT)');
      for (const row of rows) db.query('INSERT INTO snapshots(attachment, revision, pending, committed) VALUES(?, ?, ?, ?)').run(row.attachment, row.revision, row.pending, row.committed);
      expect(db.query<{ name: string }, []>('PRAGMA table_info(snapshots)').all().map(column => column.name)).toEqual(['attachment', 'revision', 'pending', 'committed']);
    } finally {
      db.close();
    }

    // Opening it adds the column and keeps the row (its revision is stamped again): the sync on open has nothing to upload.
    const reopened = await setupSyncTest({ reopen: { root: first.root, checkpoint: committed } });
    reopenedRuntime = reopened.runtime;
    expect(reopened.commits).toEqual([]);
    const read = () => {
      const opened = new Database(first.dbPath, { readonly: true });
      try {
        return {
          columns: opened.query<{ name: string }, []>('PRAGMA table_info(snapshots)').all().map(column => column.name),
          rows: opened.query<{ attachment: string; revision: number; pending: string | null; committed: string | null; pending_install: string | null }, []>('SELECT attachment, revision, pending, committed, pending_install FROM snapshots').all(),
        };
      } finally {
        opened.close();
      }
    };
    const upgraded = read();
    expect(upgraded.columns).toEqual(['attachment', 'revision', 'pending', 'committed', 'pending_install']);
    expect(upgraded.rows.map(({ revision: _revision, ...row }) => row)).toEqual(rows.map(({ revision: _revision, ...row }) => ({ ...row, pending_install: null })));
    expect(upgraded.rows[0]!.revision).toBeGreaterThanOrEqual(rows[0]!.revision);

    // An edit then syncs on top of the base the old journal held.
    await writeFile(join(first.checkout, 'schema.ts'), 'export const v = "after upgrade";\n');
    await reopened.runtime.sync();
    expect(reopened.commits).toHaveLength(1);
    expect(reopened.commits[0]!.previous).toBe(committed.worktreeCommit);
    expect(reopened.commits[0]!.files['schema.ts']).toBe('export const v = "after upgrade";');
    const after = read();
    expect(after.rows).toHaveLength(1);
    expect(worktreeCommit(after.rows[0]!.committed)).toBe(reopened.commits[0]!.candidate.worktreeCommit);
    expect(after.rows[0]!.pending).toBeNull();
    expect(after.rows[0]!.pending_install).toBeNull();
  } finally {
    await reopenedRuntime?.close();
    await rm(first.root, { recursive: true, force: true });
  }
}, 20_000);
