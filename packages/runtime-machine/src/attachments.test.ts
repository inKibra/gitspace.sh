import { expect, test } from 'bun:test';
import { link, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeAttachmentSchema } from '@gitspace/protocol-runtime';
import { ExecutorJournal, type LocalAttachment } from './journal.js';
import { prepareMachineAttachment } from './attachments.js';
import { CHECKOUT_ACQUIRING_MARKER } from './artifactfs.js';
import { moveLinkedObjects, objectStorePath } from './object-store.js';
import type { RunExecutorCommand } from './commands.js';

const runGit: RunExecutorCommand = async command => {
  const child = Bun.spawn(['git', ...command.args], { cwd: command.cwd, stdout: 'pipe', stderr: 'pipe' });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { exitCode, output: stdout + stderr };
};
const git = async (cwd: string, ...args: string[]) => { if ((await runGit({ application: 'git', args, cwd, attemptId: 'test', sequence: 0, deadlineAt: new Date(Date.now() + 60_000).toISOString(), signal: new AbortController().signal })).exitCode !== 0) throw new Error(`git ${args.join(' ')} failed`); };

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'attachments-'));
  const rootPath = join(directory, 'workspace');
  const journal = new ExecutorJournal(join(directory, 'journal.sqlite'));
  const attachment = RuntimeAttachmentSchema.parse({ attachmentId: 'checkout', projectId: 'project', workspaceId: 'workspace', machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'feature' }, state: 'attaching', capabilities: [], updatedAt: new Date().toISOString() });
  // No source: a checkout the attach does not accept as existing reaches acquisition, which then reports the missing source.
  const prepare = () => prepareMachineAttachment(journal, {
    enrolled: { attachment, executionSecret: 'secret' }, source: null, canonicalPath: rootPath, spacesRoot: directory,
    deadlineAt: new Date(Date.now() + 60_000).toISOString(), signal: new AbortController().signal, prerequisites: async () => {},
  }, runGit);
  /** A checkout with one commit, HEAD detached on it, as acquisition leaves it before the branch step. */
  const detached = async (branches: boolean) => {
    await git(directory, 'init', '-q', '-b', 'source', rootPath);
    await writeFile(join(rootPath, 'file'), 'content');
    await git(rootPath, 'add', 'file');
    await git(rootPath, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'source');
    await git(rootPath, 'checkout', '-q', '--detach');
    if (!branches) await git(rootPath, 'update-ref', '-d', 'refs/heads/source');
  };
  return { directory, rootPath, prepare, detached, close: async () => { journal.close(); await rm(directory, { recursive: true, force: true }); } };
}

test('an acquisition that failed part way is acquired again instead of blocking every attach', async () => {
  const f = await fixture();
  try {
    await f.detached(true);
    await writeFile(join(f.rootPath, '.git', CHECKOUT_ACQUIRING_MARKER), '');
    await expect(f.prepare()).rejects.toThrow('The cloud did not send a source');
    expect(existsSync(f.rootPath)).toBe(false);
  } finally { await f.close(); }
});

test('a checkout left detached without branches by an earlier version is recognised as unfinished', async () => {
  const f = await fixture();
  try {
    await f.detached(false);
    await expect(f.prepare()).rejects.toThrow('The cloud did not send a source');
    expect(existsSync(f.rootPath)).toBe(false);
  } finally { await f.close(); }
});

test('a finished checkout someone detached is kept and named, not removed', async () => {
  const f = await fixture();
  try {
    await f.detached(true);
    await expect(f.prepare()).rejects.toThrow('not on the workspace branch feature (its HEAD is detached)');
    expect(existsSync(f.rootPath)).toBe(true);
  } finally { await f.close(); }
});

const output = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
};
/** Every object file in a git directory's `objects`, as paths. */
const objectFiles = async (gitDirectory: string) => (await readdir(join(gitDirectory, 'objects'), { recursive: true }))
  .filter(name => /^(?:pack\/.*\.|[0-9a-f]{2}\/)/u.test(name)).map(name => join(gitDirectory, 'objects', name)).toSorted();

