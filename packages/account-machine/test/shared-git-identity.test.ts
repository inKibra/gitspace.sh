import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import type { z } from 'zod';
import type { ControlOperation, GitIdentityDocument, UserSettings } from '@gitspace/protocol';
import { RuntimeAttachmentSchema } from '@gitspace/protocol-runtime';
import { checkpointRepositories, checkpointRepository, type LocalAttachment } from '@gitspace/runtime-machine';
import { SharedGitIdentityCoordinator, type GitIdentityCloud } from '../src/shared-git-identity.js';
import { serveSsh } from '../src/ssh-relay.js';
import { WorkspaceGateway } from '../src/workspace-gateway.js';
import { createGitHubCredentialHelper, gitPersonEnvironment, type GitHubCheckoutAccess } from '../src/github-credential-helper.js';
import { personGitHubEnvironment } from '../src/commit-attribution.js';
import { CloudControlError } from '../src/cloud-runtime-client.js';

const roots: string[] = [];
async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(['git', '-C', cwd, ...args], { stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(stderr);
  return stdout.trim();
}
class FakeGitCloud implements GitIdentityCloud {
  identity: GitIdentityDocument | null = null;
  async getGitIdentity(): Promise<GitIdentityDocument | null> { return this.identity; }
  async updateGitIdentity(input: { expectedGeneration: number; privateKey: string; publicKey: string; fingerprint: string }): Promise<GitIdentityDocument> {
    if (this.identity || input.expectedGeneration !== 0) throw new Error('conflict');
    this.identity = { generation: 1, privateKey: input.privateKey, publicKey: input.publicKey, fingerprint: input.fingerprint, updatedAt: new Date().toISOString(), updatedBy: 'machine-a' };
    return this.identity;
  }
}
/** Origins no installation covers: the account SSH key. */
const sshOrigins: GitHubCheckoutAccess = {
  access: async () => ({ kind: 'ssh' }),
  helper: () => { throw new Error('An uncovered checkout has no GitHub credential helper'); },
};
function checkout(rootPath: string, state: 'attaching' | 'ready' = 'ready', generation = 3, workspaceId = 'workspace'): LocalAttachment {
  return {
    attachment: RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId, attachmentId: 'attachment', machineId: 'machine', generation, checkout: { kind: 'shared', branch: 'main' }, state, capabilities: [], updatedAt: new Date().toISOString() }),
    rootPath, executionSecret: 'secret', prerequisitesComplete: true,
  };
}
const workspaceSsh = async (workspaceId: string) => `'/handoff/${workspaceId}/git/ssh'`;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('shared Git identity', () => {
  it('generates once, materializes securely, and applies shared author settings to repositories', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-git-identity-'));
    roots.push(root);
    const repository = join(root, 'repo');
    mkdirSync(repository, { recursive: true });
    await git(repository, 'init', '-q');
    const cloud = new FakeGitCloud();
    const coordinator = new SharedGitIdentityCoordinator(cloud, root, () => [checkout(repository)], sshOrigins, workspaceSsh);
    await coordinator.refresh();
    expect(cloud.identity?.publicKey).toStartWith('ssh-ed25519 ');
    expect(statSync(join(root, 'git-identity', 'id_ed25519')).mode & 0o777).toBe(0o600);
    const settings: UserSettings = {
      version: 1,
      revision: 1,
      onboardingComplete: true,
      profile: { displayName: 'Brad', handle: 'brad' },
      git: { authorName: 'Brad', authorEmail: 'brad@example.com' },
      defaults: { machineId: null, enterAction: 'queue', appearance: 'system' },
      updatedAt: new Date().toISOString(),
      updatedBy: 'machine-a',
    };
    await coordinator.apply(settings);
    await git(repository, 'commit', '--allow-empty', '-m', 'Verify shared author');
    expect(await git(repository, 'log', '-1', '--format=%an <%ae>')).toBe('Brad <brad@example.com>');

    const secondRoot = mkdtempSync(join(tmpdir(), 'gitspace-git-identity-second-'));
    roots.push(secondRoot);
    const second = new SharedGitIdentityCoordinator(cloud, secondRoot, () => [], sshOrigins, workspaceSsh);
    await second.refresh();
    if (!cloud.identity) throw new Error('Expected the shared Git identity to be retained');
    expect(readFileSync(join(secondRoot, 'git-identity', 'id_ed25519.pub'), 'utf8').trim()).toBe(cloud.identity.publicKey);
  });

  it('applies concurrently without colliding on the repository config lock', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-git-identity-race-'));
    roots.push(root);
    const repository = join(root, 'repo');
    mkdirSync(repository, { recursive: true });
    await git(repository, 'init', '-q');
    const coordinator = new SharedGitIdentityCoordinator(new FakeGitCloud(), root, () => [checkout(repository)], sshOrigins, workspaceSsh);
    await coordinator.refresh();
    const settings = (authorName: string): UserSettings => ({
      version: 1,
      revision: 1,
      onboardingComplete: true,
      profile: { displayName: 'Brad', handle: 'brad' },
      git: { authorName, authorEmail: 'brad@example.com' },
      defaults: { machineId: null, enterAction: 'queue', appearance: 'system' },
      updatedAt: new Date().toISOString(),
      updatedBy: 'machine-a',
    });
    // Startup, a settings save, and a cloud settings event used to race here
    // and fail with "could not lock config file .git/config: File exists".
    await Promise.all(Array.from({ length: 6 }, (_, index) => coordinator.apply(settings(`Brad ${index}`))));
    await git(repository, 'commit', '--allow-empty', '-m', 'Verify latest author');
    expect(await git(repository, 'log', '-1', '--format=%an')).toBe('Brad 5');
  });
  it('takes the key the account answers at its next apply, as when a team machine is given to a person', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-git-identity-owner-'));
    roots.push(root);
    const cloud = new FakeGitCloud();
    const coordinator = new SharedGitIdentityCoordinator(cloud, root, () => [], sshOrigins, workspaceSsh);
    await coordinator.refresh();
    const team = cloud.identity;
    if (!team) throw new Error('Expected the team key');
    // The account now answers the new owner's key, generated by another of their machines.
    const other = mkdtempSync(join(tmpdir(), 'gitspace-git-identity-owner-other-'));
    roots.push(other);
    const theirs = new FakeGitCloud();
    await new SharedGitIdentityCoordinator(theirs, other, () => [], sshOrigins, workspaceSsh).refresh();
    if (!theirs.identity) throw new Error('Expected the owner\'s key');
    cloud.identity = theirs.identity;
    const publicKeyPath = join(root, 'git-identity', 'id_ed25519.pub');
    expect(readFileSync(publicKeyPath, 'utf8').trim()).toBe(team.publicKey);
    await coordinator.apply({ version: 1, revision: 1, onboardingComplete: true, profile: { displayName: 'Ada', handle: null }, git: { authorName: '', authorEmail: '' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: new Date().toISOString(), updatedBy: 'machine-a' });
    expect(readFileSync(publicKeyPath, 'utf8').trim()).toBe(theirs.identity.publicKey);
    expect(coordinator.view()?.fingerprint).toBe(theirs.identity.fingerprint);
  });
  it('clones a pasted GitHub HTTPS address using the shared SSH key before any repository exists', async () => {
    const root = mkdtempSync(join(tmpdir(), "gitspace ssh '$identity-"));
    roots.push(root);
    const source = join(root, 'source');
    const bin = join(root, 'bin');
    mkdirSync(source);
    mkdirSync(bin);
    await git(source, 'init', '-q', '-b', 'trunk');
    writeFileSync(join(source, 'proof.txt'), 'authenticated clone\n');
    await git(source, 'add', 'proof.txt');
    await git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'Source');
    const cloud = new FakeGitCloud();
    const coordinator = new SharedGitIdentityCoordinator(cloud, root, () => [], sshOrigins, workspaceSsh);
    await coordinator.refresh();
    const ssh = join(bin, 'ssh');
    writeFileSync(ssh, `#!${process.execPath}
const args = process.argv.slice(2);
const index = args.indexOf('-i');
if (index < 0 || !args.includes('git@github.com')) process.exit(41);
const key = Bun.spawnSync(['ssh-keygen', '-y', '-f', args[index + 1]]);
if (key.exitCode !== 0 || key.stdout.toString().trim().split(' ').slice(0, 2).join(' ') !== process.env.AUTHORIZED_KEY) process.exit(42);
const child = Bun.spawn(['git-upload-pack', process.env.SOURCE_REPOSITORY], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
process.exit(await child.exited);
`);
    chmodSync(ssh, 0o755);
    const destination = join(root, 'imported');
    const child = Bun.spawn(['git', 'clone', '--', 'https://github.com/owner/private.git', destination], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_ALLOW_PROTOCOL: 'ssh',
        GIT_SSH_VARIANT: 'ssh',
        AUTHORIZED_KEY: cloud.identity!.publicKey.split(' ').slice(0, 2).join(' '),
        SOURCE_REPOSITORY: source,
        ...coordinator.gitEnvironment('https://github.com/owner/private.git'),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), new Response(child.stdout).text()]);
    expect({ code, stderr: code === 0 ? '' : stderr }).toEqual({ code: 0, stderr: '' });
    expect(readFileSync(join(destination, 'proof.txt'), 'utf8')).toBe('authenticated clone\n');
    expect(await git(destination, 'branch', '--show-current')).toBe('trunk');
  });
});

