import { checkoutGit, gitCommandName } from '@gitspace/supervisor';

export class GitCheckpointError extends Error {
  constructor(readonly operation: string, message: string) {
    super(`${operation}: ${message}`);
    this.name = 'GitCheckpointError';
  }
}

interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Runs git in a workspace's checkout, inside its boundary; `signal` aborting kills it and rejects with the signal's
 * reason. `cwd`: a scratch folder it starts in instead. */
export async function runGit(checkout: string, args: string[], options: { env?: Record<string, string>; input?: string; cwd?: string; raw?: boolean; allowMissingRef?: boolean; signal?: AbortSignal } = {}): Promise<CommandResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  const child = await checkoutGit(checkout, args, { env: options.env, input: options.input, cwd: options.cwd });
  const kill = () => child.kill();
  signal?.addEventListener('abort', kill, { once: true });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  let exitCode: number;
  try { exitCode = await child.exited; }
  finally { signal?.removeEventListener('abort', kill); }
  if (signal?.aborted) {
    // A transport git started can hold its pipes open after it was killed.
    void output.catch(() => undefined);
    throw signal.reason;
  }
  const [stdout, stderr] = await output;
  if (exitCode !== 0 && !(options.allowMissingRef && exitCode === 1)) throw new GitCheckpointError(`git ${gitCommandName(args)}`, stderr.trim() || `exited with ${exitCode}`);
  return { exitCode, stdout: options.raw ? stdout : stdout.trim(), stderr: stderr.trim() };
}
