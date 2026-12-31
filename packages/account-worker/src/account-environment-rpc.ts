import { accountObject } from './account-objects.js';
import { projectSites } from './chrome-sites.js';
import { readEnvironmentImport } from './environment-import.js';
import { lifecycleRetired } from './machine-profiles.js';
import type { EnvironmentRevisionChange, ProjectViewer } from './project-authority.js';
import type { SecretShell } from './project-secrets.js';
import { acrossRelease, onEitherRelease } from './release-worker.js';
import { projectRefusal } from './runtime-access.js';
import { secretUser, shellsReaching } from './secret-delivery.js';
import { SECRET_SHELL_FEATURE } from '@gitspace/protocol/deployment';
import {
  executionHash, browserOriginHash, projectEnvironmentState, workspaceBrowserSites, EnvironmentError, environmentFailure, parseEnvironmentBundleJson, LifecycleMutationSchema,
  assertLifecycleCommandAuthorized, isLifecycleRunActive, parseLifecycleRunRequest, ServiceTokenRequestSchema, type LifecycleMutation, type LifecycleRunRequest, type LifecycleState,
} from '@gitspace/protocol-environment';
import { deviceCanAdminister, projectRepositories, type GitSpaceRpcContext, type VerifiedDevice } from '@gitspace/protocol';
import { ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import {
  getWorkspaceEnvironmentContract, approveWorkspaceEnvironmentExecutionContract,
  revokeWorkspaceEnvironmentApprovalContract,
  getWorkspaceEnvironmentRunLogContract, cancelWorkspaceEnvironmentRunContract, type OpenSecretShell, type WorkspaceEnvironmentView,
  putWorkspaceEnvironmentBundleContract, setWorkspaceEnvironmentProfileContract,
  putWorkspaceEnvironmentValueContract, deleteWorkspaceEnvironmentValueContract,
  runWorkspaceEnvironmentChecksContract, runWorkspaceEnvironmentPhaseContract,
  getWorkspaceServiceTokensContract, mintWorkspaceServiceTokenContract, rotateWorkspaceServiceTokenKeyContract, revokeWorkspaceServiceTokenContract,
  getWorkspaceServiceSharesContract, createWorkspaceServiceShareContract, revokeWorkspaceServiceShareContract,
  listEnvironmentRevisionsContract, getEnvironmentRevisionContract, saveEnvironmentRevisionContract, rollBackEnvironmentRevisionContract,
  proposeEnvironmentRevisionContract, approveEnvironmentRevisionContract, declineEnvironmentRevisionContract,
  importEnvironmentContract, reimportEnvironmentContract,
} from '@gitspace/protocol/rpc-contract';
import type { DirectAuditAction } from '@gitspace/protocol/audit';
import type { GitSpaceProcedurePath } from '@gitspace/protocol/account-rpc';
import { procedurePolicyFor } from '@gitspace/protocol/teams';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { mintServiceToken, revokeServiceToken, rotateServiceTokenKey, serviceTokensView } from './service-tokens.js';
import { createServiceShare, revokeServiceShare, serviceSharesView } from './service-shares.js';
import { appendAuditBestEffort } from './turn-starters.js';

/** Cloud reads do not possess, materialize, or start an agent in the workspace; edits land in cloud state alone. A
 * lifecycle actor is the principal (who approves) on `deviceId` (`machineId`, where from). A workspace in a project
 * the principal is not in reads as absent. Approving and cancelling runs need `lifecycle.control`, which the account
 * RPC checks before dispatch. */
export function environmentCloudProcedures(env: Env, userId: string, deviceId: string, viewer: ProjectViewer, currentDevice: () => Promise<VerifiedDevice>) {
  const { principalId } = viewer;
  const server = serverRpc.context<GitSpaceRpcContext>();
  const projects = accountObject(env.USER_PROJECTS, userId);
  const authorityFor = async (spaceId: string) => {
    const projectId = await projects.locateWorkspace(spaceId, viewer);
    if (!projectId) throw new EnvironmentError('NotFound', 'Workspace does not belong to this team', { spaceId });
    const authority = accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
    // The workspace object owns the workspace's environment.
    return { projectId, authority, space: accountObject(env.SPACE_AUTHORITY, `${userId}:${spaceId}`), identity: { projectId, workspaceId: spaceId } };
  };
  /** The workspace object's stored environment; it derives the configuration again only when the workspace's files
   * changed since. */
  const currentState = async (spaceId: string) => {
    const { space, identity } = await authorityFor(spaceId);
    return space.currentLifecycleState(identity);
  };
  /** `shells`, those open in the project, as the workspace `spaceId`'s panel shows them: the viewer's own, and those of
   * whoever else gets theirs here. A command runs on one of the workspace's machines, so one is kept from it only when
   * every machine there is refused it. */
  const openShells = async (projectId: string, spaceId: string, shells: readonly SecretShell[]): Promise<OpenSecretShell[]> => {
    const at = { projectId, workspaceId: spaceId }, space = accountObject(env.SPACE_AUTHORITY, `${userId}:${spaceId}`);
    const [people, attachments, off] = await Promise.all([
      accountObject(env.CREDENTIALS, userId).teamPeople(), space.runtimeAttachmentRecords(at), onEitherRelease<{ principalId: string; said: string } | null>(async () => space.runtimeTurnOff(at), () => null),
    ]);
    const machines = attachments.filter((item) => item.state !== 'detached');
    const outdated = machines.length > 0 && !machines.some((item) => item.capabilities.includes(SECRET_SHELL_FEATURE));
    const reach = (await Promise.all([...new Set(shells.map((shell) => shell.principalId))].map(async (owner) =>
      (await Promise.all((machines.length > 0 ? machines.map((item) => item.machineId) : [null]).map((machineId) => shellsReaching(env, { principalId: owner, ...at, machineId })))).flat()))).flat();
    return shells.flatMap((shell) => {
      const refusals = reach.filter((entry) => entry.id === shell.id).map((entry) => entry.refused);
      const notHere = refusals.includes(null) ? outdated ? 'the workspace’s computer runs a GitSpace release that can’t take it: update it' : null : refusals[0] ?? null;
      if (shell.principalId !== principalId && notHere !== null) return [];
      const person = people.find((candidate) => candidate.principalId === shell.principalId);
      return [{
        id: shell.id, principalId: shell.principalId, person: person?.displayName ?? person?.email ?? shell.principalId, name: shell.name, scope: shell.scope, openedAt: shell.openedAt, expiresAt: shell.expiresAt,
        script: shell.script ?? null, notHere, off: notHere === null && off?.principalId === shell.principalId ? off.said : null,
      }];
    });
  };
  /** Account values, the secret names the viewer's scripts may use there (`listEffective` by rule), whether the viewer
   * set each value the project asks for, what is unlocked there (`openShells`) and the secrets the viewer may unlock
   * from a browser (`shellOffers`) join the state; a project's base workspace has the project's id. */
  const view = async (spaceId: string, lifecycle: LifecycleState): Promise<WorkspaceEnvironmentView> => {
    const workspaceId = spaceId === lifecycle.projectId ? null : spaceId;
    const secrets = accountObject(env.PROJECT_SECRETS, userId);
    const user = await secretUser(env, userId, { principalId, projectId: lifecycle.projectId, workspaceId });
    const [global, metadata, asked, shells, offers, current, retired, listed] = await Promise.all([
      projects.getEnvironmentValues(),
      secrets.listEffective(lifecycle.projectId, workspaceId, user),
      acrossRelease(() => secrets.askedStates(lifecycle.projectId, principalId, user.actor)),
      acrossRelease(() => secrets.listShells(lifecycle.projectId)),
      acrossRelease(() => secrets.shellOffers(lifecycle.projectId, spaceId, { ...user, actor: { ...user.actor, device: 'browser' } })),
      acrossRelease(() => accountObject(env.PROJECT_AUTHORITY, `${userId}:${lifecycle.projectId}`).currentEnvironment()),
      lifecycleRetired(env, lifecycle.projectId, lifecycle),
      projectSites(env, userId, lifecycle.projectId),
    ]);
    const open = shells.length > 0 ? await openShells(lifecycle.projectId, spaceId, shells) : [];
    lifecycle.values.global = global;
    const allowed = listed.filter((site) => !site.proposed);
    return {
      ...projectEnvironmentState(lifecycle, current?.n ?? null, retired),
      browserSites: await Promise.all(workspaceBrowserSites(lifecycle, allowed).map(async ({ pattern, level }) => ({ pattern, state: 'approved' as const, hash: await browserOriginHash(pattern), level }))),
      configuredSecrets: metadata.map((secret) => secret.name),
      secretMetadata: metadata,
      askedSecrets: asked,
      shells: open,
      shellOffers: offers,
    };
  };
  const get = server.implement(getWorkspaceEnvironmentContract).handler(async ({ input, errors }) => {
    try {
      return ok(await view(input.spaceId, await currentState(input.spaceId)));
    } catch (error) {
      const failure = environmentFailure(error);
      return err(failure ? errors.EnvironmentFailure(failure) : errors.OperationFailed({ operation: 'read cloud environment', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  /** Saved into the cloud working copy, the commit history every environment read derives the definition from. */
  const putBundle = server.implement(putWorkspaceEnvironmentBundleContract).handler(async ({ input, errors }) => {
    try {
      const bundle = parseEnvironmentBundleJson(input.bundleJson);
      const { projectId } = await authorityFor(input.spaceId);
      await accountObject(env.SPACE_AUTHORITY, `${userId}:${input.spaceId}`).runtimeWriteEnvironmentBundle({ projectId, workspaceId: input.spaceId }, `${JSON.stringify(bundle, null, 2)}\n`);
      return ok(await view(input.spaceId, await currentState(input.spaceId)));
    } catch (error) {
      const failure = environmentFailure(error);
      return err(failure ? errors.EnvironmentFailure(failure) : errors.OperationFailed({ operation: 'save workspace environment bundle', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  /** Validated as the lifecycle transition validates; global values belong to the account, not the project. */
  const edit = async (spaceId: string, candidate: Extract<LifecycleMutation, { op: 'profile' | 'value' }>) => {
    const parsed = LifecycleMutationSchema.safeParse(candidate);
    if (!parsed.success) throw new EnvironmentError('InvalidConfiguration', 'Invalid lifecycle mutation', { detail: parsed.error.message });
    const { space, identity } = await authorityFor(spaceId);
    // The checkpoint's bundle decides which profiles exist, as a machine's checkout did.
    const state = await currentState(spaceId);
    const mutation = parsed.data;
    if (mutation.op === 'value' && mutation.scope === 'global') {
      await projects.setEnvironmentValue(mutation.name, mutation.value);
      return view(spaceId, state);
    }
    const device = await currentDevice();
    const result = await space.mutateLifecycleState(identity, mutation, { actorId: principalId, machineId: deviceId, kind: device.kind, lifecycleControl: false });
    if (result.status === 'error') throw new EnvironmentError(result.failure.code, result.failure.message, result.failure.context);
    return view(spaceId, result.state);
  };
  const setProfile = server.implement(setWorkspaceEnvironmentProfileContract).handler(async ({ input, errors }) => {
    try { return ok(await edit(input.spaceId, { op: 'profile', profile: input.profile })); }
    catch (error) {
      const failure = environmentFailure(error);
      return err(failure ? errors.EnvironmentFailure(failure) : errors.OperationFailed({ operation: 'set workspace environment profile', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const putValue = server.implement(putWorkspaceEnvironmentValueContract).handler(async ({ input, errors }) => {
    try { return ok(await edit(input.spaceId, { op: 'value', scope: input.scope, name: input.name, value: input.value })); }
    catch (error) {
      const failure = environmentFailure(error);
      return err(failure ? errors.EnvironmentFailure(failure) : errors.OperationFailed({ operation: 'save workspace environment value', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const deleteValue = server.implement(deleteWorkspaceEnvironmentValueContract).handler(async ({ input, errors }) => {
    try { return ok(await edit(input.spaceId, { op: 'value', scope: input.scope, name: input.name, value: null })); }
    catch (error) {
      const failure = environmentFailure(error);
      return err(failure ? errors.EnvironmentFailure(failure) : errors.OperationFailed({ operation: 'delete workspace environment value', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const approve = async (spaceId: string, input: Extract<LifecycleMutation, { op: 'approval' }>) => {
    const device = await currentDevice();
    const { space, identity } = await authorityFor(spaceId);
    if (input.approved) {
      const state = await currentState(spaceId);
      const origin = state.browserOrigins.find((entry) => entry.hash === input.executionHash);
      if (origin) throw new EnvironmentError('PermissionDenied', `${origin.pattern} is allowed for the whole project, in Project settings › Sites & test people (projects.sites.put)`);
      const execution = state.executions.find((entry) => entry.hash === input.executionHash);
      if (!execution) throw new EnvironmentError('ContentChanged', 'Refresh the environment and review current content before approving');
      if (await executionHash({ kind: execution.kind, command: execution.content }) !== execution.hash) throw new EnvironmentError('ContentChanged', 'Execution preview does not match its content hash');
    }
    const result = await space.mutateLifecycleState(identity, input, { actorId: principalId, machineId: deviceId, kind: device.kind, lifecycleControl: true });
    if (result.status === 'error') throw new EnvironmentError(result.failure.code, result.failure.message, result.failure.context);
    return view(spaceId, result.state);
  };
  const approveExecution = server.implement(approveWorkspaceEnvironmentExecutionContract).handler(async ({ input, errors }) => {
    try { return ok(await approve(input.spaceId, { op: 'approval', scope: input.scope, executionHash: input.executionHash, approved: true, ...(input.level ? { level: input.level } : {}) })); }
    catch (error) {
      const failure = environmentFailure(error);
      return err(failure ? errors.EnvironmentFailure(failure) : errors.OperationFailed({ operation: 'approve lifecycle execution', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const revokeApproval = server.implement(revokeWorkspaceEnvironmentApprovalContract).handler(async ({ input, errors }) => {
    try { return ok(await approve(input.spaceId, { op: 'approval', scope: input.scope, executionHash: input.executionHash, approved: false })); }
    catch (error) {
      const failure = environmentFailure(error);
      return err(failure ? errors.EnvironmentFailure(failure) : errors.OperationFailed({ operation: 'revoke lifecycle approval', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const runLog = server.implement(getWorkspaceEnvironmentRunLogContract).handler(async ({ input, errors }) => {
    try {
      const { space, identity } = await authorityFor(input.spaceId);
      return ok(await space.getLifecycleRunLog(identity, input.runId, input.offset ?? 0));
    } catch (error) {
      const failure = environmentFailure(error);
      return err(failure ? errors.EnvironmentFailure(failure) : errors.OperationFailed({ operation: 'read lifecycle log', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const cancelRun = server.implement(cancelWorkspaceEnvironmentRunContract).handler(async ({ input, errors }) => {
    try {
      const device = await currentDevice();
      const { space, identity } = await authorityFor(input.spaceId);
      const actor = { actorId: principalId, machineId: deviceId, kind: device.kind, lifecycleControl: true };
      let result = await space.mutateLifecycleState(identity, { op: 'cancel', runId: input.runId }, actor);
      if (result.status === 'error') return err(errors.EnvironmentFailure(result.failure));
      let run = result.state.runs.find((entry) => entry.id === input.runId);
      if (!run) throw new EnvironmentError('NotFound', 'Lifecycle run does not belong to this workspace', { runId: input.runId });
      // Cancel always ends a run: one whose machine is not connected cannot be stopped there, so it ends now.
      if (isLifecycleRunActive(run) && !await accountObject(env.FLEET_CATALOG, userId).machineConnected(run.machineId)) {
        result = await space.mutateLifecycleState(identity, { op: 'interrupt', runId: run.id, reason: 'Cancelled while its machine was offline' }, actor);
        if (result.status === 'error') return err(errors.EnvironmentFailure(result.failure));
        run = result.state.runs.find((entry) => entry.id === input.runId) ?? run;
      }
      return ok(run);
    } catch (error) {
      const failure = environmentFailure(error);
      return err(failure ? errors.EnvironmentFailure(failure) : errors.OperationFailed({ operation: 'cancel lifecycle run', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  /** Accepted here, then dispatched by the workspace runtime to the cache machine the caller named; the run's
   * state, log, cancellation and recovery stay in the cloud ledger. No other machine is ever chosen. Lifecycle control
   * is the device's and, for anyone but an Owner, the environment approval of their project role. */
  const run = async (spaceId: string, machineId: string, candidate: LifecycleRunRequest) => {
    const request = parseLifecycleRunRequest(candidate);
    assertLifecycleCommandAuthorized(request.phase, { lifecycleControl: deviceCanAdminister(await currentDevice(), 'lifecycle.control') });
    const { projectId } = await authorityFor(spaceId);
    if (viewer.accountRole !== 'owner') assertLifecycleCommandAuthorized(request.phase, { lifecycleControl: projectRefusal(await projects.projectAccess(viewer, projectId), 'environment.approve') === null });
    const result = await accountObject(env.SPACE_AUTHORITY, `${userId}:${spaceId}`).runtimeEnvironmentRun({ projectId, workspaceId: spaceId, machineId, principalId, request });
    if (result.status === 'error') throw new EnvironmentError(result.failure.code, result.failure.message, result.failure.context);
    return result.run;
  };
  const runChecks = server.implement(runWorkspaceEnvironmentChecksContract).handler(async ({ input, errors }) => {
    try { return ok(await run(input.spaceId, input.machineId, { runId: input.runId, phase: 'checks', deadlineAt: input.deadlineAt })); }
    catch (error) {
      const failure = environmentFailure(error);
      return err(failure ? errors.EnvironmentFailure(failure) : errors.OperationFailed({ operation: 'run workspace environment checks', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const runPhase = server.implement(runWorkspaceEnvironmentPhaseContract).handler(async ({ input, errors }) => {
    try { return ok(await run(input.spaceId, input.machineId, { runId: input.runId, phase: input.phase, rerun: input.rerun ?? false, interactive: input.interactive, deadlineAt: input.deadlineAt })); }
    catch (error) {
      const failure = environmentFailure(error);
      return err(failure ? errors.EnvironmentFailure(failure) : errors.OperationFailed({ operation: `run workspace environment ${input.phase}`, message: error instanceof Error ? error.message : String(error) }));
    }
  });
  /** Service tokens of a workspace service whose routes set `tokens: true`; the workspace must be this account's. */
  const serviceTokens = server.implement(getWorkspaceServiceTokensContract).handler(async ({ input, errors }) => {
    try {
      await authorityFor(input.spaceId);
      return ok(await serviceTokensView(env, input.spaceId, input.service));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'read service tokens', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const mintToken = server.implement(mintWorkspaceServiceTokenContract).handler(async ({ input, errors }) => {
    try {
      await authorityFor(input.spaceId);
      const { spaceId: _spaceId, ...request } = input;
      return ok(await mintServiceToken(env, input.spaceId, ServiceTokenRequestSchema.parse(request)));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'sign service token', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const rotateKey = server.implement(rotateWorkspaceServiceTokenKeyContract).handler(async ({ input, errors }) => {
    try {
      await authorityFor(input.spaceId);
      return ok(await rotateServiceTokenKey(env, input.spaceId, input.service));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'rotate service token key', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const revokeToken = server.implement(revokeWorkspaceServiceTokenContract).handler(async ({ input, errors }) => {
    try {
      await authorityFor(input.spaceId);
      return ok(await revokeServiceToken(env, input.spaceId, input.service, input.url, input.tokenId));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'revoke service token', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const serviceShares = server.implement(getWorkspaceServiceSharesContract).handler(async ({ input, errors }) => {
    try {
      const { projectId } = await authorityFor(input.spaceId);
      return ok(await serviceSharesView(env, viewer, projectId, input.spaceId, input.hostname));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'read service shares', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const createShare = server.implement(createWorkspaceServiceShareContract).handler(async ({ input, errors }) => {
    try {
      const { projectId } = await authorityFor(input.spaceId);
      return ok(await createServiceShare(env, viewer, {
        projectId, spaceId: input.spaceId, hostname: input.hostname, mode: input.mode, ttlSeconds: input.ttlSeconds, label: input.label, path: input.path,
      }));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'create service share', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  const revokeShare = server.implement(revokeWorkspaceServiceShareContract).handler(async ({ input, errors }) => {
    try {
      const { projectId } = await authorityFor(input.spaceId);
      return ok(await revokeServiceShare(env, viewer, projectId, input.spaceId, input.hostname, input.shareId));
    } catch (error) {
      return err(errors.OperationFailed({ operation: 'revoke service share', message: error instanceof Error ? error.message : String(error) }));
    }
  });
  /** The project's revision store for a call to `path`, for a caller with a role in it (Owners lead every project) or
   * one whose account role the path's policy lets into every project (`ProcedurePolicy.team`: Admins with its
   * Instructions); the account policy has already refused a write the role does not allow. Anyone else reads and
   * proposes nothing. */
  const revisionStore = async (projectId: string, path: Extract<GitSpaceProcedurePath, `environment.revisions.${string}`>) => {
    const refused = await projects.projectReach(viewer, projectId, procedurePolicyFor(path, { projectId }).team);
    if (refused !== null) throw new Error(refused);
    return accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
  };
  /** The client a write comes through, when not a browser. */
  const through = async () => {
    const device = await currentDevice();
    return device.kind === 'client' ? { via: device.label, viaDevice: device.deviceId } : { via: null, viaDevice: null };
  };
  /** Records a revision change in the audit log and answers with the project's revisions. */
  const recorded = async (projectId: string, path: Extract<GitSpaceProcedurePath, `environment.revisions.${string}`>, from: { via: string | null; viaDevice: string | null }, change: { action: Extract<DirectAuditAction, `environment.revision.${string}`>; detail: Readonly<Record<string, string>> }) => {
    await appendAuditBestEffort(env, { actor: principalId, subject: null, projectId, ...from, ...change });
    return (await revisionStore(projectId, path)).environmentRevisions();
  };
  const failed = (operation: string, error: unknown) => ({ operation, message: error instanceof Error ? error.message : String(error) });
  /** The revision a write made; a refusal fails the call with its reason. */
  const written = (change: EnvironmentRevisionChange) => {
    if ('refused' in change) throw new Error(change.refused);
    return change.revision;
  };
  const listRevisions = server.implement(listEnvironmentRevisionsContract).handler(async ({ input, errors }) => {
    try { return ok(await (await revisionStore(input.projectId, 'environment.revisions.list')).environmentRevisions()); }
    catch (error) { return err(errors.OperationFailed(failed('list environment revisions', error))); }
  });
  const getRevision = server.implement(getEnvironmentRevisionContract).handler(async ({ input, errors }) => {
    try {
      const revision = await (await revisionStore(input.projectId, 'environment.revisions.get')).environmentRevision(input.n);
      if (revision === null) throw new Error(`The project has no revision ${input.n}`);
      return ok(revision);
    } catch (error) { return err(errors.OperationFailed(failed('get environment revision', error))); }
  });
  const saveRevision = server.implement(saveEnvironmentRevisionContract).handler(async ({ input, errors }) => {
    try {
      const from = await through();
      const saved = written(await (await revisionStore(input.projectId, 'environment.revisions.save')).saveEnvironmentRevision({ expected: input.expected, snapshot: input.snapshot, summary: input.summary, by: principalId, via: from.via }));
      return ok(await recorded(input.projectId, 'environment.revisions.save', from, { action: 'environment.revision.save', detail: { n: String(saved.n), summary: saved.summary } }));
    } catch (error) { return err(errors.OperationFailed(failed('save environment revision', error))); }
  });
  const rollBackRevision = server.implement(rollBackEnvironmentRevisionContract).handler(async ({ input, errors }) => {
    try {
      const from = await through();
      const saved = written(await (await revisionStore(input.projectId, 'environment.revisions.rollBack')).rollBackEnvironmentRevision({ n: input.n, expected: input.expected, by: principalId, via: from.via }));
      return ok(await recorded(input.projectId, 'environment.revisions.rollBack', from, { action: 'environment.revision.rollback', detail: { n: String(saved.n), from: String(input.n) } }));
    } catch (error) { return err(errors.OperationFailed(failed('roll back environment revision', error))); }
  });
  const proposeRevision = server.implement(proposeEnvironmentRevisionContract).handler(async ({ input, errors }) => {
    try {
      const from = await through();
      const proposed = written(await (await revisionStore(input.projectId, 'environment.revisions.propose')).proposeEnvironmentRevision({ snapshot: input.snapshot, summary: input.summary, by: principalId, via: from.via }));
      return ok(await recorded(input.projectId, 'environment.revisions.propose', from, { action: 'environment.revision.propose', detail: { n: String(proposed.n), summary: proposed.summary } }));
    } catch (error) { return err(errors.OperationFailed(failed('propose environment revision', error))); }
  });
  const approveRevision = server.implement(approveEnvironmentRevisionContract).handler(async ({ input, errors }) => {
    try {
      const from = await through();
      const approved = written(await (await revisionStore(input.projectId, 'environment.revisions.approve')).approveEnvironmentRevision(input.n, principalId));
      return ok(await recorded(input.projectId, 'environment.revisions.approve', from, { action: 'environment.revision.approve', detail: approved.n === input.n ? { n: String(approved.n) } : { n: String(approved.n), proposed: String(input.n) } }));
    } catch (error) { return err(errors.OperationFailed(failed('approve environment revision', error))); }
  });
  const declineRevision = server.implement(declineEnvironmentRevisionContract).handler(async ({ input, errors }) => {
    try {
      const from = await through();
      const declined = written(await (await revisionStore(input.projectId, 'environment.revisions.decline')).declineEnvironmentRevision(input.n, principalId, input.reason));
      return ok(await recorded(input.projectId, 'environment.revisions.decline', from, { action: 'environment.revision.decline', detail: { n: String(declined.n), reason: declined.declineReason ?? '' } }));
    } catch (error) { return err(errors.OperationFailed(failed('decline environment revision', error))); }
  });
  /** Reads the project's first repository and proposes what it found (`proposeEnvironmentImport`); `once` is the
   * automatic import, which reads nothing after the first. */
  const imported = async (projectId: string, once: boolean) => {
    const path = once ? 'environment.revisions.import' : 'environment.revisions.reimport';
    const store = await revisionStore(projectId, path);
    if (once && (await store.environmentRevisions()).importState !== 'pending') return store.environmentRevisions();
    const project = await store.getProject();
    if (project === null) throw new Error('Project does not belong to this team');
    const read = await readEnvironmentImport({ code: new ArtifactsCodeStore(env.ARTIFACTS), projectId, projectName: project.name, repositories: projectRepositories(project) });
    const from = await through();
    const change = await store.proposeEnvironmentImport({ read, once, by: principalId, via: from.via });
    if ('proposed' in change) return store.environmentRevisions();
    const proposal = written(change);
    return recorded(projectId, path, from, { action: 'environment.revision.import', detail: { n: String(proposal.n), commit: proposal.imported?.commit ?? '' } });
  };
  const importOnce = server.implement(importEnvironmentContract).handler(async ({ input, errors }) => {
    try { return ok(await imported(input.projectId, true)); }
    catch (error) { return err(errors.OperationFailed(failed('import the environment', error))); }
  });
  const reimport = server.implement(reimportEnvironmentContract).handler(async ({ input, errors }) => {
    try { return ok(await imported(input.projectId, false)); }
    catch (error) { return err(errors.OperationFailed(failed('import the environment', error))); }
  });
  return {
    get, putBundle, setProfile, putValue, deleteValue, approve: approveExecution, revokeApproval, cancelRun, runLog, runChecks, runPhase,
    serviceTokens, mintServiceToken: mintToken, rotateServiceTokenKey: rotateKey, revokeServiceToken: revokeToken,
    serviceShares, createServiceShare: createShare, revokeServiceShare: revokeShare,
    revisions: {
      list: listRevisions, get: getRevision, save: saveRevision, rollBack: rollBackRevision, propose: proposeRevision, approve: approveRevision, decline: declineRevision,
      import: importOnce, reimport,
    },
  };
}
