import { afterEach, expect, spyOn, test } from 'bun:test';
import { chmod, mkdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildAcceptedVersion, applyGitCacheCheckpoint, gitCheckpointIncludes } from '../../account-machine/src/git-checkpoint.js';
import { waitingFiles } from '../../account-machine/src/git-waiting-files.js';
import { Cloud, machine, run, send, VERSIONS, workspace, type CheckoutState, type JournalRow, type Machine } from './sync-machines.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const FILES = { '.gitignore': 'local/\n*.env\n', 'menu.txt': 'bread\n', 'prices.txt': 'one\n', 'src/oven.ts': 'export const oven = 1;\n' };

async function shop(options: Parameters<typeof workspace>[1] & { machines?: string[]; files?: Record<string, string>; objects?: Map<string, Uint8Array> } = {}) {
  const space = await workspace({ ...FILES, ...options.files }, options);
  const machines: Machine[] = [];
  for (const name of options.machines ?? ['mina']) machines.push(await machine(space.root, name, space.clouds, options.objects));
  cleanups.push(async () => { for (const item of machines) await item.stop().catch(() => undefined); await space.close(); });
  return { ...space, machines, mina: machines[0]! };
}
/** The `own_version_fetched` lines logged while `work` runs. */
async function ownFetches(work: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const info = spyOn(console, 'info').mockImplementation((line: unknown) => { if (String(line).includes('own_version_fetched')) lines.push(String(line)); });
  try { await work(); } finally { info.mockRestore(); }
  return lines;
}

/** A Git LFS pointer to `contents`, and the store holding them. */
function largeFile(contents: string) {
  const oid = new Bun.CryptoHasher('sha256').update(contents).digest('hex');
  return { oid, pointer: `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${contents.length}\n`, objects: new Map([[oid, new TextEncoder().encode(contents)]]) };
}

test('the machine builds the very commit the cloud\'s writer makes, for every kind of change a snapshot holds', async () => {
  const space = await workspace(FILES);
  cleanups.push(space.close);
  const { cloud, root } = space, checkout = join(root, 'seed-0');
  const file = (path: string, content: string) => writeFile(join(checkout, path), content);
  const changes: Record<string, () => Promise<unknown>> = {
    'an edit': () => file('menu.txt', 'bread and buns\n'),
    'a new file': () => file('src/flour.ts', 'export const flour = 2;\n'),
    'a staged edit under a later one': async () => { await file('prices.txt', 'two\n'); await run(checkout, 'add', 'prices.txt'); await file('prices.txt', 'three\n'); },
    'a commit': () => run(checkout, 'commit', '-q', '-a', '-m', 'Prices'),
    'a deletion': () => rm(join(checkout, 'src/oven.ts')),
    'a rename, an executable and a link': async () => { await rename(join(checkout, 'menu.txt'), join(checkout, 'card.txt')); await file('bake.sh', 'echo bake\n'); await chmod(join(checkout, 'bake.sh'), 0o755); await symlink('card.txt', join(checkout, 'today')); },
    'conflict markers': () => file('prices.txt', '<<<<<<< cloud\none\n=======\ntwo\n>>>>>>> machine\n'),
    'another branch': () => run(checkout, 'switch', '-q', '-c', 'autumn'),
    'an undone change': () => run(checkout, 'reset', '-q', '--hard'),
  };
  let previous = cloud.current;
  for (const [name, change] of Object.entries(changes)) {
    await change();
    const { sent, accepted } = await send(checkout, cloud, previous);
    expect(accepted.worktreeCommit, name).not.toBe(sent.worktreeCommit);
    expect(await run(checkout, 'cat-file', '--batch-check', '--batch-all-objects').then(all => all.includes(accepted.worktreeCommit)), name).toBe(false);
    expect(await buildAcceptedVersion({ repositoryPath: checkout, previous, sent, accepted }), name).toBe(true);
    expect(await run(checkout, 'rev-parse', VERSIONS), name).toBe(accepted.worktreeCommit);
    expect(await run(checkout, 'rev-parse', `${accepted.worktreeCommit}^2`), name).toBe(accepted.trackedWorktreeCommit);
    previous = accepted;
  }
  // Over a base-branch update, whose commit is a person's.
  previous = await cloud.updateBase('menu.txt', 'a new menu\n');
  await run(checkout, 'fetch', '-q', cloud.dir, previous.worktreeCommit);
  await run(checkout, 'reset', '-q', '--hard', previous.worktreeCommit);
  await run(checkout, 'branch', '-q', '-M', previous.branch);
  await file('menu.txt', 'a newer menu\n');
  const { sent, accepted } = await send(checkout, cloud, previous);
  expect(await buildAcceptedVersion({ repositoryPath: checkout, previous, sent, accepted })).toBe(true);
}, 60_000);

