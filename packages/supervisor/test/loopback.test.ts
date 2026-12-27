// A sign-in's answer reaches the broker's own program on a port of this computer's address, and no other program there.
import { afterEach, expect, test } from 'bun:test';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askLoopback, type LoopbackListener } from '../src/loopback.js';
import { SIGN_IN_ENV, SIGN_IN_SOCKET_ENV, type DaemonStartSpec } from '../src/protocol.js';
import { ProcessSupervisor } from '../src/supervisor.js';

const supervisors: { root: string; supervisor: ProcessSupervisor }[] = [];
const servers: Server[] = [];
const cleanups: (() => Promise<void>)[] = [];
async function broker(signInSocket?: string) {
  const root = await mkdtemp(join(tmpdir(), 'gitspace-loopback-test-'));
  const supervisor = new ProcessSupervisor(root, signInSocket);
  await supervisor.recover();
  supervisors.push({ root, supervisor });
  return supervisor;
}
/** A tool that listens at `host`, prints each request on one line, and answers `answer`. */
function tool(name: string, host: string, port: number, answer = 'HTTP/1.1 200 OK\r\n\r\n<script>alert(1)</script>'): DaemonStartSpec {
  const script = `require('node:net').createServer(socket => { socket.once('data', data => { console.log('got ' + String(data).split('\\r\\n').join(' ')); socket.end(${JSON.stringify(answer)}); }); socket.on('error', () => {}); }).listen(${port}, ${JSON.stringify(host)}, () => console.log('up'))`;
  // Under a shell, as a tool usually is: the listener is not the broker's direct child.
  return { name, application: '/bin/sh', args: ['-c', `"$RUNNER" -e "$SCRIPT"; true`], env: { RUNNER: process.execPath, SCRIPT: script }, cwd: tmpdir(), pty: false, restart: 'no', persist: true, detached: false };
}
async function start(supervisor: ProcessSupervisor, spec: DaemonStartSpec) {
  await supervisor.request({ op: 'start', spec });
  await supervisor.request({ op: 'wait', name: spec.name, pattern: 'up', timeoutMs: 10_000 });
}
async function output(supervisor: ProcessSupervisor, name: string): Promise<string> {
  const logs = await supervisor.request({ op: 'logs', name });
  return logs.op === 'logs' ? logs.text : '';
}
async function listening(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No port');
  return address.port;
}
async function closed(server: Server): Promise<void> {
  server.close();
  await once(server, 'close');
}
async function freePort(): Promise<number> {
  const server = createServer(), port = await listening(server);
  await closed(server);
  return port;
}
afterEach(async () => {
  for (const server of servers.splice(0)) await closed(server);
  for (const { root, supervisor } of supervisors.splice(0)) {
    const listed = await supervisor.request({ op: 'list' });
    // A shell waits for its tool before it hears that it should end.
    if (listed.op === 'list') for (const { name } of listed.daemons) await supervisor.request({ op: 'stop', name, timeoutMs: 50 });
    await supervisor.request({ op: 'shutdown' });
    await rm(root, { recursive: true, force: true });
  }
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

for (const [listens, host] of [['127.0.0.1', '127.0.0.1'], ['127.0.0.1', 'localhost'], ['::1', 'localhost'], ['::1', '[::1]'], ['0.0.0.0', '127.0.0.1'], ['::', 'localhost']] as const) {
  test(`a tool on ${listens} takes the answer sent to ${host}, and only its status number comes back`, async () => {
    const supervisor = await broker(), port = await freePort();
    await start(supervisor, tool('tool', listens, port, 'HTTP/1.1 307 Temporary Redirect\r\nLocation: https://example.com/\r\n\r\n<script>alert(1)</script>'));
    expect(await supervisor.request({ op: 'loopback', host, port })).toEqual({ op: 'loopback', outcome: 'listening', status: null });
    expect(await supervisor.request({ op: 'loopback', host, port, path: '/callback?code=a%20b&state=s' })).toEqual({ op: 'loopback', outcome: 'taken', status: 307 });
    await supervisor.request({ op: 'wait', name: 'tool', pattern: 'got', timeoutMs: 10_000 });
    expect(await output(supervisor, 'tool')).toContain(`got GET /callback?code=a%20b&state=s HTTP/1.1 Host: ${host}:${port}`);
  }, 30_000);
}

test('an answer posted as a form is posted to the tool', async () => {
  const supervisor = await broker(), port = await freePort();
  await start(supervisor, tool('tool', '127.0.0.1', port));
  expect(await supervisor.request({ op: 'loopback', host: 'localhost', port, path: '/', form: 'code=a%20é&state=s' })).toMatchObject({ outcome: 'taken' });
  await supervisor.request({ op: 'wait', name: 'tool', pattern: 'code=', timeoutMs: 10_000 });
  const got = await output(supervisor, 'tool');
  expect(got).toContain('got POST / HTTP/1.1');
  expect(got).toContain('Content-Length: 19');
  expect(got).toContain('code=a%20é&state=s');
}, 30_000);

test('a port another workspace listens on gets nothing, nor does one nobody listens on', async () => {
  const mine = await broker(), other = await broker(), port = await freePort();
  expect(await mine.request({ op: 'loopback', host: 'localhost', port, path: '/callback?code=c' })).toEqual({ op: 'loopback', outcome: 'nobody', status: null });
  await start(other, tool('theirs', '127.0.0.1', port));
  expect(await mine.request({ op: 'loopback', host: '127.0.0.1', port, path: '/callback?code=c' })).toEqual({ op: 'loopback', outcome: 'elsewhere', status: null });
  expect(await output(other, 'theirs')).not.toContain('got');
}, 30_000);

test('another workspace beside the tool, on the other address localhost names, stops the answer', async () => {
  const mine = await broker(), other = await broker(), port = await freePort();
  await start(mine, tool('mine', '127.0.0.1', port));
  await start(other, tool('theirs', '::1', port));
  expect(await mine.request({ op: 'loopback', host: 'localhost', port, path: '/callback?code=c' })).toEqual({ op: 'loopback', outcome: 'elsewhere', status: null });
  // Named exactly, there is one program it can be.
  expect(await mine.request({ op: 'loopback', host: '127.0.0.1', port, path: '/callback?code=c' })).toMatchObject({ outcome: 'taken' });
  expect(await output(other, 'theirs')).not.toContain('got');
}, 30_000);

test('a port that changes hands between looking and sending gets nothing', async () => {
  let received = '';
  const ended = Promise.withResolvers<void>();
  const server = createServer(socket => { socket.on('data', data => { received += String(data); }); socket.on('error', () => undefined); socket.on('close', () => ended.resolve()); });
  servers.push(server);
  const port = await listening(server);
  const looks: LoopbackListener[][] = [[{ id: 'tool', reaches: ['v4'], owner: 1 }], [{ id: 'somebody', reaches: ['v4'], owner: 1 }]];
  expect(await askLoopback({ op: 'loopback', host: '127.0.0.1', port, path: '/callback?code=c' }, async () => looks.shift() ?? [])).toEqual({ outcome: 'elsewhere', status: null });
  await ended.promise;
  expect(received).toBe('');
});

const PASS = 'pass-of-this-process';
/** A broker whose machine takes sign-ins; `asked` holds what it was sent, `first` settles with the first of them. */
async function askingBroker() {
  const root = await mkdtemp(join(tmpdir(), 'gitspace-printed-test-')), socket = join(root, 'sign-in.sock');
  const asked: { pass?: string; url: string | null; program: string | null }[] = [], first = Promise.withResolvers<void>();
  const machine = createHttpServer(async (request, response) => {
    let body = '';
    for await (const part of request) body += String(part);
    const form = new URLSearchParams(body);
    asked.push({ pass: request.headers.authorization, url: form.get('url'), program: form.get('program') });
    response.end();
    first.resolve();
  });
  machine.listen(socket);
  await once(machine, 'listening');
  cleanups.push(async () => { machine.close(); await rm(root, { recursive: true, force: true }); });
  return { supervisor: await broker(socket), asked, first: first.promise, root };
}
const signIn = (port: number) => `https://login.example/authorize?redirect_uri=${encodeURIComponent(`http://localhost:${port}/callback`)}&state=s`;
/** Prints `link` and then listens for its answer. */
const prints = (link: string, port: number) => `console.log(${JSON.stringify(link)}); require('node:net').createServer().listen(${port}, '127.0.0.1', () => console.log('up'));`;
const environment = (script: string, more: Record<string, string> = {}) => ({ RUNNER: process.execPath, SCRIPT: script, [SIGN_IN_ENV]: PASS, ...more });

// The programs' own timers run in their processes: what they print arrives in pieces and before they listen.
for (const pty of [false, true]) {
  test(`a link a program only prints is asked for once it listens there itself (${pty ? 'in a terminal' : 'as a command'})`, async () => {
    const { supervisor, asked, first } = await askingBroker(), port = await freePort(), link = signIn(port);
    const script = `process.stdout.write('Open \\x1b[36m${link.slice(0, 50)}'); setTimeout(() => { console.log('${link.slice(50)}\\x1b[0m.\\nAgain: (${link})'); setTimeout(() => require('node:net').createServer().listen(${port}, '127.0.0.1', () => console.log('up')), 300); }, 100);`;
    await start(supervisor, { ...tool('tool', '', 0), env: environment(script), pty });
    await first;
    expect(asked).toEqual([{ pass: `Bearer ${PASS}`, url: link, program: `${process.execPath} -e ${script}` }]);
  }, 30_000);
}

test('asking for a printed link runs nothing the process names: not its BROWSER, nor a curl or ps of its PATH', async () => {
  const { supervisor, asked, first, root } = await askingBroker(), port = await freePort(), link = signIn(port), own = join(root, 'own'), ran = join(root, 'ran');
  await mkdir(own);
  for (const name of ['gitspace-browser', 'curl', 'ps']) await writeFile(join(own, name), `#!/bin/sh\necho ${name} >> '${ran}'\n`, { mode: 0o755 });
  // It says where sign-ins go too, which is the machine's to say.
  await start(supervisor, { ...tool('tool', '', 0), env: environment(prints(link, port), { BROWSER: join(own, 'gitspace-browser'), PATH: `${own}:${process.env.PATH ?? ''}`, [SIGN_IN_SOCKET_ENV]: join(own, 'sign-in.sock') }) });
  await first;
  expect(asked).toMatchObject([{ pass: `Bearer ${PASS}`, url: link, program: expect.stringContaining(process.execPath) }]);
  expect(await readFile(ran, 'utf8').catch(() => 'nothing ran')).toBe('nothing ran');
}, 30_000);

test('a printed link asks nobody when the program that printed it doesn’t wait for it, or has no pass', async () => {
  const { supervisor: mine, asked } = await askingBroker(), other = await broker(), port = await freePort(), taken = await freePort(), own = await freePort();
  await start(mine, tool('waits', '127.0.0.1', port));
  await start(other, tool('theirs', '127.0.0.1', taken));
  await start(mine, { ...tool('passless', '', 0), env: { RUNNER: process.execPath, SCRIPT: prints(signIn(own), own) } });
  // As `cat` of a log would: another program here waits on the first port, another workspace's on the second.
  const links = [signIn(port), signIn(taken), 'https://login.example/authorize?redirect_uri=https%3A%2F%2Fapp.example%2Fcallback', 'https://github.example/login/device'];
  await start(mine, { ...tool('reads', '', 0), env: environment(`console.log(${JSON.stringify(links.join('\n'))}); console.log('up'); setTimeout(() => console.log('done'), 1_600); setInterval(() => {}, 1_000);`) });
  await mine.request({ op: 'wait', name: 'reads', pattern: 'done', timeoutMs: 10_000 });
  expect(asked).toEqual([]);
}, 30_000);
