import { afterEach, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createExecutableArtifactManifest, nativeHostAbi } from '@gitspace/deployment/manifest';
import { ACCOUNT_WAIT_EVENT } from '../src/account-wait.js';
import { alive } from '../src/machine-process.js';
import { atomicJson, readJson, type MachineSelection, type runMachineUpdate } from '../src/machine-update.js';

const source = (name: string) => pathToFileURL(resolve(import.meta.dir, '../src', name)).href;
const fixtures: Array<{ base: string; root: string; child: Bun.Subprocess }> = [];
const token = 'disposable-update-control';
type Ready = { pid: number; hash: string; url: string };

async function eventually<T>(action: () => Promise<T | null | false>, description: string): Promise<T> {
  const deadline = performance.now() + 20_000;
  while (performance.now() < deadline) {
    const result = await action();
    if (result) return result;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

afterEach(async () => {
  for (const { base, root, child } of fixtures.splice(0)) {
    const update = await readJson<{ pid: number }>(join(root, 'machine-update.json'));
    if (update && alive(update.pid)) {
      process.kill(update.pid, 'SIGTERM');
      await eventually(async () => !alive(update.pid), 'fixture updater shutdown');
    }
    const ready = await readJson<Ready>(join(root, 'host-ready.json'));
    if (ready && alive(ready.pid)) {
      process.kill(ready.pid, 'SIGTERM');
      await eventually(async () => !alive(ready.pid), 'fixture host shutdown');
    }
    if (child.exitCode === null) child.kill('SIGTERM');
    await child.exited;
    await rm(base, { recursive: true, force: true });
  }
});

async function artifact(root: string, label: string, healthy = true, paused = false, path = join(root, 'bundles', label)) {
  await mkdir(path, { recursive: true });
  await writeFile(
    join(path, 'machine-native.json'),
    JSON.stringify({
      version: 2,
      bunVersion: Bun.version,
      abi: nativeHostAbi(),
    }),
  );
  await writeFile(
    join(path, 'host-runtime.js'),
    `
    await Bun.write(process.env.GITSPACE_ENVIRONMENT_ROOT + '/host-code', ${JSON.stringify(label)});
    await import(${JSON.stringify(source('host.ts'))});
  `,
  );
  await writeFile(
    join(path, 'machine-update.js'),
    `
    import { open, appendFile, readlink } from 'node:fs/promises';
    import { runMachineUpdate } from ${JSON.stringify(source('machine-update.ts'))};
    export { runMachineUpdate };
    if (import.meta.main) {
      if (process.env.FIXTURE_UPDATER_ENDS) process.exit(1);
      // On Linux, what this updater writes to the disk is named in \`lifecycle\`, in order with what stops and starts.
      const self = await open(import.meta.path, 'r');
      const files = Object.getPrototypeOf(self), sync = files.sync;
      await self.close();
      if (process.platform === 'linux') files.sync = async function () {
        await appendFile(process.env.GITSPACE_ENVIRONMENT_ROOT + '/lifecycle', 'sync ' + await readlink('/proc/self/fd/' + this.fd) + '\\n');
        return sync.call(this);
      };
      await runMachineUpdate(process.env.FIXTURE_UPDATE_LIMITS ? JSON.parse(process.env.FIXTURE_UPDATE_LIMITS) : undefined);
    }
  `,
  );
  await writeFile(
    join(path, 'machine-bootstrap.js'),
    `
    import { startMachineHost } from ${JSON.stringify(source('machine-bootstrap.ts'))};
    export { startMachineHost };
    if (import.meta.main) await startMachineHost();
  `,
  );
  await writeFile(
    join(path, 'machine.js'),
    `
    import { Database } from 'bun:sqlite';
    import { appendFile } from 'node:fs/promises';
    const { requestMachineUpdate } = await import(${JSON.stringify(source('machine-update.ts'))});
    const root = process.env.GITSPACE_ENVIRONMENT_ROOT;
    // An OS-owned lock rejects overlap but disappears even after SIGKILL.
    const exclusive = new Database(root + '/fixture-writer.sqlite');
    exclusive.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
    await appendFile(root + '/lifecycle', 'start ${label} ' + process.pid + '\\n');
    const db = new Database(root + '/gitspace.db');
    db.exec('CREATE TABLE IF NOT EXISTS retained(value TEXT)');
    db.exec("INSERT INTO retained SELECT 'user-work' WHERE NOT EXISTS (SELECT 1 FROM retained)");
    if (!${healthy}) db.exec("UPDATE retained SET value = 'failed-candidate'");
    let retired = false;
    let stopping = false;
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async (request) => {
      const path = new URL(request.url).pathname;
      if (path === '/__control/retire') { retired = true; return Response.json({ stopMode: 'replace' }); }
      if (path === '/fixture/update') {
        const selection = await request.json();
        setTimeout(() => void requestMachineUpdate(selection, process.env.GITSPACE_HOST_URL, process.env.GITSPACE_CONTROL_TOKEN).catch(async error => {
          await Bun.write(root + '/request-error', String(error));
        }), 0);
        return Response.json({ accepted: true });
      }
      // As the release follower asks its host.
      if (path === '/fixture/launch') return fetch(process.env.GITSPACE_HOST_URL + '/__environment/launch', { method: 'POST', headers: { authorization: 'Bearer ' + process.env.GITSPACE_CONTROL_TOKEN, 'content-type': 'application/json' }, body: await request.text() });
      if (path === '/__control/notice') { await appendFile(root + '/lifecycle', 'notice ' + await request.text() + '\\n'); return Response.json({ received: true }); }
      if (path === '/fixture/state') return Response.json({ label: ${JSON.stringify(label)}, pid: process.pid, value: db.query('SELECT value FROM retained').get().value });
      return new Response('health', { status: ${healthy ? 200 : 503} });
    }});
    process.env.GITSPACE_MACHINE_LOCAL_URL = 'http://127.0.0.1:' + server.port;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      await appendFile(root + '/lifecycle', 'stop ${label} ' + process.pid + ' retired=' + retired + '\\n');
      db.close();
      await server.stop(true);
      exclusive.close();
      process.exit(0);
    };
    process.on('SIGTERM', stop);
    if (${paused}) {
      await Bun.write(root + '/candidate-waiting', String(process.pid));
      await Promise.withResolvers().promise;
    }
    // \`ends-<label>\`: how many of its next starts end; \`unanswered-<label>\`: it waits for the account while that is there.
    const ends = Number(await Bun.file(root + '/ends-${label}').text().catch(() => '0'));
    if (ends > 0) { await Bun.write(root + '/ends-${label}', String(ends - 1)); process.exit(1); }
    while (await Bun.file(root + '/unanswered-${label}').exists()) {
      console.info(JSON.stringify({ event: ${JSON.stringify(ACCOUNT_WAIT_EVENT)}, what: 'the Git identity', why: 'GitSpace is finishing an update', againInMs: 100 }));
      await Bun.sleep(100);
    }
    console.log('GitSpace RPC ready at http://127.0.0.1:' + server.port + '/rpc');
  `,
  );
  await writeFile(join(path, 'machine-worker.js'), `import './machine.js';`);
  const built = await createExecutableArtifactManifest(path, 'machine', nativeHostAbi());
  return {
    selection: { version: 1, path, hash: built.manifest.treeHash, releaseSha: label } satisfies MachineSelection,
    manifestHash: built.manifestHash,
  };
}

/** A disposable machine: its environment root at `<base>/machine`, beside it the place of a computer's
 * `runtime-selection.json` and `runtimes/`. `limits`: its updaters'. */
async function fixture(prepare?: (root: string) => Promise<void>, limits?: Parameters<typeof runMachineUpdate>[0], extra: Record<string, string> = {}) {
  const base = await mkdtemp(join(tmpdir(), 'gitspace-whole-update-'));
  const root = join(base, 'machine');
  await mkdir(root);
  await prepare?.(root);
  const initial = await artifact(root, 'initial');
  const next = await artifact(root, 'next');
  const bad = await artifact(root, 'unhealthy', false);
  await atomicJson(join(root, 'host-selection.json'), initial.selection);
  await atomicJson(join(root, 'machine-selection.json'), initial.selection);
  const environment = {
    // A fixture is a fresh installation, not a successor of the hosting machine.
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GITSPACE_'))),
    GITSPACE_ENVIRONMENT_ROOT: root,
    GITSPACE_HOST_SELECTION: JSON.stringify(initial.selection),
    GITSPACE_BUNDLE_ROOT: root,
    GITSPACE_INITIAL_MACHINE_MANIFEST_HASH: initial.manifestHash,
    GITSPACE_MACHINE_ID: 'disposable-whole-machine',
    GITSPACE_CONTROL_TOKEN: token,
    GITSPACE_RPC_HOST: '127.0.0.1',
    GITSPACE_RPC_PORT: '0',
    GITSPACE_WEB_PORT: '0',
    GITSPACE_RELAY_URL: '',
    GITSPACE_MACHINE_PID_PATH: join(root, 'machine.pid'),
    ...(limits ? { FIXTURE_UPDATE_LIMITS: JSON.stringify(limits) } : {}),
    ...extra,
  };
  const child = Bun.spawn([process.execPath, join(initial.selection.path, 'host-runtime.js')], {
    cwd: root,
    stdout: 'ignore',
    stderr: Bun.file(join(root, 'host.log')),
    env: environment,
  });
  fixtures.push({ base, root, child });
  const ready = await eventually(async () => {
    const value = await readJson<Ready>(join(root, 'host-ready.json'));
    return value?.hash === initial.selection.hash && value;
  }, 'initial complete host');
  return { base, root, initial, next, bad, ready, environment };
}

async function request(ready: Ready, selection: MachineSelection) {
  const response = await fetch(`${ready.url}/fixture/update`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(selection),
  });
  expect(response.ok).toBe(true);
}

it('replaces both host and machine, preserves work, and supports a reverse update', async () => {
  const { root, initial, next, ready } = await fixture();
  await request(ready, next.selection);
  const updated = await eventually(async () => {
    const selected = await readJson<MachineSelection>(join(root, 'host-selection.json'));
    const current = await readJson<Ready>(join(root, 'host-ready.json'));
    return (
      selected?.hash === next.selection.hash &&
      current?.hash === selected.hash &&
      !(await readJson(join(root, 'machine-update.json'))) &&
      current
    );
  }, 'whole release commit and updater exit');
  expect(updated.pid).not.toBe(ready.pid);
  expect(alive(ready.pid)).toBe(false);
  expect(await readFile(join(root, 'host-code'), 'utf8')).toBe('next');
  expect(await (await fetch(`${updated.url}/fixture/state`)).json()).toMatchObject({
    label: 'next',
    value: 'user-work',
  });
  expect(await readFile(join(root, 'lifecycle'), 'utf8')).toContain('retired=true');

  await request(updated, initial.selection);
  const reverted = await eventually(async () => {
    const current = await readJson<Ready>(join(root, 'host-ready.json'));
    return current?.hash === initial.selection.hash && !(await readJson(join(root, 'machine-update.json'))) && current;
  }, 'reverse complete update');
  expect(reverted.pid).not.toBe(ready.pid);
  expect(alive(updated.pid)).toBe(false);
  expect(await readFile(join(root, 'host-code'), 'utf8')).toBe('initial');
  expect(await (await fetch(`${reverted.url}/fixture/state`)).json()).toMatchObject({
    label: 'initial',
    value: 'user-work',
  });
}, 60_000);

it('removes the retired encrypted artifact cache when the host starts, leaving the rest of the environment', async () => {
  const { root } = await fixture(async (root) => {
    await mkdir(join(root, 'cache', 'sealed'), { recursive: true });
    await mkdir(join(root, 'cache', 'plain'), { recursive: true });
    await writeFile(join(root, 'cache', 'sealed', 'a'.repeat(64)), new Uint8Array(45).fill(1));
    await writeFile(join(root, 'cache', 'plain', 'b'.repeat(64)), 'plaintext twin');
  });
  const entries = await readdir(root);
  expect(entries).not.toContain('cache');
  expect(entries).toEqual(expect.arrayContaining(['host-selection.json', 'gitspace.db', 'host-ready.json']));
}, 60_000);

it('restores the whole predecessor and its data after an unhealthy candidate', async () => {
  const { root, initial, bad, ready } = await fixture();
  await request(ready, bad.selection);
  const reverted = await eventually(async () => {
    const failure = await readJson<{ sha: string }>(join(root, 'machine-update-failure.json'));
    const current = await readJson<Ready>(join(root, 'host-ready.json'));
    return (
      failure?.sha === bad.selection.releaseSha &&
      current?.hash === initial.selection.hash &&
      !(await readJson(join(root, 'machine-update.json'))) &&
      current
    );
  }, 'failed candidate rollback');
  expect(reverted.pid).not.toBe(ready.pid);
  expect(await readFile(join(root, 'host-code'), 'utf8')).toBe('initial');
  expect(await (await fetch(`${reverted.url}/fixture/state`)).json()).toMatchObject({
    label: 'initial',
    value: 'user-work',
  });
  const database = new Database(join(root, 'gitspace.db'), { readonly: true });
  try {
    expect(database.query('SELECT value FROM retained').get()).toEqual({ value: 'user-work' });
  } finally {
    database.close();
  }
}, 60_000);

/** The state after an update that went back: the predecessor serves, and what the updater recorded. */
const wentBack = (root: string, initial: MachineSelection, candidate: MachineSelection) => eventually(async () => {
  const failure = await readJson<{ sha: string; error: string; unanswered?: number }>(join(root, 'machine-update-failure.json'));
  const current = await readJson<Ready>(join(root, 'host-ready.json'));
  return failure?.sha === candidate.releaseSha && current?.hash === initial.hash && !(await readJson(join(root, 'machine-update.json'))) && { failure, current };
}, 'the way back');

it('waits past its readiness limit for a candidate the account does not answer yet, and keeps it once it is answered', async () => {
  const { root, next, ready } = await fixture(async (root) => { await writeFile(join(root, 'unanswered-next'), ''); }, { readyMs: 2_000, waitMs: 60_000, againMs: 50 });
  await request(ready, next.selection);
  const waiting = await eventually(() => readJson<{ pid: number; why: string }>(join(root, 'host-waiting.json')), 'the wait');
  expect(waiting.why).toBe('GitSpace is finishing an update');
  // Real time: the updater's readiness limit runs in another process.
  await Bun.sleep(4_000);
  await rm(join(root, 'unanswered-next'));
  const updated = await eventually(async () => {
    const current = await readJson<Ready>(join(root, 'host-ready.json'));
    return current?.hash === next.selection.hash && !(await readJson(join(root, 'machine-update.json'))) && current;
  }, 'commit after the wait');
  expect(updated.pid).toBe(waiting.pid);
  expect(await readJson(join(root, 'host-waiting.json'))).toBeNull();
  expect(await readJson(join(root, 'machine-update-failure.json'))).toBeNull();
}, 60_000);

it('goes back from a candidate that is never answered, and counts how often in a row', async () => {
  const { root, initial, next, ready } = await fixture(async (root) => { await writeFile(join(root, 'unanswered-next'), ''); }, { readyMs: 6_000, waitMs: 100, againMs: 50 });
  await request(ready, next.selection);
  const first = await wentBack(root, initial.selection, next.selection);
  expect(first.failure).toMatchObject({ unanswered: 1, error: 'GitSpace did not answer while the release started: GitSpace is finishing an update' });
  await rm(join(root, 'host-ready.json'));
  await request(first.current, next.selection);
  const second = await wentBack(root, initial.selection, next.selection);
  expect(second.failure.unanswered).toBe(2);
  // Once the release runs, the count is over.
  await rm(join(root, 'unanswered-next'));
  await request(second.current, next.selection);
  await finished(root, next.selection);
  expect(await readJson(join(root, 'machine-update-failure.json'))).toBeNull();
}, 60_000);

it('starts the predecessor again until it runs, when it fails too', async () => {
  const { root, initial, bad, ready } = await fixture(undefined, { readyMs: 20_000, waitMs: 100, againMs: 50 });
  await writeFile(join(root, 'ends-initial'), '3');
  await request(ready, bad.selection);
  const { failure, current } = await wentBack(root, initial.selection, bad.selection);
  expect(failure.unanswered).toBeUndefined();
  expect(await (await fetch(`${current.url}/fixture/state`)).json()).toMatchObject({ label: 'initial', value: 'user-work' });
  expect((await readFile(join(root, 'machine.log'), 'utf8')).match(/"stage":"rollback-again"/gu)).toHaveLength(3);
}, 60_000);

it('stops at once while its machine waits for the account, leaving no process', async () => {
  const { root, ready, initial, environment } = await fixture();
  process.kill(ready.pid, 'SIGTERM');
  await eventually(async () => !alive(ready.pid), 'the first host to stop');
  await writeFile(join(root, 'unanswered-initial'), '');
  const host = Bun.spawn([process.execPath, join(initial.selection.path, 'host-runtime.js')], { cwd: root, env: environment, stdout: 'ignore', stderr: 'ignore' });
  await eventually(async () => (await readJson<{ pid: number }>(join(root, 'host-waiting.json')))?.pid === host.pid, 'the wait');
  const machine = Number((await readFile(join(root, 'lifecycle'), 'utf8')).trim().split('\n').at(-1)?.split(' ')[2]);
  expect(alive(machine)).toBe(true);
  host.kill('SIGTERM');
  await host.exited;
  expect(alive(machine)).toBe(false);
}, 60_000);

it.skipIf(process.platform !== 'linux')('has the candidate\'s files on the disk before it stops the running machine', async () => {
  const { root, next, ready } = await fixture();
  await request(ready, next.selection);
  await eventually(async () => (await readJson<Ready>(join(root, 'host-ready.json')))?.hash === next.selection.hash && !(await readJson(join(root, 'machine-update.json'))), 'the update');
  const lines = (await readFile(join(root, 'lifecycle'), 'utf8')).trim().split('\n');
  const synced = lines.slice(0, lines.findIndex((line) => line.startsWith('stop initial'))).filter((line) => line.startsWith('sync ')).map((line) => line.slice(5));
  const files = (await readdir(next.selection.path)).map((name) => join(next.selection.path, name));
  expect(files.length).toBeGreaterThan(5);
  expect(synced).toEqual(expect.arrayContaining([...files, next.selection.path, `${next.selection.path}.manifest.json`, dirname(next.selection.path)]));
}, 60_000);

/** The host an update has started and whose machine waits for the account, once its updater is killed. */
async function waitsAlone(root: string, phase: 'starting' | 'rollback') {
  const update = await eventually(async () => {
    const pending = await readJson<{ pid: number; phase: string; successorPid?: number }>(join(root, 'machine-update.json'));
    const waiting = await readJson<{ pid: number }>(join(root, 'host-waiting.json'));
    return pending?.phase === phase && pending.successorPid !== undefined && waiting?.pid === pending.successorPid && pending;
  }, 'the wait');
  process.kill(update.pid, 'SIGKILL');
  await eventually(async () => !alive(update.pid), 'the updater to end');
  return update.successorPid!;
}
const finished = (root: string, selection: MachineSelection) => eventually(async () => {
  const current = await readJson<Ready>(join(root, 'host-ready.json'));
  return current?.hash === selection.hash && alive(current.pid) && !(await readJson(join(root, 'machine-update.json'))) && current;
}, 'the update to finish');

it('serves after going back when the updater gave up while the predecessor waited for the account', async () => {
  const { root, initial, next, ready } = await fixture(undefined, { readyMs: 20_000, waitMs: 60_000, againMs: 50 });
  // As a former release does: the candidate ends when it gets no answer, and its updater does not outlast the wait.
  await writeFile(join(root, 'ends-next'), '1');
  await writeFile(join(root, 'unanswered-initial'), '');
  await request(ready, next.selection);
  const host = await waitsAlone(root, 'rollback');
  await rm(join(root, 'unanswered-initial'));
  const current = await finished(root, initial.selection);
  expect(current.pid).toBe(host);
  expect(await (await fetch(`${current.url}/fixture/state`)).json()).toMatchObject({ label: 'initial', value: 'user-work' });
  expect(await readJson<MachineSelection>(join(root, 'host-selection.json'))).toMatchObject(initial.selection);
}, 60_000);

it('finishes an update whose updater ended once the candidate serves', async () => {
  const { root, next, ready } = await fixture(async (root) => { await writeFile(join(root, 'unanswered-next'), ''); });
  await request(ready, next.selection);
  const host = await waitsAlone(root, 'starting');
  await rm(join(root, 'unanswered-next'));
  const current = await finished(root, next.selection);
  expect(current.pid).toBe(host);
  expect(await (await fetch(`${current.url}/fixture/state`)).json()).toMatchObject({ label: 'next', value: 'user-work' });
  expect(await readJson<MachineSelection>(join(root, 'host-selection.json'))).toEqual(next.selection);
  expect(await readJson(join(root, 'machine-update-failure.json'))).toBeNull();
}, 60_000);

it('goes back when the updater ended and the candidate then fails to start', async () => {
  const { root, initial, next, ready } = await fixture(async (root) => { await writeFile(join(root, 'unanswered-next'), ''); });
  await request(ready, next.selection);
  await waitsAlone(root, 'starting');
  const machine = Number((await readFile(join(root, 'lifecycle'), 'utf8')).trim().split('\n').findLast((line) => line.startsWith('start next'))?.split(' ')[2]);
  process.kill(machine, 'SIGKILL');
  const current = await finished(root, initial.selection);
  expect(await (await fetch(`${current.url}/fixture/state`)).json()).toMatchObject({ label: 'initial', value: 'user-work' });
}, 60_000);

it('leaves alone the next update, which another updater is about to take', async () => {
  const { root, next, ready } = await fixture();
  await request(ready, next.selection);
  await finished(root, next.selection);
  const following = { version: 1, pid: 1, phase: 'prepared' };
  await atomicJson(join(root, 'machine-update.json'), following);
  // Real time: the host looks every ten seconds.
  await Bun.sleep(12_000);
  expect(await readJson<typeof following>(join(root, 'machine-update.json'))).toEqual(following);
  await rm(join(root, 'machine-update.json'));
}, 60_000);

/** Asks the host for `selection` as the follower does, then waits until the running machine answers again. */
async function untouched(root: string, ready: Ready, selection: MachineSelection) {
  const launch = await fetch(`${ready.url}/fixture/launch`, { method: 'POST', body: JSON.stringify({ entrypoint: 'machine-daemon', target: 'machine', applies: ['machine'], path: selection.path, hash: selection.hash, sha: selection.releaseSha }) });
  const answer: unknown = await launch.json();
  expect((await fetch(`${ready.url}/fixture/state`)).status).toBe(503);
  await eventually(async () => (await readFile(join(root, 'lifecycle'), 'utf8')).includes('notice {"notices":[{"topics":["release"]}]}'), 'the notice to report the update');
  expect(await (await fetch(`${ready.url}/fixture/state`)).json()).toMatchObject({ label: 'initial', value: 'user-work' });
  expect(await readJson(join(root, 'machine-update.json'))).toBeNull();
  expect(await readJson<{ sha: string }>(join(root, 'machine-update-failure.json'))).toMatchObject({ sha: selection.releaseSha, unanswered: 1 });
  expect(alive(ready.pid)).toBe(true);
  return answer;
}

it('serves on when the updater ends before it stops anything', async () => {
  const { root, next, ready } = await fixture(undefined, undefined, { FIXTURE_UPDATER_ENDS: '1' });
  expect(await untouched(root, ready, next.selection)).toMatchObject({ status: 'pending' });
}, 60_000);

it('goes to a release, and back from it, with the updater of the release that runs', async () => {
  const { root, initial, ready } = await fixture(undefined, { readyMs: 20_000, waitMs: 60_000, againMs: 50 });
  const former = await artifact(root, 'former');
  await writeFile(join(former.selection.path, 'machine-update.js'), 'process.exit(1);');
  const { manifest } = await createExecutableArtifactManifest(former.selection.path, 'machine', nativeHostAbi());
  const selection: MachineSelection = { ...former.selection, hash: manifest.treeHash };
  await writeFile(join(root, 'ends-former'), '1');
  await request(ready, selection);
  const { current } = await wentBack(root, initial.selection, selection);
  await request(current, selection);
  await finished(root, selection);
}, 60_000);

it('stays alive until it knows that a process it started has ended', async () => {
  // Nothing else keeps the script alive, as in an updater whose host is dead and whose exit event is late. The timer
  // that ends the process is unreferenced, like the handle of a detached process.
  const script = `
    import { readFile } from 'node:fs/promises';
    Bun.plugin({ name: 'private-wait', setup(build) {
      build.onLoad({ filter: /machine-update\\.ts$/ }, async ({ path }) => ({ contents: await readFile(path, 'utf8') + '\\nexport { childEnded };', loader: 'ts' }));
    }});
    const { childEnded } = await import(${JSON.stringify(source('machine-update.ts'))});
    const child = { exitCode: null, signalCode: null };
    setTimeout(() => { child.exitCode = 1; }, 300).unref();
    void childEnded(child).then(() => console.log('went on'));`;
  const run = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'inherit' });
  expect((await new Response(run.stdout).text()).trim()).toBe('went on');
}, 60_000);

