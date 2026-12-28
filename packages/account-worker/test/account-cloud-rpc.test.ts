import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { TenantReleasesDO } from '../src/tenant-releases.js';
import { creditRefusalSentence } from '@gitspace/protocol/credits';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, createSignedRpcFetch, credentialProtocolBase64, decodeDeviceInviteToken, DEVICE_SOCKET_PROTOCOL, encodeApiKey, encodeDeviceInviteToken, encodeStepUpProof, passkeyChallengePayload, RPC_DEVICE_HEADER, signDeviceInvite, signRpcRequest, STEP_UP_HEADER, type DeviceCapability, type DeviceScope } from '@gitspace/protocol';
import { TEAM_INVITE_TTL_MS } from '@gitspace/protocol/teams';
import { INSTALL_UPGRADES_SENTENCE, MCP_MACHINE_ENV_FEATURE, MCP_TEST_FEATURE, RELEASES_INSTALL_MANAGED } from '@gitspace/protocol/deployment';
import { CONFIRM_API_PATH } from '@gitspace/protocol/confirmations';
import { mcpAccessResultSchema } from '@gitspace/protocol/mcp-access';
import { AUDIT_EXPORT_MAX_ROWS, auditEntry } from '@gitspace/protocol/audit';
import { accountLiveKey, liveNoticeMessageSchema, workspaceLiveKey, type LiveKey, type LiveNotice } from '@gitspace/protocol/live-notice';
import { workspaceStatusMessageSchema } from '@gitspace/protocol/account-directory';
import { createGitSpaceClient } from '@gitspace/protocol/client';
import { emptyWorkspaceStatus, spaceCheckpointManifestKey, spaceGitCheckpointRef, spaceOmpCheckpointKey, type SpaceCheckpointManifest, type WorkspaceWaiting } from '@gitspace/protocol-workspace';
import type { ProviderView, ReleaseArtifact } from '@gitspace/protocol';
import { SIGNED_CALLERS_REVISION_COMMAND, executionHash, loadEnvironmentBundle, machineProfileHash, serviceIngressContent, type LifecycleRun } from '@gitspace/protocol-environment';
import { gitspaceContract, projectOriginBranchesContract, rpcErrors, UserSettingsViewCodec, type GitSpaceRpcContext } from '@gitspace/protocol/rpc-contract';
import { createRoutedTransport } from '@gitspace/protocol/routed-transport';
import { decodeTranscriptChunks, type TranscriptChunk, type TranscriptEvent } from '@gitspace/protocol/transcript';
import { createBrowserClient, type BrowserClientOf } from 'result-rpc/client';
import { contractDigest, ok } from 'result-rpc';
import { createFetchHandler, serverRpc } from 'result-rpc/server';
import { parse, stringify } from 'devalue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { invalidateDeviceAuthority } from '../src/device-authority.js';
import { teamSkills } from '../src/user-skills.js';
import { tenantRootPrivateKey } from './setup.js';
import { HttpResponse, http } from 'msw';
import { network } from './network.js';
import { ArtifactsCodeStore, AttachmentStore } from '@gitspace/runtime-workspace-do';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { artifactsRepositoryOf } from '@gitspace/protocol/workspace-repositories';
import type { ProjectRepository } from '@gitspace/protocol/project-authority';
import { personalCredentialsId } from '@gitspace/protocol/inference';
import { z } from 'zod';
import { LIFECYCLE_APPROVAL_CHOICES, RuntimeAttachInputSchema, RuntimeAttachmentSchema, RuntimeIdentitySchema, RuntimeLifecycleDispatchArgumentsSchema, RuntimeMachineIdSchema, RuntimeSnapshotSchema, type RuntimeGitCheckpoint, type RuntimeLifecycleApprovalAnswer, type RuntimeLifecycleApprovalRequest, type RuntimeToolDispatch } from '@gitspace/protocol-runtime';
import { Result } from 'better-result';
import { SpaceAuthorityDO } from '../src/space-authority.js';
import { SpaceContextDO } from '../src/space-context.js';
import { CredentialVaultDO } from '../src/application.js';
import { ProjectAutomationsDO } from '../src/project-automations.js';
import { UserProjectIndexDO } from '../src/project-authority.js';
import { AccountAuditDO } from '../src/audit-log.js';
import { FleetCatalogDO } from '../src/fleet-catalog.js';
import { actAs } from './principals.js';
import { listComputers } from './machines.js';
import { delegatedClient } from './fixtures/delegated-client.js';
import { readCloudWorkspaceBase } from '../src/cloud-stack-status.js';
import { createAccountWorkspaceRuntime } from '../src/account-runtime-host.js';
import { deliverSecrets, secretUser } from '../src/secret-delivery.js';
import { QuestionsDoc } from '@gitspace/runtime-core';
import { enrollPasskey, passkeyChallenge, passkeyProof } from './fixtures/passkeys.js';
import { softwareAuthenticator } from '../../protocol/test/software-authenticator.js';
import { principalObject, spaceContextName } from '../src/account-objects.js';
import { automationValue } from '../src/project-automations.js';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

afterEach(() => vi.restoreAllMocks());
function emptyCommittedSource() {
  const info: ArtifactsRepoInfo = { id: 'empty-fixture', name: 'empty-fixture', description: null, defaultBranch: 'main', createdAt: '', updatedAt: '', lastPushAt: null, source: null, readOnly: false, remote: 'https://artifacts.invalid/empty.git' };
  vi.spyOn(ArtifactsCodeStore.prototype, 'ensureEmptyProject').mockResolvedValue(info);
  vi.spyOn(ArtifactsCodeStore.prototype, 'forkWorkspace').mockResolvedValue(info);
  vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockResolvedValue(null);
}
/** Every workspace's cloud repository holds every commit, as a guide put requires of its base and head. */
function everyCommitInCloud() {
  const identity = { name: 'Fixture', email: 'fixture@example.invalid' };
  vi.spyOn(ArtifactsCodeStore.prototype, 'readCommit').mockImplementation(async (_repository, hash) => ({ hash, treeHash: hash, message: hash, author: identity, committer: identity, parents: [], authoredAt: 1, committedAt: 1 }));
}

/** An account-wide device enrolled by the root key; `canDelegate` lets it sign invitations. */
async function account(capabilities: DeviceCapability[] = ['rpc.read', 'rpc.write', 'fleet.control', 'devices.manage'], kind: 'browser' | 'client' = 'browser', scope: DeviceScope = { kind: 'user' }, canDelegate = false) {
  const userId = env.ACCOUNT_ID;
  const handle = env.TENANT_ID;
  const rootKey = tenantRootPrivateKey;
  const browserKey = crypto.getRandomValues(new Uint8Array(32));
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(71)) });
  await env.USER_SETTINGS.getByName(userId).setHandle('bootstrap', 0, handle);
  const invite = signDeviceInvite({ version: 1, userId, inviteId: crypto.randomUUID(), kind, label: null, scope, capabilities, canDelegate, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://api.gitspace.sh' }, rootKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(browserKey)), label: 'Browser', boundAt: Date.now(), signingPrivateKey: browserKey });
  const enrolled = await vault.enrollDevice({ invite, binding });
  if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
  return { userId, handle, vault, ...rpcSigner(binding.deviceId, browserKey) };
}

/** `/rpc` requests on the account's host, signed by the device `deviceId` holding `signingPrivateKey`. */
function rpcSigner(deviceId: string, signingPrivateKey: Uint8Array) {
  const request = (envelope: unknown) => {
    const body = stringify(envelope);
    const signature = signRpcRequest({ deviceId, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body), signingPrivateKey });
    return new Request(`https://${env.TENANT_ID}.gitspace.sh/rpc`, { method: 'POST', body, headers: { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID, 'x-gitspace-device': signature } });
  };
  return { deviceId, signingPrivateKey, request };
}

const single = (path: string, input: unknown = {}) => ({ v: 1, path, input });

describe('cloud lifecycle inspection and explicit authorization', () => {
  it('links internal RPC failures to server logs without exposing their private cause', async () => {
    const fixture = await account();
    const privateCause = 'private output-encoding failure';
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(UserSettingsViewCodec, 'encode').mockImplementation(() => { throw new Error(privateCause); });
    const response = await worker.fetch(fixture.request(single('settings.get')), env);
    const body = await response.text();
    const line = logged.mock.calls.map(([entry]) => entry).find(entry => typeof entry === 'string' && entry.includes('"event":"rpc_internal_error"'));
    if (typeof line !== 'string') throw new Error('Missing internal incident log');
    const incident = z.object({ incidentId: z.string().min(1), phase: z.string().min(1), procedurePath: z.literal('settings.get'), message: z.string(), stack: z.string() }).parse(JSON.parse(line));
    expect(line).toContain(privateCause);
    expect(body).toContain(incident.incidentId);
    expect(body).not.toContain(privateCause);
  });

  it('sends a tab every status row when it connects, then each changed row or preview once', async () => {
    const fixture = await account();
    const { projectId, spaceId } = await inspectorWorkspace(fixture.userId);
    const index = env.USER_PROJECTS.getByName(fixture.userId);
    const idle = { primaryColor: 'blue' as const, agents: { green: 0, blue: 1, orange: 0, red: 0 }, machines: { attached: 0, online: 0, ready: 0 }, sync: { conflicts: 0, problems: 0 } };
    const none = { items: [], more: 0 };
    await index.setWorkspaceStatus({ projectId, workspaceId: spaceId, status: idle, waiting: none, lastReply: null, cursor: 1 });
    const path = '/v1/directory/events';
    const auth = signRpcRequest({ deviceId: fixture.deviceId, signingPrivateKey: fixture.signingPrivateKey, method: 'GET', path, body: new Uint8Array() });
    const response = await SELF.fetch(new Request(`${env.ACCOUNT_URL}${path}`, { headers: { origin: env.ACCOUNT_URL, upgrade: 'websocket', 'sec-websocket-protocol': `${DEVICE_SOCKET_PROTOCOL}${auth}` } }));
    const socket = response.webSocket!;
    const messages: z.infer<typeof workspaceStatusMessageSchema>[] = [];
    socket.addEventListener('message', (event) => {
      const parsed = workspaceStatusMessageSchema.safeParse(JSON.parse(String(event.data)));
      if (parsed.success) messages.push(parsed.data);
    });
    socket.accept();
    await vi.waitFor(() => expect(messages).toEqual([{ type: 'statuses', rows: expect.arrayContaining([{ projectId, workspaceId: spaceId, status: idle, preview: null, waiting: none, goal: null, asked: null, guide: null, work: null, picture: null, pulls: [], since: expect.any(String) }]) }]));
    const working = { ...idle, primaryColor: 'green' as const, agents: { green: 1, blue: 0, orange: 0, red: 0 } };
    await index.setWorkspaceStatus({ projectId, workspaceId: spaceId, status: working, waiting: none, lastReply: null, cursor: 2 });
    await index.setWorkspaceStatus({ projectId, workspaceId: spaceId, status: working, waiting: none, lastReply: null, cursor: 3 });
    await vi.waitFor(() => expect(messages.slice(1)).toEqual([{ type: 'status', projectId, workspaceId: spaceId, status: working, preview: null, waiting: none, goal: null, asked: null, guide: null, work: null, picture: null, pulls: [], since: expect.any(String) }]));
    // A turn's end and its last message, sent a moment apart, arrive out of order: the older send is dropped.
    await index.setWorkspaceStatus({ projectId, workspaceId: spaceId, status: idle, preview: 'Done. · Timeline: Deploy', waiting: none, lastReply: 'Done.', lastReplySource: { conversationId: '1', ordinal: 5120, characters: 5 }, cursor: 5 });
    await index.setWorkspaceStatus({ projectId, workspaceId: spaceId, status: working, waiting: none, lastReply: 'Done.', cursor: 4 });
    // The row keeps where the whole reply is, for the board's cut note.
    expect((await index.projectWorkspaceStatuses(projectId))[spaceId]).toMatchObject({ status: idle, lastReply: 'Done.', lastReplySource: { conversationId: '1', ordinal: 5120, characters: 5 } });
    // A new last message with the status unchanged sends its preview.
    await index.setWorkspaceStatus({ projectId, workspaceId: spaceId, status: idle, preview: 'Rolled back.', waiting: none, lastReply: 'Rolled back.', cursor: 6 });
    await vi.waitFor(() => expect(messages.slice(1)).toEqual([
      { type: 'status', projectId, workspaceId: spaceId, status: working, preview: null, waiting: none, goal: null, asked: null, guide: null, work: null, picture: null, pulls: [], since: expect.any(String) },
      { type: 'status', projectId, workspaceId: spaceId, status: idle, preview: 'Done. · Timeline: Deploy', waiting: none, goal: null, asked: null, guide: null, work: null, picture: null, pulls: [], since: expect.any(String) },
      { type: 'status', projectId, workspaceId: spaceId, status: idle, preview: 'Rolled back.', waiting: none, goal: null, asked: null, guide: null, work: null, picture: null, pulls: [], since: expect.any(String) },
    ]));
    socket.close();
  });

  it('keeps every open item a workspace reports in its row, and reads a send from the previous release as one item', async () => {
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    const projectId = `project-${crypto.randomUUID()}`;
    const orange = { primaryColor: 'orange' as const, agents: { green: 0, blue: 0, orange: 2, red: 0 }, machines: { attached: 0, online: 0, ready: 0 }, sync: { conflicts: 0, problems: 0 } };
    const main = { id: '1', agent: null };
    const waiting = { items: [
      { kind: 'ask', key: 'q-bucket', since: '2026-11-23T10:00:00.000Z', title: 'Which bucket should exports go to?', characters: 34, conversation: main, choices: ['archive', 'hot'] },
      { kind: 'ask', key: 'q-region', since: '2026-11-23T10:01:00.000Z', title: 'Which region?', characters: 13, conversation: { id: '7', agent: 'researcher' }, choices: [] },
      { kind: 'lifecycle-approval', key: 'q-setup', since: '2026-11-23T10:02:00.000Z', title: 'Run workspace/materialize', characters: 25, conversation: main, phase: 'workspace/materialize', more: 0,
        scripts: [{ hash: `sha256:${'a'.repeat(64)}`, label: 'Materialize', fileName: 'scripts/materialize.sh', phase: 'workspace/materialize' }] },
    ], more: 0 } satisfies WorkspaceWaiting;
    await index.setWorkspaceStatus({ projectId, workspaceId: 'billing', status: orange, waiting, lastReply: null, cursor: 1 });
    expect((await index.projectWorkspaceStatuses(projectId)).billing?.waiting).toEqual(waiting);
    // A workspace still on the previous release sends what its main conversation waits on.
    await index.setWorkspaceStatus({ projectId, workspaceId: 'search', status: orange, waitingOn: { kind: 'approval', prompt: 'Approve the plan?' }, lastReply: null, cursor: 1 });
    expect((await index.projectWorkspaceStatuses(projectId)).search?.waiting).toEqual({ items: [expect.objectContaining({ kind: 'approval', title: 'Approve the plan?', characters: 17 })], more: 0 });
  });

  it('keeps what a workspace’s work came to and its newest picture in its row, and none of it for one that never said', async () => {
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID), projectId = `project-${crypto.randomUUID()}`, workspaceId = `rye-${crypto.randomUUID()}`;
    const status = { ...emptyWorkspaceStatus, primaryColor: 'blue' as const }, waiting = { items: [], more: 0 };
    const row = () => runInDurableObject(index, (_instance, state) => state.storage.sql.exec<{ work_json: string | null }>('SELECT work_json FROM workspace_statuses WHERE workspace_id=?', workspaceId).one().work_json);
    const picture = { url: 'drive://workspace/shots/rye.png', hash: `sha256:${'a'.repeat(64)}`, size: 20_000, at: '2026-12-01T09:00:00.000Z' };
    const shown = () => runInDurableObject(index, async (_instance, state) => state.storage.sql.exec<{ url: string }>("SELECT json_extract(picture_json,'$.url') AS url FROM workspace_pictures WHERE workspace_id=?", workspaceId).toArray().map(({ url }) => url));
    await index.setWorkspaceStatus({ projectId, workspaceId, status, waiting, lastReply: null, cursor: 1 });
    expect(await row()).toBe('null');
    const work = { outcome: 'Rye bread can be ordered by phone.', repliedAt: '2026-12-01T09:01:00.000Z', todo: { done: 7, total: 8, running: null, more: 0, next: 'Label' } };
    await index.setWorkspaceStatus({ projectId, workspaceId, status, waiting, work, lastReply: null, cursor: 2 });
    expect(JSON.parse(await row() ?? '')).toEqual(work);
    await index.setWorkspacePicture({ projectId, workspaceId, picture });
    // Another file's deletion leaves the picture; its own takes it from the card.
    await index.dropWorkspacePicture({ workspaceId, urls: ['drive://workspace/notes.md'] });
    expect(await shown()).toEqual([picture.url]);
    await index.dropWorkspacePicture({ workspaceId, urls: [picture.url] });
    expect(await shown()).toEqual([]);
  });

  it('gives a workspace with a goal its goal and plan step in its row, and one without a goal none', async () => {
    const fixture = await account();
    const { projectId, spaceId } = await inspectorWorkspace(fixture.userId);
    const index = env.USER_PROJECTS.getByName(fixture.userId);
    const blue = { primaryColor: 'blue' as const, agents: { green: 0, blue: 1, orange: 0, red: 0 }, machines: { attached: 0, online: 0, ready: 0 }, sync: { conflicts: 0, problems: 0 } };
    const none = { items: [], more: 0 };
    await index.setWorkspaceStatus({ projectId, workspaceId: spaceId, status: blue, waiting: none, planStep: { index: 2, count: 3, title: 'Print the stamp on the receipt' }, lastReply: null, cursor: 1 });
    await index.setWorkspaceStatus({ projectId, workspaceId: projectId, status: blue, waiting: none, planStep: null, lastReply: null, cursor: 1 });
    const requirement = { description: '', required: true, workflowNodeId: null, criterionId: null, evidence: [] };
    await env.SPACE_CONTEXT.getByName(spaceContextName(env, fixture.userId, projectId, spaceId)).putGoal({ projectId, spaceId, expectedRevision: 0, goal: {
      id: 'stamps', title: '🥐 Loyalty stamps on the receipt', summary: '', phase: 'code', updatedBy: 'agent',
      requirements: [{ ...requirement, id: 'earn', title: 'A paid order earns a stamp', status: 'accepted' }, { ...requirement, id: 'refund', title: 'A refund takes it back', status: 'missing' }, { ...requirement, id: 'print', title: 'The receipt shows the stamps', status: 'review' }],
    } });
    const path = '/v1/directory/events';
    const goals = async () => {
      const auth = signRpcRequest({ deviceId: fixture.deviceId, signingPrivateKey: fixture.signingPrivateKey, method: 'GET', path, body: new Uint8Array() });
      const response = await SELF.fetch(new Request(`${env.ACCOUNT_URL}${path}`, { headers: { origin: env.ACCOUNT_URL, upgrade: 'websocket', 'sec-websocket-protocol': `${DEVICE_SOCKET_PROTOCOL}${auth}` } }));
      const socket = response.webSocket!;
      const { promise, resolve } = Promise.withResolvers<Map<string, unknown>>();
      socket.addEventListener('message', (event) => {
        const parsed = workspaceStatusMessageSchema.safeParse(JSON.parse(String(event.data)));
        if (parsed.success && parsed.data.type === 'statuses') resolve(new Map(parsed.data.rows.map(row => [row.workspaceId, row.goal])));
      });
      socket.accept();
      const read = await promise;
      socket.close();
      return read;
    };
    await vi.waitFor(async () => expect((await goals()).get(spaceId)).toEqual({ title: 'Loyalty stamps on the receipt', emoji: '🥐', met: 1, ready: 1, total: 3, step: { index: 2, count: 3, title: 'Print the stamp on the receipt' } }));
    expect((await goals()).get(projectId)).toBeNull();
  });

  it('sends a watching tab one notice per committed change, and its read after the cursor returns only newer changes', async () => {
    const fixture = await account();
    const { projectId, spaceId } = await inspectorWorkspace(fixture.userId);
    const space = env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${spaceId}`);
    const spaceIdentity = { projectId, workspaceId: spaceId };
    const client = inspectorClient(fixture);
    expect(await client.environment.state({ spaceId })).toMatchObject({ status: 'ok', value: { policy: { automatic: false } } });
    const watching = await liveSocket(fixture);
    const elsewhere = await liveSocket(fixture);
    try {
      await watching.subscribe(workspaceLiveKey(spaceId, 'environment'), accountLiveKey('cloud-images'));
      await elsewhere.subscribe(workspaceLiveKey('another-space', 'environment'));
      // Listed by `getWebSockets`: accepted for hibernation, so open tabs never pin the live object.
      expect(await runInDurableObject(env.USER_PROJECTS.getByName(fixture.userId), (_instance, state) => state.getWebSockets().length)).toBeGreaterThanOrEqual(2);
      expect(await space.mutateLifecycleState(spaceIdentity, { op: 'policy', automatic: true }, { machineId: 'machine', actorId: 'human', kind: 'browser', lifecycleControl: true })).toMatchObject({ status: 'ok' });
      const notice = await watching.next();
      expect(notice).toEqual({ project: null, workspace: spaceId, resource: 'environment', version: expect.any(Number) });
      // Each socket's next notice is this marker: no second notice for the change, none for a key a tab does not watch.
      expect(await env.USER_PROJECTS.getByName(fixture.userId).liveNotices([
        { ...accountLiveKey('cloud-images'), version: 1 }, { ...workspaceLiveKey('another-space', 'environment'), version: 1 }, { ...accountLiveKey('machines'), version: 1 },
      ])).toEqual([1, 1, 0]);
      expect(await watching.next()).toMatchObject({ resource: 'cloud-images' });
      expect(await elsewhere.next()).toMatchObject({ workspace: 'another-space', resource: 'environment' });
      // The notice carries no state: the tab reads the current state again.
      expect(await client.environment.state({ spaceId })).toMatchObject({ status: 'ok', value: { policy: { automatic: true } } });
    } finally {
      watching.socket.close();
      elsewhere.socket.close();
    }
  });

  it.each(['browser', 'client'] as const)('allows authorized %s lifecycle control while preserving content review', async (kind) => {
    emptyCommittedSource();
    const fixture = await account(['rpc.read', 'rpc.write', ...(kind === 'client' ? ['lifecycle.control' as const] : [])], kind);
    const projectId = 'lifecycle-project';
    const spaceId = 'lifecycle-space';
    const authority = env.PROJECT_AUTHORITY.getByName(`${fixture.userId}:${projectId}`);
    const space = env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${spaceId}`);
    const spaceIdentity = { projectId, workspaceId: spaceId };
    await authority.bootstrap({ id: projectId, name: 'Lifecycle', repositoryReference: null, baseBranch: 'main', createdBy: 'machine' });
    await authority.putWorkspace({ id: spaceId, projectId, kind: 'worktree', name: 'Lifecycle', branch: 'feature', phase: null, sourceKind: 'branch', sourceRef: 'feature', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(fixture.userId).putWorkspaceLocation(spaceId, projectId);
    const content = 'echo provision';
    const hash = await executionHash({ kind: 'script', command: content });
    const actor = { machineId: 'removed-machine', actorId: 'removed-machine', kind: 'machine' as const, lifecycleControl: false };
    const configure = { op: 'configure' as const, bundleJson: JSON.stringify({ version: 1, profiles: { base: {} } }), executions: [{ id: 'provision', kind: 'script' as const, label: 'Provision', command: 'bash provision.sh', content, hash, phase: 'cloud/provision' as const, fileName: '10-provision.sh' }] };
    const configured = await space.mutateLifecycleState(spaceIdentity, configure, actor);
    if (configured.status === 'error') throw new Error(configured.failure.message);
    const approved = await SELF.fetch(fixture.request(single('environment.approve', { spaceId, executionHash: hash, scope: 'workspace' })));
    expect(approved.status, await approved.clone().text()).toBe(200);
    expect(parse(await approved.text())).toMatchObject({ status: 'ok', value: { executions: [{ content, approval: 'workspace' }] } });
    // The approval names the principal the device acts as: the owner, the account ID.
    expect((await space.getLifecycleState(spaceIdentity)).approvals[0]?.approvedBy).toBe(fixture.userId);
    const policy = await space.mutateLifecycleState(spaceIdentity, { op: 'policy', automatic: true }, actor);
    if (policy.status === 'error') throw new Error(policy.failure.message);
    const running = await space.mutateLifecycleState(spaceIdentity, { op: 'claim', runId: 'provision', phase: 'cloud/provision', profile: 'base', executionHashes: [hash], generation: null, rerun: false }, actor);
    if (running.status === 'error') throw new Error(running.failure.message);
    expect(running.state.claim?.status).toBe('claimed');
    const finished = await space.mutateLifecycleState(spaceIdentity, { op: 'finish', runId: 'provision', status: 'failed', exitCode: 1, results: [], output: 'cloud error', bindings: { database: 'partial-db' } }, actor);
    if (finished.status === 'error') throw new Error(finished.failure.message);
    const state = await SELF.fetch(fixture.request(single('environment.get', { spaceId })));
    expect(state.status, await state.clone().text()).toBe(200);
    expect(parse(await state.text())).toMatchObject({ status: 'ok', value: { lifecycle: { bindings: { database: 'partial-db' }, runs: [{ status: 'failed', output: 'cloud error' }] } } });
    expect(await env.FLEET_CATALOG.getByName(fixture.userId).listMachines()).toEqual([]);
    const log = await SELF.fetch(fixture.request(single('environment.runLog', { spaceId, runId: 'provision', offset: null })));
    expect(parse(await log.text())).toMatchObject({ status: 'ok', value: { output: 'cloud error', nextOffset: null } });
    const changed = await space.mutateLifecycleState(spaceIdentity, { ...configure, executions: [{ ...configure.executions[0]!, content: 'different displayed content' }] }, actor);
    if (changed.status === 'error') throw new Error(changed.failure.message);
    const forged = await SELF.fetch(fixture.request(single('environment.approve', { spaceId, executionHash: hash, scope: 'project' })));
    expect(parse(await forged.text())).toMatchObject({ status: 'error' });
  });

  it('derives a cloud workspace environment from its uncommitted checkpoint worktree and lets a cache claim the approved script', async () => {
    emptyCommittedSource();
    const fixture = await account(['rpc.read', 'rpc.write']);
    const { projectId, spaceId, placement } = await inspectorWorkspace(fixture.userId);
    const space = env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${spaceId}`);
    const spaceIdentity = { projectId, workspaceId: spaceId };
    const id = (digit: string) => digit.repeat(40);
    // HEAD has neither file: the agent wrote both into the cloud worktree without committing.
    const checkpoint = { checkpointRef: `refs/gitspace/spaces/${spaceId}/checkpoints`, headCommit: id('1'), branch: 'review', indexCommit: id('2'), trackedWorktreeCommit: id('3'), worktreeCommit: id('4'), indexTree: id('5'), worktreeTree: id('6') };
    const bundle = { version: 1, defaultProfile: 'base', profiles: { base: {} } };
    const script = '#!/usr/bin/env bash\nsudo apt-get install -y python3\n';
    const worktree: Record<string, string> = { 'README.md': id('a'), '.gitspace/bundle.json': id('b'), '.gitspace/lifecycle/machine/prepare/10-python.sh': id('c') };
    const blobs: Record<string, string> = { [id('a')]: '# Pantry\n', [id('b')]: JSON.stringify(bundle), [id('c')]: script };
    vi.spyOn(ArtifactsCodeStore.prototype, 'readFile').mockResolvedValue(null);
    const edited = { ...worktree, '.gitspace/lifecycle/machine/prepare/10-python.sh': id('d') };
    flatTreeReader(tree => tree === checkpoint.worktreeTree ? worktree : tree === id('9') ? edited : undefined, oid => blobs[oid]);
    vi.spyOn(ArtifactsCodeStore.prototype, 'readBlob').mockImplementation(async (_repository, oid) => blobs[oid] === undefined ? null : new Blob([blobs[oid]]));
    await runInDurableObject(placement, (_instance, state) => {
      state.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_code_snapshot(singleton INTEGER PRIMARY KEY CHECK(singleton=1), checkpoint TEXT NOT NULL)');
      state.storage.sql.exec('INSERT INTO runtime_code_snapshot(singleton,checkpoint) VALUES(1,?)', JSON.stringify(checkpoint));
    });
    const hash = await executionHash({ kind: 'script', command: script });
    const rpc = async (path: string, input: unknown) => parse(await (await SELF.fetch(fixture.request(single(path, input)))).text());
    expect(await rpc('environment.get', { spaceId })).toMatchObject({ status: 'ok', value: {
      bundleJson: JSON.stringify(loadEnvironmentBundle(bundle)),
      executions: [{ id: 'machine/prepare:10-python.sh', kind: 'script', phase: 'machine/prepare', fileName: '10-python.sh', content: script, hash, approval: null }],
    } });
    const attachment = { attachmentId: 'cache-a', generation: 1 };
    const cache = { machineId: 'machine-a', actorId: 'machine-a', kind: 'machine' as const, lifecycleControl: false, attachment };
    const claim = (runId: string) => space.mutateLifecycleState(spaceIdentity, { op: 'claim', runId, phase: 'machine/prepare', profile: 'base', executionHashes: [hash], generation: null, rerun: true, attachment }, cache);
    expect(await claim('before-approval')).toMatchObject({ status: 'error', failure: { code: 'ApprovalRequired' } });
    expect(await rpc('environment.approve', { spaceId, executionHash: hash, scope: 'workspace' })).toMatchObject({ status: 'ok', value: { executions: [{ hash, approval: 'workspace' }] } });
    expect(await claim('after-approval')).toMatchObject({ status: 'ok', state: { claim: { runId: 'after-approval', status: 'claimed' } } });
    // A later checkpoint edit is new content: it surfaces for review rather than inheriting the approval.
    blobs[id('d')] = `${script}python3 --version\n`;
    await runInDurableObject(placement, (_instance, state) => {
      state.storage.sql.exec('UPDATE runtime_code_snapshot SET checkpoint=? WHERE singleton=1', JSON.stringify({ ...checkpoint, worktreeCommit: id('8'), worktreeTree: id('9') }));
    });
    expect(await rpc('environment.get', { spaceId })).toMatchObject({ status: 'ok', value: {
      executions: [{ content: blobs[id('d')], hash: await executionHash({ kind: 'script', command: blobs[id('d')]! }), approval: null }],
    } });
  });

  it.each<RuntimeLifecycleApprovalAnswer>(['project', 'workspace'])('approves a lifecycle card\'s scripts at the chosen scope (%s) as the answering person, who needs lifecycle control', async (scope) => {
    emptyCommittedSource();
    const fixture = await account(['rpc.read', 'rpc.write']);
    const { projectId, spaceId, placement } = await inspectorWorkspace(fixture.userId);
    const identity = RuntimeIdentitySchema.parse({ projectId, workspaceId: spaceId });
    const id = (digit: string) => digit.repeat(40);
    const checkpoint = { checkpointRef: `refs/gitspace/spaces/${spaceId}/checkpoints`, headCommit: id('1'), branch: 'review', indexCommit: id('2'), trackedWorktreeCommit: id('3'), worktreeCommit: id('4'), indexTree: id('5'), worktreeTree: id('6') };
    const script = '#!/usr/bin/env bash\nbun install --frozen-lockfile\n';
    const worktree: Record<string, string> = { '.gitspace/bundle.json': id('b'), '.gitspace/lifecycle/machine/prepare/10-install.sh': id('c') };
    const blobs: Record<string, string> = { [id('b')]: JSON.stringify({ version: 1, defaultProfile: 'base', profiles: { base: {} } }), [id('c')]: script };
    vi.spyOn(ArtifactsCodeStore.prototype, 'readFile').mockResolvedValue(null);
    flatTreeReader(tree => tree === checkpoint.worktreeTree ? worktree : undefined, oid => blobs[oid]);
    const hash = await executionHash({ kind: 'script', command: script });
    await placement.runtimeAccess(identity, false);
    // Two environment calls each wait on a card: one the person declines, one they approve. They are in two
    // conversations: a person's answer closes the other open questions of its own conversation as replied.
    await runInDurableObject(placement, async (instance: SpaceAuthorityDO, state) => {
      state.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_code_snapshot(singleton INTEGER PRIMARY KEY CHECK(singleton=1), checkpoint TEXT NOT NULL)');
      state.storage.sql.exec('INSERT INTO runtime_code_snapshot(singleton,checkpoint) VALUES(1,?)', JSON.stringify(checkpoint));
      const runtime = await createAccountWorkspaceRuntime(state, env, identity, async () => {}, async () => { throw new Error('Unexpected machine attach'); }, instance, { hold: async () => {}, flush: async () => {} });
      const root = await runtime.harness.root(BACKGROUND_CONTEXT);
      const anchor = await root.commit(tx => tx.appendEntry(root.id, { kind: 'test.anchor' }), BACKGROUND_CONTEXT);
      const other = await root.fork(anchor.id, { ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
      const planner = await root.fork(anchor.id, { ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
      const lifecycle: RuntimeLifecycleApprovalRequest = { phase: 'machine/prepare', scripts: [{ hash, kind: 'script', label: '10-install.sh', phase: 'machine/prepare', fileName: '10-install.sh', content: script, previous: null }] };
      await runtime.harness.commit(async tx => {
        for (const card of ['declined', 'approved']) (await tx.doc(QuestionsDoc)).items.push({ id: card, conversationId: String((card === 'declined' ? other : root).id), kind: 'lifecycle-approval', prompt: 'The agent wants to run machine/prepare.', choices: Object.values(LIFECYCLE_APPROVAL_CHOICES), answer: null, lifecycle: { ...lifecycle, callId: `${card}-call` } });
        (await tx.doc(QuestionsDoc)).items.push({ id: 'plan', conversationId: String(planner.id), kind: 'approval', prompt: '## Install\n\nInstall the dependencies.', choices: ['Approve', 'Reject'], answer: null });
      }, BACKGROUND_CONTEXT);
      await runtime.wake();
      await runtime.harness.close(BACKGROUND_CONTEXT);
    });
    const answer = async (questionId: string, choice: RuntimeLifecycleApprovalAnswer, lifecycleControl: boolean) => { await placement.runtimeAnswer({ ...identity, questionId, answer: choice }, { deviceId: fixture.deviceId, principalId: fixture.userId, via: null, kind: 'browser', canApprove: lifecycleControl, lifecycleControl, automationsRefusal: null }); };
    const questions = async () => RuntimeSnapshotSchema.parse(await (await placement.runtimeSnapshot(identity)).json()).questions;
    const audited = vi.spyOn(CredentialVaultDO.prototype, 'appendAccountAudit');
    await answer('declined', 'not-now', false);
    await expect(answer('approved', scope, false)).rejects.toThrow('lifecycle control');
    expect((await placement.getLifecycleState(identity)).approvals).toEqual([]);
    expect((await questions()).map(question => question.answer)).toEqual(['not-now', null, null]);
    await answer('approved', scope, true);
    expect((await placement.getLifecycleState(identity)).approvals).toMatchObject([{ scope, executionHash: hash, approvedBy: fixture.userId }]);
    expect((await questions()).map(question => question.answer)).toEqual(['not-now', scope, null]);
    // The approver of a lifecycle run and the person who decides a plan are each recorded; declining a run is not.
    await placement.runtimeAnswer({ ...identity, questionId: 'plan', answer: { approved: false, note: 'Pin the lockfile first.' } }, { deviceId: fixture.deviceId, principalId: fixture.userId, via: null, kind: 'browser', canApprove: true, lifecycleControl: true, automationsRefusal: null });
    await vi.waitFor(() => expect(audited.mock.calls.map(([change]) => change).filter(change => change.action.startsWith('approval.')).map(change => [change.action, change.actor, change.detail])).toEqual([
      ['approval.lifecycle', fixture.userId, { executions: [hash], scope, workspace: expect.any(String) }],
      ['approval.plan', fixture.userId, { question: 'plan', decision: 'rejected', workspace: expect.any(String) }],
    ]));
  });

  it('derives the routes a checkpoint\'s services.json opens to signed callers as one execution to approve, and a saved revision\'s Signed callers in their place', async () => {
    emptyCommittedSource();
    const fixture = await account(['rpc.read', 'rpc.write']);
    const { spaceId, placement, authority } = await inspectorWorkspace(fixture.userId);
    const id = (digit: string) => digit.repeat(40);
    const checkpoint = { checkpointRef: `refs/gitspace/spaces/${spaceId}/checkpoints`, headCommit: id('1'), branch: 'review', indexCommit: id('2'), trackedWorktreeCommit: id('3'), worktreeCommit: id('4'), indexTree: id('5'), worktreeTree: id('6') };
    const services = JSON.stringify({ services: [{ name: 'api', command: 'bun run api', ports: [{ name: 'http' }], ingress: [{ method: 'POST', path: '/hooks/*' }] }] });
    const blobs: Record<string, string> = { [id('a')]: services };
    vi.spyOn(ArtifactsCodeStore.prototype, 'readFile').mockResolvedValue(null);
    flatTreeReader(tree => tree === checkpoint.worktreeTree ? { '.gitspace/services.json': id('a') } : undefined, oid => blobs[oid]);
    vi.spyOn(ArtifactsCodeStore.prototype, 'readBlob').mockImplementation(async (_repository, oid) => blobs[oid] === undefined ? null : new Blob([blobs[oid]]));
    await runInDurableObject(placement, (_instance, state) => {
      state.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_code_snapshot(singleton INTEGER PRIMARY KEY CHECK(singleton=1), checkpoint TEXT NOT NULL)');
      state.storage.sql.exec('INSERT INTO runtime_code_snapshot(singleton,checkpoint) VALUES(1,?)', JSON.stringify(checkpoint));
    });
    const content = serviceIngressContent(services)!;
    expect(parse(await (await SELF.fetch(fixture.request(single('environment.get', { spaceId })))).text())).toMatchObject({ status: 'ok', value: {
      executions: [{ id: 'ingress', kind: 'ingress', command: '.gitspace/services.json', content, hash: await executionHash({ kind: 'ingress', command: content }), approval: null }],
    } });
    // A saved revision's Signed callers replace the checkpoint's: same routes, same hash, so an approval carries over.
    const signedCallers = [{ service: 'api', port: 'http', routes: [{ method: 'POST' as const, path: '/hooks/*' }] }];
    await authority.saveEnvironmentRevision({ expected: null, snapshot: { instructions: '# Review', profiles: [], browser: { origins: [] }, signedCallers }, summary: 'Hooks', by: 'lead', via: null });
    expect(parse(await (await SELF.fetch(fixture.request(single('environment.get', { spaceId })))).text())).toMatchObject({ status: 'ok', value: {
      executions: [{ id: 'ingress', kind: 'ingress', command: SIGNED_CALLERS_REVISION_COMMAND, content, hash: await executionHash({ kind: 'ingress', command: content }) }],
    } });
    await authority.saveEnvironmentRevision({ expected: 1, snapshot: { instructions: '# Review', profiles: [], browser: { origins: [] } }, summary: 'None', by: 'lead', via: null });
    expect(parse(await (await SELF.fetch(fixture.request(single('environment.get', { spaceId })))).text())).toMatchObject({ status: 'ok', value: { executions: [] } });
  });

  it('rejects API clients granting approval even when they hold account write access', async () => {
    const fixture = await account(['rpc.read', 'rpc.write'], 'client');
    const result = await SELF.fetch(fixture.request(single('environment.approve', { spaceId: 'any-space', executionHash: `sha256:${'a'.repeat(64)}`, scope: 'workspace' })));
    expect(result.status).toBe(403);
    expect(await result.json()).toEqual({ error: { code: 'RPC_FORBIDDEN', message: 'environment.approve requires team-scoped lifecycle.control' } });
  });
});

describe('Inspector administrative authority', () => {
  it('rejects ordinary client approvals and records the principal a delegated client acts as rather than its claimed reviewer', async () => {
    const owner = await account(['rpc.read', 'rpc.write', 'account.admin', 'operator.decide'], 'client');
    const ordinary = await account(['rpc.read', 'rpc.write'], 'client');
    const administrator = await account(['rpc.read', 'rpc.write', 'account.admin'], 'client');
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    everyCommitInCloud();
    const invoke = async (actor: typeof owner, path: string, input: unknown) => parse(await (await SELF.fetch(actor.request(single(path, { expectedGeneration: 0, input })))).text());
    const identity = { projectId, spaceId };
    expect(await invoke(owner, 'inspector.workflow.put', { ...identity, expectedRevision: 0, workflow: {
      id: 'workflow', title: 'Review', description: '', updatedBy: 'author',
      nodes: [{ id: 'gate', kind: 'gate', label: 'Review', position: { x: 0, y: 0 }, requirementIds: [] }], edges: [],
    } })).toMatchObject({ status: 'ok' });
    const waiver = { ...identity, expectedRevision: 1, gateId: 'gate', waiverId: 'waiver', reason: 'Owner delegated this review', actorId: 'forged-browser', actorKind: 'human' };
    expect((await SELF.fetch(ordinary.request(single('inspector.workflow.waiveGate', { expectedGeneration: 0, input: waiver })))).status).toBe(403);
    expect(await invoke(owner, 'inspector.workflow.waiveGate', waiver)).toMatchObject({ status: 'ok', value: { nodes: [{ waivers: [{ actorId: owner.userId, actorKind: 'client' }] }] } });
    expect(await invoke(owner, 'inspector.rubric.put', { ...identity, expectedRevision: 0, rubric: {
      id: 'rubric', title: 'Review', description: '', updatedBy: 'author',
      criteria: [{ id: 'human', title: 'Human review', description: 'A person reviews the change.', workflowNodeId: null, requirementIds: [], judge: { kind: 'human' }, evidence: [] }],
    } })).toMatchObject({ status: 'ok' });
    const judgment = { id: 'judgment', kind: 'human', verdict: 'pass', summary: 'Reviewed.', actorId: 'forged-browser', evidence: [], createdAt: new Date().toISOString() };
    expect(await invoke(owner, 'inspector.rubric.appendJudgment', { ...identity, expectedRevision: 1, criterionId: 'human', judgment }))
      .toMatchObject({ status: 'ok', value: { criteria: [{ judgments: [{ actorId: owner.userId, actorKind: 'client' }] }] } });
    const headCommit = 'a'.repeat(40);
    expect(await invoke(owner, 'inspector.guide.put', { ...identity, expectedRevision: 0, guide: {
      headCommit, baseRef: 'main', baseCommit: 'b'.repeat(40), title: 'Review', createdBy: 'author',
      sections: [{ id: 'section', title: 'Change', kind: 'risk', explanation: 'Changed behavior', why: 'Permission boundary', exhibits: [], requirementIds: [] }],
    } })).toMatchObject({ status: 'ok' });
    const review = { ...identity, revision: 1, headCommit, reviewerId: 'forged-browser' };
    expect(await invoke(owner, 'inspector.guide.markSectionRead', { ...review, sectionId: 'section' })).toMatchObject({ status: 'ok', value: { reviewerStates: [{ reviewerId: owner.userId }] } });
    // Stored, not only read back folded: the rows name the principal.
    const context = env.SPACE_CONTEXT.getByName(spaceContextName(env, owner.userId, projectId, spaceId));
    expect(await runInDurableObject(context, (_instance, state) => state.storage.sql.exec<{ reviewer_id: string }>('SELECT DISTINCT reviewer_id FROM inspector_guide_section_reads').toArray())).toEqual([{ reviewer_id: owner.userId }]);
  });

  it('lets only the person, or a client they let decide as them, accept a requirement, recorded as the principal the deciding device acts as', async () => {
    const person = await account();
    const client = await account(['rpc.read', 'rpc.write', 'account.admin'], 'client');
    const delegate = await account(['rpc.read', 'rpc.write', 'operator.decide'], 'client');
    const { projectId, spaceId } = await inspectorWorkspace(person.userId);
    const invoke = async (actor: typeof person, path: string, input: unknown) => parse(await (await SELF.fetch(actor.request(single(path, { expectedGeneration: 0, input })))).text());
    const identity = { projectId, spaceId };
    expect(await invoke(person, 'inspector.goal.put', { ...identity, expectedRevision: 0, goal: {
      id: 'goal', title: 'Goal', summary: '', phase: 'review', updatedBy: 'author',
      requirements: [{ id: 'saved', title: 'Saved', description: '', required: true, status: 'review', workflowNodeId: null, criterionId: null, evidence: [] }],
    } })).toMatchObject({ status: 'ok' });
    const accept = { ...identity, expectedRevision: 1, requirementId: 'saved', accepted: true };
    expect((await SELF.fetch(client.request(single('inspector.requirement.setAcceptance', { expectedGeneration: 0, input: accept })))).status).toBe(403);
    expect(await invoke(delegate, 'inspector.requirement.setAcceptance', accept)).toMatchObject({ status: 'ok', value: { revision: 2, requirements: [{ status: 'accepted', acceptedBy: delegate.userId }] } });
    expect(await invoke(person, 'inspector.requirement.setAcceptance', { ...accept, expectedRevision: 2, accepted: false })).toMatchObject({ status: 'ok', value: { revision: 3 } });
  });
});

describe('the people the Inspector names', () => {
  /** The owner's browser, a device the owner used before records named principals, and a member's browser. */
  async function people() {
    const owner = await account();
    const retired = await account();
    const member = await account();
    await runInDurableObject(member.vault, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at) VALUES ('member', 'person', 'Member', 1)");
      state.storage.sql.exec("INSERT INTO device_principal(device_id, principal_id) VALUES (?, 'member')", member.deviceId);
    });
    invalidateDeviceAuthority();
    return { owner, retired, member };
  }

  it('tells each browser the principal it acts as and the account owner\'s', async () => {
    const { owner, member } = await people();
    for (const [actor, principalId] of [[owner, owner.userId], [member, 'member']] as const) {
      expect(parse(await (await SELF.fetch(actor.request(single('settings.state')))).text())).toMatchObject({ status: 'ok', value: { accountId: owner.userId, principalId } });
    }
  });

  it('names a person by their principal where a device of theirs wrote before records named principals, and keeps another principal apart', async () => {
    const { owner, retired, member } = await people();
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    everyCommitInCloud();
    // Two people drive the Inspector here, so both hold the handle.
    for (const principalId of [owner.userId, 'member']) await env.USER_PROJECTS.getByName(owner.userId).assignHandle({ workspaceId: spaceId, principalId, by: owner.userId });
    const identity = { projectId, spaceId };
    const invoke = async (actor: typeof owner, path: string, input: unknown) => parse(await (await SELF.fetch(actor.request(single(path, { expectedGeneration: 0, input })))).text());
    const read = async (path: string) => parse(await (await SELF.fetch(owner.request(single(path, { spaceId, expectedGeneration: 0 })))).text());
    const requirement = (id: string) => ({ id, title: id, description: '', required: true, status: 'review', workflowNodeId: null, criterionId: null, evidence: [] });
    expect(await invoke(owner, 'inspector.goal.put', { ...identity, expectedRevision: 0, goal: { id: 'goal', title: 'Goal', summary: '', phase: 'review', updatedBy: 'author', requirements: ['by-owner', 'by-retired', 'by-member'].map(requirement) } })).toMatchObject({ status: 'ok' });
    expect(await invoke(owner, 'inspector.requirement.setAcceptance', { ...identity, expectedRevision: 1, requirementId: 'by-owner', accepted: true })).toMatchObject({ status: 'ok' });
    expect(await invoke(member, 'inspector.requirement.setAcceptance', { ...identity, expectedRevision: 2, requirementId: 'by-member', accepted: true })).toMatchObject({ status: 'ok' });
    const headCommit = 'a'.repeat(40);
    expect(await invoke(owner, 'inspector.guide.put', { ...identity, expectedRevision: 0, guide: { headCommit, baseRef: 'main', baseCommit: 'b'.repeat(40), title: 'Review', createdBy: 'narrator', sections: [{ id: 'section', title: 'Change', kind: 'behavior', explanation: 'Changed', why: '', exhibits: [], requirementIds: [] }] } })).toMatchObject({ status: 'ok' });
    expect(await invoke(member, 'inspector.guide.markSectionRead', { ...identity, revision: 1, headCommit, reviewerId: member.deviceId, sectionId: 'section' })).toMatchObject({ status: 'ok' });
    // An earlier worker recorded the retired device's acceptance, guide read and approval under its own ID.
    const context = env.SPACE_CONTEXT.getByName(spaceContextName(env, owner.userId, projectId, spaceId));
    await runInDurableObject(context, (_instance, state) => {
      state.storage.sql.exec("UPDATE inspector_goal_requirements SET acceptance_json = ? WHERE requirement_id = 'by-retired'", JSON.stringify({ acceptedBy: retired.deviceId, acceptedAt: '2026-11-01T00:00:00.000Z' }));
      state.storage.sql.exec("INSERT INTO inspector_guide_reviewer_state (revision, head_commit, reviewer_id, decision, note, updated_at) VALUES (1, ?, ?, 'approved', NULL, '2026-11-01T00:00:00.000Z')", headCommit, retired.deviceId);
      state.storage.sql.exec("INSERT INTO inspector_guide_section_reads (revision, reviewer_id, section_id, read_at) VALUES (1, ?, 'section', '2026-11-01T00:00:00.000Z')", retired.deviceId);
    });
    // Decisions by the owner, the retired device, the member, and an agent, whose ID names no device.
    for (const [id, createdBy] of [['by-owner', owner.userId], ['by-retired', retired.deviceId], ['by-member', 'member'], ['by-agent', 'conversation:main']] as const) {
      await context.appendJournalEntry({ ...identity, id, kind: 'decision', phase: 'review', title: id, body: '', outcome: null, decisions: [], evidence: [], createdBy });
    }
    // Acceptances journal decisions of their own; these are the ones written above.
    const decided = (entries: readonly { id: string; createdBy: string }[]) => entries.filter((entry) => entry.id.startsWith('by-')).map((entry) => [entry.id, entry.createdBy]);
    const named = [['by-owner', owner.userId], ['by-retired', owner.userId], ['by-member', 'member'], ['by-agent', 'conversation:main']];

    const overview = await read('inspector.overview');
    expect(overview).toMatchObject({ status: 'ok' });
    expect(overview.value.goal.requirements.map((entry: { id: string; acceptedBy: string }) => [entry.id, entry.acceptedBy])).toEqual([['by-owner', owner.userId], ['by-retired', owner.userId], ['by-member', 'member']]);
    expect(decided(overview.value.journal.recent)).toEqual([...named].reverse());
    expect(overview.value.changeGuide.reviewerStates).toHaveLength(2);
    expect(overview.value.changeGuide.reviewerStates).toEqual(expect.arrayContaining([
      expect.objectContaining({ reviewerId: owner.userId, decision: 'approved', readSectionIds: ['section'] }),
      expect.objectContaining({ reviewerId: 'member', readSectionIds: ['section'] }),
    ]));
    const journal = await read('inspector.journal.list');
    expect(decided(journal.value)).toEqual(named);
    const [revision] = (await read('inspector.guide.revisions')).value;
    expect([...revision.readerIds].sort()).toEqual([owner.userId, 'member'].sort());
  });
});

describe('deciding as the person', () => {
  it('admits a decision only from a browser or a client granted operator.decide, command by command', async () => {
    const administrator = await account(['rpc.read', 'rpc.write', 'session.prompt', 'account.admin'], 'client');
    const { projectId, spaceId } = await inspectorWorkspace(administrator.userId);
    const identity = { projectId, workspaceId: spaceId };
    const decisions = [
      single('github.person.set', { login: 'octocat' }),
      single('runtime.answer', { ...identity, questionId: 'question', answer: 'yes' }),
      single('runtime.session', { ...identity, command: { type: 'answerAsk', id: 'question', answers: [] } }),
      single('runtime.session', { ...identity, command: { type: 'browserEverything', pairingId: crypto.randomUUID(), on: true } }),
      single('chatter.fileIssue', { projectId, workspaceId: spaceId, key: 'proc watch failed', action: { kind: 'file', excerpt: 'what failed' } }),
    ];
    for (const decision of decisions) {
      const refused = await SELF.fetch(administrator.request(decision));
      expect([decision.path, refused.status, await refused.text()]).toEqual([decision.path, 403, expect.stringContaining('operator.decide')]);
    }
    // An ordinary command of the same procedure, or an ordinary Chatter action, passes admission.
    for (const ordinary of [single('runtime.session', { ...identity, command: { type: 'usage' } }), single('chatter.topicAct', { projectId, key: 'proc watch failed', action: { kind: 'state', state: 'open', fixedIn: null } })]) {
      expect((await SELF.fetch(administrator.request(ordinary))).status).not.toBe(403);
    }
    const decider = await account(['rpc.read', 'rpc.write', 'session.prompt', 'account.admin', 'operator.decide'], 'client');
    expect(parse(await (await SELF.fetch(decider.request(decisions[0]!))).text())).toMatchObject({ status: 'ok' });
    const browser = await account(['rpc.read', 'rpc.write', 'session.prompt']);
    expect(parse(await (await SELF.fetch(browser.request(single('github.person.set', { login: null })))).text())).toMatchObject({ status: 'ok' });
  });
});

describe('Review Guide revisions', () => {
  it('lists every revision newest first and reads any one of them, refusing a revision that does not exist', async () => {
    const person = await account();
    const { projectId, spaceId } = await inspectorWorkspace(person.userId);
    everyCommitInCloud();
    const invoke = async (path: string, input: unknown) => parse(await (await SELF.fetch(person.request(single(path, { expectedGeneration: 0, input })))).text());
    const read = async (path: string, input: object) => parse(await (await SELF.fetch(person.request(single(path, { spaceId, expectedGeneration: 0, ...input })))).text());
    const identity = { projectId, spaceId };
    const section = (id: string, explanation: string) => ({ id, title: `Section ${id}`, kind: 'behavior', explanation, why: '', exhibits: [], requirementIds: [] });
    const first = { headCommit: 'a'.repeat(40), baseRef: 'main', baseCommit: 'b'.repeat(40), title: 'First pass', createdBy: 'narrator-a', sections: [section('kept', 'Old'), section('dropped', 'Gone later')] };
    const second = { headCommit: 'c'.repeat(40), baseRef: 'develop', baseCommit: 'd'.repeat(40), title: 'Second pass', createdBy: 'narrator-b', sections: [section('kept', 'New'), section('added', 'Fresh'), section('third', 'More')] };
    expect(await invoke('inspector.guide.put', { ...identity, expectedRevision: 0, guide: first })).toMatchObject({ status: 'ok' });
    expect(await invoke('inspector.guide.markSectionRead', { ...identity, revision: 1, headCommit: first.headCommit, reviewerId: 'browser', sectionId: 'kept' })).toMatchObject({ status: 'ok' });
    expect(await invoke('inspector.guide.put', { ...identity, expectedRevision: 1, guide: second })).toMatchObject({ status: 'ok' });

    const revisions = await read('inspector.guide.revisions', {});
    expect(revisions).toMatchObject({ status: 'ok' });
    expect(revisions.value).toEqual([
      { revision: 2, headCommit: second.headCommit, baseRef: 'develop', baseCommit: second.baseCommit, title: 'Second pass', createdAt: expect.any(String), createdBy: 'narrator-b', sectionCount: 3, readerIds: [] },
      { revision: 1, headCommit: first.headCommit, baseRef: 'main', baseCommit: first.baseCommit, title: 'First pass', createdAt: expect.any(String), createdBy: 'narrator-a', sectionCount: 2, readerIds: [person.userId] },
    ]);

    const older = await read('inspector.guide.get', { revision: 1 });
    expect(older).toMatchObject({ status: 'ok', value: { revision: 1, headCommit: first.headCommit, title: 'First pass', reviewerStates: [{ reviewerId: person.userId, readSectionIds: ['kept'] }] } });
    expect(older.value.sections.map((entry: { id: string; explanation: string }) => [entry.id, entry.explanation])).toEqual([['kept', 'Old'], ['dropped', 'Gone later']]);
    const latest = await read('inspector.guide.get', {});
    expect(latest).toMatchObject({ status: 'ok', value: { revision: 2, reviewerStates: [] } });
    expect(latest.value.sections.map((entry: { id: string }) => entry.id)).toEqual(['kept', 'added', 'third']);

    expect(await read('inspector.guide.get', { revision: 7 })).toMatchObject({ status: 'error', error: { _tag: 'gitspace/inspector-state', data: { message: 'Review Guide revision 7 does not exist' } } });
  });

  it('folds the review rows a device wrote before reviews named principals into its principal\'s: one reviewer, keeping their reads and what they approved then', async () => {
    const person = await account();
    const { projectId, spaceId } = await inspectorWorkspace(person.userId);
    everyCommitInCloud();
    const invoke = async (path: string, input: unknown) => parse(await (await SELF.fetch(person.request(single(path, { expectedGeneration: 0, input })))).text());
    const identity = { projectId, spaceId };
    const headCommit = 'a'.repeat(40);
    const sections = ['first', 'second'].map(id => ({ id, title: `Section ${id}`, kind: 'behavior', explanation: 'Changed', why: '', exhibits: [], requirementIds: [] }));
    expect(await invoke('inspector.guide.put', { ...identity, expectedRevision: 0, guide: { headCommit, baseRef: 'main', baseCommit: 'b'.repeat(40), title: 'Review', createdBy: 'narrator', sections } })).toMatchObject({ status: 'ok' });
    // An earlier worker keyed the person's review by their device.
    const context = env.SPACE_CONTEXT.getByName(spaceContextName(env, person.userId, projectId, spaceId));
    await runInDurableObject(context, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO inspector_guide_reviewer_state (revision, head_commit, reviewer_id, decision, note, updated_at) VALUES (1, ?, ?, 'approved', 'Looks right', '2026-11-01T00:00:00.000Z')", headCommit, person.deviceId);
      state.storage.sql.exec("INSERT INTO inspector_guide_section_reads (revision, reviewer_id, section_id, read_at) VALUES (1, ?, 'first', '2026-11-01T00:00:00.000Z')", person.deviceId);
    });
    expect(await invoke('inspector.guide.markSectionRead', { ...identity, revision: 1, headCommit, reviewerId: person.deviceId, sectionId: 'second' }))
      .toMatchObject({ status: 'ok', value: { reviewerStates: [{ reviewerId: person.userId, decision: 'approved', note: 'Looks right', readSectionIds: ['first', 'second'] }] } });
    expect(parse(await (await SELF.fetch(person.request(single('inspector.guide.revisions', { spaceId, expectedGeneration: 0 })))).text()))
      .toMatchObject({ status: 'ok', value: [{ revision: 1, readerIds: [person.userId] }] });
  });

  it('edits one section at a time over RPC, each a new revision, refusing a stale revision', async () => {
    const person = await account();
    const { projectId, spaceId } = await inspectorWorkspace(person.userId);
    everyCommitInCloud();
    const invoke = async (path: string, input: unknown) => parse(await (await SELF.fetch(person.request(single(path, { expectedGeneration: 0, input })))).text());
    const identity = { projectId, spaceId };
    const section = (id: string, explanation: string) => ({ id, title: `Section ${id}`, kind: 'behavior', explanation, why: '', exhibits: [], requirementIds: [] });
    const ids = (result: { value: { sections: { id: string }[] } }) => result.value.sections.map((entry) => entry.id);
    expect(await invoke('inspector.guide.put', { ...identity, expectedRevision: 0, guide: { headCommit: 'a'.repeat(40), baseRef: 'main', baseCommit: 'b'.repeat(40), title: 'Sections', createdBy: 'narrator-a', sections: [section('a', 'A'), section('b', 'B')] } })).toMatchObject({ status: 'ok' });
    const put = await invoke('inspector.guide.putSection', { ...identity, expectedRevision: 1, section: section('c', 'C'), position: 'first', createdBy: 'narrator-b' });
    expect(put).toMatchObject({ status: 'ok', value: { revision: 2, createdBy: 'narrator-b' } });
    expect(ids(put)).toEqual(['c', 'a', 'b']);
    const moved = await invoke('inspector.guide.moveSection', { ...identity, expectedRevision: 2, sectionId: 'c', position: { after: 'b' }, createdBy: 'narrator-b' });
    expect(ids(moved)).toEqual(['a', 'b', 'c']);
    const removed = await invoke('inspector.guide.removeSection', { ...identity, expectedRevision: 3, sectionId: 'a', createdBy: 'narrator-b' });
    expect(removed).toMatchObject({ status: 'ok', value: { revision: 4 } });
    expect(ids(removed)).toEqual(['b', 'c']);
    expect(await invoke('inspector.guide.removeSection', { ...identity, expectedRevision: 3, sectionId: 'b', createdBy: 'narrator-b' })).toMatchObject({ status: 'error', error: { data: { message: 'change-guide revision conflict: expected 3, actual 4' } } });
  });

  it('says a stored guide\'s base commit is missing from the workspace repository when its exhibit diff cannot be read', async () => {
    const person = await account();
    const { projectId, spaceId } = await inspectorWorkspace(person.userId);
    everyCommitInCloud();
    const guide = { headCommit: 'a'.repeat(40), baseRef: 'main', baseCommit: 'b'.repeat(40), title: 'Merged branch', createdBy: 'narrator-a', sections: [{ id: 'merge', title: 'Merge', kind: 'behavior', explanation: 'Merges main.', why: '', requirementIds: [], exhibits: [{ path: 'a.txt', blobId: null, note: 'Changed.', slowRead: false }] }] };
    expect(parse(await (await SELF.fetch(person.request(single('inspector.guide.put', { expectedGeneration: 0, input: { projectId, spaceId, expectedRevision: 0, guide } })))).text())).toMatchObject({ status: 'ok' });
    // Stored before guide puts published their commits: the workspace repository holds the head only.
    const author = { name: 'Fixture', email: 'fixture@example.invalid' };
    vi.spyOn(ArtifactsCodeStore.prototype, 'readCommit').mockImplementation(async (_repository, hash) => hash === guide.headCommit ? { hash, treeHash: hash, message: hash, author, committer: author, parents: [], authoredAt: 1, committedAt: 1 } : null);
    flatTreeReader(() => undefined, () => undefined);
    expect(parse(await (await SELF.fetch(person.request(single('inspector.guide.diff', { spaceId, expectedGeneration: 0, path: 'a.txt' })))).text())).toMatchObject({ status: 'error', error: { data: { message: `This guide's base commit ${'b'.repeat(12)} isn't in GitSpace's copy of the workspace. Put the guide again from a workspace whose machine is online; GitSpace fetches the commit then.` } } });
  });
});

describe('account cloud RPC without machines', () => {
  it('manages shared secrets and values without machines and enforces effective grants', async () => {
    emptyCommittedSource();
    const fixture = await account();
    const { projectId, spaceId, authority } = await inspectorWorkspace(fixture.userId);
    const space = env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${spaceId}`);
    const spaceIdentity = { projectId, workspaceId: spaceId };
    const configured = await space.mutateLifecycleState(spaceIdentity, {
      op: 'configure',
      bundleJson: JSON.stringify({ version: 1, profiles: { base: { values: ['REGION'] } }, values: { REGION: {} } }),
    }, { machineId: 'removed-machine', actorId: 'removed-machine', kind: 'machine', lifecycleControl: false });
    if (configured.status === 'error') throw new Error(configured.failure.message);
    const secrets = env.PROJECT_SECRETS.getByName(fixture.userId);
    await secrets.bootstrap({ userId: fixture.userId, vaultKey: credentialProtocolBase64.encode(crypto.getRandomValues(new Uint8Array(32))) });
    const rpc = async (path: string, input: unknown = {}) => {
      const response = await SELF.fetch(fixture.request(single(path, input)));
      const text = await response.text();
      expect(text).not.toContain('private-secret-value');
      return parse(text);
    };
    expect(await rpc('configuration.values.put', { scope: 'global', name: 'REGION', value: 'global' })).toMatchObject({ status: 'ok', value: { global: { REGION: 'global' }, project: {} } });
    expect(await rpc('environment.get', { spaceId })).toMatchObject({ status: 'ok', value: { values: { effective: { REGION: 'global' } } } });
    expect(await rpc('configuration.values.put', { scope: 'project', projectId, name: 'REGION', value: 'project' })).toMatchObject({ status: 'ok', value: { global: { REGION: 'global' }, project: { REGION: 'project' } } });
    expect(await authority.getEnvironmentValues()).toEqual({ REGION: 'project' });
    expect(await rpc('configuration.values.put', { scope: 'project', name: 'REGION', value: 'bad' })).toMatchObject({ status: 'error' });
    // Secret changes name the principal the device acts as: the owner, the account ID.
    expect(await rpc('secrets.account.put', { name: 'TOKEN', value: 'private-secret-value' })).toMatchObject({ status: 'ok', value: { name: 'TOKEN', grants: [], updatedBy: fixture.userId } });
    // A script run the Owner asked for, as the machine control op delivers it.
    const materialize = (workspaceId: string | null) => deliverSecrets(env, fixture.userId, { principalId: fixture.userId, actor: { principalId: fixture.userId, via: null, deviceId: null }, machineOwner: null, projectId, workspaceId, names: ['TOKEN'], channel: 'script', purpose: 'workspace/materialize' });
    expect(await materialize(spaceId)).toEqual({});
    expect(await rpc('secrets.account.grant', { name: 'TOKEN', projectId: 'foreign-project', projectSpaceEnabled: true, workspacesEnabled: true })).toMatchObject({ status: 'error' });
    expect(await rpc('secrets.account.grant', { name: 'TOKEN', projectId, projectSpaceEnabled: false, workspacesEnabled: true })).toMatchObject({ status: 'ok', value: { grants: [{ projectId, projectSpaceEnabled: false, workspacesEnabled: true }] } });
    expect(await materialize(null)).toEqual({});
    expect(await materialize(spaceId)).toEqual({ TOKEN: 'private-secret-value' });
    expect(await rpc('environment.get', { spaceId })).toMatchObject({ status: 'ok', value: { secretMetadata: [{ name: 'TOKEN', source: 'account' }], values: { effective: { REGION: 'project' } } } });
    expect(await rpc('secrets.put', { projectId, name: 'TOKEN', value: 'project-override' })).toMatchObject({ status: 'ok', value: { updatedBy: fixture.userId } });
    expect(await materialize(spaceId)).toEqual({ TOKEN: 'project-override' });
    expect(await rpc('secrets.account.revoke', { name: 'TOKEN', projectId })).toMatchObject({ status: 'ok', value: { grants: [] } });
    expect(await rpc('secrets.delete', { projectId, name: 'TOKEN' })).toMatchObject({ status: 'ok', value: { deleted: true } });
    expect(await materialize(spaceId)).toEqual({});
    expect(await env.FLEET_CATALOG.getByName(fixture.userId).listMachines()).toEqual([]);
  });

  it('lists and updates bundled account skills with no selected project', async () => {
    const fixture = await account();
    const response = await SELF.fetch(fixture.request(single('skills.list', { scope: 'team' })));
    const list = parse(await response.text()) as { status: string; value: Array<{ id: string; revision: number }> };
    expect(list.status).toBe('ok');
    const skill = list.value.find(entry => entry.id === 'space-goal')!;
    expect(skill).toBeDefined();
    const updated = await SELF.fetch(fixture.request(single('skills.update', { scope: 'team', update: { id: skill.id, expectedRevision: skill.revision, enabled: false, scope: 'all', exceptions: [], assignments: [] } })));
    expect(parse(await updated.text())).toMatchObject({ status: 'ok', value: { id: skill.id, enabled: false, revision: skill.revision + 1 } });
    const reader = await account(['rpc.read']);
    expect((await SELF.fetch(reader.request(single('secrets.account.put', { name: 'TOKEN', value: 'denied' })))).status).toBe(403);
  });

  it('manages plugins and project automations through the cloud alone', async () => {
    const fixture = await account();
    const { projectId, spaceId } = await inspectorWorkspace(fixture.userId);
    const rpc = async (path: string, input: unknown = {}) => {
      const response = await SELF.fetch(fixture.request(single(path, input)));
      const text = await response.text();
      return parse(text);
    };
    const draft = { id: 'plugin', label: 'Plugin', enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: 'https://example.test/mcp', headers: [] }, timeoutMs: 5_000 };
    expect(await rpc('mcp.connections.create', { scope: 'team', connection: draft })).toMatchObject({ status: 'ok', value: { id: 'plugin', scope: 'team', revision: 1 } });
    expect(await rpc('mcp.connections.list')).toMatchObject({ status: 'ok', value: [{ id: 'plugin', scope: 'team', createdAt: expect.any(Date) }] });
    expect(await rpc('mcp.grants.list', { projectId })).toMatchObject({ status: 'ok', value: [] });
    expect(await rpc('mcp.grants.put', { projectId, connectionId: 'plugin', enabled: true, projectSpaceEnabled: false, workspacesEnabled: true, expectedRevision: 0 })).toMatchObject({ status: 'ok', value: { projectId, workspacesEnabled: true, projectSpaceEnabled: false, revision: 1, createdBy: fixture.userId } });
    expect(await rpc('mcp.grants.put', { projectId: 'foreign', connectionId: 'plugin', enabled: true, projectSpaceEnabled: true, workspacesEnabled: true, expectedRevision: 0 })).toMatchObject({ status: 'error' });
    const automationDraft = { name: 'Review', trigger: { kind: 'manual' }, conditions: [], action: { kind: 'messageWorkspace', workspaceId: spaceId, instruction: 'Review what {{requested_by}} asked for' }, enabled: true };
    const created = z.object({ status: z.literal('ok'), value: z.object({ id: z.string(), projectId: z.string(), revision: z.number(), createdBy: z.string(), proposal: z.null() }) }).parse(await rpc('automations.create', { projectId, draft: automationDraft }));
    expect(created.value).toMatchObject({ projectId, revision: 1, createdBy: 'person' });
    expect(await rpc('automations.list', { projectId })).toMatchObject({ status: 'ok', value: { automations: [{ id: created.value.id }], settings: { concurrency: 2, dailyRunCap: 50 } } });
    // A workspace that is not one of the project's is refused, naming the field.
    expect(await rpc('automations.create', { projectId, draft: { ...automationDraft, name: 'Foreign', action: { ...automationDraft.action, workspaceId: 'foreign' } } })).toMatchObject({ status: 'error', error: { data: { field: 'action.workspaceId' } } });
    expect(await rpc('automations.list', { projectId: 'foreign' })).toMatchObject({ status: 'error' });
    const queued = z.object({ status: z.literal('ok'), value: z.object({ id: z.string() }) }).parse(await rpc('automations.runNow', { projectId, automationId: created.value.id }));
    expect(await rpc('automations.runs', { projectId, automationId: created.value.id })).toMatchObject({ status: 'ok', value: [{ id: queued.value.id, projectId, automationId: created.value.id, trigger: 'manual', workspaceId: spaceId }] });
    expect(await rpc('automations.exceptions.set', { projectId, automationId: created.value.id, workspaceId: spaceId, phase: 'code', enabled: false })).toMatchObject({ status: 'ok', value: { exception: { enabled: false, by: fixture.userId } } });
    // The overview reads the account index, which the project's automations object updated.
    expect(await rpc('automations.overview', {})).toMatchObject({ status: 'ok', value: { projects: expect.arrayContaining([expect.objectContaining({ projectId, total: 1, on: 1 })]), runs: expect.arrayContaining([expect.objectContaining({ id: queued.value.id })]) } });
    expect(await env.FLEET_CATALOG.getByName(fixture.userId).listMachines()).toEqual([]);
  });

  it('discovers the tools of the plugins on in a project\'s space by name and short description, and one tool with its schemas', async () => {
    const fixture = await account();
    const { projectId } = await inspectorWorkspace(fixture.userId);
    const rpc = async (path: string, input: unknown = {}) => parse(await (await SELF.fetch(fixture.request(single(path, input)))).text());
    const inputSchema = { type: 'object', properties: { tray: { type: 'string' } }, required: ['tray'] };
    const handler = createMcpHandler(() => {
      const oven = new Server({ name: 'oven', version: '1.0.0' }, { capabilities: { tools: {} } });
      oven.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'bake', description: 'Bakes a tray', inputSchema: { type: 'object' as const, properties: { tray: { type: 'string' } }, required: ['tray'] }, annotations: { readOnlyHint: false } }, { name: 'timer', inputSchema: { type: 'object' as const } }] }));
      return oven;
    });
    const real = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const request = new Request(input, init);
      return request.url.startsWith('https://oven.example/') ? handler.fetch(request) : real(request);
    });
    await rpc('mcp.connections.create', { scope: 'team', connection: { id: 'oven', label: 'Oven', enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: 'https://oven.example/mcp', headers: [] }, timeoutMs: 5_000 } });
    await rpc('mcp.grants.put', { projectId, connectionId: 'oven', enabled: true, projectSpaceEnabled: true, workspacesEnabled: false, expectedRevision: 0 });
    const listed = { connectionId: 'oven', connectionLabel: 'Oven', serverName: 'oven', inputSchema: null, outputSchema: null, readOnly: null, destructive: null, idempotent: null, openWorld: null };
    expect(await rpc('mcp.discover', { projectId, requestId: 'discover-1' })).toEqual({ v: 1, status: 'ok', value: [
      { ...listed, name: 'bake', ompToolName: 'oven.bake', description: 'Bakes a tray' },
      { ...listed, name: 'timer', ompToolName: 'oven.timer', description: null },
    ] });
    expect(await rpc('mcp.discover', { projectId, requestId: 'discover-2', tool: { connectionId: 'oven', name: 'bake' } })).toEqual({ v: 1, status: 'ok', value: [
      { ...listed, name: 'bake', ompToolName: 'oven.bake', description: 'Bakes a tray', inputSchema, readOnly: false },
    ] });
    expect(await rpc('mcp.discover', { projectId, requestId: 'discover-3', tool: { connectionId: 'elsewhere', name: 'bake' } })).toMatchObject({ status: 'error', error: { data: { message: 'Connection elsewhere is not turned on in this project\'s space' } } });
  });

  it('turns a server pinned to an offline machine on in a project only with confirmOffline', async () => {
    const fixture = await account();
    const { projectId } = await inspectorWorkspace(fixture.userId);
    const rpc = async (path: string, input: unknown = {}) => parse(await (await SELF.fetch(fixture.request(single(path, input)))).text());
    await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).putMachine({ id: 'ledger-cloud-2', label: 'ledger-cloud-2', kind: 'physical', provider: 'physical', state: 'offline', desiredState: 'online', rpcEndpoint: null, notes: '', lifecycleRevision: 1, operationId: null, error: null });
    const draft = { id: 'ledger', label: 'Ledger', enabled: true, target: { kind: 'machine', machineId: 'ledger-cloud-2' }, transport: { type: 'stdio', command: '/usr/local/bin/ledger-mcp', args: [], cwd: null, environment: [] }, timeoutMs: 5_000 };
    expect(await rpc('mcp.connections.create', { scope: 'team', connection: draft })).toMatchObject({ status: 'ok' });
    const grant = { projectId, connectionId: 'ledger', enabled: true, projectSpaceEnabled: false, workspacesEnabled: true, expectedRevision: 0 };
    expect(await rpc('mcp.grants.put', grant)).toMatchObject({ status: 'error', error: { data: { connectionId: 'ledger', machineId: 'ledger-cloud-2', reason: 'Unavailable: ledger-cloud-2 is offline' } } });
    expect(await rpc('mcp.grants.list', { projectId })).toMatchObject({ status: 'ok', value: [] });
    expect(await rpc('mcp.grants.put', { ...grant, confirmOffline: true })).toMatchObject({ status: 'ok', value: { connectionId: 'ledger', workspacesEnabled: true } });
  });

  it('loads settings, an empty fleet, and the mandatory cloud-only source project without a machine', async () => {
    const fixture = await account();
    const response = await SELF.fetch(fixture.request({ v: 1, batch: [
      { ...single('settings.get'), id: 'settings' },
      { ...single('settings.git.get'), id: 'git' },
      { ...single('machines'), id: 'fleet' },
      { ...single('project.list', { lifecycle: 'active' }), id: 'projects' },
    ] }));
    expect(response.status).toBe(200);
    expect(parse(await response.text())).toMatchObject({ v: 1, batch: [
      { id: 'settings', response: { status: 'ok', value: { profile: { handle: fixture.handle }, revision: 1 } } },
      { id: 'git', response: { status: 'ok', value: null } },
      { id: 'fleet', response: { status: 'ok', value: [] } },
      { id: 'projects', response: { status: 'ok', value: [{ role: 'gitspace-source', lifecycle: 'cloud-only' }] } },
    ] });
  });


  it('repairs the same canonical source project across concurrent onboarding requests without Git authorization', async () => {
    const fixture = await account();
    const responses = await Promise.all(Array.from({ length: 3 }, () => SELF.fetch(fixture.request(single('project.ensureGitSpace', { sourceBranch: 'release/test', sourceCommit: 'a'.repeat(40) })))));
    const projects = await Promise.all(responses.map(async (response) => {
      expect(response.status).toBe(200);
      const envelope = parse(await response.text());
      expect(envelope).toMatchObject({ status: 'ok', value: { role: 'gitspace-source', lifecycle: 'cloud-only' } });
      return envelope.value;
    }));
    expect(new Set(projects.map((project) => project.id)).size).toBe(1);
    expect(await env.USER_PROJECTS.getByName(fixture.userId).list()).toHaveLength(1);
    expect(await env.PROJECT_AUTHORITY.getByName(`${fixture.userId}:${projects[0].id}`).listWorkspaces()).toMatchObject([
      { id: projects[0].id, projectId: projects[0].id, kind: 'base', branch: projects[0].baseBranch },
    ]);
    expect(await env.FLEET_CATALOG.getByName(fixture.userId).listMachines()).toEqual([]);
    expect(await env.USER_SETTINGS.getByName(fixture.userId).getGitIdentity()).toBeNull();
  });

  it('keeps missing machine data from failing concurrent account queries for API clients', async () => {
    const fixture = await account(['rpc.read', 'rpc.write'], 'client');
    const content = '{"toolExecution":"sequential"}';
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content)));
    await env.USER_SETTINGS.getByName(fixture.userId).updateRuntime('bootstrap', { expectedGeneration: 0, content, checksum: `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}` });
    const client = createGitSpaceClient({
      key: encodeApiKey({
        version: 2, userId: fixture.userId, deviceId: fixture.deviceId,
        signingPrivateKey: credentialProtocolBase64.encode(fixture.signingPrivateKey),
        rpcUrl: `https://${fixture.handle}.gitspace.sh/rpc`,
        enrollUrl: `https://${fixture.handle}.gitspace.sh`,
      }),
      fetch: ((input, init) => SELF.fetch(new Request(input, init))) as typeof fetch,
    });
    const [settings, runtime, machine] = await Promise.all([
      client.settings.get({}), client.settings.runtime.get({}), client.terminals.list({ spaceId: 'missing', machineId: 'offline' }),
    ]);
    expect(settings).toMatchObject({ status: 'ok', value: { profile: { handle: fixture.handle } } });
    expect(runtime).toMatchObject({ status: 'ok', value: { document: { content }, schema: expect.arrayContaining([expect.objectContaining({ path: 'toolExecution', valueJson: '"sequential"' })]), sync: { status: 'synced' } } });
    const updated = await client.settings.runtime.set({ expectedGeneration: 1, path: 'toolExecution', valueJson: '"parallel"' });
    expect(updated).toMatchObject({ status: 'ok', value: { document: { generation: 2, content: '{"toolExecution":"parallel"}' } } });
    expect(await client.settings.runtime.set({ expectedGeneration: 1, path: 'toolExecution', valueJson: '"sequential"' })).toMatchObject({ status: 'error' });
    expect(machine.status).toBe('error');
  });

  it('does not turn a project-scoped API key into account access', async () => {
    const fixture = await account(['rpc.read'], 'client', { kind: 'project', projectId: 'project-a' });
    expect((await SELF.fetch(fixture.request(single('settings.get')))).status).toBe(403);
  });

  it('requires deployment control for cloud images and rejects a foreign account or machine before provider work', async () => {
    const reader = await account(['rpc.read', 'fleet.control']);
    const input = { machineId: 'sandbox-foreign', operationId: crypto.randomUUID(), selection: { kind: 'custom', image: `ghcr.io/tenant/custom@sha256:${'a'.repeat(64)}` } };
    expect((await SELF.fetch(reader.request(single('machine.image.set', input)))).status).toBe(403);
    const custom = { image: input.selection };
    expect((await SELF.fetch(reader.request(single('machine.createSandbox', custom)))).status).toBe(403);
    expect((await SELF.fetch(reader.request(single('machine.createSandbox', { image: { kind: 'platform-default' } })))).status).toBe(403);
    expect((await SELF.fetch(reader.request({ v: 1, batch: [
      { v: 1, id: 'machines', path: 'machines', input: {} }, { v: 1, id: 'create', path: 'machine.createSandbox', input: custom },
    ] }))).status).toBe(403);
    const owner = await account(['rpc.read', 'deployment.control']);
    expect((await SELF.fetch(owner.request(single('machine.createSandbox', custom)))).status).toBe(403);
    const foreign = owner.request(single('machine.image.set', input));
    foreign.headers.set('x-gitspace-user', `u-${'f'.repeat(32)}`);
    expect((await SELF.fetch(foreign)).status).toBe(403);
    const missing = await SELF.fetch(owner.request(single('machine.image.set', input)));
    expect(parse(await missing.text())).toMatchObject({ status: 'error' });
    expect(await env.FLEET_CATALOG.getByName(owner.userId).listCloudImages()).toEqual([]);
  });

  it('admits explicit sandbox images only with both grants and keeps omitted images fleet-only', async () => {
    const reader = await account(['fleet.control']);
    const owner = await account(['fleet.control', 'deployment.control']);
    const custom = { image: { kind: 'custom', image: `ghcr.io/tenant/custom@sha256:${'a'.repeat(64)}` } } as const;
    // No storage has been provisioned: authorized requests reach the real creation
    // prerequisite and fail without creating a machine or contacting the provider.
    for (const [fixture, input] of [
      [reader, {}],
      [owner, custom],
      [owner, { image: { kind: 'platform-default' } }],
    ] as const) {
      const result = await inspectorClient(fixture).machine.createSandbox(input);
      expect(result.status === 'error' && rpcErrors.operationFailed.is(result.error)).toBe(true);
    }
    const scoped = await account(['fleet.control', 'deployment.control'], 'client', { kind: 'project', projectId: 'project-a' });
    expect((await SELF.fetch(scoped.request(single('machine.createSandbox', custom)))).status).toBe(403);
    expect((await SELF.fetch(scoped.request(single('machine.createSandbox')))).status).toBe(403);
    const foreign = owner.request(single('machine.createSandbox', custom));
    foreign.headers.set('x-gitspace-user', `u-${'f'.repeat(32)}`);
    expect((await SELF.fetch(foreign)).status).toBe(403);
    expect(await env.FLEET_CATALOG.getByName(owner.userId).listMachines()).toEqual([]);
  });

  it('stores provider keys in the canonical vault but never discloses them in RPC views', async () => {
    const fixture = await account();
    const key = 'sk-account-rpc-secret-key';
    const saved = await SELF.fetch(fixture.request(single('providers.apiKey.set', { profileId: 'default', providerId: 'openai', key })));
    const savedBody = await saved.text();
    expect(saved.status, savedBody).toBe(200);
    expect(savedBody).not.toContain(key);
    expect(parse(savedBody)).toMatchObject({ status: 'ok', value: { provider: { id: 'openai', hasAuth: true } } });
    const accounts = await fixture.vault.cloudCredentialAccounts('default');
    expect((await fixture.vault.cloudResolveCredential({ profileId: 'default', credentialId: accounts[0]!.id })).credential).toEqual({ type: 'api_key', key });
    const logout = await SELF.fetch(fixture.request(single('providers.logout', { profileId: 'default', providerId: 'openai' })));
    expect(parse(await logout.text())).toMatchObject({ status: 'ok', value: { provider: { hasAuth: false, accounts: [{ id: accounts[0]!.id, disabled: true }] } } });
    expect(await fixture.vault.cloudCredentialAccounts('default')).toEqual([]);
  });

  it('keeps Codex organization accounts independently selectable and revocable', async () => {
    const fixture = await account();
    for (const orgId of ['personal', 'team']) {
      await fixture.vault.putCredential({
        id: orgId,
        credential: { provider: 'openai-codex', email: 'same@example.com', orgId, refresh: `refresh-${orgId}`, access: `access-${orgId}`, expires: Date.now() + 60_000 },
      });
    }
    const response = await SELF.fetch(fixture.request(single('providers.list', { profileId: 'default' })));
    const body = await response.text();
    expect(response.status, body).toBe(200);
    const result = parse(body) as { status: 'ok'; value: { providers: ProviderView[] } };
    const codex = result.value.providers.find((provider) => provider.id === 'openai-codex')!;
    expect(codex.credentialProvider).toBe('openai-codex');
    expect(new Set(codex.accounts.map((account) => account.id)).size).toBe(2);
    expect(body).not.toContain('refresh-personal');
    expect(body).not.toContain('access-personal');
    const first = codex.accounts[0]!, second = codex.accounts[1]!;
    const change = async (path: 'providers.account.disable' | 'providers.account.enable' | 'providers.account.remove') =>
      parse(await (await SELF.fetch(fixture.request(single(path, { profileId: 'default', providerId: 'openai-codex', credentialId: first.id })))).text());
    expect(await change('providers.account.disable')).toMatchObject({ status: 'ok', value: { provider: { hasAuth: true, accounts: [{ id: first.id, disabled: true }, { id: second.id, disabled: false }] } } });
    expect((await fixture.vault.cloudCredentialAccounts('default', 'openai-codex')).map(account => account.id)).toEqual([second.id]);
    expect(await change('providers.account.enable')).toMatchObject({ status: 'ok', value: { provider: { accounts: [{ id: first.id, disabled: false }, { id: second.id, disabled: false }] } } });
    expect((await fixture.vault.cloudCredentialAccounts('default', 'openai-codex')).map(account => account.id)).toEqual([first.id, second.id]);
    await change('providers.account.disable');
    expect(await change('providers.account.disable')).toMatchObject({ status: 'ok', value: { provider: { accounts: [{ id: first.id, disabled: true }, { id: second.id, disabled: false }] } } });
    expect(await change('providers.account.remove')).toMatchObject({ status: 'ok', value: { provider: { hasAuth: true, accounts: [{ id: second.id, disabled: false }] } } });
  });

  it('answers the picker\'s models over RPC: what each account lists, Mythos built from its account\'s list', async () => {
    const fixture = await account();
    await fixture.vault.putCredential({ id: 'claude', credential: { provider: 'anthropic', email: 'claude@example.com', refresh: 'refresh-claude', access: 'access-claude', expires: Date.now() + 3_600_000 } });
    const model = (id: string, line: string) => ({ type: 'model', id, display_name: id, line, max_input_tokens: 1_000_000, max_tokens: 128_000, capabilities: { image_input: { supported: true }, thinking: { supported: true, types: { adaptive: { supported: true }, disabled: { supported: false } } }, effort: { supported: true, high: { supported: true } } } });
    network.use(
      http.get('https://pi.dev/api/models/providers/:provider', () => HttpResponse.json([])),
      http.get('https://api.anthropic.com/v1/models', () => HttpResponse.json({ data: [model('claude-mythos-5-2', 'mythos'), model('claude-fable-5-1', 'fable')], has_more: false, last_id: null })),
    );
    const response = await SELF.fetch(fixture.request(single('providers.models', { profileId: 'default' })));
    const body = await response.text();
    expect(response.status, body).toBe(200);
    expect(parse(body)).toMatchObject({ status: 'ok', value: { models: [
      { provider: 'anthropic', id: 'claude-fable-5-1', unavailable: null },
      { provider: 'anthropic', id: 'claude-mythos-5-2', name: 'claude-mythos-5-2', contextWindow: 1_000_000, images: true, unavailable: null },
    ] } });
    // This release's pages ask for each connection's own.
    const own = await (await SELF.fetch(fixture.request(single('providers.models', { profileId: 'default', byConnection: true })))).text();
    expect(parse(own)).toMatchObject({ status: 'ok', value: { models: [{ provider: 'claude-subscription', id: 'claude-fable-5-1' }, { provider: 'claude-subscription', id: 'claude-mythos-5-2' }] } });
    // An account that is out makes its models unavailable until it serves again; the picker still lists them.
    const [claude] = await fixture.vault.cloudCredentialAccounts('default', 'anthropic');
    const out = await fixture.vault.cloudCredentialFailure({ profileId: 'default', credentialId: claude!.id, kind: 'rotate', until: Date.now() + 3_600_000, reason: 'usage limit' });
    const later = await SELF.fetch(fixture.request(single('providers.models', { profileId: 'default' })));
    const laterBody = await later.text();
    expect(later.status, laterBody).toBe(200);
    expect(parse(laterBody)).toMatchObject({ status: 'ok', value: { models: expect.arrayContaining([expect.objectContaining({ id: 'claude-mythos-5-2', unavailable: { until: new Date(out.until).toISOString(), reason: 'account out' } })]) } });
  });


  it('manages inference profiles with typed conflicts and refuses account API clients provider/profile writes', async () => {
    const fixture = await account();
    const client = inspectorClient(fixture);
    const created = await client.inference.create({ name: 'Client', sourceProfileId: null });
    if (created.status !== 'ok') throw new Error('Expected a new profile');
    const profile = created.value.profiles.find(candidate => candidate.id !== 'default')!;
    expect(await client.inference.update({ profileId: profile.id, expectedRevision: 0, name: 'Renamed', settings: { modelRoles: { default: 'openai/gpt-4.1' } } })).toMatchObject({ status: 'ok' });
    const stale = await client.inference.update({ profileId: profile.id, expectedRevision: 0, name: 'Lost update', settings: {} });
    expect(stale.status === 'error' && rpcErrors.settingsConflict.is(stale.error)).toBe(true);
    expect(await client.inference.assign({ projectId: 'foreign-project', profileId: profile.id, expectedRevision: 0 })).toMatchObject({ status: 'error' });
    const api = await account(['rpc.read', 'rpc.write'], 'client');
    for (const [path, input] of [
      ['inference.create', { name: 'Unauthorized', sourceProfileId: null }],
      ['inference.update', { profileId: profile.id, expectedRevision: 1, name: 'Unauthorized', settings: {} }],
      ['inference.delete', { profileId: profile.id, expectedRevision: 1 }],
      ['providers.apiKey.set', { profileId: profile.id, providerId: 'openai', key: 'not-stored' }],
      ['providers.logout', { profileId: profile.id, providerId: 'openai' }],
      ['providers.account.disable', { profileId: profile.id, providerId: 'openai', credentialId: '1' }],
      ['providers.account.enable', { profileId: profile.id, providerId: 'openai', credentialId: '1' }],
      ['providers.account.remove', { profileId: profile.id, providerId: 'openai', credentialId: '1' }],
    ] as const) {
      expect((await SELF.fetch(api.request(single(path, input)))).status).toBe(403);
    }
    expect((await fixture.vault.ensureInference()).profiles.map(candidate => candidate.name)).toEqual(['Default', 'Renamed']);
    expect(await fixture.vault.cloudCredentialAccounts(profile.id)).toEqual([]);
  });

  it('keeps profile provider views scoped and rejects missing profile identity before mutation', async () => {
    const fixture = await account();
    const state = await fixture.vault.createInferenceProfile({ name: 'Empty', sourceProfileId: null });
    const profileId = state.profiles.find(profile => profile.id !== 'default')!.id;
    await fixture.vault.putBrowserApiKey('default', 'openai', 'default-private-key');
    const response = await SELF.fetch(fixture.request(single('providers.list', { profileId })));
    const text = await response.text();
    const result = parse(text) as { status: 'ok'; value: { providers: ProviderView[] } };
    expect(result.value.providers.find(provider => provider.id === 'openai')).toMatchObject({ hasAuth: false, authKind: 'none', supportsOAuth: true, supportsApiKey: true, accounts: [] });
    expect(result.value.providers.find(provider => provider.id === 'anthropic')).toMatchObject({ hasAuth: false, authKind: 'none', supportsOAuth: true, supportsApiKey: true, accounts: [] });
    expect(text).not.toContain('default-private-key');
    const missing = await SELF.fetch(fixture.request(single('providers.apiKey.set', { providerId: 'openai', key: 'unscoped-key' })));
    expect(parse(await missing.text())).toMatchObject({ status: 'error' });
    const storedAccount = (await fixture.vault.cloudCredentialAccounts('default'))[0]!;
    expect((await fixture.vault.cloudResolveCredential({ profileId: 'default', credentialId: storedAccount.id })).credential).toEqual({ type: 'api_key', key: 'default-private-key' });
  });

  it('reads committed inference profiles without broker credentials', async () => {
    const fixture = await account();
    const client = inspectorClient(fixture);
    await fixture.vault.putBrowserApiKey('default', 'openai', 'never-in-reads');
    await fixture.vault.createInferenceProfile({ name: 'Read back', sourceProfileId: null });
    const listed = await client.inference.list({});
    expect(listed).toMatchObject({ status: 'ok', value: { profiles: [{ id: 'default' }, { name: 'Read back' }] } });
    expect(JSON.stringify(listed)).not.toContain('never-in-reads');
    expect(JSON.stringify(listed)).not.toContain('broker');
  });

  it('authorizes every batch item before any mutation and rejects tampering and revocation', async () => {
    const fixture = await account(['rpc.read']);
    const before = await env.USER_SETTINGS.getByName(fixture.userId).get('check');
    const denied = await SELF.fetch(fixture.request({ v: 1, batch: [
      { ...single('settings.get'), id: 'read' },
      { ...single('settings.update', { expectedRevision: before.revision, onboardingComplete: true, profile: before.profile, git: before.git, defaults: before.defaults }), id: 'write' },
    ] }));
    expect(denied.status).toBe(403);
    expect((await env.USER_SETTINGS.getByName(fixture.userId).get('check')).onboardingComplete).toBe(false);

    expect((await SELF.fetch(fixture.request(single('settings.get')))).status).toBe(200);
    const original = fixture.request(single('settings.get'));
    const tampered = new Request(original.url, { method: 'POST', headers: original.headers, body: stringify(single('devices.list')) });
    expect((await SELF.fetch(tampered)).status).toBe(401);
    await fixture.vault.revokeDeviceGrant(fixture.deviceId);
    expect((await SELF.fetch(fixture.request(single('settings.get')))).status).toBe(401);
  });

  it('authorizes a procedure-tagged target and refuses one retagged after signing', async () => {
    const fixture = await account(['rpc.read']);
    const urls: string[] = [];
    const client = inspectorClient(fixture, (request) => { urls.push(request.url); return SELF.fetch(request); });
    expect(await client.settings.get({})).toMatchObject({ status: 'ok' });
    expect(urls).toEqual([`https://${fixture.handle}.gitspace.sh/rpc?p=settings.get`]);
    const retagged = inspectorClient(fixture, (request) => SELF.fetch(new Request(request.url.replace('p=settings.get', 'p=devices.list'), request)));
    expect(await retagged.settings.get({})).toMatchObject({ status: 'error', error: { _tag: 'client/http-failure', data: { status: 401 } } });
  });
});

describe('account routing of machine work', () => {
  const machine = (id: string) => ({ id, label: id, kind: 'physical' as const, provider: 'physical' as const, state: 'online' as const, desiredState: 'online' as const,
    rpcEndpoint: `https://${id}.test/rpc`, notes: '', lifecycleRevision: 1, operationId: null, error: null });

  /** Machine A is the first online machine; machines B and C are also enrolled. */
  async function fleet(cloudRuntime = false) {
    const fixture = await account(['rpc.read', 'rpc.write']);
    const held = await inspectorWorkspace(fixture.userId);
    const catalog = env.FLEET_CATALOG.getByName(fixture.userId);
    const machines = ['machine-a', 'machine-b', 'machine-c'];
    for (const id of machines) await catalog.putMachine(machine(id));
    if (cloudRuntime) await held.placement.runtimeSnapshot({ projectId: held.projectId, workspaceId: held.spaceId });
    const reached: Array<{ machine: string; signedTarget: string | null }> = [];
    network.use(...machines.map((id) => http.post(`https://${id}.test/rpc`, ({ request }) => {
      reached.push({ machine: id, signedTarget: request.headers.get('x-gitspace-signed-target') });
      return HttpResponse.json({ machine: id });
    })));
    return { fixture, catalog, held, reached };
  }

  /** HEAD and index hold README.md and src/app.ts; the worktree edits src/app.ts and adds untracked notes.txt. */
  function committedCheckout(spaceId: string) {
    const id = (digit: string) => digit.repeat(40);
    const checkpoint = { checkpointRef: `refs/gitspace/spaces/${spaceId}/checkpoints`, headCommit: id('1'), branch: 'review', indexCommit: id('2'), trackedWorktreeCommit: id('3'), worktreeCommit: id('4'), indexTree: id('5'), worktreeTree: id('6') };
    const file = (name: string, hash: string): ArtifactsTreeEntry => ({ name, hash, mode: '100644', type: 'blob' });
    const committed = [file('README.md', id('a')), { name: 'src', hash: id('8'), mode: '40000', type: 'tree' as const }];
    const trees: Record<string, ArtifactsTreeEntry[]> = {
      [id('7')]: committed, [id('5')]: committed, [id('8')]: [file('app.ts', id('b'))], [id('9')]: [file('app.ts', id('c'))],
      [id('6')]: [file('README.md', id('a')), { name: 'src', hash: id('9'), mode: '40000', type: 'tree' }, file('notes.txt', id('d'))],
    };
    const blobs: Record<string, string> = { [id('a')]: '# Review\n', [id('b')]: "export const source = 'head';\n", [id('c')]: "export const source = 'cloud checkpoint';\n", [id('d')]: 'scratch\n' };
    vi.spyOn(ArtifactsCodeStore.prototype, 'reader').mockImplementation(() => ({
      readTree: async oid => trees[oid] ?? null,
      readBlob: async oid => blobs[oid] === undefined ? null : new Blob([blobs[oid]]),
      readCommit: async hash => hash === checkpoint.headCommit
        ? { hash, treeHash: id('7'), message: 'head', author: { name: 'a', email: 'a@test' }, committer: { name: 'a', email: 'a@test' }, parents: [], authoredAt: 0, committedAt: 0 }
        : null,
      log: async () => [],
      close: async () => {},
    }));
    return { checkpoint, worktreeContent: blobs[id('c')] };
  }

  it('forwards terminal work only to the chosen machine while it is a ready cache of the cloud workspace', async () => {
    const { fixture, held, reached } = await fleet(true);
    const ready = RuntimeAttachmentSchema.parse({
      projectId: held.projectId, workspaceId: held.spaceId, attachmentId: 'cache-c', machineId: 'machine-c', generation: 1, role: 'cache', state: 'ready',
      checkout: { kind: 'shared', branch: 'review' }, capabilities: [], updatedAt: new Date().toISOString(), online: true,
    });
    const stale = { ...ready, attachmentId: 'cache-a', machineId: 'machine-a', online: false };
    await runInDurableObject(held.placement, (_instance, state) => {
      for (const attachment of [ready, stale]) {
        state.storage.sql.exec('INSERT OR REPLACE INTO runtime_attachments(id,record,secret) VALUES(?,?,?)', attachment.attachmentId, JSON.stringify(attachment), 'fixture');
      }
    });
    const created = await SELF.fetch(fixture.request(single('terminals.create', { spaceId: held.spaceId, machineId: 'machine-c' })));
    expect(await created.json()).toEqual({ machine: 'machine-c' });
    // The legacy placement holder and a cache whose heartbeat went stale are both refused before dispatch.
    for (const machineId of ['machine-b', 'machine-a']) {
      const refused = await SELF.fetch(fixture.request(single('terminals.send', { spaceId: held.spaceId, machineId, name: 'shell', data: 'ls\r' })));
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code: 'TERMINAL_MACHINE_NOT_ATTACHED' } });
    }
    const unnamed = await SELF.fetch(fixture.request(single('terminals.list', { spaceId: held.spaceId })));
    expect(await unnamed.json()).toMatchObject({ error: { code: 'TERMINAL_MACHINE_REQUIRED' } });
    expect(reached.map((entry) => entry.machine)).toEqual(['machine-c']);
  });

  it('accepts environment runs in the cloud and dispatches them only to the named ready cache of the workspace', async () => {
    const { fixture, held, reached } = await fleet(true);
    const client = inspectorClient(fixture);
    const notAttached = (machineId: string) => ({ status: 'error', error: { data: { code: 'RunnerUnavailable', context: { spaceId: held.spaceId, machineId } } } });
    // Online machines exist, but none is attached: a typed refusal, never a forward to whichever machine is online.
    expect(await client.environment.runChecks({ spaceId: held.spaceId, machineId: 'machine-a', runId: 'checks-unattached' })).toMatchObject(notAttached('machine-a'));
    const ready = RuntimeAttachmentSchema.parse({
      projectId: held.projectId, workspaceId: held.spaceId, attachmentId: 'cache-c', machineId: 'machine-c', generation: 1, role: 'cache', state: 'ready',
      checkout: { kind: 'shared', branch: 'review' }, capabilities: [], updatedAt: new Date().toISOString(), online: true,
    });
    const stale = { ...ready, attachmentId: 'cache-a', machineId: 'machine-a', online: false };
    const dispatched: RuntimeToolDispatch[] = [];
    await runInDurableObject(held.placement, async (instance, state) => {
      for (const attachment of [ready, stale]) {
        state.storage.sql.exec('INSERT OR REPLACE INTO runtime_attachments(id,record,secret) VALUES(?,?,?)', attachment.attachmentId, JSON.stringify(attachment), 'fixture');
      }
      const runtime = await instance['runtime'];
      if (!runtime) throw new Error('Workspace runtime did not open');
      vi.spyOn(runtime.cloudFiles, 'initializeSnapshot').mockResolvedValue(committedCheckout(held.spaceId).checkpoint);
      // The cache accepts the run it was sent, as the machine's lifecycle tool does.
      vi.spyOn(runtime.attachments, 'execute').mockImplementation(async (dispatch) => {
        dispatched.push(dispatch);
        const request = RuntimeLifecycleDispatchArgumentsSchema.parse(dispatch.args);
        const run: LifecycleRun = {
          id: request.runId, projectId: held.projectId, spaceId: held.spaceId, phase: request.phase, status: 'accepted', profile: 'base', machineId: dispatch.machineId, generation: dispatch.generation,
          executionHashes: [], terminalName: null, results: [], output: '', exitCode: null, startedAt: new Date().toISOString(), finishedAt: null,
          deadlineAt: new Date(Date.now() + 60_000).toISOString(), cancelRequestedAt: null, failure: null, incidents: [],
        };
        return { status: 'completed', requestId: dispatch.requestId, attemptId: dispatch.attemptId, content: [{ type: 'text', text: JSON.stringify(run) }] };
      });
    });
    expect(await client.environment.runChecks({ spaceId: held.spaceId, machineId: 'machine-c', runId: 'checks-c' })).toMatchObject({ status: 'ok', value: { id: 'checks-c', phase: 'checks', machineId: 'machine-c' } });
    expect(await client.environment.runPhase({ spaceId: held.spaceId, machineId: 'machine-c', runId: 'destroy-c', phase: 'cloud/destroy', rerun: null })).toMatchObject({ status: 'ok', value: { id: 'destroy-c', phase: 'cloud/destroy', machineId: 'machine-c' } });
    // Destroying cloud resources needs lifecycle authority, which an API client must be granted explicitly.
    const apiClient = inspectorClient(await account(['rpc.read', 'rpc.write'], 'client'));
    expect(await apiClient.environment.runPhase({ spaceId: held.spaceId, machineId: 'machine-c', runId: 'destroy-client', phase: 'cloud/destroy', rerun: null })).toMatchObject({ status: 'error', error: { data: { status: 403 } } });
    // A cache whose heartbeat went stale and the legacy placement holder are refused before dispatch.
    for (const machineId of ['machine-a', 'machine-b']) {
      expect(await client.environment.runPhase({ spaceId: held.spaceId, machineId, runId: `prepare-${machineId}`, phase: 'machine/prepare', rerun: null })).toMatchObject(notAttached(machineId));
    }
    expect(dispatched.map((dispatch) => ({ machineId: dispatch.machineId, attachmentId: dispatch.attachmentId, tool: dispatch.tool, args: dispatch.args }))).toEqual([
      { machineId: 'machine-c', attachmentId: 'cache-c', tool: 'lifecycle', args: { runId: 'checks-c', phase: 'checks', on: 'machine-c' } },
      { machineId: 'machine-c', attachmentId: 'cache-c', tool: 'lifecycle', args: { runId: 'destroy-c', phase: 'cloud/destroy', rerun: false, on: 'machine-c' } },
    ]);
    expect(reached).toEqual([]);
  });

  it('runs a person\'s sync actions as the sync tool on the named ready cache only', async () => {
    const { fixture, held, reached } = await fleet(true);
    const client = inspectorClient(fixture);
    const ready = RuntimeAttachmentSchema.parse({
      projectId: held.projectId, workspaceId: held.spaceId, attachmentId: 'cache-c', machineId: 'machine-c', generation: 1, state: 'ready',
      checkout: { kind: 'shared', branch: 'review' }, capabilities: [], updatedAt: new Date().toISOString(), online: true,
    });
    const { checkpoint } = committedCheckout(held.spaceId);
    const dispatched: RuntimeToolDispatch[] = [];
    await runInDurableObject(held.placement, async (instance, state) => {
      state.storage.sql.exec('INSERT OR REPLACE INTO runtime_attachments(id,record,secret) VALUES(?,?,?)', ready.attachmentId, JSON.stringify(ready), 'fixture');
      const runtime = await instance['runtime'];
      if (!runtime) throw new Error('Workspace runtime did not open');
      vi.spyOn(runtime.cloudFiles, 'initializeSnapshot').mockResolvedValue(checkpoint);
      vi.spyOn(runtime.cloudFiles, 'snapshot').mockResolvedValue({ ...checkpoint, conflicts: [] });
      // The machine half of `sync`: capture sends its changes; diff lists what it has not sent.
      vi.spyOn(runtime.attachments, 'execute').mockImplementation(async (dispatch) => {
        dispatched.push(dispatch);
        const op = z.object({ op: z.string() }).parse(dispatch.args).op;
        const value = op === 'capture' ? { version: checkpoint.worktreeCommit, conflicts: [] } : { base: checkpoint.worktreeCommit, unsent: [{ status: 'M', path: 'src/app.ts' }], unsentTruncated: false, patch: null };
        return { status: 'completed', requestId: dispatch.requestId, attemptId: dispatch.attemptId, content: [{ type: 'text', text: JSON.stringify(value) }] };
      });
    });
    const identity = RuntimeIdentitySchema.parse({ projectId: held.projectId, workspaceId: held.spaceId });
    expect(await client.runtime.sync({ ...identity, requestId: 'now-c', args: { method: 'now', on: RuntimeMachineIdSchema.parse('machine-c') } })).toEqual({ status: 'ok', value: { method: 'now', version: checkpoint.worktreeCommit, conflicts: [] } });
    expect(await client.runtime.sync({ ...identity, requestId: 'diff-c', args: { method: 'diff', on: RuntimeMachineIdSchema.parse('machine-c') } })).toEqual({ status: 'ok', value: { method: 'diff', unsent: [{ status: 'M', path: 'src/app.ts' }], unsentTruncated: false, notOnMachine: [], notOnMachineTruncated: false } });
    // An online machine that is not a ready cache of this workspace is never used instead.
    expect(await client.runtime.sync({ ...identity, requestId: 'now-a', args: { method: 'now', on: RuntimeMachineIdSchema.parse('machine-a') } })).toMatchObject({ status: 'error' });
    expect(dispatched.map((dispatch) => ({ machineId: dispatch.machineId, tool: dispatch.tool, args: dispatch.args }))).toEqual([
      { machineId: 'machine-c', tool: 'sync_machine', args: { op: 'capture', on: 'machine-c' } },
      { machineId: 'machine-c', tool: 'sync_machine', args: { op: 'diff', on: 'machine-c' } },
    ]);
    expect(reached).toEqual([]);
  });

  it('launches a release only on the named online enrolled machine, never the holder or any online machine', async () => {
    const { fixture, catalog, held, reached } = await fleet();
    await catalog.putMachine({ ...machine('machine-d'), state: 'offline' });
    const launch = (input: Record<string, unknown>) => SELF.fetch(fixture.request(single('deployment.launch', { source: { kind: 'workspace', workspaceId: held.spaceId }, targets: ['worker'], ...input })));
    expect(await (await launch({ machineId: 'machine-c' })).json()).toEqual({ machine: 'machine-c' });
    const refusals: Array<[Record<string, unknown>, number, string]> = [[{}, 400, 'LAUNCH_MACHINE_REQUIRED'], [{ machineId: 'machine-d' }, 503, 'LAUNCH_MACHINE_OFFLINE'], [{ machineId: 'machine-z' }, 409, 'LAUNCH_MACHINE_NOT_ENROLLED']];
    for (const [input, status, code] of refusals) {
      const refused = await launch(input);
      expect(refused.status).toBe(status);
      expect(await refused.json()).toMatchObject({ error: { code } });
    }
    expect(reached.map((entry) => entry.machine)).toEqual(['machine-c']);
  });

  it('refuses a launch while another runs, before any machine builds it', async () => {
    const { fixture, held, reached } = await fleet();
    const controls = await account(['rpc.read', 'rpc.write', 'deployment.control']);
    const running = vi.spyOn(TenantReleasesDO.prototype, 'launchRunning').mockReturnValue(true);
    const launch = single('deployment.launch', { source: { kind: 'workspace', workspaceId: held.spaceId }, machineId: 'machine-c', targets: ['machine'] });
    for (const request of [fixture.request(launch), controls.request(single('deployment.backToDefault', {})), controls.request(single('deployment.launchPublished', { tag: 'v1.0.0' }))]) {
      const refused = await SELF.fetch(request);
      expect([refused.status, await refused.json()]).toMatchObject([409, { error: { code: 'LAUNCH_RUNNING', message: expect.stringContaining('Another launch is running') } }]);
    }
    expect(reached).toEqual([]);
    // A releases object still on the code of a release before that question lets it go.
    running.mockImplementation(() => { throw new TypeError('The RPC receiver does not implement the method "launchRunning".'); });
    expect(await (await SELF.fetch(fixture.request(launch))).json()).toEqual({ machine: 'machine-c' });
  });

  /** The account's environment as a direct install's: no platform bound, so the account runs under the direct host. */
  const directInstall = { ...env, PLATFORM_URL: undefined, PLATFORM_TOKEN: undefined };
  const installManaged = { error: { code: RELEASES_INSTALL_MANAGED, message: INSTALL_UPGRADES_SENTENCE } };

  it('a direct install refuses a Worker or frontend launch before any machine builds it; a machine-only launch goes to its machine', async () => {
    const { fixture, held, reached } = await fleet();
    const launch = (targets: string[]) => worker.fetch(fixture.request(single('deployment.launch', { source: { kind: 'workspace', workspaceId: held.spaceId }, machineId: 'machine-c', targets })), directInstall);
    for (const targets of [['worker'], ['frontend'], ['worker', 'machine', 'frontend']]) {
      const response = await launch(targets);
      expect([targets, response.status, await response.json()]).toMatchObject([targets, 409, installManaged]);
    }
    expect(reached).toEqual([]);
    expect(await (await launch(['machine'])).json()).toEqual({ machine: 'machine-c' });
    expect(reached.map((entry) => entry.machine)).toEqual(['machine-c']);
  });

  it('a direct install refuses Back to default, and a published or held release for more than machines, before anything runs', async () => {
    const fixture = await account(['rpc.read', 'rpc.write', 'deployment.control']);
    const refused: Array<[string, Record<string, unknown>]> = [['deployment.backToDefault', {}], ['deployment.launchPublished', { tag: 'v1.0.0' }], ['deployment.launchRelease', { sha: 'older', targets: ['frontend', 'machine'] }]];
    for (const [path, input] of refused) {
      const response = await worker.fetch(fixture.request(single(path, input)), directInstall);
      expect([path, response.status, await response.json()]).toMatchObject([path, 409, installManaged]);
    }
    expect((await env.TENANT_RELEASES.getByName(fixture.userId).status(fixture.userId, { sha: null, version: null, startupTimeMs: null })).launch).toBeNull();
  });

  it('copies a project in only through the machine the person chose, and says so when it is offline', async () => {
    const { fixture, catalog, held, reached } = await fleet();
    await catalog.putMachine({ ...machine('machine-d'), label: 'attic-box', state: 'offline' });
    const copy = (machineId: string) => SELF.fetch(fixture.request(single('project.seed', { projectId: held.projectId, machineId })));
    expect(await (await copy('machine-b')).json()).toEqual({ machine: 'machine-b' });
    const offline = await copy('machine-d');
    expect(offline.status).toBe(503);
    expect(await offline.json()).toMatchObject({ error: { code: 'LAUNCH_MACHINE_OFFLINE', message: 'Machine attic-box is not online; start it or choose another machine' } });
    expect(reached.map((entry) => entry.machine)).toEqual(['machine-b']);
  });

  it('records what a person asks a team machine to do before the machine hears of it, until it is done; an own computer needs no record', async () => {
    const { fixture, catalog, held } = await fleet();
    // A stub per read: the machine's handler runs in the request that reached it.
    const tasks = async (id: string) => (await env.FLEET_CATALOG.getByName(fixture.userId).machineAdmission(id))?.tasks;
    const seen: unknown[] = [];
    let reply: Record<string, unknown> = {};
    // As a machine answers: the RPC's own wire format, which the cloud reads and passes on.
    network.use(...['machine-b', 'machine-c'].map((id) => http.post(`https://${id}.test/rpc`, async () => {
      seen.push(await tasks(id));
      return new HttpResponse(stringify(reply), { headers: { 'content-type': 'application/result-rpc+devalue; sv=1' } });
    })));
    const answers = (value: unknown) => { reply = { v: 1, contractVersion: 'fixture', status: 'ok', value }; };
    const ask = async (path: string, input: Record<string, unknown>, machineId = 'machine-b') => { await (await SELF.fetch(fixture.request(single(path, { machineId, ...input })))).text(); return seen.pop(); };
    const { projectId, spaceId } = held;
    const launch = { source: { kind: 'workspace', workspaceId: spaceId }, targets: ['worker'] };

    answers({ launchId: 'launch-1' });
    expect(await ask('deployment.launch', launch)).toMatchObject([{ kind: 'launch', projectId: null }]);
    await vi.waitFor(async () => expect(await tasks('machine-b')).toEqual([{ kind: 'launch', projectId: null, ref: 'launch-1' }]));
    // The same answer confirms the launch's row in the audit log.
    await vi.waitFor(async () => expect(await runInDurableObject(env.AUDIT_LOG.getByName(fixture.userId), (_instance, state) => state.storage.sql.exec("SELECT outcome FROM audit WHERE action='deployment.launch'").toArray())).toEqual([{ outcome: 'done' }]));
    await catalog.endMachineTask('machine-b', { kind: 'launch', projectId: null, ref: 'launch-1' });

    const copy = { kind: 'copy', projectId, ref: 'copy-1' };
    answers({ operationId: 'copy-1', projectId, state: 'running' });
    expect(await ask('project.seed', { projectId })).toMatchObject([{ kind: 'copy', projectId }]);
    await vi.waitFor(async () => expect(await tasks('machine-b')).toEqual([copy]));
    // Read while it runs, it stands; read when it is over, it ends.
    expect(await ask('project.seedOperation', { projectId, operationId: 'copy-1' })).toEqual([copy]);
    answers({ operationId: 'copy-1', projectId, state: 'succeeded' });
    expect(await ask('project.seedOperation', { projectId, operationId: 'copy-1' })).toEqual([copy]);
    await vi.waitFor(async () => expect(await tasks('machine-b')).toEqual([]));

    // Reading an origin is over with its answer, and a request the machine refused never starts.
    answers({ branches: [] });
    expect(await ask('project.remote.branches', { projectId })).toMatchObject([{ kind: 'origin', projectId }]);
    await vi.waitFor(async () => expect(await tasks('machine-b')).toEqual([]));
    reply = { v: 1, contractVersion: 'fixture', status: 'error', error: { code: 'LAUNCH_BUSY', message: 'Another launch is running' } };
    expect(await ask('deployment.launch', launch)).toHaveLength(1);
    await vi.waitFor(async () => expect(await tasks('machine-b')).toEqual([]));

    await catalog.setMachineOwner('machine-c', fixture.userId);
    answers({ launchId: 'launch-2' });
    expect(await ask('deployment.launch', launch, 'machine-c')).toEqual([]);
    expect(await tasks('machine-c')).toEqual([]);
  });

  it('asks a person to wait while the fleet catalog cannot record what they ask a team machine, which never hears of it', async () => {
    const { fixture, held, reached } = await fleet();
    // The server tries again for about 20 seconds: from the first try on, only its waits are left, which last nothing here.
    const wait = globalThis.setTimeout;
    const begin = vi.spyOn(FleetCatalogDO.prototype, 'beginMachineTask').mockImplementation(() => {
      vi.stubGlobal('setTimeout', (run: () => void) => wait(run, 0));
      throw new TypeError('The RPC receiver does not implement the method "beginMachineTask".');
    });
    try {
      const response = await SELF.fetch(fixture.request(single('deployment.launch', { machineId: 'machine-b', source: { kind: 'workspace', workspaceId: held.spaceId }, targets: ['worker'] })));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: 'RELEASE_UPDATING', message: 'GitSpace is finishing an update. Try again in a minute.' } });
    } finally { vi.unstubAllGlobals(); }
    expect(begin.mock.calls.length).toBeGreaterThan(1);
    expect(reached).toEqual([]);
  });

  it('rejects mixed cloud and explicit machine work before either authority acts', async () => {
    const { fixture, held, reached } = await fleet();
    const response = await SELF.fetch(fixture.request({ v: 1, batch: [
      { ...single('settings.get', {}), id: 'cloud' },
      { ...single('deployment.launch', { source: { kind: 'workspace', workspaceId: held.spaceId }, machineId: 'machine-c', targets: ['worker'] }), id: 'machine' },
    ] }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'RPC_MIXED_AUTHORITY_BATCH' } });
    expect(reached).toEqual([]);
  });

  it('rejects removed and unknown public procedures instead of selecting an online machine', async () => {
    const { fixture, held, reached } = await fleet();
    for (const path of ['project.open', 'space.close', 'space.reopen', 'session.control', 'placements', 'events', 'browserRelay.status', 'runtime.unknown', 'inspector.unknown', 'terminals.unknown']) {
      const response = await SELF.fetch(fixture.request(single(path, { projectId: held.projectId, spaceId: held.spaceId, machineId: 'machine-b' })));
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: 'RPC_PROCEDURE_UNKNOWN' } });
    }
    expect(reached).toEqual([]);
  });

  it('checks an origin with many branches through its bridge machine, sending only the branches the cloud records', async () => {
    const { fixture } = await fleet();
    const origin = 'https://github.com/acme/vault.git';
    const held = await inspectorWorkspace(fixture.userId, origin);
    network.use(http.get(`${origin}/info/refs`, () => new HttpResponse('Repository not found', { status: 401 })));
    vi.spyOn(ArtifactsCodeStore.prototype, 'awaitsMachineSeed').mockResolvedValue(false);
    // GitSpace's copy holds no base branch yet.
    vi.spyOn(ArtifactsCodeStore.prototype, 'projectImported').mockResolvedValue(false);
    vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockResolvedValue(null);
    const base = RuntimeIdentitySchema.parse({ projectId: held.projectId, workspaceId: held.projectId });
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${held.projectId}`), async (_instance: SpaceAuthorityDO, state) => {
      await state.storage.put('runtime.identity', base);
      const attachments = new AttachmentStore(state.storage, { seal: async () => 'sealed', open: async () => 'secret', dispatch: async () => { throw new Error('No dispatch in origin checks'); } });
      await attachments.attach(RuntimeAttachInputSchema.parse({ ...base, machineId: 'machine-a', generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), true);
    });
    // The origin holds the project's two branches among twenty thousand others.
    const commit = (n: number) => n.toString(16).padStart(40, '0');
    const everyBranch = [{ branch: 'main', commit: commit(1) }, { branch: 'review', commit: commit(2) }, ...Array.from({ length: 20_000 }, (_, n) => ({ branch: `topic/${String(n).padStart(5, '0')}`, commit: commit(n + 3) }))];
    // Machine A answers as a machine does: the named branches the origin holds.
    const server = serverRpc.context<GitSpaceRpcContext>();
    const machineA = createFetchHandler({
      router: server.router({ project: { remote: { branches: server.implement(projectOriginBranchesContract).handler(async ({ input }) => ok(everyBranch.filter(({ branch }) => input.branches.includes(branch)))) } } }),
      contractVersion: contractDigest(gitspaceContract), endpoint: '/rpc', createContext: () => ({}),
    });
    network.use(http.post('https://machine-a.test/rpc', async ({ request }) => machineA(new Request(request.url, { method: 'POST', headers: request.headers, body: await request.arrayBuffer() }))));
    const sent: Array<{ procedures: string | null; bytes: number }> = [];
    const client = inspectorClient(fixture, async (request) => {
      sent.push({ procedures: new URL(request.url).searchParams.get('p'), bytes: (await request.clone().arrayBuffer()).byteLength });
      return SELF.fetch(request);
    });

    // Every branch of the origin is more than the account accepts in one request.
    const whole = await SELF.fetch(fixture.request(single('project.remote.refresh', { projectId: held.projectId, branches: everyBranch })));
    expect(whole.status).toBe(413);
    expect(await whole.json()).toMatchObject({ error: { code: 'RPC_REQUEST_TOO_LARGE' } });

    // Check origin as the project page runs it: the cloud names the branches, the bridge reads them, the cloud records them.
    const access = await client.github.projectAccess({ projectId: held.projectId });
    if (access.status === 'error') throw access.error;
    if (access.value.state === 'ready' || access.value.state === 'awaits-copy') throw new Error(`Expected a bridged origin, got ${access.value.state}`);
    expect(access.value).toMatchObject({ bridge: { machineId: 'machine-a', online: true }, branches: ['main', 'review'] });
    const read = await client.project.remote.branches({ projectId: held.projectId, machineId: 'machine-a', branches: access.value.branches });
    if (read.status === 'error') throw read.error;
    expect(await client.project.remote.refresh({ projectId: held.projectId, branches: read.value })).toMatchObject({ status: 'ok' });
    expect((await held.authority.getProject())?.remote).toMatchObject({ head: commit(1) });
    expect((await held.authority.getProject())?.remote?.held).toBeUndefined();
    expect((await held.authority.getWorkspace(held.spaceId))?.remote).toMatchObject({ head: commit(2) });
    expect(sent.map(({ procedures }) => procedures)).toEqual(['github.projectAccess', 'project.remote.branches', 'project.remote.refresh']);
    expect(Math.max(...sent.map(({ bytes }) => bytes))).toBeLessThan(4_096);
  });

  it('lists the one repository of a project with an SSH origin, which its bridge machine checks', async () => {
    const { fixture } = await fleet();
    const origin = 'git@git.example.org:acme/vault.git';
    const held = await inspectorWorkspace(fixture.userId, origin);
    vi.spyOn(ArtifactsCodeStore.prototype, 'awaitsMachineSeed').mockResolvedValue(false);
    vi.spyOn(ArtifactsCodeStore.prototype, 'projectImported').mockResolvedValue(false);
    vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockResolvedValue(null);
    const client = inspectorClient(fixture);
    const listed = await client.github.repositoryAccess({ projectId: held.projectId });
    if (listed.status === 'error') throw listed.error;
    expect(listed.value).toEqual([{ id: 'origin', url: origin, access: { state: 'needs-machine', origin, bridge: null, branches: ['main', 'review'], awaitsCopy: false } }]);

    const base = RuntimeIdentitySchema.parse({ projectId: held.projectId, workspaceId: held.projectId });
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${held.projectId}`), async (_instance: SpaceAuthorityDO, state) => {
      await state.storage.put('runtime.identity', base);
      const attachments = new AttachmentStore(state.storage, { seal: async () => 'sealed', open: async () => 'secret', dispatch: async () => { throw new Error('No dispatch in origin checks'); } });
      await attachments.attach(RuntimeAttachInputSchema.parse({ ...base, machineId: 'machine-a', generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), true);
    });
    const bridged = await client.github.repositoryAccess({ projectId: held.projectId });
    if (bridged.status === 'error') throw bridged.error;
    expect(bridged.value).toMatchObject([{ id: 'origin', url: origin, access: { state: 'needs-machine', bridge: { machineId: 'machine-a', online: true }, branches: ['main', 'review'] } }]);
    const access = await client.github.projectAccess({ projectId: held.projectId });
    if (access.status === 'error') throw access.error;
    expect(access.value).toEqual(bridged.value[0]?.access);

    // The cloud never reads the SSH origin; Check origin goes through the bridge, which reads the named branches.
    expect(await client.project.remote.refresh({ projectId: held.projectId })).toMatchObject({ status: 'error' });
    const head = 'a'.repeat(40);
    const server = serverRpc.context<GitSpaceRpcContext>();
    const machineA = createFetchHandler({
      router: server.router({ project: { remote: { branches: server.implement(projectOriginBranchesContract).handler(async ({ input }) => ok(input.branches.filter((branch) => branch === 'main').map((branch) => ({ branch, commit: head })))) } } }),
      contractVersion: contractDigest(gitspaceContract), endpoint: '/rpc', createContext: () => ({}),
    });
    network.use(http.post('https://machine-a.test/rpc', async ({ request }) => machineA(new Request(request.url, { method: 'POST', headers: request.headers, body: await request.arrayBuffer() }))));
    const read = await client.project.remote.branches({ projectId: held.projectId, machineId: 'machine-a', branches: ['main', 'review'] });
    if (read.status === 'error') throw read.error;
    expect(await client.project.remote.refresh({ projectId: held.projectId, branches: read.value })).toMatchObject({ status: 'ok' });
    expect((await held.authority.getProject())?.remote).toMatchObject({ head });
  });
});

describe('cloud projects and workspace relations with no machines', () => {
  it('creates an empty project in the cloud and reads its workspaces without any machine', async () => {
    const fixture = await account(['rpc.read', 'rpc.write']);
    const client = inspectorClient(fixture);
    const created = await client.project.create({ name: 'Pantry tracker', baseBranch: null, repositoryUrl: null });
    if (created.status === 'error') throw created.error;
    expect(created.value).toMatchObject({
      project: { name: 'Pantry tracker', lifecycle: 'active', repositoryReference: null, baseBranch: 'main' },
      operation: { kind: 'project.create', state: 'succeeded' },
    });
    const projectId = created.value.project.id;
    expect(projectId).toMatch(/^pantry-tracker-[0-9a-f]{8}$/u);
    expect((await env.USER_PROJECTS.getByName(fixture.userId).list()).map((project) => project.id)).toContain(projectId);
    expect(await client.space.view({ projectId, workspaceId: null })).toMatchObject({ status: 'ok', value: {
      project: { id: projectId, baseBranch: 'main', connected: true },
      baseSpace: { id: projectId, kind: 'base', branch: 'main', closedAt: null, status: { primaryColor: 'dim' } },
      workspaces: [],
    } });
  });

  it('saves relations in the cloud: stacking adds no waits-on, labels never weigh phases, and the phase rule refuses with its reason', async () => {
    const fixture = await account(['rpc.read', 'rpc.write']);
    const { projectId, spaceId: parentId, authority } = await inspectorWorkspace(fixture.userId);
    const [childId, docsId] = [`space-${crypto.randomUUID()}`, `space-${crypto.randomUUID()}`];
    for (const [id, name, phase] of [[childId, 'Child', 'plan'], [docsId, 'Docs', 'ship']] as const) {
      await authority.putWorkspace({ id, projectId, kind: 'worktree', name, branch: name.toLowerCase(), phase, sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
      await env.USER_PROJECTS.getByName(fixture.userId).putWorkspaceLocation(id, projectId);
    }
    const client = inspectorClient(fixture);
    const view = async () => {
      const read = await client.space.view({ projectId, workspaceId: null });
      if (read.status === 'error') throw read.error;
      return new Map(read.value.workspaces.map((workspace) => [workspace.id, workspace]));
    };
    const stacked = { dependsOn: [], relatedTo: [], stackedOn: parentId };
    expect(await client.workspace.setRelations({ workspaceId: childId, ...stacked })).toMatchObject({ status: 'ok', value: {
      id: childId, phase: 'plan', relations: stacked, stack: { waitsOn: [], blocks: [], findings: [] },
    } });
    expect((await view()).get(parentId)?.stack).toMatchObject({ waitsOn: [], blocks: [], findings: [] });

    // Waits-on is a planning label: Docs, in Ship, may wait on Child, in Plan.
    expect(await client.workspace.setRelations({ workspaceId: docsId, dependsOn: [childId], relatedTo: [], stackedOn: null })).toMatchObject({ status: 'ok', value: { stack: { waitsOn: [childId], blocks: [] } } });
    expect((await view()).get(childId)?.stack).toMatchObject({ waitsOn: [], blocks: [docsId] });

    // Stacking keeps the phase rule and never closes a loop; a waits-on cycle is refused too.
    expect(await client.workspace.setRelations({ workspaceId: docsId, dependsOn: [childId], relatedTo: [], stackedOn: childId })).toMatchObject({ status: 'error', error: { data: {
      code: 'WORKSPACE_PHASE_RULE', message: "Docs can't stack on Child: Docs is in Ship and Child only in Plan. Move Child forward first, or move Docs back.",
    } } });
    expect(await client.workspace.setRelations({ workspaceId: parentId, dependsOn: [], relatedTo: [], stackedOn: childId })).toMatchObject({ status: 'error', error: { data: { code: 'WORKSPACE_STACK_CYCLE', message: "Review can't stack on Child: Child is stacked on Review" } } });
    expect(await client.workspace.setRelations({ workspaceId: childId, dependsOn: [docsId], relatedTo: [], stackedOn: parentId })).toMatchObject({ status: 'error', error: { data: { code: 'WORKSPACE_DEPENDENCY_CYCLE' } } });
    expect(await client.workspace.setRelations({ workspaceId: childId, dependsOn: ['missing'], relatedTo: [], stackedOn: null })).toMatchObject({ status: 'error', error: { data: { code: 'WORKSPACE_NOT_FOUND' } } });

    // A write over relations that changed since it was read (an Undo after another change) is refused.
    expect(await client.workspace.setRelations({ workspaceId: childId, dependsOn: [], relatedTo: [], stackedOn: null, expected: { dependsOn: [], relatedTo: [], stackedOn: null } })).toMatchObject({ status: 'error', error: { data: { code: 'WORKSPACE_REVISION_INVALID', message: "Child's relations changed since; nothing was changed" } } });
    expect(await client.workspace.setRelations({ workspaceId: childId, dependsOn: [], relatedTo: [], stackedOn: null, expected: stacked })).toMatchObject({ status: 'ok', value: { relations: { stackedOn: null } } });

    // A stack that breaks the rule (only possible from before it) stays, reported and never forced; a row stored when
    // stacking also added a waits-on reads back without it.
    await runInDurableObject(authority, (_instance, state) => {
      state.storage.sql.exec('UPDATE workspace_relations SET relations_json=? WHERE workspace_id=?', JSON.stringify({ dependsOn: [parentId], relatedTo: [], stackedOn: parentId }), childId);
    });
    await authority.commitWorkspacePhase(childId, 'ship');
    const legacy = (await view()).get(childId);
    expect(legacy?.relations).toEqual(stacked);
    expect(legacy?.stack.findings).toEqual([{ code: 'ahead-of-parent', message: 'Ahead of its parent: in Ship while Review, which it is stacked on, is in Review', workspaceId: parentId }]);
    expect(await client.workspace.setRelations({ workspaceId: childId, dependsOn: [], relatedTo: [docsId], stackedOn: parentId })).toMatchObject({ status: 'ok', value: { relations: { relatedTo: [docsId], stackedOn: parentId } } });
    expect(await client.space.view({ projectId, workspaceId: 'missing' })).toMatchObject({ status: 'error', error: { data: { workspaceId: 'missing' } } });
  });

  it('renames a workspace without changing its id or branch, and refuses an empty name or the base workspace', async () => {
    const fixture = await account(['rpc.read', 'rpc.write']);
    const { projectId, authority } = await inspectorWorkspace(fixture.userId);
    const workspaceId = `space-${crypto.randomUUID()}`;
    await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Child', branch: 'child', phase: 'plan', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(fixture.userId).putWorkspaceLocation(workspaceId, projectId);
    const client = inspectorClient(fixture);
    expect(await client.workspace.rename({ workspaceId, name: '  Pantry import  ' })).toMatchObject({ status: 'ok', value: { id: workspaceId, name: 'Pantry import', branch: 'child' } });
    expect(await authority.getWorkspace(workspaceId)).toMatchObject({ name: 'Pantry import', branch: 'child', revision: 2 });
    expect(await client.workspace.rename({ workspaceId, name: '   ' })).toMatchObject({ status: 'error' });
    expect(await client.workspace.rename({ workspaceId: projectId, name: 'Renamed base' })).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('named after its project') } } });
    expect(await authority.getWorkspace(workspaceId)).toMatchObject({ name: 'Pantry import', revision: 2 });
  });

  it('imports a public repository at its advertised default branch and asks for the branch it cannot read', async () => {
    const fixture = await account(['rpc.read', 'rpc.write']);
    const client = inspectorClient(fixture);
    network.use(
      http.get('https://github.com/example/public.git/info/refs', () => new HttpResponse(`001e# service=git-upload-pack\n0000${'a'.repeat(40)} HEAD\0multi_ack symref=HEAD:refs/heads/trunk agent=git/github\n0000`)),
      http.get('https://github.com/example/private.git/info/refs', () => new HttpResponse(null, { status: 401 })),
    );
    expect(await client.project.create({ name: 'Public', baseBranch: null, repositoryUrl: 'example/public' })).toMatchObject({ status: 'ok', value: {
      project: { repositoryReference: 'https://github.com/example/public.git', baseBranch: 'trunk', lifecycle: 'active' },
      operation: { kind: 'project.import', state: 'succeeded' },
    } });
    expect(await client.project.create({ name: 'Private', baseBranch: null, repositoryUrl: 'git@github.com:example/private.git' }))
      .toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('Enter its base branch') } } });
    expect(await client.project.create({ name: 'Private', baseBranch: 'release', repositoryUrl: 'git@github.com:example/private.git' })).toMatchObject({ status: 'ok', value: {
      project: { repositoryReference: 'git@github.com:example/private.git', baseBranch: 'release', lifecycle: 'active' },
    } });
  });

  it('checks a repository address before any project holds it: its default branch and how GitSpace reaches it', async () => {
    const fixture = await account(['rpc.read', 'rpc.write']);
    const client = inspectorClient(fixture);
    network.use(
      http.get('https://github.com/example/public.git/info/refs', () => new HttpResponse(`001e# service=git-upload-pack\n0000${'a'.repeat(40)} HEAD\0multi_ack symref=HEAD:refs/heads/trunk agent=git/github\n0000`)),
      http.get('https://github.com/example/private.git/info/refs', () => new HttpResponse(null, { status: 401 })),
    );
    expect(await client.github.remoteAccess({ url: 'example/public' })).toEqual({ status: 'ok', value: { url: 'https://github.com/example/public.git', defaultBranch: 'trunk', access: { state: 'ready' } } });
    expect(await client.github.remoteAccess({ url: 'git@github.com:example/private.git' })).toEqual({ status: 'ok', value: {
      url: 'git@github.com:example/private.git', defaultBranch: null,
      access: { state: 'needs-app', repository: 'example/private', organization: 'example', appName: null, bridge: null, branches: [], awaitsCopy: false },
    } });
    const ssh = 'git@git.example.org:acme/vault.git';
    expect(await client.github.remoteAccess({ url: ssh })).toEqual({ status: 'ok', value: {
      url: ssh, defaultBranch: null, access: { state: 'needs-machine', origin: ssh, bridge: null, branches: [], awaitsCopy: false },
    } });
    // Checking creates nothing.
    expect(await env.USER_PROJECTS.getByName(fixture.userId).list('active')).toEqual([]);
  });

  it('reports what the account runs without any machine, and that it upgrades by launching', async () => {
    const fixture = await account(['rpc.read', 'rpc.write']);
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({ control: { status: 'active' }, deployment: { active: null } })));
    expect(await inspectorClient(fixture).deployment.status({})).toMatchObject({ status: 'ok', value: {
      desired: { worker: null, machine: null, frontend: null }, current: { machines: {} }, releases: [], launch: null, upgrades: 'account',
    } });
  });

  it('reports a release with its portable machine release to the browser', async () => {
    const fixture = await account(['rpc.read', 'rpc.write']);
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({ control: { status: 'active' }, deployment: { active: null } })));
    const portable: ReleaseArtifact = { key: 'releases/portable-view/portable.manifest.json', hash: `sha256:${'e'.repeat(64)}`, size: 6_392 };
    await env.TENANT_RELEASES.getByName(fixture.userId).stage({
      sha: 'portable-view', label: 'portable view', source: null, worker: null,
      artifacts: { worker: null, machine: { key: 'releases/portable-view/machine.manifest.json', hash: `sha256:${'f'.repeat(64)}`, size: 1 }, frontend: null, portable },
    }, 'builder');
    expect(await inspectorClient(fixture).deployment.status({})).toMatchObject({ status: 'ok', value: { releases: [{ sha: 'portable-view', artifacts: { portable } }] } });
  });

  it('reports each Worker release\'s startup and its warning to the deployment status view', async () => {
    const fixture = await account(['rpc.read', 'rpc.write']);
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({ control: { status: 'active' }, deployment: { active: 'startup-view', startupTimeMs: 720 } })));
    await env.TENANT_RELEASES.getByName(fixture.userId).stage({
      sha: 'startup-view', label: 'startup view', source: null, worker: null,
      artifacts: { worker: null, machine: { key: 'releases/startup-view/machine.manifest.json', hash: `sha256:${'f'.repeat(64)}`, size: 1 }, frontend: null },
    }, 'builder');
    expect(await inspectorClient(fixture).deployment.status({})).toMatchObject({ status: 'ok', value: {
      releases: [{ sha: 'startup-view', startupTimeMs: 720, startupWarning: expect.stringContaining('720 ms') }],
    } });
  });

  it('shows each machine\'s reason it failed a release and when the release last went to machines', async () => {
    const fixture = await account(['rpc.read', 'rpc.write']);
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({ control: { status: 'active' }, deployment: { active: null } })));
    const releases = env.TENANT_RELEASES.getByName(fixture.userId);
    await releases.stage({
      sha: 'failed-view', label: 'failed view', source: null, worker: null,
      artifacts: { worker: null, machine: { key: 'releases/failed-view/machine.manifest.json', hash: `sha256:${'f'.repeat(64)}`, size: 1 }, frontend: null },
    }, 'builder');
    await releases.launch({ sha: 'failed-view', targets: ['machine'] });
    await releases.machineApplied('sandbox-meadowlark', { sha: 'failed-view', target: 'machine', generation: 'generation-a', status: 'failed', error: 'Complete successor host failed readiness' });
    expect(await inspectorClient(fixture).deployment.status({})).toMatchObject({ status: 'ok', value: {
      releases: [{ sha: 'failed-view', status: { machines: { 'sandbox-meadowlark': 'failed' } }, machineErrors: { 'sandbox-meadowlark': 'Complete successor host failed readiness' }, machineLaunchedAt: expect.any(String) }],
    } });
  });
});

async function inspectorWorkspace(userId: string, repositoryReference: string | null = null, repositories?: ProjectRepository[]) {
  const projectId = `project-${crypto.randomUUID()}`;
  const spaceId = `space-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${userId}:${projectId}`);
  const project = await authority.bootstrap({ id: projectId, name: `Saved inspection ${projectId}`, repositoryReference, baseBranch: 'main', repositories, createdBy: 'human' });
  await env.USER_PROJECTS.getByName(userId).put(await authority.setProjectLifecycle(project.revision, 'active'));
  for (const [id, kind] of [[projectId, 'base'], [spaceId, 'worktree']] as const) {
    await authority.putWorkspace({ id, projectId, kind, name: kind === 'base' ? 'Project' : 'Review', branch: kind === 'base' ? 'main' : 'review', phase: kind === 'base' ? null : 'review', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(userId).putWorkspaceLocation(id, projectId);
  }
  await authority.putArtifactScope({ id: `artifacts-${spaceId}`, workspaceId: spaceId, expectedGeneration: 0, generation: 0, manifestHash: null, committedAt: new Date().toISOString() });
  const placement = env.SPACE_AUTHORITY.getByName(`${userId}:${spaceId}`);
  return { projectId, spaceId, authority, placement };
}

interface InspectorAccount {
  userId: string;
  handle: string;
  deviceId: string;
  signingPrivateKey: Uint8Array;
}

function inspectorClient(fixture: InspectorAccount, fetchResponse: (request: Request) => Promise<Response> = (request) => SELF.fetch(request)) {
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    return fetchResponse(new Request(input, init));
  }) as typeof fetch;
  return createBrowserClient({ contract: gitspaceContract, transport: createRoutedTransport({
    homeUrl: `https://${fixture.handle}.gitspace.sh/rpc`,
    fetch: createSignedRpcFetch({ deviceId: fixture.deviceId, userId: fixture.userId, signingPrivateKey: fixture.signingPrivateKey, fetch: fetcher }),
  }) });
}

/** A tab's account directory socket, collecting the live notices it receives. */
async function liveSocket(fixture: InspectorAccount) {
  const path = '/v1/directory/events';
  const auth = signRpcRequest({ deviceId: fixture.deviceId, signingPrivateKey: fixture.signingPrivateKey, method: 'GET', path, body: new Uint8Array() });
  const response = await SELF.fetch(new Request(`${env.ACCOUNT_URL}${path}`, { headers: { origin: env.ACCOUNT_URL, upgrade: 'websocket', 'sec-websocket-protocol': `${DEVICE_SOCKET_PROTOCOL}${auth}` } }));
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const notices: LiveNotice[] = [];
  let arrived = () => {};
  socket.addEventListener('message', (event) => {
    const parsed = liveNoticeMessageSchema.safeParse(JSON.parse(String(event.data)));
    if (!parsed.success) return;
    const { type: _type, ...notice } = parsed.data;
    notices.push(notice);
    arrived();
  });
  socket.accept();
  const index = env.USER_PROJECTS.getByName(fixture.userId);
  const watched = () => runInDurableObject(index, (_instance, state) => state.getWebSockets().map(server => z.object({ live: z.array(z.number()).default([]) }).parse(server.deserializeAttachment()).live.length));
  return {
    socket,
    /** Resolves once the live object recorded the keys. */
    async subscribe(...keys: LiveKey[]) {
      const before = (await watched()).reduce((total, count) => total + count, 0);
      socket.send(JSON.stringify({ type: 'subscribe', keys }));
      await vi.waitFor(async () => expect((await watched()).reduce((total, count) => total + count, 0)).toBe(before + keys.length));
    },
    async next(): Promise<LiveNotice> {
      while (notices.length === 0) await new Promise<void>((resolve) => { arrived = resolve; });
      return notices.shift()!;
    },
  };
}

async function collectInspectorTranscript(client: BrowserClientOf<typeof gitspaceContract>, projectId: string, workspaceId: string) {
  async function* chunks(): AsyncGenerator<TranscriptChunk> {
    for await (const result of client.inspector.transcript({ projectId, workspaceId })) {
      if (result.status === 'error') throw result.error;
      yield result.value;
    }
  }
  const events: TranscriptEvent[] = [];
  for await (const event of decodeTranscriptChunks(chunks())) events.push(event);
  return events;
}

describe('machine-independent Inspector', () => {
  it.each(['active', 'archived'] as const)('keeps an unplaced %s native workspace authoritative without contacting a provider', async lifecycle => {
    const fixture = await account();
    const space = await inspectorWorkspace(fixture.userId);
    const providerCalls: string[] = [];
    network.use(http.all(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/provider/compute/*`, ({ request }) => {
      providerCalls.push(request.url);
      return new HttpResponse(null, { status: 503 });
    }));
    const cloudEnv = env;
    const availability = await worker.fetch(fixture.request(single('inspector.availability', { projectId: space.projectId, workspaceId: space.spaceId })), cloudEnv);
    expect(parse(await availability.text())).toMatchObject({ status: 'ok', value: { runtimeAvailable: false } });
    const opened = await worker.fetch(fixture.request(single('inspector.view', { projectId: space.projectId, workspaceId: space.spaceId })), cloudEnv);
    expect(parse(await opened.text())).toMatchObject({ status: 'ok', value: { identity: { projectId: space.projectId, spaceId: space.spaceId }, placement: null } });
    expect(await collectInspectorTranscript(inspectorClient(fixture, (request) => worker.fetch(request, cloudEnv)), space.projectId, space.spaceId)).toEqual([]);
    const saved = await worker.fetch(fixture.request(single('inspector.goal.put', { expectedGeneration: 0, input: {
      projectId: space.projectId, spaceId: space.spaceId, expectedRevision: 0,
      goal: { id: 'offline-goal', title: 'Review without compute', summary: 'Canonical goal', phase: 'review', requirements: [], updatedBy: 'human' },
    } })), cloudEnv);
    expect(parse(await saved.text())).toMatchObject({ status: 'ok', value: { id: 'offline-goal', revision: 1 } });
    const overview = await worker.fetch(fixture.request(single('inspector.overview', { spaceId: space.spaceId, expectedGeneration: 0 })), cloudEnv);
    expect(parse(await overview.text())).toMatchObject({ status: 'ok', value: { goal: { title: 'Review without compute' } } });
    // Reading the Inspector never starts the workspace's runtime.
    expect(await space.placement.hasCloudRuntime()).toBe(false);
    const workspace = (await space.authority.listWorkspaces()).find(candidate => candidate.id === space.spaceId)!;
    await space.authority.putWorkspace({ ...workspace, lifecycle, expectedRevision: workspace.revision });
    expect(await space.authority.listCanonicalSessions()).toEqual([]);
    const transcript = await collectInspectorTranscript(inspectorClient(fixture, (request) => worker.fetch(request, cloudEnv)), space.projectId, space.spaceId);
    expect(transcript).toEqual([]);
    expect(await space.placement.get()).toBeNull();
    expect(await env.FLEET_CATALOG.getByName(fixture.userId).listMachines()).toEqual([]);
    expect(providerCalls).toEqual([]);
  });

  it('reads each repository in the workspace state at its mount: tree, status, diff and file, and a guide at each repository\'s pinned commits', async () => {
    const fixture = await account();
    const { projectId, authority } = await inspectorWorkspace(fixture.userId, null, [{ id: 'origin', url: null, path: 'app', baseBranch: 'main' }, { id: 'lib', url: null, path: 'lib', baseBranch: 'main' }]);
    const repositories = [{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'vendor/lib' }];
    const spaceId = `space-${crypto.randomUUID()}`;
    await authority.putWorkspace({ id: spaceId, projectId, kind: 'worktree', name: 'Both', branch: 'review', phase: 'review', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, repositories, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(fixture.userId).putWorkspaceLocation(spaceId, projectId);
    await authority.putArtifactScope({ id: `artifacts-${spaceId}`, workspaceId: spaceId, expectedGeneration: 0, generation: 0, manifestHash: null, committedAt: new Date().toISOString() });
    const placement = env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${spaceId}`);
    const [originRepository, libRepository] = [`workspace-${spaceId}`, artifactsRepositoryOf(repositories, spaceId, 'lib')];
    const [tree, blob] = [(digit: string) => digit.repeat(40), (index: number) => `f${index}`.padEnd(40, '0')];
    const [originBase, originHead, libHead, libNext] = [tree('4'), tree('1'), tree('2'), tree('3')];
    // Each repository serves only its own commits and trees.
    const trees: Record<string, Record<string, Record<string, string>>> = {
      [originRepository]: { [tree('a')]: { 'README.md': blob(0) }, [tree('b')]: { 'README.md': blob(1) }, [tree('c')]: { 'README.md': blob(2) } },
      [libRepository]: { [tree('d')]: { 'src/lib.ts': blob(3) }, [tree('e')]: { 'src/lib.ts': blob(4), 'NEW.md': blob(5) }, [tree('f')]: { 'src/lib.ts': blob(6) } },
    };
    const commits: Record<string, Record<string, string>> = { [originRepository]: { [originBase]: tree('a'), [originHead]: tree('b') }, [libRepository]: { [libHead]: tree('d'), [libNext]: tree('f') } };
    const blobs: Record<string, string> = Object.fromEntries(['Readme\n', 'Readme\nmore\n', 'Readme\nedited\n', 'export const lib = 1;\n', 'export const lib = 2;\n', 'New\n', 'export const lib = 3;\n'].map((text, index) => [blob(index), text]));
    flatTreeReader((root, repository) => trees[repository]?.[root], oid => blobs[oid], (repository, hash) => commits[repository]?.[hash], hash => hash === libNext ? [libHead] : []);
    // lib's project copy holds its base branch at libHead.
    const projectLib = artifactsRepositoryOf([{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'lib' }], projectId, 'lib');
    vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockImplementation(async (repository, ref) => repository === projectLib && ref === 'main' ? libHead : null);
    everyCommitInCloud();
    await seedCheckpoint(placement, checkpointAt(spaceId, 'review', originHead, tree('c')));
    const seedLib = (version: number, head: string, worktree: string) => runInDurableObject(placement, (_instance, state) => {
      state.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_workspace_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL, repositories_json TEXT NOT NULL)');
      state.storage.sql.exec('INSERT OR REPLACE INTO runtime_workspace_state(singleton,version,repositories_json) VALUES(1,?,?)', version, JSON.stringify({ lib: { path: 'vendor/lib', branch: 'topic', head, checkpoint: checkpointAt(spaceId, 'topic', head, worktree) } }));
    });
    await seedLib(1, libHead, tree('e'));
    const client = inspectorClient(fixture);
    const read = { spaceId, expectedGeneration: 0, mode: 'current' } as const;
    const value = <T>(result: { status: 'ok'; value: T } | { status: 'error'; error: unknown }): T => {
      if (result.status === 'error') throw result.error;
      return result.value;
    };

    expect(value(await client.inspector.repository.status({ ...read, path: null })).map(entry => [entry.path, entry.status])).toEqual([
      ['app/README.md', 'modified'], ['vendor/lib/NEW.md', 'added'], ['vendor/lib/src/lib.ts', 'modified'],
    ]);
    const listed = [];
    for await (const frame of client.inspector.repository.tree({ ...read, path: null })) listed.push(...value(frame));
    expect(listed.map(entry => [entry.path, entry.kind, entry.status])).toEqual([
      ['app', 'directory', 'modified'], ['vendor', 'directory', 'added'],
      ['app/README.md', 'file', 'modified'], ['vendor/lib', 'directory', 'added'],
      ['vendor/lib/NEW.md', 'file', 'added'], ['vendor/lib/src', 'directory', 'modified'],
      ['vendor/lib/src/lib.ts', 'file', 'modified'],
    ]);
    const diff = value(await client.inspector.repository.diff({ ...read, path: null, baseRef: null }));
    expect(diff.files.map(file => file.path)).toEqual(['app/README.md', 'vendor/lib/NEW.md', 'vendor/lib/src/lib.ts']);
    expect(diff.patch).toContain('diff --git a/app/README.md b/app/README.md');
    expect(diff.patch).toContain('diff --git a/vendor/lib/src/lib.ts b/vendor/lib/src/lib.ts');
    expect(diff.patch).toContain('-export const lib = 1;\n+export const lib = 2;');
    expect(value(await client.inspector.repository.diff({ ...read, path: 'vendor', baseRef: null })).files.map(file => file.path)).toEqual(['vendor/lib/NEW.md', 'vendor/lib/src/lib.ts']);
    expect(value(await client.inspector.repository.file({ ...read, path: 'vendor/lib/src/lib.ts' }))).toMatchObject({ content: 'export const lib = 2;\n', headCommit: libHead, status: 'modified' });
    expect(value(await client.inspector.repository.file({ ...read, path: 'vendor/lib/src/lib.ts', commit: libHead }))).toMatchObject({ content: 'export const lib = 1;\n', commitId: libHead });

    // A guide records each repository's head at the state version it is written at, and its base.
    const guide = { headCommit: originHead, baseRef: 'main', baseCommit: originBase, title: 'Two repositories', createdBy: 'narrator', sections: [{ id: 'both', title: 'Both', kind: 'behavior', explanation: 'Edits both.', why: '', requirementIds: [], exhibits: ['app/README.md', 'vendor/lib/src/lib.ts'].map(path => ({ path, blobId: null, note: 'Changed.', slowRead: false })) }] };
    const guideDiff = async (input: object) => parse(await (await SELF.fetch(fixture.request(single('inspector.guide.diff', { spaceId, expectedGeneration: 0, ...input })))).text());
    expect(parse(await (await SELF.fetch(fixture.request(single('inspector.guide.put', { expectedGeneration: 0, input: { projectId, spaceId, expectedRevision: 0, guide } })))).text())).toMatchObject({ status: 'ok' });
    await seedLib(2, libNext, tree('f'));
    expect(parse(await (await SELF.fetch(fixture.request(single('inspector.guide.put', { expectedGeneration: 0, input: { projectId, spaceId, expectedRevision: 1, guide } })))).text()))
      .toMatchObject({ status: 'ok', value: { state: { repositories: { lib: { head: libNext } } } } });
    // The first repository at the guide's base and head; the lib repository from revision 1's head to revision 2's.
    expect((await guideDiff({ path: 'app/README.md' })).value.patch).toContain('diff --git a/app/README.md b/app/README.md\n');
    expect((await guideDiff({ path: 'app/README.md' })).value.patch).toContain(' Readme\n+more\n');
    const since = (await guideDiff({ path: 'vendor/lib/src/lib.ts', sinceRevision: 1 })).value;
    expect(since).toMatchObject({ files: [{ path: 'vendor/lib/src/lib.ts', status: 'modified' }] });
    expect(since.patch).toContain('-export const lib = 1;\n+export const lib = 3;');
  });

  /** A workspace of two repositories: `app` on the project's base branch `main`, and `crumb`, whose base branch is
   * `trunk`. Each has one commit after its base. Neither workspace copy holds its base branch; the project copies hold
   * `main`, and `trunk` when `trunkHeld`. */
  async function trunkWorkspace(trunkHeld: boolean) {
    const fixture = await account();
    const layout = [{ repoId: 'origin', path: 'app' }, { repoId: 'crumb', path: 'crumb' }];
    const { projectId, authority } = await inspectorWorkspace(fixture.userId, null, [{ id: 'origin', url: null, path: 'app', baseBranch: 'main' }, { id: 'crumb', url: null, path: 'crumb', baseBranch: 'trunk' }]);
    const spaceId = `space-${crypto.randomUUID()}`;
    await authority.putWorkspace({ id: spaceId, projectId, kind: 'worktree', name: 'Trunk', branch: 'trunk-check', phase: 'review', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, repositories: layout, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(fixture.userId).putWorkspaceLocation(spaceId, projectId);
    await authority.putArtifactScope({ id: `artifacts-${spaceId}`, workspaceId: spaceId, expectedGeneration: 0, generation: 0, manifestHash: null, committedAt: new Date().toISOString() });
    const placement = env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${spaceId}`);
    const [appRepository, crumbRepository] = [`workspace-${spaceId}`, artifactsRepositoryOf(layout, spaceId, 'crumb')];
    const [projectApp, projectCrumb] = [`project-${projectId}`, artifactsRepositoryOf(layout, projectId, 'crumb')];
    const [tree, blob] = [(digit: string) => digit.repeat(40), (index: number) => `f${index}`.padEnd(40, '0')];
    const [appBase, appHead, crumbBase, crumbHead] = [tree('4'), tree('5'), tree('6'), tree('7')];
    const trees: Record<string, Record<string, Record<string, string>>> = {
      [appRepository]: { [tree('a')]: { 'README.md': blob(0) }, [tree('b')]: { 'README.md': blob(1) } },
      [crumbRepository]: { [tree('c')]: { 'README.md': blob(2) }, [tree('d')]: { 'README.md': blob(3) } },
    };
    const commits: Record<string, Record<string, string>> = { [appRepository]: { [appBase]: tree('a'), [appHead]: tree('b') }, [crumbRepository]: { [crumbBase]: tree('c'), [crumbHead]: tree('d') } };
    const blobs: Record<string, string> = Object.fromEntries(['Bakery\n', 'Bakery\ncrust\n', 'Crumb\n', 'Crumb\n- trunk change\n'].map((text, index) => [blob(index), text]));
    const parents: Record<string, string[]> = { [appHead]: [appBase], [crumbHead]: [crumbBase] };
    flatTreeReader((root, repository) => trees[repository]?.[root], oid => blobs[oid], (repository, hash) => commits[repository]?.[hash], hash => parents[hash] ?? []);
    vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockImplementation(async (repository, ref) => repository === projectApp && ref === 'main' ? appBase : repository === projectCrumb && ref === 'trunk' && trunkHeld ? crumbBase : null);
    everyCommitInCloud();
    // Both repositories' changes are committed: the worktrees are their heads' trees.
    await seedCheckpoint(placement, checkpointAt(spaceId, 'trunk-check', appHead, tree('b')));
    const seedCrumb = (version: number, head: string) => runInDurableObject(placement, (_instance, state) => {
      state.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_workspace_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL, repositories_json TEXT NOT NULL)');
      state.storage.sql.exec('INSERT OR REPLACE INTO runtime_workspace_state(singleton,version,repositories_json) VALUES(1,?,?)', version, JSON.stringify({ crumb: { path: 'crumb', branch: 'trunk-check', head, checkpoint: checkpointAt(spaceId, 'trunk-check', head, tree('d')) } }));
    });
    await seedCrumb(1, crumbHead);
    const guide = { headCommit: appHead, baseRef: 'main', baseCommit: appBase, title: 'Two bases', createdBy: 'narrator', sections: [{ id: 'both', title: 'Both', kind: 'behavior', explanation: 'Edits both.', why: '', requirementIds: [], exhibits: ['app/README.md', 'crumb/README.md'].map(path => ({ path, blobId: null, note: 'Changed.', slowRead: false })) }] };
    const call = async (procedure: string, input: object) => parse(await (await SELF.fetch(fixture.request(single(procedure, input)))).text());
    return { client: inspectorClient(fixture), userId: fixture.userId, projectId, spaceId, placement, appBase, appHead, crumbBase, crumbHead, guide, call, seedCrumb };
  }

  it('compares each repository with the merge base of its own base branch, read from its project copy', async () => {
    const { client, spaceId, appBase, appHead, crumbBase, crumbHead } = await trunkWorkspace(true);
    const read = { spaceId, expectedGeneration: 0, mode: 'base', baseRef: null } as const;
    const whole = await client.inspector.repository.diff({ ...read, path: null });
    if (whole.status === 'error') throw whole.error;
    expect(whole.value.files.map(file => file.path)).toEqual(['app/README.md', 'crumb/README.md']);
    expect(whole.value.patch).toContain(' Crumb\n+- trunk change\n');
    // Each file carries its own repository's commits; a diff of both repositories has no single pair.
    expect(whole.value).toMatchObject({ baseCommit: null, headCommit: null, files: [
      { path: 'app/README.md', repoId: 'origin', baseCommit: appBase, headCommit: appHead },
      { path: 'crumb/README.md', repoId: 'crumb', baseCommit: crumbBase, headCommit: crumbHead },
    ] });
    const crumb = await client.inspector.repository.diff({ ...read, path: 'crumb' });
    if (crumb.status === 'error') throw crumb.error;
    expect(crumb.value).toMatchObject({ baseCommit: crumbBase, headCommit: crumbHead, files: [{ path: 'crumb/README.md', status: 'modified', repoId: 'crumb', baseCommit: crumbBase, headCommit: crumbHead }] });
  });

  it('checks a review anchor against its own repository\'s HEAD, and an anchor without a repository against the first\'s', async () => {
    const { client, userId, projectId, spaceId, placement, appBase, appHead, crumbBase, crumbHead, seedCrumb } = await trunkWorkspace(true);
    const at = new Date().toISOString();
    const line = { kind: 'line', generation: 0, blobId: null, side: 'head', startLine: 1, endLine: 1 };
    // Threads as written before they were retired: one on the second repository's file naming it, one on the first's naming none.
    const anchors = {
      crumb: { ...line, path: 'crumb/README.md', repoId: 'crumb', baseCommit: crumbBase, headCommit: crumbHead },
      legacy: { ...line, path: 'app/README.md', baseCommit: appBase, headCommit: appHead },
    };
    await runInDurableObject(env.SPACE_CONTEXT.getByName(spaceContextName(env, userId, projectId, spaceId)), (context: SpaceContextDO, state) => {
      context.listReviewThreads({ projectId, spaceId });
      for (const [threadId, anchor] of Object.entries(anchors)) {
        state.storage.sql.exec("INSERT INTO inspector_review_threads (thread_id, revision, anchor_json, decision, resolved, created_at, updated_at) VALUES (?, 1, ?, 'pending', 0, ?, ?)", threadId, JSON.stringify(anchor), at, at);
      }
    });
    const states = async () => {
      const listed = await client.inspector.review.list({ spaceId, expectedGeneration: 0 });
      if (listed.status === 'error') throw listed.error;
      return Object.fromEntries(listed.value.map(thread => [thread.id, [thread.anchorState, thread.staleReason]]));
    };
    expect(await states()).toEqual({ crumb: ['current', null], legacy: ['current', null] });
    // The first repository commits: the second repository's anchor stays current; the anchor naming none is the first's.
    const appNext = '8'.repeat(40);
    await seedCheckpoint(placement, checkpointAt(spaceId, 'trunk-check', appNext));
    expect(await states()).toEqual({ crumb: ['current', null], legacy: ['stale', `Anchor HEAD ${appHead} no longer matches ${appNext}`] });
    // The second repository's HEAD moves: its anchor goes stale.
    const crumbNext = '9'.repeat(40);
    await seedCrumb(2, crumbNext);
    expect((await states()).crumb).toEqual(['stale', `Anchor HEAD ${crumbHead} no longer matches ${crumbNext}, the HEAD of repository crumb`]);
  });

  it('records every repository\'s head, base and base branch in a Review Guide and diffs each against its own', async () => {
    const { projectId, spaceId, appBase, crumbBase, crumbHead, guide, call } = await trunkWorkspace(true);
    const put = await call('inspector.guide.put', { expectedGeneration: 0, input: { projectId, spaceId, expectedRevision: 0, guide } });
    expect(put).toMatchObject({ status: 'ok', value: { state: { repositories: { origin: { base: appBase, baseRef: 'main' }, crumb: { head: crumbHead, base: crumbBase, baseRef: 'trunk' } } } } });
    const diff = await call('inspector.guide.diff', { spaceId, expectedGeneration: 0, path: 'crumb/README.md' });
    expect(diff).toMatchObject({ status: 'ok', value: { files: [{ path: 'crumb/README.md', status: 'modified' }] } });
    expect(diff.value.patch).toContain(' Crumb\n+- trunk change\n');
  });

  it('refuses a base diff and a guide when a repository\'s base branch is in neither cloud copy, naming the repository and branch', async () => {
    const { client, projectId, spaceId, guide, call } = await trunkWorkspace(false);
    const missing = 'Base branch trunk of repository crumb at crumb is in neither this workspace\'s nor the project\'s cloud repository';
    const diff = await client.inspector.repository.diff({ spaceId, expectedGeneration: 0, mode: 'base', path: 'crumb', baseRef: null });
    expect(diff).toMatchObject({ status: 'error', error: { data: { message: missing } } });
    expect(await call('inspector.guide.put', { expectedGeneration: 0, input: { projectId, spaceId, expectedRevision: 0, guide } })).toMatchObject({ status: 'error', error: { data: { message: missing } } });
  });
});

/** An Artifacts reader over flat path-to-blob maps per root tree; a directory reads as a tree whose id is `root:dir/`.
 * `commits` gives a commit's root tree in a repository, and `parents` a commit's parents. */
function flatTreeReader(files: (tree: string, repository: string) => Record<string, string> | undefined, blob: (oid: string) => string | undefined, commits: (repository: string, hash: string) => string | undefined = () => undefined, parents: (hash: string) => string[] = () => []) {
  const identity = { name: 'Fixture', email: 'fixture@example.invalid' };
  vi.spyOn(ArtifactsCodeStore.prototype, 'reader').mockImplementation(repository => ({
    readTree: async oid => {
      const [root = '', prefix = ''] = oid.split(':');
      const tree = files(root, repository);
      if (!tree) return null;
      const entries = new Map<string, ArtifactsTreeEntry>();
      for (const [path, hash] of Object.entries(tree)) {
        if (!path.startsWith(prefix)) continue;
        const [name = '', ...nested] = path.slice(prefix.length).split('/');
        entries.set(name, nested.length ? { name, hash: `${root}:${prefix}${name}/`, mode: '40000', type: 'tree' } : { name, hash, mode: '100644', type: 'blob' });
      }
      return [...entries.values()];
    },
    readBlob: async oid => { const text = blob(oid); return text === undefined ? null : new Blob([text]); },
    readCommit: async hash => {
      const treeHash = commits(repository, hash);
      return treeHash === undefined ? null : { hash, treeHash, message: hash, author: identity, committer: identity, parents: parents(hash), authoredAt: 1, committedAt: 1 };
    },
    log: async () => [],
    close: async () => {},
  }));
}

/** A cloud workspace's committed checkout, as its runtime stores it. */
async function seedCheckpoint(authority: DurableObjectStub<SpaceAuthorityDO>, checkpoint: RuntimeGitCheckpoint) {
  await runInDurableObject(authority, (_instance, state) => {
    state.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_code_snapshot(singleton INTEGER PRIMARY KEY CHECK(singleton=1), checkpoint TEXT NOT NULL)');
    state.storage.sql.exec('INSERT OR REPLACE INTO runtime_code_snapshot(singleton,checkpoint) VALUES(1,?)', JSON.stringify(checkpoint));
  });
}

function checkpointAt(workspaceId: string, branch: string, headCommit: string, worktreeTree = 'e'.repeat(40)): RuntimeGitCheckpoint {
  return { checkpointRef: `refs/gitspace/spaces/${workspaceId}/checkpoints`, headCommit, branch, indexCommit: headCommit, trackedWorktreeCommit: headCommit, worktreeCommit: headCommit, indexTree: worktreeTree, worktreeTree };
}

/** Artifacts history: each repository serves only the commits it holds, along their first-parent chain. */
function artifactsHistory() {
  const commits = new Map<string, { parents: string[]; committedAt: number; repositories: Set<string> }>();
  const identity = { name: 'Fixture', email: 'fixture@example.invalid' };
  vi.spyOn(ArtifactsCodeStore.prototype, 'log').mockImplementation(async (repository, start, limit = 50) => {
    const page: ArtifactsCommitMetadata[] = [];
    for (let hash: string | undefined = start; hash !== undefined && page.length < limit;) {
      const entry = commits.get(hash);
      if (!entry?.repositories.has(repository)) break;
      page.push({ hash, treeHash: hash, message: hash, author: identity, committer: identity, parents: entry.parents, authoredAt: entry.committedAt, committedAt: entry.committedAt });
      hash = entry.parents[0];
    }
    return page;
  });
  vi.spyOn(ArtifactsCodeStore.prototype, 'readCommit').mockImplementation(async (repository, hash) => {
    const entry = commits.get(hash);
    return entry?.repositories.has(repository) ? { hash, treeHash: hash, message: hash, author: identity, committer: identity, parents: entry.parents, authoredAt: entry.committedAt, committedAt: entry.committedAt } : null;
  });
  return {
    commit(parents: string[], ...repositories: string[]) {
      const hash = (commits.size + 1).toString(16).padStart(40, '0');
      commits.set(hash, { parents, committedAt: commits.size + 1, repositories: new Set(repositories) });
      return hash;
    },
    copy(repository: string, ...hashes: string[]) {
      for (const hash of hashes) commits.get(hash)?.repositories.add(repository);
    },
  };
}

describe('workspace environment edits and stack status with no machines', () => {
  it('saves a validated bundle into the cloud working copy and edits the profile and values', async () => {
    emptyCommittedSource();
    const fixture = await account(['rpc.read', 'rpc.write']);
    const { spaceId, placement } = await inspectorWorkspace(fixture.userId);
    const trees = new Map<string, Record<string, string>>([['e'.repeat(40), { 'README.md': 'f'.repeat(40) }]]);
    const blobs = new Map<string, string>([['f'.repeat(40), '# Pantry\n']]);
    const writes: string[][] = [];
    vi.spyOn(ArtifactsCodeStore.prototype, 'readFile').mockResolvedValue(null);
    vi.spyOn(ArtifactsCodeStore.prototype, 'listSnapshotPaths').mockImplementation(async (_repository, tree) => Object.keys(trees.get(tree) ?? {}));
    flatTreeReader(tree => trees.get(tree), oid => blobs.get(oid));
    vi.spyOn(ArtifactsCodeStore.prototype, 'readBlob').mockImplementation(async (_repository, oid) => {
      const text = blobs.get(oid);
      return text === undefined ? null : new Blob([text]);
    });
    vi.spyOn(ArtifactsCodeStore.prototype, 'writeSnapshot').mockImplementation(async (input) => {
      const files = { ...trees.get(input.previous.worktreeTree) };
      for (const mutation of input.mutations) {
        if (mutation.content === null) { delete files[mutation.path]; continue; }
        const oid = (blobs.size + 1).toString(16).padStart(40, 'b');
        blobs.set(oid, new TextDecoder().decode(mutation.content));
        files[mutation.path] = oid;
      }
      const tree = (trees.size + 1).toString(16).padStart(40, 'a');
      trees.set(tree, files);
      writes.push(input.mutations.map(mutation => mutation.path));
      return Result.ok({ ...input.previous, trackedWorktreeCommit: tree, worktreeCommit: tree, worktreeTree: tree });
    });
    await seedCheckpoint(placement, checkpointAt(spaceId, 'review', '1'.repeat(40)));
    const client = inspectorClient(fixture);
    const bundle = { version: 1, defaultProfile: 'base', profiles: { base: { values: ['REGION'] }, ios: { values: ['DEVICE'] } }, values: { REGION: { default: 'us-east-1' }, DEVICE: {} } };
    const canonical = JSON.stringify(loadEnvironmentBundle(bundle));
    expect(await client.environment.putBundle({ spaceId, bundleJson: JSON.stringify(bundle) })).toMatchObject({ status: 'ok', value: { bundleJson: canonical, selectedProfile: 'base', values: { effective: { REGION: 'us-east-1' } } } });
    expect(writes).toEqual([['.gitspace/bundle.json']]);
    const committed = [...trees.values()].at(-1)?.['.gitspace/bundle.json'];
    expect(JSON.parse(blobs.get(committed ?? '') ?? 'null')).toEqual(loadEnvironmentBundle(bundle));
    // The environment definition is the working copy's file: a fresh read derives the saved bundle from it.
    expect(await client.environment.get({ spaceId })).toMatchObject({ status: 'ok', value: { bundleJson: canonical } });

    const invalid = await client.environment.putBundle({ spaceId, bundleJson: JSON.stringify({ version: 1, profiles: { base: { values: ['REGION'] } } }) });
    expect(invalid).toMatchObject({ status: 'error', error: { _tag: rpcErrors.environmentFailure.tag, data: { code: 'InvalidBundle', message: expect.stringContaining('profiles.base.values: Unknown value: REGION') } } });
    expect(writes).toHaveLength(1);
    expect(await client.environment.get({ spaceId })).toMatchObject({ status: 'ok', value: { bundleJson: canonical } });

    expect(await client.environment.setProfile({ spaceId, profile: 'ios' })).toMatchObject({ status: 'ok', value: { selectedProfile: 'ios', effective: { values: ['REGION', 'DEVICE'] } } });
    expect(await client.environment.setProfile({ spaceId, profile: 'android' })).toMatchObject({ status: 'error', error: { data: { code: 'InvalidConfiguration', message: 'Unknown environment profile: android' } } });
    expect(await client.environment.putValue({ spaceId, scope: 'workspace', name: 'DEVICE', value: 'simulator' })).toMatchObject({ status: 'ok', value: { values: { workspace: { DEVICE: 'simulator' }, effective: { DEVICE: 'simulator' } } } });
    expect(await client.environment.putValue({ spaceId, scope: 'global', name: 'REGION', value: 'ap-south-1' })).toMatchObject({ status: 'ok', value: { values: { global: { REGION: 'ap-south-1' }, effective: { REGION: 'ap-south-1' } } } });
    expect(await client.environment.putValue({ spaceId, scope: 'project', name: 'REGION', value: 'eu-west-1' })).toMatchObject({ status: 'ok', value: { values: { project: { REGION: 'eu-west-1' }, global: { REGION: 'ap-south-1' }, effective: { REGION: 'eu-west-1' } } } });
    expect(await client.environment.putValue({ spaceId, scope: 'workspace', name: 'device', value: 'x' })).toMatchObject({ status: 'error', error: { data: { code: 'InvalidConfiguration' } } });
    const removed = await client.environment.deleteValue({ spaceId, scope: 'workspace', name: 'DEVICE' });
    if (removed.status === 'error') throw removed.error;
    expect(removed.value.values.workspace).toEqual({});
    expect(removed.value.values.effective).not.toHaveProperty('DEVICE');
    expect(removed.value.selectedProfile).toBe('ios');
  });

  it('computes a stacked workspace position from cloud checkpoints and Artifacts history', async () => {
    const fixture = await account(['rpc.read', 'rpc.write']);
    const { projectId, spaceId: parentId, authority } = await inspectorWorkspace(fixture.userId);
    const childId = `space-${crypto.randomUUID()}`;
    await authority.putWorkspace({ id: childId, projectId, kind: 'worktree', name: 'Child', branch: 'child', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(fixture.userId).putWorkspaceLocation(childId, projectId);
    const client = inspectorClient(fixture);
    expect(await client.workspace.setRelations({ workspaceId: childId, dependsOn: [], relatedTo: [], stackedOn: parentId })).toMatchObject({ status: 'ok' });
    const stack = async (workspaceId: string) => {
      const result = await client.workspace.stackStatus({ workspaceId });
      if (result.status === 'error') throw result.error;
      return result.value;
    };
    const [projectRepository, baseRepository, parentRepository, childRepository] = [`project-${projectId}`, `workspace-${projectId}`, `workspace-${parentId}`, `workspace-${childId}`];
    const history = artifactsHistory();
    const root = history.commit([], projectRepository, baseRepository, parentRepository, childRepository);
    const main = history.commit([root], projectRepository, baseRepository, parentRepository, childRepository);
    const fork = history.commit([main], parentRepository, childRepository);
    const second = history.commit([fork], parentRepository);
    const parentHead = history.commit([second], parentRepository);
    const childHead = history.commit([fork], childRepository);
    vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockImplementation(async (repository, ref) => repository === projectRepository && ref === 'refs/heads/main' ? main : null);
    const child = env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${childId}`);
    await seedCheckpoint(env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${parentId}`), checkpointAt(parentId, 'review', parentHead));
    await seedCheckpoint(child, checkpointAt(childId, 'child', childHead));
    expect(await stack(childId)).toEqual({ parentId, parentBranch: 'review', baseBranch: 'main', mergeBase: fork, parentAhead: 2, parentMerged: 'not-merged', baseRewritten: false, instruction: "You merge after Review. Its branch has 2 commits yours doesn't. If you want to build on them: `git rebase review`. Optional." });

    // Merging the parent into the child reaches its commits only through a second parent.
    history.copy(childRepository, second, parentHead);
    await seedCheckpoint(child, checkpointAt(childId, 'child', history.commit([childHead, parentHead], childRepository)));
    expect(await stack(childId)).toMatchObject({ mergeBase: parentHead, parentAhead: 0, parentMerged: 'not-merged', instruction: null });

    // The base workspace's checkpoint, not the imported branch, says whether the parent landed.
    history.copy(baseRepository, fork, second, parentHead);
    await seedCheckpoint(env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${projectId}`), checkpointAt(projectId, 'main', history.commit([main, parentHead], baseRepository)));
    expect(await stack(childId)).toMatchObject({ parentAhead: 0, parentMerged: 'merged', instruction: 'Review merged into main: restacking onto main (unstacking this workspace) measures it against main. If you want your branch to hold only your own commits: `git rebase --onto main review`. Optional.' });

    expect(await stack(parentId)).toEqual({ parentId: null, parentBranch: null, baseBranch: 'main', mergeBase: null, parentAhead: 0, parentMerged: 'unknown', baseRewritten: false, instruction: null });
    expect(await client.workspace.stackStatus({ workspaceId: 'missing' })).toMatchObject({ status: 'error', error: { _tag: rpcErrors.workspaceNotFound.tag, data: { workspaceId: 'missing' } } });
  });

  it('keeps a stacked workspace whose cloud history cannot be compared unavailable without walking it again until a head moves', async () => {
    const fixture = await account(['rpc.read', 'rpc.write']);
    const { projectId, spaceId: parentId, authority } = await inspectorWorkspace(fixture.userId);
    const childId = `space-${crypto.randomUUID()}`;
    await authority.putWorkspace({ id: childId, projectId, kind: 'worktree', name: 'Child', branch: 'child', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(fixture.userId).putWorkspaceLocation(childId, projectId);
    const client = inspectorClient(fixture);
    expect(await client.workspace.setRelations({ workspaceId: childId, dependsOn: [], relatedTo: [], stackedOn: parentId })).toMatchObject({ status: 'ok' });
    const [projectRepository, parentRepository, childRepository] = [`project-${projectId}`, `workspace-${parentId}`, `workspace-${childId}`];
    const history = artifactsHistory();
    const walked = vi.mocked(ArtifactsCodeStore.prototype.readCommit);
    vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockResolvedValue(null);
    // Both branches start past a shallow boundary: the commits they fork from are in no repository.
    const main = history.commit([], projectRepository, parentRepository, childRepository);
    const parentHead = history.commit(['a'.repeat(40)], parentRepository);
    await seedCheckpoint(env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${parentId}`), checkpointAt(parentId, 'review', parentHead));
    const child = env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${childId}`);
    await seedCheckpoint(child, checkpointAt(childId, 'child', history.commit(['b'.repeat(40)], childRepository)));
    const unavailable = { status: 'error', error: { data: { message: 'How this workspace differs from the one it builds on can’t be shown yet: earlier commits of this branch haven’t reached GitSpace. The computer they were made on sends them by itself once it’s online. If this stays, push the branch and start a new workspace from it.' } } };
    expect(await client.workspace.stackStatus({ workspaceId: childId })).toMatchObject(unavailable);
    walked.mockClear();
    expect(await client.workspace.stackStatus({ workspaceId: childId })).toMatchObject(unavailable);
    expect((await client.space.view({ projectId, workspaceId: null })).status).toBe('ok');
    expect(walked).not.toHaveBeenCalled();

    // The child merges the parent's branch: its history reaches the parent's head, and it is compared again.
    history.copy(childRepository, parentHead);
    await seedCheckpoint(child, checkpointAt(childId, 'child', history.commit([main, parentHead], childRepository)));
    expect(await client.workspace.stackStatus({ workspaceId: childId })).toMatchObject({ status: 'ok', value: { mergeBase: parentHead, parentAhead: 0 } });
  });

  it('positions each repository of a stacked workspace against the same repository of its parent, with each repository\'s base tip', async () => {
    const fixture = await account(['rpc.read', 'rpc.write']);
    const { projectId, authority } = await inspectorWorkspace(fixture.userId);
    const repositories = [{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'vendor/lib' }];
    const [parentId, childId] = [`space-${crypto.randomUUID()}`, `space-${crypto.randomUUID()}`];
    for (const [id, name, branch] of [[parentId, 'Parent', 'parent'], [childId, 'Child', 'child']]) {
      await authority.putWorkspace({ id, projectId, kind: 'worktree', name, branch, phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, repositories, expectedRevision: 0 });
      await env.USER_PROJECTS.getByName(fixture.userId).putWorkspaceLocation(id, projectId);
    }
    const client = inspectorClient(fixture);
    expect(await client.workspace.setRelations({ workspaceId: childId, dependsOn: [], relatedTo: [], stackedOn: parentId })).toMatchObject({ status: 'ok' });
    const lib = (workspaceId: string) => artifactsRepositoryOf(repositories, workspaceId, 'lib');
    const [projectRepository, baseRepository, parentRepository, childRepository] = [`project-${projectId}`, `workspace-${projectId}`, `workspace-${parentId}`, `workspace-${childId}`];
    const history = artifactsHistory();
    const main = history.commit([], projectRepository, baseRepository, parentRepository, childRepository);
    const parentHead = history.commit([main], parentRepository);
    // In lib the parent has two commits the child lacks, and the base workspace's lib is one past where they started.
    const libRoot = history.commit([], lib(projectId), lib(parentId), lib(childId));
    const libBase = history.commit([libRoot], lib(projectId));
    const libParent = history.commit([history.commit([libRoot], lib(parentId))], lib(parentId));
    vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockImplementation(async (repository, ref) => repository === projectRepository && ref === 'refs/heads/main' ? main : null);
    const seed = async (workspaceId: string, branch: string, head: string, libBranch: string, libHead: string) => {
      const space = env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${workspaceId}`);
      await seedCheckpoint(space, checkpointAt(workspaceId, branch, head));
      await runInDurableObject(space, (_instance, state) => {
        state.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_workspace_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL, repositories_json TEXT NOT NULL)');
        state.storage.sql.exec('INSERT OR REPLACE INTO runtime_workspace_state(singleton,version,repositories_json) VALUES(1,1,?)', JSON.stringify({ lib: { path: 'vendor/lib', branch: libBranch, head: libHead, checkpoint: checkpointAt(workspaceId, libBranch, libHead) } }));
      });
    };
    await seed(projectId, 'main', main, 'main', libBase);
    await seed(parentId, 'parent', parentHead, 'parent-lib', libParent);
    await seed(childId, 'child', main, 'child-lib', libRoot);
    const position = { mergeBase: main, parentAhead: 1, parentMerged: 'not-merged', baseRewritten: false };
    const expected = {
      parentId, parentBranch: 'parent', baseBranch: 'main', ...position,
      instruction: "You merge after Parent. Its branch has 1 commit yours doesn't. If you want to build on them: `git rebase parent`. Optional. In vendor/lib: You merge after Parent. Its branch has 2 commits yours doesn't. If you want to build on them: `git rebase parent-lib`. Optional.",
      repositories: {
        origin: { path: 'app', parentBranch: 'parent', baseTip: main, ...position, unavailable: null },
        lib: { path: 'vendor/lib', parentBranch: 'parent-lib', baseTip: libBase, mergeBase: libRoot, parentAhead: 2, parentMerged: 'not-merged', baseRewritten: false, unavailable: null },
      },
    };
    expect(await client.workspace.stackStatus({ workspaceId: childId })).toEqual({ status: 'ok', value: expected });
    const view = await client.space.view({ projectId, workspaceId: null });
    if (view.status === 'error') throw view.error;
    expect(view.value.workspaces.find(workspace => workspace.id === childId)?.stack.position).toEqual(expected);

    // lib history too shallow to compare leaves the first repository's position standing.
    await seed(childId, 'child', main, 'child-lib', history.commit(['f'.repeat(40)], lib(childId)));
    expect(await client.workspace.stackStatus({ workspaceId: childId })).toMatchObject({ status: 'ok', value: {
      ...position, instruction: "You merge after Parent. Its branch has 1 commit yours doesn't. If you want to build on them: `git rebase parent`. Optional.",
      repositories: { lib: { mergeBase: null, parentAhead: 0, parentMerged: 'unknown', unavailable: 'How this workspace differs from the one it builds on can’t be shown yet: earlier commits of this branch haven’t reached GitSpace. The computer they were made on sends them by itself once it’s online. If this stays, push the branch and start a new workspace from it.' } },
    } });
  });

  it('publishes each stacked workspace\'s state in the project view (behind, base rewritten, merged), and Restack after a merge unstacks it', async () => {
    const fixture = await account(['rpc.read', 'rpc.write']);
    const { projectId, spaceId: parentId, authority } = await inspectorWorkspace(fixture.userId);
    const childId = `space-${crypto.randomUUID()}`;
    await authority.putWorkspace({ id: childId, projectId, kind: 'worktree', name: 'Child', branch: 'child', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(fixture.userId).putWorkspaceLocation(childId, projectId);
    const client = inspectorClient(fixture);
    const stacked = { dependsOn: [], relatedTo: [], stackedOn: parentId };
    expect(await client.workspace.setRelations({ workspaceId: childId, ...stacked })).toMatchObject({ status: 'ok' });
    const position = async (workspaceId: string) => {
      const read = await client.space.view({ projectId, workspaceId: null });
      if (read.status === 'error') throw read.error;
      return read.value.workspaces.find((workspace) => workspace.id === workspaceId)?.stack.position;
    };
    const [projectRepository, baseRepository, parentRepository, childRepository] = [`project-${projectId}`, `workspace-${projectId}`, `workspace-${parentId}`, `workspace-${childId}`];
    const history = artifactsHistory();
    const root = history.commit([], projectRepository, baseRepository, parentRepository, childRepository);
    const main = history.commit([root], projectRepository, baseRepository, parentRepository, childRepository);
    const built = history.commit([main], parentRepository, childRepository);
    vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockImplementation(async (repository, ref) => repository === projectRepository && ref === 'refs/heads/main' ? main : null);

    // A parent just created from main, with no commits of its own, is contained in main without having merged anything:
    // the workspace stacked on it is up to date, not "merged — restack".
    const [freshId, onFreshId] = [`space-${crypto.randomUUID()}`, `space-${crypto.randomUUID()}`];
    for (const [id, name] of [[freshId, 'Stack head'], [onFreshId, 'Stack member']]) {
      await authority.putWorkspace({ id, projectId, kind: 'worktree', name, branch: name.toLowerCase().replace(' ', '-'), phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: main, lifecycle: 'active', goalId: null, expectedRevision: 0 });
      await env.USER_PROJECTS.getByName(fixture.userId).putWorkspaceLocation(id, projectId);
    }
    expect(await client.workspace.setRelations({ workspaceId: onFreshId, dependsOn: [], relatedTo: [], stackedOn: freshId })).toMatchObject({ status: 'ok' });
    // Its checkout is saved at the commit it started from.
    history.copy(`workspace-${freshId}`, root, main);
    await seedCheckpoint(env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${freshId}`), checkpointAt(freshId, 'stack-head', main));
    expect(await position(onFreshId)).toMatchObject({ parentId: freshId, parentAhead: 0, parentMerged: 'not-merged', instruction: null });
    expect(await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${onFreshId}`), (_instance, state) => readCloudWorkspaceBase(env, state.storage, fixture.userId, projectId, onFreshId, main))).toMatchObject({ parent: { id: freshId, merged: false } });
    const parent = env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${parentId}`);
    const child = env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${childId}`);
    await seedCheckpoint(parent, checkpointAt(parentId, 'review', history.commit([built], parentRepository)));
    await seedCheckpoint(child, checkpointAt(childId, 'child', history.commit([built], childRepository)));
    expect(await position(childId)).toEqual({ parentId, parentBranch: 'review', baseBranch: 'main', mergeBase: built, parentAhead: 1, parentMerged: 'not-merged', baseRewritten: false, instruction: "You merge after Review. Its branch has 1 commit yours doesn't. If you want to build on them: `git rebase review`. Optional." });
    expect(await position(parentId)).toBeNull();

    // The parent rewrites the commit the child was built on: its history no longer holds it, the child's still does.
    const rewritten = history.commit([main], parentRepository);
    await seedCheckpoint(parent, checkpointAt(parentId, 'review', rewritten));
    const rewrite = { mergeBase: main, parentAhead: 1, parentMerged: 'not-merged', baseRewritten: true, instruction: `Review rewrote the commits your branch was built on. If you want your branch on its new history: \`git rebase --onto review ${built}\`. Optional.` };
    expect(await position(childId)).toMatchObject(rewrite);
    expect(await client.workspace.stackStatus({ workspaceId: childId })).toMatchObject({ status: 'ok', value: rewrite });

    // The child rebases onto the new history: it is built on the parent's new commit.
    history.copy(childRepository, rewritten);
    await seedCheckpoint(child, checkpointAt(childId, 'child', history.commit([rewritten], childRepository)));
    expect(await position(childId)).toMatchObject({ mergeBase: rewritten, parentAhead: 0, baseRewritten: false, instruction: null });

    // The base merges the parent; Restack unstacks the child, and its Base line measures against the base branch.
    history.copy(baseRepository, rewritten);
    const merge = history.commit([main, rewritten], baseRepository);
    await seedCheckpoint(env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${projectId}`), checkpointAt(projectId, 'main', merge));
    expect(await position(childId)).toMatchObject({ parentMerged: 'merged', baseRewritten: false });
    expect(await client.workspace.setRelations({ workspaceId: childId, dependsOn: [], relatedTo: [], stackedOn: null, expected: stacked })).toMatchObject({ status: 'ok', value: { relations: { stackedOn: null }, stack: { position: null } } });
    expect(await position(childId)).toBeNull();
    expect(await runInDurableObject(child, (_instance, state) => readCloudWorkspaceBase(env, state.storage, fixture.userId, projectId, childId, null))).toMatchObject({ baseBranch: 'main', parent: null, head: merge });
  });

  it('reads what a workspace builds on from the cloud: the project base when unstacked, its stack parent when stacked, and whether that parent merged', async () => {
    const fixture = await account(['rpc.read', 'rpc.write']);
    const { projectId, spaceId: parentId, authority } = await inspectorWorkspace(fixture.userId);
    const childId = `space-${crypto.randomUUID()}`;
    await authority.putWorkspace({ id: childId, projectId, kind: 'worktree', name: 'Child', branch: 'child', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(fixture.userId).putWorkspaceLocation(childId, projectId);
    const [projectRepository, baseRepository, parentRepository, childRepository] = [`project-${projectId}`, `workspace-${projectId}`, `workspace-${parentId}`, `workspace-${childId}`];
    const history = artifactsHistory();
    const root = history.commit([], projectRepository, baseRepository, parentRepository, childRepository);
    const main = history.commit([root], projectRepository, baseRepository, parentRepository, childRepository);
    const childHead = history.commit([main], childRepository);
    let projectHead = main;
    vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockImplementation(async (repository, ref) => repository === projectRepository && ref === 'refs/heads/main' ? projectHead : null);
    // A commit's tree is its hash in this history: the files that changed from one tree to another.
    const changes = new Map<string, Array<{ path: string; present: boolean }>>();
    vi.spyOn(ArtifactsCodeStore.prototype, 'changedSnapshotPaths').mockImplementation(async (_repository, before, after) => changes.get(`${before}..${after}`) ?? []);
    const child = env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${childId}`);
    await seedCheckpoint(child, checkpointAt(childId, 'child', childHead));
    const read = () => runInDurableObject(child, (_instance, state) => readCloudWorkspaceBase(env, state.storage, fixture.userId, projectId, childId, childHead));

    // Unstacked: the project's base branch, which the branch holds.
    expect(await read()).toEqual({ baseBranch: 'main', parent: null, head: main, subject: main, behind: 0, overlapping: null });

    // The project base moves two commits; one file the branch changed changed there too.
    projectHead = history.commit([history.commit([main], projectRepository)], projectRepository);
    changes.set(`${main}..${projectHead}`, [{ path: 'src/export.ts', present: true }, { path: 'README.md', present: true }]);
    changes.set(`${main}..${childHead}`, [{ path: 'src/export.ts', present: true }]);
    expect(await read()).toEqual({ baseBranch: 'main', parent: null, head: projectHead, subject: projectHead, behind: 2, overlapping: 1 });

    // Stacked on Review: its branch, two commits the child lacks.
    const reviewFirst = history.commit([main], parentRepository);
    const reviewHead = history.commit([reviewFirst], parentRepository);
    await seedCheckpoint(env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${parentId}`), checkpointAt(parentId, 'review', reviewHead));
    expect(await authority.setWorkspaceRelations(childId, { dependsOn: [], relatedTo: [], stackedOn: parentId })).toMatchObject({ status: 'ok' });
    const review = { id: parentId, name: 'Review', branch: 'review' };
    expect(await read()).toEqual({ baseBranch: 'main', parent: { ...review, merged: false }, head: reviewHead, subject: reviewHead, behind: 2, overlapping: 0 });

    // The base workspace merges Review: its checkpoint, not the imported branch, says the parent landed.
    history.copy(baseRepository, reviewFirst, reviewHead);
    await seedCheckpoint(env.SPACE_AUTHORITY.getByName(`${fixture.userId}:${projectId}`), checkpointAt(projectId, 'main', history.commit([main, reviewHead], baseRepository)));
    expect(await read()).toMatchObject({ parent: { ...review, merged: true }, head: reviewHead });
  });
});

describe('the account policy by account role', () => {
  /** A device of a person with `role`, mapped in the vault as an invite will map it. */
  async function person(role: 'admin' | 'member', capabilities?: DeviceCapability[], kind: 'browser' | 'client' = 'browser') {
    const fixture = await account(capabilities, kind);
    const principalId = `p-${role}-${crypto.randomUUID()}`;
    await runInDurableObject(fixture.vault, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status) VALUES (?, 'person', ?, 1, ?, 'active')", principalId, role, role);
      state.storage.sql.exec('INSERT INTO device_principal(device_id, principal_id) VALUES (?, ?)', fixture.deviceId, principalId);
    });
    invalidateDeviceAuthority();
    return { ...fixture, principalId };
  }
  const call = async (fixture: { request: (envelope: unknown) => Request }, path: string, input: unknown = {}) => {
    const response = await SELF.fetch(fixture.request(single(path, input)));
    return { status: response.status, text: await response.text() };
  };
  const refusal = (message: string) => ({ status: 403, text: JSON.stringify({ error: { code: 'ACCOUNT_ROLE_FORBIDDEN', message } }) });

  it('lets only an Owner launch a release the team holds', async () => {
    const mayDeploy: DeviceCapability[] = ['rpc.read', 'rpc.write', 'deployment.control'];
    const launch = { sha: 'no-such-release', targets: ['frontend'] };
    for (const [role, name] of [['member', 'Member'], ['admin', 'Admin']] as const) {
      expect(await call(await person(role, mayDeploy), 'deployment.launchRelease', launch), role).toEqual(refusal(`Your team role (${name}) can't manage source, releases and the GitHub App`));
    }
    expect((await call(await account(mayDeploy), 'deployment.launchRelease', launch)).text).toContain('Release no-such-release is not staged');
  });

  it('refuses each account action a role lacks with the role named, before any machine work, and lets Owners and Admins through per the matrix', async () => {
    const owner = await account();
    const admin = await person('admin');
    const member = await person('member');
    const launch = { source: { kind: 'workspace', workspaceId: 'any-workspace' }, targets: ['worker'] };
    const cases: Array<[path: string, input: unknown, phrase: string, admin: boolean]> = [
      ['inference.create', { name: 'Gated', sourceProfileId: null }, 'edit inference profiles', true],
      ['project.create', {}, 'manage the team', true],
      ['mcp.composio.setup.delete', {}, 'manage team plugins and skills', true],
      ['secrets.account.delete', {}, 'manage team secrets', true],
      ['machine.sleep', { machineId: 'no-such-machine' }, 'manage team machines and browsers', true],
      ['github.app.rotateKey', {}, 'manage source, releases and the GitHub App', false],
      // Machine-routed: refused in the cloud before the batch is forwarded.
      ['deployment.launch', launch, 'manage source, releases and the GitHub App', false],
    ];
    for (const [path, input, phrase, adminMay] of cases) {
      expect(await call(member, path, input), path).toEqual(refusal(`Your team role (Member) can't ${phrase}`));
      if (adminMay) expect((await call(admin, path, input)).text, path).not.toContain('ACCOUNT_ROLE_FORBIDDEN');
      else expect(await call(admin, path, input), path).toEqual(refusal(`Your team role (Admin) can't ${phrase}`));
      expect((await call(owner, path, input)).text, path).not.toContain('ACCOUNT_ROLE_FORBIDDEN');
    }
    // Past the policy, machine work meets its routing checks.
    expect(await call(owner, 'deployment.launch', launch)).toMatchObject({ status: 400, text: expect.stringContaining('LAUNCH_MACHINE_REQUIRED') });
    expect(await call(owner, 'terminals.list', { spaceId: 'any-workspace' })).toMatchObject({ status: 400, text: expect.stringContaining('TERMINAL_MACHINE_REQUIRED') });
    // Account pages stay readable to a Member.
    expect(parse((await call(member, 'machines')).text)).toMatchObject({ status: 'ok' });
    // The Admin's and the Owner's inference profile writes ran; the Member's did not.
    expect((await owner.vault.ensureInference()).profiles.map((profile) => profile.name)).toEqual(['Default', 'Gated', 'Gated']);
  });

  it('lets a Member manage their own machine and refuses them a team machine or someone else\'s; Owners and Admins give machines', async () => {
    const { userId } = await account();
    const { projectId, spaceId } = await inspectorWorkspace(userId);
    const admin = await person('admin');
    const member = await person('member');
    const other = await person('member');
    await env.USER_PROJECTS.getByName(userId).putProjectMember({ projectId, principalId: member.principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: userId });
    const catalog = env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
    const [own, team, theirs] = ['own', 'team', 'theirs'].map((name) => `${name}-${crypto.randomUUID()}`);
    for (const [id, owner] of [[own, member.principalId], [team, undefined], [theirs, other.principalId]] as const) {
      await catalog.putMachine({ id, label: id, state: 'offline', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null, ...(owner === undefined ? {} : { owner }) });
    }
    const forbidden = refusal('Your team role (Member) can\'t manage team machines and browsers');
    const notes = (machineId: string) => ({ machineId, notes: 'Bun and the Android SDK' });
    try {
      // `machines` lists a Member the team's machines and their own, and an Admin every machine.
      const listed = async (caller: typeof member) => z.array(z.object({ id: z.string() })).parse(parse((await call(caller, 'machines', {})).text).value).map((machine) => machine.id).filter((id) => [own, team, theirs].includes(id)).sort();
      expect(await listed(member)).toEqual([own, team].sort());
      expect(await listed(admin)).toEqual([own, team, theirs].sort());
      expect(parse((await call(member, 'machine.updateNotes', notes(own))).text)).toMatchObject({ status: 'ok', value: { id: own, notes: 'Bun and the Android SDK', owner: member.principalId } });
      expect(parse((await call(member, 'machine.updateAgentAttach', { machineId: own, agentsMayAttach: false })).text)).toMatchObject({ status: 'ok', value: { id: own, agentsMayAttach: false } });
      expect(await call(member, 'machine.updateNotes', notes(team))).toEqual(forbidden);
      expect(await call(member, 'machine.updateNotes', notes(theirs))).toEqual(forbidden);
      expect(await call(member, 'machine.remove', { machineId: theirs })).toEqual(forbidden);
      // Whoever holds a workspace opens, types into and stops terminals on their own machine and on a team machine; on
      // someone else's, an Owner or Admin who holds it.
      const terminal = (machineId: string) => ({ spaceId, machineId });
      for (const machineId of [own, team, theirs]) {
        for (const [path, input] of [['terminals.create', terminal(machineId)], ['terminals.send', { ...terminal(machineId), name: 'shell', data: 'ls\r' }], ['terminals.stop', { ...terminal(machineId), name: 'shell' }]] as const) {
          if (machineId === theirs) expect(await call(member, path, input), path).toEqual(forbidden);
          else expect((await call(member, path, input)).text, path).not.toContain('ACCOUNT_ROLE_FORBIDDEN');
        }
      }
      // Giving a machine, even their own, is Owners' and Admins'.
      expect(await call(member, 'machine.setOwner', { machineId: own, owner: null })).toEqual(forbidden);
      expect(parse((await call(admin, 'machine.setOwner', { machineId: team, owner: member.principalId })).text)).toMatchObject({ status: 'ok', value: { id: team, owner: member.principalId } });
      expect(parse((await call(member, 'machine.updateNotes', notes(team))).text)).toMatchObject({ status: 'ok', value: { id: team, owner: member.principalId } });
      // Given back to the team, it is no longer theirs to manage.
      const given = parse((await call(admin, 'machine.setOwner', { machineId: team, owner: null })).text);
      expect(given).toMatchObject({ status: 'ok', value: { id: team } });
      expect(given.value).not.toHaveProperty('owner');
      expect(await call(member, 'machine.updateNotes', notes(team))).toEqual(forbidden);
      expect(parse((await call(admin, 'machine.setOwner', { machineId: team, owner: 'p-nobody' })).text)).toMatchObject({ status: 'error', error: { data: { message: 'A machine is given to an active person or bot of the team' } } });
    } finally {
      for (const id of [own, team, theirs]) await catalog.removeMachine(id);
    }
  });

  it('lets Owners and Admins manage the machine profile library, and a Member (a project Lead included) only read it', async () => {
    const owner = await account();
    const admin = await person('admin');
    const member = await person('member');
    const name = `Web ${crypto.randomUUID().slice(0, 8)}`;
    const content = { checks: [{ label: 'bun', command: 'bun --version', install: 'curl -fsSL https://bun.sh/install | bash' }], setup: '', teardown: '' };
    const profile = { name, summary: 'bun', image: null, note: '', ...content, hash: await machineProfileHash(content) };
    expect(await call(member, 'machine.profiles.save', profile)).toEqual(refusal('Your team role (Member) can\'t manage team machines and browsers'));
    // An Admin's save approves the version for team machines, with their passkey.
    const request = admin.request(single('machine.profiles.save', profile));
    const view = await passkeyChallenge({ deviceId: admin.deviceId, key: admin.signingPrivateKey }, 'machine-profile.approve', ['profile', `new:${name}`, profile.hash]);
    if (!view.required) throw new Error('Step-up expected');
    request.headers.set(STEP_UP_HEADER, encodeStepUpProof({ challengeId: view.challengeId, proof: { kind: 'root', signature: credentialProtocolBase64.encode(ed25519.sign(passkeyChallengePayload(view.payload), tenantRootPrivateKey)) } }));
    const saved = parse(await (await SELF.fetch(request)).text());
    expect(saved).toMatchObject({ status: 'ok' });
    const created = z.object({ value: z.object({ profiles: z.array(z.object({ id: z.string(), name: z.string() })) }) }).parse(saved).value.profiles.find((entry) => entry.name === name);
    if (!created) throw new Error('The Admin\'s profile was not saved');
    expect(parse((await call(member, 'machine.profiles.list')).text)).toMatchObject({ status: 'ok', value: { profiles: expect.arrayContaining([expect.objectContaining({ id: created.id, name })]) } });
    expect(await call(member, 'machine.profiles.remove', { id: created.id })).toEqual(refusal('Your team role (Member) can\'t manage team machines and browsers'));
    expect(parse((await call(owner, 'machine.profiles.remove', { id: created.id })).text)).toMatchObject({ status: 'ok' });
    expect(parse((await call(member, 'machine.profiles.list')).text).value.profiles).not.toContainEqual(expect.objectContaining({ id: created.id }));
  });

  /** `fixture`'s view of `id` in the `scope` list. */
  const skillIn = async (fixture: { request: (envelope: unknown) => Request }, scope: 'team' | 'personal', id: string) => z.object({ status: z.literal('ok'), value: z.array(z.object({ id: z.string(), enabled: z.boolean(), scope: z.enum(['project', 'workspaces', 'all']), revision: z.number() })) })
    .parse(parse((await call(fixture, 'skills.list', { scope })).text)).value.find((entry) => entry.id === id)!;

  it('keeps a Member\'s skills their own: a change of theirs leaves the Owner\'s own and the team\'s as they were', async () => {
    const owner = await account();
    const member = await person('member');
    const ownersOwn = await skillIn(owner, 'personal', 'workspace-services');
    const team = await skillIn(owner, 'team', 'workspace-services');
    const mine = await skillIn(member, 'personal', 'workspace-services');
    expect(parse((await call(member, 'skills.update', { scope: 'personal', update: { id: mine.id, expectedRevision: mine.revision, enabled: !mine.enabled, scope: 'all', exceptions: [], assignments: [] } })).text)).toMatchObject({ status: 'ok' });
    expect(await skillIn(member, 'personal', 'workspace-services')).toEqual({ id: mine.id, enabled: !mine.enabled, scope: 'all', revision: mine.revision + 1 });
    expect(await skillIn(owner, 'personal', 'workspace-services')).toEqual(ownersOwn);
    expect(await skillIn(owner, 'team', 'workspace-services')).toEqual(team);
  });

  it('lets an Admin change the team\'s skills, which everyone lists and every workspace reads, and refuses a Member', async () => {
    const admin = await person('admin');
    const member = await person('member');
    const before = await skillIn(member, 'team', 'space-chain');
    const change = { id: before.id, expectedRevision: before.revision, enabled: !before.enabled, scope: before.scope, exceptions: [], assignments: [] };
    expect(await call(member, 'skills.update', { scope: 'team', update: change })).toEqual(refusal('Your team role (Member) can\'t manage team plugins and skills'));
    expect(await skillIn(member, 'team', 'space-chain')).toEqual(before);
    expect(parse((await call(admin, 'skills.update', { scope: 'team', update: change })).text)).toMatchObject({ status: 'ok' });
    const after = { ...before, enabled: !before.enabled, revision: before.revision + 1 };
    expect(await skillIn(member, 'team', 'space-chain')).toEqual(after);
    // The list every workspace's agents read (`runtime-services.ts` `enabledSkills`), the Admin's own untouched.
    expect((await teamSkills(env, env.ACCOUNT_ID).list()).find((skill) => skill.id === 'space-chain')).toMatchObject({ enabled: after.enabled, revision: after.revision });
    expect((await skillIn(admin, 'personal', 'space-chain')).revision).toBe(1);
  });

  it('lets Owners and Admins set and delete a team value, which every project inherits, and refuses a Member, a project\'s Lead included', async () => {
    const owner = await account();
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    const admin = await person('admin');
    const lead = await person('member');
    const projects = env.USER_PROJECTS.getByName(owner.userId);
    await projects.putProjectMember({ projectId, principalId: lead.principalId, roleId: 'lead', joinedVia: 'direct', addedBy: owner.userId });
    expect(parse((await call(admin, 'configuration.values.put', { scope: 'global', name: 'REGION', value: 'west' })).text)).toMatchObject({ status: 'ok', value: { global: { REGION: 'west' } } });
    const forbidden = refusal('Your team role (Member) can\'t manage team secrets');
    for (const target of [{}, { projectId }]) {
      expect(await call(lead, 'configuration.values.put', { scope: 'global', ...target, name: 'REGION', value: 'east' })).toEqual(forbidden);
      expect(await call(lead, 'configuration.values.delete', { scope: 'global', ...target, name: 'REGION' })).toEqual(forbidden);
    }
    expect(await call(lead, 'environment.putValue', { spaceId, scope: 'global', name: 'REGION', value: 'east' })).toEqual(forbidden);
    expect(await call(lead, 'environment.deleteValue', { spaceId, scope: 'global', name: 'REGION' })).toEqual(forbidden);
    expect(await projects.getEnvironmentValues()).toEqual({ REGION: 'west' });
    // The project's own value stays its Lead's.
    expect(parse((await call(lead, 'configuration.values.put', { scope: 'project', projectId, name: 'REGION', value: 'north' })).text)).toMatchObject({ status: 'ok', value: { project: { REGION: 'north' } } });
  });

  it('lets a Member read the inference profiles and choose their own models, and only Owners and Admins change the profiles', async () => {
    const owner = await account();
    const { projectId } = await inspectorWorkspace(owner.userId);
    const member = await person('member');
    const admin = await person('admin');
    const form = { settings: { enabledModels: ['anthropic/*'], modelRoles: { default: 'anthropic/claude-opus-5-5' } }, roleNotes: {}, ownModels: true };
    const changes: Array<[string, unknown]> = [
      ['inference.profile.create', { name: 'Shop', form, projectIds: [] }], ['inference.profile.save', { profileId: 'default', expectedRevision: 0, name: 'Mine', form }],
      ['inference.profile.default', { profileId: 'default' }], ['inference.profile.project', { projectId, profileId: null, expectedRevision: 0 }],
      ['inference.role.change', { profileId: 'default', expectedRevision: 0, role: 'writer', to: null }], ['inference.assistant.set', { profileId: null, model: null }],
    ];
    for (const [path, input] of changes) expect(await call(member, path, input), path).toEqual(refusal('Your team role (Member) can\'t edit inference profiles'));
    const Team = z.object({ status: z.literal('ok'), value: z.object({ defaultProfileId: z.string(), profiles: z.array(z.object({ id: z.string(), name: z.string(), revision: z.number() })), assignments: z.array(z.object({ projectId: z.string(), profileId: z.string(), followsDefault: z.boolean() })) }) });
    const team = async (reader: { request: (envelope: unknown) => Request }) => Team.parse(parse((await call(reader, 'inference.team')).text)).value;
    expect((await team(member)).profiles.map(({ name }) => name)).toEqual(['Default']);

    const made = z.object({ status: z.literal('ok'), value: z.object({ profileId: z.string() }) }).parse(parse((await call(admin, 'inference.profile.create', { name: 'Shop', form, projectIds: [projectId] })).text)).value.profileId;
    expect(parse((await call(admin, 'inference.profile.create', { name: 'shop', form, projectIds: [] })).text)).toMatchObject({ status: 'error', error: { data: { message: 'Another inference profile has that name.' } } });
    expect((await team(member)).assignments).toContainEqual({ projectId, profileId: made, followsDefault: false });
    expect(parse((await call(owner, 'inference.profile.default', { profileId: made })).text)).toMatchObject({ status: 'ok', value: { defaultProfileId: made } });
    expect(parse((await call(owner, 'inference.delete', { profileId: made, expectedRevision: 0 })).text)).toMatchObject({ status: 'error' });

    const choice = { projectId, role: 'default', model: 'anthropic/claude-haiku-4-5' };
    expect(parse((await call(member, 'personal.models.set', choice)).text)).toMatchObject({ status: 'ok', value: { choices: [choice] } });
    expect(parse((await call(admin, 'personal.models.list')).text)).toMatchObject({ status: 'ok', value: { choices: [] } });
    expect(parse((await call(member, 'personal.models.set', { ...choice, model: null })).text)).toMatchObject({ status: 'ok', value: { choices: [] } });
  });

  it('changes the automations that start with a role when it is renamed or deleted, and names the projects it could not reach', async () => {
    const owner = await account();
    const { projectId } = await inspectorWorkspace(owner.userId, 'https://github.com/crumbco/oven-ops');
    const form = { settings: { enabledModels: ['anthropic/*'], modelRoles: { default: 'anthropic/claude-opus-5-5', writer: 'anthropic/claude-sonnet-5' } }, roleNotes: { writer: 'When writing.' }, ownModels: true };
    const Saved = z.object({ status: z.literal('ok'), value: z.object({ profiles: z.array(z.object({ id: z.string(), revision: z.number() })) }) });
    const { revision } = Saved.parse(parse((await call(owner, 'inference.team')).text)).value.profiles[0]!;
    Saved.parse(parse((await call(owner, 'inference.profile.save', { profileId: 'default', expectedRevision: revision, name: 'Default', form })).text));
    const automations = env.PROJECT_AUTOMATIONS.getByName(`${owner.userId}:${projectId}`);
    const created = await automations.create({ projectId, by: { principalId: owner.userId, name: 'Maya' }, draft: { name: 'Menu notes', enabled: true, trigger: { kind: 'github', events: [{ event: 'issues', actions: ['labeled'] }] }, conditions: [], action: { kind: 'startWorkspace', mode: 'code', role: 'writer', instruction: 'Write the notes.' } } });
    expect(created.status).toBe('ok');
    const role = async () => (await automations.list(projectId)).automations.map(({ action }) => action.kind === 'startWorkspace' ? action.role ?? null : undefined);
    expect(parse((await call(owner, 'inference.role.change', { profileId: 'default', expectedRevision: revision + 1, role: 'writer', to: 'menu-writer' })).text)).toMatchObject({ status: 'ok', value: { automations: 1, missed: [] } });
    expect(await role()).toEqual(['menu-writer']);
    const unreachable = vi.spyOn(ProjectAutomationsDO.prototype, 'renameRole').mockRejectedValue(new Error('overloaded'));
    expect(parse((await call(owner, 'inference.role.change', { profileId: 'default', expectedRevision: revision + 2, role: 'menu-writer', to: 'scribe' })).text)).toMatchObject({ status: 'ok', value: { automations: 0, missed: [projectId] } });
    unreachable.mockRestore();
    expect(await automations.renameRole({ projectId, role: 'menu-writer', to: null })).toBe(1);
    expect(await role()).toEqual([null]);
  });

  it('keeps a Member\'s own provider accounts theirs: another person never sees them, team listings leave them out, and the team still signs in subscriptions', async () => {
    const owner = await account();
    const member = await person('member');
    const admin = await person('admin');
    const openai = (text: string) => z.object({ status: z.literal('ok'), value: z.object({ providers: z.array(z.object({ id: z.string(), hasAuth: z.boolean(), accounts: z.array(z.object({ id: z.string() })) })) }) })
      .parse(parse(text)).value.providers.find((provider) => provider.id === 'openai')!;
    const key = 'sk-member-own-key';
    const saved = await call(member, 'personal.providers.apiKey.set', { providerId: 'openai', key });
    expect(saved.text).not.toContain(key);
    expect(parse(saved.text)).toMatchObject({ status: 'ok', value: { provider: { id: 'openai', hasAuth: true } } });
    expect(openai((await call(member, 'personal.providers.list')).text)).toMatchObject({ hasAuth: true, accounts: [{}] });

    expect(openai((await call(admin, 'personal.providers.list')).text)).toEqual({ id: 'openai', hasAuth: false, accounts: [] });
    expect(parse((await call(admin, 'providers.list', { profileId: personalCredentialsId(member.principalId) })).text)).toMatchObject({ status: 'error' });
    expect(openai((await call(owner, 'providers.list', { profileId: 'default' })).text)).toEqual({ id: 'openai', hasAuth: false, accounts: [] });

    expect(parse((await call(owner, 'providers.login.start', { profileId: 'default', providerId: 'anthropic' })).text)).toMatchObject({ status: 'ok', value: { flowId: expect.any(String) } });
    expect(parse((await call(member, 'personal.providers.login.start', { providerId: 'anthropic' })).text)).toMatchObject({ status: 'ok', value: { flowId: expect.any(String) } });
    // A sign-in naming an account row ("Sign in again") is refused when the row is not a connected sign-in of that provider.
    const gone = { status: 'error', error: { data: { message: 'That account is no longer connected. Use Add account to sign in.' } } };
    expect(parse((await call(owner, 'providers.login.start', { profileId: 'default', providerId: 'anthropic', accountId: '999' })).text)).toMatchObject(gone);
    const ownKey = openai((await call(member, 'personal.providers.list')).text).accounts[0]!.id;
    expect(parse((await call(member, 'personal.providers.login.start', { providerId: 'anthropic', accountId: ownKey })).text)).toMatchObject(gone);
  });

  it('turns on GitSpace credits for an Owner or Admin only while the platform offers them, never under My inference, and reads the credits view through the platform', async () => {
    const owner = await account();
    const admin = await person('admin');
    const member = await person('member');
    const notOffered = creditRefusalSentence({ kind: 'not-offered' });
    const failure = (text: string) => z.object({ status: z.literal('error'), error: z.object({ data: z.object({ message: z.string() }) }) }).parse(parse(text)).error.data.message;
    const statePath = `${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`;
    const creditsPath = `${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/credits`;

    // The platform offers nothing and has no /credits route.
    network.use(http.get(creditsPath, () => new HttpResponse(null, { status: 404 })));
    expect(await call(member, 'providers.credits.enable', { profileId: 'default' })).toEqual(refusal('Your team role (Member) can\'t edit inference profiles'));
    expect(failure((await call(admin, 'providers.credits.enable', { profileId: 'default' })).text)).toBe(notOffered);
    expect(parse((await call(member, 'credits.view')).text)).toMatchObject({ status: 'ok', value: { offered: false, reason: notOffered, view: null } });

    // The platform offers credits.
    network.use(http.get(statePath, () => HttpResponse.json({ control: { status: 'active' }, deployment: { active: 'test-inference-worker' }, credits: { gateway: 'test-gateway' } })));
    await runInDurableObject(env.ACCOUNT_STATE.get(env.ACCOUNT_STATE.idFromName('account')), async (_instance, state) => { await state.storage.delete('platform-authority'); });
    // A platform that offers credits but predates the /credits route offers no view.
    expect(parse((await call(member, 'credits.view')).text)).toMatchObject({ status: 'ok', value: { offered: false, reason: notOffered, view: null } });
    expect(failure((await call(owner, 'providers.credits.enable', { profileId: personalCredentialsId(owner.userId) })).text)).toBe('GitSpace credits pay for the team, so they go in a team profile, not among your own connections.');
    expect(failure((await call(member, 'personal.providers.apiKey.set', { providerId: 'gitspace', key: 'gitspace-credits' })).text)).toBe('This provider does not accept API-key credentials');
    expect(parse((await call(admin, 'providers.credits.enable', { profileId: 'default' })).text))
      .toMatchObject({ status: 'ok', value: { provider: { id: 'gitspace', name: 'GitSpace', hasAuth: true, credits: { offered: true, reason: null }, accounts: [{ type: 'api_key', disabled: false }] } } });

    const view = {
      account: { status: 'active', balanceMicros: 4_200_000, reservedMicros: 0, quarantineReason: null },
      allowance: { amountMicros: 5_000_000, period: 'month', leftMicros: 3_000_000, endsAt: '2027-01-01T00:00:00.000Z' },
      caps: [{ window: 'chat-day', capMicros: 20_000_000, usedMicros: 1_000_000, resetsAt: '2026-12-03T00:00:00.000Z' }],
      spend: [{ service: 'chat', model: 'claude-haiku-5-5', micros: 2_000_000 }],
      since: '2026-11-02T00:00:00.000Z',
    };
    network.use(http.get(creditsPath, ({ request }) => request.headers.get('authorization') === `Bearer ${env.PLATFORM_TOKEN}` ? HttpResponse.json(view) : new HttpResponse(null, { status: 401 })));
    expect(parse((await call(member, 'credits.view')).text)).toMatchObject({ status: 'ok', value: { offered: true, reason: null, view } });
  });

  it('refuses a Member\'s API client as it refuses the Member, and an account client without account.admin by its device', async () => {
    const memberClient = await person('member', ['rpc.read', 'rpc.write', 'account.admin'], 'client');
    expect(await call(memberClient, 'inference.create', { name: 'Gated', sourceProfileId: null })).toEqual(refusal('Your team role (Member) can\'t edit inference profiles'));
    const ownerClient = await account(['rpc.read', 'rpc.write'], 'client');
    expect(await call(ownerClient, 'github.app.rotateKey', {})).toEqual({ status: 403, text: JSON.stringify({ error: { code: 'RPC_FORBIDDEN', message: 'github.app.rotateKey requires team-scoped account.admin' } }) });
  });

  it('lists and revokes only a Member\'s own devices; an Admin manages everyone\'s but an Owner\'s', async () => {
    const owner = await account();
    const admin = await person('admin');
    const member = await person('member');
    // Each device as `deviceId → principalId`: whose it is goes with it, so a page shows only its viewer's.
    const listed = async (fixture: { request: (envelope: unknown) => Request }) => {
      const result = z.object({ status: z.literal('ok'), value: z.array(z.object({ deviceId: z.string(), principalId: z.string() })) }).parse(parse((await call(fixture, 'devices.list')).text));
      return result.value.map((device) => `${device.deviceId} → ${device.principalId}`);
    };
    const ownerDevice = `${owner.deviceId} → ${env.ACCOUNT_ID}`, adminDevice = `${admin.deviceId} → ${admin.principalId}`, memberDevice = `${member.deviceId} → ${member.principalId}`;
    expect(await listed(member)).toEqual([memberDevice]);
    expect(await listed(admin)).toEqual(expect.arrayContaining([ownerDevice, adminDevice, memberDevice]));
    expect(await listed(owner)).toEqual(expect.arrayContaining([ownerDevice, adminDevice, memberDevice]));

    const revoke = async (fixture: { request: (envelope: unknown) => Request }, deviceId: string) => (await call(fixture, 'devices.revoke', { deviceId })).text;
    expect(await revoke(member, admin.deviceId)).toContain('Your team role (Member) can\'t manage the team');
    expect(await revoke(member, owner.deviceId)).toContain('Your team role (Member) can\'t change Owners');
    expect(await revoke(admin, owner.deviceId)).toContain('Your team role (Admin) can\'t change Owners');
    expect(parse(await revoke(admin, member.deviceId))).toMatchObject({ status: 'ok', value: { deviceId: member.deviceId } });
    const second = await person('member');
    expect(parse(await revoke(second, second.deviceId))).toMatchObject({ status: 'ok', value: { deviceId: second.deviceId } });
    expect(parse(await revoke(owner, admin.deviceId))).toMatchObject({ status: 'ok', value: { deviceId: admin.deviceId } });
  });

  it('lists a Member the storage incidents of their projects\' objects and their own, an Admin and the Owner every one, and refuses a Member an inspection', async () => {
    const owner = await account();
    const admin = await person('admin');
    const member = await person('member');
    const other = await person('member');
    const [projectA, projectB, spaceA, spaceB] = ['project-a', 'project-b', 'space-a', 'space-b'].map((name) => `${name}-${crypto.randomUUID()}`);
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    await index.putWorkspaceLocation(spaceA, projectA);
    await index.putWorkspaceLocation(spaceB, projectB);
    await runInDurableObject(index, (_instance, state) => {
      for (const [projectId, principalId] of [[projectA, member.principalId], [projectB, other.principalId]]) {
        state.storage.sql.exec("INSERT INTO project_members(project_id,principal_id,role_id,joined_via,added_by,added_at) VALUES(?,?,'contributor','direct',?,?)", projectId, principalId, env.ACCOUNT_ID, new Date().toISOString());
      }
    });
    const contextB = spaceContextName(env, env.ACCOUNT_ID, projectB, spaceB);
    const objects = {
      spaceA: env.SPACE_AUTHORITY.idFromName(`${env.ACCOUNT_ID}:${spaceA}`).toString(),
      chatterA: env.PROJECT_CHATTER.idFromName(`${env.ACCOUNT_ID}:${projectA}`).toString(),
      spaceB: env.SPACE_AUTHORITY.idFromName(`${env.ACCOUNT_ID}:${spaceB}`).toString(),
      contextB: env.SPACE_CONTEXT.idFromName(contextB).toString(),
      catalog: env.FLEET_CATALOG.idFromName(env.ACCOUNT_ID).toString(),
      teamSkills: env.USER_SKILLS.idFromName(env.ACCOUNT_ID).toString(),
      memberSkills: env.USER_SKILLS.idFromName(member.principalId).toString(),
      otherSettings: env.USER_SETTINGS.idFromName(other.principalId).toString(),
      unplaced: env.SPACE_AUTHORITY.idFromName(`${env.ACCOUNT_ID}:unplaced-${crypto.randomUUID()}`).toString(),
    };
    // The watchdog records by id alone; an object that quarantines itself sends its name.
    const names = new Map([['contextB', contextB], ['catalog', env.ACCOUNT_ID]]);
    const state = env.ACCOUNT_STATE.getByName('account');
    for (const [key, objectId] of Object.entries(objects)) {
      await state.recordStorageIncident({ objectId, className: key, name: names.get(key) ?? null, kind: 'alert', reason: 'rows written', at: new Date().toISOString() });
    }
    const recorded = new Set(Object.values(objects));
    const listed = async (caller: { request: (envelope: unknown) => Request }) => z.array(z.object({ objectId: z.string(), className: z.string(), name: z.string().nullable() })).parse(parse((await call(caller, 'storageIncidents.list')).text).value)
      .filter((incident) => recorded.has(incident.objectId)).map((incident) => incident.className).sort();
    expect(await listed(member)).toEqual(['chatterA', 'memberSkills', 'spaceA']);
    expect(await listed(other)).toEqual(['contextB', 'otherSettings', 'spaceB']);
    expect(await listed(admin)).toEqual(Object.keys(objects).sort());
    expect(await listed(owner)).toEqual(Object.keys(objects).sort());
    // What a Member is shown is named as an Owner's is.
    expect(parse((await call(member, 'storageIncidents.list')).text).value).toContainEqual(expect.objectContaining({ objectId: objects.spaceA, name: `${env.ACCOUNT_ID}:${spaceA}` }));

    const inspect = { objectId: objects.spaceA };
    expect(await call(member, 'storageIncidents.inspect', inspect)).toEqual(refusal('Your team role (Member) can\'t manage team machines and browsers'));
    expect((await call(admin, 'storageIncidents.inspect', inspect)).text).not.toContain('ACCOUNT_ROLE_FORBIDDEN');
    expect((await call(owner, 'storageIncidents.inspect', inspect)).text).not.toContain('ACCOUNT_ROLE_FORBIDDEN');
  });

  it('lists a Member how long saves take in their projects\' workspaces only, the slowest first, and reads one\'s last saves', async () => {
    const owner = await account();
    const member = await person('member');
    const [projectA, projectB] = [(await inspectorWorkspace(owner.userId)).projectId, (await inspectorWorkspace(owner.userId)).projectId];
    const [quick, slow, hidden] = ['quick', 'slow', 'hidden'].map((name) => `${name}-${crypto.randomUUID()}`);
    if (!quick || !slow || !hidden) throw new Error('No names');
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    for (const [workspaceId, projectId] of [[quick, projectA], [slow, projectA], [hidden, projectB]] satisfies [string, string][]) await index.putWorkspaceLocation(workspaceId, projectId);
    await runInDurableObject(index, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO project_members(project_id,principal_id,role_id,joined_via,added_by,added_at) VALUES(?,?,'contributor','direct',?,?)", projectA, member.principalId, env.ACCOUNT_ID, new Date().toISOString());
    });
    const state = env.ACCOUNT_STATE.getByName('account');
    const speed = { at: new Date().toISOString(), slowestMs: 30_000, saves: 5 };
    await state.recordSaveSpeed({ ...speed, projectId: projectA, workspaceId: quick, medianMs: 9_000, slow: false });
    await state.recordSaveSpeed({ ...speed, projectId: projectA, workspaceId: slow, medianMs: 24_000, slow: true });
    await state.recordSaveSpeed({ ...speed, projectId: projectB, workspaceId: hidden, medianMs: 25_000, slow: true });
    // A newer report takes the older one's place; one from more than a week ago is gone.
    await state.recordSaveSpeed({ ...speed, projectId: projectA, workspaceId: quick, medianMs: 1_000, slow: false });
    await state.recordSaveSpeed({ ...speed, projectId: projectA, workspaceId: `old-${quick}`, medianMs: 1_000, slow: false, at: new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString() });
    const mine = new Set([quick, slow, hidden, `old-${quick}`]);
    const listed = async (caller: { request: (envelope: unknown) => Request }) => z.array(z.object({ workspaceId: z.string(), medianMs: z.number(), slow: z.boolean() })).parse(parse((await call(caller, 'workspace.saves.list')).text).value)
      .filter((item) => mine.has(item.workspaceId)).map((item) => [item.workspaceId, item.medianMs, item.slow]);
    expect(await listed(member)).toEqual([[slow, 24_000, true], [quick, 1_000, false]]);
    expect(await listed(owner)).toEqual([[hidden, 25_000, true], [slow, 24_000, true], [quick, 1_000, false]]);

    const save = { at: '2026-12-27T08:00:00.000Z', by: 'machine', ok: true, totalMs: 900, steps: [{ step: 'verify', ms: 900, artifacts: 700, blocked: 100, others: { 'code search': 300 } }] };
    const read = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeSaveTimes').mockReturnValue([{ ...save, by: 'machine' }]);
    expect(parse((await call(member, 'workspace.saves.read', { workspaceId: slow })).text)).toMatchObject({ status: 'ok', value: [save] });
    expect(read).toHaveBeenCalledTimes(1);
    expect((await call(member, 'workspace.saves.read', { workspaceId: hidden })).text).not.toContain('totalMs');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('lets a second Admin change a team plugin and a Lead turn it on in their project, never through anyone\'s own plugins', async () => {
    const owner = await account();
    const { projectId } = await inspectorWorkspace(owner.userId);
    const admin = await person('admin');
    const lead = await person('member');
    await env.USER_PROJECTS.getByName(owner.userId).putProjectMember({ projectId, principalId: lead.principalId, roleId: 'lead', joinedVia: 'direct', addedBy: owner.userId });
    const draft = { id: 'ledger', label: 'Ledger', enabled: false, target: { kind: 'workspace' }, transport: { type: 'http', url: 'https://ledger.example/mcp', headers: [] }, timeoutMs: 5_000 };
    const result = async (fixture: { request: (envelope: unknown) => Request }, path: string, input: unknown = {}) => parse((await call(fixture, path, input)).text);
    const listed = async (fixture: { request: (envelope: unknown) => Request }) => z.object({ status: z.literal('ok'), value: z.array(z.object({ id: z.string(), scope: z.string() })) })
      .parse(await result(fixture, 'mcp.connections.list')).value.map((connection) => `${connection.scope}:${connection.id}`);

    expect(await result(owner, 'mcp.connections.create', { scope: 'team', connection: draft })).toMatchObject({ status: 'ok', value: { id: 'ledger', scope: 'team', principalId: owner.userId, revision: 1 } });
    expect(await result(admin, 'mcp.connections.update', { scope: 'team', connectionId: 'ledger', expectedRevision: 1, connection: { ...draft, label: 'Ledger CRM' } }))
      .toMatchObject({ status: 'ok', value: { id: 'ledger', scope: 'team', principalId: owner.userId, label: 'Ledger CRM', revision: 2 } });
    expect(await call(lead, 'mcp.connections.update', { scope: 'team', connectionId: 'ledger', expectedRevision: 2, connection: draft })).toEqual(refusal('Your team role (Member) can\'t manage team plugins and skills'));
    expect(await call(lead, 'mcp.connections.delete', { scope: 'team', connectionId: 'ledger', expectedRevision: 2 })).toEqual(refusal('Your team role (Member) can\'t manage team plugins and skills'));

    // The Lead sees the team's plugin and turns it on in their project with no account action.
    expect(await listed(lead)).toEqual(['team:ledger']);
    expect(await result(lead, 'mcp.grants.put', { projectId, connectionId: 'ledger', enabled: true, projectSpaceEnabled: false, workspacesEnabled: true, expectedRevision: 0 }))
      .toMatchObject({ status: 'ok', value: { projectId, connectionId: 'ledger', workspacesEnabled: true, createdBy: lead.principalId } });

    // Each person's own plugins are theirs alone, the Owner's too, and an own plugin's procedures never reach the team's.
    expect(await result(lead, 'mcp.connections.create', { scope: 'personal', connection: { ...draft, id: 'leads-ledger' } })).toMatchObject({ status: 'ok', value: { scope: 'personal', principalId: lead.principalId } });
    expect(await result(owner, 'mcp.connections.create', { scope: 'personal', connection: { ...draft, id: 'owners-ledger' } })).toMatchObject({ status: 'ok', value: { scope: 'personal', principalId: owner.userId } });
    expect(await listed(lead)).toEqual(['personal:leads-ledger', 'team:ledger']);
    expect(await listed(admin)).toEqual(['team:ledger']);
    expect(await listed(owner)).toEqual(['personal:owners-ledger', 'team:ledger']);
    expect(await result(owner, 'mcp.connections.delete', { scope: 'personal', connectionId: 'ledger', expectedRevision: 2 })).toMatchObject({ status: 'error', error: { _tag: 'gitspace/mcp-not-found', data: { id: 'ledger' } } });
    expect(await result(admin, 'mcp.connections.delete', { scope: 'team', connectionId: 'owners-ledger', expectedRevision: 1 })).toMatchObject({ status: 'error', error: { _tag: 'gitspace/mcp-not-found', data: { id: 'owners-ledger' } } });
    expect(await result(admin, 'mcp.connections.delete', { scope: 'team', connectionId: 'ledger', expectedRevision: 2 })).toMatchObject({ status: 'ok', value: { deleted: true } });
  });

  it('tests a draft server on its machine: the team’s on a team machine by an Owner or Admin, your own on yours, refusing offline machines and old releases', async () => {
    const owner = await account();
    const lead = await person('member');
    const catalog = env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
    const machine = async (label: string, options: { owner?: string; state?: 'online' | 'offline'; features?: string[] } = {}) => {
      const id = `${label}-${crypto.randomUUID().slice(0, 8)}`;
      await catalog.putMachine({ id, label, kind: 'physical', provider: 'physical', state: options.state ?? 'online', desiredState: 'online', rpcEndpoint: null, notes: '', lifecycleRevision: 1, operationId: null, error: null, ...(options.owner === undefined ? {} : { owner: options.owner }) });
      await env.TENANT_RELEASES.getByName(env.ACCOUNT_ID).machineProtocol(id, { version: null, platform: 'linux-x64', features: options.features ?? [MCP_TEST_FEATURE] });
      return id;
    };
    const [team, leads, away, old] = await Promise.all([machine('ledger-cloud-2'), machine('rinas-mac', { owner: lead.principalId }), machine('ledger-away', { state: 'offline' }), machine('ledger-old', { features: [] })]);
    const draft = (machineId: string) => ({ id: 'ledger', label: 'Ledger', enabled: true, target: { kind: 'machine', machineId }, transport: { type: 'stdio', command: '/usr/local/bin/ledger-mcp', args: [], cwd: null, environment: [] }, timeoutMs: 5_000 });
    const test = async (fixture: { request: (envelope: unknown) => Request }, scope: 'team' | 'personal', machineId: string) => parse((await call(fixture, 'mcp.connections.test', { scope, connection: draft(machineId) })).text);
    const refused = (message: string) => ({ status: 'error', error: { data: { message } } });

    expect(await call(lead, 'mcp.connections.test', { scope: 'team', connection: draft(team) })).toEqual(refusal('Your team role (Member) can\'t manage team plugins and skills'));
    expect(await test(lead, 'personal', team)).toMatchObject(refused('ledger-cloud-2 isn’t yours: a server of your own runs on one of your machines'));
    expect(await test(owner, 'team', leads)).toMatchObject(refused('rinas-mac isn’t a team machine: a team server runs on a team machine'));
    expect(await test(owner, 'team', away)).toMatchObject({ status: 'error', error: { _tag: 'gitspace/mcp-host-offline', data: { machineId: away, reason: 'Unavailable: ledger-away is offline' } } });
    expect(await test(owner, 'team', old)).toMatchObject(refused('ledger-old runs a GitSpace release that can’t test servers: update it, then test again'));
    // Passing every check, the test goes to the relay, which has no tunnel to rinas-mac here; it is held only meanwhile.
    expect(await test(lead, 'personal', leads)).toMatchObject({ status: 'error', error: { data: { operation: 'testConnection' } } });
    expect(await runInDurableObject(env.USER_MCP_CONNECTIONS.getByName(env.ACCOUNT_ID), (_instance, state) => state.storage.sql.exec<{ held: number }>('SELECT COUNT(*) AS held FROM mcp_connection_tests').one().held)).toBe(0);
  });

  it('saves a server that takes values kept on its machine only when that machine’s release keeps them, on create and on update', async () => {
    const owner = await account();
    const catalog = env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
    const machine = async (label: string, features: string[]) => {
      const id = `${label}-${crypto.randomUUID().slice(0, 8)}`;
      await catalog.putMachine({ id, label, kind: 'physical', provider: 'physical', state: 'online', desiredState: 'online', rpcEndpoint: null, notes: '', lifecycleRevision: 1, operationId: null, error: null });
      await env.TENANT_RELEASES.getByName(env.ACCOUNT_ID).machineProtocol(id, { version: null, platform: 'linux-x64', features });
      return id;
    };
    const [current, old] = await Promise.all([machine('ledger-cloud-2', [MCP_MACHINE_ENV_FEATURE]), machine('ledger-old', [MCP_TEST_FEATURE])]);
    const draft = (id: string, machineId: string, source: 'machine' | 'project') => ({ id, label: 'Ledger', enabled: true, target: { kind: 'machine', machineId }, timeoutMs: 5_000,
      transport: { type: 'stdio', command: '/usr/local/bin/ledger-mcp', args: [], cwd: null, environment: source === 'machine' ? [{ name: 'LEDGER_KEY', secret: { source, name: 'LEDGER_KEY' } }] : [] } });
    const answer = async (path: string, input: unknown) => parse((await call(owner, path, input)).text);
    const refused = { status: 'error', error: { data: { message: 'ledger-old runs a GitSpace release that can’t keep values on the machine: update it, then save again' } } };

    expect(await answer('mcp.connections.create', { scope: 'team', connection: draft('ledger-a', old, 'machine') })).toMatchObject(refused);
    expect(await answer('mcp.connections.create', { scope: 'team', connection: draft('ledger-b', current, 'machine') })).toMatchObject({ status: 'ok', value: { id: 'ledger-b' } });
    expect(await answer('mcp.connections.create', { scope: 'team', connection: draft('ledger-c', old, 'project') })).toMatchObject({ status: 'ok', value: { id: 'ledger-c' } });
    expect(await answer('mcp.connections.update', { scope: 'team', connectionId: 'ledger-c', expectedRevision: 1, connection: draft('ledger-c', old, 'machine') })).toMatchObject(refused);
    // The wizard learns which machines keep values from the deployment status.
    expect(await answer('deployment.status', {})).toMatchObject({ status: 'ok', value: { machineFeatures: { [current]: [MCP_MACHINE_ENV_FEATURE], [old]: [MCP_TEST_FEATURE] } } });
  });
});

describe('project actions by project role', () => {
  const capabilities: DeviceCapability[] = ['rpc.read', 'rpc.write', 'session.prompt'];
  /** A browser of a Member who holds `roleId` in each listed project. */
  async function member(roles: Array<[projectId: string, roleId: string]>, accountRole: 'member' | 'admin' = 'member') {
    const fixture = await account(capabilities);
    const principalId = `p-${crypto.randomUUID()}`;
    await actAs(fixture.deviceId, principalId, accountRole);
    for (const [projectId, roleId] of roles) await env.USER_PROJECTS.getByName(fixture.userId).putProjectMember({ projectId, principalId, roleId, joinedVia: 'direct', addedBy: fixture.userId });
    return { ...fixture, principalId };
  }
  /** Gives each of `principalIds` the handle of `workspaceId`, so their calls reach past it to the role checks. */
  const hold = async (workspaceId: string, principalIds: readonly string[]) => {
    for (const principalId of principalIds) await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).assignHandle({ workspaceId, principalId, by: env.ACCOUNT_ID });
  };
  const send = async (fixture: { request: (envelope: unknown) => Request }, envelope: unknown) => {
    const response = await SELF.fetch(fixture.request(envelope));
    return { status: response.status, text: await response.text() };
  };
  const call = (fixture: { request: (envelope: unknown) => Request }, path: string, input: unknown) => send(fixture, single(path, input));
  const refusal = (message: string) => ({ status: 403, text: JSON.stringify({ error: { code: 'PROJECT_ROLE_FORBIDDEN', message } }) });
  const name = (projectId: string) => `Saved inspection ${projectId}`;

  it('lets anyone in a project turn their own plugin on there and nothing of the team’s, which is a Lead’s', async () => {
    const owner = await account(capabilities);
    const { projectId } = await inspectorWorkspace(owner.userId);
    const [viewer, lead] = await Promise.all(['viewer', 'lead'].map((roleId) => member([[projectId, roleId]])));
    const outsider = await member([]);
    const value = async (fixture: { request: (envelope: unknown) => Request }, path: string, input: unknown) => parse((await call(fixture, path, input)).text);
    const draft = (id: string) => ({ id, label: id, enabled: true, target: { kind: 'workspace' }, transport: { type: 'stdio', command: '/usr/local/bin/tracker-mcp', args: [], cwd: null, environment: [] }, timeoutMs: 5_000 });
    await value(owner, 'mcp.connections.create', { scope: 'team', connection: draft('team-tracker') });
    for (const person of [viewer, outsider]) await value(person, 'mcp.connections.create', { scope: 'personal', connection: draft('own-tracker') });
    const put = (connectionId: string, scope?: 'personal' | 'team') => ({ projectId, connectionId, enabled: true, projectSpaceEnabled: false, workspacesEnabled: true, expectedRevision: 0, ...(scope ? { scope } : {}) });
    expect(await value(viewer, 'mcp.grants.put', put('own-tracker', 'personal'))).toMatchObject({ status: 'ok', value: { connectionId: 'own-tracker', workspacesEnabled: true, createdBy: viewer.principalId } });
    expect(await value(viewer, 'mcp.grants.own', { projectId })).toMatchObject({ status: 'ok', value: [{ connectionId: 'own-tracker' }] });
    // Saying it is their own finds no team plugin, and saying nothing or the team's takes the role.
    expect(await value(viewer, 'mcp.grants.put', put('team-tracker', 'personal'))).toMatchObject({ status: 'error', error: { _tag: 'gitspace/mcp-not-found' } });
    const refused = refusal(`Your project role in ${name(projectId)} (Viewer) can't turn the team’s plugins and skills on or off`);
    for (const input of [put('team-tracker', 'team'), put('team-tracker')]) expect(await call(viewer, 'mcp.grants.put', input)).toEqual(refused);
    expect(await call(outsider, 'mcp.grants.put', put('own-tracker', 'personal'))).toMatchObject({ status: 403, text: expect.stringContaining('NOT_IN_PROJECT') });
    expect(await value(lead, 'mcp.grants.put', put('team-tracker', 'team'))).toMatchObject({ status: 'ok' });
    // Whose own plugins are on is told to nobody else.
    expect(z.object({ value: z.array(z.object({ connectionId: z.string() })) }).parse(await value(lead, 'mcp.grants.list', { projectId })).value.map(({ connectionId }) => connectionId)).toEqual(['team-tracker']);
  });

  it('lets Owners and Admins write team skills, a Lead turn one on in their project only, and everyone write their own', async () => {
    const owner = await account(capabilities);
    const [{ projectId }, { projectId: elsewhere }] = [await inspectorWorkspace(owner.userId), await inspectorWorkspace(owner.userId)];
    const [engineer, lead] = await Promise.all(['engineer', 'lead'].map((roleId) => member([[projectId, roleId]])));
    const admin = await member([], 'admin');
    const value = async (fixture: { request: (envelope: unknown) => Request }, path: string, input: unknown) => parse((await call(fixture, path, input)).text);
    const id = `oven-${crypto.randomUUID().slice(0, 8)}`, off = { projectSpaceEnabled: false, workspacesEnabled: false }, both = { projectSpaceEnabled: true, workspacesEnabled: true };
    const written = { id, description: 'When reading fault codes.', text: '# Fault codes', standard: off, assignments: [] };
    const team = JSON.stringify({ error: { code: 'ACCOUNT_ROLE_FORBIDDEN', message: 'Your team role (Member) can\'t manage team plugins and skills' } });
    expect(await call(lead, 'skills.create', { scope: 'team', ...written })).toEqual({ status: 403, text: team });
    expect(await value(admin, 'skills.create', { scope: 'team', ...written })).toMatchObject({ status: 'ok', value: { id, revision: 1, written: { by: admin.principalId } } });
    for (const [path, more] of [['skills.edit', { description: 'x', text: 'x' }], ['skills.configure', { enabled: true, standard: both, assignments: [], offered: true }], ['skills.delete', {}]] as const) {
      expect(await call(lead, path, { scope: 'team', id, expectedRevision: 1, ...more }), path).toEqual({ status: 403, text: team });
    }
    expect(await value(engineer, 'skills.read', { scope: 'team', id })).toMatchObject({ status: 'ok', value: { text: '# Fault codes' } });

    const assign = (project: string) => ({ projectId: project, id, expectedRevision: 1, place: both });
    expect(await call(engineer, 'skills.assign', assign(projectId))).toEqual(refusal(`Your project role in ${name(projectId)} (Engineer) can't turn the team’s plugins and skills on or off`));
    expect(await call(lead, 'skills.assign', assign(elsewhere))).toMatchObject({ status: 403, text: expect.stringContaining('NOT_IN_PROJECT') });
    expect(await value(lead, 'skills.assign', assign(projectId))).toMatchObject({ status: 'ok', value: { standard: off, assignments: [{ projectId, ...both }], revision: 2 } });

    // The same name in a person's own list is theirs, and nobody else's list shows it.
    expect(await value(engineer, 'skills.create', { scope: 'personal', ...written, text: 'Mine' })).toMatchObject({ status: 'ok' });
    expect(await value(engineer, 'skills.read', { scope: 'personal', id })).toMatchObject({ value: { text: 'Mine' } });
    expect(await value(lead, 'skills.read', { scope: 'personal', id })).toMatchObject({ status: 'error' });
    expect(await value(engineer, 'skills.create', { scope: 'personal', ...written, id: 'space-goal' })).toMatchObject({ status: 'error', error: { data: { field: 'id', message: 'GitSpace has a skill by this name. Choose another.' } } });
  });

  it('answers a file’s earlier versions only to somebody who may read the file', async () => {
    const owner = await account(capabilities);
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    const [viewer, outsider] = await Promise.all([member([[projectId, 'viewer']]), member([])]);
    const file = { spaceId, expectedGeneration: 0, url: 'drive://workspace/menu.html' };
    const versions = { ...file, before: null, limit: 10 };
    expect((await call(viewer, 'inspector.artifacts.versions', versions)).text).toContain('Artifact does not exist');
    const refused = await call(outsider, 'inspector.artifacts.file', { ...file, hash: null });
    expect(refused.text).not.toContain('Artifact does not exist');
    expect(await call(outsider, 'inspector.artifacts.versions', versions)).toEqual(refused);
  });

  it('lets a Viewer read but not submit or claim, keeps a Designer out of Work, lets an Engineer in, lets a Lead manage, and passes the Owner without a membership', async () => {
    const owner = await account(capabilities);
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    const [viewer, designer, engineer, lead] = await Promise.all(['viewer', 'designer', 'engineer', 'lead'].map((roleId) => member([[projectId, roleId]])));
    const submit = { projectId, workspaceId: spaceId, requestId: 'r-1', text: 'Ship it' };
    // A branch the contract refuses: past the policy the handler rejects the input, so nothing is created.
    const intoCode = { projectId, name: 'Parser', branch: 0, phase: 'code' };
    const settings = { projectId, interval: 'hourly' };
    const seed = { projectId, machineId: 'no-such-machine' };

    expect(parse((await call(viewer, 'space.view', { projectId, workspaceId: null })).text)).toMatchObject({ status: 'ok' });
    expect(await call(viewer, 'runtime.submit', submit)).toEqual(refusal(`Your project role in ${name(projectId)} (Viewer) can't claim workspaces`));
    expect(await call(viewer, 'workspace.rename', { workspaceId: spaceId, name: 'Renamed' })).toEqual(refusal(`Your project role in ${name(projectId)} (Viewer) can't claim workspaces`));
    // A head's stack changes need what relation writes need.
    for (const path of ['workspace.leaveStack', 'workspace.disbandStack', 'workspace.undoStackChange']) {
      const input = { workspaceId: spaceId, newHeadId: spaceId, moved: [] };
      expect(await call(viewer, path, input), path).toEqual(refusal(`Your project role in ${name(projectId)} (Viewer) can't claim workspaces`));
      expect((await call(engineer, path, input)).text, path).not.toContain('PROJECT_ROLE_FORBIDDEN');
    }
    expect(await call(designer, 'workspace.create', intoCode)).toEqual(refusal(`Your project role in ${name(projectId)} (Designer) can't move into Work`));
    expect((await call(engineer, 'workspace.create', intoCode)).text).not.toContain('PROJECT_ROLE_FORBIDDEN');
    expect(await call(engineer, 'project.remote.setCheckInterval', settings)).toEqual(refusal(`Your project role in ${name(projectId)} (Engineer) can't edit project settings`));
    expect((await call(lead, 'project.remote.setCheckInterval', settings)).text).not.toContain('PROJECT_ROLE_FORBIDDEN');
    // Machine-routed: refused in the cloud before the batch is forwarded; past the policy it meets its routing checks.
    expect(await call(engineer, 'project.seed', seed)).toEqual(refusal(`Your project role in ${name(projectId)} (Engineer) can't edit project settings`));
    expect(await call(lead, 'project.seed', seed)).toMatchObject({ status: 409, text: expect.stringContaining('LAUNCH_MACHINE_NOT_ENROLLED') });

    // An empty prompt passes the policy and is refused by the contract, so no turn starts.
    for (const [path, input] of [['runtime.submit', { ...submit, text: '' }], ['workspace.create', intoCode], ['project.remote.setCheckInterval', settings]] as const) {
      expect((await call(owner, path, input)).text, path).not.toContain('PROJECT_ROLE_FORBIDDEN');
    }
    // The Owner leads every project: the policy does not read the project index for them.
    const indexReads = vi.spyOn(UserProjectIndexDO.prototype, 'projectAccess');
    expect(await call(owner, 'project.seed', seed)).toMatchObject({ status: 409, text: expect.stringContaining('LAUNCH_MACHINE_NOT_ENROLLED') });
    expect(indexReads).not.toHaveBeenCalled();
  });

  it('checks every project a batch names, reading each project once', async () => {
    const owner = await account(capabilities);
    const led = await inspectorWorkspace(owner.userId);
    const viewed = await inspectorWorkspace(owner.userId);
    const fixture = await member([[led.projectId, 'lead'], [viewed.projectId, 'viewer']]);
    const rename = (workspaceId: string, id: string) => ({ v: 1, id, path: 'workspace.rename', input: { workspaceId, name: 'Renamed' } });
    const indexReads = vi.spyOn(UserProjectIndexDO.prototype, 'projectAccess');
    const refused = refusal(`Your project role in ${name(viewed.projectId)} (Viewer) can't claim workspaces`);
    expect(await send(fixture, { v: 1, batch: [rename(led.spaceId, 'a'), rename(viewed.spaceId, 'b')] })).toEqual(refused);
    expect(indexReads.mock.calls.map(([, projectId]) => projectId).sort()).toEqual([led.projectId, viewed.projectId].sort());
    expect(await send(fixture, { v: 1, batch: [rename(viewed.spaceId, 'a'), rename(led.spaceId, 'b')] })).toEqual(refused);
    expect((await send(fixture, { v: 1, batch: [rename(led.spaceId, 'a'), rename(led.projectId, 'b')] })).text).not.toContain('PROJECT_ROLE_FORBIDDEN');
  });

  it('approves through an answer only with the project role\'s phase and environment actions', async () => {
    const owner = await account(capabilities);
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    const [designer, engineer] = await Promise.all(['designer', 'engineer'].map((roleId) => member([[projectId, roleId]])));
    await hold(spaceId, [designer.principalId, engineer.principalId, owner.userId]);
    const answered = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAnswer').mockImplementation(() => Promise.reject(new Error('answered')));
    const answer = { projectId, workspaceId: spaceId, questionId: 'q-1', answer: { approved: true, note: null } };
    for (const fixture of [designer, engineer, owner]) await call(fixture, 'runtime.answer', answer);
    expect(answered.mock.calls.map(([, actor]) => [actor.canApprove, actor.lifecycleControl])).toEqual([[false, false], [true, true], [true, true]]);
  });

  it('refuses a session\'s phase move, settings and driving to a role without them, and approves plans in prompts only with Work', async () => {
    const owner = await account(capabilities);
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    const [viewer, designer, engineer] = await Promise.all(['viewer', 'designer', 'engineer'].map((roleId) => member([[projectId, roleId]])));
    await hold(spaceId, [designer.principalId, engineer.principalId, owner.userId]);
    const session = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeSession').mockImplementation(() => Promise.reject(new Error('reached the session')));
    const command = (value: unknown) => ({ projectId, workspaceId: spaceId, command: value });
    const intoCode = command({ type: 'setWorkspacePhase', phase: 'code' });
    expect((await call(designer, 'runtime.session', intoCode)).text).toContain(`Your project role in ${name(projectId)} (Designer) can't move into Work`);
    expect((await call(engineer, 'runtime.session', intoCode)).text).toContain('reached the session');
    expect((await call(engineer, 'runtime.session', command({ type: 'reloadSettings' }))).text).toContain(`Your project role in ${name(projectId)} (Engineer) can't edit project settings`);
    expect((await call(viewer, 'runtime.session', command({ type: 'prompt', text: 'Go' }))).text).toContain(`Your project role in ${name(projectId)} (Viewer) can't claim workspaces`);
    expect((await call(owner, 'runtime.session', command({ type: 'reloadSettings' }))).text).toContain('reached the session');
    session.mockClear();
    for (const fixture of [designer, engineer, owner]) await call(fixture, 'runtime.session', command({ type: 'prompt', text: 'Approved' }));
    expect(session.mock.calls.map(([, actor]) => actor.canApprove)).toEqual([false, true, true]);
    // Moving into Ship is gated to Leads, Admins and Owners (Engineers are refused).
    const [lead, admin] = await Promise.all([member([[projectId, 'lead']]), member([[projectId, 'engineer']], 'admin')]);
    const intoShip = command({ type: 'setWorkspacePhase', phase: 'ship' });
    expect((await call(engineer, 'runtime.session', intoShip)).text).toContain(`Your project role in ${name(projectId)} (Engineer) can't move into Ship`);
    expect((await call(lead, 'runtime.session', intoShip)).text).toContain('reached the session');
    expect((await call(admin, 'runtime.session', intoShip)).text).toContain('reached the session');
    expect((await call(owner, 'runtime.session', intoShip)).text).toContain('reached the session');
  });

  it('lets a bot move or start work in Ship only as the one rule says: while someone who may ship holds the workspace', async () => {
    const owner = await account(capabilities);
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    const [bot, lead] = await Promise.all([member([[projectId, 'lead']]), member([[projectId, 'lead']])]);
    await runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => { state.storage.sql.exec("UPDATE principals SET kind='bot' WHERE principal_id=?", bot.principalId); });
    invalidateDeviceAuthority();
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeSession').mockImplementation(() => Promise.reject(new Error('reached the session')));
    const ship = ['runtime.session', { projectId, workspaceId: spaceId, command: { type: 'setWorkspacePhase', phase: 'ship' } }] as const;
    const held = 'only while a project Lead, an Admin or an Owner holds it';
    await hold(spaceId, [bot.principalId]);
    expect((await call(bot, ...ship)).text).toContain(held);
    expect(await call(bot, 'workspace.create', { projectId, name: 'Bake', branch: 'bake', phase: 'ship', sourceKind: 'base', sourceRef: '' })).toMatchObject({ status: 403, text: expect.stringContaining(held) });
    await hold(spaceId, [lead.principalId]);
    expect((await call(bot, ...ship)).text).toContain('reached the session');
  });

  it('takes the permission to enable automations to save one that is on, and only the one to propose them to save one that is off', async () => {
    const owner = await account(capabilities);
    const { projectId } = await inspectorWorkspace(owner.userId);
    const [engineer, lead] = [await member([[projectId, 'engineer']]), await member([[projectId, 'lead']])];
    const draft = { name: 'Audit', trigger: { kind: 'manual' }, conditions: [], action: { kind: 'messageProjectAgent', instruction: 'Audit.' }, enabled: true };
    const refused = refusal(`Your project role in ${name(projectId)} (Engineer) can't enable automations`);
    expect(await call(engineer, 'automations.create', { projectId, draft })).toEqual(refused);
    const saved = await call(engineer, 'automations.create', { projectId, draft: { ...draft, enabled: false } });
    expect(saved.status, saved.text).toBe(200);
    const [stored] = (await env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:${projectId}`).list(projectId)).automations.filter((automation) => automation.name === 'Audit');
    expect(stored?.enabled).toBe(false);
    const update = { projectId, automationId: stored?.id, draft };
    expect(await call(engineer, 'automations.update', update)).toEqual(refused);
    expect((await call(lead, 'automations.update', update)).status).toBe(200);
    // One that runs is not changed by someone who could not have switched it on.
    expect(await call(engineer, 'automations.update', { ...update, draft: { ...draft, action: { kind: 'messageProjectAgent', instruction: 'Audit it all.' } } })).toEqual(refused);
  });

  it('names the person who sent a prompt and, for an API client, the client by its device label', async () => {
    const owner = await account(capabilities);
    const client = await account(capabilities, 'client');
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    const submitted = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeSubmit').mockImplementation(() => Promise.reject(new Error('submitted')));
    const session = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeSession').mockImplementation(() => Promise.reject(new Error('reached the session')));
    for (const fixture of [owner, client]) {
      await call(fixture, 'runtime.submit', { projectId, workspaceId: spaceId, requestId: 'r-1', text: 'Ship it' });
      await call(fixture, 'runtime.session', { projectId, workspaceId: spaceId, command: { type: 'prompt', text: 'Ship it' } });
    }
    const expected = [{ principalId: owner.userId, via: null, deviceId: owner.deviceId }, { principalId: owner.userId, via: 'Browser', deviceId: client.deviceId }];
    expect(submitted.mock.calls.map(([, actor]) => actor)).toEqual(expected);
    expect(session.mock.calls.map(([, actor]) => actor.by)).toEqual(expected);
  });

  it('runs cloud/destroy only for a project role that approves the environment', async () => {
    const owner = await account(capabilities);
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    const [contributor, engineer] = await Promise.all(['contributor', 'engineer'].map((roleId) => member([[projectId, roleId]])));
    await hold(spaceId, [contributor.principalId, engineer.principalId, owner.userId]);
    const destroy = { spaceId, machineId: 'no-such-machine', runId: 'destroy', phase: 'cloud/destroy', rerun: null };
    expect((await call(contributor, 'environment.runPhase', destroy)).text).toContain('Resource destruction requires lifecycle control authorization');
    for (const fixture of [engineer, owner]) expect((await call(fixture, 'environment.runPhase', destroy)).text).not.toContain('Resource destruction requires lifecycle control authorization');
  });
});

describe('team management', () => {
  const capabilities: DeviceCapability[] = ['rpc.read', 'rpc.write', 'fleet.control', 'devices.manage'];
  interface Caller { deviceId: string; signingPrivateKey: Uint8Array; request(envelope: unknown): Request }
  /** A browser of a person with `accountRole`, mapped in the vault as an accepted invite will map it; `canDelegate`
   * lets it sign invitations. */
  async function person(accountRole: 'admin' | 'member', canDelegate = false) {
    const fixture = await account(capabilities, 'browser', { kind: 'user' }, canDelegate);
    const principalId = `p-${accountRole}-${crypto.randomUUID()}`;
    await actAs(fixture.deviceId, principalId, accountRole);
    return { ...fixture, principalId };
  }
  const call = async (caller: Caller, path: string, input: unknown = {}, stepUp: string | null = null) => {
    const request = caller.request(single(path, input));
    if (stepUp) request.headers.set(STEP_UP_HEADER, stepUp);
    const response = await SELF.fetch(request);
    return { status: response.status, text: await response.text() };
  };
  const answered = z.object({ status: z.literal('ok'), value: z.unknown() });
  const value = async (caller: Caller, path: string, input: unknown = {}, stepUp: string | null = null) => {
    const { text } = await call(caller, path, input, stepUp);
    const parsed = answered.safeParse(parse(text));
    if (!parsed.success) throw new Error(`${path}: ${text}`);
    return parsed.data.value;
  };
  /** A step-up issued to `caller`'s browser for one action, signed with the account's recovery key. */
  const stepUp = async (caller: Caller, purpose: string, targets: string[]) => {
    const view = await passkeyChallenge({ deviceId: caller.deviceId, key: caller.signingPrivateKey }, purpose, targets);
    if (!view.required) throw new Error('Step-up expected');
    return encodeStepUpProof({ challengeId: view.challengeId, proof: { kind: 'root', signature: credentialProtocolBase64.encode(ed25519.sign(passkeyChallengePayload(view.payload), tenantRootPrivateKey)) } });
  };
  /** The audit log's rows written after this call, oldest first, as [action, actor, subject]: the vault's outbox is
   * forwarded, then the account's audit log read. */
  const auditFrom = async () => {
    const from = new Date().toISOString();
    return async () => {
      await env.CREDENTIALS.getByName(env.ACCOUNT_ID).forwardAudit();
      const page = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 1_000 });
      return page.rows.toReversed().map((row) => [row.action, row.actor, row.subject]);
    };
  };
  const PeopleSchema = z.array(z.object({ principalId: z.string(), accountRole: z.string(), status: z.string() }));

  it('names the first Owner, and any person, in people.list and project members as their settings name them', async () => {
    const owner = await account(capabilities);
    const { projectId } = await inspectorWorkspace(owner.userId);
    const member = await person('member');
    const Settings = z.object({ revision: z.number(), onboardingComplete: z.boolean(), profile: z.object({ displayName: z.string(), handle: z.string().nullable() }), git: z.unknown(), defaults: z.unknown() });
    const rename = async (caller: Caller, displayName: string) => {
      const current = Settings.parse(await value(caller, 'settings.get'));
      await value(caller, 'settings.update', { expectedRevision: current.revision, onboardingComplete: true, profile: { ...current.profile, displayName }, git: current.git, defaults: current.defaults });
    };
    const People = z.array(z.object({ principalId: z.string(), displayName: z.string().nullable() }));
    const nameOf = async (path: string, principalId: string, input: unknown = {}) => People.parse(await value(owner, path, input)).find((entry) => entry.principalId === principalId)?.displayName;

    await rename(owner, 'RC Tester');
    await rename(member, 'Maya Chen');
    expect(await nameOf('people.list', env.ACCOUNT_ID)).toBe('RC Tester');
    expect(await nameOf('people.list', member.principalId)).toBe('Maya Chen');
    expect(await nameOf('projects.members.list', env.ACCOUNT_ID, { projectId })).toBe('RC Tester');
    await rename(owner, '  ');
    expect(await nameOf('people.list', env.ACCOUNT_ID)).toBeNull();
  });

  it('names a person whose settings predate the copy on their first settings read, once, and retries a failed copy on the next read', async () => {
    const owner = await account(capabilities);
    const store = env.USER_SETTINGS.getByName(env.ACCOUNT_ID);
    const before = await store.get('fixture');
    expect((await store.update('fixture', { expectedRevision: before.revision, onboardingComplete: true, profile: { ...before.profile, displayName: 'RC Tester' }, git: before.git, defaults: before.defaults })).status).toBe('ok');
    await runInDurableObject(store, (_instance, state) => { state.storage.sql.exec('DELETE FROM directory_name'); });
    await runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => { state.storage.sql.exec('UPDATE principals SET display_name = NULL WHERE principal_id = ?', env.ACCOUNT_ID); });
    const People = z.array(z.object({ principalId: z.string(), displayName: z.string().nullable() }));
    const ownerName = async () => People.parse(await value(owner, 'people.list')).find((entry) => entry.principalId === env.ACCOUNT_ID)?.displayName;
    const copied = vi.spyOn(CredentialVaultDO.prototype, 'setPersonName');
    try {
      copied.mockImplementationOnce(() => { throw new Error('vault unavailable'); });
      expect(await value(owner, 'settings.get')).toMatchObject({ profile: { displayName: 'RC Tester' } });
      expect(await ownerName()).toBeNull();

      await value(owner, 'settings.get');
      expect(await ownerName()).toBe('RC Tester');
      await value(owner, 'settings.get');
      expect(copied).toHaveBeenCalledTimes(2);
    } finally { copied.mockRestore(); }
  });

  it('changes account roles for Owners and Admins only, Owners alone touching Owners, with a passkey for promotions and Owner changes, never demoting the last Owner', async () => {
    const owner = await account(capabilities);
    const admin = await person('admin');
    const member = await person('member');
    const audit = await auditFrom();
    const owners = env.ACCOUNT_ID;

    expect(PeopleSchema.parse(await value(member, 'people.list')).map((entry) => [entry.principalId, entry.accountRole])).toEqual(expect.arrayContaining([[owners, 'owner'], [admin.principalId, 'admin'], [member.principalId, 'member']]));
    expect((await call(member, 'people.get', { principalId: admin.principalId })).text).toContain('Your team role (Member) can\'t manage the team');
    expect(await value(member, 'people.get', { principalId: member.principalId })).toMatchObject({ person: { principalId: member.principalId, accountRole: 'member' }, projects: [] });

    const setRole = (caller: Caller, principalId: string, accountRole: string, proof: string | null = null) => call(caller, 'people.setAccountRole', { principalId, accountRole }, proof);
    expect(await setRole(member, admin.principalId, 'member')).toMatchObject({ status: 403, text: expect.stringContaining('Your team role (Member) can\'t manage the team') });
    expect((await setRole(admin, member.principalId, 'owner')).text).toContain('Your team role (Admin) can\'t change Owners');
    expect((await setRole(admin, owners, 'member')).text).toContain('Your team role (Admin) can\'t change Owners');
    // A promotion takes a passkey, for exactly that change.
    expect((await setRole(admin, member.principalId, 'admin')).text).toContain('use your recovery key, to confirm this');
    expect((await setRole(admin, member.principalId, 'admin', await stepUp(admin, 'team.account-role.set', [admin.principalId, 'admin']))).text).toContain('issued for another action');
    expect(await value(admin, 'people.setAccountRole', { principalId: member.principalId, accountRole: 'admin' }, await stepUp(admin, 'team.account-role.set', [member.principalId, 'admin']))).toMatchObject({ principalId: member.principalId, accountRole: 'admin' });
    // A demotion of someone who is not an Owner does not.
    expect(await value(admin, 'people.setAccountRole', { principalId: member.principalId, accountRole: 'member' })).toMatchObject({ accountRole: 'member' });

    expect((await setRole(owner, owners, 'admin')).text).toContain('The last Owner can’t be demoted');
    expect(await value(owner, 'people.setAccountRole', { principalId: admin.principalId, accountRole: 'owner' }, await stepUp(owner, 'team.account-role.set', [admin.principalId, 'owner']))).toMatchObject({ accountRole: 'owner' });
    expect((await setRole(owner, owners, 'admin')).text).toContain('use your recovery key, to confirm this');
    expect(await value(owner, 'people.setAccountRole', { principalId: owners, accountRole: 'admin' }, await stepUp(owner, 'team.account-role.set', [owners, 'admin']))).toMatchObject({ principalId: owners, accountRole: 'admin' });

    expect(await audit()).toEqual([
      // The step-up issued for another action.
      ['step-up.failed', admin.principalId, admin.principalId],
      ['person.role', admin.principalId, member.principalId],
      ['person.role', admin.principalId, member.principalId],
      ['person.role', owners, admin.principalId],
      ['person.role', owners, owners],
    ]);
  });

  it('removes a person with their devices, keeping their row; an Admin never removes an Owner', async () => {
    const owner = await account(capabilities);
    const admin = await person('admin');
    const member = await person('member');
    const audit = await auditFrom();
    expect(await call(member, 'people.remove', { principalId: admin.principalId })).toMatchObject({ status: 403, text: expect.stringContaining('Your team role (Member) can\'t manage the team') });
    expect((await call(admin, 'people.remove', { principalId: env.ACCOUNT_ID })).text).toContain('Your team role (Admin) can\'t change Owners');
    expect((await call(owner, 'people.remove', { principalId: env.ACCOUNT_ID })).text).toContain('The last Owner can’t be removed');
    expect(await value(admin, 'people.remove', { principalId: member.principalId })).toEqual({ principalId: member.principalId, revokedDevices: 1, revokedPasskeys: 0 });
    expect((await call(member, 'people.list')).status).toBe(401);
    expect(z.array(z.object({ deviceId: z.string(), revokedAt: z.string().nullable() })).parse(await value(owner, 'devices.list')).find((device) => device.deviceId === member.deviceId)?.revokedAt).toEqual(expect.any(String));
    expect(PeopleSchema.parse(await value(owner, 'people.list'))).toContainEqual(expect.objectContaining({ principalId: member.principalId, status: 'removed' }));
    expect((await call(admin, 'people.remove', { principalId: member.principalId })).text).toContain('No such person is on this team');
    expect(await audit()).toEqual([['person.remove', admin.principalId, member.principalId]]);
  });

  it('a change of team role, project role or what a role allows ends the shares it no longer allows, with the team’s roles as they are after it', async () => {
    const owner = await account(capabilities);
    const { projectId } = await inspectorWorkspace(owner.userId);
    const admin = await person('admin'), member = await person('member');
    await value(owner, 'projects.members.add', { projectId, principalId: member.principalId, roleId: 'lead' });
    const ended: string[][] = [];
    vi.spyOn(UserProjectIndexDO.prototype, 'endLostShares').mockImplementation(async (people) => { ended.push(people.filter(({ principalId }) => [admin.principalId, member.principalId].includes(principalId)).map(({ accountRole }) => accountRole).sort()); });
    const doubted = vi.spyOn(UserProjectIndexDO.prototype, 'doubtShares');
    await value(owner, 'people.setAccountRole', { principalId: admin.principalId, accountRole: 'member' });
    expect(doubted).toHaveBeenLastCalledWith(admin.principalId);
    await value(owner, 'projects.members.setRole', { projectId, principalId: member.principalId, roleId: 'viewer' });
    expect(doubted).toHaveBeenLastCalledWith(member.principalId);
    await value(owner, 'projectRoles.update', { roleId: 'engineer', name: 'Engineer', description: 'Builds', allowed: ['phase.code'] });
    expect(doubted).toHaveBeenLastCalledWith(null);
    expect(ended).toEqual([['member', 'member'], ['member', 'member'], ['member', 'member']]);
    await value(member, 'people.list');
    expect(ended).toHaveLength(4);
  });

  it('lets a Lead manage members below Admin, an Admin only once joined, and lists Owners as the project\'s Leads', async () => {
    const owner = await account(capabilities);
    const { projectId } = await inspectorWorkspace(owner.userId);
    const project = `Saved inspection ${projectId}`;
    const [admin, lead, viewer, outsider] = await Promise.all([person('admin'), person('member'), person('member'), person('member')]);
    const audit = await auditFrom();
    const member = (principalId: string, roleId: string) => ({ projectId, principalId, roleId });

    await value(owner, 'projects.members.add', member(lead.principalId, 'lead'));
    expect((await call(admin, 'projects.members.add', member(outsider.principalId, 'viewer'))).text).toContain(`a member of ${project}: join it first`);
    expect(await call(viewer, 'projects.members.join', { projectId })).toMatchObject({ status: 403, text: expect.stringContaining('Your team role (Member) can\'t manage the team') });
    expect((await call(owner, 'projects.members.join', { projectId })).text).toContain('Owners lead every project without joining');
    expect(await value(admin, 'projects.members.join', { projectId })).toMatchObject({ principalId: admin.principalId, roleId: 'lead', joinedVia: 'join' });
    expect(await value(lead, 'projects.members.add', member(viewer.principalId, 'viewer'))).toMatchObject({ principalId: viewer.principalId, roleId: 'viewer', role: 'Viewer', joinedVia: 'direct', addedBy: lead.principalId });
    expect((await call(lead, 'projects.members.add', member(viewer.principalId, 'engineer'))).text).toContain('is already in');
    expect((await call(viewer, 'projects.members.add', member(outsider.principalId, 'viewer'))).text).toContain(`Your project role in ${project} (Viewer) can't manage members`);
    expect((await call(lead, 'projects.members.setRole', member(admin.principalId, 'engineer'))).text).toContain('is an Admin: a Lead can\'t change an Admin');
    expect((await call(lead, 'projects.members.add', member(env.ACCOUNT_ID, 'viewer'))).text).toContain('is an Owner: only an Owner');
    expect((await call(owner, 'projects.members.add', member(env.ACCOUNT_ID, 'viewer'))).text).toContain('is an Owner: Owners lead every project');
    expect(await value(admin, 'projects.members.setRole', member(viewer.principalId, 'engineer'))).toMatchObject({ roleId: 'engineer', role: 'Engineer' });
    expect((await call(outsider, 'projects.members.list', { projectId })).text).toContain('Project does not belong to this team');

    const listed = z.array(z.object({ principalId: z.string(), roleId: z.string(), joinedVia: z.string() })).parse(await value(viewer, 'projects.members.list', { projectId }));
    expect(listed[0]).toEqual({ principalId: env.ACCOUNT_ID, roleId: 'lead', joinedVia: 'owner' });
    expect(listed.slice(1).map((entry) => [entry.principalId, entry.roleId, entry.joinedVia]).sort()).toEqual([
      [lead.principalId, 'lead', 'direct'], [admin.principalId, 'lead', 'join'], [viewer.principalId, 'engineer', 'direct'],
    ].sort());

    expect(await value(lead, 'projects.members.remove', { projectId, principalId: viewer.principalId })).toEqual({ projectId, principalId: viewer.principalId });
    expect((await call(lead, 'projects.members.remove', { projectId, principalId: viewer.principalId })).text).toContain(`isn’t a member of ${project}`);
    expect(await audit()).toEqual([
      ['project.member.add', env.ACCOUNT_ID, lead.principalId],
      ['project.member.join', admin.principalId, admin.principalId],
      ['project.member.add', lead.principalId, viewer.principalId],
      ['project.member.role', admin.principalId, viewer.principalId],
      ['project.member.remove', lead.principalId, viewer.principalId],
    ]);
  });

  it('lets Owners and Admins edit project roles, keeping Lead fixed, the defaults undeletable, and a custom role while anyone holds it', async () => {
    const owner = await account(capabilities);
    const { projectId } = await inspectorWorkspace(owner.userId);
    const admin = await person('admin');
    const member = await person('member');
    const audit = await auditFrom();
    const reviewer = { name: 'Reviewer', description: 'Reviews and posts', allowed: ['phase.review', 'chatter.post'] };
    expect(await call(member, 'projectRoles.create', reviewer)).toMatchObject({ status: 403, text: expect.stringContaining('Your team role (Member) can\'t edit project roles') });
    const created = z.object({ roleId: z.string(), custom: z.boolean(), holders: z.number() }).parse(await value(admin, 'projectRoles.create', reviewer));
    expect(created).toEqual({ roleId: expect.stringMatching(/^custom-/u), custom: true, holders: 0 });
    expect((await call(admin, 'projectRoles.create', { ...reviewer, name: 'reviewer' })).text).toContain('A project role named reviewer already exists');
    expect((await call(admin, 'projectRoles.create', { ...reviewer, name: 'Deployer', allowed: ['deploy.everything'] })).text).toContain('Unknown project actions: deploy.everything');
    expect((await call(admin, 'projectRoles.update', { roleId: 'lead', ...reviewer, name: 'Lead' })).text).toContain('Lead is fixed');
    expect(await value(admin, 'projectRoles.update', { roleId: 'engineer', name: 'Engineer', description: 'Builds', allowed: ['phase.code'] })).toMatchObject({ roleId: 'engineer', custom: false, allowed: ['phase.code'] });

    await value(owner, 'projects.members.add', { projectId, principalId: member.principalId, roleId: created.roleId });
    expect((await call(admin, 'projectRoles.delete', { roleId: created.roleId })).text).toContain('Reviewer is held by 1 member: give them another project role first');
    expect((await call(admin, 'projectRoles.delete', { roleId: 'viewer' })).text).toContain('The default project roles can');
    expect(z.array(z.object({ roleId: z.string(), holders: z.number() })).parse(await value(member, 'projectRoles.list')).find((role) => role.roleId === created.roleId)).toEqual({ roleId: created.roleId, holders: 1 });
    await value(owner, 'projects.members.setRole', { projectId, principalId: member.principalId, roleId: 'viewer' });
    expect(await value(admin, 'projectRoles.delete', { roleId: created.roleId })).toEqual({ roleId: created.roleId });

    expect(await audit()).toEqual([
      ['project-role.create', admin.principalId, null],
      ['project-role.update', admin.principalId, null],
      ['project.member.add', env.ACCOUNT_ID, member.principalId],
      ['project.member.role', env.ACCOUNT_ID, member.principalId],
      ['project-role.delete', admin.principalId, null],
    ]);
  });

  it('allows email domains for Owners and Admins, refusing public providers, duplicates and non-domains', async () => {
    const owner = await account(capabilities);
    const admin = await person('admin');
    const member = await person('member');
    const audit = await auditFrom();
    expect(await value(owner, 'team.domains.list')).toEqual([]);
    expect(await value(admin, 'team.domains.add', { domain: '@Studio.Crumbco.example' })).toMatchObject({ domain: 'studio.crumbco.example', addedBy: admin.principalId });
    expect((await call(owner, 'team.domains.add', { domain: 'studio.crumbco.example' })).text).toContain('@studio.crumbco.example is already allowed');
    expect((await call(admin, 'team.domains.add', { domain: 'gmail.com' })).text).toContain('@gmail.com is a public email provider');
    expect((await call(admin, 'team.domains.add', { domain: 'not a domain' })).text).toContain('use the part after the @');
    expect(await call(member, 'team.domains.add', { domain: 'other.example' })).toMatchObject({ status: 403, text: expect.stringContaining('Your team role (Member) can\'t manage the team') });
    expect(await value(member, 'team.domains.list')).toMatchObject([{ domain: 'studio.crumbco.example' }]);
    expect(await value(owner, 'team.domains.remove', { domain: 'studio.crumbco.example' })).toEqual({ domain: 'studio.crumbco.example', revokedInvites: 0 });
    expect((await call(owner, 'team.domains.remove', { domain: 'studio.crumbco.example' })).text).toContain('@studio.crumbco.example is not on the allowed list');
    expect(await audit()).toEqual([['domain.add', admin.principalId, null], ['domain.remove', env.ACCOUNT_ID, null]]);
  });

  it('lets an Owner or Admin name the team, for everybody on it, and records each change', async () => {
    const [owner, admin, member] = [await account(capabilities), await person('admin'), await person('member')];
    const audit = await auditFrom();
    const seen = async (by: Parameters<typeof value>[0]) => z.object({ teamName: z.string().nullable(), owner: z.object({ handle: z.string().nullable() }) }).parse(await value(by, 'settings.state'));
    const { owner: { handle } } = await seen(owner);
    expect(await call(member, 'team.name.set', { name: 'Riverbend Bakery' })).toMatchObject({ status: 403, text: expect.stringContaining('Your team role (Member) can\'t manage the team') });
    expect((await call(admin, 'team.name.set', { name: 'x'.repeat(61) })).text).toContain('at most 60 characters');
    expect(await value(admin, 'team.name.set', { name: ' Crumb & Co ' })).toEqual({ name: 'Crumb & Co' });
    expect(await seen(member)).toEqual({ teamName: 'Crumb & Co', owner: { handle } });
    // The same name again changes nothing, so the log says nothing.
    await value(admin, 'team.name.set', { name: 'Crumb & Co' });
    expect(await value(owner, 'team.name.set', { name: null })).toEqual({ name: null });
    expect(await seen(member)).toEqual({ teamName: null, owner: { handle } });
    expect(await audit()).toEqual([['team.name', admin.principalId, null], ['team.name', env.ACCOUNT_ID, null]]);
  });

  it('refuses an Owner\'s API client team changes without account.admin', async () => {
    const client = await account(['rpc.read', 'rpc.write'], 'client');
    expect(await call(client, 'team.domains.add', { domain: 'studio.crumbco.example' })).toEqual({ status: 403, text: JSON.stringify({ error: { code: 'RPC_FORBIDDEN', message: 'team.domains.add requires team-scoped account.admin' } }) });
  });

  /** A seven-day invitation link signed by `from`'s browser, as the People page signs one. */
  const inviteLink = (from: Caller) => {
    const issuedAt = Date.now();
    return encodeDeviceInviteToken(signDeviceInvite({
      version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities, canDelegate: true,
      issuedAt, expiresAt: issuedAt + TEAM_INVITE_TTL_MS, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL,
    }, from.signingPrivateKey, { kind: 'device', deviceId: from.deviceId }));
  };
  const linkedInvite = (token: string) => {
    const signed = decodeDeviceInviteToken(token);
    if (!signed) throw new Error('Not an invitation token');
    return signed;
  };
  /** `invites.create` with a fresh link `from` signed and the step-up naming it. */
  const invite = async (from: Caller, input: { email: string; accountRole: string; projects?: { projectId: string; roleId: string }[]; workspace?: { projectId: string; workspaceId: string } }) => {
    const token = inviteLink(from);
    return call(from, 'invites.create', { projects: [], ...input, invite: token }, await stepUp(from, 'team.invite.create', [linkedInvite(token).invite.inviteId]));
  };
  const InviteSchema = z.object({ inviteId: z.string(), principalId: z.string(), email: z.string(), accountRole: z.string(), status: z.string(), createdBy: z.string() });
  const SentSchema = z.object({ invite: InviteSchema, link: z.string() });
  const sent = async (from: Caller, input: Parameters<typeof invite>[1]) => {
    const { text } = await invite(from, input);
    const parsed = answered.safeParse(parse(text));
    if (!parsed.success) throw new Error(text);
    return SentSchema.parse(parsed.data.value);
  };
  /** A new browser redeeming `link`: through `/v1/devices/enroll`, or (`vaultOnly`) straight into the vault, as when the
   * Worker stops after the vault admits the browser and before the invitation's projects are applied. */
  const join = async (link: string, vaultOnly = false) => {
    const signed = linkedInvite(new URLSearchParams(new URL(link).hash.slice(1)).get('join') ?? '');
    const key = crypto.getRandomValues(new Uint8Array(32));
    const binding = createDeviceBinding({ inviteId: signed.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Laptop', boundAt: Date.now(), signingPrivateKey: key });
    if (vaultOnly) expect(await env.CREDENTIALS.getByName(env.ACCOUNT_ID).enrollDevice({ invite: signed, binding })).toMatchObject({ status: 'ok' });
    else {
      const response = await SELF.fetch(new URL('/v1/devices/enroll', env.ACCOUNT_URL), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite: signed, binding }) });
      if (response.status !== 200) return { status: response.status, text: await response.text() };
    }
    invalidateDeviceAuthority();
    return { status: 200, text: '', ...rpcSigner(binding.deviceId, key) };
  };
  const joined = async (link: string, vaultOnly = false) => {
    const result = await join(link, vaultOnly);
    if (!('request' in result)) throw new Error(result.text);
    return result;
  };

  it('lets Owners and Admins invite an address at an allowed domain, an Owner only by an Owner, into projects they may add people to', async () => {
    const owner = await account(capabilities, 'browser', { kind: 'user' }, true);
    const { projectId } = await inspectorWorkspace(owner.userId);
    const admin = await person('admin', true);
    const member = await person('member', true);
    const audit = await auditFrom();
    expect((await invite(owner, { email: 'ada@studio.crumbco.example', accountRole: 'member' })).text).toContain('Add an allowed email domain or address first');
    await value(owner, 'team.domains.add', { domain: 'studio.crumbco.example' });
    expect(await invite(member, { email: 'ada@studio.crumbco.example', accountRole: 'member' })).toMatchObject({ status: 403, text: expect.stringContaining('Your team role (Member) can\'t manage the team') });
    expect((await invite(admin, { email: 'ada@studio.crumbco.example', accountRole: 'owner' })).text).toContain('Your team role (Admin) can\'t change Owners');
    expect((await invite(admin, { email: 'ada@studio.crumbco.example', accountRole: 'member', projects: [{ projectId, roleId: 'engineer' }] })).text).toContain('join it first');
    expect((await invite(owner, { email: 'ada@other.example', accountRole: 'member' })).text).toContain('@other.example isn’t an allowed email domain');
    expect((await invite(owner, { email: 'ada@gmail.com', accountRole: 'member' })).text).toContain('@gmail.com is a public email provider');
    expect((await invite(owner, { email: 'ada@studio.crumbco.example', accountRole: 'member', projects: [{ projectId, roleId: 'custom-gone' }] })).text).toContain('Project role custom-gone does not exist');
    expect((await invite(owner, { email: 'grace@studio.crumbco.example', accountRole: 'owner', projects: [{ projectId, roleId: 'engineer' }] })).text).toContain('an Owner invitation names no projects');
    // The link takes the inviter's passkey, naming exactly that link.
    const token = inviteLink(owner);
    const create = { email: 'Ada@Studio.Crumbco.example', accountRole: 'member', projects: [{ projectId, roleId: 'engineer' }], invite: token };
    expect((await call(owner, 'invites.create', create)).text).toContain('to confirm this');
    expect((await call(owner, 'invites.create', create, await stepUp(owner, 'team.invite.create', [crypto.randomUUID()]))).text).toContain('issued for another action');
    const ada = SentSchema.parse(await value(owner, 'invites.create', create, await stepUp(owner, 'team.invite.create', [linkedInvite(token).invite.inviteId])));
    expect(ada).toEqual({ link: `${new URL('/', env.ACCOUNT_URL).href}#join=${token}`, invite: { inviteId: linkedInvite(token).invite.inviteId, principalId: expect.stringMatching(/^p-/u), email: 'ada@studio.crumbco.example', accountRole: 'member', status: 'pending', createdBy: env.ACCOUNT_ID } });
    expect((await invite(admin, { email: 'ada@studio.crumbco.example', accountRole: 'admin' })).text).toContain('ada@studio.crumbco.example already has a pending invitation: resend it instead');
    const grace = await sent(owner, { email: 'grace@studio.crumbco.example', accountRole: 'owner' });
    expect(PeopleSchema.parse(await value(owner, 'people.list'))).toEqual(expect.arrayContaining([
      expect.objectContaining({ principalId: ada.invite.principalId, accountRole: 'member', status: 'invited' }),
      expect.objectContaining({ principalId: grace.invite.principalId, accountRole: 'owner', status: 'invited' }),
    ]));
    expect((await call(member, 'invites.list')).status).toBe(403);
    expect(z.array(InviteSchema).parse(await value(admin, 'invites.list')).map((entry) => entry.email)).toEqual(['grace@studio.crumbco.example', 'ada@studio.crumbco.example']);
    await joined(ada.link);
    expect((await invite(owner, { email: 'ada@studio.crumbco.example', accountRole: 'member' })).text).toContain('ada@studio.crumbco.example is already on the team');
    expect(await audit()).toEqual([
      ['domain.add', env.ACCOUNT_ID, null],
      ['step-up.failed', env.ACCOUNT_ID, env.ACCOUNT_ID],
      ['invite.create', env.ACCOUNT_ID, ada.invite.principalId],
      ['invite.create', env.ACCOUNT_ID, grace.invite.principalId],
      ['device.join', ada.invite.principalId, ada.invite.principalId],
      ['project.member.add', env.ACCOUNT_ID, ada.invite.principalId],
    ]);
  });

  it('resends a link, refusing the old one; revokes an invitation; only an Owner resends or revokes an Owner invitation', async () => {
    const owner = await account(capabilities, 'browser', { kind: 'user' }, true);
    const admin = await person('admin', true);
    await value(owner, 'team.domains.add', { domain: 'studio.crumbco.example' });
    const audit = await auditFrom();
    const first = await sent(admin, { email: 'ada@studio.crumbco.example', accountRole: 'member' });
    const token = inviteLink(admin);
    const nextId = linkedInvite(token).invite.inviteId;
    expect((await call(admin, 'invites.resend', { inviteId: first.invite.inviteId, invite: token })).text).toContain('to confirm this');
    const second = SentSchema.parse(await value(admin, 'invites.resend', { inviteId: first.invite.inviteId, invite: token }, await stepUp(admin, 'team.invite.create', [nextId])));
    expect(second.invite).toEqual({ ...first.invite, inviteId: nextId, createdBy: admin.principalId });
    expect(z.array(InviteSchema).parse(await value(owner, 'invites.list')).map((entry) => entry.inviteId)).toEqual([nextId]);
    expect((await join(first.link)).text).toContain('DEVICE_INVITE_CANCELLED');

    const grace = await sent(owner, { email: 'grace@studio.crumbco.example', accountRole: 'owner' });
    expect((await call(admin, 'invites.revoke', { inviteId: grace.invite.inviteId })).text).toContain('Your team role (Admin) can\'t change Owners');
    const graceToken = inviteLink(admin);
    expect((await call(admin, 'invites.resend', { inviteId: grace.invite.inviteId, invite: graceToken }, await stepUp(admin, 'team.invite.create', [linkedInvite(graceToken).invite.inviteId]))).text).toContain('Your team role (Admin) can\'t change Owners');
    expect(await value(owner, 'invites.revoke', { inviteId: grace.invite.inviteId })).toMatchObject({ inviteId: grace.invite.inviteId, status: 'revoked' });
    expect((await call(owner, 'invites.revoke', { inviteId: grace.invite.inviteId })).text).toContain('This invitation was already revoked');
    expect(PeopleSchema.parse(await value(owner, 'people.list'))).toContainEqual(expect.objectContaining({ principalId: grace.invite.principalId, status: 'removed' }));
    expect((await join(grace.link)).text).toContain('DEVICE_INVITE_CANCELLED');

    expect((await join(second.link)).status).toBe(200);
    expect(await audit()).toEqual([
      ['invite.create', admin.principalId, first.invite.principalId],
      ['invite.resend', admin.principalId, first.invite.principalId],
      ['invite.create', env.ACCOUNT_ID, grace.invite.principalId],
      ['invite.revoke', env.ACCOUNT_ID, grace.invite.principalId],
      ['device.join', first.invite.principalId, first.invite.principalId],
    ]);
  });

  it('gives a person who joins the workspace of the invitation, in a project they join with a role that can hold one', async () => {
    const owner = await account(capabilities, 'browser', { kind: 'user' }, true);
    const [{ projectId, spaceId }, other] = await Promise.all([inspectorWorkspace(owner.userId), inspectorWorkspace(owner.userId)]);
    await value(owner, 'team.domains.add', { domain: 'studio.crumbco.example' });
    const mina = (roleId: string, workspaceId: string) => ({ email: 'mina@studio.crumbco.example', accountRole: 'member', projects: [{ projectId, roleId }], workspace: { projectId, workspaceId } });
    expect((await invite(owner, mina('viewer', spaceId))).text).toContain('with a role that can work in it');
    expect((await invite(owner, mina('engineer', other.spaceId))).text).toContain('This workspace is not in that project');
    const invited = await sent(owner, mina('engineer', spaceId)), browser = await joined(invited.link);
    expect((await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).namedWorkspaces([spaceId]))[0]?.holders).toEqual([invited.invite.principalId]);
    expect(z.object({ workspace: z.unknown(), at: z.string(), works: z.boolean() }).parse(await value(browser, 'settings.joining.get'))).toEqual({ workspace: { projectId, workspaceId: spaceId }, at: 'you', works: true });
  });

  it('puts a person who joins in the invitation\'s projects once with onboarding done, and finishes an interrupted join on their next request', async () => {
    const owner = await account(capabilities, 'browser', { kind: 'user' }, true);
    const { projectId } = await inspectorWorkspace(owner.userId);
    await value(owner, 'team.domains.add', { domain: 'studio.crumbco.example' });
    const audit = await auditFrom();
    const membersOf = async () => z.array(z.object({ principalId: z.string(), roleId: z.string(), addedBy: z.string().nullable() })).parse(await value(owner, 'projects.members.list', { projectId })).slice(1);
    const projectsOf = async (caller: Caller, principalId: string) => z.object({ projects: z.array(z.object({ projectId: z.string(), roleId: z.string() })) }).parse(await value(caller, 'people.get', { principalId })).projects;
    const applied = (inviteId: string) => runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => state.storage.sql
      .exec<{ memberships_applied: number }>('SELECT memberships_applied FROM team_invites WHERE invite_id = ?', inviteId).one().memberships_applied);

    const ada = await sent(owner, { email: 'ada@studio.crumbco.example', accountRole: 'member', projects: [{ projectId, roleId: 'engineer' }] });
    const adaBrowser = await joined(ada.link);
    expect(await membersOf()).toEqual([{ principalId: ada.invite.principalId, roleId: 'engineer', addedBy: env.ACCOUNT_ID }]);
    expect((await env.USER_SETTINGS.getByName(ada.invite.principalId).get('test')).onboardingComplete).toBe(true);
    expect(await applied(ada.invite.inviteId)).toBe(1);
    // Applied once: taken out of the project, they are not put back.
    await value(owner, 'projects.members.remove', { projectId, principalId: ada.invite.principalId });
    expect(await projectsOf(adaBrowser, ada.invite.principalId)).toEqual([]);

    const grace = await sent(owner, { email: 'grace@studio.crumbco.example', accountRole: 'member', projects: [{ projectId, roleId: 'viewer' }] });
    const graceBrowser = await joined(grace.link, true);
    expect(await membersOf()).toEqual([]);
    expect(await applied(grace.invite.inviteId)).toBe(0);
    expect(await projectsOf(graceBrowser, grace.invite.principalId)).toEqual([{ projectId, roleId: 'viewer' }]);
    expect(await applied(grace.invite.inviteId)).toBe(1);
    expect((await env.USER_SETTINGS.getByName(grace.invite.principalId).get('test')).onboardingComplete).toBe(true);
    expect(await projectsOf(graceBrowser, grace.invite.principalId)).toEqual([{ projectId, roleId: 'viewer' }]);
    expect(await audit()).toEqual([
      ['invite.create', env.ACCOUNT_ID, ada.invite.principalId],
      ['device.join', ada.invite.principalId, ada.invite.principalId],
      ['project.member.add', env.ACCOUNT_ID, ada.invite.principalId],
      ['project.member.remove', env.ACCOUNT_ID, ada.invite.principalId],
      ['invite.create', env.ACCOUNT_ID, grace.invite.principalId],
      ['device.join', grace.invite.principalId, grace.invite.principalId],
      ['project.member.add', env.ACCOUNT_ID, grace.invite.principalId],
    ]);
  });

  it('revokes a domain\'s pending invitations when it is removed, and keeps the last domain while any invitation is pending', async () => {
    const owner = await account(capabilities, 'browser', { kind: 'user' }, true);
    await value(owner, 'team.domains.add', { domain: 'studio.crumbco.example' });
    await value(owner, 'team.domains.add', { domain: 'labs.crumbco.example' });
    const ada = await sent(owner, { email: 'ada@studio.crumbco.example', accountRole: 'member' });
    const lin = await sent(owner, { email: 'lin@labs.crumbco.example', accountRole: 'member' });
    const audit = await auditFrom();
    expect(await value(owner, 'team.domains.remove', { domain: 'studio.crumbco.example' })).toEqual({ domain: 'studio.crumbco.example', revokedInvites: 1 });
    expect(z.array(InviteSchema).parse(await value(owner, 'invites.list')).map((entry) => [entry.email, entry.status])).toEqual([['lin@labs.crumbco.example', 'pending'], ['ada@studio.crumbco.example', 'revoked']]);
    expect((await join(ada.link)).text).toContain('DEVICE_INVITE_CANCELLED');
    expect((await call(owner, 'team.domains.remove', { domain: 'labs.crumbco.example' })).text).toContain('@labs.crumbco.example is the last allowed entry and 1 invitation is pending: revoke it first');
    await value(owner, 'invites.revoke', { inviteId: lin.invite.inviteId });
    expect(await value(owner, 'team.domains.remove', { domain: 'labs.crumbco.example' })).toEqual({ domain: 'labs.crumbco.example', revokedInvites: 0 });
    expect(await audit()).toEqual([
      ['domain.remove', env.ACCOUNT_ID, null],
      ['invite.revoke', env.ACCOUNT_ID, lin.invite.principalId],
      ['domain.remove', env.ACCOUNT_ID, null],
    ]);
  });

  const ConnectionsSchema = z.object({
    devices: z.array(z.object({ deviceId: z.string(), current: z.boolean() })),
    passkeys: z.array(z.object({ credentialId: z.string(), label: z.string() })),
    mcpClients: z.array(z.object({ connectionId: z.string(), label: z.string() })),
    pluginSignIns: z.array(z.object({ connectionId: z.string(), via: z.string() })),
  });
  const NoticesSchema = z.array(z.object({ actor: z.string(), kind: z.literal('credential.revoked'), credential: z.object({ kind: z.string(), label: z.string() }) }));
  const revokeStepUp = (caller: Caller, principalId: string, kind: string, id: string) => stepUp(caller, 'team.credential.revoke', [principalId, kind, id]);

  it('lets an Admin revoke a Member\'s browser with a passkey, after which that browser\'s next request fails; never an Owner\'s, never the browser asking', async () => {
    const owner = await account(capabilities);
    const admin = await person('admin');
    const member = await person('member');
    const laptop = await account(capabilities);
    await actAs(laptop.deviceId, member.principalId, 'member');
    const audit = await auditFrom();

    const theirs = ConnectionsSchema.parse(await value(admin, 'people.connections', { principalId: member.principalId }));
    expect(theirs.devices.map((device) => [device.deviceId, device.current])).toEqual(expect.arrayContaining([[member.deviceId, false], [laptop.deviceId, false]]));
    const revoke = (caller: Caller, principalId: string, id: string, proof: string | null = null) => call(caller, 'people.revoke', { principalId, kind: 'device', id }, proof);
    expect((await revoke(admin, member.principalId, laptop.deviceId)).text).toContain('use your recovery key, to confirm this');
    expect((await revoke(admin, member.principalId, laptop.deviceId, await revokeStepUp(admin, member.principalId, 'device', member.deviceId))).text).toContain('issued for another action');
    expect((await call(laptop, 'people.list')).status).toBe(200);
    expect(await value(admin, 'people.revoke', { principalId: member.principalId, kind: 'device', id: laptop.deviceId }, await revokeStepUp(admin, member.principalId, 'device', laptop.deviceId)))
      .toMatchObject({ kind: 'device', id: laptop.deviceId, revokedAt: expect.any(String) });
    expect((await call(laptop, 'people.list')).status).toBe(401);
    // Their other browser still works.
    expect((await call(member, 'people.list')).status).toBe(200);

    // An Admin can't take an Owner's things; a Member can't take another person's, nor read them.
    expect((await revoke(admin, env.ACCOUNT_ID, owner.deviceId, await revokeStepUp(admin, env.ACCOUNT_ID, 'device', owner.deviceId))).text).toContain('Your team role (Admin) can\'t change Owners');
    expect((await call(admin, 'people.revoke', { principalId: env.ACCOUNT_ID, kind: 'plugin', id: 'any-plugin' })).text).toContain('Your team role (Admin) can\'t change Owners');
    expect((await call(owner, 'people.list')).status).toBe(200);
    expect((await revoke(member, admin.principalId, admin.deviceId, await revokeStepUp(member, admin.principalId, 'device', admin.deviceId))).text).toContain('Your team role (Member) can\'t manage the team');
    // The browser asking is never revoked from the page.
    expect((await revoke(member, member.principalId, member.deviceId, await revokeStepUp(member, member.principalId, 'device', member.deviceId))).text).toContain('This is the browser you’re using');

    expect(NoticesSchema.parse(await value(member, 'people.notices'))).toEqual([{ actor: admin.principalId, kind: 'credential.revoked', credential: { kind: 'device', label: 'Browser' } }]);
    expect(await value(admin, 'people.notices')).toEqual([]);
    expect(await audit()).toEqual([['step-up.failed', admin.principalId, admin.principalId], ['credential.revoke', admin.principalId, member.principalId]]);
  });

  it('keeps a Member out of another person\'s page: their connections and their person record', async () => {
    await account(capabilities);
    const admin = await person('admin');
    const member = await person('member');
    for (const path of ['people.connections', 'people.get']) {
      expect(await call(member, path, { principalId: admin.principalId }), path).toMatchObject({ text: expect.stringContaining('Your team role (Member) can\'t manage the team') });
    }
    expect(ConnectionsSchema.parse(await value(member, 'people.connections', { principalId: member.principalId })).devices).toEqual([{ deviceId: member.deviceId, current: true }]);
  });

  it('revokes a passkey, an MCP client and a plugin sign-in, each with an audit row and a notice for its person', async () => {
    await account(capabilities);
    const admin = await person('admin');
    const member = await person('member', true);
    const yubikey = await softwareAuthenticator(-7);
    expect((await enrollPasskey({ deviceId: member.deviceId, key: member.signingPrivateKey }, yubikey)).status).toBe(200);
    // An MCP client the Member's browser delegated, as Settings › MCP clients records one.
    const client = await delegatedClient(member.vault, { userId: env.ACCOUNT_ID, deviceId: member.deviceId, key: member.signingPrivateKey }, { label: 'MCP' });
    await runInDurableObject(member.vault, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO mcp_connections(id, label, device_id, sealed_key, token_hash, created_at, updated_at, oauth_json, kind) VALUES ('desk', 'Desk CLI', ?, 'sealed', NULL, ?, ?, NULL, 'token')", client.deviceId, new Date().toISOString(), new Date().toISOString());
    });
    // A plugin signed in through OAuth.
    const plugins = principalObject(env.USER_MCP_CONNECTIONS, member.principalId);
    await plugins.create(member.principalId, 'personal', { id: 'orchard', label: 'Orchard', enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: 'https://orchard.example/mcp', headers: [] }, timeoutMs: 5_000 });
    await member.vault.putMcpOAuth('orchard', '{}');
    const audit = await auditFrom();

    expect(ConnectionsSchema.parse(await value(admin, 'people.connections', { principalId: member.principalId }))).toEqual({
      devices: [{ deviceId: member.deviceId, current: false }],
      passkeys: [{ credentialId: yubikey.credentialId, label: 'YubiKey' }],
      mcpClients: [{ connectionId: 'desk', label: 'Desk CLI' }],
      pluginSignIns: [{ connectionId: 'orchard', via: 'oauth' }],
    });
    expect((await call(admin, 'people.revoke', { principalId: member.principalId, kind: 'passkey', id: yubikey.credentialId })).text).toContain('use your recovery key, to confirm this');
    await value(admin, 'people.revoke', { principalId: member.principalId, kind: 'passkey', id: yubikey.credentialId }, await revokeStepUp(admin, member.principalId, 'passkey', yubikey.credentialId));
    await value(admin, 'people.revoke', { principalId: member.principalId, kind: 'mcp-client', id: 'desk' });
    await value(admin, 'people.revoke', { principalId: member.principalId, kind: 'plugin', id: 'orchard' });
    expect((await call(admin, 'people.revoke', { principalId: member.principalId, kind: 'mcp-client', id: 'desk' })).text).toContain('No such MCP client is connected for this person');

    expect(ConnectionsSchema.parse(await value(admin, 'people.connections', { principalId: member.principalId }))).toEqual({ devices: [{ deviceId: member.deviceId, current: false }], passkeys: [], mcpClients: [], pluginSignIns: [] });
    expect(z.array(z.object({ deviceId: z.string(), active: z.boolean() })).parse(await value(admin, 'devices.list')).find((device) => device.deviceId === client.deviceId)?.active).toBe(false);
    expect(await plugins.get(member.principalId, 'orchard')).toMatchObject({ status: 'sign-in-required' });
    expect(await member.vault.getMcpOAuth('orchard')).toBeNull();
    expect(NoticesSchema.parse(await value(member, 'people.notices')).map((notice) => [notice.credential.kind, notice.credential.label, notice.actor])).toEqual([
      ['plugin', 'Orchard', admin.principalId], ['mcp-client', 'Desk CLI', admin.principalId], ['passkey', 'YubiKey', admin.principalId],
    ]);
    expect(await audit()).toEqual([
      ['credential.revoke', admin.principalId, member.principalId],
      ['credential.revoke', admin.principalId, member.principalId],
      ['credential.revoke', admin.principalId, member.principalId],
    ]);
  });

  it('shows and changes only a person’s own MCP clients in Settings, while People › revoke still removes another’s', async () => {
    const owner = await account(capabilities);
    await env.USER_SETTINGS.getByName(env.ACCOUNT_ID).setHandle('bootstrap', 0, env.TENANT_ID);
    const admin = await person('admin');
    const maya = await person('member');
    const rina = await person('member', true);
    // Rina's clients, recorded before connections named their person: each device's author is Rina.
    for (const [connectionId, label] of [['sketch', 'Sketch CLI'], ['draft', 'Draft CLI']]) {
      const client = await delegatedClient(rina.vault, { userId: env.ACCOUNT_ID, deviceId: rina.deviceId, key: rina.signingPrivateKey }, { label: 'MCP' });
      await runInDurableObject(rina.vault, (_instance, state) => {
        state.storage.sql.exec("INSERT INTO mcp_connections(id, label, device_id, sealed_key, token_hash, created_at, updated_at, oauth_json, kind) VALUES (?, ?, ?, 'sealed', NULL, ?, ?, NULL, 'token')", connectionId, label, client.deviceId, new Date().toISOString(), new Date().toISOString());
      });
    }
    const settings = async (from: Caller, operation: 'status' | 'disable', payload: object = {}) => {
      const path = `/v1/mcp-access/${operation}`;
      const body = new TextEncoder().encode(JSON.stringify({ userId: env.ACCOUNT_ID, ...payload }));
      const response = await SELF.fetch(new Request(new URL(path, env.ACCOUNT_URL), { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-gitspace-user': env.ACCOUNT_ID, [RPC_DEVICE_HEADER]: signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.signingPrivateKey, method: 'POST', path, body }) } }));
      return { status: response.status, result: mcpAccessResultSchema.parse(await response.json()) };
    };
    const connectionsOf = async (from: Caller) => {
      const { result } = await settings(from, 'status');
      return result.status === 'ok' ? result.value.connections.map((connection) => connection.connectionId).toSorted() : result.error.message;
    };

    expect(await connectionsOf(rina)).toEqual(['draft', 'sketch']);
    expect(await connectionsOf(maya)).toEqual([]);
    expect(await connectionsOf(admin)).toEqual([]);
    expect(await connectionsOf(owner)).toEqual([]);
    const { result: status } = await settings(maya, 'status');
    const revision = status.status === 'ok' ? status.value.revision : -1;
    expect(await settings(maya, 'disable', { connectionId: 'sketch', expectedRevision: revision })).toMatchObject({ status: 404, result: { status: 'error', error: { code: 'MCP_NOT_FOUND' } } });
    expect(await connectionsOf(rina)).toEqual(['draft', 'sketch']);

    await value(admin, 'people.revoke', { principalId: rina.principalId, kind: 'mcp-client', id: 'sketch' });
    await value(owner, 'people.revoke', { principalId: rina.principalId, kind: 'mcp-client', id: 'draft' });
    expect(await connectionsOf(rina)).toEqual([]);
  });

  it('shows full presence only to people sharing a project, else online or offline, and records a device\'s use once per five minutes', async () => {
    const owner = await account(capabilities);
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    const [ada, lin, sol] = await Promise.all([person('member'), person('member'), person('member')]);
    for (const fixture of [ada, lin]) await value(owner, 'projects.members.add', { projectId, principalId: fixture.principalId, roleId: 'engineer' });
    const PresenceSchema = z.array(z.object({ principalId: z.string(), online: z.boolean(), limited: z.boolean(), since: z.string().nullable(), where: z.object({ projectId: z.string(), workspaceId: z.string() }).nullable(), lastSeen: z.string().nullable() }));
    const presenceOf = async (viewer: Caller, principalId: string) => PresenceSchema.parse(await value(viewer, 'people.presence')).find((entry) => entry.principalId === principalId);

    const watching = await liveSocket(ada);
    const linTab = await liveSocket(lin);
    const solTab = await liveSocket(sol);
    try {
      await watching.subscribe(accountLiveKey('people'));
      linTab.socket.send(JSON.stringify({ type: 'presence', workspace: spaceId }));
      expect(await watching.next()).toMatchObject({ resource: 'people' });
      await vi.waitFor(async () => expect(await presenceOf(ada, lin.principalId)).toEqual({
        principalId: lin.principalId, online: true, limited: false, since: expect.any(String), where: { projectId, workspaceId: spaceId }, lastSeen: expect.any(String),
      }));
      // Sol shares no project with Ada, nor (in none) with the Owner: online or offline only, both ways.
      expect(await presenceOf(ada, sol.principalId)).toEqual({ principalId: sol.principalId, online: true, limited: true, since: null, where: null, lastSeen: null });
      expect(await presenceOf(sol, lin.principalId)).toEqual({ principalId: lin.principalId, online: true, limited: true, since: null, where: null, lastSeen: null });
      expect(await presenceOf(sol, env.ACCOUNT_ID)).toMatchObject({ online: false, limited: true });
      expect(await presenceOf(ada, env.ACCOUNT_ID)).toMatchObject({ online: false, limited: false });
      expect(await presenceOf(owner, sol.principalId)).toMatchObject({ online: true, limited: false });

      // A second tab within five minutes writes no new last use.
      const used = () => runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => state.storage.sql
        .exec<{ last_used_at: number }>('SELECT last_used_at FROM device_use WHERE device_id = ?', lin.deviceId).toArray().map((row) => row.last_used_at));
      await vi.waitFor(async () => expect(await used()).toHaveLength(1));
      const [first] = await used();
      const again = await liveSocket(lin);
      again.socket.close();
      expect(await used()).toEqual([first]);

      linTab.socket.close();
      await vi.waitFor(async () => expect(await presenceOf(ada, lin.principalId)).toMatchObject({ online: false, since: null, where: null, lastSeen: expect.any(String) }));
    } finally {
      watching.socket.close();
      linTab.socket.close();
      solTab.socket.close();
    }
  });

  const AuditPageSchema = z.object({ entries: z.array(z.object({ actorId: z.string().nullable(), action: z.string(), subject: z.string().nullable(), projectId: z.string().nullable(), text: z.string(), redacted: z.boolean() })), cursor: z.number().nullable() });
  it('reads the audit log to Owners and Admins only, redacting for an Admin the projects they are not in', async () => {
    const owner = await account(capabilities);
    const { projectId } = await inspectorWorkspace(owner.userId);
    const project = `Saved inspection ${projectId}`;
    const [admin, member] = await Promise.all([person('admin'), person('member')]);
    const from = new Date().toISOString();
    await value(owner, 'projects.members.add', { projectId, principalId: member.principalId, roleId: 'engineer' });
    const domain = `${crypto.randomUUID().slice(0, 8)}.crumbco.example`;
    await value(admin, 'team.domains.add', { domain });
    const read = async (caller: Caller) => AuditPageSchema.parse(await value(caller, 'audit.list', { filter: { from } })).entries.map((row) => [row.action, row.actorId, row.subject, row.redacted, row.text]);

    expect(await call(member, 'audit.list', { filter: {} })).toMatchObject({ status: 403, text: expect.stringContaining('Your team role (Member) can\'t read the audit log') });
    expect(await call(member, 'audit.export', { filter: {}, format: 'csv' })).toMatchObject({ status: 403 });
    expect(await read(owner)).toEqual([
      ['domain.add', admin.principalId, null, false, `Allowed invitations to @${domain}`],
      ['project.member.add', env.ACCOUNT_ID, member.principalId, false, `Added ${member.principalId} to ${project} as Engineer`],
    ]);
    expect(await read(admin)).toEqual([
      ['domain.add', admin.principalId, null, false, `Allowed invitations to @${domain}`],
      ['project.member.add', null, null, true, `Activity in ${project}, a project you’re not in`],
    ]);
    // Once in the project, the Admin reads its rows too, their own join among them.
    await value(admin, 'projects.members.join', { projectId });
    expect((await read(admin)).map(([action, actor, subject, redacted]) => [action, actor, subject, redacted])).toEqual([
      ['project.member.join', admin.principalId, admin.principalId, false],
      ['domain.add', admin.principalId, null, false],
      ['project.member.add', env.ACCOUNT_ID, member.principalId, false],
    ]);

    const ExportSchema = z.object({ format: z.string(), body: z.string(), rows: z.number(), cursor: z.object({ after: z.number(), exported: z.number() }).nullable(), truncated: z.boolean() });
    const csv = ExportSchema.parse(await value(owner, 'audit.export', { filter: { from, group: 'team' }, format: 'csv' }));
    expect(csv).toMatchObject({ format: 'csv', rows: 3, cursor: null, truncated: false });
    expect(csv.body.split('\r\n')).toEqual(['at,actor,via,group,action,projectId,workspaceId,subject,confirmedWith,text,outcome', expect.stringContaining(',project.member.join,'), expect.stringContaining(`,domain.add,,,,,Allowed invitations to @${domain},done`), expect.stringContaining(`,project.member.add,${projectId},`)]);
    const json = ExportSchema.parse(await value(admin, 'audit.export', { filter: { from, actor: env.ACCOUNT_ID }, format: 'json' }));
    expect(z.array(z.object({ action: z.string() })).parse(JSON.parse(json.body))).toEqual([expect.objectContaining({ action: 'project.member.add' })]);
  });

  it('exports in parts under the RPC size limit, ending after 100,000 rows and saying more matched', async () => {
    const owner = await account(capabilities);
    const actor = `p-bulk-${crypto.randomUUID()}`;
    await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).append(Array.from({ length: AUDIT_EXPORT_MAX_ROWS + 1 }, (_, index) => auditEntry(`bulk:${actor}:${index}`, Date.now(), { actor, action: 'domain.add', subject: null, detail: {} })));
    const PartSchema = z.object({ body: z.string(), rows: z.number(), cursor: z.object({ after: z.number(), exported: z.number() }).nullable(), truncated: z.boolean() });
    let part = PartSchema.parse(await value(owner, 'audit.export', { filter: { actor }, format: 'csv' }));
    let rows = part.rows;
    expect(part.body.split('\r\n')[0]).toBe('at,actor,via,group,action,projectId,workspaceId,subject,confirmedWith,text,outcome');
    while (part.cursor !== null) {
      expect(part.truncated).toBe(false);
      part = PartSchema.parse(await value(owner, 'audit.export', { filter: { actor }, format: 'csv', cursor: part.cursor }));
      expect(part.body.startsWith('at,')).toBe(false);
      rows += part.rows;
    }
    expect({ rows, truncated: part.truncated }).toEqual({ rows: AUDIT_EXPORT_MAX_ROWS, truncated: true });
  }, 300_000);

  it('records the passkey that confirmed a team change, a confirmation that failed, and who revoked a device', async () => {
    await account(capabilities);
    const admin = await person('admin', true);
    const member = await person('member');
    const adminBrowser = { deviceId: admin.deviceId, key: admin.signingPrivateKey };
    const yubikey = await softwareAuthenticator();
    expect((await enrollPasskey(adminBrowser, yubikey)).status).toBe(200);
    const promote = { principalId: member.principalId, accountRole: 'admin' };
    const misdirected = await passkeyProof(adminBrowser, yubikey, { purpose: 'team.account-role.set', targets: [admin.principalId, 'admin'] });
    expect((await call(admin, 'people.setAccountRole', promote, misdirected)).text).toContain('issued for another action');
    expect(await value(admin, 'people.setAccountRole', promote, await passkeyProof(adminBrowser, yubikey, { purpose: 'team.account-role.set', targets: [member.principalId, 'admin'] }))).toMatchObject({ accountRole: 'admin' });
    expect(await value(admin, 'devices.revoke', { deviceId: member.deviceId })).toMatchObject({ deviceId: member.deviceId });
    // Revoking it again changes nothing, so records nothing.
    expect(await value(admin, 'devices.revoke', { deviceId: member.deviceId })).toMatchObject({ deviceId: member.deviceId });
    await env.CREDENTIALS.getByName(env.ACCOUNT_ID).forwardAudit();
    const page = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: {}, scope: { kind: 'all' }, cursor: null, limit: 1_000 });
    expect(page.rows.toReversed().map((row) => [row.action, row.actor, row.subject, row.confirmedWith])).toEqual([
      ['passkey.enroll', admin.principalId, admin.principalId, 'bootstrap'],
      ['step-up.failed', admin.principalId, admin.principalId, null],
      ['person.role', admin.principalId, member.principalId, yubikey.credentialId],
      ['device.revoke', admin.principalId, member.principalId, null],
    ]);
  });

  it('tells a reader whether a passkey or the recovery key confirmed a change, and nothing for a bootstrap', async () => {
    const owner = await account(capabilities);
    const admin = await person('admin', true);
    const member = await person('member');
    const adminBrowser = { deviceId: admin.deviceId, key: admin.signingPrivateKey };
    const yubikey = await softwareAuthenticator();
    expect((await enrollPasskey(adminBrowser, yubikey)).status).toBe(200);
    await value(admin, 'people.setAccountRole', { principalId: member.principalId, accountRole: 'admin' }, await passkeyProof(adminBrowser, yubikey, { purpose: 'team.account-role.set', targets: [member.principalId, 'admin'] }));
    await value(owner, 'people.setAccountRole', { principalId: member.principalId, accountRole: 'owner' }, await stepUp(owner, 'team.account-role.set', [member.principalId, 'owner']));
    const listed = z.object({ entries: z.array(z.object({ action: z.string(), confirmedWith: z.string().nullable() })) }).parse(await value(owner, 'audit.list', { filter: {} }));
    expect(listed.entries.toReversed().map((row) => [row.action, row.confirmedWith])).toEqual([['passkey.enroll', null], ['person.role', 'passkey'], ['person.role', 'recovery-key']]);
    const csv = z.object({ body: z.string() }).parse(await value(owner, 'audit.export', { filter: {}, format: 'csv' }));
    expect(csv.body.split('\r\n').slice(1).toReversed().map((line) => line.split(',')[8])).toEqual(['', 'passkey', 'recovery-key']);
  });

  describe('secret rules', () => {
    /** A project with a Lead and an Engineer (Members), project secret DEPLOY_KEY and team secret SHARED granted to it. */
    async function secretsProject() {
      const owner = await account(capabilities);
      const { projectId } = await inspectorWorkspace(owner.userId);
      await env.PROJECT_SECRETS.getByName(owner.userId).bootstrap({ userId: owner.userId, vaultKey: credentialProtocolBase64.encode(crypto.getRandomValues(new Uint8Array(32))) });
      const [lead, engineer] = await Promise.all(['lead', 'engineer'].map(async (roleId) => {
        const fixture = await person('member');
        await env.USER_PROJECTS.getByName(owner.userId).putProjectMember({ projectId, principalId: fixture.principalId, roleId, joinedVia: 'direct', addedBy: owner.userId });
        return fixture;
      }));
      await value(owner, 'secrets.put', { projectId, name: 'DEPLOY_KEY', value: 'private-secret-value' });
      await value(owner, 'secrets.account.put', { name: 'SHARED', value: 'private-secret-value' });
      await value(owner, 'secrets.account.grant', { name: 'SHARED', projectId, projectSpaceEnabled: true, workspacesEnabled: true });
      return { owner, projectId, lead: lead!, engineer: engineer! };
    }
    const RuleView = z.object({ rule: z.object({ accountRoles: z.array(z.string()), projectRoles: z.array(z.object({ projectId: z.string(), roles: z.array(z.string()) })), whileHolding: z.boolean(), delivery: z.unknown(), shellForbidden: z.boolean() }), stored: z.boolean(), revision: z.number() });
    /** The `secret.rule.set` rows written after `from`, oldest first. */
    const ruleRows = async (from: string) => {
      await env.CREDENTIALS.getByName(env.ACCOUNT_ID).forwardAudit();
      const page = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 1_000 });
      return page.rows.toReversed().filter((row) => row.action === 'secret.rule.set').map((row) => [row.actor, row.projectId, row.detail.name, row.confirmedWith]);
    };

    it('lets a Lead edit a project secret’s rule and not an Engineer, each change with a step-up recorded as what confirmed it', async () => {
      const { projectId, lead, engineer } = await secretsProject();
      const from = new Date().toISOString();
      const target = { scope: 'project', projectId, name: 'DEPLOY_KEY' };
      // A new secret is for everyone in the project.
      expect(RuleView.parse(await value(engineer, 'secrets.rule.get', target))).toEqual({ stored: false, revision: 0, rule: { accountRoles: [], projectRoles: [{ projectId, roles: ['lead', 'engineer', 'designer', 'contributor', 'viewer'] }], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false } });
      const leadsOnly = { accountRoles: [], projectRoles: [{ projectId, roles: ['lead'] }], whileHolding: true, delivery: { kind: 'shell', minutes: 15 }, shellForbidden: false };
      const change = { ...target, change: { kind: 'rule', rule: leadsOnly } };
      expect(await call(engineer, 'secrets.rule.set', change)).toEqual({ status: 403, text: JSON.stringify({ error: { code: 'PROJECT_ROLE_FORBIDDEN', message: `Your project role in Saved inspection ${projectId} (Engineer) can't edit secret rules` } }) });
      expect((await call(lead, 'secrets.rule.set', change)).text).toContain('use your recovery key, to confirm this');
      expect((await call(lead, 'secrets.rule.set', change, await stepUp(lead, 'secret.rule.set', ['project', projectId, 'SHARED']))).text).toContain('issued for another action');
      expect(await value(lead, 'secrets.rule.set', change, await stepUp(lead, 'secret.rule.set', ['project', projectId, 'DEPLOY_KEY']))).toEqual({ rule: leadsOnly, stored: true, revision: 1 });
      expect(z.array(z.object({ name: z.string(), rule: RuleView })).parse(await value(engineer, 'secrets.list', { projectId }))).toEqual([{ name: 'DEPLOY_KEY', rule: { rule: leadsOnly, stored: true, revision: 1 } }]);
      // A Lead who is not an Admin never forbids the shell, alone or in a whole rule.
      expect((await call(lead, 'secrets.rule.set', { ...target, change: { kind: 'shellForbidden', forbidden: true } })).text).toContain('Your team role (Member) can\'t manage team secrets');
      expect((await call(lead, 'secrets.rule.set', { ...target, change: { kind: 'rule', rule: { ...leadsOnly, delivery: { kind: 'scripts' }, shellForbidden: true } } }, await stepUp(lead, 'secret.rule.set', ['project', projectId, 'DEPLOY_KEY']))).text).toContain('Only Owners and Admins forbid or allow unlocking a secret');
      expect(await ruleRows(from)).toEqual([[lead.principalId, projectId, 'DEPLOY_KEY', 'root']]);
    });

    it('lets an Admin forbid the shell on any secret, a project’s they are not in too, and keeps team rules to Owners and Admins', async () => {
      const { owner, projectId, lead } = await secretsProject();
      const admin = await person('admin');
      const from = new Date().toISOString();
      const target = { scope: 'project', projectId, name: 'DEPLOY_KEY' };
      const shell = { accountRoles: [], projectRoles: [{ projectId, roles: ['lead'] }], whileHolding: true, delivery: { kind: 'shell', minutes: 15 }, shellForbidden: false };
      await value(lead, 'secrets.rule.set', { ...target, change: { kind: 'rule', rule: shell } }, await stepUp(lead, 'secret.rule.set', ['project', projectId, 'DEPLOY_KEY']));
      const forbid = { ...target, change: { kind: 'shellForbidden', forbidden: true } };
      expect((await call(admin, 'secrets.rule.set', forbid)).text).toContain('use your recovery key, to confirm this');
      expect(await value(admin, 'secrets.rule.set', forbid, await stepUp(admin, 'secret.rule.set', ['project', projectId, 'DEPLOY_KEY']))).toEqual({ rule: { ...shell, delivery: { kind: 'scripts' }, shellForbidden: true }, stored: true, revision: 2 });
      // The Lead keeps editing the rest of the rule; the shell stays forbidden.
      expect((await call(lead, 'secrets.rule.set', { ...target, change: { kind: 'rule', rule: shell } }, await stepUp(lead, 'secret.rule.set', ['project', projectId, 'DEPLOY_KEY']))).text).toContain('Only Owners and Admins forbid or allow unlocking a secret');
      expect((await call(lead, 'secrets.rule.set', { ...target, change: { kind: 'rule', rule: { ...shell, shellForbidden: true } } }, await stepUp(lead, 'secret.rule.set', ['project', projectId, 'DEPLOY_KEY']))).text).toContain('Unlocking is forbidden for DEPLOY_KEY');

      const team = { scope: 'team', name: 'SHARED' };
      // Turned on in the project, it is for everyone there.
      expect(await value(lead, 'secrets.rule.get', team)).toMatchObject({ stored: true, revision: 1, rule: { accountRoles: [], projectRoles: [{ projectId, roles: ['lead', 'engineer', 'designer', 'contributor', 'viewer'] }] } });
      const owners = { accountRoles: ['owner', 'admin'], projectRoles: [{ projectId, roles: [] }], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false };
      expect(await call(lead, 'secrets.rule.set', { ...team, change: { kind: 'rule', rule: owners } })).toEqual({ status: 403, text: JSON.stringify({ error: { code: 'ACCOUNT_ROLE_FORBIDDEN', message: 'Your team role (Member) can\'t manage team secrets' } }) });
      expect(await value(admin, 'secrets.rule.set', { ...team, change: { kind: 'shellForbidden', forbidden: true } }, await stepUp(admin, 'secret.rule.set', ['team', 'SHARED']))).toMatchObject({ rule: { shellForbidden: true }, revision: 2 });
      expect(await value(owner, 'secrets.rule.set', { ...team, change: { kind: 'rule', rule: { ...owners, shellForbidden: true } } }, await stepUp(owner, 'secret.rule.set', ['team', 'SHARED']))).toEqual({ rule: { ...owners, shellForbidden: true }, stored: true, revision: 3 });
      expect(await ruleRows(from)).toEqual([
        [lead.principalId, projectId, 'DEPLOY_KEY', 'root'],
        [admin.principalId, projectId, 'DEPLOY_KEY', 'root'],
        [admin.principalId, null, 'SHARED', 'root'],
        [owner.userId, null, 'SHARED', 'root'],
      ]);
    });

    it('keeps secrets given only while holding off team servers, at save and at rule set, and on a personal server', async () => {
      const { owner, projectId, lead } = await secretsProject();
      const holding = { accountRoles: [], projectRoles: [{ projectId, roles: ['lead'] }], whileHolding: true, delivery: { kind: 'scripts' }, shellForbidden: false };
      await value(lead, 'secrets.rule.set', { scope: 'project', projectId, name: 'DEPLOY_KEY', change: { kind: 'rule', rule: holding } }, await stepUp(lead, 'secret.rule.set', ['project', projectId, 'DEPLOY_KEY']));
      const bound = (name: string) => ({ id: 'ledger', label: 'Ledger', enabled: false, target: { kind: 'workspace' }, transport: { type: 'http', url: 'https://ledger.example/mcp', headers: [{ name: 'Authorization', secret: { source: 'project', name } }] }, timeoutMs: 5_000 });
      const noHolder = 'DEPLOY_KEY’s rule allows it only while holding the workspace, and a team server has no holder: it runs for every project that turns it on';
      expect((await call(owner, 'mcp.connections.create', { scope: 'team', connection: bound('DEPLOY_KEY') })).text).toContain(noHolder);
      expect(await value(owner, 'mcp.connections.create', { scope: 'personal', connection: { ...bound('DEPLOY_KEY'), id: 'own-ledger' } })).toMatchObject({ scope: 'personal' });
      expect(await value(owner, 'mcp.connections.create', { scope: 'team', connection: bound('SHARED') })).toMatchObject({ scope: 'team', revision: 1 });
      expect((await call(owner, 'mcp.connections.update', { scope: 'team', connectionId: 'ledger', expectedRevision: 1, connection: bound('DEPLOY_KEY') })).text).toContain(noHolder);

      const owners = { accountRoles: ['owner', 'admin'], projectRoles: [], whileHolding: true, delivery: { kind: 'scripts' }, shellForbidden: false };
      const team = { scope: 'team', name: 'SHARED' };
      expect((await call(owner, 'secrets.rule.set', { ...team, change: { kind: 'rule', rule: owners } }, await stepUp(owner, 'secret.rule.set', ['team', 'SHARED']))).text)
        .toContain('The team server Ledger binds SHARED, and a team server has no holder: it runs for every project that turns it on');
      expect(await value(owner, 'secrets.rule.set', { ...team, change: { kind: 'rule', rule: { ...owners, whileHolding: false } } }, await stepUp(owner, 'secret.rule.set', ['team', 'SHARED']))).toMatchObject({ rule: { whileHolding: false }, stored: true });
    });

    it('lets a Lead define what a project asks each holder for and not an Engineer, and keeps each person’s value theirs', async () => {
      const { owner, projectId, lead, engineer } = await secretsProject();
      const ask = { projectId, name: 'FIGMA_TOKEN', description: 'Your Figma personal access token' };
      expect(await call(engineer, 'secrets.asks.set', ask)).toEqual({ status: 403, text: JSON.stringify({ error: { code: 'PROJECT_ROLE_FORBIDDEN', message: `Your project role in Saved inspection ${projectId} (Engineer) can't edit secret rules` } }) });
      expect(await value(lead, 'secrets.asks.set', ask)).toMatchObject({ ...ask, updatedBy: lead.principalId, filled: 0 });
      expect(await value(engineer, 'secrets.asks.list', { projectId })).toMatchObject([{ ...ask, filled: 0 }]);

      const set = z.object({ value: z.object({ revision: z.number() }).nullable() }).parse(await value(engineer, 'secrets.personal.set', { projectId, name: 'FIGMA_TOKEN', value: 'engineer-figma-value' }));
      expect(set.value).toMatchObject({ revision: 1 });
      const mine = await value(engineer, 'secrets.personal.list', {});
      expect(mine).toMatchObject([{ projectId, name: 'FIGMA_TOKEN', value: { revision: 1 }, narrowed: null }]);
      expect(JSON.stringify(mine)).not.toContain('engineer-figma-value');
      // Nobody else lists it, the account's Owner included, and nobody else's call changes it.
      for (const other of [lead, owner]) expect(await value(other, 'secrets.personal.list', {})).toMatchObject([{ name: 'FIGMA_TOKEN', value: null }]);
      expect(await value(lead, 'secrets.personal.delete', { projectId, name: 'FIGMA_TOKEN' })).toEqual({ deleted: false });
      expect(await value(lead, 'secrets.asks.list', { projectId })).toMatchObject([{ name: 'FIGMA_TOKEN', filled: 1 }]);

      const bound = { accountRoles: [], projectRoles: [{ projectId, roles: ['lead', 'engineer', 'designer', 'contributor'] }], whileHolding: true, delivery: { kind: 'shell', minutes: 15 }, shellForbidden: false };
      expect((await call(engineer, 'secrets.personal.rule.set', { projectId, name: 'FIGMA_TOKEN', rule: { ...bound, delivery: { kind: 'shell', minutes: 60 } } })).text).toContain(`Saved inspection ${projectId}’s rule allows 15 min at most: you can narrow it, not widen it`);
      const scripts = { ...bound, delivery: { kind: 'scripts' } };
      expect(await value(engineer, 'secrets.personal.rule.set', { projectId, name: 'FIGMA_TOKEN', rule: scripts })).toMatchObject({ bound, narrowed: scripts });
      expect(await value(lead, 'secrets.asks.delete', { projectId, name: 'FIGMA_TOKEN' })).toEqual({ deleted: true });
      expect(await value(engineer, 'secrets.personal.list', {})).toEqual([]);
    });

    it('lets a Lead set an ask’s rule with a step-up naming the ask, not an Engineer; a holder’s narrowing the new rule doesn’t bound is dropped', async () => {
      const { projectId, lead, engineer } = await secretsProject();
      const from = new Date().toISOString();
      await value(lead, 'secrets.asks.set', { projectId, name: 'GITHUB_PASSWORD', description: 'Your GitHub password' });
      const bound = { accountRoles: [], projectRoles: [{ projectId, roles: ['lead', 'engineer'] }], whileHolding: true, delivery: { kind: 'shell', minutes: 15 }, shellForbidden: false };
      for (const [holder, narrowed] of [[engineer, { ...bound, delivery: { kind: 'shell', minutes: 10 } }], [lead, { ...bound, delivery: { kind: 'scripts' } }]] as const) {
        await value(holder, 'secrets.personal.set', { projectId, name: 'GITHUB_PASSWORD', value: 'holder-value' });
        await value(holder, 'secrets.personal.rule.set', { projectId, name: 'GITHUB_PASSWORD', rule: narrowed });
      }
      const autofill = { ...bound, delivery: { kind: 'autofill', origins: ['github.com'] } };
      const change = { projectId, name: 'GITHUB_PASSWORD', rule: autofill };
      expect(await call(engineer, 'secrets.asks.rule.set', change)).toEqual({ status: 403, text: JSON.stringify({ error: { code: 'PROJECT_ROLE_FORBIDDEN', message: `Your project role in Saved inspection ${projectId} (Engineer) can't edit secret rules` } }) });
      expect((await call(lead, 'secrets.asks.rule.set', change)).text).toContain('use your recovery key, to confirm this');
      // A step-up for a project secret of the same name confirms nothing here.
      expect((await call(lead, 'secrets.asks.rule.set', change, await stepUp(lead, 'secret.rule.set', ['project', projectId, 'GITHUB_PASSWORD']))).text).toContain('issued for another action');
      expect((await call(lead, 'secrets.asks.rule.set', { ...change, rule: { ...autofill, shellForbidden: true } }, await stepUp(lead, 'secret.rule.set', ['ask', projectId, 'GITHUB_PASSWORD']))).text).toContain('Only Owners and Admins forbid or allow unlocking a secret');
      expect(await value(lead, 'secrets.asks.rule.set', change, await stepUp(lead, 'secret.rule.set', ['ask', projectId, 'GITHUB_PASSWORD']))).toMatchObject({ ask: { name: 'GITHUB_PASSWORD', rule: autofill, updatedBy: lead.principalId }, cleared: 1 });
      expect(await value(engineer, 'secrets.asks.list', { projectId })).toMatchObject([{ name: 'GITHUB_PASSWORD', rule: autofill }]);
      // The Engineer's shell narrowing would widen an autofill rule, so their value reads the ask's; the Lead's scripts-only stays.
      expect(await value(engineer, 'secrets.personal.list', {})).toMatchObject([{ name: 'GITHUB_PASSWORD', bound: autofill, narrowed: null }]);
      expect(await value(lead, 'secrets.personal.list', {})).toMatchObject([{ name: 'GITHUB_PASSWORD', bound: autofill, narrowed: { delivery: { kind: 'scripts' } } }]);
      expect(await ruleRows(from)).toEqual([[lead.principalId, projectId, 'GITHUB_PASSWORD', 'root']]);
    });

    const PeopleView = z.array(z.object({ name: z.string(), askedBy: z.object({ principalId: z.string() }).nullable(), people: z.array(z.object({ principalId: z.string(), state: z.string(), note: z.string(), answer: z.string() })) }));

    it('tells a project’s Leads and the Owner who still owes a value, never the value, and refuses an Engineer and an Admin who is not in the project', async () => {
      const { owner, projectId, lead, engineer } = await secretsProject();
      const viewer = await person('member');
      await env.USER_PROJECTS.getByName(owner.userId).putProjectMember({ projectId, principalId: viewer.principalId, roleId: 'viewer', joinedVia: 'direct', addedBy: owner.userId });
      await value(lead, 'secrets.asks.set', { projectId, name: 'FIGMA_TOKEN', description: 'Your Figma token' });
      await value(engineer, 'secrets.personal.set', { projectId, name: 'FIGMA_TOKEN', value: 'private-secret-value' });
      for (const reader of [lead, owner]) {
        const { text } = await call(reader, 'secrets.asks.people', { projectId });
        expect(text).not.toContain('private-secret-value');
        const [ask] = PeopleView.parse(await value(reader, 'secrets.asks.people', { projectId }));
        expect(ask?.askedBy).toEqual({ principalId: lead.principalId });
        const states = new Map(ask?.people.map((entry) => [entry.principalId, entry.state]));
        // A Viewer's role may not use it, so nobody waits for theirs.
        expect([states.get(engineer.principalId), states.get(lead.principalId), states.get(viewer.principalId)]).toEqual(['set', 'waiting', undefined]);
      }
      expect(await call(engineer, 'secrets.asks.people', { projectId })).toMatchObject({ status: 403, text: expect.stringContaining('PROJECT_ROLE_FORBIDDEN') });
      const admin = await person('admin');
      expect((await call(admin, 'secrets.asks.people', { projectId })).text).not.toContain('FIGMA_TOKEN');
    });

    it('takes “I don’t have one” back to who asked and to nobody else, and the answer back to whoever said it', async () => {
      const { owner, projectId, lead, engineer } = await secretsProject();
      const ask = { projectId, name: 'FIGMA_TOKEN' };
      await value(lead, 'secrets.asks.set', { ...ask, description: 'Your Figma token' });
      const Asked = z.array(z.object({ name: z.string(), wanted: z.boolean(), askedBy: z.object({ principalId: z.string() }).nullable(), told: z.object({ note: z.string(), answer: z.object({ text: z.string() }).nullable() }).nullable() }));
      const mine = async () => Asked.parse(await value(engineer, 'secrets.personal.asked'))[0];
      expect(await mine()).toEqual({ name: 'FIGMA_TOKEN', wanted: true, askedBy: { principalId: lead.principalId }, told: null });
      expect((await call(engineer, 'secrets.personal.decline', { ...ask, note: `ghp_${'a'.repeat(30)}` })).text).toContain('looks like a password or a key');
      await value(engineer, 'secrets.personal.decline', { ...ask, note: 'I have no Figma account.' });
      const waiting = async (caller: Caller) => z.array(z.object({ name: z.string(), person: z.object({ principalId: z.string() }), note: z.string() })).parse(await value(caller, 'secrets.asks.waiting'));
      expect(await waiting(lead)).toEqual([{ name: 'FIGMA_TOKEN', person: { principalId: engineer.principalId }, note: 'I have no Figma account.' }]);
      expect([await waiting(owner), await waiting(engineer)]).toEqual([[], []]);

      const answer = (caller: Caller, reply: object) => call(caller, 'secrets.asks.answer', { ...ask, principalId: engineer.principalId, answer: reply });
      expect(await answer(engineer, { kind: 'excused' })).toMatchObject({ status: 403, text: expect.stringContaining('PROJECT_ROLE_FORBIDDEN') });
      expect((await answer(lead, { kind: 'where', text: 'Ask Maya to add you to the design team.' })).status).toBe(200);
      expect(await mine()).toMatchObject({ wanted: true, told: { answer: { text: 'Ask Maya to add you to the design team.' } } });
      expect(await waiting(lead)).toEqual([]);
      expect((await answer(owner, { kind: 'excused' })).text).toContain('Nobody waits for an answer about FIGMA_TOKEN');

      await value(engineer, 'secrets.personal.decline', { ...ask, note: '' });
      await answer(lead, { kind: 'excused' });
      expect(await mine()).toMatchObject({ wanted: false });
      expect((await call(engineer, 'secrets.personal.decline', { ...ask, note: '' })).text).toContain('Nobody asks you for FIGMA_TOKEN');
      await answer(lead, { kind: 'again' });
      expect(await mine()).toMatchObject({ wanted: true, told: null });
      // Adding a value ends what was said about having none.
      await value(engineer, 'secrets.personal.decline', { ...ask, note: '' });
      await value(engineer, 'secrets.personal.set', { ...ask, value: 'mine' });
      expect([await waiting(lead), await mine()]).toMatchObject([[], { told: null }]);
    });

    it('sends what was said to every Lead once whoever asked no longer manages the project’s secrets', async () => {
      const { owner, projectId, lead, engineer } = await secretsProject();
      await value(lead, 'secrets.asks.set', { projectId, name: 'FIGMA_TOKEN', description: 'Your Figma token' });
      await value(engineer, 'secrets.personal.decline', { projectId, name: 'FIGMA_TOKEN', note: '' });
      await env.USER_PROJECTS.getByName(owner.userId).putProjectMember({ projectId, principalId: lead.principalId, roleId: 'viewer', joinedVia: 'direct', addedBy: owner.userId });
      expect(await value(owner, 'secrets.asks.waiting')).toMatchObject([{ name: 'FIGMA_TOKEN', person: { principalId: engineer.principalId } }]);
      expect(await value(lead, 'secrets.asks.waiting')).toEqual([]);
    });

    it('names what uses each secret to those who see both, never another person’s own script, and nothing to a Viewer', async () => {
      const { owner, projectId, lead, engineer } = await secretsProject();
      const viewer = await person('member');
      await env.USER_PROJECTS.getByName(owner.userId).putProjectMember({ projectId, principalId: viewer.principalId, roleId: 'viewer', joinedVia: 'direct', addedBy: owner.userId });
      const store = env.PROJECT_SECRETS.getByName(owner.userId);
      const submit = (name: string, scope: 'project' | 'personal', secrets: string[]) => store.submitScript({
        name, description: 'Deploys', declaration: { body: 'echo deploy', manifest: { secrets, inputs: [], prompts: [], network: [], profile: null } }, scope, submittedBy: engineer.principalId, submittedVia: null,
        projectId, projectName: 'Riverbend Bakery', workspaceId: null, conversationId: null,
      });
      await submit('deploy-preview', 'project', ['DEPLOY_KEY', 'SHARED']);
      await submit('my-deploy', 'personal', ['DEPLOY_KEY']);
      await value(owner, 'mcp.connections.create', { scope: 'team', connection: { id: 'ledger', label: 'Ledger', enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: 'https://ledger.example/mcp', headers: [{ name: 'Authorization', secret: { source: 'project', name: 'SHARED' } }] }, timeoutMs: 5_000 } });
      const Uses = z.array(z.object({ scope: z.string(), projectId: z.string().nullable(), name: z.string(), uses: z.array(z.object({ kind: z.string(), name: z.string() })) }));
      const uses = async (caller: Caller) => Object.fromEntries(Uses.parse(await value(caller, 'secrets.uses')).map((entry) => [`${entry.scope}:${entry.name}`, entry.uses.map((use) => `${use.kind} ${use.name}`).sort()]));
      // The connection is on in no project yet, so it gets nothing.
      expect(await uses(lead)).toEqual({ 'project:DEPLOY_KEY': ['script deploy-preview'], 'team:SHARED': ['script deploy-preview'] });
      await value(owner, 'mcp.grants.put', { projectId, connectionId: 'ledger', enabled: true, projectSpaceEnabled: true, workspacesEnabled: true, expectedRevision: 0 });
      expect(await uses(engineer)).toEqual({ 'project:DEPLOY_KEY': ['script deploy-preview', 'script my-deploy'], 'team:SHARED': ['plugin Ledger', 'script deploy-preview'] });
      expect(await uses(viewer)).toEqual({});
      // A project's own secret of the name takes the team's place there.
      await value(lead, 'secrets.put', { projectId, name: 'SHARED', value: 'private-secret-value' });
      expect(await uses(lead)).toEqual({ 'project:DEPLOY_KEY': ['script deploy-preview'], 'project:SHARED': ['plugin Ledger', 'script deploy-preview'] });
    });
  });

  describe('step-up on every surface', () => {
    const projectOf = async (projectId: string) => {
      const project = (await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).list()).find((entry) => entry.id === projectId);
      if (!project) throw new Error(`No project ${projectId}`);
      return project;
    };
    /** The log's rows of `action` written after `from`. */
    const auditRows = async (from: string, action: string) => (await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 1_000 })).rows.filter((row) => row.action === action);
    /** An MCP client labelled Claude Code acting for `principalId`. */
    async function clientOf(principalId: string, accountRole: 'owner' | 'admin' | 'member' = 'member', extra: readonly DeviceCapability[] = []) {
      const key = crypto.getRandomValues(new Uint8Array(32));
      const invite = signDeviceInvite({ version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'client', label: 'Claude Code', scope: { kind: 'user' }, capabilities: [...capabilities, ...extra], canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://api.gitspace.sh' }, tenantRootPrivateKey);
      const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Claude Code', boundAt: Date.now(), signingPrivateKey: key });
      const enrolled = await env.CREDENTIALS.getByName(env.ACCOUNT_ID).enrollDevice({ invite, binding });
      if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
      if (accountRole !== 'owner') await actAs(binding.deviceId, principalId, accountRole);
      return rpcSigner(binding.deviceId, key);
    }
    /** `POST /api/confirm` signed by `from`'s browser, with a step-up when given. */
    const confirmPage = async (from: Caller, body: object, proof: string | null = null) => {
      const bytes = new TextEncoder().encode(JSON.stringify(body));
      const headers: Record<string, string> = { 'content-type': 'application/json', 'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.signingPrivateKey, method: 'POST', path: CONFIRM_API_PATH, body: bytes }) };
      if (proof) headers[STEP_UP_HEADER] = proof;
      const response = await SELF.fetch(new Request(new URL(CONFIRM_API_PATH, env.ACCOUNT_URL), { method: 'POST', body: bytes, headers }));
      return { status: response.status, json: z.looseObject({}).parse(await response.json()) };
    };
    const Refusal = z.object({ error: z.object({ code: z.string(), message: z.string(), confirmation: z.object({ id: z.string(), url: z.string(), change: z.string(), expiresAt: z.string() }) }) });

    it('refuses a browser’s base-branch, archive and delete call without its passkey proof, and runs one whose proof names it, recording what confirmed it', async () => {
      const owner = await account(capabilities);
      const { projectId } = await inspectorWorkspace(owner.userId);
      const from = new Date().toISOString();
      const { revision } = await projectOf(projectId);
      const archive = { projectId, expectedRevision: revision };
      for (const [path, input] of [['project.setBaseBranch', { ...archive, baseBranch: 'develop' }], ['project.archive', archive], ['project.delete', archive]] as const) {
        const refused = await call(owner, path, input);
        expect(refused.status).toBe(403);
        expect(refused.text).toContain('If GitSpace did not ask you to confirm, reload the page to load the version that does');
      }
      expect((await call(owner, 'project.archive', archive, await stepUp(owner, 'project.archive', [`${projectId}-other`]))).text).toContain('issued for another action');
      expect(await projectOf(projectId)).toMatchObject({ lifecycle: 'active', revision });
      expect(await value(owner, 'project.archive', archive, await stepUp(owner, 'project.archive', [projectId]))).toMatchObject({ kind: 'project.archive' });
      expect((await auditRows(from, 'project.archive')).map((row) => [row.actor, row.projectId, row.via, row.confirmedWith])).toEqual([[owner.userId, projectId, null, 'root']]);
    });

    it('keeps a client’s call as a pending confirmation for its person, who confirms it once in a browser; it runs as them via the client, and the client’s same call reads its answer', async () => {
      const owner = await account(capabilities);
      const { projectId } = await inspectorWorkspace(owner.userId);
      const lead = await person('member');
      await env.USER_PROJECTS.getByName(owner.userId).putProjectMember({ projectId, principalId: lead.principalId, roleId: 'lead', joinedVia: 'direct', addedBy: owner.userId });
      const client = await clientOf(lead.principalId);
      const from = new Date().toISOString();
      const archive = { projectId, expectedRevision: (await projectOf(projectId)).revision };

      const asked = await call(client, 'project.archive', archive);
      expect(asked.status).toBe(403);
      const { error } = Refusal.parse(JSON.parse(asked.text));
      const { id, url } = error.confirmation;
      expect(error).toMatchObject({ code: 'STEP_UP_CONFIRM', confirmation: { change: `Archive project Saved inspection ${projectId}` } });
      expect(url).toBe(new URL(`/confirm/${id}`, env.ACCOUNT_URL).href);
      expect(error.message).toContain(url);
      // Asked again, it waits on the same confirmation, and nothing changed.
      expect(Refusal.parse(JSON.parse((await call(client, 'project.archive', archive)).text)).error.confirmation.id).toBe(id);
      expect(await projectOf(projectId)).toMatchObject({ lifecycle: 'active' });
      expect(await auditRows(from, 'project.archive')).toEqual([]);

      // Only its person sees it, and only their own browser's step-up naming it confirms it.
      expect(await confirmPage(owner, { op: 'view', id })).toMatchObject({ status: 404, json: { error: { code: 'CONFIRMATION_NOT_FOUND' } } });
      expect(await confirmPage(lead, { op: 'view', id })).toMatchObject({ status: 200, json: { value: { id, procedure: 'project.archive', client: 'Claude Code', state: 'open', input: JSON.stringify(archive, null, 2), outcome: null } } });
      expect((await confirmPage(lead, { op: 'confirm', id })).status).toBe(403);
      expect(await confirmPage(lead, { op: 'confirm', id }, await stepUp(owner, 'confirm.action', [id]))).toMatchObject({ status: 403, json: { error: { code: 'STEP_UP_INVALID' } } });
      expect(await confirmPage(lead, { op: 'confirm', id }, await stepUp(lead, 'confirm.action', [id]))).toMatchObject({ status: 200, json: { value: { state: 'done', outcome: null } } });
      expect(await confirmPage(lead, { op: 'confirm', id }, await stepUp(lead, 'confirm.action', [id]))).toMatchObject({ status: 409, json: { error: { code: 'CONFIRMATION_NOT_OPEN' } } });
      // It ran once, as the Lead via the client, confirmed with the recovery key.
      expect((await auditRows(from, 'project.archive')).map((row) => [row.actor, row.via, row.viaDevice, row.confirmedWith])).toEqual([[lead.principalId, 'Claude Code', client.deviceId, 'root']]);

      // The client's same call reads the answer once; after that it is a new change, asked anew.
      expect(answered.parse(parse((await call(client, 'project.archive', archive)).text)).value).toMatchObject({ kind: 'project.archive' });
      expect(Refusal.parse(JSON.parse((await call(client, 'project.archive', archive)).text)).error.confirmation.id).not.toBe(id);
      expect(await auditRows(from, 'project.archive')).toHaveLength(1);
    });

    it('elicits passkey confirmation for MCP invites.create, invites.resend, and sensitive people.* mutations while letting non-step-up people.* changes run directly', async () => {
      const owner = await account(capabilities, 'browser', { kind: 'user' }, true);
      const { projectId } = await inspectorWorkspace(owner.userId);
      const client = await clientOf(owner.userId, 'owner', ['account.admin']);
      const member = await person('member', true);
      const otherOwner = await person('admin', true);
      await value(owner, 'people.setAccountRole', { principalId: otherOwner.principalId, accountRole: 'owner' }, await stepUp(owner, 'team.account-role.set', [otherOwner.principalId, 'owner']));
      await value(owner, 'team.domains.add', { domain: 'studio.crumbco.example' });
      const from = new Date().toISOString();

      // 1. invites.create from an MCP client (no invite token): waits on confirmation, requires browser-signed invite on confirm, returns link on retry.
      const createInput = { email: 'eliot@studio.crumbco.example', accountRole: 'member', projects: [{ projectId, roleId: 'engineer' }] };
      const askedCreate = await call(client, 'invites.create', createInput);
      expect(askedCreate.status).toBe(403);
      const createId = Refusal.parse(JSON.parse(askedCreate.text)).error.confirmation.id;
      expect(await confirmPage(owner, { op: 'confirm', id: createId }, await stepUp(owner, 'confirm.action', [createId]))).toMatchObject({ status: 400, json: { error: { code: 'INVITE_SIGNATURE_REQUIRED' } } });
      const createToken = inviteLink(owner);
      expect(await confirmPage(owner, { op: 'confirm', id: createId, invite: createToken }, await stepUp(owner, 'confirm.action', [createId]))).toMatchObject({ status: 200, json: { value: { state: 'done', outcome: null } } });
      const created = SentSchema.parse(answered.parse(parse((await call(client, 'invites.create', createInput)).text)).value);
      expect(created.invite).toMatchObject({ email: 'eliot@studio.crumbco.example', accountRole: 'member', status: 'pending' });
      expect(created.link).toBe(`${new URL('/', env.ACCOUNT_URL).href}#join=${createToken}`);

      // 2. invites.resend from an MCP client (no invite token): same confirmation + browser-signed token flow.
      const resendInput = { inviteId: created.invite.inviteId };
      const askedResend = await call(client, 'invites.resend', resendInput);
      expect(askedResend.status).toBe(403);
      const resendId = Refusal.parse(JSON.parse(askedResend.text)).error.confirmation.id;
      const resendToken = inviteLink(owner);
      expect(await confirmPage(owner, { op: 'confirm', id: resendId, invite: resendToken }, await stepUp(owner, 'confirm.action', [resendId]))).toMatchObject({ status: 200, json: { value: { state: 'done', outcome: null } } });
      const resent = SentSchema.parse(answered.parse(parse((await call(client, 'invites.resend', resendInput)).text)).value);
      expect(resent.link).toBe(`${new URL('/', env.ACCOUNT_URL).href}#join=${resendToken}`);
      await joined(resent.link);

      // 3. people.setAccountRole: promotion (member -> admin) elicits passkey; demotion (admin -> member) runs directly.
      const promoteInput = { principalId: member.principalId, accountRole: 'admin' };
      const askedPromote = await call(client, 'people.setAccountRole', promoteInput);
      expect(askedPromote.status).toBe(403);
      const promoteId = Refusal.parse(JSON.parse(askedPromote.text)).error.confirmation.id;
      expect(await confirmPage(owner, { op: 'confirm', id: promoteId }, await stepUp(owner, 'confirm.action', [promoteId]))).toMatchObject({ status: 200, json: { value: { state: 'done', outcome: null } } });
      expect(answered.parse(parse((await call(client, 'people.setAccountRole', promoteInput)).text)).value).toMatchObject({ principalId: member.principalId, accountRole: 'admin' });
      expect(await value(client, 'people.setAccountRole', { principalId: member.principalId, accountRole: 'member' })).toMatchObject({ principalId: member.principalId, accountRole: 'member' });

      // 4. people.revoke: revoking a device elicits passkey.
      const revokeInput = { principalId: member.principalId, kind: 'device', id: member.deviceId };
      const askedRevoke = await call(client, 'people.revoke', revokeInput);
      expect(askedRevoke.status).toBe(403);
      const revokeId = Refusal.parse(JSON.parse(askedRevoke.text)).error.confirmation.id;
      expect(await confirmPage(owner, { op: 'confirm', id: revokeId }, await stepUp(owner, 'confirm.action', [revokeId]))).toMatchObject({ status: 200, json: { value: { state: 'done', outcome: null } } });
      expect(answered.parse(parse((await call(client, 'people.revoke', revokeInput)).text)).value).toMatchObject({ kind: 'device', id: member.deviceId });

      // 5. people.remove: removing a Member runs directly; removing an Owner elicits passkey.
      expect(await value(client, 'people.remove', { principalId: member.principalId })).toMatchObject({ principalId: member.principalId });
      const removeOwnerInput = { principalId: otherOwner.principalId };
      const askedRemove = await call(client, 'people.remove', removeOwnerInput);
      expect(askedRemove.status).toBe(403);
      const removeId = Refusal.parse(JSON.parse(askedRemove.text)).error.confirmation.id;
      expect(await confirmPage(owner, { op: 'confirm', id: removeId }, await stepUp(owner, 'confirm.action', [removeId]))).toMatchObject({ status: 200, json: { value: { state: 'done', outcome: null } } });
      expect(answered.parse(parse((await call(client, 'people.remove', removeOwnerInput)).text)).value).toMatchObject({ principalId: otherOwner.principalId });

      // Audit rows for MCP-confirmed changes record both confirmedWith and via = 'Claude Code'.
      expect((await auditRows(from, 'invite.create')).map((row) => [row.via, row.confirmedWith])).toEqual([['Claude Code', 'root']]);
      expect((await auditRows(from, 'invite.resend')).map((row) => [row.via, row.confirmedWith])).toEqual([['Claude Code', 'root']]);
      expect((await auditRows(from, 'credential.revoke')).map((row) => [row.via, row.confirmedWith])).toEqual([['Claude Code', 'root']]);
    });
  });

  it('saves a person’s own agent preferences at the expected revision, refuses a stale revision and secret-looking text, and audits the revision and length, never the text', async () => {
    const owner = await account(capabilities);
    const member = await person('member');
    const from = new Date().toISOString();
    expect(await value(owner, 'settings.agent.get')).toEqual({ text: '', revision: 0, updatedAt: null, updatedBy: null });
    const text = 'Answer tersely.\nAsk before renaming files.';
    expect(await value(owner, 'settings.agent.set', { expectedRevision: 0, text })).toMatchObject({ text, revision: 1 });
    expect(await value(owner, 'settings.agent.get')).toMatchObject({ text, revision: 1, updatedBy: owner.deviceId });

    // A stale revision is refused and changes nothing.
    expect(parse((await call(owner, 'settings.agent.set', { expectedRevision: 0, text: 'Overwrite' })).text)).toMatchObject({ status: 'error', error: { data: { resource: 'agent-preferences', expected: 0, actual: 1 } } });
    // Text with a value that looks like a credential is refused, naming its line.
    const leaked = `Deploy with\n${['sk', 'live', 'x'.repeat(12)].join('_')}`;
    expect(parse((await call(owner, 'settings.agent.set', { expectedRevision: 1, text: leaked })).text)).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('Line 2 looks like a secret value') } } });
    expect(await value(owner, 'settings.agent.get')).toMatchObject({ text, revision: 1 });
    // They are personal: another person reads their own, none.
    expect(await value(member, 'settings.agent.get')).toMatchObject({ text: '', revision: 0 });
    expect(await value(member, 'settings.agent.set', { expectedRevision: 0, text: 'Use British spelling.' })).toMatchObject({ revision: 1 });
    expect(await value(owner, 'settings.agent.get')).toMatchObject({ text, revision: 1 });

    await env.CREDENTIALS.getByName(env.ACCOUNT_ID).forwardAudit();
    const page = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 1_000 });
    const rows = page.rows.filter((row) => row.action === 'settings.agent.set').toReversed();
    expect(rows.map((row) => [row.actor, row.group, row.detail])).toEqual([
      [env.ACCOUNT_ID, 'setting', { revision: '1', bytes: String(new TextEncoder().encode(text).byteLength) }],
      [member.principalId, 'setting', { revision: '1', bytes: '21' }],
    ]);
    expect(JSON.stringify(rows)).not.toContain('tersely');
  });
});

describe('the workspace handle', () => {
  const capabilities: DeviceCapability[] = ['rpc.read', 'rpc.write'];
  interface Caller { deviceId: string; signingPrivateKey: Uint8Array; request(envelope: unknown): Request }
  type Fixture = Caller & { principalId: string };
  /** A browser of a Member with `roleId` in `projectId`, or in no project. */
  async function member(projectId: string | null, roleId: string): Promise<Fixture> {
    const fixture = await account(capabilities);
    const principalId = `p-${roleId}-${crypto.randomUUID()}`;
    await actAs(fixture.deviceId, principalId, 'member');
    if (projectId !== null) await env.USER_PROJECTS.getByName(fixture.userId).putProjectMember({ projectId, principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    return { ...fixture, principalId };
  }
  const call = async (fixture: { request: (envelope: unknown) => Request }, path: string, input: unknown) => {
    const response = await SELF.fetch(fixture.request(single(path, input)));
    return { status: response.status, text: await response.text() };
  };
  const Handle = z.object({ status: z.literal('ok'), value: z.object({ holders: z.array(z.object({ principalId: z.string(), via: z.string(), by: z.string().nullable() })) }) });
  /** The holders a successful handle call answers, by principal id. */
  const holders = async (fixture: { request: (envelope: unknown) => Request }, path: string, workspaceId: string) => {
    const { text } = await call(fixture, path, { workspaceId });
    const parsed = Handle.safeParse(parse(text));
    if (!parsed.success) throw new Error(`${path}: ${text}`);
    return parsed.data.value.holders.map((holder) => holder.principalId);
  };
  const auditRows = async (workspaceId: string) => {
    const page = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { group: 'handle' }, scope: { kind: 'all' }, cursor: null, limit: 1_000 });
    return page.rows.filter((row) => row.workspaceId === workspaceId).toReversed().map((row) => [row.action, row.actor, row.projectId, row.outcome]);
  };

  it('lists to each person only the secrets whose rule lets their scripts use them, and reads their holding from the handle', async () => {
    const owner = await account(capabilities);
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    const [designer, engineer] = await Promise.all([member(projectId, 'designer'), member(projectId, 'engineer')]);
    const secrets = env.PROJECT_SECRETS.getByName(owner.userId);
    await secrets.bootstrap({ userId: owner.userId, vaultKey: credentialProtocolBase64.encode(crypto.getRandomValues(new Uint8Array(32))) });
    await secrets.put({ projectId, name: 'BUILD_KEY', value: 'build-value', updatedBy: owner.userId });
    await secrets.put({ projectId, name: 'OPEN', value: 'open-value', updatedBy: owner.userId });
    const roleIds = (await env.USER_PROJECTS.getByName(owner.userId).projectRoles()).map((role) => role.roleId);
    const rule = (roles: string[]) => ({ accountRoles: [], projectRoles: [{ projectId, roles }], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false });
    await secrets.setRule({ target: { scope: 'project', projectId, name: 'BUILD_KEY' }, rule: rule(['lead', 'engineer']), roleIds, updatedBy: owner.userId });
    await secrets.setRule({ target: { scope: 'project', projectId, name: 'OPEN' }, rule: rule(roleIds), roleIds, updatedBy: owner.userId });
    const listed = async (fixture: Caller) => z.object({ value: z.object({ configuredSecrets: z.array(z.string()) }) }).parse(parse((await call(fixture, 'environment.get', { spaceId })).text)).value.configuredSecrets;
    expect(await listed(engineer)).toEqual(['BUILD_KEY', 'OPEN']);
    expect(await listed(designer)).toEqual(['OPEN']);
    const actor = async () => (await secretUser(env, owner.userId, { principalId: engineer.principalId, projectId, workspaceId: spaceId })).actor;
    expect(await actor()).toMatchObject({ accountRole: 'member', projectRole: 'engineer', holding: false });
    await holders(engineer, 'workspace.handle.claim', spaceId);
    expect(await actor()).toMatchObject({ holding: true });
  });

  it('counts a solo account’s person as holding every workspace for secrets, since the handle binds only from two people', async () => {
    const owner = await account(capabilities);
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    expect((await secretUser(env, owner.userId, { principalId: owner.userId, projectId, workspaceId: spaceId })).actor).toMatchObject({ accountRole: 'owner', holding: true });
    expect((await secretUser(env, owner.userId, { principalId: 'not-a-person', projectId, workspaceId: spaceId })).actor).toMatchObject({ accountRole: null, holding: false });
  });

  it('claims a free workspace, refuses a held one naming its holder, lets only a holder go, and records each change', async () => {
    const owner = await account(capabilities);
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    const [viewer, designer, engineer, outsider] = await Promise.all([member(projectId, 'viewer'), member(projectId, 'designer'), member(projectId, 'engineer'), member(null, 'engineer')]);

    expect(await holders(viewer, 'workspace.handle.read', spaceId)).toEqual([]);
    expect(await call(viewer, 'workspace.handle.claim', { workspaceId: spaceId })).toEqual({ status: 403, text: JSON.stringify({ error: { code: 'PROJECT_ROLE_FORBIDDEN', message: `Your project role in Saved inspection ${projectId} (Viewer) can't claim workspaces` } }) });
    expect(await holders(designer, 'workspace.handle.claim', spaceId)).toEqual([designer.principalId]);
    expect((await call(engineer, 'workspace.handle.claim', { workspaceId: spaceId })).text).toContain(`${designer.principalId} holds Review: ask for the handle`);
    expect((await call(engineer, 'workspace.handle.release', { workspaceId: spaceId })).text).toContain('You don’t hold Review');
    expect(await holders(viewer, 'workspace.handle.read', spaceId)).toEqual([designer.principalId]);
    expect(await holders(designer, 'workspace.handle.release', spaceId)).toEqual([]);
    expect(await holders(engineer, 'workspace.handle.claim', spaceId)).toEqual([engineer.principalId]);
    // Someone outside the project does not see the workspace at all.
    for (const path of ['workspace.handle.read', 'workspace.handle.claim', 'workspace.handle.release']) {
      expect(await call(outsider, path, { workspaceId: spaceId }), path).toMatchObject({ status: 403, text: expect.stringContaining('Project does not belong to this team') });
    }
    // One row per change, none for a refused call.
    expect(await auditRows(spaceId)).toEqual([
      ['workspace.handle.claim', designer.principalId, projectId, 'done'],
      ['workspace.handle.release', designer.principalId, projectId, 'done'],
      ['workspace.handle.claim', engineer.principalId, projectId, 'done'],
    ]);
  });

  it('refuses a claim whose audit row cannot be written, leaving the workspace free', async () => {
    const owner = await account(capabilities);
    const { spaceId } = await inspectorWorkspace(owner.userId);
    const append = vi.spyOn(AccountAuditDO.prototype, 'append').mockImplementation(() => { throw new Error('audit log unavailable'); });
    expect(await call(owner, 'workspace.handle.claim', { workspaceId: spaceId })).toMatchObject({ status: 503, text: expect.stringContaining('AUDIT_UNAVAILABLE') });
    append.mockRestore();
    expect(await holders(owner, 'workspace.handle.read', spaceId)).toEqual([]);
  });

  it('puts the holders on the workspace\'s status row, sent to the tabs of people who see its project', async () => {
    const owner = await account(capabilities);
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    const other = await inspectorWorkspace(owner.userId);
    const [engineer, elsewhere] = await Promise.all([member(projectId, 'engineer'), member(other.projectId, 'engineer')]);
    const idle = { primaryColor: 'blue' as const, agents: { green: 0, blue: 1, orange: 0, red: 0 }, machines: { attached: 0, online: 0, ready: 0 }, sync: { conflicts: 0, problems: 0 } };
    await env.USER_PROJECTS.getByName(owner.userId).setWorkspaceStatus({ projectId, workspaceId: spaceId, status: idle, waiting: { items: [], more: 0 }, lastReply: null, cursor: 1 });
    /** The status messages a person's tab receives about `spaceId`. */
    const tab = async (fixture: Caller) => {
      const path = '/v1/directory/events';
      const auth = signRpcRequest({ deviceId: fixture.deviceId, signingPrivateKey: fixture.signingPrivateKey, method: 'GET', path, body: new Uint8Array() });
      const response = await SELF.fetch(new Request(`${env.ACCOUNT_URL}${path}`, { headers: { origin: env.ACCOUNT_URL, upgrade: 'websocket', 'sec-websocket-protocol': `${DEVICE_SOCKET_PROTOCOL}${auth}` } }));
      const socket = response.webSocket;
      if (!socket) throw new Error('No directory socket');
      const rows: Array<string[] | 'free'> = [];
      socket.addEventListener('message', (event) => {
        const parsed = workspaceStatusMessageSchema.safeParse(JSON.parse(String(event.data)));
        if (!parsed.success) return;
        const row = parsed.data.type === 'status' ? parsed.data : parsed.data.rows.find((candidate) => candidate.workspaceId === spaceId);
        if (row?.workspaceId === spaceId) rows.push(row.holders ?? 'free');
      });
      socket.accept();
      return { rows, socket };
    };
    const [ownerTab, outsideTab] = await Promise.all([tab(owner), tab(elsewhere)]);
    await vi.waitFor(() => expect(ownerTab.rows).toEqual(['free']));
    expect(await holders(engineer, 'workspace.handle.claim', spaceId)).toEqual([engineer.principalId]);
    await vi.waitFor(() => expect(ownerTab.rows).toEqual(['free', [engineer.principalId]]));
    expect(await holders(engineer, 'workspace.handle.release', spaceId)).toEqual([]);
    await vi.waitFor(() => expect(ownerTab.rows).toEqual(['free', [engineer.principalId], 'free']));
    expect(outsideTab.rows).toEqual([]);
    ownerTab.socket.close();
    outsideTab.socket.close();
  });

  describe('requests', () => {
    const Requests = z.object({ status: z.literal('ok'), value: z.object({ holders: z.array(z.object({ principalId: z.string() })), requests: z.array(z.object({ requestId: z.string(), requester: z.string(), note: z.string() })) }) });
    /** The holders and open requests a successful handle call answers. */
    const handle = async (fixture: { request: (envelope: unknown) => Request }, path: string, input: unknown) => {
      const { text } = await call(fixture, path, input);
      const parsed = Requests.safeParse(parse(text));
      if (!parsed.success) throw new Error(`${path}: ${text}`);
      return { holders: parsed.data.value.holders.map((holder) => holder.principalId), requests: parsed.data.value.requests };
    };
    const Notices = z.object({ status: z.literal('ok'), value: z.array(z.object({ kind: z.string(), actor: z.string(), workspace: z.object({ name: z.string() }).optional(), note: z.string().optional(), mode: z.string().optional() })) });
    const notices = async (fixture: { request: (envelope: unknown) => Request }) => Notices.parse(parse((await call(fixture, 'people.notices', {})).text)).value
      .filter((notice) => notice.kind.startsWith('handle.')).map(({ kind, actor, workspace, note, mode }) => ({ kind, actor, workspace: workspace?.name, note, mode }));
    /** A workspace Designer holds, with Engineer and Viewer in its project and an outsider in none. */
    async function held() {
      const owner = await account(capabilities);
      const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
      const [designer, engineer, viewer, outsider] = await Promise.all([member(projectId, 'designer'), member(projectId, 'engineer'), member(projectId, 'viewer'), member(null, 'engineer')]);
      expect(await holders(designer, 'workspace.handle.claim', spaceId)).toEqual([designer.principalId]);
      return { owner, projectId, spaceId, designer, engineer, viewer, outsider };
    }
    /** Engineer asks with a note; the answer and Designer's read list the request, and Designer is told. */
    async function asked({ spaceId, designer, engineer }: { spaceId: string; designer: Fixture; engineer: Fixture }) {
      const after = await handle(engineer, 'workspace.handle.ask', { workspaceId: spaceId, note: '  I can take the review  ' });
      expect(after).toEqual({ holders: [designer.principalId], requests: [{ requestId: expect.any(String), requester: engineer.principalId, note: 'I can take the review' }] });
      expect((await handle(designer, 'workspace.handle.read', { workspaceId: spaceId })).requests).toEqual(after.requests);
      expect(await notices(designer)).toEqual([{ kind: 'handle.requested', actor: engineer.principalId, workspace: 'Review', note: 'I can take the review', mode: undefined }]);
      return after.requests[0]?.requestId ?? '';
    }

    it('adds the asker alongside the holder, telling them, and refuses a second request, an outsider and a non-holder', async () => {
      const fixture = await held();
      const { projectId, spaceId, designer, engineer, viewer, outsider } = fixture;
      const requestId = await asked(fixture);
      expect((await call(engineer, 'workspace.handle.ask', { workspaceId: spaceId })).text).toContain(`You asked already: waiting on ${designer.principalId}`);
      expect((await call(outsider, 'workspace.handle.ask', { workspaceId: spaceId })).text).toContain('Project does not belong to this team');
      expect((await call(designer, 'workspace.handle.ask', { workspaceId: spaceId })).text).toContain('You already hold Review');
      expect((await call(viewer, 'workspace.handle.decide', { workspaceId: spaceId, requestId, mode: 'add' })).text).toContain('You don’t hold Review: only its holders, or a bot holder’s sponsor, answer requests');
      expect(await handle(designer, 'workspace.handle.decide', { workspaceId: spaceId, requestId, mode: 'add' })).toEqual({ holders: [designer.principalId, engineer.principalId], requests: [] });
      expect(await notices(engineer)).toEqual([{ kind: 'handle.request-accepted', actor: designer.principalId, workspace: 'Review', note: undefined, mode: 'add' }]);
      expect((await call(designer, 'workspace.handle.decide', { workspaceId: spaceId, requestId, mode: 'add' })).text).toContain('That request is no longer open');
      expect(await auditRows(spaceId)).toEqual([
        ['workspace.handle.claim', designer.principalId, projectId, 'done'],
        ['workspace.handle.ask', engineer.principalId, projectId, 'done'],
        ['workspace.handle.decide', designer.principalId, projectId, 'done'],
      ]);
    });

    it('hands the handle over: the decider lets go and only the asker holds it', async () => {
      const fixture = await held();
      const { projectId, spaceId, designer, engineer } = fixture;
      const requestId = await asked(fixture);
      expect(await handle(designer, 'workspace.handle.decide', { workspaceId: spaceId, requestId, mode: 'hand-over' })).toEqual({ holders: [engineer.principalId], requests: [] });
      expect(await notices(engineer)).toEqual([{ kind: 'handle.request-accepted', actor: designer.principalId, workspace: 'Review', note: undefined, mode: 'hand-over' }]);
      expect((await auditRows(spaceId)).at(-1)).toEqual(['workspace.handle.decide', designer.principalId, projectId, 'done']);
    });

    it('declines: the holders stay and the asker is told', async () => {
      const fixture = await held();
      const { projectId, spaceId, designer, engineer } = fixture;
      const requestId = await asked(fixture);
      expect(await handle(designer, 'workspace.handle.decide', { workspaceId: spaceId, requestId, mode: 'decline' })).toEqual({ holders: [designer.principalId], requests: [] });
      expect(await notices(engineer)).toEqual([{ kind: 'handle.request-declined', actor: designer.principalId, workspace: 'Review', note: undefined, mode: undefined }]);
      expect((await auditRows(spaceId)).at(-1)).toEqual(['workspace.handle.decide', designer.principalId, projectId, 'done']);
    });

    it('sends a request for a workspace a bot holds to its sponsor, who answers it in the bot’s place', async () => {
      const owner = await account(capabilities);
      const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
      const [sponsor, engineer, designer] = await Promise.all([member(projectId, 'engineer'), member(projectId, 'engineer'), member(projectId, 'designer')]);
      const bot = `b-release-${crypto.randomUUID()}`;
      await runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => {
        state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status, handle, sponsor_principal) VALUES (?, 'bot', 'Release bot', ?, 'member', 'active', ?, ?)", bot, Date.now(), bot, sponsor.principalId);
      });
      const index = env.USER_PROJECTS.getByName(owner.userId);
      await index.putProjectMember({ projectId, principalId: bot, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
      await index.assignHandle({ workspaceId: spaceId, principalId: bot, by: env.ACCOUNT_ID });

      const requestId = (await handle(engineer, 'workspace.handle.ask', { workspaceId: spaceId, note: 'Release is stuck' })).requests[0]?.requestId ?? '';
      expect(await notices(sponsor)).toEqual([{ kind: 'handle.requested', actor: engineer.principalId, workspace: 'Review', note: 'Release is stuck', mode: undefined }]);
      expect(await notices(designer)).toEqual([]);
      expect((await call(designer, 'workspace.handle.decide', { workspaceId: spaceId, requestId, mode: 'add' })).text).toContain('You don’t hold Review');
      expect(await handle(sponsor, 'workspace.handle.decide', { workspaceId: spaceId, requestId, mode: 'hand-over' })).toEqual({ holders: [engineer.principalId], requests: [] });
      expect(await notices(engineer)).toEqual([{ kind: 'handle.request-accepted', actor: sponsor.principalId, workspace: 'Review', note: undefined, mode: 'hand-over' }]);
      expect((await auditRows(spaceId)).at(-1)).toEqual(['workspace.handle.decide', sponsor.principalId, projectId, 'done']);
    });

    it('lets a request lapse a day after it was made, after which it cannot be answered and the asker may ask again', async () => {
      const fixture = await held();
      const { owner, spaceId, designer, engineer } = fixture;
      const requestId = await asked(fixture);
      await runInDurableObject(env.USER_PROJECTS.getByName(owner.userId), (_instance, context) => {
        context.storage.sql.exec('UPDATE handle_requests SET created_at=created_at-?,expires_at=expires_at-? WHERE request_id=?', 86_400_000, 86_400_000, requestId);
      });
      expect((await handle(designer, 'workspace.handle.read', { workspaceId: spaceId })).requests).toEqual([]);
      expect((await call(designer, 'workspace.handle.decide', { workspaceId: spaceId, requestId, mode: 'add' })).text).toContain('That request is no longer open');
      expect((await handle(engineer, 'workspace.handle.ask', { workspaceId: spaceId })).requests.map((request) => request.requester)).toEqual([engineer.principalId]);
    });

    it('cancels a request when the asker leaves the project, and when every holder lets go', async () => {
      const fixture = await held();
      const { owner, projectId, spaceId, designer, engineer, viewer } = fixture;
      await asked(fixture);
      expect(await env.USER_PROJECTS.getByName(owner.userId).removeProjectMember(projectId, engineer.principalId)).toEqual([]);
      expect((await handle(designer, 'workspace.handle.read', { workspaceId: spaceId })).requests).toEqual([]);

      expect((await handle(viewer, 'workspace.handle.ask', { workspaceId: spaceId })).requests.map((request) => request.requester)).toEqual([viewer.principalId]);
      expect(await handle(designer, 'workspace.handle.release', { workspaceId: spaceId })).toEqual({ holders: [], requests: [] });
      expect(await holders(designer, 'workspace.handle.claim', spaceId)).toEqual([designer.principalId]);
      expect((await handle(designer, 'workspace.handle.read', { workspaceId: spaceId })).requests).toEqual([]);
    });

    describe('taking over, assigning, letting go for others, and removal', () => {
      /** A Lead of the held workspace's project; only Leads may take over and assign by default. */
      async function withLead() {
        const fixture = await held();
        return { ...fixture, lead: await member(fixture.projectId, 'lead') };
      }
      const Holders = z.object({ status: z.literal('ok'), value: z.object({ holders: z.array(z.object({ principalId: z.string(), via: z.string(), by: z.string().nullable() })) }) });
      /** The holders a successful handle call answers, with how each came to hold it. */
      const holdersVia = async (fixture: { request: (envelope: unknown) => Request }, path: string, input: unknown) => {
        const { text } = await call(fixture, path, input);
        const parsed = Holders.safeParse(parse(text));
        if (!parsed.success) throw new Error(`${path}: ${text}`);
        return parsed.data.value.holders.map(({ principalId, via, by }) => ({ principalId, via, by }));
      };
      /** The handle rows of `workspaceId` with their subject. */
      const subjectRows = async (workspaceId: string) => {
        const page = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { group: 'handle' }, scope: { kind: 'all' }, cursor: null, limit: 1_000 });
        return page.rows.filter((row) => row.workspaceId === workspaceId).toReversed().map((row) => [row.action, row.actor, row.subject]);
      };

      it('takes over a held workspace: its holders let go and are told, and the taker holds it alone', async () => {
        const { projectId, spaceId, designer, engineer, lead } = await withLead();
        expect(await handle(lead, 'workspace.handle.assign', { workspaceId: spaceId, principalId: engineer.principalId })).toMatchObject({ holders: [designer.principalId, engineer.principalId] });
        expect(await call(engineer, 'workspace.handle.takeOver', { workspaceId: spaceId })).toMatchObject({ status: 403, text: expect.stringContaining('(Engineer) can\'t take over a held workspace') });
        expect(await holdersVia(lead, 'workspace.handle.takeOver', { workspaceId: spaceId })).toEqual([{ principalId: lead.principalId, via: 'takeover', by: null }]);
        expect(await notices(designer)).toEqual([{ kind: 'handle.taken-over', actor: lead.principalId, workspace: 'Review', note: undefined, mode: undefined }]);
        expect((await notices(engineer)).map((notice) => notice.kind)).toEqual(['handle.taken-over', 'handle.assigned']);
        expect((await call(lead, 'workspace.handle.takeOver', { workspaceId: spaceId })).text).toContain('You already hold Review');
        expect(await handle(lead, 'workspace.handle.release', { workspaceId: spaceId })).toEqual({ holders: [], requests: [] });
        expect((await call(lead, 'workspace.handle.takeOver', { workspaceId: spaceId })).text).toContain('Review is free: claim it');
        expect((await auditRows(spaceId)).filter(([action]) => action === 'workspace.handle.takeOver')).toEqual([['workspace.handle.takeOver', lead.principalId, projectId, 'done']]);
      });

      it('assigns a member alongside the holders, telling them and closing their request; refuses roles that may not', async () => {
        const { spaceId, designer, engineer, viewer, outsider, lead } = await withLead();
        await handle(engineer, 'workspace.handle.ask', { workspaceId: spaceId });
        expect(await call(designer, 'workspace.handle.assign', { workspaceId: spaceId, principalId: engineer.principalId })).toMatchObject({ status: 403, text: expect.stringContaining('(Designer) can\'t assign holders') });
        expect((await call(lead, 'workspace.handle.assign', { workspaceId: spaceId, principalId: viewer.principalId })).text).toContain(`${viewer.principalId}’s project role in`);
        expect((await call(lead, 'workspace.handle.assign', { workspaceId: spaceId, principalId: outsider.principalId })).text).toContain(`${outsider.principalId} isn’t a member of`);
        expect((await call(lead, 'workspace.handle.assign', { workspaceId: spaceId, principalId: designer.principalId })).text).toContain(`${designer.principalId} already holds Review`);
        expect(await holdersVia(lead, 'workspace.handle.assign', { workspaceId: spaceId, principalId: engineer.principalId })).toEqual([
          { principalId: designer.principalId, via: 'claim', by: null },
          { principalId: engineer.principalId, via: 'assign', by: lead.principalId },
        ]);
        expect((await handle(designer, 'workspace.handle.read', { workspaceId: spaceId })).requests).toEqual([]);
        expect(await notices(engineer)).toEqual([{ kind: 'handle.assigned', actor: lead.principalId, workspace: 'Review', note: undefined, mode: undefined }]);
        expect((await subjectRows(spaceId)).at(-1)).toEqual(['workspace.handle.assign', lead.principalId, engineer.principalId]);
      });

      it('lets someone with Assign holders let go for another holder, who is told; anyone else only for themself', async () => {
        const { spaceId, designer, engineer, lead } = await withLead();
        expect(await call(engineer, 'workspace.handle.release', { workspaceId: spaceId, principalId: designer.principalId })).toMatchObject({ text: expect.stringContaining('(Engineer) can\'t assign holders') });
        expect(await handle(lead, 'workspace.handle.release', { workspaceId: spaceId, principalId: designer.principalId })).toEqual({ holders: [], requests: [] });
        expect(await notices(designer)).toEqual([{ kind: 'handle.released', actor: lead.principalId, workspace: 'Review', note: undefined, mode: undefined }]);
        expect((await call(lead, 'workspace.handle.release', { workspaceId: spaceId, principalId: designer.principalId })).text).toContain(`${designer.principalId} doesn’t hold Review`);
        expect((await subjectRows(spaceId)).at(-1)).toEqual(['workspace.handle.release', lead.principalId, designer.principalId]);
      });

      it('removing a person from the project lets go of their handles there and cancels their requests', async () => {
        const { owner, projectId, spaceId, designer, engineer } = await withLead();
        await handle(engineer, 'workspace.handle.ask', { workspaceId: spaceId });
        expect(parse((await call(owner, 'projects.members.remove', { projectId, principalId: engineer.principalId })).text)).toMatchObject({ status: 'ok' });
        expect(await handle(designer, 'workspace.handle.read', { workspaceId: spaceId })).toEqual({ holders: [designer.principalId], requests: [] });
        expect(parse((await call(owner, 'projects.members.remove', { projectId, principalId: designer.principalId })).text)).toMatchObject({ status: 'ok' });
        expect(await handle(owner, 'workspace.handle.read', { workspaceId: spaceId })).toEqual({ holders: [], requests: [] });
        await vi.waitFor(async () => expect((await subjectRows(spaceId)).at(-1)).toEqual(['handle.release', env.ACCOUNT_ID, designer.principalId]));
      });

      it('removing a person from the account lets go of their handles, and a failed release is retried by the next people read', async () => {
        const { owner, spaceId, designer, engineer } = await withLead();
        expect(parse((await call(owner, 'people.remove', { principalId: designer.principalId })).text)).toMatchObject({ status: 'ok' });
        expect((await handle(owner, 'workspace.handle.read', { workspaceId: spaceId })).holders).toEqual([]);
        await vi.waitFor(async () => expect((await subjectRows(spaceId)).at(-1)).toEqual(['handle.release', env.ACCOUNT_ID, designer.principalId]));

        expect(await holders(engineer, 'workspace.handle.claim', spaceId)).toEqual([engineer.principalId]);
        const release = vi.spyOn(UserProjectIndexDO.prototype, 'leaveHandles').mockImplementationOnce(() => { throw new Error('index unavailable'); });
        expect(parse((await call(owner, 'people.remove', { principalId: engineer.principalId })).text)).toMatchObject({ status: 'ok' });
        release.mockRestore();
        expect((await handle(owner, 'workspace.handle.read', { workspaceId: spaceId })).holders).toEqual([engineer.principalId]);
        expect(parse((await call(owner, 'people.list', {})).text)).toMatchObject({ status: 'ok' });
        expect((await handle(owner, 'workspace.handle.read', { workspaceId: spaceId })).holders).toEqual([]);
        await vi.waitFor(async () => expect((await subjectRows(spaceId)).at(-1)).toEqual(['handle.release', env.ACCOUNT_ID, engineer.principalId]));
      });
    });
  });
});

describe('driving needs the handle', () => {
  const capabilities: DeviceCapability[] = ['rpc.read', 'rpc.write', 'session.prompt'];
  type Fixture = { deviceId: string; request(envelope: unknown): Request; principalId: string };
  /** A browser of a Member with `roleId` in `projectId`. */
  async function member(projectId: string, roleId: string): Promise<Fixture> {
    const fixture = await account(capabilities);
    const principalId = `p-${roleId}-${crypto.randomUUID()}`;
    await actAs(fixture.deviceId, principalId, 'member');
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId, principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    return { ...fixture, principalId };
  }
  /** An MCP client (an API client device) acting for `person`. */
  async function clientOf(person: Fixture): Promise<Fixture> {
    const fixture = await account(capabilities, 'client');
    await actAs(fixture.deviceId, person.principalId, 'member');
    return { ...fixture, principalId: person.principalId };
  }
  // The Worker is called directly, as elsewhere in this file: late in this file each `SELF.fetch` spent about 160 ms in
  // the test harness before reaching the Worker, which put a test of 20 calls past its time limit.
  const call = async (fixture: { request: (envelope: unknown) => Request }, path: string, input: unknown) => {
    const response = await worker.fetch(fixture.request(single(path, input)), env);
    return { status: response.status, text: await response.text() };
  };
  const unheld = (message: string) => ({ status: 403, text: JSON.stringify({ error: { code: 'HANDLE_NOT_HELD', message } }) });
  const holders = async (workspaceId: string) => (await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).drivingHandle(workspaceId, { principalId: env.ACCOUNT_ID, accountRole: 'owner' }))?.holders;
  /** Every runtime call that gets past the gates stops at the workspace object. */
  const reachRuntime = () => {
    for (const method of ['runtimeSubmit', 'runtimeCancel', 'runtimeAnswer', 'runtimeSession'] as const) {
      vi.spyOn(SpaceAuthorityDO.prototype, method).mockImplementation(() => Promise.reject(new Error('reached the workspace')));
    }
  };
  const drives = (projectId: string, spaceId: string): Array<[path: string, input: unknown]> => [
    ['runtime.submit', { projectId, workspaceId: spaceId, requestId: 'r-1', text: 'Ship it' }],
    ['runtime.cancel', { projectId, workspaceId: spaceId, conversationId: 'root' }],
    ['runtime.answer', { projectId, workspaceId: spaceId, questionId: 'q-1', answer: { approved: true, note: null } }],
    ['inspector.goal.put', { expectedGeneration: 0, input: { projectId, spaceId, expectedRevision: 0, goal: { id: 'goal', title: 'Goal', summary: '', phase: 'review', updatedBy: 'author', requirements: [] } } }],
  ];
  const session = (projectId: string, spaceId: string, command: unknown) => ({ projectId, workspaceId: spaceId, command });
  const driveCommands: unknown[] = [
    { type: 'prompt', text: 'Go' }, { type: 'setModel', provider: 'anthropic', model: 'claude' }, { type: 'answerAsk', id: 'ask-1', answers: [] },
    { type: 'browserTakeOver', groupId: crypto.randomUUID(), targetId: 'tab-1' }, { type: 'stop' },
  ];

  it('refuses a non-holder each drive, naming the holder, lets the holder drive, and leaves organizing, reading and commenting to the role', async () => {
    const owner = await account(capabilities);
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    const [rina, theo] = await Promise.all([member(projectId, 'engineer'), member(projectId, 'engineer')]);
    expect(parse((await call(rina, 'workspace.handle.claim', { workspaceId: spaceId })).text)).toMatchObject({ status: 'ok' });
    reachRuntime();
    const refused = unheld(`${rina.principalId} holds Review: ask for the handle`);
    for (const [path, input] of drives(projectId, spaceId)) {
      expect(await call(theo, path, input), path).toEqual(refused);
      expect((await call(rina, path, input)).text, path).not.toContain('HANDLE_NOT_HELD');
    }
    for (const command of driveCommands) {
      expect((await call(theo, 'runtime.session', session(projectId, spaceId, command))).text, JSON.stringify(command)).toContain(`${rina.principalId} holds Review: ask for the handle`);
      expect((await call(rina, 'runtime.session', session(projectId, spaceId, command))).text, JSON.stringify(command)).toContain('reached the workspace');
    }
    // So do terminals on a team machine: no role stands in for the handle, and none is needed beside it.
    const machineId = `team-${crypto.randomUUID()}`, catalog = env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
    await catalog.putMachine({ id: machineId, label: machineId, state: 'offline', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
    try {
      for (const [path, input] of [['terminals.create', {}], ['terminals.send', { name: 'shell', data: 'ls\r' }], ['terminals.stop', { name: 'shell' }]] as const) {
        expect(await call(theo, path, { spaceId, machineId, ...input }), path).toEqual(refused);
        // Past every rule on who may, the machine has to be attached.
        expect(await call(rina, path, { spaceId, machineId, ...input }), path).toMatchObject({ status: 409, text: expect.stringContaining('TERMINAL_MACHINE_NOT_ATTACHED') });
      }
    } finally { await catalog.removeMachine(machineId); }
    // A rename, a browser view and a comment take the role alone (Q-H7, Q-H12).
    expect((await call(theo, 'workspace.rename', { workspaceId: spaceId, name: 'Renamed' })).text).not.toContain('HANDLE_NOT_HELD');
    for (const command of [{ type: 'commentLookup', turnIds: [] }, { type: 'browserCommentResolve', threadId: crypto.randomUUID() }]) {
      expect((await call(theo, 'runtime.session', session(projectId, spaceId, command))).text, command.type).toContain('reached the workspace');
    }
  });

  it('refuses a free workspace until it is claimed, an Owner included, and lets a phase move through for a role that assigns holders', async () => {
    const owner = await account(capabilities);
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    const [engineer, lead] = await Promise.all([member(projectId, 'engineer'), member(projectId, 'lead')]);
    reachRuntime();
    const [submit] = drives(projectId, spaceId);
    if (!submit) throw new Error('No submit');
    expect(await call(owner, ...submit)).toEqual(unheld('Review is free: claim it to prompt'));
    expect(await call(engineer, ...submit)).toEqual(unheld('Review is free: claim it to prompt'));
    expect(parse((await call(owner, 'workspace.handle.claim', { workspaceId: spaceId })).text)).toMatchObject({ status: 'ok' });
    expect((await call(owner, ...submit)).text).toContain('reached the workspace');
    expect((await call(engineer, ...submit)).text).toContain('holds Review: ask for the handle');
    // Carried Q3: a phase move takes the handle, or a role that assigns holders.
    const intoCode = session(projectId, spaceId, { type: 'setWorkspacePhase', phase: 'code' });
    expect((await call(engineer, 'runtime.session', intoCode)).text).toContain('holds Review: ask for the handle');
    expect((await call(lead, 'runtime.session', intoCode)).text).toContain('reached the workspace');
  });

  it('lets an MCP client drive as its person holds, and refuses another person\'s client', async () => {
    const owner = await account(capabilities);
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    const [rina, theo] = await Promise.all([member(projectId, 'engineer'), member(projectId, 'engineer')]);
    const [rinaClient, theoClient] = await Promise.all([clientOf(rina), clientOf(theo)]);
    expect(parse((await call(rina, 'workspace.handle.claim', { workspaceId: spaceId })).text)).toMatchObject({ status: 'ok' });
    reachRuntime();
    const [submit] = drives(projectId, spaceId);
    if (!submit) throw new Error('No submit');
    expect((await call(rinaClient, ...submit)).text).toContain('reached the workspace');
    expect(await call(theoClient, ...submit)).toEqual(unheld(`${rina.principalId} holds Review: ask for the handle`));
  });

  it('leaves a solo account driving as before, without reading the handle', async () => {
    const owner = await account(capabilities);
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    reachRuntime();
    const reads = vi.spyOn(UserProjectIndexDO.prototype, 'drivingHandle');
    for (const [path, input] of drives(projectId, spaceId)) expect((await call(owner, path, input)).text, path).not.toContain('HANDLE_NOT_HELD');
    for (const command of driveCommands) expect((await call(owner, 'runtime.session', session(projectId, spaceId, command))).text).toContain('reached the workspace');
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
    expect(await holders(spaceId)).toEqual([]);
  });

  it('seeds the holder from the last week\'s prompts when a second person becomes active, and leaves a workspace prompted earlier free', async () => {
    const owner = await account(capabilities);
    const recent = await inspectorWorkspace(owner.userId);
    const stale = await inspectorWorkspace(owner.userId);
    const now = Date.now(), day = 24 * 60 * 60_000;
    const prompted = async (placement: typeof recent.placement, rows: Array<[principalId: string, at: number]>) => runInDurableObject(placement, (_instance, state) => {
      for (const [principalId, at] of rows) state.storage.sql.exec('INSERT INTO turn_starters(request_id, principal_id, via, device_id, at) VALUES (?, ?, NULL, NULL, ?)', crypto.randomUUID(), principalId, at);
    });
    // The owner prompted an hour ago; an automation's turn since is the system's and seeds no one.
    await prompted(recent.placement, [[owner.userId, now - 2 * day], [owner.userId, now - 60 * 60_000], ['system', now - 60_000]]);
    await prompted(stale.placement, [[owner.userId, now - 8 * day]]);
    reachRuntime();
    const [submit] = drives(recent.projectId, recent.spaceId);
    if (!submit) throw new Error('No submit');
    expect((await call(owner, ...submit)).text).toContain('reached the workspace');
    expect(await holders(recent.spaceId)).toEqual([]);

    const engineer = await member(recent.projectId, 'engineer');
    expect((await call(engineer, ...submit)).text).toContain('holds Review: ask for the handle');
    expect(await holders(recent.spaceId)).toEqual([owner.userId]);
    expect((await call(owner, ...submit)).text).toContain('reached the workspace');
    const [staleSubmit] = drives(stale.projectId, stale.spaceId);
    if (!staleSubmit) throw new Error('No submit');
    expect(await call(owner, ...staleSubmit)).toEqual(unheld('Review is free: claim it to prompt'));
    expect(await holders(stale.spaceId)).toEqual([]);
    // Seeding happens once: a workspace let go of after it stays free.
    expect(parse((await call(owner, 'workspace.handle.release', { workspaceId: recent.spaceId })).text)).toMatchObject({ status: 'ok' });
    expect(await call(owner, ...submit)).toEqual(unheld('Review is free: claim it to prompt'));
  });

  it('runs an automation in a workspace someone else holds', async () => {
    const owner = await account(capabilities);
    const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
    const rina = await member(projectId, 'engineer');
    expect(parse((await call(rina, 'workspace.handle.claim', { workspaceId: spaceId })).text)).toMatchObject({ status: 'ok' });
    const submitted = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationSubmit').mockResolvedValue({ conversationId: 'root' });
    const automations = env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:${projectId}`);
    const created = automationValue(await automations.create({ projectId, draft: { name: 'Audit', trigger: { kind: 'manual' }, conditions: [], action: { kind: 'messageWorkspace', workspaceId: spaceId, instruction: 'Audit the dependencies.' }, enabled: true }, by: { principalId: owner.userId, name: 'Brad' } }));
    const run = automationValue(await automations.runNow({ projectId, automationId: created.id, requestedBy: 'Brad' }));
    expect(run).toMatchObject({ state: 'running', workspaceId: spaceId });
    await vi.waitFor(() => expect(submitted).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: spaceId, requestId: `automation:${run.id}` })));
  });

  describe('what machines do in a workspace', () => {
    const METHODS = ['runtimeCacheAttachmentRequest', 'runtimeAttachmentDetachRequest', 'runtimeServices', 'runtimeSync'] as const;
    const reachMachines = () => { for (const method of METHODS) vi.spyOn(SpaceAuthorityDO.prototype, method).mockImplementation(() => Promise.reject(new Error('reached the workspace'))); };
    const target = (machineId: string) => ({ machineId, attachmentId: 'checkout-1', generation: 1 });
    const service = (projectId: string, workspaceId: string, op: string, machineId = 'studio'): [path: string, input: unknown] =>
      ['runtime.services', { projectId, workspaceId, command: op === 'list' ? { op } : { op, ...target(machineId), ...(op.endsWith('All') ? {} : { name: 'web', source: 'declared' }) } }];
    const sync = (projectId: string, workspaceId: string, args: unknown): [path: string, input: unknown] => ['runtime.sync', { projectId, workspaceId, requestId: 'sync-1', args }];
    const attach = (projectId: string, workspaceId: string, machineId = 'studio'): [path: string, input: unknown] => ['runtime.attachment.cache.request', { projectId, workspaceId, machineId }];
    const detach = (projectId: string, workspaceId: string, machineId = 'studio'): [path: string, input: unknown] => ['runtime.attachment.detach', { projectId, workspaceId, ...target(machineId) }];
    const changes = (projectId: string, workspaceId: string) => [
      attach(projectId, workspaceId), detach(projectId, workspaceId), ...['start', 'stop', 'restart', 'startAll', 'stopAll'].map((op) => service(projectId, workspaceId, op)),
      sync(projectId, workspaceId, { method: 'resolve', path: 'menu.md', keep: 'cloud' }),
    ];
    const reads = (projectId: string, workspaceId: string) => [
      service(projectId, workspaceId, 'list'), service(projectId, workspaceId, 'logs'), sync(projectId, workspaceId, { method: 'diff', on: 'studio' }), sync(projectId, workspaceId, { method: 'now', on: 'studio' }),
    ];
    /** Whether each call reached the workspace, or its refusal. */
    const answers = async (caller: Fixture, calls: ReadonlyArray<readonly [path: string, input: unknown]>) => new Set(await Promise.all(calls.map(async (each) => {
      const { text } = await call(caller, ...each);
      return text.includes('reached the workspace') ? 'reached' : z.object({ error: z.object({ message: z.string() }) }).safeParse(text.startsWith('{') ? JSON.parse(text) : null).data?.error.message ?? text;
    })));

    it('changing it is its holder’s, an Owner included, through the web app or an MCP client; reading it is every member’s', async () => {
      const owner = await account(capabilities);
      const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
      const [mina, theo, viewer] = await Promise.all([member(projectId, 'engineer'), member(projectId, 'engineer'), member(projectId, 'viewer')]);
      const [minaClient, theoClient] = await Promise.all([clientOf(mina), clientOf(theo)]);
      reachMachines();
      const maya = { ...owner, principalId: owner.userId };
      for (const caller of [maya, mina]) expect(await answers(caller, changes(projectId, spaceId))).toEqual(new Set(['Review is free: claim it first']));
      expect(parse((await call(mina, 'workspace.handle.claim', { workspaceId: spaceId })).text)).toMatchObject({ status: 'ok' });
      for (const caller of [mina, minaClient]) expect(await answers(caller, changes(projectId, spaceId))).toEqual(new Set(['reached']));
      for (const caller of [maya, theo, theoClient]) expect(await answers(caller, changes(projectId, spaceId))).toEqual(new Set([`${mina.principalId} holds Review: ask for the handle`]));
      expect(await answers(viewer, changes(projectId, spaceId))).toEqual(new Set([expect.stringContaining('(Viewer) can\'t claim workspaces')]));
      for (const caller of [maya, mina, theo, viewer]) expect(await answers(caller, reads(projectId, spaceId))).toEqual(new Set(['reached']));
    });

    it('a team of one changes it without a handle', async () => {
      const owner = await account(capabilities);
      const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
      reachMachines();
      for (const workspaceId of [spaceId, projectId]) expect(await answers({ ...owner, principalId: owner.userId }, changes(projectId, workspaceId))).toEqual(new Set(['reached']));
    });

    it('the project’s own space, while nobody holds it, is for whoever edits the project’s settings: how a project is first imported', async () => {
      const owner = await account(capabilities);
      const { projectId } = await inspectorWorkspace(owner.userId);
      const [lead, engineer] = await Promise.all([member(projectId, 'lead'), member(projectId, 'engineer')]);
      reachMachines();
      for (const caller of [{ ...owner, principalId: owner.userId }, lead]) expect(await answers(caller, changes(projectId, projectId))).toEqual(new Set(['reached']));
      expect(await answers(engineer, changes(projectId, projectId))).toEqual(new Set(['Project is free: claim it first']));
      expect(parse((await call(engineer, 'workspace.handle.claim', { workspaceId: projectId })).text)).toMatchObject({ status: 'ok' });
      expect(await answers(engineer, changes(projectId, projectId))).toEqual(new Set(['reached']));
      expect(await answers(lead, changes(projectId, projectId))).toEqual(new Set([`${engineer.principalId} holds Project: ask for the handle`]));
    });

    it('whoever owns a computer takes it out of a workspace and stops its services there, whoever holds it; starting them there stays the holder’s', async () => {
      const owner = await account(capabilities);
      const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
      const [mina, theo] = await Promise.all([member(projectId, 'engineer'), member(projectId, 'engineer')]);
      const laptop = `mina-laptop-${crypto.randomUUID()}`;
      await listComputers([laptop], mina.principalId);
      expect(parse((await call(theo, 'workspace.handle.claim', { workspaceId: spaceId })).text)).toMatchObject({ status: 'ok' });
      reachMachines();
      const lettingGo = [detach(projectId, spaceId, laptop), service(projectId, spaceId, 'stop', laptop), service(projectId, spaceId, 'stopAll', laptop)];
      expect(await answers(mina, lettingGo)).toEqual(new Set(['reached']));
      const held = new Set([`${theo.principalId} holds Review: ask for the handle`]);
      expect(await answers(mina, [detach(projectId, spaceId), attach(projectId, spaceId, laptop), service(projectId, spaceId, 'start', laptop), service(projectId, spaceId, 'restart', laptop)])).toEqual(held);
      expect(await answers(theo, lettingGo)).toEqual(new Set(['reached']));
    });

    it('someone’s own computer copies a project in for its owner while they hold the project’s own space or nobody does, and for others only once it is attached there', async () => {
      const owner = await account(capabilities);
      const { projectId } = await inspectorWorkspace(owner.userId);
      const [mina, theo] = await Promise.all([member(projectId, 'lead'), member(projectId, 'lead')]);
      const laptop = `mina-laptop-${crypto.randomUUID()}`;
      await listComputers([laptop], mina.principalId);
      const attached = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAttachmentRecords').mockResolvedValue([]);
      // The fixture's laptop has no address to be reached at: a call that is let through stops there.
      const copy = (caller: Fixture) => call(caller, 'project.seed', { projectId, machineId: laptop }).then(({ text }) => text, (error: unknown) => String(error));
      const refused = `${laptop} is someone’s own computer, which copies a project in only when its owner asks`;
      expect(await copy(theo)).toContain(refused);
      expect(await copy({ ...owner, principalId: owner.userId })).toContain(refused);
      expect(await copy(mina)).toContain('Invalid URL');
      // Held by someone else, the project's space is not Mina's to bring her computer into.
      expect(parse((await call(theo, 'workspace.handle.claim', { workspaceId: projectId })).text)).toMatchObject({ status: 'ok' });
      expect(await copy(mina)).toContain(`${laptop} is `);
      expect(await copy(mina)).toContain('own computer: it joins only workspaces');
      // Following a copy already running there stays hers.
      const follow = await call(mina, 'project.seedOperation', { projectId, machineId: laptop, operationId: 'copy-1' }).then(({ text }) => text, (error: unknown) => String(error));
      expect(follow).toContain('Invalid URL');
      attached.mockResolvedValue([RuntimeAttachmentSchema.parse({ projectId, workspaceId: projectId, attachmentId: 'checkout-1', machineId: laptop, generation: 1, state: 'ready', checkout: { kind: 'shared', branch: 'main' }, capabilities: [], updatedAt: new Date().toISOString() })]);
      expect(await copy(theo)).toContain('Invalid URL');
    });

    it('writes who attached, detached or started what on which machine, and nothing for reading', async () => {
      const owner = await account(capabilities);
      const { projectId, spaceId } = await inspectorWorkspace(owner.userId);
      const mina = await member(projectId, 'engineer');
      const studio = `studio-${crypto.randomUUID()}`;
      await listComputers([studio]);
      expect(parse((await call(mina, 'workspace.handle.claim', { workspaceId: spaceId })).text)).toMatchObject({ status: 'ok' });
      const checkout = RuntimeAttachmentSchema.parse({ projectId, workspaceId: spaceId, attachmentId: 'checkout-1', machineId: studio, generation: 1, state: 'ready', checkout: { kind: 'shared', branch: 'main' }, capabilities: [], updatedAt: new Date().toISOString() });
      vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeCacheAttachmentRequest').mockResolvedValue({ attachment: checkout });
      vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAttachmentDetachRequest').mockResolvedValue({ attachment: checkout });
      vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeServices').mockResolvedValue({ op: 'list', machines: [] });
      const from = new Date(Date.now() - 1_000).toISOString();
      for (const each of [attach(projectId, spaceId, studio), service(projectId, spaceId, 'start', studio), service(projectId, spaceId, 'logs', studio), service(projectId, spaceId, 'list'), detach(projectId, spaceId, studio)]) await call(mina, ...each);
      await vi.waitFor(async () => {
        const { rows } = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 1_000 });
        expect(rows.filter((row) => row.workspaceId === spaceId && row.action.startsWith('runtime.')).map((row) => [row.action, row.actor, row.detail]).reverse()).toEqual([
          ['runtime.attachment.cache.request', mina.principalId, { machine: studio, workspace: 'Review' }],
          ['runtime.services', mina.principalId, { op: 'start', service: 'web', machine: studio, workspace: 'Review' }],
          ['runtime.attachment.detach', mina.principalId, { machine: studio, workspace: 'Review' }],
        ]);
      });
    });
  });
});
