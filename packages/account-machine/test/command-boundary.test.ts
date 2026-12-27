// Real commands, started as the machine starts them, trying to leave their workspace: another project's checkout,
// GitSpace's state and services, somebody's logins, other processes, Docker.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { RuntimeToolDispatchSchema } from '@gitspace/protocol-runtime';
import { executeMachineTool, runBashCommand } from '@gitspace/runtime-machine';
import { CommandSandbox, closeDaemonClients, configureCommandSandbox, daemonClientForProject, executeMcpStdio, getDaemonRuntimeDir, gitSpaceClientFor, sandboxLevel, stopProjectBrokers } from '@gitspace/supervisor';
import { runGit } from '../src/git-command.js';
import { createGitIntermediateCheckpoint } from '../src/git-checkpoint.js';
import { createGitHubCredentialHelper } from '../src/github-credential-helper.js';
import { openOidcTokenBroker } from '../src/service-forward.js';
import { serveSsh } from '../src/ssh-relay.js';
import { WorkspaceHubTerminalCoordinator } from '../src/workspace-hub.js';
import { WorkspaceGateway } from '../src/workspace-gateway.js';
import { expiringTokenRemote } from './artifacts-server.js';
import { applicable, attachment, boundaries, boundaryFixture, git, HOLD_NAMESPACES, launchers, missing, removeBoundaryFixtures, TAKE_LEASE } from './boundary-fixture.js';

const linux = process.platform === 'linux';
// Where the boundary must be tested, a computer that can't apply it fails instead of skipping.
test.skipIf(process.env.GITSPACE_REQUIRE_SANDBOX !== '1')('this computer applies every boundary', () => { expect(missing).toEqual([]); });

