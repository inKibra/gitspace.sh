import { gitCommandName, hardenedGitEnvironment } from './git-hardening.js';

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

/** Runs git; `signal` aborting kills it and rejects with the signal's reason. */
export async function runGit(repositoryPath: string, args: string[], options: { env?: Record<string, string>; input?: string; raw?: boolean; allowMissingRef?: boolean; signal?: AbortSignal } = {}): Promise<CommandResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  const child = Bun.spawn(['git', ...args], {
    cwd: repositoryPath,
    env: hardenedGitEnvironment({ ...Bun.env, ...options.env }),
    stdin: options.input === undefined ? 'ignore' : new Blob([options.input]),
    stdout: 'pipe',
    stderr: 'pipe',
  });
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
export async function checkIgnore(directory: string, paths: readonly string[], options: { args?: readonly string[]; env?: Record<string, string>; signal?: AbortSignal } = {}): Promise<string[]> {
  if (!paths.length) return [];
  const { args = [], env, signal } = options;
  const { stdout } = await runGit(directory, ['check-ignore', '-z', ...args, '--stdin'], { env, signal, input: paths.map(path => `${path.startsWith(':') ? './' : ''}${path}\0`).join(''), raw: true, allowMissingRef: true });
  return stdout.split('\0').map(field => field.startsWith('./:') ? field.slice(2) : field);
}
