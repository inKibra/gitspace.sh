import { accountObject, personalObjectName, principalObject } from './account-objects.js';
import { ASLEEP, ASLEEP_CODE, isAsleep } from './asleep.js';
import { accountRpcAuthority, rpcCallTarget } from '@gitspace/protocol/account-rpc';
import { DEVICE_AUTHORITY_UNAVAILABLE, DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE, deviceAuthority, withDeviceAuthority, type DeviceVerdict, type DeviceVerifier } from './device-authority.js';
import { AgentIncidentChangeSchema } from '@gitspace/protocol-agent';
import { GhostAskResultSchema, RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import { personModelProcedures, teamInferenceProcedures } from './account-inference-rpc.js';
import { requireVisibleWorkspace } from './runtime-access.js';
import { MachineDiscardRequired } from '@gitspace/protocol/machine-discard';
import {
  credentialProtocolBase64, deviceCanAdminister, deviceHasCapability, requiredAdministrativeCapability, requiredCapability, requiresImageSelectionControl, requiresOperatorDecision, RPC_DEVICE_HEADER, verifyDeviceGrantRecord,
  parseRuntimeSettings, runtimeSettingsView, GITSPACE_SOURCE_PROJECT_ROLE, type RuntimeConfigDocument,
  scopeAllowsProject, type DeviceCapability, type DeviceScope, type GitSpaceRpcContext, type VerifiedDevice,
} from '@gitspace/protocol';
import {
  gitspaceContract, getUserSettingsContract, updateUserSettingsContract, reserveUserHandleContract,
  getGitIdentityContract, getRuntimeSettingsContract, setRuntimeSettingContract, settingsStateContract, getAgentPreferencesContract, setAgentPreferencesContract, listMachinesContract,
  createSandboxMachineContract, updateMachineNotesContract, updateMachineAgentAttachContract,
  sleepMachineContract, resumeMachineContract, destroyMachineContract, removeMachineContract, setMachineOwnerContract,
  listCloudImagesContract, getCloudImageDefaultContract, setCloudImageDefaultContract,
  setCloudImageContract, retryCloudImageContract, cancelCloudImageContract, recoverCloudImageContract,
  listProjectsContract, listDevicesContract, revokeDeviceContract,
  getComposioSetupContract, putComposioSetupContract, deleteComposioSetupContract,
  ensureGitSpaceProjectContract,
  spaceViewContract, setWorkspaceRelationsContract, leaveStackContract, disbandStackContract, undoStackChangeContract, renameWorkspaceContract, openWorkspaceWithContract, pinWorkspaceContract, createProjectContract, deploymentStatusContract, deploymentDiscardLaunchContract, deploymentBackToDefaultContract, deploymentLaunchPublishedContract, deploymentLaunchReleaseContract, deploymentCheckCanonicalContract,
  environmentStateContract, recordIncidentContract, refreshProjectRemoteContract, projectOriginCheckContract, setProjectOriginCheckContract, setProjectFollowRewritesContract, setProjectAutoUpdateBaseContract,
} from '@gitspace/protocol/rpc-contract';
import { inferenceListContract, inferenceCreateContract, inferenceUpdateContract, inferenceDeleteContract, inferenceAssignContract } from '@gitspace/protocol/rpc-contract';
import { ghostAskContract, stackStatusContract } from '@gitspace/protocol/rpc-contract';
import { contractDigest, err, ok } from 'result-rpc';
import { createFetchHandler, serverRpc } from 'result-rpc/server';
import { partlyRefused, readRpcEnvelope, type RpcEnvelope, type RpcEnvelopeCall, type RpcRefusal } from '@gitspace/protocol/rpc-envelope';
import { ComposioPluginGateway } from './composio-plugins.js';
import type { FleetMachineDefinition } from './fleet-catalog.js';
import { controlFleetMachine, removePairedMachine, provisionManagedSandbox, readTenantDeployment, backToDefault, launchHeldRelease, launchPublishedRelease, checkCanonicalHead, discardTenantLaunch, type CredentialVaultResult } from './application.js';
import { INSTALL_UPGRADES_SENTENCE, RELEASES_INSTALL_MANAGED, releaseTargetSchema, type DeploymentStatus, type ReleaseTarget } from '@gitspace/protocol/deployment';
import { z } from 'zod';
import { accountHost, installManaged } from './host.js';
import { inspectorCloudProcedures } from './account-inspector-rpc.js';
import { chatterCloudProcedures } from './chatter-rpc.js';
import { mailCloudProcedures } from './account-mail-rpc.js';
import { ensureAccountGitSpaceProject } from './gitspace-project.js';
import { environmentCloudProcedures } from './account-environment-rpc.js';
import { configurationCloudProcedures } from './account-configuration-rpc.js';
import { runtimeCloudProcedures } from './account-runtime-rpc.js';
import { speechCloudProcedures } from './speech.js';
import { creditsCloudProcedures, personalProviderCloudProcedures, providerCloudProcedures } from './account-provider-rpc.js';
import { githubCloudProcedures } from './account-github-rpc.js';
import { machineProfileCloudProcedures } from './account-machine-profiles-rpc.js';
import { scriptCloudProcedures } from './account-scripts-rpc.js';
import { slackCloudProcedures } from './account-slack-rpc.js';
import { assistantCloudProcedures } from './account-assistant-rpc.js';
import { pluginToolCloudProcedures } from './account-plugin-tools-rpc.js';
import { chatCloudProcedures } from './account-chat-rpc.js';
import { storageIncidentProcedures } from './storage-quarantine.js';
import { createCloudProject, projectOperationView, readCloudSpaceView } from './cloud-project.js';
import { readCloudStackStatus } from './cloud-stack-status.js';
import { refreshProjectRemote } from './project-remote.js';
import { workspaceLifecycleCloudProcedures } from './account-workspace-rpc.js';
import { peekProcedure } from './account-peek-rpc.js';
import type { ProjectAccess, ProjectViewer } from './project-authority.js';
import { BOT_ACT_PARAM, NOT_IN_PROJECT, accountChangeNeedsStepUp, answersOutsiders, isBotManagedProcedure, isGitSpaceProcedurePath, lastOwnerRefusal, letsGoOf, ownedMachineOf, procedurePolicyFor, procedureStepUp, projectActionsFor, seesMachine, teamReaches, whyAccount, whyChangeAccountRole, whyRevokeCredential, type AccountRole, type ProcedurePolicy, type ProcedureStepUp } from '@gitspace/protocol/teams';
import { botAccountRoleRefusal, whyManageBot } from '@gitspace/protocol/bots';
import { handleRefusal, projectRefusal } from './runtime-access.js';
import { aiOffers } from './ai-offer.js';
import { applyTeamJoins, teamCloudProcedures } from './account-team-rpc.js';
import { firstStepsProcedures } from './account-first-steps-rpc.js';
import { siteProcedures } from './account-sites-rpc.js';
import { testPeopleProcedures } from './account-test-people-rpc.js';
import { onboardingProcedures } from './account-onboarding-rpc.js';
import { squareProcedures } from './account-square-rpc.js';
import { auditCloudProcedures } from './account-audit-rpc.js';
import { boardCloudProcedures, searchProcedure } from './account-board-rpc.js';
import { handleCloudProcedures } from './account-handle-rpc.js';
import { needsYouCloudProcedures } from './account-needs-you-rpc.js';
import { notesCloudProcedures } from './account-notes-rpc.js';
import { workspaceDataProcedures } from './account-data-rpc.js';
import { reviewCloudProcedures } from './account-review-rpc.js';
import { saveTimesProcedures } from './save-times-rpc.js';
import { namedTargets, openBatchAudit, type AuditConfirmation } from './audit-batch.js';
import { machineWorkRefusal } from './machine-access.js';
import { openMachineTasks } from './machine-tasks.js';
import { WorkspacePhaseSchema } from '@gitspace/protocol-workspace';
import { appendAuditBestEffort, phaseRefusal } from './turn-starters.js';
import { scopedDeviceRefusal, scopedProcedure } from './scoped-device.js';
import { STEP_UP_HEADER } from '@gitspace/protocol/device-grant';
import { STEP_UP_CONFIRM, type ConfirmationRequired } from '@gitspace/protocol/confirmations';
import { stepUpConfirmation } from './passkeys.js';
import type { ConfirmedCall } from './pending-confirmations.js';
import { acrossRelease, onEitherRelease, ReleaseUpdatingError } from './release-worker.js';
import { LAUNCH_RUNNING } from './tenant-releases.js';
import { slackDeviceUser } from './slack-app.js';
import { sha256Hex } from './service-tokens.js';

const MAX_REQUEST_BYTES = 512 * 1024;
const MAX_BATCH_ITEMS = 32;
/** The contract's digest, computed by the first RPC request: hashing every procedure's schemas took about 5 ms of the
 * worker's startup at module load. */
let contractVersion: string | undefined;
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

function transportError(status: number, code: string, text: string, confirmation?: ConfirmationRequired): Response {
  return Response.json({ error: { code, message: text, ...(confirmation ? { confirmation } : {}) } }, { status, headers: { 'cache-control': 'private, no-store' } });
}

async function readBody(request: Pick<Request, 'body'>): Promise<Uint8Array | null> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REQUEST_BYTES) return null;
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  if (chunks.length === 1) return chunks[0]!;
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body;
}


/** `deviceId` signed the request, with `scope`; `principalId` is the person, bot or system it acts as (the owner, the account ID, for
 * unmapped devices), and `accountRole` that principal's account role. Projects the principal is not in read as absent.
 * `stepUp`: the request's passkey step-up (`x-gitspace-step-up`), spent by the one team change it names.
 * `confirmation`: the step-up `handleAccountCloudRpc` spent for a `PROCEDURE_STEP_UP` call, and the client it came
 * through, for the audit rows its handler writes. `through`: the client, or the manager acting for a bot, that the
 * batch's own audit rows name as `via`. */
