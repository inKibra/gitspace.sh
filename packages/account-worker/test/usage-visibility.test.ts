import { env, runInDurableObject } from 'cloudflare:test';
import { RPC_DEVICE_HEADER, signDeviceInvite, signRpcRequest, type DeviceScope } from '@gitspace/protocol';
import { mcpAccessResultSchema } from '@gitspace/protocol/mcp-access';
import { parse, stringify } from 'devalue';
import { expect, it } from 'vitest';
import { z } from 'zod';
import worker from '../src/index.js';
import { actAs } from './principals.js';
import { browser, vault, type TestBrowser } from './fixtures/passkeys.js';

// Who reads whose model-request spending (TEAMS-DESIGN §4, §7): an Owner or Admin every person's payer rows; a Member
// their own, and everyone else's summed per day and model without names.

const ORIGIN = new URL(env.ACCOUNT_URL).origin;
const fetchWorker = (input: RequestInfo | URL, init?: RequestInit) => worker.fetch(new Request(input, init), env);

const Spend = z.object({
  day: z.string(), principalId: z.string().nullable(), model: z.string(), actorId: z.string().nullable().optional(),
  projectId: z.string().nullable().optional(), workspaceId: z.string().nullable().optional(),
  requests: z.number(), input: z.number(), output: z.number(), costUsd: z.number(), others: z.literal(true).optional(),
});
const Usage = z.object({ status: z.literal('ok'), value: z.object({ rows: z.array(z.unknown()), payers: z.array(Spend) }) });

/** `providers.serviceUsage` of the default profile over one day, signed by `from`. */
async function serviceUsage(from: TestBrowser) {
  const body = stringify({ v: 1, path: 'providers.serviceUsage', input: { profileId: 'default', days: 1 } });
  const headers = new Headers({
    'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID,
    [RPC_DEVICE_HEADER]: signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body) }),
  });
  return Usage.parse(parse(await (await fetchWorker(new URL('/rpc', env.ACCOUNT_URL), { method: 'POST', body, headers })).text())).value.payers;
}

/** A browser acting as a new person with `accountRole`. */
async function person(accountRole: 'admin' | 'member') {
  const from = await browser();
  await env.USER_SETTINGS.getByName(env.ACCOUNT_ID).setHandle('bootstrap', 0, env.TENANT_ID);
  const principalId = `p-${accountRole}-${crypto.randomUUID()}`;
  await actAs(from.deviceId, principalId, accountRole);
  return { from, principalId };
}

/** Today's spending in the default profile: the team's accounts for an automation turn, `member`'s own turn on their
 * own accounts, `other`'s turn on the team's accounts, and `member`'s turn on `other`'s own accounts. */
async function spending(member: string, other: string) {
  await vault().credentialSpend('default', 1);
  const day = new Date().toISOString().slice(0, 10);
  await runInDurableObject(vault(), (_instance, state) => {
    for (const [credential, owner, actor, workspace, requests, cost] of [
      ['1', null, 'system', 'nightly', 1, 1], ['2', member, member, 'menu', 2, 2], ['1', null, other, 'oven', 4, 4], ['3', other, member, 'till', 8, 8],
    ] as const) {
      state.storage.sql.exec("INSERT INTO credential_spend_v2(day, credential_id, owner_principal, profile_id, model, actor_principal, project_id, workspace_id, requests, input, output, cost_usd) VALUES(?, ?, ?, 'default', 'anthropic/claude-test', ?, 'bakery', ?, ?, ?, ?, ?)",
        day, credential, owner, actor, workspace, requests, requests * 10, requests, cost);
    }
  });
  return day;
}

