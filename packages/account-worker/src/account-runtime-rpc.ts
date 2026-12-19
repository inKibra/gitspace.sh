import { accountObject } from './account-objects.js';
import { deviceCanAdminister, deviceHasCapability, scopeAllowsWorkspace, type DeviceCapability, type GitSpaceRpcContext, type VerifiedDevice } from '@gitspace/protocol';
import {
  runtimeSnapshotContract, runtimeSubmitContract, runtimeCancelContract,
  runtimeAnswerContract, runtimeWatchContract, runtimeSessionContract,
  runtimeCacheAttachmentRequestContract, runtimeAttachmentDetachRequestContract,
  runtimeBrowserTrustContract, runtimeDraftContract,
  runtimeServicesContract, runtimeSyncContract,
} from '@gitspace/protocol/rpc-contract';
import { RuntimeIdentitySchema, RuntimeWatchEventsSchema, RuntimeSnapshotSchema } from '@gitspace/protocol-runtime';
import { RuntimeSessionResultSchema } from '@gitspace/protocol-runtime/session-controls';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { z } from 'zod';
import { handleRefusal, requireVisibleWorkspace } from './runtime-access.js';
import { SESSION_COMMAND_CLASS, type ProjectAction } from '@gitspace/protocol/teams';
import type { ProjectViewer } from './project-authority.js';
import { observeRuntimeRequest } from './account-runtime-control.js';
import { isBotPrincipal, shipHolderRefusal } from './turn-starters.js';
import { DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE, deviceAuthority } from './device-authority.js';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Device scope is checked first, then the principal's place in the project; the workspace object then authorizes
 * from its own metadata. Possession of a project id is not authority. */
export async function requireRuntimeAccess(
  env: Env, userId: string, deviceId: string, viewer: ProjectViewer,
  input: z.infer<typeof RuntimeIdentitySchema>, capability: DeviceCapability,
  resolveDevice?: () => Promise<VerifiedDevice>,
) {
  let device: VerifiedDevice | null;
  if (resolveDevice) {
    try { device = await resolveDevice(); } catch { device = null; }
  } else {
    const view = await deviceAuthority(env).current();
    if (!view) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
    device = view.device(deviceId, Date.now());
  }
  if (!device || !device.capabilities.includes(capability)) throw new Error('Runtime authorization has expired or lacks permission');
  if (!scopeAllowsWorkspace(device.scope, input.projectId, input.workspaceId)) throw new Error('Workspace is outside the device scope');
  return { device, ...await requireVisibleWorkspace(env, userId, viewer, input, capability !== 'rpc.read') };
}