function accountRouter(env: Env, userId: string, deviceId: string, scope: DeviceScope, principalId: string, accountRole: AccountRole, bot: boolean, origin: string, stepUp: string | null, confirmation: AuditConfirmation | null, through: { via: string | null; viaDevice: string | null }, confirmingInvite: { token: string; signerDeviceId: string } | null = null, admittedDevice: VerifiedDevice | null = null) {
  const viewer: ProjectViewer = { principalId, accountRole };
  const server = serverRpc.context<GitSpaceRpcContext>();
  const vault = accountObject(env.CREDENTIALS, userId);
  // Profile, Git author and defaults belong to the principal; runtime config, the team's Git SSH identity and the
  // snapshot to the account. The SSH identity of the principal's own machines is `personalObjectName`'s.
  const settings = principalObject(env.USER_SETTINGS, principalId);
  const accountSettings = accountObject(env.USER_SETTINGS, userId);
  const ownGitSettings = principalObject(env.USER_SETTINGS, personalObjectName(userId, principalId));
  const catalog = accountObject(env.FLEET_CATALOG, userId);
  const deviceRecords = async () => {
    const [root, records] = await Promise.all([vault.rootPublicKey(), vault.listDeviceGrants()]);
    if (!root) throw new Error('The team’s credential authority is not configured');
    const byId = Object.fromEntries(records.map((record) => [record.binding.deviceId, record]));
    const rootKey = credentialProtocolBase64.decode(root);
    const now = Date.now();
    return records.map((record) => ({ record, verified: verifyDeviceGrantRecord(record, rootKey, now, (id) => byId[id] ?? null) }));
  };
  const currentView = async () => {
    const view = await deviceAuthority(env).current();
    if (!view) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
    return view;
  };
  /** The current grant from the isolate's registry; a revocation reaches it within one refresh.
   * Synthetic Slack assistant devices (`slackDeviceUser`) hold no grant row in DeviceAuthority; they use the
   * `VerifiedDevice` admitted for this call by `assistantCaller` (`slackPersonCaller`). */
  const currentDevice = async (): Promise<VerifiedDevice> => {
    if (admittedDevice !== null && slackDeviceUser(deviceId) !== null) return admittedDevice;
    const device = (await currentView()).device(deviceId, Date.now());
    if (!device) throw new Error('Device authority has expired or been revoked');
    return device;
  };
  /** Whose devices the caller manages: everyone's for an Owner or Admin (the people page), else only their own. */
  const managesEveryone = whyAccount(accountRole, 'account.team') === null;
  const composioSetup = async () => {
    const metadata = await vault.providerSecretMetadata('composio');
    const platform = Boolean(env.COMPOSIO_API_KEY?.trim());
    return { configured: metadata.configured || platform, source: metadata.configured ? 'account' as const : platform ? 'platform' as const : null, updatedAt: metadata.updatedAt ? new Date(metadata.updatedAt) : null };
  };

  /** Gives the people directory the caller's settings name when it changed since the last copy, so a person from before
   * the copy existed is named on their first settings read. A failure leaves the record as it was: the next read retries. */
  const syncName = async (): Promise<void> => {
    try {
      const name = await settings.unsyncedName(deviceId);
      if (name === null) return;
      await vault.setPersonName(principalId, name);
      await settings.nameSynced(name);
    } catch (error) { console.error(JSON.stringify({ event: 'person_name_sync_failed', message: message(error) })); }
  };
  const getSettings = server.implement(getUserSettingsContract).handler(async ({ errors }) => {
    try {
      const [value] = await Promise.all([settings.get(deviceId), syncName()]);
      return ok(value);
    } catch (error) { return err(errors.OperationFailed({ operation: 'get user settings', message: message(error) })); }
  });
  const updateSettings = server.implement(updateUserSettingsContract).handler(async ({ input, errors }) => {
    try {
      const current = await settings.get(deviceId);
      if (input.profile.handle !== current.profile.handle) throw new Error('Handle changes require settings.reserveHandle');
      const result = await settings.update(deviceId, input);
      if (result.status === 'conflict') return err(errors.SettingsConflict(result));
      await syncName();
      return ok(result.value);
    } catch (error) { return err(errors.OperationFailed({ operation: 'update user settings', message: message(error) })); }
  });
  /** The handle is the account's, kept in the Owner's settings (principal `userId`): any other principal is refused,
   * since the principal's own settings are the ones written. */
  const reserveHandle = server.implement(reserveUserHandleContract).handler(async ({ input, errors }) => {
    try {
      const handle = input.handle.trim().toLowerCase();
      if (!/^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/u.test(handle)) throw new Error('Handle must be 1 to 30 lowercase letters, numbers, or hyphens');
      if (principalId !== userId) throw new Error('The team handle is the team’s: only its Owner sets it');
      const current = await settings.get(deviceId);
      if (current.profile.handle && current.profile.handle !== handle) throw new Error('GitSpace handles are permanent');
      if (handle !== env.TENANT_ID) throw new Error('Team handles are assigned by the platform and cannot be changed here');
      const result = await settings.setHandle(deviceId, input.expectedRevision, handle);
      if (result.status === 'conflict') {
        return err(errors.SettingsConflict(result));
      }
      return ok(result.value);
    } catch (error) { return err(errors.OperationFailed({ operation: 'reserve user handle', message: message(error) })); }
  });
  /** The SSH identity the caller's own machines use; null until their first own machine creates it. */
  const getGit = server.implement(getGitIdentityContract).handler(async ({ errors }) => {
    try {
      const identity = await ownGitSettings.getGitIdentity();
      if (!identity) return ok(null);
      const { privateKey: _privateKey, ...view } = identity;
      return ok(view);
    } catch (error) { return err(errors.OperationFailed({ operation: 'get Git identity', message: message(error) })); }
  });
  const runtimeView = (document: RuntimeConfigDocument) => ({
    document,
    schema: runtimeSettingsView(parseRuntimeSettings(JSON.parse(document.content || '{}'))).map(({ value, description, options, defaultJson, ...item }) => ({
      ...item, valueJson: JSON.stringify(value), description: description ?? null, options: options ?? [], ...(defaultJson === undefined ? {} : { defaultJson }),
    })),
    sync: { status: 'synced' as const, message: null },
  });
  const getRuntime = server.implement(getRuntimeSettingsContract).handler(async ({ errors }) => {
    try {
      return ok(runtimeView(await accountSettings.getRuntime()));
    } catch (error) { return err(errors.OperationFailed({ operation: 'get runtime settings', message: message(error) })); }
  });
  const setRuntime = server.implement(setRuntimeSettingContract).handler(async ({ input, errors }) => {
    try {
      const result = await accountSettings.setRuntime(deviceId, input);
      return result.status === 'conflict' ? err(errors.SettingsConflict(result)) : ok(runtimeView(result.value));
    } catch (error) { return err(errors.OperationFailed({ operation: 'set runtime setting', message: message(error) })); }
  });
  /** The principal's own settings as `user`, the Owner's profile, which holds the account handle, as `owner`, and what
   * the install's AI binding offers as `ai` once it has answered. `git` is the team machines' SSH identity, with its
   * public key only for those who manage team machines (`account.resources`). */
  const settingsState = server.implement(settingsStateContract).handler(async ({ errors }) => {
    try {
      const [account, own, ai, joining] = await Promise.all([accountSettings.snapshot(), principalId === userId ? null : settings.get(deviceId), aiOffers.services(env.AI), bot ? null : acrossRelease(() => settings.joining())]);
      const git = account.git && whyAccount(accountRole, 'account.resources') !== null ? { ...account.git, publicKey: null } : account.git;
      return ok({ ...account, git, user: own ?? account.user, owner: account.user.profile, accountId: userId, principalId, accountRole, ...(ai ? { ai } : {}), ...(joining?.finished === false ? { joining: true } : {}) });
    }
    catch (error) { return err(errors.OperationFailed({ operation: 'read settings', message: message(error) })); }
  });
  const getAgentPreferences = server.implement(getAgentPreferencesContract).handler(async ({ errors }) => {
    try { return ok(await settings.getAgentPreferences()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'get agent preferences', message: message(error) })); }
  });
  /** Saves the principal's agent preferences; the audit row keeps the revision and byte length, never the text. */
  const setAgentPreferences = server.implement(setAgentPreferencesContract).handler(async ({ input, errors }) => {
    try {
      const result = await settings.setAgentPreferences(deviceId, input);
      if (result.status === 'conflict') return err(errors.SettingsConflict({ resource: result.resource, expected: result.expected, actual: result.actual }));
      if (result.status === 'refused') return err(errors.OperationFailed({ operation: 'save agent preferences', message: result.reason }));
      await appendAuditBestEffort(env, { actor: principalId, action: 'settings.agent.set', subject: null, detail: { revision: String(result.value.revision), bytes: String(new TextEncoder().encode(result.value.text).byteLength) }, ...through });
      return ok(result.value);
    } catch (error) { return err(errors.OperationFailed({ operation: 'save agent preferences', message: message(error) })); }
  });

  const machines = server.implement(listMachinesContract).handler(async ({ errors }) => {
    try { return ok((await catalog.listMachines()).filter((machine) => seesMachine({ principalId, accountRole }, machine.owner))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'list machines', message: message(error) })); }
  });

  const createSandbox = server.implement(createSandboxMachineContract).handler(async ({ input, errors }) => {
    try {
      return ok(await provisionManagedSandbox(env, userId, env.ACCOUNT_URL, input.image));
    } catch (error) { return err(errors.OperationFailed({ operation: 'create sandbox', message: message(error) })); }
  });
  const images = server.implement(listCloudImagesContract).handler(async ({ errors }) => {
    try { return ok(await catalog.listCloudImages()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'list cloud images', message: message(error) })); }
  });

  const imageDefault = server.implement(getCloudImageDefaultContract).handler(async ({ errors }) => {
    try { return ok(await catalog.cloudImageDefault()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'get cloud image default', message: message(error) })); }
  });
  const setImageDefault = server.implement(setCloudImageDefaultContract).handler(async ({ input, errors }) => {
    try { return ok(await catalog.setCloudImageDefault(input.selection)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'set cloud image default', message: message(error) })); }
  });
  const setImage = server.implement(setCloudImageContract).handler(async ({ input, errors }) => {
    try { return ok(await catalog.startCloudImage({ ...input, userId })); }
    catch (error) { return err(errors.OperationFailed({ operation: 'change cloud image', message: message(error) })); }
  });
  const retryImage = server.implement(retryCloudImageContract).handler(async ({ input, errors }) => {
    try { return ok(await catalog.retryCloudImage({ ...input, userId })); }
    catch (error) { return err(errors.OperationFailed({ operation: 'retry cloud image', message: message(error) })); }
  });
  const cancelImage = server.implement(cancelCloudImageContract).handler(async ({ input, errors }) => {
    try { return ok(await catalog.retryCloudImage({ ...input, userId, cancel: true })); }
    catch (error) { return err(errors.OperationFailed({ operation: 'cancel cloud image', message: message(error) })); }
  });
  const recoverImage = server.implement(recoverCloudImageContract).handler(async ({ input, errors }) => {
    try { return ok(await catalog.recoverCloudImage({ ...input, userId, approvedBy: deviceId })); }
    catch (error) { return err(errors.OperationFailed({ operation: 'recover with another cloud image', message: message(error) })); }
  });
  const sleep = server.implement(sleepMachineContract).handler(async ({ input, errors }) => {
    try { return ok(await controlFleetMachine(env, userId, input.machineId, 'sleep', input.discardConfirmation)); }
    catch (error) {
      if (error instanceof MachineDiscardRequired) return err(errors.MachineDiscardRequired({ message: error.message, confirmation: error.confirmation, workspaces: error.workspaces }));
      return err(errors.OperationFailed({ operation: 'sleep machine', message: message(error) }));
    }
  });
  const resume = server.implement(resumeMachineContract).handler(async ({ input, errors }) => {
    try { return ok(await controlFleetMachine(env, userId, input.machineId, 'resume')); }
    catch (error) { return err(errors.OperationFailed({ operation: 'resume machine', message: message(error) })); }
  });
  const destroy = server.implement(destroyMachineContract).handler(async ({ input, errors }) => {
    try { return ok(await controlFleetMachine(env, userId, input.machineId, 'destroy', input.discardConfirmation)); }
    catch (error) {
      if (error instanceof MachineDiscardRequired) return err(errors.MachineDiscardRequired({ message: error.message, confirmation: error.confirmation, workspaces: error.workspaces }));
      return err(errors.OperationFailed({ operation: 'destroy machine', message: message(error) }));
    }
  });
  const remove = server.implement(removeMachineContract).handler(async ({ input, errors }) => {
    try {
      const machine = await catalog.getMachine(input.machineId);
      if (!machine) return ok({ machineId: input.machineId, removed: false });
      if (machine.provider !== 'physical') throw new Error('Cloud machines are destroyed, not removed');
      return ok({ machineId: input.machineId, removed: await removePairedMachine(env, userId, input.machineId) });
    } catch (error) { return err(errors.OperationFailed({ operation: 'remove machine', message: message(error) })); }
  });
  const updateNotes = server.implement(updateMachineNotesContract).handler(async ({ input, errors }) => {
    try {
      const machine = await catalog.getMachine(input.machineId);
      if (!machine) throw new Error('Machine does not exist');
      return ok(await catalog.putMachine({ ...machine, notes: input.notes }));
    } catch (error) { return err(errors.OperationFailed({ operation: 'update machine notes', message: message(error) })); }
  });
  const updateAgentAttach = server.implement(updateMachineAgentAttachContract).handler(async ({ input, errors }) => {
    try {
      const machine = await catalog.getMachine(input.machineId);
      if (!machine) throw new Error('Machine does not exist');
      return ok(await catalog.putMachine({ ...machine, agentsMayAttach: input.agentsMayAttach }));
    } catch (error) { return err(errors.OperationFailed({ operation: 'update machine agent attach', message: message(error) })); }
  });
  const setOwner = server.implement(setMachineOwnerContract).handler(async ({ input, errors }) => {
    try {
      if (input.owner !== null) {
        const principal = (await currentView()).registry?.principals?.find((item) => item.principalId === input.owner);
        if (!principal || (principal.kind !== 'person' && principal.kind !== 'bot') || (principal.status ?? 'active') !== 'active') throw new Error('A machine is given to an active person or bot of the team');
      }
      return ok(await catalog.setMachineOwner(input.machineId, input.owner));
    } catch (error) { return err(errors.OperationFailed({ operation: 'give machine', message: message(error) })); }
  });
  const projectIndex = accountObject(env.USER_PROJECTS, userId);
  const projects = server.implement(listProjectsContract).handler(async ({ input, errors }) => {
    try {
      const lifecycle = input.lifecycle === 'all' ? undefined : input.lifecycle;
      let listed = await projectIndex.visibleProjects(viewer, lifecycle);
      // A new account's first listing, by its Owner, creates the built-in GitSpace project, which is never archived;
      // later listings only read. Anyone else sees it only once added to it.
      if (accountRole === 'owner' && input.lifecycle !== 'archived' && !listed.some((project) => project.role === GITSPACE_SOURCE_PROJECT_ROLE)) {
        await ensureAccountGitSpaceProject(env, userId);
        listed = await projectIndex.visibleProjects(viewer, lifecycle);
      }
      // A project-scoped device (`scoped-device.ts`) lists only the projects its scope reaches.
      return ok(listed.filter((project) => scopeAllowsProject(scope, project.id)).map((project) => ({ ...project, updatedAt: new Date(project.updatedAt), archivedAt: project.archivedAt ? new Date(project.archivedAt) : null })));
    } catch (error) { return err(errors.OperationFailed({ operation: 'list projects', message: message(error) })); }
  });
  const authorityFor = async (projectId: string) => {
    const access = await projectIndex.projectAccess(viewer, projectId);
    if (access.status === 'refused') throw new Error(access.reason);
    return accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
  };
  // The wire view omits each release's worker upload metadata. Each machine's reason it failed a release and when the
  // release last went to machines stay: they are how the account learns why a machine did not follow.
  const deploymentView = (status: DeploymentStatus) => ({
    desired: status.desired, defaultRelease: status.defaultRelease, current: status.current, machineExecution: status.machineExecution, machineFeatures: status.machineFeatures, launch: status.launch, canonical: status.canonical, upgrades: status.upgrades,
    releases: status.releases.map(({ sha, label, source, builtBy, createdAt, artifacts, status: outcome, error, machineErrors, machineLaunchedAt, startupTimeMs, startupWarning }) => ({ sha, label, source, builtBy, createdAt, artifacts, status: outcome, error, machineErrors, machineLaunchedAt, startupTimeMs, startupWarning, refusal: status.refusals?.[sha] ?? null })),
  });
  const deploymentStatus = server.implement(deploymentStatusContract).handler(async ({ errors }) => {
    try { return ok(deploymentView(await readTenantDeployment(env, userId))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read deployment status', message: message(error) })); }
  });
  const deploymentCheckCanonical = server.implement(deploymentCheckCanonicalContract).handler(async ({ errors }) => {
    try { return ok(deploymentView(await checkCanonicalHead(env, userId))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'check the GitSpace project\'s branch', message: message(error) })); }
  });
  const deploymentDiscardLaunch = server.implement(deploymentDiscardLaunchContract).handler(async ({ input, errors }) => {
    try { return ok(deploymentView(await discardTenantLaunch(env, userId, input.launchId))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'discard launch', message: message(error) })); }
  });
  const deploymentBackToDefault = server.implement(deploymentBackToDefaultContract).handler(async ({ errors }) => {
    try { return ok(deploymentView(await backToDefault(env, userId))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'go back to the default release', message: message(error) })); }
  });
  const deploymentLaunchPublished = server.implement(deploymentLaunchPublishedContract).handler(async ({ input, errors }) => {
    try { return ok(deploymentView(await launchPublishedRelease(env, userId, input.tag))); }
    catch (error) { return err(errors.OperationFailed({ operation: `launch GitSpace ${input.tag}`, message: message(error) })); }
  });
  const deploymentLaunchRelease = server.implement(deploymentLaunchReleaseContract).handler(async ({ input, errors }) => {
    try { return ok(deploymentView(await launchHeldRelease(env, userId, input.sha, input.targets))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'launch a release', message: message(error) })); }
  });
  const createProject = server.implement(createProjectContract).handler(async ({ input, errors }) => {
    try {
      const { project, operation } = await createCloudProject(env, userId, principalId, input);
      // Whoever creates a project leads it (TEAMS-DESIGN Q13); an Owner already leads every project.
      if (accountRole !== 'owner') await projectIndex.putProjectMember({ projectId: project.id, principalId, roleId: 'lead', joinedVia: 'direct', addedBy: principalId });
      return ok({
        project: { ...project, updatedAt: new Date(project.updatedAt), archivedAt: project.archivedAt ? new Date(project.archivedAt) : null },
        operation: projectOperationView(operation),
      });
    } catch (error) { return err(errors.OperationFailed({ operation: 'create project', message: message(error) })); }
  });
  const refreshRemote = server.implement(refreshProjectRemoteContract).handler(async ({ input, errors }) => {
    try {
      if ((await projectIndex.projectAccess(viewer, input.projectId)).status !== 'member') return err(errors.ProjectNotFound({ projectId: input.projectId }));
      await refreshProjectRemote(env, userId, input.projectId, input.branches);
      return ok({});
    } catch (error) { return err(errors.OperationFailed({ operation: 'check the origin', message: message(error) })); }
  });
  const checkInterval = server.implement(projectOriginCheckContract).handler(async ({ input, errors }) => {
    try { return ok({ interval: await (await authorityFor(input.projectId)).originCheck() }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read when the origin is checked', message: message(error) })); }
  });
  const setCheckInterval = server.implement(setProjectOriginCheckContract).handler(async ({ input, errors }) => {
    try { return ok({ interval: await (await authorityFor(input.projectId)).setOriginCheck(input.interval) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'set when the origin is checked', message: message(error) })); }
  });
  const setFollowRewrites = server.implement(setProjectFollowRewritesContract).handler(async ({ input, errors }) => {
    try {
      const project = await (await authorityFor(input.projectId)).updateBaseRewrite({ follow: input.follow });
      return ok({ follow: project.rewrite?.follow ?? false });
    } catch (error) { return err(errors.OperationFailed({ operation: 'set whether the project follows rewrites of its base branch', message: message(error) })); }
  });
  const setAutoUpdateBase = server.implement(setProjectAutoUpdateBaseContract).handler(async ({ input, errors }) => {
    try {
      const project = await (await authorityFor(input.projectId)).updateBaseRewrite({ autoUpdate: input.enabled });
      return ok({ enabled: project.rewrite?.autoUpdate ?? false });
    } catch (error) { return err(errors.OperationFailed({ operation: 'set whether the project auto-updates its base branch', message: message(error) })); }
  });
  const spaceView = server.implement(spaceViewContract).handler(async ({ input, errors }) => {
    try {
      if ((await projectIndex.projectAccess(viewer, input.projectId)).status !== 'member') return err(errors.ProjectNotFound({ projectId: input.projectId }));
      const view = await readCloudSpaceView(env, userId, input.projectId);
      if (input.workspaceId !== null && !view.workspaces.some((workspace) => workspace.id === input.workspaceId)) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      // Omit archived workspaces except the explicitly opened one and any archived workspace referenced by an included workspace's relations.
      const primary = view.workspaces.filter((workspace) => workspace.closedAt === null || workspace.id === input.workspaceId);
      const keep = new Set(primary.map((workspace) => workspace.id));
      for (const workspace of primary) {
        for (const id of workspace.relations.dependsOn) keep.add(id);
        for (const id of workspace.relations.relatedTo) keep.add(id);
        if (workspace.relations.stackedOn) keep.add(workspace.relations.stackedOn);
      }
      return ok({ ...view, workspaces: view.workspaces.filter((workspace) => keep.has(workspace.id)) });
    } catch (error) { return err(errors.OperationFailed({ operation: 'load project workspaces', message: message(error) })); }
  });
  const setRelations = server.implement(setWorkspaceRelationsContract).handler(async ({ input, errors }) => {
    try {
      const projectId = await projectIndex.locateWorkspace(input.workspaceId, viewer);
      if (!projectId) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      const updated = await (await authorityFor(projectId)).setWorkspaceRelations(input.workspaceId, { dependsOn: input.dependsOn, relatedTo: input.relatedTo, stackedOn: input.stackedOn }, input.expected);
      if (updated.status === 'error') return err(errors.WorkspaceFailure(updated.failure));
      const workspace = (await readCloudSpaceView(env, userId, projectId)).workspaces.find((candidate) => candidate.id === input.workspaceId);
      return workspace ? ok(workspace) : err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
    } catch (error) { return err(errors.OperationFailed({ operation: 'set workspace relations', message: message(error) })); }
  });
  // A head's stack handed on, disbanded, or put back (STACKS-DESIGN §9): one relation write in the project's authority.
  const leaveStack = server.implement(leaveStackContract).handler(async ({ input, errors }) => {
    try {
      const projectId = await projectIndex.locateWorkspace(input.workspaceId, viewer);
      if (!projectId) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      const changed = await (await authorityFor(projectId)).changeStack(input.workspaceId, input.newHeadId, input.expected);
      return changed.status === 'error' ? err(errors.WorkspaceFailure(changed.failure)) : ok(changed.value);
    } catch (error) { return err(errors.OperationFailed({ operation: 'leave the stack', message: message(error) })); }
  });
  const disbandStack = server.implement(disbandStackContract).handler(async ({ input, errors }) => {
    try {
      const projectId = await projectIndex.locateWorkspace(input.workspaceId, viewer);
      if (!projectId) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      const changed = await (await authorityFor(projectId)).changeStack(input.workspaceId, null, input.expected);
      return changed.status === 'error' ? err(errors.WorkspaceFailure(changed.failure)) : ok(changed.value);
    } catch (error) { return err(errors.OperationFailed({ operation: 'disband the stack', message: message(error) })); }
  });
  const undoStackChange = server.implement(undoStackChangeContract).handler(async ({ input, errors }) => {
    try {
      const projectId = await projectIndex.locateWorkspace(input.workspaceId, viewer);
      if (!projectId) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      return ok(await (await authorityFor(projectId)).undoStackChange(input.workspaceId, input.moved));
    } catch (error) { return err(errors.OperationFailed({ operation: 'put the stack back', message: message(error) })); }
  });
  const openWith = server.implement(openWorkspaceWithContract).handler(async ({ input: { workspaceId, app }, errors }) => {
    try {
      const projectId = await projectIndex.locateWorkspace(workspaceId, viewer);
      if (!projectId) return err(errors.WorkspaceNotFound({ workspaceId }));
      return ok({ opensWith: (await (await authorityFor(projectId)).setWorkspaceOpensWith(workspaceId, app)).opensWith ?? null });
    } catch (error) { return err(errors.OperationFailed({ operation: 'choose what the workspace opens with', message: message(error) })); }
  });
  const pin = server.implement(pinWorkspaceContract).handler(async ({ input: { workspaceId, pinned }, errors }) => {
    try {
      const projectId = await projectIndex.locateWorkspace(workspaceId, viewer);
      if (!projectId) return err(errors.WorkspaceNotFound({ workspaceId }));
      return ok({ pinned: (await (await authorityFor(projectId)).setWorkspacePinned(workspaceId, pinned)).pinned ?? false });
    } catch (error) { return err(errors.OperationFailed({ operation: pinned ? 'pin the workspace' : 'unpin the workspace', message: message(error) })); }
  });
  const rename = server.implement(renameWorkspaceContract).handler(async ({ input, errors }) => {
    try {
      const projectId = await projectIndex.locateWorkspace(input.workspaceId, viewer);
      if (!projectId) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      await (await authorityFor(projectId)).renameWorkspace(input.workspaceId, input.name);
      const workspace = (await readCloudSpaceView(env, userId, projectId)).workspaces.find((candidate) => candidate.id === input.workspaceId);
      return workspace ? ok(workspace) : err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
    } catch (error) { return err(errors.OperationFailed({ operation: 'rename workspace', message: message(error) })); }
  });
  const stackStatus = server.implement(stackStatusContract).handler(async ({ input, errors }) => {
    try {
      const projectId = await projectIndex.locateWorkspace(input.workspaceId, viewer);
      const status = projectId ? await readCloudStackStatus(env, userId, projectId, input.workspaceId) : null;
      return status ? ok(status) : err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
    } catch (error) { return err(errors.OperationFailed({ operation: 'read stack status', message: message(error) })); }
  });


  const environmentState = server.implement(environmentStateContract).handler(async ({ input, errors }) => {
    try {
      const projectId = await projectIndex.locateWorkspace(input.spaceId, viewer);
      if (!projectId) throw new Error('Workspace does not belong to this team');
      return ok(await accountObject(env.SPACE_AUTHORITY, `${userId}:${input.spaceId}`).getLifecycleState({ projectId, workspaceId: input.spaceId }));
    } catch (error) { return err(errors.OperationFailed({ operation: 'read environment', message: message(error) })); }
  });


  const recordIncident = server.implement(recordIncidentContract).handler(async ({ input, errors }) => {
    try {
      const change = AgentIncidentChangeSchema.parse(input.change);
      const authority = await authorityFor(input.projectId);
      const spaceId = change.type === 'occurred' ? change.incident.spaceId : change.spaceId;
      if (!(await authority.listWorkspaces()).some((space) => space.id === spaceId)) throw new Error('Incident workspace does not belong to this project');
      const sessionId = change.type === 'occurred' ? change.incident.sessionId : change.sessionId;
      if (sessionId !== null) {
        const session = await authority.getCanonicalSession(sessionId);
        if (!session || session.workspaceId !== spaceId) throw new Error('Incident session does not belong to this workspace');
      }
      const incidentId = change.type === 'occurred' ? change.incident.id : change.incidentId;
      await authority.appendEvent({ eventId: input.eventId, scope: 'session', entity: 'agent-incident', entityId: incidentId, revision: change.type === 'occurred' ? change.incident.revision : change.revision, operation: 'append', payload: { change } });
      return ok({ eventId: input.eventId });
    } catch (error) { return err(errors.OperationFailed({ operation: 'save incident', message: message(error) })); }
  });
  const ensureGitSpace = server.implement(ensureGitSpaceProjectContract).handler(async ({ input, errors }) => {
    try {
      const project = await ensureAccountGitSpaceProject(env, userId, input);
      return ok({ ...project, updatedAt: new Date(project.updatedAt), archivedAt: project.archivedAt ? new Date(project.archivedAt) : null });
    } catch (error) { return err(errors.OperationFailed({ operation: 'ensure GitSpace project', message: message(error) })); }
  });
  const devices = server.implement(listDevicesContract).handler(async ({ errors }) => {
    try {
      const [records, view, cutover] = await Promise.all([deviceRecords(), currentView(), acrossRelease(() => vault.apiClientCutover())]);
      const legacy = new Set(cutover.clients.map((client) => client.deviceId));
      const revokesAt = new Date(cutover.revokesAt).toISOString();
      // A device resolves to no principal only on a vault not yet configured, which holds no device grant to list.
      return ok(records.flatMap(({ record, verified }) => {
        const holder = view.devicePrincipal(record.binding.deviceId);
        return holder !== null && (managesEveryone || holder.principalId === principalId) ? [{ record, verified, holder: holder.principalId }] : [];
      }).map(({ record, verified, holder }) => ({
        deviceId: record.binding.deviceId, principalId: holder, kind: record.invite.invite.kind, label: record.binding.label,
        scope: record.invite.invite.scope.kind === 'user' ? 'user' : record.invite.invite.scope.kind === 'project' ? `project:${record.invite.invite.scope.projectId}`
          : record.invite.invite.scope.kind === 'projects' ? `projects:${record.invite.invite.scope.projectIds.join(',')}` : `workspace:${record.invite.invite.scope.workspaceId}`,
        capabilities: [...record.invite.invite.capabilities], boundAt: new Date(record.binding.boundAt).toISOString(),
        expiresAt: verified?.expiresAt ? new Date(verified.expiresAt).toISOString() : null,
        revokedAt: record.revokedAt === null ? null : new Date(record.revokedAt).toISOString(),
        active: verified !== null, current: record.binding.deviceId === deviceId, revokesAt: legacy.has(record.binding.deviceId) ? revokesAt : null,
      })));
    } catch (error) { return err(errors.OperationFailed({ operation: 'list devices', message: message(error) })); }
  });
  /** Anyone revokes their own devices; another person's takes an Owner or Admin, and an Owner's takes an Owner. */
  const revoke = server.implement(revokeDeviceContract).handler(async ({ input, errors }) => {
    try {
      const holder = (await currentView()).devicePrincipal(input.deviceId);
      const why = holder ? whyRevokeCredential({ actor: accountRole, target: holder.accountRole, own: holder.principalId === principalId }) : null;
      if (why !== null) throw new Error(why);
      const result = await vault.revokeDeviceGrant(input.deviceId, principalId);
      if (result.status === 'error') throw new Error(result.error.message);
      return ok({ deviceId: result.value.deviceId, revokedAt: new Date(result.value.revokedAt).toISOString() });
    } catch (error) { return err(errors.OperationFailed({ operation: 'revoke device', message: message(error) })); }
  });
  const getComposio = server.implement(getComposioSetupContract).handler(async ({ errors }) => {
    try { return ok(await composioSetup()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'get Composio setup', message: message(error) })); }
  });
  const setComposio = server.implement(putComposioSetupContract).handler(async ({ input, errors }) => {
    try {
      await new ComposioPluginGateway(env, input.apiKey.trim()).catalog();
      await vault.putProviderSecret('composio', input.apiKey);
      return ok(await composioSetup());
    } catch (error) { return err(errors.OperationFailed({ operation: 'set Composio setup', message: message(error) })); }
  });
  const deleteComposio = server.implement(deleteComposioSetupContract).handler(async ({ errors }) => {
    try { await vault.deleteProviderSecret('composio'); return ok(await composioSetup()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'delete Composio setup', message: message(error) })); }
  });
  const inferenceList = server.implement(inferenceListContract).handler(async ({ errors }) => {
    try { return ok(await vault.ensureInference()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'list inference profiles', message: message(error) })); }
  });
  const inferenceCreate = server.implement(inferenceCreateContract).handler(async ({ input, errors }) => {
    try { return ok(await vault.createInferenceProfile(input)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'create inference profile', message: message(error) })); }
  });
  const inferenceUpdate = server.implement(inferenceUpdateContract).handler(async ({ input, errors }) => {
    try {
      const result = await vault.updateInferenceProfile(input);
      if (result.status === 'conflict') return err(errors.SettingsConflict({ resource: result.resource, expected: result.expected, actual: result.actual }));
      return ok(result.value);
    } catch (error) { return err(errors.OperationFailed({ operation: 'update inference profile', message: message(error) })); }
  });
  const inferenceDelete = server.implement(inferenceDeleteContract).handler(async ({ input, errors }) => {
    try {
      const result = await vault.deleteInferenceProfile(input);
      if (result.status === 'conflict') return err(errors.SettingsConflict({ resource: result.resource, expected: result.expected, actual: result.actual }));
      return ok(result.value);
    } catch (error) { return err(errors.OperationFailed({ operation: 'delete inference profile', message: message(error) })); }
  });
  const inferenceAssign = server.implement(inferenceAssignContract).handler(async ({ input, errors }) => {
    try {
      const result = await vault.assignInferenceProfile(input);
      if (result.status === 'conflict') return err(errors.SettingsConflict({ resource: result.resource, expected: result.expected, actual: result.actual }));
      return ok(result.value);
    } catch (error) { return err(errors.OperationFailed({ operation: 'assign inference profile', message: message(error) })); }
  });

  const ghostAsk = server.implement(ghostAskContract).handler(async ({ input, errors }) => {
    try {
      const targetWorkspaceId = input.workspaceId ?? input.projectId;
      const visible = await requireVisibleWorkspace(env, userId, viewer, RuntimeIdentitySchema.parse({ projectId: input.projectId, workspaceId: targetWorkspaceId }), false);
      const isFollowUp = Boolean(input.ghostId);
      const ghostId = input.ghostId ?? crypto.randomUUID();
      let open: { workspaceId: string; workspace: string; conversationId: string | null; until: number | null; archived: boolean; profileId: string } | null = null;
      if (!isFollowUp) {
        const [inference, wsMeta] = await Promise.all([
          vault.teamInference(),
          accountObject(env.PROJECT_AUTHORITY, `${userId}:${input.projectId}`).getWorkspace(targetWorkspaceId),
        ]);
        const profileId = inference.assignments.find((assignment) => assignment.projectId === input.projectId)?.profileId ?? inference.defaultProfileId;
        open = {
          workspaceId: targetWorkspaceId,
          workspace: wsMeta?.name ?? targetWorkspaceId,
          conversationId: input.conversationId ?? null,
          until: input.until ?? null,
          archived: visible.workspace.lifecycle !== 'active',
          profileId,
        };
      }
      const reply = await accountObject(env.GHOSTS, `${userId}:ghost:${ghostId}`).ask({
        ghostId,
        asker: { projectId: input.projectId, workspaceId: targetWorkspaceId, conversationId: `mcp:${viewer.principalId}` },
        question: input.question,
        open,
      });
      if (reply.status === 'answered') return ok(GhostAskResultSchema.parse(reply.result));
      if (reply.status === 'faded') return err(errors.OperationFailed({ operation: 'ghost.ask', message: 'This ghost has faded (expired after inactivity). Omit ghostId to open a fresh ghost.' }));
      return err(errors.OperationFailed({ operation: 'ghost.ask', message: reply.message }));
    } catch (error) {
      const msg = message(error);
      if (msg.includes('not found') || msg.includes('does not belong') || msg.includes('unavailable')) {
        return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId ?? input.projectId }));
      }
      return err(errors.OperationFailed({ operation: 'ghost.ask', message: msg }));
    }
  });
  const configuration = configurationCloudProcedures(env, userId, deviceId, viewer, scope, origin, confirmation);
  const lifecycle = workspaceLifecycleCloudProcedures(env, userId, viewer);
  const onboarding = onboardingProcedures(env, userId, viewer, bot, through);
  const teamRpc = teamCloudProcedures(env, userId, { deviceId, principalId, accountRole, stepUp }, confirmation, confirmingInvite);
  const sites = siteProcedures(env, userId, viewer);
  return server.router({
    runtime: runtimeCloudProcedures(env, userId, deviceId, viewer, currentDevice),
    inference: { list: inferenceList, create: inferenceCreate, update: inferenceUpdate, delete: inferenceDelete, assign: inferenceAssign, ...teamInferenceProcedures(env, userId) },
    speech: speechCloudProcedures(env, userId, deviceId, viewer),
    secrets: configuration.secrets, configuration: configuration.configuration, skills: configuration.skills, automations: configuration.automations, spaceApi: configuration.spaceApi,
    chatter: chatterCloudProcedures(env, userId, deviceId, viewer),
    mail: mailCloudProcedures(env, userId, viewer, currentDevice),
    settings: { get: getSettings, update: updateSettings, reserveHandle, git: { get: getGit }, runtime: { get: getRuntime, set: setRuntime }, state: settingsState, agent: { get: getAgentPreferences, set: setAgentPreferences }, steps: firstStepsProcedures(env, userId, viewer, bot), sites: sites.own, square: squareProcedures(env, userId, viewer, bot), joining: onboarding.joining },
    machines, machine: { createSandbox, updateNotes, updateAgentAttach, sleep, resume, destroy, remove, setOwner, image: { list: images, set: setImage, retry: retryImage, cancel: cancelImage, recover: recoverImage, defaults: { get: imageDefault, set: setImageDefault } }, profiles: machineProfileCloudProcedures(env, userId, viewer, through, confirmation) }, project: { list: projects, create: createProject, ensureGitSpace, remote: { refresh: refreshRemote, checkInterval, setCheckInterval, setFollowRewrites, setAutoUpdateBase }, ...lifecycle.project },
    space: { view: spaceView }, workspace: { setRelations, leaveStack, disbandStack, undoStackChange, rename, openWith, pin, stackStatus, search: searchProcedure(env, viewer, scope), peek: peekProcedure(env, userId, viewer), saves: saveTimesProcedures(env, userId, viewer), handle: handleCloudProcedures(env, userId, viewer), notes: notesCloudProcedures(env, userId, deviceId, viewer), data: workspaceDataProcedures(env, userId, viewer), review: reviewCloudProcedures(env, userId, deviceId, viewer), ...lifecycle.workspace }, incidents: { record: recordIncident },
    devices: { list: devices, revoke }, deployment: { status: deploymentStatus, checkCanonical: deploymentCheckCanonical, discardLaunch: deploymentDiscardLaunch, backToDefault: deploymentBackToDefault, launchPublished: deploymentLaunchPublished, launchRelease: deploymentLaunchRelease },
    providers: providerCloudProcedures(env, userId, managesEveryone ? null : principalId), credits: creditsCloudProcedures(env),
    personal: { providers: personalProviderCloudProcedures(env, userId, principalId, bot), models: personModelProcedures(env, userId, principalId) },
    ...teamRpc, team: { ...teamRpc.team, onboarding: onboarding.team }, projects: { ...teamRpc.projects, sites: sites.project, testPeople: testPeopleProcedures(env, userId, viewer) },
    ...boardCloudProcedures(env, viewer, scope, deviceId),
    ...needsYouCloudProcedures(env, userId, viewer),
    scripts: scriptCloudProcedures(env, userId, viewer, through, confirmation),
    ...auditCloudProcedures(env, userId, { principalId, accountRole }),
    storageIncidents: storageIncidentProcedures(env, viewer),
    github: githubCloudProcedures(env, viewer),
    slack: slackCloudProcedures(env, principalId, currentDevice),
    assistant: { ...assistantCloudProcedures(env, deviceId, viewer, currentDevice), chat: chatCloudProcedures(env, viewer, currentDevice) },
    ghost: { ask: ghostAsk },
    mcp: { ...configuration.mcp, tools: pluginToolCloudProcedures(env, deviceId, currentDevice), composio: { ...configuration.mcp.composio, setup: { get: getComposio, put: setComposio, delete: deleteComposio } } },
    inspector: inspectorCloudProcedures(env, userId, viewer, currentDevice),
    environment: { ...environmentCloudProcedures(env, userId, deviceId, viewer, currentDevice), state: environmentState },
  });
}