test('the machine builds the first version of a workspace that had none', async () => {
  const space = await workspace(FILES);
  cleanups.push(space.close);
  const checkout = join(space.root, 'seed-0'), cloud = new Cloud(join(space.root, 'new.git'));
  await cloud.init();
  await writeFile(join(checkout, 'menu.txt'), 'buns\n');
  const { sent, accepted } = await send(checkout, cloud, null);
  expect(await buildAcceptedVersion({ repositoryPath: checkout, previous: null, sent, accepted })).toBe(true);
}, 30_000);

test('a version is built only when its id says so: not over another version, nor without the one before', async () => {
  const space = await workspace(FILES);
  cleanups.push(space.close);
  const { cloud, root } = space, checkout = join(root, 'seed-0'), before = cloud.current!;
  await writeFile(join(checkout, 'menu.txt'), 'buns\n');
  await cloud.write('prices.txt', 'two\n');
  const { sent, accepted } = await send(checkout, cloud, before);
  expect(await buildAcceptedVersion({ repositoryPath: checkout, previous: before, sent, accepted })).toBe(false);
  // The files alone, equal or claimed to be, prove nothing.
  expect(await buildAcceptedVersion({ repositoryPath: checkout, previous: before, sent, accepted: { ...sent, checkpointRef: VERSIONS, worktreeCommit: accepted.worktreeCommit } })).toBe(false);
  const lacking = { ...before, worktreeCommit: accepted.worktreeCommit, trackedWorktreeCommit: accepted.trackedWorktreeCommit };
  expect(await buildAcceptedVersion({ repositoryPath: checkout, previous: lacking, sent, accepted })).toBe(false);
  await expect(run(checkout, 'rev-parse', '--verify', VERSIONS)).rejects.toThrow();
}, 30_000);

test('a snapshot the cloud takes as it is causes no fetch and no write to the checkout, and later versions install over it', async () => {
  const { cloud, mina } = await shop();
  await mina.write('menu.txt', 'bread and buns\n');
  await run(mina.checkout, 'add', 'menu.txt');
  await mina.write('src/flour.ts', 'export const flour = 2;\n');
  const paths = ['menu.txt', 'src/flour.ts', 'prices.txt', '.git/index'];
  const stamps = () => Promise.all(paths.map(async path => { const { ino, mtimeNs, ctimeNs } = await stat(join(mina.checkout, path), { bigint: true }); return [path, ino, mtimeNs, ctimeNs].map(String); }));
  const before = await stamps();
  expect(await ownFetches(async () => { await mina.bash(); })).toEqual([]);
  expect(await stamps()).toEqual(before);
  expect(mina.fetched).toEqual([]);
  expect(mina.failure()).toBeNull();
  expect(mina.journal()).toMatchObject({ committed: { worktreeCommit: cloud.current?.worktreeCommit }, pending: false, pendingInstall: null });

  // What Git cleans up leaves all that a later install needs.
  await run(mina.checkout, 'reflog', 'expire', '--expire=now', '--all');
  await run(mina.checkout, 'gc', '-q', '--prune=now');
  expect(await run(mina.checkout, 'fsck', '--connectivity-only')).toBe('');
  const own = cloud.current!;
  const update = await cloud.updateBase('prices.txt', 'five\n');
  await mina.refresh();
  expect(await mina.read('prices.txt')).toBe('five\n');
  expect(await run(mina.checkout, 'rev-parse', 'HEAD')).toBe(update.worktreeCommit);
  expect(await gitCheckpointIncludes(mina.checkout, own, update)).toBe(false);
  await cloud.write('menu.txt', 'cakes\n');
  await mina.refresh();
  expect(await mina.read('menu.txt')).toBe('cakes\n');
  expect(mina.failure()).toBeNull();
}, 60_000);

