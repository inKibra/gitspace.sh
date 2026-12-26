import { expect, test } from 'bun:test';
import { join } from 'node:path';

/** Every file that opens, reads, writes, moves or removes files by name itself, how many times, and why what it names
 * is no workspace's to change. GitSpace runs outside every workspace's boundary, so in a folder a workspace can write (a
 * checkout, its `.git`, its temporary folder, its home) it works through `ContainedFiles`, which follows no link. A
 * count that grows is a new place to look at: use `ContainedFiles` there, or say here why the name is GitSpace's alone. */
const FILE_WORK: Readonly<Record<string, readonly [count: number, reason: string]>> = {
  'account-machine/src/approved-scripts.ts': [7, 'a run’s folder where commands only read, or in the system’s temporary folder without a sandbox'],
  'account-machine/src/artifacts-credential-helper.ts': [2, 'the folder a workspace’s commands only read'],
  'account-machine/src/artifacts-git-remote.ts': [16, 'scratch folders, before git is lent them or lent to git that runs nothing of a workspace’s'],
  'account-machine/src/browser-relay.ts': [10, 'the browser extension’s folder in GitSpace’s state'],
  'account-machine/src/change-guide-analysis.ts': [5, 'no machine calls it'],
  'account-machine/src/checkout-gc.ts': [9, 'the folders projects and trash lie in, /proc, and whole checkouts, which no workspace can rename'],
  'account-machine/src/command-sandbox.ts': [7, 'GitSpace’s state'],
  'account-machine/src/commit-attribution.ts': [17, 'the hooks every workspace only reads'],
  'account-machine/src/default-skills.ts': [3, 'GitSpace’s state'],
  'account-machine/src/deployment-launcher.ts': [20, 'builds of the account’s own release'],
  'account-machine/src/environment-prune.ts': [12, 'GitSpace’s state'],
  'account-machine/src/git-checkpoint.ts': [5, 'scratch folders before git is lent them'],
  'account-machine/src/git-lfs.ts': [3, 'scratch folders before git is lent them'],
  'account-machine/src/git-waiting-files.ts': [1, 'makes a scratch folder'],
  'account-machine/src/git-worktree-watch.ts': [2, 'the checkout’s own root on macOS, and the machine user’s excludes file'],
  'account-machine/src/github-credential-helper.ts': [3, 'the folder a workspace’s commands only read'],
  'account-machine/src/host.ts': [7, 'GitSpace’s state'],
  'account-machine/src/machine-bootstrap.ts': [2, 'GitSpace’s state and program'],
  'account-machine/src/machine-mcp-env.ts': [6, 'GitSpace’s state'],
  'account-machine/src/machine-telemetry.ts': [1, '/proc/meminfo'],
  'account-machine/src/machine-update.ts': [34, 'GitSpace’s state and programs'],
  'account-machine/src/project-home-files.ts': [24, 'project homes and copies no program runs in; `cp` on a run’s home folder runs inside its boundary'],
  'account-machine/src/project-home.ts': [18, 'GitSpace’s state, and a workspace’s private folder around its home; a run’s checkout before anything is in it'],
  'account-machine/src/project-lifecycle.ts': [23, 'the origin caches, in GitSpace’s state'],
  'account-machine/src/protected-lifecycle.ts': [4, 'text of a runner that runs inside, or in GitSpace’s folder for approved setup'],
  'account-machine/src/release-client.ts': [8, 'the installed `gitspace` command'],
  'account-machine/src/release-follower.ts': [28, 'releases'],
  'account-machine/src/replacement-environment.ts': [22, 'GitSpace’s state and releases'],
  'account-machine/src/runtime-executor.ts': [7, 'GitSpace’s state, and whether whole checkouts are there'],
  'account-machine/src/runtime.ts': [4, 'GitSpace’s state and program'],
  'account-machine/src/shared-git-identity.ts': [15, 'the machine’s SSH key, in GitSpace’s state'],
  'account-machine/src/space-ssh-agent.ts': [4, 'no machine starts it'],
  'account-machine/src/ssh-relay.ts': [5, 'the folder a workspace’s commands only read'],
  'account-machine/src/workspace-environment.ts': [2, 'whether the checkout is there, and the machine’s shared tools'],
  'account-machine/src/workspace-gateway.ts': [9, 'GitSpace’s state, and the folder a workspace’s commands only read'],
  'account-machine/src/workspace-hub.ts': [3, 'a folder made in the temporary folder’s own root; the rest is text of a runner that runs inside'],
  'account-machine/src/workspace-services.ts': [3, 'GitSpace’s state'],
  'runtime-machine/src/artifactfs.ts': [10, 'a checkout being put together where no workspace works'],
  'runtime-machine/src/attachments.ts': [5, 'the folder a project’s checkouts lie in, and whole checkouts'],
  'runtime-machine/src/browser-smoke.ts': [10, 'a proof run by hand'],
  'runtime-machine/src/browser.ts': [29, 'the managed browser’s own folder, in GitSpace’s state'],
  'runtime-machine/src/command-environment.ts': [4, 'the folder temporary folders lie in, and their own names'],
  'runtime-machine/src/commands.ts': [2, 'kept output where commands run unconfined'],
  'runtime-machine/src/object-store.ts': [20, 'the object stores and origin caches, which commands only read or never see'],
  'supervisor/src/broker.ts': [14, 'a broker’s own folder, inside its boundary'],
  'supervisor/src/client.ts': [13, 'brokers’ folders, of which a broker sees only `state`'],
  'supervisor/src/command-sandbox.ts': [23, 'GitSpace’s state, tool folders and whole folders of a workspace'],
  'supervisor/src/contained-files.ts': [37, 'the helper itself: each name lies in a folder it holds open'],
  'supervisor/src/inotify.ts': [1, 'closes a descriptor'],
  'supervisor/src/process-identity.ts': [3, '/proc'],
  'supervisor/src/reconcile.ts': [7, 'brokers’ folders; what is in one is read only where commands ran unconfined'],
  'supervisor/src/sandbox-check.ts': [17, 'the check’s own folder'],
  'supervisor/src/supervisor.ts': [23, 'a broker’s own folder, inside its boundary'],
};

const WORKING = /(?<![\w.'`])(?:readFile|writeFile|appendFile|copyFile|cp|rename|mkdir|mkdtemp|rm|rmdir|unlink|link|symlink|open|opendir|createReadStream|createWriteStream|readdir|stat|lstat|exists|access|chmod|chown|utimes|truncate|watch|watchFile|readlink)(?:Sync)?\(|\bBun\.(?:file|write)\(/gu;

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
