// A tool in a workspace opens a sign-in page: GitSpace's helper takes the link instead of a browser, the account is told
// whose command it is, and the address that comes back reaches that tool alone. The tool here is a small one of our own.
import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { z } from 'zod';
import { MachineSignInInputSchema, RuntimeAttachmentSchema, RuntimeToolDispatchSchema, signInLink, type MachineSignIn, type MachineSignInInput, type MachineSignInReply } from '@gitspace/protocol-runtime';
import type { ControlOperation } from '@gitspace/protocol/credential-vault';
import { configureLinkHelpers } from '@gitspace/runtime-machine';
import { daemonClientForProject, SIGN_IN_SOCKET_ENV, SupervisorRequestError } from '@gitspace/supervisor';
import { machineOperationalTools } from '../src/runtime-operations.js';
import { programName, SignIns, type OpenSignIns } from '../src/sign-in.js';
import { CommitHooks } from '../src/commit-attribution.js';
import { WorkspaceHubTerminalCoordinator } from '../src/workspace-hub.js';

/** Opens its page with `$OPENER`, waits for the answer as OAuth tools do, and prints what it got. */
const TOOL = `const { createServer } = require('node:http');
const { spawn } = require('node:child_process');
const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  let form = '';
  for await (const part of request) form += part;
  response.writeHead(200, { 'content-type': 'text/html' }).end('<script>alert(1)</script>');
  console.log('Signed in with ' + (process.env.POSTED ? new URLSearchParams(form) : url.searchParams).get('code') + ' to ' + url.pathname);
  server.close();
});
server.listen(0, '127.0.0.1', () => {
  const page = new URL('https://login.example/authorize');
  page.searchParams.set('redirect_uri', 'http://127.0.0.1:' + server.address().port + '/oauth/callback');
  page.searchParams.set('state', 'state-1');
  if (process.env.POSTED) page.searchParams.set('response_mode', 'form_post');
  const [command, ...args] = process.env.OPENER.split(' ');
  spawn(command === 'BROWSER' ? process.env.BROWSER : command, [...args, page.href], { stdio: 'inherit' }).on('exit', code => { if (code !== 0) { console.log('No browser: open ' + page.href); server.close(); } });
});
`;
const CODE = 'code-worth-a-login/1';
const unexpected = (): never => { throw new Error('Unexpected dependency access'); };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  configureLinkHelpers(null);
  delete process.env[SIGN_IN_SOCKET_ENV];
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A machine whose account answers `runtime.signIn` with `account`; `bash(command)` runs one as an agent's call does. `home`: a folder
 * all of it lies in besides. */
