// What GitSpace started for a workspace before the boundary its programs run in now applied: before an update, or before
// the machine's setting or its computer changed. Such a program is outside, and does what the workspace's files or
// messages tell it, so a machine ends it (`BoundaryRenewal` in `account-machine`).
import { readdir, readFile, readlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { DaemonBrokerClient, readBrokerRecord, type BrokerRecord } from './client.js';
import { isBehind, type BoundaryStrength } from './command-sandbox.js';
import { processIdentity, sameProcess, signalIdentity, supervisorHome } from './process-identity.js';
import { ProcessIdentitySchema, SupervisorRequestError, type DaemonSnapshot, type ProcessIdentity } from './protocol.js';

const FINISHED = ['exited', 'failed'];
const exec = promisify(execFile);

/** A process broker that runs with more than programs get now. `project`: the checkout it was started for. */
export interface BrokerBehind { readonly directory: string; readonly project: string; readonly record: BrokerRecord; readonly client: DaemonBrokerClient; readonly live: readonly DaemonSnapshot[] }

/** The brokers started in less of a boundary than `wanted` that still run. GitSpace's own are outside on purpose. */
export function brokersBehind(wanted: BoundaryStrength): Promise<BrokerBehind[]> { return runningBrokers(record => isBehind(record.strength ?? null, wanted)); }

/** The brokers that still run with a login of the computer's user their checkout may not use (`allowed`) any more. */
export function brokersWithLogins(allowed: (project: string) => readonly string[]): Promise<BrokerBehind[]> {
  return runningBrokers(({ project, logins = [] }) => { const now = allowed(project); return logins.some(login => !now.includes(login)); });
}

async function runningBrokers(select: (record: BrokerRecord) => boolean): Promise<BrokerBehind[]> {
  const found: BrokerBehind[] = [];
  for (const name of await readdir(supervisorHome()).catch(() => [])) {
    const directory = join(supervisorHome(), name);
    const record = await readBrokerRecord(directory);
    if (!record || record.gitspace || !select(record)) continue;
    const client = new DaemonBrokerClient(directory);
    const listed = await client.request({ op: 'list' }).catch(() => null);
    if (listed?.op !== 'list' && !(record.launcher && await sameProcess(record.launcher))) continue;
    found.push({ directory, project: record.project, record, client, live: listed?.op === 'list' ? listed.daemons.filter(daemon => !FINISHED.includes(daemon.state)) : [] });
  }
  return found;
}

/** Ends a broker with everything it still runs. Its programs were stopped first; for up to `collectMs` it stays while
 * someone still asks how one ended. */
export async function endBroker({ client, record }: Pick<BrokerBehind, 'client' | 'record'>, collectMs: number): Promise<void> {
  const until = Date.now() + collectMs;
  while (await client.request({ op: 'shutdown', idle: Date.now() < until }).then(() => false, (error: unknown) => error instanceof SupervisorRequestError && error.code === 'IN_USE')) await Bun.sleep(250);
  if (!record.launcher) return;
  // The launcher ends what the broker left running before it ends itself.
  for (let wait = 0; wait < 100 && await sameProcess(record.launcher); wait++) await Bun.sleep(50);
  await signalIdentity(record.launcher, 'SIGKILL');
}

/** A program of a workspace's that no broker holds: a command left it running. */
export interface ProgramLeft { readonly workspaceId: string; readonly identity: ProcessIdentity }

interface Running { readonly pid: number; readonly parent: number; variable(name: string): string | undefined; folder(): Promise<string> }

/** The programs of this user with the variables each was started with, as far as the system shows them. */
async function runningPrograms(): Promise<Running[]> {
  if (process.platform === 'linux') {
    const found = await Promise.all((await readdir('/proc')).filter(name => /^\d+$/u.test(name)).map(async (name): Promise<Running | null> => {
      try {
        // Another user's, which this one can't read, was not started by GitSpace.
        const [stat, text] = await Promise.all([readFile(`/proc/${name}/stat`, 'utf8'), readFile(`/proc/${name}/environ`, 'utf8')]);
        const variables = new Map(text.split('\0').map(entry => { const at = entry.indexOf('='); return [entry.slice(0, at), entry.slice(at + 1)] as const; }));
        return { pid: Number(name), parent: Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]), variable: key => variables.get(key), folder: () => readlink(`/proc/${name}/cwd`).catch(() => '') };
      } catch { return null; }
    }));
    return found.filter(program => program !== null);
  }
  if (process.platform !== 'darwin') return [];
  // `-E` adds the variables after the command, and leaves them out for the system's own programs.
  const { stdout } = await exec('/bin/ps', ['-axwwE', '-o', 'pid=,ppid=,command='], { maxBuffer: 64 * 1024 * 1024 });
  return stdout.split('\n').flatMap((line): Running[] => {
    const [, pid, parent, text = ''] = /^\s*(\d+)\s+(\d+)\s(.*)$/u.exec(line) ?? [];
    return pid === undefined ? [] : [{ pid: Number(pid), parent: Number(parent), variable: key => new RegExp(`(?:^|\\s)${key}=(\\S*)`, 'u').exec(text)?.[1], folder: async () => '' }];
  });
}

