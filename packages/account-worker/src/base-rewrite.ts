import { replacedBaseRef, type BaseDivergence, type BaseReset, type BaseRewriteCounts, type CloudProjectSummary } from '@gitspace/protocol';
import { ArtifactsCodeStore, artifactsProjectRepository, artifactsWorkspaceRepository } from '@gitspace/runtime-workspace-do';
import { forwardPosition, readCloudBaseTips, walkCloudHistory } from './cloud-stack-status.js';

type RewrittenProject = Pick<CloudProjectSummary, 'id' | 'baseBranch' | 'repositories' | 'remote'>;

/**
 * How origin's `origin` head of the base branch compares with the project's copy at `copy` (`BaseRewriteCounts`):
 * `added` and `replaced` from the two heads, once origin's head is held; `onlyInGitSpace` the commits of the copy and
 * of the base checkout that reach neither origin's head nor the head GitSpace last recorded for the origin. That is the
 * origin head recorded before this one, when held; otherwise the copy itself, which only ever moves to a head read from
 * the origin, so only the base checkout's own commits count. A count the cloud's history cannot finish is null.
 */
export async function baseRewriteCounts(env: Env, userId: string, project: RewrittenProject, copy: string, origin: string): Promise<BaseRewriteCounts> {
  const code = new ArtifactsCodeStore(env.ARTIFACTS);
  const repositories = [artifactsProjectRepository(project.id), artifactsWorkspaceRepository(project.id)];
  const held = async (head: string): Promise<boolean> => {
    for (const repository of repositories) if (await code.readCommit(repository, head)) return true;
    return false;
  };
  const counted = async <T>(count: () => Promise<T>): Promise<T | null> => {
    try { return await count(); }
    catch (error) {
      console.warn(JSON.stringify({ event: 'base_rewrite_count_failed', projectId: project.id, message: error instanceof Error ? error.message : String(error) }));
      return null;
    }
  };
  const tip = (head: string) => ({ head, repositories });
  const originHeld = await held(origin);
  const heads = originHeld ? await counted(() => walkCloudHistory(code, [tip(copy)], [tip(origin)])) : null;
  const checkout = (await counted(() => readCloudBaseTips(env, userId, project)))?.get('')?.tip?.head ?? null;
  const recorded = project.remote?.head ?? null;
  const lastSeen = recorded !== null && recorded !== origin && await held(recorded) ? recorded : copy;
  const lefts = checkout !== null && checkout !== copy && await held(checkout) ? [copy, checkout] : [copy];
  const rights = [...new Set(originHeld ? [lastSeen, origin] : [lastSeen])];
  const own = await counted(() => walkCloudHistory(code, lefts.map(tip), rights.map(tip)));
  return { added: heads?.rightAhead ?? null, replaced: heads?.leftAhead ?? null, onlyInGitSpace: own?.leftAhead ?? null };
}

/** The divergence of the project's copy of its base branch from origin's `origin` head, found by `source`; null when the
 * copy holds or fast-forwards to it, has no such branch, or when origin's head is not in the project repository, so
 * nothing can tell. */
export async function readBaseDivergence(env: Env, userId: string, project: RewrittenProject, origin: string, source: BaseDivergence['source']): Promise<BaseDivergence | null> {
  const code = new ArtifactsCodeStore(env.ARTIFACTS);
  const repository = artifactsProjectRepository(project.id);
  const copy = await code.resolveRef(repository, `refs/heads/${project.baseBranch}`);
  if (copy === null || copy === origin || await code.readCommit(repository, origin) === null) return null;
  if ((await forwardPosition(code, [repository], copy, origin)).kind !== 'diverged') return null;
  return { branch: project.baseBranch, copy, origin, source, seenAt: new Date().toISOString(), ...await baseRewriteCounts(env, userId, project, copy, origin) };
}

/** Resets the project's copy of `branch` from `from` to `to`, a commit the project repository holds: `from` is kept
 * under `replacedBaseRef` first, then the branch moves only while it still names `from`. Returns the kept ref. */
export async function resetProjectCopy(code: ArtifactsCodeStore, projectId: string, branch: string, from: string, to: string): Promise<string> {
  const repository = artifactsProjectRepository(projectId);
  const kept = replacedBaseRef(branch, Date.now());
  await code.copyCommit(repository, repository, kept, from, null);
  await code.copyCommit(repository, repository, `refs/heads/${branch}`, to, from);
  return kept;
}

/** The three counts as people read them; an unknown one says so. */
export function rewriteCountsText(counts: BaseRewriteCounts): string {
  const count = (value: number | null, what: string) => value === null ? `an unknown number ${what}` : `${value.toLocaleString('en-US')} ${what}`;
  return `${count(counts.added, 'new on origin')}, ${count(counts.replaced, 'replaced')}, ${count(counts.onlyInGitSpace, 'only in GitSpace')}`;
}

/** The project notice a reset posts: what moved, why, the counts and the ref keeping the replaced head. */
export function resetNoticeText(reset: BaseReset): string {
  const moved = `${reset.branch} ${reset.from.slice(0, 7)} → ${reset.to.slice(0, 7)}`;
  const why = reset.kind === 'restore' ? `Restored the ${reset.branch} an earlier reset replaced (${moved})` : reset.kind === 'follow' ? `Followed origin's rewrite of ${reset.branch} (${moved}), as this project follows rewrites` : `Reset ${reset.branch} to origin's rewritten history (${moved})`;
  const counts = reset.kind === 'restore' ? '' : `: ${rewriteCountsText(reset)}`;
  return `${why}${counts}. The replaced head is kept as ${reset.kept}; Restore previous ${reset.branch} on the project page puts it back.`;
}

/** What a found divergence says, without what to do about it. */
export function divergenceText(divergence: BaseDivergence): string {
  return `Origin rewrote ${divergence.branch}: its head ${divergence.origin.slice(0, 7)} does not build on the project's ${divergence.copy.slice(0, 7)} (${rewriteCountsText(divergence)}).`;
}
