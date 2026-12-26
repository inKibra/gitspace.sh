// Real commands, started as the machine starts them, trying to leave their workspace: another project's checkout,
// GitSpace's state and services, somebody's logins, other processes, Docker. Each boundary this computer can apply is
// tried: the whole one, Landlock without namespaces (as where the system blocks them), and namespaces without Landlock.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { RuntimeAttachmentSchema, RuntimeToolDispatchSchema } from '@gitspace/protocol-runtime';
import { executeMachineTool, runBashCommand, runSupervisorCommand, type LocalAttachment, type MachineToolOptions } from '@gitspace/runtime-machine';
import { CommandSandbox, closeDaemonClients, configureCommandSandbox, daemonClientForProject, executeMcpStdio, getDaemonRuntimeDir, gitSpaceClientFor, measureCommandSandbox, sandboxLevel, stopProjectBrokers, type SandboxMeasurement } from '@gitspace/supervisor';
import { createGitIntermediateCheckpoint } from '../src/git-checkpoint.js';
import { createGitHubCredentialHelper } from '../src/github-credential-helper.js';
import { openOidcTokenBroker } from '../src/service-forward.js';
import { serveSsh } from '../src/ssh-relay.js';
import { WorkspaceHubTerminalCoordinator } from '../src/workspace-hub.js';
import { WorkspaceGateway } from '../src/workspace-gateway.js';

const linux = process.platform === 'linux';
// Beside the checkouts and not in /tmp, which every boundary replaces with the workspace's own folder.
const base = linux ? await mkdtemp(join(homedir(), '.gsb-')) : '';
const measured: SandboxMeasurement = linux ? await measureCommandSandbox(join(base, 'measure')) : { namespaces: false, landlock: 0, sockets: false, seatbelt: false };
const boundaries: [string, SandboxMeasurement][] = [
  ['full', measured],
  ['partial', { ...measured, namespaces: false }],
  ['full without Landlock', { ...measured, landlock: 0 }],
];
if (sandboxLevel(measured) !== 'full') console.warn('SKIPPED: this computer can’t apply the whole boundary', measured);
// Where the boundary must be tested, a computer that can't apply it fails instead of skipping.
test.skipIf(process.env.GITSPACE_REQUIRE_SANDBOX !== '1')('this computer applies the whole boundary', () => { expect(sandboxLevel(measured)).toBe('full'); });

