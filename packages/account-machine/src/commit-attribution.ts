// An agent's command commits as the people of its turn (TEAMS-DESIGN §9): the turn's starter is the author, GitSpace the
// committer, and each commit message ends with a `Co-authored-by` trailer per other prompter and a
// `GitSpace-Conversation` trailer. The command's environment carries all of it: `GIT_AUTHOR_*` and `GIT_COMMITTER_*`,
// and a `core.hooksPath` of wrapper hooks whose `prepare-commit-msg` adds the trailers. Git runs that hook even under
// `--no-verify`. Every wrapper first runs the repository's own hook of its name, so the repository's hooks still run.
// A command sent with `github` (TEAMS-DESIGN §11) reaches GitHub with its holder's token, else the team's installation
// token: `GH_TOKEN` and a github.com credential helper that asks for a token by the command's attempt.
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimeToolDispatch } from '@gitspace/protocol-runtime';
import type { PersonGitHub } from './github-credential-helper.js';
import { GITHUB_HELPER, GITHUB_HTTP_PATH } from './shared-git-identity.js';
import { withGitConfig } from '@gitspace/supervisor';

/**
 * `environment` for a command sent with `github`: `GH_TOKEN`, the token the account answered for the checkout's first
 * repository (`gh` uses it), when it answered one, and, for git, a github.com credential helper that asks by the
 * command's attempt for the repository git names. An empty helper value first drops every helper configured before it,
 * the checkout's own helper (installation token, or a team machine's holder's) and any keychain or `gh` helper
 * included, so a command with no token of its own never pushes with them.
 */
export function personGitHubEnvironment(environment: Record<string, string>, github: PersonGitHub): Record<string, string> {
  return withGitConfig(github.token === null ? environment : { ...environment, GH_TOKEN: github.token }, [[GITHUB_HELPER, ''], [GITHUB_HELPER, github.helper], [GITHUB_HTTP_PATH, 'true']]);
}

/** The committer of every attributed commit. */
const COMMITTER = { name: 'GitSpace', email: 'agent@gitspace.sh' };

/** The hooks Git runs in a working repository (githooks(5)). Server-side hooks are left out: Git drops `GIT_CONFIG_*`
 * when it runs another repository's receive-pack, so they never reach these wrappers. */
const HOOKS = [
  'applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit',
  'pre-rebase', 'post-checkout', 'post-merge', 'pre-push', 'reference-transaction', 'post-rewrite', 'sendemail-validate', 'fsmonitor-watchman',
  'post-index-change', 'pre-auto-gc', 'p4-changelist', 'p4-prepare-changelist', 'p4-post-changelist', 'p4-pre-submit',
];

/** One wrapper, named for its hook. `GITSPACE_GIT_CONFIG_COUNT` is the `GIT_CONFIG_COUNT` before the wrappers' own
 * `core.hooksPath` entry, so Git names the repository's hook path without it. `GITSPACE_COMMIT_TRAILERS` holds one
 * trailer per line. */
const WRAPPER = `#!/bin/sh
# GitSpace: runs the repository's own hook, then (prepare-commit-msg) adds the turn's trailers to the message.
hook=\${0##*/}
own=$(GIT_CONFIG_COUNT="\${GITSPACE_GIT_CONFIG_COUNT:-0}" git rev-parse --git-path "hooks/$hook") || exit
if [ "$hook" != prepare-commit-msg ]; then
  if [ -x "$own" ]; then exec "$own" "$@"; fi
  exit 0
fi
if [ -x "$own" ]; then "$own" "$@" || exit; fi
message=$1
set --
while IFS= read -r trailer; do
  if [ -n "$trailer" ]; then set -- "$@" --trailer "$trailer"; fi
done <<EOF
$GITSPACE_COMMIT_TRAILERS
EOF
exec git interpret-trailers --in-place --if-exists addIfDifferent "$@" "$message"
`;

/** The wrapper set's directory under the hooks root is named for a digest of the hook names and the wrapper, so a
 * release with other hooks or another wrapper installs into a directory of its own. */
const SET = createHash('sha256').update(JSON.stringify({ hooks: HOOKS, wrapper: WRAPPER })).digest('hex').slice(0, 32);
const WRAPPER_BYTES = Buffer.from(WRAPPER);
/** The set's directory and each hook: readable and runnable, writable by no one. */
const READ_ONLY = 0o555;
/** Differences a `commit_hooks_replaced` event lists; it counts the rest (`moreDifferences`). */
const LOGGED_DIFFERENCES = 10;

/**
 * GitSpace's wrapper hooks, the `core.hooksPath` of every attributed agent command. Without a command
 * sandbox agent commands can write wherever GitSpace can, and a hook planted beside the wrappers would run for every
 * agent git command in every workspace on the machine; a sandbox only lets them read it. The set lives in a read-only directory named for its digest, and
 * `verified` compares that directory with the set before each command that names it, replacing it on any difference.
 * Without a sandbox, same-user code can still make the directory writable and change it between that check and the
 * command.
 */
export class CommitHooks {
  /** The directory `core.hooksPath` names. */
  readonly directory: string;
  #checks: Promise<unknown> = Promise.resolve();

  private constructor(private readonly root: string) {
    this.directory = join(root, SET);
  }

  /** The set under `root`, which holds nothing else afterwards: other releases' sets, an earlier layout's hooks and
   * interrupted installs are removed. A set left by an earlier start is kept when it is intact. */
  static async install(root: string): Promise<CommitHooks> {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await Promise.all((await readdir(root)).filter(entry => entry !== SET).map(entry => remove(join(root, entry))));
    const hooks = new CommitHooks(root);
    await hooks.#check(false);
    return hooks;
  }