it('serves on when the updater cannot be started', async () => {
  // No updater can open this log.
  const { root, next, ready } = await fixture(undefined, undefined, { GITSPACE_MACHINE_LOG_PATH: '/nowhere/machine.log' });
  expect(await untouched(root, ready, next.selection)).toMatchObject({ status: 'failed' });
}, 60_000);

it('counts an update the running machine did not acknowledge, which leaves it running, as no fault of the release', async () => {
  const { root, next } = await fixture();
  const machine = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ stopMode: 'stop' }) });
  const updater = async () => {
    await atomicJson(join(root, 'machine-update.json'), {
      version: 1, pid: 0, hostPid: process.pid, machinePid: process.pid, predecessor: next.selection, candidate: next.selection, phase: 'prepared', checkpoint: join(root, 'checkpoints', 'refused'),
    });
    const run = Bun.spawn([process.execPath, join(next.selection.path, 'machine-update.js')], { env: { ...process.env, GITSPACE_ENVIRONMENT_ROOT: root, GITSPACE_UPDATE_MACHINE_URL: machine.url.origin }, stdout: 'ignore', stderr: 'inherit' });
    expect(await run.exited).toBe(0);
    return readJson<object>(join(root, 'machine-update-failure.json'));
  };
  try {
    expect(await updater()).toMatchObject({ sha: next.selection.releaseSha, unanswered: 1, error: 'Error: Machine did not acknowledge retained ownership' });
    expect(await updater()).toMatchObject({ unanswered: 2 });
    expect(await readJson(join(root, 'machine-update.json'))).toBeNull();
  } finally { await machine.stop(true); }
}, 60_000);

