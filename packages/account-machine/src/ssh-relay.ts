// SSH for git inside a workspace's commands. The machine's key reaches every repository it is registered on (on a team
// machine, the team's), so commands never read it: git runs a small `ssh` that asks this machine, which runs the real
// one with the key only for the repositories of the workspace that asked.
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { WorkspaceGateway } from './workspace-gateway.js';

/** The `ssh` git runs. Frames back: one byte (1 stdout, 2 stderr, 3 the exit code), a 4-byte length, the bytes. */
const CLIENT = `import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
const directory = process.argv[2];
const args = Buffer.from(JSON.stringify({ args: process.argv.slice(3), protocol: process.env.GIT_PROTOCOL ?? null })).toString('base64url');
const authorization = readFileSync(join(directory, 'authorization'), 'utf8').trim().slice('authorization: '.length);
const fail = text => { process.stderr.write('GitSpace SSH: ' + text + '\\n'); process.exit(255); };
const call = request({ socketPath: join(directory, 'gateway.sock'), path: '/ssh', headers: { authorization, connection: 'Upgrade', upgrade: 'gitspace-ssh', 'x-gitspace-ssh': args } });
call.on('error', error => fail(error.message));
call.on('response', response => fail('refused (' + response.statusCode + ')'));
call.on('upgrade', (_response, socket, head) => {
  let pending = head;
  let code = 255;
  const read = () => {
    while (pending.length >= 5) {
      const length = pending.readUInt32BE(1);
      if (pending.length < 5 + length) return;
      const kind = pending[0], body = pending.subarray(5, 5 + length);
      pending = pending.subarray(5 + length);
      if (kind === 1) { if (!process.stdout.write(body)) { socket.pause(); process.stdout.once('drain', () => socket.resume()); } }
      else if (kind === 2) process.stderr.write(body);
      else if (kind === 3) code = body[0];
    }
  };
  socket.on('data', bytes => { pending = Buffer.concat([pending, bytes]); read(); });
  socket.on('close', () => { process.stdout.write('', () => process.exit(code)); });
  socket.on('error', error => fail(error.message));
  read();
  process.stdin.on('data', bytes => {
    const frame = Buffer.alloc(4);
    frame.writeUInt32BE(bytes.length);
    if (!socket.write(Buffer.concat([frame, bytes]))) { process.stdin.pause(); socket.once('drain', () => process.stdin.resume()); }
  });
  process.stdin.on('end', () => socket.write(Buffer.alloc(4)));
});
call.end();
`;

const CallSchema = z.object({ args: z.array(z.string().max(4096)).max(32), protocol: z.string().regex(/^version=\d$/u).nullable() });

/** What git asks SSH to run, and where: git-upload-pack, git-receive-pack or, `lfs`, Git LFS's authentication for one
 * repository. */
export interface SshRequest { readonly host: string; readonly port: string | null; readonly command: string; readonly path: string; readonly lfs: boolean }
/** The request `args` make of `ssh`; null for anything else. */
export function sshRequest(args: readonly string[]): SshRequest | null {
  const rest = [...args];
  let port: string | null = null;
  for (;;) {
    // The machine's own command says these already.
    if (rest[0] === '-o' && (rest[1] === 'SendEnv=GIT_PROTOCOL' || rest[1] === 'BatchMode=yes')) { rest.splice(0, 2); continue; }
    if (rest[0] === '-p' && /^\d{1,5}$/u.test(rest[1] ?? '')) { port = rest[1] ?? null; rest.splice(0, 2); continue; }
    if (rest[0] === '-4' || rest[0] === '-6' || rest[0] === '--') { rest.shift(); continue; }
    break;
  }
  const [host, ...words] = rest;
  // A user may hold an `@` of its own; a host is a name or an IPv6 address.
  if (!host || !/^(?:\w[\w.@+-]*@)?(?:\w[\w.-]*|[\da-f]*:[\da-f:.]+)$/iu.test(host)) return null;
  const command = words.join(' ');
  const stored = /^git[ -](?:upload-pack|receive-pack) (.+)$/u.exec(command)?.[1], lfs = /^git-lfs-authenticate (.+) (?:download|upload)$/u.exec(command)?.[1];
  const word = stored ?? lfs;
  const path = word === undefined ? null : quotedWord(word) ?? (lfs === undefined ? null : /^[\w./~@+-]+$/u.exec(word)?.[0] ?? null);
  return path === null ? null : { host, port, command, path, lfs: stored === undefined };
}

