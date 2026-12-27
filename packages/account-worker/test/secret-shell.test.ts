import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { RuntimeAttachInputSchema } from '@gitspace/protocol-runtime';
import { SECRET_SHELL_API_PATH, secretShellStepUp } from '@gitspace/protocol/secret-shell';
import { AttachmentStore, type AttachmentServices } from '@gitspace/runtime-workspace-do';
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { afterEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { secretUser } from '../src/secret-delivery.js';
import { auditOutbox, browser, enrollPasskey, passkeyProof, type TestBrowser } from './fixtures/passkeys.js';
import { softwareAuthenticator } from '../../protocol/test/software-authenticator.js';
import { tenantRootPrivateKey } from './setup.js';

afterEach(() => { vi.restoreAllMocks(); });

const services: AttachmentServices = { seal: async () => 'sealed', open: async () => { throw new Error('Not recovered here'); }, dispatch: async () => { throw new Error('Nothing is dispatched here'); } };

/** A solo account's Owner, signed in on a browser with a passkey, holding workspace `workspaceId` of project Crumb, whose
 * secret TOKEN its rule gives a cleared shell of up to 15 minutes. `machine` sets the features its checkout's machine
 * reports. `post` sends one request from `from`, with the step-up `proof` when given. */
async function fixture() {
  const owner = await browser();
  const passkey = await softwareAuthenticator();
  expect((await enrollPasskey(owner, passkey)).status).toBe(200);
  const projectId = `shell-${crypto.randomUUID()}`, workspaceId = `${projectId}-ws`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
  const created = await authority.bootstrap({ id: projectId, name: 'Crumb', baseBranch: 'main', repositoryReference: null, createdBy: 'machine' });
  await index.put(created);
  await authority.setProjectLifecycle(created.revision, 'active');
  await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Shell', branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  await index.putWorkspaceLocation(workspaceId, projectId);
  const space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`);
  await space.runtimeSnapshot({ projectId, workspaceId });
  /** Attaches the checkout's machine reporting `capabilities`, or changes what an attached one reports, as an update of
   * the machine would. */
  const machine = (capabilities: string[]) => runInDurableObject(space, async (_instance, state) => {
    const stored = state.storage.sql.exec<{ id: string; record: string }>('SELECT id, record FROM runtime_attachments').toArray()[0];
    if (stored) state.storage.sql.exec('UPDATE runtime_attachments SET record = ? WHERE id = ?', JSON.stringify({ ...z.looseObject({}).parse(JSON.parse(stored.record)), capabilities }), stored.id);
    else await new AttachmentStore(state.storage, services).attach(RuntimeAttachInputSchema.parse({ projectId, workspaceId, machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities }), true);
  });
  const secrets = env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID);
  await secrets.bootstrap({ userId: env.ACCOUNT_ID, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(9)) });
  await secrets.put({ projectId, name: 'TOKEN', value: 'shell-secret-value', updatedBy: env.ACCOUNT_ID });
  const rule = { accountRoles: ['owner', 'admin'], projectRoles: [], whileHolding: true, delivery: { kind: 'shell', minutes: 15 }, shellForbidden: false };
  await secrets.setRule({ target: { scope: 'project', projectId, name: 'TOKEN' }, rule, roleIds: [], updatedBy: env.ACCOUNT_ID });
  const post = async (from: TestBrowser, body: object, proof: string | null = null) => {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const headers: Record<string, string> = { origin: new URL(env.ACCOUNT_URL).origin, 'content-type': 'application/json', 'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: SECRET_SHELL_API_PATH, body: bytes }) };
    if (proof) headers[STEP_UP_HEADER] = proof;
    const response = await SELF.fetch(new Request(new URL(SECRET_SHELL_API_PATH, env.ACCOUNT_URL), { method: 'POST', body: bytes, headers }));
    return { status: response.status, json: z.looseObject({}).parse(await response.json()) };
  };
  const open = (minutes: number) => ({ op: 'open', projectId, workspaceId, names: ['TOKEN'], minutes });
  const proof = (minutes: number) => passkeyProof(owner, passkey, secretShellStepUp({ projectId, names: ['TOKEN'], minutes }));
  return { owner, passkey, projectId, workspaceId, secrets, rule, machine, post, open, proof };
}

test('an MCP client device of the person is refused before anything is read or opened', async () => {
  const f = await fixture();
  await f.machine(['secret-shell']);
  const key = crypto.getRandomValues(new Uint8Array(32));
  const invite = signDeviceInvite({ version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'client', label: 'Claude Code', scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write'], canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Claude Code', boundAt: Date.now(), signingPrivateKey: key });
  expect(await env.CREDENTIALS.getByName(env.ACCOUNT_ID).enrollDevice({ invite, binding })).toMatchObject({ status: 'ok' });
  const refused = await f.post({ deviceId: binding.deviceId, key }, f.open(10), await f.proof(10));
  expect(refused).toMatchObject({ status: 403, json: { status: 'error', error: { code: 'RPC_FORBIDDEN' } } });
  expect(await f.secrets.listShells(f.projectId)).toEqual([]);
});

test('a browser unlocks a secret only with a passkey naming what it unlocks, within the rule; it reaches every workspace of the project, and ends when they end it', async () => {
  const f = await fixture();
  // No step-up, or one confirming a different duration, unlocks nothing.
  expect((await f.post(f.owner, f.open(10))).status).toBe(403);
  expect((await f.post(f.owner, f.open(10), await f.proof(5))).status).toBe(403);
  // Longer than its rule allows.
  expect(await f.post(f.owner, f.open(20), await f.proof(20))).toMatchObject({ status: 403, json: { error: { code: 'SECRET_SHELL_REFUSED', message: 'TOKEN’s rule lets it be unlocked for 15 min at most' } } });
  expect(await f.secrets.listShells(f.projectId)).toEqual([]);
  // No machine is there yet: what is unlocked waits for one, and for those of the project's other workspaces.
  const opened = await f.post(f.owner, f.open(10), await f.proof(10));
  expect(opened.status).toBe(200);
  const [shell] = await f.secrets.listShells(f.projectId);
  expect(opened.json).toEqual({ status: 'ok', value: { opened: [shell?.id] } });
  expect(shell).toMatchObject({ principalId: env.ACCOUNT_ID, name: 'TOKEN', scope: 'project' });
  expect(Date.parse(shell?.expiresAt ?? '') - Date.parse(shell?.openedAt ?? '')).toBe(10 * 60_000);
  const user = await secretUser(env, env.ACCOUNT_ID, { principalId: env.ACCOUNT_ID, projectId: f.projectId, workspaceId: 'another-workspace' });
  expect(await f.secrets.shellValues({ projectId: f.projectId, workspaceId: 'another-workspace', ids: [shell?.id ?? ''], user })).toEqual([{ name: 'TOKEN', scope: 'project', value: 'shell-secret-value' }]);
  expect(await f.secrets.shellValues({ projectId: 'another-project', workspaceId: 'another-workspace', ids: [shell?.id ?? ''], user })).toEqual([]);
  // Unlocked again, it is renewed: the new time takes the old one's place, and nothing ended.
  expect((await f.post(f.owner, f.open(15), await f.proof(15))).status).toBe(200);
  const [renewed, ...others] = await f.secrets.listShells(f.projectId);
  expect([renewed?.id === shell?.id, others]).toEqual([false, []]);
  expect(Date.parse(renewed?.expiresAt ?? '') - Date.parse(renewed?.openedAt ?? '')).toBe(15 * 60_000);
  expect(await f.secrets.endedShells({ projectId: f.projectId, principalId: env.ACCOUNT_ID, ids: [shell?.id ?? '', renewed?.id ?? ''] })).toEqual({ live: [renewed?.id], ended: [] });
  expect(await f.post(f.owner, { op: 'drop', projectId: f.projectId, workspaceId: f.workspaceId, id: renewed?.id })).toMatchObject({ status: 200, json: { value: { dropped: true } } });
  expect(await f.post(f.owner, { op: 'drop', projectId: f.projectId, workspaceId: f.workspaceId, id: renewed?.id })).toMatchObject({ status: 404 });
  expect(await f.secrets.listShells(f.projectId)).toEqual([]);
  const rows = (await auditOutbox()).filter((row) => row.action.startsWith('secret.shell.'));
  expect(rows).toEqual([
    { action: 'secret.shell.open', actor: env.ACCOUNT_ID, subject: null, detail: { name: 'TOKEN', scope: 'project', minutes: '10' }, confirmedWith: f.passkey.credentialId },
    { action: 'secret.shell.open', actor: env.ACCOUNT_ID, subject: null, detail: { name: 'TOKEN', scope: 'project', minutes: '15' }, confirmedWith: f.passkey.credentialId },
    { action: 'secret.shell.drop', actor: env.ACCOUNT_ID, subject: null, detail: { name: 'TOKEN', scope: 'project', reason: 'drop' }, confirmedWith: null },
  ]);
});

test('a secret an Admin forbade in a shell never opens in one', async () => {
  const f = await fixture();
  await f.machine(['secret-shell']);
  await f.secrets.setRule({ target: { scope: 'project', projectId: f.projectId, name: 'TOKEN' }, rule: { ...f.rule, delivery: { kind: 'scripts' }, shellForbidden: true }, roleIds: [], updatedBy: env.ACCOUNT_ID });
  expect(await f.post(f.owner, f.open(10), await f.proof(10))).toMatchObject({ status: 403, json: { error: { code: 'SECRET_SHELL_REFUSED', message: 'An Admin forbade unlocking TOKEN' } } });
});