/** Who a batch runs as: the principal `authorizeRequest` admitted, or the bot a manager acts for (`actingCaller`).
 * `bot`: that principal is a bot. `via`: "Theo for Release bot" when a manager acts for a bot, for its audit rows. */
export interface Caller { device: VerifiedDevice; principalId: string; accountRole: AccountRole; bot: boolean; via: string | null }

/** The label and audit `via` of the assistant's calls for a Slack user. */
export const SLACK_ASSISTANT_LABEL = 'GitSpace in Slack';
/** What a person's calls through no device of theirs may do (TEAMS-DESIGN §7): read, write and prompt. No
 * `account.admin`, so a `requiredAdministrativeCapability` procedure is refused at the device, and no `operator.decide`. */
const PERSON_CAPABILITIES: readonly DeviceCapability[] = ['rpc.read', 'rpc.write', 'session.prompt'];

/** The caller `viewer`'s calls run as through the device `deviceId`, which no grant holds, called `label`. */
export function personCaller(deviceId: string, label: string, viewer: ProjectViewer): Caller {
  const device: VerifiedDevice = {
    deviceId, kind: 'client', label, scope: { kind: 'user' }, capabilities: PERSON_CAPABILITIES,
    canDelegate: false, signingPublicKey: new Uint8Array(), generation: 1, boundAt: 0, expiresAt: null,
  };
  return { device, principalId: viewer.principalId, accountRole: viewer.accountRole, bot: false, via: label };
}
/** The caller the assistant's calls for a Slack user run as: `viewer`, the active person the user is, through the
 * device `deviceId` (`slackDeviceId`). */