it('recovers an updater crash after the candidate starts without admitting two writers', async () => {
  const { root, initial, ready, environment } = await fixture();
  const interrupted = await artifact(root, 'interrupted', false, true);
  await request(ready, interrupted.selection);
  const transaction = await eventually(async () => {
    const pending = await readJson<{ pid: number; phase: string; successorPid?: number }>(
      join(root, 'machine-update.json'),
    );
    const waiting = await readFile(join(root, 'candidate-waiting'), 'utf8').catch(() => null);
    return pending?.phase === 'starting' && pending.successorPid && waiting ? pending : null;
  }, 'candidate mutation before health gate');
  // Kill only the disposable updater. Its replacement must stop the surviving
  // candidate before restoring the checkpoint and starting the predecessor.
  process.kill(transaction.pid, 'SIGKILL');
  await eventually(async () => !alive(transaction.pid), 'updater death');
  const recovery = Bun.spawn([process.execPath, join(initial.selection.path, 'machine-bootstrap.js')], {
    cwd: root,
    env: environment,
    stdout: 'ignore',
    stderr: Bun.file(join(root, 'recovery.log')),
  });
  const code = await recovery.exited;
  if (code !== 0)
    throw new Error(
      `Recovery exited ${code}:\n${await readFile(join(root, 'recovery.log'), 'utf8')}\n${await readFile(join(root, 'machine.log'), 'utf8')}`,
    );
  expect(code).toBe(0);
  const restored = await eventually(async () => {
    const current = await readJson<Ready>(join(root, 'host-ready.json'));
    return current?.hash === initial.selection.hash && !(await readJson(join(root, 'machine-update.json'))) && current;
  }, 'restart recovery');
  expect(alive(transaction.successorPid!)).toBe(false);
  expect(await (await fetch(`${restored.url}/fixture/state`)).json()).toMatchObject({
    label: 'initial',
    value: 'user-work',
  });
  expect(await readFile(join(root, 'host-code'), 'utf8')).toBe('initial');
  // That says nothing about the release.
  expect(await readJson(join(root, 'machine-update-failure.json'))).toMatchObject({ sha: interrupted.selection.releaseSha, unanswered: 1, error: 'Error: The update was cut short while the release started' });
}, 60_000);

