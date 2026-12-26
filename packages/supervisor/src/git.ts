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
import { dirname, isAbsolute, join, relative } from 'node:path';
import { realpath } from 'node:fs/promises';
import { commandSandbox, CommandSandboxRefusal, gitScratchRoot, type SandboxGrant } from './command-sandbox.js';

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
}
/** A git that was started, its output and errors to be read. */
export type GitProcess = Bun.Subprocess<Blob | Uint8Array | ReadableStream<Uint8Array> | 'ignore', 'pipe', 'pipe'>;

function start(argv: string[], cwd: string, env: Record<string, string>, input: GitInput | undefined): GitProcess {
  return Bun.spawn(argv, { cwd, env, stdin: input === undefined ? 'ignore' : typeof input === 'string' ? new Blob([input]) : input, stdout: 'pipe', stderr: 'pipe' });
}

/** The name of a scratch folder of GitSpace's git (`mkdtemp(join(gitScratchRoot(), 'gitspace-…'))`), as git is handed it. */
const SCRATCH = /^gitspace-[a-z]+(?:-[a-z]+)*-[A-Za-z0-9]{6}$/u;

/** The scratch folders `values` name, which the git they are handed to is lent. */
async function lentFolders(values: readonly string[]): Promise<SandboxGrant[]> {
  const base = gitScratchRoot(), folders = new Set<string>();
  for (const value of values) {
    for (const part of value.split('=')) {
      const name = isAbsolute(part) ? relative(base, part).split('/')[0] : undefined;
      if (name !== undefined && SCRATCH.test(name)) folders.add(await realpath(join(base, name)).catch(() => join(base, name)));
    }
  }
  return [...folders].map(path => ({ kind: 'write', path, optional: true }));
}

/** Starts `argv`, a program of GitSpace's, for the workspace whose checkout holds `checkout`: inside its boundary, or
 * not at all where this machine applies boundaries and has none for it. */
export async function checkoutProgram(checkout: string, argv: readonly string[], options: GitOptions = {}): Promise<GitProcess> {
  const sandbox = commandSandbox();
  const { env = {}, cwd = checkout } = options;
  // `workspace` refuses a folder of no workspace, and where commands must be confined and can't be.
  const confined = sandbox?.workspace(checkout) ? await sandbox.confineGit(checkout, argv, await lentFolders([cwd, ...Object.values(env), ...argv]), cwd) : null;
  if (sandbox === null || confined === null) return start([...argv], cwd, hardenedGitEnvironment({ ...inheritedCommandEnvironment(), ...machineVariables([...PROXIES, ...NETWORK]) }, env), options.input);
  // A proxy's address can carry a login.
  const proxies = Object.entries(machineVariables(PROXIES)).filter(([, value]) => !value.includes('@'));
  return start(confined.argv, confined.cwd, hardenedGitEnvironment(
    { ...inheritedCommandEnvironment(), ...machineVariables(NETWORK), ...Object.fromEntries(proxies) }, env,
    { ...await sandbox.environment(checkout), GIT_CONFIG_GLOBAL: sandbox.gitConfiguration(checkout) ?? undefined },
  ), options.input);
}

/** Starts GitSpace's git on the workspace checkout `checkout`, inside its workspace. It gets the scratch folders its
 * arguments and environment name besides. */
export function checkoutGit(checkout: string, args: readonly string[], options: GitOptions = {}): Promise<GitProcess> {
  return checkoutProgram(checkout, ['git', ...args], options);
}

/** Starts GitSpace's git in `repository`, one GitSpace alone writes, or in none (`null`: reading a remote). Refuses a
 * folder a workspace can write, wherever the call names it. */
export async function ownGit(repository: string | null, args: readonly string[], options: GitOptions = {}): Promise<GitProcess> {
  const { env = {}, cwd = repository ?? gitScratchRoot() } = options;
  const sandbox = commandSandbox();
  const reached = [cwd, ...repository === null ? [] : [repository], ...Object.values(env), ...args].flatMap(value => value.split('=')).find(value => isAbsolute(value) && sandbox?.reaches(value));
  if (reached !== undefined) throw new CommandSandboxRefusal(`${reached} is a workspace’s to write, so GitSpace’s own git does not work there.`);
  return start(['git', ...args], cwd, hardenedGitEnvironment(
    { ...inheritedCommandEnvironment(), ...machineVariables([...PROXIES, ...NETWORK]) },
    // A folder around GitSpace's own may be a repository.
    repository === null ? { GIT_CEILING_DIRECTORIES: dirname(cwd) } : {}, env,
  ), options.input);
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
