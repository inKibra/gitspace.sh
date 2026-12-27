import { accountObject } from './account-objects.js';
import { spaceContext } from './space-context-move.js';
import { z } from 'zod';
import type { BaseDivergence, BaseReset, BaseRewriteCounts, CloudProjectOperation, CloudProjectSummary, CloudWorkspaceDefinition } from '@gitspace/protocol';
import { cloudResourceId, GITSPACE_SOURCE_PROJECT_ROLE, NO_BASE_REWRITE, normalizeRemoteRepositoryUrl, projectRepositories } from '@gitspace/protocol';
import { githubRepositoryOf } from '@gitspace/protocol/github';
import { joinsByRepository } from '@gitspace/protocol/people-contract';
import { whyAccount } from '@gitspace/protocol/teams';
import type { RuntimeWorkspaceMutationArgumentsSchema } from '@gitspace/protocol/inspector-contract';
import { artifactsRepositoryOf, workspaceLayoutOf, workspaceRepositories, type WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import { filesLeftText, WorkspaceContextHandoffSchema, type RuntimeGitCheckpoint, type RuntimeSnapshot, type WorkspaceContextHandoff, type WorkspaceState } from '@gitspace/protocol-runtime';
import { stackOnRefusal, WorkspacePhaseSchema, type WorkspacePhase } from '@gitspace/protocol-workspace';
import { ArtifactsCodeStore, GitDiscoveryError, artifactsProjectRepository, artifactsWorkspaceRepository, isSupportedBranchName, projectCode, SourceRefMissingError, type ProjectCode } from '@gitspace/runtime-workspace-do';
import { ensureProjectCodeRepository } from './account-runtime-host.js';
import { baseRewriteCounts, divergenceText, readBaseDivergence, resetNoticeText, resetProjectCopy } from './base-rewrite.js';
import { forwardPosition, type ForwardPosition } from './cloud-stack-status.js';
import { notifyMachines } from './machine-notices.js';
import { CLOUD_READ_REMOTE, cloudRemote, originAccess, OriginNeedsMachineError, originReadCredentials } from './origin-access.js';
import type { ProjectAuthorityDO, ProjectViewer } from './project-authority.js';
import { readOriginHeads, refreshProjectRemote } from './project-remote.js';
import { acrossRelease } from './release-worker.js';
import type { SpaceAuthorityDO } from './space-authority.js';
import { forgetTenantScope } from './tenant-store.js';
import type { TurnActor } from './turn-starters.js';

type ProjectAuthority = DurableObjectStub<ProjectAuthorityDO>;
type SpaceAuthority = DurableObjectStub<SpaceAuthorityDO>;
type RuntimeIdentity = Pick<RuntimeSnapshot, 'projectId' | 'workspaceId'>;

/** Creation steps in order, run in the background after the request records the definition; every step is
 * idempotent, so a retry repeats them all and resumes where the last attempt failed. Each repository has a `repository`
 * and a `branch` step, labelled with its folder when the workspace has several. */
function workspaceCreateSteps(list: readonly WorkspaceRepository[]): Array<{ id: string; label: string }> {
  const several = list.length > 1;
  return [
    { id: 'source', label: 'Resolve source' },
    ...list.flatMap(repo => several
      ? [{ id: `repository:${repo.repoId}`, label: `Create workspace repository ${repo.path}` }, { id: `branch:${repo.repoId}`, label: `Create workspace branch in ${repo.path}` }]
      : [{ id: 'repository', label: 'Create workspace repository' }, { id: 'branch', label: 'Create workspace branch' }]),
    { id: 'activate', label: 'Activate workspace' },
  ];
}

/** The project or workspace a lifecycle call names does not exist in this account. */
export class CloudLifecycleTargetMissing extends Error {
  constructor(readonly target: 'project' | 'workspace', readonly id: string) {
    super(`${target === 'project' ? 'Project' : 'Workspace'} ${id} does not exist`);
  }
}

export interface CloudWorkspaceRequest {
  projectId: string;
  /** The new workspace's id, chosen ahead so a creation retried after a lost reply finds it; otherwise from its name. */
  id?: string;
  name: string;
  branch: string;
  phase?: WorkspacePhase;
  sourceKind: CloudWorkspaceDefinition['sourceKind'];
  sourceRef: string;
  /** Workspaces it waits on (planning labels); a `workspace` source becomes `stackedOn`. */
  dependsOn?: readonly string[];
  /** The project repositories it checks out, by id (`workspaceLayoutOf`); every project repository when omitted. */
  repositories?: readonly string[];
  /** Optional conversation context handoff when `sourceKind` is `'workspace'` or `'base'`. */
  context?: WorkspaceContextHandoff;
  /** Optional initial prompt submitted to start the new workspace right after creation/context handoff. */
  prompt?: string;
  /** Bypass the 1-PR-per-workspace duplicate guard only when intentionally creating a parallel workspace for an already-linked PR. */
  forceDuplicate?: boolean;
}
/** Where one of a new workspace's repositories starts. */
interface ResolvedSource {
  repo: WorkspaceRepository;
  sourceRef: string;
  /** Null only for a genuinely empty imported repository: the repository starts unborn on the workspace branch. */
  sourceCommit: string | null;
  /** The repository the copy forks when the base workspace has none of it; it holds `sourceCommit`. */
  repository: string;
  /** A source workspace's whole checkpoint of the repository, uncommitted edits included; the copy starts from it. */
  checkpoint: RuntimeGitCheckpoint | null;
}

const failureMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The definition fields a creation write carries, with a change applied over its current revision. */
function revise(definition: CloudWorkspaceDefinition, change: Partial<Pick<CloudWorkspaceDefinition, 'lifecycle' | 'sourceRef' | 'sourceCommit'>>) {
  const { revision, archivedAt: _archivedAt, createdAt: _createdAt, updatedAt: _updatedAt, ...fields } = definition;
  return { ...fields, ...change, expectedRevision: revision };
}

async function requireProject(env: Env, userId: string, projectId: string): Promise<ProjectAuthority> {
  if (!(await accountObject(env.USER_PROJECTS, userId).list()).some(project => project.id === projectId)) throw new CloudLifecycleTargetMissing('project', projectId);
  return accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
}

async function requireWorktree(env: Env, userId: string, workspaceId: string): Promise<{ authority: ProjectAuthority; definition: CloudWorkspaceDefinition }> {
  const projectId = await accountObject(env.USER_PROJECTS, userId).locateWorkspace(workspaceId, { principalId: userId, accountRole: 'owner' });
  if (!projectId) throw new CloudLifecycleTargetMissing('workspace', workspaceId);
  const authority = accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
  const definition = await authority.getWorkspace(workspaceId);
  if (!definition) throw new CloudLifecycleTargetMissing('workspace', workspaceId);
  if (definition.kind === 'base') throw new Error('The project base workspace is archived, restored and deleted only with its project');
  return { authority, definition };
}

async function requireActiveProject(authority: ProjectAuthority, projectId: string): Promise<CloudProjectSummary> {
  const project = await authority.getProject();
  // The built-in GitSpace project stays cloud-only until a machine materializes it; its workspaces live in the cloud regardless.
  if (!project || (project.lifecycle !== 'active' && project.lifecycle !== 'cloud-only')) throw new Error(`Project ${projectId} is not active`);
  return project;
}

/** Records an operation's steps in order on the project authority; a failure stays on the step that raised it. */
function operationProgress(authority: ProjectAuthority, created: CloudProjectOperation) {
  let operation = created;
  let completed = 0;
  const write = async (failure: string | null) => {
    const now = new Date().toISOString();
    operation = await authority.updateOperation({
      id: operation.id, error: failure,
      state: failure !== null ? 'failed' : completed >= operation.steps.length ? 'succeeded' : 'running',
      steps: operation.steps.map((step, index) => ({
        ...step, updatedAt: now, message: index === completed ? failure : null,
        state: index < completed ? 'succeeded' : index > completed ? 'queued' : failure === null ? 'running' : 'failed',
      })),
    });
    return operation;
  };
  return {
    start(from: number) { completed = from; return write(null); },
    advance() { completed += 1; return write(null); },
    async fail(error: unknown) {
      // The caller rethrows the original failure; an unrecorded failure must not replace it.
      await write(failureMessage(error)).catch((recording: unknown) => console.error('Operation failure was not recorded', { operationId: operation.id, error: recording }));
    },
  };
}

/** The lifecycle changes that run in the background: a request checks and records one (`queueOperation`), and the
 * project's alarm runs it (`runQueuedOperation`). */
const OperationKindSchema = z.enum(['workspace.create', 'workspace.archive', 'workspace.restore', 'workspace.delete', 'project.archive', 'project.restore', 'project.setBaseBranch', 'project.updateBase', 'project.delete', 'project.import']);
type OperationKind = z.infer<typeof OperationKindSchema>;
const labelled = (labels: readonly string[]) => labels.map((label, index) => ({ id: `step-${index + 1}`, label }));

/** Records a lifecycle change a request checked, to run in the background; the request returns with it queued. One
 * project change runs at a time, as does one change per workspace: a second could act on what the first changes.
 * `after` names one still running that this one is meant to follow: it queues behind it and runs once it ends. */
async function queueOperation(authority: ProjectAuthority, input: { projectId: string; workspaceId: string | null; kind: OperationKind; steps: ReadonlyArray<{ id: string; label: string }>; summary: string | null; stays?: string | null; request?: Record<string, unknown>; after?: string }): Promise<CloudProjectOperation> {
  const running = (await authority.visibleOperations()).find(operation => operation.workspaceId === input.workspaceId && operation.id !== input.after && (operation.state === 'queued' || operation.state === 'running'));
  if (running) throw new Error(`Another ${input.workspaceId === null ? 'change to this project' : 'change to this workspace'} is still running (${running.kind}); wait for it to finish`);
  return authority.queueOperation({ projectId: input.projectId, workspaceId: input.workspaceId, kind: input.kind, summary: input.summary, stays: input.stays ?? null, steps: [...input.steps], request: input.request ?? {}, createdBy: 'account' });
}

interface QueuedRun {
  env: Env;
  userId: string;
  authority: ProjectAuthority;
  operation: CloudProjectOperation;
  request: unknown;
  /** Records the current step done and starts the next; the runner records the last one. */
  advance(): Promise<unknown>;
}

/** Runs one queued operation to its end, recording each step as it finishes and a failure on the step that raised it.
 * Never throws: the project's alarm goes on to the next operation either way. */
export async function runQueuedOperation(env: Env, operation: CloudProjectOperation, request: unknown): Promise<void> {
  const userId = env.ACCOUNT_ID;
  const authority = accountObject(env.PROJECT_AUTHORITY, `${userId}:${operation.projectId}`);
  const progress = operationProgress(authority, operation);
  const started = Date.now();
  const logged = { kind: operation.kind, operationId: operation.id, projectId: operation.projectId, workspaceId: operation.workspaceId };
  try {
    const kind = OperationKindSchema.safeParse(operation.kind);
    if (!kind.success) throw new Error(`GitSpace cannot run operation ${operation.kind}`);
    await progress.start(0);
    await RUNNERS[kind.data]({ env, userId, authority, operation, request, advance: progress.advance });
    await progress.advance();
    console.log(JSON.stringify({ event: 'operation_done', ...logged, ms: Date.now() - started }));
  } catch (error) {
    console.error(JSON.stringify({ event: 'operation_failed', ...logged, ms: Date.now() - started, message: failureMessage(error) }));
    await progress.fail(error);
  }
}

/** Deduplicates concurrent origin ref imports into the same project repository when parallel workspace creations
 * request the same unimported ref at once. */
const inFlightRefImports = new Map<string, Promise<string | null>>();

function singleFlightRefImport(key: string, run: () => Promise<string | null>): Promise<string | null> {
  const existing = inFlightRefImports.get(key);
  if (existing) return existing;
  const promise = run().finally(() => {
    if (inFlightRefImports.get(key) === promise) inFlightRefImports.delete(key);
  });
  inFlightRefImports.set(key, promise);
  return promise;
}

/** A ref the project repository lacks, brought in from the origin: read with an installation token when an installation
 * covers the origin, read anonymously when it is public, and only for an origin the cloud cannot read (a private one the
 * App does not cover, or an SSH one off GitHub) through a machine holding the project's base checkout, which reads the
 * origin with its own git credentials. A covered origin never falls back to a machine. Either way the commit is read back
 * from the project repository. Null when the project has no origin. */
async function importOriginRef(env: Env, userId: string, code: ArtifactsCodeStore, project: CloudProjectSummary, ref: string): Promise<string | null> {
  const target = projectCode(project.id);
  if (!project.repositoryReference) return null;
  return singleFlightRefImport(`${target.repository}\0${ref}`, async () => {
    const access = await originAccess(env, project.repositoryReference!, project.id);
    if (access.kind === 'github-app') return code.importSourceRef(target, access.remote, ref, originReadCredentials(access));
    if (CLOUD_READ_REMOTE.test(access.remote)) {
      try {
        return await code.importSourceRef(target, access.remote, ref, null);
      } catch (error) {
        if (!(error instanceof GitDiscoveryError) || !error.needsCredentials) throw error;
      }
    }
    await accountObject(env.SPACE_AUTHORITY, `${userId}:${project.id}`).runtimeImportRef({ projectId: project.id, workspaceId: project.id }, ref);
    const commit = ref.startsWith('refs/heads/') ? await code.resolveRef(target.repository, ref) : await code.resolveAdvertisedRef(target.repository, ref);
    if (commit === null) throw new Error(`${ref} was imported but the project repository does not hold it`);
    return commit;
  });
}

/** A ref the project-level copy of a repository other than the project's first lacks, read from its origin with an
 * installation token when an installation covers it, else anonymously. Never through a machine: copying through one
 * serves the project's first repository only. Null when the repository has no origin. */
async function importExtraRef(env: Env, code: ArtifactsCodeStore, projectId: string, target: ProjectCode, url: string | null, ref: string): Promise<string | null> {
  if (url === null) return null;
  return singleFlightRefImport(`${target.repository}\0${ref}`, async () => {
    const access = await originAccess(env, url, projectId);
    if (!CLOUD_READ_REMOTE.test(access.remote)) throw new Error(`GitSpace can't read ${url} in the cloud; reading a repository through a machine is not supported for extra repositories yet.`);
    return code.importSourceRef(target, access.remote, ref, originReadCredentials(access));
  });
}

/** Where each repository of a new workspace starts, read from the cloud repositories only. A workspace source gives
 * each repository the two workspaces share its checkpoint of it; every other repository starts from the project's
 * base. Of several repositories, a branch source starts each from that branch where it has it and from its base
 * elsewhere, and a commit, tag or pull request is refused: each names one repository's object. `sourceCommit` is the
 * first repository's source commit an earlier attempt recorded, reused for a project source. */
async function resolveSource(env: Env, userId: string, code: ArtifactsCodeStore, project: CloudProjectSummary, list: readonly WorkspaceRepository[], sourceWorkspace: CloudWorkspaceDefinition | null, input: Pick<CloudWorkspaceDefinition, 'sourceKind' | 'sourceRef' | 'sourceCommit'>): Promise<ResolvedSource[]> {
  const several = list.length > 1;
  if (several && (input.sourceKind === 'commit' || input.sourceKind === 'tag' || input.sourceKind === 'pull-request')) throw new Error(`A workspace of several repositories starts from the base, a branch or another workspace: a ${input.sourceKind} names one repository's object`);
  const sourceList = sourceWorkspace ? workspaceRepositories(sourceWorkspace) : [];
  let sourceState: WorkspaceState['repositories'] | null = null;
  const sources: ResolvedSource[] = [];
  for (const [index, repo] of list.entries()) {
    if (!sourceWorkspace || !sourceList.some(entry => entry.repoId === repo.repoId)) {
      sources.push(await projectSource(env, userId, code, project, repo, several, input, index === 0 && !sourceWorkspace ? input.sourceCommit : null));
      continue;
    }
    const sourceRepository = artifactsRepositoryOf(sourceList, sourceWorkspace.id, repo.repoId);
    const identity = { projectId: project.id, workspaceId: sourceWorkspace.id };
    const space = accountObject(env.SPACE_AUTHORITY, `${userId}:${sourceWorkspace.id}`);
    if (repo.repoId !== sourceList[0]?.repoId) {
      sourceState ??= (await space.runtimeRepositoryState(identity, sourceList[0]!)).repositories;
      const checkpoint = sourceState[repo.repoId]?.checkpoint ?? null;
      if (!checkpoint?.headCommit) throw new Error(`Source workspace ${sourceWorkspace.name} has no commit in ${repo.path} to start from yet`);
      sources.push({ repo, sourceRef: sourceWorkspace.id, sourceCommit: checkpoint.headCommit, repository: sourceRepository, checkpoint });
      continue;
    }
    // The source workspace's checkpoint as its runtime holds it, uncommitted edits included; its own repository holds
    // those commits. A legacy workspace whose migration is staged but not activated has no runtime yet; its uploaded
    // repository already holds the verified closed branch, which a new workspace may start from.
    const checkpoint = await space.runtimeRepositoryCheckpoint(identity)
      .catch((error: unknown) => {
        if (!(error instanceof Error) || !error.message.startsWith('Legacy migration is staged but not activated')) throw error;
        return null;
      });
    const headCommit = checkpoint ? checkpoint.headCommit : await code.resolveRef(sourceRepository, `refs/heads/${sourceWorkspace.branch}`);
    if (!headCommit) throw new Error(`Source workspace ${sourceWorkspace.name} has no commit to start from yet`);
    sources.push({ repo, sourceRef: sourceWorkspace.id, sourceCommit: headCommit, repository: sourceRepository, checkpoint });
  }
  if (several && input.sourceKind === 'branch' && !sources.some(source => source.sourceRef === checkedSourceRef(project, input))) throw new Error(`Branch ${input.sourceRef} exists in none of the workspace's repositories`);
  return sources;
}

/** Where one repository starts from the project: its project-level copy (`projectCode`) at the source, or at its base
 * for a workspace source the source workspace lacks and, in a workspace of `several`, for a branch it lacks. A
 * `recorded` commit is reused. */
async function projectSource(env: Env, userId: string, code: ArtifactsCodeStore, project: CloudProjectSummary, repo: WorkspaceRepository, several: boolean, input: Pick<CloudWorkspaceRequest, 'sourceKind' | 'sourceRef'>, recorded: string | null): Promise<ResolvedSource> {
  const available = projectRepositories(project);
  const entry = available.find(candidate => candidate.id === repo.repoId);
  if (!entry) throw new Error(`${repo.repoId} is not a repository of project ${project.id}`);
  const first = entry.id === available[0]?.id;
  const target = projectCode(project.id, { list: workspaceLayoutOf(available), repoId: entry.id });
  const { repository } = target;
  const baseBranch = first ? project.baseBranch : entry.baseBranch;
  if (recorded !== null) {
    await ensureProjectCodeRepository(env, code, project, entry.id);
    return { repo, sourceRef: input.sourceRef, sourceCommit: recorded, repository, checkpoint: null };
  }
  const ref = input.sourceKind === 'workspace' ? baseBranch : checkedSourceRef(project, input);
  await ensureProjectCodeRepository(env, code, project, entry.id);
  const base = async (): Promise<ResolvedSource> => {
    const commit = await code.resolveRef(repository, baseBranch === 'HEAD' ? 'HEAD' : `refs/heads/${baseBranch}`);
    if (commit === null && await code.resolveRef(repository, 'HEAD') !== null) throw new Error(`Base branch ${baseBranch} does not exist in the project repository`);
    return { repo, sourceRef: baseBranch, sourceCommit: commit, repository, checkpoint: null };
  };
  switch (input.sourceKind) {
    case 'base': return base();
    case 'workspace': return base();
    case 'branch': {
      const branchRef = `refs/heads/${ref}`;
      const commit = await code.resolveRef(repository, branchRef) ?? await (first ? importOriginRef(env, userId, code, project, branchRef) : importExtraRef(env, code, project.id, target, entry.url, branchRef)).catch((error: unknown) => {
        if (several && error instanceof SourceRefMissingError) return null;
        throw error;
      });
      if (commit !== null) return { repo, sourceRef: ref, sourceCommit: commit, repository, checkpoint: null };
      if (several) return base();
      throw new Error(`Branch ${ref} does not exist in the project repository`);
    }
    case 'commit': {
      if (!await code.readCommit(repository, ref)) throw new Error(`Commit ${ref} does not exist in the project repository`);
      return { repo, sourceRef: ref, sourceCommit: ref, repository, checkpoint: null };
    }
    case 'tag': {
      const commit = await code.resolveAdvertisedRef(repository, `refs/tags/${ref}`) ?? await importOriginRef(env, userId, code, project, `refs/tags/${ref}`);
      if (commit === null) throw new Error(`Tag ${ref} does not exist in the project repository`);
      return { repo, sourceRef: ref, sourceCommit: commit, repository, checkpoint: null };
    }
    case 'pull-request': {
      const commit = await code.resolveAdvertisedRef(repository, `refs/pull/${ref}/head`) ?? await importOriginRef(env, userId, code, project, `refs/pull/${ref}/head`);
      if (commit === null) throw new Error(`Pull request #${ref} has no head in the project repository`);
      return { repo, sourceRef: ref, sourceCommit: commit, repository, checkpoint: null };
    }
  }
}

/** The ref a source names, checked without reading anything, so a request rejects a malformed source before it
 * queues a creation. */
function checkedSourceRef(project: CloudProjectSummary, input: Pick<CloudWorkspaceRequest, 'sourceKind' | 'sourceRef'>): string {
  switch (input.sourceKind) {
    case 'base': {
      // The base source has no ref of its own; a different one is a request for another source, never silently dropped.
      const requested = input.sourceRef.trim().replace(/^(?:refs\/heads\/|refs\/remotes\/origin\/|origin\/)/u, '');
      if (requested && requested !== project.baseBranch) throw new Error(`sourceKind base starts from the project base branch ${project.baseBranch}; to start from ${input.sourceRef}, use sourceKind branch with sourceRef ${requested}`);
      return project.baseBranch;
    }
    case 'branch': {
      // The cloud repository is the project's origin: `origin/` and remote-tracking forms name its branches.
      const branch = input.sourceRef.replace(/^(?:refs\/heads\/|refs\/remotes\/origin\/|origin\/)/u, '');
      if (!isSupportedBranchName(branch)) throw new Error(`${input.sourceRef} is not a branch of the project repository`);
      return branch;
    }
    case 'commit':
      if (!/^[0-9a-f]{40}$/u.test(input.sourceRef)) throw new Error('Enter the full 40-character commit ID');
      return input.sourceRef;
    case 'tag': {
      const tag = input.sourceRef.replace(/^refs\/tags\//u, '');
      if (!isSupportedBranchName(tag)) throw new Error(`${input.sourceRef} is not a valid tag name`);
      return tag;
    }
    case 'pull-request':
      if (!/^[1-9][0-9]*$/u.test(input.sourceRef)) throw new Error('Pull request source must be a positive pull request number');
      return input.sourceRef;
    case 'workspace': return input.sourceRef;
  }
}

/** A `workspace` source by id or name among the project's live worktrees. */
function findSourceWorkspace(worktrees: readonly CloudWorkspaceDefinition[], input: Pick<CloudWorkspaceRequest, 'sourceKind' | 'sourceRef'>): CloudWorkspaceDefinition | null {
  if (input.sourceKind !== 'workspace') return null;
  const source = worktrees.find(workspace => workspace.id === input.sourceRef) ?? worktrees.find(workspace => workspace.name === input.sourceRef);
  if (!source) throw new Error(`Source workspace ${input.sourceRef} does not exist`);
  return source;
}

/** Records a creation failed on the definition as it stands now, so Retry and Delete are offered. */
async function markCreationFailed(authority: ProjectAuthority, workspaceId: string): Promise<void> {
  const latest = await authority.getWorkspace(workspaceId);
  if (latest?.lifecycle !== 'provisioning') return;
  await authority.putWorkspace(revise(latest, { lifecycle: 'failed' }))
    .catch((recording: unknown) => console.error('Failed workspace creation was not recorded', { workspaceId, error: recording }));
}

/** The workspace a workspace operation acts on, as its project holds it now. */
async function operationWorkspace(authority: ProjectAuthority, operation: CloudProjectOperation): Promise<CloudWorkspaceDefinition> {
  const definition = operation.workspaceId === null ? null : await authority.getWorkspace(operation.workspaceId);
  if (!definition || definition.kind !== 'worktree') throw new CloudLifecycleTargetMissing('workspace', operation.workspaceId ?? operation.projectId);
  return definition;
}

/** Creation in the background: the source resolved in Artifacts for each repository; per repository, a repository
 * (`artifactsRepositoryOf`) forked from the default branch of the base workspace's copy of it (or the source's) holding
 * the commit it starts from, with the workspace branch at that commit; then activation, which seeds the workspace
 * object with its definition, and a source workspace's checkpoints, so it never reads its project to learn what it is.
 * Completed steps stay in place on failure; Retry resumes, Delete discards. A recorded source commit is reused, except
 * that a workspace source is read again so a retry starts from that workspace's current state. */
async function runWorkspaceCreation({ env, userId, authority, operation, request, advance }: QueuedRun): Promise<void> {
  const definition = await operationWorkspace(authority, operation);
  if (definition.lifecycle !== 'provisioning') throw new Error(`Workspace ${definition.name} is ${definition.lifecycle}; only an unfinished creation runs`);
  try {
    const project = await requireActiveProject(authority, definition.projectId);
    const worktrees = (await authority.listWorkspaces()).filter(workspace => workspace.kind === 'worktree' && workspace.lifecycle !== 'deleting' && workspace.id !== definition.id);
    const sourceWorkspace = findSourceWorkspace(worktrees, definition);
    const code = new ArtifactsCodeStore(env.ARTIFACTS);
    const list = workspaceRepositories(definition);
    const sources = await resolveSource(env, userId, code, project, list, sourceWorkspace, definition);
    const [first] = sources;
    if (!first) throw new Error(`Workspace ${definition.name} has no repositories`);
    const resolved = await authority.putWorkspace(revise(definition, { sourceRef: first.sourceRef, sourceCommit: first.sourceCommit }));
    await advance();
    const layout = workspaceLayoutOf(projectRepositories(project));
    for (const source of sources) {
      const name = artifactsRepositoryOf(list, resolved.id, source.repo.repoId);
      // A workspace source's checkpoint (uncommitted edits included) descends from its head commit.
      await code.createWorkspaceRepository({ workspaceId: resolved.id, name, donor: artifactsRepositoryOf(layout, project.id, source.repo.repoId), source: source.repository, start: source.checkpoint?.worktreeCommit ?? source.sourceCommit });
      await advance();
      // The fork's default branch can share the workspace branch's name; the workspace branch starts at its own source commit.
      if (source.sourceCommit !== null) {
        await code.setBranch(name, resolved.branch, source.sourceCommit);
        const verified = await code.resolveRef(name, `refs/heads/${resolved.branch}`);
        if (verified !== source.sourceCommit) {
          throw new Error(`Workspace branch refs/heads/${resolved.branch} in ${name} did not settle at ${source.sourceCommit} (resolved ${verified ?? 'null'})`);
        }
      }
      await advance();
    }
    const workspace = await authority.putWorkspace(revise(resolved, { lifecycle: 'active' }));
    const sourceCheckpoints = Object.fromEntries(sources.flatMap(source => source.checkpoint ? [[source.repo.repoId, source.checkpoint]] : []));
    const targetSpace = accountObject(env.SPACE_AUTHORITY, `${userId}:${workspace.id}`);
    await targetSpace.seedWorkspace(workspace, project, sourceCheckpoints);
    // Workspaces created from a GitHub PR automatically attach that PR so CI status, board chips, and webhooks track it.
    if (workspace.sourceKind === 'pull-request' && /^[1-9][0-9]*$/u.test(workspace.sourceRef)) {
      const prNumber = Number(workspace.sourceRef);
      await accountObject(env.PROJECT_AUTOMATIONS, `${userId}:${project.id}`).link({
        projectId: project.id,
        subject: { kind: 'pullRequest', number: prNumber },
        workspaceId: workspace.id,
        source: 'agent',
        detail: `Created from PR #${prNumber}`,
      }).catch((error: unknown) => {
        console.warn(JSON.stringify({ event: 'workspace_create_pr_link_failed', projectId: project.id, workspaceId: workspace.id, prNumber, message: error instanceof Error ? error.message : String(error) }));
      });
    }
    const rawContext = request && typeof request === 'object' ? (request as Record<string, unknown>).context : undefined;
    if (rawContext !== undefined) {
      const parsedContext = WorkspaceContextHandoffSchema.safeParse(rawContext);
      const contextSource = sourceWorkspace
        ? { id: sourceWorkspace.id, name: sourceWorkspace.name }
        : definition.sourceKind === 'base'
          ? { id: project.id, name: `${project.name} (project agent)` }
          : null;
      if (parsedContext.success && parsedContext.data.mode !== 'none' && contextSource) {
        const exportedJson = await accountObject(env.SPACE_AUTHORITY, `${userId}:${contextSource.id}`).runtimeExportContext(
          { projectId: project.id, workspaceId: contextSource.id },
          { sourceWorkspaceName: contextSource.name, handoff: parsedContext.data },
        );
        await targetSpace.runtimeImportContext({ projectId: project.id, workspaceId: workspace.id }, exportedJson);
      }
    }
    const rawPrompt = request && typeof request === 'object' ? (request as Record<string, unknown>).prompt : undefined;
    const initialPrompt = typeof rawPrompt === 'string' && rawPrompt.trim() ? rawPrompt.trim() : null;
    if (initialPrompt) {
      const rawCreator = request && typeof request === 'object' ? (request as Record<string, unknown>).creator : undefined;
      const actor: TurnActor | undefined = typeof rawCreator === 'string' && rawCreator ? { principalId: rawCreator, via: null, deviceId: null } : undefined;
      await targetSpace.runtimeSubmit({ projectId: project.id, workspaceId: workspace.id, requestId: `create-prompt:${operation.id}`, text: initialPrompt }, actor);
    }
  } catch (error) {
    await markCreationFailed(authority, definition.id);
    throw error;
  }
}

/** Records a workspace and queues its creation: the definition, relations and directory entry are written at once
 * (lifecycle `provisioning`), and the rest runs in the background (`runWorkspaceCreation`). Its runtime opens on first
 * use. Invalid names, branches, phases and malformed sources never enter the catalog. `creator`: the person who asked
 * for it, who holds its handle (Q-H2), with an audit row; null for automations and agents, whose workspaces start free. */
export async function createCloudWorkspace(env: Env, userId: string, input: CloudWorkspaceRequest, creator: string | null): Promise<{ workspace: CloudWorkspaceDefinition; operation: CloudProjectOperation }> {
  const authority = await requireProject(env, userId, input.projectId);
  const name = input.name.trim();
  if (!name || name.length > 160) throw new Error('Enter a workspace name of at most 160 characters.');
  if (!isSupportedBranchName(input.branch)) throw new Error(`${input.branch} is not a valid branch name: use letters, digits, ".", "_", "-" and "/", without "..", "//", a component starting or ending with ".", or a ".lock" ending.`);
  const phase = WorkspacePhaseSchema.parse(input.phase ?? 'plan');
  const project = await requireActiveProject(authority, input.projectId);
  const available = projectRepositories(project);
  const repositories = workspaceLayoutOf(available, input.repositories);
  const worktrees = (await authority.listWorkspaces()).filter(workspace => workspace.kind === 'worktree' && workspace.lifecycle !== 'deleting');
  const sourceWorkspace = findSourceWorkspace(worktrees, input);
  const contextHandoff = input.context ? WorkspaceContextHandoffSchema.parse(input.context) : undefined;
  if (contextHandoff && contextHandoff.mode !== 'none' && !sourceWorkspace && input.sourceKind !== 'base') {
    throw new Error('Workspace context handoff (clone or select) requires sourceKind "workspace" or "base"');
  }
  const sourceRef = sourceWorkspace ? sourceWorkspace.id : checkedSourceRef(project, input);
  // Hard invariant: 1 PR -> <= 1 workspace by default. Never silently create a duplicate workspace for an already-tracked PR.
  if (input.sourceKind === 'pull-request' && !input.forceDuplicate) {
    const prNumber = Number(sourceRef);
    const links = Number.isInteger(prNumber) && prNumber > 0
      ? (await accountObject(env.PROJECT_AUTOMATIONS, `${userId}:${project.id}`).list(project.id)).links
      : [];
    const linked = links.find(l => l.subject.kind === 'pullRequest' && l.subject.number === prNumber);
    const linkedWs = linked ? worktrees.find(w => w.id === linked.workspaceId) : undefined;
    const directWs = linkedWs ?? worktrees.find(w => w.sourceKind === 'pull-request' && w.sourceRef === sourceRef);
    if (directWs) {
      const action = directWs.lifecycle === 'archived'
        ? `Reopen it with workspace.restore({ workspaceId: "${directWs.id}" }) and continue there`
        : `Reuse workspace "${directWs.id}" (${directWs.name}, phase: ${directWs.phase ?? 'plan'}) instead of creating a duplicate`;
      throw new Error(`PR #${sourceRef} already has workspace "${directWs.id}" (${directWs.name}, ${directWs.lifecycle}, phase: ${directWs.phase ?? 'plan'}). ${action}; that workspace also merges the PR when told to. Pass forceDuplicate: true only if you intentionally want a second parallel workspace for the same PR.`);
    }
  }
  const dependsOn = [...new Set(input.dependsOn ?? [])].filter(id => id !== sourceWorkspace?.id);
  for (const id of dependsOn) {
    if (!worktrees.some(workspace => workspace.id === id)) throw new Error(`Dependency workspace ${id} does not exist in project ${project.id}`);
  }
  const workspaceId = input.id ?? cloudResourceId(name);
  // A workspace source becomes the stack parent: the new workspace is no further along than it.
  const refusal = sourceWorkspace ? stackOnRefusal({ id: workspaceId, name, phase }, { id: sourceWorkspace.id, name: sourceWorkspace.name, phase: sourceWorkspace.phase ?? 'plan' }) : null;
  if (refusal) throw new Error(refusal);
  const definition = await authority.putWorkspace({
    id: workspaceId, projectId: project.id, kind: 'worktree', name, branch: input.branch, phase,
    sourceKind: input.sourceKind, sourceRef, sourceCommit: null,
    lifecycle: 'provisioning', goalId: null, repositories, expectedRevision: 0,
  });
  const index = accountObject(env.USER_PROJECTS, userId);
  await index.putWorkspaceLocation(workspaceId, project.id);
  if (creator !== null) {
    await index.claimHandle({ workspaceId, principalId: creator, via: 'created' });
    await accountObject(env.CREDENTIALS, userId).appendAccountAudit({ actor: creator, action: 'handle.claim', subject: creator, detail: { workspace: name, via: 'created' }, projectId: project.id, workspaceId });
  }
  if (dependsOn.length > 0 || sourceWorkspace) {
    const related = await authority.setWorkspaceRelations(workspaceId, { dependsOn, relatedTo: [], stackedOn: sourceWorkspace?.id ?? null });
    if (related.status === 'error') throw new Error(related.failure.message);
  }
  const initialPrompt = input.prompt?.trim() ? input.prompt.trim() : undefined;
  const opRequest: Record<string, unknown> = {
    ...(contextHandoff && contextHandoff.mode !== 'none' ? { context: contextHandoff } : {}),
    ...(initialPrompt ? { prompt: initialPrompt, ...(creator ? { creator } : {}) } : {}),
  };
  const operation = await queueOperation(authority, { projectId: project.id, workspaceId, kind: 'workspace.create', steps: workspaceCreateSteps(repositories), summary: `${name} from ${sourceWorkspace ? sourceWorkspace.name : `${input.sourceKind} ${sourceRef}`}`, ...(Object.keys(opRequest).length > 0 ? { request: opRequest } : {}) });
  return { workspace: definition, operation };
}

/** Queues a failed or interrupted creation to run again from its first step; completed steps are reused. A creation
 * still queued or running is returned as it is, never queued twice. */
export async function retryCloudWorkspaceCreation(env: Env, userId: string, workspaceId: string): Promise<{ workspace: CloudWorkspaceDefinition; operation: CloudProjectOperation }> {
  const { authority, definition } = await requireWorktree(env, userId, workspaceId);
  if (definition.lifecycle !== 'failed' && definition.lifecycle !== 'provisioning') {
    throw new Error(`Workspace ${definition.name} is ${definition.lifecycle}; only a failed or unfinished creation can be retried`);
  }
  const running = (await authority.visibleOperations()).find(operation => operation.workspaceId === workspaceId && operation.kind === 'workspace.create' && (operation.state === 'queued' || operation.state === 'running'));
  if (running) return { workspace: definition, operation: running };
  await requireActiveProject(authority, definition.projectId);
  const workspace = definition.lifecycle === 'provisioning' ? definition : await authority.putWorkspace(revise(definition, { lifecycle: 'provisioning' }));
  const operation = await queueOperation(authority, { projectId: definition.projectId, workspaceId, kind: 'workspace.create', steps: workspaceCreateSteps(workspaceRepositories(definition)), summary: `${definition.name} from ${definition.sourceKind} ${definition.sourceRef}` });
  return { workspace, operation };
}

/** A legacy space held open by a machine is the only placement that can fence a cloud workspace lifecycle change. A
 * workspace with no placement is at generation 0, as every Inspector read and `workspace.restore` count it. */
async function requireReleasedPlacement(env: Env, userId: string, workspaceId: string, expectedGeneration: number): Promise<number> {
  const space = accountObject(env.SPACE_AUTHORITY, `${userId}:${workspaceId}`);
  const placement = await space.get();
  const generation = placement?.generation ?? 0;
  if (generation !== expectedGeneration) throw new Error(`Workspace generation conflict: expected ${expectedGeneration}, actual ${generation}`);
  return requireCloudPlacement(env, userId, workspaceId);
}

/** A legacy space held open by a machine refuses cloud lifecycle changes until it is migrated; returns the generation. */
async function requireCloudPlacement(env: Env, userId: string, workspaceId: string): Promise<number> {
  const space = accountObject(env.SPACE_AUTHORITY, `${userId}:${workspaceId}`);
  const placement = await space.get();
  if (placement?.machineId && !await space.hasCloudRuntime()) throw new Error('This legacy workspace must be migrated from its machine checkout before cloud lifecycle operations are available.');
  return placement?.generation ?? 0;
}

/** What of a workspace stays on machines when it is archived or deleted, because no commit holds it (`filesLeftText`);
 * null when nothing. */
async function staysOnMachines(env: Env, userId: string, workspaceId: string): Promise<string | null> {
  const said: string[] = [];
  for (const { machineId, left } of await accountObject(env.SPACE_AUTHORITY, `${userId}:${workspaceId}`).filesLeft()) {
    said.push(filesLeftText(left, (await accountObject(env.FLEET_CATALOG, userId).getMachine(machineId))?.label ?? machineId));
  }
  return said.length ? said.join(' ') : null;
}

/** Queues archiving a workspace. The workspace object turns read-only and stops its runtime (working conversations
 * stop, caches are asked to detach) before it tells its project. */
export async function archiveCloudWorkspace(env: Env, userId: string, input: { projectId: string; spaceId: string; expectedGeneration: number }): Promise<CloudProjectOperation> {
  const authority = await requireProject(env, userId, input.projectId);
  const definition = await authority.getWorkspace(input.spaceId);
  if (!definition || definition.projectId !== input.projectId || definition.kind !== 'worktree' || definition.lifecycle === 'deleting') throw new CloudLifecycleTargetMissing('workspace', input.spaceId);
  if (definition.lifecycle !== 'active' && definition.lifecycle !== 'failed' && definition.lifecycle !== 'archived') throw new Error(`Workspace ${definition.name} is ${definition.lifecycle}; retry or delete its creation instead`);
  // A paused workspace refuses every read, its placement too; it is archived without starting (`archivePaused`).
  if (!(await accountObject(env.SPACE_AUTHORITY, `${userId}:${definition.id}`).storageBreakerStatus()).quarantined) await requireReleasedPlacement(env, userId, definition.id, input.expectedGeneration);
  return queueOperation(authority, { projectId: input.projectId, workspaceId: definition.id, kind: 'workspace.archive', steps: labelled(['Stop workspace runtime and archive workspace']), summary: definition.name, stays: await staysOnMachines(env, userId, definition.id) });
}

async function runWorkspaceArchive({ env, userId, authority, operation }: QueuedRun): Promise<void> {
  const definition = await operationWorkspace(authority, operation);
  if (definition.lifecycle === 'archived') return;
  const space = accountObject(env.SPACE_AUTHORITY, `${userId}:${definition.id}`);
  if (!(await space.storageBreakerStatus()).quarantined) await requireCloudPlacement(env, userId, definition.id);
  await space.archiveWorkspace(definition);
}

/** Queues returning an archived workspace to active use: the workspace object accepts writes again, then tells its
 * project. Its runtime reopens on first use. With `undoArchive`, the restore is that archive's Undo: it queues behind
 * the archive while it still runs, then attaches the machines the workspace had and puts back the stack moves the
 * archive made that nobody changed since. */
export async function restoreCloudWorkspace(env: Env, userId: string, input: { spaceId: string; expectedGeneration: number; undoArchive?: string }): Promise<CloudProjectOperation> {
  const { authority, definition } = await requireWorktree(env, userId, input.spaceId);
  await requireReleasedPlacement(env, userId, definition.id, input.expectedGeneration);
  if (definition.lifecycle !== 'archived' && definition.lifecycle !== 'active') throw new Error(`Workspace ${definition.name} is ${definition.lifecycle}; only an archived workspace can be restored`);
  if (input.undoArchive === undefined) return queueOperation(authority, { projectId: definition.projectId, workspaceId: definition.id, kind: 'workspace.restore', steps: labelled(['Restore workspace']), summary: definition.name });
  const archive = (await authority.visibleOperations()).find(operation => operation.id === input.undoArchive && operation.kind === 'workspace.archive' && operation.workspaceId === definition.id);
  if (!archive) throw new Error(`That archive of ${definition.name} can no longer be undone; restore it from Archived instead`);
  if (archive.state === 'failed' || archive.state === 'canceled') throw new Error(`Archiving ${definition.name} did not finish, so there is nothing to undo`);
  return queueOperation(authority, { projectId: definition.projectId, workspaceId: definition.id, kind: 'workspace.restore', steps: labelled(['Restore workspace', 'Attach its computers again', 'Put its stack back']), summary: definition.name, request: { undoArchive: archive.id }, after: archive.id });
}

const RestoreRequestSchema = z.object({ undoArchive: z.string().optional() });

/** A restore that is an archive's Undo (`undoArchive`) attaches the workspace's machines and puts the stack back once
 * the workspace is active, also when an earlier run restored it and was cut off. */
async function runWorkspaceRestore({ env, userId, authority, operation, request, advance }: QueuedRun): Promise<void> {
  const definition = await operationWorkspace(authority, operation);
  if (definition.lifecycle === 'archived') {
    await requireCloudPlacement(env, userId, definition.id);
    await accountObject(env.SPACE_AUTHORITY, `${userId}:${definition.id}`).restoreWorkspace(definition);
  } else if (definition.lifecycle !== 'active') throw new Error(`Workspace ${definition.name} is ${definition.lifecycle}; only an archived workspace can be restored`);
  const { undoArchive } = RestoreRequestSchema.parse(request ?? {});
  if (undoArchive === undefined) return;
  await advance();
  await accountObject(env.SPACE_AUTHORITY, `${userId}:${definition.id}`).attachArchivedMachines(definition);
  await advance();
  await authority.undoArchiveRestack(operation.id, undoArchive);
}

/** Queues permanently deleting a workspace in any state: its runtime state, caches, repository and definition. */
export async function deleteCloudWorkspace(env: Env, userId: string, workspaceId: string): Promise<CloudProjectOperation> {
  const { authority, definition } = await requireWorktree(env, userId, workspaceId);
  return queueOperation(authority, { projectId: definition.projectId, workspaceId, kind: 'workspace.delete', steps: labelled(['Erase workspace runtime', 'Delete workspace repository', 'Delete workspace authority']), summary: definition.name, stays: await staysOnMachines(env, userId, workspaceId) });
}

/** The workspace object stops its runtime and erases its state before its project records it deleting. Every machine is
 * then told to read its assignments: one that released a checkout of it removes it (`runtime.checkouts.retired`). */
async function runWorkspaceDelete({ env, userId, authority, operation, advance }: QueuedRun): Promise<void> {
  const workspaceId = operation.workspaceId ?? '';
  const definition = await authority.getWorkspace(workspaceId);
  // Already gone: a run cut off after removing the definition finishes the cleanup.
  if (definition) await accountObject(env.SPACE_AUTHORITY, `${userId}:${workspaceId}`).deleteWorkspace(definition);
  await notifyMachines(env, 'all', ['assignments']);
  await advance();
  // Every repository of the workspace; one whose definition is gone was cut off after deleting them.
  const list = workspaceRepositories(definition ?? {});
  const code = new ArtifactsCodeStore(env.ARTIFACTS);
  for (const repo of list) await code.deleteRepository(artifactsRepositoryOf(list, workspaceId, repo.repoId));
  await advance();
  if (definition) await authority.removeWorkspace(workspaceId);
  await accountObject(env.USER_PROJECTS, userId).removeWorkspaceLocation(workspaceId);
  // On R2 its drive and workspace objects become unreadable with their key (`TenantStore`).
  await forgetTenantScope(env, `space:${workspaceId}`);
}

/** The project a project operation's request names, checked against the revision the caller saw. The run itself uses
 * the revision current when it runs: origin checks move it while the operation waits. */
async function requireProjectAt(authority: ProjectAuthority, projectId: string, expectedRevision: number): Promise<CloudProjectSummary> {
  const project = await authority.getProject();
  if (!project || project.lifecycle === 'deleting') throw new CloudLifecycleTargetMissing('project', projectId);
  if (project.revision !== expectedRevision) throw new Error(`Project revision conflict: expected ${expectedRevision}, actual ${project.revision}`);
  return project;
}

/** Queues archiving a project: every workspace object turns read-only and stops its runtime, its caches asked to
 * detach; workspace lifecycles are kept. */
export async function archiveCloudProject(env: Env, userId: string, projectId: string, expectedRevision: number): Promise<CloudProjectOperation> {
  const authority = await requireProject(env, userId, projectId);
  const project = await requireProjectAt(authority, projectId, expectedRevision);
  if (project.role === GITSPACE_SOURCE_PROJECT_ROLE) throw new Error('The built-in GitSpace project cannot be archived or deleted. Release its machine caches instead.');
  if (project.lifecycle !== 'active' && project.lifecycle !== 'archiving') throw new Error(`Project ${project.name} is ${project.lifecycle}; only an active project can be archived`);
  return queueOperation(authority, { projectId, workspaceId: null, kind: 'project.archive', steps: labelled(['Stop workspace runtimes', 'Archive project']), summary: project.name });
}

/** Each workspace is asked from here, never by the project authority. */
async function runProjectArchive({ env, userId, authority, operation, advance }: QueuedRun): Promise<void> {
  const { projectId } = operation;
  const project = await authority.getProject();
  if (!project || project.lifecycle === 'deleting') throw new CloudLifecycleTargetMissing('project', projectId);
  const archiving = await authority.setProjectLifecycle(project.revision, 'archiving');
  for (const workspace of await authority.listWorkspaces()) {
    if (workspace.lifecycle !== 'deleting') await accountObject(env.SPACE_AUTHORITY, `${userId}:${workspace.id}`).applyProjectLifecycle({ projectId, workspaceId: workspace.id }, { lifecycle: 'archived', revision: archiving.revision });
  }
  await advance();
  await accountObject(env.USER_PROJECTS, userId).put(await authority.setProjectLifecycle(archiving.revision, 'archived'));
}

/** Queues restoring an archived project, asked by `by`. An Owner or Admin lets people join it by its repository again, where
 * they can join with GitHub; anybody else restores it only while nobody could who is not on the team, and an Owner or Admin
 * accepted the repository before: turning joining on showed them the active projects only. */
export async function restoreCloudProject(env: Env, userId: string, by: ProjectViewer, projectId: string, expectedRevision: number): Promise<CloudProjectOperation> {
  const authority = await requireProject(env, userId, projectId);
  const project = await requireProjectAt(authority, projectId, expectedRevision);
  if (project.lifecycle !== 'archived' && project.lifecycle !== 'restoring') throw new Error(`Project ${projectId} is ${project.lifecycle}; only an archived project can be restored`);
  const github = accountObject(env.GITHUB_APP, userId);
  if (whyAccount(by.accountRole, 'account.team') === null) await acrossRelease(() => github.acceptRepositories(projectId, by.principalId));
  else {
    const kept = await acrossRelease(() => github.whatKeepsFromRestoring(project));
    if (kept !== null) throw new Error(`Only an Owner or Admin can restore ${project.name} now${kept.deciders.length ? `: ask ${kept.deciders.join(', ')}` : ''}. ${joinsByRepository(project.name, kept)}`);
  }
  return queueOperation(authority, { projectId, workspaceId: null, kind: 'project.restore', steps: labelled(['Restore workspaces', 'Restore project']), summary: project.name });
}

/** Every workspace object accepts writes again before the project turns active, so an interrupted restore stays
 * `restoring` and is retried. */
async function runProjectRestore({ env, userId, authority, operation, advance }: QueuedRun): Promise<void> {
  const { projectId } = operation;
  const project = await authority.getProject();
  if (!project || project.lifecycle === 'deleting') throw new CloudLifecycleTargetMissing('project', projectId);
  const restoring = await authority.setProjectLifecycle(project.revision, 'restoring');
  for (const workspace of await authority.listWorkspaces()) {
    if (workspace.lifecycle !== 'deleting') await accountObject(env.SPACE_AUTHORITY, `${userId}:${workspace.id}`).applyProjectLifecycle({ projectId, workspaceId: workspace.id }, { lifecycle: 'active', revision: restoring.revision });
  }
  await advance();
  await accountObject(env.USER_PROJECTS, userId).put(await authority.setProjectLifecycle(restoring.revision, 'active'));
}

const SetBaseBranchRequestSchema = z.object({ baseBranch: z.string() });

/** Queues switching the project's base branch. Existing workspaces keep their branches. */
export async function setCloudProjectBaseBranch(env: Env, userId: string, projectId: string, expectedRevision: number, baseBranch: string): Promise<CloudProjectOperation> {
  const authority = await requireProject(env, userId, projectId);
  if (!isSupportedBranchName(baseBranch)) throw new Error(`${baseBranch} is not a valid branch name`);
  const project = await requireProjectAt(authority, projectId, expectedRevision);
  if (project.lifecycle !== 'active') throw new Error(`Project ${project.name} is ${project.lifecycle}; its base branch changes only while it is active`);
  return queueOperation(authority, {
    projectId, workspaceId: null, kind: 'project.setBaseBranch',
    steps: labelled([`Copy ${baseBranch} from the origin`, 'Switch the base checkout and record the branch']),
    summary: `${project.baseBranch} → ${baseBranch}`, request: { baseBranch },
  });
}

/** The branch is copied into the project repository first (the long part on a large origin), then the base checkout
 * changes only when clean and idle; its authority owns serialization and recovery across refs, checkpoint and project
 * metadata. */
async function runProjectSetBaseBranch({ env, userId, authority, operation, request, advance }: QueuedRun): Promise<void> {
  const { projectId } = operation;
  const { baseBranch } = SetBaseBranchRequestSchema.parse(request);
  const project = await requireActiveProject(authority, projectId);
  const code = new ArtifactsCodeStore(env.ARTIFACTS);
  // An origin whose base branch never reached the project repository (one just switched to) is imported at the branch
  // asked for, which the old base branch's name may not exist in.
  const imported = project.repositoryReference === null || await code.projectImported(projectCode(projectId), project.baseBranch);
  await ensureProjectCodeRepository(env, code, imported ? project : { ...project, baseBranch });
  const ref = `refs/heads/${baseBranch}`;
  if (await code.resolveRef(artifactsProjectRepository(projectId), ref) === null && await importOriginRef(env, userId, code, project, ref) === null) {
    throw new Error(`Branch ${baseBranch} does not exist in the project repository or its origin`);
  }
  await advance();
  await accountObject(env.SPACE_AUTHORITY, `${userId}:${projectId}`).runtimeSetBaseBranch({ projectId, workspaceId: projectId }, project.revision, baseBranch);
}

/** `by` points a project at `repositoryUrl` (a fork, a moved repository). When `by` is no Owner or Admin and the repository
 * belongs to an organization whose members can join with GitHub, or GitHub doesn't say whose it is, that waits for one of
 * them (`github-repository-changes.ts`): the project stays as it is, and this throws what waits. */
export async function setCloudProjectRepository(env: Env, userId: string, by: ProjectViewer, input: { projectId: string; expectedRevision: number; repositoryUrl: string }): Promise<CloudProjectSummary> {
  const project = await requireProjectAt(await requireProject(env, userId, input.projectId), input.projectId, input.expectedRevision);
  const repositoryUrl = normalizeRemoteRepositoryUrl(input.repositoryUrl);
  if (whyAccount(by.accountRole, 'account.team') === null) return moveProjectRepository(env, userId, project, repositoryUrl, null, by.principalId);
  const waits = project.lifecycle === 'active' ? await acrossRelease(() => accountObject(env.GITHUB_APP, userId).askRepositoryChange(project, repositoryUrl, by.principalId)) : null;
  if (waits === null) return moveProjectRepository(env, userId, project, repositoryUrl, null, null);
  const repository = githubRepositoryOf(repositoryUrl) ?? repositoryUrl;
  throw new Error(`${project.name} keeps its repository for now: using ${repository} waits for an Owner or Admin${waits.deciders.length ? ` (${waits.deciders.join(', ')})` : ''}. ${joinsByRepository(project.name, waits)} They find it in Needs you.`);
}

/** The project's origin moves to `repositoryUrl`; its workspaces keep their branches and the base space reads from the new
 * origin from now on. A project repository the old origin's base branch never reached holds nothing, so it is discarded
 * first and the next import fills a new one from the new origin; one holding any ref is kept. The new origin is read at
 * once, as Check origin would. `number`: GitHub's number of that repository, where somebody decided by it. `by`: the Owner or
 * Admin who chose it, so people may join by it; null for anybody else. */
export async function moveProjectRepository(env: Env, userId: string, project: CloudProjectSummary, repositoryUrl: string, number: number | null, by: string | null): Promise<CloudProjectSummary> {
  const projectId = project.id;
  const authority = await requireProject(env, userId, projectId);
  if (project.lifecycle === 'active' && repositoryUrl !== project.repositoryReference) await new ArtifactsCodeStore(env.ARTIFACTS).discardEmptyProject(projectCode(projectId));
  const updated = await accountObject(env.USER_PROJECTS, userId).put(await authority.setRepository(project.revision, repositoryUrl));
  const before = project.repositoryReference === null ? null : githubRepositoryOf(project.repositoryReference);
  const now = updated.repositoryReference === null ? null : githubRepositoryOf(updated.repositoryReference);
  // Another address of the same name (SSH for HTTPS) is the repository the project had, whatever has that name now.
  await accountObject(env.GITHUB_APP, userId).projectRepositoriesSet(projectId, now === null || now.toLowerCase() === before?.toLowerCase() ? [] : [now], number, by).catch((error: unknown) => {
    console.warn(JSON.stringify({ event: 'project_repository_joiners_unread', projectId, message: error instanceof Error ? error.message : String(error) }));
  });
  await refreshProjectRemote(env, userId, projectId).catch((error: unknown) => {
    console.warn(JSON.stringify({ event: 'project_repository_check_failed', projectId, message: error instanceof Error ? error.message : String(error) }));
  });
  return (await authority.getProject()) ?? updated;
}

const CommitIdSchema = z.string().regex(/^[0-9a-f]{40}$/u);
const CommitCountSchema = z.number().int().nonnegative().nullable();
/** The project's copy of its base branch as a machine left it after reading the origin itself (`project.seed`). A copy
 * the machine reset to an origin that rewrote it carries `reset`, the ref keeping `previous`; one it found diverged and
 * left carries `diverged`, the counts it read in its cache of the origin. */
const MachineCopySchema = z.object({
  baseBranch: z.string(), previous: CommitIdSchema.nullable(), commit: CommitIdSchema,
  reset: z.object({ kept: z.string().regex(/^refs\/gitspace\/replaced\/.+\/\d+$/u) }).optional(),
  diverged: z.object({ added: CommitCountSchema, replaced: CommitCountSchema }).optional(),
});
export type MachineCopy = z.infer<typeof MachineCopySchema>;
/** A reset a person confirmed (`project.resetBase`): to origin's head, or back to the head the last reset replaced, from
 * `expected`, the copy's head they saw. */
const BaseResetRequestSchema = z.object({ to: z.enum(['origin', 'previous']), expected: CommitIdSchema });
const UpdateBaseRequestSchema = z.object({
  copied: MachineCopySchema.optional(),
  reset: BaseResetRequestSchema.optional(),
  /** Queued by what found origin's head moved rather than by a person (a push that rewrote the base branch, Check
   * origin): a copy that diverged is recorded, and reset only when the project follows rewrites; one that would
   * fast-forward is left for Update base. */
  detect: z.enum(['push', 'check']).optional(),
  /** Queued automatically because the project's `autoUpdate` setting is on (from a push webhook or scheduled Check
   * origin). On failure, prompts the project agent to repair it or explain what went wrong. */
  auto: z.enum(['push', 'check']).optional(),
});
/** How long a confirmed reset to origin waits for the machine copy that makes it. */
const MACHINE_RESET_GRANT_MS = 15 * 60_000;

/** Queues Update base after checking the project has an origin branch to read. `copied` is the copy a machine already
 * brought to the origin's tip, for an origin only that machine reads: the operation then reads no origin. */
export async function updateCloudProjectBase(env: Env, userId: string, projectId: string, copied?: MachineCopy): Promise<CloudProjectOperation> {
  const authority = await requireProject(env, userId, projectId);
  const project = await requireActiveProject(authority, projectId);
  if (project.repositoryReference === null) throw new Error(`Project ${project.name} has no origin to update its base from`);
  if (!isSupportedBranchName(project.baseBranch)) throw new Error(`Base branch ${project.baseBranch} cannot be read from the origin by name`);
  const parsed = copied === undefined ? undefined : MachineCopySchema.parse(copied);
  return queueOperation(authority, {
    projectId, workspaceId: null, kind: 'project.updateBase',
    steps: labelled([parsed === undefined ? 'Fast-forward the project base branch from origin' : parsed.reset ? 'Check the base branch a machine reset to origin' : 'Check the base branch a machine copied from origin', 'Move the clean base checkout']),
    summary: `${project.baseBranch} from origin`,
    request: parsed === undefined ? {} : { copied: parsed },
  });
}

/** A machine copy that found origin's head no longer builds on the project's copy and left it: recorded on the project
 * with the counts the machine read and the cloud's own count of what only GitSpace holds. Nothing is queued. */
export async function recordMachineDivergence(env: Env, userId: string, projectId: string, copied: MachineCopy): Promise<void> {
  const authority = await requireProject(env, userId, projectId);
  const project = await requireActiveProject(authority, projectId);
  const parsed = MachineCopySchema.parse(copied);
  if (parsed.diverged === undefined || parsed.previous === null || parsed.baseBranch !== project.baseBranch) throw new Error(`The machine's copy of ${parsed.baseBranch} did not diverge from the project's ${project.baseBranch}`);
  const counts = await baseRewriteCounts(env, userId, project, parsed.previous, parsed.commit);
  await authority.updateBaseRewrite({ diverged: {
    branch: project.baseBranch, copy: parsed.previous, origin: parsed.commit, source: 'machine', seenAt: new Date().toISOString(),
    added: parsed.diverged.added, replaced: parsed.diverged.replaced, onlyInGitSpace: counts.onlyInGitSpace,
  } });
}

/** Queues a reset of the project's copy of its base branch, confirmed with the person's passkey (`project.resetBase`):
 * to origin's head, or back to the head the last reset replaced. `expected` is the copy's head the person saw; a copy
 * that moved since is refused, naming its head. For an origin only a machine reads, nothing is queued: the confirmed
 * reset is recorded on the project for that machine's copy to make (`machine`), until `MACHINE_RESET_GRANT_MS` passes. */
export async function resetCloudProjectBase(env: Env, userId: string, projectId: string, to: 'origin' | 'previous', expected: string): Promise<{ operation: CloudProjectOperation | null; machine: { expected: string; expiresAt: string } | null }> {
  const authority = await requireProject(env, userId, projectId);
  const project = await requireActiveProject(authority, projectId);
  const branch = project.baseBranch;
  const request = BaseResetRequestSchema.parse({ to, expected });
  const head = await new ArtifactsCodeStore(env.ARTIFACTS).resolveRef(artifactsProjectRepository(projectId), `refs/heads/${branch}`);
  if (head !== request.expected) throw new Error(`The project's ${branch} is at ${head === null ? 'no commit' : head.slice(0, 7)} now, not the ${request.expected.slice(0, 7)} you saw, so it was not reset: look again before resetting.`);
  if (to === 'previous') {
    const last = project.rewrite?.lastReset;
    if (!last || last.branch !== branch) throw new Error(`The project's ${branch} has no earlier reset to restore`);
  } else {
    if (project.repositoryReference === null) throw new Error(`Project ${project.name} has no origin to reset its base to`);
    // An origin the account's GitHub App covers is the cloud's to read; any other is probed for credentials it lacks.
    const access = await originAccess(env, project.repositoryReference, projectId);
    const readable = access.kind === 'github-app' || await readOriginHeads(env, project, []).then(() => true, (error: unknown) => {
      if (error instanceof OriginNeedsMachineError) return false;
      throw error;
    });
    if (!readable) {
      const grant = { branch, expected: request.expected, expiresAt: new Date(Date.now() + MACHINE_RESET_GRANT_MS).toISOString() };
      await authority.updateBaseRewrite({ grant });
      return { operation: null, machine: { expected: grant.expected, expiresAt: grant.expiresAt } };
    }
  }
  const operation = await queueOperation(authority, {
    projectId, workspaceId: null, kind: 'project.updateBase',
    steps: labelled([to === 'origin' ? `Reset ${branch} to origin, keeping its head` : `Restore the ${branch} the last reset replaced, keeping its head`, 'Move the clean base checkout']),
    summary: to === 'origin' ? `Reset ${branch} to origin` : `Restore previous ${branch}`,
    request: { reset: request },
  });
  return { operation, machine: null };
}

/** Origin's head of the base branch moved in a way only reading it tells (a push that rewrote it): queues Update base
 * to read it (`detect`), which records a divergence and resets only when the project follows rewrites. Nothing is
 * queued while another project change runs; the push's head is recorded either way. */
export async function queueBaseRewriteCheck(env: Env, projectId: string, branch: string, source: 'push' | 'check'): Promise<CloudProjectOperation | null> {
  const authority = accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`);
  const project = await authority.getProject();
  if (!project || project.lifecycle !== 'active' || project.baseBranch !== branch || project.repositoryReference === null) return null;
  return queueOperation(authority, {
    projectId, workspaceId: null, kind: 'project.updateBase',
    steps: labelled([`Read origin's rewritten ${branch}`, 'Move the clean base checkout']),
    summary: `${branch}: origin rewrote it`,
    request: { detect: source },
  }).catch((error: unknown) => {
    console.warn(JSON.stringify({ event: 'base_rewrite_check_not_queued', projectId, message: failureMessage(error) }));
    return null;
  });
}