/** A source repository with two commits. */
async function server(directory: string, name: string): Promise<{ path: string; second: string; first: string }> {
  const path = join(directory, name);
  output(directory, 'init', '-q', '-b', 'main', path);
  for (const [index, content] of ['one', 'two'].entries()) {
    await writeFile(join(path, 'shared'), `${name} kept across commits\n`.repeat(500));
    await writeFile(join(path, 'file'), `${name} ${content}`);
    output(path, 'add', '.');
    output(path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', `commit ${index}`);
  }
  const [second = '', first = ''] = output(path, 'rev-list', 'main').split('\n');
  return { path, second, first };
}

/** A machine whose projects' repositories are at `sources`, reached through Artifacts addresses. */
async function machine() {
  const directory = await mkdtemp(join(tmpdir(), 'stores-'));
  const spacesRoot = join(directory, 'spaces');
  const journal = new ExecutorJournal(join(directory, 'journal.sqlite'));
  return {
    directory, spacesRoot, journal,
    /** Attaches a workspace at `sources`' commits, by repository id, and returns its root. */
    async attach(projectId: string, workspaceId: string, sources: Record<string, { path: string; commit: string }>, options: { repositories?: LocalAttachment['repositories']; originCache?: string } = {}) {
      const rootPath = join(spacesRoot, projectId, workspaceId);
      const attachment = RuntimeAttachmentSchema.parse({ attachmentId: `${projectId}-${workspaceId}`, projectId, workspaceId, machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: workspaceId }, state: 'attaching', capabilities: [], updatedAt: new Date().toISOString() });
      let acquired: string[] = [];
      await prepareMachineAttachment(journal, {
        enrolled: { attachment, executionSecret: 'secret' }, canonicalPath: rootPath, spacesRoot, repositories: options.repositories, deadlineAt: new Date(Date.now() + 60_000).toISOString(), signal: new AbortController().signal,
        prerequisites: async (_local, _signal, created) => { acquired = [...created].sort(); },
        source: {
          repositories: Object.entries(sources).map(([repoId, source]) => ({
            repoId, repository: { remote: `https://artifacts.invalid/${repoId}`, ref: 'refs/heads/main', commit: source.commit, layers: [] }, requiresFiltersOrSubmodules: false,
            host: { ensureDaemon: async () => { throw new Error('Git acquisition must not start a daemon'); }, gitEnvironment: async () => ({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${source.path}.insteadOf`, GIT_CONFIG_VALUE_0: `https://artifacts.invalid/${repoId}` }) },
            hydrateLfs: async () => {}, submoduleEnvironment: async () => ({}), originCache: options.originCache,
          })),
        },
      }, runGit);
      return { rootPath, acquired };
    },
    close: async () => { journal.close(); await rm(directory, { recursive: true, force: true }); },
  };
}

test('a project’s checkouts are made of the objects GitSpace fetched for it once', async () => {
  const m = await machine();
  try {
    const source = await server(m.directory, 'app');
    const base = await m.attach('project', 'project', { origin: { path: source.path, commit: source.first } });
    const feature = await m.attach('project', 'feature', { origin: { path: source.path, commit: source.second } });
    const store = objectStorePath(m.spacesRoot, 'project', 'origin');
    for (const [{ rootPath, acquired }, branch, commit, content] of [[base, 'project', source.first, 'app one'], [feature, 'feature', source.second, 'app two']] as const) {
      expect(acquired).toEqual(['origin']);
      expect(output(rootPath, 'symbolic-ref', '--short', 'HEAD')).toBe(branch);
      expect(output(rootPath, 'rev-parse', 'HEAD')).toBe(commit);
      expect(readFileSync(join(rootPath, 'file'), 'utf8')).toBe(content);
      expect(output(rootPath, 'status', '--porcelain')).toBe('');
      expect(output(rootPath, 'for-each-ref', '--format=%(refname)')).toBe(`refs/heads/${branch}`);
      expect(output(rootPath, 'fsck', '--no-dangling')).toBe('');
      expect(await objectFiles(join(rootPath, '.git'))).toEqual([]);
      expect(readFileSync(join(rootPath, '.git/objects/info/alternates'), 'utf8')).toBe(`${join(store, 'objects')}\n`);
    }
    // A commit the store holds needs no remote.
    const again = await m.attach('project', 'again', { origin: { path: join(m.directory, 'gone'), commit: source.second } });
    expect(readFileSync(join(again.rootPath, 'file'), 'utf8')).toBe('app two');
    // Nothing but the stores is left of putting them together, and one checkout's removal leaves the others whole.
    expect(await readdir(join(m.spacesRoot, '.gitspace-objects/project'))).toEqual(['origin.git']);
    await rm(base.rootPath, { recursive: true });
    expect(output(feature.rootPath, 'fsck', '--no-dangling')).toBe('');
  } finally { await m.close(); }
});

test('a new checkout takes nothing from another’s folder, whatever its workspace put there', async () => {
  const m = await machine();
  try {
    const app = await server(m.directory, 'app'), ledger = await server(m.directory, 'ledger');
    const theirs = await m.attach('crumb-co', 'ledger', { origin: { path: ledger.path, commit: ledger.second } });
    const mine = await m.attach('riverbend-bakery', 'riverbend-bakery', { origin: { path: app.path, commit: app.first } });
    await rm(join(mine.rootPath, '.git/objects/pack'), { recursive: true });
    await symlink(objectStorePath(m.spacesRoot, 'crumb-co', 'origin') + '/objects/pack', join(mine.rootPath, '.git/objects/pack'));
    await writeFile(join(mine.rootPath, '.git/objects/info/alternates'), `${join(theirs.rootPath, '.git/objects')}\n${join(objectStorePath(m.spacesRoot, 'crumb-co', 'origin'), 'objects')}\n`);
    await writeFile(join(mine.rootPath, '.git/packed-refs'), `${ledger.second} refs/heads/theirs\n`);
    const next = await m.attach('riverbend-bakery', 'next', { origin: { path: app.path, commit: app.second } });
    expect(readFileSync(join(next.rootPath, 'file'), 'utf8')).toBe('app two');
    expect(Bun.spawnSync(['git', 'cat-file', '-e', ledger.second], { cwd: next.rootPath }).exitCode).not.toBe(0);
    expect(output(next.rootPath, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/next');
  } finally { await m.close(); }
});

test('a new store starts from GitSpace’s cache of the origin, and without what it can’t take from it', async () => {
  const m = await machine();
  try {
    const source = await server(m.directory, 'app');
    const originCache = join(m.directory, 'origins/project.git');
    output(m.directory, 'clone', '-q', '--bare', `file://${source.path}`, originCache);
    const taken = await m.attach('project', 'taken', { origin: { path: source.path, commit: source.second } }, { originCache });
    expect(output(taken.rootPath, 'fsck', '--no-dangling')).toBe('');
    const store = objectStorePath(m.spacesRoot, 'project', 'origin');
    expect(Math.max(...await Promise.all((await objectFiles(store)).map(async path => (await stat(path)).nlink)))).toBeGreaterThan(1);
    // The pack links, then this entry does not.
    await mkdir(join(originCache, 'objects/ff/unlinkable'), { recursive: true });
    const partly = await m.attach('other', 'partly', { origin: { path: source.path, commit: source.second } }, { originCache });
    expect(readFileSync(join(partly.rootPath, 'file'), 'utf8')).toBe('app two');
    expect(output(partly.rootPath, 'fsck', '--no-dangling')).toBe('');
  } finally { await m.close(); }
});

test('a workspace of two repositories acquires each in its folder at its commit, from a store each', async () => {
  const m = await machine();
  try {
    const repositories = [{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'lib' }];
    const app = await server(m.directory, 'app-server'), lib = await server(m.directory, 'lib-server');
    const { rootPath, acquired } = await m.attach('project', 'feature', { origin: { path: app.path, commit: app.second }, lib: { path: lib.path, commit: lib.first } }, { repositories });
    expect(acquired).toEqual(['lib', 'origin']);
    // The workspace root is a plain folder holding the two checkouts.
    expect(existsSync(join(rootPath, '.git'))).toBe(false);
    for (const [folder, commit, content] of [['app', app.second, 'app-server two'], ['lib', lib.first, 'lib-server one']] as const) {
      const root = join(rootPath, folder);
      expect(output(root, 'symbolic-ref', '--short', 'HEAD')).toBe('feature');
      expect(output(root, 'rev-parse', 'HEAD')).toBe(commit);
      expect(readFileSync(join(root, 'file'), 'utf8')).toBe(content);
      expect(existsSync(join(root, '.git', CHECKOUT_ACQUIRING_MARKER))).toBe(false);
    }
    // A folder replaced by a link is refused, not followed.
    await rm(join(rootPath, 'lib'), { recursive: true });
    await symlink(m.directory, join(rootPath, 'lib'));
    await expect(m.attach('project', 'feature', { origin: { path: app.path, commit: app.second }, lib: { path: lib.path, commit: lib.first } }, { repositories })).rejects.toThrow('is not a folder');
  } finally { await m.close(); }
});

test('checkouts linked to one another before stores existed share through the store instead, once', async () => {
  const m = await machine();
  try {
    const source = await server(m.directory, 'app');
    const store = objectStorePath(m.spacesRoot, 'project', 'origin');
    const checkouts = ['one', 'two'].map(name => join(m.spacesRoot, 'project', name));
    const [one = '', two = ''] = checkouts;
    output(m.directory, 'clone', '-q', '--no-local', source.path, one);
    await writeFile(join(one, 'loose'), 'a loose object');
    output(one, 'add', 'loose');
    // As they were made: the same files under both names.
    if (Bun.spawnSync(['cp', '-al', one, two]).exitCode !== 0) throw new Error('cp failed');
    const shared = await objectFiles(join(one, '.git'));
    expect(shared.length).toBeGreaterThan(2);
    let busy = true;
    await moveLinkedObjects({ checkout: one, store: `${store}.other`, busy: async () => busy });
    expect(await objectFiles(join(one, '.git'))).toEqual(shared);
    busy = false;
    await moveLinkedObjects({ checkout: two, store, busy: async () => busy });
    const third = join(m.spacesRoot, 'project', 'three');
    if (Bun.spawnSync(['cp', '-al', one, third]).exitCode !== 0) throw new Error('cp failed');
    await moveLinkedObjects({ checkout: third, store, busy: async () => busy });
    for (const checkout of [two, third]) {
      expect(output(checkout, 'fsck', '--no-dangling')).toBe('');
      expect(output(checkout, 'show', ':loose')).toBe('a loose object');
      for (const path of await objectFiles(join(checkout, '.git'))) expect([path, (await stat(path)).nlink]).toEqual([path, 1]);
    }
    expect((await objectFiles(store)).filter(path => path.endsWith('.pack'))).toHaveLength(1);
    // What a workspace links later is its own, for the next machine process too.
    await writeFile(join(two, 'later'), 'a later object');
    output(two, 'add', 'later');
    output(two, 'repack', '-q', '-d', '-l');
    const own = (await objectFiles(join(two, '.git'))).filter(path => /\.(?:pack|idx)$/u.test(path));
    expect(own).toHaveLength(2);
    for (const path of own) await link(path, `${path}-again`);
    const next = Bun.spawnSync([process.execPath, '-e', `import { moveLinkedObjects } from ${JSON.stringify(join(import.meta.dir, 'object-store.ts'))}; await moveLinkedObjects(${JSON.stringify({ checkout: two, store }).slice(0, -1)}, busy: async () => false });`], { cwd: import.meta.dir, env: process.env });
    expect([next.exitCode, next.stderr.toString()]).toEqual([0, '']);
    expect((await objectFiles(store)).filter(path => path.endsWith('.pack'))).toHaveLength(1);
    expect(own.every(existsSync)).toBe(true);
  } finally { await m.close(); }
});
