import { accountObject } from './account-objects.js';
import { authorPrincipals } from './device-authority.js';
import { inspectorArtifactFileContract, inspectorReadArtifactPageContract, inspectorReadResourcePageContract, inspectorRepositoryTreePageContract } from '@gitspace/protocol/rpc-contract';
import { snapshotPage } from '@gitspace/protocol/snapshot-page';
import { deviceHasCapability, type VerifiedDevice } from '@gitspace/protocol/device-grant';
import {
  inspectorViewContract,
  inspectorTranscriptContract,
  inspectorTranscriptPageContract,
  inspectorTranscriptContentContract,
  inspectorAvailabilityContract,
  inspectorReadArtifactContract,
  inspectorReadResourceContract,
  inspectorWriteArtifactContract,
  inspectorImportArtifactContract,
  inspectorBeginArtifactUploadContract,
  inspectorUploadArtifactChunkContract,
  inspectorCommitArtifactUploadContract,
  inspectorAbortArtifactUploadContract,
  inspectorListArtifactsContract,
  inspectorCopyArtifactsContract,
  inspectorDeleteArtifactsContract,
  inspectorListArtifactSharesContract,
  inspectorCreateArtifactShareContract,
  inspectorRevokeArtifactShareContract,
  inspectorOverviewContract,
  inspectorJournalContract,
  inspectorReviewThreadsContract,
  inspectorPutGoalContract,
  inspectorAttachRequirementEvidenceContract,
  inspectorSetRequirementAcceptanceContract,
  inspectorPutWorkflowContract,
  inspectorWaiveWorkflowGateContract,
  inspectorPutRubricContract,
  inspectorAppendRubricJudgmentContract,
  inspectorStartJournalPhaseContract,
  inspectorEndJournalPhaseContract,
  inspectorAppendJournalEntryContract,
  inspectorPutChangeGuideContract,
  inspectorPutChangeGuideSectionContract,
  inspectorRemoveChangeGuideSectionContract,
  inspectorMoveChangeGuideSectionContract,
  inspectorMarkGuideSectionReadContract,
  inspectorSetGuideApprovalContract,
  inspectorGuideDiffContract,
  inspectorGuideRevisionsContract,
  inspectorGetGuideContract,
  inspectorListGuideSharesContract,
  inspectorCreateGuideShareContract,
  inspectorRevokeGuideShareContract,
  inspectorRepositoryTreeContract,
  inspectorRepositoryStatusContract,
  inspectorRepositoryFileContract,
  inspectorRepositoryDiffContract,
  inspectorAnalyzeChangeGuideContract,
  inspectorSubmitChangeGuideContract,
  inspectorServicesContract,
  startWorkspaceServiceContract,
  stopWorkspaceServiceContract
} from '@gitspace/protocol/rpc-contract';
import { credentialProtocolBase64, type GitSpaceRpcContext } from '@gitspace/protocol';
import { encodeTranscriptEventChunks } from '@gitspace/protocol/transcript';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { InspectorConflictError, InspectorStateError } from './space-context.js';
import { InspectorCloudArtifacts, InspectorGenerationConflict, InspectorWorkspaceMissing, readInspectorContext, readInspectorTranscript } from './account-inspector-data.js';
import { readInspectorTranscriptContent, readInspectorTranscriptPage } from './account-inspector-data.js';
import { createGuideShare, guideShareView } from './guide-shares.js';
import { cloudRepositoryDiff, cloudRepositoryFile, cloudRepositoryStatus, cloudRepositoryTree, withCloudCheckout, withGuideCheckout, withPinnedCloudCheckout, type CloudCheckout } from './cloud-repository.js';
import type { RepositoryMode } from '@gitspace/protocol/inspector-contract';
import { canonicalDriveResourceUrl, createResourcePreview, parseResourceUri, type ResourcePreviewFrame } from '@gitspace/protocol/resource-uri';
import type { InspectorCloudContext } from './account-inspector-data.js';
import type { ProjectViewer } from './project-authority.js';

const LIVE_REPOSITORY_UNAVAILABLE = 'Live repository and services are unavailable. Open the workspace explicitly to use this operation.';

/** A repository file as it is now in the workspace, or as it was at `commit`. */
async function repositoryFileAt(env: Env, userId: string, source: InspectorCloudContext, path: string, commit: string | null) {
  if (!await accountObject(env.SPACE_AUTHORITY, `${userId}:${source.workspace.id}`).hasCloudRuntime()) throw new InspectorStateError(LIVE_REPOSITORY_UNAVAILABLE);
  if (commit === null) return withCloudCheckout(env, userId, source, 'current', null, checkout => cloudRepositoryFile(env, userId, checkout, 'current', path));
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit)) throw new InspectorStateError('A commit is named by its full hash');
  return withPinnedCloudCheckout(env, source, commit, commit, checkout => cloudRepositoryFile(env, userId, checkout, 'current', path));
}

