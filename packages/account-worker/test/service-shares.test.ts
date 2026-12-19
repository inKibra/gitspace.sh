import { ed25519 } from '@noble/curves/ed25519.js';
import { env, exports } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RELAY_PROTOCOL_VERSION,
  createRelayAuthorization,
  decodeTunnelChunk,
  encodeTunnelChunk,
  tunnelRequestMessageSchema,
} from '@gitspace/protocol';
import { credentialProtocolBase64, signCredentialAuthorityGrant } from '@gitspace/protocol/credential-vault';
import { SERVICE_ASSERTION_HEADER, SERVICE_SHARE_COOKIE, verifyServiceAssertion, type ServiceCaller } from '@gitspace/protocol/service-access';
import { SERVICE_STATE_COOKIE } from '../src/service-sessions.js';
import { createServiceShare, revokeServiceShare, serviceSharesView } from '../src/service-shares.js';
import { tenantRootPrivateKey } from './setup.js';

const PROJECT = 'shares-project';
const WORKSPACE = 'ws-shares';
const URL_HOST = `web--${WORKSPACE}--${env.TENANT_ID}-srv.gssh.dev`;
const VAULT_KEY = new Uint8Array(32).fill(53);
const machineKey = Uint8Array.from({ length: 32 }, (_, index) => 140 + index);
const grant = signCredentialAuthorityGrant({
  version: 1,
  userId: env.ACCOUNT_ID,
  machineId: 'lab-shares',
  generation: 1,
  capabilities: ['storage.access', 'space.control'],
  signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(machineKey)),
  exchangePublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(machineKey)),
}, tenantRootPrivateKey);

interface Forwarded {
  method: string;
  path: string;
  headers: Headers;
  caller: ServiceCaller | undefined;
}

function extractCookie(response: Response, name: string): string | null {
  const raw = response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie') ?? ''];
  for (const line of raw) {
    const first = line.split(';', 1)[0] ?? '';
    if (first.startsWith(`${name}=`)) return first.slice(name.length + 1);
  }
  return null;
}

async function connectMachine(): Promise<Forwarded[]> {
  const target = '/ws?role=machine&id=lab-shares';
  const response = await exports.default.fetch(new Request(`https://relay.test${target}`, {
    headers: {
      upgrade: 'websocket',
      authorization: createRelayAuthorization(machineKey, target),
      'x-gitspace-machine-grant': btoa(JSON.stringify(grant)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, ''),
    },
  }));
  const socket = response.webSocket;
  if (!socket) throw new Error('Expected machine socket');
  socket.accept();
  const { publicKey } = await env.ACCOUNT_STATE.getByName(env.ACCOUNT_ID).browserTrust();
  const forwarded: Forwarded[] = [];
  socket.addEventListener('message', event => {
    const message = tunnelRequestMessageSchema.parse(JSON.parse(String(event.data)));
    if (message.type === 'tunnel.request.start') {
      const headers = new Headers(message.headers);
      const caller = verifyServiceAssertion({
        header: headers.get(SERVICE_ASSERTION_HEADER),
        publicKey,
        accountId: env.ACCOUNT_ID,
        machineId: 'lab-shares',
        hostname: URL_HOST,
        method: message.method,
        target: message.path,
      })?.caller;
      forwarded.push({ method: message.method, path: message.path, headers, caller });
    } else if (message.type === 'tunnel.request.chunk') {
      decodeTunnelChunk(message.data);
    } else if (message.type === 'tunnel.request.end') {
      socket.send(JSON.stringify({ version: RELAY_PROTOCOL_VERSION, type: 'tunnel.response.start', requestId: message.requestId, status: 200, headers: [] }));
      socket.send(JSON.stringify({ version: RELAY_PROTOCOL_VERSION, type: 'tunnel.response.chunk', requestId: message.requestId, data: encodeTunnelChunk(new TextEncoder().encode('ok-from-service')) }));
      socket.send(JSON.stringify({ version: RELAY_PROTOCOL_VERSION, type: 'tunnel.response.end', requestId: message.requestId }));
    }
  });
  return forwarded;
}

