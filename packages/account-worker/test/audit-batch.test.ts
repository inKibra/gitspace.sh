// The audit log's writer for RPC calls: one row per succeeded call the RPC layer records, none for refused, failed or
// read calls, rows written ahead so a change whose row cannot be written does not run, and a call the Worker never
// confirmed read as unknown, never as done.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest, type DeviceCapability } from '@gitspace/protocol';
import { PROCEDURE_AUDIT, type AuditSpec } from '@gitspace/protocol/audit';
import { parse, stringify } from 'devalue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountAuditDO } from '../src/audit-log.js';
import { openBatchAudit, type AuditedCaller } from '../src/audit-batch.js';
import { tenantRootPrivateKey } from './setup.js';
import { actAs } from './principals.js';

afterEach(() => vi.restoreAllMocks());

const ADMIN: DeviceCapability[] = ['rpc.read', 'rpc.write', 'fleet.control', 'devices.manage', 'account.admin'];

/** A device of the account labelled `label`, enrolled by the root key, that signs `/rpc` calls. */
async function device(label: string, kind: 'browser' | 'client' = 'browser', capabilities: DeviceCapability[] = ADMIN) {
  const userId = env.ACCOUNT_ID;
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(71)) });
  await env.USER_SETTINGS.getByName(userId).setHandle('bootstrap', 0, env.TENANT_ID);
  const key = crypto.getRandomValues(new Uint8Array(32));
  const invite = signDeviceInvite({ version: 1, userId, inviteId: crypto.randomUUID(), kind, label: null, scope: { kind: 'user' }, capabilities, canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://api.gitspace.sh' }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label, boundAt: Date.now(), signingPrivateKey: key });
  const enrolled = await vault.enrollDevice({ invite, binding });
  if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
  const call = async (path: string, input: unknown) => {
    const body = stringify({ v: 1, path, input });
    const signature = signRpcRequest({ deviceId: binding.deviceId, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body), signingPrivateKey: key });
    const response = await SELF.fetch(new Request(`https://${env.TENANT_ID}.gitspace.sh/rpc`, { method: 'POST', body, headers: { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': userId, 'x-gitspace-device': signature } }));
    return { status: response.status, text: await response.text() };
  };
  return { deviceId: binding.deviceId, call };
}

/** A project with a base workspace and one more, placed in the account's project index. */
async function workspace() {
  const userId = env.ACCOUNT_ID;
  const projectId = `project-${crypto.randomUUID()}`;
  const spaceId = `space-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${userId}:${projectId}`);
  const project = await authority.bootstrap({ id: projectId, name: `Ledger ${projectId}`, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await env.USER_PROJECTS.getByName(userId).put(await authority.setProjectLifecycle(project.revision, 'active'));
  for (const [id, kind] of [[projectId, 'base'], [spaceId, 'worktree']] as const) {
    await authority.putWorkspace({ id, projectId, kind, name: kind === 'base' ? 'Project' : 'Tax rates', branch: kind === 'base' ? 'main' : 'tax-rates', phase: kind === 'base' ? null : 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(userId).putWorkspaceLocation(id, projectId);
  }
  return { projectId, spaceId };
}

interface LoggedRow extends Record<string, SqlStorageValue> { uid: string; at: number; actor: string; via: string | null; via_device: string | null; group_kind: string; action: string; project_id: string | null; workspace_id: string | null; outcome: string }
/** Every row the RPC layer wrote to the account's log since `since` (pending ones too), oldest first. */
const written = (since: number) => runInDurableObject(env.AUDIT_LOG.getByName(env.ACCOUNT_ID), (_instance, state) => state.storage.sql.exec<LoggedRow>(
  "SELECT uid, at, actor, via, via_device, group_kind, action, project_id, workspace_id, outcome FROM audit WHERE uid LIKE 'rpc:%' AND at >= ? ORDER BY id", since,
).toArray());

const specs: ReadonlyArray<readonly [string, AuditSpec | null]> = Object.entries(PROCEDURE_AUDIT);
const recorded = specs.flatMap(([path, spec]) => spec !== null && 'writer' in spec && spec.writer === 'rpc' ? [[path, spec.group] as const] : []);
/** A batch's answer: each call answered as `statuses` says, in order. */
const answered = (statuses: ReadonlyArray<'ok' | 'error'>) => new Response(stringify({
  v: 1,
  batch: statuses.map((status, position) => ({ id: String(position), status: status === 'ok' ? 200 : 400, response: status === 'ok' ? { v: 1, status, value: null } : { v: 1, status, error: { _tag: 'OperationFailed', data: {} } } })),
}));

describe('the RPC audit writer', () => {
  const caller: AuditedCaller = { device: { deviceId: 'd-browser', kind: 'browser', label: 'Browser' }, principalId: 'p-maya', accountRole: 'owner' };

  it('writes one row per succeeded call whose spec the RPC layer records, in its group, and none for a failed call or any other procedure', async () => {
    // Every procedure twice: answered ok, then answered with an error.
    const calls = specs.flatMap(([path]) => [{ path, input: {} }, { path, input: {} }]);
    const since = Date.now();
    const audit = await openBatchAudit(env, env.ACCOUNT_ID, calls, caller, null);
    await audit?.settle(answered(calls.map((_, position) => position % 2 === 0 ? 'ok' : 'error')));
    const rows = await written(since);
    expect(rows.map((row) => [row.action, row.group_kind])).toEqual(recorded);
    expect(new Set(rows.map((row) => [row.outcome, row.actor].join(' ')))).toEqual(new Set(['done p-maya']));
  });

  it('leaves no row when every call failed', async () => {
    const calls = specs.map(([path]) => ({ path, input: {} }));
    const since = Date.now();
    const audit = await openBatchAudit(env, env.ACCOUNT_ID, calls, caller, null);
    await audit?.settle(answered(calls.map(() => 'error')));
    expect(await written(since)).toEqual([]);
  });

  it('records a succeeded change with its project, workspace and actor, and nothing for a refused, failed or read call', async () => {
    const owner = await device('Browser');
    const member = await device('Browser');
    await actAs(member.deviceId, `p-member-${crypto.randomUUID()}`, 'member');
    const { projectId, spaceId } = await workspace();
    const since = Date.now();

    expect(parse((await owner.call('inference.create', { name: 'Ledger model', sourceProfileId: null })).text)).toMatchObject({ status: 'ok' });
    expect(parse((await owner.call('workspace.rename', { workspaceId: spaceId, name: 'Tax rates 2027' })).text)).toMatchObject({ status: 'ok' });
    // Refused by the policy, failed in its handler, and a read.
    expect((await member.call('inference.create', { name: 'Refused', sourceProfileId: null })).text).toContain('ACCOUNT_ROLE_FORBIDDEN');
    expect(parse((await owner.call('machine.sleep', { machineId: 'no-such-machine' })).text)).toMatchObject({ status: 'error' });
    expect(parse((await owner.call('machines', {})).text)).toMatchObject({ status: 'ok' });

    expect((await written(since)).map((row) => [row.action, row.group_kind, row.actor, row.via, row.project_id, row.workspace_id, row.outcome])).toEqual([
      ['inference.create', 'resource', env.ACCOUNT_ID, null, null, null, 'done'],
      ['workspace.rename', 'setting', env.ACCOUNT_ID, null, projectId, spaceId, 'done'],
    ]);
  });

  it('names the MCP client a person acted through', async () => {
    const client = await device('Claude Code', 'client');
    const since = Date.now();
    expect(parse((await client.call('inference.create', { name: 'Via client', sourceProfileId: null })).text)).toMatchObject({ status: 'ok' });
    expect((await written(since)).map((row) => [row.action, row.via, row.via_device])).toEqual([['inference.create', 'Claude Code', client.deviceId]]);
  });

  it('refuses a resource change whose row cannot be written first, and changes nothing', async () => {
    const owner = await device('Browser');
    vi.spyOn(AccountAuditDO.prototype, 'append').mockImplementation(() => { throw new Error('audit log unavailable'); });
    expect(await owner.call('inference.create', { name: 'Unrecorded', sourceProfileId: null })).toEqual({
      status: 503, text: JSON.stringify({ error: { code: 'AUDIT_UNAVAILABLE', message: 'The audit log could not record this change, so nothing was changed; try again' } }),
    });
    expect((await env.CREDENTIALS.getByName(env.ACCOUNT_ID).ensureInference()).profiles.map((profile) => profile.name)).not.toContain('Unrecorded');
  });

  it('reads a change the Worker never confirmed as unknown, never as done', async () => {
    const owner = await device('Browser');
    vi.spyOn(AccountAuditDO.prototype, 'confirm').mockImplementation(() => { throw new Error('stopped before confirming'); });
    const since = Date.now();
    expect(parse((await owner.call('inference.create', { name: 'Unconfirmed', sourceProfileId: null })).text)).toMatchObject({ status: 'ok' });
    const log = env.AUDIT_LOG.getByName(env.ACCOUNT_ID);
    const read = async () => (await log.list({ filter: { from: new Date(since - 10 * 60_000).toISOString() }, scope: { kind: 'all' }, cursor: null, limit: 1_000 })).rows
      .filter((row) => row.uid.startsWith('rpc:') && row.action === 'inference.create').map((row) => row.outcome);
    // While its call may still run, the pending row is not read.
    expect(await read()).toEqual([]);
    await runInDurableObject(log, (_instance, state) => {
      state.storage.sql.exec("UPDATE audit SET at = at - 6 * 60000 WHERE outcome = 'pending' AND uid LIKE 'rpc:%'");
    });
    expect(await read()).toEqual(['unknown']);
  });
});
