import { expect, test } from 'bun:test';
import { join } from 'node:path';

/** Every file that opens, reads, writes, moves or removes files by name itself, how many times, and why what it names
 * is no workspace's to change. GitSpace runs outside every workspace's boundary, so in a folder a workspace can write (a
 * checkout, its `.git`, its temporary folder, its home) it works through `ContainedFiles`, which follows no link. A
 * count that grows is a new place to look at: use `ContainedFiles` there, or say here why the name is GitSpace's alone. */
const FILE_WORK: Readonly<Record<string, readonly [count: number, reason: string]>> = {
  'account-machine/src/approved-scripts.ts': [7, 'a run’s folder where commands only read, or in the system’s temporary folder without a sandbox'],
  'account-machine/src/artifacts-credential-helper.ts': [2, 'the folder a workspace’s commands only read'],
  'account-machine/src/browser-relay.ts': [10, 'the browser extension’s folder in GitSpace’s state'],
  'account-machine/src/checkout-gc.ts': [9, 'the folders projects and trash lie in, /proc, and whole checkouts, which no workspace can rename'],
  'account-machine/src/command-sandbox.ts': [18, 'GitSpace’s state and programs'],
  'account-machine/src/commit-attribution.ts': [17, 'the hooks every workspace only reads'],
  'account-machine/src/container-engines.ts': [12, 'engines’ folders but for their storage, which containers write, and whole checkouts'],
  'account-machine/src/container-programs.ts': [13, 'Docker’s programs in GitSpace’s state, which engines and commands only read'],
  'account-machine/src/default-skills.ts': [3, 'GitSpace’s state'],
  'account-machine/src/deployment-launcher.ts': [20, 'builds of the account’s own release'],
  'account-machine/src/environment-prune.ts': [12, 'GitSpace’s state'],
  'account-machine/src/git-checkpoint.ts': [1, 'the time of a scratch index, before git is lent it'],
  'account-machine/src/git-worktree-watch.ts': [2, 'the checkout’s own root on macOS, and the machine user’s excludes file'],
  'account-machine/src/github-credential-helper.ts': [3, 'the folder a workspace’s commands only read'],
  'account-machine/src/host.ts': [8, 'GitSpace’s state'],
  'account-machine/src/machine-bootstrap.ts': [5, 'GitSpace’s state and program'],
  'account-machine/src/machine-mcp-env.ts': [6, 'GitSpace’s state'],
  'account-machine/src/machine-telemetry.ts': [1, '/proc/meminfo'],
  'account-machine/src/machine-process.ts': [3, '/proc'],
  'account-machine/src/machine-update.ts': [41, 'GitSpace’s state and programs'],
  'account-machine/src/project-home-files.ts': [21, 'project homes and copies no program runs in; `cp` on a run’s home folder runs inside its boundary'],
  'account-machine/src/project-home.ts': [18, 'GitSpace’s state, and a workspace’s private folder around its home; a run’s checkout before anything is in it'],
  'account-machine/src/project-lifecycle.ts': [24, 'the origin caches and the record of copies, in GitSpace’s state'],
  'account-machine/src/protected-lifecycle.ts': [4, 'text of a runner that runs inside, or in GitSpace’s folder for approved setup'],
  'account-machine/src/release-client.ts': [8, 'the installed `gitspace` command'],
  'account-machine/src/release-follower.ts': [28, 'releases'],
  'account-machine/src/replacement-environment.ts': [24, 'GitSpace’s state and releases'],
  'account-machine/src/runtime-executor.ts': [7, 'GitSpace’s state, and whether whole checkouts are there'],
  'account-machine/src/runtime.ts': [4, 'GitSpace’s state and program'],
  'account-machine/src/shared-git-identity.ts': [15, 'the machine’s SSH key, in GitSpace’s state'],
  'account-machine/src/ssh-relay.ts': [5, 'the folder a workspace’s commands only read'],
  'account-machine/src/source-recovery.ts': [2, 'compares two whole checkouts’ own folders, which no workspace can rename'],
  'account-machine/src/workspace-environment.ts': [3, 'whether the checkout is there, its temporary folder’s own root, and the machine’s shared tools'],
  'account-machine/src/workspace-gateway.ts': [9, 'GitSpace’s state, and the folder a workspace’s commands only read'],
  'account-machine/src/workspace-hub.ts': [4, 'the temporary folder’s own root and a folder made there; the rest is text of a runner that runs inside'],
  'account-machine/src/workspace-services.ts': [3, 'GitSpace’s state'],
  'runtime-machine/src/artifactfs.ts': [9, 'a checkout being put together where no workspace works'],
  'runtime-machine/src/attachments.ts': [5, 'the folder a project’s checkouts lie in, and whole checkouts'],
  'runtime-machine/src/browser-smoke.ts': [10, 'a proof run by hand'],
  'runtime-machine/src/browser.ts': [31, 'the managed browser’s program, and its own folder in GitSpace’s state'],
  'runtime-machine/src/checkout-path.ts': [1, 'a temporary folder’s own root'],
  'runtime-machine/src/command-environment.ts': [6, 'the folder temporary folders lie in, and the own names of those, whole checkouts and the home folder'],
  'runtime-machine/src/commands.ts': [2, 'kept output where commands run unconfined'],
  'runtime-machine/src/object-store.ts': [20, 'the object stores and origin caches, which commands only read or never see'],
  'supervisor/src/broker.ts': [14, 'a broker’s own folder, inside its boundary'],
  'supervisor/src/client.ts': [13, 'brokers’ folders, of which a broker sees only `state`'],
  'supervisor/src/command-sandbox.ts': [56, 'GitSpace’s state, tool folders, the machine user’s home and whole folders of a workspace'],
  'supervisor/src/contained-files.ts': [36, 'the helper itself: each name lies in a folder it holds open, and its root is the workspace’s own'],
  'supervisor/src/inotify.ts': [1, 'closes a descriptor'],
  'supervisor/src/process-identity.ts': [3, '/proc'],
  'supervisor/src/reconcile.ts': [7, 'brokers’ folders; what is in one is read only where commands ran unconfined'],
  'supervisor/src/git.ts': [2, 'makes a scratch folder of its own'],
  'supervisor/src/launcher-profile.ts': [1, '/proc'],
  'supervisor/src/earlier.ts': [7, 'brokers’ folders, of which one inside a boundary sees only `state`, and /proc'],
  'supervisor/src/sandbox-check.ts': [23, 'the check’s own folder, and what it answers on its own output'],
  'supervisor/src/supervisor.ts': [23, 'a broker’s own folder, inside its boundary'],
  'supervisor/src/tool-logins.ts': [5, 'the login files of the computer’s user, looked at and never opened; where a workspace may renew one it can make no link'],
};

