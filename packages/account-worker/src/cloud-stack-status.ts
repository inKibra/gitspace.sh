import { accountObject } from './account-objects.js';
import type { CloudProjectSummary, CloudWorkspaceDefinition, StackStatus } from '@gitspace/protocol';
import { artifactsRepositoryOf, workspaceRepositories, type WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import { RuntimeIdentitySchema, type WorkspaceState } from '@gitspace/protocol-runtime';
import type { WorkspaceRelations } from '@gitspace/protocol-workspace';
import type { WorkspaceBase } from '@gitspace/runtime-core';
import { z } from 'zod';
import { ArtifactsCodeStore, artifactsProjectRepository, artifactsWorkspaceRepository } from '@gitspace/runtime-workspace-do';
import type { ProjectAuthorityDO } from './project-authority.js';

/** Commits examined per comparison; beyond it the cloud fails rather than report a wrong position. */
const STACK_WALK_LIMIT = 5_000;
/** First-parent ancestors fetched with each commit read, so linear history costs one read per page. */
const HISTORY_PAGE = 100;
const LEFT = 1;
const RIGHT = 2;
const STALE = 4;

type Commit = Pick<ArtifactsCommitMetadata, 'hash' | 'parents' | 'committedAt'>;
/** Repositories that may hold a tip's graph, which can end at a shallow boundary. */
type Tip = { head: string; repositories: readonly string[] };
type HistoryReader = Pick<ArtifactsCodeStore, 'log' | 'readCommit'>;

/** Commit metadata across a project's Artifacts repositories. A commit ID is a content address: the same
 * commit read from any repository holding it is the same commit. */
class CommitHistory {
  private readonly commits = new Map<string, Commit>();
  private readonly reading = new Map<string, Promise<Commit | null>>();
  constructor(private readonly code: HistoryReader) {}

  read(hash: string, repositories: readonly string[]): Promise<Commit | null> {
    const known = this.commits.get(hash);
    if (known) return Promise.resolve(known);
    let read = this.reading.get(hash);
    if (!read) {
      read = this.load(hash, repositories);
      this.reading.set(hash, read);
    }
    return read;
  }

  private async load(hash: string, repositories: readonly string[]): Promise<Commit | null> {
    for (const repository of repositories) {
      // log on an absent explicit ref can throw; a missing ancestor is not a missing tip.
      const root = await this.code.readCommit(repository, hash);
      if (!root) continue;
      this.commits.set(hash, root);
      for (const commit of await this.code.log(repository, hash, HISTORY_PAGE)) this.commits.set(commit.hash, commit);
      return root;
    }
    return null;
  }
}

/**
 * Git's merge-base walk: newest commit first, each commit marked with the tips that reach it, and every
 * ancestor of a common ancestor marked stale. It stops once only stale commits remain, so it reads history
 * back to the merge base and no further. An absent ancestor cannot prove separation or a count.
 */
export async function compareCloudHistory(code: HistoryReader, left: Tip, right: Tip) {
  return walkCloudHistory(code, [left], [right]);
}

/**
 * `compareCloudHistory` from several tips on each side: `leftAhead` counts the commits some left tip reaches and no
 * right tip does, `rightAhead` the reverse (null when an absent ancestor leaves them unknown), and `bases` are the
 * commits where both sides meet. Every tip must be held.
 */
export async function walkCloudHistory(code: HistoryReader, lefts: readonly Tip[], rights: readonly Tip[]) {
  const history = new CommitHistory(code);
  const repositories = [...new Set([...lefts, ...rights].flatMap(tip => tip.repositories))];
  const missing = new Set<string>();
  const flags = new Map<string, number>();
  const queue: Commit[] = [];
  const queued = new Set<string>();
  const bases: string[] = [];
  let active = 0;
  const reach = async (hash: string, flag: number, required = false) => {
    const previous = flags.get(hash) ?? 0;
    const next = previous | flag;
    if (next === previous) return;
    flags.set(hash, next);
    if (queued.has(hash)) {
      if (!(previous & STALE) && next & STALE) active--;
      return;
    }
    const commit = await history.read(hash, repositories);
    if (!commit) {
      if (required) throw new Error(`Commit ${hash} is missing from the workspace's cloud repository`);
      missing.add(hash);
      return;
    }
    missing.delete(hash);
    const index = queue.findIndex(entry => entry.committedAt < commit.committedAt);
    queue.splice(index < 0 ? queue.length : index, 0, commit);
    queued.add(hash);
    if (!(next & STALE)) active++;
  };
  await Promise.all([...lefts, ...rights].map(tip => history.read(tip.head, repositories)));
  for (const left of lefts) await reach(left.head, LEFT, true);
  for (const right of rights) await reach(right.head, RIGHT, true);
  let oldest = Infinity, apart = false;
  for (let examined = 0; active > 0; examined++) {
    // The left history is read to its root and the right one is well past it: they share nothing, however long the right
    // one goes on.
    if (!bases.length && (queue[0]?.committedAt ?? 0) < oldest - COMMIT_DATE_SLACK_SECONDS && ![...missing, ...queued].some(hash => (flags.get(hash) ?? 0) & LEFT)) { apart = true; break; }
    if (examined >= STACK_WALK_LIMIT) throw new StackHistoryUnavailable(`Stack history exceeds ${STACK_WALK_LIMIT} commits`);
    const commit = queue.shift();
    if (!commit) break;
    if ((flags.get(commit.hash) ?? 0) & LEFT) oldest = Math.min(oldest, commit.committedAt);
    queued.delete(commit.hash);
    let flag = flags.get(commit.hash) ?? 0;
    if (!(flag & STALE)) {
      active--;
      if ((flag & (LEFT | RIGHT)) === (LEFT | RIGHT)) {
        bases.push(commit.hash);
        flag |= STALE;
        flags.set(commit.hash, flag);
      }
    }
    // Parents are read together: one after the other, a merged history costs a round trip for every commit.
    await Promise.all(commit.parents.map(parent => history.read(parent, repositories)));
    for (const parent of commit.parents) await reach(parent, flag);
  }
  const open = [...missing].filter(hash => !((flags.get(hash) ?? 0) & STALE)), complete = !open.length;
  const only = (side: number) => complete ? [...flags].filter(([hash, flag]) => !missing.has(hash) && (flag & (LEFT | RIGHT)) === side).length : null;
  return {
    complete, bases, leftAhead: only(LEFT), rightAhead: apart ? null : only(RIGHT),
    /** Ancestors of the left tips that no repository holds and no common commit makes irrelevant. */
    missing: open.filter(hash => (flags.get(hash) ?? 0) & LEFT),
    /** The left tips' whole history was read, and `hash` is in it. */
    holds: (hash: string) => !missing.has(hash) && Boolean((flags.get(hash) ?? 0) & LEFT),
  };
}

/** First-parent commits read per page, and at most, when looking for one tip on the other's first-parent chain. */
const FIRST_PARENT_PAGE = 500;
const FIRST_PARENT_LIMIT = 100_000;
/** Commit dates are not strictly ordered along a chain (clocks, rebases): the search runs this far past the target's
 * date before it gives up. */
const COMMIT_DATE_SLACK_SECONDS = 7 * 24 * 3_600;

/** Whether `target` is on `from`'s first-parent chain, read a page at a time and stopped once the chain is well past
 * `target`'s commit date. A branch moved forward by merges and fast-forwards keeps its old tip on that chain, so this
 * answers in a few reads where the full walk would read every merged commit in between. */
async function onFirstParentChain(code: HistoryReader, repositories: readonly string[], from: string, target: string): Promise<boolean> {
  const history = new CommitHistory(code);
  const goal = await history.read(target, repositories);
  if (!goal) return false;
  let next: string | undefined = from;
  for (let read = 0; next !== undefined && read < FIRST_PARENT_LIMIT;) {
    let page: Commit[] = [];
    for (const repository of repositories) {
      page = await code.log(repository, next, FIRST_PARENT_PAGE).catch(() => []);
      if (page.length) break;
    }
    if (!page.length) return false;
    for (const commit of page) {
      if (commit.hash === target) return true;
      if (commit.committedAt < goal.committedAt - COMMIT_DATE_SLACK_SECONDS) return false;
    }
    read += page.length;
    next = page[page.length - 1]?.parents[0];
  }
  return false;
}

/** How a branch at `commit` relates to `tip`: it already holds `tip` (equal or descended), fast-forwards to it, or has
 * `ahead` commits `tip` lacks (null when cloud history is too shallow to tell, which never counts as a fast-forward). */
export type ForwardPosition = { kind: 'holds' | 'forward' } | { kind: 'diverged'; ahead: number | null };
export async function forwardPosition(code: HistoryReader, repositories: readonly string[], commit: string, tip: string): Promise<ForwardPosition> {
  if (commit === tip) return { kind: 'holds' };
  // Moving a busy base branch forward passed more merged commits than the full walk reads (5,000, 2026-11-28); the old
  // tip is on the new one's first-parent chain, which proves the fast-forward in a few reads.
  if (await onFirstParentChain(code, repositories, tip, commit)) return { kind: 'forward' };
  if (await onFirstParentChain(code, repositories, commit, tip)) return { kind: 'holds' };
  const comparison = await compareCloudHistory(code, { head: commit, repositories }, { head: tip, repositories });
  // Reaching `tip` from `commit` proves containment even where older history is missing.
  if (comparison.bases.includes(tip)) return { kind: 'holds' };
  if (comparison.leftAhead === 0) return { kind: 'forward' };
  return { kind: 'diverged', ahead: comparison.leftAhead };
}

/**
 * A stacked workspace's last comparison with its parent, kept by the project per workspace: what `git merge-base`,
 * `git rev-list --count HEAD..parent` and `git merge-base --is-ancestor parent base` report on a machine, plus
 * `builtOn`, the commit the branch was built on: the merge base when it was first compared on this parent, moved to each
 * later merge base while the parent's history still holds the earlier one. When the parent's history no longer holds it
 * and the branch still does, the parent rewrote what the branch was built on (`baseRewritten`).
 */
const StackComparisonSchema = z.object({
  parentId: z.string(), mergeBase: z.string().nullable(), parentAhead: z.number(), parentMerged: z.enum(['merged', 'not-merged', 'unknown']),
  builtOn: z.string().nullable(), baseRewritten: z.boolean(),
});
type StackComparison = z.infer<typeof StackComparisonSchema>;
/** What the project keeps per stacked workspace: its last comparison, or why the commits it last read cannot be compared
 * with the comparison before (`earlier`, which the next comparison starts from). */
const StoredComparisonSchema = z.union([StackComparisonSchema, z.object({ unavailable: z.string(), earlier: StackComparisonSchema.nullable() })]);
type StoredComparison = z.infer<typeof StoredComparisonSchema>;

/** Cloud history that cannot answer a comparison for these commits (shallow, incomplete or too long): the same commits
 * give the same answer, so it is kept until one of them changes. */
class StackHistoryUnavailable extends Error {}

/** The project repository's copy of a branch: what Update base moves and new workspaces start from. */
export async function readProjectBranchTip(env: Env, projectId: string, branch: string): Promise<Tip | null> {
  const repository = artifactsProjectRepository(projectId);
  const head = await new ArtifactsCodeStore(env.ARTIFACTS).resolveRef(repository, `refs/heads/${branch}`);
  return head === null ? null : { head, repositories: [repository] };
}

/** When the newest commit in the project's copy of `branch` was made; null without one. */
export async function projectCopyFrom(env: Env, projectId: string, branch: string): Promise<string | null> {
  const tip = await readProjectBranchTip(env, projectId, branch);
  const commit = tip && await new ArtifactsCodeStore(env.ARTIFACTS).readCommit(tip.repositories[0]!, tip.head);
  return commit ? new Date(commit.committedAt * 1000).toISOString() : null;
}

/** One repository's tip, with its branch there. */
type RepositoryTip = { branch: string; tip: Tip | null };
/** A workspace's tips keyed by `repositoryKey`: the first repository's under `''`, so the first repositories of two
 * workspaces pair whatever their ids. */
export type RepositoryTips = ReadonlyMap<string, RepositoryTip>;

const tipOf = (head: string | null, repositories: readonly string[]): Tip | null => head === null ? null : { head, repositories };

/**
 * The project's base tip in each repository: the base workspace's checkpoint head of it, or for the first repository
 * the imported base branch before it has one. The base workspace's repositories are the project's and any other its
 * state holds; a repository's branch is the project's base branch for it, else its checkpoint's.
 */
export async function readCloudBaseTips(env: Env, userId: string, project: Pick<CloudProjectSummary, 'id' | 'baseBranch' | 'repositories'>): Promise<RepositoryTips> {
  const listed = workspaceRepositories(project.repositories ? { repositories: project.repositories.map(({ id, path }) => ({ repoId: id, path })) } : {});
  const first = listed[0]!;
  // The base workspace's stored state only: no runtime opens.
  const state = await accountObject(env.SPACE_AUTHORITY, `${userId}:${project.id}`).runtimeCommittedState(RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: project.id }), first);
  const list = [...listed, ...Object.entries(state).flatMap(([repoId, { path }]) => listed.some(repo => repo.repoId === repoId) ? [] : [{ repoId, path }])];
  const tips = new Map<string, RepositoryTip>([['', {
    branch: project.baseBranch,
    tip: state[first.repoId] ? tipOf(state[first.repoId]!.head, [artifactsWorkspaceRepository(project.id)]) : await readProjectBranchTip(env, project.id, project.baseBranch),
  }]]);
  for (const repo of list.slice(1)) {
    const entry = state[repo.repoId];
    if (entry) tips.set(repo.repoId, { branch: project.repositories?.find(candidate => candidate.id === repo.repoId)?.baseBranch ?? entry.branch, tip: tipOf(entry.head, [artifactsRepositoryOf(list, project.id, repo.repoId)]) });
  }
  return tips;
}

