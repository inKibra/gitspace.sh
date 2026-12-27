import { afterEach, expect, test } from 'bun:test';
import { chmod, lstat, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { machine, resetTime, run, workspace, type Cloud, type Machine } from './sync-machines.js';

/** A file leaves the version, or somebody's disk, only when somebody deleted it. What the repository's own `.gitignore`
 * ignores leaves the version and stays on every disk; what one computer hides by its own Git settings stays in both. */

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const RULES = '*.env\n';
/** A Git LFS pointer to `contents`. */
function largeFile(contents: string) {
  const oid = new Bun.CryptoHasher('sha256').update(contents).digest('hex');
  return { oid, pointer: `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${contents.length}\n`, bytes: new TextEncoder().encode(contents) };
}
const front = largeFile('the shop front, by day');
const LARGE = { '.gitattributes': '*.jpg filter=lfs diff=lfs merge=lfs -text\n' };

async function shop(files: Record<string, string> = {}, clouds = 1) {
  const space = await workspace({ '.gitignore': RULES, 'menu.txt': 'bread\n', ...files }, { clouds });
  const store = new Map([[front.oid, front.bytes]]);
  const mina = await machine(space.root, 'mina', space.clouds, store), theo = await machine(space.root, 'theo', space.clouds, store);
  cleanups.push(async () => { for (const item of [mina, theo]) await item.stop().catch(() => undefined); await space.close(); });
  return { ...space, mina, theo, store };
}
async function settle(...machines: Machine[]): Promise<void> {
  for (let round = 0; round < 3; round++) for (const item of machines) { await item.refresh(); await item.syncNow(); }
}
/** What a path holds on disk: a file's text, `-> target` for a link, null for nothing. */
async function onDisk(folder: string, path: string): Promise<string | null> {
  const file = join(folder, path), found = await lstat(file).catch(() => null);
  if (!found || found.isDirectory()) return null;
  return found.isSymbolicLink() ? `-> ${await readlink(file)}` : readFile(file, 'utf8');
}
/** The version's files. */
const inVersion = async (cloud: Cloud): Promise<string[]> => (await run(cloud.dir, 'ls-tree', '-r', '-z', '--name-only', cloud.current?.worktreeCommit ?? 'none')).split('\0').filter(Boolean);
/** Has one computer hide what `rules` name, by its own settings. */
const hide = async (item: Machine, rules: string, folder = item.checkout) => {
  const path = join(folder, '.git/info/exclude');
  await writeFile(path, `${await readFile(path, 'utf8').catch(() => '')}\n${rules}`);
};
const write = (path: string, text: string) => (item: Machine) => item.write(path, text);

interface Case { files?: Record<string, string>; paths: string[]; hers(mina: Machine): Promise<unknown>; his(theo: Machine): Promise<unknown>; then?(theo: Machine): Promise<unknown> }
const stays: Record<string, Case> = {
  'his .git/info/exclude names it': { paths: ['oven.log'], hers: write('oven.log', 'hot\n'), his: theo => hide(theo, '*.log\n') },
  'his core.excludesFile names it': {
    paths: ['oven.log'], hers: write('oven.log', 'hot\n'),
    his: async theo => { const rules = join(theo.checkout, '../rules'); await writeFile(rules, '*.log\n'); await run(theo.checkout, 'config', 'core.excludesFile', rules); },
  },
  'he ignores its whole folder': {
    paths: ['build/a.txt', 'build/deep/b.txt'], his: theo => hide(theo, 'build/\n'),
    hers: async mina => { await mina.write('build/a.txt', 'a\n'); await mina.write('build/deep/b.txt', 'b\n'); },
  },
  'it is a link to nowhere': { paths: ['now.log'], hers: mina => symlink('nowhere', join(mina.checkout, 'now.log')), his: theo => hide(theo, '*.log\n') },
  'it is a new large file': { files: LARGE, paths: ['new.jpg'], hers: write('new.jpg', front.pointer), his: async () => {}, then: write('menu.txt', 'rolls\n') },
  'it is a new large file he hides': { files: LARGE, paths: ['new.jpg'], hers: write('new.jpg', front.pointer), his: theo => hide(theo, '*.jpg\n'), then: write('menu.txt', 'rolls\n') },
  'he starts a repository in its folder': { paths: ['vendor/oven/a.txt'], hers: write('vendor/oven/a.txt', 'a\n'), his: async () => {}, then: theo => run(join(theo.checkout, 'vendor/oven'), 'init', '-q') },
  'he commits to a repository in its folder': {
    paths: ['vendor/oven/a.txt'], hers: write('vendor/oven/a.txt', 'a\n'), his: async () => {},
    then: async theo => { const folder = join(theo.checkout, 'vendor/oven'); await run(folder, 'init', '-q'); await run(folder, 'add', '.'); await run(folder, 'commit', '-qm', 'Oven'); },
  },
  'his checkout is sparse': {
    files: { 'docs/one.txt': 'one\n', 'src/two.txt': 'two\n' }, paths: ['docs/new.txt'], hers: write('docs/new.txt', 'new\n'),
    his: theo => run(theo.checkout, 'sparse-checkout', 'set', 'src'), then: write('src/two.txt', 'three\n'),
  },
  'its name or kind is unusual': {
    paths: ['run.sh', 'today', 'empty', 'a b\tc.txt', ':colon', '-dash'], his: theo => hide(theo, '*\n'), then: write('menu.txt', 'rolls\n'),
    hers: async mina => {
      await mina.write('run.sh', 'true\n'); await chmod(join(mina.checkout, 'run.sh'), 0o755); await symlink('menu.txt', join(mina.checkout, 'today'));
      for (const name of ['empty', 'a b\tc.txt', ':colon', '-dash']) await mina.write(name, '');
    },
  },
};
for (const [when, { files, paths, hers, his, then }] of Object.entries(stays)) test(`a shared file stays in the version and on every disk when ${when}`, async () => {
  const { cloud, mina, theo } = await shop(files);
  await his(theo); await hers(mina); await mina.bash(); await theo.refresh();
  const sent = await Promise.all(paths.map(path => onDisk(mina.checkout, path)));
  expect(await Promise.all(paths.map(path => onDisk(theo.checkout, path)))).toEqual(sent);
  await then?.(theo); await theo.bash(); await settle(mina, theo);
  expect(await inVersion(cloud)).toEqual(expect.arrayContaining(paths));
  for (const item of [mina, theo]) expect(await Promise.all(paths.map(path => onDisk(item.checkout, path)))).toEqual(sent);
  expect([mina.failure(), theo.failure(), ...mina.problems, ...theo.problems]).toEqual([null, null]);
}, 60_000);

test('an edit and a deletion of a file his own settings hide reach everybody', async () => {
  const { cloud, mina, theo } = await shop();
  await hide(theo, '*.log\n');
  await mina.write('oven.log', 'hot\n'); await mina.write('till.log', 'open\n'); await mina.bash(); await theo.refresh();
  // Nothing to send twice in a row: the machine remembers how the checkout looked, his hidden file included.
  await theo.syncNow(); await theo.syncNow();
  await theo.write('oven.log', 'cold\n'); await theo.bash(); await mina.refresh();
  expect([await cloud.read('oven.log'), await mina.read('oven.log')]).toEqual(['cold\n', 'cold\n']);
  await rm(join(theo.checkout, 'oven.log')); await theo.bash(); await mina.refresh();
  expect([await cloud.read('oven.log'), await onDisk(mina.checkout, 'oven.log'), await mina.read('till.log')]).toEqual([null, null, 'open\n']);
  // One he hides and never shared is his.
  await theo.write('mine.log', 'mine\n'); await theo.bash();
  expect(await cloud.read('mine.log')).toBeNull();
}, 60_000);

test('a file .gitignore starts to ignore leaves the version and stays on every disk, whoever wrote the rule', async () => {
  const { cloud, mina, theo } = await shop();
  await mina.write('dist/app.js', 'app\n'); await mina.write('oven.log', 'hot\n'); await mina.bash(); await theo.refresh();
  await theo.write('.gitignore', `${RULES}dist/\n`); await theo.bash(); await settle(mina, theo);
  await cloud.write('.gitignore', `${RULES}dist/\n*.log\n`); await settle(mina, theo);
  expect((await inVersion(cloud)).sort()).toEqual(['.gitignore', 'menu.txt']);
  for (const item of [mina, theo]) expect([await item.read('dist/app.js'), await item.read('oven.log'), item.failure()]).toEqual(['app\n', 'hot\n', null]);
}, 60_000);

test('a file .gitignore ignores stays on a disk whose own settings hide its folder', async () => {
  const { cloud, mina, theo } = await shop();
  await hide(mina, 'dist/\n');
  await theo.write('dist/app.js', 'app\n'); await theo.write('dist/till.js', 'till\n'); await theo.bash(); await mina.refresh();
  await theo.write('.gitignore', `${RULES}app.js\n`); await theo.bash(); await settle(mina, theo);
  expect((await inVersion(cloud)).sort()).toEqual(['.gitignore', 'dist/till.js', 'menu.txt']);
  expect([await mina.read('dist/app.js'), await mina.read('dist/till.js')]).toEqual(['app\n', 'till\n']);
}, 60_000);

test('a tracked file .gitignore names stays in the version until Git stops tracking it, and then on every disk', async () => {
  const { cloud, mina, theo } = await shop({ 'dist/app.js': 'app\n' });
  await theo.write('.gitignore', `${RULES}dist/\n`); await theo.bash(); await settle(mina, theo);
  expect(await cloud.read('dist/app.js')).toBe('app\n');
  await run(theo.checkout, 'rm', '-rq', '--cached', 'dist'); await theo.bash(); await settle(mina, theo);
  expect(await cloud.read('dist/app.js')).toBeNull();
  await mina.write('dist/app.js', 'hers\n');
  // HEAD still has the file; going back to the version leaves hers.
  await mina.write('menu.txt', 'rolls\n'); await mina.discard();
  expect([await mina.read('dist/app.js'), await theo.read('dist/app.js'), await mina.read('menu.txt')]).toEqual(['hers\n', 'app\n', 'bread\n']);
}, 60_000);

test('copies that grew apart while ignored are both kept when the file is shared again', async () => {
  const { cloud, mina, theo } = await shop();
  await mina.write('dist/app.js', 'app\n'); await mina.write('dist/till.js', 'till\n'); await mina.bash(); await theo.refresh();
  await theo.write('.gitignore', `${RULES}dist/\n`); await theo.bash(); await settle(mina, theo);
  await mina.write('dist/app.js', 'hers\n'); await theo.write('dist/app.js', 'his\n');
  await theo.write('.gitignore', RULES); await theo.bash(); await settle(mina, theo);
  expect([await cloud.read('dist/app.js'), await cloud.read('dist/till.js')]).toEqual(['his\n', 'till\n']);
  const hers = await Promise.all((await readdir(join(mina.checkout, 'dist'))).map(name => mina.read(`dist/${name}`)));
  expect(hers.sort()).toEqual(['hers\n', 'his\n', 'till\n']);
  expect(await theo.read('dist/app.js')).toBe('his\n');
}, 60_000);

test('a new branch, a discard and a restore leave what a computer hides or the repository ignores', async () => {
  const { cloud, mina, theo } = await shop();
  await hide(theo, '*.log\n');
  await mina.write('oven.log', 'hot\n'); await mina.write('dist/app.js', 'app\n'); await mina.bash(); await theo.refresh();
  await run(theo.checkout, 'checkout', '-q', '-b', 'rolls'); await theo.write('menu.txt', 'rolls\n'); await theo.bash(); await settle(mina, theo);
  expect(await inVersion(cloud)).toEqual(expect.arrayContaining(['oven.log', 'dist/app.js']));
  // Nothing of this has synced: the rule goes back, and the file he rebuilt under it is kept beside the version's.
  theo.faults.offline = true;
  await theo.write('.gitignore', `${RULES}dist/\n`); await theo.write('dist/app.js', 'rebuilt\n'); await theo.write('new.txt', 'new\n'); await theo.write('plan.md', 'plan\n');
  const { backup } = await theo.discard(); theo.faults.offline = false;
  expect([await theo.read('oven.log'), await theo.read('dist/app.js'), await theo.read('dist/app.js.gitspace-kept-1'), await onDisk(theo.checkout, 'new.txt')]).toEqual(['hot\n', 'app\n', 'rebuilt\n', null]);
  if (!backup) throw new Error('Nothing was backed up');
  // Restore: his own hidden file stands where the backup has one, and the backup's rule ignores what is shared now.
  await hide(theo, 'plan.md\n'); await theo.write('plan.md', 'private\n');
  await theo.restore(backup); await settle(mina, theo);
  expect([await theo.read('plan.md'), await theo.read('plan.md.gitspace-kept-1'), await theo.read('oven.log'), await theo.read('dist/app.js')]).toEqual(['plan\n', 'private\n', 'hot\n', 'app\n']);
  expect([await mina.read('new.txt'), await mina.read('dist/app.js'), await cloud.read('dist/app.js'), await cloud.read('plan.md')]).toEqual(['new\n', 'app\n', null, null]);
}, 60_000);

test('each repository of a workspace keeps its own files', async () => {
  const { clouds, mina, theo } = await shop({}, 2);
  const lib = clouds[1]!;
  await hide(theo, '*.log\n', theo.folders[1]);
  await mina.write('lib/oven.log', 'hot\n'); await mina.write('lib/dist/app.js', 'app\n'); await mina.write('app/oven.log', 'warm\n'); await mina.bash(); await theo.refresh();
  await theo.write('lib/.gitignore', `${RULES}dist/\n`); await theo.bash(); await settle(mina, theo);
  expect((await inVersion(lib)).sort()).toEqual(['.gitignore', 'menu.txt', 'oven.log']);
  for (const item of [mina, theo]) expect([await item.read('lib/oven.log'), await item.read('lib/dist/app.js'), await item.read('app/oven.log')]).toEqual(['hot\n', 'app\n', 'warm\n']);
}, 60_000);

test('a machine that was away keeps a file the versions it missed ignored for a while, and not one they deleted', async () => {
  const { cloud, mina, theo } = await shop();
  await mina.write('dist/app.js', 'app\n'); await mina.write('notes.md', 'notes\n'); await mina.bash(); await theo.refresh();
  await theo.stop();
  await mina.write('.gitignore', `${RULES}dist/\n`); await mina.bash();
  await rm(join(mina.checkout, 'notes.md')); await mina.bash();
  await cloud.write('.gitignore', RULES);
  await theo.start(); await settle(mina, theo);
  expect([await theo.read('dist/app.js'), await mina.read('dist/app.js'), await onDisk(theo.checkout, 'notes.md')]).toEqual(['app\n', 'app\n', null]);
  // Nobody here chose to share it again: it waits for them.
  expect((await inVersion(cloud)).sort()).toEqual(['.gitignore', 'menu.txt']);
  await run(theo.checkout, 'add', '-f', 'dist/app.js'); await theo.bash(); await settle(mina, theo);
  expect([await cloud.read('dist/app.js'), await mina.read('dist/app.js')]).toEqual(['app\n', 'app\n']);
}, 60_000);

test('a machine that was away keeps a file another left out by a rule that was gone when its snapshot arrived', async () => {
  const { cloud, mina, theo } = await shop();
  await mina.write('dist/app.js', 'app\n'); await mina.bash(); await theo.refresh();
  await theo.stop();
  await cloud.write('.gitignore', `${RULES}dist/\n`); await mina.refresh();
  await cloud.write('.gitignore', RULES); await mina.syncNow();
  expect((await inVersion(cloud)).sort()).toEqual(['.gitignore', 'menu.txt']);
  await theo.start(); await settle(mina, theo);
  expect([await theo.read('dist/app.js'), await mina.read('dist/app.js'), await cloud.read('dist/app.js')]).toEqual(['app\n', 'app\n', null]);
}, 60_000);

test('a machine that was away keeps an untracked file when an update of the base branch hides how it left', async () => {
  const { cloud, mina, theo } = await shop({ 'old.txt': 'old\n' });
  await mina.write('dist/app.js', 'app\n'); await mina.bash(); await theo.refresh();
  await theo.stop();
  await run(mina.checkout, 'rm', '-q', 'old.txt'); await mina.write('.gitignore', `${RULES}dist/\n`); await mina.bash();
  await cloud.updateBase('menu.txt', 'rolls\n'); await cloud.write('.gitignore', RULES);
  await theo.start(); await settle(mina, theo);
  // What Git tracked was the base branch's to delete.
  expect([await theo.read('dist/app.js'), await theo.read('menu.txt'), await onDisk(theo.checkout, 'old.txt')]).toEqual(['app\n', 'rolls\n', null]);
}, 60_000);

test('an install that stopped after removing a file the version changes does not delete it for everybody', async () => {
  const { cloud, mina, theo } = await shop();
  await theo.stop();
  await mina.write('menu.txt', 'rolls\n'); await mina.bash();
  // `git apply` removes every file it is about to write.
  await rm(join(theo.checkout, 'menu.txt'));
  await theo.start(); await settle(mina, theo);
  // Git can't tell this from a deletion here, so both sides are shown as a conflict, with her text in it.
  expect(cloud.current?.conflicts).toEqual(['menu.txt']);
  for (const text of [await cloud.read('menu.txt'), await mina.read('menu.txt'), await theo.read('menu.txt')]) expect(text).toContain('rolls\n');
}, 60_000);

test('a large file only half done takes nobody the newest one there is: the version\'s, or a commit\'s made since', async () => {
  const { cloud, mina, theo, store } = await shop({ ...LARGE, 'sign.jpg': front.pointer });
  // The cloud has these contents from elsewhere, so her pointer alone reaches everybody, uncommitted.
  const night = largeFile('the shop front, by night'), evening = largeFile('the shop front, evening');
  store.set(night.oid, night.bytes);
  await mina.write('sign.jpg', night.pointer); await mina.bash(); await theo.refresh();
  expect([await cloud.read('sign.jpg'), await theo.read('sign.jpg')]).toEqual([night.pointer, 'the shop front, by night']);
  // Contents nobody uploaded stay on his disk; for everybody else the file stays as it was.
  await theo.write('sign.jpg', 'a sketch'); await theo.bash(); await mina.refresh();
  expect([await cloud.read('sign.jpg'), await theo.read('sign.jpg')]).toEqual([night.pointer, 'a sketch']);
  await theo.write('sign.jpg', 'the shop front, evening'); await run(theo.checkout, 'commit', '-qam', 'Evening');
  await theo.write('sign.jpg', 'another sketch'); await theo.bash();
  expect([await cloud.read('sign.jpg'), await theo.read('sign.jpg')]).toEqual([evening.pointer, 'another sketch']);
}, 60_000);

test('a file shared before its kind became a large one stays in the version and on every disk', async () => {
  const { cloud, mina, theo } = await shop();
  await mina.write('oven.jpg', 'a small photo'); await run(mina.checkout, 'add', 'oven.jpg'); await mina.bash(); await theo.refresh();
  expect([await cloud.read('oven.jpg'), await theo.read('oven.jpg')]).toEqual(['a small photo', 'a small photo']);
  await mina.write('.gitattributes', LARGE['.gitattributes']); await run(mina.checkout, 'add', '.gitattributes');
  await run(mina.checkout, 'commit', '-qm', 'Large files', '--', '.gitattributes');
  await mina.bash(); await settle(theo, mina);
  expect(await inVersion(cloud)).toContain('oven.jpg');
  for (const item of [mina, theo]) expect(await item.read('oven.jpg')).toBe('a small photo');
}, 60_000);

/** Random histories: two people and the cloud write, delete, ignore, hide, stage and discard, with lost answers and
 * restarts. After each sync, a path that left the version or a disk must have been deleted, as what it held, by a step.
 * `KEPT_FILES_SEEDS=<first>-<last>` runs others than the few of the suite. */
const [FIRST = 1, LAST = 3] = (process.env.KEPT_FILES_SEEDS ?? '1-3').split('-').map(Number);
const STEPS = 30;
const PATHS = ['menu.txt', 'oven.log', 'dist/app.js', 'dist/deep/till.js', 'notes.md'];
const REPOSITORY_RULES = [RULES, `${RULES}dist/\n`, `${RULES}*.log\n`, `${RULES}app.js\n*.md\n`, `${RULES}dist/*\n!dist/deep/\n`];
const OWN_RULES = ['', '*.log\n', 'dist/\n', '*.js\nnotes.md\n', '*\n'];

async function files(folder: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name).slice(folder.length + 1);
    if (entry.isFile() && path !== '.git' && !path.startsWith('.git/')) found.set(path, await readFile(join(folder, path), 'utf8'));
  }
  return found;
}
for (let seed = FIRST; seed <= LAST; seed++) test(`a file goes only when a step deleted it, history ${seed}`, async () => {
  let random = seed * 2_654_435_761 >>> 0;
  const next = () => {
    random = random + 0x6D2B79F5 >>> 0;
    let value = Math.imul(random ^ random >>> 15, 1 | random);
    value = value + Math.imul(value ^ value >>> 7, 61 | value) ^ value;
    return ((value ^ value >>> 14) >>> 0) / 4_294_967_296;
  };
  const pick = <T>(from: readonly T[]): T => { const at = from[Math.floor(next() * from.length)]; if (at === undefined) throw new Error('Nothing to pick from'); return at; };
  resetTime();
  const { cloud, root, mina, theo } = await shop();
  // An empty repository, for Git to judge paths in by one `.gitignore` alone.
  const rules = join(root, 'rules');
  await run(root, 'init', '-q', rules);
  const steps: string[] = [], wrong: string[] = [];
  /** `path` and what it held, for each deletion a step made. */
  const deleted = new Set<string>();
  const entry = (path: string, held: string | null | undefined) => `${path}\n${held}`;
  /** Every text the versions have had at a path: deleting a file deletes the copies of a disk that is behind too. */
  const shared = new Map<string, Set<string | null>>();
  const share = (path: string, text: string | null) => { shared.set(path, (shared.get(path) ?? new Set()).add(text)); };
  share('menu.txt', 'bread\n');
  const deletes = (path: string, held: string | null) => { for (const text of [held, ...shared.get(path) ?? []]) deleted.add(entry(path, text)); };
  /** What the last backup a machine made holds at a path. */
  const backedUp = async (item: Machine, path: string): Promise<string | null> => {
    const last = (await run(cloud.dir, 'for-each-ref', '--format=%(refname)', `refs/gitspace/backups/${item.name}/`)).split('\n').filter(Boolean).sort().at(-1);
    return last ? run(cloud.dir, 'show', `${last}:${path}`).then(text => `${text}\n`, () => null) : null;
  };
  /** Whether the `.gitignore` of a version made since `before`, or of the snapshot it was made of, ignores a path. */
  const ruledOut = async (path: string, before: string): Promise<boolean> => {
    for (const line of (await run(cloud.dir, 'rev-list', '--first-parent', '--parents', cloud.current?.worktreeCommit ?? 'none', '--not', before)).split('\n')) {
      const [made = '', ...parents] = line.split(' ');
      for (const commit of [made, parents.at(-1) ?? made]) {
        await writeFile(join(rules, '.gitignore'), await run(cloud.dir, 'show', `${commit}:.gitignore`));
        if (await run(rules, 'check-ignore', '-q', '--no-index', '--', path).then(() => true, () => false)) return true;
      }
    }
    return false;
  };
  const sync = async (act: () => Promise<unknown>) => {
    const last = cloud.current?.worktreeCommit ?? 'none', version = await inVersion(cloud), held = new Map(await Promise.all(version.map(async path => [path, await cloud.read(path)] as const)));
    const disks = await Promise.all([mina, theo].map(async one => ({ one, before: await files(one.checkout) })));
    await act();
    const now = new Set(await inVersion(cloud));
    for (const path of now) share(path, await cloud.read(path));
    for (const path of version) if (!now.has(path) && !deleted.has(entry(path, held.get(path))) && !await ruledOut(path, last)) wrong.push(`step ${steps.length}: ${path} left the version`);
    for (const { one, before } of disks) {
      const after = await files(one.checkout), texts = new Set(after.values());
      for (const [path, text] of before) {
        // An edit that met a deletion is kept under the name of a conflict copy, and a discarded one in the backup.
        if (after.has(path) || deleted.has(entry(path, text)) || texts.has(text) || await backedUp(one, path) === text) continue;
        wrong.push(`step ${steps.length}: ${path} left ${one.name}'s disk`);
      }
    }
  };
  for (let step = 0; step < STEPS; step++) {
    const item = pick([mina, theo]), path = pick(PATHS), text = `${path} ${step}\n`;
    const act = pick(['write', 'write', 'write', 'delete', 'rule', 'hide', 'hide', 'stage', 'untrack', 'commit', 'cloud write', 'cloud delete', 'cloud rule', 'lose', 'restart', 'discard', 'sync', 'sync', 'sync', 'notice', 'notice']);
    steps.push(`${step} ${item.name} ${act} ${path}`);
    if (act === 'write') await item.write(path, text);
    else if (act === 'delete') {
      deletes(path, await onDisk(item.checkout, path));
      await rm(join(item.checkout, path), { force: true });
    } else if (act === 'rule') await item.write('.gitignore', pick(REPOSITORY_RULES));
    else if (act === 'hide') {
      const rules = join(item.checkout, '.git/info/exclude'), kept = (await readFile(rules, 'utf8')).split('# hidden here\n')[0];
      await writeFile(rules, `${kept}# hidden here\n${pick(OWN_RULES)}`);
    } else if (act === 'stage') { if (await onDisk(item.checkout, path) !== null) await run(item.checkout, 'add', '-f', '--', path); }
    else if (act === 'untrack') await run(item.checkout, 'rm', '-q', '--cached', '--ignore-unmatch', '-f', '--', path);
    else if (act === 'commit') await run(item.checkout, 'commit', '-q', '--allow-empty', '-m', `Step ${step}`);
    else if (act === 'cloud write') { await cloud.write(path, text); share(path, text); }
    else if (act === 'cloud delete') {
      deletes(path, await cloud.read(path));
      if (await cloud.read(path) !== null) await cloud.write(path, null);
    } else if (act === 'cloud rule') await cloud.write('.gitignore', pick(REPOSITORY_RULES));
    else if (act === 'lose') item.faults.loseAnswer = true;
    else if (act === 'restart') await sync(async () => { await item.stop(); await item.start(); });
    else if (act === 'discard') {
      const before = await files(item.checkout);
      const last = new Set((await run(item.checkout, 'ls-tree', '-r', '-z', '--name-only', item.journal().committed?.worktreeCommit ?? 'none')).split('\0'));
      // A new file goes into the backup. The cloud may have it all the same, when the answer to its snapshot was lost.
      const hidden = new Set((await run(item.checkout, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard')).split('\0'));
      for (const [name, held] of before) if (!last.has(name) && !hidden.has(name)) deletes(name, held);
      await sync(() => item.discard());
      const after = new Set((await files(item.checkout)).values());
      for (const [name, held] of before) {
        const safe = after.has(held) || shared.get(name)?.has(held) || await backedUp(item, name) === held;
        if (!safe && name !== '.gitignore') wrong.push(`step ${step}: ${name} was lost by a discard`);
      }
    } else if (act === 'sync') await sync(() => item.syncNow());
    else await sync(() => item.refresh());
    if (wrong.length) throw new Error(`${wrong.join('\n')}\n${steps.join('\n')}`);
  }
  for (const item of [mina, theo, mina, theo, mina, theo]) { await sync(() => item.refresh()); await sync(() => item.syncNow()); }
  if (wrong.length) throw new Error(`${wrong.join('\n')}\n${steps.join('\n')}`);
  // What is shared is the same everywhere, unless a machine says it is behind.
  if (mina.failure() === null && theo.failure() === null) for (const path of await inVersion(cloud)) {
    const shared = await cloud.read(path);
    for (const item of [mina, theo]) if (await onDisk(item.checkout, path) !== shared) throw new Error(`${path} differs on ${item.name}'s disk\n${steps.join('\n')}`);
  }
}, 120_000);
