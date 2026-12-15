#!/usr/bin/env bun
/**
 * Builds the account Worker release and measures its startup: `bun run check:worker-startup [--rounds 13] [--profile file]`.
 *
 * Cloudflare refuses a Worker whose startup (compile plus global-scope evaluation) takes over 1000 ms of CPU, and for
 * one bundle has reported from 0.7 to over 2 times the figure here. That figure is the sum of two medians over
 * interleaved rounds (`worker-startup-profile.mjs`): evaluation in workerd and V8's compile of the release's modules.
 *
 * Thresholds, from this release on the development machine (20 cores, 13 rounds an invocation): 443 to 449 ms over
 * five invocations with the machine idle, median 445; 471 ms with four cores busy; 479 ms with ten; over 600 ms with
 * all twenty. So the figure is a gate only on an otherwise idle machine. Load only adds time: an invocation at or
 * over the warning measures again, three times at most, and the lowest counts.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { buildWorkerRelease, workerMetadataFromWrangler } from '../packages/deployment/src/builders.js';
import { workerManifestSchema } from '../packages/protocol/src/deployment.js';

/** About 20 ms over the idle median. */
const WARNING_MS = 465;
/** About 40 ms over the idle median. */
const FAILURE_MS = 485;
const ATTEMPTS = 3;

const measurementSchema = z.object({ rounds: z.array(z.object({ evaluation: z.number().positive(), compile: z.number().positive() })).min(1) });
type Round = z.infer<typeof measurementSchema>['rounds'][number];

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const upper = sorted[sorted.length >> 1];
  const lower = sorted[(sorted.length - 1) >> 1];
  if (upper === undefined || lower === undefined) throw new Error('No rounds were measured');
  return (lower + upper) / 2;
}

/** One invocation: the two medians, their sum, and the lowest and highest single round. */
interface StartupMeasurement { total: number; evaluation: number; compile: number; lowest: number; highest: number }

function summarize(rounds: readonly Round[]): StartupMeasurement {
  const evaluation = median(rounds.map(round => round.evaluation));
  const compile = median(rounds.map(round => round.compile));
  const sums = rounds.map(round => round.evaluation + round.compile);
  return { total: evaluation + compile, evaluation, compile, lowest: Math.min(...sums), highest: Math.max(...sums) };
}

const { values: options } = parseArgs({ options: { rounds: { type: 'string', default: '13' }, profile: { type: 'string' } } });
const root = resolve(import.meta.dir, '..');
const directory = await mkdtemp(join(tmpdir(), 'gitspace-worker-startup-'));
try {
  const built = await buildWorkerRelease(root, 'startup-check', directory);
  const manifest = workerManifestSchema.parse(JSON.parse(await readFile(built.path, 'utf8')));
  const bundleBytes = manifest.modules.reduce((bytes, module) => module.type === 'esm' ? bytes + module.size : bytes, 0);
  const metadata = await workerMetadataFromWrangler(root);
  const command = [
    'node', join(import.meta.dir, 'worker-startup-profile.mjs'), 'measure', directory, options.rounds,
    metadata.compatibilityDate, metadata.compatibilityFlags.join(','), ...(options.profile ? [resolve(options.profile)] : []),
  ];
  let best: StartupMeasurement | undefined;
  for (let attempt = 1; attempt <= ATTEMPTS && (!best || best.total >= WARNING_MS); attempt += 1) {
    const measuring = Bun.spawn(command, { stdout: 'pipe', stderr: 'inherit' });
    const output = await new Response(measuring.stdout).text();
    if (await measuring.exited !== 0) throw new Error('The startup measurement failed');
    const measured = summarize(measurementSchema.parse(JSON.parse(output)).rounds);
    if (best) console.log(`attempt ${attempt}: ${measured.total.toFixed(1)} ms after ${best.total.toFixed(1)} ms`);
    if (!best || measured.total < best.total) best = measured;
  }
  if (!best) throw new Error('No attempt was measured');
  console.log(`startup: ${best.total.toFixed(1)} ms (evaluation ${best.evaluation.toFixed(1)}, compile ${best.compile.toFixed(1)}, bundle ${(bundleBytes / 1024 / 1024).toFixed(2)} MiB)`);
  console.log(`spread: rounds of ${options.rounds} between ${best.lowest.toFixed(1)} and ${best.highest.toFixed(1)} ms; 1-minute load ${loadavg()[0]?.toFixed(1)}; warns from ${WARNING_MS} ms, fails from ${FAILURE_MS} ms`);
  if (best.total >= FAILURE_MS) {
    console.log(`FAIL: startup is at or over ${FAILURE_MS} ms. On an idle machine, find what a new import builds at startup (--profile writes a CPU profile) and build it on first use.`);
    process.exitCode = 1;
  } else if (best.total >= WARNING_MS) {
    console.log(`WARNING: startup is at or over ${WARNING_MS} ms.`);
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