test('a cloud that words its versions otherwise is fetched from as before, and each such fetch is logged once', async () => {
  const { cloud, mina } = await shop({ form: 'other' });
  await mina.write('menu.txt', 'buns\n');
  const lines = await ownFetches(async () => { await mina.bash(); });
  expect(lines.map(line => JSON.parse(line))).toEqual([{ event: 'own_version_fetched', attachmentId: 'attachment', repository: 'origin', commit: cloud.current?.worktreeCommit }]);
  expect(mina.fetched).toEqual([cloud.current!.worktreeCommit]);
  expect(mina.journal().committed?.worktreeCommit).toBe(cloud.current?.worktreeCommit);
  expect(mina.failure()).toBeNull();
}, 60_000);

test('what the cloud merged is fetched and installed, on both machines', async () => {
  const { cloud, machines, mina } = await shop({ machines: ['mina', 'theo'] });
  const theo = machines[1]!;
  await mina.write('menu.txt', 'buns\n');
  await theo.write('prices.txt', 'nine\n');
  await mina.bash();
  await theo.syncNow();
  await mina.refresh();
  for (const item of machines) {
    expect([await item.read('menu.txt'), await item.read('prices.txt')]).toEqual(['buns\n', 'nine\n']);
    expect(item.journal().committed?.worktreeCommit).toBe(cloud.current?.worktreeCommit);
  }
  expect(theo.fetched).toContain(cloud.current!.worktreeCommit);
}, 60_000);

test('a cloud write that lands before the snapshot is merged with it, and one that lands after is installed next', async () => {
  const { cloud, mina } = await shop();
  await cloud.write('prices.txt', 'two\n');
  await mina.write('menu.txt', 'buns\n');
  mina.faults.answered = async () => { await cloud.write('src/oven.ts', 'export const oven = 3;\n'); };
  await mina.bash();
  await mina.refresh();
  expect([await mina.read('menu.txt'), await mina.read('prices.txt'), await mina.read('src/oven.ts')]).toEqual(['buns\n', 'two\n', 'export const oven = 3;\n']);
  expect((await mina.state()).worktreeTree).toBe(cloud.current!.worktreeTree);
}, 60_000);

test('an edit, a staged change and a commit made while the snapshot is under way stay as they are and are sent next', async () => {
  const { cloud, mina } = await shop();
  await mina.write('menu.txt', 'buns\n');
  mina.faults.answered = async () => {
    await mina.write('prices.txt', 'two\n');
    await run(mina.checkout, 'commit', '-q', '-a', '-m', 'Prices');
    await mina.write('src/oven.ts', 'export const oven = 2;\n');
    await run(mina.checkout, 'add', 'src/oven.ts');
    await mina.write('menu.txt', 'only cakes\n');
  };
  let during: CheckoutState | undefined;
  mina.faults.obtained = async () => { during = await mina.state(); };
  await mina.bash();
  expect(await mina.state()).toEqual(during!);
  const head = await run(mina.checkout, 'rev-parse', 'HEAD');
  await mina.bash();
  expect(await mina.state()).toEqual(during!);
  expect(cloud.current).toMatchObject({ headCommit: head, worktreeTree: during!.worktreeTree, indexTree: during!.indexTree });
  expect(mina.fetched).toEqual([]);
}, 60_000);

test('a file held back from the snapshot, and one that waits for a person, stay as they are', async () => {
  const contents = 'the shop front, by day', oid = new Bun.CryptoHasher('sha256').update(contents).digest('hex');
  const objects = new Map([[oid, new TextEncoder().encode(contents)]]);
  const { cloud, mina } = await shop({ objects, files: { '.gitattributes': '*.jpg filter=lfs diff=lfs merge=lfs -text\n', 'front.jpg': `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${contents.length}\n` } });
  await mina.write('shop.env', 'KEY=secret\n');
  await cloud.write('.gitignore', 'local/\n');
  await mina.refresh();
  await mina.write('front.jpg', 'the shop front, by night');
  await mina.write('menu.txt', 'buns\n');
  mina.faults.answered = async () => { await mina.write('.gitignore', 'local/\ndist/\n'); };
  await mina.bash();
  await mina.bash();
  expect(await mina.read('front.jpg')).toBe('the shop front, by night');
  expect(await mina.read('shop.env')).toBe('KEY=secret\n');
  expect(mina.journal().committed?.lfs?.heldBack).toEqual([{ path: 'front.jpg', kind: 'modified' }]);
  const files = await run(cloud.dir, 'ls-tree', '-r', '--name-only', cloud.current!.worktreeCommit);
  expect(files.split('\n')).not.toContain('shop.env');
  expect(await run(cloud.dir, 'show', `${cloud.current!.worktreeCommit}:.gitignore`)).toBe('local/\ndist/');
  expect(cloud.adopted.has(cloud.current!.worktreeCommit)).toBe(true);
  // The write to .gitignore came from elsewhere; nothing this machine sent was fetched.
  expect(mina.fetched.filter(commit => cloud.adopted.has(commit))).toEqual([]);
}, 60_000);