async function machine(account: (input: MachineSignInInput, signIns: SignIns) => Promise<MachineSignInReply>, home = '') {
  const top = await mkdtemp(join(tmpdir(), 'gitspace-sign-in-test-')), root = join(top, home);
  const repo = join(root, 'repo'), folder = join(root, 'browser');
  await mkdir(join(repo, 'node_modules', '.bin'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: { PATH: process.env.PATH, HOME: root } });
  await writeFile(join(repo, 'node_modules', '.bin', 'storefront-cli'), TOOL);
  const attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', attachmentId: 'cache', machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: [], updatedAt: new Date().toISOString() });
  const local = { attachment, rootPath: repo, executionSecret: 'secret', prerequisitesComplete: true };
  const told: MachineSignInInput[] = [];
  const open = (): Promise<OpenSignIns> => SignIns.open({
    folder, keyFile: join(root, 'sign-in.key'), checkouts: () => [local], brokerOf: daemonClientForProject,
    cloud: { async call<S extends z.ZodType>(operation: ControlOperation, payload: Record<string, unknown>, schema: S): Promise<z.output<S>> {
      expect(operation).toBe('runtime.signIn');
      const input = MachineSignInInputSchema.parse(payload);
      told.push(input);
      return schema.parse(await account(input, signIns));
    } },
  });
  let signIns: OpenSignIns = await open();
  configureLinkHelpers(folder);
  process.env[SIGN_IN_SOCKET_ENV] = signIns.socket;
  const hooks = await CommitHooks.install(join(root, 'commit-hooks'));
  const operations = machineOperationalTools({
    get environments() { return unexpected(); }, get services() { return unexpected(); }, get reportProcessExit() { return unexpected(); }, get authority() { return unexpected(); }, environmentRevision: async () => null, get mcp() { return unexpected(); },
    get gitRemote() { return unexpected(); }, get originEnvironment() { return unexpected(); }, get github() { return unexpected(); }, get shells() { return unexpected(); }, get scriptSecrets() { return unexpected(); }, get scriptUnlock() { return unexpected(); }, get scriptPrompts() { return unexpected(); }, commitHooks: hooks, signIns,
  });
  cleanups.push(async () => {
    await (await daemonClientForProject(repo)).request({ op: 'shutdown' }).catch(() => undefined);
    await signIns.close();
    execFileSync('chmod', ['-R', 'u+w', top]);
    await rm(top, { recursive: true, force: true });
  });
  const bash = async (command: string, attemptId: string = crypto.randomUUID()): Promise<string> => {
    const dispatch = RuntimeToolDispatchSchema.parse({
      version: 1, projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'cache', generation: 1, conversationId: 'conversation', conversationKind: 'main',
      taskId: 't', requestId: attemptId, attemptId, tool: 'bash', args: { command }, deadlineAt: new Date(Date.now() + 30_000).toISOString(), replay: 'unsafe',
    });
    const content = await operations.bash?.(dispatch, local, new AbortController().signal) ?? [];
    return content.map(item => item.type === 'text' ? item.text : '').join('');
  };
  const restart = async () => { await signIns.close(); signIns = await open(); };
  return { root, repo, folder, told, bash, restart, signIns: () => signIns };
}
/** What the account asks this machine about `input`'s page. */
async function ask(signIns: SignIns, input: Extract<MachineSignInInput, { event: 'ask' }>, answered: boolean): Promise<unknown> {
  const way = signInLink(input.url)?.way;
  if (way === undefined || way.kind === 'none') throw new Error('The link names no way back');
  const answer = `code=${encodeURIComponent(CODE)}&state=state-1`;
  const body: MachineSignIn = { projectId: 'project', workspaceId: 'workspace', principalId: 'maya', address: way.address, ...!answered ? { path: null, form: null } : way.kind === 'form' ? { path: way.address.path, form: answer } : { path: `${way.address.path}?${answer}`, form: null } };
  return (await signIns.serve(new Request('http://machine/runtime/sign-in', { method: 'POST', body: JSON.stringify(body) }))).json();
}
const run = (opener: string) => `OPENER='${opener}' '${process.execPath}' node_modules/.bin/storefront-cli login`;

for (const opener of ['BROWSER', 'xdg-open', 'open', 'wslview', 'sensible-browser', 'python3 -m webbrowser']) {
  test(`a tool that opens its page with ${opener} gets its answer; the agent reads how it went, and never the code`, async () => {
    const answers: unknown[] = [];
    const finished = Promise.withResolvers<void>();
    const m = await machine(async (input, signIns) => {
      if (input.event === 'ended') { await finished.promise; return { ended: ['Sign-in at login.example: Maya sent the answer'] }; }
      // Its person opens the card's page, then comes back with the address.
      void (async () => { answers.push(await ask(signIns, input, false), await ask(signIns, input, true)); finished.resolve(); })();
      return { asked: true };
    });
    const output = await m.bash(run(opener), 'attempt-1');
    expect(output).toContain('Exit code: 0');
    expect(output).toContain('Signed in with [redacted] to /oauth/callback');
    expect(output).toEndWith('\n[Sign-in at login.example: Maya sent the answer]');
    expect(output).not.toContain(CODE);
    expect(answers).toEqual([{ outcome: 'waiting' }, { outcome: 'taken', ok: true }]);
    const lease = { projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'cache', generation: 1 }, source = { kind: 'command', attemptId: 'attempt-1' };
    const told: unknown[] = m.told;
    expect(told).toEqual([
      { ...lease, event: 'ask', source, url: expect.stringMatching(/^https:\/\/login\.example\/authorize\?redirect_uri=/u), program: opener.startsWith('python3') ? 'webbrowser' : 'storefront-cli' },
      { ...lease, event: 'ended', source },
    ]);
  }, 30_000);
}