export function slackPersonCaller(deviceId: string, viewer: ProjectViewer): Caller {
  return personCaller(deviceId, SLACK_ASSISTANT_LABEL, viewer);
}

/** The capabilities a device needs to make `items`: each procedure's (`requiredCapability`), and `deployment.control`
 * to choose an image; `unknown` names a procedure the contract doesn't have. */
function requiredCapabilities(items: readonly { path: string; input: unknown }[]): { capabilities: DeviceCapability[] } | { unknown: string } {
  const capabilities: DeviceCapability[] = [];
  for (const item of items) {
    const procedure = gitspaceContract.procedures.get(item.path);
    if (!procedure) return { unknown: item.path };
    const capability = requiredCapability(item.path, procedure._def.kind);
    if (!capabilities.includes(capability)) capabilities.push(capability);
    if (requiresImageSelectionControl(item.path, item.input) && !capabilities.includes('deployment.control')) capabilities.push('deployment.control');
  }
  return { capabilities };
}

/** Why `caller`'s device may not make `items` without its signature (a confirmed call, the assistant's), or null. It is
 * the rule a signed batch meets in `handleAccountCloudRpc`: the capabilities the calls need (`requiredCapabilities`),
 * and for a device scoped below the account, `scopedDeviceRefusal`. */
export async function deviceRefusal(env: Env, userId: string, caller: Caller, items: readonly { path: string; input: unknown }[]): Promise<string | null> {
  const needed = requiredCapabilities(items);
  if ('unknown' in needed) return `Unknown procedure ${needed.unknown}`;
  const missing = needed.capabilities.find((capability) => !caller.device.capabilities.includes(capability));
  if (missing !== undefined) return `${caller.device.label} does not have the ${missing} permission`;
  if (caller.device.scope.kind === 'user') return null;
  return await scopedDeviceRefusal(env, userId, caller.device.scope, { principalId: caller.principalId, accountRole: caller.accountRole }, items);
}