/** Queues an automatic Update base when the project's `autoUpdate` setting is enabled and `branch` is its base branch.
 * Coalesces safely if another project operation is already queued or running. */
export async function queueAutoBaseUpdate(env: Env, projectId: string, branch: string, source: 'push' | 'check'): Promise<CloudProjectOperation | null> {
  const authority = accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`);
  const project = await authority.getProject();
  if (!project || project.lifecycle !== 'active' || project.baseBranch !== branch || project.repositoryReference === null || !(project.rewrite?.autoUpdate ?? false)) return null;
  if (!isSupportedBranchName(branch)) return null;
  return queueOperation(authority, {
    projectId, workspaceId: null, kind: 'project.updateBase',
    steps: labelled(['Fast-forward the project base branch from origin', 'Move the clean base checkout']),
    summary: `${branch} from origin (auto)`,
    request: { auto: source },
  }).catch((error: unknown) => {
    console.warn(JSON.stringify({ event: 'auto_base_update_not_queued', projectId, message: failureMessage(error) }));
    return null;
  });
}

function autoBaseUpdateFailurePrompt(branch: string, source: 'push' | 'check', operationId: string, reason: string): string {
  return [
    `Automatic Update base for branch \`${branch}\` from origin failed (triggered by ${source}, operation ${operationId}):`,
    '',
    reason,
    '',
    'Please diagnose why the automatic base update failed and repair it if you can safely do so (for example, finish or clean up uncommitted state in the base checkout and retry updating the base branch). If it cannot be repaired safely on your own (such as a force-pushed/diverged branch or missing credentials), do not force anything—explain clearly what failed and what a person needs to do.',
  ].join('\n');
}

