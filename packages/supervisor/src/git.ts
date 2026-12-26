// Every git GitSpace runs itself starts here, in one of two ways:
//
// - `checkoutGit`: on a workspace's checkout, inside that workspace's boundary. Git follows what it finds in a repository
//   (links, configuration, hooks, filters, nested repositories, borrowed objects), and all of that is the workspace's to
//   write. Where this machine applies a boundary and finds none for the checkout, it doesn't run.
// - `ownGit`: on a repository GitSpace alone writes (origin caches, object stores, scratch repositories) or on none. It
//   runs outside every boundary, so it never opens anything a workspace can write. What crosses over is a pack, as a
//   stream of bytes.
//
// Both are told a short environment: the machine's own can hold its user's logins.
import { randomUUID } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { commandSandbox, CommandSandboxRefusal, gitScratchRoot, type SandboxGrant } from './command-sandbox.js';
import { ContainedFiles } from './contained-files.js';

/** Machine variables a program run for a workspace may inherit; everything else is explicit. */
export function inheritedCommandEnvironment(): Record<string, string> {
  return machineVariables(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TERM', 'TZ', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']);
}
function machineVariables(names: readonly string[]): Record<string, string> {
  return Object.fromEntries(names.flatMap(name => { const value = process.env[name]; return value === undefined ? [] : [[name, value]]; }));
}

const PROXIES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].flatMap(name => [name, name.toLowerCase()]);
/** How this computer reaches the network, besides its proxies, and the git configuration it is started with. */
const NETWORK = ['NO_PROXY', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'GIT_SSL_CAINFO', 'GIT_SSL_CAPATH', 'GIT_SSL_NO_VERIFY', 'GIT_CONFIG_GLOBAL'];

/** `environment` with `entries` after the `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` pairs it has. Git reads them over
 * every configuration file, the repository's included. */
export function withGitConfig(environment: Record<string, string>, entries: ReadonlyArray<readonly [key: string, value: string]>): Record<string, string> {
  const count = Number(environment.GIT_CONFIG_COUNT ?? 0);
  const added: Record<string, string> = { GIT_CONFIG_COUNT: String(count + entries.length) };
  for (const [index, [key, value]] of entries.entries()) {
    added[`GIT_CONFIG_KEY_${count + index}`] = key;
    added[`GIT_CONFIG_VALUE_${count + index}`] = value;
  }
  return { ...environment, ...added };
}

/**
 * What GitSpace's own git sets over the repository's configuration:
 * - `core.fsmonitor=false`: no file-system monitor hook runs when git reads the index;
 * - `core.hooksPath=/dev/null`: no hook runs (`reference-transaction` on every ref update, `post-checkout`,
 *   `post-index-change` and the rest); none of this git commits for a person;
 * - `core.pager=cat`: no pager command;
 * - `protocol.ext.allow=never`: no `ext::` remote runs its command, whatever the repository allows.
 *
 * Git reads these over every configuration file; only `-c` on the command line is read after them. They can't unset a
 * key they don't name: a checkout's `filter.<driver>.clean` runs when git cleans a path whose attributes name that
 * driver, inside the workspace. On a machine that applies no boundary, this is what keeps most of a checkout's own
 * commands from running.
 */
const HARDENED: ReadonlyArray<readonly [key: string, value: string]> = [
  ['core.fsmonitor', 'false'], ['core.hooksPath', '/dev/null'], ['core.pager', 'cat'], ['protocol.ext.allow', 'never'],
];

/** `environments`, later ones over earlier, with the `HARDENED` entries first and their own `GIT_CONFIG_*` entries
 * renumbered after them, so a setting GitSpace passes on purpose (a credential helper) still wins while the
 * repository's configuration never does. `core.sshCommand` is left alone: a checkout names the machine's relay there. */
export function hardenedGitEnvironment(...environments: ReadonlyArray<Record<string, string | undefined>>): Record<string, string> {
  const defined: Record<string, string> = {};
  const given: [string, string][] = [];
  for (const environment of environments) {
    for (const [key, value] of Object.entries(environment)) if (value !== undefined && !/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/u.test(key)) defined[key] = value;
    for (let index = 0; index < Number(environment.GIT_CONFIG_COUNT ?? 0); index++) {
      given.push([environment[`GIT_CONFIG_KEY_${index}`] ?? '', environment[`GIT_CONFIG_VALUE_${index}`] ?? '']);
    }
  }
  return withGitConfig(defined, [...HARDENED, ...given]);
}

/** The git command `args` run, past the `-c <setting>` pairs before it: what an error a person reads names. */
export function gitCommandName(args: readonly string[]): string {
  let at = 0;
  while (args[at] === '-c') at += 2;
  return args[at] ?? '';
}

export type GitInput = string | Uint8Array | ReadableStream<Uint8Array>;
export interface GitOptions {
  /** This call's own variables, over the short environment: never the machine's (`process.env`). */
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: GitInput;
  /** Where it starts: the repository itself unless given. */
  readonly cwd?: string;
  /** The one folder outside its workspace that a checkout's git can use. */
  readonly scratch?: GitScratch;
}
/** A git that was started, its output and errors to be read. */
export type GitProcess = Bun.Subprocess<Blob | Uint8Array | ReadableStream<Uint8Array> | 'ignore', 'pipe', 'pipe'>;