test('a tool whose page posts its answer gets the form, and its code isn’t printed either', async () => {
  const finished = Promise.withResolvers<void>();
  const m = await machine(async (input, signIns) => {
    if (input.event === 'ended') { await finished.promise; return { ended: [] }; }
    void ask(signIns, input, true).then(() => finished.resolve());
    return { asked: true };
  });
  const output = await m.bash(`POSTED=1 ${run('BROWSER')}`);
  expect(output).toContain('Signed in with [redacted] to /oauth/callback');
  expect(output).not.toContain(CODE);
}, 30_000);

test('a tool that only prints its link gets a card and its answer too, named by the program that waits', async () => {
  const finished = Promise.withResolvers<void>();
  const m = await machine(async (input, signIns) => {
    if (input.event === 'ended') { await finished.promise; return { ended: [] }; }
    void ask(signIns, input, true).then(() => finished.resolve());
    return { asked: true };
  });
  const output = await m.bash(run('echo Open'));
  expect(output).toContain('Signed in with [redacted] to /oauth/callback');
  expect(m.told.map(told => told.event === 'ask' ? told.program : told.event)).toEqual(['storefront-cli', 'ended']);
}, 30_000);

test.each(['xdg-open', 'echo Open'])('in a home folder too long for a socket’s address, a tool that runs `%s` with its page gets its answer too', async opener => {
  const finished = Promise.withResolvers<void>();
  const m = await machine(async (input, signIns) => {
    if (input.event === 'ended') { await finished.promise; return { ended: [] }; }
    void ask(signIns, input, true).then(() => finished.resolve());
    return { asked: true };
  }, 'maria-magdalena.von-hohenstaufen-weiler/.config/gitspace/machine-of-the-riverbend-bakery');
  expect(m.signIns().socket.length).toBeGreaterThan(107);
  expect(await m.bash(run(opener))).toContain('Signed in with [redacted] to /oauth/callback');
}, 30_000);

