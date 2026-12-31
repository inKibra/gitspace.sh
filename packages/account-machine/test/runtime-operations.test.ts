import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeAttachmentSchema, RuntimeToolDispatchSchema, RuntimeToolResultSchema } from '@gitspace/protocol-runtime';
import type { LifecycleRun, LifecycleRunRequest } from '@gitspace/protocol-environment';
import { ExecutorJournal, MachineExecutor, runSupervisorCommand, workspaceCommandEnvironment } from '@gitspace/runtime-machine';
import { machineOperationalTools } from '../src/runtime-operations.js';
import { CommitHooks } from '../src/commit-attribution.js';
import { ArtifactsGitRemote, type ArtifactsRepositoryBinding } from '../src/artifacts-git-remote.js';
import { artifactsRepositoryOf } from '@gitspace/protocol/workspace-repositories';
import { daemonClientForProject } from '@gitspace/supervisor';

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd, env: { ...Bun.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

const unexpected = (): never => { throw new Error('Unexpected dependency access'); };

test('a cache accepts the human run the account authorized, including interactive and cloud destruction runs, as the person who asked for it', async () => {
  const run: LifecycleRun = {
    id: 'run', projectId: 'project', spaceId: 'workspace', phase: 'cloud/destroy', status: 'accepted', profile: 'base', machineId: 'machine', generation: 1,
    executionHashes: [], terminalName: null, results: [], output: '', exitCode: null, startedAt: new Date().toISOString(), finishedAt: null,
    deadlineAt: new Date(Date.now() + 60_000).toISOString(), cancelRequestedAt: null, failure: null, incidents: [],
  };
  const accepted: Array<{ spaceId: string; request: LifecycleRunRequest; principalId: string | null | undefined }> = [];
  const operations = machineOperationalTools({
    environments: { async acceptRun(spaceId, request, _local, principalId) { accepted.push({ spaceId, request, principalId }); return run; } },
    get services() { return unexpected(); }, get reportProcessExit() { return unexpected(); }, get authority() { return unexpected(); }, environmentRevision: async () => null,
    get mcp() { return unexpected(); }, get gitRemote() { return unexpected(); }, get originEnvironment() { return unexpected(); }, get commitHooks() { return unexpected(); }, get github() { return unexpected(); }, get shells() { return unexpected(); },
    get scriptSecrets() { return unexpected(); }, get scriptUnlock() { return unexpected(); },
    get scriptPrompts() { return unexpected(); },
  });
  const attachment = RuntimeAttachmentSchema.parse({
    projectId: 'project', workspaceId: 'workspace', attachmentId: 'cache', machineId: 'machine',
    generation: 1, ownershipGeneration: 1, role: 'cache', checkout: { kind: 'shared', branch: 'main' },
    state: 'ready', capabilities: [], updatedAt: new Date().toISOString(),
  });
  const local = { attachment, rootPath: '/cache', executionSecret: 'secret', prerequisitesComplete: true };
  for (const args of [{ runId: 'destroy', phase: 'cloud/destroy', on: 'machine' }, { runId: 'login', phase: 'machine/prepare', interactive: true, on: 'machine' }]) {
    const dispatch = RuntimeToolDispatchSchema.parse({
      version: 1, projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'cache',
      generation: 1, conversationId: 'conversation', conversationKind: 'main', taskId: 'task', requestId: args.runId,
      attemptId: args.runId, tool: 'lifecycle', args, deadlineAt: new Date(Date.now() + 30_000).toISOString(), replay: 'unsafe',
      ...(args.runId === 'login' ? { principal: { principalId: 'p-rina', git: null } } : {}),
    });
    expect(await operations.lifecycle!(dispatch, local, new AbortController().signal)).toEqual([{ type: 'text', text: JSON.stringify(run) }]);
  }
  expect(accepted).toEqual([
    { spaceId: 'workspace', request: { runId: 'destroy', phase: 'cloud/destroy' }, principalId: null },
    { spaceId: 'workspace', request: { runId: 'login', phase: 'machine/prepare', interactive: true }, principalId: 'p-rina' },
  ]);
});

test('import_ref publishes the origin ref the base checkout fetched, leaving its HEAD and refs as they were', async () => {
  const root = mkdtempSync(join(tmpdir(), 'import-ref-'));
  try {
    const origin = join(root, 'origin');
    git(root, 'init', '-q', '-b', 'main', origin);
    writeFileSync(join(origin, 'a.txt'), 'main');
    git(origin, 'add', '.'); git(origin, 'commit', '-qm', 'main');
    git(root, 'clone', '-q', origin, 'base');
    const base = join(root, 'base');
    // The branch exists only on the origin, as `staging` did for Northwind.
    git(origin, 'checkout', '-qb', 'staging');
    writeFileSync(join(origin, 'a.txt'), 'staging');
    git(origin, 'commit', '-qam', 'staging');
    const staging = git(origin, 'rev-parse', 'HEAD');
    const head = git(base, 'rev-parse', 'HEAD');
    const before = git(base, 'for-each-ref', '--format=%(refname)');
    const published: Array<{ ref: string; commit: string; repository: string }> = [];
    const operations = machineOperationalTools({
      get environments() { return unexpected(); }, get services() { return unexpected(); }, get reportProcessExit() { return unexpected(); }, get authority() { return unexpected(); }, environmentRevision: async () => null, get mcp() { return unexpected(); },
      gitRemote: { async publishRef(input) { published.push({ ref: input.ref, commit: input.commit, repository: input.binding.repository }); } },
      originEnvironment: async () => ({}), get commitHooks() { return unexpected(); }, get github() { return unexpected(); }, get shells() { return unexpected(); },
      get scriptSecrets() { return unexpected(); }, get scriptUnlock() { return unexpected(); },
      get scriptPrompts() { return unexpected(); },
    });
    const attachment = RuntimeAttachmentSchema.parse({
      projectId: 'project', workspaceId: 'project', attachmentId: 'cache', machineId: 'machine', generation: 1, ownershipGeneration: 1, role: 'cache',
      checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: [], updatedAt: new Date().toISOString(),
    });
    const dispatch = (workspaceId: string, ref: string) => RuntimeToolDispatchSchema.parse({
      version: 1, projectId: 'project', workspaceId, machineId: 'machine', attachmentId: 'cache', generation: 1, conversationId: 'c', conversationKind: 'main',
      taskId: 't', requestId: 'r', attemptId: 'import:staging', tool: 'import_ref', args: { ref }, deadlineAt: new Date(Date.now() + 30_000).toISOString(), replay: 'unsafe',
    });
    const local = { attachment, rootPath: base, executionSecret: 'secret', prerequisitesComplete: true };
    const result = await operations.import_ref!(dispatch('project', 'refs/heads/staging'), local, new AbortController().signal);
    expect(result).toEqual([{ type: 'text', text: JSON.stringify({ ref: 'refs/heads/staging', commit: staging }) }]);
    expect(published).toEqual([{ ref: 'refs/heads/staging', commit: staging, repository: 'project-project' }]);
    expect(git(base, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(base, 'for-each-ref', '--format=%(refname)')).toBe(before);
    // Another workspace's checkout is not the project's base and never publishes to the project repository.
    await expect(operations.import_ref!(dispatch('other', 'refs/heads/staging'), local, new AbortController().signal)).rejects.toThrow('project base checkout');
    expect(published).toHaveLength(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('publish_commit publishes a commit to the workspace repository, fetching it by id only when the checkout lacks it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'publish-commit-'));
  try {
    const origin = join(root, 'origin');
    git(root, 'init', '-q', '-b', 'main', origin);
    writeFileSync(join(origin, 'a.txt'), 'base');
    git(origin, 'add', '.'); git(origin, 'commit', '-qm', 'base');
    const base = git(origin, 'rev-parse', 'HEAD');
    writeFileSync(join(origin, 'a.txt'), 'head');
    git(origin, 'commit', '-qam', 'head');
    const head = git(origin, 'rev-parse', 'HEAD');
    // A checkout copied in from its tip: the merge base the guide compares against is not in it.
    git(root, 'clone', '-q', '--depth=1', `file://${origin}`, 'checkout');
    const checkout = join(root, 'checkout');
    // The workspace's Artifacts repository stand-in, holding only the checkout's HEAD.
    const artifacts = join(root, 'artifacts.git');
    git(root, 'init', '-q', '--bare', artifacts);
    git(artifacts, 'config', 'receive.shallowUpdate', 'true');
    git(checkout, 'config', `url.${artifacts}.insteadOf`, 'https://artifacts.invalid/repository');
    git(checkout, 'push', '-q', artifacts, `${head}:refs/heads/main`);
    const repositories = new Set<string>();
    const gitRemote = new ArtifactsGitRemote({ credentials: async binding => {
      repositories.add(binding.repository);
      return { remote: 'https://artifacts.invalid/repository', plaintext: 'offline', expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
    } });
    let originReads = 0;
    const operations = machineOperationalTools({
      get environments() { return unexpected(); }, get services() { return unexpected(); }, get reportProcessExit() { return unexpected(); }, get authority() { return unexpected(); }, environmentRevision: async () => null, get mcp() { return unexpected(); },
      gitRemote, originEnvironment: async () => { originReads++; return {}; }, get commitHooks() { return unexpected(); }, get github() { return unexpected(); }, get shells() { return unexpected(); },
      get scriptSecrets() { return unexpected(); }, get scriptUnlock() { return unexpected(); },
      get scriptPrompts() { return unexpected(); },
    });
    const attachment = RuntimeAttachmentSchema.parse({
      projectId: 'project', workspaceId: 'workspace', attachmentId: 'cache', machineId: 'machine', generation: 1, ownershipGeneration: 1, role: 'cache',
      checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: [], updatedAt: new Date().toISOString(),
    });
    const publish = (commit: string, rootPath = checkout) => operations.publish_commit!(RuntimeToolDispatchSchema.parse({
      version: 1, projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'cache', generation: 1, conversationId: 'c', conversationKind: 'main',
      taskId: 't', requestId: 'r', attemptId: `publish:${commit}`, tool: 'publish_commit', args: { commit }, deadlineAt: new Date(Date.now() + 30_000).toISOString(), replay: 'unsafe',
    }), { attachment, rootPath, executionSecret: 'secret', prerequisitesComplete: true }, new AbortController().signal);
    const refs = git(checkout, 'for-each-ref', '--format=%(refname)');

    expect(await publish(base)).toEqual([{ type: 'text', text: JSON.stringify({ ref: `refs/gitspace/commits/${base}`, commit: base }) }]);
    expect(originReads).toBe(1);
    expect(repositories).toEqual(new Set(['workspace-workspace']));
    expect(git(artifacts, 'rev-parse', `refs/gitspace/commits/${base}`)).toBe(base);
    expect(git(artifacts, 'rev-parse', `${base}^{tree}`)).toBe(git(origin, 'rev-parse', `${base}^{tree}`));
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(checkout, 'for-each-ref', '--format=%(refname)')).toBe(refs);

    // A commit the checkout holds is published without asking its origin.
    await publish(head);
    expect(originReads).toBe(1);
    expect(git(artifacts, 'rev-parse', `refs/gitspace/commits/${head}`)).toBe(head);

    // Published again: the remote ref already names it, so nothing is fetched or pushed (the remote now refuses pushes).
    const hook = join(artifacts, 'hooks/pre-receive');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n'); chmodSync(hook, 0o755);
    await publish(base);
    expect(originReads).toBe(1);

    const absent = 'f'.repeat(40);
    await expect(publish(absent)).rejects.toThrow(`Commit ${absent} is not in this checkout and its origin did not serve it`);

    // A full-history checkout lacking a commit fetches it without a depth and stays full-history.
    git(root, 'clone', '-q', origin, 'full');
    const full = join(root, 'full');
    git(origin, 'checkout', '-qb', 'side');
    writeFileSync(join(origin, 'a.txt'), 'side');
    git(origin, 'commit', '-qam', 'side');
    const side = git(origin, 'rev-parse', 'HEAD');
    git(origin, 'checkout', '-q', 'main');
    const fullArtifacts = join(root, 'full-artifacts.git');
    git(root, 'init', '-q', '--bare', fullArtifacts);
    git(fullArtifacts, 'config', 'receive.shallowUpdate', 'true');
    git(full, 'config', `url.${fullArtifacts}.insteadOf`, 'https://artifacts.invalid/repository');
    git(full, 'push', '-q', fullArtifacts, `${head}:refs/heads/main`);
    await publish(side, full);
    // The third origin read: the unfetchable commit above asked once too.
    expect(originReads).toBe(3);
    expect(git(full, 'rev-parse', '--is-shallow-repository')).toBe('false');
    expect(git(fullArtifacts, 'rev-parse', `refs/gitspace/commits/${side}`)).toBe(side);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('publish_commit runs git in the first repository\'s root, not the workspace folder above it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'publish-mount-'));
  try {
    // A workspace folder holding two repositories: it is no repository itself.
    const workspace = join(root, 'workspace');
    git(root, 'init', '-q', '-b', 'main', join(workspace, 'web'));
    git(root, 'init', '-q', '-b', 'main', join(workspace, 'api'));
    writeFileSync(join(workspace, 'web', 'a.txt'), 'web');
    git(join(workspace, 'web'), 'add', '.'); git(join(workspace, 'web'), 'commit', '-qm', 'web');
    const commit = git(join(workspace, 'web'), 'rev-parse', 'HEAD');
    const published: string[] = [];
    const operations = machineOperationalTools({
      get environments() { return unexpected(); }, get services() { return unexpected(); }, get reportProcessExit() { return unexpected(); }, get authority() { return unexpected(); }, environmentRevision: async () => null, get mcp() { return unexpected(); },
      gitRemote: { async publishRef(input) { published.push(input.repositoryPath); } },
      get originEnvironment() { return unexpected(); }, get commitHooks() { return unexpected(); }, get github() { return unexpected(); }, get shells() { return unexpected(); },
      get scriptSecrets() { return unexpected(); }, get scriptUnlock() { return unexpected(); },
      get scriptPrompts() { return unexpected(); },
    });
    const attachment = RuntimeAttachmentSchema.parse({
      projectId: 'project', workspaceId: 'workspace', attachmentId: 'cache', machineId: 'machine', generation: 1, ownershipGeneration: 1, role: 'cache',
      checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: [], updatedAt: new Date().toISOString(),
    });
    const dispatch = RuntimeToolDispatchSchema.parse({
      version: 1, projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'cache', generation: 1, conversationId: 'c', conversationKind: 'main',
      taskId: 't', requestId: 'r', attemptId: 'publish:web', tool: 'publish_commit', args: { commit }, deadlineAt: new Date(Date.now() + 30_000).toISOString(), replay: 'unsafe',
    });
    const local = { attachment, rootPath: workspace, executionSecret: 'secret', prerequisitesComplete: true, repositories: [{ repoId: 'web', path: 'web' }, { repoId: 'api', path: 'api' }] };
    // The commit is in `web`, so it is published without reaching the origin.
    await operations.publish_commit!(dispatch, local, new AbortController().signal);
    expect(published).toEqual([join(workspace, 'web')]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('import_ref and publish_commit with `repo` act on that repository of a two-repository checkout, through its own origin', async () => {
  const root = mkdtempSync(join(tmpdir(), 'import-ref-repo-'));
  try {
    const base = join(root, 'base');
    const tips: Record<string, string> = {};
    for (const name of ['api', 'lib']) {
      const origin = join(root, `${name}-origin`);
      git(root, 'init', '-q', '-b', 'main', origin);
      writeFileSync(join(origin, 'a.txt'), name);
      git(origin, 'add', '.'); git(origin, 'commit', '-qm', name);
      git(root, 'clone', '-q', origin, join(base, name));
      git(origin, 'checkout', '-qb', 'staging');
      writeFileSync(join(origin, 'a.txt'), `${name} staging`);
      git(origin, 'commit', '-qam', 'staging');
      tips[name] = git(origin, 'rev-parse', 'HEAD');
    }
    const published: Array<{ ref: string; commit: string; binding: ArtifactsRepositoryBinding; repositoryPath: string }> = [];
    const reached: string[] = [];
    const operations = machineOperationalTools({
      get environments() { return unexpected(); }, get services() { return unexpected(); }, get reportProcessExit() { return unexpected(); }, get authority() { return unexpected(); }, environmentRevision: async () => null, get mcp() { return unexpected(); },
      gitRemote: { async publishRef(input) { published.push({ ref: input.ref, commit: input.commit, binding: input.binding, repositoryPath: input.repositoryPath }); } },
      originEnvironment: async (_checkout, target) => { reached.push(target.repo.repoId); return {}; }, get commitHooks() { return unexpected(); }, get github() { return unexpected(); }, get shells() { return unexpected(); },
      get scriptSecrets() { return unexpected(); }, get scriptUnlock() { return unexpected(); },
      get scriptPrompts() { return unexpected(); },
    });
    const attachment = RuntimeAttachmentSchema.parse({
      projectId: 'project', workspaceId: 'project', attachmentId: 'cache', machineId: 'machine', generation: 1,
      checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: [], updatedAt: new Date().toISOString(),
    });
    const repositories = [{ repoId: 'api', path: 'api' }, { repoId: 'lib', path: 'lib' }];
    const local = { attachment, rootPath: base, executionSecret: 'secret', prerequisitesComplete: true, repositories };
    const dispatch = (tool: string, args: Record<string, string>) => RuntimeToolDispatchSchema.parse({
      version: 1, projectId: 'project', workspaceId: 'project', machineId: 'machine', attachmentId: 'cache', generation: 1, conversationId: 'c', conversationKind: 'main',
      taskId: 't', requestId: 'r', attemptId: `${tool}:${JSON.stringify(args)}`, tool, args, deadlineAt: new Date(Date.now() + 30_000).toISOString(), replay: 'unsafe',
    });
    const lib = join(base, 'lib');
    const result = await operations.import_ref!(dispatch('import_ref', { ref: 'refs/heads/staging', repo: 'lib' }), local, new AbortController().signal);
    expect(result).toEqual([{ type: 'text', text: JSON.stringify({ ref: 'refs/heads/staging', commit: tips.lib }) }]);
    // lib's project repository is the base workspace's copy of lib, named with its workspace.
    const libRepository = artifactsRepositoryOf(repositories, 'project', 'lib');
    expect(published).toEqual([{ ref: 'refs/heads/staging', commit: tips.lib, binding: { projectId: 'project', repository: libRepository, workspaceId: 'project' }, repositoryPath: lib }]);
    expect(reached).toEqual(['lib']);

    // Without `repo`: the first repository, into `project-<projectId>`.
    await operations.import_ref!(dispatch('import_ref', { ref: 'refs/heads/staging' }), local, new AbortController().signal);
    expect(published[1]).toEqual({ ref: 'refs/heads/staging', commit: tips.api, binding: { projectId: 'project', repository: 'project-project' }, repositoryPath: join(base, 'api') });

    // A commit only lib's origin holds: lib fetches it from there and publishes it into lib's repository.
    const libOrigin = join(root, 'lib-origin');
    writeFileSync(join(libOrigin, 'a.txt'), 'lib later');
    git(libOrigin, 'commit', '-qam', 'later');
    const later = git(libOrigin, 'rev-parse', 'HEAD');
    await operations.publish_commit!(dispatch('publish_commit', { commit: later, repo: 'lib' }), local, new AbortController().signal);
    expect(published[2]).toEqual({ ref: `refs/gitspace/commits/${later}`, commit: later, binding: { projectId: 'project', repository: libRepository, workspaceId: 'project' }, repositoryPath: lib });
    expect(reached).toEqual(['lib', 'api', 'lib']);
    await expect(operations.import_ref!(dispatch('import_ref', { ref: 'refs/heads/staging', repo: 'docs' }), local, new AbortController().signal)).rejects.toThrow('Repository docs is not in the workspace');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a command sent with its person\'s cleared shells gets their secrets in its environment only, redacted from its output and logs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cleared-shell-'));
  const repo = join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', repo);
  const secret = 'shell-secret-value-42';
  const asked: string[] = [];
  // The command's turn has a principal, so its environment names the hooks.
  const hooks = await CommitHooks.install(join(root, 'commit-hooks'));
  /** GitSpace's operations on the machine, freshly started; `values`: the account's answer for an attempt's shells. */
  const tools = (values: (lease: string) => Promise<Record<string, string>>) => machineOperationalTools({
    get environments() { return unexpected(); }, get services() { return unexpected(); }, get reportProcessExit() { return unexpected(); }, get authority() { return unexpected(); }, environmentRevision: async () => null, get mcp() { return unexpected(); },
    get gitRemote() { return unexpected(); }, get originEnvironment() { return unexpected(); }, get github() { return unexpected(); }, commitHooks: hooks,
    shells: (attachment, attemptId) => values(`${attachment.attachmentId}:${attachment.generation}:${attemptId}`),
    get scriptSecrets() { return unexpected(); }, get scriptUnlock() { return unexpected(); },
    get scriptPrompts() { return unexpected(); },
  });
  let operations = tools(async lease => { asked.push(lease); return { SHELL_TOKEN: secret }; });
  const attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', attachmentId: 'cache', machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: [], updatedAt: new Date().toISOString() });
  const local = { attachment, rootPath: repo, executionSecret: 'secret', prerequisitesComplete: true };
  const run = async (attemptId: string, args: object, sent: object = {}, resume = false) => {
    const dispatch = RuntimeToolDispatchSchema.parse({
      version: 1, projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'cache', generation: 1, conversationId: 'conversation', conversationKind: 'main',
      taskId: 't', requestId: attemptId, attemptId, principal: { principalId: 'p-rina', git: null }, ...sent, tool: 'bash', args, deadlineAt: new Date(Date.now() + 30_000).toISOString(), replay: 'unsafe',
    });
    const [result] = await operations.bash!(dispatch, local, new AbortController().signal, resume ? { resume, starting() {}, finished() {} } : undefined);
    return result?.type === 'text' ? result.text : '';
  };
  try {
    const opened = await run('with-shell', { command: 'echo "seen=${SHELL_TOKEN:-none}"' }, { shells: ['shell-1'] });
    expect(opened).toContain('seen=[redacted]');
    expect(opened).not.toContain(secret);
    expect(asked).toEqual(['cache:1:with-shell']);
    // The next command, sent without shells, starts without it; the value it prints is still redacted.
    const next = await run('without-shell', { command: `echo "seen=\${SHELL_TOKEN:-none}"; echo ${secret}` });
    expect(next).toContain('seen=none');
    expect(next).toContain('[redacted]');
    expect(next).not.toContain(secret);
    expect(asked).toEqual(['cache:1:with-shell']);
    // The shell command's kept logs read redacted too.
    const logs = await run('read-logs', { op: 'logs', attemptId: 'with-shell' });
    expect(logs).toContain('seen=[redacted]');
    expect(logs).not.toContain(secret);
    // GitSpace restarted on the machine and knows no value any more. A command it picks up again finishes; its output is
    // redacted while the account still gives its values, and left out once they ended or their person let go.
    const client = await daemonClientForProject(repo);
    const cases: [string, Record<string, string>, string][] = [['picked-up', { SHELL_TOKEN: secret }, 'seen=[redacted]'], ['picked-up-late', {}, 'Output left out: GitSpace restarted on this machine']];
    for (const [attemptId, values, shown] of cases) {
      const name = `exec-${createHash('sha256').update(`${attemptId}:0`).digest('hex').slice(0, 40)}`;
      await client.request({ op: 'start', owner: attemptId, spec: { name, application: '/bin/bash', args: ['-c', `echo seen=${secret}`], cwd: repo, inheritEnv: false, env: {}, pty: false, restart: 'no', persist: true, detached: false } });
      operations = tools(async () => values);
      const picked = await run(attemptId, { command: `echo seen=${secret}` }, { shells: ['shell-1'] }, true);
      expect(picked).toContain('Exit code: 0');
      expect(picked).toContain(shown);
      expect(picked).not.toContain(secret);
      // So are the logs it kept, asked of a machine that restarted since.
      operations = tools(async () => values);
      const kept = await run(`logs-${attemptId}`, { op: 'logs', attemptId }, { shells: ['shell-1'] });
      expect(kept).toContain(shown);
      expect(kept).not.toContain(secret);
    }
  } finally {
    await (await daemonClientForProject(repo)).request({ op: 'shutdown' }).catch(() => undefined);
    chmodSync(hooks.directory, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test('a bash command sent to the machine runs through its bash operation: GitHub, cleared shells, commit attribution and redaction', async () => {
  const root = mkdtempSync(join(tmpdir(), 'machine-bash-dispatch-'));
  const repo = join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'commit.gpgsign', 'false');
  mkdirSync(join(repo, 'sub'));
  // Delivered values are made per run.
  const token = `person-${randomUUID()}`, shellValue = `shell-${randomUUID()}`;
  const journal = new ExecutorJournal(join(root, 'journal.sqlite'));
  const executionSecret = Buffer.from(randomUUID()).toString('base64url');
  journal.installAttachment({
    attachment: RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', attachmentId: 'cache', machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: ['bash'], updatedAt: new Date().toISOString() }),
    rootPath: repo, executionSecret, prerequisitesComplete: true,
  });
  const environmentRevision = async () => ({ revision: { n: 1, terminal: { env: { REVISION_MODE: 'revision' } } }, variables: {} });
  const hooks = await CommitHooks.install(join(root, 'commit-hooks'));
  // Wired as `createMachineExecutor` wires the machine's operations.
  const executor = new MachineExecutor({
    machineId: 'machine', journal, runCommand: runSupervisorCommand, environmentRevision,
    operations: machineOperationalTools({
      get environments() { return unexpected(); }, get services() { return unexpected(); }, get reportProcessExit() { return unexpected(); }, get authority() { return unexpected(); }, environmentRevision,
      get mcp() { return unexpected(); }, get gitRemote() { return unexpected(); }, get originEnvironment() { return unexpected(); },
      commitHooks: hooks,
      github: { async attempt() { return { helper: '!f() { echo username=x-access-token; echo password=unused; }; f', token }; } },
      async shells() { return { SHELL_TOKEN: shellValue }; },
      get scriptSecrets() { return unexpected(); }, get scriptUnlock() { return unexpected(); },
      get scriptPrompts() { return unexpected(); },
    }),
  });
  const body = JSON.stringify({
    version: 1, projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'cache', generation: 1, conversationId: 'conversation-9', conversationKind: 'main',
    taskId: 't', requestId: 'request', attemptId: 'attempt', tool: 'bash', replay: 'unsafe', deadlineAt: new Date(Date.now() + 30_000).toISOString(),
    principal: { principalId: 'ada', git: { name: 'Ada Lane', email: 'ada@example.invalid' } }, coAuthors: [{ principalId: 'bo', git: { name: 'Bo Ruiz', email: 'bo@example.invalid' } }],
    github: { mode: 'person' }, shells: ['shell-1'],
    args: { cwd: 'sub', command: 'echo "gh=$GH_TOKEN shell=$SHELL_TOKEN mode=$REVISION_MODE workspace=$GITSPACE_WORKSPACE_ID dir=${PWD##*/}"; echo change > f.txt && git add f.txt && git commit -qm change && git log -1 --format="%an <%ae>|%(trailers:key=Co-authored-by,valueonly)"' },
  });
  try {
    const response = await executor.fetch(new Request('http://machine/runtime/execute', { method: 'POST', body, headers: { 'x-gitspace-execution-signature': createHmac('sha256', Buffer.from(executionSecret, 'base64url')).update(body).digest('base64url') } }));
    const result = RuntimeToolResultSchema.parse(await response.json());
    const text = result.content.flatMap(item => item.type === 'text' ? [item.text] : []).join('');
    expect(text).toBe('Exit code: 0\ngh=[redacted] shell=[redacted] mode=revision workspace=workspace dir=sub\nAda Lane <ada@example.invalid>|Bo Ruiz <bo@example.invalid>\n\n');
  } finally {
    journal.close();
    await (await daemonClientForProject(repo)).request({ op: 'shutdown' }).catch(() => undefined);
    chmodSync(hooks.directory, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test('proc start runs a process with the workspace command environment, as bash gets it, and nothing else of the machine\'s', async () => {
  const root = mkdtempSync(join(tmpdir(), 'machine-proc-environment-'));
  const repo = join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', repo);
  const environmentRevision = async () => ({ revision: { n: 1, terminal: { env: { REVISION_MODE: 'revision' } } }, variables: { GOOGLE_CLIENT_ID: 'workspace.pretend' } });
  // The checkout's supervisor starts from this process, so it carries the variable; the process must not.
  process.env.MACHINE_ONLY_VARIABLE = 'machine';
  const operations = machineOperationalTools({
    get environments() { return unexpected(); }, get services() { return unexpected(); }, reportProcessExit: async () => {}, get authority() { return unexpected(); }, environmentRevision, get mcp() { return unexpected(); },
    get gitRemote() { return unexpected(); }, get originEnvironment() { return unexpected(); }, get github() { return unexpected(); }, get commitHooks() { return unexpected(); },
    get shells() { return unexpected(); }, get scriptSecrets() { return unexpected(); }, get scriptUnlock() { return unexpected(); }, get scriptPrompts() { return unexpected(); },
  });
  const attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', attachmentId: 'cache', machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: ['proc'], updatedAt: new Date().toISOString() });
  const local = { attachment, rootPath: repo, executionSecret: 'secret', prerequisitesComplete: true };
  const proc = async (args: object) => {
    const dispatch = RuntimeToolDispatchSchema.parse({
      version: 1, projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'cache', generation: 1, conversationId: 'conversation', conversationKind: 'main',
      taskId: 't', requestId: 'request', attemptId: randomUUID(), tool: 'proc', args, deadlineAt: new Date(Date.now() + 30_000).toISOString(), replay: 'unsafe',
    });
    const [result] = await operations.proc!(dispatch, local, AbortSignal.timeout(20_000));
    return result?.type === 'text' ? result.text : '';
  };
  try {
    await proc({ op: 'start', spec: { name: 'environment', application: '/usr/bin/env', pty: false, persist: false, env: { SPEC_VARIABLE: 'spec' } } });
    const client = await daemonClientForProject(repo);
    expect(await client.request({ op: 'wait', name: 'environment', for: 'exit', timeoutMs: 10_000 })).toMatchObject({ op: 'wait', timedOut: false });
    const logs = await client.request({ op: 'logs', name: 'environment', lines: 1_000 });
    if (logs.op !== 'logs') throw new Error('Expected a logs response');
    const seen = Object.fromEntries(logs.text.split('\n').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    const base = await workspaceCommandEnvironment({ roots: { workspace: repo, firstRepository: repo }, ...await environmentRevision(), projectId: 'project', workspaceId: 'workspace' });
    expect(seen).toEqual({ ...base, SPEC_VARIABLE: 'spec' });
    expect(seen).toMatchObject({ REVISION_MODE: 'revision', GITSPACE_WORKSPACE_ID: 'workspace', GITSPACE_MACHINE_PLATFORM: `${process.platform}-${process.arch}` });
    // It is still the workspace's own process.
    expect(JSON.parse(await proc({ op: 'list' }))).toMatchObject([{ name: 'environment' }]);
  } finally {
    delete process.env.MACHINE_ONLY_VARIABLE;
    await (await daemonClientForProject(repo)).request({ op: 'shutdown' }).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test('after its supervisor restarts, a proc process restarts with the workspace command environment built again, and one started with env of its own must be started again', async () => {
  const root = mkdtempSync(join(tmpdir(), 'machine-proc-recovered-'));
  const repo = join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', repo);
  let revision = { n: 1, terminal: { env: { REVISION_MODE: 'first' } } };
  // The checkout's supervisor starts from this process, so it carries the variable; the process must not.
  process.env.MACHINE_ONLY_VARIABLE = 'machine';
  const operations = machineOperationalTools({
    get environments() { return unexpected(); }, get services() { return unexpected(); }, reportProcessExit: async () => {}, get authority() { return unexpected(); }, environmentRevision: async () => ({ revision, variables: {} }), get mcp() { return unexpected(); },
    get gitRemote() { return unexpected(); }, get originEnvironment() { return unexpected(); }, get github() { return unexpected(); }, get commitHooks() { return unexpected(); },
    get shells() { return unexpected(); }, get scriptSecrets() { return unexpected(); }, get scriptUnlock() { return unexpected(); }, get scriptPrompts() { return unexpected(); },
  });
  const attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', attachmentId: 'cache', machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: ['proc'], updatedAt: new Date().toISOString() });
  const local = { attachment, rootPath: repo, executionSecret: 'secret', prerequisitesComplete: true };
  const proc = async (args: object) => {
    const dispatch = RuntimeToolDispatchSchema.parse({
      version: 1, projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'cache', generation: 1, conversationId: 'conversation', conversationKind: 'main',
      taskId: 't', requestId: 'request', attemptId: randomUUID(), tool: 'proc', args, deadlineAt: new Date(Date.now() + 30_000).toISOString(), replay: 'unsafe',
    });
    await operations.proc!(dispatch, local, AbortSignal.timeout(20_000));
  };
  try {
    await proc({ op: 'start', spec: { name: 'rebuilt', application: '/usr/bin/env', pty: false } });
    await proc({ op: 'start', spec: { name: 'own-env', application: '/usr/bin/env', pty: false, env: { OWN: 'value' } } });
    const client = await daemonClientForProject(repo);
    for (const name of ['rebuilt', 'own-env']) expect(await client.request({ op: 'wait', name, for: 'exit', timeoutMs: 10_000 })).toMatchObject({ op: 'wait', timedOut: false });
    const first = await client.request({ op: 'logs', name: 'rebuilt' });
    if (first.op !== 'logs') throw new Error('Expected a logs response');
    // The supervisor restarts: the next request starts another, which recovers both records without their environments.
    await client.request({ op: 'shutdown' });
    revision = { n: 2, terminal: { env: { REVISION_MODE: 'second' } } };
    await proc({ op: 'restart', name: 'rebuilt' });
    expect(await client.request({ op: 'wait', name: 'rebuilt', for: 'exit', timeoutMs: 10_000 })).toMatchObject({ op: 'wait', timedOut: false, daemon: { restartCount: 1, exitCode: 0 } });
    const second = await client.request({ op: 'logs', name: 'rebuilt', lines: 1_000, cursor: first.cursor });
    if (second.op !== 'logs') throw new Error('Expected a logs response');
    const seen = Object.fromEntries(second.text.split('\n').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    expect(seen).toEqual(await workspaceCommandEnvironment({ roots: { workspace: repo, firstRepository: repo }, revision, projectId: 'project', workspaceId: 'workspace' }));
    expect(seen).toMatchObject({ REVISION_MODE: 'second', GITSPACE_WORKSPACE_ID: 'workspace' });
    await expect(proc({ op: 'restart', name: 'own-env' })).rejects.toThrow('start it again');
  } finally {
    delete process.env.MACHINE_ONLY_VARIABLE;
    await (await daemonClientForProject(repo)).request({ op: 'shutdown' }).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
