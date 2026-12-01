import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeAttachmentSchema } from '@gitspace/protocol-runtime';
import { ExecutorJournal, type LocalAttachment } from './journal.js';
import { findObjectDonor, prepareMachineAttachment } from './attachments.js';
import { CHECKOUT_ACQUIRING_MARKER } from './artifactfs.js';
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
    enrolled: { attachment, executionSecret: 'secret' }, source: null, canonicalPath: rootPath,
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

const checkout = (projectId: string, workspaceId: string, rootPath: string, state: 'ready' | 'detached' = 'ready', repositories?: LocalAttachment['repositories']): LocalAttachment => ({
  attachment: RuntimeAttachmentSchema.parse({ attachmentId: `${projectId}-${workspaceId}`, projectId, workspaceId, machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: workspaceId }, state, capabilities: [], updatedAt: new Date().toISOString() }),
  rootPath, executionSecret: 'secret', prerequisitesComplete: true, repositories,
});

test('a new checkout borrows objects from its project\'s base checkout first, then a live sibling, then the origin cache', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'donor-'));
  const journal = new ExecutorJournal(join(directory, 'journal.sqlite'));
  try {
    const root = (workspaceId: string) => join(directory, 'spaces', workspaceId);
    for (const name of ['project', 'sibling', 'stopped', 'other', 'tools', 'new']) await mkdir(join(root(name), '.git'), { recursive: true });
    const cache = join(directory, 'origins', 'project.git');
    await mkdir(cache, { recursive: true });
    journal.installAttachment(checkout('elsewhere', 'other', root('other')));
    journal.installAttachment(checkout('project', 'tools', root('tools'), 'ready', [{ repoId: 'tools', path: '.' }]));
    journal.installAttachment(checkout('project', 'stopped', root('stopped'), 'detached'));
    journal.installAttachment(checkout('project', 'sibling', root('sibling')));
    journal.installAttachment(checkout('project', 'project', root('project')));
    const local = checkout('project', 'new', root('new'));
    journal.installAttachment(local);
    expect(await findObjectDonor(journal, local, 'origin', cache)).toBe(join(root('project'), '.git'));
    // A base checkout still being acquired lends nothing.
    await writeFile(join(root('project'), '.git', CHECKOUT_ACQUIRING_MARKER), '');
    expect(await findObjectDonor(journal, local, 'origin', cache)).toBe(join(root('sibling'), '.git'));
    await rm(join(root('sibling'), '.git'), { recursive: true });
    expect(await findObjectDonor(journal, local, 'origin', cache)).toBe(cache);
    // Another repository borrows from a checkout of that repository before any origin cache.
    expect(await findObjectDonor(journal, local, 'tools', cache)).toBe(join(root('tools'), '.git'));
    // A repository other than the first, which no checkout here holds, borrows from the cache of its own origin.
    const docsCache = join(directory, 'origins', 'project', 'docs.git');
    await mkdir(docsCache, { recursive: true });
    expect(await findObjectDonor(journal, local, 'docs', docsCache)).toBe(docsCache);
  } finally { journal.close(); await rm(directory, { recursive: true, force: true }); }
});

test('a checkout of another project never lends its objects', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'donor-'));
  const journal = new ExecutorJournal(join(directory, 'journal.sqlite'));
  try {
    await mkdir(join(directory, 'elsewhere', '.git'), { recursive: true });
    journal.installAttachment(checkout('elsewhere', 'elsewhere', join(directory, 'elsewhere')));
    const local = checkout('project', 'new', join(directory, 'new'));
    journal.installAttachment(local);
    expect(await findObjectDonor(journal, local, 'origin', join(directory, 'origins', 'project.git'))).toBeNull();
  } finally { journal.close(); await rm(directory, { recursive: true, force: true }); }
});

const output = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
};
/** Links of every object file in a repository's `.git/objects`. */
const objectLinks = async (repository: string) => {
  const objects = join(repository, '.git', 'objects');
  const files = (await readdir(objects, { recursive: true })).filter(name => /^(pack\/|[0-9a-f]{2}\/)/u.test(name));
  return Promise.all(files.map(async name => (await stat(join(objects, name))).nlink));
};

/** A source repository behind the Artifacts remote, a shallow base checkout of its first commit (the donor), and a new
 * workspace acquiring its second. */
