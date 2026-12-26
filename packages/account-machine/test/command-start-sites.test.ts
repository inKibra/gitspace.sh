import { expect, test } from 'bun:test';
import { join } from 'node:path';

/** Every file here that starts a program itself, and why what it starts needs no workspace's boundary or how it gets
 * one. A program a workspace's work starts goes through the workspace's process broker (`daemonClientForProject`),
 * `confinedCommand`, or, for GitSpace's git on a checkout, `checkoutGitCommand`. */
const STARTS: Readonly<Record<string, string>> = {
  'account-machine/src/artifacts-git-remote.ts': 'checkoutGitCommand',
  'account-machine/src/change-guide-analysis.ts': 'a library call no machine makes',
  'account-machine/src/deployment-launcher.ts': 'builds the account’s own release from GitSpace’s source, which only Owners and Admins launch',
  'account-machine/src/git-checkpoint.ts': 'checkoutGitCommand',
  'account-machine/src/git-command.ts': 'checkoutGitCommand',
  'account-machine/src/git-lfs-origin.ts': 'confinedCommand',
  'account-machine/src/git-lfs.ts': 'checkoutGitCommand; the rest only ask whether Git LFS is set up',
  'account-machine/src/git-worktree-watch.ts': 'checkoutGitCommand',
  'account-machine/src/machine-bootstrap.ts': 'starts GitSpace’s host',
  'account-machine/src/machine-update.ts': 'starts GitSpace’s updater',
  'account-machine/src/project-home-files.ts': 'copies GitSpace’s own folders with the system’s cp',
  'account-machine/src/project-home.ts': 'a run’s own CommandSandbox',
  'account-machine/src/project-lifecycle.ts': 'checkoutGitCommand; the rest run in GitSpace’s origin caches',
  'account-machine/src/protected-lifecycle.ts': 'text of a runner a process broker starts',
  'account-machine/src/release-follower.ts': 'starts GitSpace’s assembler',
  'account-machine/src/replacement-environment.ts': 'starts GitSpace’s machine',
  'account-machine/src/runtime-executor.ts': 'gitSpaceClientFor for the file system GitSpace mounts a checkout with',
  'account-machine/src/runtime-operations.ts': 'checkoutGitCommand',
  'account-machine/src/shared-git-identity.ts': 'checkoutGitCommand; the rest makes keys',
  'account-machine/src/space-ssh-agent.ts': 'an SSH agent no machine starts',
  'account-machine/src/ssh-relay.ts': 'the machine’s own SSH, for one of the asking workspace’s repositories',
  'account-machine/src/workspace-hub.ts': 'text of a runner a process broker starts; gitSpaceClientFor for approved machine setup',
  'runtime-machine/src/artifactfs.ts': 'clones a checkout before anything of its workspace ran there',
  'runtime-machine/src/browser.ts': 'confinedCommand',
  'runtime-machine/src/object-store.ts': 'git in the object store, which GitSpace alone writes',
  'runtime-machine/src/search-snapshot.ts': 'checkoutGitCommand',
  'supervisor/src/broker.ts': 'the process broker itself, inside its workspace’s boundary',
  'supervisor/src/client.ts': 'starts the process brokers, in their workspaces’ boundaries',
  'supervisor/src/command-sandbox.ts': 'measures the computer',
  'supervisor/src/mcp-stdio.ts': 'confinedCommand, or confineServer for one of no checkout',
  'supervisor/src/process-identity.ts': 'asks the system about processes',
  'supervisor/src/sandbox-check.ts': 'tries the boundary',
  'supervisor/src/supervisor.ts': 'starts what its broker is asked to, inside the broker’s boundary',
};
const STARTING = /\bBun\.spawn(?:Sync)?\(|(?<![\w.])(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\(|\bgitSpaceClientFor\(|new ProcessSupervisor\(/u;

test('a file that starts a program is known, with how it stays in its workspace’s boundary', async () => {
  const packages = join(import.meta.dir, '../..');
  const found: string[] = [];
  for (const name of ['account-machine', 'runtime-machine', 'supervisor']) {
    for await (const path of new Bun.Glob('src/**/*.ts').scan(join(packages, name))) {
      if (/\.test\.ts$/u.test(path)) continue;
      const source = (await Bun.file(join(packages, name, path)).text()).replace(/^\s*(?:\/\/|\*|\/\*).*$/gmu, '');
      if (STARTING.test(source)) found.push(`${name}/${path}`);
    }
  }
  expect(found.sort()).toEqual(Object.keys(STARTS).sort());
});

test('a program GitSpace starts is told its environment', async () => {
  const packages = join(import.meta.dir, '../..');
  const silent: string[] = [];
  for (const name of ['account-machine', 'runtime-machine', 'supervisor']) {
    for await (const path of new Bun.Glob('src/**/*.ts').scan(join(packages, name))) {
      if (/\.test\.ts$/u.test(path)) continue;
      const source = await Bun.file(join(packages, name, path)).text();
      for (const start of source.matchAll(/\bBun\.spawn(?:Sync)?\(/gu)) {
        let end = start.index + start[0].length;
        for (let depth = 1; depth > 0 && end < source.length; end++) depth += source[end] === '(' ? 1 : source[end] === ')' ? -1 : 0;
        // Without one, Bun hands on what this process was started with, its secrets included.
        if (!/\benv\b/u.test(source.slice(start.index, end))) silent.push(`${name}/${path}:${source.slice(0, start.index).split('\n').length}`);
      }
    }
  }
  expect(silent).toEqual([]);
});