const TOKEN = 'ghs_installationTokenForOwnerRepo';
/** The person's own token, which the account answers a command's attempt with. */
const PERSON_TOKEN = 'github_pat_personTokenForOwnerRepo';
/** The workspace holder's own token, which the account answers a team machine's checkout helper with. */
const HOLDER_TOKEN = 'github_pat_holderTokenForOwnerRepo';
const NOBODY_HOLDS = 'Pushing to github.com/Owner/Repo needs a person\'s credentials: nobody holds this workspace.';
const NO_PERSON = 'Pushing to github.com/Owner/Repo needs a person\'s credentials: no person started this turn.';
const settings: UserSettings = {
  version: 1, revision: 1, onboardingComplete: true, profile: { displayName: 'Brad', handle: 'brad' },
  git: { authorName: 'Brad', authorEmail: 'brad@example.com' },
  defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: new Date().toISOString(), updatedBy: 'machine-a',
};

/** A checkout of `git@github.com:Owner/Repo.git` on a machine whose global Git config, like a developer's, has a
 *  credential store and a `gh`-style github.com helper with a personal token. The account's decision is switchable. */
async function coveredFixture() {
  const root = mkdtempSync(join(tmpdir(), 'gitspace-github-origin-'));
  roots.push(root);
  const store = join(root, 'personal-credentials');
  const global = join(root, 'global.gitconfig');
  writeFileSync(global, `[credential]\n\thelper = store --file=${store}\n[credential "https://github.com"]\n\thelper =\n\thelper = "!f() { echo username=someone; echo password=personal-token; }; f"\n`);
  const environment = { ...process.env, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  const run = async (cwd: string, args: string[], extra: Record<string, string> = {}, input?: string) => {
    const child = Bun.spawn(['git', ...args], { cwd, env: { ...environment, ...extra }, stdin: input === undefined ? 'ignore' : new Blob([input]), stdout: 'pipe', stderr: 'pipe' });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
  };
  const repository = join(root, 'checkout');
  mkdirSync(repository);
  await run(repository, ['init', '-q']);
  await run(repository, ['remote', 'add', 'origin', 'git@github.com:Owner/Repo.git']);
  /** `team`: a team machine, whose SSH key only fetches; `holder`: whether anyone holds the workspace; `author`: its first
   * holder's Git profile. */
  const state: { covered: boolean; held: LocalAttachment[]; team: boolean; holder: boolean; author: { name: string; email: string } | null } = { covered: true, held: [checkout(repository)], team: false, holder: true, author: null };
  const requests: Array<{ operation: ControlOperation; payload: Record<string, unknown> }> = [];
  const cloud = {
    async call<S extends z.ZodType>(operation: ControlOperation, payload: Record<string, unknown>, schema: S): Promise<z.output<S>> {
      requests.push({ operation, payload });
      if (operation === 'runtime.repository.originAccess' && payload.workspaceId === 'unreachable') throw new Error('The control request failed; try again');
      if (operation === 'runtime.repository.originAccess' && payload.workspaceId === 'paused') throw new CloudControlError('Storage quarantined since 2026-11-10T07:07:29.294Z: Runaway writes. Resume it to continue.', 'WORKSPACE_PAUSED');
      // A workspace's `lib` repository has its own origin, which the App covers.
      if (operation === 'runtime.repository.originAccess' && payload.repoId === 'lib') return schema.parse({ kind: 'github-app', repository: 'Owner/Lib' });
      // `offgithub`'s origin is not on GitHub.
      if (operation === 'runtime.repository.originAccess' && payload.workspaceId === 'offgithub') return schema.parse({ kind: 'ssh', author: state.author, ...state.team ? { holderPush: { repository: null } } : {} });
      if (operation === 'runtime.repository.originAccess') {
        return schema.parse(state.covered ? { kind: 'github-app', repository: 'Owner/Repo', author: state.author } : { kind: 'ssh', author: state.author, ...state.team ? { holderPush: { repository: 'Owner/Repo' } } : {} });
      }
      // By attempt: `attempt-team`'s holder connected nothing, so the account answers the installation token;
      // `attempt-uncovered` has no token at all (the account refuses it), nor has `attempt-system`, a turn no person
      // started, on a team machine's uncovered origin; any other's holder has their own.
      if (operation === 'runtime.repository.githubToken' && payload.attemptId === 'attempt-uncovered') throw new Error('A GitHub App token for someone/else needs the GitSpace App on someone');
      if (operation === 'runtime.repository.githubToken' && payload.attemptId === 'attempt-system') throw new Error(NO_PERSON);
      // Without an attempt on a team machine's uncovered origin: the holder's own token, refused when nobody holds it;
      // for git a person's process runs (`deviceId`, `principalId`), that person's.
      if (operation === 'runtime.repository.githubToken' && payload.attemptId === undefined && !state.covered && state.team) {
        if (!state.holder) throw new Error(NOBODY_HOLDS);
        const person = typeof payload.deviceId === 'string' ? payload.deviceId : typeof payload.principalId === 'string' ? payload.principalId : null;
        return schema.parse({ token: person === null ? HOLDER_TOKEN : `github_pat_${person}`, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), source: 'fine-grained' });
      }
      if (operation === 'runtime.repository.githubToken') {
        const own = payload.attemptId !== undefined && payload.attemptId !== 'attempt-team';
        return schema.parse({ token: own ? PERSON_TOKEN : TOKEN, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), source: own ? 'fine-grained' : 'installation' });
      }
      throw new Error(`Unexpected control operation ${operation}`);
    },
  };
  const gateway = await WorkspaceGateway.open(join(root, 'gateway.key'), async workspaceId => { const folder = join(root, workspaceId); mkdirSync(folder, { recursive: true }); return folder; });
  const github = createGitHubCredentialHelper(gateway, cloud, () => state.held);
  cleanups.push(() => gateway.close());
  const ssh = serveSsh(gateway, {
    repositories: async () => ['git@github.com:Owner/Repo.git', 'https://git.example.com/team/repo.git'],
    command: async (_workspaceId, { host }) => coordinator.sshWords(state.team, state.team && !host.endsWith('github.com')),
  });
  const coordinator: SharedGitIdentityCoordinator = new SharedGitIdentityCoordinator(new FakeGitCloud(), root, () => state.held, github, ssh);
  await coordinator.refresh();
  return {
    root, store, repository, state, coordinator, run, github,
    local: async (key: string) => (await run(repository, ['config', '--local', '--get-all', key])).stdout.split('\n').slice(0, -1),
    fill: (cwd: string, extra: Record<string, string> = {}) => run(cwd, ['credential', 'fill'], extra, 'protocol=https\nhost=github.com\npath=Owner/Repo.git\n\n'),
    tokenRequests: () => requests.filter(request => request.operation === 'runtime.repository.githubToken').map(request => request.payload),
    accessRequests: () => requests.filter(request => request.operation === 'runtime.repository.originAccess').map(request => request.payload),
  };
}

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? files(path) : entry.isFile() ? [path] : [];
  });
}

