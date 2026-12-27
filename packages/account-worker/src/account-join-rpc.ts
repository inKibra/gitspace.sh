// Joining with GitHub (`github-joining.ts`), as Settings › People & roles asks: which organizations' members may join and
// what they would get, the news of who came and went by GitHub, and giving one project role back to GitHub.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { CloudProjectSummary, GitSpaceRpcContext } from '@gitspace/protocol';
import { normalizeRemoteRepositoryUrl } from '@gitspace/protocol/project-authority';
import { admitJoinRequestContract, clearTeamNewsContract, confirmRepositoryContract, decideRepositoryChangeContract, followGitHubRoleContract, getTeamJoinContract, keepTeamJoinContract, letBackContract, listJoinRequestsContract, listTeamNewsContract, previewRepositoryChangeContract, previewTeamJoinContract, setTeamJoinContract, settleKeptOutContract, teamRepositoriesContract, type PersonView } from '@gitspace/protocol/rpc-contract';
import { accountObject } from './account-objects.js';
import type { TeamActor } from './application.js';
import { moveProjectRepository } from './cloud-workspace-lifecycle.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** `principal`: someone still on the team; `manageable`: throws unless the caller may change `target`'s place in a project
 * (`teamCloudProcedures`). */
export function joinCloudProcedures(env: Env, userId: string, viewer: ProjectViewer, actor: TeamActor, rules: {
  principal(principalId: string): Promise<PersonView>; manageable(projectId: string, target: PersonView): Promise<string>;
}) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const vault = accountObject(env.CREDENTIALS, userId);
  const index = accountObject(env.USER_PROJECTS, userId);
  const github = accountObject(env.GITHUB_APP, userId);

  const get = server.implement(getTeamJoinContract).handler(async ({ errors }) => {
    try { return ok(await acrossRelease(() => github.joinState())); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read who can join', message: message(error) })); }
  });
  const preview = server.implement(previewTeamJoinContract).handler(async ({ input, errors }) => {
    try {
      const shown = await acrossRelease(() => github.previewJoin(input));
      // An Admin sees who gets the projects they are in; of the others, their names and how many.
      if (viewer.accountRole === 'owner') return ok(shown);
      const seen = new Set((await index.visibleProjects(viewer)).map((project) => project.id));
      return ok({
        ...shown, projects: shown.projects.filter((project) => seen.has(project.projectId)),
        elsewhere: shown.projects.filter((project) => !seen.has(project.projectId)).map((project) => ({ project: project.project, people: project.people.length })),
      });
    } catch (error) { return err(errors.OperationFailed({ operation: 'read who could join', message: message(error) })); }
  });
  const set = server.implement(setTeamJoinContract).handler(async ({ input, errors }) => {
    try { return ok(await acrossRelease(() => github.setJoin({ ...input, signed: input.signed ?? null, shown: input.shown ?? [] }, actor))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'change who can join', message: message(error) })); }
  });
  const waiting = server.implement(listJoinRequestsContract).handler(async ({ errors }) => {
    try { return ok(await acrossRelease(() => vault.githubJoinRequests())); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read who waits to join', message: message(error) })); }
  });
  const admit = server.implement(admitJoinRequestContract).handler(async ({ input, errors }) => {
    try { return ok({ requestId: input.requestId, status: await acrossRelease(() => github.letIn({ requestId: input.requestId, signed: input.admission }, actor)) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'let somebody in who joins', message: message(error) })); }
  });
  const letBack = server.implement(letBackContract).handler(async ({ input, errors }) => {
    try { return ok(await acrossRelease(() => github.letBack(input, actor))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'let somebody join again', message: message(error) })); }
  });
  const settle = server.implement(settleKeptOutContract).handler(async ({ input, errors }) => {
    try { return ok(await acrossRelease(() => github.settleKeptOut(input, actor))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'say who somebody is on GitHub', message: message(error) })); }
  });
  const keepPeople = server.implement(keepTeamJoinContract).handler(async ({ input, errors }) => {
    try { return ok(await acrossRelease(() => github.keepJoiners(input.organizationId, actor.principalId))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'keep the people who joined', message: message(error) })); }
  });
  const listRepositories = server.implement(teamRepositoriesContract).handler(async ({ errors }) => {
    try {
      const [changed, waiting] = await Promise.all([acrossRelease(() => github.changedRepositories()), acrossRelease(() => github.waitingRepositoryChanges())]);
      return ok({ changed, waiting });
    }
    catch (error) { return err(errors.OperationFailed({ operation: 'read what waits about repositories', message: message(error) })); }
  });
  const confirmRepository = server.implement(confirmRepositoryContract).handler(async ({ input, errors }) => {
    try { await acrossRelease(() => github.confirmRepository(input, actor.principalId)); return ok({}); }
    catch (error) { return err(errors.OperationFailed({ operation: 'confirm the repository', message: message(error) })); }
  });
  const projectNow = async (projectId: string): Promise<CloudProjectSummary> => {
    const project = await acrossRelease(() => accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`).getProject());
    if (!project || project.lifecycle === 'deleting') throw new Error('This project is gone');
    return project;
  };
  const previewChange = server.implement(previewRepositoryChangeContract).handler(async ({ input, errors }) => {
    try {
      const repositoryUrl = normalizeRemoteRepositoryUrl(input.repositoryUrl);
      // Of a project an Admin is not in, they read only who could join by the change they are asked about.
      if (viewer.accountRole !== 'owner' && (await index.projectAccess(viewer, input.projectId)).status !== 'member'
        && !(await acrossRelease(() => github.waitingRepositoryChanges())).some((change) => change.projectId === input.projectId && change.repositoryUrl === repositoryUrl)) throw new Error('You are not in this project');
      const project = await projectNow(input.projectId);
      return ok(await acrossRelease(() => github.previewRepositoryChange(project, repositoryUrl)));
    } catch (error) { return err(errors.OperationFailed({ operation: 'read who could join', message: message(error) })); }
  });
  const decideChange = server.implement(decideRepositoryChangeContract).handler(async ({ input: { projectId, ...decision }, errors }) => {
    try {
      const project = await projectNow(projectId);
      const accepted = await acrossRelease(() => github.decideRepositoryChange(project, decision, actor.principalId));
      if (accepted !== null) await moveProjectRepository(env, userId, project, accepted.repositoryUrl, accepted.number, actor.principalId);
      return ok({});
    } catch (error) { return err(errors.OperationFailed({ operation: 'decide the project’s other repository', message: message(error) })); }
  });
  const followGitHub = server.implement(followGitHubRoleContract).handler(async ({ input, errors }) => {
    try {
      await rules.manageable(input.projectId, await rules.principal(input.principalId));
      const roleId = await acrossRelease(() => github.followGitHubAgain({ principalId: input.principalId, projectId: input.projectId, actor: actor.principalId }));
      const role = roleId === null ? null : (await index.projectRoles()).find((entry) => entry.roleId === roleId)?.name ?? roleId;
      return ok({ projectId: input.projectId, principalId: input.principalId, roleId, role });
    } catch (error) { return err(errors.OperationFailed({ operation: 'use GitHub’s role', message: message(error) })); }
  });
  const news = server.implement(listTeamNewsContract).handler(async ({ errors }) => {
    try {
      const [rows, projects, roles] = await Promise.all([acrossRelease(() => vault.teamNews(actor.principalId)), index.visibleProjects(viewer), index.projectRoles()]);
      const names = new Map(projects.map((project) => [project.id, project.name]));
      return ok(rows.map((row) => ({ ...row, projects: row.projects.flatMap((entry) => {
        const project = names.get(entry.projectId);
        return project === undefined ? [] : [{ projectId: entry.projectId, project, role: roles.find((role) => role.roleId === entry.roleId)?.name ?? entry.roleId }];
      }) })));
    } catch (error) { return err(errors.OperationFailed({ operation: 'read who joined', message: message(error) })); }
  });
  const clearNews = server.implement(clearTeamNewsContract).handler(async ({ input, errors }) => {
    try { return ok({ cleared: await acrossRelease(() => vault.clearTeamNews(actor.principalId, input.ids)) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'clear the news', message: message(error) })); }
  });
  return { join: { get, preview, set, keepPeople, waiting, admit, letBack, settle }, repositories: { list: listRepositories, confirm: confirmRepository, preview: previewChange, decide: decideChange }, followGitHub, news, clearNews };
}