async function readCloudResource(env: Env, userId: string, source: InspectorCloudContext, url: string) {
  const resource = parseResourceUri(url);
  if (!resource) throw new InspectorStateError('Unsupported or unsafe resource URI');
  if (resource.kind === 'repo') {
    const file = await repositoryFileAt(env, userId, source, resource.path, resource.commit);
    return createResourcePreview(url, file.encoding === 'base64' ? Uint8Array.from(atob(file.content), character => character.charCodeAt(0)) : new TextEncoder().encode(file.content));
  }
  if (resource.kind === 'artifact') throw new InspectorStateError('This tool output was retained only in its originating machine session, not in cloud artifacts.');
  if (resource.kind === 'browser-artifact') throw new InspectorStateError('Read browser artifacts through the authorized cloud browser control.');
  // Published local artifacts are workspace-scoped, not session-scoped. An old
  // session ID must neither prevent reading them nor grant access to another scope.
  const canonicalUrl = canonicalDriveResourceUrl(resource, source.workspace.kind === 'base' ? 'base' : 'workspace');
  const frames = await new InspectorCloudArtifacts(env, userId, source).read(`${canonicalUrl}${resource.suffix}`);
  return (function* (): Generator<ResourcePreviewFrame> {
    for (const frame of frames) yield frame.type === 'metadata' ? { ...frame, url } : frame;
  })();
}

/** Acceptances, gate waivers, rubric judgments and guide reviews name the principal the calling device acts as. A
 * workspace in a project the principal is not in reads as missing. */