function isBaseAgentBusyError(message: string): boolean {
  return message.includes('Stop the base workspace agent before');
}

/**
 * Update base: the project's copy of its base branch moves to the origin's head as a fast-forward, then the clean idle
 * base checkout follows through the base-branch change's same-branch refresh. A copy a machine already moved or reset
 * (`copied`) is only checked: the cloud reads no origin, and takes the tip the machine read as the origin's head.
 * Origin's head that does not build on the copy is a rewrite: with a reset the person confirmed from the copy's head
 * (`reset`), or in a project that follows rewrites, the copy's head is kept under `refs/gitspace/replaced/<branch>/<ms>`
 * and the copy reset to origin's; otherwise the divergence and its counts are recorded for the project page, and the
 * update fails (a check `detect` queued ends there). A restore (`reset.to: 'previous'`) moves the copy back to the head
 * the last reset replaced, keeping the head it replaces. A busy or dirty base workspace is left for later: the copy
 * stays moved, the operation fails saying so, and running Update base again moves it. One project notice reports the
 * outcome, a reset's with its counts and kept ref.
 */
async function runProjectUpdateBase({ env, userId, authority, operation, request, advance }: QueuedRun): Promise<void> {
  const { projectId } = operation;
  const { copied, reset, detect, auto } = UpdateBaseRequestSchema.parse(request ?? {});
  const identity = { projectId, workspaceId: projectId };
  const space = accountObject(env.SPACE_AUTHORITY, `${userId}:${projectId}`);
  let branchForError = 'base';
  try {
    const project = await requireActiveProject(authority, projectId);
    const reference = project.repositoryReference;
    if (reference === null) throw new Error(`Project ${project.name} has no origin to update its base from`);
    const branch = project.baseBranch;
    branchForError = branch;
    const rewrite = project.rewrite ?? NO_BASE_REWRITE;
    const code = new ArtifactsCodeStore(env.ARTIFACTS);
  await ensureProjectCodeRepository(env, code, project);
  const repository = artifactsProjectRepository(projectId);
  const ref = `refs/heads/${branch}`;
  const previous = await code.resolveRef(repository, ref);
  if (reset !== undefined && previous !== reset.expected) throw new Error(`The project's ${branch} moved to ${previous === null ? 'no commit' : previous.slice(0, 7)} since you looked (${reset.expected.slice(0, 7)}), so it was not reset: look again before resetting.`);
  let head: string;
  let moved: boolean;
  let done: BaseReset | null = null;
  const resetTo = async (from: string, to: string, kind: BaseReset['kind'], counts: BaseRewriteCounts): Promise<BaseReset> => {
    const kept = await resetProjectCopy(code, projectId, branch, from, to);
    return { branch, from, to, kept, kind, at: new Date().toISOString(), ...counts };
  };
  if (reset?.to === 'previous') {
    const last = rewrite.lastReset;
    if (!last || last.branch !== branch || previous === null) throw new Error(`The project's ${branch} has no earlier reset to restore`);
    done = await resetTo(previous, last.from, 'restore', { added: null, replaced: null, onlyInGitSpace: null });
    head = last.from;
    moved = true;
  } else if (copied !== undefined) {
    if (copied.baseBranch !== branch) throw new Error(`The machine copied ${copied.baseBranch} from origin, but the project's base branch is ${branch}: update again.`);
    if (previous !== copied.commit) throw new Error(`The project's ${branch} is at ${previous === null ? 'no commit' : previous.slice(0, 7)}, not origin's ${copied.commit.slice(0, 7)} that the machine copied, so the base checkout was not moved: update again.`);
    if (copied.reset !== undefined && copied.previous !== null) {
      const grant = rewrite.grant;
      const confirmed = grant !== null && grant.branch === branch && grant.expected === copied.previous;
      done = { branch, from: copied.previous, to: copied.commit, kept: copied.reset.kept, kind: confirmed ? 'confirmed' : 'follow', at: new Date().toISOString(), ...await baseRewriteCounts(env, userId, project, copied.previous, copied.commit) };
    }
    head = copied.commit;
    moved = copied.previous !== copied.commit;
  } else {
    const access = await originAccess(env, reference, projectId);
    head = await code.fetchOriginBranch(projectCode(projectId), cloudRemote(access, reference), branch, originReadCredentials(access)).catch((error: unknown) => {
      throw error instanceof GitDiscoveryError && error.needsCredentials && access.kind === 'public' ? new OriginNeedsMachineError(reference) : error;
    });
    const position: ForwardPosition = previous === null ? { kind: 'forward' } : await forwardPosition(code, [repository], previous, head);
    const follows = reset?.to === 'origin' || rewrite.follow;
    if (position.kind === 'diverged' && position.ahead === null && !follows) {
      throw new Error(`GitSpace cannot tell whether origin's ${branch} (${head.slice(0, 7)}) fast-forwards the project's copy: its cloud history is incomplete, so it was not moved.`);
    }
    if (position.kind === 'diverged' && previous !== null) {
      const counts = await baseRewriteCounts(env, userId, project, previous, head);
      if (follows) {
        done = await resetTo(previous, head, reset?.to === 'origin' ? 'confirmed' : 'follow', counts);
      } else {
        const divergence: BaseDivergence = { branch, copy: previous, origin: head, source: detect ?? 'update', seenAt: new Date().toISOString(), ...counts };
        await authority.updateBaseRewrite({ diverged: divergence });
        await authority.recordRemoteHeads([{ branch, head }], 'cloud');
        const found = `${divergenceText(divergence)} GitSpace did not move it: Reset ${branch} to origin on the project page follows origin, keeping the replaced head; or push the replaced commits to origin, then update again.`;
        if (detect !== undefined) { await space.runtimeProjectNotice(identity, found); return; }
        throw new Error(found);
      }
    } else if (detect !== undefined) {
      // A check moves nothing that is not a rewrite: Update base fast-forwards it.
      await authority.recordRemoteHeads([{ branch, head }], 'cloud');
      return;
    } else if (position.kind === 'forward') {
      await code.copyCommit(repository, repository, ref, head, previous);
    }
    moved = position.kind !== 'holds';
  }
  const origin = reset?.to === 'previous' ? project.remote?.head ?? null : head;
  if (done !== null) {
    // Recorded before the base checkout moves: the checkout's commits that the replaced head keeps may leave it. A
    // restore leaves the copy diverged from origin's head again, counted as it now stands.
    const diverged = reset?.to === 'previous' && origin !== null ? await readBaseDivergence(env, userId, project, origin, 'update') : null;
    await authority.updateBaseRewrite({ lastReset: done, diverged, grant: null });
  }
  await advance();
  let left: string | null = null;
  try { await space.runtimeSetBaseBranch(identity, project.revision, branch); }
  catch (error) { left = failureMessage(error); }
  // Recorded again, which recomputes what is behind it against the moved copy. A restore and a machine's copy read no
  // origin here.
  if (origin !== null) await authority.recordRemoteHeads([{ branch, head: origin }], reset?.to === 'previous' ? project.remote?.held ? 'cloud' : 'computer' : copied === undefined ? 'cloud' : 'computer');
  const outcome = done !== null ? resetNoticeText(done) : moved ? `Base branch ${branch} updated to ${head.slice(0, 7)} from origin.` : `Base branch ${branch} already holds origin's ${head.slice(0, 7)}.`;
  const text = left === null ? outcome : `${outcome} The base workspace was left for later: ${left}`;
  await space.runtimeProjectNotice(identity, text);
  // For an automatic update, the project copy already fast-forwarded cleanly; if the base checkout only waited
  // because the base agent is currently running, leave it for the next idle update instead of failing or prompting
  // the busy agent in a loop.
  if (left !== null && !(auto !== undefined && isBaseAgentBusyError(left))) throw new Error(text);
  } catch (error) {
    if (auto !== undefined) {
      const reason = failureMessage(error);
      if (!isBaseAgentBusyError(reason)) {
        await space.runtimeSubmit({
          projectId,
          workspaceId: projectId,
          requestId: `auto-update-base:${operation.id}`,
          text: autoBaseUpdateFailurePrompt(branchForError, auto, operation.id, reason),
          whenBusy: 'followUp',
        }).catch((promptError: unknown) => {
          console.warn(JSON.stringify({ event: 'auto_base_update_prompt_failed', projectId, operationId: operation.id, message: failureMessage(promptError) }));
        });
      }
    }
    throw error;
  }
}

