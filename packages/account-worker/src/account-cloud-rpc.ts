import { accountObject, principalObject } from './account-objects.js';
import { accountRpcAuthority, rpcCallTarget } from '@gitspace/protocol/account-rpc';
import { DEVICE_AUTHORITY_UNAVAILABLE, DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE, deviceAuthority, withDeviceAuthority } from './device-authority.js';
import { AgentIncidentChangeSchema } from '@gitspace/protocol-agent';
import { MachineDiscardRequired } from '@gitspace/protocol/machine-discard';
import {
  credentialProtocolBase64, deviceCanAdminister, deviceHasCapability, requiredAdministrativeCapability, requiredCapability, requiresImageSelectionControl, requiresOperatorDecision, RPC_DEVICE_HEADER, verifyDeviceGrantRecord,
  parseRuntimeSettings, runtimeSettingsView, GITSPACE_SOURCE_PROJECT_ROLE, type RuntimeConfigDocument,
  type DeviceCapability, type GitSpaceRpcContext, type VerifiedDevice,
} from '@gitspace/protocol';
import {
  gitspaceContract, getUserSettingsContract, updateUserSettingsContract, reserveUserHandleContract,
  getGitIdentityContract, getRuntimeSettingsContract, setRuntimeSettingContract, settingsStateContract, listMachinesContract,
  createSandboxMachineContract, updateMachineNotesContract, updateMachineAgentAttachContract,
  sleepMachineContract, resumeMachineContract, destroyMachineContract, removeMachineContract,
  listCloudImagesContract, getCloudImageDefaultContract, setCloudImageDefaultContract,
  setCloudImageContract, retryCloudImageContract, cancelCloudImageContract, recoverCloudImageContract,
  listProjectsContract, listDevicesContract, revokeDeviceContract,
  getComposioSetupContract, putComposioSetupContract, deleteComposioSetupContract,
  ensureGitSpaceProjectContract,
  spaceViewContract, setWorkspaceRelationsContract, renameWorkspaceContract, createProjectContract, deploymentStatusContract, deploymentDiscardLaunchContract, deploymentBackToDefaultContract, deploymentLaunchPublishedContract, deploymentCheckCanonicalContract,
  environmentStateContract, recordIncidentContract, refreshProjectRemoteContract, projectOriginCheckContract, setProjectOriginCheckContract,
} from '@gitspace/protocol/rpc-contract';
import { inferenceListContract, inferenceCreateContract, inferenceUpdateContract, inferenceDeleteContract, inferenceAssignContract } from '@gitspace/protocol/rpc-contract';
import { shipPlanContract, stackStatusContract } from '@gitspace/protocol/rpc-contract';
import { parse } from 'devalue';
import { contractDigest, err, ok } from 'result-rpc';
import { createFetchHandler, serverRpc } from 'result-rpc/server';
import { z } from 'zod';
import { ComposioPluginGateway } from './composio-plugins.js';
import type { FleetMachineDefinition } from './fleet-catalog.js';
import { controlFleetMachine, removePairedMachine, provisionManagedSandbox, readTenantDeployment, backToDefault, launchPublishedRelease, checkCanonicalHead, discardTenantLaunch } from './application.js';
import type { DeploymentStatus } from '@gitspace/protocol/deployment';
import { inspectorCloudProcedures } from './account-inspector-rpc.js';
import { chatterCloudProcedures } from './chatter-rpc.js';
import { ensureAccountGitSpaceProject } from './gitspace-project.js';
import { environmentCloudProcedures } from './account-environment-rpc.js';
import { configurationCloudProcedures } from './account-configuration-rpc.js';
import { runtimeCloudProcedures } from './account-runtime-rpc.js';
import { speechCloudProcedures } from './speech.js';
import { personalProviderCloudProcedures, providerCloudProcedures } from './account-provider-rpc.js';
import { githubCloudProcedures } from './account-github-rpc.js';
import { storageIncidentProcedures } from './storage-quarantine.js';
import { createCloudProject, projectOperationView, readCloudSpaceView } from './cloud-project.js';
import { readCloudStackStatus } from './cloud-stack-status.js';
import { readCloudShipPlan } from './cloud-ship-plan.js';
import { refreshProjectRemote } from './project-remote.js';
import { workspaceLifecycleCloudProcedures } from './account-workspace-rpc.js';
import type { ProjectViewer } from './project-authority.js';
import { PROCEDURE_POLICY, isGitSpaceProcedurePath, procedurePolicyFor, projectActionsFor, whyAccount, whyRevokeCredential, type AccountRole, type ProcedurePolicy } from '@gitspace/protocol/teams';
import { handleRefusal, projectRefusal } from './runtime-access.js';
import { applyTeamJoins, teamCloudProcedures } from './account-team-rpc.js';
import { auditCloudProcedures } from './account-audit-rpc.js';
import { handleCloudProcedures } from './account-handle-rpc.js';
import { notesCloudProcedures } from './account-notes-rpc.js';
import { namedTargets, openBatchAudit } from './audit-batch.js';
import { STEP_UP_HEADER } from '@gitspace/protocol/device-grant';