/**
 * Whether the origin's head of a branch is missing from GitSpace's copy: the project repository's base branch
 * (`workspace` null), else the workspace's committed checkpoint or, before it has one, the commit it was created from.
 * A commit no local repository holds is missing, and so is one only shallow history could reach: neither is proven
 * contained. The origin is the project's, so the first repository's checkpoint is the one compared.
 */
export async function behindOrigin(env: Env, userId: string, projectId: string, branch: string, workspace: Pick<CloudWorkspaceDefinition, 'id' | 'sourceCommit' | 'branch' | 'repositories'> | null, head: string): Promise<boolean> {
  const tip = workspace === null ? await readProjectBranchTip(env, projectId, branch) : (await readCommittedTips(env, userId, projectId, workspace)).get('')?.tip ?? null;
  if (tip === null) return true;
  if (tip.head === head) return false;
  const code = new ArtifactsCodeStore(env.ARTIFACTS);
  // The walk requires both commits; a commit no local repository holds is not contained.
  const held = async (hash: string) => {
    for (const repository of tip.repositories) if (await code.readCommit(repository, hash)) return true;
    return false;
  };
  if (!await held(head) || !await held(tip.head)) return true;
  return (await forwardPosition(code, tip.repositories, tip.head, head)).kind !== 'holds';
}