/** Queues permanently deleting a project in any state. */
export async function deleteCloudProject(env: Env, userId: string, projectId: string, expectedRevision: number): Promise<CloudProjectOperation> {
  const authority = await requireProject(env, userId, projectId);
  const project = await requireProjectAt(authority, projectId, expectedRevision);
  if (project.role === GITSPACE_SOURCE_PROJECT_ROLE) throw new Error('The built-in GitSpace project cannot be deleted. Release its machine caches instead.');
  return queueOperation(authority, { projectId, workspaceId: null, kind: 'project.delete', steps: labelled(['Erase workspaces', 'Delete project repository, automations and Chatter']), summary: project.name });
}

/** Every workspace's runtime state and repository go, then the project's, then its directory entry. The tombstone
 * keeps the project's operations, so this one records its end. The machines are told once it is recorded, as for a
 * deleted workspace: asked before it, the project still counts as active. */
async function runProjectDelete({ env, userId, authority, operation, advance }: QueuedRun): Promise<void> {
  const { projectId } = operation;
  const project = await authority.getProject();
  if (!project) throw new CloudLifecycleTargetMissing('project', projectId);
  const workspaces = await authority.listWorkspaces();
  const code = new ArtifactsCodeStore(env.ARTIFACTS);
  // Each workspace object marks itself unavailable and erases its runtime before the authority tombstone removes its definition.
  for (const workspace of workspaces) {
    await accountObject(env.SPACE_AUTHORITY, `${userId}:${workspace.id}`).runtimeErase({ projectId, workspaceId: workspace.id });
    const list = workspaceRepositories(workspace);
    for (const repo of list) await code.deleteRepository(artifactsRepositoryOf(list, workspace.id, repo.repoId));
  }
  await authority.deleteProject(project.revision);
  await notifyMachines(env, 'all', ['assignments']);
  await advance();
  const available = projectRepositories(project);
  for (const entry of available) await code.deleteRepository(projectCode(projectId, { list: workspaceLayoutOf(available), repoId: entry.id }).repository);
  // Its automations stop with it: their alarm goes, so no schedule fires into the deleted project.
  await accountObject(env.PROJECT_AUTOMATIONS, `${userId}:${projectId}`).erase();
  // Its Chatter goes with it: posts, topics and the expiry alarm.
  await accountObject(env.PROJECT_CHATTER, `${userId}:${projectId}`).erase();
  await accountObject(env.USER_PROJECTS, userId).remove(projectId);
  // On R2 every drive, workspace and LFS object of the project becomes unreadable with its scope's key (`TenantStore`).
  for (const scope of [`lfs:${projectId}`, `space:${projectId}`, ...workspaces.map(workspace => `space:${workspace.id}`)]) await forgetTenantScope(env, scope);
}