/** A machine whose power went while its update started `candidate`: every process ended at once. */
async function powerCut(candidatePath: (root: string) => string) {
  const { root, initial, ready, environment } = await fixture();
  const candidate = await artifact(root, 'cut', false, true, candidatePath(root));
  await request(ready, candidate.selection);
  const update = await eventually(async () => {
    const pending = await readJson<{ pid: number; phase: string; successorPid?: number }>(join(root, 'machine-update.json'));
    const machine = Number(await readFile(join(root, 'candidate-waiting'), 'utf8').catch(() => '0'));
    return pending?.phase === 'starting' && pending.successorPid && machine ? { pid: pending.pid, host: pending.successorPid, machine } : null;
  }, 'the candidate to start');
  const pids = [update.pid, update.host, update.machine];
  for (const pid of pids) process.kill(pid, 'SIGKILL');
  await eventually(async () => pids.every((pid) => !alive(pid)), 'every process to end');
  /** `gitspace machine start` up to the bootstrap, which is this release's. */
  const start = async () => {
    const host = Bun.spawn([process.execPath, join(initial.selection.path, 'machine-bootstrap.js')], { cwd: root, env: environment, stdout: 'ignore', stderr: Bun.file(join(root, 'start.log')) });
    fixtures.push({ base: dirname(root), root, child: host });
    const current = await finished(root, initial.selection);
    expect(await (await fetch(`${current.url}/fixture/state`)).json()).toMatchObject({ label: 'initial', value: 'user-work' });
  };
  return { root, candidate: candidate.selection, start };
}