/**
 * A workspace's committed cloud head of each repository in its list, from its state. The first repository's is its
 * checkpoint, or before it has one the commit the workspace was created from; commit ids are content addresses, so
 * ancestors it forked from may be read from the project repository. Another repository's is its state entry, read from
 * its own cloud repository, and its branch is the entry's. Stored state only; no runtime opens.
 */
async function readCommittedTips(env: Env, userId: string, projectId: string, workspace: Pick<CloudWorkspaceDefinition, 'id' | 'sourceCommit' | 'branch' | 'repositories'>): Promise<RepositoryTips> {
  const state = await accountObject(env.SPACE_AUTHORITY, `${userId}:${workspace.id}`).runtimeCommittedState(RuntimeIdentitySchema.parse({ projectId, workspaceId: workspace.id }), workspaceRepositories(workspace)[0]!);
  return committedTips(projectId, workspace, state);
}

/** `readCommittedTips` from the workspace's state's repositories, already read. */
export function committedTips(projectId: string, workspace: Pick<CloudWorkspaceDefinition, 'id' | 'sourceCommit' | 'branch' | 'repositories'>, state: WorkspaceState['repositories']): RepositoryTips {
  const list = workspaceRepositories(workspace);
  const saved = state[list[0]!.repoId];
  const tips = new Map<string, RepositoryTip>([['', { branch: workspace.branch, tip: tipOf(saved ? saved.head : workspace.sourceCommit, [artifactsWorkspaceRepository(workspace.id), artifactsProjectRepository(projectId)]) }]]);
  for (const repo of list.slice(1)) {
    const entry = state[repo.repoId];
    if (entry) tips.set(repo.repoId, { branch: entry.branch, tip: tipOf(entry.head, [artifactsRepositoryOf(list, workspace.id, repo.repoId)]) });
  }
  return tips;
}