describe('checkout origin routes', () => {
  it('answers a command sent as its person by its attempt, for the repository git names, only while its checkout is held', async () => {
    const f = await coveredFixture();
    await f.coordinator.apply(settings);
    const [held] = f.state.held;
    if (!held) throw new Error('The fixture holds no checkout');
    const person = await f.github.attempt(held.attachment, 'attempt-7');
    if (!person) throw new Error('The account answered no token');
    const lease = { projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'attachment', generation: 3 };
    // GH_TOKEN: the holder's own token for the checkout's first repository.
    expect(personGitHubEnvironment({}, person).GH_TOKEN).toBe(PERSON_TOKEN);
    expect(f.tokenRequests()).toEqual([{ ...lease, attemptId: 'attempt-7', access: 'read' }]);
    // Git, with the command's environment, asks the command's helper, which asks by the attempt for the path git named.
    const filled = await f.fill(f.repository, personGitHubEnvironment({}, person));
    expect(filled.stdout).toContain(`password=${PERSON_TOKEN}\n`);
    expect(f.tokenRequests().at(-1)).toEqual({ ...lease, attemptId: 'attempt-7', access: 'write', repository: 'Owner/Repo' });
    // The checkout let go of: nothing.
    f.state.held = [];
    expect((await f.fill(f.repository, personGitHubEnvironment({}, person))).stdout).not.toContain('password=');
    expect(f.tokenRequests()).toHaveLength(2);
  });

  it('gives a command whose holder has no token of their own the installation token, and one with no token at all no GH_TOKEN', async () => {
    const f = await coveredFixture();
    await f.coordinator.apply(settings);
    const [held] = f.state.held;
    if (!held) throw new Error('The fixture holds no checkout');
    const team = await f.github.attempt(held.attachment, 'attempt-team');
    if (!team) throw new Error('The account answered no token');
    expect(personGitHubEnvironment({}, team).GH_TOKEN).toBe(TOKEN);
    expect((await f.fill(f.repository, personGitHubEnvironment({}, team))).stdout).toContain(`password=${TOKEN}\n`);
    const none = await f.github.attempt(held.attachment, 'attempt-uncovered');
    expect(none.token).toBeNull();
    expect(personGitHubEnvironment({}, none).GH_TOKEN).toBeUndefined();
  });

  it('reaches a covered origin only with installation tokens and an uncovered one only with the account SSH key', async () => {
    const f = await coveredFixture();
    f.state.covered = false;
    await f.coordinator.apply(settings);
    expect(await f.local('core.sshCommand')).toEqual([`'${join(f.root, 'workspace', 'git', 'ssh')}'`]);
    expect(await f.local('url.git@github.com:.insteadOf')).toEqual(['https://github.com/']);
    expect(await f.local('credential.https://github.com.helper')).toEqual([]);

    // The App now covers the repository: the same checkout keeps no SSH route and answers with installation tokens.
    f.state.covered = true;
    await f.coordinator.apply(settings);
    expect(await f.local('core.sshCommand')).toEqual([]);
    expect(await f.local('url.git@github.com:.insteadOf')).toEqual([]);
    expect(await f.local('remote.origin.url')).toEqual(['https://github.com/Owner/Repo.git']);
    expect(await f.local('credential.https://github.com.useHttpPath')).toEqual(['true']);
    expect(await f.local('user.name')).toEqual(['Brad']);
    expect((await f.run(f.repository, ['remote', 'get-url', '--push', 'origin'])).stdout.trim()).toBe('https://github.com/Owner/Repo.git');
    const filled = await f.fill(f.repository);
    expect(filled.code).toBe(0);
    expect(filled.stdout).toContain('username=x-access-token\n');
    expect(filled.stdout).toContain(`password=${TOKEN}\n`);
    // A ready checkout may push; the grant names this machine's attachment at its generation.
    expect(f.tokenRequests()).toEqual([{ projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'attachment', generation: 3, access: 'write' }]);
    // Applying again leaves the checkout as it is.
    const config = readFileSync(join(f.repository, '.git', 'config'), 'utf8');
    await f.coordinator.apply(settings);
    expect(readFileSync(join(f.repository, '.git', 'config'), 'utf8')).toBe(config);

    // Coverage removed: back to exactly the SSH route, with no helper left behind.
    f.state.covered = false;
    await f.coordinator.apply(settings);
    expect(await f.local('core.sshCommand')).toEqual([`'${join(f.root, 'workspace', 'git', 'ssh')}'`]);
    expect(await f.local('url.git@github.com:.insteadOf')).toEqual(['https://github.com/']);
    expect(await f.local('credential.https://github.com.helper')).toEqual([]);
    expect(await f.local('credential.https://github.com.useHttpPath')).toEqual([]);
  });

  it('routes every other checkout when one checkout\'s origin access cannot be read', async () => {
    const f = await coveredFixture();
    const unreachable = join(f.root, 'unreachable');
    mkdirSync(unreachable);
    await f.run(unreachable, ['init', '-q']);
    f.state.held = [checkout(unreachable, 'ready', 3, 'unreachable'), ...f.state.held];
    await expect(f.coordinator.apply(settings)).rejects.toThrow(`Git identity was not applied to 1 of 2 checkout repositories: ${unreachable}: The control request failed; try again`);
    expect(await f.local('remote.origin.url')).toEqual(['https://github.com/Owner/Repo.git']);
    expect(await f.local('user.email')).toEqual(['brad@example.com']);
  });

  it('applies to every other checkout and succeeds when one checkout belongs to a paused workspace', async () => {
    const f = await coveredFixture();
    const paused = join(f.root, 'paused');
    mkdirSync(paused);
    await f.run(paused, ['init', '-q']);
    f.state.held = [checkout(paused, 'ready', 3, 'paused'), ...f.state.held];
    // Nothing to retry: the paused workspace refuses until it is resumed.
    await f.coordinator.apply(settings);
    expect(await f.local('user.email')).toEqual(['brad@example.com']);
  });

  it('never writes an installation token to git config, a credential store or any file', async () => {
    const f = await coveredFixture();
    await f.coordinator.apply(settings);
    const filled = await f.fill(f.repository);
    expect(filled.stdout).toContain(`password=${TOKEN}\n`);
    expect(filled.stdout).not.toContain('personal-token');
    // Git hands a working credential to every configured helper to store; the checkout's helper list holds only its own.
    expect((await f.run(f.repository, ['credential', 'approve'], {}, `${filled.stdout}\n`)).code).toBe(0);
    expect(existsSync(f.store)).toBe(false);
    for (const path of files(f.root)) expect({ path, leaked: readFileSync(path, 'utf8').includes(TOKEN) }).toEqual({ path, leaked: false });
  });

  it('runs transient origin fetches of a covered checkout over HTTPS with its token, never through SSH', async () => {
    const f = await coveredFixture();
    // A checkout still being prepared: its origin is the project's SSH address and nothing was applied yet.
    f.state.held = [checkout(f.repository, 'attaching')];
    const [held] = f.state.held;
    if (!held) throw new Error('The fixture holds no checkout');
    const covered = await f.coordinator.originEnvironment(held, checkpointRepository(held));
    expect(covered.GIT_SSH_COMMAND).toBeUndefined();
    expect((await f.run(f.repository, ['remote', 'get-url', 'origin'], covered)).stdout.trim()).toBe('https://github.com/Owner/Repo.git');
    const filled = await f.fill(f.repository, covered);
    expect(filled.stdout).toContain(`password=${TOKEN}\n`);
    // Not ready yet: it may only read.
    expect(f.tokenRequests()).toEqual([expect.objectContaining({ generation: 3, access: 'read' })]);

    f.state.covered = false;
    const uncovered = await f.coordinator.originEnvironment(held, checkpointRepository(held));
    expect(uncovered.GIT_SSH_COMMAND).toBe(`'${join(f.root, 'workspace', 'git', 'ssh')}'`);
    expect(Object.values(uncovered).some(value => value.includes('git-credential-github'))).toBe(false);
  });

  it('answers only for a checkout generation this machine still holds', async () => {
    const f = await coveredFixture();
    await f.coordinator.apply(settings);
    // Reattached at a newer generation: the checkout's config still carries the old grant until it is applied again.
    f.state.held = [checkout(f.repository, 'ready', 4)];
    const refused = await f.fill(f.repository);
    expect(refused.code).not.toBe(0);
    expect(refused.stdout).not.toContain('password=');
    f.state.held = [];
    expect((await f.fill(f.repository)).stdout).not.toContain('password=');
    expect(f.tokenRequests()).toEqual([]);
  });

  it('routes each repository of a two-repository workspace in its own root, by its own origin', async () => {
    const f = await coveredFixture();
    const workspace = join(f.root, 'workspace');
    const api = join(workspace, 'api');
    const lib = join(workspace, 'lib');
    for (const [path, origin] of [[api, 'git@github.com:Owner/Repo.git'], [lib, 'git@github.com:Owner/Lib.git']]) {
      if (!path || !origin) throw new Error('A repository of the fixture has no path or origin');
      mkdirSync(path, { recursive: true });
      await f.run(path, ['init', '-q']);
      await f.run(path, ['remote', 'add', 'origin', origin]);
    }
    const held: LocalAttachment = { ...checkout(workspace), repositories: [{ repoId: 'api', path: 'api' }, { repoId: 'lib', path: 'lib' }] };
    f.state.held = [held];
    // `api` (the first) is reached with the account SSH key; `lib` is covered by the App.
    f.state.covered = false;
    await f.coordinator.apply(settings);
    const local = async (cwd: string, key: string) => (await f.run(cwd, ['config', '--local', '--get-all', key])).stdout.split('\n').slice(0, -1);
    expect(await local(api, 'core.sshCommand')).toEqual([`'${join(f.root, 'workspace', 'git', 'ssh')}'`]);
    expect(await local(api, 'remote.origin.url')).toEqual(['git@github.com:Owner/Repo.git']);
    expect(await local(api, 'credential.https://github.com.helper')).toEqual([]);
    expect(await local(api, 'user.name')).toEqual(['Brad']);
    expect(await local(lib, 'core.sshCommand')).toEqual([]);
    expect(await local(lib, 'remote.origin.url')).toEqual(['https://github.com/Owner/Lib.git']);
    expect(await local(lib, 'user.email')).toEqual(['brad@example.com']);
    // The first repository's requests name no repository, as a one-repository checkout's do. Both are routed at once.
    expect(new Set(f.accessRequests().map(request => request.repoId))).toEqual(new Set([undefined, 'lib']));

    // lib's helper asks for a token for lib's origin; a transient fetch in lib runs with lib's helper.
    expect((await f.fill(lib)).stdout).toContain(`password=${TOKEN}\n`);
    const target = checkpointRepositories(held).find(entry => entry.repo.repoId === 'lib');
    if (!target) throw new Error('The checkout has no lib repository');
    const environment = await f.coordinator.originEnvironment(held, target);
    expect(environment.GIT_SSH_COMMAND).toBeUndefined();
    expect((await f.fill(lib, environment)).stdout).toContain(`password=${TOKEN}\n`);
    const lease = { projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'attachment', generation: 3, repoId: 'lib', access: 'write' };
    expect(f.tokenRequests()).toEqual([lease, lease]);
  });
});

