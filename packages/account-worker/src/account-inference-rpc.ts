import type { GitSpaceRpcContext } from '@gitspace/protocol';
import {
  assistantInferenceContract, listPersonModelsContract, modelProvidersContract, profileCreateContract, profileDefaultContract, profileProjectContract,
  profileSaveContract, roleChangeContract, setPersonModelContract, teamInferenceContract,
} from '@gitspace/protocol/rpc-contract';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { accountObject } from './account-objects.js';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The team's inference profiles (`inference.team` and what changes it). The account RPC checks who may change them
 * before dispatch. */
export function teamInferenceProcedures(env: Env, userId: string) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const vault = accountObject(env.CREDENTIALS, userId);
  const team = server.implement(teamInferenceContract).handler(async ({ errors }) => {
    try { return ok(await vault.teamInference()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read the inference profiles', message: message(error) })); }
  });
  const models = server.implement(modelProvidersContract).handler(async ({ input, errors }) => {
    try { return ok({ providers: await vault.modelProviders(input.profileId ?? null) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'list the models', message: message(error) })); }
  });
  const create = server.implement(profileCreateContract).handler(async ({ input, errors }) => {
    try { return ok(await vault.createProfile(input)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'create the inference profile', message: message(error) })); }
  });
  const save = server.implement(profileSaveContract).handler(async ({ input, errors }) => {
    try {
      const written = await vault.saveProfile(input);
      return written.status === 'conflict' ? err(errors.SettingsConflict({ resource: written.resource, expected: written.expected, actual: written.actual })) : ok(written.value);
    } catch (error) { return err(errors.OperationFailed({ operation: 'save the inference profile', message: message(error) })); }
  });
  const setDefault = server.implement(profileDefaultContract).handler(async ({ input, errors }) => {
    try { return ok(await vault.setDefaultProfile(input)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'change the team’s default profile', message: message(error) })); }
  });
  const project = server.implement(profileProjectContract).handler(async ({ input, errors }) => {
    try {
      const written = await vault.setProjectProfile(input);
      return written.status === 'conflict' ? err(errors.SettingsConflict({ resource: written.resource, expected: written.expected, actual: written.actual })) : ok(written.value);
    } catch (error) { return err(errors.OperationFailed({ operation: 'give the project a profile', message: message(error) })); }
  });
  const role = server.implement(roleChangeContract).handler(async ({ input, errors }) => {
    try {
      const written = await vault.changeProfileRole(input);
      if (written.status === 'conflict') return err(errors.SettingsConflict({ resource: written.resource, expected: written.expected, actual: written.actual }));
      const { team: changed, projects } = written.value;
      // The profile has the change already: a project whose automations can't be reached keeps the old name there, and
      // the caller is told which.
      const renamed = await Promise.allSettled(projects.map(projectId => accountObject(env.PROJECT_AUTOMATIONS, `${userId}:${projectId}`).renameRole({ projectId, role: input.role, to: input.to })));
      for (const outcome of renamed) if (outcome.status === 'rejected') console.error(JSON.stringify({ event: 'automation_role_unchanged', message: message(outcome.reason) }));
      return ok({
        team: changed, automations: renamed.reduce((sum, outcome) => sum + (outcome.status === 'fulfilled' ? outcome.value : 0), 0),
        missed: projects.filter((_, index) => renamed[index]?.status === 'rejected'),
      });
    } catch (error) { return err(errors.OperationFailed({ operation: input.to === null ? 'delete the role' : 'rename the role', message: message(error) })); }
  });
  const assistant = server.implement(assistantInferenceContract).handler(async ({ input, errors }) => {
    try { return ok(await vault.setAssistantInference(input)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'choose what personal agents answer with', message: message(error) })); }
  });
  return { team, models, profile: { create, save, default: setDefault, project }, role: { change: role }, assistant: { set: assistant } };
}

/** The caller's own models for roles, for the turns they start. */
export function personModelProcedures(env: Env, userId: string, principalId: string) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const vault = accountObject(env.CREDENTIALS, userId);
  const list = server.implement(listPersonModelsContract).handler(async ({ errors }) => {
    try { return ok({ choices: await vault.personModels(principalId) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read your models', message: message(error) })); }
  });
  const set = server.implement(setPersonModelContract).handler(async ({ input, errors }) => {
    try { return ok({ choices: await vault.setPersonModel(principalId, input) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'choose your model', message: message(error) })); }
  });
  return { list, set };
}
