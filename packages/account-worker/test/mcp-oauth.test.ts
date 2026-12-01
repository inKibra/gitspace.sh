import { env, SELF } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest } from '@gitspace/protocol';
import { parse, stringify } from 'devalue';
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { network } from './network.js';
import { tenantRootPrivateKey } from './setup.js';

const MCP = 'https://orchard.test/mcp';
const METADATA = 'https://orchard.test/.well-known/access-protected-resource/mcp';
const ISSUER = 'https://team.access.test';

async function signedRpc() {
  const userId = env.ACCOUNT_ID;
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(71)) });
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

/** An MCP server behind an authorization server the way Cloudflare Access fronts one: the challenge names a
 * non-standard metadata path, clients register themselves, and codes need the PKCE verifier. Bearer tokens the
 * server accepted are recorded per MCP request. */
function protectedServer() {
  const seen = { bearer: [] as string[], verifiers: [] as string[], challenge: '' };
  network.use(
    http.post(MCP, async ({ request }) => {
      const authorization = request.headers.get('authorization') ?? '';
      if (authorization !== 'Bearer token-1') {
        return new HttpResponse(null, { status: 401, headers: { 'www-authenticate': `Bearer realm="OAuth", error="invalid_token", resource_metadata="${METADATA}"` } });
      }
      seen.bearer.push(authorization);
      const message = z.object({ id: z.union([z.number(), z.string()]).optional(), method: z.string() }).parse(await request.json());
      if (message.id === undefined) return new HttpResponse(null, { status: 202 });
      // A 2025-era server: the 2026-07-28 `server/discover` probe is a method it does not know.
      if (message.method === 'server/discover') return HttpResponse.json({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
      const result = message.method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'orchard', version: '1.0.0' } }
        : { tools: [{ name: 'list_jobs', inputSchema: { type: 'object' } }] };
      return HttpResponse.json({ jsonrpc: '2.0', id: message.id, result });
    }),
    http.get(METADATA, () => HttpResponse.json({ resource: MCP, authorization_servers: [ISSUER] })),
    http.get(`${ISSUER}/.well-known/oauth-authorization-server`, () => HttpResponse.json({
      issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, registration_endpoint: `${ISSUER}/register`,
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
    })),
    http.post(`${ISSUER}/register`, async ({ request }) => HttpResponse.json({ ...z.record(z.string(), z.unknown()).parse(await request.json()), client_id: 'client-1' }, { status: 201 })),
    http.post(`${ISSUER}/token`, async ({ request }) => {
      const form = new URLSearchParams(await request.text());
      seen.verifiers.push(form.get('code_verifier') ?? '');
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(form.get('code_verifier') ?? '')));
      const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
      if (form.get('code') !== 'code-1' || challenge !== seen.challenge) return HttpResponse.json({ error: 'invalid_grant' }, { status: 400 });
      return HttpResponse.json({ access_token: 'token-1', token_type: 'Bearer', refresh_token: 'refresh-1', expires_in: 3600 });
    }),
  );
  return seen;
}

const connectionView = z.object({ status: z.literal('ok'), value: z.object({ status: z.string(), statusMessage: z.string().nullable(), serverVersion: z.string().nullable(), revision: z.number() }) });

