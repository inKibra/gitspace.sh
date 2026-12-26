import { afterAll, expect, spyOn, test } from 'bun:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { SandboxMeasurement } from '@gitspace/supervisor';
import { allowDocker, type AdministratorStep, type AllowDockerOptions } from '../src/allow-docker.js';

const folder = await realpath(await mkdtemp(join(tmpdir(), 'gitspace-docker-')));
const say = spyOn(console, 'log').mockImplementation(() => undefined);
afterAll(async () => { say.mockRestore(); await rm(folder, { recursive: true, force: true }); });
const whole: SandboxMeasurement = { namespaces: true, landlock: 7, sockets: true, seatbelt: false }, partial = { ...whole, namespaces: false };
const ids = { start: 100_000, count: 65_536 };

/** Runs the command on a computer where nothing is missing but what `options` says. */
async function allow(options: Partial<AllowDockerOptions> = {}) {
  const steps: AdministratorStep[] = [], installed: string[] = [];
  const answer = await allowDocker(folder, folder, {
    print: false, apt: true, attempt: async () => null, measure: async () => whole, system: async () => ({ packages: [], users: ids, groups: ids }),
    administrator: async given => { steps.push(...given); return 0; }, install: async root => { installed.push(root); }, ...options,
  });
  return { ...answer, steps, installed };
}

const linuxUser = process.platform === 'linux' && process.getuid?.() !== 0;
test.skipIf(!linuxUser)('it asks an administrator for what is missing, all of it once, and nothing where nothing is', async () => {
  const { done, steps, installed } = await allow({ measure: async () => ({ ...partial, restricted: true }), system: async () => ({ packages: ['uidmap', 'slirp4netns'], users: null, groups: null }) });
  expect([done, installed]).toEqual([true, [folder]]);
  expect(steps.map(({ values }) => values)).toEqual([
    [expect.stringMatching(/^\/etc\/apparmor\.d\/gitspace-launcher-[0-9a-f]{8}$/u), expect.stringContaining(`"${folder}/launcher-*"`)],
    ['uidmap', 'slirp4netns'],
    [expect.stringMatching(/^\d+-\d+$/u), userInfo().username],
  ]);
  const [first = 0, last = 0] = steps[2]?.values[0]?.split('-').map(Number) ?? [];
  expect(last - first + 1).toBe(65_536);
  expect((await allow()).steps).toEqual([]);
});

test.skipIf(!linuxUser)('printed, it is the same as commands for a shell, and changes nothing', async () => {
  const { text, steps, installed, done } = await allow({ print: true, system: async () => ({ packages: ['uidmap'], users: ids, groups: ids }) });
  expect(text).toBe('# Installs uidmap from this system’s own packages.\nsudo sh -ec \'apt-get update && apt-get install -y --no-install-recommends "$@"\' sh \'uidmap\'');
  expect([steps, installed, done]).toEqual([[], [], true]);
});

test.skipIf(!linuxUser)('it says why it can’t: less than the whole sandbox, another kind of Linux, an administrator who declined, an engine that won’t start', async () => {
  expect(await allow({ measure: async () => partial })).toMatchObject({ done: false, steps: [], installed: [], text: expect.stringContaining('the whole sandbox') });
  expect(await allow({ apt: false, system: async () => ({ packages: ['slirp4netns'], users: ids, groups: ids }) })).toMatchObject({ done: false, steps: [], text: expect.stringContaining('slirp4netns') });
  expect(await allow({ administrator: async () => 1, system: async () => ({ packages: ['uidmap'], users: ids, groups: ids }) })).toMatchObject({ done: false, installed: [], text: expect.stringContaining('--print') });
  expect(await allow({ attempt: async () => 'its disk is nearly full' })).toMatchObject({ done: false, text: expect.stringContaining('its disk is nearly full') });
});
