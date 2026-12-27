// A sign-in's answer handed to the program that waits for it on this computer's own address (`127.0.0.1`, `localhost`,
// `[::1]`). Every workspace of a machine shares that address, so a port says nothing about whose program listens: the
// broker finds the program and goes on only when it is one of its own. The program's answer is read as far as its status
// number and dropped.
import { readdir, readFile, readlink } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { DaemonRequest, DaemonResponse } from './protocol.js';

export type LoopbackRequest = Extract<DaemonRequest, { op: 'loopback' }>;
export type LoopbackOutcome = Omit<Extract<DaemonResponse, { op: 'loopback' }>, 'op'>;
type Family = 'v4' | 'v6';
/** `reaches`: the loopback addresses it takes connections on. `owned`: a process under this broker has it open. */
export interface LoopbackListener { readonly id: string; readonly reaches: readonly Family[]; readonly owned: boolean }
export type ListListeners = (port: number) => Promise<LoopbackListener[]>;

const exec = promisify(execFile);
/** A tool answers once it has exchanged the code it was given (wrangler), not at once. */
const ANSWER_MS = 30_000;
const CONNECT_MS = 5_000;
const HEAD_MAX = 1024;

const REACHES: Readonly<Record<string, readonly Family[]>> = {
  '00000000': ['v4'], '0100007F': ['v4'],
  '00000000000000000000000000000000': ['v4', 'v6'], '00000000000000000000000001000000': ['v6'], '0000000000000000FFFF00000100007F': ['v4'],
};
const LISTEN = '0A';

/** Every process under `roots`, themselves included. */
async function processesUnder(roots: readonly number[]): Promise<Set<number>> {
  const { stdout } = await exec('/bin/ps', ['-axo', 'pid=,ppid='], { maxBuffer: 16 * 1024 * 1024 });
  const children = new Map<number, number[]>();
  for (const line of stdout.trim().split('\n')) {
    const [pid, parent] = line.trim().split(/\s+/u).map(Number);
    if (pid !== undefined && parent !== undefined) children.set(parent, [...children.get(parent) ?? [], pid]);
  }
  const found = new Set(roots);
  for (const pid of found) for (const child of children.get(pid) ?? []) found.add(child);
  return found;
}

/** The sockets `pids` have open, by inode. A process that ended meanwhile has none. */
async function socketsOf(pids: Iterable<number>): Promise<Set<string>> {
  const inodes = new Set<string>();
  await Promise.all([...pids].map(async pid => {
    const folder = `/proc/${pid}/fd`;
    for (const fd of await readdir(folder).catch(() => [])) {
      const inode = /^socket:\[(\d+)\]$/u.exec(await readlink(`${folder}/${fd}`).catch(() => ''))?.[1];
      if (inode !== undefined) inodes.add(inode);
    }
  }));
  return inodes;
}

async function linuxListeners(port: number, roots: readonly number[]): Promise<LoopbackListener[]> {
  const listening: { inode: string; reaches: readonly Family[] }[] = [];
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    for (const line of (await readFile(table, 'utf8').catch(() => '')).split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/u);
      const [address = '', hexPort = ''] = (fields[1] ?? '').split(':');
      const reaches = REACHES[address], inode = fields[9];
      if (fields[3] === LISTEN && Number.parseInt(hexPort, 16) === port && reaches && inode !== undefined) listening.push({ inode, reaches });
    }
  }
  if (listening.length === 0) return [];
  const ours = await socketsOf(await processesUnder(roots));
  return listening.map(({ inode, reaches }) => ({ id: inode, reaches, owned: ours.has(inode) }));
}