const WORKING = /(?<![\w.'`])(?:readFile|writeFile|appendFile|copyFile|cp|rename|mkdir|mkdtemp|rm|rmdir|unlink|link|symlink|open|opendir|createReadStream|createWriteStream|readdir|stat|lstat|exists|access|chmod|chown|utimes|truncate|watch|watchFile|readlink|realpath)(?:Sync)?\(|\bBun\.(?:file|write)\(/gu;

test('a file that works on files by name is known, with why no workspace can change what it names', async () => {
  const packages = join(import.meta.dir, '../..');
  const found: Record<string, number> = {};
  for (const name of ['account-machine', 'runtime-machine', 'supervisor']) {
    for await (const path of new Bun.Glob('src/**/*.ts').scan(join(packages, name))) {
      if (/\.test\.ts$/u.test(path)) continue;
      const source = await Bun.file(join(packages, name, path)).text();
      if (!/from 'node:fs(?:\/promises)?'|\bBun\.(?:file|write)\(/u.test(source)) continue;
      const count = source.replace(/^\s*(?:\/\/|\*|\/\*).*$/gmu, '').match(WORKING)?.length ?? 0;
      if (count) found[`${name}/${path}`] = count;
    }
  }
  expect(found).toEqual(Object.fromEntries(Object.entries(FILE_WORK).map(([path, [count]]) => [path, count])));
});
