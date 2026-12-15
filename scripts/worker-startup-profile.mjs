#!/usr/bin/env node
/**
 * Measures the startup of one built Worker release (a directory holding `worker.manifest.json` and its modules).
 *
 *   node scripts/worker-startup-profile.mjs measure <dir> <rounds> <compatibility date> <flag,flag> [cpuprofile]
 *
 * Each round takes two figures, alternating so machine load reaches both alike:
 * - evaluation: the non-idle time of a CPU profile of importing the main module in workerd, taken as
 *   `wrangler check startup` takes it (a module that imports the release on its first request, profiled over the
 *   inspector) and with the Miniflare and workerd wrangler pins;
 * - compile: V8 compiling every ESM module of the release (`node:vm` `SourceTextModule`) in a fresh Node process, so
 *   no round reads another's compilation cache. workerd compiles each uploaded module before the profile starts.
 * Prints one JSON line, `{ "rounds": [{ "evaluation": ms, "compile": ms }, ...] }`. With a sixth argument the last
 * round's profile is written there, for Chrome DevTools or VS Code.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

function releaseModules(dir) {
  const manifest = JSON.parse(readFileSync(join(dir, 'worker.manifest.json'), 'utf8'));
  return { mainModule: manifest.mainModule, modules: manifest.modules.map(module => ({ ...module, path: join(dir, module.name) })) };
}

function compileMilliseconds(dir) {
  const sources = releaseModules(dir).modules.filter(module => module.type === 'esm').map(module => readFileSync(module.path, 'utf8'));
  const started = performance.now();
  for (const source of sources) new vm.SourceTextModule(source);
  return performance.now() - started;
}

async function evaluationProfile(dir, compatibilityDate, compatibilityFlags) {
  const require = createRequire(import.meta.url);
  const { Miniflare, convertV4MiniflareOptions } = createRequire(require.resolve('wrangler/package.json'))('miniflare');
  const { mainModule, modules } = releaseModules(dir);
  const worker = new Miniflare(convertV4MiniflareOptions({
    name: 'profiler',
    compatibilityDate,
    compatibilityFlags,
    modulesRoot: '/',
    modules: [
      { type: 'ESModule', path: '/startup-profiler.mjs', contents: `export default { async fetch() { await import(${JSON.stringify(mainModule)}); return new Response('ok'); } };` },
      ...modules.map(module => module.type === 'wasm'
        ? { type: 'CompiledWasm', path: `/${module.name}`, contents: readFileSync(module.path) }
        : { type: 'ESModule', path: `/${module.name}`, contents: readFileSync(module.path, 'utf8') }),
    ],
    inspectorPort: 0,
    handleStructuredLogs: () => {},
  }));
  try {
    await worker.ready;
    const inspector = new WebSocket(new URL('/core:user:profiler', (await worker.getInspectorURL()).href));
    await new Promise((resolve, reject) => {
      inspector.addEventListener('open', resolve, { once: true });
      inspector.addEventListener('error', () => reject(new Error('The workerd inspector refused the connection')), { once: true });
    });
    const replies = new Map();
    inspector.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      replies.get(message.id)?.(message);
    });
    let sent = 0;
    const command = method => new Promise((resolve, reject) => {
      const id = ++sent;
      replies.set(id, message => message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve(message.result));
      inspector.send(JSON.stringify({ id, method }));
    });
    await command('Profiler.enable');
    await command('Profiler.start');
    const response = await worker.dispatchFetch('https://startup.invalid/');
    const body = await response.text();
    if (!response.ok) throw new Error(`The release failed to start (${response.status}): ${body.slice(0, 2_000)}`);
    const { profile } = await command('Profiler.stop');
    inspector.close();
    return profile;
  } finally {
    await worker.dispose();
  }
}

function activeMilliseconds(profile) {
  const names = new Map(profile.nodes.map(node => [node.id, node.callFrame.functionName]));
  let microseconds = 0;
  profile.timeDeltas.forEach((delta, index) => {
    if (names.get(profile.samples[index]) !== '(idle)') microseconds += delta;
  });
  return microseconds / 1_000;
}

const [mode, dir, ...rest] = process.argv.slice(2);
if (mode === 'compile') {
  console.log(compileMilliseconds(dir));
} else if (mode === 'measure') {
  const [rounds, compatibilityDate, compatibilityFlags, profilePath] = rest;
  const measured = [];
  for (let round = 0; round < Number(rounds); round += 1) {
    const profile = await evaluationProfile(dir, compatibilityDate, compatibilityFlags.split(',').filter(Boolean));
    const compile = Number(execFileSync(process.execPath, ['--experimental-vm-modules', '--no-warnings', fileURLToPath(import.meta.url), 'compile', dir], { encoding: 'utf8' }));
    measured.push({ evaluation: activeMilliseconds(profile), compile });
    if (profilePath && round === Number(rounds) - 1) writeFileSync(profilePath, JSON.stringify(profile));
  }
  console.log(JSON.stringify({ rounds: measured }));
} else {
  console.error('usage: worker-startup-profile.mjs measure <dir> <rounds> <compatibility date> <flag,flag> [cpuprofile]');
  process.exit(2);
}