test('an approved script’s prompt-link has one card for a page: the sign-in’s when its answer comes back, else its own', async () => {
  const m = await machine(async input => input.event === 'ended' ? { ended: [] } : { asked: true }), signIns = m.signIns();
  const local = { attachment: RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', attachmentId: 'cache', machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: [], updatedAt: new Date().toISOString() }), rootPath: m.repo, executionSecret: 'secret', prerequisitesComplete: true };
  const back = 'https://login.example/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A8976%2Fcallback', device = 'https://login.example/device';
  expect([await signIns.promptLink(local, 'attempt-1', back), await signIns.promptLink(local, 'attempt-1', device)]).toEqual([true, false]);
  signIns.linkPrompts.add('attempt-1');
  expect(await m.bash(`"$BROWSER" '${device}' 2>&1`, 'attempt-1')).toBe('Exit code: 1\nGitSpace: the script that runs it asks for such a page itself\n');
  expect(m.told.map(told => told.event === 'ask' ? told.url : told.event)).toEqual([back, 'ended']);
}, 30_000);

test('a refused page leaves the tool to print its link, and a command that asked nobody says nothing more', async () => {
  const m = await machine(async () => ({ refused: 'nobody started this, so there is nobody to ask' }));
  const output = await m.bash(run('BROWSER'));
  expect(output).toContain('GitSpace: nobody started this, so there is nobody to ask');
  expect(output).toContain('No browser: open https://login.example/authorize');
  expect(m.told.map(({ event }) => event)).toEqual(['ask']);
}, 30_000);

test('without its own pass a program asks nobody', async () => {
  const m = await machine(async () => ({ asked: true }));
  const pass = m.signIns().pass('workspace', { kind: 'command', attemptId: 'attempt-1' }).GITSPACE_SIGN_IN ?? '';
  const [body = '', signature = ''] = pass.split('.');
  const other = Buffer.from(Buffer.from(body, 'base64url').toString().replace('attempt-1', 'attempt-2')).toString('base64url');
  for (const forged of ['', 'none', `${other}.${signature}`, `${body}.`, body]) {
    expect(await m.bash(`GITSPACE_SIGN_IN='${forged}' xdg-open https://login.example/ 2>&1`)).toBe('Exit code: 1\nGitSpace: nobody to ask here, so no page was opened\n');
  }
  expect(m.told).toEqual([]);
  // A terminal keeps its pass when GitSpace restarts, and nobody else reads the key.
  await m.restart();
  expect(await m.bash(`GITSPACE_SIGN_IN='${pass}' xdg-open https://login.example/ 2>&1`)).toBe('Exit code: 0\n');
  expect((await stat(join(m.root, 'sign-in.key'))).mode & 0o777).toBe(0o600);
}, 30_000);

test('anything but an https page goes to the system’s own program, as if GitSpace’s were not there', async () => {
  const m = await machine(unexpected), system = join(m.root, 'system');
  await mkdir(system);
  // What a script of the system's does with `BROWSER`: `xdg-open` runs it.
  for (const name of ['open', 'xdg-open']) await writeFile(join(system, name), `#!/bin/sh\necho "system ${name}: $* (\${BROWSER:-no BROWSER})"\n`, { mode: 0o755 });
  const bash = (command: string) => m.bash(`PATH="${m.folder}:${system}:/usr/bin:/bin"; ${command} 2>&1`);
  expect(await bash("open -R 'menu card.pdf'")).toBe('Exit code: 0\nsystem open: -R menu card.pdf (no BROWSER)\n');
  for (const url of ['http://localhost:3000', 'http://127.0.0.1:5173/?a=b&c', 'mailto:maya@riverbend.example']) {
    expect(await bash(`open '${url}'`)).toBe(`Exit code: 0\nsystem open: ${url} (no BROWSER)\n`);
    expect(await bash(`xdg-open '${url}'`)).toBe(`Exit code: 0\nsystem xdg-open: ${url} (no BROWSER)\n`);
    // A dev server opens `BROWSER` itself, or names it to a Mac's `open` as an app.
    expect(await bash(`"$BROWSER" '${url}'`)).toBe(`Exit code: 0\nsystem ${process.platform === 'darwin' ? 'open' : 'xdg-open'}: ${url} (no BROWSER)\n`);
    expect(await bash(`open -a "$BROWSER" '${url}'`)).toBe(`Exit code: 0\nsystem open: ${url} (no BROWSER)\n`);
  }
  expect(await bash('BROWSER=firefox open -a Safari http://localhost:3000')).toBe('Exit code: 0\nsystem open: -a Safari http://localhost:3000 (firefox)\n');
  expect(await m.bash(`PATH="${m.folder}:/bin"; wslview http://localhost:3000 2>&1`)).toBe('Exit code: 1\nGitSpace opens https pages only, and nothing on this computer opens the rest\n');
}, 30_000);

test('a person’s terminal asks by its name and the device that opened it', async () => {
  const asked = Promise.withResolvers<MachineSignInInput>();
  const m = await machine(async input => { asked.resolve(input); return { asked: true }; });
  const terminals = new WorkspaceHubTerminalCoordinator('machine', { path: () => m.repo, rootFiles: () => m.repo, projectId: () => 'project', list: () => ['workspace'], use: async () => {}, environmentRevision: async () => null, signedCallers: async () => null }, undefined, undefined, m.signIns());
  const { name } = await terminals.createShell('workspace', 'maya-laptop');
  await terminals.send('workspace', name, 'xdg-open https://login.example/device\r');
  expect(await asked.promise).toMatchObject({ event: 'ask', source: { kind: 'terminal', name, deviceId: 'maya-laptop' }, url: 'https://login.example/device' });
  await terminals.stop('workspace', name);
}, 30_000);

test('a person’s terminal starts with what they unlocked, and ends once they hold the workspace no longer', async () => {
  const m = await machine(unexpected);
  let answer = { holds: true, values: { AWS_SESSION_TOKEN: 'made-up-session' } };
  const checkouts = { path: () => m.repo, rootFiles: () => m.repo, projectId: () => 'project', list: () => ['workspace'], use: async () => {}, environmentRevision: async () => null, signedCallers: async () => null };
  const hub = () => new WorkspaceHubTerminalCoordinator('machine', checkouts, undefined, undefined, undefined, async () => answer);
  const terminals = hub(), names = async () => (await terminals.list('workspace')).map(({ name }) => name).sort();
  const { name } = await terminals.createShell('workspace', 'maya-laptop'), seen = join(m.root, 'seen');
  await terminals.send('workspace', name, `printf %s "$AWS_SESSION_TOKEN" > '${seen}.next' && mv '${seen}.next' '${seen}'\r`);
  while (!await stat(seen).catch(() => null)) await Bun.sleep(50);
  expect(await readFile(seen, 'utf8')).toBe('made-up-session');
  answer = { holds: true, values: { AWS_SESSION_TOKEN: '' } };
  const plain = (await new WorkspaceHubTerminalCoordinator('machine', checkouts).createShell('workspace', 'maya-laptop')).name;
  // Somebody joined her: she still holds it.
  await terminals.handleMoved('workspace');
  expect(await names()).toEqual([name, plain].sort());
  answer = { ...answer, holds: false };
  await terminals.handleMoved('workspace');
  expect(await names()).toEqual([plain]);
  // After GitSpace restarted here nobody knows whose it was, so it ends when the handle moves.
  answer = { holds: true, values: { AWS_SESSION_TOKEN: 'made-up-session' } };
  await terminals.createShell('workspace', 'maya-laptop');
  await hub().handleMoved('workspace');
  expect(await names()).toEqual([plain]);
  await terminals.stop('workspace', plain);
}, 30_000);

test('nothing is sent once nobody waits, or while the workspace runs under an older process', async () => {
  const m = await machine(unexpected);
  const input: MachineSignIn = { projectId: 'project', workspaceId: 'workspace', principalId: 'maya', address: { host: '127.0.0.1', port: 1, path: '/oauth/callback' }, path: '/oauth/callback?code=c', form: null };
  const post = async (signIns: SignIns, body: object) => (await signIns.serve(new Request('http://machine/', { method: 'POST', body: JSON.stringify(body) }))).json();
  expect(await post(m.signIns(), input)).toEqual({ outcome: 'gone' });
  expect(await post(m.signIns(), { ...input, workspaceId: 'another' })).toEqual({ outcome: 'gone' });
  const older = await SignIns.open({
    folder: join(m.root, 'older'), keyFile: join(m.root, 'older.key'), checkouts: () => [{ attachment: RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', attachmentId: 'cache', machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: [], updatedAt: new Date().toISOString() }), rootPath: m.repo, executionSecret: 'secret', prerequisitesComplete: true }],
    cloud: { call: async () => unexpected() },
    // What `DaemonRequestSchema` answers a request it has no name for.
    brokerOf: async () => ({ request: async () => { throw new SupervisorRequestError('SUPERVISOR_FAILURE', '[{"code":"invalid_union","path":["op"],"message":"Invalid input"}]'); } }),
  });
  expect(await post(older, input)).toEqual({ outcome: 'restart' });
  await older.close();
}, 30_000);

test('a program is named as a person knows it', () => {
  const names = [
    ['node /work/storefront/node_modules/.bin/wrangler login', 'wrangler'], ['/usr/bin/node --no-warnings /work/node_modules/wrangler/wrangler-dist/cli.js login', 'wrangler'],
    ['/usr/bin/python3 /usr/local/bin/aws sso login', 'aws'], ['gh auth login', 'gh'], ['node /work/node_modules/@crumb/deploy/bin/run.js', '@crumb/deploy'], ['/bin/bash', 'bash'], ['', null], ['<b>bold</b>', null],
  ] as const;
  for (const [line, name] of names) expect([line, programName(line)]).toEqual([line, name]);
});

test('the helpers and their socket are this user’s alone', async () => {
  const m = await machine(unexpected);
  expect((await stat(m.folder)).mode & 0o777).toBe(0o700);
  expect((await stat(join(m.folder, 'sign-in.sock'))).mode & 0o777).toBe(0o600);
  expect(await readFile(join(m.folder, 'open'), 'utf8')).toBe(await readFile(join(m.folder, 'gitspace-browser'), 'utf8'));
});