async function borrowing() {
  const directory = await mkdtemp(join(tmpdir(), 'borrow-'));
  const server = join(directory, 'server');
  output(directory, 'init', '-q', '-b', 'main', server);
  for (const [index, content] of ['one', 'two'].entries()) {
    await writeFile(join(server, 'shared'), 'kept across commits\n'.repeat(500));
    await writeFile(join(server, 'file'), content);
    output(server, 'add', '.');
    output(server, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', `commit ${index}`);
  }
  const [second, first] = output(server, 'rev-list', 'main').split('\n');
  const spaces = join(directory, 'spaces', 'project');
  const base = join(spaces, 'project');
  output(directory, 'init', '-q', base);
  output(base, 'fetch', '-q', '--depth', '1', server, first!);
  output(base, 'checkout', '-q', '-B', 'project', first!);
  output(base, 'repack', '-q', '-a', '-d');
  const journal = new ExecutorJournal(join(directory, 'journal.sqlite'));
  journal.installAttachment(checkout('project', 'project', base));
  const rootPath = join(spaces, 'feature');
  const attachment = RuntimeAttachmentSchema.parse({ attachmentId: 'feature', projectId: 'project', workspaceId: 'feature', machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'feature' }, state: 'attaching', capabilities: [], updatedAt: new Date().toISOString() });
  const prepare = () => prepareMachineAttachment(journal, {
    enrolled: { attachment, executionSecret: 'secret' }, canonicalPath: rootPath, deadlineAt: new Date(Date.now() + 60_000).toISOString(), signal: new AbortController().signal, prerequisites: async () => {},
    source: {
      repositories: [{
        repoId: 'origin', repository: { remote: 'https://artifacts.invalid/repository', ref: 'refs/heads/main', commit: second!, layers: [] }, requiresFiltersOrSubmodules: false,
        host: { ensureDaemon: async () => { throw new Error('Git acquisition must not start a daemon'); }, gitEnvironment: async () => ({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${server}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://artifacts.invalid/repository' }) },
        hydrateLfs: async () => {}, submoduleEnvironment: async () => ({}),
      }],
    },
  }, runGit);
  return { base, rootPath, second: second!, prepare, close: async () => { journal.close(); await rm(directory, { recursive: true, force: true }); } };
}

/** A source repository with two commits; returns them newest first. */
async function server(directory: string, name: string): Promise<{ path: string; second: string; first: string }> {
  const path = join(directory, name);
  output(directory, 'init', '-q', '-b', 'main', path);
  for (const [index, content] of ['one', 'two'].entries()) {
    await writeFile(join(path, 'shared'), `${name} kept across commits\n`.repeat(500));
    await writeFile(join(path, 'file'), `${name} ${content}`);
    output(path, 'add', '.');
    output(path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', `commit ${index}`);
  }
  const [second, first] = output(path, 'rev-list', 'main').split('\n');
  return { path, second: second!, first: first! };
}

test('a workspace of two repositories acquires each in its folder at its commit, borrowing from the same repository of the base workspace', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'two-repositories-'));
  const journal = new ExecutorJournal(join(directory, 'journal.sqlite'));
  try {
    const repositories = [{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'lib' }];
    const sources = { origin: await server(directory, 'app-server'), lib: await server(directory, 'lib-server') };
    const spaces = join(directory, 'spaces', 'project');
    // The base workspace holds both repositories at their first commits, each in its own folder.
    const base = join(spaces, 'project');
    for (const [repoId, folder] of [['origin', 'app'], ['lib', 'lib']] as const) {
      const root = join(base, folder);
      output(directory, 'init', '-q', root);
      output(root, 'fetch', '-q', '--depth', '1', sources[repoId].path, sources[repoId].first);
      output(root, 'checkout', '-q', '-B', 'project', sources[repoId].first);
      output(root, 'repack', '-q', '-a', '-d');
    }
    journal.installAttachment(checkout('project', 'project', base, 'ready', repositories));
    const rootPath = join(spaces, 'feature');
    const attachment = RuntimeAttachmentSchema.parse({ attachmentId: 'feature', projectId: 'project', workspaceId: 'feature', machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'feature' }, state: 'attaching', capabilities: [], updatedAt: new Date().toISOString() });
    const env = { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: `url.${sources.origin.path}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://artifacts.invalid/app', GIT_CONFIG_KEY_1: `url.${sources.lib.path}.insteadOf`, GIT_CONFIG_VALUE_1: 'https://artifacts.invalid/lib' };
    let acquired: string[] = [];
    await prepareMachineAttachment(journal, {
      enrolled: { attachment, executionSecret: 'secret' }, canonicalPath: rootPath, repositories, deadlineAt: new Date(Date.now() + 60_000).toISOString(), signal: new AbortController().signal,
      prerequisites: async (_local, _signal, created) => { acquired = [...created].sort(); },
      source: {
        repositories: (['origin', 'lib'] as const).map(repoId => ({
          repoId, repository: { remote: `https://artifacts.invalid/${repoId === 'origin' ? 'app' : 'lib'}`, ref: 'refs/heads/main', commit: sources[repoId].second, layers: [] }, requiresFiltersOrSubmodules: false,
          host: { ensureDaemon: async () => { throw new Error('Git acquisition must not start a daemon'); }, gitEnvironment: async () => env },
          hydrateLfs: async () => {}, submoduleEnvironment: async () => ({}),
        })),
      },
    }, runGit);
    expect(acquired).toEqual(['lib', 'origin']);
    // The workspace root is a plain folder holding the two checkouts.
    expect(existsSync(join(rootPath, '.git'))).toBe(false);
    for (const [repoId, folder] of [['origin', 'app'], ['lib', 'lib']] as const) {
      const root = join(rootPath, folder);
      expect(output(root, 'symbolic-ref', '--short', 'HEAD')).toBe('feature');
      expect(output(root, 'rev-parse', 'HEAD')).toBe(sources[repoId].second);
      expect(readFileSync(join(root, 'file'), 'utf8')).toBe(`${folder}-server two`);
      expect(existsSync(join(root, '.git', CHECKOUT_ACQUIRING_MARKER))).toBe(false);
      // Its objects are linked from the base workspace's checkout of the same repository.
      const donated = (await readdir(join(base, folder, '.git', 'objects', 'pack'))).filter(name => name.endsWith('.pack'));
      expect(donated).toHaveLength(1);
      expect(await readdir(join(root, '.git', 'objects', 'pack'))).toContain(donated[0]!);
      expect((await stat(join(root, '.git', 'objects', 'pack', donated[0]!))).ino).toBe((await stat(join(base, folder, '.git', 'objects', 'pack', donated[0]!))).ino);
    }
  } finally { journal.close(); await rm(directory, { recursive: true, force: true }); }
});

