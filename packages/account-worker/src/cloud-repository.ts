import { accountObject } from './account-objects.js';
import { ArtifactsCodeStore, cloudRepositoryOf, projectCode } from '@gitspace/runtime-workspace-do';
import { artifactsRepositoryOf, listedPathOf, locate, workspaceLayoutOf, workspaceRepositories, type WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import { projectRepositories, type CloudProjectSummary, type RemoteBranchState } from '@gitspace/protocol/project-authority';
import { RuntimeIdentitySchema, type RuntimeGitCheckpoint, type WorkspaceStatePin } from '@gitspace/protocol-runtime';
import { collectBytes, parseGitLfsPointer } from '@gitspace/protocol-workspace';
import {
  repositoryDiffViewSchema, repositoryFileViewSchema, repositoryStatusEntrySchema,
  type ChangeGuideState, type RepositoryDiffView, type RepositoryFileView, type RepositoryMode, type RepositoryStatus, type RepositoryStatusEntry, type RepositoryTreeEntry, type ReviewAnchorContext,
} from '@gitspace/protocol/inspector-contract';
import type { InspectorCloudContext } from './account-inspector-data.js';
import { createAccountGitLfsStore } from './git-lfs-store.js';
import { compareCloudHistory, EARLIER_COMMITS_ELSEWHERE, walkCloudHistory } from './cloud-stack-status.js';
import { gitFilePatch, type PatchSide } from './git-patch.js';
import { GitObjects, type CachedPatch } from './git-object-cache.js';
import { CODEOWNERS_MAX_BYTES, CODEOWNERS_PATHS, readCodeOwners, type CodeOwners } from './codeowners.js';
import type { ReviewChange, ReviewCommits, ReviewOwnersFile } from './workspace-review.js';

/** The same limits the cloud `read` tool enforces. */
const CLOUD_FILE_READ_LIMIT = 8 * 1024 * 1024;
const LFS_POINTER_LIMIT = 1024;
/** File patches one diff request builds at once; the shared content budget still bounds their bytes. */
const DIFF_CONCURRENCY = 8;
/** Lines of a CODEOWNERS file that a review names as skipped. */
const OWNERS_SKIPPED_SHOWN = 20;

type FileEntry = { oid: string; mode: string };
/** A path in one snapshot: a directory's tree, a file, or nothing. Submodule links are not files the Inspector can show, as on a machine. */
type Node = { tree: string } | { file: FileEntry } | null;
type Pair = { before?: FileEntry; after?: FileEntry };
/** A changed file at its workspace path, and the repository checkout it is in. */
type Change = Pair & { at: RepositoryCheckout; path: string; status: RepositoryStatus; staged: boolean; working: boolean };
/** Content bytes a request may still read; reservations precede materialization. */
type Budget = { remaining: number };

/** One repository's committed checkout: the HEAD, index and worktree root trees of its checkpoint, read from its
 * Artifacts repository. Paths in its trees and checkpoint are repository paths. */
interface RepositoryCheckout {
  repo: WorkspaceRepository;
  objects: GitObjects;
  /** The checkpoint facts diffs consult; a checkout pinned to two commits has neither. */
  checkpoint: Pick<RuntimeGitCheckpoint, 'conflicts' | 'lfs'>;
  headCommit: string;
  baseCommit: string;
  /** `baseCommit` is where the workspace began: its branch shares no commit with the base branch. */
  began: boolean;
  /** The branch base mode compares against; null in every other mode and in a pinned checkout. */
  baseRef: string | null;
  /** Null before the repository's first commit. */
  head: string | null;
  index: string;
  worktree: string;
  base: string | null;
}

/** A cloud workspace's committed checkouts, one per repository. Paths in and out are workspace paths: a repository's
 * paths carry its mount. */
export interface CloudCheckout {
  source: InspectorCloudContext;
  list: readonly WorkspaceRepository[];
  generation: number;
  /** The repositories with a checkout, in list order; never empty. */
  repositories: readonly RepositoryCheckout[];
}

/** Commits a pinned read compares, keyed by `repoId`: base mode compares `base` with `head`, and every other mode reads `head`. */
export type PinnedCommits = Readonly<Record<string, { base: string; head: string }>>;
/** A Review Guide's commits: `state` per repository, the legacy fields the first repository's. */
type GuideCommits = { headCommit: string; baseCommit: string | null; state?: ChangeGuideState };

function nodeOf(entry: ArtifactsTreeEntry): Node {
  if (entry.type === 'tree') return { tree: entry.hash };
  return entry.type === 'gitlink' ? null : { file: { oid: entry.hash, mode: entry.mode } };
}

/** The object at `path` in a snapshot, reading only the trees along that path. */
async function resolve(objects: GitObjects, root: string | null, path: string | null): Promise<Node> {
  let node: Node = root === null ? null : { tree: root };
  if (path === null) return node;
  for (const name of path.split('/')) {
    if (!node || !('tree' in node)) return null;
    const child: ArtifactsTreeEntry | undefined = (await objects.tree(node.tree)).find(entry => entry.name === name);
    node = child ? nodeOf(child) : null;
  }
  return node;
}

/** Records every file that differs between two nodes at `path`, as `git diff-tree -r`: equal subtrees are never read. */
async function differences(objects: GitObjects, before: Node, after: Node, path: string, out: Map<string, Pair>): Promise<void> {
  const beforeTree = before && 'tree' in before ? before.tree : null;
  const afterTree = after && 'tree' in after ? after.tree : null;
  if (beforeTree !== null && beforeTree === afterTree) return;
  const beforeFile = before && 'file' in before ? before.file : undefined;
  const afterFile = after && 'file' in after ? after.file : undefined;
  if ((beforeFile || afterFile) && !(beforeFile && afterFile && beforeFile.oid === afterFile.oid && beforeFile.mode === afterFile.mode)) {
    out.set(path, { before: beforeFile, after: afterFile });
  }
  if (beforeTree === null && afterTree === null) return;
  const [beforeEntries, afterEntries] = await Promise.all([beforeTree === null ? [] : objects.tree(beforeTree), afterTree === null ? [] : objects.tree(afterTree)]);
  const children = new Map<string, [Node, Node]>();
  for (const entry of beforeEntries) children.set(entry.name, [nodeOf(entry), null]);
  for (const entry of afterEntries) {
    const pair = children.get(entry.name);
    if (pair) pair[1] = nodeOf(entry);
    else children.set(entry.name, [null, nodeOf(entry)]);
  }
  await Promise.all([...children].map(([name, [left, right]]) => differences(objects, left, right, path ? `${path}/${name}` : name, out)));
}

/** Files under `selected` that differ between two snapshots; a null `before` lists every file of `after`. */
async function treeChanges(objects: GitObjects, before: string | null, after: string | null, selected: string | null): Promise<Map<string, Pair>> {
  const [left, right] = await Promise.all([resolve(objects, before, selected), resolve(objects, after, selected)]);
  const out = new Map<string, Pair>();
  await differences(objects, left, right, selected ?? '', out);
  return out;
}

/** Every file under `path` in a snapshot. */
async function inventory(objects: GitObjects, root: string | null, path: string | null): Promise<Map<string, FileEntry>> {
  const files = await treeChanges(objects, null, root, path);
  return new Map([...files].map(([file, { after }]) => [file, after!]));
}

type ComparedSource = Pick<InspectorCloudContext, 'project' | 'workspace' | 'authority'>;
/**
 * The tips of `branch` as the cloud holds them, and how to compare `head` with them; null when no repository holds the
 * branch. A machine's remote-tracking name (`origin/<name>`) names the same branch. The project's copy counts, else the
 * workspace's: a workspace repository keeps the project's default branch as it was when it was forked, and against that
 * one, work taken in from a newer base would count as the workspace's own. The copy stands still until Update base moves
 * it, so the head the origin last had counts too once its commits are here (`holdOriginHead`): what `head` took in from
 * the origin lies below it. Until then they are asked for. Of both, `head` is compared with the newest commit it shares.
 * `HEAD`, the origin's default branch, is read from the project's copy only: a workspace repository's HEAD is its own
 * branch.
 */
async function comparedWith(env: Env, source: ComparedSource, repo: WorkspaceRepository, objects: GitObjects, head: string, branch: string) {
  const base = projectBaseOf(source.project, repo), name = branch.startsWith('origin/') ? branch.slice('origin/'.length) : branch, store = new ArtifactsCodeStore(env.ARTIFACTS);
  const history = objects.history(), repositories = [objects.repository];
  const tip = await store.resolveRef(base.repository, name) ?? (name === 'HEAD' ? null : await store.resolveRef(objects.repository, name));
  const origin = name === base.branch ? base.origin?.head ?? null : null, held = origin !== null && await history.readCommit(objects.repository, origin) !== null;
  if (origin !== null && !held) await source.authority.wantOriginHead().catch((error: unknown) => { console.warn(JSON.stringify({ event: 'origin_head_not_asked_for', projectId: source.project.id, message: error instanceof Error ? error.message : String(error) })); });
  const tips = [...new Set([...(tip === null ? [] : [tip]), ...(held ? [origin] : [])])];
  return tips.length ? { tips, compare: () => walkCloudHistory(history, [{ head, repositories }], tips.map(each => ({ head: each, repositories }))) } : null;
}

/** `repo`'s base branch in the project (`'HEAD'`: its origin's default branch), the project-level copy of it
 * (`projectCode`), which holds that branch as imported from the origin, and what the origin last had of it where that is
 * more than the copy: known for the first repository only. */
function projectBaseOf(project: CloudProjectSummary, repo: WorkspaceRepository): { branch: string; repository: string; origin: RemoteBranchState | null } {
  const available = projectRepositories(project);
  const entry = available.find(candidate => candidate.id === repo.repoId);
  if (!entry) throw new Error(`Repository ${repo.repoId} at ${repo.path} is not a repository of project ${project.id}`);
  return {
    branch: entry.baseBranch, repository: projectCode(project.id, { list: workspaceLayoutOf(available), repoId: repo.repoId }).repository,
    origin: entry === available[0] && project.remote?.behind ? project.remote : null,
  };
}

/** What `head` is compared with in `repo`, read from its workspace copy (`objects`) and its project copy: its merge base
 * with `branch`, or the commit the workspace began at (`began`) where nothing leads to one: the branch has another root,
 * or is older than what the cloud keeps of a branch's history (`ARTIFACTS_COPY_DEPTH`), so no computer has the rest
 * either. A branch neither copy holds is an error naming the repository and the branch. */
async function repositoryBase(env: Env, source: ComparedSource, repo: WorkspaceRepository, objects: GitObjects, head: string, branch: string): Promise<{ commit: string; began: boolean }> {
  const found = await comparedWith(env, source, repo, objects, head, branch);
  if (found === null) {
    const named = branch === 'HEAD' ? 'The default branch' : `Base branch ${branch}`;
    throw new Error(`${named} of repository ${repo.repoId} at ${repo.path} is in neither this workspace's nor the project's cloud repository`);
  }
  // Kept for these two commits, as nothing that arrives later changes it, unless commits are missing: those can arrive.
  const unkept: { began?: string } = {};
  const compared = await objects.mergeBase(head, found.tips.join('+'), async () => {
    const comparison = await found.compare(), began = source.workspace.sourceCommit;
    if (comparison.complete && comparison.bases[0]) return comparison.bases[0];
    if (began && comparison.holds(began)) {
      if (!comparison.missing.length) return `began ${began}`;
      const repositories = [objects.repository];
      if ((await compareCloudHistory(objects.history(), { head, repositories }, { head: began, repositories })).complete) unkept.began = began;
    }
    throw new Error(comparison.missing.length ? `What changed since ${branch} can’t be shown yet: ${EARLIER_COMMITS_ELSEWHERE}` : `This branch shares no commit with ${branch}, so there is nothing to compare it with`);
  }).catch((error: unknown) => {
    if (unkept.began === undefined) throw error;
    return `began ${unkept.began}`;
  });
  return { commit: compared.replace('began ', ''), began: compared.startsWith('began ') };
}

/** The commits of `head`'s history that neither the workspace's copy of repository `repoId` nor the project's holds, so
 * that what the branch changed can't be told; none where its base is found, or where the branch has no base. */
export async function missingHistory(env: Env, source: InspectorCloudContext, repoId: string, head: string): Promise<string[]> {
  const list = workspaceRepositories(source.workspace), repo = list.find(entry => entry.repoId === repoId);
  if (!repo) throw new Error(`Repository ${repoId} is not in the workspace`);
  if (source.workspace.kind === 'base') return [];
  return withObjects(env, [copiesOf(source, list, repo)], async ([held]) => {
    const objects = held!;
    // A head the cloud has not received yet comes with its own save.
    const found = await objects.history().readCommit(objects.repository, head) ? await comparedWith(env, source, repo, objects, head, projectBaseOf(source.project, repo).branch) : null;
    return found === null ? [] : (await found.compare()).missing;
  });
}

/**
 * One repository's checkout at its checkpoint. Base mode compares against the merge base of HEAD and `baseRef` when a
 * caller names one, else the repository's own base branch in the project (`projectBaseOf`), each repository read from
 * its workspace copy and its project copy. A base workspace compares its HEAD with itself.
 */
async function readRepositoryCheckout(
  env: Env, source: InspectorCloudContext, mode: RepositoryMode, baseRef: string | null, repo: WorkspaceRepository, checkpoint: RuntimeGitCheckpoint, objects: GitObjects,
): Promise<RepositoryCheckout> {
  // A just-initialized scratch workspace has no HEAD yet: its initial index commit stands in for it.
  const headCommit = checkpoint.headCommit ?? checkpoint.indexCommit;
  const branch = mode === 'base' ? baseRef ?? projectBaseOf(source.project, repo).branch : null;
  const { commit: baseCommit, began } = branch !== null && source.workspace.kind !== 'base' && checkpoint.headCommit
    ? await repositoryBase(env, source, repo, objects, checkpoint.headCommit, branch)
    : { commit: headCommit, began: false };
  const [head, base] = await Promise.all([
    checkpoint.headCommit === null ? null : objects.commitTree(checkpoint.headCommit),
    mode === 'base' ? objects.commitTree(baseCommit) : null,
  ]);
  return { repo, objects, checkpoint, headCommit, baseCommit, began, baseRef: branch, head, index: checkpoint.indexTree, worktree: checkpoint.worktreeTree, base: mode === 'base' ? base : head };
}

/** The workspace's cloud copy of `repo` and the project's. */
function copiesOf(source: InspectorCloudContext, list: readonly WorkspaceRepository[], repo: WorkspaceRepository): { own: string; project: string } {
  return { own: artifactsRepositoryOf(list, source.workspace.id, repo.repoId), project: projectBaseOf(source.project, repo).repository };
}

/** Runs `use` with the objects of each repository named, all handles released afterwards. What a workspace's own copy
 * lacks is read from the project's: a branch that reached the cloud without its history left its base's files there. */
async function withObjects<T>(env: Env, repositories: readonly { own: string; project: string }[], use: (objects: GitObjects[]) => Promise<T>): Promise<T> {
  const store = new ArtifactsCodeStore(env.ARTIFACTS);
  const objects = repositories.map(({ own, project }) => {
    const workspace = store.reader(own), base = store.reader(project), inProject = new Set<string>();
    return new GitObjects({
      readTree: async oid => await workspace.readTree(oid) ?? base.readTree(oid),
      readBlob: async (oid, maxBytes) => await workspace.readBlob(oid, maxBytes) ?? base.readBlob(oid, maxBytes),
      readCommit: async oid => {
        const held = await workspace.readCommit(oid);
        if (held) return held;
        inProject.add(oid);
        return base.readCommit(oid);
      },
      // Asked for the history of a commit it lacks, a repository fails, and the read is tried again for seconds.
      log: (commit, limit) => (inProject.has(commit) ? base : workspace).log(commit, limit),
      close: async () => { await Promise.all([workspace.close(), base.close()]); },
    }, own);
  });
  try { return await use(objects); }
  finally { await Promise.all(objects.map(handle => handle.close())); }
}

/** Runs `read` against the workspace's checkouts: each repository's checkpoint in the workspace state. */
export async function withCloudCheckout<T>(
  env: Env, userId: string, source: InspectorCloudContext, mode: RepositoryMode, baseRef: string | null, read: (checkout: CloudCheckout) => Promise<T>,
): Promise<T> {
  const list = workspaceRepositories(source.workspace);
  const identity = RuntimeIdentitySchema.parse({ projectId: source.project.id, workspaceId: source.workspace.id });
  const { repositories } = await accountObject(env.SPACE_AUTHORITY, `${userId}:${source.workspace.id}`).runtimeRepositoryState(identity, list[0]!);
  const held = list.filter(repo => Object.hasOwn(repositories, repo.repoId));
  return withObjects(env, held.map(repo => ({ own: cloudRepositoryOf(list, source.workspace.id, repo, repositories), project: projectBaseOf(source.project, repo).repository })), async objects => read({
    source, list, generation: source.placement?.generation ?? 0,
    repositories: await Promise.all(held.map((repo, index) => readRepositoryCheckout(env, source, mode, baseRef, repo, repositories[repo.repoId]!.checkpoint, objects[index]!))),
  }));
}

/** Runs `read` against fixed commits of the repositories `commits` names, each read from its cloud repository. */
export async function withPinnedCloudCheckout<T>(env: Env, source: InspectorCloudContext, commits: PinnedCommits, read: (checkout: CloudCheckout) => Promise<T>): Promise<T> {
  const list = workspaceRepositories(source.workspace);
  const pinned = list.filter(repo => Object.hasOwn(commits, repo.repoId));
  if (!pinned.length) throw new Error('No repository of the workspace has pinned commits');
  return withObjects(env, pinned.map(repo => copiesOf(source, list, repo)), async objects => read({
    source, list, generation: source.placement?.generation ?? 0,
    repositories: await Promise.all(pinned.map(async (repo, index) => {
      const { base: baseCommit, head: headCommit } = commits[repo.repoId]!;
      const handle = objects[index]!;
      const [head, base] = await Promise.all([handle.commitTree(headCommit), handle.commitTree(baseCommit)]);
      return { repo, objects: handle, checkpoint: {}, headCommit, baseCommit, began: false, baseRef: null, head, index: head, worktree: head, base };
    })),
  }));
}

/** A workspace file as it was at `commit` of the repository holding it. */
export async function cloudRepositoryFileAt(env: Env, userId: string, source: InspectorCloudContext, path: string, commit: string): Promise<RepositoryFileView> {
  const found = locate(workspaceRepositories(source.workspace), path);
  if (!found) throw new Error(`${path} is in no repository of the workspace`);
  return withPinnedCloudCheckout(env, source, { [found.repo.repoId]: { base: commit, head: commit } }, checkout => cloudRepositoryFile(env, userId, checkout, 'current', path));
}

/** The code a workspace's review anchors are checked against: each repository's committed HEAD, read from stored state
 * only. Undefined while the first repository has no commit, which anchors without a repository compare with. */
export async function reviewAnchorContextOf(env: Env, userId: string, source: InspectorCloudContext): Promise<ReviewAnchorContext | undefined> {
  const list = workspaceRepositories(source.workspace);
  const state = await accountObject(env.SPACE_AUTHORITY, `${userId}:${source.workspace.id}`)
    .runtimeCommittedState(RuntimeIdentitySchema.parse({ projectId: source.project.id, workspaceId: source.workspace.id }), list[0]!);
  const headCommit = state[list[0]!.repoId]?.head;
  if (!headCommit) return undefined;
  const repositories = Object.fromEntries(list.flatMap((repo): [string, string][] => {
    const head = state[repo.repoId]?.head;
    return head ? [[repo.repoId, head]] : [];
  }));
  return { generation: source.placement?.generation ?? 0, headCommit, repositories };
}

/** `heads` of the workspace's repositories, each with the base it is compared with: its merge base with that
 * repository's base branch in the project. */
export async function reviewCommits(env: Env, source: InspectorCloudContext, heads: Readonly<Record<string, string>>): Promise<ReviewCommits> {
  const list = workspaceRepositories(source.workspace), held = list.filter(repo => Object.hasOwn(heads, repo.repoId));
  return withObjects(env, held.map(repo => copiesOf(source, list, repo)), async objects => Object.fromEntries(await Promise.all(held.map(async (repo, index) => {
    const head = heads[repo.repoId]!;
    const { commit: base, began } = await repositoryBase(env, source, repo, objects[index]!, head, projectBaseOf(source.project, repo).branch);
    return [repo.repoId, { path: repo.path, head, base, ...(began ? { began } : {}) }] as const;
  }))));
}

/** Each repository's CODEOWNERS file at the tip of its base branch, from the project's copy first, which is the
 * origin's; a repository without one is left out. `owners`: null when it could not be read, `problem` saying why. */
export async function cloudCodeOwners(env: Env, source: InspectorCloudContext, repoIds: readonly string[]): Promise<(ReviewOwnersFile & { owners: CodeOwners | null })[]> {
  const list = workspaceRepositories(source.workspace), store = new ArtifactsCodeStore(env.ARTIFACTS);
  const found = await Promise.all(list.filter(repo => repoIds.includes(repo.repoId)).map(async (repo): Promise<(ReviewOwnersFile & { owners: CodeOwners | null }) | null> => {
    let path: string = CODEOWNERS_PATHS[0];
    try {
      const base = projectBaseOf(source.project, repo), branch = base.branch.startsWith('origin/') ? base.branch.slice('origin/'.length) : base.branch;
      for (const repository of branch === 'HEAD' ? [base.repository] : [base.repository, artifactsRepositoryOf(list, source.workspace.id, repo.repoId)]) {
        // The newest one, as the comparison uses it: origin's, where its commits are here.
        const tip = base.origin?.head && repository === base.repository && await store.readCommit(repository, base.origin.head) ? base.origin.head : await store.resolveRef(repository, branch);
        if (!tip) continue;
        const text = await withObjects(env, [{ own: repository, project: repository }], async ([held]) => {
          const objects = held!, root = await objects.tree(await objects.commitTree(tip));
          for (path of CODEOWNERS_PATHS) {
            const [first, second] = path.split('/'), folder = second === undefined ? null : root.find(entry => entry.name === first && entry.type === 'tree');
            if (folder === undefined) continue;
            const file = (folder === null ? root : await objects.tree(folder.hash)).find(entry => entry.name === (second ?? first) && entry.type === 'blob');
            if (!file) continue;
            const bytes = await objects.blob(file.hash, size => { if (size >= CODEOWNERS_MAX_BYTES) throw new Error('It is 3 MB or more, which GitHub doesn’t read either'); });
            if (!bytes) throw new Error('Its content is missing from the cloud copy');
            return new TextDecoder().decode(bytes);
          }
          return null;
        });
        if (text === null) return null;
        const owners = readCodeOwners(text);
        return { repoId: repo.repoId, path: listedPathOf(repo, path), problem: null, skipped: owners.skipped.slice(0, OWNERS_SKIPPED_SHOWN), owners };
      }
      return null;
    } catch (error) { return { repoId: repo.repoId, path: listedPathOf(repo, path), problem: error instanceof Error ? error.message : String(error), skipped: [], owners: null }; }
  }));
  return found.filter(one => one !== null);
}

/**
 * A Review Guide's commits per repository: the heads it records and its bases, or with `since` that revision's heads.
 * A guide without `state`, or a state without the first repository, gives the first repository its legacy fields. A
 * repository without both commits is not pinned.
 */
export function guideCommits(source: InspectorCloudContext, guide: GuideCommits, since?: Omit<GuideCommits, 'baseCommit'>): PinnedCommits {
  const list = workspaceRepositories(source.workspace);
  const commits: Record<string, { base: string; head: string }> = {};
  for (const repo of list) {
    const first = repo === list[0];
    const recorded = guide.state?.repositories[repo.repoId];
    const head = recorded?.head ?? (first ? guide.headCommit : null);
    const base = since
      ? since.state?.repositories[repo.repoId]?.head ?? (first ? since.headCommit : null)
      : recorded?.base ?? (first ? guide.baseCommit : null);
    if (head !== null && base !== null) commits[repo.repoId] = { base, head };
  }
  return commits;
}

/**
 * The workspace state a Review Guide put at `workspace.pin` records. The first repository's head, base and base ref are
 * the guide's own. Every other repository's head is its head at the pin, and its base the merge base of that head and
 * its base branch in the project, found as base mode finds it (`repositoryBase`); a repository without a commit has
 * neither base nor base ref.
 */
export async function guideState(
  env: Env, source: InspectorCloudContext, guide: { headCommit: string; baseCommit: string; baseRef: string }, workspace: { firstRepoId: string; pin: WorkspaceStatePin },
): Promise<ChangeGuideState> {
  const list = workspaceRepositories(source.workspace);
  const entries = Object.entries(workspace.pin.repositories);
  const others = entries.flatMap(([repoId, entry]) => {
    const repo = list.find(candidate => candidate.repoId === repoId);
    if (!repo) throw new Error(`Repository ${repoId} at ${entry.path} is in the workspace state but not in the workspace`);
    return repoId === workspace.firstRepoId || entry.head === null ? [] : [{ repo, head: entry.head }];
  });
  type Recorded = ChangeGuideState['repositories'][string];
  const bases = await withObjects(env, others.map(({ repo }) => copiesOf(source, list, repo)), objects => Promise.all(others.map(async ({ repo, head }, index): Promise<[string, Recorded]> => {
    const branch = projectBaseOf(source.project, repo).branch;
    const base = source.workspace.kind === 'base' ? head : (await repositoryBase(env, source, repo, objects[index]!, head, branch)).commit;
    return [repo.repoId, { head, base, baseRef: branch }];
  })));
  const recorded = new Map(bases);
  return {
    version: workspace.pin.stateVersion,
    repositories: Object.fromEntries(entries.map(([repoId, entry]) => [repoId, repoId === workspace.firstRepoId
      ? { head: guide.headCommit, base: guide.baseCommit, baseRef: guide.baseRef }
      : recorded.get(repoId) ?? { head: entry.head, base: null, baseRef: null }])),
  };
}

/** `withPinnedCloudCheckout` for a Review Guide's commits. A read that fails while a repository's cloud copy lacks one
 * of them (a guide stored before guide puts published their commits) says which, and how to bring it there. */
export async function withGuideCheckout<T>(env: Env, source: InspectorCloudContext, commits: PinnedCommits, read: (checkout: CloudCheckout) => Promise<T>): Promise<T> {
  try { return await withPinnedCloudCheckout(env, source, commits, read); }
  catch (error) {
    const code = new ArtifactsCodeStore(env.ARTIFACTS);
    const list = workspaceRepositories(source.workspace);
    for (const repo of list) {
      const pinned = commits[repo.repoId];
      if (!pinned) continue;
      const repository = artifactsRepositoryOf(list, source.workspace.id, repo.repoId);
      for (const { role, commit } of [{ role: 'base', commit: pinned.base }, { role: 'head', commit: pinned.head }]) {
        if (await code.readCommit(repository, commit) === null) throw new Error(`This guide's ${role} commit ${commit.slice(0, 12)} isn't in GitSpace's copy of the workspace. Put the guide again from a workspace whose machine is online; GitSpace fetches the commit then.`, { cause: error });
      }
    }
    throw error;
  }
}

/** The checkout of `repo`; a repository without one is refused. */
function checkoutOf(checkout: CloudCheckout, repo: WorkspaceRepository): RepositoryCheckout {
  const at = checkout.repositories.find(entry => entry.repo === repo);
  if (!at) throw new Error(`Repository ${repo.repoId} at ${repo.path} has no cloud checkout`);
  return at;
}

/** What a base-mode checkout compares under `path`, as a block names it. One repository: its base branch with the merge
 * base, and its head. Several: their base branches, each diffed against its own merge base, and no single head. */
export function cloudComparison(checkout: CloudCheckout, path: string | null): { base: string; head: string | null } {
  const selected = selections(checkout, path).map(({ at }) => at);
  const refs = selected.map(at => {
    if (at.baseRef === null) throw new Error('Only a base-mode checkout compares against a base branch');
    return at.baseRef;
  });
  if (selected.length === 1) return { base: `${refs[0]} (merge base ${selected[0]!.baseCommit.slice(0, 7)})`, head: selected[0]!.headCommit.slice(0, 7) };
  const named = `${[...new Set(refs)].join(' / ')} (each repository's own merge base)`;
  return { base: named.length <= 200 ? named : 'each repository\'s base branch', head: null };
}

/** A repository checkout and the repository path selected in it, null for its root. */
type Selection = { at: RepositoryCheckout; selected: string | null };
/** What a workspace path selects: every repository for the whole workspace (null), the repository holding a path inside
 * one, and each repository mounted under a folder above them. */
function selections(checkout: CloudCheckout, path: string | null): Selection[] {
  if (path === null) return checkout.list.map(repo => ({ at: checkoutOf(checkout, repo), selected: null }));
  const found = locate(checkout.list, path);
  if (found) return [{ at: checkoutOf(checkout, found.repo), selected: found.repoPath === '.' ? null : found.repoPath }];
  const below = checkout.list.filter(repo => repo.path.startsWith(`${path}/`));
  if (!below.length) throw new Error(`${path} is in no repository of the workspace`);
  return below.map(repo => ({ at: checkoutOf(checkout, repo), selected: null }));
}

/** The checkout holding a workspace file path, and its path in that repository. */
function fileOf(checkout: CloudCheckout, path: string): { at: RepositoryCheckout; located: string } {
  const found = locate(checkout.list, path);
  if (!found) throw new Error(`${path} is in no repository of the workspace`);
  return { at: checkoutOf(checkout, found.repo), located: found.repoPath };
}

/** The snapshots each mode compares: the same pair as its machine `git status`/`git diff` counterpart. */
function compared(at: RepositoryCheckout, mode: RepositoryMode): { before: string | null; after: string } {
  return {
    before: mode === 'base' ? at.base : mode === 'working' ? at.index : at.head,
    after: mode === 'staged' ? at.index : at.worktree,
  };
}

/** Changes under the repository path `selected`, at workspace paths, from tree diffs that read only the subtrees whose ids differ. */
async function changes(at: RepositoryCheckout, mode: RepositoryMode, selected: string | null): Promise<Change[]> {
  const { objects, head, index, worktree } = at;
  const { before, after } = compared(at, mode);
  const diffs = new Map<string, Promise<Map<string, Pair>>>();
  const diff = (left: string | null, right: string | null) => {
    const key = `${left}:${right}`;
    let pending = diffs.get(key);
    if (!pending) {
      pending = treeChanges(objects, left, right, selected);
      diffs.set(key, pending);
    }
    return pending;
  };
  const [main, staged, working] = await Promise.all([diff(before, after), mode === 'base' ? null : diff(head, index), diff(index, worktree)]);
  const conflicts = new Set((at.checkpoint.conflicts ?? []).filter(path => selected === null || path === selected || path.startsWith(`${selected}/`)));
  const result: Change[] = [];
  for (const path of new Set([...main.keys(), ...conflicts])) {
    let pair = main.get(path);
    if (!pair) {
      // A conflicted path whose compared entries are equal or absent.
      const [left, right] = await Promise.all([resolve(objects, before, path), resolve(objects, after, path)]);
      pair = { before: left && 'file' in left ? left.file : undefined, after: right && 'file' in right ? right.file : undefined };
    }
    const change = conflicts.has(path) ? 'conflicted' : !pair.before ? 'added' : !pair.after ? 'deleted' : 'modified';
    // Absent from the index but present in the worktree.
    const untracked = mode !== 'staged' && working.has(path) && working.get(path)!.before === undefined;
    result.push({
      ...pair, at, path: listedPathOf(at.repo, path), status: untracked && change === 'added' ? 'untracked' : change,
      staged: mode === 'base' ? !untracked : staged!.has(path), working: mode === 'base' || untracked || working.has(path),
    });
  }
  return result;
}

/** Every selected repository's changes, by workspace path. */
async function selectedChanges(selected: readonly Selection[], mode: RepositoryMode): Promise<Change[]> {
  const listed = await Promise.all(selected.map(({ at, selected: path }) => changes(at, mode, path)));
  return listed.flat().sort((left, right) => left.path.localeCompare(right.path));
}

export async function cloudRepositoryStatus(checkout: CloudCheckout, mode: RepositoryMode, path: string | null): Promise<RepositoryStatusEntry[]> {
  return (await selectedChanges(selections(checkout, path), mode)).map(change => repositoryStatusEntrySchema.parse({
    spaceId: checkout.source.identity.spaceId, generation: checkout.generation, mode, path: change.path,
    status: change.status, oldPath: null, staged: change.staged, working: change.working,
  }));
}

/** Which of `folders` hold a file named in `manifests` in the working copy, reading one tree per folder. A folder in no
 * repository with a checkout holds no files. */
export async function cloudPackageFolders(checkout: CloudCheckout, folders: readonly string[], manifests: Readonly<Record<string, true>>): Promise<Set<string>> {
  const found = await Promise.all(folders.map(async folder => {
    const located = locate(checkout.list, folder);
    const at = located && checkout.repositories.find(entry => entry.repo === located.repo);
    if (!located || !at) return [];
    const node = await resolve(at.objects, at.worktree, located.repoPath === '.' ? null : located.repoPath);
    return node && 'tree' in node && (await at.objects.tree(node.tree)).some(entry => entry.type !== 'tree' && Object.hasOwn(manifests, entry.name)) ? [folder] : [];
  }));
  return new Set(found.flat());
}

/** The files a repository's tree lists under `selected`, at workspace paths. */
async function treeFiles(at: RepositoryCheckout, mode: RepositoryMode, selected: string | null): Promise<[string, FileEntry][]> {
  const { objects } = at;
  const compare = compared(at, mode);
  const seen = new Map<string | null, Promise<Map<string, FileEntry>>>();
  const scan = (root: string | null): Promise<Map<string, FileEntry>> => {
    let pending = seen.get(root);
    if (!pending) {
      pending = inventory(objects, root, selected);
      seen.set(root, pending);
    }
    return pending;
  };
  const [before, current, index, head] = await Promise.all([scan(compare.before), scan(compare.after), scan(at.index), scan(at.head)]);
  const entries = new Map([...before, ...current]);
  // As on a machine: environment and artifact mounts are never repository content, nor untracked build output.
  return [...entries].filter(([candidate]) => !candidate.startsWith('.gitspace/environments/') && !candidate.startsWith('.gitspace/artifacts/')
    && (index.has(candidate) || head.has(candidate) || (!candidate.startsWith('node_modules/') && !candidate.startsWith('dist/'))))
    .map(([candidate, entry]) => [listedPathOf(at.repo, candidate), entry]);
}

function excludedRepoEntry(repoPath: string, tracked: boolean): boolean {
  if (repoPath === '.gitspace/environments' || repoPath.startsWith('.gitspace/environments/')) return true;
  if (repoPath === '.gitspace/artifacts' || repoPath.startsWith('.gitspace/artifacts/')) return true;
  if (!tracked && (repoPath === 'node_modules' || repoPath.startsWith('node_modules/') || repoPath === 'dist' || repoPath.startsWith('dist/'))) return true;
  return false;
}

/** Immediate children of `selected` inside one repository checkout, reading only the single target tree per distinct snapshot. */
async function shallowSelectionEntries(
  selection: Selection, mode: RepositoryMode, rootPath: string | null,
  identity: { spaceId: string; generation: number; mode: RepositoryMode },
  changed: readonly Change[], statusByPath: ReadonlyMap<string, RepositoryStatus>,
): Promise<RepositoryTreeEntry[]> {
  const { at, selected } = selection;
  // Mounted sub-repositories above `selected`: emit only the next path segment toward the mount root.
  if (at.repo.path !== '.' && selected === null && (rootPath === null || at.repo.path.startsWith(`${rootPath}/`))) {
    const relative = rootPath === null ? at.repo.path : at.repo.path.slice(rootPath.length + 1);
    const segment = relative.split('/')[0]!;
    const dirPath = rootPath === null ? segment : `${rootPath}/${segment}`;
    const dirStatus = changed.find(change => change.path === dirPath || change.path.startsWith(`${dirPath}/`))?.status ?? 'clean';
    return [{ ...identity, path: dirPath, name: segment, kind: 'directory', status: dirStatus, oldPath: null, blobId: null, size: null }];
  }
  const { objects } = at;
  const compare = compared(at, mode);
  const treeCache = new Map<string | null, Promise<readonly ArtifactsTreeEntry[]>>();
  const readDir = (root: string | null): Promise<readonly ArtifactsTreeEntry[]> => {
    let pending = treeCache.get(root);
    if (!pending) {
      pending = (async () => {
        const node = await resolve(objects, root, selected);
        return node && 'tree' in node ? objects.tree(node.tree) : [];
      })();
      treeCache.set(root, pending);
    }
    return pending;
  };
  const [beforeList, afterList, indexList, headList] = await Promise.all([readDir(compare.before), readDir(compare.after), readDir(at.index), readDir(at.head)]);
  const beforeByName = new Map(beforeList.map(entry => [entry.name, entry]));
  const afterByName = new Map(afterList.map(entry => [entry.name, entry]));
  const trackedNames = new Set([...indexList.map(entry => entry.name), ...headList.map(entry => entry.name)]);
  const names = new Set([...beforeByName.keys(), ...afterByName.keys()]);
  const results: RepositoryTreeEntry[] = [];
  for (const name of names) {
    const entry = afterByName.get(name) ?? beforeByName.get(name)!;
    if (entry.type === 'gitlink') continue;
    const repoPath = selected === null ? name : `${selected}/${name}`;
    if (excludedRepoEntry(repoPath, trackedNames.has(name))) continue;
    const wsPath = listedPathOf(at.repo, repoPath);
    if (entry.type === 'tree') {
      const dirStatus = changed.find(change => change.path.startsWith(`${wsPath}/`))?.status ?? 'clean';
      results.push({ ...identity, path: wsPath, name, kind: 'directory', status: dirStatus, oldPath: null, blobId: null, size: null });
    } else {
      results.push({
        ...identity, path: wsPath, name, kind: entry.mode === '120000' ? 'symlink' : 'file',
        status: statusByPath.get(wsPath) ?? 'clean', oldPath: null, blobId: entry.hash, size: null,
      });
    }
  }
  return results;
}

export async function cloudRepositoryTree(checkout: CloudCheckout, mode: RepositoryMode, path: string | null, shallow = false): Promise<RepositoryTreeEntry[]> {
  const selected = selections(checkout, path);
  const identity = { spaceId: checkout.source.identity.spaceId, generation: checkout.generation, mode, ...(checkout.repositories.some(({ began }) => began) ? { comparedWith: 'start' as const } : {}) };
  if (shallow) {
    const changed = await selectedChanges(selected, mode);
    const statusByPath = new Map(changed.map(change => [change.path, change.status]));
    const children = (await Promise.all(selected.map(item => shallowSelectionEntries(item, mode, path, identity, changed, statusByPath)))).flat();
    const byKey = new Map<string, RepositoryTreeEntry>();
    for (const entry of children) byKey.set(`${entry.kind}:${entry.path}`, entry);
    // At the root, also include changed files (and their parent directories) so the Changed filter and badge work immediately.
    if (path === null) {
      for (const change of changed) {
        const entry = change.after ?? change.before;
        if (!entry) continue;
        const parts = change.path.split('/');
        for (let depth = 1; depth < parts.length; depth += 1) {
          const dirPath = parts.slice(0, depth).join('/');
          const dirKey = `directory:${dirPath}`;
          const existing = byKey.get(dirKey);
          if (!existing || existing.status === 'clean') {
            byKey.set(dirKey, { ...identity, path: dirPath, name: parts[depth - 1]!, kind: 'directory', status: change.status, oldPath: null, blobId: null, size: null });
          }
        }
        const kind = entry.mode === '120000' ? 'symlink' : 'file';
        byKey.set(`${kind}:${change.path}`, {
          ...identity, path: change.path, name: parts.at(-1)!, kind,
          status: change.status, oldPath: null, blobId: entry.oid, size: null,
        });
      }
    }
    return [...byKey.values()].sort((left, right) => left.path.split('/').length - right.path.split('/').length || left.path.localeCompare(right.path) || (left.kind === 'directory' ? -1 : 1));
  }
  const [changed, files] = await Promise.all([selectedChanges(selected, mode), Promise.all(selected.map(({ at, selected: repoPath }) => treeFiles(at, mode, repoPath)))]);
  const statusByPath = new Map(changed.map(change => [change.path, change.status]));
  const listed = files.flat().sort(([left], [right]) => left.split('/').length - right.split('/').length || left.localeCompare(right));
  const tree: RepositoryTreeEntry[] = [];
  const directoryStatuses = new Map<string, RepositoryStatus>();
  for (const [entryPath, entry] of listed) {
    const status = statusByPath.get(entryPath) ?? 'clean';
    const parts = entryPath.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) {
      const directory = parts.slice(0, depth).join('/');
      const existing = directoryStatuses.get(directory);
      if (existing === undefined || existing === 'clean') directoryStatuses.set(directory, status);
    }
    tree.push({
      ...identity, path: entryPath, name: parts.at(-1)!, kind: entry.mode === '120000' ? 'symlink' : 'file',
      status, oldPath: null, blobId: entry.oid, size: null,
    });
  }
  for (const [directory, status] of directoryStatuses) {
    tree.push({ ...identity, path: directory, name: directory.split('/').at(-1)!, kind: 'directory', status, oldPath: null, blobId: null, size: null });
  }
  return tree.sort((left, right) => left.path.split('/').length - right.path.split('/').length || left.path.localeCompare(right.path) || (left.kind === 'directory' ? -1 : 1));
}

