// Sends git's requests for an Artifacts address to a repository on this computer, for GitSpace's own git, which reads no
// checkout's configuration when it carries a lease.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

let applied: { folder: string; before: string | undefined } | null = null;

/** From here on `url` is `to`, for every git this process starts, over the configuration it would read. */
export function redirectArtifacts(to: string, url = 'https://artifacts.invalid/repository'): void {
  applied ??= { folder: mkdtempSync(join(tmpdir(), 'artifacts-redirect-')), before: process.env.GIT_CONFIG_GLOBAL };
  const config = join(applied.folder, 'gitconfig');
  writeFileSync(config, `[include]\n\tpath = ${JSON.stringify(applied.before ?? join(homedir(), '.gitconfig'))}\n[url ${JSON.stringify(to)}]\n\tinsteadOf = ${url}\n`);
  process.env.GIT_CONFIG_GLOBAL = config;
}

/** For the end of a test. */
export function restoreGitConfiguration(): void {
  if (!applied) return;
  rmSync(applied.folder, { recursive: true, force: true });
  if (applied.before === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = applied.before;
  applied = null;
}
