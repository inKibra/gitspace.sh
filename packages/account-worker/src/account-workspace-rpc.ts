import type { CloudProjectSummary, CloudWorkspaceDefinition, GitSpaceRpcContext } from '@gitspace/protocol';
import {
  archiveProjectContract, restoreProjectContract, setProjectBaseBranchContract, setProjectRepositoryContract, projectRepositoryChangeContract, withdrawRepositoryChangeContract, projectUncommittedFilesContract, updateProjectBaseContract, resetProjectBaseContract, deleteProjectContract,
  createWorkspaceContract, retryCreateWorkspaceContract, archiveWorkspaceContract, restoreWorkspaceContract, deleteWorkspaceContract,
  projectOperationContract, retryProjectOperationContract, dismissProjectOperationContract,
} from '@gitspace/protocol/rpc-contract';
import { whyAccount } from '@gitspace/protocol/teams';
import { UNCOMMITTED_LFS_MAX_BYTES } from '@gitspace/protocol-workspace';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { projectOperationView as operationView, readCloudSpaceView } from './cloud-project.js';
import {
  archiveCloudProject, archiveCloudWorkspace, CloudLifecycleTargetMissing, createCloudWorkspace, deleteCloudProject, deleteCloudWorkspace, dismissCloudOperation,
  readCloudOperation, restoreCloudProject, restoreCloudWorkspace, retryCloudOperation, retryCloudWorkspaceCreation, setCloudProjectBaseBranch, setCloudProjectRepository,
  resetCloudProjectBase, updateCloudProjectBase,
} from './cloud-workspace-lifecycle.js';
import { accountObject } from './account-objects.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Project and workspace lifecycle answered from cloud state; no machine is consulted or required. Long changes are
 * queued and run in the background: each call returns its operation, which `project.operation` follows. A project the
 * principal is not in, and its workspaces, read as absent; an Owner is in every project. */
