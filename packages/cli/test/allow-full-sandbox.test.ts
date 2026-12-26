import { afterAll, expect, spyOn, test } from 'bun:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SandboxMeasurement } from '@gitspace/supervisor';
import { allowFullSandbox } from '../src/allow-full-sandbox.js';

const folder = await realpath(await mkdtemp(join(tmpdir(), 'gitspace-allow-')));
const say = spyOn(console, 'log').mockImplementation(() => undefined);
afterAll(async () => { say.mockRestore(); await rm(folder, { recursive: true, force: true }); });
const partial: SandboxMeasurement = { namespaces: false, landlock: 4, sockets: true, seatbelt: false }, full = { ...partial, namespaces: true };

test('it loads one profile that names the launcher’s folder and allows nothing but its namespaces, then looks again', async () => {
  const loaded: string[][] = [];
  const answers = [{ ...partial, restricted: true }, full];
  const { done, text } = await allowFullSandbox(folder, { print: false, measure: async () => answers.shift() ?? full, load: async (...profile) => { loaded.push(profile); return 0; } });
  expect([done, loaded.length]).toEqual([true, 1]);
  const [path = '', profile = ''] = loaded[0] ?? [];
  expect(path).toMatch(/^\/etc\/apparmor\.d\/gitspace-launcher-[0-9a-f]{8}$/u);
  expect(profile).toContain(`"${folder}/launcher-*" flags=(unconfined) {\n  userns,\n`);
  expect(profile.match(/^ {2}\S.*$/gmu)).toEqual(['  userns,', expect.stringContaining('  include if exists <local/')]);
  expect(text).toContain(`sudo apparmor_parser -R ${path} && sudo rm ${path}`);
  // Said before the administrator's password is asked for.
  expect(say.mock.calls.flat().join('\n')).toContain('ends the commands, terminals and other processes it started for workspaces');
});

test('it asks for no administrator where there is nothing to allow, or to print', async () => {
  const load = async () => { throw new Error('asked for an administrator'); };
  expect(await allowFullSandbox(folder, { print: false, measure: async () => full, load })).toMatchObject({ done: true, text: expect.stringContaining('nothing to allow') });
  expect(await allowFullSandbox(folder, { print: false, measure: async () => partial, load })).toMatchObject({ done: false, text: expect.stringContaining('can’t change it') });
  expect(await allowFullSandbox(folder, { print: true, measure: async () => ({ ...partial, restricted: true }), load })).toMatchObject({ done: true, text: expect.stringContaining('profile gitspace-launcher-') });
});

test('it says so when the profile was refused or changed nothing', async () => {
  const measure = async () => ({ ...partial, restricted: true });
  expect(await allowFullSandbox(folder, { print: false, measure, load: async () => 1 })).toMatchObject({ done: false, text: expect.stringContaining('was not loaded') });
  expect(await allowFullSandbox(folder, { print: false, measure, load: async () => 0 })).toMatchObject({ done: false, text: expect.stringContaining('still doesn’t apply') });
});
