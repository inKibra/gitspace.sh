// The account's side of project homes (`project-home.ts` in `protocol`). A machine asks which approved script fills a
// project's home, asks to run it when a run is due, and reports what it made. The run is GitSpace's own: no person holds
// it, it uses only the secrets its approval lists, as the person who approved it, and it reads the project's base branch.
import { projectRepositories } from '@gitspace/protocol';
import type { ApprovedScriptView } from '@gitspace/protocol/approved-scripts';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import { PROJECT_HOME_SCRIPT, ProjectHomeFinishInputSchema, ProjectHomeStartInputSchema, type ProjectHomeResult, type ProjectHomeScript, type ProjectHomeStart, type ProjectHomeStartInput } from '@gitspace/protocol/project-home';
import { workspaceLayoutOf } from '@gitspace/protocol/workspace-repositories';
import { ArtifactsCodeStore, projectCode } from '@gitspace/runtime-workspace-do';
import { accountObject } from './account-objects.js';
import type { AdmittedMachine } from './machine-access.js';
import { notifyMachines } from './machine-notices.js';
import { acrossRelease } from './release-worker.js';
import { deliverScriptRunSecrets } from './secret-delivery.js';
import { appendAuditBestEffort } from './turn-starters.js';

/** What a machine asks of a project's home (`project.home.*`). A machine that holds no workspace of the project is
 * refused, since a run hands it the project's code and secrets; it still reports a run it was given while it held one. */
export async function projectHomeControl(env: Env, userId: string, machine: AdmittedMachine, operation: 'project.home.get' | 'project.home.start' | 'project.home.finish', payload: Readonly<Record<string, unknown>>): Promise<ProjectHomeScript | ProjectHomeStart | null> {
  const projectId = String(payload.projectId ?? '');
  if (operation !== 'project.home.finish' && !await acrossRelease(() => accountObject(env.FLEET_CATALOG, userId).machineInProject(machine.id, projectId))) throw new Error(`${machine.label} holds no workspace of this project`);
  switch (operation) {
    case 'project.home.get': {
      const home = await acrossRelease(() => accountObject(env.PROJECT_SECRETS, userId).projectHomeScript(projectId));
      return home && { scriptId: home.script.id, n: home.version.n, contentHash: home.version.contentHash, versionHash: home.version.versionHash };
    }
    case 'project.home.start': return start(env, userId, machine, ProjectHomeStartInputSchema.parse(payload));
    case 'project.home.finish': {
      const input = ProjectHomeFinishInputSchema.parse(payload);
      await finish(env, userId, machine, input.projectId, input.runId, input.exitCode, input.result);
      return null;
    }
  }
}

async function start(env: Env, userId: string, machine: AdmittedMachine, { projectId, last }: ProjectHomeStartInput): Promise<ProjectHomeStart> {
  const library = accountObject(env.PROJECT_SECRETS, userId);
  const home = await acrossRelease(() => library.projectHomeScript(projectId));
  if (home === null) return { state: 'none' };
  const project = await accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`).getProject();
  if (!project || project.lifecycle !== 'active') throw new Error('Project is unavailable');
  const code = new ArtifactsCodeStore(env.ARTIFACTS);
  const available = projectRepositories(project);
  const layout = workspaceLayoutOf(available);
  // The project-level copy of each repository, which new workspaces are forked from.
  const bases = await Promise.all(layout.map(async ({ repoId, path }, index) => {
    const branch = index === 0 ? project.baseBranch : available.find((entry) => entry.id === repoId)?.baseBranch ?? 'HEAD';
    const ref = branch === 'HEAD' ? 'HEAD' : `refs/heads/${branch}`;
    const { repository } = projectCode(project.id, { list: layout, repoId });
    return { repoId, path, ref, repository, commit: await code.resolveRef(repository, ref) };
  }));
  const present = bases.flatMap(({ commit, ...base }) => commit === null ? [] : [{ ...base, commit }]);
  // Nothing is committed yet.
  if (present.length === 0) return { state: 'current' };
  if (last !== null && last.versionHash === home.version.versionHash && Object.keys(last.commits).length === present.length && present.every(({ repoId, commit }) => last.commits[repoId] === commit)) return { state: 'current' };
  const { run, attemptId } = await library.startProjectHomeRun({ projectId, machineId: machine.id });
  try {
    const secrets = await deliverScriptRunSecrets(env, userId, {
      runId: run.runId, principalId: run.principalId, machineId: machine.id, machineOwner: machine.owner?.principalId ?? null, projectId, workspaceId: projectId, attemptId, unheld: true,
    });
    const missing = home.version.manifest.secrets.find((name) => secrets[name] === undefined);
    if (missing !== undefined) throw new Error(`${missing} is set by each person for themselves, and nobody’s own value is used in this run: set it for the project or the team`);
    const repositories = await Promise.all(present.map(async ({ repoId, path, ref, repository }) => ({ repoId, path, ref, ...await code.credentials(repository, 'read') })));
    const files = (await acrossRelease(() => library.scriptFiles(run.scriptId, run.n)) ?? []).map(({ path, hash }) => ({ path, hash }));
    return { state: 'run', runId: run.runId, script: { scriptId: run.scriptId, n: run.n, contentHash: run.contentHash, versionHash: home.version.versionHash, body: home.version.body, files }, secrets, repositories };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await finish(env, userId, machine, projectId, run.runId, null, { commits: {}, made: null, error: reason.slice(0, 2_000), output: '' });
    return { state: 'refused', reason };
  }
}

async function finish(env: Env, userId: string, machine: AdmittedMachine, projectId: string, runId: string, exitCode: number | null, result: ProjectHomeResult): Promise<void> {
  const ended = await accountObject(env.PROJECT_SECRETS, userId).endProjectHomeRun({ runId, projectId, machineId: machine.id, exitCode, result });
  if (ended === null) return;
  await appendAuditBestEffort(env, {
    actor: SYSTEM_ACTOR, action: 'script.run', subject: null, projectId, workspaceId: null, via: null, viaDevice: machine.id,
    detail: {
      script: PROJECT_HOME_SCRIPT, scriptId: ended.scriptId, n: String(ended.n), runId, machine: machine.label, inputs: [],
      ...(ended.exitCode !== null ? { exit: String(ended.exitCode) } : { failed: result.error ?? 'it did not finish' }),
    },
  });
}

/** After a version of `script` was approved or revoked: the machines its project is in use on read which one fills the
 * project's home now. A machine that misses this reads it when it next opens a workspace of the project. */
export async function projectHomeDecided(env: Env, userId: string, script: Pick<ApprovedScriptView, 'name' | 'scope' | 'scopeId'>): Promise<void> {
  if (script.scope !== 'project' || script.name !== PROJECT_HOME_SCRIPT) return;
  const projectId = script.scopeId;
  await notifyMachines(env, await acrossRelease(() => accountObject(env.FLEET_CATALOG, userId).projectMachines(projectId)), ['environment'], { workspaceId: projectId, projectId });
}