const RUNNERS: Record<OperationKind, (run: QueuedRun) => Promise<void>> = {
  'workspace.create': runWorkspaceCreation,
  'workspace.archive': runWorkspaceArchive,
  'workspace.restore': runWorkspaceRestore,
  'workspace.delete': runWorkspaceDelete,
  'project.archive': runProjectArchive,
  'project.restore': runProjectRestore,
  'project.setBaseBranch': runProjectSetBaseBranch,
  'project.updateBase': runProjectUpdateBase,
  'project.delete': runProjectDelete,
  'project.import': runProjectImport,
};

/** The project repository's first import: the origin's base branch copied into the project's cloud repository. */
async function runProjectImport({ env, authority, operation }: QueuedRun): Promise<void> {
  const project = await authority.getProject();
  if (!project || project.lifecycle === 'deleting') throw new CloudLifecycleTargetMissing('project', operation.projectId);
  await ensureProjectCodeRepository(env, new ArtifactsCodeStore(env.ARTIFACTS), project);
}

/** A project repository that holds its origin's history, imported first when it does not. The first import runs as a
 * project operation, so it shows where operations show and one import serves every workspace that opens meanwhile;
 * its failure is thrown here, and the next call imports again. A repository a machine copied in after a refused
 * import gets an import that completes from that copy, so the refusal stops showing (a later import supersedes it). */
