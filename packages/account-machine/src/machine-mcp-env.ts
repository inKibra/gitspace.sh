import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { MACHINE_STORE_CONNECTION_ID } from '@gitspace/protocol/mcp-contract';

/** The machine's own store for MCP connection values: one `<connectionId>.env` file of `NAME=value` lines per
 * connection, readable only by this user. A binding `{source:'machine', name}` takes its value from here when the
 * machine starts the connection; nothing here is sent to the cloud. */
export function machineMcpEnvRoot(): string {
  return join(homedir(), '.gitspace', 'mcp');
}

const NAME = /^[A-Z][A-Z0-9_]{0,127}$/u;

function envPath(root: string, connectionId: string): string {
  if (!MACHINE_STORE_CONNECTION_ID.test(connectionId)) throw new Error(`"${connectionId}" is not a connection id: letters, digits, dots, dashes and underscores`);
  return join(root, `${connectionId}.env`);
}

function checkName(name: string): void {
  if (!NAME.test(name)) throw new Error(`"${name}" is not a value name: capitals, digits and underscores, starting with a capital`);
}

/** The connection's values; an absent file has none. */
export async function readMachineMcpEnv(root: string, connectionId: string): Promise<Record<string, string>> {
  let source: string;
  try { source = await readFile(envPath(root, connectionId), 'utf8'); } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return {};
    throw error;
  }
  const values: Record<string, string> = {};
  for (const line of source.split('\n')) {
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    values[line.slice(0, separator)] = line.slice(separator + 1);
  }
  return values;
}

async function writeMachineMcpEnv(root: string, connectionId: string, values: Record<string, string>): Promise<void> {
  const path = envPath(root, connectionId);
  const names = Object.keys(values).sort();
  if (names.length === 0) { await rm(path, { force: true }); return; }
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const staged = `${path}.${process.pid}.tmp`;
  await writeFile(staged, names.map((name) => `${name}=${values[name]}\n`).join(''), { mode: 0o600 });
  await rename(staged, path);
}

/** Sets one value. A value is one line: the file keeps one `NAME=value` per line. */
export async function setMachineMcpEnv(root: string, connectionId: string, name: string, value: string): Promise<void> {
  checkName(name);
  if (value === '') throw new Error(`${name} needs a value`);
  if (/[\r\n]/u.test(value)) throw new Error(`${name}'s value must be one line`);
  await writeMachineMcpEnv(root, connectionId, { ...await readMachineMcpEnv(root, connectionId), [name]: value });
}

/** Removes one value; false when it wasn't set. */
export async function unsetMachineMcpEnv(root: string, connectionId: string, name: string): Promise<boolean> {
  checkName(name);
  const values = await readMachineMcpEnv(root, connectionId);
  if (!(name in values)) return false;
  delete values[name];
  await writeMachineMcpEnv(root, connectionId, values);
  return true;
}

/** The names of the values set for a connection, never the values. */
export async function listMachineMcpEnv(root: string, connectionId: string): Promise<string[]> {
  return Object.keys(await readMachineMcpEnv(root, connectionId)).sort();
}