const MAX_REQUEST_BYTES = 512 * 1024;
const MAX_BATCH_ITEMS = 32;
/** The contract's digest, computed by the first RPC request: hashing every procedure's schemas took about 5 ms of the
 * worker's startup at module load. */
let contractVersion: string | undefined;
const itemSchema = z.object({ path: z.string().min(1), input: z.unknown() });
const envelopeSchema = z.union([
  itemSchema.extend({ v: z.literal(1) }).transform((item) => [item]),
  z.object({ v: z.literal(1), batch: z.array(itemSchema.extend({ id: z.string() })).min(1).max(MAX_BATCH_ITEMS) }).transform((envelope) => envelope.batch),
]);
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

function transportError(status: number, code: string, text: string): Response {
  return Response.json({ error: { code, message: text } }, { status, headers: { 'cache-control': 'private, no-store' } });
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


/** `deviceId` signed the request; `principalId` is the person, bot or system it acts as (the owner, the account ID, for
 * unmapped devices), and `accountRole` that principal's account role. Projects the principal is not in read as absent.
 * `stepUp`: the request's passkey step-up (`x-gitspace-step-up`), spent by the one team or secret-rule change it names. */
function accountRouter(env: Env, userId: string, deviceId: string, principalId: string, accountRole: AccountRole, origin: string, stepUp: string | null) {
  const viewer: ProjectViewer = { principalId, accountRole };
  const server = serverRpc.context<GitSpaceRpcContext>();
  const vault = accountObject(env.CREDENTIALS, userId);
  // Profile, Git author and defaults belong to the principal; runtime config, the Git SSH identity and the snapshot to the account.
  const settings = principalObject(env.USER_SETTINGS, principalId);
  const accountSettings = accountObject(env.USER_SETTINGS, userId);
  const catalog = accountObject(env.FLEET_CATALOG, userId);
  const deviceRecords = async () => {
    const [root, records] = await Promise.all([vault.rootPublicKey(), vault.listDeviceGrants()]);
    if (!root) throw new Error('Account credential authority is not configured');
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
  /** The current grant from the isolate's registry; a revocation reaches it within one refresh. */
  const currentDevice = async () => {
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

  const getSettings = server.implement(getUserSettingsContract).handler(async ({ errors }) => {
    try { return ok(await settings.get(deviceId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'get user settings', message: message(error) })); }
  });
  const updateSettings = server.implement(updateUserSettingsContract).handler(async ({ input, errors }) => {
    try {
      const current = await settings.get(deviceId);
      if (input.profile.handle !== current.profile.handle) throw new Error('Handle changes require settings.reserveHandle');
      const result = await settings.update(deviceId, input);
      return result.status === 'conflict' ? err(errors.SettingsConflict(result)) : ok(result.value);
    } catch (error) { return err(errors.OperationFailed({ operation: 'update user settings', message: message(error) })); }
  });
  const reserveHandle = server.implement(reserveUserHandleContract).handler(async ({ input, errors }) => {
    try {
      const handle = input.handle.trim().toLowerCase();
      if (!/^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/u.test(handle)) throw new Error('Handle must be 1 to 30 lowercase letters, numbers, or hyphens');
      const current = await settings.get(deviceId);
      if (current.profile.handle && current.profile.handle !== handle) throw new Error('GitSpace handles are permanent');
      if (handle !== env.TENANT_ID) throw new Error('Account handles are assigned by the platform and cannot be changed here');
      const result = await settings.setHandle(deviceId, input.expectedRevision, handle);
      if (result.status === 'conflict') {
        return err(errors.SettingsConflict(result));
      }
      return ok(result.value);
    } catch (error) { return err(errors.OperationFailed({ operation: 'reserve user handle', message: message(error) })); }
  });
  const getGit = server.implement(getGitIdentityContract).handler(async ({ errors }) => {
    try {
      const identity = await accountSettings.getGitIdentity();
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
  const settingsState = server.implement(settingsStateContract).handler(async ({ errors }) => {
    try { return ok({ ...await accountSettings.snapshot(), accountId: userId, principalId, accountRole }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read settings', message: message(error) })); }
  });

  const machines = server.implement(listMachinesContract).handler(async ({ errors }) => {
    try { return ok(await catalog.listMachines()); }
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
      return ok(listed.map((project) => ({ ...project, updatedAt: new Date(project.updatedAt), archivedAt: project.archivedAt ? new Date(project.archivedAt) : null })));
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
    desired: status.desired, defaultRelease: status.defaultRelease, current: status.current, machineExecution: status.machineExecution, launch: status.launch, canonical: status.canonical,
    releases: status.releases.map(({ sha, label, source, builtBy, createdAt, artifacts, status: outcome, error, machineErrors, machineLaunchedAt, startupTimeMs, startupWarning }) => ({ sha, label, source, builtBy, createdAt, artifacts, status: outcome, error, machineErrors, machineLaunchedAt, startupTimeMs, startupWarning })),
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
  const createProject = server.implement(createProjectContract).handler(async ({ input, errors }) => {
    try {
      const { project, operation } = await createCloudProject(env, userId, input);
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
  const spaceView = server.implement(spaceViewContract).handler(async ({ input, errors }) => {
    try {
      if ((await projectIndex.projectAccess(viewer, input.projectId)).status !== 'member') return err(errors.ProjectNotFound({ projectId: input.projectId }));
      const view = await readCloudSpaceView(env, userId, input.projectId);
      if (input.workspaceId !== null && !view.workspaces.some((workspace) => workspace.id === input.workspaceId)) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      return ok(view);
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
  const shipPlan = server.implement(shipPlanContract).handler(async ({ input, errors }) => {
    try {
      const projectId = await projectIndex.locateWorkspace(input.workspaceId, viewer);
      const plan = projectId ? await readCloudShipPlan(env, userId, projectId, input.workspaceId) : null;
      return plan ? ok(plan) : err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
    } catch (error) { return err(errors.OperationFailed({ operation: 'read ship plan', message: message(error) })); }
  });


  const environmentState = server.implement(environmentStateContract).handler(async ({ input, errors }) => {
    try {
      const projectId = await projectIndex.locateWorkspace(input.spaceId, viewer);
      if (!projectId) throw new Error('Workspace does not belong to this account');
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
      const [records, view] = await Promise.all([deviceRecords(), currentView()]);
      return ok(records.filter(({ record }) => managesEveryone || view.devicePrincipal(record.binding.deviceId)?.principalId === principalId).map(({ record, verified }) => ({
        deviceId: record.binding.deviceId, kind: record.invite.invite.kind, label: record.binding.label,
        scope: record.invite.invite.scope.kind === 'user' ? 'user' : record.invite.invite.scope.kind === 'project' ? `project:${record.invite.invite.scope.projectId}`
          : record.invite.invite.scope.kind === 'projects' ? `projects:${record.invite.invite.scope.projectIds.join(',')}` : `workspace:${record.invite.invite.scope.workspaceId}`,
        capabilities: [...record.invite.invite.capabilities], boundAt: new Date(record.binding.boundAt).toISOString(),
        expiresAt: verified?.expiresAt ? new Date(verified.expiresAt).toISOString() : null,
        revokedAt: record.revokedAt === null ? null : new Date(record.revokedAt).toISOString(),
        active: verified !== null, current: record.binding.deviceId === deviceId,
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

  const configuration = configurationCloudProcedures(env, userId, deviceId, viewer, origin, stepUp);
  const lifecycle = workspaceLifecycleCloudProcedures(env, userId, viewer);
  return server.router({
    runtime: runtimeCloudProcedures(env, userId, deviceId, viewer),
    inference: { list: inferenceList, create: inferenceCreate, update: inferenceUpdate, delete: inferenceDelete, assign: inferenceAssign },
    speech: speechCloudProcedures(env, userId, deviceId, viewer),
    secrets: configuration.secrets, configuration: configuration.configuration, skills: configuration.skills, automations: configuration.automations,
    chatter: chatterCloudProcedures(env, userId, deviceId, viewer),
    settings: { get: getSettings, update: updateSettings, reserveHandle, git: { get: getGit }, runtime: { get: getRuntime, set: setRuntime }, state: settingsState },
    machines, machine: { createSandbox, updateNotes, updateAgentAttach, sleep, resume, destroy, remove, image: { list: images, set: setImage, retry: retryImage, cancel: cancelImage, recover: recoverImage, defaults: { get: imageDefault, set: setImageDefault } } }, project: { list: projects, create: createProject, ensureGitSpace, remote: { refresh: refreshRemote, checkInterval, setCheckInterval }, ...lifecycle.project },
    space: { view: spaceView }, workspace: { setRelations, rename, stackStatus, shipPlan, handle: handleCloudProcedures(env, userId, viewer), notes: notesCloudProcedures(env, userId, deviceId, viewer), ...lifecycle.workspace }, incidents: { record: recordIncident },
    devices: { list: devices, revoke }, deployment: { status: deploymentStatus, checkCanonical: deploymentCheckCanonical, discardLaunch: deploymentDiscardLaunch, backToDefault: deploymentBackToDefault, launchPublished: deploymentLaunchPublished }, providers: providerCloudProcedures(env, userId),
    personal: { providers: personalProviderCloudProcedures(env, userId, principalId) },
    ...teamCloudProcedures(env, userId, { deviceId, principalId, accountRole, stepUp }),
    ...auditCloudProcedures(env, userId, { principalId, accountRole }),
    storageIncidents: storageIncidentProcedures(env),
    github: githubCloudProcedures(env),
    mcp: { ...configuration.mcp, composio: { ...configuration.mcp.composio, setup: { get: getComposio, put: setComposio, delete: deleteComposio } } },
    inspector: inspectorCloudProcedures(env, userId, viewer, currentDevice),
    environment: { ...environmentCloudProcedures(env, userId, deviceId, viewer, currentDevice), state: environmentState },
  });
}

/** Who signed a batch, as `authorizeRequest` admitted it. */
interface Caller { device: VerifiedDevice; principalId: string; accountRole: AccountRole }
interface Refusal { code: string; message: string }

const policyByPath: Readonly<Record<string, ProcedurePolicy | undefined>> = PROCEDURE_POLICY;

/** The procedure policy for one batch, before any item is answered or forwarded to a machine: the account action each
 * procedure needs from the caller's account role (TEAMS-DESIGN §3), the administrative capability it needs from the
 * device, then its project actions. One refusal refuses the whole batch. */
async function procedurePolicyRefusal(env: Env, userId: string, items: readonly { path: string; input: unknown }[], caller: Caller): Promise<Refusal | null> {
  for (const item of items) {
    const action = isGitSpaceProcedurePath(item.path) ? procedurePolicyFor(item.path, item.input).account : undefined;
    const why = action === undefined ? null : whyAccount(caller.accountRole, action);
    if (why !== null) return { code: 'ACCOUNT_ROLE_FORBIDDEN', message: why };
    const administration = requiredAdministrativeCapability(item.path, item.input);
    if (administration !== null && !deviceCanAdminister(caller.device, administration)) return { code: 'RPC_FORBIDDEN', message: `${item.path} requires account-scoped ${administration}` };
  }
  return projectPolicyRefusal(env, userId, items, caller);
}

/** The project half of the policy: each call's project actions (`projectActionsFor`) in every project its input names,
 * by `projectId` or by a workspace id (`workspaceId`, `spaceId`) the index places; a base workspace's id is its
 * project's. The batch reads each distinct workspace's project and each distinct project's role once. An Owner leads
 * every project and is not role-checked. A project the caller is not in passes here: each handler refuses a project
 * its caller does not see, in its own words. Then a call that drives a workspace's agent (`drive`) needs its handle,
 * an Owner's included (`handleRefusal`). */
async function projectPolicyRefusal(env: Env, userId: string, items: readonly { path: string; input: unknown }[], caller: Caller): Promise<Refusal | null> {
  const viewer: ProjectViewer = { principalId: caller.principalId, accountRole: caller.accountRole };
  if (caller.accountRole !== 'owner') {
    const refused = await projectRoleRefusal(env, userId, items, viewer);
    if (refused !== null) return refused;
  }
  const driven = new Set(items.flatMap((item) => policyByPath[item.path]?.drive === true ? namedTargets(item.input).workspaces : []));
  for (const workspaceId of driven) {
    const why = await handleRefusal(env, userId, viewer, workspaceId);
    if (why !== null) return { code: 'HANDLE_NOT_HELD', message: why };
  }
  return null;
}

async function projectRoleRefusal(env: Env, userId: string, items: readonly { path: string; input: unknown }[], viewer: ProjectViewer): Promise<Refusal | null> {
  const calls = items.flatMap((item) => {
    const actions = isGitSpaceProcedurePath(item.path) ? projectActionsFor(item.path, item.input) : [];
    if (actions.length === 0) return [];
    return [{ actions, ...namedTargets(item.input) }];
  });
  if (calls.length === 0) return null;
  const index = accountObject(env.USER_PROJECTS, userId);
  const located = new Map(await Promise.all([...new Set(calls.flatMap((call) => call.workspaces))].map(async (id) => [id, await index.locateWorkspace(id, viewer) ?? id] as const)));
  const projectsOf = calls.map((call) => new Set([...call.projects, ...call.workspaces.map((id) => located.get(id) ?? id)]));
  const access = new Map(await Promise.all([...new Set(projectsOf.flatMap((projects) => [...projects]))].map(async (id) => [id, await index.projectAccess(viewer, id)] as const)));
  for (const [position, call] of calls.entries()) {
    for (const projectId of projectsOf[position] ?? []) {
      const held = access.get(projectId);
      if (held?.status !== 'member') continue;
      for (const action of call.actions) {
        const why = projectRefusal(held, action);
        if (why !== null) return { code: 'PROJECT_ROLE_FORBIDDEN', message: why };
      }
    }
  }
  return null;
}

/** A signed batch is answered by cloud authority or forwarded untouched to the
 * one machine explicitly named by every call. There is no default machine. A forwarded batch's audit rows are written
 * ahead; `settle` confirms them from the machine's answer. */
export type AccountRpcRoute =
  | { kind: 'response'; response: Response; procedures?: readonly string[]; target?: 'cloud' }
  | { kind: 'machine'; procedures: readonly string[]; machine: FleetMachineDefinition; settle(response: Response): Promise<void> };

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
  let items: z.infer<typeof envelopeSchema>;
  try { items = envelopeSchema.parse(parse(new TextDecoder().decode(body))); }
  catch { return { kind: 'response', response: transportError(400, 'RPC_ENVELOPE_INVALID', 'RPC request envelope is invalid') }; }
  const procedures = [...new Set(items.map((item) => item.path))];
  const reject = (status: number, code: string, text: string): AccountRpcRoute => ({ kind: 'response', response: transportError(status, code, text), procedures });
  for (const item of items) {
    if (!accountRpcAuthority(item.path)) return reject(404, 'RPC_PROCEDURE_UNKNOWN', `Unknown procedure ${item.path}`);
  }
  // The machine checks the capabilities and scope of the work it runs; the cloud admits the device and its person
  // first, so the procedure policy covers machine work too.
  const machineRouted = items.some((item) => accountRpcAuthority(item.path) === 'machine');
  const capabilities: DeviceCapability[] = [];
  if (!machineRouted) {
    // A CPU-limit kill leaves no later log line; joining this line by request ID names the batch.
    console.log(JSON.stringify({ event: 'rpc_start', procedures, items: items.length, requestBytes: body.byteLength }));
    for (const item of items) {
      const procedure = gitspaceContract.procedures.get(item.path);
      if (!procedure) return reject(404, 'RPC_PROCEDURE_UNKNOWN', `Unknown procedure ${item.path}`);
      const capability = requiredCapability(item.path, procedure._def.kind);
      if (!capabilities.includes(capability)) capabilities.push(capability);
      if (requiresImageSelectionControl(item.path, item.input) && !capabilities.includes('deployment.control')) capabilities.push('deployment.control');
    }
  }
  const url = new URL(request.url);
  // Runtime and Chatter routing perform canonical project/workspace scope checks after this signature admission.
  const accountScope = !machineRouted && !items.every(item => item.path.startsWith('runtime.') || item.path.startsWith('chatter.'));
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
  const refused = await procedurePolicyRefusal(env, userId, items, authorized.value);
  if (refused) return reject(403, refused.code, refused.message);
  /** Answers the admitted batch, on `machine` or in the cloud, its audit rows written ahead (`audit-batch.ts`). */
  const answer = async (machine: FleetMachineDefinition | null): Promise<AccountRpcRoute> => {
    const audit = await openBatchAudit(env, userId, items, authorized.value);
    if (!audit) return reject(503, 'AUDIT_UNAVAILABLE', 'The audit log could not record this change, so nothing was changed; try again');
    if (machine) return { kind: 'machine', procedures, machine, settle: (response) => audit.settle(response) };
    const handler = createFetchHandler({
      router: accountRouter(env, userId, authorized.value.device.deviceId, authorized.value.principalId, authorized.value.accountRole, env.ACCOUNT_URL, request.headers.get(STEP_UP_HEADER)), endpoint: url.pathname, maxBatchItems: MAX_BATCH_ITEMS, maxRequestBytes: MAX_REQUEST_BYTES, contractVersion: contractVersion ??= contractDigest(gitspaceContract), createContext: () => ({}),
      // Incident IDs shown to users must lead somewhere: log the cause server-side, never in the response.
      onInternalError: ({ incidentId, phase, cause, procedurePath }) => {
        console.error(JSON.stringify({ event: 'rpc_internal_error', incidentId, phase, procedurePath, message: cause instanceof Error ? cause.message : String(cause), stack: cause instanceof Error ? cause.stack : undefined }));
      },
    });
    const response = await handler(request);
    await audit.settle(response);
    response.headers.set('cache-control', 'private, no-store');
    return { kind: 'response', response, procedures, target: 'cloud' };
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
    if (!machine || machine.desiredState === 'removed') return reject(409, 'LAUNCH_MACHINE_NOT_ENROLLED', `Machine ${target.machineId} is not enrolled in this account`);
    if (machine.state !== 'online' || machine.desiredState !== 'online' || !machine.rpcEndpoint) return reject(503, 'LAUNCH_MACHINE_OFFLINE', `Machine ${machine.label || target.machineId} is not online; start it or choose another machine`);
    return answer(machine);
  }
  // A browser decides as the person; any other device only when granted `operator.decide`.
  if (items.some(item => requiresOperatorDecision(item.path, item.input)) && !deviceHasCapability(authorized.value.device, 'operator.decide')) {
    return reject(403, 'RPC_FORBIDDEN', 'Deciding as the person requires the operator.decide permission');
  }
  return answer(null);
}
