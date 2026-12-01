// An agent's command commits as the people of its turn (TEAMS-DESIGN §9): the turn's starter is the author, GitSpace the
// committer, and each commit message ends with a `Co-authored-by` trailer per other prompter and a
// `GitSpace-Conversation` trailer. The command's environment carries all of it: `GIT_AUTHOR_*` and `GIT_COMMITTER_*`,
// and a `core.hooksPath` of wrapper hooks whose `prepare-commit-msg` adds the trailers. Git runs that hook even under
// `--no-verify`. Every wrapper first runs the repository's own hook of its name, so the repository's hooks still run.
// A command sent as its person (TEAMS-DESIGN §11) also reaches GitHub as them: `GH_TOKEN` and a github.com credential
// helper that asks for their token by the command's attempt.
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimeToolDispatch } from '@gitspace/protocol-runtime';
import type { PersonGitHub } from './github-credential-helper.js';
import { GITHUB_HELPER, GITHUB_HTTP_PATH } from './shared-git-identity.js';

/** `environment` with `entries` after the `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` pairs it has. Git reads them over
 * every configuration file, the repository's included. */
function withGitConfig(environment: Record<string, string>, entries: ReadonlyArray<readonly [key: string, value: string]>): Record<string, string> {
  const count = Number(environment.GIT_CONFIG_COUNT ?? 0);
  const added: Record<string, string> = { GIT_CONFIG_COUNT: String(count + entries.length) };
  for (const [index, [key, value]] of entries.entries()) {
    added[`GIT_CONFIG_KEY_${count + index}`] = key;
    added[`GIT_CONFIG_VALUE_${count + index}`] = value;
  }
  return { ...environment, ...added };
}

/**
 * `environment` for a command that reaches GitHub as its person: `GH_TOKEN` when their own token reaches the
 * checkout's first repository (`gh` uses it), and, for git, a github.com credential helper that asks for their token by
 * the command's attempt for the repository git names. An empty helper value first drops every helper configured before
 * it, the checkout's installation-token helper and any keychain or `gh` helper included.
 */
export function personGitHubEnvironment(environment: Record<string, string>, github: PersonGitHub): Record<string, string> {
  return withGitConfig({ ...environment, ...(github.token === null ? {} : { GH_TOKEN: github.token }) }, [[GITHUB_HELPER, ''], [GITHUB_HELPER, github.helper], [GITHUB_HTTP_PATH, 'true']]);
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

/** Writes the wrapper hooks into `directory` and returns it. Each start writes them again, so a release's wrapper
 * replaces the last one's. */
export async function installCommitHooks(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await Promise.all(HOOKS.map(async hook => {
    const path = join(directory, hook);
    await writeFile(path, WRAPPER, { mode: 0o755 });
    await chmod(path, 0o755);
  }));
  return directory;
}

/**
 * `environment` with the dispatch's commit attribution: its `principal` as author when they have a Git identity, GitSpace
 * as committer, and the trailers through the wrapper hooks in `hooks`. A dispatch with no `principal` (a turn the system
 * started, or a cloud older than attribution) leaves it unchanged, so its commits keep the checkout's identity.
 */
export function commitAttributionEnvironment(dispatch: Pick<RuntimeToolDispatch, 'principal' | 'coAuthors' | 'conversationId'>, environment: Record<string, string>, hooks: string): Record<string, string> {
  const { principal } = dispatch;
  if (!principal) return environment;
  const trailers = (dispatch.coAuthors ?? []).flatMap(person => person.git ? [`Co-authored-by: ${person.git.name} <${person.git.email}>`] : []);
  trailers.push(`GitSpace-Conversation: ${dispatch.conversationId}`);
  const count = Number(environment.GIT_CONFIG_COUNT ?? 0);
  return {
    ...withGitConfig(environment, [['core.hooksPath', hooks]]),
    ...(principal.git ? { GIT_AUTHOR_NAME: principal.git.name, GIT_AUTHOR_EMAIL: principal.git.email } : {}),
    GIT_COMMITTER_NAME: COMMITTER.name, GIT_COMMITTER_EMAIL: COMMITTER.email,
    GITSPACE_GIT_CONFIG_COUNT: String(count), GITSPACE_COMMIT_TRAILERS: trailers.join('\n'),
  };
}
