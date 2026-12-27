import { afterEach, expect, spyOn, test } from 'bun:test';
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

test('files that go back to what an earlier answer named are missing again, once the cloud had others', async () => {
  const { cloud, mina } = await shop();
  mina.faults.refused = new Error('The cloud did not answer');
  await mina.write('menu.txt', 'buns\n');
  expect(await mina.bash()).toBe(says('menu.txt is'));
  mina.faults.refused = null;
  await mina.write('menu.txt', 'cakes\n');
  expect(await mina.bash()).toBe('done');
  mina.faults.refused = new Error('The cloud did not answer');
  await mina.write('menu.txt', 'buns\n');
  expect(await mina.bash()).toBe(says('menu.txt is'));
  expect(await cloud.read('menu.txt')).toBe('cakes\n');
}, 60_000);

test('nothing is missing when the cloud took the files and the time ran out over fetching its merge of them', async () => {
  const { cloud, mina } = await shop();
  // The 15 s a command waits for each sync, shortened.
  const original = globalThis.setTimeout;
  const timers = spyOn(globalThis, 'setTimeout').mockImplementation(new Proxy(original, {
    apply(target, receiver, args) {
      if (args[1] === 15_000) args[1] = 3_000;
      return Reflect.apply(target, receiver, args);
    },
  }));
  try {
    await mina.write('menu.txt', 'buns\n');
    await cloud.write('prices.txt', 'theirs\n');
    mina.faults.stalled = true;
    expect(await mina.bash()).toBe('done');
    expect(await cloud.read('menu.txt')).toBe('buns\n');
    expect(mina.journal().pendingInstall).not.toBeNull();
  } finally { timers.mockRestore(); }
}, 60_000);

test('in a checkout that can not be read just now, the answer says that files may be missing and what it needs', async () => {
  const { mina } = await shop();
  await run(mina.checkout, 'checkout', '-q', '-b', 'winter');
  await mina.write('menu.txt', 'stollen\n');
  await run(mina.checkout, 'commit', '-qam', 'Winter');
  await run(mina.checkout, 'checkout', '-q', 'main');
  await mina.write('menu.txt', 'buns\n');
  await run(mina.checkout, 'commit', '-qam', 'Buns');
  await expect(run(mina.checkout, 'merge', '-q', 'winter')).rejects.toThrow();
  const answer = await mina.bash();
  expect(answer).toStartWith('done\n[GitSpace: the command ran as shown, but files it changed may not be in the cloud yet, so read, edit,');
  expect(answer).toContain('which needs a change first: ');
  expect(answer).toContain('unmerged');
  expect(await mina.bash()).toBe('done');
}, 60_000);