async function macListeners(port: number, roots: readonly number[]): Promise<LoopbackListener[]> {
  // `lsof` ends with 1 when nothing listens.
  const { stdout } = await exec('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpftn']).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 1) return { stdout: '' };
    throw error;
  });
  const ours = stdout ? await processesUnder(roots) : new Set<number>();
  const found: LoopbackListener[] = [];
  let pid = 0, fd = '', type = '';
  for (const line of stdout.split('\n')) {
    const value = line.slice(1);
    if (line.startsWith('p')) pid = Number(value);
    else if (line.startsWith('f')) fd = value;
    else if (line.startsWith('t')) type = value;
    else if (line.startsWith('n')) {
      const address = value.slice(0, value.lastIndexOf(':'));
      const reaches: readonly Family[] = address === '127.0.0.1' ? ['v4'] : address === '[::1]' ? ['v6'] : address !== '*' ? [] : type === 'IPv6' ? ['v4', 'v6'] : ['v4'];
      if (reaches.length > 0) found.push({ id: `${pid}:${fd}`, reaches, owned: ours.has(pid) });
    }
  }
  return found;
}

/** What listens on a port of this computer's own address, for a broker whose processes are under `roots`. */
export function listenersUnder(roots: readonly number[]): ListListeners {
  return port => process.platform === 'darwin' ? macListeners(port, roots) : linuxListeners(port, roots);
}

const FAMILIES: Readonly<Record<LoopbackRequest['host'], readonly Family[]>> = { '127.0.0.1': ['v4'], '[::1]': ['v6'], localhost: ['v4', 'v6'] };
const ADDRESS: Readonly<Record<Family, string>> = { v4: '127.0.0.1', v6: '::1' };

async function open(family: Family, port: number): Promise<Socket | null> {
  const socket = connect({ host: ADDRESS[family], port });
  const { promise, resolve } = Promise.withResolvers<Socket | null>();
  socket.setTimeout(CONNECT_MS, () => socket.destroy());
  socket.once('connect', () => { socket.setTimeout(0); resolve(socket); });
  socket.once('close', () => resolve(null));
  socket.on('error', () => undefined);
  return promise;
}

/** Sends the one request and answers its status number; null when the program closed or said nothing in time. */
function ask(socket: Socket, request: LoopbackRequest, path: string): Promise<number | null> {
  const { promise, resolve } = Promise.withResolvers<number | null>();
  let head = '';
  socket.setTimeout(ANSWER_MS, () => socket.destroy());
  socket.on('data', (data: Buffer) => {
    if (head.length > HEAD_MAX) return;
    head += data.toString('latin1').slice(0, HEAD_MAX + 1);
    const status = /^HTTP\/1\.[01] (\d{3})/u.exec(head)?.[1];
    if (status !== undefined) resolve(Number(status));
  });
  socket.once('close', () => resolve(null));
  const { form } = request, headers = `Host: ${request.host}:${request.port}\r\nAccept: text/html\r\nConnection: close\r\n`;
  socket.write(form === undefined ? `GET ${path} HTTP/1.1\r\n${headers}\r\n` : `POST ${path} HTTP/1.1\r\n${headers}Content-Type: application/x-www-form-urlencoded\r\nContent-Length: ${Buffer.byteLength(form)}\r\n\r\n${form}`);
  return promise;
}

/** Whether a program under this broker listens at `request`'s address, and with a `path`, hands it over. The path is
 * sent only when every program that could take the connection is this broker's, before connecting and again after. */
export async function askLoopback(request: LoopbackRequest, list: ListListeners): Promise<LoopbackOutcome> {
  const families = FAMILIES[request.host];
  const look = async () => (await list(request.port)).filter(({ reaches }) => reaches.some(family => families.includes(family)));
  const before = await look();
  if (before.length === 0) return { outcome: 'nobody', status: null };
  if (!before.every(({ owned }) => owned)) return { outcome: 'elsewhere', status: null };
  if (request.path === undefined) return { outcome: 'listening', status: null };
  for (const family of families) {
    if (!before.some(({ reaches }) => reaches.includes(family))) continue;
    const socket = await open(family, request.port);
    if (socket === null) continue;
    const ids = (listeners: readonly LoopbackListener[]) => listeners.map(({ id }) => id).sort().join();
    const after = await look();
    if (ids(after) !== ids(before) || !after.every(({ owned }) => owned)) { socket.destroy(); return { outcome: 'elsewhere', status: null }; }
    const status = await ask(socket, request, request.path);
    return status === null ? { outcome: 'silent', status } : { outcome: 'taken', status };
  }
  return { outcome: 'nobody', status: null };
}
