import { accountObject } from './account-objects.js';
import { cloudResourceId, normalizeRemoteRepositoryUrl, projectRepositories, type CloudProjectOperation, type CloudProjectSummary, type CloudWorkspaceDefinition, type ProjectRepository } from '@gitspace/protocol';
import { workspaceLayoutOf } from '@gitspace/protocol/workspace-repositories';
import { githubRepositoryOf } from '@gitspace/protocol/github';
import type { SpaceView } from '@gitspace/protocol/rpc-contract';
import { emptyRelations, emptyStack, emptyWorkspaceStatus, validateStack, type WorkspaceStatusSummary } from '@gitspace/protocol-workspace';
import { gitAuthorizationHeaders } from '@gitspace/runtime-workspace-do';
import { originAccess } from './origin-access.js';
import { readCloudStackPositions } from './cloud-stack-status.js';

/** A public remote names its default branch within this window, or the import asks for the branch. */
const DEFAULT_BRANCH_PROBE_MS = 15_000;
/** The default branch is advertised on the first ref line; the rest of the advertisement is never read. */
const REF_ADVERTISEMENT_LIMIT = 64 * 1024;

/**
 * The default branch a smart-HTTP remote advertises (`symref=HEAD:refs/heads/<branch>`), or null when the remote is
 * unreadable (private and uncovered, unreachable, or an SSH host other than GitHub). Coverage is resolved before any
 * request: a repository an installation covers is asked only with its installation token, never anonymously.
 */
