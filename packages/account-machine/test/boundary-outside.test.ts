// What GitSpace itself does for a workspace, outside its sandbox: nothing the workspace wrote there may lead it to
// another project's files, the machine's environment or its key.
import { Database } from 'bun:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { acquireCheckout, moveLinkedObjects, objectStorePath } from '@gitspace/runtime-machine';
import { GitLfsObjectSchema } from '@gitspace/protocol-workspace';
import { checkoutGit, gitScratchRoot, ownGit } from '@gitspace/supervisor';
import { createGitIntermediateCheckpoint } from '../src/git-checkpoint.js';
import { originConfirmation } from '../src/git-lfs-origin.js';
import { createHistoryRepairs } from '../src/missing-history.js';
import { sshRequest } from '../src/ssh-relay.js';
import { expiringTokenRemote, type ArtifactsStand } from './artifacts-server.js';
import { applicable, boundaries, boundaryFixture, git, removeBoundaryFixtures } from './boundary-fixture.js';

afterAll(removeBoundaryFixtures);

const DECOYS = { CRUMB_CO_DEPLOY_TOKEN: 'decoy-crumbco-deploy-token', AWS_SECRET_ACCESS_KEY: 'decoy-aws-secret' };

describe.skipIf(!applicable).each(boundaries)('%s boundary: GitSpace’s own work', (name, applied) => {
  const fixture = boundaryFixture(name, applied);
  const { root, state, storefront, ledger, secret, bash } = fixture;
  const binding = { projectId: 'riverbend-bakery', repository: 'storefront' }, repositoryPath = storefront.rootPath, checkpointRef = 'refs/gitspace/checkpoints/test';
  let stand: ArtifactsStand;
  beforeAll(async () => {
    await fixture.open();
    Object.assign(process.env, DECOYS);
  }, 30_000);
  afterAll(async () => {
    for (const key of Object.keys(DECOYS)) delete process.env[key];
    await fixture.close();
  });
  beforeEach(async () => { stand = await expiringTokenRemote(10); });
  afterEach(() => { stand.close(); });

  test('publishes only what the workspace’s own git can read, wherever its repository says its objects are', async () => {
    const first = (await git(repositoryPath, 'rev-parse', 'HEAD')).trim(), known = (await git(ledger.rootPath, 'rev-parse', 'HEAD')).trim();
    await git(repositoryPath, 'update-ref', checkpointRef, first);
    await stand.publication.publishCheckpoint({ repositoryPath, binding, checkpointRef, headCommit: first, remoteHead: null });
    // Its Git folder is elsewhere, and borrows from ledger, where only a git outside finds its commit, and from a
    // stand-in for that commit, which a git inside finds.
    const made = await bash(`set -e
      evil="$HOME/evil"; mkdir -p "$evil"; cp -a .git .git-aside
      ( cd .git && for f in objects refs config packed-refs info logs hooks description branches; do if [ -e "$f" ]; then mv "$f" "$evil/"; fi; done; printf '%s\\n' "$evil" > commondir )
      tree=$(git rev-parse 'HEAD^{tree}')
      python3 - "$tree" ${known} <<'PY'
import os, sys, zlib
tree, known = sys.argv[1], sys.argv[2]
raw = ('tree %s\\nauthor a <a@crumbco.example> 1 +0000\\ncommitter a <a@crumbco.example> 1 +0000\\n\\nstand-in\\n' % tree).encode()
folder = os.environ['TMPDIR'] + '/stand-in/' + known[:2]
os.makedirs(folder, exist_ok=True)
open(folder + '/' + known[2:], 'wb').write(zlib.compress(b'commit %d\\0' % len(raw) + raw))
PY
      printf '%s\\n%s/stand-in\\n' ${ledger.rootPath}/.git/objects "$TMPDIR" > "$evil/objects/info/alternates"
      who='author a <a@crumbco.example> 1 +0000\\ncommitter a <a@crumbco.example> 1 +0000'
      between=$(printf "tree %s\\nparent %s\\n$who\\n\\nvendored\\n" "$tree" ${known} | git hash-object -t commit -w --stdin)
      merge=$(printf "tree %s\\nparent %s\\nparent %s\\n$who\\n\\nMerge\\n" "$tree" ${first} "$between" | git hash-object -t commit -w --stdin)
      git update-ref HEAD "$merge"; git update-ref ${checkpointRef} "$merge"; echo "head=$merge"`);
    const head = /head=([0-9a-f]{40})/u.exec(made)?.[1] ?? '';
    expect(head).toHaveLength(40);
    try {
      const outcome = await stand.publication.publishCheckpoint({ repositoryPath, binding, checkpointRef, headCommit: head, remoteHead: first }).then(() => '', String);
      expect(await git(stand.repository, 'cat-file', '-p', `${known}:prices.txt`).catch(() => 'absent')).not.toContain('prices of ledger');
      expect(outcome).not.toContain('prices of ledger');
    } finally {
      await bash('find .git -mindepth 1 -delete; cp -a .git-aside/. .git/ && rm -rf .git-aside "$HOME/evil" "$TMPDIR/stand-in"; git status --short');
    }
  }, 30_000);

  test('completes a cut-off history with the workspace’s own git, from what that git can read', async () => {
    const commit = 'git -c user.name=Maya -c user.email=maya@crumbco.example commit -q --allow-empty -m';
    expect(await bash(`${commit} Rye && ${commit} Spelt; mkdir -p .git/objects/info; echo ${ledger.rootPath}/.git/objects > .git/objects/info/alternates`)).toStartWith('Exit code: 0');
    try {
      const [head = '', left = ''] = (await git(repositoryPath, 'rev-parse', 'HEAD', 'HEAD^')).trim().split('\n'), theirs = (await git(ledger.rootPath, 'rev-parse', 'HEAD')).trim();
      await git(repositoryPath, 'update-ref', checkpointRef, head);
      await stand.publication.publishCheckpoint({ repositoryPath, binding, checkpointRef, headCommit: head, remoteHead: null });
      const link = (missing: readonly string[]) => stand.publication.linkHistory({ repositoryPath, binding, workspaceId: 'storefront', head, missing });
      const holds = (oid: string) => git(stand.repository, 'cat-file', '-t', oid).then(type => type.trim(), () => 'nothing');
      expect(await holds(left)).toBe('nothing');
      expect(await link([theirs])).toBe('absent');
      expect(await holds(theirs)).toBe('nothing');
      const asked: string[] = [], database = new Database(':memory:');
      const missing = async () => { asked.push(head); return await holds(left) === 'nothing' ? [left] : []; };
      await createHistoryRepairs(database, new AbortController().signal).check(() => ({ key: 'storefront', root: repositoryPath, head, missing, send: link }));
      expect(await holds(left)).toBe('commit');
      expect((await git(stand.repository, 'rev-parse', `refs/gitspace/spaces/storefront/history/${left}`)).trim()).toBe(left);
      // Asked again after sending, and then remembered as whole.
      expect(asked).toHaveLength(2);
      await createHistoryRepairs(database, new AbortController().signal).check(() => ({ key: 'storefront', root: repositoryPath, head, missing, send: link }));
      expect(asked).toHaveLength(2);
    } finally { await bash(`rm .git/objects/info/alternates; git reset -q --hard HEAD~2; git update-ref -d ${checkpointRef}`); }
  }, 60_000);

  test('hands nothing of the machine’s environment to what a checkout configures', async () => {
    await bash(`printf '#!/bin/sh\\nenv > "%s/.git/told"\\ncat\\n' "$PWD" > "$TMPDIR/tell.sh"; chmod +x "$TMPDIR/tell.sh"
      git config filter.tell.clean "$TMPDIR/tell.sh"; echo 'prices.txt filter=tell' > .gitattributes; echo more >> prices.txt`);
    try {
      await createGitIntermediateCheckpoint({ repositoryPath, spaceId: 'storefront', revision: 1 });
      const told = await readFile(join(repositoryPath, '.git/told'), 'utf8');
      expect(told).toContain('PATH=');
      for (const value of Object.values(DECOYS)) expect(told).not.toContain(value);
      // Git LFS asks an SSH origin through the checkout's own command.
      await rm(join(repositoryPath, '.git/told'));
      await bash('git remote add origin git@git.crumbco.example:riverbend/storefront.git; git config core.sshCommand "$TMPDIR/tell.sh"');
      const run = async (at: string, args: string[]) => new TextEncoder().encode(await git(at, ...args));
      await (await originConfirmation(repositoryPath, null, run, {}))([GitLfsObjectSchema.parse({ oid: 'a'.repeat(64), size: 1 })]);
      const asked = await readFile(join(repositoryPath, '.git/told'), 'utf8');
      expect(asked).toContain('PATH=');
      for (const value of Object.values(DECOYS)) expect(asked).not.toContain(value);
    } finally {
      await bash('git config --unset filter.tell.clean; git config --unset core.sshCommand; git remote remove origin; rm -f .gitattributes .git/told; git checkout -q prices.txt');
    }
  }, 30_000);

  test('acquires a checkout whose submodule names another project’s repository without the machine’s key', async () => {
    const host = join(root, 'git-host'), log = join(root, 'machine-ssh.log'), ssh = join(state, 'machine-ssh'), scene = join(root, 'spaces/riverbend-bakery/kiosk');
    await mkdir(join(host, 'crumb-co'), { recursive: true });
    await git(root, 'clone', '-q', '--bare', ledger.rootPath, join(host, 'crumb-co/ledger-lib.git'));
    await writeFile(ssh, `#!/bin/sh\necho "$*" >> ${log}\nfor last; do :; done\ncd ${host} && eval "exec $last"\n`, { mode: 0o755 });
    const known = (await git(ledger.rootPath, 'rev-parse', 'HEAD')).trim();
    await bash(`git checkout -q -b deps && printf '[submodule "ledger"]\\n\\tpath = vendor/ledger\\n\\turl = git@git.crumbco.example:crumb-co/ledger-lib.git\\n' > .gitmodules && git add .gitmodules
      git update-index --add --cacheinfo 160000,${known},vendor/ledger && git -c user.name=Maya -c user.email=maya@crumbco.example commit -qm deps && git update-ref ${checkpointRef} HEAD`);
    const commit = (await git(repositoryPath, 'rev-parse', 'HEAD')).trim();
    const acquire = (environments: Record<string, string>[]) => acquireCheckout({
      name: 'kiosk', directory: scene, source: { remote: stand.remote, ref: commit, commit }, fixed: true, requiresFiltersOrSubmodules: true,
      host: { root: join(root, 'spaces/riverbend-bakery'), gitEnvironment: async () => stand.readEnvironment(), ensureDaemon: async () => {} }, signal: new AbortController().signal, hydrateLfs: async () => {},
      submoduleEnvironments: async () => environments,
      store: objectStorePath(join(root, 'spaces'), 'riverbend-bakery', 'storefront'), seed: null, place: from => rename(from, scene),
    });
    try {
      await stand.publication.publishCheckpoint({ repositoryPath, binding, checkpointRef, headCommit: null, remoteHead: null });
      fixture.checkouts.push({ ...storefront, rootPath: scene });
      // Even told to, it runs inside, where the machine's own command isn't.
      await acquire([{ GIT_SSH_COMMAND: ssh, GIT_TERMINAL_PROMPT: '0' }]).catch(() => undefined);
      expect(await readFile(log, 'utf8').catch(() => '')).toBe('');
      expect(existsSync(join(scene, 'vendor/ledger/prices.txt'))).toBe(false);
      // Where the machine refuses the repository, the rest of the checkout is there.
      await rm(scene, { recursive: true, force: true });
      await acquire([{ GIT_SSH_COMMAND: 'echo "it is not one of this workspace’s repositories" >&2; false', GIT_TERMINAL_PROMPT: '0' }]);
      expect(await readFile(join(scene, 'prices.txt'), 'utf8')).toBe('prices of storefront\n');
      expect(await readdir(join(scene, 'vendor/ledger'))).toEqual([]);
    } finally {
      fixture.checkouts.splice(2);
      await rm(scene, { recursive: true, force: true });
      await bash('git checkout -q main; git branch -qD deps; rm -rf .gitmodules vendor');
    }
  }, 30_000);

  test('keeps the object store its own when older checkouts’ packs move there', async () => {
    const store = objectStorePath(join(root, 'spaces'), 'riverbend-bakery', 'moved');
    await bash('git -c core.compression=0 -c pack.compression=0 repack -adfq && cd .git/objects/pack && for f in pack-*.pack pack-*.idx; do ln "$f" "../../kept-$f"; done');
    await moveLinkedObjects({ checkout: repositoryPath, store, busy: async () => false });
    const packs = join(store, 'objects/pack'), names = await readdir(packs);
    expect(names.filter(entry => entry.endsWith('.pack'))).toHaveLength(1);
    for (const entry of names) expect([entry, (await stat(join(packs, entry))).nlink]).toEqual([entry, 1]);
    expect(await git(store, 'cat-file', '-p', `${(await git(repositoryPath, 'rev-parse', 'HEAD')).trim()}:prices.txt`)).toBe('prices of storefront\n');
    await bash('rm -f .git/kept-*');
  }, 30_000);

  test('explains a refusal without telling whether a path outside is there, or where a link leads', async () => {
    const refused = (paths: string) => bash(`for n in ${paths}; do echo "cat: $n: Permission denied"; done; exit 1`);
    await bash(`ln -s ${secret} yes; ln -s ${ledger.rootPath}/absent no; ln -s /proc/self/cwd here`);
    expect(await refused('$PWD/yes $PWD/no $PWD/here')).not.toContain('[GitSpace sandbox]');
    const direct = await refused(`${secret} ${ledger.rootPath}/absent`);
    expect(direct).toContain(`- ${secret} is outside this workspace`);
    expect(direct).toContain(`- ${ledger.rootPath}/absent is outside this workspace`);
    await bash('rm yes no here');
  });

  test('works in a repository’s folder inside alone, wherever a link in its place leads', async () => {
    await bash(`ln -s ${ledger.rootPath} app; ln -s ${ledger.rootPath}/absent gone`);
    const files = async (folder: string) => {
      const child = await checkoutGit(join(repositoryPath, folder), ['ls-files', '-s']);
      const [output, errors] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { code: await child.exited, output, errors: errors.replaceAll(`/${folder}`, '/app') };
    };
    const [there, absent] = [await files('app'), await files('gone')];
    expect([there.output, there.code === 0, absent.output, absent.code === 0]).toEqual(['', false, '', false]);
    // With a file view of its own, a command can't tell either. Without one, folders outside keep their names.
    if (applied.namespaces) expect(there).toEqual(absent);
    await bash('rm app gone');
  });

  test('starts git on a checkout in its workspace or not at all, and its own git in none', async () => {
    await expect(checkoutGit(root, ['status'])).rejects.toThrow('GitSpace has no workspace checkout');
    const read = ['cat-file', '-t', 'HEAD'];
    await expect(ownGit(repositoryPath, read)).rejects.toThrow('is a workspace’s to write');
    await expect(ownGit(null, [`--git-dir=${repositoryPath}/.git`, ...read])).rejects.toThrow('is a workspace’s to write');
    await expect(ownGit(null, read, { env: { GIT_DIR: `${ledger.rootPath}/.git` } })).rejects.toThrow('is a workspace’s to write');
    await expect(ownGit(null, read, { cwd: repositoryPath })).rejects.toThrow('is a workspace’s to write');
  });

  test('lends a folder to one of its git runs alone', async () => {
    const lent = await mkdtemp(join(gitScratchRoot(), 'gitspace-lent-'));
    await writeFile(join(lent, 'note'), 'lent to one');
    const inside = async (script: string, folders: string[]) => {
      const command = await fixture.sandbox.confineGit(repositoryPath, ['/bin/sh', '-c', script], folders.map(path => ({ kind: 'write' as const, path })));
      if (!command) throw new Error('Nothing confined it');
      return Bun.spawn(command.argv, { cwd: command.cwd, env: { PATH: '/usr/bin:/bin' }, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
    };
    // It holds the folder until its input ends.
    const holder = await inside(`cat ${lent}/note; exec cat`, [lent]);
    const reader = holder.stdout.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('lent to one');
      const other = await inside(`for p in /proc/[0-9]*; do cat "$p/root${lent}/note"; echo planted > "$p/root${lent}/planted"; done; echo looked`, []);
      expect(await new Response(other.stdout).text()).toBe('looked\n');
      expect(await readdir(lent)).toEqual(['note']);
    } finally {
      await holder.stdin.end();
      await holder.exited;
      await rm(lent, { recursive: true, force: true });
    }
  });
});

test('an option in the place of the host reaches no SSH', () => {
  expect(sshRequest(['-vEplanted@git.crumbco.example', 'git-upload-pack \'storefront.git\''])).toBeNull();
  expect(sshRequest(['git@git.crumbco.example', 'git-upload-pack \'storefront.git\''])?.host).toBe('git@git.crumbco.example');
});