/** The caller a client device `deviceId` is as it acts now, for calls made without its signature (a confirmed call, the
 * assistant over MCP): its grant verified again. The calls are then checked with `deviceRefusal`. */
export async function clientCaller(env: Env, deviceId: string): Promise<CredentialVaultResult<Caller>> {
  return await withDeviceAuthority(env, (view, now) => {
    const device = view.device(deviceId, now);
    const acting = view.devicePrincipal(deviceId);
    if (!device || !acting) return { status: 'error', error: { code: 'RPC_DEVICE_UNKNOWN', message: 'The client this call came through is revoked or expired' }, miss: true };
    return actingCaller(view, { device, ...acting }, null, []);
  });
}

/** The caller a batch signed by `admitted` runs as. With `actFor` (`?as=<bot>`, "Settings for"), every call must be one
 * of `BOT_MANAGED_PROCEDURES` and the signer must manage that active bot (`whyManageBot`): the batch then runs as the
 * bot, with account role Member. */
function actingCaller(view: Pick<DeviceVerifier, 'registry'>, admitted: { device: VerifiedDevice; principalId: string; accountRole: AccountRole }, actFor: string | null, paths: readonly string[]): DeviceVerdict<Caller> {
  const principals = view.registry?.principals ?? [];
  const signer = principals.find((principal) => principal.principalId === admitted.principalId);
  const caller: Caller = { ...admitted, bot: signer?.kind === 'bot', via: null };
  if (actFor === null) return { status: 'ok', value: caller };
  const refused = paths.find((path) => !isBotManagedProcedure(path));
  if (refused !== undefined) return { status: 'error', error: { code: 'BOT_PROCEDURE_REFUSED', message: `${refused} is never done for a bot: only its own settings are` }, miss: false };
  const bot = principals.find((principal) => principal.principalId === actFor && principal.kind === 'bot' && (principal.status ?? 'active') === 'active');
  if (!bot) return { status: 'error', error: { code: 'PRINCIPAL_NOT_FOUND', message: 'No such bot is on this team' }, miss: true };
  const name = bot.displayName ?? bot.principalId;
  const sponsor = bot.sponsor ? principals.find((principal) => principal.principalId === bot.sponsor) : undefined;
  const why = whyManageBot({ accountRole: admitted.accountRole }, { name, sponsor: sponsor ? { principalId: sponsor.principalId, name: sponsor.displayName ?? sponsor.principalId } : null });
  if (why !== null) return { status: 'error', error: { code: 'ACCOUNT_ROLE_FORBIDDEN', message: why }, miss: false };
  return { status: 'ok', value: { device: admitted.device, principalId: bot.principalId, accountRole: 'member', bot: true, via: `${signer?.displayName ?? admitted.principalId} for ${name}` } };
}

