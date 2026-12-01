import { accountObject } from './account-objects.js';
import { projectRepositories, type ShipPlan, type ShipPlanRepository } from '@gitspace/protocol';
import { githubRepositoryOf } from '@gitspace/protocol/github';
import { workspaceRepositories } from '@gitspace/protocol/workspace-repositories';
import { RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import { ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import { committedTips, forwardPosition, readCloudBaseTips } from './cloud-stack-status.js';

/** Git's empty tree: the tree of a repository with no commits. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
/** `github.repositoryAccess` states in which the cloud reaches a repository's origin. */
const REACHABLE: ReadonlyArray<ShipPlanRepository['access']> = ['ready', 'awaits-copy'];
/** What may block a repository, in the order a plan lists them. */
const BLOCKERS: ShipPlanRepository['blockedBy'] = ['uncommitted', 'conflicts', 'origin'];

/**
 * What Ship would do in a workspace, read only: each repository its stored state holds (the first always, from the
 * commit the workspace was created from before it has a checkpoint), in the workspace's order. A repository is changed
 * when its head has commits its base tip (`readCloudBaseTips`) lacks, or has a head and no base tip. Uncommitted changes
 * (index or worktree tree other than the head's), conflicts, and an origin the cloud does not reach
 * (`github.repositoryAccess`) block it. Its pull request is the newest one linked to the workspace in that repository.
 * Stored state and Artifacts history only: no runtime opens and no machine is asked. Null when the workspace is not in
 * the project.
 */
export async function readCloudShipPlan(env: Env, userId: string, projectId: string, workspaceId: string): Promise<ShipPlan | null> {
  const authority = accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
  const [project, workspaces] = await Promise.all([authority.getProject(), authority.listWorkspaces()]);
  if (!project) throw new Error(`Project ${projectId} is unavailable`);
  const workspace = workspaces.find(entry => entry.id === workspaceId && entry.lifecycle !== 'deleting');
  if (!workspace) return null;
  const list = workspaceRepositories(workspace);
  const [state, base, reach, links] = await Promise.all([
    accountObject(env.SPACE_AUTHORITY, `${userId}:${workspaceId}`).runtimeCommittedState(RuntimeIdentitySchema.parse({ projectId, workspaceId }), list[0]!),
    readCloudBaseTips(env, userId, project),
    accountObject(env.GITHUB_APP, env.ACCOUNT_ID).projectRepositoryAccess(projectId),
    accountObject(env.PROJECT_AUTOMATIONS, `${userId}:${projectId}`).pullRequestLinks(projectId),
  ]);
  const heads = committedTips(projectId, workspace, state);
  const listed = projectRepositories(project);
  const code = new ArtifactsCodeStore(env.ARTIFACTS);
  const repositories = await Promise.all(list.flatMap((repo, index) => {
    const key = index === 0 ? '' : repo.repoId;
    const at = heads.get(key);
    if (!at) return [];
    return [(async (): Promise<ShipPlanRepository> => {
      const checkpoint = state[repo.repoId]?.checkpoint ?? null;
      const entry = listed.find(candidate => candidate.id === repo.repoId);
      const baseAt = base.get(key);
      const baseTip = baseAt?.tip ?? null;
      const changed = at.tip === null ? false
        : baseTip === null || (await forwardPosition(code, [...new Set([...baseTip.repositories, ...at.tip.repositories])], baseTip.head, at.tip.head)).kind !== 'holds';
      let uncommitted = false;
      if (checkpoint) {
        let tree: string | null = EMPTY_TREE;
        if (checkpoint.headCommit !== null) {
          tree = null;
          for (const repository of at.tip?.repositories ?? []) {
            tree = (await code.readCommit(repository, checkpoint.headCommit))?.treeHash ?? null;
            if (tree !== null) break;
          }
          if (tree === null) throw new Error(`Commit ${checkpoint.headCommit} is missing from the workspace's cloud repository`);
        }
        uncommitted = checkpoint.indexTree !== tree || checkpoint.worktreeTree !== tree;
      }
      const conflicts = checkpoint?.conflicts ?? [];
      const url = entry?.url ?? null;
      const access = entry ? reach.find(candidate => candidate.id === entry.id)?.access.state ?? null : null;
      const blocks = { uncommitted, conflicts: conflicts.length > 0, origin: url === null || !REACHABLE.includes(access) };
      const blockedBy = BLOCKERS.filter(blocker => blocks[blocker]);
      // A link names its repository only in a project with several; one without is the project's first repository's.
      const github = url === null ? null : githubRepositoryOf(url)?.toLowerCase() ?? null;
      const link = links.find(candidate => candidate.workspaceId === workspaceId
        && (candidate.repository === undefined ? repo.repoId === listed[0]?.id : github !== null && candidate.repository.toLowerCase() === github));
      return {
        repoId: repo.repoId, path: repo.path, url, branch: at.branch, head: at.tip?.head ?? null, baseBranch: baseAt?.branch ?? entry?.baseBranch ?? null, baseTip: baseTip?.head ?? null,
        changed, uncommitted, conflicts, access, blockedBy,
        pullRequest: link ? { number: link.number, state: link.state?.state ?? null, checks: link.state?.checks ?? null } : null,
        status: !changed && !uncommitted && !conflicts.length ? 'unchanged' : blockedBy.length ? 'blocked' : 'ready',
      };
    })()];
  }));
  return { workspaceId, repositories };
}