/** Text when the bytes are NUL-free UTF-8, otherwise base64, exactly as the machine Inspector decides. */
function decodeContents(bytes: Uint8Array): { content: string; encoding: 'utf-8' | 'base64'; binary: boolean } {
  const text = decodeText(bytes);
  if (text !== null) return { content: text, encoding: 'utf-8', binary: false };
  let binary = '';
  for (let offset = 0; offset < bytes.byteLength; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return { content: btoa(binary), encoding: 'base64', binary: true };
}

function decodeText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return null; }
}

function reserve(budget: Budget, size: number, tooLarge: (size: number) => Error): void {
  if (size > budget.remaining) throw tooLarge(size);
  budget.remaining -= size;
}


/**
 * A blob's content, with an LFS pointer replaced by its payload. Sizes are reserved from `budget` before any
 * content is materialized; `tooLarge` explains a refusal.
 */
async function readCloudContent(
  env: Env, userId: string, source: InspectorCloudContext, objects: GitObjects, path: string, entry: FileEntry, budget: Budget, tooLarge: (size: number) => Error,
): Promise<{ bytes: Uint8Array; lfs: boolean }> {
  const bytes = await objects.blob(entry.oid, size => reserve(budget, size, tooLarge));
  if (!bytes) throw new Error(`${path} is missing from the cloud repository`);
  const pointer = entry.mode !== '120000' && bytes.byteLength <= LFS_POINTER_LIMIT ? parseGitLfsPointer(bytes) : null;
  if (!pointer) return { bytes, lfs: false };
  // The payload, not its pointer, counts against the budget.
  budget.remaining += bytes.byteLength;
  reserve(budget, pointer.size, tooLarge);
  // The store verifies oid and size while streaming.
  const payload = await (await createAccountGitLfsStore(env, userId, source.project.id, `inspector:${source.workspace.id}`)).get(pointer);
  if (!payload) throw new Error(`LFS file ${path} (${pointer.size} bytes) needs a machine to download its content from origin.`);
  return { bytes: await collectBytes(payload, pointer.size), lfs: true };
}

