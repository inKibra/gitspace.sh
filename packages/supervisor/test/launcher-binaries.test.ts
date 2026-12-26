import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { LAUNCHER_BINARIES, LAUNCHER_SOURCE_SHA256 } from '../src/launcher-binaries.js';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

test('the committed launchers were built from the committed source (scripts/build-launcher.ts)', async () => {
  const sources = Buffer.concat(await Promise.all(['launcher.c', 'engine.c'].map(name => readFile(join(import.meta.dir, '../native', name)))));
  expect(sha256(sources)).toBe(LAUNCHER_SOURCE_SHA256);
  for (const binary of Object.values(LAUNCHER_BINARIES)) {
    const bytes = gunzipSync(Buffer.from(binary.gzip, 'base64'));
    expect(sha256(bytes)).toBe(binary.sha256);
    expect(bytes.subarray(0, 4).toString('latin1')).toBe('\x7fELF');
  }
});
