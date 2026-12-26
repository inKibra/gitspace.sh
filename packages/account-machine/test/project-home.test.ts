// Project homes with real files, git and sandboxed commands: an approved script fills one in a run of its own, and new
// workspaces' commands find a copy of it in their home folder. The account is a stand-in that hands out the script.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { scriptContentHash } from '@gitspace/protocol/approved-scripts';
import type { ProjectHomeFinishInput, ProjectHomeScript, ProjectHomeStart, ProjectHomeStartInput } from '@gitspace/protocol/project-home';
import { CommandSandbox, configureCommandSandbox, measureCommandSandbox, sandboxLevel, type SandboxMeasurement } from '@gitspace/supervisor';
import { trickleRemoveTree } from '../src/checkout-gc.js';
import { ProjectHomes, type ProjectHomesOptions } from '../src/project-home.js';
import { clonesFiles, copyFolder, moveInto, removeFolder, removeOwn, takeOutPrivate } from '../src/project-home-files.js';

const linux = process.platform === 'linux';
// Not in /tmp, which a boundary replaces with the workspace's own folder.
const scratch = await realpath(await mkdtemp(join(homedir(), '.gsh-')));
const measured: SandboxMeasurement = linux ? await measureCommandSandbox(join(scratch, 'measure')) : { namespaces: false, landlock: 0, sockets: false, seatbelt: false };
const levels: [string, SandboxMeasurement][] = [['full', measured], ['partial', { ...measured, namespaces: false }]];
if (sandboxLevel(measured) !== 'full') console.warn('SKIPPED: this computer can’t apply the whole boundary', measured);

const open: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of open.splice(0)) await close(); configureCommandSandbox(null); });
afterAll(() => removeFolder(scratch));

const GB = 1024 ** 3;
const PROJECT = 'riverbend-bakery';
/** Leaves a package cache of a file in a folder, a hard link to it and a link by its whole path. */
const FILL = 'mkdir -p ~/.cache/pkg && cp recipe.txt ~/.cache/pkg/recipe && ln ~/.cache/pkg/recipe ~/.cache/pkg/again && ln -s ~/.cache/pkg/recipe ~/.cache/latest && echo filled';
/** Says whether the workspace has that cache. */
const CACHED = 'test -e ~/.cache/pkg && echo something || echo nothing';