export async function cloudRepositoryFile(env: Env, userId: string, checkout: CloudCheckout, mode: RepositoryMode, path: string): Promise<RepositoryFileView> {
  const { at, located } = fileOf(checkout, path);
  const node = await resolve(at.objects, mode === 'base' ? at.base : mode === 'staged' ? at.index : at.worktree, located);
  const where = mode === 'base' ? `at ${at.baseCommit}` : mode === 'staged' ? 'in the index' : 'in the workspace';
  if (!node || !('file' in node)) throw new Error(`${path} does not exist ${where}`);
  const entry = node.file;
  const { bytes, lfs } = await readCloudContent(env, userId, checkout.source, at.objects, path, entry, { remaining: CLOUD_FILE_READ_LIMIT },
    size => new Error(`File ${path} (${size} bytes) exceeds the 8 MiB cloud read limit; use a machine to read its content.`));
  if (!lfs && mode !== 'base' && mode !== 'staged' && at.checkpoint.lfs?.heldBack.some(held => held.path === located)) {
    throw new Error(`LFS file ${path} needs a machine to restore committed content.`);
  }
  const status = (await changes(at, mode, located)).find(change => change.path === path)?.status ?? 'clean';
  return repositoryFileViewSchema.parse({
    spaceId: checkout.source.identity.spaceId, generation: checkout.generation, mode, path,
    kind: entry.mode === '120000' ? 'symlink' : 'file', ...decodeContents(bytes),
    blobId: entry.oid, commitId: mode === 'base' ? at.baseCommit : at.headCommit, headCommit: at.headCommit, status,
  });
}