/** `detached`: in a session of its own, where /dev/tty is not the terminal this process was started from. */
function start(argv: string[], cwd: string, env: Record<string, string>, input: GitInput | undefined, detached: boolean): GitProcess {
  return Bun.spawn(argv, { cwd, env, detached, stdin: input === undefined ? 'ignore' : typeof input === 'string' ? new Blob([input]) : input, stdout: 'pipe', stderr: 'pipe' });
}

/** A folder of GitSpace's own for one of its git operations. A checkout's git reaches the one its caller hands it
 * (`GitOptions.scratch`) and no other, whatever the call's arguments name: a workspace chooses the names of its files.
 * Once lent, programs the checkout names may have changed what is in it, so GitSpace works there through `files`. */
export class GitScratch {
  readonly files: ContainedFiles;
  private constructor(readonly folder: string) { this.files = new ContainedFiles(folder); }
  /** `purpose`: a word for its name. */
  static async make(purpose: string): Promise<GitScratch> {
    const folder = join(await realpath(gitScratchRoot()), `gitspace-${purpose}-${randomUUID()}`);
    await mkdir(folder, { mode: 0o700 });
    return new GitScratch(folder);
  }
  path(name: string): string { return join(this.folder, name); }
  /** Removes it with whatever is in it, which a program may still be changing. */
  remove(): Promise<void> { return new ContainedFiles(dirname(this.folder)).remove(basename(this.folder)); }
}

/** Starts `argv`, a program of GitSpace's, for the workspace whose checkout holds `checkout`: inside its boundary, or
 * not at all where this machine applies boundaries and has none for it. */
export async function checkoutProgram(checkout: string, argv: readonly string[], options: GitOptions = {}): Promise<GitProcess> {
  const sandbox = commandSandbox();
  const { env = {}, cwd = checkout } = options;
  // `workspace` refuses a folder of no workspace, and where commands must be confined and can't be.
  const lent: SandboxGrant[] = options.scratch ? [{ kind: 'write', path: options.scratch.folder }] : [];
  const confined = sandbox?.workspace(checkout) ? await sandbox.confineGit(checkout, argv, lent, cwd) : null;
  if (sandbox === null || confined === null) return start([...argv], cwd, hardenedGitEnvironment({ ...inheritedCommandEnvironment(), ...machineVariables([...PROXIES, ...NETWORK]) }, env), options.input, true);
  // A proxy's address can carry a login.
  const proxies = Object.entries(machineVariables(PROXIES)).filter(([, value]) => !value.includes('@'));
  return start(confined.argv, confined.cwd, hardenedGitEnvironment(
    { ...inheritedCommandEnvironment(), ...machineVariables(NETWORK), ...Object.fromEntries(proxies) }, env,
    { ...await sandbox.environment(checkout), GIT_CONFIG_GLOBAL: sandbox.gitConfiguration(checkout) ?? undefined },
  ), options.input, true);
}

/** Starts GitSpace's git on the workspace checkout `checkout`, inside its workspace. */
export function checkoutGit(checkout: string, args: readonly string[], options: GitOptions = {}): Promise<GitProcess> {
  return checkoutProgram(checkout, ['git', ...args], options);
}

/** Starts GitSpace's git in `repository`, one GitSpace alone writes, or in none (`null`: reading a remote). Refuses one a
 * workspace can write, and a call that names a folder of one. */
export async function ownGit(repository: string | null, args: readonly string[], options: GitOptions = {}): Promise<GitProcess> {
  const { env = {}, cwd = repository ?? gitScratchRoot() } = options;
  const sandbox = commandSandbox();
  const reached = [cwd, ...repository === null ? [] : [repository], ...Object.values(env), ...args].flatMap(value => value.split('=')).find(value => isAbsolute(value) && sandbox?.reaches(value));
  if (reached !== undefined) throw new CommandSandboxRefusal(`${reached} is a workspace’s to write, so GitSpace’s own git does not work there.`);
  return start(['git', ...args], cwd, hardenedGitEnvironment(
    { ...inheritedCommandEnvironment(), ...machineVariables([...PROXIES, ...NETWORK]) },
    // A folder around GitSpace's own may be a repository.
    repository === null ? { GIT_CEILING_DIRECTORIES: dirname(cwd) } : {}, env,
  ), options.input, false);
}

/** What a git that was started with `args` prints, once it succeeded; `signal` aborting kills it and rejects with the
 * signal's reason. */
export async function gitOutput(started: Promise<GitProcess>, args: readonly string[], signal?: AbortSignal): Promise<string> {
  const child = await started;
  const kill = () => child.kill();
  if (signal?.aborted) kill();
  signal?.addEventListener('abort', kill, { once: true });
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    signal?.throwIfAborted();
    if (code !== 0) throw new Error(`git ${gitCommandName(args)} failed: ${stderr.trim() || `exited with ${code}`}`);
    return stdout.trim();
  } finally { signal?.removeEventListener('abort', kill); }
}
