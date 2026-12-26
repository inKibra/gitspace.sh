import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { GitIdentityDocument } from '@gitspace/protocol';
import { ArtifactsGitRemote } from '../src/artifacts-git-remote.js';
import { ProjectCopies } from '../src/project-lifecycle.js';
import { SharedGitIdentityCoordinator } from '../src/shared-git-identity.js';

// A project copied in from an SSH origin off GitHub, against OpenSSH's own server on this computer.
const SSHD = ['/usr/sbin/sshd', '/usr/local/sbin/sshd'].find(existsSync) ?? null;
const ARTIFACTS_URL = 'https://artifacts.invalid/repository';
const cleanups: Array<() => void> = [];
const { PATH, GIT_CONFIG_GLOBAL } = Bun.env;
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  Bun.env.PATH = PATH;
  if (GIT_CONFIG_GLOBAL === undefined) delete Bun.env.GIT_CONFIG_GLOBAL;
  else Bun.env.GIT_CONFIG_GLOBAL = GIT_CONFIG_GLOBAL;
});

function run(command: string[], cwd?: string): string {
  const result = Bun.spawnSync(command, { cwd, env: { ...Bun.env, GIT_AUTHOR_NAME: 'Mina', GIT_AUTHOR_EMAIL: 'mina@riverbend.invalid', GIT_COMMITTER_NAME: 'Mina', GIT_COMMITTER_EMAIL: 'mina@riverbend.invalid' } });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

/** Riverbend Bakery's menu on an SSH server, a machine with its Git key, and a key of the computer's user that the
 * computer's ssh configuration names for every host. `authorized`: whose key the server lets in. */
async function riverbend(input: { authorized: 'machine' | 'computer'; trusted?: boolean }) {
  if (SSHD === null) throw new Error('No sshd');
  const root = mkdtempSync(join(tmpdir(), 'gitspace-ssh-origin-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const key = (name: string) => {
    run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', join(root, name)]);
    return { path: join(root, name), publicKey: readFileSync(join(root, `${name}.pub`), 'utf8').trim(), fingerprint: run(['ssh-keygen', '-l', '-f', join(root, `${name}.pub`)]).split(' ')[1] ?? '' };
  };
  const host = key('host'), computer = key('computer');

  const origin = join(root, 'menu.git'), work = join(root, 'work');
  run(['git', 'init', '-q', '-b', 'main', work]);
  writeFileSync(join(work, 'menu.txt'), 'Rye\n');
  run(['git', 'add', '.'], work);
  run(['git', 'commit', '-qm', 'Menu'], work);
  run(['git', 'clone', '-q', '--bare', work, origin]);
  const artifacts = join(root, 'artifacts.git');
  run(['git', 'init', '-q', '--bare', artifacts]);
  run(['git', 'config', 'receive.shallowUpdate', 'true'], artifacts);
  writeFileSync(join(root, 'gitconfig'), `[url "${artifacts}"]\n\tinsteadOf = ${ARTIFACTS_URL}\n`);
  Bun.env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');

  let identity: GitIdentityDocument | null = null;
  const coordinator = new SharedGitIdentityCoordinator({
    getGitIdentity: async () => identity,
    updateGitIdentity: async ({ expectedGeneration, ...pair }) => identity = { generation: expectedGeneration + 1, ...pair, updatedAt: new Date().toISOString(), updatedBy: 'machine' },
  }, join(root, 'machine'), () => [], { access: async () => { throw new Error('No checkout'); }, helper: () => { throw new Error('No checkout'); } });
  await coordinator.refresh();
  const machine = coordinator.view();
  if (machine === null) throw new Error('The machine has no key');

  const { promise: free, resolve } = Promise.withResolvers<number>();
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const address = probe.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    probe.close(() => resolve(port));
  });
  const port = await free;
  const authorized = join(root, 'authorized_keys'), log = join(root, 'sshd.log');
  writeFileSync(authorized, `${input.authorized === 'machine' ? machine.publicKey : computer.publicKey}\n`, { mode: 0o600 });
  writeFileSync(join(root, 'sshd_config'), `Port ${port}\nListenAddress 127.0.0.1\nHostKey ${host.path}\nPidFile none\nAuthorizedKeysFile ${authorized}\nStrictModes no\nUsePAM no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nLogLevel VERBOSE\n`);
  const server = Bun.spawn([SSHD, '-D', '-f', join(root, 'sshd_config'), '-E', log], { stdout: 'ignore', stderr: 'ignore' });
  cleanups.push(() => server.kill());
  // The server says in its log that it listens; there is no other signal to await.
  while (!existsSync(log) || !readFileSync(log, 'utf8').includes('Server listening')) {
    if (server.exitCode !== null) throw new Error(`sshd ended: ${existsSync(log) ? readFileSync(log, 'utf8') : server.exitCode}`);
    await Bun.sleep(10);
  }
  if (input.trusted !== false) appendFileSync(join(root, 'machine', 'git-identity', 'known_hosts'), `[127.0.0.1]:${port} ${host.publicKey}\n`);

  // The computer's `ssh`: it reads the computer's configuration unless told to read none, and an scp-style address, which
  // names no port, reaches the server's.
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(root, 'ssh_config'), `Host *\n  IdentityFile ${computer.path}\n`);
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh\ncase " $* " in *" -F "*) ;; *) set -- -F '${join(root, 'ssh_config')}' "$@";; esac\nexec '${Bun.which('ssh')}' -p ${port} "$@"\n`);
  chmodSync(join(bin, 'ssh'), 0o755);
  Bun.env.PATH = `${bin}:${PATH}`;

  return {
    tip: run(['git', 'rev-parse', 'main'], origin), port, origin, machine, computer, coordinator,
    copied: () => run(['git', 'for-each-ref', '--format=%(refname) %(objectname)'], artifacts),
    /** What the server logged of each key it was offered. */
    offered: () => readFileSync(log, 'utf8').split('\n').filter(line => /(?:Accepted|Failed) publickey/u.test(line)),
    copy: async (address: string) => {
      const copies = new ProjectCopies({
        project: async () => ({ repositoryReference: address, baseBranch: 'main' }), root: join(root, 'machine'), checkouts: () => [],
        gitEnvironment: url => coordinator.gitEnvironment(url, true),
        projectRepository: new ArtifactsGitRemote({ credentials: async () => ({ remote: ARTIFACTS_URL, plaintext: 'offline', expiresAt: new Date(Date.now() + 3_600_000).toISOString() }) }),
        updateBase: async () => { throw new Error('Only copies are asked for here'); },
      });
      const { operationId } = await copies.start('riverbend');
      await copies.idle();
      return copies.read('riverbend', operationId);
    },
  };
}

for (const form of ['ssh://', 'git@host:path'] as const) test.skipIf(SSHD === null)(`copies an SSH origin off GitHub in from its ${form} address, with the machine's key alone`, async () => {
  const f = await riverbend({ authorized: 'machine' });
  const user = userInfo().username;
  const address = form === 'ssh://' ? `ssh://${user}@127.0.0.1:${f.port}${f.origin}` : `${user}@127.0.0.1:${f.origin}`;
  expect(await f.copy(address)).toMatchObject({ state: 'moved', error: null, previous: null, commit: f.tip });
  expect(f.copied()).toBe(`refs/heads/main ${f.tip}`);
  expect(f.offered().length).toBeGreaterThan(0);
  for (const line of f.offered()) expect(line).toContain(f.machine.fingerprint);
}, 30_000);

test.skipIf(SSHD === null)('a key the computer\'s ssh configuration names is never offered, and the refusal says whose key needs access', async () => {
  const f = await riverbend({ authorized: 'computer' });
  const copy = await f.copy(`ssh://${userInfo().username}@127.0.0.1:${f.port}${f.origin}`);
  expect(copy).toMatchObject({ state: 'failed', error: expect.stringContaining("The machine's SSH key needs read access to this repository on its Git host") });
  expect(f.copied()).toBe('');
  expect(f.offered().join('\n')).not.toContain(f.computer.fingerprint);
}, 30_000);

test.skipIf(SSHD === null)('a host the computer does not trust is refused, saying how to trust it', async () => {
  const f = await riverbend({ authorized: 'machine', trusted: false });
  expect(await f.copy(`ssh://${userInfo().username}@127.0.0.1:${f.port}${f.origin}`)).toMatchObject({ state: 'failed', error: expect.stringContaining("this machine does not trust the host's key") });
  expect(f.offered()).toEqual([]);
}, 30_000);