export async function importedProjectRepository(env: Env, project: CloudProjectSummary): Promise<void> {
  const code = new ArtifactsCodeStore(env.ARTIFACTS);
  if (project.repositoryReference === null) { await ensureProjectCodeRepository(env, code, project); return; }
  const imported = await code.projectImported(projectCode(project.id), project.baseBranch);
  const authority = accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${project.id}`);
  const imports = (await authority.visibleOperations()).filter(operation => operation.kind === 'project.import');
  if (imported && !imports.some(operation => operation.state === 'failed')) return;
  const running = imports.find(operation => operation.state === 'queued' || operation.state === 'running');
  // Queued beside any other change: the project's alarm runs its operations one at a time.
  const operation = running ?? await authority.queueOperation({
    projectId: project.id, workspaceId: null, kind: 'project.import', steps: labelled([`Import ${project.baseBranch === 'HEAD' ? 'the default branch' : project.baseBranch} from the origin`]),
    summary: project.repositoryReference, request: {}, createdBy: 'account',
  });
  if (!imported) await completedOperation(env, operation);
}

/** A project a machine copied in after its import was refused: an import completing from that copy supersedes the
 * refusal. Nothing happens to a project whose repository still waits for its copy. */
export async function settleCopiedProject(env: Env, projectId: string): Promise<void> {
  const project = await accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`).getProject();
  if (!project || project.repositoryReference === null) return;
  if (!await new ArtifactsCodeStore(env.ARTIFACTS).projectImported(projectCode(project.id), project.baseBranch)) return;
  await importedProjectRepository(env, project);
}