/** What earlier commands of `workspaces` left running with no broker to answer for it. Found by the variables GitSpace
 * gave them, so a person's own program working in a checkout is none; nor is what approved machine setup or another
 * machine on this computer started. `environmentRoot`: this machine's state folder. */
export async function programsLeft(workspaces: readonly { workspaceId: string; rootPath: string }[], environmentRoot: string): Promise<ProgramLeft[]> {
  const programs = await runningPrograms(), parents = new Map(programs.map(program => [program.pid, program.parent]));
  // Under a broker, or under this process, somebody answers for a program. A machine started from a GitSpace terminal has
  // that workspace's variables itself, and so has all it starts.
  const answering = new Set([process.pid]);
  for (const name of await readdir(supervisorHome()).catch(() => [])) {
    const record = await readBrokerRecord(join(supervisorHome(), name));
    const lock = record?.launcher ? record.launcher : await readFile(join(supervisorHome(), name, 'broker.lock/owner.json'), 'utf8').then(text => ProcessIdentitySchema.parse(JSON.parse(text)), () => null);
    if (lock && await sameProcess(lock)) answering.add(lock.pid);
  }
  const answered = (pid: number) => { for (let at: number | undefined = pid; at !== undefined && at > 1; at = parents.get(at)) if (answering.has(at)) return true; return false; };
  const around = new Set<number>();
  for (let at: number | undefined = process.pid; at !== undefined && at > 1; at = parents.get(at)) around.add(at);
  const left: ProgramLeft[] = [];
  for (const program of programs) {
    if (around.has(program.pid) || answered(program.pid) || program.variable('GITSPACE_MACHINE_SETUP') !== undefined) continue;
    // Another machine's of the same user, which can hold the same workspace. Inside a boundary the home folder lies in the
    // state of the machine that made it; a terminal outside has that machine's own variables.
    const machine = program.variable('GITSPACE_ENVIRONMENT_ROOT') ?? environmentRoot, confined = program.variable('GITSPACE_COMMAND_SANDBOX') !== undefined;
    if (machine !== environmentRoot || (confined && !program.variable('HOME')?.startsWith(`${environmentRoot}/`))) continue;
    const named = program.variable('GITSPACE_WORKSPACE_ID');
    let workspace = named === undefined || named === process.env.GITSPACE_WORKSPACE_ID ? undefined : workspaces.find(entry => entry.workspaceId === named);
    if (!workspace && program.variable('GITSPACE_ENVIRONMENT_ROOT') === environmentRoot) {
      const folder = await program.folder();
      workspace = workspaces.find(entry => folder === entry.rootPath || folder.startsWith(`${entry.rootPath}/`));
    }
    const identity = workspace && await processIdentity(program.pid);
    if (workspace && identity) left.push({ workspaceId: workspace.workspaceId, identity });
  }
  return left;
}

/** Ends `programs`: asked first, then by force. */
export async function endPrograms(programs: readonly ProgramLeft[]): Promise<void> {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    for (const { identity } of programs) await signalIdentity(identity, signal);
    for (let wait = 0; wait < 40 && (await Promise.all(programs.map(({ identity }) => sameProcess(identity)))).some(Boolean); wait++) await Bun.sleep(50);
  }
}

/** Why GitSpace ended a program, by its instance: whoever waited for it tells that instead of a bare signal. */
const ended = new Map<string, string>();
const ENDED_KEPT = 1_000;
export function noteEnded(id: string, reason: string): void {
  ended.set(id, reason);
  for (const oldest of ended.keys()) { if (ended.size <= ENDED_KEPT) break; ended.delete(oldest); }
}
export function whyEnded(id: string): string | undefined { return ended.get(id); }
