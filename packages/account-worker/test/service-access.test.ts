import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest } from '@gitspace/protocol';
import { env, exports } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { SERVICE_COOKIE, SERVICE_FRAME_COOKIE, SERVICE_FRAME_STATE_COOKIE, SERVICE_STATE_COOKIE } from '@gitspace/protocol/service-access';
import { fetchInternalService } from '../src/service-access.js';
import { serviceFrameAnswer } from '../src/service-frame.js';
import { safeServiceReturn } from '../src/service-sessions.js';
import { actAs } from './principals.js';
import { tenantRootPrivateKey } from './setup.js';

async function enrollBrowser() {
  const signingPrivateKey = crypto.getRandomValues(new Uint8Array(32));
  const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
  await vault.bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(71)) });
  const invite = signDeviceInvite({ version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write'], canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://api.gitspace.sh' }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(signingPrivateKey)), label: 'Browser', boundAt: Date.now(), signingPrivateKey });
  const enrolled = await vault.enrollDevice({ invite, binding });
  if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
  return binding.deviceId;
}
const hostname = `web--space-a--${env.TENANT_ID}-srv.gssh.dev`;
async function lease() {
  await env.HOSTED_ROUTES.getByName(hostname).lease(env.ACCOUNT_ID, 'project-a', { hostname, workspaceId: 'space-a', serviceName: 'web', source: 'declared', machineId: 'service-machine', ingress: 'http://127.0.0.1:3000', portName: 'http', port: 3000, generation: 1, leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), health: 'healthy', updatedAt: new Date().toISOString() }, 'service machine');
}
describe('private hosted service access', () => {
  it('rejects URL-parser redirect tricks and reserved callback paths', () => {
    for (const target of ['/\t/outside.test', '/\u0000/outside.test', '/%5coutside.test', '/%2foutside.test', '/x/../__gitspace/auth', '/%5f_gitspace/auth']) {
      expect(safeServiceReturn(target), target).toBe(false);
    }
    expect(safeServiceReturn('/app?next=https://example.test/#part')).toBe(true);
  });
  it('rejects approval from unenrolled authority', async () => {
    const denied = await runInDurableObject(env.RELAY.getByName(env.RELAY_NAME), async instance => {
      try {
        await instance.serviceApprove({ hostname, deviceId: 'unknown-browser', state: crypto.randomUUID(), returnTo: '/' });
        return false;
      } catch { return true; }
    });
    expect(denied).toBe(true);
  });
  it('logout removes only the session on its exact service host', async () => {
    const relay = env.RELAY.getByName(env.RELAY_NAME);
    const state = crypto.randomUUID();
    const deviceId = await enrollBrowser();
    const ticket = await relay.serviceApprove({ hostname, deviceId, state, returnTo: '/' });
    const session = await relay.serviceRedeem(ticket, hostname, state);
    if (!session) throw new Error('Session missing');
    const cookie = `${SERVICE_COOKIE}=${session.token}`;
    await exports.default.fetch(new Request(`https://other--${env.TENANT_ID}-srv.gssh.dev/__gitspace/logout`, { method: 'POST', headers: { cookie, origin: `https://other--${env.TENANT_ID}-srv.gssh.dev` } }));
    expect(await relay.serviceValidate(session.token, hostname)).not.toBeNull();
    await exports.default.fetch(new Request(`https://${hostname}/__gitspace/logout`, { method: 'POST', headers: { cookie, origin: `https://${hostname}` } }));
    expect(await relay.serviceValidate(session.token, hostname)).toBeNull();
  });
  it('alarm sweeps expired tickets and sessions without a redemption or request', async () => {
    const relay = env.RELAY.getByName(env.RELAY_NAME);
    const state = crypto.randomUUID();
    const deviceId = await enrollBrowser();
    await relay.serviceApprove({ hostname, deviceId, state, returnTo: '/' });
    const ticket = await relay.serviceApprove({ hostname, deviceId, state, returnTo: '/' });
    expect(await relay.serviceRedeem(ticket, hostname, state)).not.toBeNull();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 8 * 60 * 60_000 + 1);
    try {
      await runInDurableObject(relay, async (instance, context) => {
        await instance.alarm();
        expect((await context.storage.list({ prefix: 'service-ticket:' })).size).toBe(0);
        expect((await context.storage.list({ prefix: 'service-session:' })).size).toBe(0);
      });
    } finally { clock.mockRestore(); }
  });
  it('redirects unauthenticated HTTP to exact-host approval but rejects WebSocket without a cookie', async () => {
    await lease();
    const response = await exports.default.fetch(new Request(`https://${hostname}/private?x=1`, { redirect: 'manual' }));
    expect(response.status).toBe(303);
    const approval = new URL(response.headers.get('location')!);
    expect(approval.pathname).toBe('/service-access');
    expect(approval.searchParams.get('hostname')).toBe(hostname);
    expect(approval.searchParams.get('returnTo')).toBe('/private?x=1');
    expect(response.headers.get('set-cookie')).toContain('Secure; HttpOnly; SameSite=Lax');
    expect(response.headers.get('set-cookie')).not.toContain('Domain=');
    expect((await exports.default.fetch(new Request(`https://${hostname}/socket`, { headers: { upgrade: 'websocket', origin: `https://${hostname}` } }))).status).toBe(401);
  });
  it('redeems a ticket once, binds host and browser state, and isolates service cookies', async () => {
    const relay = env.RELAY.getByName(env.RELAY_NAME);
    const state = crypto.randomUUID();
    const deviceId = await enrollBrowser();
    const ticket = await relay.serviceApprove({ hostname, deviceId, state, returnTo: '/private' });
    expect(await relay.serviceRedeem(ticket, `other--${env.TENANT_ID}-srv.gssh.dev`, state)).toBeNull();
    expect(await relay.serviceRedeem(ticket, hostname, crypto.randomUUID())).toBeNull();
    const callback = new Request(`https://${hostname}/__gitspace/auth?ticket=${ticket}`, { redirect: 'manual', headers: { cookie: `${SERVICE_STATE_COOKIE}=${state}` } });
    const response = await exports.default.fetch(callback);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/private');
    const cookies = response.headers.get('set-cookie')!;
    expect(cookies).toContain(`${SERVICE_COOKIE}=`);
    // The browser keeps the session cookie as long as the session lasts: 8 hours.
    expect(cookies.split(',').find(cookie => cookie.trim().startsWith(`${SERVICE_COOKIE}=`))).toContain('Max-Age=28800');
    expect(cookies).not.toContain('Domain=');
    expect((await exports.default.fetch(callback)).status).toBe(401);
    const token = cookies.split(`${SERVICE_COOKIE}=`)[1]!.split(';')[0]!;
    expect(await relay.serviceValidate(token, hostname)).toMatchObject({ caller: { kind: 'device', deviceId } });
    expect(await relay.serviceValidate(token, `other--${env.TENANT_ID}-srv.gssh.dev`)).toBeNull();
    expect(await env.RELAY.getByName('foreign-tenant-fixture').serviceValidate(token, hostname)).toBeNull();
  });
  it('expires approval tickets after a minute and sessions after 8 hours', async () => {
    const relay = env.RELAY.getByName(env.RELAY_NAME);
    const state = crypto.randomUUID();
    const deviceId = await enrollBrowser();
    const ticket = await relay.serviceApprove({ hostname, deviceId, state, returnTo: '/' });
    const liveTicket = await relay.serviceApprove({ hostname, deviceId, state, returnTo: '/' });
    const live = await relay.serviceRedeem(liveTicket, hostname, state);
    if (!live) throw new Error('Session missing');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_001);
    try {
      expect(await relay.serviceRedeem(ticket, hostname, state)).toBeNull();
      expect(await relay.serviceValidate(live.token, hostname)).toMatchObject({ caller: { kind: 'device', deviceId } });
      clock.mockReturnValue(now + 8 * 60 * 60_000 - 60_000);
      expect(await relay.serviceValidate(live.token, hostname)).toMatchObject({ caller: { kind: 'device', deviceId } });
      clock.mockReturnValue(now + 8 * 60 * 60_000 + 1);
      expect(await relay.serviceValidate(live.token, hostname)).toBeNull();
    } finally { clock.mockRestore(); }
  });
  it('authorizes approval through the browser device and rejects unsafe return locations', async () => {
    await lease();
    const signingPrivateKey = crypto.getRandomValues(new Uint8Array(32));
    const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
    await vault.bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(71)) });
    const invite = signDeviceInvite({ version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write'], canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://api.gitspace.sh' }, tenantRootPrivateKey);
    const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(signingPrivateKey)), label: 'Browser', boundAt: Date.now(), signingPrivateKey });
    const enrolled = await vault.enrollDevice({ invite, binding });
    if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
    const state = crypto.randomUUID();
    async function approve(returnTo: string) {
      const path = '/api/services/approve';
      const body = new TextEncoder().encode(JSON.stringify({ hostname, state, returnTo }));
      return exports.default.fetch(new Request(new URL(path, env.ACCOUNT_URL), { method: 'POST', body, headers: { origin: new URL(env.ACCOUNT_URL).origin, 'x-gitspace-device': signRpcRequest({ deviceId: binding.deviceId, signingPrivateKey, method: 'POST', path, body }) } }));
    }
    for (const returnTo of ['//outside.test/', '/\\outside.test/', '/__gitspace/auth']) expect((await approve(returnTo)).status).toBe(400);
    const approved = await approve('/private?approved=1');
    expect(approved.status).toBe(200);
    const result = await approved.json<{ status: string; value: { callback: string } }>();
    const callback = new URL(result.value.callback);
    expect(callback.hostname).toBe(hostname);
    const response = await exports.default.fetch(new Request(callback, { redirect: 'manual', headers: { cookie: `${SERVICE_STATE_COOKIE}=${state}` } }));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/private?approved=1');
    const cookie = response.headers.get('set-cookie')!;
    const token = cookie.split(`${SERVICE_COOKIE}=`)[1]!.split(';')[0]!;
    expect(await env.RELAY.getByName(env.RELAY_NAME).serviceValidate(token, hostname)).not.toBeNull();
    await vault.revokeDeviceGrant(binding.deviceId);
    expect(await env.RELAY.getByName(env.RELAY_NAME).serviceValidate(token, hostname)).toBeNull();
  });
  it('denies foreign cloud/device identities and never calls the public service URL', async () => {
    await lease();
    const request = new Request(`https://${hostname}/private`);
    expect((await fetchInternalService(env, { kind: 'device', accountId: 'foreign', deviceId: 'machine-b' }, request)).status).toBe(403);
    expect((await fetchInternalService(env, { kind: 'cloud', accountId: env.ACCOUNT_ID, projectId: 'project-a', workspaceId: 'space-b' }, request)).status).toBe(403);
    expect((await fetchInternalService(env, { kind: 'ingress', accountId: env.ACCOUNT_ID, workspaceId: 'space-b', credential: 'bearer' }, request)).status).toBe(403);
    // A registered but disconnected machine is reached through the internal relay, not Internet fetch.
    const response = await fetchInternalService(env, { kind: 'cloud', accountId: env.ACCOUNT_ID, projectId: 'project-a', workspaceId: 'space-a' }, request);
    expect(response.status).toBe(503);
    expect(await response.text()).toContain('MACHINE_OFFLINE');
    expect((await exports.default.fetch(new Request('https://relay.test/api/services/fetch?url=' + encodeURIComponent(request.url)))).status).toBe(401);
  });
  it('answers a workspace URL whose machine is down with the machine it points at', async () => {
    const offline = `api--space-a--${env.TENANT_ID}-srv.gssh.dev`;
    const registry = env.HOSTED_ROUTES.getByName(offline);
    await registry.lease(env.ACCOUNT_ID, 'project-a', { hostname: offline, workspaceId: 'space-a', serviceName: 'api', source: 'declared', machineId: 'service-machine', ingress: 'http://127.0.0.1:3001', portName: 'http', port: 3001, generation: 1, leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), health: 'healthy', updatedAt: new Date().toISOString() }, 'desktop');
    expect(await registry.release(env.ACCOUNT_ID, 'service-machine', 1)).toBe(true);
    const response = await fetchInternalService(env, { kind: 'cloud', accountId: env.ACCOUNT_ID, projectId: 'project-a', workspaceId: 'space-a' }, new Request(`https://${offline}/`));
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('Service is offline on desktop');
  });
});