/** A fake `ssh` first on `PATH`: records each call's arguments, a line per call, and fails, so nothing leaves the
 * machine. */
function fakeSsh(root: string): { PATH: string; calls: () => string[] } {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const log = join(root, 'ssh-calls');
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexit 1\n`, { mode: 0o755 });
  // The machine's own SSH, which a workspace's git asks for, finds it there too.
  const PATH = `${bin}:${process.env.PATH ?? ''}`;
  const previous = process.env.PATH;
  process.env.PATH = PATH;
  cleanups.push(async () => { process.env.PATH = previous; });
  return { PATH, calls: () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').slice(0, -1) : [] };
}

const lease = { projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'attachment', generation: 3 };
/** Pushes through a proxy nothing listens on, so a push over HTTPS fails before it leaves the machine. */
const NO_NETWORK = ['-c', 'http.proxy=http://127.0.0.1:9'];

describe('team machines\' fetch-only SSH key', () => {
  it('fetches an uncovered GitHub origin with the team key, and pushes it over HTTPS with its holder\'s token', async () => {
    const f = await coveredFixture();
    f.state.covered = false;
    f.state.team = true;
    await f.coordinator.apply(settings);
    await f.run(f.repository, ['commit', '-q', '--allow-empty', '-m', 'first']);
    const ssh = fakeSsh(f.root);
    // Fetching: the origin stays SSH, reached with the team key through the fetch-only command.
    expect((await f.run(f.repository, ['remote', 'get-url', 'origin'])).stdout.trim()).toBe('git@github.com:Owner/Repo.git');
    expect((await f.run(f.repository, ['fetch', 'origin'], { PATH: ssh.PATH })).code).not.toBe(0);
    const [fetched, ...more] = ssh.calls();
    expect(more).toEqual([]);
    expect(fetched).toStartWith(`-i ${join(f.root, 'git-identity', 'id_ed25519')} `);
    expect(fetched).toEndWith(' git@github.com git-upload-pack \'Owner/Repo.git\'');
    // Pushing: over HTTPS, never through SSH, where the checkout's helper answers with the holder's own token.
    expect((await f.run(f.repository, ['remote', 'get-url', '--push', 'origin'])).stdout.trim()).toBe('https://github.com/Owner/Repo.git');
    const pushed = await f.run(f.repository, [...NO_NETWORK, 'push', 'origin', 'HEAD:main'], { PATH: ssh.PATH });
    expect(pushed.code).not.toBe(0);
    expect(pushed.stderr).toContain('https://github.com/Owner/Repo.git');
    expect(ssh.calls()).toHaveLength(1);
    const filled = await f.fill(f.repository);
    expect(filled.stdout).toContain(`password=${HOLDER_TOKEN}\n`);
    expect(f.tokenRequests()).toEqual([{ ...lease, access: 'write' }]);
  });

  it('asks for the token of the person git runs for: a terminal\'s device, a run\'s person, else no one', async () => {
    const f = await coveredFixture();
    f.state.covered = false;
    f.state.team = true;
    await f.coordinator.apply(settings);
    // A terminal opened by Ada's browser, as `createShell` starts it.
    expect((await f.fill(f.repository, gitPersonEnvironment({ deviceId: 'device-ada' }))).stdout).toContain('password=github_pat_device-ada\n');
    expect(f.tokenRequests().at(-1)).toEqual({ ...lease, access: 'write', deviceId: 'device-ada' });
    // A lifecycle or approved script run Bo asked for.
    expect((await f.fill(f.repository, gitPersonEnvironment({ principalId: 'bo' }))).stdout).toContain('password=github_pat_bo\n');
    expect(f.tokenRequests().at(-1)).toEqual({ ...lease, access: 'write', principalId: 'bo' });
    // A process nobody's request started, or a malformed value: the first holder's.
    for (const extra of [{ GITSPACE_GIT_PERSON: '' }, { GITSPACE_GIT_PERSON: 'someone' }]) {
      expect((await f.fill(f.repository, extra)).stdout).toContain(`password=${HOLDER_TOKEN}\n`);
      expect(f.tokenRequests().at(-1)).toEqual({ ...lease, access: 'write' });
    }
  });

  it('refuses a push from a workspace nobody holds, naming why', async () => {
    const f = await coveredFixture();
    f.state.covered = false;
    f.state.team = true;
    f.state.holder = false;
    await f.coordinator.apply(settings);
    const refused = await f.fill(f.repository);
    expect(refused.code).not.toBe(0);
    expect(refused.stdout).not.toContain('password=');
    expect(refused.stderr).toContain(NOBODY_HOLDS);
  });

  it('refuses a push to an origin off GitHub, naming it, and still fetches it with the team key', async () => {
    const f = await coveredFixture();
    const off = join(f.root, 'off');
    mkdirSync(off);
    await f.run(off, ['init', '-q']);
    await f.run(off, ['remote', 'add', 'origin', 'git@git.example.com:team/repo.git']);
    const held = checkout(off, 'ready', 3, 'offgithub');
    f.state.held = [held];
    f.state.team = true;
    await f.coordinator.apply(settings);
    await f.run(off, ['commit', '-q', '--allow-empty', '-m', 'first']);
    const local = async (key: string) => (await f.run(off, ['config', '--local', '--get-all', key])).stdout.split('\n').slice(0, -1);
    expect(await local('url.https://github.com/.pushInsteadOf')).toEqual([]);
    expect(await local('credential.https://github.com.helper')).toEqual([]);
    const ssh = fakeSsh(f.root);
    const pushed = await f.run(off, ['push', 'origin', 'HEAD:main'], { PATH: ssh.PATH });
    expect(pushed.code).not.toBe(0);
    expect(pushed.stderr).toContain('Pushing to git@git.example.com:team/repo.git needs a person\'s credentials: team machines\' SSH key only fetches.');
    // An ssh:// address passes its path with a leading slash; the message names the origin as the scp form does.
    const byUrl = await f.run(off, ['push', 'ssh://git@git.example.com/team/repo.git', 'HEAD:main'], { PATH: ssh.PATH });
    expect(byUrl.stderr).toContain('Pushing to git@git.example.com:team/repo.git needs a person\'s credentials');
    expect(ssh.calls()).toEqual([]);
    await f.run(off, ['fetch', 'origin'], { PATH: ssh.PATH });
    // The key the computer's own ssh configuration names is no key of the team's: none of it is read.
    expect(ssh.calls()).toEqual([expect.stringMatching(/^-F none -i .* git@git\.example\.com git-upload-pack 'team\/repo\.git'$/u)]);
    expect((await f.coordinator.originEnvironment(held, { repo: { repoId: 'origin', path: '.' }, root: off })).GIT_SSH_COMMAND).toBe((await local('core.sshCommand'))[0] ?? '');

    // A person's own machine pushes with its owner's key.
    f.state.team = false;
    await f.coordinator.apply(settings);
    await f.run(off, ['push', 'origin', 'HEAD:main'], { PATH: ssh.PATH });
    expect(ssh.calls()).toEqual([expect.anything(), expect.stringMatching(/ git@git\.example\.com git-receive-pack 'team\/repo\.git'$/u)]);
  });

  it('keeps a covered origin on installation tokens over HTTPS', async () => {
    const f = await coveredFixture();
    f.state.team = true;
    await f.coordinator.apply(settings);
    expect(await f.local('core.sshCommand')).toEqual([]);
    expect(await f.local('url.https://github.com/.pushInsteadOf')).toEqual([]);
    expect((await f.run(f.repository, ['remote', 'get-url', '--push', 'origin'])).stdout.trim()).toBe('https://github.com/Owner/Repo.git');
    expect((await f.fill(f.repository)).stdout).toContain(`password=${TOKEN}\n`);
    // Coverage removed, then restored: the holder's route comes and goes with it.
    f.state.covered = false;
    await f.coordinator.apply(settings);
    expect(await f.local('url.https://github.com/.pushInsteadOf')).toEqual(['git@github.com:', 'ssh://git@github.com/', 'https://github.com/']);
    f.state.covered = true;
    await f.coordinator.apply(settings);
    expect(await f.local('url.https://github.com/.pushInsteadOf')).toEqual([]);
    expect((await f.fill(f.repository)).stdout).toContain(`password=${TOKEN}\n`);
  });

  it('never lets a turn no person started push to an uncovered origin with the holder\'s token', async () => {
    const f = await coveredFixture();
    f.state.covered = false;
    f.state.team = true;
    await f.coordinator.apply(settings);
    const [held] = f.state.held;
    if (!held) throw new Error('The fixture holds no checkout');
    const system = await f.github.attempt(held.attachment, 'attempt-system');
    expect(system.token).toBeNull();
    const environment = personGitHubEnvironment({}, system);
    expect(environment.GH_TOKEN).toBeUndefined();
    const refused = await f.fill(f.repository, environment);
    expect(refused.code).not.toBe(0);
    expect(refused.stdout).not.toContain('password=');
    expect(refused.stderr).toContain(NO_PERSON);
    expect(f.tokenRequests().map(request => request.attemptId)).toEqual(['attempt-system', 'attempt-system']);
  });

  it('commits as the workspace\'s first holder, following each change of holder, and as the settings when nobody holds it', async () => {
    const f = await coveredFixture();
    f.state.covered = false;
    f.state.team = true;
    f.state.author = { name: 'Ada Lane', email: 'ada@example.com' };
    await f.coordinator.apply(settings);
    expect([await f.local('user.name'), await f.local('user.email')]).toEqual([['Ada Lane'], ['ada@example.com']]);
    f.state.author = { name: 'Bo Ruiz', email: 'bo@example.com' };
    await f.coordinator.apply(settings, f.state.held);
    expect([await f.local('user.name'), await f.local('user.email')]).toEqual([['Bo Ruiz'], ['bo@example.com']]);
    f.state.author = null;
    await f.coordinator.apply(settings);
    expect([await f.local('user.name'), await f.local('user.email')]).toEqual([['Brad'], ['brad@example.com']]);
    // Nobody holds it and the settings name no one: the previous holder's profile does not stay behind.
    await f.coordinator.apply({ ...settings, git: { authorName: '', authorEmail: '' } });
    expect([await f.local('user.name'), await f.local('user.email')]).toEqual([[], []]);
  });

  it('keeps an author set by hand in the checkout, and replaces only what GitSpace wrote, in a checkout from before it recorded that too', async () => {
    const f = await coveredFixture();
    const none = { ...settings, git: { authorName: '', authorEmail: '' } };
    // A person's own machine with empty settings: a name set by hand survives every apply, a holder's included.
    await f.run(f.repository, ['config', 'user.name', 'Hand Set']);
    await f.coordinator.apply(none);
    expect(await f.local('user.name')).toEqual(['Hand Set']);
    f.state.author = { name: 'Ada Lane', email: 'ada@example.com' };
    await f.coordinator.apply(none);
    expect([await f.local('user.name'), await f.local('user.email')]).toEqual([['Hand Set'], ['ada@example.com']]);
    f.state.author = null;
    await f.coordinator.apply(none);
    expect([await f.local('user.name'), await f.local('user.email')]).toEqual([['Hand Set'], []]);

    // A checkout the earlier release wrote the settings into, with no record: those values count as GitSpace's.
    const earlier = join(f.root, 'earlier');
    mkdirSync(earlier);
    await f.run(earlier, ['init', '-q']);
    await f.run(earlier, ['config', 'user.name', 'Brad']);
    await f.run(earlier, ['config', 'user.email', 'brad@example.com']);
    f.state.held = [checkout(earlier, 'ready', 3, 'earlier')];
    f.state.author = { name: 'Ada Lane', email: 'ada@example.com' };
    await f.coordinator.apply(settings);
    const local = async (key: string) => (await f.run(earlier, ['config', '--local', '--get-all', key])).stdout.split('\n').slice(0, -1);
    expect([await local('user.name'), await local('user.email')]).toEqual([['Ada Lane'], ['ada@example.com']]);
    f.state.author = null;
    await f.coordinator.apply(none);
    expect([await local('user.name'), await local('user.email'), await local('gitspace.appliedAuthorName')]).toEqual([[], [], []]);
  });
});

