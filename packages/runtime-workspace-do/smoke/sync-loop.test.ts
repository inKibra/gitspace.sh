import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { machine, run, send, workspace, type Cloud, type Machine } from './sync-machines.js';

const cleanups: Array<() => unknown> = [];
/** The `unchanged_snapshots_slowed` lines of the running test. The brake ends any loop, so it must not be what made two
 * machines quiet. */
let slowed: string[] = [];
beforeEach(() => {
  slowed = [];
  const warn = spyOn(console, 'warn').mockImplementation((line: unknown) => { if (String(line).includes('unchanged_snapshots_slowed')) slowed.push(String(line)); });
  cleanups.push(() => warn.mockRestore());
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  expect(slowed).toEqual([]);
});

const FILES = { '.gitignore': '*.env\n', 'menu.txt': 'bread\n', 'prices.txt': 'one\n' };
/** A Git LFS pointer to `contents`, and the store holding them. */
function largeFile(contents: string) {
  const oid = new Bun.CryptoHasher('sha256').update(contents).digest('hex');
  return { oid, pointer: `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${contents.length}\n`, object: { oid, size: contents.length }, bytes: new TextEncoder().encode(contents) };
}
const spring = largeFile('the shop front in spring'), summer = largeFile('the shop front in summer'), autumn = largeFile('the shop front in autumn');

/** Mina's checkout with all of the history and Theo's with its last commit only. `past`: large files that history held
 * and no longer has. */
async function shop(files: Record<string, string> = {}, past: Record<string, string> = {}) {
  const space = await workspace({ ...FILES, ...files }), { cloud, root, clouds } = space, seed = join(root, 'seed-0');
  for (const [path, pointer] of Object.entries(past)) await writeFile(join(seed, path), pointer);
  if (Object.keys(past).length) {
    await run(seed, 'add', '.');
    await run(seed, 'commit', '-q', '-m', 'A shop front');
    await run(seed, 'rm', '-q', ...Object.keys(past));
    await run(seed, 'commit', '-q', '-m', 'A new front');
    await cloud.seed(seed);
  }
  const store = new Map([spring, summer, autumn].map(file => [file.oid, file.bytes]));
  const mina = await machine(root, 'mina', clouds, store), theo = await machine(root, 'theo', clouds, store, 1);
  cleanups.push(async () => { for (const item of [mina, theo]) await item.stop().catch(() => undefined); await space.close(); });
  return { cloud, root, mina, theo };
}
/** Lets each machine hear of the other's versions until neither has anything to add, and says how many versions that
 * took. Still sending in the third round is a loop. */
async function quiet(cloud: Cloud, machines: readonly Machine[]): Promise<number> {
  const before = cloud.known.size;
  for (let round = 0; round < 3; round++) {
    const version = cloud.current?.worktreeCommit;
    for (const item of machines) { await item.refresh(); await item.syncNow(); }
    if (cloud.current?.worktreeCommit === version) return cloud.known.size - before;
  }
  throw new Error('The machines go on replacing each other\'s versions');
}
const listed = (cloud: Cloud) => (cloud.current?.lfs?.objects ?? []).map(({ oid }): string => oid).sort();
const heldBack = (cloud: Cloud) => cloud.current?.lfs?.heldBack ?? [];

