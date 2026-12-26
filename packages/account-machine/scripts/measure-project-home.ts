// Measures project homes on a disk, with this repository's packages: a new workspace's first install with an empty home
// folder, with a copy made while it waits and with one made ahead, and each way of copying the home, in time and in the
// disk space it really takes. Everything is in a folder of its own on that disk, removed at the end.
//
//   bun packages/account-machine/scripts/measure-project-home.ts [folder on the disk]...
import { mkdir, mkdtemp, realpath, statfs } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { scriptContentHash } from '@gitspace/protocol/approved-scripts';
import { CommandSandbox, configureCommandSandbox, measureCommandSandbox, sandboxLevel } from '@gitspace/supervisor';
import { ProjectHomes } from '../src/project-home.js';
import { clonesFiles, copyFolder, removeFolder } from '../src/project-home-files.js';

const repository = resolve(import.meta.dir, '../../..');
const INSTALL = 'bun install --frozen-lockfile';
const seconds = (since: number) => `${((performance.now() - since) / 1000).toFixed(1)} s`;
const size = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GB`;

async function run(argv: string[], cwd?: string): Promise<string> {
  const child = Bun.spawn(argv, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`${argv.join(' ')}: ${errors.trim()}`);
  return output.trim();
}

async function measure(disk: string, partial: boolean): Promise<void> {
  const root = await realpath(await mkdtemp(join(disk, 'gitspace-home-')));
  const state = join(root, 'state');
  const spaces = join(root, 'spaces');
  /** What is on the disk now. Other programs' writes count too, so nothing else should run on it. */
  const used = async () => { await run(['sync', '-f', root]); const { blocks, bfree, bsize } = await statfs(root); return (blocks - bfree) * bsize; };
  const report = (name: string, value: string) => console.log(`  ${name.padEnd(62)} ${value}`);
  try {
    const measured = { ...await measureCommandSandbox(join(state, 'sandbox')), ...partial ? { namespaces: false } : {} };
    const level = sandboxLevel(measured);
    if (level === 'none') throw new Error('this computer can’t apply this command sandbox, so it uses no project homes');
    console.log(`\n${disk} (${await run(['stat', '-f', '-c', '%T', root])}), ${level} sandbox`);
    const open = new Set<string>();
    const sandbox = new CommandSandbox({
      environmentRoot: state, measured, setting: 'on', shared: [], checkoutRoots: () => [spaces],
      workspaceOf: path => { const id = [...open].find(name => path === join(spaces, name) || path.startsWith(`${join(spaces, name)}/`)); return id === undefined ? null : { workspaceId: id, rootPath: join(spaces, id), repositories: [join(spaces, id)], objects: [] }; },
      temporaryFolder: async id => { const folder = join(root, 't', id.replace(/\W/gu, '-')); await mkdir(folder, { recursive: true, mode: 0o700 }); return folder; },
    });
    configureCommandSandbox(sandbox);
    const head = await run(['git', 'rev-parse', 'HEAD'], repository);
    const script = { scriptId: 'script', n: 1, contentHash: await scriptContentHash(INSTALL), versionHash: 'v1' };
    const homes = new ProjectHomes({
      environmentRoot: state, checkouts: () => [...open].map(workspaceId => ({ projectId: 'measured', workspaceId, open: true })), environmentRevision: async () => null, limits: { waitMs: 10 * 60_000 },
      cloud: {
        projectHomeScript: async () => script,
        startProjectHome: async () => ({ state: 'run', runId: crypto.randomUUID(), script: { ...script, body: INSTALL, files: [] }, secrets: {}, repositories: [{ repoId: 'origin', path: '.', ref: 'HEAD', remote: repository, plaintext: 'none', expiresAt: '' }] }),
        finishProjectHome: async ({ exitCode, result }) => { if (!result.made) throw new Error(`the run failed (${exitCode}): ${result.error ?? result.output}`); report('What it left', `${size(result.made.bytes)}, ${result.made.files} files`); },
      },
      fetchBase: async (_project, _repository, target) => { await run(['git', 'fetch', '-q', '--depth', '1', `file://${repository}`, `+${head}:refs/gitspace/tip`], target); return head; },
    });
    await homes.start();
    /** Opens a workspace as an attach does, and installs in it as its first command. */
    const workspace = async (id: string, name: string) => {
      const checkout = join(spaces, id);
      await run(['git', 'clone', '-q', '--depth', '1', `file://${repository}`, checkout]);
      open.add(id);
      const before = await used();
      const opened = performance.now();
      const home = await homes.open('measured', id).settle();
      const waited = seconds(opened);
      const command = await sandbox.confine(checkout, ['/bin/bash', '-c', INSTALL]);
      if (!command) throw new Error('the install was not confined');
      const installed = performance.now();
      const child = Bun.spawn(command.argv, { cwd: checkout, env: { PATH: process.env.PATH ?? '', ...await sandbox.environment(checkout) }, stdout: 'ignore', stderr: 'pipe' });
      const [code, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      if (code !== 0) throw new Error(`the install failed: ${errors.slice(-400)}`);
      const took = seconds(installed);
      report(name, `waited ${waited}, installed in ${took}, ${size(await used() - before)} of disk (${home?.state ?? 'empty'})`);
    };
    await workspace('empty', 'First install, empty home folder');
    const began = performance.now();
    await homes.keep('measured');
    report('One run of the script, and a copy made ahead', seconds(began));
    await workspace('ahead', 'First install, a copy made ahead');
    await workspace('waiting', 'First install, a copy made while it waits');
    // How a copy is made doesn't depend on the sandbox.
    if (partial) { await homes.stop(); return; }

    const [project = ''] = await Array.fromAsync(new Bun.Glob('project-homes/*').scan({ cwd: state, onlyFiles: false }));
    const [version = ''] = await Array.fromAsync(new Bun.Glob('versions/*').scan({ cwd: join(state, project), onlyFiles: false }));
    const from = join(state, project, version);
    const copy = async (name: string, how: (to: string) => Promise<unknown>) => {
      const to = join(root, 'copy');
      const before = await used();
      const started = performance.now();
      await how(to);
      const took = seconds(started);
      report(name, `${took}, ${size(await used() - before)} of disk`);
      return to;
    };
    await removeFolder(await copy('Copying the home, every file written', to => copyFolder(from, to, false)));
    if (clonesFiles(root, root)) await removeFolder(await copy('Copying the home, file by file, contents shared', to => copyFolder(from, to, true)));
    else report('Copying the home, contents shared', 'this disk can’t');
    // A snapshot copies a whole btrfs subvolume at once.
    const subvolume = join(root, 'subvolume');
    if (Bun.which('btrfs') && await run(['btrfs', 'subvolume', 'create', subvolume]).then(() => true, () => false)) {
      await copyFolder(from, join(subvolume, 'home'), true);
      const snapshot = await copy('Copying the home, as a btrfs snapshot', to => run(['btrfs', 'subvolume', 'snapshot', subvolume, to]));
      const started = performance.now();
      for (const path of [snapshot, subvolume]) await run(['btrfs', 'subvolume', 'delete', path]).catch(() => removeFolder(path));
      report('Deleting it and its subvolume', seconds(started));
    }
    await homes.stop();
  } finally {
    configureCommandSandbox(null);
    await removeFolder(root);
  }
}

for (const disk of process.argv.length > 2 ? process.argv.slice(2) : [homedir()]) {
  for (const partial of [false, true]) await measure(resolve(disk), partial).catch((error: unknown) => { process.exitCode = 1; console.error(`${disk}: ${error instanceof Error ? error.message : String(error)}`); });
}
