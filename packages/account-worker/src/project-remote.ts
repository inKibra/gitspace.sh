import { accountObject } from './account-objects.js';
import type { CloudProjectSummary, CloudWorkspaceDefinition } from '@gitspace/protocol';
import { ArtifactsCodeStore, artifactsProjectRepository, GitDiscoveryError, projectCode, readAdvertisedRefs } from '@gitspace/runtime-workspace-do';
import { readBaseDivergence } from './base-rewrite.js';
import { queueAutoBaseUpdate, queueBaseRewriteCheck } from './cloud-workspace-lifecycle.js';
import { CLOUD_READ_REMOTE, originAccess, OriginNeedsMachineError, originReadCredentials } from './origin-access.js';

/**
 * Reads the origin's branches now, as a push webhook would report them: the project's base branch and every workspace
 * branch, one the origin lacks reported as absent. A project without a remote has nothing to read. An origin only a
 * machine reads (`OriginNeedsMachineError`) is not read.
 */
export async function readOriginHeads(env: Env, project: CloudProjectSummary, workspaces: CloudWorkspaceDefinition[]): Promise<Array<{ branch: string; head: string | null }>> {
  if (project.repositoryReference === null) return [];
  const access = await originAccess(env, project.repositoryReference);
  if (!CLOUD_READ_REMOTE.test(access.remote)) throw new OriginNeedsMachineError(project.repositoryReference);
  const credentials = access.kind === 'github-app' ? await access.auth('read') : null;
  const refs = await readAdvertisedRefs({ remote: access.remote, auth: credentials, refPrefix: 'refs/heads/' }).catch((error: unknown) => {
    if (error instanceof GitDiscoveryError && error.needsCredentials && access.kind === 'public') throw new OriginNeedsMachineError(project.repositoryReference ?? access.remote);
    throw error;
  });
  return projectBranchHeads(project, workspaces, refs);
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
 * the origin head it recorded before. */
export async function refreshProjectRemote(env: Env, userId: string, projectId: string, branches?: ReadonlyArray<{ branch: string; commit: string }>): Promise<void> {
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
  if (heads.length > 0) await authority.recordRemoteHeads(heads);
  if (base !== null && (project.rewrite?.autoUpdate ?? false)) {
    const updated = await authority.getProject();
    if (updated?.remote?.behind && !updated.rewrite?.diverged) await queueAutoBaseUpdate(env, project.id, project.baseBranch, 'check');
  }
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
    const access = await originAccess(env, reference);
    await code.fetchOriginBranch(projectCode(project.id), access.remote, project.baseBranch, originReadCredentials(access));
  }
  const divergence = await readBaseDivergence(env, userId, project, origin, 'check');
  if (divergence === null) return;
  if (project.rewrite?.follow) await queueBaseRewriteCheck(env, project.id, project.baseBranch, 'check');
  else await accountObject(env.PROJECT_AUTHORITY, `${userId}:${project.id}`).updateBaseRewrite({ diverged: divergence });
}
