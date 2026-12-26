// GitSpace runs its own git (checkpoints, Git LFS, imports and publications, origin caches, Artifacts pushes) in
// checkouts an agent can write. Where the machine applies a command sandbox, that git runs inside the checkout's
// workspace (`checkoutGitCommand`), so what an agent plants there reaches nothing else. Where it applies none, or one
// that leaves `.git/config` and `.git/hooks` the agent's to change, this configuration keeps code they plant from running.
//
// Git reads `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` over every configuration file, the repository's included; only
// `-c` on the command line is read after them. What it cannot do: unset a key it does not name. A planted
// `filter.<driver>.clean`/`smudge`/`process` runs when git cleans or smudges a path whose attributes name that driver,
// and the drivers can't be listed ahead of time to clear them, so this doesn't stop those.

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
 */
const HARDENED: ReadonlyArray<readonly [key: string, value: string]> = [
  ['core.fsmonitor', 'false'], ['core.hooksPath', '/dev/null'], ['core.pager', 'cat'], ['protocol.ext.allow', 'never'],
];

/**
 * The environment GitSpace's own git runs with: `environment` (the machine's, then the call's own) with the `HARDENED`
 * entries first and its own `GIT_CONFIG_*` entries renumbered after them, so a setting GitSpace passes on purpose (a
 * test's `ext::` origin, a credential helper) still wins while the repository's configuration never does.
 * `core.sshCommand` is left alone: the space's ssh agent sets it in the checkout's worktree configuration
 * (`space-ssh-agent.ts`) for the fetches this git makes.
 */
export function hardenedGitEnvironment(environment: Record<string, string | undefined>): Record<string, string> {
  const defined: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) if (value !== undefined && !/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/u.test(key)) defined[key] = value;
  const given: [string, string][] = [];
  for (let index = 0; index < Number(environment.GIT_CONFIG_COUNT ?? 0); index++) {
    given.push([environment[`GIT_CONFIG_KEY_${index}`] ?? '', environment[`GIT_CONFIG_VALUE_${index}`] ?? '']);
  }
  return withGitConfig(defined, [...HARDENED, ...given]);
}

/** The git command `args` run, past the `-c <setting>` pairs before it: what an error a person reads names. */
export function gitCommandName(args: readonly string[]): string {
  let at = 0;
  while (args[at] === '-c') at += 2;
  return args[at] ?? '';
}
