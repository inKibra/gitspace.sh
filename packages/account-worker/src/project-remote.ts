import { accountObject } from './account-objects.js';
import type { CloudProjectSummary, CloudWorkspaceDefinition } from '@gitspace/protocol';
import { ArtifactsCodeStore, artifactsProjectRepository, GitDiscoveryError, projectCode, readAdvertisedRefs } from '@gitspace/runtime-workspace-do';
import { readBaseDivergence } from './base-rewrite.js';
import { queueAutoBaseUpdate, queueBaseRewriteCheck } from './cloud-workspace-lifecycle.js';
import { cloudRemote, originAccess, OriginNeedsMachineError, originReadCredentials } from './origin-access.js';

/**
 * Reads the origin's branches now, as a push webhook would report them: the project's base branch and every workspace
 * branch, one the origin lacks reported as absent. A project without a remote has nothing to read. An origin only a
 * machine reads (`OriginNeedsMachineError`) is not read.
 */
export async function readOriginHeads(env: Env, project: CloudProjectSummary, workspaces: CloudWorkspaceDefinition[]): Promise<Array<{ branch: string; head: string | null }>> {
  if (project.repositoryReference === null) return [];
  const access = await originAccess(env, project.repositoryReference, project.id);
  const remote = cloudRemote(access, project.repositoryReference);
  const credentials = access.kind === 'github-app' ? await access.auth('read') : null;
  const refs = await readAdvertisedRefs({ remote, auth: credentials, refPrefix: 'refs/heads/' }).catch((error: unknown) => {
    if (error instanceof GitDiscoveryError && error.needsCredentials && access.kind === 'public') throw new OriginNeedsMachineError(project.repositoryReference ?? remote);
    throw error;
  });
  return projectBranchHeads(project, workspaces, refs);
}

/** Brings the commits of the origin's head of the base branch into the project's repository, for comparisons with it
 * (`refs/gitspace/origin/heads/<branch>`), and returns that head. No branch moves: Update base does that. */
export async function holdOriginHead(env: Env, project: CloudProjectSummary): Promise<string> {
  if (project.repositoryReference === null) throw new Error(`Project ${project.name} has no origin`);
  const access = await originAccess(env, project.repositoryReference, project.id);
  return new ArtifactsCodeStore(env.ARTIFACTS).fetchOriginBranch(projectCode(project.id), cloudRemote(access, project.repositoryReference), project.baseBranch, originReadCredentials(access));
}

/** The branches the cloud records for a project from its origin: its base branch and its live workspaces' branches. */
export function projectBranches(baseBranch: string, workspaces: CloudWorkspaceDefinition[]): string[] {
  return [...new Set([baseBranch, ...workspaces.filter((workspace) => workspace.lifecycle !== 'deleting').map((workspace) => workspace.branch)])];
}

/** The heads of the project's base branch and its workspaces' branches among an origin's `refs/heads/*`. */
function projectBranchHeads(project: CloudProjectSummary, workspaces: CloudWorkspaceDefinition[], refs: ReadonlyMap<string, string>): Array<{ branch: string; head: string | null }> {
  return projectBranches(project.baseBranch, workspaces).map((branch) => ({ branch, head: refs.get(`refs/heads/${branch}`) ?? null }));
}

/** Check origin: the origin's branches, read now and recorded on the project. `branches` are the project's branches on
 * the origin as a machine read them for an origin only it reads (`project.remote.branches`); the cloud then reads none.
 * Origin's head of the base branch is checked for a rewrite first (`checkBaseRewrite`), while the project still holds
 * the origin head it recorded before. Returns that head as the cloud itself read it; null where it read none, or the
 * origin has no such branch. */
export async function refreshProjectRemote(env: Env, userId: string, projectId: string, branches?: ReadonlyArray<{ branch: string; commit: string }>): Promise<string | null> {
  const authority = accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
  const [project, workspaces] = await Promise.all([authority.getProject(), authority.listWorkspaces()]);
  if (!project) throw new Error(`Project ${projectId} is unavailable`);
  const heads = branches === undefined
    ? await readOriginHeads(env, project, workspaces)
    : project.repositoryReference === null ? [] : projectBranchHeads(project, workspaces, new Map(branches.map(({ branch, commit }) => [`refs/heads/${branch}`, commit])));
  const base = branches === undefined ? heads.find(({ branch }) => branch === project.baseBranch)?.head ?? null : null;
  // The heads are recorded whatever the rewrite check finds; its failure is logged.
  if (base !== null) await checkBaseRewrite(env, userId, project, base).catch((error: unknown) => {
    console.warn(JSON.stringify({ event: 'base_rewrite_check_failed', projectId, message: error instanceof Error ? error.message : String(error) }));
  });
  if (heads.length > 0) await authority.recordRemoteHeads(heads, branches === undefined ? 'cloud' : 'computer');
  if (base !== null && (project.rewrite?.autoUpdate ?? false)) {
    const updated = await authority.getProject();
    if (updated?.remote?.behind && !updated.rewrite?.diverged) await queueAutoBaseUpdate(env, project.id, project.baseBranch, 'check');
  }
  return base;
}

/** Whether origin's head of the base branch, `origin`, rewrote it: a head the project's copy neither holds nor reaches
 * by a fast-forward. Its commits are fetched into the project repository first when it lacks them; a head that cannot
 * be fetched is left as behind. A rewrite is recorded for the project page, or, in a project that follows rewrites,
 * queues Update base to reset the copy. */
async function checkBaseRewrite(env: Env, userId: string, project: CloudProjectSummary, origin: string): Promise<void> {
  const reference = project.repositoryReference;
  if (reference === null) return;
  const code = new ArtifactsCodeStore(env.ARTIFACTS);
  const repository = artifactsProjectRepository(project.id);
  const copy = await code.resolveRef(repository, `refs/heads/${project.baseBranch}`);
  if (copy === null || copy === origin) return;
  if (await code.readCommit(repository, origin) === null) {
    const access = await originAccess(env, reference, project.id);
    await code.fetchOriginBranch(projectCode(project.id), access.remote, project.baseBranch, originReadCredentials(access));
  }
  const divergence = await readBaseDivergence(env, userId, project, origin, 'check');
  if (divergence === null) return;
  if (project.rewrite?.follow) await queueBaseRewriteCheck(env, project.id, project.baseBranch, 'check');
  else await accountObject(env.PROJECT_AUTHORITY, `${userId}:${project.id}`).updateBaseRewrite({ diverged: divergence });
}