/** Where a batch's calls are, for a caller who is no Owner: the projects each call names, by `projectId` or by a workspace
 * id (`workspaceId`, `spaceId`; a base workspace's id is its project's), and what the caller may do in each. A workspace
 * nothing places (a deleted one) says nothing beside a project named with it, and alone is in no project. Each distinct
 * workspace and project is read once. */
interface CallPlaces { projects: ReadonlyMap<RpcEnvelopeCall, ReadonlySet<string>>; access: ReadonlyMap<string, ProjectAccess> }

async function callPlaces(env: Env, userId: string, items: readonly RpcEnvelopeCall[], caller: Pick<Caller, 'principalId' | 'accountRole'>): Promise<CallPlaces> {
  const named = items.map((item) => ({ item, ...namedTargets(item.input) })).filter(({ projects, workspaces }) => projects.length + workspaces.length > 0);
  if (caller.accountRole === 'owner' || named.length === 0) return { projects: new Map(), access: new Map() };
  const index = accountObject(env.USER_PROJECTS, userId), viewer: ProjectViewer = { principalId: caller.principalId, accountRole: caller.accountRole };
  const located = new Map(await Promise.all([...new Set(named.flatMap((call) => call.workspaces))].map(async (id) => [id, await index.locateWorkspace(id, { principalId: userId, accountRole: 'owner' })] as const)));
  const projects = new Map(named.map((call) => [call.item, new Set([...call.projects, ...call.workspaces.flatMap((id) => located.get(id) ?? (call.projects.length === 0 ? id : []))])]));
  const access = new Map(await Promise.all([...new Set([...projects.values()].flatMap((ids) => [...ids]))].map(async (id) => [id, await index.projectAccess(viewer, id)] as const)));
  return { projects, access };
}

/** The calls that name a project their caller is not in, each refused. Let through: what is answered for someone outside
 * (`answersOutsiders`), a call the caller's account role passes in every project (`teamReaches`: an Admin with a
 * project's Instructions), and the owner of a computer letting go of a workspace on it (`letsGoOf`). */
async function outsideCalls(env: Env, userId: string, items: readonly RpcEnvelopeCall[], caller: Pick<Caller, 'principalId' | 'accountRole'>, places: CallPlaces): Promise<ReadonlyMap<RpcEnvelopeCall, RpcRefusal>> {
  const refused = new Map<RpcEnvelopeCall, RpcRefusal>();
  for (const item of items) {
    const why = [...places.projects.get(item) ?? []].map((id) => places.access.get(id)).find((access) => access?.status === 'refused');
    if (why?.status !== 'refused' || !isGitSpaceProcedurePath(item.path) || answersOutsiders(item.path, item.input) || teamReaches(item.path, item.input, caller.accountRole)) continue;
    const machineId = letsGoOf(item.path, item.input);
    if (machineId !== null && (await accountObject(env.FLEET_CATALOG, userId).getMachine(machineId))?.owner === caller.principalId) continue;
    refused.set(item, { code: NOT_IN_PROJECT, message: why.reason });
  }
  return refused;
}

/** Why a batch is not answered: a call in a project its caller is not in (`outsideCalls`), or what the caller's roles do
 * not allow (`callerRefusal`). */
export async function procedurePolicyRefusal(env: Env, userId: string, items: readonly RpcEnvelopeCall[], caller: Caller): Promise<RpcRefusal | null> {
  const places = await callPlaces(env, userId, items, caller);
  const [outside] = (await outsideCalls(env, userId, items, caller, places)).values();
  return outside ?? callerRefusal(env, userId, items, caller, places);
}

/** The procedure policy for one batch, before any item is answered or forwarded to a machine: the account action each
 * procedure needs from the caller's account role (TEAMS-DESIGN §3), the administrative capability it needs from the
 * device, then its project actions. A call the role refuses on a machine the caller owns (`ownedMachineOf`), or a
 * terminal on a team machine, is read again as the machine's owner's. One refusal refuses the whole batch. */
async function callerRefusal(env: Env, userId: string, items: readonly RpcEnvelopeCall[], caller: Caller, places: CallPlaces): Promise<RpcRefusal | null> {
  for (const { path, input } of items) {
    let why: string | null = null;
    if (isGitSpaceProcedurePath(path)) {
      const action = procedurePolicyFor(path, input).account;
      why = action === undefined ? null : whyAccount(caller.accountRole, action);
      const machineId = why === null ? null : ownedMachineOf(path, input);
      const machine = machineId === null ? null : await accountObject(env.FLEET_CATALOG, userId).getMachine(machineId);
      if (machine !== null && (machine.owner === caller.principalId || (machine.owner === undefined && path.startsWith('terminals.')))) {
        const owned = procedurePolicyFor(path, input, true).account;
        why = owned === undefined ? null : whyAccount(caller.accountRole, owned);
      }
    }
    if (why !== null) return { code: 'ACCOUNT_ROLE_FORBIDDEN', message: why };
    const administration = requiredAdministrativeCapability(path, input);
    if (administration !== null && !deviceCanAdminister(caller.device, administration)) return { code: 'RPC_FORBIDDEN', message: `${path} requires team-scoped ${administration}` };
  }
  return projectPolicyRefusal(env, userId, items, caller, places);
}

/** The project half of the policy: each call's project actions (`projectActionsFor`) in every project it names. An Owner
 * leads every project and is not role-checked, nor is a call whose policy the caller's account role passes in every
 * project (`teamReaches`). Then a call that drives a workspace's agent or changes what machines do in it (`drive`) needs
 * its handle, an Owner's included (`handleRefusal`). None of it holds back the owner of a computer who lets go of a
 * workspace on it (`letsGoOf`). */
async function projectPolicyRefusal(env: Env, userId: string, calls: readonly RpcEnvelopeCall[], caller: Caller, places: CallPlaces): Promise<RpcRefusal | null> {
  const viewer: ProjectViewer = { principalId: caller.principalId, accountRole: caller.accountRole };
  const items: typeof calls[number][] = [];
  for (const call of calls) {
    const machineId = letsGoOf(call.path, call.input);
    if (machineId === null || (await accountObject(env.FLEET_CATALOG, userId).getMachine(machineId))?.owner !== caller.principalId) items.push(call);
  }
  if (caller.accountRole !== 'owner') {
    const refused = await projectRoleRefusal(env, items, caller, places);
    if (refused !== null) return refused;
  }
  const kinds: readonly NonNullable<ProcedurePolicy['drive']>[] = ['agent', 'machines'];
  for (const drives of kinds) {
    const driven = new Set(items.flatMap((item) => isGitSpaceProcedurePath(item.path) && procedurePolicyFor(item.path, item.input).drive === drives ? namedTargets(item.input).workspaces : []));
    for (const workspaceId of driven) {
      const why = await handleRefusal(env, userId, viewer, workspaceId, drives);
      if (why !== null) return { code: 'HANDLE_NOT_HELD', message: why };
    }
  }
  return null;
}

async function projectRoleRefusal(env: Env, items: readonly RpcEnvelopeCall[], caller: Pick<Caller, 'principalId' | 'accountRole' | 'bot'>, places: CallPlaces): Promise<RpcRefusal | null> {
  for (const call of items) {
    if (!isGitSpaceProcedurePath(call.path) || teamReaches(call.path, call.input, caller.accountRole)) continue;
    const actions = projectActionsFor(call.path, call.input);
    for (const projectId of places.projects.get(call) ?? []) {
      const held = places.access.get(projectId);
      if (held?.status !== 'member') continue;
      for (const action of actions) {
        if (call.path === 'workspace.create' && action.startsWith('phase.')) {
          const phase = WorkspacePhaseSchema.parse(action.slice('phase.'.length));
          const why = await phaseRefusal(env, { projectId, phase, by: { principalId: caller.principalId }, workspaceId: null });
          if (why !== null) return { code: 'PROJECT_ROLE_FORBIDDEN', message: why };
          continue;
        }
        const why = projectRefusal(held, action);
        if (why !== null) return { code: 'PROJECT_ROLE_FORBIDDEN', message: why };
      }
    }
  }
  return null;
}

const ALL_TARGETS: readonly ReleaseTarget[] = ['worker', 'machine', 'frontend'];
const launchTargetsSchema = z.object({ targets: z.array(releaseTargetSchema) });

/** A direct install upgrades only by deploying (`host.ts`): Back to default, a published launch and a launch with Worker
 * or frontend targets are refused before anything runs or is forwarded to a machine. A machine-only launch passes. */
function installLaunchRefusal(env: Env, items: readonly { path: string; input: unknown }[]): RpcRefusal | null {
  const host = accountHost(env);
  for (const { path, input } of items) {
    const targets = path === 'deployment.backToDefault' || path === 'deployment.launchPublished' ? ALL_TARGETS
      : path === 'deployment.launch' || path === 'deployment.launchRelease' ? launchTargetsSchema.safeParse(input).data?.targets : undefined;
    if (targets && installManaged(host, targets)) return { code: RELEASES_INSTALL_MANAGED, message: INSTALL_UPGRADES_SENTENCE };
  }
  return null;
}

/** One launch runs at a time: of two at once the platform swaps one Worker, and the computers would follow the other.
 * Asked here, before a computer builds for minutes; `TenantReleasesDO.launch` holds to it. */
async function launchRunningRefusal(env: Env, userId: string, items: readonly { path: string }[]): Promise<RpcRefusal | null> {
  if (!items.some(({ path }) => path === 'deployment.launch' || path === 'deployment.backToDefault' || path === 'deployment.launchPublished')) return null;
  const running = await onEitherRelease<boolean>(() => accountObject(env.TENANT_RELEASES, userId).launchRunning(), () => false);
  return running ? { code: 'LAUNCH_RUNNING', message: LAUNCH_RUNNING } : null;
}

/** A signed batch is answered by cloud authority or forwarded untouched to the
 * one machine explicitly named by every call. There is no default machine. A forwarded batch's audit rows are written
 * ahead; `settle` confirms them from the machine's answer. */
export type AccountRpcRoute =
  | { kind: 'response'; response: Response; procedures?: readonly string[]; target?: 'cloud' }
  | { kind: 'machine'; procedures: readonly string[]; machine: FleetMachineDefinition; settle(response: Response): Promise<void> };

const AUDIT_UNAVAILABLE = 'The audit log could not record this change, so nothing was changed; try again';