describe('MCP sign-in for custom plugins', () => {
  it('signs in once through the browser and connects with the issued token', async () => {
    const rpc = await signedRpc();
    const seen = protectedServer();
    const created = connectionView.parse(await rpc('mcp.connections.create', { scope: 'team', connection: { id: 'orchard', label: 'Orchard', enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: MCP, headers: [] }, timeoutMs: 5_000 } }));
    expect(created.value).toMatchObject({ status: 'sign-in-required', statusMessage: 'Sign in to connect' });

    const started = z.object({ status: z.literal('ok'), value: z.object({ authorizationUrl: z.string() }) }).parse(await rpc('mcp.connections.signIn', { scope: 'team', connectionId: 'orchard' }));
    const authorization = new URL(started.value.authorizationUrl);
    expect(authorization.origin + authorization.pathname).toBe(`${ISSUER}/authorize`);
    expect(authorization.searchParams.get('client_id')).toBe('client-1');
    expect(authorization.searchParams.get('redirect_uri')).toBe(new URL('/v1/mcp/oauth/callback', env.ACCOUNT_URL).href);
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
    seen.challenge = authorization.searchParams.get('code_challenge') ?? '';
    const state = authorization.searchParams.get('state') ?? '';

    const callback = new URL('/v1/mcp/oauth/callback', env.ACCOUNT_URL);
    callback.searchParams.set('code', 'code-1');
    callback.searchParams.set('state', state);
    const landed = await SELF.fetch(callback);
    expect(landed.status).toBe(200);
    expect(await landed.text()).toContain('Plugin signed in');
    expect(seen.bearer.length).toBeGreaterThan(0);
    // The status names the server and the era the connection fell back to: this server knows no `server/discover`.
    expect(connectionView.parse(await rpc('mcp.connections.status', { scope: 'team', connectionId: 'orchard' })).value).toMatchObject({ status: 'ready', statusMessage: null, serverVersion: 'orchard 1.0.0 · MCP 2025-06-18 (legacy era)' });

    // The state was spent: a replayed callback cannot exchange another code.
    const replayed = await SELF.fetch(callback);
    expect(replayed.status).toBe(400);
    expect(await replayed.text()).toContain('expired or was already used');
    expect(seen.verifiers).toHaveLength(1);
  });

  it('never sends a grant to a changed server address', async () => {
    const rpc = await signedRpc();
    const seen = protectedServer();
    const draft = { id: 'moving', label: 'Moving', enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: MCP, headers: [] }, timeoutMs: 5_000 };
    connectionView.parse(await rpc('mcp.connections.create', { scope: 'team', connection: draft }));
    const started = z.object({ status: z.literal('ok'), value: z.object({ authorizationUrl: z.string() }) }).parse(await rpc('mcp.connections.signIn', { scope: 'team', connectionId: 'moving' }));
    const authorization = new URL(started.value.authorizationUrl);
    seen.challenge = authorization.searchParams.get('code_challenge') ?? '';
    const callback = new URL('/v1/mcp/oauth/callback', env.ACCOUNT_URL);
    callback.searchParams.set('code', 'code-1');
    callback.searchParams.set('state', authorization.searchParams.get('state') ?? '');
    expect((await SELF.fetch(callback)).status).toBe(200);
    const ready = connectionView.parse(await rpc('mcp.connections.status', { scope: 'team', connectionId: 'moving' }));
    expect(ready.value.status).toBe('ready');

    const elsewhere = 'https://elsewhere.test/mcp';
    const received: string[] = [];
    network.use(http.post(elsewhere, ({ request }) => {
      received.push(request.headers.get('authorization') ?? '');
      return new HttpResponse(null, { status: 401, headers: { 'www-authenticate': 'Bearer realm="OAuth"' } });
    }));
    const moved = connectionView.parse(await rpc('mcp.connections.update', { scope: 'team', connectionId: 'moving', expectedRevision: ready.value.revision, connection: { ...draft, transport: { ...draft.transport, url: elsewhere } } }));
    expect(moved.value.status).toBe('sign-in-required');
    expect(received).toEqual(['']);
  });
});

/** An MCP server whose authorization server at `auth.<host>` offers registration, a client metadata document when
 * `metadataDocument`, and accepts only the clients in `clients` (id → secret, '' for a public client). The token
 * endpoint fetches a URL client id's metadata document the way an authorization server does. */
