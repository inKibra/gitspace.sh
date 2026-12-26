import { testGateway } from './gateway-support.js';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { createTrashReaper, discoverDiskCheckouts, moveToTrash, trickleRemoveTree } from '../src/checkout-gc.js';
import { ArtifactsGitRemote } from '../src/artifacts-git-remote.js';
import type { ControlOperation } from '@gitspace/protocol/credential-vault';
import { CloudRuntimeClient } from '../src/cloud-runtime-client.js';
import { createMachineExecutor } from '../src/runtime-executor.js';
import { workspaceTempDir } from '@gitspace/runtime-machine';

const roots: string[] = [];
const scratch = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gitspace-gc-test-'));
  roots.push(dir);
  return dir;
};

afterEach(async () => {
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

describe('checkout-gc', () => {
  test('discoverDiskCheckouts finds project/workspace directories and ignores dotfiles/.trash', async () => {
    const base = await scratch();
    const spaces = join(base, 'spaces');
    await mkdir(join(spaces, 'proj-a', 'ws-1'), { recursive: true });
    await mkdir(join(spaces, 'proj-a', 'ws-2'), { recursive: true });
    await mkdir(join(spaces, '.hidden', 'ws-ignored'), { recursive: true });
    await mkdir(join(spaces, 'proj-b', '.dot'), { recursive: true });
    await writeFile(join(spaces, 'proj-a', 'stray-file'), 'x');

    const found = await discoverDiskCheckouts(spaces);
    expect(found.map((c) => `${c.projectId}/${c.workspaceId}`).sort()).toEqual(['proj-a/ws-1', 'proj-a/ws-2']);
  });

  test('moveToTrash atomically moves a directory into the trash and trickleRemoveTree drains nested files in batches', async () => {
    const base = await scratch();
    const src = join(base, 'spaces', 'proj', 'ws-old');
    const trash = join(base, '.trash');
    for (let i = 0; i < 4; i++) {
      const sub = join(src, 'node_modules', `pkg-${i}`);
      await mkdir(sub, { recursive: true });
      for (let j = 0; j < 6; j++) await writeFile(join(sub, `file-${j}.js`), 'export {};');
    }

    const moved = await moveToTrash(src, [trash], 'ws-old');
    expect(typeof moved).toBe('string');
    expect(moved).not.toBe('cross-device');
    expect(await stat(src).then(() => true, () => false)).toBe(false);
    expect(await stat(moved as string).then(() => true, () => false)).toBe(true);

    const removed = await trickleRemoveTree(moved as string, {
      batchSize: 5,
      pauseMs: 1,
      loadBackoffMs: 0,
    });
    expect(removed).toBeGreaterThanOrEqual(24);
    expect(await stat(moved as string).then(() => true, () => false)).toBe(false);
  });

  test('trickleRemoveTree respects load gate and AbortSignal', async () => {
    const base = await scratch();
    const dir = join(base, 'busy');
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < 12; i++) await writeFile(join(dir, `f-${i}`), 'x');

    let calls = 0;
    const controller = new AbortController();
    const removed = await trickleRemoveTree(dir, {
      batchSize: 3,
      pauseMs: 1,
      loadRatio: 0.5,
      loadBackoffMs: 5,
      emergencyDiskRatio: 1.0, // never bypass load gate in this test
      cpuCount: 4,
      readLoad1m: () => {
        calls += 1;
        if (calls >= 3) controller.abort();
        return 10; // above 4 * 0.5 = 2 -> triggers backoff
      },
      signal: controller.signal,
    });
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(removed).toBeLessThan(12);
  });

  test('createTrashReaper drains checkout and workspace temp trash, and leaves what GitSpace did not put there', async () => {
    const base = await scratch();
    const checkoutTrash = join(base, 'checkout-trash');
    const tmpRoot = join(base, 'tmp-root');
    const tmpTrash = join(tmpRoot, 'trash');
    const wsTmp = workspaceTempDir('ws-123', tmpRoot);
    await mkdir(wsTmp, { recursive: true });
    await writeFile(join(wsTmp, 'otp.tmp'), '482910');
    const wsCheckout = join(base, 'spaces', 'p', 'ws-123');
    await mkdir(wsCheckout, { recursive: true });
    await writeFile(join(wsCheckout, 'index.ts'), 'console.log(1);');

    await moveToTrash(wsCheckout, [checkoutTrash], 'ws-123');
    await moveToTrash(wsTmp, [tmpTrash], 'ws-123');
    await writeFile(join(checkoutTrash, 'holiday.jpg'), 'a person\'s own');
    // A trash folder reached through a link is not one GitSpace made.
    const linked = join(base, 'linked-trash'), theirs = join(base, 'theirs');
    await mkdir(join(theirs, '1766700000000-ws-9-0a1b2c3d'), { recursive: true });
    await symlink(theirs, linked);

    const reaper = createTrashReaper([checkoutTrash, tmpTrash, linked], { batchSize: 10, pauseMs: 0, loadBackoffMs: 0 });
    reaper.kick();
    await reaper.idle();

    expect(await readdir(checkoutTrash)).toEqual(['holiday.jpg']);
    expect(await readdir(theirs)).toHaveLength(1);
    expect(await readdir(tmpTrash)).toEqual([]);
  });

  test('an archived checkout the journal does not know is kept with its TMPDIR and logged, even when archived checkouts are force-retired', async () => {
    const base = await scratch();
    const spacesRoot = join(base, 'spaces');
    const tmpRoot = join(base, 'ws-tmp');
    const orphanCheckout = join(spacesRoot, 'proj-1', 'ws-archived-orphan');
    const liveCheckout = join(spacesRoot, 'proj-1', 'ws-still-active');
    const orphanTmp = workspaceTempDir('ws-archived-orphan', tmpRoot);
    const liveTmp = workspaceTempDir('ws-still-active', tmpRoot);
    await mkdir(orphanCheckout, { recursive: true });
    await writeFile(join(orphanCheckout, 'dirty.txt'), 'unsynced local file');
    await mkdir(liveCheckout, { recursive: true });
    await writeFile(join(liveCheckout, 'keep.txt'), 'active');
    await mkdir(orphanTmp, { recursive: true });
    await writeFile(join(orphanTmp, 'temp.bin'), 'junk');
    await mkdir(liveTmp, { recursive: true });
    await writeFile(join(liveTmp, 'live.bin'), 'keep');

    const seenRetiredQuery: Array<{ projectId: string; workspaceId: string }> = [];
    class StubCloud extends CloudRuntimeClient {
      override async call<S extends z.ZodType>(operation: ControlOperation, payload: Record<string, unknown>, schema: S): Promise<z.output<S>> {
        if (operation === 'runtime.assignments') return schema.parse({ assignments: [] });
        if (operation === 'runtime.checkouts.retired') {
          seenRetiredQuery.push(...((payload.checkouts as Array<{ projectId: string; workspaceId: string }>) ?? []));
          return schema.parse({ retired: ['ws-archived-orphan'] });
        }
        throw new Error(`Unexpected operation: ${operation}`);
      }
    }
    class StubRemote extends ArtifactsGitRemote {
      override async publishCheckpoint() {}
      override async fetchCheckpoint() {}
    }

    const runtime = await createMachineExecutor({
    gateway: testGateway,
      environmentRoot: join(base, 'env'),
      managedSpaceRoot: spacesRoot,
      workspaceTmpRoot: tmpRoot,
      forceRetireArchived: true,
      machineId: 'team-1',
      cloud: new StubCloud({ baseUrl: 'https://gc.invalid', userId: 'acct', machineId: 'team-1', signingPrivateKey: new Uint8Array(32) }),
      gitRemote: new StubRemote({ credentials: async () => { throw new Error('unused'); } }),
      environmentRevision: async () => null,
      prepareAttachment: async () => {},
      lifecycleRetired: async () => true,
      commitSnapshot: async (_local, c) => c,
      submoduleEnvironments: async () => [],
    });
    const logged = Promise.withResolvers<string>();
    const warn = spyOn(console, 'warn').mockImplementation((tag: unknown, text: unknown) => { if (tag === '[runtime-retire]') logged.resolve(String(text)); });
    try {
      await runtime.sync();
      expect(await logged.promise).toContain(`kept ${orphanCheckout}`);
      expect(seenRetiredQuery.map((c) => c.workspaceId).sort()).toEqual(['ws-archived-orphan', 'ws-still-active']);
      expect(await Bun.file(join(orphanCheckout, 'dirty.txt')).text()).toBe('unsynced local file');
      expect(existsSync(orphanTmp)).toBe(true);
      expect(existsSync(liveCheckout)).toBe(true);
      expect(existsSync(liveTmp)).toBe(true);
    } finally {
      warn.mockRestore();
      await runtime.close();
    }
  });
});
