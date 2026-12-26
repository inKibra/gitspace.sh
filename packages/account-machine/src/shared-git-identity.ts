import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitIdentityDocument, UserSettings } from '@gitspace/protocol';
import type { MachineOriginAccess } from '@gitspace/protocol/github';
import { checkpointRepositories, extraRepoId, type CheckoutRepository, type LocalAttachment } from '@gitspace/runtime-machine';
import { CloudSpaceAuthorityError } from './cloud-space-authority.js';
import { CloudControlError } from './cloud-runtime-client.js';
import { WORKSPACE_PAUSED_CODE } from '@gitspace/protocol/storage-breaker';
import type { GitHubCheckoutAccess } from './github-credential-helper.js';
import { commandSandbox } from '@gitspace/supervisor';
import { forEachConcurrent } from './release-objects.js';

const SSH_REWRITE = 'url.git@github.com:.insteadOf';
/** The only credential helper for github.com of a covered checkout, or of a team machine's checkout of an uncovered
 * GitHub origin (its pushes), asked per repository path. An empty value first drops the helpers configured before it:
 * a keychain or `gh` helper would answer with someone's own token, or store this one. A command sent with `github`
 * replaces it the same way (`personGitHubEnvironment`). */
export const GITHUB_HELPER = 'credential.https://github.com.helper';
export const GITHUB_HTTP_PATH = 'credential.https://github.com.useHttpPath';
/** On a team machine, whose SSH key only fetches, every GitHub address a push names goes over HTTPS, HTTPS ones too, so
 * `SSH_REWRITE` never sends a push through the key; the checkout's helper answers with the workspace holder's token. */
const PUSH_REWRITE = 'url.https://github.com/.pushInsteadOf';
const HOLDER_PUSH = ['git@github.com:', 'ssh://git@github.com/', 'https://github.com/'];
/** A team machine's SSH command: refuses what pushes over SSH (`git-receive-pack`, an LFS upload), naming the origin, and
 * runs `ssh` for everything else. Git passes the host, then the command it runs there, last. Named `ssh` so git treats
 * it as OpenSSH. */
const FETCH_ONLY_SSH = `#!/bin/sh
host=
command=
for argument; do host=$command; command=$argument; done
case $command in
  git-receive-pack\\ *|git-lfs-authenticate\\ *\\ upload|git-lfs-transfer\\ *\\ upload)
    path=\${command#* }; path=\${path% upload}; path=\${path#\\'}; path=\${path%\\'}; path=\${path#/}
    printf '%s\\n' "Pushing to $host:$path needs a person's credentials: team machines' SSH key only fetches. GitSpace pushes as the workspace's holder, with their GitHub login or token, only to GitHub." >&2
    exit 128;;
esac
exec ssh "$@"
`;
/** Checkouts routed at once: each reads its origin access from its workspace's cloud object, then runs a few `git
 *  config` processes. One at a time, Desktop's 77 checkouts took 51.6 s (2026-11-02). */
const APPLY_CONCURRENCY = 8;

export interface GitIdentityCloud {
  getGitIdentity(): Promise<GitIdentityDocument | null>;
  updateGitIdentity(input: { expectedGeneration: number; privateKey: string; publicKey: string; fingerprint: string }): Promise<GitIdentityDocument>;
}

