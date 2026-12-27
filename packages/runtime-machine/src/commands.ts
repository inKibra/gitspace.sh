import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { commandSandbox, daemonClientForProject, inheritedCommandEnvironment, whyEnded } from '@gitspace/supervisor';
import type { DaemonBrokerClient, DaemonResponse, DaemonSnapshot } from '@gitspace/supervisor';
import { TOOL_RESULT_MAX_BYTES } from '@gitspace/protocol-runtime';

/** `project` names the supervisor that owns the process (the checkout root); it defaults to `cwd`. */
/** `timeoutMs` is the command's own limit: reaching it stops the process tree and returns the output with exit code 124,
 * where the dispatch deadline or cancellation fails the command. */
export type ExecutorCommand = { application: string; args: string[]; cwd: string; project?: string; attemptId: string; sequence: number; deadlineAt: string; signal: AbortSignal; env?: Record<string, string>; timeoutMs?: number; call?: CommandStart };
/** A command that must run at most once: `starting` is told just before its process starts. With `resume` it started
 * already, so its process is attached to and never started. */
export interface CommandStart { resume: boolean; starting(): void }
/** A command ran, or may have, and nothing is left to say how it ended. */
export class CommandOutcomeUnknown extends Error {
  constructor() { super('The command started, and its process left no result'); this.name = 'CommandOutcomeUnknown'; }
}
export type ExecutorCommandResult = { exitCode: number; output: string };
export type RunExecutorCommand = (command: ExecutorCommand) => Promise<ExecutorCommandResult>;

/** The most of a command's output kept: what a workspace keeps of one tool result, less room for the lines a tool adds
 * (its exit code, a timeout or cut note), so the whole text reaches the workspace's result store. */
export const COMMAND_OUTPUT_MAX_BYTES = TOOL_RESULT_MAX_BYTES - 4096;

/** A kept-output file's text, null when it is gone. A broker inside a workspace's boundary reads and removes its own: the
 * workspace could have put a link where the file was. */
async function readKept(client: DaemonBrokerClient, name: string, path: string, remove: boolean): Promise<string | null> {
  if (client.stateDir === client.runtimeDir) return readFile(path, 'utf8').catch(() => null);
  const kept = await client.request({ op: 'output', name, remove });
  if (kept.op !== 'output') throw new Error('Supervisor returned an invalid output response');
  return kept.text;
}

/** The command's output from its `keepOutput` file, ending with a line naming what was cut when it passed the limit. */
async function keptOutput(client: DaemonBrokerClient, name: string, path: string, daemon: DaemonSnapshot): Promise<string> {
  const kept = daemon.keptOutput;
  if (!kept) {
    // A broker started by an earlier release, kept because it still runs processes, ignores `keepOutput` and holds the
    // last 10,000 lines.
    const logs = await client.request({ op: 'logs', name, lines: 10000, head: false });
    if (logs.op !== 'logs') throw new Error('Supervisor returned an invalid logs response');
    return logs.text;
  }
  const text = await readKept(client, name, path, true);
  if (text === null) throw new Error('The command’s kept output is gone');
  if (kept.droppedBytes === 0) return text;
  return `${text}${text.endsWith('\n') || !text ? '' : '\n'}[Output cut: the command wrote ${((kept.bytes + kept.droppedBytes) / 1024 / 1024).toFixed(1)} MB; its first ${(kept.bytes / 1024 / 1024).toFixed(1)} MB is kept and the rest was dropped${daemon.failure ? ` (${daemon.failure})` : ''}]\n`;
}

/** Runs one command under the supervisor; cancellation or the deadline stops its process tree. The process is named by
 * attempt and sequence, so background job control (`bash` `{ op, attemptId }`) can find it, and so a dispatch sent again
 * after a machine restart waits for the process the supervisor kept instead of starting the command twice. Its whole
 * output, to `COMMAND_OUTPUT_MAX_BYTES`, goes to a file in the supervisor's directory, read once it ends and then removed.
 * A kept process that ended and whose file is gone was already read. A `call`'s command then has no known outcome
 * (`CommandOutcomeUnknown`), as when its process is gone; any other command runs again: the broker's `start` replaces an
 * ended process of the same name. */
