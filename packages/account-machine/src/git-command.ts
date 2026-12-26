import { checkoutGit, gitCommandName, type GitOptions } from '@gitspace/supervisor';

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
 * reason. */
export async function runGit(checkout: string, args: string[], options: Pick<GitOptions, 'env' | 'cwd' | 'scratch'> & { input?: string; raw?: boolean; allowMissingRef?: boolean; signal?: AbortSignal } = {}): Promise<CommandResult> {
  const { signal, env, input, cwd, scratch } = options;
  signal?.throwIfAborted();
  const child = await checkoutGit(checkout, args, { env, input, cwd, scratch });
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

/** The NUL-separated fields `git check-ignore` prints for `paths`; one ending in `/` is a folder. It takes pathspecs and
 * cannot be told to take names, so a name starting with `:` is asked about as `./:name`: read as a pathspec, it would
 * fail the whole call. */
export async function checkIgnore(checkout: string, paths: readonly string[], options: Pick<GitOptions, 'env' | 'cwd' | 'scratch'> & { args?: readonly string[]; signal?: AbortSignal } = {}): Promise<string[]> {
  if (!paths.length) return [];
  const { args = [], ...run } = options;
  const { stdout } = await runGit(checkout, ['check-ignore', '-z', ...args, '--stdin'], { ...run, input: paths.map(path => `${path.startsWith(':') ? './' : ''}${path}\0`).join(''), raw: true, allowMissingRef: true });
  return stdout.split('\0').map(field => field.startsWith('./:') ? field.slice(2) : field);
}