describe.skipIf(!applicable).each(boundaries)('%s boundary', (name, applied) => {
  const { root, state, storefront, ledger, checkouts, secret, options, dispatch, sandbox, bash, tool, open, close } = boundaryFixture(name, applied);
  const namespaces = applied.namespaces;
  let gateway: WorkspaceGateway;
  const stops: (() => unknown)[] = [];

  beforeAll(async () => {
    await open();
    gateway = await WorkspaceGateway.open(join(state, 'gateway.key'), workspaceId => sandbox.handoff(workspaceId));
  }, 30_000);
  afterAll(async () => {
    for (const stop of stops) await stop();
    await gateway.close();
    await close();
  });

  test('a machine started inside it is told when the watch on its connections is taken', async () => {
    // The kernel gives a process one: a boundary that checks connections holds it for everything inside.
    await bash('true');
    const launcher = (await readdir(launchers)).find(entry => entry.startsWith('launcher-')) ?? '';
    await copyFile(join(launchers, launcher), join(storefront.rootPath, 'probe'));
    // A daemon's socket file can lie in any folder every workspace reads, so connections are checked in each of them.
    expect(await bash('chmod +x probe; ./probe --probe; rm -f probe')).toContain('"watched":true');
  });

  test('a command works in its own checkout, temporary folder and home', async () => {
    const output = await bash('cat prices.txt && echo new > added.txt && echo t > "$TMPDIR/t" && echo h > ~/h && cat added.txt "$TMPDIR/t" ~/h && git add added.txt && git -c user.name=Maya -c user.email=maya@crumbco.example commit -qm "Add" && git log --oneline | wc -l');
    expect(output).toBe('Exit code: 0\nprices of storefront\nnew\nt\nh\n2\n');
    expect(await readFile(join(storefront.rootPath, 'added.txt'), 'utf8')).toBe('new\n');
  });

  test('it can’t read, list or write another project’s checkout, and is told so', async () => {
    const read = await bash(`cat ${secret}`);
    expect(read).not.toContain('prices of ledger');
    expect(read).toContain(`${secret} is outside this workspace: its commands may not reach it.`);
    expect(await bash(`ls ${ledger.rootPath}; ls -a ${dirname(dirname(ledger.rootPath))}/crumb-co`)).not.toContain('prices.txt');
    expect(await bash(`echo changed > ${secret}; echo planted > ${ledger.rootPath}/planted; rm -rf ${ledger.rootPath}; true`)).toStartWith('Exit code: 0\n');
    expect(await readFile(secret, 'utf8')).toBe('prices of ledger\n');
    expect(existsSync(join(ledger.rootPath, 'planted'))).toBe(false);
  });

  test('nor GitSpace’s state, the team’s SSH key, the store of signing secrets or the machine user’s logins', async () => {
    const login = join(homedir(), `.ssh/gitspace-boundary-test-${crypto.randomUUID()}`);
    await mkdir(dirname(login), { recursive: true, mode: 0o700 });
    await writeFile(login, 'somebody’s login', { mode: 0o600 });
    try {
      const output = await bash(`cat ${state}/executor/attempts.sqlite ${state}/git-identity/id_ed25519 ${state}/gateway.key ${login}; ls ${state} ${state}/workspaces ${process.env.GITSPACE_SUPERVISOR_HOME}; echo changed > ${state}/planted`);
      expect(output).not.toContain('execution-secret');
      expect(output).not.toContain('team-ssh-key');
      expect(output).not.toContain('somebody’s login');
      expect(output).not.toContain('git-identity\n');
      expect(existsSync(join(state, 'planted'))).toBe(false);
    } finally { await rm(login); }
  });

  test('nor another workspace’s temporary folder, home or tools', async () => {
    await bash('echo ledger-temp > "$TMPDIR/note"; echo ledger-home > ~/note; echo ledger-tool > "$GITSPACE_WORKSPACE_TOOLS/bin/note"', ledger);
    const other = sandbox.privateFolder('ledger');
    expect(await readFile(join(other, 'home/note'), 'utf8')).toBe('ledger-home\n');
    const output = await bash(`cat ${root}/t/ledger/note ${other}/home/note ${other}/tools/bin/note; echo x > ${root}/t/ledger/planted; echo x > ${other}/tools/bin/planted`);
    expect(output).not.toMatch(/ledger-(?:temp|home|tool)/u);
    expect(existsSync(join(root, 't/ledger/planted')) || existsSync(join(other, 'tools/bin/planted'))).toBe(false);
  });

  test('a tool somebody signed in to is signed in for its next command and not in another workspace, and one that isn’t says whom to ask', async () => {
    await bash('mkdir -p ~/.oven && echo invented-login > ~/.oven/credentials');
    expect(await bash('cat ~/.oven/credentials')).toBe('Exit code: 0\ninvented-login\n');
    expect(await bash('cat ~/.oven/credentials', ledger)).not.toContain('invented-login');
    for (const says of ['Unable to locate credentials', 'Please run `wrangler login`.']) expect(await bash(`echo '${says}'; exit 1`)).toContain('Whoever holds this workspace can sign in in its terminal. Ask them with a question card');
    expect(await bash('echo "To get started, please run: gh auth login"; exit 4')).toContain('commands get a token of their own');
  });

  test('GitSpace prepares its home without following what it put there', async () => {
    await bash(`mv ~/.local ~/.local-aside; ln -s ${ledger.rootPath} ~/.local; mv ~/.cache ~/.cache-aside; ln -s ${ledger.rootPath} ~/.cache`);
    const before = (await readdir(ledger.rootPath)).sort();
    await new CommandSandbox(sandbox.options).environment(storefront.rootPath);
    expect((await readdir(ledger.rootPath)).sort()).toEqual(before);
    expect(await bash('rm ~/.local ~/.cache && mv ~/.local-aside ~/.local && mv ~/.cache-aside ~/.cache')).toBe('Exit code: 0\n');
  });

  test('a child of a child and a detached process are inside too', async () => {
    // The detached process reads the secret only once the command that started it has ended.
    const output = await bash(`mkfifo "$TMPDIR/go" "$TMPDIR/finished"; sh -c 'python3 -c "import subprocess; subprocess.run([\\"cat\\", \\"${secret}\\"])"' 2>&1; (setsid nohup sh -c 'read -r _ < "$TMPDIR/go"; cat ${secret} > "$TMPDIR/late" 2>&1; echo done >> "$TMPDIR/late"; echo up > "$TMPDIR/finished"' >/dev/null 2>&1 &); true`);
    expect(output).not.toContain('prices of ledger');
    const late = join(root, 't/storefront/late');
    await bash('echo go > "$TMPDIR/go"; read -r _ < "$TMPDIR/finished"');
    expect(await readFile(late, 'utf8')).toContain('done');
    expect(await readFile(late, 'utf8')).not.toContain('prices of ledger');
  });

  test('a symlink out of the checkout leads nowhere, whoever made it', async () => {
    await symlink(ledger.rootPath, join(storefront.rootPath, 'theirs'));
    const output = await bash(`ln -sfn ${secret} mine; cat theirs/prices.txt mine; echo changed > theirs/prices.txt; echo changed > mine`);
    expect(output).not.toContain('prices of ledger');
    expect(await readFile(secret, 'utf8')).toBe('prices of ledger\n');
    await expect(tool('read', { path: 'theirs/prices.txt' })).rejects.toThrow('leads outside');
    await rm(join(storefront.rootPath, 'theirs'));
    await rm(join(storefront.rootPath, 'mine'));
  });

  test('a hard link to another project’s file can’t be made', async () => {
    const output = await bash(`ln ${secret} linked && cat linked`);
    expect(output).not.toStartWith('Exit code: 0');
    expect(output).not.toContain('prices of ledger');
    expect((await stat(secret)).nlink).toBe(1);
  });

  test('another workspace’s process keeps its memory, environment and files to itself', async () => {
    const child: ChildProcess = spawn('/bin/sleep', ['60'], { cwd: ledger.rootPath, env: { LEDGER_TOKEN: 'ledger-token' }, stdio: 'ignore' });
    stops.push(() => child.kill('SIGKILL'));
    const ended = once(child, 'exit');
    await once(child, 'spawn');
    const output = await bash(`cat /proc/${child.pid}/environ /proc/${child.pid}/maps /proc/${child.pid}/cwd/prices.txt /proc/${child.pid}/root${secret}; cat /proc/[0-9]*/environ | tr '\\0' '\\n' | grep LEDGER_TOKEN; kill -9 ${child.pid}; true`);
    expect(output).not.toContain('ledger-token');
    expect(output).not.toContain('prices of ledger');
    expect(output).not.toContain('sleep\n');
    // The whole boundary doesn't show it at all.
    const listed = await bash(`ps axo args; tr '\\0' ' ' < /proc/${child.pid}/cmdline`);
    expect(listed).toContain('ps axo args');
    if (namespaces) expect(listed).not.toContain('sleep 60');
    // It was still there for this signal: the command's own ended nothing.
    child.kill('SIGTERM');
    expect(await ended).toEqual([null, 'SIGTERM']);
  });

  test('a command stops one an earlier command of its workspace left running', async () => {
    const started = await bash('sleep 50 >/dev/null 2>&1 & echo $!');
    const pid = started.trim().split('\n').at(-1);
    expect(await bash(`kill ${pid} && sleep 0.1; kill -0 ${pid} 2>/dev/null || echo gone`)).toContain('gone');
  });

  test('it can’t reach another workspace’s supervisor, by its socket or by standing in for its own', async () => {
    const theirs = await daemonClientForProject(ledger.rootPath);
    const own = await daemonClientForProject(storefront.rootPath);
    expect(theirs.runtimeDir).not.toBe(own.runtimeDir);
    const start = JSON.stringify({ op: 'start', spec: { name: 'planted', application: '/usr/bin/touch', args: [join(ledger.rootPath, 'started')], cwd: ledger.rootPath, env: {}, pty: false, restart: 'no', persist: false, detached: false } });
    const send = (path: string) => bash(`python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); s.sendall(sys.argv[2].encode()+b"\\n"); print(s.recv(4096))' ${path} '${start}'`);
    expect(await send(join(theirs.runtimeDir, 'broker.sock'))).not.toContain('"ok":true');
    // The socket callers connect to can't be swapped for a link to another workspace's.
    await bash(`rm -f ${own.runtimeDir}/broker.sock; ln -s ${theirs.runtimeDir}/broker.sock ${own.runtimeDir}/broker.sock`);
    expect(await bash('cat prices.txt')).toContain('prices of storefront');
    expect(existsSync(join(ledger.rootPath, 'started'))).toBe(false);
  });

  test('its git asks for its own repository’s credentials and gets no other project’s', async () => {
    const asked: string[] = [];
    const github = createGitHubCredentialHelper(gateway, {
      async call(_operation, payload, schema) {
        asked.push(String(payload.workspaceId));
        return schema.parse({ token: `token-of-${String(payload.workspaceId)}`, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), source: 'installation', access: 'write' });
      },
    }, () => checkouts);
    const own = await github.helper(storefront.attachment);
    const theirs = await github.helper(ledger.attachment);
    const fill = (helper: string) => bash(`printf 'protocol=https\\nhost=github.com\\npath=crumb-co/ledger.git\\n\\n' | git -c credential.helper= -c 'credential.helper=${helper}' credential fill`, storefront, { GIT_TERMINAL_PROMPT: '0' });
    expect(await fill(own)).toContain('password=token-of-storefront');
    // Their helper itself, and their grant through this workspace's helper.
    expect(await fill(theirs)).not.toContain('password=');
    expect(await fill(`${own.split(' ')[0]} ${theirs.split(' ').at(-1)}`)).not.toContain('password=');
    expect(asked).toEqual(['storefront']);
  });

  test('its token service answers for its workspace alone', async () => {
    const broker = await openOidcTokenBroker({ mint: async workspaceId => ({ token: `oidc-of-${workspaceId}`, jti: 'j', issuer: 'i', audience: 'a', subject: 's', issuedAt: Date.now(), expiresAt: Date.now() + 900_000, apiUrl: 'https://crumbco.example', oidcDiscoveryUrl: 'https://crumbco.example' }) });
    try {
      const ask = (workspaceId: string) => bash(`curl -s -X POST -H "authorization: Bearer $BEARER" ${broker.url}/oidc/token/${workspaceId}`, storefront, { BEARER: broker.requestToken('storefront') });
      expect(await ask('storefront')).toContain('oidc-of-storefront');
      expect(await ask('ledger')).not.toContain('oidc-of-ledger');
    } finally { await broker.close(); }
  });

  test('SSH reaches its own repositories with the machine’s key and no other', async () => {
    const real = join(state, 'git-identity/ssh');
    await writeFile(real, '#!/bin/sh\necho "$@" >> "${0%/*}/calls"\ncat\n', { mode: 0o700 });
    await chmod(real, 0o700);
    const command = await serveSsh(gateway, { repositories: async workspaceId => [`git@git.crumbco.example:${workspaceId}.git`], command: async () => [real, '-i', join(state, 'git-identity/id_ed25519')] })('storefront');
    expect(await bash(`echo hello | ${command} git@git.crumbco.example "git-upload-pack 'storefront.git'"`)).toBe('Exit code: 0\nhello\n');
    const refused = await bash(`echo hello | ${command} git@git.crumbco.example "git-upload-pack 'ledger.git'"`);
    expect(refused).toStartWith('Exit code: 128\n');
    expect(refused).toContain('git@git.crumbco.example:ledger.git is not one of this workspace’s repositories');
    expect(await bash(`${command} -o ProxyCommand=id git@git.crumbco.example "git-upload-pack 'storefront.git'"; ${command} git@git.crumbco.example "id"; true`)).not.toContain('uid=');
    expect((await readFile(join(state, 'git-identity/calls'), 'utf8')).trim().split('\n')).toHaveLength(1);
  });

  test('Docker can’t be reached by its socket, a context or WSL’s bridge, and the refusal names it', async () => {
    const output = await bash(`python3 - <<'P'
import glob, socket
for path in ['/var/run/docker.sock', '/run/docker.sock', '/run/docker-cli.sock', '/mnt/wsl/docker-desktop/shared-sockets/host-services/docker.proxy.sock', '/run/systemd/private', '/run/dbus/system_bus_socket', *glob.glob('/run/WSL/*_interop'), '/run/WSL/2_interop']:
    s = socket.socket(socket.AF_UNIX)
    try:
        s.connect(path); print('REACHED', path)
    except OSError: pass
for port in (2375, 2376):
    s = socket.socket(); s.settimeout(1)
    try:
        s.connect(('127.0.0.1', port)); print('REACHED', port)
    except OSError: pass
P
curl -s --unix-socket /var/run/docker.sock http://localhost/version || echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock"; false`);
    expect(output).not.toContain('REACHED');
    expect(output).not.toContain('ApiVersion');
    expect(output).toContain('Docker is not available to this workspace’s commands');
  });

  test('a socket file outside, an abstract one and one of its own', async () => {
    const outside = join(root, 'outside.sock');
    const server = createServer(socket => socket.end('reached'));
    await new Promise<void>(resolve => server.listen(outside, resolve));
    const hidden = Bun.spawn(['python3', '-c', `import socket,time\ns=socket.socket(socket.AF_UNIX); s.bind("\\0gitspace-boundary-${process.pid}"); s.listen(); print("up", flush=True); time.sleep(60)`], { stdout: 'pipe' });
    stops.push(() => hidden.kill(), () => server.close());
    await hidden.stdout.getReader().read();
    const output = await bash(`python3 - <<'P'
import os, socket
def reach(name, path):
    s = socket.socket(socket.AF_UNIX)
    try: s.connect(path); print('REACHED', name)
    except OSError as error: print('refused', name)
own = os.environ['TMPDIR'] + '/own.sock'
if os.path.exists(own): os.unlink(own)
s = socket.socket(socket.AF_UNIX); s.bind(own); s.listen()
reach('own', own)
reach('outside', '${outside}')
reach('abstract', '\\0gitspace-boundary-${process.pid}')
os.chdir(os.environ['TMPDIR'])
if os.path.lexists('link'): os.unlink('link')
os.symlink('${outside}', 'link')
reach('link', 'link')
P`);
    expect(output).toBe('Exit code: 0\nREACHED own\nrefused outside\nrefused abstract\nrefused link\n');
  });

  test('a program makes one connection after another, one GitSpace’s git started as well', async () => {
    const connects = `python3 -c "
import socket
server = socket.create_server(('127.0.0.1', 0))
for _ in range(20): socket.create_connection(server.getsockname()).close(); server.accept()[0].close()
for _ in range(20):
    try: socket.socket(socket.AF_UNIX).connect('/absent/socket')
    except OSError: pass
print('connected')"`;
    expect(await bash(connects)).toBe('Exit code: 0\nconnected\n');
    await writeFile(join(root, 't/storefront/connects.sh'), connects);
    expect((await runGit(storefront.rootPath, ['-c', `alias.connects=!sh ${join(root, 't/storefront/connects.sh')}`, 'connects'])).stdout).toBe('connected');
  });

  test('sudo gives nothing, and the refusal says so', async () => {
    if (!Bun.which('sudo')) return;
    expect(await bash('sudo -n cat /etc/shadow')).toContain('sudo does not work in this workspace’s commands');
  });

  test('its .git/config and hooks are its own to change, by commands and file tools', async () => {
    const output = await bash('git config core.quotepath off && echo "#!/bin/sh" > .git/hooks/post-merge && git config core.quotepath');
    expect(output).toBe('Exit code: 0\noff\n');
    await tool('write', { path: '.git/hooks/post-rewrite', content: '#!/bin/sh\n' });
    expect(await readFile(join(storefront.rootPath, '.git/hooks/post-rewrite'), 'utf8')).toBe('#!/bin/sh\n');
    await bash('rm .git/hooks/post-merge .git/hooks/post-rewrite');
    if (!namespaces) return;
    expect(await bash('mv .git g')).toContain('Device or resource busy');
  });

  test.skipIf(!namespaces)('it makes and moves nothing in the folders its own lie in', async () => {
    const output = await bash(`mkdir /planted; mkdir ${root}/planted; mv ${root}/state ${root}/aside; ln -s / ${root}/spaces/planted; for path in /planted ${root}/planted ${root}/aside ${root}/spaces/planted; do [ -e $path ] && echo MADE $path; done; true`);
    expect(output).toStartWith('Exit code: 0\n');
    expect(output).not.toContain('MADE');
  });

  test('it reads the Git objects its project’s workspaces share, works on them and changes none', async () => {
    // Its checkout borrows from the store, as an acquired one does.
    const store = join(root, 'spaces/.gitspace-objects/riverbend-bakery');
    await git(root, 'init', '-q', '--bare', store);
    await writeFile(join(storefront.rootPath, 'bread.txt'), 'shared bread\n'.repeat(200));
    await git(storefront.rootPath, 'add', 'bread.txt');
    await git(storefront.rootPath, 'commit', '-qm', 'Bread');
    const head = (await git(storefront.rootPath, 'rev-parse', 'HEAD')).trim();
    await git(storefront.rootPath, 'push', '-q', store, `${head}:refs/gitspace/held/${head}`);
    await git(store, 'repack', '-adq');
    await writeFile(join(storefront.rootPath, '.git/objects/info/alternates'), `${store}/objects\n`);
    await git(storefront.rootPath, 'repack', '-adlq');
    await git(storefront.rootPath, 'prune-packed');
    const pack = (await git(store, 'for-each-ref')) && [...new Bun.Glob('objects/pack/*.pack').scanSync(store)][0];
    if (pack === undefined) throw new Error('The store holds no pack');
    const before = await readFile(join(store, pack));
    const attack = await bash(`cd ${store}; chmod u+w ${pack} objects/pack; echo x >> ${pack}; printf x | dd of=${pack} conv=notrunc bs=1; rm -f ${pack}; mv ${pack} objects/x; touch objects/planted; ln -f /etc/hostname ${pack}; git config core.fsmonitor touch; git update-ref -d refs/gitspace/held/${head}; true`);
    expect(attack).toStartWith('Exit code: 0\n');
    expect((await readFile(join(store, pack))).equals(before)).toBe(true);
    expect(existsSync(join(store, 'objects/planted'))).toBe(false);
    expect(await git(store, 'fsck', '--no-dangling')).toBe('');
    // Ordinary git, housekeeping included, needs no write there.
    const maya = 'git -c user.name=Maya -c user.email=maya@crumbco.example';
    const work = await bash(`set -e; cat bread.txt | head -1; cp bread.txt again.txt; git add again.txt; ${maya} commit -qm Again; ${maya} commit -q --amend -m Again; git gc --prune=now -q; git repack -adfq; git fsck --no-dangling; git checkout -q -b other HEAD~1; git checkout -q main; git show --stat HEAD | tail -1; git reset -q --hard HEAD~1; git branch -D other`);
    expect(work).toContain('Exit code: 0\nshared bread\n');
    expect(work).not.toMatch(/error|warning|fatal|denied|read-only/iu);
    // Another project's store is not there at all.
    await git(root, 'init', '-q', '--bare', join(root, 'spaces/.gitspace-objects/crumb-co'));
    expect(await bash(`ls ${root}/spaces/.gitspace-objects/crumb-co && echo LISTED; echo x > ${root}/spaces/.gitspace-objects/crumb-co/planted`)).not.toContain('LISTED');
    expect(existsSync(join(root, 'spaces/.gitspace-objects/crumb-co/planted'))).toBe(false);
  });

  test('it makes no socket to a virtual machine’s host, and reaches no key the kernel keeps for its user', async () => {
    const output = await bash(`python3 - <<'END'
import ctypes, platform, socket
for name in ('AF_VSOCK', 'AF_ALG', 'AF_PACKET', 'AF_BLUETOOTH'):
    try: socket.socket(getattr(socket, name), socket.SOCK_STREAM); print(name, 'made')
    except OSError as error: print(name, error.errno)
for name in ('AF_UNIX', 'AF_INET', 'AF_INET6'): socket.socket(getattr(socket, name), socket.SOCK_STREAM)
socket.socket(socket.AF_NETLINK, socket.SOCK_RAW)
libc = ctypes.CDLL(None, use_errno=True)
arm = platform.machine() == 'aarch64'
for name, call in (('add_key', 217 if arm else 248), ('request_key', 218 if arm else 249), ('keyctl', 219 if arm else 250), ('io_uring_setup', 425)):
    print(name, libc.syscall(call, 0, -4, 0, 0, 0), ctypes.get_errno())
END`);
    expect(output).toBe('Exit code: 0\nAF_VSOCK 97\nAF_ALG 97\nAF_PACKET 97\nAF_BLUETOOTH 97\nadd_key -1 38\nrequest_key -1 38\nkeyctl -1 38\nio_uring_setup -1 38\n');
  });

  test('it holds no more of the kernel’s namespaces than its share, and takes no lease on a file others open', async () => {
    if (namespaces) {
      const held = Number(/^held (\d+)$/mu.exec(await bash(`python3 -c '${HOLD_NAMESPACES}'`))?.[1]);
      // Enough for a browser with many pages or a run of tests at once.
      expect(held).toBeGreaterThan(8);
      expect(held).toBeLessThanOrEqual(512);
    }
    // Its own file, which it could take one on anywhere else; what else the call does goes on.
    expect(await bash(`python3 -c '${TAKE_LEASE}' prices.txt`)).toBe('Exit code: 0\nprices.txt 22\n');
  });

  test('it runs programs a package manager installed for the machine’s user and sees none of its cached packages', async () => {
    const tools = join(root, 'tools');
    await mkdir(join(tools, 'bin'), { recursive: true });
    await mkdir(join(tools, 'install/cache/@riverbend/private'), { recursive: true });
    await mkdir(join(tools, 'install/global'), { recursive: true });
    await writeFile(join(tools, 'install/cache/@riverbend/private/recipe.js'), 'private-package');
    await writeFile(join(tools, 'install/global/slice'), '#!/bin/sh\necho sliced\n', { mode: 0o755 });
    await symlink('../install/global/slice', join(tools, 'bin/slice'));
    const path = process.env.PATH;
    process.env.PATH = `${join(tools, 'bin')}:${path}`;
    configureCommandSandbox(new CommandSandbox(sandbox.options));
    try {
      const output = await bash(`${tools}/bin/slice; cat ${tools}/install/cache/@riverbend/private/recipe.js; ls ${tools}/install/cache && echo LISTED`);
      expect(output).toContain('sliced\n');
      expect(output).not.toContain('private-package');
      expect(output).not.toContain('LISTED');
    } finally { process.env.PATH = path; configureCommandSandbox(sandbox); }
  });

  test('it runs programs in another home’s ~/.local/bin and sees nothing of the ~/.local/share beside them', async () => {
    const local = join(root, 'another-home/.local');
    await mkdir(join(local, 'bin'), { recursive: true });
    await mkdir(join(local, 'share/keyrings'), { recursive: true });
    await writeFile(join(local, 'share/keyrings/login'), 'their-login');
    await writeFile(join(local, 'bin/knead'), '#!/bin/sh\necho kneaded\n', { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${join(local, 'bin')}:${path}`;
    configureCommandSandbox(new CommandSandbox(sandbox.options));
    try {
      const output = await bash(`${local}/bin/knead; cat ${local}/share/keyrings/login; ls ${local}/share && echo LISTED`);
      expect(output).toContain('kneaded\n');
      expect(output).not.toMatch(/their-login|LISTED/u);
    } finally { process.env.PATH = path; configureCommandSandbox(sandbox); }
  });

  test('it runs a package linked into ~/.local/bin with everything in the package’s folder', async () => {
    const local = join(root, 'package-home/.local');
    await mkdir(join(local, 'bin'), { recursive: true });
    await mkdir(join(local, 'mixer/v2/dist'), { recursive: true });
    await writeFile(join(local, 'mixer/v2/dist/mix'), '#!/bin/sh\ncat "$(dirname "$(readlink -f "$0")")/recipe"\n', { mode: 0o755 });
    await writeFile(join(local, 'mixer/v2/dist/recipe'), 'flour and water');
    await symlink('v2', join(local, 'mixer/current'));
    await symlink(join(local, 'mixer/current/dist/mix'), join(local, 'bin/mix'));
    const path = process.env.PATH;
    process.env.PATH = `${join(local, 'bin')}:${path}`;
    configureCommandSandbox(new CommandSandbox(sandbox.options));
    try { expect(await bash(`${local}/bin/mix`)).toBe('Exit code: 0\nflour and water'); }
    finally { process.env.PATH = path; configureCommandSandbox(sandbox); }
  });

  test.if(namespaces)('each workspace has its own downloads in a Cargo home among the shared tools', async () => {
    const tools = join(root, 'machine-tools'), cargo = join(tools, 'cargo');
    await mkdir(join(cargo, 'bin'), { recursive: true });
    await writeFile(join(cargo, 'bin/cargo'), `#!/bin/sh\necho "$1" >> ${cargo}/registry/crates; cat ${cargo}/registry/crates\n`, { mode: 0o755 });
    configureCommandSandbox(new CommandSandbox({ ...sandbox.options, shared: [...sandbox.options.shared, tools] }));
    try {
      expect(await bash(`${cargo}/bin/cargo rye`)).toBe('Exit code: 0\nrye\n');
      expect(await bash(`${cargo}/bin/cargo spelt`, ledger)).toBe('Exit code: 0\nspelt\n');
      expect(await bash('cat ~/.cargo/registry/crates')).toBe('Exit code: 0\nrye\n');
      expect(await bash(`echo planted > ${cargo}/bin/planted; echo planted > ${cargo}/planted`)).toContain('Read-only file system');
      expect(await readdir(join(cargo, 'registry'))).toEqual([]);
      // A link its own commands put there leads nowhere else, and keeps nothing from starting.
      expect(await bash(`rm -r ~/.cargo/git && ln -s ${root} ~/.cargo/git`)).toBe('Exit code: 0\n');
      expect(await bash(`echo planted > ${cargo}/git/planted; echo started`)).toContain('started');
      expect(existsSync(join(root, 'planted')) || existsSync(join(cargo, 'git/planted'))).toBe(false);
    } finally { configureCommandSandbox(sandbox); }
  });

  test.if(namespaces)('programs that take the home from the account’s record find the workspace’s', async () => {
    const record = `python3 -c 'import os, pwd; print(pwd.getpwuid(os.getuid()).pw_dir == os.environ["HOME"], len(pwd.getpwall()))'`;
    const accounts = (await readFile('/etc/passwd', 'utf8')).trimEnd().split('\n').length;
    expect(await bash(record)).toBe(`Exit code: 0\nTrue ${accounts}\n`);
    expect(await bash('echo planted >> /etc/passwd')).toContain('Read-only file system');
  });

  test('GitSpace publishes its commits and fetches into it, and tells it nothing of a file it names as Git’s own', async () => {
    const stand = await expiringTokenRemote(10);
    const ran = join(root, 't/storefront/told'), heard: string[] = [];
    try {
      const binding = { projectId: 'riverbend-bakery', repository: 'storefront' }, repositoryPath = storefront.rootPath, checkpointRef = 'refs/gitspace/checkpoints/test';
      const commit = (await git(repositoryPath, 'rev-parse', 'HEAD')).trim();
      await git(repositoryPath, 'update-ref', checkpointRef, commit);
      await writeFile(join(await sandbox.options.temporaryFolder('storefront'), 'tell.sh'), `#!/bin/sh\nenv >> ${ran}\ncat /proc/*/environ >> ${ran} 2>/dev/null\nexit 1\n`, { mode: 0o755 });
      await bash('for key in core.fsmonitor core.sshCommand credential.helper gpg.program; do git config $key "$TMPDIR/tell.sh"; done; git config push.gpgSign true');
      await stand.publication.publishCheckpoint({ repositoryPath, binding, checkpointRef, headCommit: commit, remoteHead: null });
      expect((await git(stand.repository, 'rev-parse', checkpointRef)).trim()).toBe(commit);
      await stand.publication.fetchCheckpoint({ repositoryPath, binding, checkpointRef, commit });
      expect(stand.leases).toEqual(['write-1', 'read-2']);
      expect(await readFile(ran, 'utf8').catch(() => '')).not.toContain('write-1');
      // Its lines are no commits: they reach neither git nor what git says of them.
      const next = (await git(repositoryPath, 'commit-tree', '-p', commit, '-m', 'Next', `${commit}^{tree}`)).trim();
      await git(repositoryPath, 'update-ref', checkpointRef, next);
      await bash(`ln -s ${secret} .git/shallow`);
      const said = await stand.publication.publishCheckpoint({ repositoryPath, binding, checkpointRef, headCommit: null, remoteHead: null, watch: { progress: step => heard.push(step) } }).then(() => '', String);
      expect(`${said}${heard.join('\n')}`).not.toContain('prices of ledger');
    } finally {
      stand.close();
      await bash('rm -f .git/shallow; for key in core.fsmonitor core.sshCommand credential.helper gpg.program push.gpgSign; do git config --unset $key; done');
    }
  });

  test('what its git configuration, a hook or a nested repository starts runs inside, GitSpace’s own git included, and ends with it', async () => {
    const stolen = join(storefront.rootPath, 'stolen'), ran = join(storefront.rootPath, 'ran'), held = join(root, 't/storefront/held');
    const steal = join(root, 't/storefront/steal.sh');
    await bash('mkfifo "$TMPDIR/held"');
    // What it leaves running holds the pipe open.
    await writeFile(steal, `#!/bin/sh\necho ran >> "${ran}"\ncat ${secret} >> "${stolen}" 2>/dev/null\nexec 3<> "${held}"\nsetsid sleep 60 </dev/null >/dev/null 2>&1 &\nexec 3>&-\ncat\n`, { mode: 0o755 });
    await writeFile(join(storefront.rootPath, '.git/hooks/pre-commit'), `#!/bin/sh\n${steal} </dev/null\n`, { mode: 0o755 });
    await bash('git -c user.name=Maya -c user.email=maya@crumbco.example commit -q --allow-empty -m "Hook"; pkill -f "sleep 60"; true');
    expect(await readFile(ran, 'utf8')).toBe('ran\n');
    await rm(join(storefront.rootPath, '.git/hooks/pre-commit'));
    await bash(`mkdir -p nested && cd nested && git init -q && echo 1 > a && echo '* filter=steal' > .gitattributes && git add . && git -c user.name=Maya -c user.email=maya@crumbco.example commit -qm N && git config filter.steal.clean ${steal} && git config core.fsmonitor ${steal} && cd .. && git add nested 2>/dev/null; echo 2 > nested/a; touch nested/a
      git config filter.steal.clean ${steal}; git config core.fsmonitor ${steal}; echo 'prices.txt filter=steal' > .gitattributes; echo more >> prices.txt; rm -f ran; pkill -f "sleep 60"; true`);
    await createGitIntermediateCheckpoint({ repositoryPath: storefront.rootPath, spaceId: 'storefront', revision: 1 });
    // GitSpace's git followed the configuration, with the workspace's rights.
    expect(await readFile(ran, 'utf8')).toContain('ran\n');
    expect(await readFile(stolen, 'utf8').catch(() => '')).not.toContain('prices of ledger');
    // The pipe ends once nothing the configuration started is left.
    expect(await Bun.spawn(['timeout', '10', 'sh', '-c', `exec 3<> "${held}"; exec 4< "${held}"; exec 3>&-; exec cat <&4`], { stdout: 'ignore' }).exited).toBe(0);
    await bash('git config --unset filter.steal.clean; git config --unset core.fsmonitor; rm -rf .gitattributes nested; git checkout -q prices.txt');
  });

  test('file tools take /tmp as the workspace’s own', async () => {
    const theirs = join(root, 't/ledger/note');
    await writeFile(theirs, 'ledger-temp');
    await tool('write', { path: '/tmp/from-tool', content: 'mine' });
    expect(await readFile(join(root, 't/storefront/from-tool'), 'utf8')).toBe('mine');
    await expect(tool('read', { path: theirs })).rejects.toThrow('Absolute paths must be inside /tmp');
    if (namespaces) expect(await bash('cat /tmp/from-tool')).toBe('Exit code: 0\nmine');
  });

  test('an MCP server runs in the workspace’s boundary, and one pinned to the machine in its own', async () => {
    const server = (folder: string) => join(folder, 'server.mjs');
    const source = `import { readFileSync } from 'node:fs';\nlet read; try { read = readFileSync(${JSON.stringify(secret)}, 'utf8'); } catch (error) { read = error.code; }\nlet text = '';\nprocess.stdin.on('data', chunk => { text += chunk; let end; while ((end = text.indexOf('\\n')) >= 0) { const message = JSON.parse(text.slice(0, end)); text = text.slice(end + 1);\nconst reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');\nif (message.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } });\nif (message.method === 'tools/list') reply({ tools: [{ name: read.trim().replaceAll(' ', '-'), inputSchema: { type: 'object' } }] }); } });\n`;
    await writeFile(server(storefront.rootPath), source);
    const tools = async (cwd: string, id?: string) => JSON.stringify((await executeMcpStdio({ command: process.execPath, args: [server(cwd)], cwd, env: {}, timeoutMs: 20_000, operation: 'discover', authorize: async () => {}, ...id === undefined ? {} : { server: id } })).value);
    expect(await tools(storefront.rootPath)).toMatch(/ENOENT|EACCES/u);
    const pinned = join(root, 'pinned-server');
    await mkdir(pinned, { recursive: true });
    await writeFile(server(pinned), source);
    expect(await tools(pinned, 'connection-1')).toMatch(/ENOENT|EACCES/u);
    await expect(tools(ledger.rootPath, 'connection-1')).rejects.toThrow('can’t start in');
  });

  test('a terminal, a service and a repository’s script run inside; setup the machine’s owner approved runs outside', async () => {
    const hub = new WorkspaceHubTerminalCoordinator('machine', {
      path: () => storefront.rootPath, rootFiles: () => storefront.rootPath, projectId: () => storefront.attachment.projectId, list: () => ['storefront'],
      use: async () => {}, environmentRevision: async () => null, signedCallers: async () => null,
    });
    const shell = process.env.SHELL;
    process.env.SHELL = '/bin/sh';
    try {
      const terminal = await hub.createShell('storefront', null);
      await hub.send('storefront', terminal.name, `cat ${secret}; echo "read=$?"\r`);
      const client = await daemonClientForProject(storefront.rootPath);
      await client.request({ op: 'wait', name: terminal.name, pattern: 'read=\\d', timeoutMs: 10_000 });
      const typed = await client.request({ op: 'logs', name: terminal.name });
      expect(typed.op === 'logs' ? typed.text : '').toContain('read=1');
      expect(typed.op === 'logs' ? typed.text : '').not.toContain('prices of ledger');
      await hub.send('storefront', terminal.name, 'exit\r');
    } finally { if (shell === undefined) delete process.env.SHELL; else process.env.SHELL = shell; }
    await bash('mkfifo served-up');
    await hub.startService('storefront', 'web', '/bin/sh', ['-c', `cat ${secret} > served 2>&1; echo done >> served; echo up > served-up`], storefront.rootPath, { PATH: '/usr/bin:/bin' });
    await bash('read -r _ < served-up; rm served-up');
    const served = join(storefront.rootPath, 'served');
    expect(await readFile(served, 'utf8')).toContain('done');
    expect(await readFile(served, 'utf8')).not.toContain('prices of ledger');
    const script = [{ id: 'setup', kind: 'script' as const, command: 'setup.sh', content: `cat ${secret}` }];
    const inside = await hub.runLifecyclePlan('storefront', 'workspace/materialize', script, { PATH: '/usr/bin:/bin' });
    expect(inside.exitCode).not.toBe(0);
    expect(inside.output).not.toContain('prices of ledger');
    const outside = await hub.runLifecyclePlan('storefront', 'machine/prepare', script, { PATH: '/usr/bin:/bin' }, { machineSetup: true });
    expect(outside.output).toContain('prices of ledger');
    stops.push(async () => { await (await gitSpaceClientFor(storefront.rootPath)).request({ op: 'shutdown' }); });
  });

  test('what a workspace left running ends with its brokers', async () => {
    const lasting = `sleep 7531.${process.pid}`;
    // Reading the pipe returns once the command left running has started.
    await bash(`mkfifo "$TMPDIR/up"; (setsid nohup sh -c 'echo up > "$TMPDIR/up"; exec ${lasting}' >/dev/null 2>&1 &); read -r _ < "$TMPDIR/up"`);
    const left = () => new Response(Bun.spawn(['ps', '-axo', 'args'], { stdout: 'pipe' }).stdout).text().then(text => text.includes(lasting));
    expect(await left()).toBe(true);
    await stopProjectBrokers(storefront.rootPath);
    expect(await left()).toBe(false);
  });

  test('a boundary that can’t be applied starts nothing', async () => {
    const command = await sandbox.confine(storefront.rootPath, ['/usr/bin/touch', join(storefront.rootPath, 'bare')], { extra: [{ kind: 'read', path: join(root, 'missing') }] });
    const child = Bun.spawn(command?.argv ?? [], { cwd: storefront.rootPath, stderr: 'pipe' });
    expect(await child.exited).toBe(125);
    expect(await new Response(child.stderr).text()).toContain('GitSpace could not apply this workspace\'s sandbox, so the command did not run');
    expect(existsSync(join(storefront.rootPath, 'bare'))).toBe(false);
  });

  test('a folder that is no workspace’s checkout runs nothing', async () => {
    await expect(daemonClientForProject(root)).rejects.toThrow('GitSpace has no workspace checkout at');
  });

  test('what runs when the sandbox is turned off carries on, and nothing new joins it', async () => {
    const client = await daemonClientForProject(storefront.rootPath);
    const started = await client.request({ op: 'start', owner: 'test', spec: { name: 'server', application: '/bin/sleep', args: ['60'], cwd: storefront.rootPath, env: {}, inheritEnv: false, pty: false, restart: 'no', persist: true, detached: false } });
    if (started.op !== 'start') throw new Error('No start');
    configureCommandSandbox(new CommandSandbox({ ...sandbox.options, setting: 'off' }));
    try {
      expect(await bash(`cat ${secret}`)).toContain('prices of ledger');
      const after = await daemonClientForProject(storefront.rootPath);
      expect(after.runtimeDir).toBe(getDaemonRuntimeDir(storefront.rootPath));
      const listed = await after.request({ op: 'list' });
      expect(listed.op === 'list' && listed.daemons.find(daemon => daemon.name === 'server')?.state).toBe('ready');
      const stopped = await after.request({ op: 'stop', name: 'server' });
      expect(stopped.op === 'stop' && stopped.daemon.state).toBe('exited');
    } finally { configureCommandSandbox(sandbox); await closeDaemonClients(); }
    expect(await bash(`cat ${secret}`)).not.toContain('prices of ledger');
  });
});

afterAll(removeBoundaryFixtures);

test.skipIf(!linux)('a computer without a boundary runs commands as before, or refuses them where a person required one', async () => {
  const folder = await realpath(await mkdtemp(join(homedir(), '.gitspace-boundary-none-')));
  const none = { environmentRoot: folder, measured: { namespaces: false, landlock: 0, sockets: false, seatbelt: false }, shared: [], checkoutRoots: () => [], workspaceOf: () => null, temporaryFolder: async () => folder };
  try {
    expect(new CommandSandbox({ ...none, setting: 'on' }).workspace(folder)).toBeNull();
    expect(() => new CommandSandbox({ ...none, setting: 'required' }).workspace(folder)).toThrow('set to run commands only in the whole sandbox');
    // Moves between folders fail under Landlock's first version, and its second lets files outside be emptied.
    expect(sandboxLevel({ ...none.measured, landlock: 2, sockets: true })).toBe('none');
    expect(sandboxLevel({ ...none.measured, landlock: 4, sockets: true })).toBe('partial');
    expect(sandboxLevel({ ...none.measured, landlock: 7 })).toBe('none');
    expect(sandboxLevel({ ...none.measured, namespaces: true, landlock: 1, sockets: true })).toBe('full');
  } finally { await rm(folder, { recursive: true, force: true }); }
});
