import { afterEach, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { machine, run, workspace, type Machine } from './sync-machines.js';

/** Large files (Git LFS) between two computers. One nobody committed stays on the computer it is on, and the version says
 * so of its path; once committed it goes to everybody, and leaves nobody's disk that nobody deleted it from. */

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const SIGN = 'art/sign.psd';
/** The pointer Git holds in place of `contents`. */
const pointer = (contents: string) => `version https://git-lfs.github.com/spec/v1\noid sha256:${new Bun.CryptoHasher('sha256').update(contents).digest('hex')}\nsize ${contents.length}\n`;

/** Mina's and Theo's computers on a workspace whose `*.psd` are large files, with `sign` committed there if given. */
async function shop(sign?: string, depth?: number) {
  const space = await workspace({ '.gitattributes': '*.psd filter=lfs diff=lfs merge=lfs -text\n', 'menu.txt': 'bread\n' });
  const store = new Map<string, Uint8Array>();
  const mina = await machine(space.root, 'mina', space.clouds, store);
  if (sign !== undefined) { await mina.write(SIGN, sign); await commit(mina, 'A sign'); await mina.bash(); }
  const theo = await machine(space.root, 'theo', space.clouds, store, depth);
  cleanups.push(async () => { for (const item of [mina, theo]) await item.stop().catch(() => undefined); await space.close(); });
  const holds = (item: Machine, path = SIGN) => item.read(path).catch(() => null);
  /** What everybody has at `path` once each has run commands and taken what the others sent: contents, or null. */
  const everywhere = async (path = SIGN) => {
    for (let round = 0; round < 2; round++) for (const item of [theo, mina]) { await item.refresh(); await item.bash(); }
    expect([mina.failure(), theo.failure(), ...mina.problems, ...theo.problems]).toEqual([null, null]);
    return { cloud: await space.cloud.read(path).catch(() => null), mina: await holds(mina, path), theo: await holds(theo, path) };
  };
  return { ...space, store, mina, theo, holds, everywhere };
}
const all = (contents: string) => ({ cloud: pointer(contents), mina: contents, theo: contents });
const none = { cloud: null, mina: null, theo: null };
const commit = async (item: Machine, message: string) => { await run(item.checkout, 'add', '-A'); await run(item.checkout, 'commit', '-qm', message); };

/** Leaves `item` as a release before rc.145 left a computer whose install skipped the file: Git there has the version's, by
 * index and HEAD, and the disk what stood there before, or nothing. */
async function leftOut(item: Machine, before: string | null, path = SIGN): Promise<void> {
  const [mode = '', oid = ''] = (await run(item.checkout, 'ls-files', '-s', '--', path)).split(/\s/u);
  if (before === null) await rm(join(item.checkout, path)); else await item.write(path, before);
  await run(item.checkout, 'update-index', '--force-remove', path);
  await run(item.checkout, 'update-index', '--add', '--cacheinfo', `${mode},${oid},${path}`);
}

for (const asleep of [false, true]) for (const [what, before] of [['new', undefined], ['changed', 'by day']] as const) test(`a ${what} large file that was synced before it was committed reaches the other computer, ${asleep ? 'asleep meanwhile' : 'which took each version'}, and stays`, async () => {
  const { cloud, mina, theo, holds, everywhere } = await shop(before);
  if (asleep) await theo.stop();
  await mina.write(SIGN, 'by night, lit'); await mina.bash();
  expect(cloud.current?.lfs?.heldBack).toEqual([{ path: SIGN, kind: before === undefined ? 'added' : 'modified' }]);
  if (!asleep) { await theo.refresh(); expect(await holds(theo)).toBe(before ?? null); }
  await commit(mina, 'Lit'); await mina.bash();
  if (asleep) await theo.start();
  expect(await everywhere()).toEqual(all('by night, lit'));
}, 60_000);

test('a large file made on both computers goes to nobody in place of his own, and his is committed after hers', async () => {
  const { cloud, mina, theo, holds } = await shop();
  await mina.write(SIGN, 'hers'); await theo.write(SIGN, 'his sketch');
  await mina.bash(); await theo.bash(); await mina.refresh();
  await commit(mina, 'Hers'); await mina.bash(); await theo.refresh(); await theo.bash(); await mina.refresh();
  expect([await cloud.read(SIGN), await holds(mina), await holds(theo)]).toEqual([pointer('hers'), 'hers', 'his sketch']);
  await commit(theo, 'His'); await theo.bash(); await mina.refresh();
  expect([await cloud.read(SIGN), await holds(mina), await holds(theo)]).toEqual([pointer('his sketch'), 'his sketch', 'his sketch']);
}, 60_000);

test('a large file that was held back is renamed for everybody', async () => {
  const { mina, everywhere } = await shop();
  await mina.write(SIGN, 'by day'); await mina.bash(); await commit(mina, 'A sign'); await mina.bash();
  expect(await everywhere()).toEqual(all('by day'));
  await run(mina.checkout, 'mv', SIGN, 'art/front.psd'); await mina.bash(); await commit(mina, 'Front'); await mina.bash();
  expect(await everywhere('art/front.psd')).toEqual(all('by day'));
  expect(await everywhere()).toEqual(none);
}, 60_000);

for (const where of ['mina', 'theo'] as const) test(`a large file that was held back is deleted for everybody when ${where === 'mina' ? 'who made it' : 'who just got it'} deletes it`, async () => {
  const { mina, theo, everywhere, holds } = await shop();
  await mina.write(SIGN, 'by day'); await mina.bash(); await theo.refresh(); await commit(mina, 'A sign'); await mina.bash(); await theo.refresh();
  expect(await holds(theo)).toBe('by day');
  await rm(join({ mina, theo }[where].checkout, SIGN)); await { mina, theo }[where].bash();
  expect(await everywhere()).toEqual(none);
}, 60_000);

for (const [what, before] of [['new', null], ['changed', 'by day']] as const) for (const depth of [undefined, 3]) test(`a computer that an earlier release left without a ${what} large file has it after its next command, and nobody loses it${depth ? ', with a short history' : ''}`, async () => {
  const { mina, theo, everywhere, holds } = await shop(before ?? undefined, depth);
  await mina.write(SIGN, 'by night, lit'); await mina.bash(); await commit(mina, 'Lit'); await mina.bash(); await theo.refresh();
  await theo.stop(); await leftOut(theo, before); await theo.start();
  await theo.bash();
  expect(await holds(theo)).toBe('by night, lit');
  expect(await everywhere()).toEqual(all('by night, lit'));
  // From here on it is his to delete.
  await rm(join(theo.checkout, SIGN)); await theo.bash();
  expect(await everywhere()).toEqual(none);
}, 60_000);

test('a computer that an earlier release left without a large file takes the next version, and one without its contents its pointer', async () => {
  const { mina, theo, store, everywhere, holds } = await shop();
  await mina.write(SIGN, 'by day'); await mina.bash(); await commit(mina, 'A sign'); await mina.bash(); await theo.refresh();
  await theo.stop(); await leftOut(theo, null);
  const kept = new Map(store); store.clear();
  await rm(join(theo.checkout, '.git/lfs'), { recursive: true });
  await mina.write('menu.txt', 'buns\n'); await mina.bash();
  await theo.start(); await theo.bash();
  expect([await theo.read('menu.txt'), await holds(theo)]).toEqual(['buns\n', pointer('by day')]);
  for (const [oid, bytes] of kept) store.set(oid, bytes);
  await mina.write('menu.txt', 'rolls\n'); await mina.bash();
  expect(await everywhere()).toEqual(all('by day'));
}, 60_000);

test('what a person put in place of a large file left out by an earlier release is theirs', async () => {
  const { cloud, mina, theo, holds } = await shop('by day');
  await mina.write(SIGN, 'by night, lit'); await mina.bash(); await commit(mina, 'Lit'); await mina.bash(); await theo.refresh();
  await theo.stop(); await leftOut(theo, 'a sketch of his own'); await theo.start(); await theo.bash(); await mina.refresh();
  expect([await cloud.read(SIGN), await holds(mina), await holds(theo)]).toEqual([pointer('by night, lit'), 'by night, lit', 'a sketch of his own']);
}, 60_000);

for (const [what, before] of [['new', null], ['changed', 'by day']] as const) test(`a computer that an earlier release left without a ${what} large file takes its next version before it sent anything`, async () => {
  const { mina, theo, everywhere, holds } = await shop(before ?? undefined);
  await mina.write(SIGN, 'by night, lit'); await mina.bash(); await commit(mina, 'Lit'); await mina.bash(); await theo.refresh();
  await leftOut(theo, before);
  await mina.write(SIGN, 'in the morning'); await commit(mina, 'Morning'); await mina.bash(); await theo.refresh();
  expect([await holds(theo), theo.failure()]).toEqual(['in the morning', null]);
  expect(await everywhere()).toEqual(all('in the morning'));
}, 60_000);

test('a large file deleted here holds up no version that comes before the deletion is sent', async () => {
  const { cloud, mina, theo, everywhere } = await shop('by day');
  await rm(join(theo.checkout, SIGN));
  await cloud.write('menu.txt', 'buns\n'); await theo.refresh();
  expect([await theo.read('menu.txt'), theo.failure()]).toEqual(['buns\n', null]);
  await mina.refresh();
  expect(await everywhere()).toEqual(none);
}, 60_000);

test('a large file nobody committed is named by the command, the sync state and the report, with the computer it is on, until it is committed', async () => {
  const { mina, theo, holds } = await shop('by day');
  const says = (what: string) => `done\n[GitSpace: ${what}. Everybody else has there what was last committed, or nothing.]`;
  const known = async (item: Machine) => { await item.refresh(); return [(await item.status()).onlyHere, (await item.status()).unsent, item.reported()?.onlyHere]; };
  expect(await known(mina)).toEqual([[], [], undefined]);
  // Made by a command; changed is as much only here as new.
  await mina.write(SIGN, 'by night, lit');
  expect(await mina.bash()).toBe(says(`1 large file is only on Mina's laptop until it is committed: ${SIGN}`));
  expect(await mina.bash()).toBe('done');
  expect(await known(mina)).toEqual([[SIGN], [], { files: [SIGN], more: 0 }]);
  // By something that runs meanwhile: the sync state has them at once, the next command's answer names them all.
  for (const name of ['a', 'b', 'c']) await mina.write(`film/${name}.psd`, name);
  await mina.syncNow();
  expect(await known(mina)).toEqual([[SIGN, 'film/a.psd', 'film/b.psd', 'film/c.psd'].toSorted(), [], { files: [SIGN, 'film/a.psd', 'film/b.psd', 'film/c.psd'].toSorted(), more: 0 }]);
  expect(await mina.bash()).toBe(says(`4 large files are only on Mina's laptop until they are committed: ${SIGN}, film/a.psd, film/b.psd and 1 more`));
  // Theo's has none of its own, though the version names hers.
  await theo.refresh();
  expect([await theo.bash(), await holds(theo), ...await known(theo)]).toEqual(['done', 'by day', [], [], undefined]);
  await commit(mina, 'Signs and films');
  expect(await mina.bash()).toBe('done');
  expect(await known(mina)).toEqual([[], [], undefined]);
}, 60_000);