test('a file ignored by a rule written while the snapshot is under way does not wait for anybody', async () => {
  const { mina } = await shop();
  await mina.write('menu.txt', 'buns\n');
  mina.faults.answered = async () => { await mina.write('oven.log', 'hot\n'); await mina.write('.gitignore', `${FILES['.gitignore']}*.log\n`); };
  await mina.bash();
  expect(await waitingFiles(mina.checkout)).toEqual([]);
  expect(mina.fetched).toEqual([]);
}, 60_000);

test('a file sent by name out of a folder that waits stays in the workspace once it is no longer staged', async () => {
  const { cloud, mina } = await shop();
  await mina.write('local/recipe.txt', 'flour\n');
  await mina.write('local/till.key', 'secret\n');
  await cloud.write('.gitignore', '*.env\n');
  await mina.refresh();
  await run(mina.checkout, 'add', '-f', 'local/recipe.txt');
  await mina.bash();
  const files = async () => (await run(cloud.dir, 'ls-tree', '-r', '--name-only', cloud.current!.worktreeCommit)).split('\n').filter(path => path.startsWith('local/'));
  expect(await files()).toEqual(['local/recipe.txt']);
  await run(mina.checkout, 'reset', '-q', '--', 'local/recipe.txt');
  await mina.bash();
  expect(await files()).toEqual(['local/recipe.txt']);
  expect(mina.fetched.filter(commit => mina.own.has(commit))).toEqual([]);
}, 60_000);