test('a machine that may have to update sends its changes and installs nobody else\'s until it has; a command does not wait', async () => {
  const { cloud, mina, theo } = await shop();
  /** From now on Mina's machine may have to update; `asked` resolves once something waits for that. */
  const behind = () => {
    const asked = Promise.withResolvers<void>(), never = Promise.withResolvers<void>();
    mina.faults.updating = () => { asked.resolve(); return never.promise; };
    return asked.promise;
  };
  await theo.write('prices.txt', 'two\n');
  await theo.bash();
  const reading = behind(), refreshed = mina.refresh().catch(() => undefined);
  await reading;
  /** Her own change goes out, comes back with his in it, and waits. */
  const sendsAndWaits = async (menu: string) => {
    await mina.write('menu.txt', menu);
    const sent = Promise.withResolvers<void>();
    mina.faults.answered = async () => { sent.resolve(behind()); };
    const synced = mina.syncNow();
    await sent.promise;
    expect([await cloud.read('menu.txt'), await cloud.read('prices.txt')]).toEqual([menu, await theo.read('prices.txt')]);
    expect(mina.journal().pendingInstall).not.toBeNull();
    return { synced };
  };
  const { synced: stopped } = await sendsAndWaits('rolls\n');
  // The update stops the process.
  await mina.stop();
  await Promise.all([refreshed, stopped]);
  expect(await mina.read('prices.txt')).toBe('one\n');
  mina.faults.updating = null;
  await mina.start();
  await quiet(cloud, [mina, theo]);
  for (const item of [mina, theo]) expect([await item.read('menu.txt'), await item.read('prices.txt')]).toEqual(['rolls\n', 'two\n']);
  // A command would run on old files: it doesn't wait, and what waits goes on for it.
  await theo.write('prices.txt', 'three\n');
  await theo.bash();
  const { synced } = await sendsAndWaits('buns\n');
  await mina.bash();
  await synced;
  expect([await mina.read('menu.txt'), await mina.read('prices.txt')]).toEqual(['buns\n', 'three\n']);
  // Nor does what the command itself sends first.
  await theo.refresh();
  await theo.write('prices.txt', 'four\n');
  await theo.bash();
  await mina.write('menu.txt', 'scones\n');
  await mina.bash();
  expect([await mina.read('menu.txt'), await mina.read('prices.txt')]).toEqual(['scones\n', 'four\n']);
}, 60_000);

test('two machines whose checkouts reach back differently far go quiet, and an edit on either still reaches both', async () => {
  const { cloud, mina, theo } = await shop({}, { 'front.jpg': spring.pointer });
  for (const [editor, other, text] of [[mina, theo, 'buns\n'], [theo, mina, 'cakes\n']] as const) {
    await editor.write('menu.txt', text);
    await editor.bash();
    await quiet(cloud, [other, editor]);
    expect(await other.read('menu.txt')).toBe(text);
    expect(listed(cloud)).toEqual([spring.oid]);
  }
}, 60_000);

test('two machines that each list an object the other lacks settle on both, and name them without having them', async () => {
  const { cloud, mina, theo } = await shop({}, { 'front.jpg': spring.pointer });
  // Theo's checkout remembers a large file of history that Mina's never had.
  const inventory = join(theo.checkout, '.git', 'gitspace-lfs-inventory.json');
  await writeFile(inventory, JSON.stringify({ version: 1, head: await run(theo.checkout, 'rev-parse', 'HEAD'), objects: [autumn.object] }));
  await mina.write('menu.txt', 'buns\n');
  await mina.bash();
  await quiet(cloud, [theo, mina]);
  expect(listed(cloud)).toEqual([spring.oid, autumn.oid].sort());
  for (const item of [mina, theo]) expect(item.failure()).toBeNull();
  // A restart has each list its own again.
  for (const item of [mina, theo]) { await item.stop(); await item.start(); }
  expect(await quiet(cloud, [mina, theo])).toBe(0);
}, 60_000);

test('what a machine no longer lists leaves the version with its next change', async () => {
  const { cloud, mina, theo } = await shop({}, { 'front.jpg': spring.pointer });
  await theo.stop();
  await mina.write('menu.txt', 'buns\n');
  await mina.bash();
  expect(listed(cloud)).toEqual([spring.oid]);
  await run(mina.checkout, 'reset', '-q', '--hard');
  await run(mina.checkout, 'switch', '-q', '--orphan', 'fresh');
  await mina.write('menu.txt', 'a new shop\n');
  await run(mina.checkout, 'add', 'menu.txt');
  await run(mina.checkout, 'commit', '-q', '-m', 'A new shop');
  await mina.bash();
  expect(cloud.current?.branch).toBe('fresh');
  expect(listed(cloud)).toEqual([]);
  await theo.start();
}, 60_000);

