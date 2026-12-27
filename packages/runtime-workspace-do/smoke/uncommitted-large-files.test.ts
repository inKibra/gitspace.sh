import { afterEach, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { machine, Room, run, workspace, type Machine } from './sync-machines.js';

/** Large files (Git LFS) that nobody committed, where the cloud has room for them: once they come to rest they are in the
 * workspace's version like any other file. */

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const SIGN = 'art/sign.psd';
const oidOf = (contents: string) => new Bun.CryptoHasher('sha256').update(contents).digest('hex');
const pointer = (contents: string) => `version https://git-lfs.github.com/spec/v1\noid sha256:${oidOf(contents)}\nsize ${contents.length}\n`;
const commit = async (item: Machine, message: string) => { await run(item.checkout, 'add', '-A'); await run(item.checkout, 'commit', '-qm', message); };

/** Mina's and Theo's computers on a workspace whose `*.psd` are large files, with `sign` committed there if given. */
async function shop(sign?: string) {
  const space = await workspace({ '.gitattributes': '*.psd filter=lfs diff=lfs merge=lfs -text\n', 'menu.txt': 'bread\n' });
  const store = new Map<string, Uint8Array>(), room = new Room(store);
  const mina = await machine(space.root, 'mina', space.clouds, store, undefined, room);
  if (sign !== undefined) { await mina.write(SIGN, sign); await commit(mina, 'A sign'); await mina.bash(); }
  const theo = await machine(space.root, 'theo', space.clouds, store, undefined, room);
  cleanups.push(async () => { for (const item of [mina, theo]) await item.stop().catch(() => undefined); await space.close(); });
  const everywhere = async () => {
    for (let round = 0; round < 2; round++) for (const item of [theo, mina]) { await item.refresh(); await item.bash(); }
    expect([mina.failure(), theo.failure(), ...mina.problems, ...theo.problems]).toEqual([null, null]);
    return { cloud: await space.cloud.read(SIGN), mina: await mina.read(SIGN).catch(() => null), theo: await theo.read(SIGN).catch(() => null) };
  };
  /** The objects the version says no commit holds, by their contents' id. */
  const uncommitted = () => (space.cloud.current?.lfs?.objects ?? []).flatMap(object => object.source === 'r2' && object.uncommitted ? [object.oid as string] : []);
  return { ...space, store, room, mina, theo, everywhere, uncommitted };
}
const all = (contents: string) => ({ cloud: pointer(contents), mina: contents, theo: contents });
const inGit = (item: Machine) => run(item.checkout, 'status', '--porcelain', '--untracked-files=all', '--', 'art');

for (const what of ['new', 'changed', 'staged', 'new and staged'] as const) test(`a ${what} large file nobody committed reaches the other computer once it rests, and only its newest state is kept`, async () => {
  const { mina, theo, room, cloud, everywhere, uncommitted } = await shop(what.startsWith('new') ? undefined : 'by day');
  await mina.write(SIGN, 'by night');
  if (what.endsWith('staged')) await run(mina.checkout, 'add', SIGN);
  expect(await mina.bash()).toContain(`1 large file is only on Mina's laptop until GitSpace has sent it, which happens by itself: ${SIGN}.`);
  await mina.refresh();
  expect(mina.reported()?.onlyHere?.waits).toBe('sending');
  const before = await inGit(mina);
  await mina.rest();
  expect(await everywhere()).toEqual(all('by night'));
  // Mina's is as uncommitted as before, and Theo has it as she made it.
  expect(await inGit(mina)).toBe(before);
  expect(await inGit(theo)).toContain(SIGN);
  expect([(await mina.status()).onlyHere, (await mina.status()).unsent, cloud.current?.lfs?.heldBack, uncommitted()]).toEqual([[], [], [], [oidOf('by night')]]);
  // An ordinary change says nothing of it, on either computer.
  await theo.write('menu.txt', 'cake\n'); await theo.bash();
  expect(uncommitted()).toEqual([oidOf('by night')]);

  // Theo goes on with it. The state before is named by nobody any more.
  await theo.write(SIGN, 'by night, lit'); await theo.bash(); await theo.rest();
  expect(await everywhere()).toEqual(all('by night, lit'));
  if (!what.endsWith('staged')) expect(uncommitted()).toEqual([oidOf('by night, lit')]);
  await commit(theo, 'Lit'); await theo.bash();
  expect(await everywhere()).toEqual(all('by night, lit'));
  expect(uncommitted()).toEqual([]);
  expect(room.uploads).toEqual(['by night', 'by night, lit']);
}, 120_000);

test('one still being edited is sent once, and other files do not wait for it', async () => {
  const { mina, theo, room, everywhere } = await shop('by day');
  await mina.write(SIGN, 'by dusk'); await mina.bash();
  await mina.write(SIGN, 'by night'); await mina.write('menu.txt', 'cake\n'); await mina.bash();
  await theo.refresh();
  expect([await theo.read('menu.txt'), await theo.read(SIGN), room.uploads]).toEqual(['cake\n', 'by day', []]);
  await mina.rest();
  expect(await everywhere()).toEqual(all('by night'));
  expect(room.uploads).toEqual(['by night']);
}, 60_000);

test('without room it stays on its computer, which says why, and goes once there is some', async () => {
  const { mina, theo, room, everywhere } = await shop('by day');
  room.maxBytes = 3;
  await mina.write(SIGN, 'by night'); await mina.bash(); await mina.rest();
  await theo.refresh(); await mina.refresh();
  expect([await theo.read(SIGN), mina.reported()?.onlyHere]).toEqual(['by day', { files: [SIGN], more: 0, folder: mina.checkout, waits: 'full' }]);
  await mina.write('art/door.psd', 'oak!');
  expect(await mina.bash()).toContain('until they are committed: art/door.psd, art/sign.psd. The project has no more room for large files nobody committed.');
  room.maxBytes = 100;
  await mina.rest(30 * 60_000);
  expect(await everywhere()).toEqual(all('by night'));
}, 60_000);

test('deleted before anybody committed it, it is gone everywhere and named by nobody', async () => {
  const { mina, everywhere, uncommitted } = await shop();
  await mina.write(SIGN, 'by night'); await mina.bash(); await mina.rest();
  expect(await everywhere()).toEqual(all('by night'));
  await rm(join(mina.checkout, SIGN)); await mina.bash();
  expect(await everywhere()).toEqual({ cloud: null, mina: null, theo: null });
  expect(uncommitted()).toEqual([]);
}, 60_000);

test('changed on both computers before either was sent, the second one gets a conflict and both are kept', async () => {
  const { mina, theo, cloud, store } = await shop('by day');
  await theo.write(SIGN, 'at dawn'); await theo.bash();
  await mina.write(SIGN, 'by night'); await mina.bash(); await mina.rest(); await mina.bash();
  await theo.rest(); await theo.bash();
  expect(cloud.current?.conflicts).toEqual([SIGN]);
  expect([store.has(oidOf('by night')), store.has(oidOf('at dawn'))]).toEqual([true, true]);
}, 60_000);

test('one held back stays with its owner when somebody else’s arrives meanwhile, until a commit holds it', async () => {
  const { mina, theo, cloud, everywhere } = await shop('by day');
  await theo.write(SIGN, 'at dawn'); await theo.bash();
  await mina.write(SIGN, 'by night'); await mina.bash(); await mina.rest(); await mina.bash();
  await theo.refresh(); await theo.refresh();
  expect([await cloud.read(SIGN), await mina.read(SIGN), await theo.read(SIGN)]).toEqual([pointer('by night'), 'by night', 'at dawn']);
  expect(theo.reported()?.onlyHere).toMatchObject({ files: [SIGN], waits: 'diverged' });
  // Time alone sends neither over the other.
  await theo.write('menu.txt', 'cake\n'); await theo.bash();
  expect(await cloud.read(SIGN)).toBe(pointer('by night'));
  await commit(theo, 'At dawn'); await theo.bash();
  expect(await everywhere()).toEqual(all('at dawn'));
}, 60_000);

test('a computer about to be stopped sends it first, and one that was off has it when it is back', async () => {
  const { mina, theo, everywhere } = await shop('by day');
  await theo.stop();
  await mina.write(SIGN, 'by night'); await mina.bash();
  expect(await mina.lost()).toBeNull();
  await theo.start();
  expect(await everywhere()).toEqual(all('by night'));
}, 60_000);
