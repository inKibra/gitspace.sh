import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ed25519 } from '@noble/curves/ed25519.js';
import { accountIdOf } from '../src/install/config.js';
import { generateKeys, parseRecoveryKey, recoveryKeyOf, rootPublicKeyOf } from '../src/install/keygen.js';

const directory = await mkdtemp(join(tmpdir(), 'install-keygen-'));
afterAll(() => rm(directory, { recursive: true, force: true }));

describe('keygen', () => {
  it('writes the recovery key to a new owner-only file and returns only public material', async () => {
    const path = join(directory, 'recovery-key');
    const keys = await generateKeys(path);
    const written = await readFile(path, 'utf8');
    expect(written).toMatch(/^gsr_[A-Za-z0-9_-]{43}\n$/u);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const privateKey = parseRecoveryKey(written);
    expect(keys).toEqual({ rootPublicKey: rootPublicKeyOf(privateKey), accountId: accountIdOf(keys.rootPublicKey), recoveryKeyFile: path });
    expect(Buffer.from(keys.rootPublicKey, 'base64')).toEqual(Buffer.from(ed25519.getPublicKey(privateKey)));
    expect(JSON.stringify(keys)).not.toContain(written.trim().slice(4));
  });

  it('refuses to replace an existing file', async () => {
    const path = join(directory, 'kept');
    await writeFile(path, 'kept\n');
    await expect(generateKeys(path)).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe('kept\n');
  });

  it('prints no secret from the CLI', async () => {
    const path = join(directory, 'cli-key');
    const child = Bun.spawn(['bun', join(import.meta.dir, '../src/install-cli.ts'), 'keygen', '--out', path], { stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited).toBe(0);
    const secret = (await readFile(path, 'utf8')).trim();
    expect(`${stdout}${stderr}`).not.toContain(secret.slice(4));
    expect(Object.keys(JSON.parse(stdout)).sort()).toEqual(['accountId', 'recoveryKeyFile', 'rootPublicKey']);
  });

  it.each([
    ['the wrong prefix', `gsk_${'A'.repeat(43)}`],
    ['too short', `gsr_${'A'.repeat(42)}`],
    ['a non-canonical last character', `gsr_${'A'.repeat(42)}B`],
  ])('refuses a recovery key with %s', (_name, key) => {
    expect(() => parseRecoveryKey(key)).toThrow();
  });

  it('reads back the key it writes', () => {
    const privateKey = Uint8Array.from({ length: 32 }, (_, index) => index);
    expect(parseRecoveryKey(recoveryKeyOf(privateKey))).toEqual(privateKey);
  });
});