/** The principal is who a person's lifecycle approval through an answer names; drafts and sessions stay the device's. */
export function runtimeCloudProcedures(env: Env, userId: string, deviceId: string, viewer: ProjectViewer, currentDevice?: () => Promise<VerifiedDevice>) {
  const { principalId } = viewer;
  const server = serverRpc.context<GitSpaceRpcContext>();
  // Every procedure answers a result; one holding an error is logged as failed.
  const observed = <A extends { input: object }, R extends { isErr(): boolean }>(operation: string, handler: (args: A) => Promise<R>) => (args: A) => observeRuntimeRequest(
    'browser', operation, 'workspaceId' in args.input && typeof args.input.workspaceId === 'string' ? args.input.workspaceId : null, () => handler(args), result => result.isErr());
  const snapshot = server.implement(runtimeSnapshotContract).handler(observed('runtime.snapshot', async ({ input, errors }) => {
    try {
      const { authority } = await requireRuntimeAccess(env, userId, deviceId, viewer, input, 'rpc.read', currentDevice);
      return ok(RuntimeSnapshotSchema.parse(await (await authority.runtimeSnapshot(input)).json()));
    } catch (error) { return err(errors.OperationFailed({ operation: 'read cloud runtime', message: message(error) })); }
  }));
  const browserTrust = server.implement(runtimeBrowserTrustContract).handler(observed('runtime.browserTrust', async ({ errors }) => {
    try {
      let device: VerifiedDevice | null;
      if (currentDevice) {
        try { device = await currentDevice(); } catch { device = null; }
      } else {
        const view = await deviceAuthority(env).current();
        if (!view) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
        device = view.device(deviceId, Date.now());
      }
      if (!device || device.kind !== 'browser' || !deviceCanAdminister(device, 'account.admin')) throw new Error('Browser pairing requires a browser administrator');
      return ok(await accountObject(env.ACCOUNT_STATE, userId).browserTrust());
    } catch (error) { return err(errors.OperationFailed({ operation: 'read browser trust root', message: message(error) })); }
  }));
  const draft = server.implement(runtimeDraftContract).handler(observed('runtime.draft', async ({ input, errors }) => {
    try {
      const { authority } = await requireRuntimeAccess(env, userId, deviceId, viewer, input, 'session.prompt', currentDevice);
      return ok(await authority.runtimeDraft(input, { deviceId }));
    } catch (error) { return err(errors.OperationFailed({ operation: 'save workspace draft', message: message(error) })); }
  }));
  const submit = server.implement(runtimeSubmitContract).handler(observed('runtime.submit', async ({ input, errors }) => {
    try {
      const { authority, device } = await requireRuntimeAccess(env, userId, deviceId, viewer, input, 'session.prompt', currentDevice);
      // An MCP client's prompt names the client by its device label (Q-A8).
      return ok(await authority.runtimeSubmit(input, { principalId, via: device.kind === 'client' ? device.label : null, deviceId }));
    } catch (error) { return err(errors.OperationFailed({ operation: 'submit cloud conversation', message: message(error) })); }
  }));
  const cancel = server.implement(runtimeCancelContract).handler(observed('runtime.cancel', async ({ input, errors }) => {
    try {
      const { authority } = await requireRuntimeAccess(env, userId, deviceId, viewer, input, 'session.prompt', currentDevice);
      return ok(await authority.runtimeCancel(input));
    } catch (error) { return err(errors.OperationFailed({ operation: 'cancel cloud conversation', message: message(error) })); }
  }));
  const answer = server.implement(runtimeAnswerContract).handler(observed('runtime.answer', async ({ input, errors }) => {
    try {
      const { authority, device, refusal } = await requireRuntimeAccess(env, userId, deviceId, viewer, input, 'session.prompt', currentDevice);
      // Approving a proposed plan moves the workspace into Code; approving a lifecycle run is an environment approval.
      return ok(await authority.runtimeAnswer(input, {
        deviceId, principalId, kind: device.kind,
        canApprove: deviceHasCapability(device, 'operator.decide') && deviceCanAdminister(device, 'account.admin') && refusal('phase.code') === null,
        lifecycleControl: deviceCanAdminister(device, 'lifecycle.control') && refusal('environment.approve') === null,
      }));
    } catch (error) { return err(errors.OperationFailed({ operation: 'answer cloud conversation', message: message(error) })); }
  }));
  const session = server.implement(runtimeSessionContract).handler(observed('runtime.session', async ({ input, errors }) => {
    try {
      const command = input.command, gate = SESSION_COMMAND_CLASS[command.type];
      const { authority, device, refusal } = await requireRuntimeAccess(env, userId, deviceId, viewer, input, gate === 'read' ? 'rpc.read' : 'session.prompt', currentDevice);
      if ((gate === 'phase' || gate === 'settings' || gate === 'instructions') && !deviceCanAdminister(device, 'account.admin')) throw new Error('This session command requires account administration');
      // A phase move needs its target phase; the project's Instructions are the environment's; agents, settings and
      // inference are the project's settings; comments are the commenting role's.
      const action: ProjectAction | null = gate === 'read' ? null
        : command.type === 'setWorkspacePhase' ? `phase.${command.phase}`
          : gate === 'instructions' ? 'environment.approve'
            : gate === 'settings' ? 'project.settings'
              : gate === 'comment' ? 'chatter.post' : 'workspace.claim';
      const shipping = command.type === 'setWorkspacePhase' && command.phase === 'ship';
      if (shipping && await isBotPrincipal(env, principalId)) {
        const botRefused = await shipHolderRefusal(env, input.projectId, input.workspaceId);
        if (botRefused !== null) throw new Error(botRefused);
      } else {
        const adminShips = shipping && (viewer.accountRole === 'owner' || viewer.accountRole === 'admin');
        const refused = action === null || adminShips ? null : refusal(action);
        if (refused !== null) throw new Error(refused);
      }
      // Driving needs the handle; a phase move needs it unless the role assigns holders (carried Q3), or an Admin/Owner moves to Ship.
      const bypassHandleForAdminShip = shipping && (viewer.accountRole === 'owner' || viewer.accountRole === 'admin');
      if (gate === 'drive' || (gate === 'phase' && !bypassHandleForAdminShip && refusal('workspace.assign') !== null)) {
        const unheld = await handleRefusal(env, userId, viewer, input.workspaceId);
        if (unheld !== null) throw new Error(unheld);
      }
      // Only an API client (an MCP access's device) answers as an MCP client, and it always does: a person answers as
      // themselves only from their browser, which is what a question only a person may answer requires.
      if (input.command.type === 'answerAsk' && input.command.answeredBy === 'mcp-client' && device.kind !== 'client') throw new Error('Only an API client answers as an MCP client');
      const answered = input.command.type === 'answerAsk' && device.kind === 'client' ? { ...input.command, answeredBy: 'mcp-client' as const } : input.command;
      // A prompt's attachments are written into the workspace drive, which takes rpc.write as a drive write does.
      if (answered.type === 'prompt' && answered.attachments && !deviceHasCapability(device, 'rpc.write')) throw new Error('Attaching files writes them to the workspace drive, which requires rpc.write');
      // Loaded here, not at startup: the account worker's startup is near Cloudflare's limit.
      const resolved = answered.type === 'prompt' && answered.attachments ? await (await import('./prompt-attachments.js')).resolvePromptAttachments(env, userId, input, answered) : answered;
      // A prompt's or a staged answer's approval of a proposed plan moves the workspace into Code.
      const approvesPlan = resolved.type === 'prompt' || resolved.type === 'stageAnswer';
      const canApprove = deviceHasCapability(device, 'operator.decide') && deviceCanAdminister(device, 'account.admin') && (!approvesPlan || refusal('phase.code') === null);
      const by = { principalId, via: device.kind === 'client' ? device.label : null, deviceId };
      return ok(RuntimeSessionResultSchema.parse(await (await authority.runtimeSession({ ...input, command: resolved }, { by, canApprove })).json()));
    } catch (error) { return err(errors.OperationFailed({ operation: 'control cloud session', message: message(error) })); }
  }));
  const services = server.implement(runtimeServicesContract).handler(observed('runtime.services', async ({ input, errors }) => {
    try {
      const { authority } = await requireRuntimeAccess(env, userId, deviceId, viewer, input, input.command.op === 'list' || input.command.op === 'logs' ? 'rpc.read' : 'rpc.write', currentDevice);
      return ok(await authority.runtimeServices(input));
    } catch (error) { return err(errors.OperationFailed({ operation: 'control workspace services', message: message(error) })); }
  }));
  const sync = server.implement(runtimeSyncContract).handler(observed('runtime.sync', async ({ input, errors }) => {
    try {
      const { authority } = await requireRuntimeAccess(env, userId, deviceId, viewer, input, 'rpc.write', currentDevice);
      return ok(await authority.runtimeSync(input));
    } catch (error) { return err(errors.OperationFailed({ operation: `sync ${input.args.method}`, message: message(error) })); }
  }));
  const requestCacheAttachment = server.implement(runtimeCacheAttachmentRequestContract).handler(observed('runtime.attachment.cache.request', async ({ input, errors }) => {
    try {
      const { authority } = await requireRuntimeAccess(env, userId, deviceId, viewer, input, 'rpc.write', currentDevice);
      return ok(await authority.runtimeCacheAttachmentRequest(input));
    } catch (error) { return err(errors.OperationFailed({ operation: 'request cache attachment', message: message(error) })); }
  }));
  const detachAttachment = server.implement(runtimeAttachmentDetachRequestContract).handler(observed('runtime.attachment.detach', async ({ input, errors }) => {
    try {
      const { authority } = await requireRuntimeAccess(env, userId, deviceId, viewer, input, 'rpc.write', currentDevice);
      return ok(await authority.runtimeAttachmentDetachRequest(input));
    } catch (error) { return err(errors.OperationFailed({ operation: 'drain executor attachment', message: message(error) })); }
  }));
  const watch = server.implement(runtimeWatchContract).handler(observed('runtime.watch', async ({ input, errors }) => {
    try {
      const { authority } = await requireRuntimeAccess(env, userId, deviceId, viewer, input, 'rpc.read', currentDevice);
      return ok(RuntimeWatchEventsSchema.parse(await (await authority.runtimeEvents(input)).json()));
    } catch (error) { return err(errors.OperationFailed({ operation: 'read cloud runtime events', message: message(error) })); }
  }));
  return { snapshot, draft, submit, cancel, answer, browserTrust, session, services, sync, attachment: { cache: { request: requestCacheAttachment }, detach: detachAttachment }, watch };
}
