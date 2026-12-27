import { afterEach, expect, test } from 'bun:test';
import { ArtifactsRepositoryIncompatibleError } from '../../account-machine/src/artifacts-git-remote.js';
import { machine, run, workspace } from './sync-machines.js';

/** What a command's answer says when the sync after it didn't get through: the agent reads files from the cloud next. */

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function shop(options: { clouds?: number } = {}) {
  const { root, cloud, clouds, close } = await workspace({ 'menu.txt': 'bread\n', 'prices.txt': 'one\n' }, options);
  const mina = await machine(root, 'mina', clouds);
  cleanups.push(async () => { await mina.stop().catch(() => undefined); await close(); });
  return { cloud, mina };
}
const says = (what: string) => `done\n[GitSpace: the command ran as shown, but ${what} not in the cloud yet, so read, edit, grep, find and code_search may show an old version until GitSpace has sent it, which happens by itself.]`;

test('a command whose changes did not get through names them once, and again only when they are others', async () => {
  const { cloud, mina } = await shop();
  mina.faults.refused = new Error('The cloud did not answer');
  // Nothing changed: nothing is missing in the cloud.
  expect(await mina.bash()).toBe('done');
  await mina.write('menu.txt', 'buns\n');
  expect(await mina.bash()).toBe(says('menu.txt is'));
  expect(await mina.bash()).toBe('done');
  for (const name of ['a', 'b', 'c']) await mina.write(`recipes/${name}.txt`, `${name}\n`);
  expect(await mina.bash()).toBe(says('menu.txt, recipes/a.txt, recipes/b.txt and 1 more are'));
  expect(await mina.bash()).toBe('done');
  mina.faults.refused = null;
  expect(await mina.bash()).toBe('done');
  expect(await cloud.read('menu.txt')).toBe('buns\n');
  // The same files are news once they had arrived.
  mina.faults.refused = new Error('The cloud did not answer');
  await mina.write('menu.txt', 'cakes\n');
  expect(await mina.bash()).toBe(says('menu.txt is'));
}, 60_000);

test('one whose changes arrived says nothing, though what the cloud made of them can not be installed', async () => {
  const { cloud, mina } = await shop();
  await run(mina.checkout, 'update-index', '--assume-unchanged', 'prices.txt');
  await mina.write('prices.txt', 'mine\n');
  await mina.write('menu.txt', 'buns\n');
  mina.faults.answered = async () => { await cloud.write('prices.txt', 'theirs\n'); };
  expect(await mina.bash()).toBe('done');
  await mina.write('menu.txt', 'cakes\n');
  expect(await mina.bash()).toBe('done');
  expect(await cloud.read('menu.txt')).toBe('cakes\n');
  expect(mina.failure()).not.toBeNull();
}, 60_000);

test('what never arrives by itself says what it needs, and a file of another repository is named with its folder', async () => {
  const { mina } = await shop({ clouds: 2 });
  const refused = new ArtifactsRepositoryIncompatibleError([{ path: 'oven.mov', size: 200_000_000, location: 'current', oid: 'a'.repeat(40) }]);
  mina.faults.refused = refused;
  await mina.write('lib/oven.mov', 'hot\n');
  expect(await mina.bash()).toBe(`done\n[GitSpace: the command ran as shown, but lib/oven.mov is not in the cloud yet, so read, edit, grep, find and code_search may show an old version until GitSpace has sent it, which needs a change first: ${refused.message.replace(/\.$/u, '')}.]`);
}, 60_000);