function clientServer(host: string, options: { metadataDocument: boolean; clients: Record<string, string> }) {
  const mcp = `https://${host}/mcp`;
  const issuer = `https://auth.${host}`;
  const token = `token-${host}`;
  const seen = { registrations: 0, bearer: [] as string[], tokenAuthorization: [] as string[], tokenClientIds: [] as string[], documents: [] as unknown[] };
  network.use(
    http.post(mcp, async ({ request }) => {
      const authorization = request.headers.get('authorization') ?? '';
      seen.bearer.push(authorization);
      if (authorization !== `Bearer ${token}`) {
        return new HttpResponse(null, { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="https://${host}/.well-known/oauth-protected-resource/mcp"` } });
      }
      const message = z.object({ id: z.union([z.number(), z.string()]).optional(), method: z.string() }).parse(await request.json());
      if (message.id === undefined) return new HttpResponse(null, { status: 202 });
      if (message.method === 'server/discover') return HttpResponse.json({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
      const result = message.method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: host, version: '1.0.0' } }
        : { tools: [{ name: 'list_channels', inputSchema: { type: 'object' } }] };
      return HttpResponse.json({ jsonrpc: '2.0', id: message.id, result });
    }),
    http.get(`https://${host}/.well-known/oauth-protected-resource/mcp`, () => HttpResponse.json({ resource: mcp, authorization_servers: [issuer] })),
    http.get(`${issuer}/.well-known/oauth-authorization-server`, () => HttpResponse.json({
      issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, registration_endpoint: `${issuer}/register`,
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'], client_id_metadata_document_supported: options.metadataDocument,
    })),
    http.post(`${issuer}/register`, async ({ request }) => {
      seen.registrations += 1;
      return HttpResponse.json({ ...z.record(z.string(), z.unknown()).parse(await request.json()), client_id: 'registered' }, { status: 201 });
    }),
    http.post(`${issuer}/token`, async ({ request }) => {
      const form = new URLSearchParams(await request.text());
      const authorization = request.headers.get('authorization') ?? '';
      seen.tokenAuthorization.push(authorization);
      const [basicId, basicSecret] = authorization.startsWith('Basic ') ? atob(authorization.slice(6)).split(':') : [null, null];
      const clientId = basicId ?? form.get('client_id') ?? '';
      seen.tokenClientIds.push(clientId);
      if (clientId.startsWith('https://')) {
        const document = z.looseObject({ client_id: z.string(), redirect_uris: z.array(z.string()) }).parse(await (await SELF.fetch(clientId)).json());
        seen.documents.push(document);
        if (document.client_id !== clientId || !document.redirect_uris.includes(form.get('redirect_uri') ?? '')) return HttpResponse.json({ error: 'invalid_client' }, { status: 401 });
      } else if (options.clients[clientId] === undefined || options.clients[clientId] !== (basicSecret ?? form.get('client_secret') ?? '')) {
        return HttpResponse.json({ error: 'invalid_client' }, { status: 401 });
      }
      if (form.get('code') !== 'code-1') return HttpResponse.json({ error: 'invalid_grant' }, { status: 400 });
      return HttpResponse.json({ access_token: token, token_type: 'Bearer', expires_in: 3600 });
    }),
  );
  return { mcp, issuer, seen };
}

const signInStarted = z.object({ status: z.literal('ok'), value: z.object({ authorizationUrl: z.string() }) });

async function finishSignIn(authorizationUrl: string): Promise<Response> {
  const callback = new URL('/v1/mcp/oauth/callback', env.ACCOUNT_URL);
  callback.searchParams.set('code', 'code-1');
  callback.searchParams.set('state', new URL(authorizationUrl).searchParams.get('state') ?? '');
  return SELF.fetch(callback);
}

describe('MCP sign-in with a chosen client', () => {
  it('signs in with a pre-registered client, sending its secret by client_secret_basic and never registering', async () => {
    const rpc = await signedRpc();
    const server = clientServer('riverbend.test', { metadataDocument: true, clients: { 'riverbend-client': 'riverbend-secret' } });
    const created = await rpc('mcp.connections.create', {
      scope: 'team',
      connection: { id: 'riverbend', label: 'Riverbend', enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: server.mcp, headers: [], signIn: { method: 'preregistered', clientId: 'riverbend-client', hasSecret: true } }, timeoutMs: 5_000 },
      clientSecret: 'riverbend-secret',
    });
    expect(created).toMatchObject({ status: 'ok', value: { status: 'sign-in-required', transport: { signIn: { method: 'preregistered', clientId: 'riverbend-client', hasSecret: true } } } });
    expect(JSON.stringify(created)).not.toContain('riverbend-secret');

    const started = signInStarted.parse(await rpc('mcp.connections.signIn', { scope: 'team', connectionId: 'riverbend' }));
    expect(new URL(started.value.authorizationUrl).searchParams.get('client_id')).toBe('riverbend-client');
    expect((await finishSignIn(started.value.authorizationUrl)).status).toBe(200);

    expect(server.seen.registrations).toBe(0);
    expect(server.seen.tokenAuthorization).toEqual([`Basic ${btoa('riverbend-client:riverbend-secret')}`]);
    expect(connectionView.parse(await rpc('mcp.connections.status', { scope: 'team', connectionId: 'riverbend' })).value.status).toBe('ready');
    expect(JSON.stringify(await rpc('mcp.connections.list'))).not.toContain('riverbend-secret');
  });

  it('signs in with the account client metadata document, which the authorization server fetches', async () => {
    const rpc = await signedRpc();
    const server = clientServer('meadowlark.test', { metadataDocument: true, clients: {} });
    connectionView.parse(await rpc('mcp.connections.create', { scope: 'team', connection: { id: 'meadowlark', label: 'Meadowlark', enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: server.mcp, headers: [], signIn: { method: 'metadata-document' } }, timeoutMs: 5_000 } }));
    const started = signInStarted.parse(await rpc('mcp.connections.signIn', { scope: 'team', connectionId: 'meadowlark' }));
    const documentUrl = new URL('/oauth/mcp-client.json', env.ACCOUNT_URL).href;
    expect(new URL(started.value.authorizationUrl).searchParams.get('client_id')).toBe(documentUrl);
    expect((await finishSignIn(started.value.authorizationUrl)).status).toBe(200);

    expect(server.seen.registrations).toBe(0);
    expect(server.seen.tokenClientIds).toEqual([documentUrl]);
    expect(server.seen.documents).toEqual([expect.objectContaining({ client_id: documentUrl, redirect_uris: [new URL('/v1/mcp/oauth/callback', env.ACCOUNT_URL).href], token_endpoint_auth_method: 'none' })]);
    expect(connectionView.parse(await rpc('mcp.connections.status', { scope: 'team', connectionId: 'meadowlark' })).value.status).toBe('ready');
  });

  it('refuses a metadata-document sign-in to a server that does not accept one, without registering', async () => {
    const rpc = await signedRpc();
    const server = clientServer('northwind.test', { metadataDocument: false, clients: {} });
    connectionView.parse(await rpc('mcp.connections.create', { scope: 'team', connection: { id: 'northwind', label: 'Northwind', enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: server.mcp, headers: [], signIn: { method: 'metadata-document' } }, timeoutMs: 5_000 } }));
    expect(JSON.stringify(await rpc('mcp.connections.signIn', { scope: 'team', connectionId: 'northwind' }))).toContain('does not accept a client metadata document');
    expect(server.seen.registrations).toBe(0);
  });

  it('never reuses a pre-registered client or its grant for a changed server address', async () => {
    const rpc = await signedRpc();
    const first = clientServer('ledger.test', { metadataDocument: false, clients: { 'ledger-client': 'first-secret' } });
    const second = clientServer('acme.test', { metadataDocument: false, clients: { 'ledger-client': 'second-secret' } });
    const draft = { id: 'ledger', label: 'Ledger', enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: first.mcp, headers: [], signIn: { method: 'preregistered', clientId: 'ledger-client', hasSecret: true } }, timeoutMs: 5_000 };
    connectionView.parse(await rpc('mcp.connections.create', { scope: 'team', connection: draft, clientSecret: 'first-secret' }));
    expect((await finishSignIn(signInStarted.parse(await rpc('mcp.connections.signIn', { scope: 'team', connectionId: 'ledger' })).value.authorizationUrl)).status).toBe(200);
    const ready = connectionView.parse(await rpc('mcp.connections.status', { scope: 'team', connectionId: 'ledger' }));
    expect(ready.value.status).toBe('ready');

    const moved = { ...draft, transport: { ...draft.transport, url: second.mcp } };
    const refused = await rpc('mcp.connections.update', { scope: 'team', connectionId: 'ledger', expectedRevision: ready.value.revision, connection: moved });
    expect(refused).toMatchObject({ status: 'error' });
    expect(JSON.stringify(refused)).toContain('Enter the client secret');

    const updated = connectionView.parse(await rpc('mcp.connections.update', { scope: 'team', connectionId: 'ledger', expectedRevision: ready.value.revision, connection: moved, clientSecret: 'second-secret' }));
    expect(updated.value.status).toBe('sign-in-required');
    expect((await finishSignIn(signInStarted.parse(await rpc('mcp.connections.signIn', { scope: 'team', connectionId: 'ledger' })).value.authorizationUrl)).status).toBe(200);
    expect(second.seen.tokenAuthorization).toEqual([`Basic ${btoa('ledger-client:second-secret')}`]);
    expect(second.seen.bearer).not.toContain('Bearer token-ledger.test');
    expect(second.seen.registrations).toBe(0);
  });
});