/** One changed file's patch, cached by both sides' blob ids, modes and path; a cached patch reserves the bytes it compared. */
async function filePatch(env: Env, userId: string, source: InspectorCloudContext, change: Change, budget: Budget, tooLarge: (size: number) => Error): Promise<CachedPatch> {
  const { path, before, after, at } = change;
  // A mode-only change, or a conflicted path absent from both sides, needs no content.
  if ((before && after && before.oid === after.oid) || (!before && !after)) {
    return { ...gitFilePatch(path, before ? { ...before, text: '' } : null, after ? { ...after, text: '' } : null), sizes: [null, null] };
  }
  const side = async (entry: FileEntry | undefined): Promise<[PatchSide | null, number | null]> => {
    if (!entry) return [null, null];
    const { bytes } = await readCloudContent(env, userId, source, at.objects, path, entry, budget, tooLarge);
    return [{ oid: entry.oid, mode: entry.mode, text: decodeText(bytes) }, bytes.byteLength];
  };
  const key = `${before?.oid ?? ''}:${before?.mode ?? ''}:${after?.oid ?? ''}:${after?.mode ?? ''}:${path}`;
  const { value, cached } = await at.objects.patch(key, async () => {
    const [[left, leftSize], [right, rightSize]] = await Promise.all([side(before), side(after)]);
    return { ...gitFilePatch(path, left, right), sizes: [leftSize, rightSize] };
  });
  if (cached) for (const size of value.sizes) if (size !== null) reserve(budget, size, tooLarge);
  return value;
}

