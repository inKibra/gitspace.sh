#!/usr/bin/env bun
/**
 * Isolated test runner.
 *
 * Bun's `mock.module` is process-GLOBAL and is evaluated for every test file
 * before any test runs, and `mock.restore()` does NOT undo it (verified on
 * 1.3.14). So a handful of suites that register partial module mocks
 * (../config, ../git, ../paths) silently clobber those modules for every
 * sibling suite in the same `bun test` run — ~47 spurious failures that all
 * vanish when each file runs alone.
 *
 * This runner executes each test file in its OWN `bun test` process, with
 * bounded concurrency, and aggregates results. `bun test` (one process)
 * stays available for fast local iteration; CI uses `bun run test` for a
 * clean, leak-free signal.
 *
 * Usage: bun scripts/test-isolated.ts pathPrefix [pathPrefix ...]
 */

import { mkdirSync, readdirSync, rmSync, statSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

const roots = process.argv.slice(2);
if (roots.length === 0) throw new Error('Name the package test directories to run; use bun run test:packages for all packages.');
// A package's own script names its folder first, so files named after it (`bun run test test/one.test.ts`) are all that runs.
const named = roots.filter(root => /\.test\.tsx?$/u.test(root));
const searchRoots = named.length > 0 ? named : roots;
const CONCURRENCY = Math.max(2, Math.min(8, (navigator.hardwareConcurrency ?? 4) - 1));

function findTests(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git') continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) findTests(full, out);
    else if (entry.endsWith('.test.ts') || entry.endsWith('.test.tsx')) out.push(full);
  }
}

const files: string[] = [];
for (const r of searchRoots) {
  try { statSync(r).isDirectory() ? findTests(r, files) : files.push(r); } catch { /* skip */ }
}
files.sort();

if (files.length === 0) {
  console.error('No test files found under', searchRoots.join(', '));
  process.exit(1);
}

// The tests' home folder: whoever runs them has real logins in theirs (`test-home.ts`). It is not in /tmp, which a
// workspace's sandbox replaces, and its path is short, for the socket files under it. One whose run was killed goes with
// the next run.
const own = homedir(), HOMES = '.gst-';
for (const name of readdirSync(own).filter(entry => entry.startsWith(HOMES))) {
  try { process.kill(Number(name.slice(HOMES.length)), 0); }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ESRCH') rmSync(join(own, name), { recursive: true, force: true }); }
}
const home = join(own, `${HOMES}${process.pid}`);
mkdirSync(home, { mode: 0o700 });
function removeHome(): void { rmSync(home, { recursive: true, force: true, maxRetries: 3 }); }
const env = {
  ...process.env, HOME: home, GITSPACE_TEST_HOME: home,
  // Programs GitSpace downloads, which hold nothing of anybody's.
  GITSPACE_NATIVE_CACHE: process.env.GITSPACE_NATIVE_CACHE ?? join(own, '.cache/gitspace/native'),
  GITSPACE_CONTAINER_PROGRAMS: process.env.GITSPACE_CONTAINER_PROGRAMS ?? join(own, '.cache/gitspace/container-programs'),
};
// As on every machine: GitSpace needs Git LFS set up for the user it runs as.
Bun.spawnSync(['git', 'lfs', 'install', '--skip-repo'], { env, stdout: 'ignore', stderr: 'inherit' });
const running = new Set<{ kill(): void }>();
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => { for (const proc of running) proc.kill(); removeHome(); process.exit(1); });

console.log(`Running ${files.length} test files in isolated processes (concurrency ${CONCURRENCY})…\n`);

const failed: string[] = [];
let done = 0;

async function runOne(file: string): Promise<void> {
  const proc = Bun.spawn(['bun', 'test', file], {
    stdout: 'pipe',
    stderr: 'pipe',
    env,
  });
  running.add(proc);
  const code = await proc.exited;
  running.delete(proc);
  done += 1;
  const tag = `[${done}/${files.length}]`;
  if (code === 0) {
    console.log(`${tag} \x1b[32mPASS\x1b[0m ${file}`);
  } else {
    failed.push(file);
    const err = await new Response(proc.stderr).text();
    console.log(`${tag} \x1b[31mFAIL\x1b[0m ${file}`);
    // Each failed test, and each error with its whole message, up to its stack: a build's reason stands below the line
    // that says it failed.
    const lines: string[] = [];
    let message = false;
    for (const line of err.split('\n')) {
      const test = /^\(fail\)/.test(line);
      if (/^error:/i.test(line)) message = true;
      else if (test || /^\s+at /.test(line)) message = false;
      if (test || (message && line.trim())) lines.push(line.trimEnd());
    }
    for (const line of lines.slice(0, 200)) console.log(`        ${line}`);
    if (lines.length > 200) console.log(`        … ${lines.length - 200} more lines: run this file alone`);
  }
}

// Bounded-concurrency worker pool.
const queue = [...files];
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    for (;;) {
      const f = queue.shift();
      if (!f) return;
      await runOne(f);
    }
  }),
);

removeHome();
console.log(`\n${failed.length === 0 ? '\x1b[32m' : '\x1b[31m'}${files.length - failed.length}/${files.length} files passed\x1b[0m`);
if (failed.length > 0) {
  console.log('\nFailed files:');
  for (const f of failed) console.log(`  ${f}`);
  process.exit(1);
}