/** Queues a failed operation again with the request it was given, asked by `by`; its own checks run again first. */
export async function retryCloudOperation(env: Env, userId: string, by: ProjectViewer, projectId: string, operationId: string): Promise<CloudProjectOperation> {
  const authority = await requireProject(env, userId, projectId);
  const failed = await projectOperationOf(authority, projectId, operationId);
  if (failed.state !== 'failed') throw new Error(`Operation ${operationId} is ${failed.state}; only a failed operation can be retried`);
  const kind = OperationKindSchema.safeParse(failed.kind);
  if (!kind.success) throw new Error(`Operation ${failed.kind} cannot be retried`);
  if (kind.data === 'workspace.create') return (await retryCloudWorkspaceCreation(env, userId, failed.workspaceId ?? '')).operation;
  if (kind.data === 'project.restore') return restoreCloudProject(env, userId, by, projectId, (await authority.getProject())?.revision ?? 0);
  const steps = failed.steps.map(step => ({ id: step.id, label: step.label }));
  const request = await authority.operationRequest(operationId);
  // The views drop a failure a later operation of its kind on its target followed (`visibleOperations`).
  return queueOperation(authority, { projectId, workspaceId: failed.workspaceId, kind: kind.data, steps, summary: failed.summary, request: z.record(z.string(), z.unknown()).parse(request ?? {}) });
}