/** Runs `run` over `items` with at most `limit` in flight; the first failure stops new work and is rethrown once all settle. */
async function forEachLimited<T>(items: readonly T[], limit: number, run: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const failures: unknown[] = [];
  const worker = async () => {
    while (failures.length === 0 && next < items.length) {
      const index = next++;
      try { await run(items[index]!, index); }
      catch (error) { failures.push(error); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failures.length > 0) throw failures[0];
}

/** Raised when a file or cumulative diff exceeds the 8 MiB cloud read budget so callers can omit just that file. */
class CloudDiffBudgetError extends Error {}

/** Synthetic diff stub for a file whose content exceeded the 8 MiB cloud read budget. */
function omittedOversizedPatch(path: string, reason: string): CachedPatch {
  return {
    patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +0,0 @@\n# Omitted: ${reason}\n`,
    additions: 0,
    deletions: 0,
    binary: true,
    sizes: [null, null],
  };
}

/**
 * Every file whose change `commits` hold, with a fingerprint of the change: a hash of the file's path and patch without
 * its blob ids and line numbers, so that it stays the same while the change reads the same, wherever it has moved to. A
 * binary file, and one whose content is past what a request reads, is told by its two blobs instead. A change `known`
 * holds between the same blobs is taken from there.
 */
export async function cloudReviewChanges(env: Env, userId: string, source: InspectorCloudContext, commits: PinnedCommits, known: readonly ReviewChange[]): Promise<ReviewChange[]> {
  const earlier = new Map(known.map(change => [change.path, change]));
  return withPinnedCloudCheckout(env, source, commits, async checkout => {
    const listed = await selectedChanges(checkout.repositories.map(at => ({ at, selected: null })), 'base');
    const budget: Budget = { remaining: CLOUD_FILE_READ_LIMIT };
    const found: ReviewChange[] = new Array(listed.length);
    await forEachLimited(listed, DIFF_CONCURRENCY, async (change, index) => {
      const { path, at } = change;
      const before = change.before ? `${change.before.oid} ${change.before.mode}` : null, after = change.after ? `${change.after.oid} ${change.after.mode}` : null;
      const same = earlier.get(path);
      if (same?.before === before && same.after === after) { found[index] = same; return; }
      let patch: CachedPatch | null = null;
      try { patch = await filePatch(env, userId, source, change, budget, () => new CloudDiffBudgetError()); }
      catch (error) { if (!(error instanceof CloudDiffBudgetError)) throw error; }
      const reads = patch === null || patch.binary ? `${before}\n${after}` : patch.patch.split('\n').filter(line => !line.startsWith('index ') && !line.startsWith('@@ ')).join('\n');
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${path}\n${reads}`)));
      found[index] = {
        path, repoId: at.repo.repoId, status: !change.before ? 'added' : !change.after ? 'deleted' : 'modified', before, after,
        additions: patch?.additions ?? null, deletions: patch?.deletions ?? null, fingerprint: [...hash].map(byte => byte.toString(16).padStart(2, '0')).join(''),
      };
    });
    return found;
  });
}

/**
 * `git diff --full-index` for the paths `cloudRepositoryStatus` reports changed under `path`, between the same
 * snapshots. Only those paths' blobs are read, and at most 8 MiB of content in total, so one request never
 * holds more than a single cloud file read allows. Files that exceed the 8 MiB budget are omitted with a stub
 * patch instead of failing the entire workspace diff. Each file's patch is cached, so a workspace diff reuses
 * the patches single-file diffs already built and the reverse. Each file carries its own repository's commits; the
 * view's are the selected repository's, null when it selects several. `only`: no other path than these.
 */
export async function cloudRepositoryDiff(env: Env, userId: string, checkout: CloudCheckout, mode: RepositoryMode, path: string | null, only: ReadonlySet<string> | null = null): Promise<RepositoryDiffView> {
  const selected = selections(checkout, path);
  // Held-back LFS edits exist only on the machine that holds them; the cloud worktree still has committed content.
  const { at: lead, selected: located } = selected[0]!;
  if (path !== null && mode !== 'staged' && located !== null && lead.checkpoint.lfs?.heldBack.some(held => held.path === located)) {
    throw new Error(`LFS file ${path} has changes held back on a machine; use that machine to diff it.`);
  }
  const listed = (await selectedChanges(selected, mode)).filter(change => only === null || only.has(change.path));
  const budget: Budget = { remaining: CLOUD_FILE_READ_LIMIT };
  const patches: CachedPatch[] = new Array(listed.length);
  await forEachLimited(listed, DIFF_CONCURRENCY, async (change, index) => {
    try {
      patches[index] = await filePatch(env, userId, checkout.source, change, budget, size => new CloudDiffBudgetError(size > CLOUD_FILE_READ_LIMIT
        ? `File ${change.path} (${size} bytes) exceeds the 8 MiB cloud read limit; use a machine to diff it.`
        : `The diff of ${path ?? 'this workspace'} compares more than 8 MiB of content; open its files one at a time or use a machine.`));
    } catch (error) {
      if (error instanceof CloudDiffBudgetError) {
        patches[index] = omittedOversizedPatch(change.path, error.message);
        return;
      }
      throw error;
    }
  });
  const commits = (at: RepositoryCheckout) => ({ baseCommit: mode === 'base' ? at.baseCommit : at.headCommit, headCommit: at.headCommit });
  return repositoryDiffViewSchema.parse({
    spaceId: checkout.source.identity.spaceId, generation: checkout.generation, mode, path, patch: patches.map(file => file.patch).join(''),
    ...selected.length === 1 ? commits(lead) : { baseCommit: null, headCommit: null },
    files: listed.map((change, index) => ({
      path: change.path, oldPath: null, oldBlobId: change.before?.oid ?? null, newBlobId: change.after?.oid ?? null, status: change.status,
      additions: patches[index]!.additions, deletions: patches[index]!.deletions, binary: patches[index]!.binary,
      repoId: change.at.repo.repoId, ...commits(change.at),
    })),
  });
}