  /** The directory, once it holds exactly the set: every hook a regular read-only file with the wrapper's bytes, the
   * directory read-only, nothing else in it. Any other directory is moved aside and a fresh set takes its place before
   * this resolves, and `commit_hooks_replaced` goes to the machine log with the differences found. Checks run one at a
   * time. */
  verified(): Promise<string> {
    const check = this.#checks.then(() => this.#check(true));
    this.#checks = check.catch(() => undefined);
    return check;
  }

  async #check(reportMissing: boolean): Promise<string> {
    const differences = await differencesFromSet(this.directory);
    if (differences.length === 0) return this.directory;
    if (differences[0] !== 'missing' || reportMissing) {
      const more = differences.length - LOGGED_DIFFERENCES;
      console.error(JSON.stringify({ event: 'commit_hooks_replaced', directory: this.directory, differences: differences.slice(0, LOGGED_DIFFERENCES), ...(more > 0 ? { moreDifferences: more } : {}) }));
    }
    const staging = await mkdtemp(join(this.root, '.staging-'));
    await Promise.all(HOOKS.map(async hook => {
      const path = join(staging, hook);
      await writeFile(path, WRAPPER, { mode: READ_ONLY });
      await chmod(path, READ_ONLY);
    }));
    // macOS refuses to rename a directory its owner cannot write (EACCES), where Linux allows it: each directory is
    // writable while it moves, and the set is made read-only once it is in place.
    const aside = join(this.root, `.discarded-${randomUUID()}`);
    const moved = await chmod(this.directory, 0o700).then(() => rename(this.directory, aside)).then(() => true, (error: unknown) => {
      if (missing(error)) return false;
      throw error;
    });
    await rename(staging, this.directory);
    await chmod(this.directory, READ_ONLY);
    if (moved) await remove(aside);
    return this.directory;
  }
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** How `directory` differs from the wrapper set: `missing` or `not a directory` alone; otherwise its mode, each extra
 * entry, and each hook missing, not a regular file, unreadable, or of another mode or content. None when it is the set. */
async function differencesFromSet(directory: string): Promise<string[]> {
  const stats = await lstat(directory).catch((error: unknown) => {
    if (missing(error)) return null;
    throw error;
  });
  if (!stats) return ['missing'];
  if (!stats.isDirectory()) return ['not a directory'];
  const differences: string[] = [];
  if ((stats.mode & 0o7777) !== READ_ONLY) differences.push(`directory mode ${(stats.mode & 0o7777).toString(8)}`);
  const entries = await readdir(directory).catch((error: unknown) => {
    differences.push(`unreadable: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
  if (entries === null) return differences;
  for (const entry of entries) if (!HOOKS.includes(entry)) differences.push(`extra ${entry}`);
  const hooks = await Promise.all(HOOKS.map(async (hook): Promise<string[]> => {
    if (!entries.includes(hook)) return [`${hook} missing`];
    const path = join(directory, hook);
    try {
      const file = await lstat(path);
      if (!file.isFile()) return [`${hook} not a regular file`];
      const found: string[] = [];
      if ((file.mode & 0o7777) !== READ_ONLY) found.push(`${hook} mode ${(file.mode & 0o7777).toString(8)}`);
      if (file.size !== WRAPPER_BYTES.length || !(await readFile(path)).equals(WRAPPER_BYTES)) found.push(`${hook} content`);
      return found;
    } catch (error) {
      return [`${hook} unreadable: ${error instanceof Error ? error.message : String(error)}`];
    }
  }));
  return [...differences, ...hooks.flat()];
}

/** Removes `path`, making each directory under it writable first: the sets are read-only. */
async function remove(path: string): Promise<void> {
  const stats = await lstat(path).catch((error: unknown) => {
    if (missing(error)) return null;
    throw error;
  });
  if (stats?.isDirectory()) {
    await chmod(path, 0o700);
    await Promise.all((await readdir(path)).map(entry => remove(join(path, entry))));
  }
  await rm(path, { recursive: true, force: true });
}

/**
 * `environment` with the dispatch's commit attribution: its `principal` as author when they have a Git identity, GitSpace
 * as committer, and the trailers through the wrapper hooks of `hooks`, verified first (`CommitHooks.verified`). A
 * dispatch with no `principal` (a turn the system started, or a cloud older than attribution) leaves it unchanged, so
 * its commits keep the checkout's identity.
 */
export async function commitAttributionEnvironment(dispatch: Pick<RuntimeToolDispatch, 'principal' | 'coAuthors' | 'conversationId'>, environment: Record<string, string>, hooks: CommitHooks): Promise<Record<string, string>> {
  const { principal } = dispatch;
  if (!principal) return environment;
  const trailers = (dispatch.coAuthors ?? []).flatMap(person => person.git ? [`Co-authored-by: ${person.git.name} <${person.git.email}>`] : []);
  trailers.push(`GitSpace-Conversation: ${dispatch.conversationId}`);
  const count = Number(environment.GIT_CONFIG_COUNT ?? 0);
  return {
    ...withGitConfig(environment, [['core.hooksPath', await hooks.verified()]]),
    ...(principal.git ? { GIT_AUTHOR_NAME: principal.git.name, GIT_AUTHOR_EMAIL: principal.git.email } : {}),
    GIT_COMMITTER_NAME: COMMITTER.name, GIT_COMMITTER_EMAIL: COMMITTER.email,
    GITSPACE_GIT_CONFIG_COUNT: String(count), GITSPACE_COMMIT_TRAILERS: trailers.join('\n'),
  };
}