export function inspectorCloudProcedures(env: Env, userId: string, viewer: ProjectViewer, currentDevice: () => Promise<VerifiedDevice>) {
  const { principalId } = viewer;
  const server = serverRpc.context<GitSpaceRpcContext>();
  const catalog = accountObject(env.FLEET_CATALOG, userId);
  const index = accountObject(env.USER_PROJECTS, userId);
  /** `readInspectorContext`, after checking the principal is in the workspace's project; an Owner is in every one. */
  const visibleContext = async (spaceId: string, projectId?: string, expectedGeneration?: number) => {
    if (viewer.accountRole === 'owner') return readInspectorContext(env, userId, spaceId, projectId, expectedGeneration);
    const located = projectId === undefined ? await index.locateWorkspace(spaceId, viewer) : projectId;
    if (located === null || (await index.projectAccess(viewer, located)).status !== 'member') throw new InspectorWorkspaceMissing(spaceId);
    return readInspectorContext(env, userId, spaceId, located, expectedGeneration);
  };
  const availability = server.implement(inspectorAvailabilityContract).handler(async ({ input, errors }) => {
    try {
      const placement = await accountObject(env.SPACE_AUTHORITY, `${userId}:${input.workspaceId ?? input.projectId}`).get();
      if (!placement || placement.projectId !== input.projectId || placement.state !== 'open' || !placement.machineId) return ok({ runtimeAvailable: false });
      if (viewer.accountRole !== 'owner' && (await index.projectAccess(viewer, input.projectId)).status !== 'member') return ok({ runtimeAvailable: false });
      const machine = await catalog.getMachine(placement.machineId);
      return ok({ runtimeAvailable: Boolean(machine?.state === 'online' && machine.desiredState === 'online' && machine.rpcEndpoint) });
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'read Inspector availability', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const view = server.implement(inspectorViewContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.workspaceId ?? input.projectId, input.projectId);
      const [overview, artifacts, machines, created] = await Promise.all([
        source.context.getOverview(source.identity),
        new InspectorCloudArtifacts(env, userId, source).list(),
        catalog.listMachines(),
        source.workspace.kind === 'worktree' ? source.authority.latestWorkspaceOperation(source.workspace.id, 'workspace.create') : null,
      ]);
      return ok({ identity: source.identity, project: source.project, workspace: source.workspace, workspaces: source.workspaces,
        placement: source.placement ? { state: source.placement.state, machineId: source.placement.machineId, generation: source.placement.generation, updatedAt: source.placement.updatedAt } : null,
        overview, artifacts, machines,
        creation: created ? {
          operationId: created.id, state: created.state, error: created.error, updatedAt: created.updatedAt,
          steps: created.steps.map((step) => ({ id: step.id, label: step.label, state: step.state, message: step.message })),
        } : null,
      });
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      return err(errors.OperationFailed({ operation: 'read cloud Inspector context', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const transcript = server.implement(inspectorTranscriptContract).stream(async function* ({ input, signal, errors }) {
    try {
      const source = await visibleContext(input.workspaceId ?? input.projectId, input.projectId);
      const events = await readInspectorTranscript(env, userId, source);
      for await (const event of events) {
        for (const chunk of encodeTranscriptEventChunks(event)) {
          if (signal.aborted) return;
          yield ok(chunk);
        }
      }
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) yield err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      else yield err(errors.OperationFailed({ operation: 'read saved Inspector transcript', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const transcriptPage = server.implement(inspectorTranscriptPageContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.workspaceId ?? input.projectId, input.projectId);
      const page = await readInspectorTranscriptPage(env, userId, source, input);
      return ok(page);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      return err(errors.OperationFailed({ operation: 'read saved Inspector transcript page', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const transcriptContent = server.implement(inspectorTranscriptContentContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.workspaceId ?? input.projectId, input.projectId);
      const content = await readInspectorTranscriptContent(env, userId, source, input);
      return ok(content);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      return err(errors.OperationFailed({ operation: 'read saved Inspector transcript content', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const overview = server.implement(inspectorOverviewContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok(await source.context.getOverview(source.identity));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      return err(errors.OperationFailed({ operation: 'read Inspector overview', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const journal = server.implement(inspectorJournalContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      // An entry a person's device wrote before entries named principals reads as that principal's (`getOverview` folds the same).
      const [entries, author] = await Promise.all([source.context.listJournal(source.identity), authorPrincipals(env)]);
      return ok(entries.map((entry) => ({ ...entry, createdBy: author(entry.createdBy) })));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      return err(errors.OperationFailed({ operation: 'read Inspector journal', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const threads = server.implement(inspectorReviewThreadsContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok(await source.context.listReviewThreads(source.identity));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      return err(errors.OperationFailed({ operation: 'read Inspector threads', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const putGoal = server.implement(inspectorPutGoalContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.input.spaceId, input.input.projectId, input.expectedGeneration);
      const value = await source.context.putGoal({ ...input.input, ...source.identity });
      await source.authority.appendEvent({ scope: 'workspace', entity: 'goal', entityId: value.id, revision: value.revision, operation: 'updated', payload: { spaceId: source.identity.spaceId } });
      return ok(value);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      if (error instanceof InspectorConflictError) return err(errors.InspectorConflict({ resource: error.resource, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Inspector putGoal', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const attachEvidence = server.implement(inspectorAttachRequirementEvidenceContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.input.spaceId, input.input.projectId, input.expectedGeneration);
      const value = await source.context.attachRequirementEvidence({ ...input.input, ...source.identity });
      await source.authority.appendEvent({ scope: 'workspace', entity: 'goal', entityId: value.id, revision: value.revision, operation: 'updated', payload: { spaceId: source.identity.spaceId } });
      return ok(value);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      if (error instanceof InspectorConflictError) return err(errors.InspectorConflict({ resource: error.resource, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Inspector attachEvidence', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const setAcceptance = server.implement(inspectorSetRequirementAcceptanceContract).handler(async ({ input, errors }) => {
    try {
      const caller = await currentDevice();
      if (!deviceHasCapability(caller, 'operator.decide')) return err(errors.InspectorState({ resource: 'goal', message: 'Only the person, or a client they let decide as them (operator.decide), accepts or reopens a requirement' }));
      const source = await visibleContext(input.input.spaceId, input.input.projectId, input.expectedGeneration);
      const { goal, entry } = await source.context.setRequirementAcceptance({ ...input.input, ...source.identity }, principalId);
      await source.authority.appendEvent({ scope: 'workspace', entity: 'goal', entityId: goal.id, revision: goal.revision, operation: 'updated', payload: { spaceId: source.identity.spaceId } });
      await source.authority.appendEvent({ scope: 'workspace', entity: 'journal', entityId: entry.id, revision: entry.sequence, operation: 'append', payload: { spaceId: source.identity.spaceId } });
      return ok(goal);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      if (error instanceof InspectorConflictError) return err(errors.InspectorConflict({ resource: error.resource, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Inspector setAcceptance', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const putWorkflow = server.implement(inspectorPutWorkflowContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.input.spaceId, input.input.projectId, input.expectedGeneration);
      const value = await source.context.putWorkflow({ ...input.input, ...source.identity });
      await source.authority.appendEvent({ scope: 'workspace', entity: 'workflow', entityId: value.id, revision: value.revision, operation: 'updated', payload: { spaceId: source.identity.spaceId } });
      return ok(value);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      if (error instanceof InspectorConflictError) return err(errors.InspectorConflict({ resource: error.resource, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Inspector putWorkflow', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const waiveGate = server.implement(inspectorWaiveWorkflowGateContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.input.spaceId, input.input.projectId, input.expectedGeneration);
      const caller = await currentDevice();
      const value = await source.context.waiveWorkflowGate({ ...input.input, ...source.identity, actorId: principalId, actorKind: caller.kind === 'browser' ? 'human' : 'client' });
      await source.authority.appendEvent({ scope: 'workspace', entity: 'workflow', entityId: value.id, revision: value.revision, operation: 'updated', payload: { spaceId: source.identity.spaceId } });
      return ok(value);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      if (error instanceof InspectorConflictError) return err(errors.InspectorConflict({ resource: error.resource, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Inspector waiveGate', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const putRubric = server.implement(inspectorPutRubricContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.input.spaceId, input.input.projectId, input.expectedGeneration);
      const value = await source.context.putRubric({ ...input.input, ...source.identity });
      await source.authority.appendEvent({ scope: 'workspace', entity: 'rubric', entityId: value.id, revision: value.revision, operation: 'updated', payload: { spaceId: source.identity.spaceId } });
      return ok(value);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      if (error instanceof InspectorConflictError) return err(errors.InspectorConflict({ resource: error.resource, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Inspector putRubric', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const appendJudgment = server.implement(inspectorAppendRubricJudgmentContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.input.spaceId, input.input.projectId, input.expectedGeneration);
      const caller = await currentDevice();
      const value = await source.context.appendRubricJudgment({ ...input.input, ...source.identity, judgment: { ...input.input.judgment, actorId: principalId, actorKind: caller.kind === 'browser' ? 'human' : 'client', createdAt: new Date().toISOString() } });
      await source.authority.appendEvent({ scope: 'workspace', entity: 'rubric', entityId: value.id, revision: value.revision, operation: 'append', payload: { spaceId: source.identity.spaceId } });
      return ok(value);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      if (error instanceof InspectorConflictError) return err(errors.InspectorConflict({ resource: error.resource, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Inspector appendJudgment', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  /** The workspace state a journal phase or guide records; null without a cloud copy. */
  const workspaceStatePin = (identity: { projectId: string; spaceId: string }) =>
    accountObject(env.SPACE_AUTHORITY, `${userId}:${identity.spaceId}`).runtimeWorkspaceStatePin({ projectId: identity.projectId, workspaceId: identity.spaceId });
  const startPhase = server.implement(inspectorStartJournalPhaseContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.input.spaceId, input.input.projectId, input.expectedGeneration);
      const value = await source.context.startJournalPhase({ ...input.input, ...source.identity }, (await workspaceStatePin(source.identity))?.pin ?? null);
      await source.authority.appendEvent({ scope: 'workspace', entity: 'journal', entityId: value.id, revision: value.sequence, operation: 'created', payload: { spaceId: source.identity.spaceId } });
      return ok(value);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      if (error instanceof InspectorConflictError) return err(errors.InspectorConflict({ resource: error.resource, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Inspector startPhase', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const endPhase = server.implement(inspectorEndJournalPhaseContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.input.spaceId, input.input.projectId, input.expectedGeneration);
      const value = await source.context.endJournalPhase({ ...input.input, ...source.identity }, (await workspaceStatePin(source.identity))?.pin ?? null);
      await source.authority.appendEvent({ scope: 'workspace', entity: 'journal', entityId: value.id, revision: value.sequence, operation: 'updated', payload: { spaceId: source.identity.spaceId } });
      return ok(value);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      if (error instanceof InspectorConflictError) return err(errors.InspectorConflict({ resource: error.resource, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Inspector endPhase', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const appendJournal = server.implement(inspectorAppendJournalEntryContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.input.spaceId, input.input.projectId, input.expectedGeneration);
      const value = await source.context.appendJournalEntry({ ...input.input, ...source.identity });
      await source.authority.appendEvent({ scope: 'workspace', entity: 'journal', entityId: value.id, revision: value.sequence, operation: 'append', payload: { spaceId: source.identity.spaceId } });
      return ok(value);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      if (error instanceof InspectorConflictError) return err(errors.InspectorConflict({ resource: error.resource, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Inspector appendJournal', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const putGuide = server.implement(inspectorPutChangeGuideContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.input.spaceId, input.input.projectId, input.expectedGeneration);
      // The guide's diffs are read from the workspace's cloud repository: its commits are there before it is stored.
      await accountObject(env.SPACE_AUTHORITY, `${userId}:${source.identity.spaceId}`).runtimeEnsureGuideCommits({ projectId: source.identity.projectId, workspaceId: source.identity.spaceId }, { baseCommit: input.input.guide.baseCommit, headCommit: input.input.guide.headCommit });
      const value = await source.context.putChangeGuide({ ...input.input, ...source.identity }, await workspaceStatePin(source.identity));
      await source.authority.appendEvent({ scope: 'workspace', entity: 'change-guide', entityId: source.identity.spaceId, revision: value.revision, operation: 'updated', payload: { spaceId: source.identity.spaceId } });
      return ok(value);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      if (error instanceof InspectorConflictError) return err(errors.InspectorConflict({ resource: error.resource, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Inspector putGuide', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const putGuideSection = server.implement(inspectorPutChangeGuideSectionContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.input.spaceId, input.input.projectId, input.expectedGeneration);
      const value = await source.context.putChangeGuideSection({ ...input.input, ...source.identity });
      await source.authority.appendEvent({ scope: 'workspace', entity: 'change-guide', entityId: source.identity.spaceId, revision: value.revision, operation: 'updated', payload: { spaceId: source.identity.spaceId } });
      return ok(value);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      if (error instanceof InspectorConflictError) return err(errors.InspectorConflict({ resource: error.resource, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Inspector putGuideSection', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const removeGuideSection = server.implement(inspectorRemoveChangeGuideSectionContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.input.spaceId, input.input.projectId, input.expectedGeneration);
      const value = await source.context.removeChangeGuideSection({ ...input.input, ...source.identity });
      await source.authority.appendEvent({ scope: 'workspace', entity: 'change-guide', entityId: source.identity.spaceId, revision: value.revision, operation: 'updated', payload: { spaceId: source.identity.spaceId } });
      return ok(value);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      if (error instanceof InspectorConflictError) return err(errors.InspectorConflict({ resource: error.resource, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Inspector removeGuideSection', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const moveGuideSection = server.implement(inspectorMoveChangeGuideSectionContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.input.spaceId, input.input.projectId, input.expectedGeneration);
      const value = await source.context.moveChangeGuideSection({ ...input.input, ...source.identity });
      await source.authority.appendEvent({ scope: 'workspace', entity: 'change-guide', entityId: source.identity.spaceId, revision: value.revision, operation: 'updated', payload: { spaceId: source.identity.spaceId } });
      return ok(value);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      if (error instanceof InspectorConflictError) return err(errors.InspectorConflict({ resource: error.resource, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Inspector moveGuideSection', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const markSectionRead = server.implement(inspectorMarkGuideSectionReadContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.input.spaceId, input.input.projectId, input.expectedGeneration);
      // Throws once the device's grant is revoked or expired.
      await currentDevice();
      const value = await source.context.markGuideSectionRead({ ...input.input, ...source.identity, reviewerId: principalId });
      await source.authority.appendEvent({ scope: 'workspace', entity: 'change-guide', entityId: source.identity.spaceId, revision: value.revision, operation: 'updated', payload: { spaceId: source.identity.spaceId } });
      return ok(value);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      if (error instanceof InspectorConflictError) return err(errors.InspectorConflict({ resource: error.resource, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Inspector markSectionRead', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const setApproval = server.implement(inspectorSetGuideApprovalContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.input.spaceId, input.input.projectId, input.expectedGeneration);
      const value = await source.context.setGuideApproval({ ...input.input, ...source.identity, reviewerId: principalId });
      await source.authority.appendEvent({ scope: 'workspace', entity: 'change-guide', entityId: source.identity.spaceId, revision: value.revision, operation: 'updated', payload: { spaceId: source.identity.spaceId } });
      return ok(value);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      if (error instanceof InspectorConflictError) return err(errors.InspectorConflict({ resource: error.resource, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Inspector setApproval', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const readArtifact = server.implement(inspectorReadArtifactContract).stream(async function* ({ input, errors, signal }) {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      for (const frame of await new InspectorCloudArtifacts(env, userId, source).read(input.url, input.hash)) {
        if (signal.aborted) return;
        yield ok(frame);
      }
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) { yield err(errors.WorkspaceNotFound({ workspaceId: error.spaceId })); return; }
      if (error instanceof InspectorGenerationConflict) { yield err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual })); return; }
      if (error instanceof InspectorStateError) { yield err(errors.InspectorState({ resource: 'inspector', message: error.message })); return; }
      yield err(errors.OperationFailed({ operation: 'Inspector readArtifact', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const readArtifactPage = server.implement(inspectorReadArtifactPageContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      const frames = await new InspectorCloudArtifacts(env, userId, source).read(input.url, input.hash);
      const { cursor, limit, ...identity } = input;
      return ok(await snapshotPage(frames, { identity, cursor, limit }));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      return err(errors.OperationFailed({ operation: 'Inspector readArtifactPage', message: error instanceof Error ? error.message : 'Unable to read artifact page' }));
    }
  });
  const artifactFile = server.implement(inspectorArtifactFileContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok(await new InspectorCloudArtifacts(env, userId, source).file(input.url, input.hash));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'inspector', message: error.message }));
      return err(errors.OperationFailed({ operation: 'Inspector artifact file', message: error instanceof Error ? error.message : 'Unable to open artifact file' }));
    }
  });
  const writeArtifact = server.implement(inspectorWriteArtifactContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok((await new InspectorCloudArtifacts(env, userId, source).write(input.url, { bytes: credentialProtocolBase64.decode(input.base64), mediaType: input.mediaType })).artifact);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.InspectorState({ resource: 'artifacts', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const importArtifact = server.implement(inspectorImportArtifactContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok(await new InspectorCloudArtifacts(env, userId, source).importUrl(input.url, input));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.InspectorState({ resource: 'artifacts', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  // Upload rejections are terminal for the client; only transport failures are retried at the same offset.
  const beginUpload = server.implement(inspectorBeginArtifactUploadContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok(await new InspectorCloudArtifacts(env, userId, source).beginUpload(input.fileName, input.size, input.sha256, input.mediaType, input.folder));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.InspectorState({ resource: 'upload', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const uploadChunk = server.implement(inspectorUploadArtifactChunkContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok(await new InspectorCloudArtifacts(env, userId, source).uploadChunk(input.uploadId, input.offset, input.sha256, input.data));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.InspectorState({ resource: 'upload', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const commitUpload = server.implement(inspectorCommitArtifactUploadContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok(await new InspectorCloudArtifacts(env, userId, source).commitUpload(input.uploadId));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.InspectorState({ resource: 'upload', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const abortUpload = server.implement(inspectorAbortArtifactUploadContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok(await new InspectorCloudArtifacts(env, userId, source).abortUpload(input.uploadId));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.InspectorState({ resource: 'upload', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const listArtifacts = server.implement(inspectorListArtifactsContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok(await new InspectorCloudArtifacts(env, userId, source).catalog());
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'list artifacts', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const copyArtifacts = server.implement(inspectorCopyArtifactsContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok(await new InspectorCloudArtifacts(env, userId, source).copyToProject(input.files, input.expectedProjectGeneration));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'copy artifacts to project', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const deleteArtifacts = server.implement(inspectorDeleteArtifactsContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok(await new InspectorCloudArtifacts(env, userId, source).delete(input.urls));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.InspectorState({ resource: 'artifacts', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const listShares = server.implement(inspectorListArtifactSharesContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok(await new InspectorCloudArtifacts(env, userId, source).listShares(input.url));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'list artifact shares', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const createShare = server.implement(inspectorCreateArtifactShareContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok(await new InspectorCloudArtifacts(env, userId, source).createShare(input.url, input.hash, input.expiresAt));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'share artifact', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const revokeShare = server.implement(inspectorRevokeArtifactShareContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok(await new InspectorCloudArtifacts(env, userId, source).revokeShare(input.id));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'revoke artifact share', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const guideDiff = server.implement(inspectorGuideDiffContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      const guide = await source.context.getChangeGuide(source.identity, input.revision);
      if (!guide) return err(errors.InspectorState({ resource: 'change-guide', message: input.revision === undefined ? 'This workspace has no Change Guide' : `Change Guide revision ${input.revision} does not exist` }));
      if (!guide.sections.some(section => section.exhibits.some(exhibit => exhibit.path === input.path))) {
        return err(errors.InspectorState({ resource: 'change-guide', message: `${input.path} is not an exhibit of this Change Guide` }));
      }
      if (input.sinceRevision !== undefined) {
        const since = await source.context.getChangeGuide(source.identity, input.sinceRevision);
        if (!since) return err(errors.InspectorState({ resource: 'change-guide', message: `Change Guide revision ${input.sinceRevision} does not exist` }));
        return ok(await withPinnedCloudCheckout(env, source, since.headCommit, guide.headCommit, checkout => cloudRepositoryDiff(env, userId, checkout, 'base', input.path)));
      }
      if (guide.baseCommit === null) return err(errors.InspectorState({ resource: 'change-guide', message: 'This Change Guide predates recorded base commits. Regenerate it to see its diffs.' }));
      const baseCommit = guide.baseCommit;
      return ok(await withGuideCheckout(env, source, baseCommit, guide.headCommit, checkout => cloudRepositoryDiff(env, userId, checkout, 'base', input.path)));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'Change Guide diff', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const guideRevisions = server.implement(inspectorGuideRevisionsContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok(await source.context.listGuideRevisions(source.identity));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'list Change Guide revisions', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const getGuide = server.implement(inspectorGetGuideContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      const guide = await source.context.getChangeGuide(source.identity, input.revision);
      if (!guide) return err(errors.InspectorState({ resource: 'change-guide', message: input.revision === undefined ? 'This workspace has no Change Guide' : `Change Guide revision ${input.revision} does not exist` }));
      return ok(guide);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'read Change Guide', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const listGuideShares = server.implement(inspectorListGuideSharesContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok((await source.authority.listGuideShares(source.workspace.id)).map(record => guideShareView(env, source.project.id, record)));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'list guide shares', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const createGuideShareHandler = server.implement(inspectorCreateGuideShareContract).handler(async ({ input, errors }) => {
    try {
      return ok(await createGuideShare(env, await visibleContext(input.spaceId, undefined, input.expectedGeneration), input.expiresAt));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'share Change Guide', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const revokeGuideShare = server.implement(inspectorRevokeGuideShareContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      return ok({ revoked: await source.authority.revokeGuideShare(input.id, source.workspace.id) });
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'revoke guide share', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  // Only a legacy machine-held space without a live holder reaches these handlers without cloud runtime state.
  /** Null for a legacy space without cloud runtime state; otherwise `read` runs against its checkout. */
  const withRepositoryCheckout = async <T>(input: { spaceId: string; expectedGeneration: number; mode: RepositoryMode; baseRef?: string | null }, read: (checkout: CloudCheckout) => Promise<T>) => {
    const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
    if (!await accountObject(env.SPACE_AUTHORITY, `${userId}:${source.workspace.id}`).hasCloudRuntime()) return null;
    return withCloudCheckout(env, userId, source, input.mode, input.baseRef ?? null, read);
  };
  const repositoryTree = server.implement(inspectorRepositoryTreeContract).stream(async function* ({ input, errors, signal }) {
    try {
      const entries = await withRepositoryCheckout(input, checkout => cloudRepositoryTree(checkout, input.mode, input.path));
      if (!entries) { yield err(errors.InspectorState({ resource: 'runtime', message: LIVE_REPOSITORY_UNAVAILABLE })); return; }
      // Sixteen entries per frame stay below the frame limit, as on a machine.
      if (entries.length === 0 && !signal.aborted) yield ok([]);
      for (let offset = 0; offset < entries.length && !signal.aborted; offset += 16) yield ok(entries.slice(offset, offset + 16));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) { yield err(errors.WorkspaceNotFound({ workspaceId: error.spaceId })); return; }
      if (error instanceof InspectorGenerationConflict) { yield err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual })); return; }
      yield err(errors.OperationFailed({ operation: 'read Inspector repository tree', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const repositoryTreePage = server.implement(inspectorRepositoryTreePageContract).handler(async ({ input, errors }) => {
    try {
      const entries = await withRepositoryCheckout(input, checkout => cloudRepositoryTree(checkout, input.mode, input.path));
      if (!entries) return err(errors.InspectorState({ resource: 'runtime', message: LIVE_REPOSITORY_UNAVAILABLE }));
      const frames = [];
      for (let offset = 0; offset < entries.length; offset += 16) frames.push(entries.slice(offset, offset + 16));
      const { cursor, limit, ...identity } = input;
      return ok(await snapshotPage(frames, { identity, cursor, limit }));
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'read Inspector repository tree page', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const readResource = server.implement(inspectorReadResourceContract).stream(async function* ({ input, errors, signal }) {
    try {
      if (signal.aborted) return;
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      const frames = await readCloudResource(env, userId, source, input.url);
      for (const frame of frames) {
        if (signal.aborted) return;
        if (signal.aborted) return;
        yield ok(frame);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof InspectorWorkspaceMissing) { yield err(errors.WorkspaceNotFound({ workspaceId: error.spaceId })); return; }
      if (error instanceof InspectorGenerationConflict) { yield err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual })); return; }
      if (error instanceof InspectorStateError) { yield err(errors.InspectorState({ resource: 'resource', message: error.message })); return; }
      yield err(errors.OperationFailed({ operation: 'read cloud resource', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const readResourcePage = server.implement(inspectorReadResourcePageContract).handler(async ({ input, errors }) => {
    try {
      const source = await visibleContext(input.spaceId, undefined, input.expectedGeneration);
      const frames = await readCloudResource(env, userId, source, input.url);
      const { cursor, limit, ...identity } = input;
      const page = await snapshotPage(frames, { identity, cursor, limit });
      return ok(page);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      if (error instanceof InspectorStateError) return err(errors.InspectorState({ resource: 'resource', message: error.message }));
      return err(errors.OperationFailed({ operation: 'read cloud resource page', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const repositoryStatus = server.implement(inspectorRepositoryStatusContract).handler(async ({ input, errors }) => {
    try {
      const entries = await withRepositoryCheckout(input, checkout => cloudRepositoryStatus(checkout, input.mode, input.path));
      if (!entries) return err(errors.InspectorState({ resource: 'runtime', message: LIVE_REPOSITORY_UNAVAILABLE }));
      return ok(entries);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'read Inspector repository status', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const repositoryFile = server.implement(inspectorRepositoryFileContract).handler(async ({ input, errors }) => {
    try {
      if (input.commit !== undefined) return ok(await repositoryFileAt(env, userId, await visibleContext(input.spaceId, undefined, input.expectedGeneration), input.path, input.commit));
      const file = await withRepositoryCheckout(input, checkout => cloudRepositoryFile(env, userId, checkout, input.mode, input.path));
      if (!file) return err(errors.InspectorState({ resource: 'runtime', message: LIVE_REPOSITORY_UNAVAILABLE }));
      return ok(file);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'read Inspector repository file', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const repositoryDiff = server.implement(inspectorRepositoryDiffContract).handler(async ({ input, errors }) => {
    try {
      const diff = await withRepositoryCheckout(input, checkout => cloudRepositoryDiff(env, userId, checkout, input.mode, input.path));
      if (!diff) return err(errors.InspectorState({ resource: 'runtime', message: LIVE_REPOSITORY_UNAVAILABLE }));
      return ok(diff);
    } catch (error) {
      if (error instanceof InspectorWorkspaceMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.spaceId }));
      if (error instanceof InspectorGenerationConflict) return err(errors.SpaceGenerationConflict({ spaceId: error.spaceId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'read Inspector repository diff', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const analyzeGuide = server.implement(inspectorAnalyzeChangeGuideContract).handler(({ errors }) => err(errors.InspectorState({ resource: 'runtime', message: 'Live repository and services are unavailable. Open the workspace explicitly to use this operation.' })));
  const submitGuide = server.implement(inspectorSubmitChangeGuideContract).handler(({ errors }) => err(errors.InspectorState({ resource: 'runtime', message: 'Live repository and services are unavailable. Open the workspace explicitly to use this operation.' })));
  const listServices = server.implement(inspectorServicesContract).handler(({ errors }) => err(errors.InspectorState({ resource: 'runtime', message: 'Live repository and services are unavailable. Open the workspace explicitly to use this operation.' })));
  const startService = server.implement(startWorkspaceServiceContract).handler(({ errors }) => err(errors.InspectorState({ resource: 'runtime', message: 'Live repository and services are unavailable. Open the workspace explicitly to use this operation.' })));
  const stopService = server.implement(stopWorkspaceServiceContract).handler(({ errors }) => err(errors.InspectorState({ resource: 'runtime', message: 'Live repository and services are unavailable. Open the workspace explicitly to use this operation.' })));
  return {
    view, transcript, transcriptPage, transcriptContent, availability, overview,
    goal: { put: putGoal, attachEvidence },
    requirement: { setAcceptance },
    workflow: { put: putWorkflow, waiveGate },
    rubric: { put: putRubric, appendJudgment },
    journal: { list: journal, startPhase, endPhase, append: appendJournal },
    guide: {
      put: putGuide, putSection: putGuideSection, removeSection: removeGuideSection, moveSection: moveGuideSection, analyze: analyzeGuide, submit: submitGuide, markSectionRead, setApproval, diff: guideDiff, revisions: guideRevisions, get: getGuide,
      shares: { list: listGuideShares, create: createGuideShareHandler, revoke: revokeGuideShare },
    },
    review: { list: threads },
    artifacts: {
      read: readArtifact, readPage: readArtifactPage, file: artifactFile, write: writeArtifact, import: importArtifact, list: listArtifacts, copyToProject: copyArtifacts, delete: deleteArtifacts, shares: { list: listShares, create: createShare, revoke: revokeShare },
      uploadBegin: beginUpload, uploadChunk, uploadCommit: commitUpload, uploadAbort: abortUpload,
    },
    resources: { read: readResource, readPage: readResourcePage },
    repository: { tree: repositoryTree, treePage: repositoryTreePage, status: repositoryStatus, file: repositoryFile, diff: repositoryDiff },
    services: { list: listServices, start: startService, stop: stopService },
  };
}