/** Why commits can't be compared whose history the cloud lacks, and what brings it back: the computer that holds them
 * sends them (`runtime.history.missing`). Where it can't, a workspace made from the pushed branch has them, and so has
 * the project's copy then, which the older workspace is read from too. */
export const EARLIER_COMMITS_ELSEWHERE = 'earlier commits of this branch haven’t reached GitSpace. The computer they were made on sends them by itself once it’s online. If this stays, push the branch and start a new workspace from it.';

/** Compares a stacked workspace (`child`) with its parent and the parent with the base, from the stored comparison
 * `previous` (whose `builtOn` the rewrite check starts from). */
async function compareStack(code: HistoryReader, child: Tip, parentTip: Tip, base: Tip | null, parent: Pick<CloudWorkspaceDefinition, 'id' | 'branch' | 'sourceCommit'>, baseBranch: string, previous: StackComparison | null): Promise<StackComparison> {
  const stack = await compareCloudHistory(code, parentTip, child);
  if (!stack.complete) throw new StackHistoryUnavailable(`How this workspace differs from the one it builds on can’t be shown yet: ${EARLIER_COMMITS_ELSEWHERE}`);
  let merged: StackStatus['parentMerged'] = 'not-merged';
  if (parentMerges(parent, parentTip.head, baseBranch)) {
    if (!base) merged = 'unknown';
    else {
      const comparison = await compareCloudHistory(code, parentTip, base);
      if (comparison.bases.includes(parentTip.head)) merged = 'merged';
      else if (!comparison.complete) merged = 'unknown';
    }
  }
  const mergeBase = stack.bases[0] ?? null;
  const earlier = previous?.parentId === parent.id ? previous.builtOn : null;
  let builtOn = mergeBase;
  let rewritten = false;
  if (earlier !== null && earlier !== mergeBase) {
    const repositories = [...new Set([...parentTip.repositories, ...child.repositories])];
    // A commit no repository holds any more is held by neither branch.
    const known = (await Promise.all(repositories.map(repository => code.readCommit(repository, earlier)))).some(commit => commit !== null);
    if (known && (await forwardPosition(code, repositories, parentTip.head, earlier)).kind !== 'holds' && (await forwardPosition(code, repositories, child.head, earlier)).kind === 'holds') {
      builtOn = earlier;
      rewritten = true;
    }
  }
  return { parentId: parent.id, mergeBase, parentAhead: stack.leftAhead ?? 0, parentMerged: merged, builtOn, baseRewritten: rewritten };
}

/**
 * Whether a parent at `head` can have merged into the base: it has commits of its own, its head being past the commit it
 * started from. A parent with none (just created, or never committed) is contained in the base it was created from
 * without having merged anything; a parent working on the base branch itself trivially reaches it.
 */
function parentMerges(parent: Pick<CloudWorkspaceDefinition, 'branch' | 'sourceCommit'>, head: string, baseBranch: string): boolean {
  return parent.branch !== baseBranch && head !== parent.sourceCommit;
}

/** A repository's stored comparison and the commits and branches it compared (`source`). */
type StoredEntry = { source: string; result: StoredComparison };
/** The comparisons of a workspace's repositories other than the first, kept by `repoId` beside the first's in its row. */
const StoredRepositoriesSchema = z.object({ repositories: z.record(z.string(), z.object({ source: z.string(), result: StoredComparisonSchema })) });
/** A repository's reading in a stacked workspace: its comparison (null when not compared), what to store, and its
 * position. */
