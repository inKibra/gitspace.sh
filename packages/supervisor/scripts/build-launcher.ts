#!/usr/bin/env bun
// Builds `native/launcher.c`, with the `engine.c` it includes, for both Linux architectures with a pinned compiler and writes them, compressed, into
// `src/launcher-binaries.ts`. The output is the same on every Linux x64 computer, so `--check` proves the committed
// binaries come from the committed source.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const ZIG = { name: 'zig-linux-x86_64-0.13.0', sha256: 'd45312e61ebcc48032b77bc4cf7fd6915c11fa16e4aad116b66c9468211230ea' };
const source = join(import.meta.dir, '../native/launcher.c');
const output = join(import.meta.dir, '../src/launcher-binaries.ts');
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function run(argv: string[]): Promise<void> {
  const child = Bun.spawn(argv, { stdout: 'inherit', stderr: 'pipe' });
  const [code, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`${argv[0]} failed:\n${errors}`);
}

if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Build the launcher on Linux x64: the pinned compiler is that platform\'s');
const cache = join(homedir(), '.cache/gitspace/zig', ZIG.sha256);
const compiler = join(cache, ZIG.name, 'zig');
if (!await Bun.file(compiler).exists()) {
  const response = await fetch(`https://ziglang.org/download/0.13.0/${ZIG.name}.tar.xz`);
  if (!response.ok) throw new Error(`Compiler download failed: HTTP ${response.status}`);
  const bytes = await response.bytes();
  if (sha256(bytes) !== ZIG.sha256) throw new Error('Compiler download does not match its pin');
  await mkdir(join(cache, '..'), { recursive: true });
  const staging = await mkdtemp(`${cache}-`);
  await writeFile(join(staging, 'zig.tar.xz'), bytes);
  await run(['tar', '-xf', join(staging, 'zig.tar.xz'), '-C', staging]);
  await rename(staging, cache);
}
const scratch = await mkdtemp(join(homedir(), '.cache/gitspace/launcher-'));
try {
  const binaries: string[] = [];
  for (const [arch, target] of [['x64', 'x86_64-linux-musl'], ['arm64', 'aarch64-linux-musl']] as const) {
    const binary = join(scratch, arch);
    await run([compiler, 'cc', '-target', target, '-static', '-Oz', '-s', '-Wall', '-Wextra', '-Wno-missing-field-initializers', '-o', binary, source]);
    const bytes = await readFile(binary);
    binaries.push(`  ${arch}: {\n    sha256: '${sha256(bytes)}',\n    gzip: '${gzipSync(bytes, { level: 9 }).toString('base64')}',\n  },`);
  }
  const sources = Buffer.concat(await Promise.all([source, join(import.meta.dir, '../native/engine.c')].map(path => readFile(path))));
  const text = `// Written by scripts/build-launcher.ts from native/launcher.c and the engine.c it includes. Do not edit.\n/** SHA-256 of the two sources these were built from, one after the other. */\nexport const LAUNCHER_SOURCE_SHA256 = '${sha256(sources)}';\nexport const LAUNCHER_BINARIES = {\n${binaries.join('\n')}\n} as const;\n`;
  if (process.argv.includes('--check')) {
    if (await readFile(output, 'utf8') !== text) throw new Error('src/launcher-binaries.ts is not what native/launcher.c builds');
    console.log('The committed launchers are what native/launcher.c builds');
  } else await writeFile(output, text);
} finally { await rm(scratch, { recursive: true, force: true }); }
