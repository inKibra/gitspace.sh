// What an earlier release's sandbox rules started, after an update: real programs, whose records say what they were started
// by. A project's Docker is in `container-engines.test.ts`.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { brokersWith, closeDaemonClients, daemonClientForProject, TIGHTENED, type BoundaryStrength, type DaemonStartSpec } from '@gitspace/supervisor';
import { reportedCommandSandbox, reportedOlder, reportedOutside } from '@gitspace/protocol/deployment';
import { BoundaryRenewal, ENDED, ENDS_SOON } from '../src/boundary-renewal.js';
import { allInside, everythingInside, reportedMachineFeatures } from '../src/command-sandbox.js';
import { WorkspaceHubTerminalCoordinator } from '../src/workspace-hub.js';
import { boundaries, boundaryFixture, measured, removeBoundaryFixtures } from './boundary-fixture.js';

describe.skipIf(!boundaries.some(([name]) => name === 'full'))('after an update with other rules', () => {
  const { state, storefront, ledger, checkouts, sandbox, bash, open, close } = boundaryFixture('other rules', measured);
  const hub = new WorkspaceHubTerminalCoordinator('machine', {
    path: () => storefront.rootPath, rootFiles: () => storefront.rootPath, projectId: () => storefront.attachment.projectId, list: () => ['storefront'],
    use: async () => {}, environmentRevision: async () => null, signedCallers: async () => null,
  });
  const started: string[] = [];
  const renewal = new BoundaryRenewal({
    environmentRoot: state, terminals: hub, endBrowsers: async () => {}, changed: () => {}, engines: { startedWith: async () => [], renew: async () => {} },
    checkouts: () => checkouts.map(local => ({ projectId: local.attachment.projectId, workspaceId: local.attachment.workspaceId, rootPath: local.rootPath })),
    services: { start: async (_workspaceId, name) => { started.push(name); }, startAttached: async () => {} },
  });
  const spec = (name: string, script: string, over: Partial<DaemonStartSpec> = {}): DaemonStartSpec => ({ name, application: '/bin/sh', args: ['-c', script], cwd: storefront.rootPath, env: { PATH: '/usr/bin:/bin', GITSPACE_WORKSPACE_ID: 'storefront' }, inheritEnv: false, pty: false, restart: 'no', persist: true, detached: false, ...over });
  /** Has the brokers of `local` recorded as started by the rules of `strength`. */
  const recordAs = async (local: typeof storefront, strength: BoundaryStrength) => {
    for (const { directory, project } of await brokersWith(() => true)) {
      if (project !== local.rootPath) continue;
      const file = join(directory, 'broker.json');
      await writeFile(file, JSON.stringify({ ...z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(file, 'utf8'))), strength }));
    }
  };
  /** A declared service and a terminal, as a release with the rules of `strength` left them running. */
  const leftBy = async (strength: BoundaryStrength) => {
    const broker = await daemonClientForProject(storefront.rootPath);
    await broker.request({ op: 'start', owner: 'gitspace:storefront:service:shop', spec: spec('gitspace-svc-storefront-shop', 'exec sleep 60') });
    await broker.request({ op: 'start', owner: 'gitspace:storefront:user', spec: spec('terminal', 'echo typed so far; exec sleep 60', { pty: true, persist: false }) });
    await recordAs(storefront, strength);
    await closeDaemonClients();
    if (sandbox.strength) await allInside(sandbox.strength);
    started.length = 0;
  };
  const running = async () => { const listed = await (await daemonClientForProject(storefront.rootPath)).request({ op: 'list' }); return listed.op === 'list' ? listed.daemons.filter(({ state: is }) => is === 'ready').map(({ name }) => name).toSorted() : []; };
  beforeAll(open);
  afterAll(async () => { renewal.stop(); await close(); });

  test('what keeps in as much goes on and is named, until someone asks for the new rules', async () => {
    await leftBy({ level: 'full', rules: TIGHTENED.length, build: 'an earlier release' });
    await renewal.run();
    expect(await running()).toEqual(['gitspace-svc-storefront-shop', 'terminal']);
    expect([reportedCommandSandbox(reportedMachineFeatures()), reportedOlder(reportedMachineFeatures())]).toEqual(['full', [{ workspaceId: 'storefront', services: 1, terminals: 1, others: 0 }]]);
    expect((await hub.list('storefront')).find(({ name }) => name === 'terminal')?.notice).not.toBe(ENDS_SOON);
    renewal.endNow();
    await renewal.run();
    expect(started).toEqual(['shop']);
    expect((await hub.list('storefront')).find(({ name }) => name === 'terminal')).toMatchObject({ state: 'exited', notice: ENDED });
    expect(reportedOlder(reportedMachineFeatures())).toEqual([]);
    await hub.stop('storefront', 'terminal');
  }, 60_000);

  test('what keeps in less is ended like what runs outside: with a moment for a terminal, and services start again', async () => {
    await leftBy({ level: 'full', rules: TIGHTENED.length - 1, build: 'an earlier release' });
    await (await daemonClientForProject(ledger.rootPath)).request({ op: 'start', owner: 'workspace:crumb-co:ledger', spec: spec('books', 'exec sleep 60', { cwd: ledger.rootPath, env: { PATH: '/usr/bin:/bin', GITSPACE_WORKSPACE_ID: 'ledger' } }) });
    await recordAs(ledger, { level: 'full', rules: TIGHTENED.length, build: 'an earlier release' });
    await closeDaemonClients();
    // As this machine knew before the update: all of it ran by those rules.
    await allInside({ level: 'full', rules: TIGHTENED.length - 1, build: 'an earlier release' });
    expect(everythingInside()).toBe(false);
    const ending = renewal.run();
    for (let seen = false; !seen;) { seen = (await hub.list('storefront')).some(({ name, notice }) => name === 'terminal' && notice === ENDS_SOON); if (!seen) await Bun.sleep(20); }
    expect([reportedCommandSandbox(reportedMachineFeatures()), reportedOutside(reportedMachineFeatures()), reportedOlder(reportedMachineFeatures())]).toEqual(['earlier', [{ workspaceId: 'storefront', programs: 2 }], []]);
    expect(started).toEqual([]);
    // New commands run by the new rules meanwhile.
    expect(await bash('echo baked')).toBe('Exit code: 0\nbaked\n');
    renewal.endNow();
    await ending;
    expect(started).toEqual(['shop']);
    expect(everythingInside()).toBe(true);
    expect((await hub.list('storefront')).find(({ name }) => name === 'terminal')).toMatchObject({ state: 'exited', notice: ENDED });
    expect(reportedCommandSandbox(reportedMachineFeatures())).toBe('full');
    // What another project runs by rules that keep in as much was left alone, and is named.
    expect(await (await daemonClientForProject(ledger.rootPath)).request({ op: 'describe', name: 'books' })).toMatchObject({ daemon: { state: 'ready' } });
    expect(reportedOlder(reportedMachineFeatures())).toEqual([{ workspaceId: 'ledger', services: 0, terminals: 0, others: 1 }]);
  }, 60_000);
});

afterAll(removeBoundaryFixtures);