type RepositoryReading = {
  repo: WorkspaceRepository; parentBranch: string | null; baseBranch: string; baseTip: string | null; result: StoredComparison | null; entry: StoredEntry | null;
  position: Omit<StackComparison, 'parentId'> & { unavailable: string | null };
};

/** One repository's comparison from heads already read: the stored one while the commits and branches it compared are
 * unchanged, else a new one; `entry` is what to store, null when the stored one stands. */
async function repositoryComparison(code: HistoryReader, child: Tip, parentTip: Tip, base: Tip | null, parent: Pick<CloudWorkspaceDefinition, 'id' | 'branch' | 'sourceCommit'>, baseBranch: string, stored: StoredEntry | undefined): Promise<{ result: StoredComparison; entry: StoredEntry | null }> {
  // The comparison depends only on these commits and branches, so it is computed once per change of any of them.
  const source = JSON.stringify([child.head, parentTip.head, base?.head ?? null, parent.id, parent.branch, parent.sourceCommit, baseBranch]);
  if (stored?.source === source) return { result: stored.result, entry: null };
  const previous = stored ? 'unavailable' in stored.result ? stored.result.earlier : stored.result : null;
  try {
    const result = await compareStack(code, child, parentTip, base, parent, baseBranch, previous);
    return { result, entry: { source, result } };
  } catch (error) {
    if (!(error instanceof StackHistoryUnavailable)) throw error;
    const result = { unavailable: error.message, earlier: previous };
    return { result, entry: { source, result } };
  }
}

/**
 * One stacked workspace's position against its `stackedOn` parent from heads already read, repository by repository:
 * each repository of the workspace against the same repository of the parent, the first against the first. Each
 * comparison is stored while its commits and branches are unchanged. A repository without a child or parent head (a
 * checkout only on a machine) is not compared. `readBase` reads the base tips; with one repository it is read only for
 * a comparison. The top-level fields are the first repository's, and history too shallow to compare it fails the
 * whole position; another repository's reads as unavailable in `repositories`. Another repository has no
 * `sourceCommit`, so a parent with no commits of its own in it may read as merged once the base holds its head.
 */
async function stackPosition(authority: DurableObjectStub<ProjectAuthorityDO>, code: HistoryReader, input: {
  workspaceId: string; list: readonly WorkspaceRepository[]; child: RepositoryTips; parent: Pick<CloudWorkspaceDefinition, 'id' | 'name' | 'branch' | 'sourceCommit'>; parentTips: RepositoryTips;
  readBase(): Promise<RepositoryTips>; baseBranch: string; stored: { source: string; resultJson: string } | undefined;
}): Promise<StackStatus> {
  const json: unknown = input.stored ? JSON.parse(input.stored.resultJson) : null;
  const parsed = StoredComparisonSchema.safeParse(json);
  const storedFirst = input.stored && parsed.success ? { source: input.stored.source, result: parsed.data } : undefined;
  const storedOthers = StoredRepositoriesSchema.safeParse(json).data?.repositories ?? {};
  const several = input.list.length > 1;
  const positions = await Promise.all(input.list.map(async (repo, index): Promise<RepositoryReading> => {
    const key = index === 0 ? '' : repo.repoId;
    const child = input.child.get(key)?.tip ?? null;
    const parentAt = input.parentTips.get(key);
    const base = (child && parentAt?.tip) || several ? (await input.readBase()).get(key) : undefined;
    const baseBranch = base?.branch ?? input.baseBranch;
    const reading = { repo, parentBranch: parentAt?.branch ?? null, baseBranch, baseTip: base?.tip?.head ?? null };
    if (!child || !parentAt?.tip) return { ...reading, result: null, entry: null, position: { mergeBase: null, parentAhead: 0, parentMerged: parentAt?.tip ? 'not-merged' : 'unknown', builtOn: null, baseRewritten: false, unavailable: null } };
    const parent = { id: input.parent.id, branch: parentAt.branch, sourceCommit: index === 0 ? input.parent.sourceCommit : null };
    const { result, entry } = await repositoryComparison(code, child, parentAt.tip, base?.tip ?? null, parent, baseBranch, index === 0 ? storedFirst : storedOthers[repo.repoId]);
    const position: RepositoryReading['position'] = 'unavailable' in result
      ? { mergeBase: null, parentAhead: 0, parentMerged: 'unknown', builtOn: null, baseRewritten: false, unavailable: result.unavailable }
      : { ...result, unavailable: null };
    return { ...reading, result, entry, position };
  }));
  const [first, ...others] = positions;
  if (!first) throw new Error('The workspace has no repositories');
  if (positions.some(reading => reading.entry)) {
    // A row stores the first repository's comparison as before; one never compared stores a source no comparison has.
    const head = first.entry ?? storedFirst ?? { source: '', result: { unavailable: 'Not compared', earlier: null } };
    const repositories = Object.fromEntries(others.flatMap(reading => {
      const kept = reading.entry ?? storedOthers[reading.repo.repoId];
      return kept ? [[reading.repo.repoId, kept]] : [];
    }));
    await authority.putStackComparison(input.workspaceId, head.source, JSON.stringify(several ? { ...head.result, repositories } : head.result));
  }
  if (first.result && 'unavailable' in first.result) throw new StackHistoryUnavailable(first.result.unavailable);
  const notes = positions.flatMap((reading, index) => {
    const note = reading.parentBranch === null ? null : stackPositionNote({ name: input.parent.name, branch: reading.parentBranch }, reading.baseBranch, reading.position);
    return note === null ? [] : [index === 0 ? note : `In ${reading.repo.path}: ${note}`];
  });
  const { mergeBase, parentAhead, parentMerged, baseRewritten } = first.position;
  return {
    parentId: input.parent.id, parentBranch: input.parent.branch, baseBranch: input.baseBranch, mergeBase, parentAhead, parentMerged, baseRewritten, instruction: notes.length ? notes.join(' ') : null,
    ...(several ? { repositories: Object.fromEntries(positions.map(({ repo, parentBranch, baseTip, position }) => [repo.repoId, {
      path: repo.path, parentBranch, baseTip, mergeBase: position.mergeBase, parentAhead: position.parentAhead, parentMerged: position.parentMerged, baseRewritten: position.baseRewritten, unavailable: position.unavailable,
    }])) } : {}),
  };
}