async function seedProjectAndRoute(): Promise<void> {
  await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${PROJECT}`).bootstrap({
    id: PROJECT,
    name: 'Shares Project',
    repositoryReference: 'https://github.com/acme/banking-core',
    baseBranch: 'main',
    createdBy: 'principal-1',
  });
  await env.HOSTED_ROUTES.getByName(URL_HOST).lease(
    env.ACCOUNT_ID,
    PROJECT,
    {
      hostname: URL_HOST,
      workspaceId: WORKSPACE,
      serviceName: 'web',
      source: 'declared',
      machineId: 'lab-shares',
      ingress: 'http://127.0.0.1:3000',
      portName: 'http',
      port: 3000,
      generation: 1,
      leaseExpiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString(),
      health: 'healthy',
      updatedAt: new Date().toISOString(),
    },
    'lab-shares',
  );
}

beforeEach(async () => {
  const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
  await vault.bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(VAULT_KEY) });
  await vault.registerDevice(grant);
});

afterEach(async () => {
  await runInDurableObject(env.RELAY.getByName(env.RELAY_NAME), async (_instance, state) => {
    for (const socket of state.getWebSockets()) socket.close(1000, 'test complete');
    await state.storage.deleteAlarm();
  });
});

describe('3-mode hosted service sharing', () => {
  it('Mode 1 (public open lease): admits unauthenticated GET and cross-origin POST webhooks until revoked', async () => {
    const forwarded = await connectMachine();
    await seedProjectAndRoute();

    // Without a share, bare GET redirects to /service-access.
    const before = await exports.default.fetch(new Request(`https://${URL_HOST}/hello`, { redirect: 'manual' }));
    expect(before.status).toBe(303);
    expect(before.headers.get('location')).toContain('/service-access');

    // Enforce hard 4h public cap.
    await expect(createServiceShare(env, {
      projectId: PROJECT, spaceId: WORKSPACE, hostname: URL_HOST, mode: 'public', ttlSeconds: 5 * 3600, createdBy: 'principal-1',
    })).rejects.toThrow(/4 hours/i);

    const created = await createServiceShare(env, {
      projectId: PROJECT, spaceId: WORKSPACE, hostname: URL_HOST, mode: 'public', ttlSeconds: 3600, createdBy: 'principal-1',
    });
    expect(created.share.mode).toBe('public');
    expect(created.share.shareUrl).toBe(`https://${URL_HOST}`);

    // Unauthenticated GET + cross-origin POST (webhook) both succeed with noindex and clean metadata headers.
    const getRes = await exports.default.fetch(new Request(`https://${URL_HOST}/hello`, {
      headers: { 'x-gitspace-share-mode': 'spoofed' },
    }));
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe('ok-from-service');
    expect(getRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(forwarded[0]?.headers.get('x-gitspace-share-mode')).toBe('public');
    expect(forwarded[0]?.caller).toMatchObject({ kind: 'ingress', workspaceId: WORKSPACE, credential: 'managed' });

    const webhookRes = await exports.default.fetch(new Request(`https://${URL_HOST}/webhooks/twilio`, {
      method: 'POST',
      headers: { origin: 'https://api.twilio.com', 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'call' }),
    }));
    expect(webhookRes.status).toBe(200);
    expect(forwarded[1]?.method).toBe('POST');

    // Revoking immediately closes public access.
    await revokeServiceShare(env, PROJECT, WORKSPACE, URL_HOST, created.share.id);
    const after = await exports.default.fetch(new Request(`https://${URL_HOST}/hello`, { redirect: 'manual' }));
    expect(after.status).toBe(303);
    expect(after.headers.get('location')).toContain('/service-access');
  });

  it('Mode 2 (private share link): keeps bare URL private, redeems token onto HttpOnly cookie, strips cookie to app, and revokes live', async () => {
    const forwarded = await connectMachine();
    await seedProjectAndRoute();

    const created = await createServiceShare(env, {
      projectId: PROJECT, spaceId: WORKSPACE, hostname: URL_HOST, mode: 'link', ttlSeconds: 7200, label: 'PM demo', createdBy: 'principal-1',
    });
    expect(created.share.shareUrl).toMatch(new RegExp(`^https://${URL_HOST}/__gitspace/share/[A-Za-z0-9_-]{43}$`));
    // Subsequent list calls never re-expose the one-time token URL.
    const listed = await serviceSharesView(env, PROJECT, WORKSPACE, URL_HOST);
    expect(listed.shares[0]?.shareUrl).toBeNull();

    // Bare URL stays private.
    const bare = await exports.default.fetch(new Request(`https://${URL_HOST}/app`, { redirect: 'manual' }));
    expect(bare.status).toBe(303);
    expect(bare.headers.get('location')).toContain('/service-access');

    // Redeeming the share link sets __Host-gitspace-service-share cookie and redirects to /.
    const redeem = await exports.default.fetch(new Request(`${created.share.shareUrl}?returnTo=%2Fapp`, { redirect: 'manual' }));
    expect(redeem.status).toBe(303);
    expect(redeem.headers.get('location')).toBe('/app');
    const shareCookie = extractCookie(redeem, SERVICE_SHARE_COOKIE);
    expect(shareCookie).toBeTruthy();

    // Subsequent request with the share cookie succeeds, and strips the platform share cookie before reaching the app.
    const okRes = await exports.default.fetch(new Request(`https://${URL_HOST}/app`, {
      headers: { cookie: `${SERVICE_SHARE_COOKIE}=${shareCookie}; app_session=keep-me` },
    }));
    expect(okRes.status).toBe(200);
    expect(forwarded[0]?.headers.get('x-gitspace-share-mode')).toBe('link');
    expect(forwarded[0]?.headers.get('cookie')).toBe('app_session=keep-me');

    // Revoking immediately rejects the existing cookie.
    await revokeServiceShare(env, PROJECT, WORKSPACE, URL_HOST, created.share.id);
    const afterRevoke = await exports.default.fetch(new Request(`https://${URL_HOST}/app`, {
      headers: { cookie: `${SERVICE_SHARE_COOKIE}=${shareCookie}` },
      redirect: 'manual',
    }));
    expect(afterRevoke.status).toBe(303);
    expect(afterRevoke.headers.get('location')).toContain('/service-access');
  });

  it('Mode 3 (GitHub repo access): redirects to /service-share, redeems one-time ticket once, forwards login header, and revokes live', async () => {
    const forwarded = await connectMachine();
    await seedProjectAndRoute();

    const created = await createServiceShare(env, {
      projectId: PROJECT, spaceId: WORKSPACE, hostname: URL_HOST, mode: 'github', ttlSeconds: null, createdBy: 'principal-1',
    });
    expect(created.share.repositories).toEqual(['acme/banking-core']);

    // Unauthenticated visit redirects to /service-share (not /service-access) and sets state cookie.
    const gate = await exports.default.fetch(new Request(`https://${URL_HOST}/dashboard`, { redirect: 'manual' }));
    expect(gate.status).toBe(303);
    const location = new URL(gate.headers.get('location')!);
    expect(location.pathname).toBe('/service-share');
    expect(location.searchParams.get('hostname')).toBe(URL_HOST);
    expect(location.searchParams.get('returnTo')).toBe('/dashboard');
    const state = location.searchParams.get('state')!;
    expect(extractCookie(gate, SERVICE_STATE_COOKIE)).toBe(state);

    // Issue a one-time ticket (as completeServiceGitHubSignIn does after verifying /repos/acme/banking-core).
    const ticket = await env.HOSTED_ROUTES.getByName(URL_HOST).issueGitHubShareTicket({
      tenant: env.ACCOUNT_ID,
      shareId: created.share.id,
      workspaceId: WORKSPACE,
      githubLogin: 'octocat',
      state,
      returnTo: '/dashboard',
    });

    // Redeem ticket on the service hostname.
    const callback = await exports.default.fetch(new Request(`https://${URL_HOST}/__gitspace/github-share?ticket=${encodeURIComponent(ticket)}`, {
      headers: { cookie: `${SERVICE_STATE_COOKIE}=${state}` },
      redirect: 'manual',
    }));
    expect(callback.status).toBe(303);
    expect(callback.headers.get('location')).toBe('/dashboard');
    const ghCookie = extractCookie(callback, SERVICE_SHARE_COOKIE);
    expect(ghCookie).toBeTruthy();

    // Ticket cannot be replayed.
    const replay = await exports.default.fetch(new Request(`https://${URL_HOST}/__gitspace/github-share?ticket=${encodeURIComponent(ticket)}`, {
      headers: { cookie: `${SERVICE_STATE_COOKIE}=${state}` },
      redirect: 'manual',
    }));
    expect(replay.status).toBe(401);

    // Cookie grants access and forwards verified GitHub login.
    const authed = await exports.default.fetch(new Request(`https://${URL_HOST}/dashboard`, {
      headers: { cookie: `${SERVICE_SHARE_COOKIE}=${ghCookie}` },
    }));
    expect(authed.status).toBe(200);
    expect(forwarded[0]?.headers.get('x-gitspace-share-mode')).toBe('github');
    expect(forwarded[0]?.headers.get('x-gitspace-share-github-login')).toBe('octocat');

    // Revoking immediately rejects the cookie.
    await revokeServiceShare(env, PROJECT, WORKSPACE, URL_HOST, created.share.id);
    const afterRevoke = await exports.default.fetch(new Request(`https://${URL_HOST}/dashboard`, {
      headers: { cookie: `${SERVICE_SHARE_COOKIE}=${ghCookie}` },
      redirect: 'manual',
    }));
    expect(afterRevoke.status).toBe(303);
    expect(afterRevoke.headers.get('location')).toContain('/service-access');
  });
});