test('a pull that leaves a large file as its pointer has it filled in by the snapshot that follows', async () => {
  const contents = 'the shop front, by day', oid = new Bun.CryptoHasher('sha256').update(contents).digest('hex');
  const objects = new Map([[oid, new TextEncoder().encode(contents)]]);
  const { cloud, mina } = await shop({ objects });
  await mina.write('.gitattributes', '*.jpg filter=lfs diff=lfs merge=lfs -text\n');
  await mina.write('front.jpg', `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${contents.length}\n`);
  await run(mina.checkout, '-c', 'filter.lfs.clean=cat', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false', 'add', '.');
  await run(mina.checkout, '-c', 'filter.lfs.clean=cat', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false', 'commit', '-q', '-m', 'The shop front');
  await mina.bash();
  expect(await mina.read('front.jpg')).toBe(contents);
  expect(mina.failure()).toBeNull();
  expect(mina.fetched).toEqual([]);
  expect(cloud.current?.lfs?.objects).toMatchObject([{ oid }]);
}, 60_000);

test('files sent with conflict markers are still reported as a conflict', async () => {
  const { mina } = await shop();
  await mina.write('menu.txt', '<<<<<<< cloud\nbread\n=======\nbuns\n>>>>>>> machine\n');
  await mina.bash();
  expect(mina.journal().committed?.conflicts).toEqual(['menu.txt']);
  expect(mina.fetched).toEqual([]);
}, 60_000);

test('one sync builds one repository\'s version and fetches the merge of another\'s', async () => {
  const { clouds, mina } = await shop({ clouds: 2 });
  await mina.write('app/menu.txt', 'buns\n');
  await mina.write('lib/menu.txt', 'cakes\n');
  await clouds[1]!.write('prices.txt', 'two\n');
  await mina.syncNow();
  expect(mina.problems).toEqual([]);
  expect(await mina.read('lib/prices.txt')).toBe('two\n');
  for (const [position, cloud] of clouds.entries()) {
    expect(mina.journal(position).committed?.worktreeCommit).toBe(cloud.current?.worktreeCommit);
    expect((await mina.state(position)).worktreeTree).toBe(cloud.current!.worktreeTree);
  }
  expect(mina.fetched).not.toContain(clouds[0]!.current!.worktreeCommit);
  expect(mina.fetched).toContain(clouds[1]!.current!.worktreeCommit);
  // The second one's own version is built after its own last one.
  mina.fetched.length = 0;
  await mina.write('lib/menu.txt', 'pies\n');
  await mina.syncNow();
  expect(await clouds[1]!.read('menu.txt')).toBe('pies\n');
  expect(mina.journal(1).committed?.worktreeCommit).toBe(clouds[1]!.current?.worktreeCommit);
  expect(mina.fetched).toEqual([]);
}, 60_000);

test('an answer that does not arrive is asked for again: the cloud keeps one version, and nothing is fetched', async () => {
  const { cloud, mina } = await shop();
  await mina.write('menu.txt', 'buns\n');
  mina.faults.loseAnswer = true;
  await mina.bash();
  expect(mina.journal().pending).toBe(true);
  const version = cloud.current!.worktreeCommit;
  await mina.stop();
  await mina.start();
  await mina.bash();
  expect(cloud.current?.worktreeCommit).toBe(version);
  expect(mina.journal()).toMatchObject({ committed: { worktreeCommit: version }, pending: false, pendingInstall: null });
  expect(mina.fetched).toEqual([]);
}, 60_000);

test('with the connection gone after the answer, the version is in all the same', async () => {
  const { cloud, mina } = await shop();
  await mina.write('menu.txt', 'buns\n');
  mina.faults.answered = async () => { mina.faults.offline = true; };
  await mina.bash();
  expect(mina.failure()).toBeNull();
  expect(mina.journal()).toMatchObject({ committed: { worktreeCommit: cloud.current?.worktreeCommit }, pendingInstall: null });
}, 60_000);

test('a stop during the install is finished at the next start, whether or not the commit was built', async () => {
  for (const built of [true, false]) {
    const { cloud, mina } = await shop();
    const before = cloud.current!;
    await mina.write('menu.txt', 'buns\n');
    let stopping: Promise<void> | undefined, seen: JournalRow | undefined;
    mina.faults.obtained = async () => {
      seen = mina.journal();
      stopping = mina.stop();
      throw new Error('The machine stopped');
    };
    await mina.bash().catch(() => undefined);
    await stopping;
    // What is about to be installed was written down before anything else, over the version it follows.
    expect(seen).toMatchObject({ committed: { worktreeCommit: before.worktreeCommit }, pendingInstall: { target: { worktreeCommit: cloud.current?.worktreeCommit } } });
    expect(mina.journal()).toMatchObject({ committed: { worktreeCommit: before.worktreeCommit }, pendingInstall: { target: { worktreeCommit: cloud.current?.worktreeCommit } } });
    if (!built) {
      await run(mina.checkout, 'update-ref', VERSIONS, before.worktreeCommit);
      await run(mina.checkout, 'prune', '--expire=now');
      await expect(run(mina.checkout, 'cat-file', '-e', cloud.current!.worktreeCommit)).rejects.toThrow();
    }
    await mina.write('prices.txt', 'two\n');
    await mina.start();
    await mina.bash();
    expect(mina.journal()).toMatchObject({ committed: { worktreeCommit: cloud.current?.worktreeCommit }, pending: false, pendingInstall: null });
    expect((await mina.state()).worktreeTree).toBe(cloud.current!.worktreeTree);
    expect([await mina.read('menu.txt'), await mina.read('prices.txt')]).toEqual(['buns\n', 'two\n']);
    expect(mina.fetched).toEqual([]);
  }
}, 60_000);

test('an install between two versions with the same files leaves the index alone, one with a staged change in it too', async () => {
  const space = await workspace(FILES);
  cleanups.push(space.close);
  const { cloud, root } = space, checkout = join(root, 'seed-0'), before = cloud.current!;
  await mkdir(join(checkout, 'local'));
  await writeFile(join(checkout, 'menu.txt'), 'buns\n');
  const { sent, accepted } = await send(checkout, cloud, before);
  await buildAcceptedVersion({ repositoryPath: checkout, previous: before, sent, accepted });
  await writeFile(join(checkout, 'prices.txt'), 'two\n');
  await run(checkout, 'add', 'prices.txt');
  const index = () => stat(join(checkout, '.git/index'), { bigint: true });
  const { mtimeNs, ino } = await index();
  await applyGitCacheCheckpoint({ repositoryPath: checkout, previous: sent, checkpoint: accepted });
  expect(await index()).toMatchObject({ mtimeNs, ino });
}, 30_000);