it('goes back by itself from a release whose files a power cut damaged, and removes them', async () => {
  const { root, candidate, start } = await powerCut((root) => join(root, 'candidates', 'machine-cut'));
  await writeFile(join(candidate.path, 'machine-worker.js'), '');
  await start();
  expect(await readJson<{ sha: string; error: string }>(join(root, 'machine-update-failure.json'))).toMatchObject({ sha: 'cut', unanswered: 1, error: `The update was interrupted: Error: The machine files at ${candidate.path} are damaged` });
  // The release is fetched anew when it is tried again.
  expect(await readdir(join(root, 'candidates'))).toEqual([]);
}, 60_000);

it('starts after a power cut when other processes have the pids the update recorded, and ends none of them', async () => {
  const { root, start } = await powerCut((root) => join(root, 'candidates', 'machine-cut'));
  const others = [0, 1, 2, 3].map(() => Bun.spawn(['sleep', '60'], { env: { PATH: process.env.PATH ?? '' } }));
  try {
    const [pid, hostPid, machinePid, successorPid] = others.map((other) => other.pid);
    await atomicJson(join(root, 'machine-update.json'), { ...await readJson<object>(join(root, 'machine-update.json')), pid, hostPid, machinePid, successorPid });
    await start();
    expect(others.map((other) => alive(other.pid))).toEqual([true, true, true, true]);
  } finally { for (const other of others) other.kill(); }
}, 60_000);

