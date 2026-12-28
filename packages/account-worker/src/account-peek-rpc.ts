// `workspace.peek`: what a workspace's card has no room for, for the panel beside it. Each part is read on its own from
// what the cloud stores, and only its pull request's files from GitHub: no machine is asked and no runtime opened.
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { workspacePeekContract, type WorkspacePeek } from '@gitspace/protocol/rpc-contract';
import { isAttachmentOnline, isAttachmentReady } from '@gitspace/runtime-workspace-do';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { accountObject } from './account-objects.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';
import { spaceContext } from './space-context-move.js';
import { projectPullRequests } from './workspace-board.js';

const FILES = 5;
/** How long the panel waits for GitHub. */
const FILES_MS = 3_000;

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function peekProcedure(env: Env, userId: string, viewer: ProjectViewer) {
  return serverRpc.context<GitSpaceRpcContext>().implement(workspacePeekContract).handler(async ({ input: { projectId, workspaceId, files: wanted = true }, errors }) => {
    try {
      if (await accountObject(env.USER_PROJECTS, userId).locateWorkspace(workspaceId, viewer) !== projectId) return err(errors.WorkspaceNotFound({ workspaceId }));
      const part = <T>(name: string, read: Promise<T>, none: T): Promise<T> => read.catch((error: unknown) => {
        console.warn(JSON.stringify({ event: 'workspace_peek_part_failed', projectId, workspaceId, part: name, error: message(error) }));
        return none;
      });
      const space = () => accountObject(env.SPACE_AUTHORITY, `${userId}:${workspaceId}`);
      const [said, requirements, files, computer] = await Promise.all([
        part<Pick<WorkspacePeek, 'message' | 'question'>>('conversation', acrossRelease(async () => space().runtimePeek({ projectId, workspaceId })), { message: null, question: null }),
        part('goal', goalRequirements(env, userId, projectId, workspaceId), []),
        wanted ? part('files', within(FILES_MS, pullRequestFiles(env, userId, projectId, workspaceId)), []) : [],
        part('computer', space().runtimeAttachmentRecords({ projectId, workspaceId }).then(async (attachments) => {
          // Commands go to a ready machine; one that is still setting up is next.
          const machineId = (attachments.find(isAttachmentReady) ?? attachments.find(isAttachmentOnline))?.machineId;
          return machineId === undefined ? null : acrossRelease(async () => accountObject(env.FLEET_CATALOG, userId).machineLabel(machineId));
        }), null),
      ]);
      return ok({ message: said.message, question: said.question, requirements, files, computer });
    } catch (error) { return err(errors.OperationFailed({ operation: 'peek at the workspace', message: message(error) })); }
  });
}

async function goalRequirements(env: Env, userId: string, projectId: string, spaceId: string): Promise<WorkspacePeek['requirements']> {
  const goal = await spaceContext(env, userId, projectId, spaceId).getGoal({ projectId, spaceId });
  return (goal?.requirements ?? []).map(({ title, status }) => ({ title, state: status === 'missing' ? 'open' : status }));
}

/** The files its first pull request that isn't done changes most; none without one. */
async function pullRequestFiles(env: Env, userId: string, projectId: string, workspaceId: string): Promise<WorkspacePeek['files']> {
  const pull = (await projectPullRequests(env, projectId)).get(workspaceId)?.find(({ state }) => state !== 'merged' && state !== 'closed');
  if (!pull) return [];
  // The board names a pull request's repository only when the project has several.
  const repository = pull.repository ?? (await accountObject(env.PROJECT_AUTOMATIONS, `${userId}:${projectId}`).workspacePullRequests(projectId, workspaceId)).find(({ number }) => number === pull.number)?.repository;
  if (repository === undefined) return [];
  return acrossRelease(async () => accountObject(env.GITHUB_APP, userId).mostChangedFiles(repository, pull.number, projectId, FILES));
}

/** What `work` answers, or a failure once `ms` have passed. */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => { late.reject(new Error(`No answer within ${ms} ms`)); }, ms);
  try { return await Promise.race([work, late.promise]); } finally { clearTimeout(timer); }
}