/** A stacked workspace's position against its `stackedOn` parent, from cloud checkpoints and Artifacts history; for a
 * workspace on the base branch itself, whether a reset of the base branch took its start away (`baseResetPosition`).
 * Null when the workspace is not in the project. */
export async function readCloudStackStatus(env: Env, userId: string, projectId: string, workspaceId: string): Promise<StackStatus | null> {
  const authority = accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
  const [project, workspaces, relations, stored] = await Promise.all([authority.getProject(), authority.listWorkspaces(), authority.listWorkspaceRelations(), authority.stackComparisons()]);
  if (!project) throw new Error(`Project ${projectId} is unavailable`);
  const workspace = workspaces.find(entry => entry.id === workspaceId && entry.lifecycle !== 'deleting');
  if (!workspace) return null;
  const baseBranch = project.baseBranch;
  const stackedOn = relations[workspaceId]?.stackedOn ?? null;
  const parent = workspaces.find(entry => entry.id === stackedOn && entry.lifecycle !== 'deleting');
  if (!parent) {
    const reset = baseResetCandidate(project, workspace)
      ? await baseResetPosition(env, authority, new ArtifactsCodeStore(env.ARTIFACTS), project, workspace, (await readCommittedTips(env, userId, projectId, workspace)).get('')?.tip ?? null, stored[workspaceId])
      : null;
    return reset ?? { parentId: null, parentBranch: null, baseBranch, mergeBase: null, parentAhead: 0, parentMerged: 'unknown', baseRewritten: false, instruction: null };
  }
  const [child, parentTips] = await Promise.all([readCommittedTips(env, userId, projectId, workspace), readCommittedTips(env, userId, projectId, parent)]);
  let base: Promise<RepositoryTips> | undefined;
  const readBase = () => base ??= readCloudBaseTips(env, userId, project);
  return stackPosition(authority, new ArtifactsCodeStore(env.ARTIFACTS), { workspaceId, list: workspaceRepositories(workspace), child, parent, parentTips, readBase, baseBranch, stored: stored[workspaceId] });
}

/** What a workspace on the base branch keeps about the base's last reset (`baseResetPosition`): whether it took the
 * workspace's start away, null when cloud history could not tell. */
const BaseResetReadingSchema = z.object({ baseReset: z.boolean().nullable() });

/** Whether `workspace` may have lost its start to the base branch's last reset: a workspace with a start, created
 * before that reset of the branch in use. Only such a workspace's history is read. */
function baseResetCandidate(project: Pick<CloudProjectSummary, 'baseBranch' | 'rewrite'>, workspace: Pick<CloudWorkspaceDefinition, 'sourceCommit' | 'createdAt' | 'kind'>): boolean {
  const reset = project.rewrite?.lastReset;
  return !!reset && reset.branch === project.baseBranch && workspace.sourceCommit !== null && workspace.kind === 'worktree' && Date.parse(reset.at) > Date.parse(workspace.createdAt);
}

/**
 * A workspace on the base branch (stacked on nothing) whose start, its `sourceCommit`, is no longer reachable from the
 * project's copy of the base branch after a reset of that branch, while its own branch (`child`, its committed head)
 * still holds that start: `git rebase --onto <new head> <sourceCommit>` moves its own commits onto the new base.
 * Restack cannot do it: it changes only what a workspace is measured against and never moves commits, and this
 * workspace is measured against the base already. Null when the start is still on the base, the branch no longer holds
 * it (it was rebased), or cloud history cannot tell. The reading is kept per workspace beside the stack comparisons,
 * keyed by the commits it read, so an unchanged one walks nothing.
 */