it('starts after a power cut without an update when other processes have the pids its last host recorded', async () => {
  const { base, root, initial, ready, environment } = await fixture();
  const { pid: machine } = (await readJson<{ pid: number }>(join(root, 'host-machine.json')))!;
  for (const pid of [ready.pid, machine]) process.kill(pid, 'SIGKILL');
  await eventually(async () => !alive(ready.pid) && !alive(machine), 'every process to end');
  const other = Bun.spawn(['sleep', '60'], { env: { PATH: process.env.PATH ?? '' } });
  try {
    await atomicJson(join(root, 'host-machine.json'), { ...await readJson<object>(join(root, 'host-machine.json')), pid: other.pid, hostPid: other.pid });
    const child = Bun.spawn([process.execPath, join(initial.selection.path, 'machine-bootstrap.js')], { cwd: root, env: environment, stdout: 'ignore', stderr: Bun.file(join(root, 'start.log')) });
    fixtures.push({ base, root, child });
    expect((await finished(root, initial.selection)).pid).toBe(child.pid);
    expect(alive(other.pid)).toBe(true);
  } finally { other.kill(); }
}, 60_000);

/** A machine runtime in `<base>/runtimes/<label>`: the generation at `machine/`, a `host.js`, and as `bin/bun` the
 * shell script `bun`. */
