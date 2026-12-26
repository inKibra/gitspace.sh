import { expect, test } from 'bun:test';
import { join } from 'node:path';

/** Every file here that starts a program itself, and why what it starts needs no workspace's boundary or how it gets
 * one. A program a workspace's work starts goes through the workspace's process broker (`daemonClientForProject`),
 * `confinedCommand`, or, for GitSpace's git on a checkout, `checkoutGit`. */
const STARTS: Readonly<Record<string, string>> = {
  'account-machine/src/artifacts-git-remote.ts': 'checkoutGit, or ownGit in a repository of GitSpace’s own',
  'account-machine/src/container-engines.ts': 'the launcher, which starts a project’s container engine in walls of its own, and the system’s find and chown in the same',
  'account-machine/src/container-programs.ts': 'the system’s tar, on a download whose digest was checked',
  'account-machine/src/deployment-launcher.ts': 'builds the account’s own release from GitSpace’s source, which only Owners and Admins launch',
  'account-machine/src/git-checkpoint.ts': 'checkoutGit',
  'account-machine/src/git-command.ts': 'checkoutGit',
  'account-machine/src/git-lfs-origin.ts': 'checkoutProgram',
  'account-machine/src/git-lfs.ts': 'checkoutGit; the rest only ask whether Git LFS is set up',
  'account-machine/src/git-worktree-watch.ts': 'checkoutGit',
  'account-machine/src/machine-bootstrap.ts': 'starts GitSpace’s host',
  'account-machine/src/machine-update.ts': 'starts GitSpace’s updater',
  'account-machine/src/project-home-files.ts': 'copies GitSpace’s own folders with the system’s cp',
  'account-machine/src/project-home.ts': 'a run’s own CommandSandbox',
  'account-machine/src/project-lifecycle.ts': 'checkoutGit to pack what a checkout has; ownGit in GitSpace’s origin caches',
  'account-machine/src/protected-lifecycle.ts': 'text of a runner a process broker starts',
  'account-machine/src/release-follower.ts': 'starts GitSpace’s assembler',
  'account-machine/src/replacement-environment.ts': 'starts GitSpace’s machine',
  'account-machine/src/runtime-executor.ts': 'gitSpaceClientFor for the file system GitSpace mounts a checkout with',
  'account-machine/src/runtime-operations.ts': 'checkoutGit',
  'account-machine/src/shared-git-identity.ts': 'checkoutGit; the rest makes keys',
  'account-machine/src/ssh-relay.ts': 'the machine’s own SSH, for one of the asking workspace’s repositories',
  'account-machine/src/workspace-hub.ts': 'text of a runner a process broker starts; gitSpaceClientFor for approved machine setup',
  'runtime-machine/src/artifactfs.ts': 'checkoutGit; ownGit in the empty repository a checkout starts as; the file system GitSpace mounts one with',
  'runtime-machine/src/browser.ts': 'confinedCommand',
  'runtime-machine/src/object-store.ts': 'ownGit',
  'runtime-machine/src/search-snapshot.ts': 'checkoutGit',
  'supervisor/src/broker.ts': 'the process broker itself, inside its workspace’s boundary',
  'supervisor/src/client.ts': 'starts the process brokers, in their workspaces’ boundaries',
  'supervisor/src/earlier.ts': 'asks the system about processes',
  'supervisor/src/git.ts': 'GitSpace’s git: in a workspace’s boundary, or in a repository GitSpace alone writes',
  'supervisor/src/command-sandbox.ts': 'measures the computer',
  'supervisor/src/mcp-stdio.ts': 'confinedCommand, or confineServer for one of no checkout',
  'supervisor/src/process-identity.ts': 'asks the system about processes',
  'supervisor/src/sandbox-check.ts': 'tries the boundary',
  'supervisor/src/supervisor.ts': 'starts what its broker is asked to, inside the broker’s boundary',
};
const STARTING = /\bBun\.spawn(?:Sync)?\(|(?<![\w.])(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\(|\bgitSpaceClientFor\(|new ProcessSupervisor\(|\bcheckout(?:Git|Program)\(|\bownGit\b(?!,|\s*\})/u;

/** Every use of a git outside all boundaries (`ownGit`, `own: true`), how many there are, and what it reads. It opens
 * nothing a workspace can write: no checkout, no configuration, no folder of objects. Entry 623 of
 * `docs/SIMPLIFICATION.md` lists the same. */
const OUTSIDE: Readonly<Record<string, readonly [count: number, reads: string]>> = {
  'account-machine/src/artifacts-git-remote.ts': [3, 'what a cloud repository advertises, and its shallow commits, fetched into an empty repository'],
  'account-machine/src/project-home.ts': [1, 'the base branch, fetched into a run’s folder before anything ran there'],
  'account-machine/src/project-lifecycle.ts': [6, 'this machine’s cache of a project’s origin; a checkout gives it a pack, as a stream it indexes anew'],
  'runtime-machine/src/artifactfs.ts': [1, 'a new, empty repository before it is moved to where a workspace works'],
  'runtime-machine/src/object-store.ts': [1, 'a project’s object store and origin cache; an older checkout’s pack is copied and indexed anew'],
};
/** The other files that name git as a program, and why it opens nothing of a workspace's either. */
const NAMES_GIT: Readonly<Record<string, string>> = {
  'account-machine/src/deployment-launcher.ts': 'GitSpace’s own source, which only Owners and Admins launch',
  'account-machine/src/git-lfs.ts': 'asks, where the machine itself runs, whether Git LFS is set up',
  'account-machine/src/project-home.ts': 'runs inside the run’s own CommandSandbox',
  'supervisor/src/command-sandbox.ts': 'reads the machine user’s global configuration',
  'supervisor/src/git.ts': 'the one place that starts git',
  'supervisor/src/sandbox-check.ts': 'makes the check’s own repositories',
};

/** Each source file of the machine without its comments, by path. */
async function sources(): Promise<Map<string, string>> {
  const packages = join(import.meta.dir, '../..'), found = new Map<string, string>();
  for (const name of ['account-machine', 'runtime-machine', 'supervisor']) {
    for await (const path of new Bun.Glob('src/**/*.ts').scan(join(packages, name))) {
      if (!/\.test\.ts$/u.test(path)) found.set(`${name}/${path}`, (await Bun.file(join(packages, name, path)).text()).replace(/^\s*(?:\/\/|\*|\/\*).*$/gmu, ''));
    }
  }
  return found;
}
/** What stands between the parentheses of each call `pattern` finds, which ends with the opening one. */
function* calls(source: string, pattern: RegExp): Generator<string> {
  for (const start of source.matchAll(pattern)) {
    let end = start.index + start[0].length;
    for (let depth = 1; depth > 0 && end < source.length; end++) depth += source[end] === '(' ? 1 : source[end] === ')' ? -1 : 0;
    yield source.slice(start.index, end);
  }
}

test('a file that starts a program is known, with how it stays in its workspace’s boundary', async () => {
  const found = [...await sources()].filter(([, source]) => STARTING.test(source)).map(([path]) => path);
  expect(found.sort()).toEqual(Object.keys(STARTS).sort());
});

test('git is started in one place, and what runs outside a workspace is known with what it reads', async () => {
  const outside: Record<string, number> = {}, naming: string[] = [];
  for (const [path, source] of await sources()) {
    const uses = path === 'supervisor/src/git.ts' ? 0 : [...source.matchAll(/\bownGit\b(?!,|\s*\})|\bown: true\b/gu)].length;
    if (uses) outside[path] = uses;
    if (/[[(]\s*'git',/u.test(source)) naming.push(path);
  }
  expect(outside).toEqual(Object.fromEntries(Object.entries(OUTSIDE).map(([path, [count]]) => [path, count])));
  expect(naming.sort()).toEqual(Object.keys(NAMES_GIT).sort());
});

test('a program GitSpace starts is told its environment, and one for a workspace never the machine’s', async () => {
  const silent: string[] = [], told: string[] = [];
  for (const [path, source] of await sources()) {
    // Without one, Bun hands on what this process was started with, its secrets included.
    for (const call of calls(source, /\bBun\.spawn(?:Sync)?\(/gu)) if (!/\benv\b/u.test(call)) silent.push(`${path}: ${call.slice(0, 80)}`);
    for (const call of calls(source, /\bcheckout(?:Git|Program)\(/gu)) if (/\b(?:Bun|process)\.env\b/u.test(call)) told.push(`${path}: ${call.slice(0, 80)}`);
  }
  expect([silent, told]).toEqual([[], []]);
});