async function baseResetPosition(env: Env, authority: DurableObjectStub<ProjectAuthorityDO>, code: HistoryReader, project: Pick<CloudProjectSummary, 'id' | 'baseBranch'>, workspace: Pick<CloudWorkspaceDefinition, 'id' | 'sourceCommit'>, child: Tip | null, stored: { source: string; resultJson: string } | undefined): Promise<StackStatus | null> {
  const start = workspace.sourceCommit;
  const base = await readProjectBranchTip(env, project.id, project.baseBranch);
  if (base === null || child === null || start === null) return null;
  const source = JSON.stringify(['base-reset', child.head, base.head, start]);
  let rewritten = stored?.source === source ? BaseResetReadingSchema.safeParse(JSON.parse(stored.resultJson)).data?.baseReset : undefined;
  if (rewritten === undefined) {
    const repositories = [...new Set([...base.repositories, ...child.repositories])];
    try {
      rewritten = (await forwardPosition(code, repositories, base.head, start)).kind !== 'holds' && (await forwardPosition(code, repositories, child.head, start)).kind === 'holds';
    } catch (error) {
      if (!(error instanceof StackHistoryUnavailable)) throw error;
      rewritten = null;
    }
    await authority.putStackComparison(workspace.id, source, JSON.stringify({ baseReset: rewritten }));
  }
  if (!rewritten) return null;
  return {
    parentId: null, parentBranch: null, baseBranch: project.baseBranch, mergeBase: null, parentAhead: 0, parentMerged: 'unknown', baseRewritten: true,
    baseReset: { sourceCommit: start, head: base.head },
    instruction: `${project.baseBranch} was reset to origin's rewritten history, and the commit this workspace started from (${start.slice(0, 7)}) is no longer on it. If you want your branch on the new ${project.baseBranch}: \`git rebase --onto ${base.head} ${start}\`. Restack cannot do this: it only changes what a workspace is measured against and never moves commits. Optional.`,
  };
}

/**
 * Every open stacked workspace's position against its parent, and every open workspace on the base branch whose start
 * the base branch's last reset took away (`baseResetPosition`), for the project view: the base tips and each
 * workspace's committed heads read at most once (stored checkpoints only; no runtime opens and no machine is asked),
 * and each comparison reused while its commits are unchanged. A workspace whose position can't be read (cloud history
 * too shallow, an object failing) is left out, and the others are still returned.
 */