/** Answers an admitted cloud batch, its audit rows written ahead (`audit-batch.ts`) with `confirmedWith`, the step-up
 * its `PROCEDURE_STEP_UP` call spent; null when a fail-closed row could not be written, so nothing ran. The handler is
 * given `envelope.body`, never `request`'s own body, so it runs exactly the `envelope.items` that were admitted.
 * Only a stream is given the caller's signal, so it ends when its caller leaves. A unary call runs to its end either
 * way, and given an aborted signal the RPC server then throws its answer away: an MCP tool's call budget aborts an
 * in-process dispatch that cannot be cut short, so a change that was made answered nothing and its rows stayed
 * pending, read as `unknown` (SIMPLIFICATION 526). */
async function answerInCloud(env: Env, userId: string, request: Request, envelope: RpcEnvelope, caller: Caller, confirmedWith: string | null, confirmingInvite: { token: string; signerDeviceId: string } | null = null): Promise<Response | null> {
  const audit = await openBatchAudit(env, userId, envelope.items, caller, confirmedWith);
  if (!audit) return null;
  const { device } = caller;
  const client = device.kind === 'client';
  const confirmation = confirmedWith === null ? null : { confirmedWith, via: client ? device.label : null, viaDevice: client ? device.deviceId : null };
  const through = caller.via ? { via: caller.via, viaDevice: device.deviceId } : client ? { via: device.label, viaDevice: device.deviceId } : { via: null, viaDevice: null };
  const handler = createFetchHandler({
    router: accountRouter(env, userId, device.deviceId, device.scope, caller.principalId, caller.accountRole, caller.bot, env.ACCOUNT_URL, request.headers.get(STEP_UP_HEADER), confirmation, through, confirmingInvite, device), endpoint: new URL(request.url).pathname, maxBatchItems: MAX_BATCH_ITEMS, maxRequestBytes: MAX_REQUEST_BYTES, contractVersion: contractVersion ??= contractDigest(gitspaceContract), createContext: () => ({}),
    // Incident IDs shown to users must lead somewhere: log the cause server-side, never in the response.
    onInternalError: ({ incidentId, phase, cause, procedurePath }) => {
      console.error(JSON.stringify({ event: 'rpc_internal_error', incidentId, phase, procedurePath, message: cause instanceof Error ? cause.message : String(cause), stack: cause instanceof Error ? cause.stack : undefined }));
    },
  });
  await request.body?.cancel();
  const streaming = envelope.items.some((item) => gitspaceContract.procedures.get(item.path)?._def.kind === 'subscription');
  const response = await handler(new Request(request.url, { method: 'POST', headers: { 'content-type': request.headers.get('content-type') ?? '' }, body: envelope.body, ...(streaming ? { signal: request.signal } : {}) }));
  await audit.settle(response);
  response.headers.set('cache-control', 'private, no-store');
  return response;
}

/** A client's `PROCEDURE_STEP_UP` call (`ConfirmationVault.ask`): the answer its confirmed run gave, sent again once,
 * else the confirmation it waits on. Calls are matched by device, procedure and the SHA-256 of their input's JSON. */
export async function askStepUp(env: Env, userId: string, call: { body: string; contentType: string; item: { path: string; input: unknown }; stepUp: ProcedureStepUp }, caller: Caller): Promise<{ answered: Response } | { pending: ConfirmationRequired }> {
  const { projectId } = call.stepUp;
  const project = projectId === null ? undefined : (await accountObject(env.USER_PROJECTS, userId).list()).find((entry) => entry.id === projectId);
  const asked = await acrossRelease(async () => accountObject(env.CREDENTIALS, userId).askConfirmation({
    principalId: caller.principalId, deviceId: caller.device.deviceId, client: caller.device.label, procedure: call.item.path,
    digest: await sha256Hex(JSON.stringify(call.item.input)), input: JSON.stringify(call.item.input, null, 2), change: call.stepUp.change(project?.name ?? projectId ?? ''),
    body: call.body, contentType: call.contentType,
  }));
  if ('pending' in asked) return asked;
  const { answered } = asked;
  return { answered: new Response(answered.body, { status: answered.status, headers: { 'content-type': answered.contentType, 'x-result-rpc-contract': contractVersion ??= contractDigest(gitspaceContract), 'cache-control': 'private, no-store' } }) };
}

/** `askStepUp` for a signed client call: the answer, else the `STEP_UP_CONFIRM` refusal naming the confirmation. */
async function pendingConfirmation(env: Env, userId: string, call: { body: string; contentType: string; item: { path: string; input: unknown }; stepUp: ProcedureStepUp }, caller: Caller): Promise<Response> {
  const asked = await askStepUp(env, userId, call, caller);
  if ('answered' in asked) return asked.answered;
  const { pending } = asked;
  return transportError(403, STEP_UP_CONFIRM, `${pending.change}: this needs a passkey confirmation from the person this client acts for. They open ${pending.url} in a signed-in GitSpace browser and confirm it by ${pending.expiresAt}; GitSpace then makes the change once. Send this same call again to read its result.`, pending);
}

/** Answers `envelope` (of `contentType`) as an admitted `caller` without a signature: the procedure policy, then the
 * cloud answer with its audit rows, `confirmedWith` the passkey that confirmed it, if one did. */
export async function answerAdmitted(env: Env, userId: string, envelope: RpcEnvelope, contentType: string, caller: Caller, confirmedWith: string | null, confirmingInvite: { token: string; signerDeviceId: string } | null = null): Promise<Response> {
  const refused = await procedurePolicyRefusal(env, userId, envelope.items, caller);
  if (refused) return transportError(403, refused.code, refused.message);
  const request = new Request(new URL('/rpc', env.ACCOUNT_URL), { method: 'POST', headers: { 'content-type': contentType } });
  return await answerInCloud(env, userId, request, envelope, caller, confirmedWith, confirmingInvite) ?? transportError(503, 'AUDIT_UNAVAILABLE', AUDIT_UNAVAILABLE);
}

/** Finds the first call in `items` that needs a passkey step-up (`PROCEDURE_STEP_UP`). For `people.setAccountRole` and
 * `people.remove`, whether a passkey is needed depends on the target's current account role (`accountChangeNeedsStepUp`):
 * demoting an Admin to Member or removing a non-Owner takes none. */
export async function resolveStepUp<T extends { path: string; input: unknown }>(env: Env, userId: string, items: readonly T[], actor: { principalId: string; accountRole: AccountRole }): Promise<{ item: T; stepUp: ProcedureStepUp } | undefined> {
  for (const item of items) {
    const stepUp = procedureStepUp(item.path, item.input);
    if (!stepUp) continue;
    if (item.path === 'people.setAccountRole' || item.path === 'people.remove') {
      const targetId = stepUp.action.targets[0];
      if (targetId) {
        const people = await accountObject(env.CREDENTIALS, userId).teamPeople();
        const target = people.find((person) => person.principalId === targetId);
        const next = item.path === 'people.remove' ? 'removed' : (stepUp.action.targets[1] as AccountRole | undefined);
        if (!target || !next) continue;
        // A bot's role never changes (`botAccountRoleRefusal`): the handler refuses it, so no passkey is asked for.
        if (target.kind === 'bot' && next !== 'removed' && botAccountRoleRefusal(next) !== null) continue;
        if (whyChangeAccountRole({ actor: actor.accountRole, current: target.accountRole, next }) !== null) continue;
        const activeOwners = people.filter((person) => person.kind === 'person' && person.status === 'active' && person.accountRole === 'owner').length;
        if (target.status === 'active' && lastOwnerRefusal({ activeOwners, current: target.accountRole, next }) !== null) continue;
        if (!accountChangeNeedsStepUp({ current: target.accountRole, next })) continue;
      }
    } else if (item.path === 'people.signInLink') {
      if (actor.accountRole !== 'owner') continue;
    } else if (item.path === 'people.revoke' || item.path === 'people.cutOff') {
      const targetId = stepUp.action.targets[0];
      if (targetId) {
        const target = (await accountObject(env.CREDENTIALS, userId).teamPeople()).find((person) => person.principalId === targetId);
        if (!target || whyRevokeCredential({ actor: actor.accountRole, target: target.accountRole, own: actor.principalId === targetId }) !== null) continue;
      }
    } else if (item.path === 'invites.create') {
      const accountRole = item.input && typeof item.input === 'object' ? (item.input as { accountRole?: unknown }).accountRole : undefined;
      if (accountRole === 'owner' && whyAccount(actor.accountRole, 'account.owners') !== null) continue;
    }
    return { item, stepUp };
  }
  return undefined;
}

/** Runs a confirmed call once (`confirm-action.ts`), as the client that asked for it acts now: its grant verified again,
 * its scope and capabilities (`deviceRefusal`) and procedure policy checked again, and its audit rows recording the
 * passkey that confirmed it and the client it came through. A call the assistant asked for a Slack user
 * (`slackDeviceId`) runs as the active person that user is still linked to, who must be the person who confirmed it. */
export async function answerConfirmedCall(env: Env, userId: string, call: ConfirmedCall, confirmingInvite: { token: string; signerDeviceId: string } | null = null): Promise<Response> {
  const envelope = readRpcEnvelope(call.body, MAX_BATCH_ITEMS);
  if (!envelope) return transportError(400, 'RPC_ENVELOPE_INVALID', 'RPC request envelope is invalid');
  let caller: Caller;
  const slack = slackDeviceUser(call.deviceId);
  if (slack !== null) {
    const linked = await accountObject(env.CREDENTIALS, userId).slackLinkedPerson(slack.teamId, slack.slackUserId);
    if (linked === null || linked.principalId !== call.principalId) return transportError(403, 'SLACK_LINK_REQUIRED', 'The Slack account that asked for this change is no longer linked to you');
    caller = slackPersonCaller(call.deviceId, linked);
  } else {
    const admitted = await clientCaller(env, call.deviceId);
    if (admitted.status === 'error') return transportError(admitted.error.code === DEVICE_AUTHORITY_UNAVAILABLE ? 503 : 403, admitted.error.code, admitted.error.message);
    caller = admitted.value;
  }
  const outside = await deviceRefusal(env, userId, caller, envelope.items);
  if (outside !== null) return transportError(403, 'RPC_FORBIDDEN', outside);
  return await answerAdmitted(env, userId, envelope, call.contentType, caller, call.confirmedWith, confirmingInvite);
}