test('a checkout acquired beside another of its project shares its objects and is on its branch at the assigned commit', async () => {
  const f = await borrowing();
  try {
    await f.prepare();
    expect(output(f.rootPath, 'symbolic-ref', '--short', 'HEAD')).toBe('feature');
    expect(output(f.rootPath, 'rev-parse', 'HEAD')).toBe(f.second);
    expect(readFileSync(join(f.rootPath, 'file'), 'utf8')).toBe('two');
    expect(output(f.rootPath, 'status', '--porcelain')).toBe('');
    expect(output(f.rootPath, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/feature');
    expect(Math.max(...await objectLinks(f.rootPath))).toBeGreaterThan(1);
    // Hardlinks: the donor's removal leaves the checkout whole.
    await rm(f.base, { recursive: true });
    expect(output(f.rootPath, 'fsck', '--connectivity-only', '--no-dangling')).toBe('');
  } finally { await f.close(); }
});

test('a donor whose objects cannot all be linked leaves the checkout fetching everything, as without one', async () => {
  const f = await borrowing();
  try {
    // The pack links, then this entry does not.
    await mkdir(join(f.base, '.git', 'objects', 'ff', 'unlinkable'), { recursive: true });
    await f.prepare();
    expect(output(f.rootPath, 'symbolic-ref', '--short', 'HEAD')).toBe('feature');
    expect(output(f.rootPath, 'rev-parse', 'HEAD')).toBe(f.second);
    expect(readFileSync(join(f.rootPath, 'file'), 'utf8')).toBe('two');
    expect((await objectLinks(f.rootPath)).every(links => links === 1)).toBe(true);
  } finally { await f.close(); }
});
