// No more API clients (TEAMS-DESIGN §10, Teams B7): a browser can't mint one, the account records when it first ran
// the release that stopped them, warns its Owners and Admins at 23 days and revokes the ones left at 30, as GitSpace,
// audited and noticed. A person's MCP clients, a bot's sign-ins, browsers and machines are not API clients.
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest, type DeviceCapability } from '@gitspace/protocol';
import { parse, stringify } from 'devalue';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CredentialVaultDO } from '../src/application.js';
import { invalidateDeviceAuthority } from '../src/device-authority.js';
import { delegatedClient } from './fixtures/delegated-client.js';
import { actAs } from './principals.js';
import { tenantRootPrivateKey } from './setup.js';

const DAY = 86_400_000;
const capabilities: DeviceCapability[] = ['rpc.read', 'rpc.write'];
interface Signer { userId: string; deviceId: string; key: Uint8Array }

/** A delegating browser of `userId`'s vault, enrolled by the root key; the first call bootstraps the vault. */
async function browser(userId: string = env.ACCOUNT_ID): Promise<Signer> {
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(83)) });
  if (userId === env.ACCOUNT_ID) await env.USER_SETTINGS.getByName(userId).setHandle('bootstrap', 0, env.TENANT_ID);
  const key = crypto.getRandomValues(new Uint8Array(32));
  const invite = signDeviceInvite({ version: 1, userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities, canDelegate: true, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Browser', boundAt: Date.now(), signingPrivateKey: key });
  const enrolled = await vault.enrollDevice({ invite, binding });
  if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
  return { userId, deviceId: binding.deviceId, key };
}

/** `path` called over `/rpc` on the account's host, signed by the device `from`. */
function rpc(from: { deviceId: string; key: Uint8Array }, path: string, input: unknown = {}): Promise<Response> {
  const body = stringify({ v: 1, path, input });
  const signature = signRpcRequest({ deviceId: from.deviceId, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body), signingPrivateKey: from.key });
  return SELF.fetch(new Request(`https://${env.TENANT_ID}.gitspace.sh/rpc`, { method: 'POST', body, headers: { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID, 'x-gitspace-device': signature } }));
}
async function value(from: Signer, path: string, input: unknown = {}): Promise<unknown> {
  const text = await (await rpc(from, path, input)).text();
  const parsed = z.object({ status: z.literal('ok'), value: z.unknown() }).safeParse(parse(text));
  if (!parsed.success) throw new Error(`${path}: ${text}`);
  return parsed.data.value;
}

/** Moves the account's cutover clock to `at`, and runs the vault's alarm as it would fire then. */
async function cutoverAt(at: number, userId: string = env.ACCOUNT_ID): Promise<void> {
  const vault = env.CREDENTIALS.getByName(userId);
  await runInDurableObject(vault, async (_instance, state) => {
    state.storage.sql.exec('UPDATE api_client_cutover SET started_at = ?', at);
    await state.storage.setAlarm(Date.now() + 60_000);
  });
  expect(await runDurableObjectAlarm(vault)).toBe(true);
  invalidateDeviceAuthority();
}
const startedAt = (userId: string) => runInDurableObject(env.CREDENTIALS.getByName(userId), (_instance, state) => state.storage.sql.exec<{ started_at: number }>('SELECT started_at FROM api_client_cutover').toArray());
const revokedAt = (deviceId: string, userId: string = env.ACCOUNT_ID) => runInDurableObject(env.CREDENTIALS.getByName(userId), (_instance, state) => state.storage.sql
  .exec<{ revoked_at: number | null }>('SELECT revoked_at FROM device_grants WHERE device_id = ?', deviceId).one().revoked_at);
/** A client device recorded as an MCP connection of `principalId` (a person's MCP client, or a bot's client secret). */
async function connection(issuer: Signer, principalId: string, kind: 'token' | 'client-secret'): Promise<string> {
  const client = await delegatedClient(env.CREDENTIALS.getByName(issuer.userId), issuer, { label: kind });
  await runInDurableObject(env.CREDENTIALS.getByName(issuer.userId), (_instance, state) => {
    state.storage.sql.exec('INSERT INTO mcp_connections(id, label, device_id, sealed_key, token_hash, created_at, updated_at, oauth_json, principal_id, kind) VALUES (?, ?, ?, \'sealed\', NULL, ?, ?, NULL, ?, ?)',
      crypto.randomUUID(), kind, client.deviceId, new Date().toISOString(), new Date().toISOString(), principalId, kind);
  });
  return client.deviceId;
}

