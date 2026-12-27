import { lfsBytes, readLfs } from './git-lfs-fixture.js';
import { env, SELF, runInDurableObject } from 'cloudflare:test';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { createSignedControlRequest, credentialProtocolBase64 } from '@gitspace/protocol';
import { GitLfsKeptSchema, GitLfsObjectSchema, type GitLfsObject, type GitLfsSnapshot } from '@gitspace/protocol-workspace';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { AccountGitLfsStore } from '../src/git-lfs-store.js';
import { tenantStore } from '../src/tenant-store.js';
import { giveWork, listComputers } from './machines.js';

async function fixture() {
  const userId = env.ACCOUNT_ID;
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(7)) });
  const signingPrivateKey = new Uint8Array(32).fill(53);
  for (const machineId of ['writer', 'other-writer', 'storage-only']) await vault.registerManagedDevice({ userId, machineId, signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(signingPrivateKey)), exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(new Uint8Array(32).fill(9))), capabilities: machineId === 'storage-only' ? ['storage.access'] : ['space.control', 'storage.access'] });
  await listComputers(['writer', 'other-writer', 'storage-only']);
  const projectId = crypto.randomUUID();
  const authority = env.PROJECT_AUTHORITY.getByName(`${userId}:${projectId}`);
  await authority.bootstrap({ id: projectId, name: 'LFS control', repositoryReference: 'https://origin.invalid/repo.git', baseBranch: 'main', createdBy: 'writer' });
  await giveWork('writer', projectId);
  const request = (machineId: string, operation: 'lfs.pin' | 'lfs.release' | 'lfs.keep', payload: Record<string, unknown>) => SELF.fetch('https://auth.test/v1/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(createSignedControlRequest({ userId, machineId, operation, payload, signingPrivateKey })) });
  return { userId, signingPrivateKey, projectId, authority, request };
}