describe('a private service in a frame of GitSpace', () => {
  const gitspace = new URL(env.ACCOUNT_URL).origin;
  const neighbour = 'https://bakery-next-door.gitspace.sh', sibling = `https://other--space-a--${env.TENANT_ID}-srv.gssh.dev`;
  /** What a browser says when a page at `from` loads the service in a frame. */
  const load = (from: string) => ({ 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site', referer: `${from}/` });
  const ask = (path: string, headers: Record<string, string>, method = 'GET') => exports.default.fetch(new Request(`https://${hostname}${path}`, { method, headers, redirect: 'manual' }));
  /** A frame's login. The service's machine is offline: a request that is let in answers 503. */
  async function login() {
    await lease();
    const relay = env.RELAY.getByName(env.RELAY_NAME), state = crypto.randomUUID(), deviceId = await enrollBrowser();
    const session = await relay.serviceRedeem(await relay.serviceApprove({ hostname, deviceId, state, returnTo: '/' }), hostname, state);
    if (!session) throw new Error('Session missing');
    return { deviceId, token: session.token, cookie: `${SERVICE_FRAME_COOKIE}=${session.token}` };
  }

  it('logs in there with cookies of its own, by a code that works once', async () => {
    await lease();
    const gate = await ask('/menu?day=1', load(gitspace));
    const approval = new URL(gate.headers.get('location') ?? '');
    expect([gate.status, approval.origin, approval.pathname, approval.searchParams.get('returnTo')]).toEqual([303, gitspace, '/service-access', '/menu?day=1']);
    const state = approval.searchParams.get('state') ?? '';
    expect(gate.headers.getSetCookie()).toEqual([`${SERVICE_FRAME_STATE_COOKIE}=${state}; Path=/; Secure; HttpOnly; SameSite=None; Partitioned; Max-Age=300`]);

    const ticket = await env.RELAY.getByName(env.RELAY_NAME).serviceApprove({ hostname, deviceId: await enrollBrowser(), state, returnTo: '/menu?day=1' });
    const redeem = () => ask(`/__gitspace/auth?ticket=${ticket}`, { ...load(gitspace), cookie: `${SERVICE_FRAME_STATE_COOKIE}=${state}` });
    const redeemed = await redeem();
    expect([redeemed.status, redeemed.headers.get('location'), redeemed.headers.get('referrer-policy')]).toEqual([303, '/menu?day=1', 'strict-origin']);
    const [session = '', cleared] = redeemed.headers.getSetCookie();
    expect(session).toMatch(new RegExp(`^${SERVICE_FRAME_COOKIE}=[^;]+; Path=/; Secure; HttpOnly; SameSite=None; Partitioned; Max-Age=28800$`, 'u'));
    expect(cleared).toBe(`${SERVICE_FRAME_STATE_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=None; Partitioned; Max-Age=0`);

    // Who may embed a service is its app's to say: GitSpace adds no rule about it.
    const page = await ask('/menu?day=1', { ...load(gitspace), cookie: session.split(';', 1)[0] ?? '' });
    expect([page.status, page.headers.get('content-security-policy')]).toEqual([503, null]);
    const again = await redeem();
    expect(again.status).toBe(401);
    expect(again.headers.getSetCookie()).toEqual([]);
    const text = await again.text();
    expect(text).toContain('Reload the service to approve it again.');
    expect(text.match(/<a [^>]*>/gu)).toEqual(['<a href="/" target="_blank" rel="noreferrer">']);
  });

  it('says in a sentence that the browser keeps no login there, and offers a tab', async () => {
    await lease();
    const state = crypto.randomUUID(), relay = env.RELAY.getByName(env.RELAY_NAME);
    const ticket = await relay.serviceApprove({ hostname, deviceId: await enrollBrowser(), state, returnTo: '/' });
    const refused = await ask(`/__gitspace/auth?ticket=${ticket}`, load(gitspace));
    expect(refused.status).toBe(401);
    const text = await refused.text();
    expect(text).toContain('This browser doesn’t keep a private service’s login inside another page.');
    expect(text).toContain('<a href="/" target="_blank" rel="noreferrer">Open in a tab</a>');
    // A tab reads what it read before.
    expect(await (await ask(`/__gitspace/auth?ticket=${ticket}`, {})).json()).toMatchObject({ error: { code: 'SERVICE_TICKET_REJECTED' } });
  });

  it('admits what the service’s own page asks', async () => {
    const { cookie } = await login();
    const own = { cookie, 'sec-fetch-site': 'same-origin' };
    expect((await ask('/data', { ...own, 'sec-fetch-dest': 'empty' })).status).toBe(503);
    expect((await ask('/next', { ...own, 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate' })).status).toBe(503);
    expect((await ask('/order', { ...own, origin: `https://${hostname}` }, 'POST')).status).toBe(503);
    // Browsers send a WebSocket with its origin alone.
    expect((await ask('/live', { cookie, origin: `https://${hostname}`, upgrade: 'websocket' })).status).toBe(503);
  });

  it.each([
    ['another account’s page', neighbour, 'cross-site'],
    ['another service in GitSpace', sibling, 'same-site'],
  ])('gives %s nothing, though the browser sends the cookie', async (_who, from, site) => {
    const { cookie } = await login();
    const foreign = { cookie, 'sec-fetch-site': site, referer: `${from}/` };
    const frame = await ask('/', { ...foreign, 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate' });
    expect([frame.status, frame.headers.getSetCookie()]).toEqual([401, []]);
    // A link in its frame would be the service's own page asking: the only one opens a tab.
    expect((await frame.text()).match(/<a [^>]*>/gu)).toEqual(['<a href="/" target="_blank" rel="noreferrer">']);
    // A login code that ends up in its frame starts no login there, whoever approved it.
    const state = crypto.randomUUID();
    const ticket = await env.RELAY.getByName(env.RELAY_NAME).serviceApprove({ hostname, deviceId: await enrollBrowser(), state, returnTo: '/' });
    const code = await ask(`/__gitspace/auth?ticket=${ticket}`, { ...foreign, cookie: `${SERVICE_FRAME_STATE_COOKIE}=${state}`, 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate' });
    expect([code.status, code.headers.getSetCookie()]).toEqual([401, []]);
    for (const dest of ['image', 'script', 'empty']) {
      const answer = await ask('/', { ...foreign, 'sec-fetch-dest': dest, 'sec-fetch-mode': 'no-cors' });
      expect([dest, answer.status, new URL(answer.headers.get('location') ?? '').pathname]).toEqual([dest, 303, '/service-access']);
    }
    expect((await ask('/order', { ...foreign, origin: from }, 'POST')).status).toBe(403);
    expect((await ask('/live', { cookie, origin: from, upgrade: 'websocket' })).status).toBe(403);
  });

  it('admits nothing where the browser doesn’t say who asks', async () => {
    const { cookie } = await login();
    const { referer: _referer, ...silent } = load(gitspace);
    expect((await ask('/', { ...silent, cookie })).status).toBe(401);
    expect((await ask('/', { cookie })).status).toBe(303);
    expect((await ask('/', { cookie, referer: `${gitspace}/`, 'sec-fetch-dest': 'image', 'sec-fetch-site': 'cross-site' })).status).toBe(303);
  });

  it('ends with a logout, and at the next request of whoever left the project', async () => {
    const { cookie, token } = await login();
    const out = await ask('/__gitspace/logout', { cookie, origin: `https://${hostname}` }, 'POST');
    expect(out.headers.getSetCookie()).toContain(`${SERVICE_FRAME_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=None; Partitioned; Max-Age=0`);
    expect(await env.RELAY.getByName(env.RELAY_NAME).serviceValidate(token, hostname)).toBeNull();

    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    const project = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:project-a`);
    const created = await project.bootstrap({ id: 'project-a', name: 'Oven Ops', repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
    await index.put(await project.setProjectLifecycle(created.revision, 'active'));
    await index.putWorkspaceLocation('space-a', 'project-a');
    const mina = await login();
    await actAs(mina.deviceId, 'mina', 'member');
    await index.putProjectMember({ projectId: 'project-a', principalId: 'mina', roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    expect((await ask('/', { ...load(gitspace), cookie: mina.cookie })).status).toBe(503);
    await index.leaveHandles({ principalId: 'mina', projectId: 'project-a', leftAt: Date.now(), people: [], by: 'maya' });
    expect((await ask('/', { ...load(gitspace), cookie: mina.cookie })).status).toBe(303);
  });

  it('leaves an app’s answer as it is, but for a redirect that would hide who loads the frame', () => {
    const request = new Request(`https://${hostname}/menu`, { headers: load(gitspace) });
    const answer = new Response('menu', { headers: { 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'", 'referrer-policy': 'no-referrer' } });
    expect(serviceFrameAnswer(request, answer)).toBe(answer);
    const to = (location: string) => serviceFrameAnswer(request, new Response(null, { status: 302, headers: { location, 'referrer-policy': 'no-referrer' } })).headers.get('referrer-policy');
    expect([to('/today'), to(`https://${hostname}/today`), to('https://example.com/')]).toEqual(['strict-origin', 'strict-origin', 'no-referrer']);
  });
});