/** `POST /v1/mcp-access/<operation>` from Settings › MCP in `from`; a refusal throws. */
async function mcpAccess(from: TestBrowser, operation: 'status' | 'create', payload: object) {
  const path = `/v1/mcp-access/${operation}`;
  const body = new TextEncoder().encode(JSON.stringify({ userId: env.ACCOUNT_ID, ...payload }));
  const response = await fetchWorker(`${ORIGIN}${path}`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-gitspace-user': env.ACCOUNT_ID, [RPC_DEVICE_HEADER]: signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path, body }) } });
  const result = mcpAccessResultSchema.parse(await response.json());
  if (result.status !== 'ok') throw new Error(JSON.stringify(result));
  return result.value;
}

it('gives a Member their own payer rows and everyone else’s summed without names, and an Admin every row', async () => {
  const [member, admin] = await Promise.all([person('member'), person('admin')]);
  const other = `p-rina-${crypto.randomUUID()}`;
  const day = await spending(member.principalId, other);

  const read = await serviceUsage(member.from);
  expect(read).toEqual([
    { day, principalId: null, model: 'anthropic/claude-test', actorId: null, projectId: null, workspaceId: null, requests: 12, input: 120, output: 12, costUsd: 12, others: true },
    { day, principalId: member.principalId, model: 'anthropic/claude-test', actorId: member.principalId, projectId: 'bakery', workspaceId: 'menu', requests: 2, input: 20, output: 2, costUsd: 2 },
    { day, principalId: null, model: 'anthropic/claude-test', actorId: 'system', projectId: 'bakery', workspaceId: 'nightly', requests: 1, input: 10, output: 1, costUsd: 1 },
  ]);
  // The team's total is every row's.
  expect(read.reduce((sum, row) => sum + row.costUsd, 0)).toBe(15);
  expect(JSON.stringify(read)).not.toContain(other);

  const all = await serviceUsage(admin.from);
  expect(all.map((row) => [row.principalId, row.actorId, row.costUsd])).toEqual([
    [other, member.principalId, 8], [null, other, 4], [member.principalId, member.principalId, 2], [null, 'system', 1],
  ]);
  expect(all.some((row) => row.others)).toBe(false);
});

/** An MCP client `from` connects over `scope` in Settings › MCP: its bearer. */
async function mcpClient(from: TestBrowser, scope: DeviceScope): Promise<string> {
  const invite = signDeviceInvite({
    version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'client', label: 'Desk', scope, capabilities: ['rpc.read'], canDelegate: false,
    issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: 86_400_000, enrollUrl: env.ACCOUNT_URL,
  }, from.key, { kind: 'device', deviceId: from.deviceId });
  const connection = await mcpAccess(from, 'create', { expectedRevision: (await mcpAccess(from, 'status', {})).revision, label: 'Desk', invite });
  return z.string().parse(connection.token);
}

/** `gitspace_providers_service_usage` of the default profile over one day: the JSON-RPC answer's text. */
async function mcpServiceUsage(bearer: string): Promise<string> {
  const response = await fetchWorker(`${ORIGIN}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gitspace_providers_service_usage', arguments: { profileId: 'default', days: 1 } } }) });
  expect(response.status).toBe(200);
  return response.text();
}

it('answers MCP reads of service usage as the RPC does: every row to an Admin, and no other person’s to a Member', async () => {
  const [member, admin] = await Promise.all([person('member'), person('admin')]);
  const other = `p-rina-${crypto.randomUUID()}`;
  await spending(member.principalId, other);

  const all = await mcpServiceUsage(await mcpClient(admin.from, { kind: 'user' }));
  expect(all).toContain(`\\"principalId\\":\\"${other}\\"`);
  expect(all).toContain(`\\"actorId\\":\\"${other}\\"`);
  expect(all).not.toContain('\\"others\\":true');

  // A Member grants a client projects, never the whole account, so the account's usage is out of its reach.
  const projectId = `project-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name: 'Crumb', repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await authority.setProjectLifecycle(created.revision, 'active'));
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId, principalId: member.principalId, roleId: 'viewer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  const refused = await mcpServiceUsage(await mcpClient(member.from, { kind: 'project', projectId }));
  expect(refused).toContain('RPC_FORBIDDEN');
  expect(refused).not.toContain(other);
});