/** What the one word `text` says to a shell, quoted as git quotes a path: whole in `'`, with `'` and `!` outside behind a
 * backslash. Null for anything else, which could say more than one word. */
function quotedWord(text: string): string | null {
  return /^'(?:[^'!\p{Cc}]|'\\['!]')+'$/u.test(text) ? text.slice(1, -1).replace(/'\\(['!])'/gu, '$1') : null;
}

/** `%` and two digits as git reads them in an address; others stay as they are. */
function decoded(text: string): string {
  return text.replace(/(?:%[\da-f]{2})+/giu, part => { try { return decodeURIComponent(part); } catch { return part; } });
}

/** Where git goes over SSH for the repository address `address`, as `ssh` is told: null for one it doesn't use SSH for,
 * or no file system. */
function sshAddress(address: string): { user: string; host: string; port: string; path: string } | null {
  const url = /^(?:ssh|git\+ssh|ssh\+git):\/\/(?:([^@/]*)@)?(?:\[([^\]/]+)\]|([^:/@]+))(?::(\d*))?(\/.*)$/iu.exec(address);
  if (url) {
    const [, user = '', six, name = '', port, path = ''] = url;
    // Git leaves out the `/` before a home folder's `~`.
    return { user: decoded(user), host: (six ?? decoded(name)).toLowerCase(), port: port || '22', path: decoded(path).replace(/^\/(?=~)/u, '') };
  }
  // `user@host:path`. Brackets hold an IPv6 address, or a user, a name and a port.
  const boxed = /^\[(?:([^\]@/]+)@)?([^\]:/@]+):(\d+)\]:(.+)$/u.exec(address);
  if (boxed) return { user: boxed[1] ?? '', host: (boxed[2] ?? '').toLowerCase(), port: boxed[3] ?? '', path: boxed[4] ?? '' };
  const scp = /^(?:([^/:[\]]+)@)?(?:\[([^\]/]+)\]|([^:/@[\]]+)):(?!\/\/)(.+)$/u.exec(address);
  return scp ? { user: scp[1] ?? '', host: (scp[2] ?? scp[3] ?? '').toLowerCase(), port: '22', path: scp[4] ?? '' } : null;
}

/** Whether `asked` is what git asks SSH for when it uses the repository address `address`: the same user, host, port and
 * path, as written. On a server of one's own each names something else. A hosting service that is also reached over
 * HTTPS, and GitHub, has one user for everyone and one repository however its path is written. */
export function sshServes(address: string, { host, port, path, lfs }: SshRequest): boolean {
  const url = URL.parse(address), web = url?.protocol === 'https:';
  const own = web ? { user: 'git', host: url?.hostname.toLowerCase() ?? '', port: '22', path: decoded(url?.pathname ?? '') } : sshAddress(address);
  const at = host.lastIndexOf('@');
  if (own === null || host.slice(at + 1).toLowerCase() !== own.host || host.slice(0, Math.max(at, 0)) !== own.user || (port ?? '22') !== own.port) return false;
  if (own.path === path) return true;
  const repository = (written: string) => written.replace(/^\/+/u, '').replace(/\/+$/u, '').replace(/\.git$/u, '');
  if (own.host === 'github.com') return repository(own.path).toLowerCase() === repository(path).toLowerCase();
  // Git LFS writes a path with or without its first `/`, and only asks for an address and a token.
  return (web || lfs) && repository(own.path) === repository(path);
}