/** Called after the account's active-state and tenant-hostname checks. */
export async function handleAccountCloudRpc(request: Request, env: Env, userId: string): Promise<AccountRpcRoute> {
  if (request.method !== 'POST') return { kind: 'response', response: transportError(405, 'RPC_METHOD_INVALID', 'RPC requests must use POST') };
  const copy = request.clone();
  const body = await readBody(copy);
  if (!body) {
    // A tee branch's cancellation waits for its sibling; cancel both together.
    await Promise.all([copy.body?.cancel(), request.body?.cancel()]);
    return { kind: 'response', response: transportError(413, 'RPC_REQUEST_TOO_LARGE', 'RPC request exceeds the account limit') };
  }
  const asked = readRpcEnvelope(new TextDecoder().decode(body), MAX_BATCH_ITEMS);
  if (!asked) return { kind: 'response', response: transportError(400, 'RPC_ENVELOPE_INVALID', 'RPC request envelope is invalid') };
  const procedures = [...new Set(asked.items.map((item) => item.path))];
  const reject = (status: number, code: string, text: string): AccountRpcRoute => ({ kind: 'response', response: transportError(status, code, text), procedures });
  // Only what reads is answered on an install that is asleep; a machine's own calls have no machine there.
  if (isAsleep(env) && asked.items.some(item => gitspaceContract.procedures.get(item.path)?._def.kind === 'mutation' || accountRpcAuthority(item.path) === 'machine')) return reject(503, ASLEEP_CODE, ASLEEP);
  for (const item of asked.items) {
    if (!accountRpcAuthority(item.path)) return reject(404, 'RPC_PROCEDURE_UNKNOWN', `Unknown procedure ${item.path}`);
  }
  // The machine checks the capabilities and scope of the work it runs; the cloud admits the device and its person
  // first, so the procedure policy covers machine work too.
  const machineRouted = asked.items.some((item) => accountRpcAuthority(item.path) === 'machine');
  let capabilities: DeviceCapability[] = [];
  if (!machineRouted) {
    // A CPU-limit kill leaves no later log line; joining this line by request ID names the batch.
    console.log(JSON.stringify({ event: 'rpc_start', procedures, items: asked.items.length, requestBytes: body.byteLength }));
    const needed = requiredCapabilities(asked.items);
    if ('unknown' in needed) return reject(404, 'RPC_PROCEDURE_UNKNOWN', `Unknown procedure ${needed.unknown}`);
    capabilities = needed.capabilities;
  }
  const url = new URL(request.url);
  // Runtime and Chatter routing perform canonical project/workspace scope checks after this signature admission; a
  // `scopedProcedure` is admitted for a project-scoped device here, and its targets are checked once the caller is known.
  const accountScope = !machineRouted && !asked.items.every(item => item.path.startsWith('runtime.') || item.path.startsWith('chatter.') || scopedProcedure(item.path));
  const authorized = await withDeviceAuthority(env, (view, now) => view.authorizeRequest({
    header: request.headers.get(RPC_DEVICE_HEADER), method: 'POST', target: `${url.pathname}${url.search}`, body, capabilities, accountScope,
  }, now));
  if (authorized.status === 'error') {
    const { code, message: text } = authorized.error;
    return reject(code === 'RPC_FORBIDDEN' ? 403 : code === DEVICE_AUTHORITY_UNAVAILABLE ? 503 : 401, code, text);
  }
  // A joined person's invitation projects that redeeming did not apply (the Worker stopped between the vault and the
  // project index) are applied before their first call is judged against their projects.
  if (authorized.value.joinPending) await applyTeamJoins(env, userId, { principalId: authorized.value.principalId });
  // "Settings for" a bot (`?as=`) runs the batch as the bot; any other batch as its signer.
  const acting = await withDeviceAuthority(env, (view) => actingCaller(view, authorized.value, url.searchParams.get(BOT_ACT_PARAM), procedures));
  if (acting.status === 'error') return reject(acting.error.code === DEVICE_AUTHORITY_UNAVAILABLE ? 503 : 403, acting.error.code, acting.error.message);
  const caller = acting.value;
  if (!machineRouted && caller.device.scope.kind !== 'user') {
    const outside = await scopedDeviceRefusal(env, userId, caller.device.scope, { principalId: caller.principalId, accountRole: caller.accountRole }, asked.items);
    if (outside !== null) return reject(403, 'RPC_FORBIDDEN', outside);
  }
  const places = await callPlaces(env, userId, asked.items, caller);
  const outsiders = await outsideCalls(env, userId, asked.items, caller, places);
  const [outside] = outsiders.values();
  // The other calls of such a batch are answered as if they had come alone. Calls for a machine all name one.
  const parted = outside === undefined || machineRouted ? null : partlyRefused(asked, outsiders);
  if (outside !== undefined && parted === null) return reject(403, outside.code, outside.message);
  const envelope = parted?.rest ?? asked, { items } = envelope;
  const refused = await callerRefusal(env, userId, items, caller, places);
  if (refused) return reject(403, refused.code, refused.message);
  const managed = installLaunchRefusal(env, items);
  if (managed) return reject(409, managed.code, managed.message);
  const second = await launchRunningRefusal(env, userId, items);
  if (second) return reject(409, second.code, second.message);
  // A `PROCEDURE_STEP_UP` call (TEAMS-DESIGN §8) runs for a browser whose proof it spends here, alone in its batch: one
  // proof names one change. Any other device's call waits for its person as a pending confirmation.
  const stepped = await resolveStepUp(env, userId, items, caller);
  let confirmedWith: string | null = null;
  if (stepped) {
    if (items.length > 1) return reject(400, 'STEP_UP_SEPARATE_BATCH', `${stepped.item.path} is confirmed with a passkey, so it is sent in a batch of its own`);
    if (caller.device.kind !== 'browser') {
      return { kind: 'response', response: await pendingConfirmation(env, userId, { body: envelope.body, contentType: request.headers.get('content-type') ?? '', item: stepped.item, stepUp: stepped.stepUp }, caller), procedures };
    }
    const proof = request.headers.get(STEP_UP_HEADER);
    const spent = await accountObject(env.CREDENTIALS, userId).consumeStepUp({ deviceId: caller.device.deviceId, action: stepped.stepUp.action, proof });
    // An old page sends no proof and cannot ask for one: only a reload loads the page that asks.
    if (spent.status === 'error') return reject(403, spent.error.code, proof === null ? `${spent.error.message}. If GitSpace did not ask you to confirm, reload the page to load the version that does.` : spent.error.message);
    confirmedWith = stepUpConfirmation(spent.value);
  }
  /** Answers the admitted batch, on `machine` or in the cloud, its audit rows written ahead (`audit-batch.ts`). */
  const answer = async (machine: FleetMachineDefinition | null): Promise<AccountRpcRoute> => {
    if (!machine) {
      const response = await answerInCloud(env, userId, request, envelope, caller, confirmedWith);
      return response ? { kind: 'response', response: await parted?.answer(response) ?? response, procedures, target: 'cloud' } : reject(503, 'AUDIT_UNAVAILABLE', AUDIT_UNAVAILABLE);
    }
    const audit = await openBatchAudit(env, userId, items, caller, null);
    if (!audit) return reject(503, 'AUDIT_UNAVAILABLE', AUDIT_UNAVAILABLE);
    return { kind: 'machine', procedures, machine, settle: (response) => audit.settle(response) };
  };
  const terminals = items.filter((item) => accountRpcAuthority(item.path) === 'machine' && item.path.startsWith('terminals.'));
  if (terminals.length > 0) {
    // A terminal runs where the caller chose; it never follows a placement holder or an arbitrary online machine.
    if (terminals.length !== items.length) return reject(400, 'RPC_MIXED_AUTHORITY_BATCH', 'Terminal operations require a separate signed batch');
    const targets = items.map((item) => rpcCallTarget(item.path, item.input));
    const target = targets[0];
    if (target?.kind !== 'terminal') return reject(400, 'TERMINAL_MACHINE_REQUIRED', 'Terminal operations must name the machine that runs the terminal');
    if (targets.some((other) => other?.kind !== 'terminal' || other.spaceId !== target.spaceId || other.machineId !== target.machineId)) {
      return reject(400, 'RPC_MIXED_TERMINAL_BATCH', 'Terminal operations for different workspaces or machines require separate signed batches');
    }
    const authority = accountObject(env.SPACE_AUTHORITY, `${userId}:${target.spaceId}`);
    if (!await authority.runtimeTerminalMachine(target.machineId)) {
      return reject(409, 'TERMINAL_MACHINE_NOT_ATTACHED', `Machine ${target.machineId} is not a ready cache of this workspace; attach it to open terminals there`);
    }
    const machine = await accountObject(env.FLEET_CATALOG, userId).getMachine(target.machineId);
    if (machine?.state !== 'online' || machine.desiredState !== 'online' || !machine.rpcEndpoint) return reject(503, 'TERMINAL_MACHINE_OFFLINE', `Machine ${target.machineId} is not online`);
    return answer(machine);
  }
  const named = items.filter((item) => accountRpcAuthority(item.path) === 'machine');
  if (named.length > 0) {
    // A release builds, and a project's repository is copied in, on the machine the caller chose; neither follows a
    // placement holder or an arbitrary online machine.
    if (named.length !== items.length) return reject(400, 'RPC_MIXED_AUTHORITY_BATCH', 'Machine operations require a separate signed batch');
    const targets = items.map((item) => rpcCallTarget(item.path, item.input));
    const target = targets[0];
    if (target?.kind !== 'machine') return reject(400, 'LAUNCH_MACHINE_REQUIRED', 'A launch or a project copy must name the machine that runs it');
    if (targets.some((other) => other?.kind !== 'machine' || other.machineId !== target.machineId)) return reject(400, 'RPC_MIXED_MACHINE_BATCH', 'Operations on different machines require separate signed batches');
    const machine = await accountObject(env.FLEET_CATALOG, userId).getMachine(target.machineId);
    if (!machine || machine.desiredState === 'removed') return reject(409, 'LAUNCH_MACHINE_NOT_ENROLLED', `Machine ${target.machineId} is not enrolled in this team`);
    if (machine.state !== 'online' || machine.desiredState !== 'online' || !machine.rpcEndpoint) return reject(503, 'LAUNCH_MACHINE_OFFLINE', `Machine ${machine.label || target.machineId} is not online; start it or choose another machine`);
    // A project's origin is read with that machine's own Git access. Someone's own computer does it for anyone the
    // project's policy allows once it is attached to the project's own space; before that only its owner asks, while they
    // hold that space. Following a copy (`project.seedOperation`) asks nothing new of it.
    if (machine.owner !== undefined) {
      const own = machine.owner === caller.principalId;
      const asked = new Set(items.flatMap((item) => item.path.startsWith('project.') && !(own && item.path === 'project.seedOperation') ? namedTargets(item.input).projects : []));
      for (const projectId of asked) {
        const space = { projectId, workspaceId: projectId };
        const attached = await accountObject(env.SPACE_AUTHORITY, `${userId}:${projectId}`).runtimeAttachmentRecords(space);
        if (attached.some((item) => item.machineId === machine.id && item.state !== 'detached')) continue;
        const refusal = own ? await machineWorkRefusal(env, machine.id, space, caller.principalId)
          : `${machine.label} is someone’s own computer, which copies a project in only when its owner asks. Use a team machine or one of your own.`;
        if (refusal !== null) return reject(403, 'MACHINE_ACCESS_DENIED', refusal);
      }
      return answer(machine);
    }
    // A team machine may have no checkout in the project: its key works there for what it is asked here, while that runs.
    // Asked while the catalog cannot record it, it would be refused once the catalog can: whoever asks waits instead.
    const tasks = await openMachineTasks(env, machine.id, items).catch((error: unknown) => {
      if (error instanceof ReleaseUpdatingError) return error;
      throw error;
    });
    if (tasks instanceof ReleaseUpdatingError) return reject(503, 'RELEASE_UPDATING', tasks.message);
    const route = await answer(machine);
    return route.kind === 'machine' ? { ...route, settle: async (response) => { await Promise.all([route.settle(response), tasks.settle(response)]); } } : route;
  }
  // A browser decides as the person; any other device only when granted `operator.decide`.
  if (items.some(item => requiresOperatorDecision(item.path, item.input)) && !deviceHasCapability(caller.device, 'operator.decide')) {
    return reject(403, 'RPC_FORBIDDEN', 'Deciding as the person requires the operator.decide permission');
  }
  return answer(null);
}