export async function readCloudStackPositions(env: Env, userId: string, project: Pick<CloudProjectSummary, 'id' | 'baseBranch' | 'repositories' | 'rewrite'>, worktrees: readonly CloudWorkspaceDefinition[], relations: Readonly<Record<string, WorkspaceRelations>>): Promise<Map<string, StackStatus>> {
  const byId = new Map(worktrees.map(definition => [definition.id, definition]));
  const open = worktrees.filter(definition => definition.lifecycle !== 'archived');
  const stacked = open.flatMap(definition => {
    const parent = byId.get(relations[definition.id]?.stackedOn ?? '');
    return parent ? [{ definition, parent }] : [];
  });
  const onBase = open.filter(definition => !byId.has(relations[definition.id]?.stackedOn ?? '') && baseResetCandidate(project, definition));
  if (!stacked.length && !onBase.length) return new Map();
  const authority = accountObject(env.PROJECT_AUTHORITY, `${userId}:${project.id}`);
  const code = new ArtifactsCodeStore(env.ARTIFACTS);
  const heads = new Map<string, Promise<RepositoryTips>>();
  const tips = (definition: CloudWorkspaceDefinition) => {
    const read = heads.get(definition.id) ?? readCommittedTips(env, userId, project.id, definition);
    heads.set(definition.id, read);
    return read;
  };
  const stored = authority.stackComparisons();
  let base: Promise<RepositoryTips> | undefined;
  const readBase = () => base ??= readCloudBaseTips(env, userId, project);
  const read = async (definition: CloudWorkspaceDefinition, position: () => Promise<StackStatus | null>): Promise<[string, StackStatus] | null> => {
    try {
      const status = await position();
      return status === null ? null : [definition.id, status];
    } catch (error) {
      console.error('Stack position was not read', { workspaceId: definition.id, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  };
  const positions = await Promise.all([
    ...stacked.map(({ definition, parent }) => read(definition, async () => {
      const [comparisons, child, parentTips] = await Promise.all([stored, tips(definition), tips(parent)]);
      return stackPosition(authority, code, { workspaceId: definition.id, list: workspaceRepositories(definition), child, parent, parentTips, readBase, baseBranch: project.baseBranch, stored: comparisons[definition.id] });
    })),
    ...onBase.map(definition => read(definition, async () => {
      const [comparisons, child] = await Promise.all([stored, tips(definition)]);
      return baseResetPosition(env, authority, code, project, definition, child.get('')?.tip ?? null, comparisons[definition.id]);
    })),
  ]);
  return new Map(positions.filter(entry => entry !== null));
}

/** What a stacked workspace's parent has that its branch lacks, or that the parent merged or rewrote what the branch was
 * built on, told to its agent as information with the optional command; null while the branch holds everything its
 * parent has. */
function stackPositionNote(parent: { name: string; branch: string }, baseBranch: string, comparison: Pick<StackComparison, 'parentAhead' | 'parentMerged' | 'builtOn' | 'baseRewritten'>): string | null {
  if (comparison.parentMerged === 'merged') return `${parent.name} merged into ${baseBranch}: restacking onto ${baseBranch} (unstacking this workspace) measures it against ${baseBranch}. If you want your branch to hold only your own commits: \`git rebase --onto ${baseBranch} ${parent.branch}\`. Optional.`;
  if (comparison.baseRewritten && comparison.builtOn) return `${parent.name} rewrote the commits your branch was built on. If you want your branch on its new history: \`git rebase --onto ${parent.branch} ${comparison.builtOn}\`. Optional.`;
  if (comparison.parentAhead > 0) return `You merge after ${parent.name}. Its branch has ${comparison.parentAhead} ${comparison.parentAhead === 1 ? 'commit' : 'commits'} yours doesn't. If you want to build on them: \`git rebase ${parent.branch}\`. Optional.`;
  return null;
}

/** The history walks of a workspace's last base reading, with the commits and branches they were read from. */
const BaseReadingSchema = z.object({ source: z.string(), merged: z.boolean(), subject: z.string().nullable(), behind: z.number().nullable(), overlapping: z.number().nullable() });

/**
 * What a workspace builds on, for its agent's Base line (runtime-core `workspace-base.ts`): its stack parent's branch
 * when it is stacked, else the project's base branch. Read from cloud checkpoints and Artifacts history, so no runtime
 * and no machine opens. `head` is the workspace's own committed cloud head; without one (a checkout only on a machine)
 * the reading has no behind count or overlap. `overlapping` counts the files changed both on the branch and on the base
 * since their merge base, two tree comparisons that read only differing directories. The walks depend only on the
 * commits and branches read, so `storage` (the workspace's own) keeps the last reading and an unchanged one walks
 * nothing. Null when the workspace is not in the project. A Base line names one branch and one head, so the reading is
 * the first repository's: the parent's checkpoint, the base tip and `head` are each the first repository's.
 */
export async function readCloudWorkspaceBase(env: Env, storage: DurableObjectStorage, userId: string, projectId: string, workspaceId: string, head: string | null): Promise<WorkspaceBase | null> {
  const authority = accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
  const [project, workspaces, relations] = await Promise.all([authority.getProject(), authority.listWorkspaces(), authority.listWorkspaceRelations()]);
  if (!project) throw new Error(`Project ${projectId} is unavailable`);
  if (!workspaces.some(entry => entry.id === workspaceId && entry.lifecycle !== 'deleting')) return null;
  const baseBranch = project.baseBranch;
  const stackedOn = relations[workspaceId]?.stackedOn ?? null;
  const parent = workspaces.find(entry => entry.id === stackedOn && entry.lifecycle !== 'deleting');
  const [saved, base] = await Promise.all([
    parent ? accountObject(env.SPACE_AUTHORITY, `${userId}:${parent.id}`).runtimeCodeCheckpoint(RuntimeIdentitySchema.parse({ projectId, workspaceId: parent.id })) : null,
    readCloudBaseTips(env, userId, project).then(tips => tips.get('')?.tip ?? null),
  ]);
  // A parent whose checkout is only on a machine has no cloud head: nothing is read for it.
  const target = parent ? (saved?.headCommit ? { head: saved.headCommit, repositories: [artifactsWorkspaceRepository(parent.id)] } : null) : base;
  const position = parent ? { id: parent.id, name: parent.name, branch: parent.branch } : null;
  if (!target) return { baseBranch, parent: position && { ...position, merged: false }, head: null, subject: null, behind: null, overlapping: null };
  const source = JSON.stringify([head, target.head, parent?.branch ?? null, parent?.sourceCommit ?? null, parent ? base?.head ?? null : null, baseBranch]);
  const stored: unknown = await storage.get('base.reading');
  let reading = stored === undefined ? null : BaseReadingSchema.parse(stored);
  if (reading?.source !== source) {
    const code = new ArtifactsCodeStore(env.ARTIFACTS);
    const [repository] = target.repositories;
    if (repository === undefined) throw new Error('The base has no repository');
    const commit = await code.readCommit(repository, target.head);
    const merged = parent && parentMerges(parent, target.head, baseBranch) && base ? (await compareCloudHistory(code, target, base)).bases.includes(target.head) : false;
    let behind: number | null = null;
    let overlapping: number | null = null;
    if (head !== null) {
      const own = artifactsWorkspaceRepository(workspaceId);
      const comparison = await compareCloudHistory(code, target, { head, repositories: [own, artifactsProjectRepository(projectId)] });
      behind = comparison.leftAhead;
      const [mergeBase] = comparison.bases;
      if (behind && mergeBase !== undefined && commit) {
        const [from, mine] = await Promise.all([code.readCommit(repository, mergeBase), code.readCommit(own, head)]);
        if (from && mine) {
          const [theirs, ours] = await Promise.all([code.changedSnapshotPaths(repository, from.treeHash, commit.treeHash), code.changedSnapshotPaths(own, from.treeHash, mine.treeHash)]);
          const changed = new Set(ours.map(change => change.path));
          overlapping = theirs.filter(change => changed.has(change.path)).length;
        }
      }
    }
    reading = { source, merged, subject: commit?.message.split('\n', 1)[0]?.trim() || null, behind, overlapping };
    await storage.put('base.reading', reading);
  }
  return { baseBranch, parent: position && { ...position, merged: reading.merged }, head: target.head, subject: reading.subject, behind: reading.behind, overlapping: reading.overlapping };
}
