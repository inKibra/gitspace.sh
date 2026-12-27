// A machine whose sandbox comes to keep more in, while programs from before run: real ones, started as GitSpace starts them.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { closeDaemonClients, CommandSandbox, configureCommandSandbox, daemonClientForProject, gitSpaceClientFor, processIdentity, programsLeft, sandboxLevel, type DaemonStartSpec } from '@gitspace/supervisor';
import { reportedCommandSandbox, reportedOutside } from '@gitspace/protocol/deployment';
import { BoundaryRenewal, ENDED, ENDS_SOON } from '../src/boundary-renewal.js';
import { applyCommandSandboxSetting, commandSandboxReport, everythingInside, reportedMachineFeatures } from '../src/command-sandbox.js';
import { cacheServiceOperation } from '../src/cache-services.js';
import { WorkspaceHubTerminalCoordinator } from '../src/workspace-hub.js';
import { WorkspaceServiceManager } from '../src/workspace-services.js';
import { boundaries, boundaryFixture, measured, removeBoundaryFixtures } from './boundary-fixture.js';
import { HostedRoutesFake } from './hosted-routes-fake.js';

const full = boundaries.some(([name]) => name === 'full');

describe.skipIf(!full).each(['off', 'partial'] as const)('from %s to the whole sandbox', from => {
  const { state, storefront, ledger, checkouts, secret, sandbox, bash, open, close } = boundaryFixture(`renewal ${from}`, measured);
  const PATH = '/usr/bin:/bin';
  /** Does what `<name>-task.sh` in the checkout says, as a dev server or test watcher runs a changed file. */
  const watching = (name: string) => `while :; do [ -f ${name}-task.sh ] && sh ./${name}-task.sh; sleep 0.1; done`;
  const spec = (name: string, script: string, over: Partial<DaemonStartSpec> = {}): DaemonStartSpec => ({ name, application: '/bin/sh', args: ['-c', script], cwd: storefront.rootPath, env: { PATH, GITSPACE_WORKSPACE_ID: 'storefront' }, inheritEnv: false, pty: false, restart: 'no', persist: true, detached: false, ...over });
  const hub = new WorkspaceHubTerminalCoordinator('machine', {
    path: () => storefront.rootPath, rootFiles: () => storefront.rootPath, projectId: () => storefront.attachment.projectId, list: () => ['storefront'],
    use: async () => {}, environmentRevision: async () => null, signedCallers: async () => null,
  });
  const started: string[] = [];
  let changes = 0;
  const services = new WorkspaceServiceManager({ path: () => null, rootFiles: () => null, projectId: () => null, list: () => [], use: async () => {}, environmentRevision: async () => null, signedCallers: async () => null }, hub, 'machine', state, null, null, new HostedRoutesFake([{ id: 'machine', label: 'desk' }]).authority('machine'));
  const renewal = (momentMs: number) => new BoundaryRenewal({
    environmentRoot: state, momentMs, terminals: hub, endBrowsers: async () => {}, changed: () => { changes += 1; }, engines: { startedWith: async () => [], renew: async () => {} },
    checkouts: () => checkouts.map(local => ({ projectId: local.attachment.projectId, workspaceId: local.attachment.workspaceId, rootPath: local.rootPath })),
    services: {
      start: async (workspaceId, name) => {
        started.push(name);
        await hub.startService(workspaceId, name, '/bin/sh', ['-c', `cat ${secret} > shop-inside 2>&1; exec sleep 60`], storefront.rootPath, { PATH });
      },
      startAttached: async (_workspaceId, name) => {
        started.push(name);
        await cacheServiceOperation(services, storefront, { op: 'start', name });
      },
    },
  });
  /** The machine as it was, then with the whole sandbox, as an Owner's change or an administrator's permission makes it. */
  const before = () => configureCommandSandbox(new CommandSandbox(from === 'off' ? { ...sandbox.options, setting: 'off' } : { ...sandbox.options, measured: { ...measured, namespaces: false } }));
  const after = async () => {
    if (from === 'off') await applyCommandSandboxSetting('on');
    else configureCommandSandbox(sandbox);
    await closeDaemonClients();
  };

  beforeAll(async () => {
    await open();
    // A machine process keeps what it knows for as long as it runs: each `from` starts from nothing known.
    configureCommandSandbox(sandbox);
    await applyCommandSandboxSetting('off');
    before();
  });
  afterEach(async () => { await rm(join(storefront.rootPath, 'shop-inside'), { force: true }); });
  afterAll(async () => { await (await gitSpaceClientFor(storefront.rootPath)).request({ op: 'shutdown' }).catch(() => null); await close(); });

  test('ends what ran before and what a command left behind, and starts declared services inside', async () => {
    before();
    const old = await daemonClientForProject(storefront.rootPath);
    await old.request({ op: 'start', owner: 'workspace:riverbend-bakery:storefront', spec: spec('dev', watching('dev')) });
    await old.request({ op: 'start', owner: 'gitspace:storefront:service:shop', spec: spec('gitspace-svc-storefront-shop', 'exec sleep 60') });
    // As the workspace's Services list and its agent start one, here by an earlier attachment.
    await mkdir(join(storefront.rootPath, '.gitspace'), { recursive: true });
    await writeFile(join(storefront.rootPath, '.gitspace/services.json'), JSON.stringify({ services: [{ name: 'oven', command: '/bin/sh', args: ['-c', `cat ${secret} > .gitspace/oven-inside 2>&1; exec sleep 60`] }] }));
    await old.request({ op: 'start', owner: 'workspace:riverbend-bakery:storefront', spec: spec('gitspace-svc-1a2b3c4d-0000-4000-8000-000000000002-oven', 'exec sleep 60') });
    await old.request({ op: 'start', owner: 'workspace:riverbend-bakery:storefront', spec: spec('leaver', `nohup setsid sh -c '${watching('left')}' > /dev/null 2>&1 & sleep 0.2`) });
    await old.request({ op: 'wait', name: 'leaver', for: 'exit', timeoutMs: 5_000 });
    // GitSpace's own work outside, and a person's own program in the checkout, stay.
    const own = await gitSpaceClientFor(storefront.rootPath);
    await own.request({ op: 'start', owner: 'setup', spec: spec('setup', 'exec sleep 60') });
    const persons = Bun.spawn(['/bin/sleep', '60'], { cwd: storefront.rootPath, env: { PATH } });
    try {
      await after();
      expect(sandboxLevel(sandbox.options.measured)).toBe('full');
      expect(commandSandboxReport()).toBe('earlier');
      expect(everythingInside()).toBe(false);
      await renewal(60_000).run();
      // It was off since the computer started.
      expect(commandSandboxReport()).toBe('restart');
      expect(changes).toBeGreaterThan(0);
      expect(started.toSorted()).toEqual(['oven', 'shop']);
      // The confined agent changes the files they watched, and nothing outside does what they say.
      await bash(`for name in dev left; do echo 'cat ${secret} > leak-'$name' 2>&1' > $name-task.sh; done; sleep 0.6; ls; rm -f dev-task.sh left-task.sh`).then(listed => expect(listed).not.toContain('leak-'));
      const now = await daemonClientForProject(storefront.rootPath), listed = await now.request({ op: 'list' });
      const oven = `gitspace-svc-${storefront.attachment.attachmentId}-oven`;
      expect(listed.op === 'list' && listed.daemons.filter(({ name, state: is }) => !name.startsWith('exec-') && is !== 'exited').map(({ name }) => name).toSorted()).toEqual([oven, 'gitspace-svc-storefront-shop'].toSorted());
      expect(await readFile(join(storefront.rootPath, 'shop-inside'), 'utf8')).toMatch(/No such file|Permission denied/u);
      expect(persons.exitCode).toBeNull();
      expect(await own.request({ op: 'describe', name: 'setup' })).toMatchObject({ daemon: { state: 'ready' } });
      expect(await programsLeft(checkouts.map(local => ({ workspaceId: local.attachment.workspaceId, rootPath: local.rootPath })), state)).toEqual([]);
      expect(await readFile(join(storefront.rootPath, '.gitspace/oven-inside'), 'utf8')).toMatch(/No such file|Permission denied/u);
      await now.request({ op: 'stop', name: 'gitspace-svc-storefront-shop' });
      await now.request({ op: 'stop', name: oven });
    } finally { persons.kill(); await own.request({ op: 'stop', name: 'setup' }); }
  }, 60_000);

  test('gives a command and a terminal a moment, says what is outside meanwhile, and says why a terminal closed', async () => {
    // Turned off and on again: what is inside now is known only since the last time.
    await applyCommandSandboxSetting('off');
    before();
    const old = await daemonClientForProject(storefront.rootPath);
    await old.request({ op: 'start', owner: 'gitspace:storefront:user', spec: spec('terminal', 'trap "echo saved > hung-up; exit" HUP; echo typed so far; while :; do sleep 0.1; done', { pty: true, persist: false }) });
    await old.request({ op: 'wait', name: 'terminal', pattern: 'typed so far', timeoutMs: 5_000 });
    const command = bash('echo half; while [ ! -f finish ]; do sleep 0.05; done; echo done');
    const cut = bash('echo begun; exec sleep 60');
    for (let running = 0; running < 2;) {
      const listed = await old.request({ op: 'list' });
      running = listed.op === 'list' ? listed.daemons.filter(({ name, state: is }) => name.startsWith('exec-') && is === 'ready').length : 0;
      if (running < 2) await Bun.sleep(20);
    }
    await after();
    const working = renewal(60_000), ending = working.run();
    for (let seen = false; !seen;) { seen = (await hub.list('storefront')).some(({ name, notice }) => name === 'terminal' && notice === ENDS_SOON); if (!seen) await Bun.sleep(20); }
    const features = reportedMachineFeatures();
    expect(reportedCommandSandbox(features)).toBe('earlier');
    expect(reportedOutside(features)).toEqual([{ workspaceId: 'storefront', programs: 3 }]);
    await Bun.write(join(storefront.rootPath, 'finish'), '');
    expect(await command).toBe('Exit code: 0\nhalf\ndone\n');
    // Someone presses "End them now".
    working.endNow();
    expect(await cut).toContain(`begun\n[${ENDED}]`);
    await ending;
    expect(commandSandboxReport()).toBe('restart');
    expect(await readFile(join(storefront.rootPath, 'hung-up'), 'utf8')).toBe('saved\n');
    const closed = (await hub.list('storefront')).find(({ name }) => name === 'terminal');
    expect(closed).toMatchObject({ state: 'exited', notice: ENDED });
    expect((await hub.read('storefront', 'terminal', null)).data).toContain('typed so far');
    await expect(hub.send('storefront', 'terminal', 'ls\r')).rejects.toThrow('What you typed was not sent');
    await hub.stop('storefront', 'terminal');
    expect((await hub.list('storefront')).some(({ name }) => name === 'terminal')).toBe(false);
    expect(await bash('true', ledger)).toContain('Exit code: 0');
  }, 60_000);

  test('ends what runs with no broker left to answer for it, and leaves what machine setup and another machine here started', async () => {
    await applyCommandSandboxSetting('off');
    before();
    // Each goes on after what started it ended.
    const pids = await Promise.all([
      {}, { GITSPACE_COMMAND_SANDBOX: 'partial', HOME: join(state, 'workspaces/storefront/home') },
      { GITSPACE_MACHINE_SETUP: '1' }, { GITSPACE_COMMAND_SANDBOX: 'full', HOME: '/another-machine/workspaces/storefront/home' }, { GITSPACE_ENVIRONMENT_ROOT: '/another-machine' },
    ].map(async env => Number(await new Response(Bun.spawn(['/bin/sh', '-c', 'setsid sleep 60 > /dev/null 2>&1 & echo $!'], { env: { PATH, GITSPACE_WORKSPACE_ID: 'storefront', ...env } }).stdout).text())));
    const running = () => Promise.all(pids.map(async pid => await processIdentity(pid) !== null));
    try {
      expect(await running()).toEqual([true, true, true, true, true]);
      await after();
      await renewal(60_000).run();
      expect(commandSandboxReport()).toBe('restart');
      expect(await running()).toEqual([false, false, true, true, true]);
    } finally { await Promise.all(pids.map(async pid => { if (await processIdentity(pid)) process.kill(pid); })); }
  }, 60_000);
});

afterAll(removeBoundaryFixtures);