const ApiClientsRow = z.object({ kind: z.literal('api-clients'), apiClients: z.object({ revokesAt: z.string(), clients: z.array(z.object({ deviceId: z.string(), label: z.string(), holder: z.object({ principalId: z.string(), name: z.string() }) })) }) });
type ApiClientsView = z.infer<typeof ApiClientsRow>['apiClients'];
const apiClientRows = async (from: Signer) => z.object({ items: z.array(z.object({ kind: z.string() }).loose()) }).parse(await value(from, 'needsYou.list')).items
  .flatMap((item) => item.kind === 'api-clients' ? [ApiClientsRow.parse(item).apiClients] : []);

describe('no more API clients', () => {
  it('refuses a new API client from a browser at enrollment, recording nothing', async () => {
    const owner = await browser();
    const key = crypto.getRandomValues(new Uint8Array(32));
    const invite = signDeviceInvite({ version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'client', label: 'deploy', scope: { kind: 'user' }, capabilities: ['rpc.read'], canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL },
      owner.key, { kind: 'device', deviceId: owner.deviceId });
    const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'deploy', boundAt: Date.now(), signingPrivateKey: key });
    const response = await SELF.fetch(new URL('/v1/devices/enroll', env.ACCOUNT_URL), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite, binding }) });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ status: 'error', error: { code: 'API_CLIENTS_ENDED', message: 'API clients can no longer be created: make a bot in Settings › People & roles and give it a client secret' } });
    expect((await env.CREDENTIALS.getByName(env.ACCOUNT_ID).listDeviceGrants()).map((record) => record.binding.deviceId)).not.toContain(binding.deviceId);
  });

  it('warns the Owners and Admins, not Members, from 23 days after the cutover began, naming each client and who it acts as', async () => {
    const [owner, admin, member] = [await browser(), await browser(), await browser()];
    await actAs(admin.deviceId, `p-ada-${crypto.randomUUID()}`, 'admin');
    const maya = `p-maya-${crypto.randomUUID()}`;
    await actAs(member.deviceId, maya, 'member');
    const client = await delegatedClient(env.CREDENTIALS.getByName(env.ACCOUNT_ID), member, { label: 'maya-deploy' });
    const ours = (rows: readonly ApiClientsView[]) => rows.map((row) => ({ revokesAt: row.revokesAt, clients: row.clients.filter((entry) => entry.deviceId === client.deviceId) }));

    const start = Date.now() - 23 * DAY + 60_000;
    await cutoverAt(start);
    expect(await apiClientRows(owner)).toEqual([]);
    // The alarm comes back for the warning, a minute from now.
    expect(await runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => state.storage.getAlarm())).toBe(start + 23 * DAY);

    await cutoverAt(start - 60_000);
    const warning = [{ revokesAt: new Date(start - 60_000 + 30 * DAY).toISOString(), clients: [{ deviceId: client.deviceId, label: 'maya-deploy', holder: { principalId: maya, name: maya } }] }];
    expect(ours(await apiClientRows(owner))).toEqual(warning);
    expect(ours(await apiClientRows(admin))).toEqual(warning);
    expect(await apiClientRows(member)).toEqual([]);
    // Then it comes back to revoke them, at 30 days; the client still works until then.
    expect(await runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => state.storage.getAlarm())).toBe(start - 60_000 + 30 * DAY);
    expect((await rpc(client, 'devices.list')).status).toBe(200);
  });

  it('keeps an old key working until 30 days after the cutover began, then revokes it as GitSpace, audited and noticed, and leaves browsers, MCP clients and bots’ sign-ins', async () => {
    const owner = await browser();
    const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
    const client = await delegatedClient(vault, owner, { label: 'release-ci' });
    const mcp = await connection(owner, env.ACCOUNT_ID, 'token');
    const bot = `bot-${crypto.randomUUID()}`;
    const created = await vault.createBot({ principalId: bot, name: 'Release bot', handle: `r${crypto.randomUUID().slice(0, 8)}-bot`, description: '', sponsorId: env.ACCOUNT_ID, projects: [], actor: env.ACCOUNT_ID, confirmation: null });
    expect(created.status).toBe('ok');
    const secret = await connection(owner, bot, 'client-secret');

    await cutoverAt(Date.now() - 29 * DAY);
    expect((await rpc(client, 'devices.list')).status).toBe(200);
    const listed = z.array(z.object({ deviceId: z.string(), revokesAt: z.string().nullable() })).parse(await value(owner, 'devices.list'));
    expect(listed.find((device) => device.deviceId === client.deviceId)?.revokesAt).toEqual(expect.any(String));
    expect(listed.filter((device) => [mcp, secret, owner.deviceId].includes(device.deviceId)).map((device) => device.revokesAt)).toEqual([null, null, null]);

    const before = await runInDurableObject(vault, (_instance, state) => state.storage.sql.exec<{ id: number }>('SELECT MAX(id) AS id FROM account_audit').one().id);
    await cutoverAt(Date.now() - 30 * DAY);
    expect((await rpc(client, 'devices.list')).status).toBe(401);
    expect(await revokedAt(client.deviceId)).toEqual(expect.any(Number));
    for (const deviceId of [mcp, secret, owner.deviceId]) expect(await revokedAt(deviceId)).toBeNull();
    expect((await rpc(owner, 'devices.list')).status).toBe(200);
    expect(await apiClientRows(owner)).toEqual([]);
    const audit = await runInDurableObject(vault, (_instance, state) => state.storage.sql
      .exec<{ actor_principal: string; kind: string; subject_principal: string; detail_json: string }>('SELECT actor_principal, kind, subject_principal, detail_json FROM account_audit WHERE id > ? ORDER BY id', before).toArray()
      .map((row) => [row.actor_principal, row.kind, row.subject_principal, JSON.parse(row.detail_json)]));
    expect(audit).toContainEqual(['system', 'credential.revoke', env.ACCOUNT_ID, { kind: 'device', id: client.deviceId, label: 'release-ci', reason: 'api-clients-ended' }]);
    expect(audit.filter((row) => row[1] === 'credential.revoke' && [mcp, secret].includes(String(Reflect.get(row[3], 'id'))))).toEqual([]);
    expect((await vault.principalNotices(env.ACCOUNT_ID)).find((notice) => notice.kind === 'credential.revoked' && notice.credential.label === 'release-ci'))
      .toMatchObject({ actor: 'GitSpace', credential: { kind: 'device', label: 'release-ci' } });
  });

  it('records the cutover once: a later start keeps the first time and brings the alarm to the warning', async () => {
    const userId = crypto.randomUUID();
    const owner = await browser(userId);
    const [first] = await startedAt(userId);
    expect(first?.started_at).toBeLessThanOrEqual(Date.now());
    await delegatedClient(env.CREDENTIALS.getByName(userId), owner);
    await runInDurableObject(env.CREDENTIALS.getByName(userId), async (_instance, state) => {
      await state.storage.deleteAlarm();
      new CredentialVaultDO(state, env);
    });
    expect(await startedAt(userId)).toEqual([first]);
    await vi.waitFor(async () => expect(await runInDurableObject(env.CREDENTIALS.getByName(userId), (_instance, state) => state.storage.getAlarm())).toBe((first?.started_at ?? 0) + 23 * DAY));
  });

  it('opens a vault from before the cutover clock, starting the clock then and revoking nothing', async () => {
    const userId = crypto.randomUUID();
    const owner = await browser(userId);
    const client = await delegatedClient(env.CREDENTIALS.getByName(userId), owner);
    const before = Date.now();
    await runInDurableObject(env.CREDENTIALS.getByName(userId), async (_instance, state) => {
      state.storage.sql.exec('DROP TABLE api_client_cutover');
      await state.storage.deleteAlarm();
      new CredentialVaultDO(state, env);
    });
    const [started] = await startedAt(userId);
    expect(started?.started_at).toBeGreaterThanOrEqual(before);
    expect(await revokedAt(client.deviceId, userId)).toBeNull();
    expect((await env.CREDENTIALS.getByName(userId).apiClientCutover()).clients.map((entry) => entry.deviceId)).toEqual([client.deviceId]);
    await vi.waitFor(async () => expect(await runInDurableObject(env.CREDENTIALS.getByName(userId), (_instance, state) => state.storage.getAlarm())).toBe((started?.started_at ?? 0) + 23 * DAY));
  });
});
