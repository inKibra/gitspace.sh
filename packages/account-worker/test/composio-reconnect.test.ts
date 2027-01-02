import { env, SELF } from 'cloudflare:test';
import { signComposioState } from '../src/application.js';
import { resetPlugins } from '../src/plugin-reset.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest } from '@gitspace/protocol';
import { parse, stringify } from 'devalue';
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { network } from './network.js';
import { tenantRootPrivateKey } from './setup.js';

type Rpc = (path: string, input?: unknown) => Promise<unknown>;

async function signedRpc(): Promise<Rpc> {
  const userId = env.ACCOUNT_ID;
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(73)) });
  await vault.putProviderSecret('composio', 'composio-test-key-reconnect');
  await env.USER_SETTINGS.getByName(userId).setHandle('bootstrap', 0, env.TENANT_ID);
  const browserKey = crypto.getRandomValues(new Uint8Array(32));
  const invite = signDeviceInvite({ version: 1, userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write'], canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://api.gitspace.sh' }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(browserKey)), label: 'Browser', boundAt: Date.now(), signingPrivateKey: browserKey });
  const enrolled = await vault.enrollDevice({ invite, binding });
  if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
  return async (path: string, input: unknown = {}): Promise<unknown> => {
    const body = stringify({ v: 1, path, input });
    const signature = signRpcRequest({ deviceId: binding.deviceId, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body), signingPrivateKey: browserKey });
    const response = await SELF.fetch(new Request(`https://${env.TENANT_ID}.gitspace.sh/rpc`, { method: 'POST', body, headers: { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': userId, 'x-gitspace-device': signature } }));
    return parse(await response.text());
  };
}

type AccountStatus = 'INITIATED' | 'ACTIVE' | 'EXPIRED';

interface FakeComposio {
  accounts: Map<string, AccountStatus>;
  callbacks: string[];
  deleted: string[];
}

/** Composio's API as the SDK calls it: each authorization links a new connected account and remembers the GitSpace
 * callback it should return the browser to. */
function composio(): FakeComposio {
  const accounts = new Map<string, AccountStatus>();
  const callbacks: string[] = [];
  const deleted: string[] = [];
  network.use(
    http.post('https://backend.composio.dev/*/tool_router/session', () => HttpResponse.json({
      session_id: 'session-1',
      mcp: { type: 'http', url: 'https://backend.composio.dev/tool_router/session-1/mcp' },
      config: {},
      config_version: 1,
    })),
    http.post('https://backend.composio.dev/*/tool_router/session/:session/link', async ({ request }) => {
      const body = z.object({ toolkit: z.literal('gmail'), callback_url: z.string() }).parse(await request.json());
      const id = `ca_${accounts.size + 1}`;
      accounts.set(id, 'INITIATED');
      callbacks.push(body.callback_url);
      return HttpResponse.json({ connected_account_id: id, redirect_url: `https://connect.composio.test/${id}` });
    }),
    http.get('https://backend.composio.dev/*/connected_accounts/:id', ({ params }) => {
      const id = String(params.id);
      const status = accounts.get(id);
      if (!status) return HttpResponse.json({ error: { message: 'not found' } }, { status: 404 });
      return HttpResponse.json({
        id, status, status_reason: null, is_disabled: false, toolkit: { slug: 'gmail' },
        auth_config: { id: 'ac_gmail', auth_scheme: 'OAUTH2', is_composio_managed: true, is_disabled: false },
        created_at: '2026-11-01T00:00:00.000Z', updated_at: '2026-11-19T00:00:00.000Z',
      });
    }),
    http.delete('https://backend.composio.dev/*/connected_accounts/:id', ({ params }) => {
      const id = String(params.id);
      if (deleted.includes(id)) return HttpResponse.json({ error: { message: 'not found' } }, { status: 404 });
      deleted.push(id);
      return HttpResponse.json({ success: true });
    }),
  );
  return { accounts, callbacks, deleted };
}

const connectionView = z.object({ status: z.literal('ok'), value: z.object({
  id: z.string(),
  status: z.string(),
  statusMessage: z.string().nullable(),
  revision: z.number(),
  transport: z.object({ type: z.literal('composio'), connectedAccountId: z.string() }),
}) });
const authorizationView = z.object({ status: z.literal('ok'), value: z.object({ redirectUrl: z.string(), connection: connectionView.shape.value }) });

/** Connects Gmail through the browser return, then lets its account expire and refreshes it. */
async function expiredGmail(rpc: Rpc, fake: FakeComposio) {
  const started = authorizationView.parse(await rpc('mcp.composio.authorize', { scope: 'team', toolkit: 'gmail', label: 'Work Gmail' }));
  const first = started.value.connection.transport.connectedAccountId;
  fake.accounts.set(first, 'ACTIVE');
  expect((await SELF.fetch(fake.callbacks.at(-1)!)).status).toBe(200);
  expect(connectionView.parse(await rpc('mcp.connections.status', { scope: 'team', connectionId: started.value.connection.id })).value.status).toBe('ready');
  fake.accounts.set(first, 'EXPIRED');
  return { connectionId: started.value.connection.id, first };
}

describe('Composio plugin reconnect', () => {
  it('reads an expired account as expired, and Reconnect switches the plugin to the new account once it is active', async () => {
    const rpc = await signedRpc();
    const fake = composio();
    const { connectionId, first } = await expiredGmail(rpc, fake);

    const expired = connectionView.parse(await rpc('mcp.composio.refresh', { scope: 'team', connectionId }));
    expect(expired.value).toMatchObject({ status: 'expired', statusMessage: 'Composio account is expired' });

    const reconnect = authorizationView.parse(await rpc('mcp.composio.reconnect', { scope: 'team', connectionId }));
    const second = [...fake.accounts.keys()].at(-1)!;
    expect(second).not.toBe(first);
    expect(reconnect.value.redirectUrl).toBe(`https://connect.composio.test/${second}`);
    expect(reconnect.value.connection.transport.connectedAccountId).toBe(first);

    fake.accounts.set(second, 'ACTIVE');
    expect((await SELF.fetch(fake.callbacks.at(-1)!)).status).toBe(200);
    const reconnected = connectionView.parse(await rpc('mcp.connections.status', { scope: 'team', connectionId }));
    expect(reconnected.value).toMatchObject({ status: 'ready', statusMessage: null, transport: { connectedAccountId: second } });
    expect(fake.deleted).toEqual([first]);
  });

  it('keeps the previous connection when a reconnect never completes', async () => {
    const rpc = await signedRpc();
    const fake = composio();
    const { connectionId, first } = await expiredGmail(rpc, fake);
    const before = connectionView.parse(await rpc('mcp.composio.refresh', { scope: 'team', connectionId })).value;

    authorizationView.parse(await rpc('mcp.composio.reconnect', { scope: 'team', connectionId }));
    expect(connectionView.parse(await rpc('mcp.connections.status', { scope: 'team', connectionId })).value).toEqual(before);

    // Composio sends the browser back before the new account finished connecting.
    const returned = await SELF.fetch(fake.callbacks.at(-1)!);
    expect(returned.status).toBe(400);
    expect(await returned.text()).toContain('keeps its previous connection');
    expect(connectionView.parse(await rpc('mcp.connections.status', { scope: 'team', connectionId })).value).toEqual(before);
    expect(before.transport.connectedAccountId).toBe(first);
    expect(fake.deleted).toEqual([]);
  });

  it('takes the account back with everybody’s plugins, and the same plugin works again once somebody signs in', async () => {
    const rpc = await signedRpc(), fake = composio();
    const { connectionId, first } = await expiredGmail(rpc, fake), owner = { principalId: env.ACCOUNT_ID, deviceId: 'browser', stepUp: null };
    // A window somebody left open before comes to nothing.
    authorizationView.parse(await rpc('mcp.composio.reconnect', { scope: 'team', connectionId }));
    const open = fake.callbacks.at(-1) ?? '';

    expect(await resetPlugins(env, owner, { everyone: true, bots: true })).toEqual({ plugins: 1, off: [], failed: [], kept: [] });
    const status = async () => connectionView.parse(await rpc('mcp.connections.status', { scope: 'team', connectionId })).value;
    expect(await status()).toMatchObject({ status: 'sign-in-required', transport: { connectedAccountId: first } });
    expect(fake.deleted).toEqual([first]);
    for (const id of fake.accounts.keys()) if (id !== first) fake.accounts.set(id, 'ACTIVE');
    expect((await SELF.fetch(open)).status).toBe(400);
    expect((await status()).status).toBe('sign-in-required');

    authorizationView.parse(await rpc('mcp.composio.reconnect', { scope: 'team', connectionId }));
    const last = [...fake.accounts.keys()].at(-1) ?? '';
    fake.accounts.set(last, 'ACTIVE');
    expect((await SELF.fetch(fake.callbacks.at(-1) ?? '')).status).toBe(200);
    expect(await status()).toMatchObject({ status: 'ready', transport: { connectedAccountId: last } });
  });

  it('turns the plugin off when Composio does not end its account', async () => {
    const rpc = await signedRpc(), { connectionId } = await expiredGmail(rpc, composio());
    network.use(http.delete('https://backend.composio.dev/*/connected_accounts/:id', () => HttpResponse.json({ error: { message: 'no' } }, { status: 400 })));
    expect(await resetPlugins(env, { principalId: env.ACCOUNT_ID, deviceId: 'browser', stepUp: null }, { everyone: true, bots: true })).toEqual({ plugins: 1, off: [], failed: ['Work Gmail'], kept: [] });
    expect((await env.USER_MCP_CONNECTIONS.getByName(env.ACCOUNT_ID).get(env.ACCOUNT_ID, connectionId))?.enabled).toBe(false);
  });

  it('completes a non-owner principal\'s authorization in that principal\'s connections, with the account\'s Composio key', async () => {
    await signedRpc();
    const fake = composio();
    fake.accounts.set('ca_helper', 'ACTIVE');
    const state = crypto.randomUUID();
    const helper = env.USER_MCP_CONNECTIONS.getByName('helper');
    const pending = await helper.createComposio('helper', 'personal', { id: 'composio-gmail-helper', label: 'Helper Gmail', toolkit: 'gmail', connectedAccountId: 'ca_helper', state, expiresAt: new Date(Date.now() + 600_000).toISOString() });
    expect(pending.status).not.toBe('ready');
    const callback = new URL('/v1/mcp/composio/callback', `https://${env.TENANT_ID}.gitspace.sh`);
    callback.searchParams.set('principal', 'helper');
    callback.searchParams.set('gitspace_state', state);
    callback.searchParams.set('signature', await signComposioState(env, 'helper', state, 'composio-test-key-reconnect'));

    const returned = await SELF.fetch(callback.toString());
    expect(returned.status).toBe(200);
    expect((await helper.get('helper', 'composio-gmail-helper'))?.status).toBe('ready');
    const account = env.USER_MCP_CONNECTIONS.getByName(env.ACCOUNT_ID);
    expect([...await account.list(env.ACCOUNT_ID, 'team'), ...await account.list(env.ACCOUNT_ID, 'personal')]).toEqual([]);
  });
});
