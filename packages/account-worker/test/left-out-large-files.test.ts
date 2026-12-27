import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import type { RuntimeGitCheckpoint } from '@gitspace/protocol-runtime';
import { MemoryArtifacts } from '../../runtime-workspace-do/smoke/memory-artifacts.js';
import { SpaceAuthorityDO } from '../src/index.js';

/** Two computers on one workspace: the one that made a large file, and one of a release that installs no file another
 * computer held back. Its next save has none there either, which nobody meant as a deletion. */
const MAKER = 'studio-desktop', OTHER = 'counter-laptop', projectId = 'left-out-project', SIGN = 'sign.psd';
const pointer = (name: string) => `version https://git-lfs.github.com/spec/v1\noid sha256:${name.repeat(64).slice(0, 64)}\nsize 12\n`;
const shop = { '.gitattributes': '*.psd filter=lfs diff=lfs merge=lfs -text\n', 'menu.txt': 'Bread\n' };
type Files = Record<string, string>;

beforeEach(async () => {
  const repository = { id: 'left-out', name: 'left-out', description: null, defaultBranch: 'main', createdAt: '', updatedAt: '', lastPushAt: null, source: null, readOnly: false, remote: 'https://artifacts.invalid/work.git' };
  vi.spyOn(ArtifactsCodeStore.prototype, 'ensureEmptyProject').mockResolvedValue(repository);
  vi.spyOn(ArtifactsCodeStore.prototype, 'forkWorkspace').mockResolvedValue(repository);
  await env.CREDENTIALS.getByName(env.ACCOUNT_ID).bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(49)) });
  for (const id of [MAKER, OTHER]) await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).putMachine({
    id, label: id, state: 'offline', rpcEndpoint: `/tunnel/${id}/rpc`, kind: 'physical', provider: 'physical',
    notes: '', desiredState: 'online', lifecycleRevision: 1, operationId: null, error: null,
  });
  const project = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await project.bootstrap({ id: projectId, name: 'Storefront', repositoryReference: null, baseBranch: 'main', createdBy: MAKER });
  await project.setProjectLifecycle(created.revision, 'active');
});
afterEach(() => { vi.restoreAllMocks(); });