async function generateIdentity(): Promise<{ privateKey: string; publicKey: string; fingerprint: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'gitspace-ssh-'));
  const path = join(directory, 'id_ed25519');
  try {
    const child = Bun.spawn(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'gitspace', '-f', path], { stdout: 'ignore', stderr: 'pipe' });
    if (await child.exited !== 0) throw new Error((await new Response(child.stderr).text()).trim() || 'ssh-keygen failed');
    const privateKey = await readFile(path, 'utf8');
    const publicKey = (await readFile(`${path}.pub`, 'utf8')).trim();
    const encoded = publicKey.split(/\s+/u)[1];
    if (!encoded) throw new Error('ssh-keygen returned an invalid public key');
    const fingerprint = `SHA256:${createHash('sha256').update(Buffer.from(encoded, 'base64')).digest('base64').replace(/=+$/u, '')}`;
    return { privateKey, publicKey, fingerprint };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function validIdentity(identity: GitIdentityDocument): Promise<boolean> {
  const directory = await mkdtemp(join(tmpdir(), 'gitspace-ssh-check-'));
  const path = join(directory, 'id_ed25519');
  try {
    await writeFile(path, identity.privateKey, { mode: 0o600 });
    const child = Bun.spawn(['ssh-keygen', '-y', '-f', path], { stdout: 'pipe', stderr: 'ignore' });
    const [code, derived] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    return code === 0 && derived.trim().split(/\s+/u)[1] === identity.publicKey.split(/\s+/u)[1];
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
async function git(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(['git', ...args], { stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

/** `git config args` on the checkout's own configuration, written into the file that is there. Git replaces the file,
 * and a workspace's boundary keeps the file, not its name, from being written: a new one would lose that. */
async function editConfig(repository: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const directory = join(repository, '.git');
  if (!(await lstat(directory)).isDirectory()) throw new Error(`${directory} is not a folder`);
  const lock = join(directory, 'config.lock');
  // Git's own lock, so a git writing meanwhile waits for this one as for another git.
  const held = await open(lock, 'wx', 0o600).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return null;
    throw error;
  });
  if (!held) return { code: 255, stdout: '', stderr: `could not lock config file ${join(directory, 'config')}: File exists` };
  const scratch = await mkdtemp(join(tmpdir(), 'gitspace-config-'));
  try {
    const file = await open(join(directory, 'config'), constants.O_RDWR | constants.O_NOFOLLOW);
    try {
      const edited = join(scratch, 'config');
      await writeFile(edited, await file.readFile(), { mode: 0o600 });
      const result = await git(['config', '--file', edited, ...args]);
      if (result.code !== 0) return result;
      const bytes = await readFile(edited);
      await file.write(bytes, 0, bytes.length, 0);
      await file.truncate(bytes.length);
      return result;
    } finally { await file.close(); }
  } finally {
    await held.close();
    await rm(lock, { force: true });
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Runs one `git config` write, retrying the `.git/config.lock` collision git raises when another writer (a workspace
 *  agent, the machine's own concurrent apply, a stale lock) is mid-write. */
export async function writeCheckoutConfig(repository: string, args: string[]): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const result = commandSandbox()?.applies ? await editConfig(repository, args) : await git(['-C', repository, 'config', ...args]);
    // 5: `--unset-all` found nothing to remove.
    if (result.code === 0 || (result.code === 5 && args[0] === '--unset-all')) return;
    const locked = /could not lock config file/u.test(result.stderr);
    if (!locked || attempt >= 5) throw new Error(result.stderr || `git config ${args.join(' ')} failed in ${repository}`);
    await Bun.sleep(50 * 2 ** attempt);
  }
}

/** Writes one config key, skipping when the value already matches. */
async function setConfig(repository: string, key: string, value: string): Promise<void> {
  const current = await git(['-C', repository, 'config', '--get', key]);
  if (current.code === 0 && current.stdout === value) return;
  await writeCheckoutConfig(repository, [key, value]);
}

/** Writes every value of a multi-valued key in the checkout's own config in order, skipping when they already match. */
async function setConfigValues(repository: string, key: string, values: readonly string[]): Promise<void> {
  const current = await git(['-C', repository, 'config', '--local', '--null', '--get-all', key]);
  if (current.code === 0 && current.stdout.split('\0').slice(0, -1).join('\0') === values.join('\0')) return;
  await unsetConfig(repository, key);
  for (const value of values) await writeCheckoutConfig(repository, ['--add', key, value]);
}

async function unsetConfig(repository: string, key: string): Promise<void> {
  if ((await git(['-C', repository, 'config', '--local', '--get-all', key])).code !== 0) return;
  await writeCheckoutConfig(repository, ['--unset-all', key]);
}

/** Where a checkout records the value GitSpace last wrote to each author key, so a value someone set by hand is told
 * from GitSpace's: only a value still equal to the recorded one is replaced or removed. */
const APPLIED_AUTHOR = { 'user.name': 'gitspace.appliedAuthorName', 'user.email': 'gitspace.appliedAuthorEmail' };

/** Applies `value` to the checkout's own author `key` (removing it when empty), unless the checkout holds a value
 * GitSpace did not write, which stays. With no record (a checkout from before records), a value equal to `previous`
 * (what the earlier release wrote: the machine's settings) counts as GitSpace's. */
async function applyAuthor(repository: string, key: 'user.name' | 'user.email', value: string, previous: string): Promise<void> {
  const read = async (name: string) => {
    const result = await git(['-C', repository, 'config', '--local', '--get', name]);
    return result.code === 0 ? result.stdout : null;
  };
  const [current, applied] = await Promise.all([read(key), read(APPLIED_AUTHOR[key])]);
  if (current !== null && current !== (applied ?? previous)) return;
  if (value) {
    await setConfig(repository, key, value);
    await setConfig(repository, APPLIED_AUTHOR[key], value);
  } else {
    await unsetConfig(repository, key);
    await unsetConfig(repository, APPLIED_AUTHOR[key]);
  }
}

/** `GIT_CONFIG_*` entries after those the process already carries; callers spread `process.env` first and keep them. */
function configEnvironment(entries: ReadonlyArray<readonly [string, string]>): Record<string, string> {
  const count = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  const environment: Record<string, string> = { GIT_CONFIG_COUNT: String(count + entries.length) };
  for (const [index, [key, value]] of entries.entries()) {
    environment[`GIT_CONFIG_KEY_${count + index}`] = key;
    environment[`GIT_CONFIG_VALUE_${count + index}`] = value;
  }
  return environment;
}

export class SharedGitIdentityCoordinator {
  private identity: GitIdentityDocument | null = null;
  private readonly privateKeyPath: string;
  private readonly publicKeyPath: string;
  private readonly knownHostsPath: string;
  private readonly fetchOnlySshPath: string;

  constructor(
    private readonly cloud: GitIdentityCloud,
    private readonly root: string,
    private readonly checkouts: () => readonly LocalAttachment[],
    private readonly github: GitHubCheckoutAccess,
    /** The `ssh` a workspace's git runs: it asks this machine, which uses its key for that workspace's repositories
     * alone (`serveSsh`). */
    private readonly workspaceSsh: (workspaceId: string) => Promise<string>,
  ) {
    const directory = join(root, 'git-identity');
    this.privateKeyPath = join(directory, 'id_ed25519');
    this.publicKeyPath = `${this.privateKeyPath}.pub`;
    this.knownHostsPath = join(directory, 'known_hosts');
    this.fetchOnlySshPath = join(directory, 'fetch-only', 'ssh');
  }

  /** Reads the machine's Git identity (the team's, or its owner's on a person's or bot's own machine) and materializes
   *  it when it changed; with none stored, or an invalid one, generates and stores one. Startup and every apply read it,
   *  so a machine given to someone else uses their key from its next apply. */
  async refresh(): Promise<void> {
    let identity = await this.cloud.getGitIdentity();
    if (identity && identity.fingerprint === this.identity?.fingerprint && identity.privateKey === this.identity.privateKey) return;
    if (!identity || !(await validIdentity(identity))) {
      const generated = await generateIdentity();
      try {
        identity = await this.cloud.updateGitIdentity({ expectedGeneration: identity?.generation ?? 0, ...generated });
      } catch (error) {
        if (!(error instanceof CloudSpaceAuthorityError) || error.code !== 'SETTINGS_CONFLICT') throw error;
        identity = await this.cloud.getGitIdentity();
        if (!identity || !(await validIdentity(identity))) throw new Error('Shared Git identity raced but no valid canonical identity exists');
      }
    }
    this.identity = identity;
    await this.materialize(identity);
  }

  view(): Pick<GitIdentityDocument, 'generation' | 'publicKey' | 'fingerprint' | 'updatedAt' | 'updatedBy'> | null {
    if (!this.identity) return null;
    const { generation, publicKey, fingerprint, updatedAt, updatedBy } = this.identity;
    return { generation, publicKey, fingerprint, updatedAt, updatedBy };
  }

  /** First clone has no repository config yet; use the same account identity
   *  that apply() installs for subsequent Git operations. `fetchOnly`: a team machine's, whose key never pushes. */
  gitEnvironment(repositoryUrl: string, fetchOnly = false): Record<string, string> {
    if (!this.identity) throw new Error('Shared Git identity is not initialized');
    const environment: Record<string, string> = { GIT_SSH_COMMAND: this.sshCommand(fetchOnly), GIT_TERMINAL_PROMPT: '0' };
    return repositoryUrl.startsWith('https://github.com/') ? { ...environment, ...configEnvironment([[SSH_REWRITE, 'https://github.com/']]) } : environment;
  }

  /** What a transient fetch through the `origin` of a checkout's repository (`target`: ref imports, LFS, submodules)
   *  runs with. A covered origin: HTTPS with only the repository's installation-token helper, scp-style and ssh://
   *  GitHub addresses rewritten to HTTPS, no SSH command, so LFS authenticates with git credentials rather than
   *  `git-lfs-authenticate`. Any other origin: SSH through the machine (`workspaceSsh`), fetch-only on a team machine.
   *  Never one, then the other. `submodules`: with the machine's key itself, for GitSpace's first clone of a checkout,
   *  whose submodules are other repositories. */
  async originEnvironment(checkout: LocalAttachment, target: CheckoutRepository, submodules = false): Promise<Record<string, string>> {
    const repoId = extraRepoId(checkout, target);
    const access = await this.github.access(checkout.attachment, repoId);
    if (access.kind === 'ssh') {
      const origin = await git(['-C', target.root, 'remote', 'get-url', 'origin']);
      if (origin.code !== 0) throw new Error(`The checkout's origin is unavailable: ${origin.stderr}`);
      const environment = this.gitEnvironment(origin.stdout, access.holderPush !== undefined);
      return submodules ? environment : { ...environment, GIT_SSH_COMMAND: await this.workspaceSsh(checkout.attachment.workspaceId) };
    }
    return {
      GIT_TERMINAL_PROMPT: '0',
      ...configEnvironment([
        [GITHUB_HELPER, ''], [GITHUB_HELPER, await this.github.helper(checkout.attachment, repoId)], [GITHUB_HTTP_PATH, 'true'],
        ['url.https://github.com/.insteadOf', 'git@github.com:'], ['url.https://github.com/.insteadOf', 'ssh://git@github.com/'],
      ]),
    };
  }

  /** `ssh` with the machine's key, or, `fetchOnly`, through the team machine's command that refuses pushes. */
  sshWords(fetchOnly: boolean): string[] {
    return [fetchOnly ? this.fetchOnlySshPath : 'ssh', '-i', this.privateKeyPath, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${JSON.stringify(this.knownHostsPath)} ~/.ssh/known_hosts`];
  }

  private sshCommand(fetchOnly: boolean): string {
    return this.sshWords(fetchOnly).map(word => /^[\w=-]+$/u.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`).join(' ');
  }

  private applying: Promise<void> = Promise.resolve();

  /** Applies the identity, the origin route and the author of each checkout's repositories. Every apply reads each
   *  origin's access again: a relay reconnect replays every notice topic because notices sent while it was away are
   *  lost, and a GitHub App or holder change arrives only as a `settings` notice. Calls are serialized: startup, a
   *  settings save, and a cloud settings event can all arrive together, and two `git config` writers on one repo collide
   *  on its lock. */
  apply(settings: UserSettings, checkouts?: readonly LocalAttachment[]): Promise<void> {
    const run = this.applying.then(() => this.applyNow(settings, checkouts ?? this.checkouts()));
    this.applying = run.catch(() => undefined);
    return run;
  }

  /** `APPLY_CONCURRENCY` repositories at a time; one that fails does not stop the others. A checkout of a paused
   *  workspace is skipped: it refuses every request until an administrator resumes it, so it is no failure to retry.
   *  A checkout commits as its workspace's first holder (`author`); one nobody holds as the machine's settings. An
   *  author someone set by hand in the checkout stays (`applyAuthor`). */
  private async applyNow(settings: UserSettings, checkouts: readonly LocalAttachment[]): Promise<void> {
    await this.refresh();
    const failures: string[] = [];
    const repositories = checkouts.flatMap(checkout => checkpointRepositories(checkout).map(target => ({ checkout, target })));
    await forEachConcurrent(repositories, APPLY_CONCURRENCY, async ({ checkout, target }) => {
      try {
        const { author } = await this.route(checkout, target);
        await applyAuthor(target.root, 'user.name', author ? author.name : settings.git.authorName, settings.git.authorName);
        await applyAuthor(target.root, 'user.email', author ? author.email : settings.git.authorEmail, settings.git.authorEmail);
      } catch (error) {
        if (error instanceof CloudControlError && error.code === WORKSPACE_PAUSED_CODE) return;
        failures.push(`${target.root}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    if (failures.length) throw new Error(`Git identity was not applied to ${failures.length} of ${repositories.length} checkout repositories: ${failures.slice(0, 3).join('; ')}`);
  }

  /** The origin route of one repository of a checkout: a covered origin over HTTPS with installation tokens only, any
   *  other through the machine SSH key. On a team machine (`holderPush`) that key only fetches: a GitHub origin pushes
   *  over HTTPS with the holder's token, and any other push is refused. Answers the access it applied. */
  private async route(checkout: LocalAttachment, target: CheckoutRepository): Promise<MachineOriginAccess> {
    const repository = target.root;
    const repoId = extraRepoId(checkout, target);
    const access = await this.github.access(checkout.attachment, repoId);
    if (access.kind === 'github-app') {
      // Agents' plain fetch, push and LFS reach a covered origin over HTTPS with installation tokens only.
      await unsetConfig(repository, 'core.sshCommand');
      await unsetConfig(repository, SSH_REWRITE);
      await unsetConfig(repository, PUSH_REWRITE);
      const origin = await git(['-C', repository, 'config', '--local', '--get', 'remote.origin.url']);
      const url = `https://github.com/${access.repository}.git`;
      if (origin.code === 0 && origin.stdout !== url) await writeCheckoutConfig(repository, ['remote.origin.url', url]);
      await setConfigValues(repository, GITHUB_HELPER, ['', await this.github.helper(checkout.attachment, repoId)]);
      await setConfig(repository, GITHUB_HTTP_PATH, 'true');
      return access;
    }
    await setConfig(repository, 'core.sshCommand', await this.workspaceSsh(checkout.attachment.workspaceId));
    await setConfig(repository, SSH_REWRITE, 'https://github.com/');
    if (access.holderPush?.repository) {
      await setConfigValues(repository, PUSH_REWRITE, HOLDER_PUSH);
      await setConfigValues(repository, GITHUB_HELPER, ['', await this.github.helper(checkout.attachment, repoId)]);
      await setConfig(repository, GITHUB_HTTP_PATH, 'true');
    } else {
      await unsetConfig(repository, PUSH_REWRITE);
      await unsetConfig(repository, GITHUB_HELPER);
      await unsetConfig(repository, GITHUB_HTTP_PATH);
    }
    return access;
  }

  private async materialize(identity: GitIdentityDocument): Promise<void> {
    await mkdir(join(this.root, 'git-identity', 'fetch-only'), { recursive: true, mode: 0o700 });
    await writeFile(this.fetchOnlySshPath, FETCH_ONLY_SSH, { mode: 0o700 });
    await chmod(this.fetchOnlySshPath, 0o700);
    const privateTemp = `${this.privateKeyPath}.${process.pid}.tmp`;
    const publicTemp = `${this.publicKeyPath}.${process.pid}.tmp`;
    await writeFile(privateTemp, identity.privateKey, { mode: 0o600 });
    await writeFile(publicTemp, `${identity.publicKey}\n`, { mode: 0o644 });
    // GitHub's published Ed25519 host key: https://api.github.com/meta.
    // Pin it rather than disabling host verification on fresh cloud machines.
    await writeFile(this.knownHostsPath, 'github.com,[ssh.github.com]:443 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n', { mode: 0o644 });
    await rename(privateTemp, this.privateKeyPath);
    await rename(publicTemp, this.publicKeyPath);
  }
}
