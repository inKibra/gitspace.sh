import { afterAll, describe, expect, it } from 'bun:test';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMoveCli, sourceDeploy } from '../src/move-cli.js';

const directory = await mkdtemp(join(tmpdir(), 'account-move-cli-'));
afterAll(() => rm(directory, { recursive: true, force: true }));

const COMMIT = '4'.repeat(40), PREFIX = `defaults/releases/${COMMIT}`;
const stored = (name: string, digit: string) => ({ key: `${PREFIX}/${name}`, sha256: digit.repeat(64), size: 9 });
const image = `registry.riverbend.test/gitspace@sha256:${'d'.repeat(64)}`;
const release = {
  schemaVersion: 1, commit: COMMIT,
  worker: {
    commit: COMMIT, version: COMMIT, manifest: stored('worker.manifest.json', 'a'),
    metadata: { mainModule: 'worker.mjs', compatibilityDate: '2026-08-27', compatibilityFlags: [], durableObjects: [], resources: [{ name: 'ACCOUNT_ID', source: 'account-id' }], migrations: [] },
  },
  frontend: { commit: COMMIT, files: [{ ...stored('frontend/index.html', 'b'), path: 'index.html', contentType: 'text/html' }] },
  image: { commit: COMMIT, image, provenance: stored('image-provenance.json', 'c') }, machines: [],
};

describe('account-move', () => {
  it('makes an operator key in a new owner-only file and prints its public half only', async () => {
    const path = join(directory, 'move-key'), said: string[] = [];
    await runMoveCli(['key', '--out', path], line => said.push(line));
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(said).toEqual([expect.stringMatching(/^ACCOUNT_MOVE_KEY=[A-Za-z0-9+/]{43}=$/u)]);
    expect(said[0]).not.toContain((await readFile(path, 'utf8')).trim());
    await expect(runMoveCli(['key', '--out', path], () => {})).rejects.toThrow();
  });

  it('refuses a key others can read, and says nothing of it', async () => {
    const path = join(directory, 'shared-key'), key = Buffer.alloc(32, 9).toString('base64url');
    await writeFile(path, key);
    await chmod(path, 0o644);
    const failure = await runMoveCli(['plan', '--from', 'https://a.riverbend.test', '--to', 'https://b.riverbend.test', '--key', path], () => {}).then(() => '', (error: unknown) => String(error));
    expect(failure).toContain('can be read by others');
    expect(failure).not.toContain(key);
  });

  it('prints the deploy of a published release unchanged but for the key', () => {
    const account = `u-${'5'.repeat(32)}`;
    expect(sourceDeploy(release, account, 'public-half')).toEqual({
      accountId: account, sha: COMMIT, manifestKey: `users/${account}/channel/${PREFIX}/worker.manifest.json`, manifestHash: `sha256:${'a'.repeat(64)}`,
      metadata: { ...release.worker.metadata, resources: [{ name: 'ACCOUNT_ID', source: 'account-id' }, { name: 'ACCOUNT_MOVE_KEY', source: 'literal', value: 'public-half' }] },
    });
  });
});