export async function remoteDefaultBranch(env: Env, repository: string, projectId: string | null): Promise<string | null> {
  const access = await originAccess(env, repository, projectId);
  if (!/^https?:\/\//iu.test(access.remote)) return null;
  const auth = access.kind === 'github-app' ? await access.auth('read') : null;
  const response = await fetch(`${access.remote.replace(/\/+$/u, '')}/info/refs?service=git-upload-pack`, {
    headers: gitAuthorizationHeaders(auth), signal: AbortSignal.timeout(DEFAULT_BRANCH_PROBE_MS),
    // The installation token never follows a redirect to another host.
    redirect: auth === null ? 'follow' : 'manual',
  }).catch(() => null);
  if (!response?.ok || !response.body) {
    await response?.body?.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let advertised = '';
  try {
    while (advertised.length < REF_ADVERTISEMENT_LIMIT) {
      const { done, value } = await reader.read();
      if (done) return null;
      advertised += decoder.decode(value, { stream: true });
      const branch = /symref=HEAD:refs\/heads\/([^\s\0]+)[\s\0]/u.exec(advertised)?.[1];
      if (branch) return branch;
    }
    return null;
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * Creates a project entirely in the cloud: its authority, base workspace, and directory entry. No machine is involved;
 * the project repository is created (or a public remote imported) when its first workspace runtime opens, and a
 * repository Artifacts cannot import is seeded by a machine the user attaches. `extraRepositoryUrls`: the other
 * repositories of a project of several (`connectedRepositories`); its base workspace then holds each repository in its
 * own folder from the start. `by`: the Owner or Admin who makes it.
 */
export async function createCloudProject(env: Env, userId: string, by: string, input: { name: string; baseBranch: string | null; repositoryUrl: string | null; extraRepositoryUrls?: readonly string[] }): Promise<{ project: CloudProjectSummary; operation: CloudProjectOperation }> {
  const name = input.name.trim();
  if (!name || name.length > 160) throw new Error('Enter a project name of at most 160 characters.');
  const repositoryReference = input.repositoryUrl?.trim() ? normalizeRemoteRepositoryUrl(input.repositoryUrl) : null;
  const baseBranch = input.baseBranch?.trim() || (repositoryReference ? await remoteDefaultBranch(env, repositoryReference, null) : 'main');
  if (!baseBranch) throw new Error("GitSpace can't read this repository's default branch, so it may be private. Enter its base branch to import it.");
  if (baseBranch.startsWith('-') || /[\s\u0000-\u001f\u007f]/u.test(baseBranch)) throw new Error('Enter a valid base branch name.');
  const repositories = await connectedRepositories(env, userId, repositoryReference, baseBranch, input.extraRepositoryUrls ?? []);
  const projectId = cloudResourceId(name);
  const index = accountObject(env.USER_PROJECTS, userId);
  const authority = accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
  const provisioning = await authority.bootstrap({ id: projectId, name, repositoryReference, baseBranch, repositories, createdBy: 'account' });
  if (provisioning.lifecycle !== 'provisioning' || provisioning.revision !== 1) throw new Error(`Project ${projectId} already exists`);
  try {
    const created = await authority.createOperation({
      projectId, workspaceId: null, kind: repositoryReference ? 'project.import' : 'project.create',
      steps: [{ id: 'project', label: repositoryReference ? 'Record repository' : 'Create project' }], createdBy: 'account',
    });
    const base = await authority.ensureBaseWorkspace({ userId, projectId });
    await index.putWorkspaceLocation(projectId, projectId);
    const finishedAt = new Date().toISOString();
    const operation = await authority.updateOperation({
      id: created.id, state: 'succeeded', error: null,
      steps: created.steps.map(step => ({ ...step, state: 'succeeded', updatedAt: finishedAt })),
    });
    const active = await authority.setProjectLifecycle(provisioning.revision, 'active');
    // The base workspace object starts from its definition and the active project, never reading its project to seed itself.
    await accountObject(env.SPACE_AUTHORITY, `${userId}:${projectId}`).seedWorkspace(base, active);
    const project = await index.put(active);
    const onGitHub = projectRepositories(project).flatMap((entry) => (entry.url === null ? null : githubRepositoryOf(entry.url)) ?? []);
    if (onGitHub.length > 0) {
      const github = accountObject(env.GITHUB_APP, userId);
      // Whoever joined with GitHub gets the new project when its repositories say so: an Owner or Admin chose them.
      await github.projectRepositoriesSet(projectId, onGitHub, null, by)
        .catch((error: unknown) => console.error('A new project’s repositories were not read from GitHub', { projectId, error }));
      // A repository the GitHub App already covers gives the project its default automations now.
      await github.provideAutomationDefaults()
        .catch((error: unknown) => console.error('Default automations were not added', { projectId, error }));
    }
    return { project, operation };
  } catch (error) {
    // A project that never became active is deleted, never left half-created in the directory.
    try {
      const current = await authority.getProject();
      if (current?.lifecycle === 'provisioning') {
        await authority.deleteProject(current.revision);
        await index.removeWorkspaceLocation(projectId);
      }
    } catch (cleanupError) {
      console.error('Cloud project creation cleanup failed', { projectId, error: cleanupError });
    }
    throw error;
  }
}

/** At most this many repositories in a project: a workspace's list holds 64. */
const PROJECT_REPOSITORY_LIMIT = 64;

/**
 * The repositories of a project of several (the "Connect repositories" step): the first at `first` and `baseBranch`,
 * then each of `extras` at its origin's default branch. Each has its folder (`workspaceLayoutOf`: the repository's
 * name, `-2` on a collision) and an id, `'origin'` for the first and the folder name for the others. Every extra must
 * be one the cloud reads itself (public, or covered by the GitHub App): copying a repository in through a machine
 * serves the first repository only. Undefined for a project of one.
 */
async function connectedRepositories(env: Env, userId: string, first: string | null, baseBranch: string, extras: readonly string[]): Promise<ProjectRepository[] | undefined> {
  if (!extras.length) return undefined;
  if (first === null) throw new Error('Enter the first repository\'s address before connecting others: a project with a new GitSpace-managed repository has that one repository.');
  const urls = extras.map(url => normalizeRemoteRepositoryUrl(url));
  if (new Set([first, ...urls]).size !== urls.length + 1) throw new Error('Connect each repository once.');
  if (urls.length + 1 > PROJECT_REPOSITORY_LIMIT) throw new Error(`A project holds at most ${PROJECT_REPOSITORY_LIMIT} repositories.`);
  const app = accountObject(env.GITHUB_APP, userId);
  const entries: ProjectRepository[] = [{ id: 'origin', url: first, path: '.', baseBranch }];
  for (const url of urls) {
    const access = await app.remoteAccess(url);
    if (access.state !== 'ready') throw new Error(`GitSpace Cloud can't read ${url}. A repository after the first must be public or covered by your GitHub App: copying one in through a machine works for a project's first repository only.`);
    const branch = await remoteDefaultBranch(env, url, null);
    if (branch === null) throw new Error(`GitSpace can't read the default branch of ${url}.`);
    entries.push({ id: String(entries.length), url, path: '.', baseBranch: branch });
  }
  const layout = workspaceLayoutOf(entries);
  const ids = new Set(['origin']);
  return entries.map((entry, index) => {
    const path = layout[index]!.path;
    if (index === 0) return { ...entry, path };
    let id = path;
    for (let suffix = 2; ids.has(id); suffix += 1) id = `${path}-${suffix}`;
    ids.add(id);
    return { ...entry, id, path };
  });
}

/** A read Cloudflare reports as safe to repeat (`retryable`: the object was reset, as by a storage fault) runs once more. */
async function readOnceMore<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch (error) {
    if (typeof error === 'object' && error !== null && 'retryable' in error && error.retryable === true) return read();
    throw error;
  }
}

/** An operation as views and lifecycle calls return it. */
export function projectOperationView(operation: CloudProjectOperation) {
  return {
    id: operation.id, projectId: operation.projectId, workspaceId: operation.workspaceId, kind: operation.kind, state: operation.state,
    steps: operation.steps.map(step => ({ id: step.id, label: step.label, state: step.state, message: step.message, updatedAt: new Date(step.updatedAt) })),
    error: operation.error, summary: operation.summary, restack: operation.restack, stays: operation.stays, revision: operation.revision,
    createdAt: new Date(operation.createdAt), updatedAt: new Date(operation.updatedAt),
  };
}

/**
 * The project's workspaces, relations, stack and statuses, from the project object and the account's status rows (each
 * workspace pushes its own on change), plus each stacked workspace's position against its parent: read from stored
 * checkpoints and cloud history (`readCloudStackPositions`; no runtime opens and no machine is asked), so only stacked
 * workspaces, their parents and the base are read. One workspace's failure cannot fail the view: statuses that cannot
 * be read are reported in `statusError`, and a position that cannot be read is null.
 */
export async function readCloudSpaceView(env: Env, userId: string, projectId: string): Promise<SpaceView> {
  const authority = accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
  const [[project, definitions, relations, operations], statusRead] = await Promise.all([
    readOnceMore(() => Promise.all([authority.getProject(), authority.listWorkspaces(), authority.listWorkspaceRelations(), authority.visibleOperations()])),
    readOnceMore(() => accountObject(env.USER_PROJECTS, userId).projectWorkspaceStatuses(projectId))
      .then(statuses => ({ statuses, error: null }), (error: unknown) => ({ statuses: Object.fromEntries<{ status: WorkspaceStatusSummary }>([]), error: error instanceof Error ? error.message : String(error) })),
  ]);
  if (!project || project.lifecycle === 'deleting') throw new Error(`Project ${projectId} is unavailable`);
  const live = definitions.filter(definition => definition.lifecycle !== 'deleting');
  const base = live.find(definition => definition.kind === 'base') ?? await authority.ensureBaseWorkspace({ userId, projectId });
  const worktrees = live.filter(definition => definition.kind === 'worktree');
  const listed = (definition: CloudWorkspaceDefinition) => ({
    closedAt: definition.archivedAt ? new Date(definition.archivedAt) : null,
    status: statusRead.statuses[definition.id]?.status ?? emptyWorkspaceStatus,
  });
  const stacks = validateStack(worktrees.map(definition => ({
    id: definition.id, name: definition.name, phase: definition.phase ?? 'plan', closedAt: definition.archivedAt, relations: relations[definition.id] ?? emptyRelations(),
  })));
  const positions = await readCloudStackPositions(env, userId, project, worktrees, relations);
  return {
    project: { id: project.id, name: project.name, baseBranch: project.baseBranch, connected: true },
    workspaces: worktrees.map(definition => ({
      ...listed(definition), id: definition.id, projectId, projectName: project.name, name: definition.name, branch: definition.branch, rootPath: '',
      phase: definition.phase ?? 'plan', relations: relations[definition.id] ?? emptyRelations(), stack: { ...stacks.get(definition.id) ?? emptyStack(), position: positions.get(definition.id) ?? null },
    })),
    baseSpace: { ...listed(base), id: base.id, projectId, kind: 'base', name: base.name, branch: base.branch },
    statusError: statusRead.error,
    operations: operations.map(projectOperationView),
  };
}
