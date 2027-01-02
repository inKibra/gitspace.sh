// A project's test people (`projects.testPeople`): everybody in the project sees them, whoever changes its settings changes
// them (`procedurePolicyFor`).
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { changeTestPeopleContract, getTestPeopleContract } from '@gitspace/protocol/rpc-contract';
import type { TestPeople } from '@gitspace/protocol/test-people';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { accountObject } from './account-objects.js';
import { peopleIn } from './pretend-sign-ins.js';
import type { ProjectViewer } from './project-authority.js';
import type { StoredTestPeople } from './project-test-people.js';
import { acrossRelease } from './release-worker.js';
import { projectRefusal } from './runtime-access.js';
import { whoMay } from './whom-to-ask.js';

export function testPeopleProcedures(env: Env, userId: string, viewer: ProjectViewer) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const index = accountObject(env.USER_PROJECTS, userId);
  const authority = (projectId: string) => accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);

  async function view(projectId: string, workspaceId: string | null, { people, providers }: StoredTestPeople): Promise<TestPeople> {
    if (workspaceId !== null && await acrossRelease(() => index.locateWorkspace(workspaceId, viewer)) !== projectId) throw new Error('That workspace is not one of this project');
    const [access, team, addressed] = await Promise.all([index.projectAccess(viewer, projectId), accountObject(env.CREDENTIALS, userId).teamPeople(), workspaceId === null ? [] : peopleIn(env, projectId, workspaceId, people)]);
    return {
      people: people.map((person) => ({ ...person, email: addressed.find(({ id }) => id === person.id)?.email ?? null })), providers,
      mayChange: projectRefusal(access, 'project.settings') === null, leads: await whoMay(env, userId, team, { projectId, may: { project: 'project.settings' }, except: null }),
    };
  }
  return {
    get: server.implement(getTestPeopleContract).handler(async ({ input: { projectId, workspaceId }, errors }) => {
      try { return ok(await view(projectId, workspaceId, await acrossRelease(() => authority(projectId).testPeople()))); }
      catch (error) { return err(errors.OperationFailed({ operation: 'read the test people', message: error instanceof Error ? error.message : String(error) })); }
    }),
    change: server.implement(changeTestPeopleContract).handler(async ({ input: { projectId, change }, errors }) => {
      try { return ok(await view(projectId, null, await acrossRelease(() => authority(projectId).changeTestPeople(change, viewer.principalId)))); }
      catch (error) { return err(errors.OperationFailed({ operation: 'change the test people', message: error instanceof Error ? error.message : String(error) })); }
    }),
  };
}
