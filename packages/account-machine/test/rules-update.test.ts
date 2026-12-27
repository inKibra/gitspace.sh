// A release with other rules, while a program that the one before started still runs. In a file of its own, since it
// changes what the supervisor was loaded with.
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { join } from 'node:path';
import { brokersWith, closeDaemonClients, daemonClientForProject, TIGHTENED } from '@gitspace/supervisor';
import { boundaries, boundaryFixture, measured, removeBoundaryFixtures } from './boundary-fixture.js';

describe.skipIf(!boundaries.some(([name]) => name === 'full'))('an update with other rules', () => {
  const { storefront, bash, open, close } = boundaryFixture('update', measured);
  beforeAll(open);
  afterAll(close);

  test('starts nothing new by the old rules, though a program from before keeps their boundary running', async () => {
    const broker = await daemonClientForProject(storefront.rootPath);
    await broker.request({ op: 'start', owner: 'gitspace:storefront:user', spec: { name: 'terminal', application: '/bin/sleep', args: ['60'], cwd: storefront.rootPath, env: { PATH: '/usr/bin:/bin' }, inheritEnv: false, pty: false, restart: 'no', persist: true, detached: false } });
    const [before] = await brokersWith(() => true);
    await mock.module(join(import.meta.dir, '../../supervisor/src/rules.ts'), () => ({ TIGHTENED, RULES_BUILD: 'the next release' }));
    await closeDaemonClients();
    expect(await bash('echo baked')).toBe('Exit code: 0\nbaked\n');
    const now = (await brokersWith(() => true)).filter(({ directory }) => directory !== before?.directory);
    expect(now.map(({ record }) => record.strength?.build)).toEqual(['the next release']);
    // The program from before is still found by its name, and still runs.
    expect(await (await daemonClientForProject(storefront.rootPath)).request({ op: 'describe', name: 'terminal' })).toMatchObject({ daemon: { state: 'ready' } });
  }, 60_000);
});

afterAll(removeBoundaryFixtures);
