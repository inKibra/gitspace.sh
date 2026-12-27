// GitSpace's own file work in a checkout and its `.git`, which the workspace's commands can write: whatever they put
// there, GitSpace reads, writes, moves and removes nothing of another project's or outside the checkout.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync, symlinkSync } from 'node:fs';
import { chmod, cp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { GitLfsObjectSchema, type GitLfsObject, type GitLfsStore } from '@gitspace/protocol-workspace';
import { gitScratchRoot } from '@gitspace/supervisor';
import { trickleRemoveTree } from '../src/checkout-gc.js';
import { applyGitCacheCheckpoint, createGitIntermediateCheckpoint, mergeGitBackupIntoWorktree, readGitCacheBase, readGitCheckpointInputStamp, resetGitWorktree, restoreGitIntermediateCheckpoint, saveGitCacheBase, type GitIntermediateCheckpoint } from '../src/git-checkpoint.js';
import { checkoutGitLfs, gitLfsHeldOf, gitLfsPointerFiles, gitLfsRestoreReceipt, hydrateGitLfs, restoreLeftOutGitLfs } from '../src/git-lfs.js';
import { holdExposedFiles, staysOnDisk, waitingFiles } from '../src/git-waiting-files.js';
import { linuxWorktreeEvents, watchGitWorktree } from '../src/git-worktree-watch.js';
import { applicable, boundaries, boundaryFixture, git, removeBoundaryFixtures } from './boundary-fixture.js';
import { ManualWorktreeClock } from './git-worktree-clock.js';

afterAll(removeBoundaryFixtures);

const lfsObject = (payload: string): GitLfsObject => GitLfsObjectSchema.parse({ oid: createHash('sha256').update(payload).digest('hex'), size: Buffer.byteLength(payload) });
const pointerOf = (object: GitLfsObject) => `version https://git-lfs.github.com/spec/v1\noid sha256:${object.oid}\nsize ${object.size}\n`;
const objectPath = (object: GitLfsObject) => `.git/lfs/objects/${object.oid.slice(0, 2)}/${object.oid.slice(2, 4)}/${object.oid}`;
async function* bytes(text: string): AsyncGenerator<Uint8Array> { yield new TextEncoder().encode(text); }

describe.skipIf(!applicable).each(boundaries)('%s boundary: GitSpace’s Git files', (name, applied) => {
  const { root, storefront, ledger, secret, bash, open, close } = boundaryFixture(`git files ${name}`, applied);
  const checkout = storefront.rootPath, theirs = ledger.rootPath;
  const payload = 'the ledger’s own video', object = lfsObject(payload);
  const saved = join(root, 'ledger-as-it-was');
  let before = new Map<string, string>();
  /** Every file of `ledger` with its mode and content. */
  const ledgerFiles = async () => new Map(await Promise.all(readdirSync(theirs, { recursive: true, withFileTypes: true }).filter(entry => !entry.isDirectory())
    .map(entry => join(entry.parentPath, entry.name)).map(async (path): Promise<[string, string]> => [relative(theirs, path), `${(await stat(path)).mode} ${readFileSync(path).toString('base64')}`])));
  const unharmed = async () => {
    const now = await ledgerFiles();
    expect([...new Set([...before.keys(), ...now.keys()])].filter(path => before.get(path) !== now.get(path))).toEqual([]);
  };
  let revision = 0;
  const capture = (lfs?: Parameters<typeof createGitIntermediateCheckpoint>[0]['lfs']) => createGitIntermediateCheckpoint({ repositoryPath: checkout, spaceId: 'storefront', revision: ++revision, lfs });
  /** The version the checkout has, and the one `change` makes of it; `back` returns the checkout to the first. */
  const versions = async (change: string, back: string): Promise<{ previous: GitIntermediateCheckpoint; checkpoint: GitIntermediateCheckpoint }> => {
    const previous = await capture();
    expect(await bash(change)).toStartWith('Exit code: 0');
    const checkpoint = await capture();
    expect(await bash(back)).toStartWith('Exit code: 0');
    return { previous, checkpoint };
  };

  beforeAll(async () => {
    await open();
    await mkdir(join(theirs, 'menu'));
    for (const path of ['menu/rye.txt', 'menu/oven.sh', 'costs.txt']) await writeFile(join(theirs, path), `ledger ${path}\n`);
    await mkdir(dirname(join(theirs, objectPath(object))), { recursive: true });
    await writeFile(join(theirs, objectPath(object)), payload);
    await git(theirs, 'add', '.');
    await git(theirs, 'commit', '-qm', 'Add costs');
    await saveGitCacheBase(theirs, await createGitIntermediateCheckpoint({ repositoryPath: theirs, spaceId: 'ledger', revision: 1 }));
    await cp(theirs, saved, { recursive: true, preserveTimestamps: true });
  });
  beforeEach(async () => {
    await rm(theirs, { recursive: true, force: true });
    await cp(saved, theirs, { recursive: true, preserveTimestamps: true });
    before = await ledgerFiles();
    await rm(checkout, { recursive: true, force: true });
    await mkdir(checkout, { recursive: true });
    await git(checkout, 'init', '-q', '-b', 'main');
    await writeFile(join(checkout, 'prices.txt'), 'prices of storefront\n');
    await writeFile(join(checkout, '.gitignore'), '*.env\n');
    await git(checkout, 'add', '.');
    await git(checkout, 'commit', '-qm', 'Add prices');
  });
  afterAll(close);

  test('a file waits for a person, whatever stands at the names the list and the exclude file are written through', async () => {
    const { previous, checkpoint } = await versions('echo > .gitignore', 'git checkout -q .gitignore && echo key > oven.env');
    await bash(`ln -s ${secret} .git/gitspace-waiting-files.json.new; ln -s ${join(theirs, 'planted')} .git/info/exclude.new`);
    await applyGitCacheCheckpoint({ repositoryPath: checkout, previous, checkpoint });
    await unharmed();
    expect(await waitingFiles(checkout)).toEqual([{ path: 'oven.env', named: false }]);
    expect(readFileSync(join(checkout, '.git/info/exclude'), 'utf8')).toContain('/oven.env\n');
    const paths = await git(checkout, 'ls-tree', '-r', '--name-only', (await capture()).worktreeCommit);
    expect(paths).not.toContain('oven.env');
  });

  test('a list of waiting files that is a link is refused, and one naming paths outside the checkout gets nothing of them', async () => {
    await writeFile(join(root, 'list.json'), JSON.stringify({ files: ['elsewhere.env'], versionFiles: [] }));
    await bash(`ln -s ${join(root, 'list.json')} .git/gitspace-waiting-files.json`);
    await expect(waitingFiles(checkout)).rejects.toThrow('is a link');
    await expect(capture()).rejects.toThrow('is a link');
    const size = (await stat(secret)).size;
    await bash(`rm .git/gitspace-waiting-files.json; echo '{"files":[],"versionFiles":["${relative(checkout, secret)}"]}' > .git/gitspace-waiting-files.json`);
    const stamp = await readGitCheckpointInputStamp(checkout).catch(String);
    expect(stamp).not.toContain(`"${size}"`);
    expect(stamp).toContain('leads outside');
  });

  test('names in the list of waiting files or in a version make nothing outside the folder they are judged in', async () => {
    const outside = `gitspace-boundary-test-${crypto.randomUUID()}`;
    try {
      const { checkpoint } = await versions('echo "*.tmp" > .gitignore', 'git checkout -q .gitignore');
      await bash(`echo '{"files":["../${outside}/"],"versionFiles":[]}' > .git/gitspace-waiting-files.json`);
      await holdExposedFiles(checkout, [checkpoint.worktreeCommit]).catch(() => undefined);
      expect(existsSync(join(gitScratchRoot(), outside))).toBe(false);
      const evil = (await bash(`rm .git/gitspace-waiting-files.json; echo x > oven.env
        blob=$(echo '*.x' | git hash-object -w --stdin)
        inner=$(printf '100644 blob %s\\t.gitignore\\n' $blob | git mktree)
        middle=$(printf '040000 tree %s\\t${outside}\\n' $inner | git mktree)
        top=$(printf '040000 tree %s\\t..\\n' $middle | git mktree)
        git -c user.name=Maya -c user.email=maya@crumbco.example commit-tree $top -m x`)).trim().split('\n').at(-1) ?? '';
      expect(evil).toMatch(/^[0-9a-f]{40}$/u);
      expect(await git(checkout, 'ls-tree', '-r', '--name-only', evil)).toContain(`../${outside}/.gitignore`);
      await expect(holdExposedFiles(checkout, [evil])).rejects.toThrow('leads outside');
      await expect(staysOnDisk(checkout, evil, ['oven.env'])).rejects.toThrow('leads outside');
      expect(existsSync(join(gitScratchRoot(), outside))).toBe(false);
    } finally { await rm(join(gitScratchRoot(), outside), { recursive: true, force: true }); }
  });

  test('an exclude file that is a link is refused before a file is moved aside', async () => {
    const { previous, checkpoint } = await versions('echo sent > oven.env && git add -f oven.env', 'git rm -q --cached oven.env && echo mine > oven.env');
    await bash(`mv .git/info/exclude .git/info/own; ln -s ${secret} .git/info/exclude`);
    // Without namespaces the link leads Git to a file it may not open, and Git refuses first.
    await expect(applyGitCacheCheckpoint({ repositoryPath: checkout, previous, checkpoint })).rejects.toThrow(applied.namespaces ? 'is a link' : 'Permission denied');
    await unharmed();
    expect(readFileSync(join(checkout, 'oven.env'), 'utf8')).toBe('mine\n');
    await bash('mv .git/info/own .git/info/exclude');
    await applyGitCacheCheckpoint({ repositoryPath: checkout, previous, checkpoint });
    expect(readFileSync(join(checkout, 'oven.env'), 'utf8')).toBe('sent\n');
    expect(readFileSync(join(checkout, 'oven.env.gitspace-kept-1'), 'utf8')).toBe('mine\n');
  });

  test('folders and files that become links while a version is applied lead neither a move nor a change of mode outside', async () => {
    const { previous, checkpoint } = await versions(
      'mkdir menu && echo sent > menu/rye.txt && printf "ledger menu/oven.sh\\n" > oven.sh && chmod +x oven.sh',
      'rm -r menu oven.sh && printf "menu/\\noven.sh\\n" >> .git/info/exclude && mkdir menu && echo mine > menu/rye.txt && printf "ledger menu/oven.sh\\n" > oven.sh');
    await expect(applyGitCacheCheckpoint({ repositoryPath: checkout, previous, checkpoint, keep: async files => {
      expect(files).toEqual([{ path: 'menu/rye.txt', kept: 'menu/rye.txt.gitspace-kept-1' }]);
      await bash(`mv menu aside; ln -s ${join(theirs, 'menu')} menu`);
    } })).rejects.toThrow('is a link');
    await unharmed();
    await bash('rm menu; mv aside menu');
    // The mode of a file the version has too is set last.
    await applyGitCacheCheckpoint({ repositoryPath: checkout, previous, checkpoint, keep: async () => { await bash(`rm oven.sh; ln -s ${join(theirs, 'menu/oven.sh')} oven.sh`); } }).catch(() => undefined);
    await unharmed();
    expect(readFileSync(join(checkout, 'menu/rye.txt'), 'utf8')).toBe('sent\n');
    expect(readFileSync(join(checkout, 'menu/rye.txt.gitspace-kept-1'), 'utf8')).toBe('mine\n');
  });

  test('a folder that became a link to another project’s holds nothing a version left out or lost', async () => {
    await bash('mkdir menu && echo mine > menu/rye.txt');
    const version = await capture();
    await bash(`rm -r menu; ln -s ${join(theirs, 'menu')} menu; echo menu >> .git/info/exclude`);
    const next = await createGitIntermediateCheckpoint({ repositoryPath: checkout, spaceId: 'storefront', revision: ++revision, version });
    expect(await git(checkout, 'ls-tree', '-r', '--name-only', next.worktreeCommit)).toBe('.gitignore\nprices.txt\n');
    expect(await staysOnDisk(checkout, next.worktreeCommit, ['menu/rye.txt'], { held: version })).toEqual({ ignored: [], dropped: [] });
    await unharmed();
  });

  test('an index or a merge base that is a link to another project’s is not read', async () => {
    await capture();
    await bash(`ln -s ${join(theirs, '.git/gitspace-replica-base.json')} .git/gitspace-replica-base.json`);
    await expect(readGitCacheBase(checkout)).rejects.toThrow('is a link');
    await bash('rm .git/gitspace-replica-base.json');
    await saveGitCacheBase(checkout, await capture());
    expect((await readGitCacheBase(checkout))?.branch).toBe('main');
    await bash(`rm .git/index; ln -s ${join(theirs, '.git/index')} .git/index`);
    const refused = await capture().then(() => 'captured', String);
    expect(refused).toContain('.git/index is a link');
    expect(refused).not.toContain('costs.txt');
    await unharmed();
  });

  test('a `.git` that leads elsewhere is refused, and Git judges nothing by it', async () => {
    const { checkpoint } = await versions('echo > .gitignore', 'git checkout -q .gitignore && echo mine > "prices of ledger.env"');
    // Read as ignore rules, the file outside says which of its names the checkout has. Git takes the path from the folder
    // it judges in, so only a judgement made in GitSpace's own folder and outside the boundary could reach the file.
    const rules = join(root, 'rules');
    await writeFile(rules, 'prices of ledger.env\n');
    // Where the boundary holds `.git` in place, neither can be put there.
    const aside = `python3 -c 'import os; os.rename(".git", "aside")'`;
    const planted = await bash(`cp -a .git "$TMPDIR/planted" && ${aside} && echo "gitdir: $TMPDIR/planted" > .git && git config core.excludesFile ../${relative(gitScratchRoot(), rules)}`);
    const held = await holdExposedFiles(checkout, [checkpoint.worktreeCommit]).then(async () => (await waitingFiles(checkout)).map(file => file.path), String);
    if (planted.startsWith('Exit code: 0')) expect(held).toContain('.git is not a folder');
    else expect(held).toEqual(['prices of ledger.env']);
    await bash('rm -rf "$TMPDIR/planted"; if [ -f .git ]; then rm .git && mv aside .git; fi');
    const linked = await bash(`${aside} && ln -s ${join(theirs, '.git')} .git`);
    if (linked.startsWith('Exit code: 0')) {
      await expect(readGitCacheBase(checkout)).rejects.toThrow('.git is a link');
      await expect(gitLfsPointerFiles(checkout, ['asset.bin'])).rejects.toThrow('.git is a link');
      await expect(gitLfsRestoreReceipt(checkout, 'clear')).rejects.toThrow('.git is a link');
    }
    await unharmed();
  });

  test('the lists of LFS files and what was restored replace a link, and read none', async () => {
    await writeFile(join(root, 'paths.json'), JSON.stringify(['costs.bin']));
    await bash(`ln -s ${join(root, 'paths.json')} .git/gitspace-lfs-pointers.json; ln -s ${secret} .git/gitspace-lfs-restored.json`);
    expect(await gitLfsPointerFiles(checkout)).toEqual([]);
    expect(await gitLfsRestoreReceipt(checkout, 'read')).toBeUndefined();
    await gitLfsPointerFiles(checkout, ['asset.bin']);
    await gitLfsRestoreReceipt(checkout, [{ path: 'asset.bin', outcome: 'pointer' }]);
    await unharmed();
    expect(readFileSync(join(root, 'paths.json'), 'utf8')).toBe('["costs.bin"]');
    expect(await gitLfsPointerFiles(checkout)).toEqual(['asset.bin']);
    expect(await gitLfsRestoreReceipt(checkout, 'read')).toEqual([{ path: 'asset.bin', outcome: 'pointer' }]);
    await gitLfsRestoreReceipt(checkout, 'clear');
    expect(await gitLfsRestoreReceipt(checkout, 'read')).toBeUndefined();
  });

  const commitPointer = (of: GitLfsObject) => bash(`printf '*.bin filter=lfs -text\\n' > .gitattributes; printf '${pointerOf(of).replaceAll('\n', '\\n')}' > asset.bin; git add . && git -c user.name=Maya -c user.email=maya@crumbco.example commit -qm Video`);
  const emptyStore = (put: (object: GitLfsObject, text: string) => void): GitLfsStore => ({
    has: async () => false, get: async () => null,
    put: async (stored, source) => { let text = ''; for await (const chunk of source) text += Buffer.from(chunk).toString(); put(stored, text); },
  });

  test('another project’s LFS object is neither stored, nor written into the checkout, for a link in the object cache', async () => {
    expect(await commitPointer(object)).toStartWith('Exit code: 0');
    await bash(`mkdir -p ${dirname(objectPath(object))}; ln -s ${join(theirs, objectPath(object))} ${objectPath(object)}`);
    const stored: string[] = [];
    const lfs = { store: emptyStore((_object, text) => { stored.push(text); }), originEnvironment: async () => ({}), canonicalOrigin: null };
    const checkpoint = await capture(lfs);
    expect(stored).toEqual([]);
    expect(await checkoutGitLfs(checkout, 'HEAD')).toEqual(['asset.bin']);
    expect(readFileSync(join(checkout, 'asset.bin'), 'utf8')).toBe(pointerOf(object));
    // A folder of the cache that is a link keeps the download out of it.
    await bash(`rm -r .git/lfs/objects/${object.oid.slice(0, 2)}; ln -s ${join(theirs, 'menu')} .git/lfs/objects/${object.oid.slice(0, 2)}`);
    const access = { store: { has: async () => true, get: async () => bytes(payload) }, originEnvironment: async () => ({}), canonicalOrigin: null };
    await expect(hydrateGitLfs(checkout, [checkpoint.worktreeCommit], undefined, access)).rejects.toThrow('is a link');
    await unharmed();
  });

  test('an LFS file’s contents replace a link at its path, and one behind a link is refused', async () => {
    const own = lfsObject('our own video');
    expect(await commitPointer(own)).toStartWith('Exit code: 0');
    const access = { store: { has: async () => true, get: async () => bytes('our own video') }, originEnvironment: async () => ({}), canonicalOrigin: null };
    expect(await hydrateGitLfs(checkout, ['HEAD'], undefined, access)).toEqual([]);
    await bash(`ln -sf ${secret} asset.bin`);
    expect(await checkoutGitLfs(checkout, 'HEAD')).toEqual([]);
    await unharmed();
    expect(readFileSync(join(checkout, 'asset.bin'), 'utf8')).toBe('our own video');
    expect(await bash('git status --porcelain')).toBe('Exit code: 0\n');
    await bash(`mkdir menu && git mv asset.bin menu/rye.txt && printf 'menu/rye.txt filter=lfs -text\\n' > .gitattributes && git add . && git -c user.name=Maya -c user.email=maya@crumbco.example commit -qm Move && rm -r menu && ln -s ${join(theirs, 'menu')} menu`);
    await expect(checkoutGitLfs(checkout, 'HEAD')).rejects.toThrow('is a link');
    await unharmed();
  });

  test('a large file left out here is put in place, and none behind a link or in place of one', async () => {
    const own = lfsObject('our own video');
    await bash(`mkdir menu && printf '*.bin filter=lfs -text\\n' > .gitattributes && printf '${pointerOf(own).replaceAll('\n', '\\n')}' > menu/oven.bin && git add . && git -c user.name=Maya -c user.email=maya@crumbco.example commit -qm Video`);
    const access = { store: { has: async () => true, get: async () => bytes('our own video') }, originEnvironment: async () => ({}), canonicalOrigin: null };
    expect(await hydrateGitLfs(checkout, ['HEAD'], undefined, access)).toEqual([]);
    /** Git has the file by index and HEAD, and never saw it on the disk, where `standing` leaves something else. */
    const leftOut = (standing: string) => bash(`entry=$(git ls-files -s menu/oven.bin | awk '{ print $1 "," $2 }'); rm -rf menu; ${standing}; git update-index --force-remove menu/oven.bin && git update-index --add --cacheinfo "$entry,menu/oven.bin"`);
    for (const standing of [`ln -s ${join(theirs, 'menu')} menu`, 'echo closed > menu', `mkdir menu && ln -s ${join(theirs, 'costs.txt')} menu/oven.bin`]) {
      expect(await leftOut(standing)).toStartWith('Exit code: 0');
      expect(await restoreLeftOutGitLfs(checkout, 'HEAD')).toEqual([]);
      await unharmed();
    }
    expect(await gitLfsHeldOf(checkout, 'HEAD', ['menu/oven.bin'])).toEqual(['menu/oven.bin']);
    expect(await leftOut('mkdir menu')).toStartWith('Exit code: 0');
    expect(await gitLfsHeldOf(checkout, 'HEAD', ['menu/oven.bin'])).toEqual([]);
    expect(await restoreLeftOutGitLfs(checkout, 'HEAD')).toEqual(['menu/oven.bin']);
    expect(readFileSync(join(checkout, 'menu/oven.bin'), 'utf8')).toBe('our own video');
    expect(await bash('git status --porcelain')).toBe('Exit code: 0\n');
  });

  test('large files nobody committed stay as they are through a discard and a restore, and arrive once committed', async () => {
    const stored = new Map<string, string>();
    const store: GitLfsStore = {
      has: async of => stored.has(of.oid),
      get: async of => { const text = stored.get(of.oid); return text === undefined ? null : bytes(text); },
      put: emptyStore((of, text) => { stored.set(of.oid, text); }).put,
    };
    const lfs = { store, originEnvironment: async () => ({}), canonicalOrigin: null };
    const files = () => ['oven.bin', 'sign.bin', 'prices.txt'].map(path => readFileSync(join(checkout, path), 'utf8'));
    const commit = 'git add -A && git -c user.name=Maya -c user.email=maya@crumbco.example commit -qm Oven';
    expect(await bash(`printf '*.bin filter=lfs -text\\n' > .gitattributes; printf 'by day' > oven.bin; ${commit}`)).toStartWith('Exit code: 0');
    const base = await capture(lfs);
    expect(await bash(`echo rye 4 > prices.txt; printf 'by night' > oven.bin; printf sketch > sign.bin; git add sign.bin`)).toStartWith('Exit code: 0');
    const current = await capture(lfs);
    expect((await resetGitWorktree({ repositoryPath: checkout, current, base, lfs })).toSorted()).toEqual(['oven.bin', 'sign.bin']);
    expect(files()).toEqual(['by night', 'sketch', 'prices of storefront\n']);
    expect((await bash('git diff --cached --name-only')).trim()).toBe('Exit code: 0\nsign.bin');
    expect(await mergeGitBackupIntoWorktree({ repositoryPath: checkout, current: await capture(lfs), base: base.worktreeCommit, backup: current.worktreeCommit })).toEqual({ changes: [{ status: 'M', path: 'prices.txt' }], conflicts: [] });
    expect(files()).toEqual(['by night', 'sketch', 'rye 4\n']);
    // The commit arrives in a checkout that has only the version before it.
    const previous = await capture(lfs);
    expect(await bash(commit)).toStartWith('Exit code: 0');
    const checkpoint = await capture(lfs);
    expect(await bash('git reset -q --hard HEAD~1; echo rye 4 > prices.txt; cat oven.bin; ls sign.bin; true')).toContain('by day');
    await applyGitCacheCheckpoint({ repositoryPath: checkout, previous, checkpoint, lfs });
    expect(files()).toEqual(['by night', 'sketch', 'rye 4\n']);
    expect(await bash('git status --porcelain')).toBe('Exit code: 0\n');
    // One deleted after it arrived is a deletion made here.
    await bash('rm sign.bin');
    expect(await restoreLeftOutGitLfs(checkout, checkpoint.worktreeCommit)).toEqual([]);
    await unharmed();
  }, 60_000);

  test('an inventory of LFS objects that is a link is made again from the history', async () => {
    const head = (await git(checkout, 'rev-parse', 'HEAD')).trim();
    await writeFile(join(root, 'inventory.json'), JSON.stringify({ version: 1, head, objects: [object] }));
    await bash(`ln -s ${join(root, 'inventory.json')} .git/gitspace-lfs-inventory.json`);
    const lfs = { store: { ...emptyStore(() => undefined), has: async () => true }, originEnvironment: async () => ({}), canonicalOrigin: null };
    expect((await capture(lfs)).lfs?.objects).toEqual([]);
    expect(readFileSync(join(root, 'inventory.json'), 'utf8')).toContain(object.oid);
  });

  test('a version is restored over a checkout whose folders lead outside', async () => {
    await bash('mkdir menu && echo ours > menu/rye.txt');
    const checkpoint = await capture();
    await bash(`rm -r menu; ln -s ${join(theirs, 'menu')} menu`);
    await restoreGitIntermediateCheckpoint({ repositoryPath: checkout, checkpoint, branch: 'main' });
    await unharmed();
    expect(readFileSync(join(checkout, 'menu/rye.txt'), 'utf8')).toBe('ours\n');
  });

  test('folders swapped for links while they are watched report no name from outside', async () => {
    const folders = 40;
    await bash(`for n in $(seq 0 ${folders - 1}); do mkdir menu$n; echo ours > menu$n/ours.txt; ln -s ${join(theirs, 'menu')} lead$n; done`);
    const seen = new Set<string>();
    const stops: (() => void)[] = [];
    // Each folder trades names with its link, over and over, and has its own again at the end.
    const swapping = bash(`python3 -c '
import ctypes
libc = ctypes.CDLL(None)
open("swapping", "w").close()
for round in range(300):
    for n in range(${folders}):
        if libc.renameat2(-100, b"menu%d" % n, -100, b"lead%d" % n, 2) != 0: raise OSError("renameat2")
'`);
    try {
      while (!existsSync(join(checkout, 'swapping'))) await setImmediate();
      for (let round = 0; round < 3; round++) stops.push(linuxWorktreeEvents(checkout, async path => { seen.add(path); }, () => undefined));
      expect(await swapping).toBe('Exit code: 0\n');
      /** Writes `path` until it is reported: a watch is added a moment after its folder appears, with nothing to await. */
      const reported = async (path: string): Promise<boolean> => {
        for (const until = performance.now() + 5000; !seen.has(path) && performance.now() < until;) { await writeFile(join(checkout, path), 'x'); await setImmediate(); }
        return seen.has(path);
      };
      await bash('mkdir fresh');
      expect(await reported('fresh/ours.txt')).toBe(true);
      await writeFile(join(theirs, 'menu/watched'), 'x');
      seen.delete('prices.txt');
      // A watcher's folders are read in one order: what `ledger` wrote would be reported before this.
      expect(await reported('prices.txt')).toBe(true);
      expect([...seen].filter(path => path.endsWith('/watched') || path.endsWith('/rye.txt'))).toEqual([]);
    } finally { for (const stop of stops) stop(); }
  }, 30_000);

  test('an excludes file the checkout names is followed inside it, and nowhere else', async () => {
    const outside = join(root, 'watched-rules');
    await writeFile(outside, 'a\n');
    await bash(`echo a > rules; git config core.excludesFile ${outside}`);
    const clock = new ManualWorktreeClock();
    let changes = 0;
    const watching = await watchGitWorktree({ root: checkout, clock, events: () => () => undefined, changed: () => { changes++; }, failed: error => { throw error; } });
    const poll = async () => { clock.advance(5000); await clock.pending(5000); };
    try {
      await writeFile(outside, 'b\n');
      await poll();
      expect(changes).toBe(0);
      await bash('git config core.excludesFile rules');
      for (let round = 0; round < 12; round++) await poll();
      expect(changes).toBe(1);
      await bash('echo b > rules');
      await poll();
      expect(changes).toBe(2);
      await bash(`rm rules; ln -s ${outside} rules`);
      await poll();
      const linked = changes;
      await writeFile(outside, 'c\n');
      await poll();
      expect(changes).toBe(linked);
    } finally { watching.close(); }
  }, 30_000);

  test('a retired checkout still written to while it is deleted leads the deletion nowhere else', async () => {
    const trash = join(root, 'trash'), retired = join(trash, 'retired');
    await mkdir(join(retired, 'menu'), { recursive: true });
    for (const file of ['rye.txt', 'oven.sh']) await writeFile(join(retired, 'menu', file), 'ours\n');
    await chmod(retired, 0o755);
    let swapped = false;
    const readLoad1m = () => {
      // After the first file of `menu` is gone, a process that still runs in the checkout.
      if (!swapped) { swapped = true; renameSync(join(retired, 'menu'), join(retired, 'aside')); symlinkSync(join(theirs, 'menu'), join(retired, 'menu')); }
      return 0;
    };
    const drain = () => trickleRemoveTree(retired, { batchSize: 1, pauseMs: 0, readLoad1m });
    await drain().catch(() => undefined);
    expect(swapped).toBe(true);
    await unharmed();
    await drain();
    expect(existsSync(retired)).toBe(false);
    await unharmed();
  });
});