interface At {
  /** Saves `files` as a computer has them on top of the commit of `committed`, from the version it has. Answers the files of the version it is given. */
  save(machineId: string, committed: Files, files: Files, options?: { heldBack?: 'added' | 'modified'; takesLargeFiles?: true }): Promise<Files>;
  /** The workspace starts again; `updated`: from what an earlier release stored. */
  restart(updated: boolean): void;
  /** The version a computer took last becomes the workspace's newest. */
  take(machineId: string): void;
}
async function workspace(workspaceId: string, first: Files, use: (at: At) => Promise<void>): Promise<void> {
  const identity = { projectId, workspaceId };
  await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: workspaceId, branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  const artifacts = await MemoryArtifacts.open(), start = await artifacts.start(workspaceId, first);
  vi.spyOn(ArtifactsCodeStore.prototype, 'initialCheckpoint').mockResolvedValue(start);
  const reach = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => String(input).startsWith('https://artifacts.invalid/') ? artifacts.request(String(input), init) : reach(input, init));
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`), async (_instance: SpaceAuthorityDO, state) => {
    const open = () => new SpaceAuthorityDO(state, { ...env, ARTIFACTS: artifacts.binding });
    let object = open(), newest: RuntimeGitCheckpoint = start, saves = 0;
    const has = new Map<string, RuntimeGitCheckpoint>(), attached = new Map<string, { attachmentId: string; generation: number }>();
    for (const machineId of [MAKER, OTHER]) {
      attached.set(machineId, (await object.runtimeCacheAttachmentRequest({ ...identity, machineId }, { principalId: env.ACCOUNT_ID, via: null, deviceId: null })).attachment);
      has.set(machineId, start);
    }
    await use({
      save: async (machineId, committed, files, { heldBack, takesLargeFiles } = {}) => {
        const at = attached.get(machineId);
        if (!at) throw new Error(`${machineId} is not attached`);
        const { checkpoint, arrive } = await artifacts.machine(committed, files, `${machineId}-${++saves}`);
        await arrive();
        const saved = await object.runtimeSnapshotCommit({
          ...identity, attachmentId: at.attachmentId, generation: at.generation, previousWorktreeCommit: has.get(machineId)?.worktreeCommit ?? null, takesLargeFiles,
          checkpoint: { ...checkpoint, lfs: { objects: [], heldBack: heldBack ? [{ path: SIGN, kind: heldBack }] : [] } },
        });
        newest = saved.checkpoint;
        has.set(machineId, newest);
        expect(newest.conflicts ?? []).toEqual([]);
        const given = await artifacts.files(newest.worktreeCommit);
        // Every file of these is committed, so Git tracks each: the next merge starts from both.
        expect(await artifacts.files(newest.trackedWorktreeCommit)).toEqual(given);
        return given;
      },
      take: machineId => { has.set(machineId, newest); },
      restart: updated => {
        if (updated) for (const table of ['runtime_lfs_held', 'runtime_lfs_given']) state.storage.sql.exec(`DROP TABLE ${table}`);
        object['starts'].settled();
        object = open();
      },
    });
  });
}

for (const [what, before] of [['new', undefined], ['changed', pointer('a')]] as const) describe(`a ${what} large file that was held back and then committed`, () => {
  const old: Files = before === undefined ? shop : { ...shop, [SIGN]: before }, made: Files = { ...shop, [SIGN]: pointer('b') };
  /** The maker saves while it is held back, commits it and saves again; the other computer takes both versions. */
  const committedByMaker = async ({ save, take }: At) => {
    await save(MAKER, old, old, { heldBack: before === undefined ? 'added' : 'modified' });
    take(OTHER);
    expect(await save(MAKER, made, made)).toEqual(made);
    take(OTHER);
  };

  for (const updated of [false, true]) it(`stays when a computer that left it out saves other changes after the workspace ${updated ? 'got this release' : 'restarted'}, and goes when it deletes it after that`, async () => {
    await workspace(`left-out-${what}-${updated ? 'updated' : 'restarted'}`, old, async at => {
      await committedByMaker(at);
      at.restart(updated);
      expect(await at.save(OTHER, made, { ...old, 'menu.txt': 'Buns\n' })).toEqual({ ...made, 'menu.txt': 'Buns\n' });
      // It was given the version with the file: from now on what it does to it is meant.
      expect(await at.save(OTHER, made, { ...old, 'menu.txt': 'Rolls\n' })).toEqual({ ...old, 'menu.txt': 'Rolls\n' });
    });
  });

  it('goes at once when the computer that made it, or one that installs such files, does the same', async () => {
    await workspace(`left-out-${what}-maker`, old, async at => { await committedByMaker(at); expect(await at.save(MAKER, made, old)).toEqual(old); });
    await workspace(`left-out-${what}-newer`, old, async at => { await committedByMaker(at); expect(await at.save(OTHER, made, old, { takesLargeFiles: true })).toEqual(old); });
  });

  it('takes other contents a person gave it on a computer that left it out', async () => {
    await workspace(`left-out-${what}-own`, old, async at => {
      await committedByMaker(at);
      expect(await at.save(OTHER, made, { ...made, [SIGN]: pointer('c') })).toEqual({ ...made, [SIGN]: pointer('c') });
    });
  });
});

it('a large file nobody ever held back is deleted at once', async () => {
  await workspace('never-held', { ...shop, [SIGN]: pointer('a') }, async ({ save }) => { expect(await save(OTHER, { ...shop, [SIGN]: pointer('a') }, shop)).toEqual(shop); });
});