export function workspaceLifecycleCloudProcedures(env: Env, userId: string, viewer: ProjectViewer) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const index = accountObject(env.USER_PROJECTS, userId);
  const inProject = async (projectId: string) => {
    if (viewer.accountRole !== 'owner' && (await index.projectAccess(viewer, projectId)).status !== 'member') throw new CloudLifecycleTargetMissing('project', projectId);
  };
  const inWorkspace = async (workspaceId: string) => {
    if (viewer.accountRole !== 'owner' && await index.locateWorkspace(workspaceId, viewer) === null) throw new CloudLifecycleTargetMissing('workspace', workspaceId);
  };
  const projectView = (project: CloudProjectSummary) => ({ ...project, updatedAt: new Date(project.updatedAt), archivedAt: project.archivedAt ? new Date(project.archivedAt) : null });
  const workspaceView = async (definition: CloudWorkspaceDefinition) => {
    const workspace = (await readCloudSpaceView(env, userId, definition.projectId)).workspaces.find(candidate => candidate.id === definition.id);
    if (!workspace) throw new Error(`Workspace ${definition.id} is missing from its project view`);
    return workspace;
  };

  const create = server.implement(createWorkspaceContract).handler(async ({ input, errors }) => {
    try {
      await inProject(input.projectId);
      const created = await createCloudWorkspace(env, userId, input, viewer.principalId);
      return ok({ workspace: await workspaceView(created.workspace), operation: operationView(created.operation) });
    } catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.ProjectNotFound({ projectId: error.id }));
      return err(errors.OperationFailed({ operation: 'create workspace', message: message(error) }));
    }
  });
  const retryCreate = server.implement(retryCreateWorkspaceContract).handler(async ({ input, errors }) => {
    try {
      await inWorkspace(input.workspaceId);
      const created = await retryCloudWorkspaceCreation(env, userId, input.workspaceId);
      return ok({ workspace: await workspaceView(created.workspace), operation: operationView(created.operation) });
    } catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.WorkspaceNotFound({ workspaceId: error.id }));
      return err(errors.OperationFailed({ operation: 'retry workspace creation', message: message(error) }));
    }
  });
  const archiveWorkspace = server.implement(archiveWorkspaceContract).handler(async ({ input, errors }) => {
    try { await inWorkspace(input.spaceId); return ok(operationView(await archiveCloudWorkspace(env, userId, input))); }
    catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.WorkspaceNotFound({ workspaceId: input.spaceId }));
      return err(errors.OperationFailed({ operation: 'archive workspace', message: message(error) }));
    }
  });
  const restoreWorkspace = server.implement(restoreWorkspaceContract).handler(async ({ input, errors }) => {
    try { await inWorkspace(input.spaceId); return ok(operationView(await restoreCloudWorkspace(env, userId, input))); }
    catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.WorkspaceNotFound({ workspaceId: input.spaceId }));
      return err(errors.OperationFailed({ operation: 'restore workspace', message: message(error) }));
    }
  });
  const deleteWorkspace = server.implement(deleteWorkspaceContract).handler(async ({ input, errors }) => {
    try { await inWorkspace(input.workspaceId); return ok(operationView(await deleteCloudWorkspace(env, userId, input.workspaceId))); }
    catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      return err(errors.OperationFailed({ operation: 'delete workspace', message: message(error) }));
    }
  });
  const archiveProject = server.implement(archiveProjectContract).handler(async ({ input, errors }) => {
    try { await inProject(input.projectId); return ok(operationView(await archiveCloudProject(env, userId, input.projectId, input.expectedRevision))); }
    catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.ProjectNotFound({ projectId: input.projectId }));
      return err(errors.OperationFailed({ operation: 'archive project', message: message(error) }));
    }
  });
  const restoreProject = server.implement(restoreProjectContract).handler(async ({ input, errors }) => {
    try { await inProject(input.projectId); return ok(operationView(await restoreCloudProject(env, userId, viewer, input.projectId, input.expectedRevision))); }
    catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.ProjectNotFound({ projectId: input.projectId }));
      return err(errors.OperationFailed({ operation: 'restore project', message: message(error) }));
    }
  });
  const setBaseBranch = server.implement(setProjectBaseBranchContract).handler(async ({ input, errors }) => {
    try { await inProject(input.projectId); return ok(operationView(await setCloudProjectBaseBranch(env, userId, input.projectId, input.expectedRevision, input.baseBranch))); }
    catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.ProjectNotFound({ projectId: input.projectId }));
      return err(errors.OperationFailed({ operation: 'set project base branch', message: message(error) }));
    }
  });
  const setRepository = server.implement(setProjectRepositoryContract).handler(async ({ input, errors }) => {
    try { await inProject(input.projectId); return ok(projectView(await setCloudProjectRepository(env, userId, viewer, input))); }
    catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.ProjectNotFound({ projectId: input.projectId }));
      return err(errors.OperationFailed({ operation: 'set project repository', message: message(error) }));
    }
  });
  const repositoryChange = server.implement(projectRepositoryChangeContract).handler(async ({ input, errors }) => {
    try { await inProject(input.projectId); return ok({ ...await acrossRelease(() => accountObject(env.GITHUB_APP, userId).repositoryChangeOf(input.projectId)), decides: whyAccount(viewer.accountRole, 'account.team') === null }); }
    catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.ProjectNotFound({ projectId: input.projectId }));
      return err(errors.OperationFailed({ operation: 'read what waits for the project’s repository', message: message(error) }));
    }
  });
  const withdrawRepositoryChange = server.implement(withdrawRepositoryChangeContract).handler(async ({ input, errors }) => {
    try { await inProject(input.projectId); await acrossRelease(async () => { await accountObject(env.GITHUB_APP, userId).endRepositoryChange(input.projectId, input.changeId); }); return ok({}); }
    catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.ProjectNotFound({ projectId: input.projectId }));
      return err(errors.OperationFailed({ operation: 'withdraw the project’s other repository', message: message(error) }));
    }
  });
  const uncommittedFiles = server.implement(projectUncommittedFilesContract).handler(async ({ input, errors }) => {
    try {
      await inProject(input.projectId);
      return ok({ bytes: await acrossRelease(() => accountObject(env.PROJECT_AUTHORITY, `${userId}:${input.projectId}`).uncommittedLfsBytes()), maxBytes: UNCOMMITTED_LFS_MAX_BYTES });
    } catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.ProjectNotFound({ projectId: input.projectId }));
      return err(errors.OperationFailed({ operation: 'read the project’s uncommitted large files', message: message(error) }));
    }
  });
  const updateBase = server.implement(updateProjectBaseContract).handler(async ({ input, errors }) => {
    try { await inProject(input.projectId); return ok(operationView(await updateCloudProjectBase(env, userId, input.projectId, input.copied))); }
    catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.ProjectNotFound({ projectId: input.projectId }));
      return err(errors.OperationFailed({ operation: 'update project base', message: message(error) }));
    }
  });
  const resetBase = server.implement(resetProjectBaseContract).handler(async ({ input, errors }) => {
    try {
      await inProject(input.projectId);
      const reset = await resetCloudProjectBase(env, userId, input.projectId, input.to, input.expected);
      return ok({ operation: reset.operation && operationView(reset.operation), machine: reset.machine });
    } catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.ProjectNotFound({ projectId: input.projectId }));
      return err(errors.OperationFailed({ operation: input.to === 'origin' ? 'reset the project base to origin' : 'restore the previous project base', message: message(error) }));
    }
  });
  const deleteProject = server.implement(deleteProjectContract).handler(async ({ input, errors }) => {
    try { await inProject(input.projectId); return ok(operationView(await deleteCloudProject(env, userId, input.projectId, input.expectedRevision))); }
    catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.ProjectNotFound({ projectId: input.projectId }));
      return err(errors.OperationFailed({ operation: 'delete project', message: message(error) }));
    }
  });
  const operation = server.implement(projectOperationContract).handler(async ({ input, errors }) => {
    try { await inProject(input.projectId); return ok(operationView(await readCloudOperation(env, userId, input.projectId, input.operationId))); }
    catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.ProjectNotFound({ projectId: input.projectId }));
      return err(errors.OperationFailed({ operation: 'read project operation', message: message(error) }));
    }
  });
  const retryOperation = server.implement(retryProjectOperationContract).handler(async ({ input, errors }) => {
    try { await inProject(input.projectId); return ok(operationView(await retryCloudOperation(env, userId, viewer, input.projectId, input.operationId))); }
    catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.ProjectNotFound({ projectId: input.projectId }));
      return err(errors.OperationFailed({ operation: 'retry project operation', message: message(error) }));
    }
  });
  const dismissOperation = server.implement(dismissProjectOperationContract).handler(async ({ input, errors }) => {
    try {
      await inProject(input.projectId);
      await dismissCloudOperation(env, userId, input.projectId, input.operationId);
      return ok({});
    } catch (error) {
      if (error instanceof CloudLifecycleTargetMissing) return err(errors.ProjectNotFound({ projectId: input.projectId }));
      return err(errors.OperationFailed({ operation: 'dismiss project operation', message: message(error) }));
    }
  });
  return {
    project: {
      archive: archiveProject, restore: restoreProject, setBaseBranch, setRepository, repositoryChange, withdrawRepositoryChange, uncommittedFiles, updateBase, resetBase, delete: deleteProject,
      operation, operations: { retry: retryOperation, dismiss: dismissOperation },
    },
    workspace: { create, retryCreate, archive: archiveWorkspace, restore: restoreWorkspace, delete: deleteWorkspace },
  };
}
