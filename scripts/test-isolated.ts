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

import { readdirSync, statSync } from 'fs';
import { join } from 'path';

const roots = process.argv.slice(2);
if (roots.length === 0) throw new Error('Name the package test directories to run; use bun run test:packages for all packages.');
const searchRoots = roots;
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

console.log(`Running ${files.length} test files in isolated processes (concurrency ${CONCURRENCY})…\n`);

const failed: string[] = [];
let done = 0;

async function runOne(file: string): Promise<void> {
  const proc = Bun.spawn(['bun', 'test', file], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const code = await proc.exited;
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

console.log(`\n${failed.length === 0 ? '\x1b[32m' : '\x1b[31m'}${files.length - failed.length}/${files.length} files passed\x1b[0m`);
if (failed.length > 0) {
  console.log('\nFailed files:');
  for (const f of failed) console.log(`  ${f}`);
  process.exit(1);
}