/** One of the project's operations; a missing one is an error, not a not-found project. */
async function projectOperationOf(authority: ProjectAuthority, projectId: string, operationId: string): Promise<CloudProjectOperation> {
  const operation = await authority.getOperation(operationId).catch(() => null);
  if (!operation || operation.projectId !== projectId) throw new Error(`Operation ${operationId} does not exist in project ${projectId}`);
  return operation;
}

export async function readCloudOperation(env: Env, userId: string, projectId: string, operationId: string): Promise<CloudProjectOperation> {
  return projectOperationOf(await requireProject(env, userId, projectId), projectId, operationId);
}

/** Stops showing an operation in the project's views; a queued or running one cannot be dismissed. */
export async function dismissCloudOperation(env: Env, userId: string, projectId: string, operationId: string): Promise<void> {
  const authority = await requireProject(env, userId, projectId);
  const operation = await projectOperationOf(authority, projectId, operationId);
  if (operation.state === 'queued' || operation.state === 'running') throw new Error(`Operation ${operationId} is still ${operation.state}`);
  await authority.dismissOperation(operationId);
}

/** Moves a workspace's phase within the phase rule: the workspace object applies it, then its project records it.
 * `expected` is the phase the mover last read; a phase that changed since is refused. `by` moved it; the system when
 * absent. */
export async function setCloudWorkspacePhase(env: Env, userId: string, identity: RuntimeIdentity, phase: WorkspacePhase, expected?: WorkspacePhase, by?: TurnActor & { requestId: string | null }): Promise<CloudWorkspaceDefinition> {
  return accountObject(env.SPACE_AUTHORITY, `${userId}:${identity.workspaceId}`).setWorkspacePhase(identity, phase, expected, by);
}

/** How long a caller that needs a change done before it goes on (an agent's tool call, an automation) waits for it. */
const OPERATION_WAIT_MS = 120_000;

/** The operation once it succeeds or fails, or as it stands after `OPERATION_WAIT_MS`. Reads every 50 ms at first,
 * doubling to once a second: most creations end within a second. */
async function settledOperation(authority: ProjectAuthority, operationId: string): Promise<CloudProjectOperation> {
  const deadline = Date.now() + OPERATION_WAIT_MS;
  for (let pause = 50; ; pause = Math.min(1_000, pause * 2)) {
    const operation = await authority.getOperation(operationId);
    if (operation.state === 'succeeded' || operation.state === 'failed' || Date.now() >= deadline) return operation;
    const paused = Promise.withResolvers<void>();
    setTimeout(paused.resolve, pause);
    await paused.promise;
  }
}

/** Waits for an operation its caller needs done before it goes on; throws its failure, or that it is still running. */
export async function completedOperation(env: Env, operation: CloudProjectOperation): Promise<void> {
  const settled = await settledOperation(accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${operation.projectId}`), operation.id);
  if (settled.state === 'succeeded') return;
  throw new Error(settled.error ?? `${settled.kind} is still ${settled.state} after ${OPERATION_WAIT_MS / 1000} seconds; it goes on in the background`);
}

/** Claims `workspaceId`'s handle for `principalId` when it is free; leaves a held workspace untouched.
 * Returns true when this call claimed it. */
export async function claimFreeWorkspaceHandle(env: Env, userId: string, projectId: string, workspaceId: string, workspaceName: string, principalId: string): Promise<boolean> {
  if (!env.USER_PROJECTS) return false;
  const claimed = await accountObject(env.USER_PROJECTS, userId).claimHandle({ workspaceId, principalId, via: 'claim' });
  if (claimed.status !== 'claimed') return false;
  await accountObject(env.CREDENTIALS, userId).appendAccountAudit({ actor: principalId, action: 'handle.claim', subject: principalId, detail: { workspace: workspaceName, via: 'claim' }, projectId, workspaceId });
  return true;
}

/** The agent's `space_workspace` changes. `create` adds a workspace to the agent's project with its first instruction
 * records, written as `actorId`; when `holder` is named (the person holding the calling agent), a newly created
 * workspace starts held by them and any free target workspace acted on here is claimed for them. */
export async function changeAgentWorkspace(env: Env, identity: RuntimeIdentity, request: z.infer<typeof RuntimeWorkspaceMutationArgumentsSchema>, actorId: string, holder: string | null = null): Promise<unknown> {
  const userId = env.ACCOUNT_ID;
  const authority = accountObject(env.PROJECT_AUTHORITY, `${userId}:${identity.projectId}`);
  if (request.method === 'create') {
    const { method: _method, workspaceId: _workspaceId, on: _on, goal, workflow, rubric, ...workspace } = request;
    const queued = await createCloudWorkspace(env, userId, { ...workspace, projectId: identity.projectId }, holder);
    const operation = await settledOperation(authority, queued.operation.id);
    const created = { workspace: await authority.getWorkspace(queued.workspace.id) ?? queued.workspace, operation };
    const owned = { projectId: identity.projectId, spaceId: created.workspace.id };
    if (operation.state !== 'succeeded') {
      return { ...created, identity: owned, ready: false, initialized: [], error: { operation: 'workspace.create', message: operation.error ?? `Creation is still ${operation.state} after ${OPERATION_WAIT_MS / 1000} seconds; it goes on in the background`,
        recovery: operation.state === 'failed' ? 'Retry the creation (retryCreate) or delete the workspace; do not create it again.' : 'Read the workspace later; do not create it again.' } };
    }
    const context = spaceContext(env, userId, owned.projectId, owned.spaceId);
    const initialized: string[] = [];
    let initializing = 'goal';
    const publish = async (entity: string, value: { id: string; revision: number }) => {
      await authority.appendEvent({ scope: 'workspace', entity, entityId: value.id, revision: value.revision, operation: 'updated', payload: { spaceId: owned.spaceId } });
      initialized.push(entity);
    };
    try {
      if (goal) await publish('goal', await context.putGoal({ ...owned, expectedRevision: 0, goal: { ...goal, updatedBy: actorId } }));
      initializing = 'workflow';
      if (workflow) await publish('workflow', await context.putWorkflow({ ...owned, expectedRevision: 0, workflow: { ...workflow, updatedBy: actorId } }));
      initializing = 'rubric';
      if (rubric) await publish('rubric', await context.putRubric({ ...owned, expectedRevision: 0, rubric: { ...rubric, updatedBy: actorId } }));
      return { ...created, identity: owned, ready: true, initialized };
    } catch (error) {
      return { ...created, identity: owned, ready: false, initialized, error: { operation: `${initializing}.put`, message: failureMessage(error),
        recovery: 'The workspace exists. Read its latest records and reconcile the incomplete instruction writes; do not recreate it.' } };
    }
  }
  const workspaces = await authority.listWorkspaces();
  const definition = workspaces.find(workspace => workspace.id === (request.workspaceId ?? identity.workspaceId) && workspace.kind === 'worktree');
  if (!definition) throw new Error('Workspace changes require a workspace in the current project');
  if (holder !== null) await claimFreeWorkspaceHandle(env, userId, identity.projectId, definition.id, definition.name, holder);
  switch (request.method) {
    case 'restore': return restoreCloudWorkspace(env, userId, { spaceId: definition.id, expectedGeneration: request.expectedGeneration });
    case 'open':
      // The agent runs in this workspace's cloud runtime, so it is already open unless archived.
      if (definition.lifecycle === 'archived') throw new Error('Archived workspaces must be restored before opening');
      await requireReleasedPlacement(env, userId, definition.id, request.expectedGeneration);
      return definition;
    case 'setRelations': {
      if (definition.revision !== request.expectedRevision) throw new Error(`Workspace revision conflict: expected ${request.expectedRevision}, actual ${definition.revision}`);
      const related = await authority.setWorkspaceRelations(definition.id, { dependsOn: request.dependsOn, relatedTo: request.relatedTo, stackedOn: request.stackedOn });
      if (related.status === 'error') throw new Error(related.failure.message);
      return { ...definition, relations: related.value };
    }
  }
}