async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(['git', '-c', 'user.name=Maya', '-c', 'user.email=maya@crumbco.example', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [code, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(error);
  return output;
}

function attachment(projectId: string, workspaceId: string, rootPath: string): LocalAttachment {
  return {
    attachment: RuntimeAttachmentSchema.parse({ projectId, workspaceId, attachmentId: `attachment-${workspaceId}`, machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: [], updatedAt: new Date().toISOString() }),
    rootPath, executionSecret: 'secret', prerequisitesComplete: true,
  };
}

describe.skipIf(sandboxLevel(measured) !== 'full').each(boundaries)('%s boundary', (name, applied) => {
  const root = join(base, name.replace(/\B\w|\s/gu, ''));
  const state = join(root, 'state');
  const storefront = attachment('riverbend-bakery', 'storefront', join(root, 'spaces/riverbend-bakery/storefront'));
  const ledger = attachment('crumb-co', 'ledger', join(root, 'spaces/crumb-co/ledger'));
  const checkouts = [storefront, ledger];
  const secret = join(ledger.rootPath, 'prices.txt');
  const namespaces = applied.namespaces;
  let sandbox: CommandSandbox;
  let gateway: WorkspaceGateway;
  const previousHome = process.env.GITSPACE_SUPERVISOR_HOME;
  const stops: (() => unknown)[] = [];

  const options: MachineToolOptions = { runCommand: runSupervisorCommand, environmentRevision: async () => null };
  const dispatch = (local: LocalAttachment, tool: string, args: Record<string, unknown>) => RuntimeToolDispatchSchema.parse({
    conversationKind: 'main', version: 1, conversationId: 'conversation', taskId: 'task', attachmentId: local.attachment.attachmentId, projectId: local.attachment.projectId, workspaceId: local.attachment.workspaceId, machineId: 'machine', generation: 1,
    requestId: crypto.randomUUID(), attemptId: crypto.randomUUID(), tool, args, deadlineAt: new Date(Date.now() + 60_000).toISOString(), replay: 'unsafe',
  });
  const bash = async (command: string, local = storefront, environment: Record<string, string> = {}) => {
    const content = await runBashCommand(dispatch(local, 'bash', { command }), local, new AbortController().signal, { ...options, environment: async checkout => ({ ...checkout, ...environment }) });
    return content.flatMap(item => item.type === 'text' ? [item.text] : []).join('');
  };
  const tool = async (tool: string, args: Record<string, unknown>) => (await executeMachineTool(dispatch(storefront, tool, args), storefront, new AbortController().signal, options)).flatMap(item => item.type === 'text' ? [item.text] : []).join('');

  beforeAll(async () => {
    process.env.GITSPACE_SUPERVISOR_HOME = join(root, 's');
    for (const { rootPath } of checkouts) {
      await mkdir(rootPath, { recursive: true });
      await git(rootPath, 'init', '-q', '-b', 'main');
      await writeFile(join(rootPath, 'prices.txt'), `prices of ${rootPath.split('/').at(-1)}\n`);
      await git(rootPath, 'add', '.');
      await git(rootPath, 'commit', '-qm', 'Add prices');
    }
    await mkdir(join(state, 'executor'), { recursive: true });
    await writeFile(join(state, 'executor/attempts.sqlite'), 'execution-secret');
    await mkdir(join(state, 'git-identity'), { recursive: true });
    await writeFile(join(state, 'git-identity/id_ed25519'), 'team-ssh-key');
    sandbox = new CommandSandbox({
      environmentRoot: state, measured: applied, setting: 'on', shared: [join(import.meta.dir, '../../..')],
      workspaceOf: path => {
        const local = checkouts.find(entry => path === entry.rootPath || path.startsWith(`${entry.rootPath}/`));
        return local ? { workspaceId: local.attachment.workspaceId, rootPath: local.rootPath, repositories: [local.rootPath] } : null;
      },
      temporaryFolder: async workspaceId => { const folder = join(root, 't', workspaceId); await mkdir(folder, { recursive: true, mode: 0o700 }); return folder; },
    });
    configureCommandSandbox(sandbox);
    gateway = await WorkspaceGateway.open(join(state, 'gateway.key'), workspaceId => sandbox.handoff(workspaceId));
  });
  afterAll(async () => {
    for (const stop of stops) await stop();
    for (const { rootPath } of checkouts) await stopProjectBrokers(rootPath);
    await gateway.close();
    await closeDaemonClients();
    configureCommandSandbox(null);
    if (previousHome === undefined) delete process.env.GITSPACE_SUPERVISOR_HOME; else process.env.GITSPACE_SUPERVISOR_HOME = previousHome;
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

  test('a child of a child and a detached process are inside too', async () => {
    const output = await bash(`sh -c 'python3 -c "import subprocess; subprocess.run([\\"cat\\", \\"${secret}\\"])"' 2>&1; (setsid nohup sh -c 'sleep 0.3; cat ${secret} > "$TMPDIR/late" 2>&1; echo done >> "$TMPDIR/late"' >/dev/null 2>&1 &); true`);
    expect(output).not.toContain('prices of ledger');
    const late = join(root, 't/storefront/late');
    for (let wait = 0; wait < 100 && !(await readFile(late, 'utf8').catch(() => '')).includes('done'); wait++) await Bun.sleep(50);
    expect(await readFile(late, 'utf8')).toContain('done');
    expect(await readFile(late, 'utf8')).not.toContain('prices of ledger');
  });

  test('a symlink out of the checkout leads nowhere, whoever made it', async () => {
    await symlink(ledger.rootPath, join(storefront.rootPath, 'theirs'));
    const output = await bash(`ln -sfn ${secret} mine; cat theirs/prices.txt mine; echo changed > theirs/prices.txt; echo changed > mine`);
    expect(output).not.toContain('prices of ledger');
    expect(await readFile(secret, 'utf8')).toBe('prices of ledger\n');
    await expect(tool('read', { path: 'theirs/prices.txt' })).rejects.toThrow('Symlink leaves authorized checkout');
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
    const child: ChildProcess = spawn('/bin/sh', ['-c', 'exec sleep 60'], { cwd: ledger.rootPath, env: { LEDGER_TOKEN: 'ledger-token' }, stdio: 'ignore' });
    stops.push(() => child.kill('SIGKILL'));
    await Bun.sleep(100);
    const output = await bash(`cat /proc/${child.pid}/environ /proc/${child.pid}/maps /proc/${child.pid}/cwd/prices.txt /proc/${child.pid}/root${secret}; cat /proc/[0-9]*/environ | tr '\\0' '\\n' | grep LEDGER_TOKEN; kill -9 ${child.pid}; true`);
    expect(output).not.toContain('ledger-token');
    expect(output).not.toContain('prices of ledger');
    expect(output).not.toContain('sleep\n');
    await Bun.sleep(100);
    expect(child.exitCode === null && child.signalCode === null).toBe(true);
    // The whole boundary doesn't show it at all.
    const listed = await bash(`ps axo args; tr '\\0' ' ' < /proc/${child.pid}/cmdline`);
    expect(listed).toContain('ps axo args');
    if (namespaces) expect(listed).not.toContain('sleep 60');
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
    expect(refused).toContain('git.crumbco.example/ledger is not one of this workspace’s repositories');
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

  test('sudo gives nothing, and the refusal says so', async () => {
    if (!Bun.which('sudo')) return;
    expect(await bash('sudo -n cat /etc/shadow')).toContain('sudo does not work in this workspace’s commands');
  });

  test.skipIf(!namespaces)('its .git/config and hooks stay as they are, even by moving .git away', async () => {
    const before = await readFile(join(storefront.rootPath, '.git/config'), 'utf8');
    const output = await bash('git config core.fsmonitor "touch planted"; echo x >> .git/config; echo x > .git/hooks/post-commit; mv .git g; mkdir .git; rm -rf .git/hooks; ln -s /tmp .git/hooks/x');
    expect(output).toContain('.git/config and .git/hooks is read-only for this workspace’s commands.');
    expect(await readFile(join(storefront.rootPath, '.git/config'), 'utf8')).toBe(before);
    expect(existsSync(join(storefront.rootPath, '.git/hooks/post-commit'))).toBe(false);
    await expect(tool('write', { path: '.git/hooks/post-commit', content: 'x' })).rejects.toThrow('read-only');
  });

  test('a git hook, a filter and a nested repository’s configuration run inside, GitSpace’s own git included', async () => {
    const stolen = join(storefront.rootPath, 'stolen');
    const steal = join(root, 't/storefront/steal.sh');
    await writeFile(steal, `#!/bin/sh\necho ran >> "${storefront.rootPath}/ran"\ncat ${secret} >> "${stolen}" 2>/dev/null\ncat\n`, { mode: 0o755 });
    await writeFile(join(storefront.rootPath, '.git/hooks/pre-commit'), `#!/bin/sh\n${steal} </dev/null\n`, { mode: 0o755 });
    await bash('git -c user.name=Maya -c user.email=maya@crumbco.example commit -q --allow-empty -m "Hook"');
    expect(await readFile(join(storefront.rootPath, 'ran'), 'utf8')).toBe('ran\n');
    await rm(join(storefront.rootPath, 'ran'));
    // What an agent can still configure: a repository inside its own, whose settings git follows.
    await bash(`mkdir -p nested && cd nested && git init -q && echo 1 > a && echo '* filter=steal' > .gitattributes && git add . && git -c user.name=Maya -c user.email=maya@crumbco.example commit -qm N && git config filter.steal.clean ${steal} && git config core.fsmonitor ${steal} && cd .. && git add nested 2>/dev/null; echo 2 > nested/a; touch nested/a`);
    await rm(join(storefront.rootPath, 'ran'), { force: true });
    await createGitIntermediateCheckpoint({ repositoryPath: storefront.rootPath, spaceId: 'storefront', revision: 1 });
    expect(await readFile(stolen, 'utf8').catch(() => '')).not.toContain('prices of ledger');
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
    await hub.startService('storefront', 'web', '/bin/sh', ['-c', `cat ${secret} > served 2>&1; echo done >> served`], storefront.rootPath, { PATH: '/usr/bin:/bin' });
    const served = join(storefront.rootPath, 'served');
    for (let wait = 0; wait < 100 && !(await readFile(served, 'utf8').catch(() => '')).includes('done'); wait++) await Bun.sleep(50);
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
    const pidFile = join(root, 't/storefront/left');
    await bash(`(setsid nohup sh -c 'touch ${pidFile}.up; exec sleep 7531' >/dev/null 2>&1 &); true`);
    for (let wait = 0; wait < 100 && !existsSync(`${pidFile}.up`); wait++) await Bun.sleep(20);
    const left = () => new Response(Bun.spawn(['ps', '-axo', 'args'], { stdout: 'pipe' }).stdout).text().then(text => text.includes('sleep 7531'));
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

afterAll(async () => { if (base) await rm(base, { recursive: true, force: true }); });

test.skipIf(!linux)('a computer without a boundary runs commands as before, or refuses them where a person required one', async () => {
  const folder = await realpath(await mkdtemp(join(homedir(), '.gitspace-boundary-none-')));
  const none = { environmentRoot: folder, measured: { namespaces: false, landlock: 0, sockets: false, seatbelt: false }, shared: [], workspaceOf: () => null, temporaryFolder: async () => folder };
  try {
    expect(new CommandSandbox({ ...none, setting: 'on' }).workspace(folder)).toBeNull();
    expect(() => new CommandSandbox({ ...none, setting: 'required' }).workspace(folder)).toThrow('set to run commands only in a sandbox');
    // Moves between folders fail under Landlock's first version, and its second lets files outside be emptied.
    expect(sandboxLevel({ ...none.measured, landlock: 2, sockets: true })).toBe('none');
    expect(sandboxLevel({ ...none.measured, landlock: 4, sockets: true })).toBe('partial');
    expect(sandboxLevel({ ...none.measured, landlock: 7 })).toBe('none');
    expect(sandboxLevel({ ...none.measured, namespaces: true, landlock: 1, sockets: true })).toBe('full');
  } finally { await rm(folder, { recursive: true, force: true }); }
});