async function runtimeArtifact(base: string, root: string, label: string, bun: string) {
  const runtime = join(base, 'runtimes', label);
  await mkdir(join(runtime, 'bin'), { recursive: true });
  await writeFile(join(runtime, 'bin', 'bun'), bun, { mode: 0o755 });
  await writeFile(join(runtime, 'host.js'), '// runtime entry\n');
  const built = await artifact(root, label, true, false, join(runtime, 'machine'));
  return { runtime, selection: { ...built.selection, bun: join(runtime, 'bin', 'bun') } satisfies MachineSelection };
}

it('starts a candidate built for another Bun on its runtime\'s Bun, then selects that runtime for the computer', async () => {
  const { base, root, initial, ready, environment } = await fixture(async (root) => {
    await atomicJson(join(dirname(root), 'runtime-selection.json'), { path: join(dirname(root), 'runtimes', 'installed') });
  });
  const calls = join(base, 'bun-calls');
  const switched = await runtimeArtifact(base, root, 'switched', `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nexec '${process.execPath}' "$@"\n`);
  await request(ready, switched.selection);
  const updated = await eventually(async () => {
    const current = await readJson<Ready>(join(root, 'host-ready.json'));
    return current?.hash === switched.selection.hash && !(await readJson(join(root, 'machine-update.json'))) && current;
  }, 'switched host commit');
  expect(await readFile(join(root, 'host-code'), 'utf8')).toBe('switched');
  // The Bun was checked before the running machine stopped, and the successor host was started on it.
  expect((await readFile(calls, 'utf8')).trim().split('\n')).toEqual(['--version', join(switched.selection.path, 'host-runtime.js')]);
  expect(await readJson<MachineSelection>(join(root, 'host-selection.json'))).toEqual(switched.selection);
  expect(await readJson<{ path: string }>(join(base, 'runtime-selection.json'))).toEqual({ path: switched.runtime });
  expect(await (await fetch(`${updated.url}/fixture/state`)).json()).toMatchObject({ label: 'switched', value: 'user-work' });

  // A host restarted by a bootstrap on the earlier Bun runs the selection on its own Bun.
  process.kill(updated.pid, 'SIGTERM');
  await eventually(async () => !alive(updated.pid), 'switched host stop');
  const bootstrap = Bun.spawn([process.execPath, join(initial.selection.path, 'machine-bootstrap.js')], {
    cwd: root, env: environment, stdout: 'ignore', stderr: Bun.file(join(root, 'bootstrap.log')),
  });
  const restarted = await eventually(async () => {
    const current = await readJson<Ready>(join(root, 'host-ready.json'));
    return current?.hash === switched.selection.hash && current.pid !== updated.pid && current;
  }, 'bootstrap restart on the selected Bun');
  expect(restarted.pid).not.toBe(bootstrap.pid);
  expect((await readFile(calls, 'utf8')).trim().split('\n').at(-1)).toBe(join(switched.selection.path, 'host-runtime.js'));
  process.kill(restarted.pid, 'SIGTERM');
  expect(await bootstrap.exited).toBe(0);
}, 60_000);