const TRACKED = { '.gitattributes': '*.jpg filter=lfs diff=lfs merge=lfs -text\n', 'front.jpg': summer.pointer };

test('a file one machine holds back stays listed while the other holds nothing, and leaves once it is put back', async () => {
  const { cloud, mina, theo } = await shop(TRACKED);
  await mina.write('front.jpg', 'the shop front, by night');
  await mina.bash();
  await quiet(cloud, [theo, mina]);
  expect(heldBack(cloud)).toEqual([{ path: 'front.jpg', kind: 'modified' }]);
  // Theo's own change says nothing of Mina's file, which she names again.
  await theo.write('menu.txt', 'cakes\n');
  await theo.bash();
  await quiet(cloud, [mina, theo]);
  expect(heldBack(cloud)).toEqual([{ path: 'front.jpg', kind: 'modified' }]);
  expect(await mina.read('front.jpg')).toBe('the shop front, by night');
  // Put back while GitSpace is stopped here: that the entry is hers to take back outlives it.
  await mina.stop();
  await mina.write('front.jpg', new TextDecoder().decode(summer.bytes));
  await mina.start();
  await quiet(cloud, [theo, mina]);
  expect(heldBack(cloud)).toEqual([]);
}, 60_000);

test('one file both machines hold back, each for its own reason, stays listed until neither does', async () => {
  const { cloud, mina, theo } = await shop(TRACKED);
  const raw = ['-c', 'filter.lfs.clean=cat', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false'];
  await mina.write('front.jpg', 'by night');
  await theo.write('front.jpg', 'in the rain');
  await run(theo.checkout, ...raw, 'add', 'front.jpg');
  await mina.bash();
  await theo.bash();
  await quiet(cloud, [mina, theo]);
  expect(heldBack(cloud).map(item => item.path)).toEqual(['front.jpg']);
  await mina.write('front.jpg', new TextDecoder().decode(summer.bytes));
  await mina.bash();
  await quiet(cloud, [theo, mina]);
  expect(heldBack(cloud)).toEqual([{ path: 'front.jpg', kind: 'staged' }]);
  await run(theo.checkout, ...raw, 'reset', '-q', '--', 'front.jpg');
  await theo.write('front.jpg', new TextDecoder().decode(summer.bytes));
  await theo.bash();
  await quiet(cloud, [mina, theo]);
  expect(heldBack(cloud)).toEqual([]);
}, 60_000);

test('beside a machine that goes on sending its own list, this one slows down, says so once, and sends a change at once', async () => {
  const { cloud, root, mina, theo } = await shop({}, { 'front.jpg': spring.pointer });
  await theo.stop();
  await mina.write('menu.txt', 'buns\n');
  await mina.bash();
  // A machine of an older release: the same files, and only the objects it knows itself.
  const older = join(root, 'older');
  await run(root, 'clone', '-q', '--no-checkout', cloud.dir, older);
  const answer = async () => {
    const version = cloud.current!;
    await run(older, 'fetch', '-q', cloud.dir, version.worktreeCommit);
    await run(older, 'checkout', '-q', '-f', '-B', version.branch, version.headCommit!);
    await run(older, 'read-tree', '-u', '--reset', version.worktreeCommit);
    await run(older, 'read-tree', version.indexCommit);
    const { sent, accepted } = await send(older, cloud, version, { objects: [], heldBack: [] });
    expect([sent.worktreeTree, sent.indexTree, accepted.worktreeTree]).toEqual([version.worktreeTree, version.indexTree, version.worktreeTree]);
  };
  let sent = 0;
  // Hearing of a version and answering it take a round each.
  for (let round = 0; round < 10; round++) {
    await answer();
    const version = cloud.current!.worktreeCommit;
    await mina.refresh();
    if (cloud.current!.worktreeCommit !== version) sent++;
  }
  expect(sent).toBe(3);
  expect(slowed.splice(0).map(line => JSON.parse(line))).toEqual([{ event: 'unchanged_snapshots_slowed', repository: mina.checkout, sent: 3, waitMs: expect.any(Number) }]);
  await mina.write('menu.txt', 'cakes\n');
  await mina.bash();
  expect(await cloud.read('menu.txt')).toBe('cakes\n');
  expect(listed(cloud)).toEqual([spring.oid]);
  expect(mina.failure()).toBeNull();
  // The change ended the wait: the next list goes at once again.
  await answer();
  expect(listed(cloud)).toEqual([]);
  await mina.refresh();
  await mina.refresh();
  expect(listed(cloud)).toEqual([spring.oid]);
}, 60_000);

/** What two people's computers can have set differently, on Theo's: each case edits on one, then the other, and both
 * end with the same files and nothing left to send. */
const DIFFERENCES: Record<string, { files?: Record<string, string>; set(theo: Machine): Promise<unknown>; edit?(item: Machine): Promise<unknown> }> = {
  'no executable files': {
    set: theo => run(theo.checkout, 'config', 'core.fileMode', 'false'),
    edit: async item => { await item.write('bake.sh', `echo ${item.name}\n`); await chmod(join(item.checkout, 'bake.sh'), 0o755); },
  },
  'line ends of Windows': {
    files: { 'notes.txt': 'one\r\ntwo\r\n' },
    set: theo => run(theo.checkout, 'config', 'core.autocrlf', 'true'),
    edit: item => item.write('notes.txt', `${item.name}\r\ntwo\r\n`),
  },
  'line ends kept as they are, against attributes that convert them': {
    files: { '.gitattributes': '*.txt text=auto\n' },
    set: theo => run(theo.checkout, 'config', 'core.eol', 'crlf'),
    edit: item => item.write('notes.txt', `${item.name}\r\ntwo\r\n`),
  },
  'a filter of its own': {
    files: { '.gitattributes': '*.csv filter=tidy\n', 'till.csv': 'a, b\n' },
    set: theo => run(theo.checkout, 'config', 'filter.tidy.clean', "tr -d ' '"),
    edit: item => item.write('till.csv', `${item.name}, 1\n`),
  },
  'a file Git is told to overlook': {
    set: theo => run(theo.checkout, 'update-index', '--assume-unchanged', 'prices.txt'),
  },
  'a file only announced to Git': {
    set: async theo => { await theo.write('soon.txt', 'soon\n'); await run(theo.checkout, 'add', '-N', 'soon.txt'); },
  },
  'names Git spells out in another form': {
    files: { 'cafe\u0301.txt': 'decomposed\n' },
    set: theo => run(theo.checkout, 'config', 'core.quotePath', 'false'),
    edit: item => item.write('caf\u00e9.txt', `composed by ${item.name}\n`),
  },
  'names that count as one whatever their case': {
    files: { 'Recipe.txt': 'upper\n', 'recipe.txt': 'lower\n' },
    set: theo => run(theo.checkout, 'config', 'core.ignoreCase', 'true'),
    edit: item => item.write('Recipe.txt', `upper by ${item.name}\n`),
  },
};
for (const [name, difference] of Object.entries(DIFFERENCES)) test(`two machines go quiet where one has ${name}`, async () => {
  const { cloud, mina, theo } = await shop(difference.files);
  await difference.set(theo);
  for (const [editor, other] of [[mina, theo], [theo, mina]] as const) {
    await editor.write('menu.txt', `the menu of ${editor.name}\n`);
    await difference.edit?.(editor);
    await editor.bash();
    await quiet(cloud, [other, editor]);
    expect((await other.read('menu.txt')).replaceAll('\r\n', '\n')).toBe(`the menu of ${editor.name}\n`);
  }
  const [hers, his] = [await mina.state(), await theo.state()];
  expect([hers.worktreeTree, his.worktreeTree]).toEqual([cloud.current!.worktreeTree, cloud.current!.worktreeTree]);
  for (const item of [mina, theo]) expect(item.failure()).toBeNull();
}, 60_000);