/** Serves `ssh` on the gateway. `repositories`: the addresses of a workspace's own repositories. `command`: the real
 * SSH command with the machine's key for what that workspace asked, as words. Returns the `core.sshCommand` of a
 * workspace. */
export function serveSsh(gateway: WorkspaceGateway, options: { repositories: (workspaceId: string) => Promise<readonly string[]>; command: (workspaceId: string, asked: SshRequest) => Promise<readonly string[]> }): (workspaceId: string) => Promise<string> {
  gateway.stream('ssh', async ({ workspaceId, request, socket, head }) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: gitspace-ssh\r\n\r\n');
    const frame = (kind: number, body: Uint8Array) => {
      const header = Buffer.alloc(5);
      header[0] = kind;
      header.writeUInt32BE(body.length, 1);
      return socket.write(Buffer.concat([header, body]));
    };
    const refuse = (text: string) => { frame(2, Buffer.from(`${text}\n`)); frame(3, Uint8Array.of(128)); socket.end(); };
    const call = CallSchema.safeParse((() => { try { return JSON.parse(Buffer.from(String(request.headers['x-gitspace-ssh'] ?? ''), 'base64url').toString()); } catch { return null; } })());
    const asked = call.success ? sshRequest(call.data.args) : null;
    if (!call.success || asked === null) { refuse('GitSpace runs SSH here only for git, on this workspace’s own repositories.'); return; }
    if (!(await options.repositories(workspaceId)).some(address => sshServes(address, asked))) { refuse(`${asked.host}:${asked.path} is not one of this workspace’s repositories, so GitSpace did not use the machine’s SSH key for it. To read it, use its HTTPS address with a token a person gave you as a secret.`); return; }
    const [program = 'ssh', ...words] = await options.command(workspaceId, asked);
    const child = Bun.spawn([program, ...words, '-o', 'SendEnv=GIT_PROTOCOL', ...asked.port === null ? [] : ['-p', asked.port], '--', asked.host, asked.command], {
      env: { ...Object.fromEntries(['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG'].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]])), ...call.data.protocol === null ? {} : { GIT_PROTOCOL: call.data.protocol } },
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    });
    socket.on('close', () => { child.kill(); });
    let pending = Buffer.alloc(0);
    let feeding = Promise.resolve();
    const feed = (bytes: Buffer) => {
      pending = Buffer.concat([pending, bytes]);
      while (pending.length >= 4) {
        const length = pending.readUInt32BE(0);
        if (pending.length < 4 + length) return;
        const body = pending.subarray(4, 4 + length);
        pending = pending.subarray(4 + length);
        socket.pause();
        feeding = feeding.then(async () => {
          if (length === 0) await child.stdin.end(); else { child.stdin.write(body); await child.stdin.flush(); }
          socket.resume();
        }).catch(() => undefined);
      }
    };
    socket.on('data', feed);
    if (head.length) feed(head);
    const pump = async (kind: number, stream: ReadableStream<Uint8Array>) => {
      for await (const bytes of stream) if (!frame(kind, bytes)) await new Promise<void>(resolve => { socket.once('drain', resolve); socket.once('close', resolve); });
    };
    await Promise.all([pump(1, child.stdout), pump(2, child.stderr)]);
    frame(3, Uint8Array.of(await child.exited & 0xff));
    socket.end();
  });
  return async workspaceId => {
    const directory = await gateway.directory(workspaceId);
    const bin = join(directory, 'git');
    await mkdir(bin, { recursive: true, mode: 0o700 });
    await writeFile(join(bin, 'ssh.mjs'), CLIENT, { mode: 0o600 });
    // Named `ssh`, so git speaks to it as to OpenSSH.
    const script = join(bin, 'ssh');
    const word = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    await writeFile(script, `#!/bin/sh\nexec ${word(process.execPath)} ${word(join(bin, 'ssh.mjs'))} ${word(directory)} "$@"\n`, { mode: 0o700 });
    await chmod(script, 0o700);
    return word(script);
  };
}