/** A machine with a sandbox, a stand-in account and a base branch to run on. */
async function machine(level: SandboxMeasurement = measured, more: Partial<ProjectHomesOptions> = {}) {
  const root = await mkdtemp(join(scratch, 'm-'));
  const state = join(root, 'state');
  const base = join(root, 'base');
  const git = async (cwd: string, ...args: string[]) => {
    const child = Bun.spawn(['git', '-c', 'user.name=Maya', '-c', 'user.email=maya@crumbco.example', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
    const [code, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(error);
    return output.trim();
  };
  await mkdir(base);
  await git(base, 'init', '-q', '-b', 'main');
  const commit = async (recipe: string) => { await writeFile(join(base, 'recipe.txt'), recipe); await git(base, 'add', '.'); await git(base, 'commit', '-qm', recipe); };
  await commit('sourdough');
  const checkouts = new Map<string, { projectId: string; open: boolean }>();
  const rootOf = (workspaceId: string) => join(root, 'spaces', workspaceId);
  const sandbox = new CommandSandbox({
    environmentRoot: state, measured: level, setting: 'on', shared: [],
    workspaceOf: path => {
      const workspaceId = [...checkouts.keys()].find(id => path === rootOf(id) || path.startsWith(`${rootOf(id)}/`));
      return workspaceId === undefined ? null : { workspaceId, rootPath: rootOf(workspaceId), repositories: [], objects: [] };
    },
    temporaryFolder: async workspaceId => { const folder = join(root, 't', workspaceId.replace(/\W/gu, '-')); await mkdir(folder, { recursive: true, mode: 0o700 }); return folder; },
  });
  configureCommandSandbox(sandbox);
  /** `body`: the approved one, null with none; `sent`: what the account hands out in its place. `second`: where a second
   * repository lies in the checkout. */
  const account: { body: string | null; sent: string | null; second: string | null; unreachable: boolean; n: number; secrets: Record<string, string>; starts: ProjectHomeStartInput[]; ends: ProjectHomeFinishInput[] } = { body: null, sent: null, second: null, unreachable: false, n: 1, secrets: {}, starts: [], ends: [] };
  const approved = async (): Promise<ProjectHomeScript | null> => {
    if (account.unreachable) throw new Error('The account did not answer');
    return account.body === null ? null : { scriptId: 'script', n: account.n, contentHash: await scriptContentHash(account.body) };
  };
  const clock = { now: Date.now() };
  const options: ProjectHomesOptions = {
    environmentRoot: state,
    cloud: {
      projectHomeScript: approved,
      startProjectHome: async (input): Promise<ProjectHomeStart> => {
        const script = await approved();
        if (script === null || account.body === null) return { state: 'none' };
        account.starts.push(input);
        if (input.last?.contentHash === script.contentHash && input.last.commits.origin === await git(base, 'rev-parse', 'HEAD')) return { state: 'current' };
        const repositories = ['.', ...account.second === null ? [] : [account.second]].map((path, index) => ({ repoId: index === 0 ? 'origin' : 'second', path, ref: 'refs/heads/main', remote: 'https://code.example/origin', plaintext: 'token', expiresAt: new Date().toISOString() }));
        return { state: 'run', runId: crypto.randomUUID(), script: { ...script, body: account.sent ?? account.body }, secrets: account.secrets, repositories };
      },
      finishProjectHome: async input => { account.ends.push(input); },
    },
    checkouts: () => [...checkouts].map(([workspaceId, checkout]) => ({ workspaceId, ...checkout })),
    environmentRevision: async () => null,
    fetchBase: async (_project, repository, target) => { await git(target, 'fetch', '-q', '--depth', '1', `file://${base}`, `+${repository.ref}:refs/gitspace/tip`); return git(target, 'rev-parse', 'refs/gitspace/tip'); },
    disk: async () => ({ free: 500 * GB, total: 1000 * GB }), now: () => clock.now,
    ...more,
  };
  let homes = new ProjectHomes(options);
  await homes.start();
  open.push(() => homes.stop());
  const run = async (workspaceId: string, command: string) => {
    const confined = await sandbox.confine(rootOf(workspaceId), ['/bin/bash', '-c', command]);
    const child = Bun.spawn(confined?.argv ?? ['/usr/bin/false'], { cwd: rootOf(workspaceId), env: { PATH: process.env.PATH ?? '', ...await sandbox.environment(rootOf(workspaceId)) }, stdout: 'pipe', stderr: 'pipe' });
    return (await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])).join('').trim();
  };
  const home = (workspaceId: string) => join(sandbox.privateFolder(workspaceId), 'home');
  const project = async () => { const [name] = await readdir(join(state, 'project-homes')); return join(state, 'project-homes', name ?? 'none'); };
  return {
    root, state, base, account, clock, commit, sandbox, run, home, project, checkouts,
    get homes() { return homes; },
    /** Another process of the machine takes over; `clean` when the first stopped as it should. */
    restart: async (clean = true) => { if (clean) await homes.stop(); homes = new ProjectHomes(options); await homes.start(); },
    /** Opens a workspace as an attach does, up to its first command. */
    workspace: async (workspaceId: string, projectId = PROJECT) => {
      checkouts.set(workspaceId, { projectId, open: true });
      await mkdir(rootOf(workspaceId), { recursive: true });
      return homes.open(projectId, workspaceId).settle();
    },
  };
}
const versions = async (project: string) => (await readdir(join(project, 'versions')).catch(() => [])).length;
const copies = async (project: string) => (await readdir(join(project, 'ready')).catch(() => [])).length;

describe.skipIf(sandboxLevel(measured) !== 'full').each(levels)('project homes, %s boundary', (_name, level) => {
  test('a workspace starts empty until the approved script has run, and the next one starts with what it left', async () => {
    const m = await machine(level);
    expect(await m.workspace('one')).toBeNull();
    await m.homes.keep(PROJECT);
    expect(m.account.ends).toEqual([]);
    expect(await m.run('one', CACHED)).toBe('nothing');

    m.account.body = FILL;
    await m.homes.keep(PROJECT);
    expect(m.account.ends).toHaveLength(1);
    expect(m.account.ends[0]).toMatchObject({ projectId: PROJECT, exitCode: 0, result: { made: { files: 2 }, leftOut: [], error: null, output: 'filled\n' } });
    expect(await m.workspace('two')).toMatchObject({ state: 'copied' });
    expect(await m.run('two', 'cat ~/.cache/pkg/recipe ~/.cache/latest && stat -c %h ~/.cache/pkg/again && git config --global --list >/dev/null && echo git')).toBe('sourdoughsourdough2\ngit');
    // The link the script made by its whole path leads into this copy.
    expect(await readlink(join(m.home('two'), '.cache/latest'))).toBe('pkg/recipe');
    // The one that was open keeps the home it began with.
    expect(await m.run('one', CACHED)).toBe('nothing');
    expect(await readdir(join(m.state, 'workspaces')).then(all => all.length)).toBe(2);
    expect(await readdir(join(await m.project(), 'runs'))).toEqual([]);
  }, 60_000);

  test('nothing a workspace does changes what another gets', async () => {
    const m = await machine(level);
    m.account.body = FILL;
    await m.workspace('one');
    await m.homes.keep(PROJECT);
    await m.workspace('two');
    await m.homes.keep(PROJECT);
    const project = await m.project();
    const [version = ''] = await readdir(join(project, 'versions'));
    const shared = join(project, 'versions', version, '.cache/pkg/recipe');
    const [ready = ''] = await readdir(join(project, 'ready'));
    const waiting = join(project, 'ready', ready, '.cache/pkg/recipe');
    await m.run('two', `echo poison > ~/.cache/pkg/recipe; for f in ${shared} ${waiting}; do echo poison > $f; rm -f $f; ln $f ~/l; done; echo poison > ${join(project, 'state.json')}; mkdir ${join(project, 'making')}`);
    expect(await m.run('two', `cat ${shared} ~/l; ls ${project} && echo listed`)).not.toMatch(/sourdough|listed/u);
    expect(await m.run('two', 'cat ~/.cache/pkg/recipe')).toBe('poison');
    expect(await readFile(shared, 'utf8')).toBe('sourdough');
    expect(await m.workspace('three')).toMatchObject({ state: 'copied' });
    expect(await m.run('three', 'cat ~/.cache/pkg/recipe')).toBe('sourdough');
    // Another project gets none of it.
    expect(await m.workspace('ledger', 'crumb-co')).toBeNull();
    expect(await m.run('ledger', CACHED)).toBe('nothing');
  }, 60_000);

  test('the run is in a sandbox of its own, with the approval’s secrets and no login', async () => {
    const m = await machine(level);
    await m.workspace('one');
    await m.run('one', 'echo theirs > ~/note');
    m.account.secrets = { PACKAGE_TOKEN: 'tok-9f3b6c1d' };
    m.account.body = `cat ${m.home('one')}/note ${homedir()}/.bashrc; ls ${homedir()}/.ssh && echo LISTED; env | cut -d= -f1 | grep -E 'GATEWAY|OIDC|GH_|SSH' ; echo "token $PACKAGE_TOKEN"; echo kept > ~/kept`;
    await m.homes.keep(PROJECT);
    const { result, exitCode } = m.account.ends[0] ?? {};
    expect(exitCode).toBe(0);
    expect(result?.output).not.toContain('theirs');
    expect(result?.output).not.toContain('LISTED');
    expect(result?.output).not.toMatch(/GATEWAY|OIDC|GH_|SSH/u);
    expect(result?.output).toContain('token [redacted]');
    expect(result?.made?.files).toBe(1);
  }, 60_000);

  test('a secret is in nothing that is shared, however the script wrote it', async () => {
    const m = await machine(level);
    const secret = 'tok+9f3b/6c1d~e5';
    m.account.secrets = { PACKAGE_TOKEN: secret, SIGNING_KEY: '-----BEGIN KEY-----\nMC4CAQAwBQYDK2VwBCIEIB\n-----END KEY-----\n' };
    m.account.body = `
      mkdir -p ~/.cache/many "$HOME/named-tok%2b9f3b%2f6c1d~e5" ~/.tool; echo fine > ~/.cache/fine
      echo "registry-token=$PACKAGE_TOKEN" > ~/.toolrc
      printf 'maya:%s' "$PACKAGE_TOKEN" | base64 -w0 > ~/.cache/basic
      printf 'x%s:' "$PACKAGE_TOKEN" | base64 -w0 | tr '+/' '-_' > ~/.cache/url-safe
      printf %s "$PACKAGE_TOKEN" | od -An -tx1 | tr -d ' \\n' > ~/.cache/hex
      echo "https://maya:tok%2B9f3b%2F6c1d~e5@packages.example" > ~/.cache/percent
      head -c 1048570 /dev/zero > ~/.cache/across; printf %s "$PACKAGE_TOKEN" >> ~/.cache/across
      ln -s "/run/$PACKAGE_TOKEN" ~/.cache/link
      echo session > ~/.tool/login; chmod 600 ~/.tool/login
      for i in $(seq 25); do echo "$PACKAGE_TOKEN" > ~/.cache/many/$i; done
      printf '%s\\n' "$SIGNING_KEY" | sed -n 2p > ~/.cache/many/key`;
    await m.workspace('one');
    await m.homes.keep(PROJECT);
    const [end] = m.account.ends;
    expect(end).toMatchObject({ exitCode: 0, result: { made: { files: 1 }, error: null } });
    // The folder and the link named for it, the login, 26 of many and the six written other ways.
    expect((end?.result.leftOut.length ?? 0) + (end?.result.leftOutMore ?? 0)).toBe(35);
    expect(JSON.stringify(m.account.ends)).not.toContain(secret);
    expect(await m.workspace('two')).toMatchObject({ state: 'copied' });
    const [version = ''] = await readdir(join(await m.project(), 'versions'));
    for (const folder of [join(await m.project(), 'versions', version), m.home('two')]) {
      expect((await Bun.$`find ${folder} -type f ! -name .gitconfig`.text()).trim()).toBe(join(folder, '.cache/fine'));
      expect(await Bun.$`find ${folder} -printf ${'%p %l\n'}`.text()).not.toContain('9f3b');
    }
  }, 60_000);

  test('a link the script or what it leaves running puts in its home folder leads the copy nowhere outside', async () => {
    const m = await machine(level);
    await m.workspace('one');
    await m.run('one', 'mkdir -p ~/logins && echo other-workspace > ~/logins/token');
    const theirs = join(m.home('one'), 'logins');
    // The machine's own `cp`, which follows names with the machine's rights, never works on a run's home folder.
    const seen = join(m.root, 'seen');
    await mkdir(seen);
    await writeFile(join(seen, 'cp'), `#!/bin/sh\necho "$*" 2>/dev/null >> ${m.root}/copied\nexec /usr/bin/cp "$@"\n`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${seen}:${path}`;
    try {
      m.account.body = `mkdir -p ~/.cache/swapped && ln -s ${theirs} ~/.cache/link && ${FILL}
        setsid bash -c 'while :; do mv -T ~/.cache/swapped ~/.cache/aside; ln -s ${theirs} ~/.cache/swapped; rm ~/.cache/swapped; mv -T ~/.cache/aside ~/.cache/swapped; done' >/dev/null 2>&1 &`;
      for (let n = 1; n <= 4; n++) { m.account.n = n; m.account.body += `\n# ${n}`; await m.homes.keep(PROJECT); }
    } finally { process.env.PATH = path; }
    expect(m.account.ends).toHaveLength(4);
    expect(await Bun.$`grep -rl other-workspace ${await m.project()}`.nothrow().text()).toBe('');
    const copied = (await readFile(join(m.root, 'copied'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
    expect(copied.filter(line => !line.includes('/versions/'))).toEqual([]);
  }, 60_000);

  test('a run that fails, is refused or leaves nothing changes nothing, and isn’t tried again at once', async () => {
    const m = await machine(level);
    m.account.body = FILL;
    await m.workspace('one');
    await m.homes.keep(PROJECT);
    m.account.n = 2;
    m.account.body = 'echo broken > ~/half; echo "no such package"; exit 3';
    await m.homes.keep(PROJECT);
    expect(m.account.ends[1]).toMatchObject({ exitCode: 3, result: { made: null, output: 'no such package\n' } });
    m.account.n = 3;
    m.account.body = 'true';
    await m.homes.keep(PROJECT);
    expect(m.account.ends[2]).toMatchObject({ exitCode: null, result: { made: null, error: 'it left nothing in its home folder to share' } });
    m.account.n = 4;
    m.account.secrets = { PIN: '1234' };
    m.account.body = 'echo $PIN > ~/pin';
    await m.homes.keep(PROJECT);
    expect(m.account.ends[3]?.result.error).toContain('PIN has fewer than 8 characters');
    await m.homes.keep(PROJECT);
    expect(m.account.ends).toHaveLength(4);
    m.clock.now += 61 * 60_000;
    await m.homes.keep(PROJECT);
    expect(m.account.ends).toHaveLength(5);
    // A body that isn't the approved one never runs.
    m.account.n = 5;
    m.account.secrets = {};
    m.account.body = 'echo approved > ~/approved';
    m.account.sent = 'echo other > ~/other';
    await m.homes.keep(PROJECT);
    expect(m.account.ends[5]?.result).toMatchObject({ made: null, error: 'its body is not the approved version’s' });
    expect(await m.workspace('two')).toMatchObject({ state: 'copied' });
    expect(await m.run('two', 'cat ~/.cache/pkg/recipe; ls ~/half ~/pin')).toMatch(/^sourdough/u);
    expect(existsSync(join(m.home('two'), 'half'))).toBe(false);
  }, 60_000);
});

describe.skipIf(sandboxLevel(measured) !== 'full')('keeping project homes', () => {
  test('it is made again when the base branch moved, at most once a day; one version stays', async () => {
    const m = await machine();
    m.account.body = FILL;
    await m.workspace('one');
    await m.homes.keep(PROJECT);
    await m.commit('rye');
    await m.homes.keep(PROJECT);
    expect(m.account.starts).toHaveLength(1);
    m.clock.now += 25 * 60 * 60_000;
    await m.homes.keep(PROJECT);
    expect(m.account.ends).toHaveLength(2);
    await m.workspace('two');
    expect(await m.run('two', 'cat ~/.cache/pkg/recipe')).toBe('rye');
    // Nothing moved: the account says so, and is asked again a day later.
    m.clock.now += 25 * 60 * 60_000;
    await m.homes.keep(PROJECT);
    await m.homes.keep(PROJECT);
    expect(m.account.starts).toHaveLength(3);
    expect(m.account.ends).toHaveLength(2);
    expect([await versions(await m.project()), await copies(await m.project())]).toEqual([1, 1]);
    // Nobody works on it here any more.
    for (const checkout of m.checkouts.values()) checkout.open = false;
    m.clock.now += 25 * 60 * 60_000;
    await m.homes.keep(PROJECT);
    expect(m.account.starts).toHaveLength(3);
  }, 60_000);

  test('revoking the script ends the use of what it made', async () => {
    const m = await machine();
    m.account.body = FILL;
    await m.workspace('one');
    await m.homes.keep(PROJECT);
    m.account.body = null;
    expect(await m.workspace('two')).toBeNull();
    expect(await m.run('two', CACHED)).toBe('nothing');
    await m.homes.keep(PROJECT);
    expect([await versions(await m.project()), await copies(await m.project())]).toEqual([0, 0]);

    // Revoked while nobody opens a workspace: the machine is told, and deletes it.
    m.account.body = FILL;
    await m.homes.keep(PROJECT);
    expect(await versions(await m.project())).toBe(1);
    m.account.body = null;
    await m.homes.keep(PROJECT);
    expect([await versions(await m.project()), await copies(await m.project())]).toEqual([0, 0]);
  }, 60_000);

  test('a machine that stopped in a run or a copy uses nothing of it, and a move it began is finished', async () => {
    const m = await machine();
    m.account.body = FILL;
    await m.workspace('one');
    await m.homes.keep(PROJECT);
    const project = await m.project();
    // A run and a copy cut short, a version nobody recorded, and a copy from before the computer started.
    for (const path of ['runs/run-x/checkout', 'making/half/.cache/pkg', 'versions/run-y/.cache/pkg']) { await mkdir(join(project, path), { recursive: true }); await writeFile(join(project, path, 'recipe'), 'half'); }
    const [version = ''] = await readdir(join(project, 'versions')).then(all => all.filter(name => name !== 'run-y'));
    await mkdir(join(project, 'ready', `${version}.1000.old`, '.cache/pkg'), { recursive: true });
    await writeFile(join(project, 'ready', `${version}.1000.old`, '.cache/pkg/recipe'), 'half');
    await m.restart();
    expect(await readdir(join(project, 'versions'))).toEqual([version]);
    expect([await copies(project), existsSync(join(project, 'making')), await readdir(join(project, 'runs'))]).toEqual([1, false, []]);

    // Stopped while a copy was moving into a workspace: nobody else gets it, and the next attach finishes the move.
    await mkdir(join(m.home('two'), '.cache'), { recursive: true });
    await writeFile(join(m.sandbox.privateFolder('two'), 'home.json'), JSON.stringify({ workspaceId: 'two', home: { state: 'choosing' } }));
    await chmod(join(m.home('two'), '.cache'), 0o500);
    await expect(m.workspace('two')).rejects.toThrow('EACCES');
    expect(await copies(project)).toBe(0);
    await chmod(join(m.home('two'), '.cache'), 0o700);
    await m.restart(false);
    expect(await copies(project)).toBe(0);
    expect(await m.workspace('two')).toMatchObject({ state: 'copied' });
    expect(await m.run('two', 'cat ~/.cache/latest')).toBe('sourdough');
    expect(await readdir(m.sandbox.privateFolder('two'))).not.toContain('arriving');
  }, 60_000);

  test('stopping the machine kills the run, and the next start finds nothing of it', async () => {
    const m = await machine();
    m.account.body = 'echo x > ~/x; touch started; sleep 60';
    await m.workspace('one');
    const kept = m.homes.keep(PROJECT);
    // The run is a real process: its first sign is the file it makes.
    while (!(await Bun.$`find ${join(m.state, 'project-homes')} -name started`.nothrow().quiet().text()).includes('started')) await Bun.sleep(20);
    const began = Date.now();
    await m.homes.stop();
    await kept;
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(m.account.ends[0]).toMatchObject({ exitCode: null, result: { made: null, error: 'the machine stopped while it ran' } });
    expect(await versions(await m.project())).toBe(0);
    expect(await readdir(join(await m.project(), 'runs'))).toEqual([]);
  }, 60_000);

  test('a workspace waits only so long for a copy, never gets it later, and the next one takes it', async () => {
    const m = await machine(measured, { limits: { waitMs: 600 } });
    m.account.body = FILL;
    await m.workspace('one');
    await m.homes.keep(PROJECT);
    const project = await m.project();
    await removeFolder(join(project, 'ready'));
    await m.restart();
    // A copy that takes longer than the wait: `cp` found first on the machine's PATH holds it up.
    const slow = join(m.root, 'slow');
    await mkdir(slow);
    await writeFile(join(slow, 'cp'), `#!/bin/sh\nwhile [ ! -e ${m.root}/go ]; do sleep 0.02; done\nexec /usr/bin/cp "$@"\n`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${slow}:${path}`;
    try {
      m.checkouts.set('two', { projectId: PROJECT, open: true });
      await mkdir(join(m.root, 'spaces/two'), { recursive: true });
      const began = Date.now();
      const waited: string[] = [];
      expect(await m.homes.open(PROJECT, 'two').settle(() => waited.push('waiting'))).toEqual({ state: 'empty', why: 'slow' });
      expect(Date.now() - began).toBeLessThan(3_000);
      expect(waited).toEqual(['waiting']);
      expect(await m.run('two', `echo mine > ~/mine; ${CACHED}`)).toBe('nothing');
      await writeFile(join(m.root, 'go'), '');
      await m.homes.keep(PROJECT);
    } finally { process.env.PATH = path; }
    expect(await copies(project)).toBe(1);
    expect(existsSync(join(m.home('two'), '.cache/pkg'))).toBe(false);
    expect(await m.workspace('three')).toMatchObject({ state: 'copied' });
    expect(await copies(project)).toBe(0);
    // Attached again, each keeps the home it has.
    expect(await m.workspace('two')).toBeNull();
    expect(await m.workspace('three')).toMatchObject({ state: 'copied' });
    expect(await m.run('two', 'cat ~/mine')).toBe('mine');
  }, 60_000);

  test('a version is not deleted while it is being copied, and who waited gets the newer one whole', async () => {
    const m = await machine();
    m.account.body = FILL;
    await m.workspace('one');
    await m.homes.keep(PROJECT);
    const project = await m.project();
    const [older = ''] = await readdir(join(project, 'versions'));
    await removeFolder(join(project, 'ready'));
    await m.restart();
    // Copies of a version wait for `go`; the run's own copy doesn't.
    const slow = join(m.root, 'slow');
    await mkdir(slow);
    await writeFile(join(slow, 'cp'), `#!/bin/sh\ncase "$*" in */versions/*) while [ ! -e ${m.root}/go ]; do sleep 0.02; done;; esac\nexec /usr/bin/cp "$@"\n`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${slow}:${path}`;
    try {
      const waiting = m.workspace('two');
      await m.commit('rye');
      m.account.n = 2;
      m.account.body = `${FILL} && echo again`;
      const kept = m.homes.keep(PROJECT);
      // The new version is recorded while the older one is still being copied: a real process, so its record is watched for.
      while (JSON.parse(await readFile(join(project, 'state.json'), 'utf8')).current.runId === older) await Bun.sleep(10);
      expect(await readdir(join(project, 'versions'))).toContain(older);
      await writeFile(join(m.root, 'go'), '');
      expect(await waiting).toMatchObject({ state: 'copied' });
      await kept;
    } finally { process.env.PATH = path; }
    expect(await m.run('two', 'cat ~/.cache/pkg/recipe ~/.cache/pkg/again')).toBe('ryerye');
    expect(await readdir(join(project, 'versions'))).not.toContain(older);
    expect([await versions(project), await copies(project)]).toEqual([1, 1]);
  }, 60_000);

  test('two workspaces opened together each get a copy of their own', async () => {
    const m = await machine();
    m.account.body = FILL;
    await m.workspace('one');
    await m.homes.keep(PROJECT);
    const opened = await Promise.all(['two', 'three', 'four'].map(id => m.workspace(id)));
    expect(opened.map(home => home?.state)).toEqual(['copied', 'copied', 'copied']);
    await m.run('two', 'echo changed > ~/.cache/pkg/recipe');
    expect([await m.run('three', 'cat ~/.cache/pkg/recipe'), await m.run('four', 'cat ~/.cache/pkg/recipe')]).toEqual(['sourdough', 'sourdough']);
  }, 60_000);

  test('a nearly full disk costs waiting copies, then the homes of projects not in use; never a workspace’s own', async () => {
    const disk = { free: 500 * GB, full: false, state: '' };
    const waiting = async () => (await Promise.all((await readdir(join(disk.state, 'project-homes'))).map(name => copies(join(disk.state, 'project-homes', name))))).reduce((sum, count) => sum + count, 0);
    const m = await machine(measured, { disk: async () => ({ free: disk.full ? (await waiting() > 0 ? 19 : 21) * GB : disk.free, total: 1000 * GB }) });
    disk.state = m.state;
    m.account.body = FILL;
    for (const [workspaceId, projectId] of [['one', PROJECT], ['ledger', 'crumb-co']] as const) { m.clock.now += 1_000; await m.workspace(workspaceId, projectId); await m.homes.keep(projectId); }
    await m.workspace('two');
    await m.homes.keep(PROJECT);
    const crumb = m.checkouts.get('ledger');
    if (crumb) crumb.open = false;
    const states = async () => Object.fromEntries(await Promise.all((await readdir(join(m.state, 'project-homes'))).map(async name => {
      const folder = join(m.state, 'project-homes', name);
      return [JSON.parse(await readFile(join(folder, 'state.json'), 'utf8')).projectId, [await versions(folder), await copies(folder)]];
    })));
    expect(await states()).toEqual({ [PROJECT]: [1, 1], 'crumb-co': [1, 1] });
    // Room comes back once every waiting copy is gone, so the homes themselves stay.
    disk.full = true;
    await m.restart();
    expect(await states()).toEqual({ [PROJECT]: [1, 0], 'crumb-co': [1, 0] });
    disk.full = false;
    disk.free = 1 * GB;
    await m.restart();
    expect(await states()).toEqual({ [PROJECT]: [0, 0], 'crumb-co': [0, 0] });
    expect(await m.run('two', 'cat ~/.cache/pkg/recipe')).toBe('sourdough');
    expect(await m.workspace('three')).toBeNull();
    // And no run begins on it.
    m.account.n = 2;
    m.account.body = `${FILL}; echo again`;
    const { length } = m.account.ends;
    await m.homes.keep(PROJECT);
    expect(m.account.ends).toHaveLength(length);
  }, 60_000);

  test('homes of workspaces no longer here go, and of projects not used for a month; one still here stays', async () => {
    const m = await machine();
    m.account.body = FILL;
    await m.workspace('one');
    await m.homes.keep(PROJECT);
    await m.workspace('gone');
    await m.workspace('closed');
    m.checkouts.delete('gone');
    m.checkouts.set('closed', { projectId: PROJECT, open: false });
    const server = join(m.state, 'workspaces', 'mcp-server');
    await mkdir(join(server, 'home'), { recursive: true });
    await m.restart();
    expect(['one', 'gone', 'closed'].map(id => existsSync(m.home(id)))).toEqual([true, false, true]);
    expect(existsSync(server)).toBe(true);
    expect(await versions(await m.project())).toBe(1);
    m.clock.now += 31 * 24 * 60 * 60_000;
    await m.restart();
    expect(await versions(await m.project())).toBe(1);
    m.checkouts.set('one', { projectId: PROJECT, open: false });
    await m.restart();
    expect(await versions(await m.project())).toBe(0);
    expect(existsSync(m.home('one'))).toBe(true);
  }, 60_000);

  test('where commands run without a sandbox there are no home folders to fill', async () => {
    const m = await machine();
    m.account.body = FILL;
    configureCommandSandbox(new CommandSandbox({ ...m.sandbox.options, setting: 'off' }));
    expect(await m.workspace('one')).toBeNull();
    await m.homes.keep(PROJECT);
    expect(m.account.starts).toEqual([]);
    expect(existsSync(m.home('one'))).toBe(false);
  });

  test('a workspace that already uses its home folder keeps it, and one opened while the account can’t be asked is not at fault', async () => {
    const m = await machine();
    await m.workspace('one');
    // From before there were project homes: a home folder in use, and nothing recorded about it.
    await mkdir(join(m.home('older'), '.cache'), { recursive: true });
    await writeFile(join(m.home('older'), '.cache/mine'), 'mine');
    m.account.unreachable = true;
    expect(await m.workspace('two')).toBeNull();
    m.account.unreachable = false;
    m.account.body = FILL;
    await m.homes.keep(PROJECT);
    expect(await m.workspace('older')).toBeNull();
    expect(await m.run('older', `cat ~/.cache/mine; ${CACHED}`)).toBe('minenothing');
    m.account.unreachable = true;
    expect(await m.workspace('three')).toEqual({ state: 'empty', why: 'failed' });
  }, 60_000);

  test('a run whose home folder can’t be copied whole changes nothing', async () => {
    const m = await machine();
    m.account.body = `${FILL} && echo recipe > ~/unreadable && chmod 000 ~/unreadable`;
    await m.workspace('one');
    await m.homes.keep(PROJECT);
    expect(m.account.ends[0]?.result).toMatchObject({ made: null, error: expect.stringContaining('its home folder could not be copied') });
    expect([await versions(await m.project()), await copies(await m.project())]).toEqual([0, 0]);
    expect(await readdir(join(await m.project(), 'making'))).toEqual([]);
  }, 60_000);

  test('a link in the base branch leads a run’s checkout nowhere outside', async () => {
    const m = await machine();
    const outside = join(m.root, 'outside');
    await mkdir(outside);
    await symlink(outside, join(m.base, 'apps'));
    await m.commit('rye');
    m.account.second = 'apps/shop';
    m.account.body = FILL;
    await m.workspace('one');
    await m.homes.keep(PROJECT);
    expect(m.account.ends[0]?.result.error).toContain('the base branch could not be checked out');
    expect(await readdir(outside)).toEqual([]);
  }, 60_000);
});

describe('copying folders', () => {
  test('a copy is whole and apart: modes, times, links and read-only folders; moving and deleting it work', async () => {
    const root = await mkdtemp(join(scratch, 'c-'));
    const from = join(root, 'from');
    await mkdir(join(from, 'deps/locked'), { recursive: true });
    await writeFile(join(from, 'deps/locked/file'), 'contents', { mode: 0o444 });
    await link(join(from, 'deps/locked/file'), join(from, 'deps/linked'));
    await symlink('deps/linked', join(from, 'link'));
    await utimes(join(from, 'deps/locked/file'), new Date(2020, 0), new Date(2020, 0));
    await chmod(join(from, 'deps/locked'), 0o555);
    const to = join(root, 'to');
    await copyFolder(from, to, false);
    const [original, copy] = await Promise.all([from, to].map(folder => lstat(join(folder, 'deps/locked/file'))));
    expect(copy?.ino).not.toBe(original?.ino ?? 0);
    expect([copy?.mode, copy?.mtimeMs, copy?.nlink]).toEqual([original?.mode, original?.mtimeMs, 2]);
    const again = join(root, 'again');
    await copyFolder(from, again, false);
    await removeOwn(again);
    expect(existsSync(again)).toBe(false);
    const home = join(root, 'home');
    await mkdir(join(home, 'deps'), { recursive: true });
    await writeFile(join(home, 'link'), 'its own');
    await moveInto(to, home);
    expect([await readFile(join(home, 'deps/locked/file'), 'utf8'), await readFile(join(home, 'link'), 'utf8'), (await lstat(join(home, 'deps/locked'))).mode & 0o777]).toEqual(['contents', 'its own', 0o555]);
    expect(existsSync(to)).toBe(false);
    await removeFolder(home);
    expect(existsSync(home)).toBe(false);
    await trickleRemoveTree(from, { pauseMs: 0, loadBackoffMs: 0 });
    expect(existsSync(from)).toBe(false);
  });

  test('moving a copy into a home folder follows no link there, and joins what is made in it meanwhile', async () => {
    const root = await mkdtemp(join(scratch, 'c-'));
    const outside = join(root, 'outside'), home = join(root, 'home'), from = join(root, 'from');
    await mkdir(outside);
    await mkdir(join(from, 'linked'), { recursive: true });
    await writeFile(join(from, 'linked/file'), 'copy');
    await mkdir(home);
    await symlink(outside, join(home, 'linked'));
    await moveInto(from, home);
    expect([await readdir(outside), await readlink(join(home, 'linked'))]).toEqual([[], outside]);
    for (let round = 0; round < 100; round++) {
      const [copy, own] = [join(root, `copy-${round}`), join(root, `own-${round}`)];
      const folders = Array.from({ length: 8 }, (_, n) => `folder-${n}`);
      await mkdir(own);
      for (const name of folders) { await mkdir(join(copy, name), { recursive: true }); await writeFile(join(copy, name, 'copied'), ''); }
      await Promise.all([moveInto(copy, own), ...folders.map(async name => { await mkdir(join(own, name), { recursive: true }); await writeFile(join(own, name, 'made'), ''); })]);
      for (const name of folders) expect((await readdir(join(own, name))).sort()).toEqual(['copied', 'made']);
    }
  }, 30_000);

  test('a copy that fails leaves nothing; an instant one is refused where the disk can’t make it', async () => {
    const root = await mkdtemp(join(scratch, 'c-'));
    const from = join(root, 'from');
    await mkdir(from);
    await writeFile(join(from, 'a'), 'a');
    if (clonesFiles(root, root)) { await copyFolder(from, join(root, 'clone'), true); expect(await readFile(join(root, 'clone/a'), 'utf8')).toBe('a'); }
    else { await expect(copyFolder(from, join(root, 'clone'), true)).rejects.toThrow('cp failed'); expect(existsSync(join(root, 'clone'))).toBe(false); }
    expect(await readdir(root).then(all => all.filter(name => name.startsWith('.clone')))).toEqual([]);
  });

  test('without secrets a file only its owner may read is shared: nothing in the run was private', async () => {
    const folder = await mkdtemp(join(scratch, 'c-'));
    await writeFile(join(folder, 'index'), 'cache', { mode: 0o600 });
    expect(await takeOutPrivate(folder, '/nowhere', [])).toMatchObject({ files: 1, leftOut: [] });
    expect(await takeOutPrivate(folder, '/nowhere', ['tok-9f3b6c1d'])).toMatchObject({ files: 0, leftOut: ['index'] });
    await rm(folder, { recursive: true });
  });
});