describe('authenticated LFS publication controls', () => {
  it('requires project authority and space-control capability, and isolates publisher release identities', async () => {
    const { userId, projectId, authority, request } = await fixture();
    const bytes = new TextEncoder().encode('publisher scoped payload');
    const oid = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
    const object = GitLfsObjectSchema.parse({ oid, size: bytes.length });
    const pin = { projectId, publicationId: 'capture', objects: [object] };
    expect((await request('storage-only', 'lfs.pin', pin)).ok).toBe(false);
    expect((await request('writer', 'lfs.pin', { ...pin, projectId: 'missing-project' })).ok).toBe(false);
    expect((await request('writer', 'lfs.pin', pin)).ok).toBe(true);
    const store = new AccountGitLfsStore(tenantStore(env), projectId, object => authority.lfsPin({ publicationId: 'writer:capture', objects: [object] }));
    await store.put(object, lfsBytes(bytes));
    expect((await request('other-writer', 'lfs.release', { projectId, publicationId: 'capture' })).ok).toBe(true);
    expect(await readLfs(store, object)).toEqual(bytes);
    expect((await request('writer', 'lfs.release', { projectId, publicationId: 'capture' })).ok).toBe(true);
  });

  it('rejects uploads without a prior durable publication pin or under another digest, and cross-project reads', async () => {
    const { userId, signingPrivateKey, projectId } = await fixture();
    const oid = 'a'.repeat(64);
    const key = `lfs/projects/${projectId}/objects/${oid}`;
    const upload = (hash: string) => {
      const put = createSignedControlRequest({ userId, machineId: 'writer', operation: 'data.put', payload: { key, hash, size: 1 }, signingPrivateKey });
      return SELF.fetch(`https://auth.test/v1/data/${key}`, { method: 'PUT', headers: { 'x-gitspace-control': btoa(JSON.stringify(put)), 'content-length': '1' }, body: new Uint8Array([1]) });
    };
    const unpinned = await upload(`sha256:${oid}`);
    expect(unpinned.status).toBe(409);
    expect(await unpinned.json()).toMatchObject({ error: { code: 'LFS_PUBLICATION_REQUIRED' } });
    expect(await (await upload(`sha256:${'b'.repeat(64)}`)).json()).toMatchObject({ error: { code: 'INVALID_OBJECT_METADATA' } });
    const missingKey = `lfs/projects/missing-project/objects/${oid}`;
    const get = createSignedControlRequest({ userId, machineId: 'writer', operation: 'data.get', payload: { key: missingKey }, signingPrivateKey });
    expect((await SELF.fetch(`https://auth.test/v1/data/${missingKey}`, { headers: { 'x-gitspace-control': btoa(JSON.stringify(get)) } })).status).toBe(403);
  });

  it('keeps the newest state of a large file nobody committed, and lets go of it when nothing names it any more', async () => {
    const { userId, signingPrivateKey, projectId, authority, request } = await fixture();
    const objectOf = async (contents: string) => {
      const bytes = new TextEncoder().encode(contents);
      const oid = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
      return { bytes, object: GitLfsObjectSchema.parse({ oid, size: bytes.length }) };
    };
    const [day, night, lit] = [await objectOf('by day'), await objectOf('by night'), await objectOf('by night, lit')];
    const keep = async (...objects: GitLfsObject[]) => GitLfsKeptSchema.parse(z.object({ value: z.unknown() }).parse(await (await request('writer', 'lfs.keep', { projectId, workspaceId: 'timers', repoId: 'origin', objects })).json()).value);
    const upload = ({ bytes, object }: { bytes: Uint8Array<ArrayBuffer>; object: GitLfsObject }) => {
      const key = `lfs/projects/${projectId}/objects/${object.oid}`;
      const put = createSignedControlRequest({ userId, machineId: 'writer', operation: 'data.put', payload: { key, hash: `sha256:${object.oid}`, size: object.size }, signingPrivateKey });
      return SELF.fetch(`https://auth.test/v1/data/${key}`, { method: 'PUT', headers: { 'x-gitspace-control': btoa(JSON.stringify(put)), 'content-length': String(object.size) }, body: bytes });
    };
    let saves = 0;
    /** A save of the workspace `timers` with these large files; then whatever it made superfluous is gone. */
    const save = async (objects: GitLfsSnapshot['objects'], workspaceId = 'timers') => {
      const uncommitted = objects.filter(object => object.source === 'r2' && object.uncommitted);
      await authority.lfsRetain({ snapshotId: `runtime:${workspaceId}:${++saves}`, workspaceId, kind: 'runtime', objects }, uncommitted);
      await runInDurableObject(authority, instance => instance.looseLfsRemoval());
    };
    const store = new AccountGitLfsStore(tenantStore(env), projectId, async () => {});
    const stored = async () => Promise.all([day, night, lit].map(({ object }) => store.has(object)));
    const fresh = ({ object }: { object: GitLfsObject }) => ({ ...object, source: 'r2' as const, uncommitted: true as const });

    expect((await upload(day)).status).toBe(409);
    expect(await keep(day.object)).toEqual({ kept: [day.object], stored: [] });
    expect((await upload(day)).ok).toBe(true);
    expect(await keep(day.object)).toEqual({ kept: [day.object], stored: [day.object] });
    await save([fresh(day)]);
    expect([await stored(), await authority.uncommittedLfsBytes()]).toEqual([[true, false, false], day.object.size]);
    // The machine names nothing any more, the version does.
    await keep(); await save([fresh(day)]);
    expect(await stored()).toEqual([true, false, false]);

    // The next state takes its place, and a commit keeps what it holds for good.
    await keep(night.object); await upload(night); await save([fresh(night)]);
    expect(await stored()).toEqual([false, true, false]);
    await save([{ ...night.object, source: 'r2' }]);
    await keep(lit.object); await upload(lit); await save([{ ...night.object, source: 'r2' }, fresh(lit)]);
    await save([]);
    expect([await stored(), await authority.uncommittedLfsBytes()]).toEqual([[false, true, false], 0]);

    // What one workspace lets go of stays while another names it, and goes with the last.
    await keep(lit.object); await upload(lit);
    await save([fresh(lit)], 'window');
    await keep(); await save([]);
    expect(await stored()).toEqual([false, true, true]);
    await save([], 'window');
    expect(await stored()).toEqual([false, true, false]);
  });

  it('makes no more room than a project has', async () => {
    const { projectId, authority, request } = await fixture();
    const GB = 1024 ** 3;
    const object = (letter: string, gigabytes: number) => GitLfsObjectSchema.parse({ oid: letter.repeat(64), size: gigabytes * GB });
    const keep = async (workspaceId: string, objects: GitLfsObject[]) => (await authority.lfsKeep({ workspaceId, owner: 'writer:origin', objects })).kept.map(({ oid }) => oid[0]);
    expect(await keep('timers', [object('a', 6), object('b', 5), object('c', 4)])).toEqual(['a', 'c']);
    // The other workspace has what is there already for nothing, and no room for more.
    expect(await keep('window', [object('d', 1), object('a', 6)])).toEqual(['a']);
    expect(await keep('timers', [object('d', 4), object('e', 1)])).toEqual(['d']);
    expect((await request('storage-only', 'lfs.keep', { projectId, workspaceId: 'timers', repoId: 'origin', objects: [] })).ok).toBe(false);
  });
});