export const runSupervisorCommand: RunExecutorCommand = async command => {
  const project = command.project ?? command.cwd;
  const client = await daemonClientForProject(project);
  const name = `exec-${createHash('sha256').update(`${command.attemptId}:${command.sequence}`).digest('hex').slice(0, 40)}`;
  const deadline = Date.parse(command.deadlineAt);
  const limit = command.timeoutMs === undefined ? deadline : Math.min(deadline, Date.now() + command.timeoutMs);
  const remaining = () => Math.max(1, Math.min(2_147_483_647, limit - Date.now()));
  if (command.signal.aborted || Date.parse(command.deadlineAt) <= Date.now()) throw new Error('Command canceled or deadline expired before launch');
  const outputs = join(client.stateDir, 'outputs');
  const path = join(outputs, `${name}.log`);
  try {
    const kept = await client.request({ op: 'describe', name }).catch(() => null);
    const ended = kept?.op === 'describe' && (kept.daemon.state === 'exited' || kept.daemon.state === 'failed');
    const alreadyRead = ended && kept.daemon.keptOutput !== undefined && await readKept(client, name, path, false) === null;
    if (kept?.op !== 'describe' || kept.daemon.owner !== command.attemptId || alreadyRead) {
      if (command.call && (command.call.resume || alreadyRead)) throw new CommandOutcomeUnknown();
      // Before the call counts as started: a workspace whose commands can't be confined is refused here.
      const boundary = await commandSandbox()?.environment(project);
      command.call?.starting();
      await client.request({ op: 'start', owner: command.attemptId, spec: { name, application: command.application, args: command.args, cwd: command.cwd, inheritEnv: false, env: { ...inheritedCommandEnvironment(), ...boundary, ...command.env }, pty: false, restart: 'no', persist: true, detached: false, keepOutput: { path, maxBytes: COMMAND_OUTPUT_MAX_BYTES } } });
    }
    let abortStop: Promise<DaemonResponse> | undefined;
    const abort = () => { abortStop = client.request({ op: 'stop', name, timeoutMs: 5000 }); void abortStop.catch(() => {}); };
    command.signal.addEventListener('abort', abort, { once: true });
    if (command.signal.aborted) abort();
    try {
      const waited = await client.request({ op: 'wait', name, for: 'exit', timeoutMs: remaining() });
      if (waited.op !== 'wait') throw new Error('Supervisor returned an invalid wait response');
      if (waited.timedOut || command.signal.aborted) {
        const stopped = await (abortStop ?? client.request({ op: 'stop', name, timeoutMs: 5000 }));
        if (waited.timedOut && !command.signal.aborted && limit < deadline) {
          if (stopped.op !== 'stop') throw new Error('Supervisor returned an invalid stop response');
          const output = await keptOutput(client, name, path, stopped.daemon);
          return { exitCode: 124, output: `${output}${output.endsWith('\n') || !output ? '' : '\n'}[timed out after ${command.timeoutMs} ms; process tree stopped]\n` };
        }
        throw new Error(waited.timedOut ? 'Command deadline exceeded; process tree stopped' : 'Command canceled; process tree stopped');
      }
      // GitSpace ended it: the output so far is kept, with why.
      const why = whyEnded(waited.daemon.id);
      if (why !== undefined) {
        const output = await keptOutput(client, name, path, waited.daemon);
        return { exitCode: waited.daemon.exitCode ?? 143, output: `${output}${output.endsWith('\n') || !output ? '' : '\n'}[${why}]\n` };
      }
      if (waited.daemon.exitCode === null) throw new Error(waited.daemon.failure ?? 'Process exited without an exit code');
      return { exitCode: waited.daemon.exitCode, output: await keptOutput(client, name, path, waited.daemon) };
    } finally { command.signal.removeEventListener('abort', abort); }
  } finally { if (client.stateDir === client.runtimeDir) await rm(path, { force: true }); }
};
