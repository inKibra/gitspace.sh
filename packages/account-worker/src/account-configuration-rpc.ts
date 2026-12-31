import { accountObject, principalObject } from './account-objects.js';
import type { ProjectViewer } from './project-authority.js';
import {
  newSkillSchema, scopeAllowsProject, skillsOnIn, skillTextSchema, skillUpdateSchema,
  type DeviceScope, type GitSpaceRpcContext, type LibrarySkill, type McpConnection, type McpConnectionDraft, type McpConnectionScope, type McpTransport, type ProjectMcpGrant, type SkillListScope,
} from '@gitspace/protocol';
import { DEFAULT_SKILLS } from '@gitspace/protocol/default-skills';
import {
  listProjectSecretsContract,
  putProjectSecretContract,
  deleteProjectSecretContract,
  listAccountSecretsContract,
  putAccountSecretContract,
  deleteAccountSecretContract,
  grantAccountSecretContract,
  revokeAccountSecretContract,
  getSecretRuleContract,
  setSecretRuleContract,
  listPersonalSecretsContract,
  setPersonalSecretContract,
  deletePersonalSecretContract,
  setPersonalSecretRuleContract,
  listBotSecretsContract,
  setBotSecretContract,
  deleteBotSecretContract,
  setBotSecretRuleContract,
  listSecretAsksContract,
  setSecretAskContract,
  deleteSecretAskContract,
  setSecretAskRuleContract,
  getConfigurationValuesContract,
  putConfigurationValueContract,
  deleteConfigurationValueContract,
  listSkillsContract,
  updateSkillContract,
  skillLibraryContract,
  readSkillContract,
  createSkillContract,
  editSkillContract,
  configureSkillContract,
  assignSkillContract,
  deleteSkillContract,
  listMcpConnectionsContract,
  discoverProjectMcpToolsContract,
  createMcpConnectionContract,
  updateMcpConnectionContract,
  setMcpConnectionEnabledContract,
  deleteMcpConnectionContract,
  getMcpConnectionStatusContract,
  signInMcpConnectionContract,
  testMcpConnectionContract,
  getAssistantPluginsContract,
  setAssistantPluginContract,
  listProjectMcpGrantsContract,
  listOwnMcpGrantsContract,
  putProjectMcpGrantContract,
  deleteProjectMcpGrantContract,
  listComposioPluginCatalogContract,
  authorizeComposioPluginContract,
  reconnectComposioPluginContract,
  refreshComposioPluginContract,
  listComposioPluginToolsContract,
  updateComposioPluginToolsContract,
  disconnectComposioPluginContract,
  listAutomationsContract,
  createAutomationContract,
  updateAutomationContract,
  deleteAutomationContract,
  approveAutomationContract,
  settlePausedAutomationContract,
  runAutomationNowContract,
  cancelAutomationRunContract,
  retryAutomationRunContract,
  automationRunsContract,
  testAutomationContract,
  automationEventsContract,
  automationAuthorsContract,
  runAutomationOnEventContract,
  linkAutomationSubjectContract,
  unlinkAutomationSubjectContract,
  updateAutomationSettingsContract,
  automationsOverviewContract,
  listAutomationExceptionsContract,
  setAutomationExceptionContract,
  automationCodemodeChannelsContract,
  automationCodemodeReceiptsContract,
  resetAutomationCodemodeChannelContract,
  fireAutomationCodemodeTimerContract,
  spaceApiGetContract,
  spaceApiApproveContract,
  spaceApiDeclineContract,
  spaceApiSaveContract,
  spaceApiDisableContract,
  spaceApiTestContract,
  spaceApiCallContract,
  spaceApiActContract,
  spaceApiResetChannelContract,
  spaceApiMintOidcTokenContract,
  spaceApiRotateOidcKeysContract,
} from '@gitspace/protocol/rpc-contract';
import type { AutomationView } from '@gitspace/protocol/automations-contract';
import { ruleLine, secretRuleSubject, SecretRuleSchema, TEAM_SERVER_HOLDER, withShellForbidden, type SecretRuleTarget } from '@gitspace/protocol/secret-rules';
import { SpaceApiViewSchema, type CodemodeChannelView, type SpaceApiDryRunResponse, type SpaceApiView } from '@gitspace/protocol/codemode-unit';
import { AppActSchema } from '@gitspace/protocol/app-acts';
import { clientCaller } from './account-cloud-rpc.js';
import type { SpaceApiInvokeRequest, SpaceApiInvokeResult } from './space-api.js';
import { SECRET_RULE_POLICY, whyAccount } from '@gitspace/protocol/teams';
import { secretPeopleProcedures } from './account-secrets-rpc.js';
import { boundSecrets } from './secret-uses.js';
import type { AuditConfirmation } from './audit-batch.js';
import { appendAuditBestEffort } from './turn-starters.js';
import { githubRepositoryOf } from '@gitspace/protocol/github';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { connectionGrant, ProjectMcpGrantNotFoundError, ProjectMcpGrantRevisionConflictError } from './project-authority.js';
import { SkillRevisionConflict, personalSkills, teamSkills } from './user-skills.js';
import { McpConnectionNotFoundError, McpConnectionRevisionConflictError, McpConnectionValidationError, validateComposioToolPolicy } from './local-mcp.js';
import { acrossRelease } from './release-worker.js';
import { performAppAct } from './app-acts.js';
import { needsYouChanged } from './needs-you/reader.js';
import { automationFailureMessage, type AutomationOutcome } from './project-automations.js';
import { ComposioPluginGateway } from './composio-plugins.js';
import { mcpOAuthGranted, probeMcpSignIn, resetMcpSignIn, startMcpSignIn } from './mcp-oauth.js';
import { signComposioState } from './application.js';
import { requireRuntimeAccess } from './account-runtime-rpc.js';
import { RuntimeToolResultSchema, RuntimeJsonSchema, RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import { RuntimeMcpHostResultSchema } from '@gitspace/protocol-runtime/machine-controls';
import { MCP_MACHINE_ENV_FEATURE, MCP_TEST_FEATURE } from '@gitspace/protocol/deployment';
import { dispatchRuntimeMcpTest } from './account-runtime-host.js';
import { z } from 'zod';

function mcpConnectionView(connection: McpConnection) {
  return { ...connection, statusCheckedAt: connection.statusCheckedAt ? new Date(connection.statusCheckedAt) : null, createdAt: new Date(connection.createdAt), updatedAt: new Date(connection.updatedAt) };
}
function projectMcpGrantView(grant: ProjectMcpGrant) {
  return { ...grant, createdAt: new Date(grant.createdAt), updatedAt: new Date(grant.updatedAt) };
}
const noSkill = (id: string) => `There is no skill called ${id} here to read or change`;

/** Account configuration remains canonical; MCP discovery admits effects through the cloud runtime. Secret, MCP grant
 * and automation exception changes name the principal the device acts as. A project the principal is not in reads as
 * absent. `scope`: what the device reaches. `confirmation`: the `secret.rule.set` step-up `handleAccountCloudRpc` spent
 * for a rule change. */
export function configurationCloudProcedures(env: Env, userId: string, deviceId: string, viewer: ProjectViewer, scope: DeviceScope, origin: string, confirmation: AuditConfirmation | null) {
  const { principalId } = viewer;
  const server = serverRpc.context<GitSpaceRpcContext>();
  const projects = accountObject(env.USER_PROJECTS, userId);
  const secrets = accountObject(env.PROJECT_SECRETS, userId);
  /** The team's skills, or the caller's own; who may read and change each is `SKILL_SCOPE_POLICY`'s. */
  const skills = (scope: SkillListScope) => scope === 'team' ? teamSkills(env, userId) : personalSkills(env, userId, principalId);
  const connections = principalObject(env.USER_MCP_CONNECTIONS, principalId);
  const teamConnections = accountObject(env.USER_MCP_CONNECTIONS, userId);
  /** Where a connection of `scope` lives: the caller's own under their principal, the team's under the account. The
   * account's store also holds the first Owner's own, so a connection is the scope's only when its row says so. */
  const owned = (scope: McpConnectionScope) => scope === 'team' ? { owner: userId, store: teamConnections } : { owner: principalId, store: connections };
  const vault = accountObject(env.CREDENTIALS, userId);
  const project = async (projectId: string) => {
    const access = await projects.projectAccess(viewer, projectId);
    if (access.status === 'refused') throw new Error(access.reason);
    return accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
  };
  const roleIds = async () => (await projects.projectRoles()).map((role) => role.roleId);
  const ruleTarget = (input: { scope: 'team' | 'project'; projectId?: string; name: string }): SecretRuleTarget => {
    if (input.scope === 'team') return { scope: 'team', name: input.name };
    if (!input.projectId) throw new Error('A project secret’s rule names its project');
    return { scope: 'project', projectId: input.projectId, name: input.name };
  };
  const values = async (projectId?: string) => ({ global: await projects.getEnvironmentValues(), project: projectId === undefined ? {} : await (await project(projectId)).getEnvironmentValues() });
  const changeValue = async (scope: 'global' | 'project', projectId: string | undefined, name: string, value: string | null) => {
    if (projectId !== undefined) await project(projectId);
    if (scope === 'global') await projects.setEnvironmentValue(name, value);
    else {
      if (!projectId) throw new Error('Project scope requires an explicit project');
      await (await project(projectId)).setEnvironmentValue(name, value);
    }
  };
  const connection = async (scope: McpConnectionScope, id: string) => {
    const { owner, store } = owned(scope);
    const value = await store.get(owner, id);
    if (value?.scope !== scope) throw new McpConnectionNotFoundError(id);
    return value;
  };
  const composioConnection = async (scope: McpConnectionScope, id: string) => {
    const value = await connection(scope, id);
    if (value.transport.type !== 'composio') throw new Error('Connection is not a Composio plugin');
    return { ...value, transport: value.transport };
  };
  const gateway = async () => new ComposioPluginGateway(env, await vault.getProviderSecret('composio'));
  /** A Streamable HTTP or SSE server that answers with an OAuth challenge, while no grant is stored for it, is marked
   * for sign-in. An unreachable server keeps the status it had. */
  const noteSignIn = async (saved: McpConnection): Promise<McpConnection> => {
    if (!saved.enabled || (saved.transport.type !== 'http' && saved.transport.type !== 'sse') || await mcpOAuthGranted(env, saved.id)) return saved;
    const { challenged } = await probeMcpSignIn(saved.transport.url).catch(() => ({ challenged: false }));
    return challenged ? owned(saved.scope).store.recordStatus({ principalId: saved.principalId, connectionId: saved.id, observedRevision: saved.revision, status: 'sign-in-required', message: 'Sign in to connect' }) : saved;
  };
  /** The server and client a grant belongs to: the address and the configured sign-in, secret presence included. */
  const signInTarget = (transport: McpTransport): string | null => transport.type === 'http' || transport.type === 'sse'
    ? JSON.stringify([transport.url, transport.signIn?.method ?? null, transport.signIn?.method === 'preregistered' ? [transport.signIn.clientId, transport.signIn.hasSecret] : null])
    : null;
  /** A client secret is given only for a pre-registered client that has one, and must be given unless the stored one
   * belongs to the same address and client. */
  const checkClientSecret = (transport: McpTransport, clientSecret: string | undefined, keepsStored: boolean): void => {
    const signIn = transport.type === 'http' || transport.type === 'sse' ? transport.signIn : undefined;
    const wanted = signIn?.method === 'preregistered' && signIn.hasSecret;
    if (clientSecret !== undefined && (!wanted || clientSecret.trim() === '')) throw new McpConnectionValidationError('clientSecret', wanted ? 'The client secret cannot be empty' : 'A client secret belongs only to a pre-registered client that has one');
    if (wanted && clientSecret === undefined && !keepsStored) throw new McpConnectionValidationError('clientSecret', 'Enter the client secret. A stored one is reused only for the same server address and client id.');
  };
  /** A team server has no holder, so it binds no secret a team or project secret's rule gives only while holding. */
  const checkTeamBindings = async (transport: McpTransport): Promise<void> => {
    const names = boundSecrets(transport);
    const held = names.length === 0 ? [] : await acrossRelease(() => secrets.holdingOnly(names));
    if (held[0] !== undefined) throw new McpConnectionValidationError('transport', `${held[0]}’s rule allows it only while holding the workspace, and ${TEAM_SERVER_HOLDER}`);
  };
  /** A value kept on the machine is read by the machine that runs the server, so that machine must report
   * `MCP_MACHINE_ENV_FEATURE`. The contract already pins such a draft to a machine. */
  const checkMachineValues = async (draft: McpConnectionDraft): Promise<void> => {
    const bindings = draft.transport.type === 'stdio' ? draft.transport.environment : draft.transport.headers;
    if (draft.target.kind !== 'machine' || !bindings.some((binding) => binding.secret.source === 'machine')) return;
    const { machineId } = draft.target;
    const [machine, reports] = await Promise.all([accountObject(env.FLEET_CATALOG, userId).getMachine(machineId), accountObject(env.TENANT_RELEASES, userId).machineReports()]);
    if (reports[machineId]?.features.includes(MCP_MACHINE_ENV_FEATURE)) return;
    throw new McpConnectionValidationError('transport', `${machine?.label ?? machineId} runs a GitSpace release that can’t keep values on the machine: update it, then save again`);
  };
  const listSecrets = server.implement(listProjectSecretsContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId); return ok(await secrets.list(input.projectId, await roleIds()));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'listSecrets', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  /** Work that stopped for want of `name` goes on, in every project (`projectId` null) or one. The secret is saved
   * whatever becomes of it. */
  const secretSaved = async (projectId: string | null, name: string): Promise<void> => {
    try { await projects.secretSaved({ projectId, name }); }
    catch (error) { console.error(JSON.stringify({ event: 'secret_saved_not_told', projectId, message: error instanceof Error ? error.message : String(error) })); }
  };
  const putSecret = server.implement(putProjectSecretContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const saved = await secrets.put({ ...input, updatedBy: principalId });
      await secretSaved(input.projectId, saved.name);
      return ok(saved);
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'putSecret', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const deleteSecret = server.implement(deleteProjectSecretContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId); return ok({ deleted: await secrets.delete(input.projectId, input.name) });
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'deleteSecret', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const listAccountSecrets = server.implement(listAccountSecretsContract).handler(async ({ errors }) => {
    try {
      return ok(await secrets.listAccount(await roleIds()));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'listAccountSecrets', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const putAccountSecret = server.implement(putAccountSecretContract).handler(async ({ input, errors }) => {
    try {
      const saved = await secrets.putAccount({ ...input, updatedBy: principalId });
      await secretSaved(null, saved.name);
      return ok(saved);
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'putAccountSecret', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const deleteAccountSecret = server.implement(deleteAccountSecretContract).handler(async ({ input, errors }) => {
    try {
      return ok({ deleted: await secrets.deleteAccount(input.name) });
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'deleteAccountSecret', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const grantAccountSecret = server.implement(grantAccountSecretContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const granted = await secrets.grantAccount({ ...input, roleIds: await roleIds(), updatedBy: principalId });
      await secretSaved(input.projectId, input.name);
      return ok(granted);
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'grantAccountSecret', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const revokeAccountSecret = server.implement(revokeAccountSecretContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId); return ok(await secrets.revokeAccount({ ...input, updatedBy: principalId }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'revokeAccountSecret', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const getSecretRule = server.implement(getSecretRuleContract).handler(async ({ input, errors }) => {
    try {
      const target = ruleTarget(input);
      if (target.scope === 'project') await project(target.projectId);
      return ok(await secrets.resolveRule(target, await roleIds()));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'getSecretRule', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  /** A rule change is recorded with the step-up `handleAccountCloudRpc` spent for it (`PROCEDURE_STEP_UP`) and the
   * client it came through. Changing whether the shell is forbidden is Owners' and Admins'
   * (`SECRET_RULE_POLICY.shellForbidden`), in a whole rule too; forbidding it alone needs no membership of the secret's
   * project. */
  const setSecretRule = server.implement(setSecretRuleContract).handler(async ({ input, errors }) => {
    try {
      const target = ruleTarget(input);
      const { change } = input;
      if (target.scope === 'project' && change.kind === 'rule') await project(target.projectId);
      const [roles, listed] = await Promise.all([projects.projectRoles(), projects.list()]);
      const ids = roles.map((role) => role.roleId);
      const current = await secrets.resolveRule(target, ids);
      const rule = change.kind === 'rule' ? change.rule : withShellForbidden(current.rule, change.forbidden);
      if (rule.shellForbidden !== current.rule.shellForbidden && whyAccount(viewer.accountRole, SECRET_RULE_POLICY.shellForbidden.account) !== null) {
        throw new Error('Only Owners and Admins forbid or allow unlocking a secret');
      }
      if (!confirmation) throw new Error('A rule change needs a passkey confirmation');
      if (rule.whileHolding && !current.rule.whileHolding) {
        const binder = (await teamConnections.list(userId, 'team')).find((candidate) => boundSecrets(candidate.transport).includes(target.name));
        if (binder) throw new Error(`The team server ${binder.label} binds ${target.name}, and ${TEAM_SERVER_HOLDER}`);
      }
      const saved = await secrets.setRule({ target, rule, roleIds: ids, updatedBy: principalId });
      const projectName = new Map(listed.map((entry) => [entry.id, entry.name]));
      const roleName = new Map(roles.map((role) => [role.roleId, role.name]));
      const line = ruleLine(secretRuleSubject(target), saved.rule, {
        person: (id) => id, project: (id) => projectName.get(id) ?? id, projectRole: (id) => roleName.get(id) ?? id,
      });
      await appendAuditBestEffort(env, {
        actor: principalId, action: 'secret.rule.set', subject: null, projectId: target.scope === 'project' ? target.projectId : null,
        detail: { scope: target.scope, name: target.name, rule: saved.rule.shellForbidden ? `${line} · unlocking forbidden` : line },
        ...confirmation,
      });
      return ok(saved);
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'setSecretRule', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  // A person's values for what their projects ask are theirs alone: each `secrets.personal.*` call reads and writes
  // only the caller's, an Owner's too, in projects they are in. The store's personal and ask methods are this
  // release's (`acrossRelease`).
  const listPersonalSecrets = server.implement(listPersonalSecretsContract).handler(async ({ errors }) => {
    try {
      const visible = (await projects.visibleProjects(viewer, 'active')).map((entry) => entry.id);
      return ok(await acrossRelease(() => secrets.listPersonal(principalId, visible)));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'listPersonalSecrets', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const setPersonalSecret = server.implement(setPersonalSecretContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const saved = await acrossRelease(() => secrets.putPersonal({ ...input, owner: principalId }));
      await needsYouChanged(env);
      return ok(saved);
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'setPersonalSecret', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const deletePersonalSecret = server.implement(deletePersonalSecretContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const deleted = await acrossRelease(() => secrets.deletePersonal(principalId, input.projectId, input.name));
      await needsYouChanged(env);
      return ok({ deleted });
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'deletePersonalSecret', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const setPersonalSecretRule = server.implement(setPersonalSecretRuleContract).handler(async ({ input, errors }) => {
    try {
      const [access, roles] = await Promise.all([projects.projectAccess(viewer, input.projectId), projects.projectRoles()]);
      if (access.status === 'refused') throw new Error(access.reason);
      const roleNames = Object.fromEntries(roles.map((role) => [role.roleId, role.name]));
      return ok(await acrossRelease(() => secrets.setPersonalRule({ ...input, owner: principalId, projectName: access.project, roleNames })));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'setPersonalSecretRule', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  // A bot's own secrets (TEAMS-DESIGN §10): each `secrets.bot.*` call runs as the bot, under "Settings for" its
  // sponsor's, an Owner's or an Admin's (`BOT_MANAGED_PROCEDURES`); a person has none here.
  const asBot = async (): Promise<string> => {
    const caller = (await vault.teamPeople()).find((entry) => entry.principalId === principalId);
    if (caller?.kind !== 'bot') throw new Error('Only a bot has its own secrets here: open its settings with Settings for. Your own secrets are under Settings › You › Secrets & values');
    return principalId;
  };
  const listBotSecrets = server.implement(listBotSecretsContract).handler(async ({ errors }) => {
    try {
      const bot = await asBot(); return ok(await acrossRelease(() => secrets.listBotSecrets(bot)));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'listBotSecrets', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const setBotSecret = server.implement(setBotSecretContract).handler(async ({ input, errors }) => {
    try {
      const bot = await asBot(); return ok(await acrossRelease(() => secrets.putBotSecret({ ...input, bot, updatedBy: bot })));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'setBotSecret', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const deleteBotSecret = server.implement(deleteBotSecretContract).handler(async ({ input, errors }) => {
    try {
      const bot = await asBot(); return ok({ deleted: await acrossRelease(() => secrets.deleteBotSecret(bot, input.name)) });
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'deleteBotSecret', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const setBotSecretRule = server.implement(setBotSecretRuleContract).handler(async ({ input, errors }) => {
    try {
      const bot = await asBot(); return ok(await acrossRelease(() => secrets.setBotSecretRule({ ...input, bot, updatedBy: bot })));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'setBotSecretRule', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const listSecretAsks = server.implement(listSecretAsksContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId); return ok(await acrossRelease(() => secrets.listAsks(input.projectId)));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'listSecretAsks', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const setSecretAsk = server.implement(setSecretAskContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const holderRoles = (await projects.projectRoles()).filter((role) => role.allowed.includes('workspace.claim')).map((role) => role.roleId);
      const saved = await acrossRelease(() => secrets.setAsk({ ...input, holderRoles, updatedBy: principalId }));
      await needsYouChanged(env);
      return ok(saved);
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'setSecretAsk', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const deleteSecretAsk = server.implement(deleteSecretAskContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const deleted = await acrossRelease(() => secrets.deleteAsk(input.projectId, input.name));
      await needsYouChanged(env);
      return ok({ deleted });
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'deleteSecretAsk', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  /** The project's rule for an ask, which bounds every holder's value: recorded as a rule change (`secret.rule.set`,
   * scope `ask`) with the step-up `handleAccountCloudRpc` spent for it and how many holders' wider narrowings it
   * dropped. Forbidding or allowing its cleared shell stays Owners' and Admins' (`SECRET_RULE_POLICY.shellForbidden`). */
  const setSecretAskRule = server.implement(setSecretAskRuleContract).handler(async ({ input, errors }) => {
    try {
      const [access, roles] = await Promise.all([projects.projectAccess(viewer, input.projectId), projects.projectRoles()]);
      if (access.status === 'refused') throw new Error(access.reason);
      const current = (await acrossRelease(() => secrets.listAsks(input.projectId))).find((ask) => ask.name === input.name);
      if (!current) throw new Error(`The project doesn’t ask holders for ${input.name}`);
      if (input.rule.shellForbidden !== current.rule.shellForbidden && whyAccount(viewer.accountRole, SECRET_RULE_POLICY.shellForbidden.account) !== null) {
        throw new Error('Only Owners and Admins forbid or allow unlocking a secret');
      }
      if (!confirmation) throw new Error('A rule change needs a passkey confirmation');
      const saved = await acrossRelease(() => secrets.setAskRule({ ...input, roleIds: roles.map((role) => role.roleId), updatedBy: principalId }));
      await needsYouChanged(env);
      const roleName = new Map(roles.map((role) => [role.roleId, role.name]));
      const line = ruleLine(secretRuleSubject({ scope: 'project', projectId: input.projectId, name: saved.ask.name }), SecretRuleSchema.parse(saved.ask.rule), {
        person: (id) => id, project: (id) => id === input.projectId ? access.project : id, projectRole: (id) => roleName.get(id) ?? id,
      });
      await appendAuditBestEffort(env, {
        actor: principalId, action: 'secret.rule.set', subject: null, projectId: input.projectId,
        detail: { scope: 'ask', name: saved.ask.name, rule: saved.ask.rule.shellForbidden ? `${line} · unlocking forbidden` : line, cleared: String(saved.cleared) },
        ...confirmation,
      });
      return ok(saved);
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'setSecretAskRule', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const getValues = server.implement(getConfigurationValuesContract).handler(async ({ input, errors }) => {
    try {
      return ok(await values(input.projectId));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'getValues', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const putValue = server.implement(putConfigurationValueContract).handler(async ({ input, errors }) => {
    try {
      await changeValue(input.scope, input.projectId, input.name, input.value); return ok(await values(input.projectId));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'putValue', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const deleteValue = server.implement(deleteConfigurationValueContract).handler(async ({ input, errors }) => {
    try {
      await changeValue(input.scope, input.projectId, input.name, null); return ok(await values(input.projectId));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'deleteValue', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const listSkills = server.implement(listSkillsContract).handler(async ({ input, errors }) => {
    try {
      return ok(await skills(input.scope).list());
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'listSkills', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const updateSkill = server.implement(updateSkillContract).handler(async ({ input, errors }) => {
    try {
      const update = skillUpdateSchema.parse(input.update);
      return ok(await skills(input.scope).update(update));
    } catch (error) {
      if (error instanceof SkillRevisionConflict) return err(errors.SkillConflict({ skillId: error.skillId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'updateSkill', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  /** The skills of a list, as this device may read them (`FILTERED_LISTS` in `scoped-device.ts`). */
  const readableSkills = async (list: SkillListScope): Promise<LibrarySkill[]> => {
    const all = await skills(list).library();
    if (scope.kind === 'user') return all;
    const reached = (await projects.visibleProjects(viewer, 'active')).filter(({ id }) => scopeAllowsProject(scope, id)).map(({ id }) => id);
    return all.filter((skill) => skill.offered && reached.some((projectId) => [true, false].some((base) => skillsOnIn([skill], projectId, base).length > 0)))
      .map((skill) => ({ ...skill, assignments: skill.assignments.filter(({ projectId }) => reached.includes(projectId)) }));
  };
  const skillLibrary = server.implement(skillLibraryContract).handler(async ({ input, errors }) => {
    try {
      return ok(await readableSkills(input.scope));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'readSkills', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const readSkill = server.implement(readSkillContract).handler(async ({ input, errors }) => {
    try {
      const readable = (await readableSkills(input.scope)).some((skill) => skill.id === input.id);
      const text = readable ? DEFAULT_SKILLS[input.id] ?? await acrossRelease(() => skills(input.scope).writtenText(input.id)) : null;
      return text === null ? err(errors.OperationFailed({ operation: 'readSkill', message: noSkill(input.id) })) : ok({ id: input.id, text });
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'readSkill', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const createSkill = server.implement(createSkillContract).handler(async ({ input, errors }) => {
    try {
      const skill = newSkillSchema.safeParse({ id: input.id, description: input.description, text: input.text });
      const [wrong] = skill.error?.issues ?? [];
      if (!skill.success) return err(errors.SkillInvalid({ field: String(wrong?.path[0] ?? 'id'), message: wrong?.message ?? 'The skill is not valid' }));
      const made = await acrossRelease(() => skills(input.scope).create(skill.data, { standard: input.standard, assignments: input.assignments }, principalId));
      if (made.status === 'ok') return ok(made.skill);
      return err(errors.SkillInvalid({ field: 'id', message: made.status === 'refused' ? made.message : noSkill(input.id) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'createSkill', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const editSkill = server.implement(editSkillContract).handler(async ({ input, errors }) => {
    try {
      const text = skillTextSchema.safeParse({ description: input.description, text: input.text });
      const [wrong] = text.error?.issues ?? [];
      if (!text.success) return err(errors.SkillInvalid({ field: String(wrong?.path[0] ?? 'text'), message: wrong?.message ?? 'The skill is not valid' }));
      const saved = await acrossRelease(() => skills(input.scope).edit(input.id, input.expectedRevision, text.data, principalId));
      if (saved.status === 'ok') return ok(saved.skill);
      if (saved.status === 'conflict') return err(errors.SkillConflict({ skillId: input.id, expected: input.expectedRevision, actual: saved.actual }));
      return err(errors.OperationFailed({ operation: 'editSkill', message: saved.status === 'refused' ? saved.message : noSkill(input.id) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'editSkill', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const configureSkill = server.implement(configureSkillContract).handler(async ({ input, errors }) => {
    try {
      const { enabled, standard, assignments, offered } = input;
      const saved = await acrossRelease(() => skills(input.scope).configure(input.id, input.expectedRevision, { enabled, standard, assignments, offered }));
      if (saved.status === 'ok') return ok(saved.skill);
      if (saved.status === 'conflict') return err(errors.SkillConflict({ skillId: input.id, expected: input.expectedRevision, actual: saved.actual }));
      return err(errors.OperationFailed({ operation: 'configureSkill', message: saved.status === 'refused' ? saved.message : noSkill(input.id) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'configureSkill', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  /** The team's list belongs to no project, so the caller's place in this one is checked here (`project`). */
  const assignSkill = server.implement(assignSkillContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const saved = await acrossRelease(() => teamSkills(env, userId).assign(input.id, input.expectedRevision, input.projectId, input.place));
      if (saved.status === 'ok') return ok(saved.skill);
      if (saved.status === 'conflict') return err(errors.SkillConflict({ skillId: input.id, expected: input.expectedRevision, actual: saved.actual }));
      return err(errors.OperationFailed({ operation: 'assignSkill', message: saved.status === 'refused' ? saved.message : noSkill(input.id) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'assignSkill', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const deleteSkill = server.implement(deleteSkillContract).handler(async ({ input, errors }) => {
    try {
      const deleted = await acrossRelease(() => skills(input.scope).remove(input.id, input.expectedRevision));
      if (deleted.status === 'ok') return ok({ id: input.id });
      if (deleted.status === 'conflict') return err(errors.SkillConflict({ skillId: input.id, expected: input.expectedRevision, actual: deleted.actual }));
      return err(errors.OperationFailed({ operation: 'deleteSkill', message: deleted.status === 'refused' ? deleted.message : noSkill(input.id) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'deleteSkill', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  /** The caller's own connections, then the team's. */
  const listOwnAndTeam = async () => {
    const [own, team] = await Promise.all([connections.list(principalId, 'personal'), teamConnections.list(userId, 'team')]);
    return [...own, ...team];
  };
  const listConnections = server.implement(listMcpConnectionsContract).handler(async ({ errors }) => {
    try {
      return ok((await listOwnAndTeam()).map(mcpConnectionView));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'listConnections', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const createConnection = server.implement(createMcpConnectionContract).handler(async ({ input, errors }) => {
    try {
      const draft = input.connection as McpConnectionDraft;
      checkClientSecret(draft.transport, input.clientSecret, false);
      if (input.scope === 'team') await checkTeamBindings(draft.transport);
      await checkMachineValues(draft);
      const { owner, store } = owned(input.scope);
      const saved = await store.create(owner, input.scope, draft);
      if (saved.transport.type === 'http' || saved.transport.type === 'sse') await resetMcpSignIn(env, saved.id, saved.transport.signIn, input.clientSecret ?? null);
      return ok(mcpConnectionView(await noteSignIn(saved)));
    } catch (error) {
      if (error instanceof McpConnectionValidationError) return err(errors.McpInvalid({ field: error.field, message: error.message }));
      return err(errors.OperationFailed({ operation: 'createConnection', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const updateConnection = server.implement(updateMcpConnectionContract).handler(async ({ input, errors }) => {
    try {
      const before = await connection(input.scope, input.connectionId);
      const draft = input.connection as McpConnectionDraft;
      const sameTarget = signInTarget(before.transport) === signInTarget(draft.transport);
      checkClientSecret(draft.transport, input.clientSecret, sameTarget);
      if (input.scope === 'team') await checkTeamBindings(draft.transport);
      await checkMachineValues(draft);
      const saved = await owned(input.scope).store.update(before.principalId, input.connectionId, input.expectedRevision, draft);
      // A grant or client belongs to the server and client it was issued for; neither is reused once they change.
      if (!sameTarget || input.clientSecret !== undefined) {
        await resetMcpSignIn(env, saved.id, saved.transport.type === 'http' || saved.transport.type === 'sse' ? saved.transport.signIn : undefined, input.clientSecret ?? null);
      }
      return ok(mcpConnectionView(await noteSignIn(saved)));
    } catch (error) {
      if (error instanceof McpConnectionNotFoundError || error instanceof ProjectMcpGrantNotFoundError) return err(errors.McpNotFound({ resource: error instanceof ProjectMcpGrantNotFoundError ? 'grant' : 'connection', id: error.connectionId }));
      if (error instanceof McpConnectionRevisionConflictError || error instanceof ProjectMcpGrantRevisionConflictError) return err(errors.McpRevisionConflict({ resource: error.connectionId, expected: error.expected, actual: error.actual }));
      if (error instanceof McpConnectionValidationError) return err(errors.McpInvalid({ field: error.field, message: error.message }));
      return err(errors.OperationFailed({ operation: 'updateConnection', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const setConnectionEnabled = server.implement(setMcpConnectionEnabledContract).handler(async ({ input, errors }) => {
    try {
      const current = await connection(input.scope, input.connectionId);
      return ok(mcpConnectionView(await acrossRelease(() => owned(input.scope).store.setEnabled(current.principalId, input.connectionId, input.expectedRevision, input.enabled))));
    } catch (error) {
      if (error instanceof McpConnectionNotFoundError) return err(errors.McpNotFound({ resource: 'connection', id: error.connectionId }));
      if (error instanceof McpConnectionRevisionConflictError) return err(errors.McpRevisionConflict({ resource: error.connectionId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'setEnabled', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const deleteConnection = server.implement(deleteMcpConnectionContract).handler(async ({ input, errors }) => {
    try {
      const current = await connection(input.scope, input.connectionId); if (current.transport.type === 'composio') throw new Error('Use plugin disconnect for Composio connections');
      const deleted = await owned(input.scope).store.delete(current.principalId, input.connectionId, input.expectedRevision);
      await vault.deleteMcpOAuth(input.connectionId);
      return ok({ connectionId: input.connectionId, deleted });
    } catch (error) {
      if (error instanceof McpConnectionNotFoundError || error instanceof ProjectMcpGrantNotFoundError) return err(errors.McpNotFound({ resource: error instanceof ProjectMcpGrantNotFoundError ? 'grant' : 'connection', id: error.connectionId }));
      if (error instanceof McpConnectionRevisionConflictError || error instanceof ProjectMcpGrantRevisionConflictError) return err(errors.McpRevisionConflict({ resource: error.connectionId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'deleteConnection', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const connectionStatus = server.implement(getMcpConnectionStatusContract).handler(async ({ input, errors }) => {
    try {
      return ok(mcpConnectionView(await connection(input.scope, input.connectionId)));
    } catch (error) {
      if (error instanceof McpConnectionNotFoundError || error instanceof ProjectMcpGrantNotFoundError) return err(errors.McpNotFound({ resource: error instanceof ProjectMcpGrantNotFoundError ? 'grant' : 'connection', id: error.connectionId }));
      return err(errors.OperationFailed({ operation: 'connectionStatus', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const signIn = server.implement(signInMcpConnectionContract).handler(async ({ input, errors }) => {
    try {
      const current = await connection(input.scope, input.connectionId);
      if (current.transport.type !== 'http' && current.transport.type !== 'sse') throw new McpConnectionValidationError('transport', 'Only Streamable HTTP and SSE plugins sign in');
      if (!current.enabled) throw new McpConnectionValidationError('enabled', 'Enable the plugin before signing in');
      return ok({ authorizationUrl: await startMcpSignIn(env, current.id, current.transport.url) });
    } catch (error) {
      if (error instanceof McpConnectionNotFoundError) return err(errors.McpNotFound({ resource: 'connection', id: error.connectionId }));
      if (error instanceof McpConnectionValidationError) return err(errors.McpInvalid({ field: error.field, message: error.message }));
      return err(errors.OperationFailed({ operation: 'signIn', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  /** Starts the draft on its machine and lists its tools, through the relay: the machine claims the test by its id
   * (`runtime.mcp.test`) and starts the server without its secret bindings. Nothing is saved. */
  const testConnection = server.implement(testMcpConnectionContract).handler(async ({ input, errors }) => {
    try {
      const draft = input.connection as McpConnectionDraft;
      if (draft.target.kind !== 'machine') throw new McpConnectionValidationError('target', 'A test starts the server on the machine it runs on: pick one');
      const { machineId } = draft.target;
      const [machine, reports] = await Promise.all([accountObject(env.FLEET_CATALOG, userId).getMachine(machineId), accountObject(env.TENANT_RELEASES, userId).machineReports()]);
      if (!machine) throw new McpConnectionValidationError('target', `No machine ${machineId} is in this team`);
      if (input.scope === 'team' ? machine.owner !== undefined : machine.owner !== principalId) {
        throw new McpConnectionValidationError('target', input.scope === 'team' ? `${machine.label} isn’t a team machine: a team server runs on a team machine` : `${machine.label} isn’t yours: a server of your own runs on one of your machines`);
      }
      if (machine.state !== 'online' || machine.desiredState !== 'online') return err(errors.McpHostOffline({ connectionId: draft.id, machineId, reason: `Unavailable: ${machine.label} is offline` }));
      if (!reports[machineId]?.features.includes(MCP_TEST_FEATURE)) throw new Error(`${machine.label} runs a GitSpace release that can’t test servers: update it, then test again`);
      const { transport } = draft;
      const start = transport.type === 'stdio' ? { type: 'stdio' as const, command: transport.command, args: transport.args, cwd: transport.cwd } : { type: transport.type, url: transport.url };
      const callId = crypto.randomUUID();
      await acrossRelease(() => teamConnections.queueTest(callId, machineId, { start, timeoutMs: draft.timeoutMs }));
      try {
        const response = await dispatchRuntimeMcpTest(env, { machineId, body: JSON.stringify({ callId }), signal: AbortSignal.timeout(draft.timeoutMs + 30_000) });
        const result = RuntimeMcpHostResultSchema.safeParse(await response.json().catch(() => null));
        if (!result.success) throw new Error(`${machine.label} answered ${response.status} ${response.statusText}`);
        if ('error' in result.data) throw new Error(result.data.error);
        return ok({ tools: z.array(z.object({ name: z.string(), description: z.string().nullable() })).parse(result.data.value) });
      } finally {
        await teamConnections.dropTest(callId);
      }
    } catch (error) {
      if (error instanceof McpConnectionValidationError) return err(errors.McpInvalid({ field: error.field, message: error.message }));
      return err(errors.OperationFailed({ operation: 'testConnection', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const assistantPlugins = server.implement(getAssistantPluginsContract).handler(async ({ errors }) => {
    try { return ok({ kept: await acrossRelease(() => principalObject(env.USER_MCP_CONNECTIONS, principalId).keptFromAssistant()) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read which plugins your personal agent uses', message: error instanceof Error ? error.message : String(error) })); }
  });
  const setAssistantPlugin = server.implement(setAssistantPluginContract).handler(async ({ input, errors }) => {
    try { return ok({ kept: await acrossRelease(() => principalObject(env.USER_MCP_CONNECTIONS, principalId).letAssistantUse(principalId, input.connectionId, input.on)) }); }
    catch (error) {
      if (error instanceof Error && error.name === 'McpConnectionNotFoundError') return err(errors.McpNotFound({ resource: 'connection', id: input.connectionId }));
      return err(errors.OperationFailed({ operation: 'change which plugins your personal agent uses', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const listGrants = server.implement(listProjectMcpGrantsContract).handler(async ({ input, errors }) => {
    try {
      const authority = await project(input.projectId);
      const { project: granted, own } = await acrossRelease(() => authority.connectionGrants([principalId]));
      if (own.length === 0) return ok(granted.map(projectMcpGrantView));
      // The caller's own setting stands in for the project's grant of the same id, unless that one is a team connection's.
      const team = new Set((await teamConnections.list(userId, 'team')).map(({ id }) => id));
      const theirs = own.filter(({ connectionId }) => !team.has(connectionId));
      return ok([...granted.filter(({ connectionId }) => !theirs.some((grant) => grant.connectionId === connectionId)), ...theirs].map(projectMcpGrantView));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'listGrants', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const listOwnGrants = server.implement(listOwnMcpGrantsContract).handler(async ({ input, errors }) => {
    try {
      const authority = await project(input.projectId);
      return ok((await acrossRelease(() => authority.connectionGrants([principalId]))).own.map(projectMcpGrantView));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'listOwnGrants', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  /** Turning a team connection on in a project is `connections.edit` there, with no account action; the caller's own takes
   * only being in the project, so `scope` `personal` finds no connection but theirs (`procedurePolicyFor` asked nothing
   * more). Turning on a server pinned to a machine that is offline needs `confirmOffline`: until the machine is back its
   * tools are listed and its calls refused. */
  const putGrant = server.implement(putProjectMcpGrantContract).handler(async ({ input, errors }) => {
    try {
      const { connectionId, projectSpaceEnabled, workspacesEnabled, expectedRevision } = input;
      const [own, team] = await Promise.all([input.scope === 'team' ? null : connections.get(principalId, connectionId), input.scope === 'personal' ? null : teamConnections.get(userId, connectionId)]);
      const found = own?.scope === 'personal' ? own : team?.scope === 'team' ? team : null;
      if (!found) throw new McpConnectionNotFoundError(connectionId);
      if (input.enabled && input.confirmOffline !== true && found.target.kind === 'machine') {
        const machineId = found.target.machineId;
        const machine = await accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).getMachine(machineId);
        if (!machine || machine.state !== 'online' || machine.desiredState !== 'online') return err(errors.McpHostOffline({ connectionId: found.id, machineId, reason: `Unavailable: ${machine?.label ?? machineId} is offline` }));
      }
      const authority = await project(input.projectId);
      return ok(projectMcpGrantView(found.scope === 'personal'
        ? await acrossRelease(() => authority.putOwnMcpGrant({ principalId, connectionId, projectSpaceEnabled: input.enabled && projectSpaceEnabled, workspacesEnabled: input.enabled && workspacesEnabled, expectedRevision }))
        : await authority.putMcpGrant({ connectionId, enabled: input.enabled, projectSpaceEnabled, workspacesEnabled, expectedRevision, createdBy: principalId })));
    } catch (error) {
      if (error instanceof McpConnectionNotFoundError || error instanceof ProjectMcpGrantNotFoundError) return err(errors.McpNotFound({ resource: error instanceof ProjectMcpGrantNotFoundError ? 'grant' : 'connection', id: error.connectionId }));
      if (error instanceof McpConnectionRevisionConflictError || error instanceof ProjectMcpGrantRevisionConflictError) return err(errors.McpRevisionConflict({ resource: error.connectionId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'putGrant', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  /** Forgets a grant. The caller's own, once they set it here, is turned off instead: what the project says of it would
   * decide again. */
  const deleteGrant = server.implement(deleteProjectMcpGrantContract).handler(async ({ input, errors }) => {
    try {
      const { projectId, connectionId, expectedRevision } = input;
      const authority = await project(projectId);
      const { own } = await acrossRelease(() => authority.connectionGrants([principalId]));
      if (own.some((grant) => grant.connectionId === connectionId) && (await connections.get(principalId, connectionId))?.scope === 'personal') {
        await authority.putOwnMcpGrant({ principalId, connectionId, projectSpaceEnabled: false, workspacesEnabled: false, expectedRevision });
        return ok({ projectId, connectionId, deleted: true });
      }
      return ok({ projectId, connectionId, deleted: await authority.deleteMcpGrant(connectionId, expectedRevision) });
    } catch (error) {
      if (error instanceof McpConnectionNotFoundError || error instanceof ProjectMcpGrantNotFoundError) return err(errors.McpNotFound({ resource: error instanceof ProjectMcpGrantNotFoundError ? 'grant' : 'connection', id: error.connectionId }));
      if (error instanceof McpConnectionRevisionConflictError || error instanceof ProjectMcpGrantRevisionConflictError) return err(errors.McpRevisionConflict({ resource: error.connectionId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'deleteGrant', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const discover = server.implement(discoverProjectMcpToolsContract).handler(async ({ input, errors }) => {
    try {
      const canonical = await project(input.projectId);
      const identity = RuntimeIdentitySchema.parse({ projectId: input.projectId, workspaceId: input.projectId });
      const { authority } = await requireRuntimeAccess(env, userId, deviceId, viewer, identity, 'rpc.write');
      const [all, grants] = await Promise.all([listOwnAndTeam(), acrossRelease(() => canonical.connectionGrants([principalId]))]);
      const on = all.filter((connection) => { const grant = connectionGrant(grants, connection); return connection.enabled && grant?.enabled === true && grant.projectSpaceEnabled; });
      const enabled = on.filter((connection, index) => on.findIndex(other => other.id === connection.id) === index).sort((left, right) => left.id.localeCompare(right.id));
      const one = input.tool, wanted = one?.connectionId ?? input.connectionId;
      const selected = wanted === undefined ? enabled : enabled.filter(connection => connection.id === wanted);
      if (one !== undefined && selected.length === 0) throw new Error(`Connection ${one.connectionId} is not turned on in this project's space`);
      const discovered = [];
      for (const [index, connection] of selected.entries()) {
        const result = RuntimeToolResultSchema.parse(await authority.runtimeDiscoverMcp({ ...identity, requestId: `${input.requestId}:${index}`, principalId, args: one ?? { connectionId: connection.id } }));
        if (result.status === 'failed') throw new Error(result.error.message);
        if (result.status === 'interrupted') throw new Error('MCP discovery was interrupted; its effect outcome is uncertain');
        const answer = RuntimeJsonSchema.parse(JSON.parse(result.content.filter(part => part.type === 'text').map(part => part.text).join('\n')));
        // A connection's listing is each tool's name and short description; one tool asked for by name is its whole
        // descriptor (`discoveredMcpTools`).
        const tools = z.array(z.object({ name: z.string(), description: z.string().nullish(), inputSchema: z.record(z.string(), RuntimeJsonSchema).optional(), outputSchema: z.record(z.string(), RuntimeJsonSchema).optional(), annotations: z.object({ readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional(), idempotentHint: z.boolean().optional(), openWorldHint: z.boolean().optional() }).optional() })).parse(one === undefined ? answer : [answer]);
        for (const tool of tools) discovered.push({ connectionId: connection.id, connectionLabel: connection.label, serverName: connection.id, name: tool.name, ompToolName: `${connection.id}.${tool.name}`, description: tool.description ?? null, inputSchema: tool.inputSchema ?? null, outputSchema: tool.outputSchema ?? null, readOnly: tool.annotations?.readOnlyHint ?? null, destructive: tool.annotations?.destructiveHint ?? null, idempotent: tool.annotations?.idempotentHint ?? null, openWorld: tool.annotations?.openWorldHint ?? null });
      }
      return ok(discovered);
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'discover MCP tools', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const catalog = server.implement(listComposioPluginCatalogContract).handler(async ({ errors }) => {
    try {
      return ok(await (await gateway()).catalog());
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'catalog', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  /** Starts a Composio authorization for `owner`'s connections (the caller, or the account for the team's) whose browser
   * return lands on the signed `/v1/mcp/composio/callback`. */
  const startComposioAuthorization = async (owner: string, toolkit: string) => {
    const state = crypto.randomUUID();
    const accountApiKey = await vault.getProviderSecret('composio');
    const callback = new URL('/v1/mcp/composio/callback', origin);
    callback.searchParams.set('principal', owner);
    callback.searchParams.set('gitspace_state', state);
    callback.searchParams.set('signature', await signComposioState(env, owner, state, accountApiKey));
    const authorization = await new ComposioPluginGateway(env, accountApiKey).authorize(owner, toolkit, callback.toString());
    return { ...authorization, state, expiresAt: new Date(Date.now() + 600_000).toISOString() };
  };
  const authorize = server.implement(authorizeComposioPluginContract).handler(async ({ input, errors }) => {
    try {
      const toolkit = input.toolkit.trim().toLowerCase(); const label = input.label.trim(); if (!toolkit || !label) throw new McpConnectionValidationError('toolkit', 'Choose a plugin and provide an account label');
      const { owner, store } = owned(input.scope);
      const authorization = await startComposioAuthorization(owner, toolkit);
      const saved = await store.createComposio(owner, input.scope, { id: `composio-${toolkit.slice(0, 80)}-${crypto.randomUUID().slice(0, 8)}`, label, toolkit, connectedAccountId: authorization.connectedAccountId, state: authorization.state, expiresAt: authorization.expiresAt, ...(input.groups === undefined ? {} : { groups: input.groups }) });
      return ok({ connection: mcpConnectionView(saved), redirectUrl: authorization.redirectUrl });
    } catch (error) {
      if (error instanceof McpConnectionValidationError) return err(errors.McpInvalid({ field: error.field, message: error.message }));
      return err(errors.OperationFailed({ operation: 'authorize', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const reconnect = server.implement(reconnectComposioPluginContract).handler(async ({ input, errors }) => {
    try {
      const current = await composioConnection(input.scope, input.connectionId);
      const authorization = await startComposioAuthorization(current.principalId, current.transport.toolkit);
      const saved = await owned(input.scope).store.startComposioReconnect(current.principalId, { connectionId: current.id, connectedAccountId: authorization.connectedAccountId, state: authorization.state, expiresAt: authorization.expiresAt });
      return ok({ connection: mcpConnectionView(saved), redirectUrl: authorization.redirectUrl });
    } catch (error) {
      if (error instanceof McpConnectionNotFoundError) return err(errors.McpNotFound({ resource: 'connection', id: error.connectionId }));
      return err(errors.OperationFailed({ operation: 'reconnect', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const refresh = server.implement(refreshComposioPluginContract).handler(async ({ input, errors }) => {
    try {
      const current = await composioConnection(input.scope, input.connectionId); const status = await (await gateway()).status(current.transport.connectedAccountId); return ok(mcpConnectionView(await owned(input.scope).store.updateComposioStatus(current.principalId, input.connectionId, status.status, status.message)));
    } catch (error) {
      if (error instanceof McpConnectionNotFoundError || error instanceof ProjectMcpGrantNotFoundError) return err(errors.McpNotFound({ resource: error instanceof ProjectMcpGrantNotFoundError ? 'grant' : 'connection', id: error.connectionId }));
      return err(errors.OperationFailed({ operation: 'refresh', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const tools = server.implement(listComposioPluginToolsContract).handler(async ({ input, errors }) => {
    try {
      const current = await composioConnection(input.scope, input.connectionId); return ok(await (await gateway()).tools(current.transport.toolkit));
    } catch (error) {
      if (error instanceof McpConnectionNotFoundError || error instanceof ProjectMcpGrantNotFoundError) return err(errors.McpNotFound({ resource: error instanceof ProjectMcpGrantNotFoundError ? 'grant' : 'connection', id: error.connectionId }));
      return err(errors.OperationFailed({ operation: 'tools', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const updateTools = server.implement(updateComposioPluginToolsContract).handler(async ({ input, errors }) => {
    try {
      const current = await composioConnection(input.scope, input.connectionId);
      const toolPolicy = validateComposioToolPolicy(input.toolPolicy, await (await gateway()).tools(current.transport.toolkit));
      return ok(mcpConnectionView(await owned(input.scope).store.updateComposioTools(current.principalId, input.connectionId, input.expectedRevision, toolPolicy)));
    } catch (error) {
      if (error instanceof McpConnectionNotFoundError || error instanceof ProjectMcpGrantNotFoundError) return err(errors.McpNotFound({ resource: error instanceof ProjectMcpGrantNotFoundError ? 'grant' : 'connection', id: error.connectionId }));
      if (error instanceof McpConnectionRevisionConflictError || error instanceof ProjectMcpGrantRevisionConflictError) return err(errors.McpRevisionConflict({ resource: error.connectionId, expected: error.expected, actual: error.actual }));
      if (error instanceof McpConnectionValidationError) return err(errors.McpInvalid({ field: error.field, message: error.message }));
      return err(errors.OperationFailed({ operation: 'updateTools', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const disconnect = server.implement(disconnectComposioPluginContract).handler(async ({ input, errors }) => {
    try {
      const current = await composioConnection(input.scope, input.connectionId); if (current.revision !== input.expectedRevision) throw new McpConnectionRevisionConflictError(input.connectionId, input.expectedRevision, current.revision); await (await gateway()).disconnect(current.transport.connectedAccountId); return ok({ connectionId: input.connectionId, deleted: await owned(input.scope).store.delete(current.principalId, input.connectionId, input.expectedRevision) });
    } catch (error) {
      if (error instanceof McpConnectionNotFoundError || error instanceof ProjectMcpGrantNotFoundError) return err(errors.McpNotFound({ resource: error instanceof ProjectMcpGrantNotFoundError ? 'grant' : 'connection', id: error.connectionId }));
      if (error instanceof McpConnectionRevisionConflictError || error instanceof ProjectMcpGrantRevisionConflictError) return err(errors.McpRevisionConflict({ resource: error.connectionId, expected: error.expected, actual: error.actual }));
      return err(errors.OperationFailed({ operation: 'disconnect', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const automations = (projectId: string) => accountObject(env.PROJECT_AUTOMATIONS, `${userId}:${projectId}`);
  /** The person who connected this device, as a run's `requested_by` names them. */
  const person = async () => {
    const { profile } = await principalObject(env.USER_SETTINGS, principalId).get(deviceId);
    return profile.displayName.trim() || profile.handle || 'a person';
  };
  const failure = (error: unknown) => error instanceof Error ? error.message : String(error);
  const listAutomations = server.implement(listAutomationsContract).handler(async ({ input, errors }) => {
    try {
      const authority = await project(input.projectId);
      const [listed, bot, summary] = await Promise.all([automations(input.projectId).list(input.projectId), accountObject(env.GITHUB_APP, userId).botHandle(), authority.getProject()]);
      const reference = summary?.repositoryReference ?? null;
      const repository = reference === null ? null : githubRepositoryOf(reference);
      return ok({ ...listed, github: { repository, bot } });
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'listAutomations', message: failure(error) }));
    }
  });
  const createAutomation = server.implement(createAutomationContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const outcome = await automations(input.projectId).create({ ...input, by: { principalId, name: await person() } });
      if (outcome.status === 'ok') return ok(outcome.value);
      const refused = outcome.failure;
      return err(refused.kind === 'invalid' ? errors.AutomationInvalid({ field: refused.field, message: refused.message }) : errors.OperationFailed({ operation: 'createAutomation', message: automationFailureMessage(refused) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'createAutomation', message: failure(error) }));
    }
  });
  /** Closes the card with which an agent of `place` asked for what was just decided here, as the caller's answer: it
   * no longer waits on the board, and the conversation hears `text`. The decision stands even when this fails. */
  const settleCard = async (place: { projectId: string; workspaceId: string }, card: string, approved: boolean, text: string) => {
    try {
      await acrossRelease(async () => accountObject(env.SPACE_AUTHORITY, `${userId}:${place.workspaceId}`).runtimeProposalDecided(place, { card, approved, text, starter: { principalId, via: null, deviceId: null } }));
    } catch (error) {
      console.error(JSON.stringify({ event: 'proposal_decision_untold', workspaceId: place.workspaceId, card, message: failure(error) }));
    }
  };
  /** An automation as it waits for a person, null when it waits for nobody. */
  const proposalOf = async ({ projectId, automationId }: { projectId: string; automationId: string }) =>
    (await automations(projectId).list(projectId)).automations.find(({ id, proposal }) => id === automationId && proposal !== null) ?? null;
  const settleAutomationCard = ({ id, projectId, name, proposal }: AutomationView, approved: boolean, said: string) =>
    // The project agent's conversations are its base workspace's, whose id is the project's.
    settleCard({ projectId, workspaceId: proposal?.by?.workspaceId ?? projectId }, `space-automation:${id}:`, approved, `Codemode automation "${name}" ${said}.`);
  const updateAutomation = server.implement(updateAutomationContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const proposed = await proposalOf(input), by = await person();
      const outcome = await automations(input.projectId).update({ ...input, by: { principalId, name: by } });
      if (outcome.status === 'ok') {
        // A change saved by somebody who may not switch it on goes on waiting.
        if (proposed && outcome.value.proposal === null) await settleAutomationCard(proposed, true, `edited by ${by} and saved, ${outcome.value.enabled ? 'on' : 'off'}: method "list" shows it as it is now`);
        return ok(outcome.value);
      }
      const refused = outcome.failure;
      if (refused.kind === 'invalid') return err(errors.AutomationInvalid({ field: refused.field, message: refused.message }));
      if (refused.kind === 'notFound') return err(errors.AutomationNotFound({ projectId: input.projectId, automationId: refused.automationId }));
      return err(errors.OperationFailed({ operation: 'updateAutomation', message: automationFailureMessage(refused) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'updateAutomation', message: failure(error) }));
    }
  });
  const deleteAutomation = server.implement(deleteAutomationContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const proposed = await proposalOf(input);
      const outcome = await automations(input.projectId).delete(input);
      if (outcome.status === 'ok') {
        if (proposed) await settleAutomationCard(proposed, false, `proposal was declined by ${await person()}`);
        return ok(outcome.value);
      }
      const refused = outcome.failure;
      return err(refused.kind === 'notFound' ? errors.AutomationNotFound({ projectId: input.projectId, automationId: refused.automationId }) : errors.OperationFailed({ operation: 'deleteAutomation', message: automationFailureMessage(refused) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'deleteAutomation', message: failure(error) }));
    }
  });
  const approveAutomation = server.implement(approveAutomationContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const proposed = await proposalOf(input), by = await person();
      const outcome = await automations(input.projectId).approve({ ...input, by: { principalId, name: by } });
      if (outcome.status === 'ok') {
        if (proposed) await settleAutomationCard(proposed, true, `approved and switched on by ${by}`);
        return ok(outcome.value);
      }
      const refused = outcome.failure;
      if (refused.kind === 'invalid') return err(errors.AutomationInvalid({ field: refused.field, message: refused.message }));
      if (refused.kind === 'notFound') return err(errors.AutomationNotFound({ projectId: input.projectId, automationId: refused.automationId }));
      return err(errors.OperationFailed({ operation: 'approveAutomation', message: automationFailureMessage(refused) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'approveAutomation', message: failure(error) }));
    }
  });
  const settlePausedAutomation = server.implement(settlePausedAutomationContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const by = { principalId, name: await person() };
      const outcome = await acrossRelease<AutomationOutcome<AutomationView>>(async () => automations(input.projectId).settlePaused({ ...input, by }));
      if (outcome.status === 'ok') return ok(outcome.value);
      const refused = outcome.failure;
      if (refused.kind === 'invalid') return err(errors.AutomationInvalid({ field: refused.field, message: refused.message }));
      if (refused.kind === 'notFound') return err(errors.AutomationNotFound({ projectId: input.projectId, automationId: refused.automationId }));
      return err(errors.OperationFailed({ operation: 'settlePausedAutomation', message: automationFailureMessage(refused) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'settlePausedAutomation', message: failure(error) }));
    }
  });
  const runAutomationNow = server.implement(runAutomationNowContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const outcome = await automations(input.projectId).runNow({ ...input, requestedBy: await person() });
      if (outcome.status === 'ok') return ok(outcome.value);
      const refused = outcome.failure;
      if (refused.kind === 'notFound') return err(errors.AutomationNotFound({ projectId: input.projectId, automationId: refused.automationId }));
      if (refused.kind === 'alreadyRunning') return err(errors.AutomationAlreadyRunning({ automationId: refused.automationId, runId: refused.runId }));
      return err(errors.OperationFailed({ operation: 'runAutomationNow', message: automationFailureMessage(refused) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'runAutomationNow', message: failure(error) }));
    }
  });
  const cancelAutomationRun = server.implement(cancelAutomationRunContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const outcome = await automations(input.projectId).cancelRun(input);
      if (outcome.status === 'ok') return ok(outcome.value);
      const refused = outcome.failure;
      return err(refused.kind === 'runNotFound' ? errors.RunNotFound({ projectId: input.projectId, runId: refused.runId }) : errors.OperationFailed({ operation: 'cancelAutomationRun', message: automationFailureMessage(refused) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'cancelAutomationRun', message: failure(error) }));
    }
  });
  const retryAutomationRun = server.implement(retryAutomationRunContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const outcome = await automations(input.projectId).retryRun({ ...input, requestedBy: await person() });
      if (outcome.status === 'ok') return ok(outcome.value);
      const refused = outcome.failure;
      if (refused.kind === 'runNotFound') return err(errors.RunNotFound({ projectId: input.projectId, runId: refused.runId }));
      if (refused.kind === 'notFound') return err(errors.AutomationNotFound({ projectId: input.projectId, automationId: refused.automationId }));
      if (refused.kind === 'invalid') return err(errors.AutomationInvalid({ field: refused.field, message: refused.message }));
      return err(errors.OperationFailed({ operation: 'retryAutomationRun', message: automationFailureMessage(refused) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'retryAutomationRun', message: failure(error) }));
    }
  });
  const automationRuns = server.implement(automationRunsContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const outcome = await automations(input.projectId).runs(input);
      if (outcome.status === 'ok') return ok(outcome.value);
      const refused = outcome.failure;
      return err(refused.kind === 'notFound' ? errors.AutomationNotFound({ projectId: input.projectId, automationId: refused.automationId }) : errors.OperationFailed({ operation: 'automationRuns', message: automationFailureMessage(refused) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'automationRuns', message: failure(error) }));
    }
  });
  const testAutomation = server.implement(testAutomationContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const outcome = await automations(input.projectId).testDraft({ ...input, requestedBy: await person() });
      if (outcome.status === 'ok') return ok(outcome.value);
      const refused = outcome.failure;
      return err(refused.kind === 'invalid' ? errors.AutomationInvalid({ field: refused.field, message: refused.message }) : errors.OperationFailed({ operation: 'testAutomation', message: automationFailureMessage(refused) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'testAutomation', message: failure(error) }));
    }
  });
  const automationEvents = server.implement(automationEventsContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId); return ok(await automations(input.projectId).recordedEvents({ projectId: input.projectId, limit: input.limit ?? 30 }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'automationEvents', message: failure(error) }));
    }
  });
  const automationAuthors = server.implement(automationAuthorsContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId); return ok(await automations(input.projectId).recordedAuthors(input));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'automationAuthors', message: failure(error) }));
    }
  });
  const runAutomationOnEvent = server.implement(runAutomationOnEventContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const outcome = await automations(input.projectId).runOnEvent({ ...input, requestedBy: await person() });
      if (outcome.status === 'ok') return ok(outcome.value);
      const refused = outcome.failure;
      if (refused.kind === 'invalid') return err(errors.AutomationInvalid({ field: refused.field, message: refused.message }));
      if (refused.kind === 'notFound') return err(errors.AutomationNotFound({ projectId: input.projectId, automationId: refused.automationId }));
      return err(errors.OperationFailed({ operation: 'runAutomationOnEvent', message: automationFailureMessage(refused) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'runAutomationOnEvent', message: failure(error) }));
    }
  });
  const linkAutomationSubject = server.implement(linkAutomationSubjectContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const outcome = await automations(input.projectId).link({ ...input, source: 'person', detail: await person() });
      if (outcome.status === 'ok') return ok(outcome.value);
      const refused = outcome.failure;
      return err(refused.kind === 'invalid' ? errors.AutomationInvalid({ field: refused.field, message: refused.message }) : errors.OperationFailed({ operation: 'linkAutomationSubject', message: automationFailureMessage(refused) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'linkAutomationSubject', message: failure(error) }));
    }
  });
  const unlinkAutomationSubject = server.implement(unlinkAutomationSubjectContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId); return ok({ projectId: input.projectId, unlinked: await automations(input.projectId).unlink(input) });
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'unlinkAutomationSubject', message: failure(error) }));
    }
  });
  const updateAutomationSettings = server.implement(updateAutomationSettingsContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId); return ok(await automations(input.projectId).updateSettings(input));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'updateAutomationSettings', message: failure(error) }));
    }
  });
  const automationsOverview = server.implement(automationsOverviewContract).handler(async ({ input, errors }) => {
    try {
      // Projects the GitHub App covered before the default automations existed get them on the first overview.
      await accountObject(env.GITHUB_APP, userId).provideAutomationDefaults()
        .catch((error: unknown) => console.error('Default automations were not added', { error }));
      return ok(await projects.automationOverview(viewer, input.limit ?? 50));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'automationsOverview', message: failure(error) }));
    }
  });
  const listAutomationExceptions = server.implement(listAutomationExceptionsContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId); return ok(await automations(input.projectId).exceptions(input.projectId));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'listAutomationExceptions', message: failure(error) }));
    }
  });
  const setAutomationException = server.implement(setAutomationExceptionContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const outcome = await automations(input.projectId).setException({ ...input, by: principalId });
      if (outcome.status === 'ok') return ok({ exception: outcome.value });
      const refused = outcome.failure;
      if (refused.kind === 'invalid') return err(errors.AutomationInvalid({ field: refused.field, message: refused.message }));
      if (refused.kind === 'notFound') return err(errors.AutomationNotFound({ projectId: input.projectId, automationId: refused.automationId }));
      return err(errors.OperationFailed({ operation: 'setAutomationException', message: automationFailureMessage(refused) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'setAutomationException', message: failure(error) }));
    }
  });
  const automationCodemodeChannels = server.implement(automationCodemodeChannelsContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      return ok(JSON.parse(await automations(input.projectId).codemodeChannelsJson(input)) as CodemodeChannelView[]);
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'automationCodemodeChannels', message: failure(error) }));
    }
  });
  const automationCodemodeReceipts = server.implement(automationCodemodeReceiptsContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      return ok(await automations(input.projectId).codemodeReceipts(input));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'automationCodemodeReceipts', message: failure(error) }));
    }
  });
  const resetAutomationCodemodeChannel = server.implement(resetAutomationCodemodeChannelContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      return ok({ reset: await automations(input.projectId).resetCodemodeChannel(input) });
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'resetAutomationCodemodeChannel', message: failure(error) }));
    }
  });
  const fireAutomationCodemodeTimer = server.implement(fireAutomationCodemodeTimerContract).handler(async ({ input, errors }) => {
    try {
      await project(input.projectId);
      const outcome = await automations(input.projectId).fireCodemodeTimerNow(input);
      if (outcome.status === 'ok') return ok({ receipt: outcome.value });
      const refused = outcome.failure;
      if (refused.kind === 'invalid') return err(errors.AutomationInvalid({ field: refused.field, message: refused.message }));
      if (refused.kind === 'notFound') return err(errors.AutomationNotFound({ projectId: input.projectId, automationId: refused.automationId }));
      return err(errors.OperationFailed({ operation: 'fireAutomationCodemodeTimer', message: automationFailureMessage(refused) }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'fireAutomationCodemodeTimer', message: failure(error) }));
    }
  });
  /** The object of a workspace whose Space API the caller asks for, and its ids. Refused unless the project they name, and
   * are in, is the workspace's own. */
  const spaceIn = async ({ projectId, spaceId }: { projectId: string; spaceId: string }) => {
    const authority = await project(projectId);
    if (spaceId !== projectId && await authority.getWorkspace(spaceId) === null) throw new Error('No workspace of this project is at this address');
    return { space: accountObject(env.SPACE_AUTHORITY, `${userId}:${spaceId}`), id: { projectId, workspaceId: spaceId } };
  };
  const spaceApiBaseOrigin = origin.replace(/\/+$/u, '');
  const spaceApiUrls = (spaceId: string) => ({
    apiUrl: `${spaceApiBaseOrigin}/api/spaces/${encodeURIComponent(spaceId)}/api`,
    oidcDiscoveryUrl: `${spaceApiBaseOrigin}/api/spaces/${encodeURIComponent(spaceId)}/.well-known/openid-configuration`,
    oidcTokenUrl: `${spaceApiBaseOrigin}/api/spaces/${encodeURIComponent(spaceId)}/oidc/token`,
  });
  const spaceApiGet = server.implement(spaceApiGetContract).handler(async ({ input, errors }) => {
    try {
      const { space, id } = await spaceIn(input);
      const [viewJson, receipts] = await Promise.all([space.spaceApiView(id), space.spaceApiReceipts(id, 20)]);
      const view = JSON.parse(viewJson) as SpaceApiView;
      return ok({ view, receipts, ...spaceApiUrls(input.spaceId) });
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'spaceApiGet', message: failure(error) }));
    }
  });
  const spaceApiApprove = server.implement(spaceApiApproveContract).handler(async ({ input, errors }) => {
    try {
      const { space, id } = await spaceIn(input);
      const approvedBy = await person();
      const view = JSON.parse(await space.spaceApiApprove(id, { versionHash: input.versionHash, approvedBy })) as SpaceApiView;
      await settleCard(id, 'space-api:', true, `Space API approved and activated (${input.versionHash}) by ${approvedBy}. Endpoint: ${spaceApiUrls(input.spaceId).apiUrl}.`);
      return ok(view);
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'spaceApiApprove', message: failure(error) }));
    }
  });
  const spaceApiDecline = server.implement(spaceApiDeclineContract).handler(async ({ input, errors }) => {
    try {
      const { space, id } = await spaceIn(input);
      const view = JSON.parse(await space.spaceApiDecline(id)) as SpaceApiView;
      await settleCard(id, 'space-api:', false, `Space API proposal was declined by ${await person()}.`);
      return ok(view);
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'spaceApiDecline', message: failure(error) }));
    }
  });
  const spaceApiSave = server.implement(spaceApiSaveContract).handler(async ({ input, errors }) => {
    try {
      const { space, id } = await spaceIn(input);
      const approvedBy = await person();
      const view = JSON.parse(await space.spaceApiSaveDirect(id, { draft: input.draft, approvedBy })) as SpaceApiView;
      await settleCard(id, 'space-api:', true, `${approvedBy} saved and activated a Space API of their own for this workspace. Read it with method "get" before you build on it.`);
      return ok(view);
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'spaceApiSave', message: failure(error) }));
    }
  });
  const spaceApiDisable = server.implement(spaceApiDisableContract).handler(async ({ input, errors }) => {
    try {
      const { space, id } = await spaceIn(input);
      const view = JSON.parse(await space.spaceApiDisable(id)) as SpaceApiView;
      return ok(view);
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'spaceApiDisable', message: failure(error) }));
    }
  });
  const spaceApiCall = server.implement(spaceApiCallContract).handler(async ({ input: { app, route, method, body, ...place }, errors }) => {
    try {
      const { space, id } = await spaceIn(place);
      const request: SpaceApiInvokeRequest = {
        route, method, app, ...(body === undefined ? {} : { body }), caller: { kind: 'person', subject: deviceId },
        asker: { principalId: viewer.principalId, accountRole: viewer.accountRole, prompts: false, administers: false, scope },
      };
      const answer: SpaceApiInvokeResult = JSON.parse(await space.spaceApiInvoke(id, JSON.stringify(request)));
      const { status, from, workspaces } = answer;
      return ok({ status, body: answer.body, from: [...from], ...(workspaces ? { workspaces: { projects: [...workspaces.projects], lastMessages: workspaces.lastMessages } } : {}) });
    } catch (error) {
      return err(errors.OperationFailed({ operation: `call ${route}`, message: failure(error) }));
    }
  });
  const spaceApiAct = server.implement(spaceApiActContract).handler(async ({ input: { app, act, ...place }, errors }) => {
    try {
      const { space, id } = await spaceIn(place);
      const { enabled, active } = SpaceApiViewSchema.parse(JSON.parse(await space.spaceApiView(id)));
      const caller = await clientCaller(env, deviceId);
      if (caller.status === 'error') return err(errors.OperationFailed({ operation: `do ${act.act}`, message: caller.error.message }));
      return ok(await performAppAct(env, caller.value, await person(), app, id, AppActSchema.parse(act), enabled ? active?.allow : undefined));
    } catch (error) {
      return err(errors.OperationFailed({ operation: `do ${act.act}`, message: failure(error) }));
    }
  });
  const spaceApiTest = server.implement(spaceApiTestContract).handler(async ({ input, errors }) => {
    try {
      const { space, id } = await spaceIn(input);
      const result = JSON.parse(await space.spaceApiTest(
        id,
        JSON.stringify({ draft: input.draft, request: input.request, ...(input.shadowState === undefined ? {} : { shadowState: input.shadowState }) }),
      )) as SpaceApiDryRunResponse;
      return ok(result);
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'spaceApiTest', message: failure(error) }));
    }
  });
  const spaceApiResetChannel = server.implement(spaceApiResetChannelContract).handler(async ({ input, errors }) => {
    try {
      const { space, id } = await spaceIn(input);
      const reset = await space.spaceApiResetChannel(id, input.channel);
      return ok({ reset });
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'spaceApiResetChannel', message: failure(error) }));
    }
  });
  const spaceApiMintOidcToken = server.implement(spaceApiMintOidcTokenContract).handler(async ({ input, errors }) => {
    try {
      const { space, id } = await spaceIn(input);
      const grant = await space.spaceApiMintOidcToken(
        id,
        { issuer: spaceApiBaseOrigin, subject: `workspace:${input.spaceId}:service:${input.subject}`, ...(input.ttlSeconds === undefined ? {} : { ttlSeconds: input.ttlSeconds }) },
      );
      const { apiUrl, oidcDiscoveryUrl } = spaceApiUrls(input.spaceId);
      return ok({ ...grant, apiUrl, oidcDiscoveryUrl });
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'spaceApiMintOidcToken', message: failure(error) }));
    }
  });
  const spaceApiRotateOidcKeys = server.implement(spaceApiRotateOidcKeysContract).handler(async ({ input, errors }) => {
    try {
      const { space, id } = await spaceIn(input);
      const jwks = await space.spaceApiRotateOidcKeys(id);
      return ok({ keyCount: jwks.keys.length });
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'spaceApiRotateOidcKeys', message: failure(error) }));
    }
  });
  const people = secretPeopleProcedures(env, userId, viewer);
  return {
    secrets: {
      list: listSecrets, put: putSecret, delete: deleteSecret,
      account: { list: listAccountSecrets, put: putAccountSecret, delete: deleteAccountSecret, grant: grantAccountSecret, revoke: revokeAccountSecret },
      rule: { get: getSecretRule, set: setSecretRule },
      personal: { list: listPersonalSecrets, set: setPersonalSecret, delete: deletePersonalSecret, rule: { set: setPersonalSecretRule }, ...people.personal },
      bot: { list: listBotSecrets, set: setBotSecret, delete: deleteBotSecret, rule: { set: setBotSecretRule } },
      asks: { list: listSecretAsks, set: setSecretAsk, delete: deleteSecretAsk, rule: { set: setSecretAskRule }, ...people.asks },
      uses: people.uses,
    },
    configuration: { values: { get: getValues, put: putValue, delete: deleteValue } },
    skills: { list: listSkills, update: updateSkill, library: skillLibrary, read: readSkill, create: createSkill, edit: editSkill, configure: configureSkill, assign: assignSkill, delete: deleteSkill },
    automations: { list: listAutomations, create: createAutomation, update: updateAutomation, delete: deleteAutomation, approve: approveAutomation, settlePaused: settlePausedAutomation, runNow: runAutomationNow, cancelRun: cancelAutomationRun, retryRun: retryAutomationRun, runs: automationRuns, test: testAutomation, events: automationEvents, authors: automationAuthors, runOnEvent: runAutomationOnEvent, link: linkAutomationSubject, unlink: unlinkAutomationSubject, updateSettings: updateAutomationSettings, overview: automationsOverview, exceptions: { list: listAutomationExceptions, set: setAutomationException }, codemodeChannels: automationCodemodeChannels, codemodeReceipts: automationCodemodeReceipts, resetCodemodeChannel: resetAutomationCodemodeChannel, fireCodemodeTimer: fireAutomationCodemodeTimer },
    spaceApi: { get: spaceApiGet, approve: spaceApiApprove, decline: spaceApiDecline, save: spaceApiSave, disable: spaceApiDisable, test: spaceApiTest, call: spaceApiCall, act: spaceApiAct, resetChannel: spaceApiResetChannel, mintOidcToken: spaceApiMintOidcToken, rotateOidcKeys: spaceApiRotateOidcKeys },
    mcp: { discover, connections: { list: listConnections, create: createConnection, update: updateConnection, setEnabled: setConnectionEnabled, delete: deleteConnection, status: connectionStatus, signIn, test: testConnection }, assistant: { get: assistantPlugins, set: setAssistantPlugin }, grants: { list: listGrants, own: listOwnGrants, put: putGrant, delete: deleteGrant }, composio: { catalog, authorize, reconnect, refresh, tools, updateTools, disconnect } },
  };
}