it('rolls a candidate whose Bun cannot start its host back to the predecessor on the earlier Bun', async () => {
  const { base, root, initial, ready } = await fixture(async (root) => {
    await atomicJson(join(dirname(root), 'runtime-selection.json'), { path: join(dirname(root), 'runtimes', 'installed') });
  });
  // Answers its version, as the host checks before stopping anything, and fails anything else.
  const broken = await runtimeArtifact(base, root, 'broken', `#!/bin/sh\n[ "$1" = --version ] && { echo '${Bun.version}'; exit 0; }\nexit 7\n`);
  await request(ready, broken.selection);
  const reverted = await eventually(async () => {
    const failure = await readJson<{ sha: string }>(join(root, 'machine-update-failure.json'));
    const current = await readJson<Ready>(join(root, 'host-ready.json'));
    return failure?.sha === broken.selection.releaseSha && current?.hash === initial.selection.hash && !(await readJson(join(root, 'machine-update.json'))) && current;
  }, 'broken Bun rollback');
  expect(reverted.pid).not.toBe(ready.pid);
  expect(await readFile(join(root, 'host-code'), 'utf8')).toBe('initial');
  expect(await readJson<MachineSelection>(join(root, 'host-selection.json'))).toEqual({ ...initial.selection, bun: process.execPath });
  expect(await readJson<{ path: string }>(join(base, 'runtime-selection.json'))).toEqual({ path: join(base, 'runtimes', 'installed') });
  expect(await (await fetch(`${reverted.url}/fixture/state`)).json()).toMatchObject({ label: 'initial', value: 'user-work' });
}, 60_000);
