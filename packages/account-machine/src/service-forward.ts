import { createHmac, randomBytes } from 'node:crypto';
import { createRelayAuthorization, sendSigned } from '@gitspace/protocol';
import { SERVICE_FORWARD_ORIGIN_HEADER } from '@gitspace/protocol/service-access';
import { z } from 'zod';
import { cloudControlOptions, type SignedCloudRequestOptions } from './cloud-space-authority.js';

export type ServiceForward = { url: string; headers: Record<string, string>; close(): Promise<void> };
const FORWARD_TOKEN_HEADER = 'x-gitspace-forward-token';

function upstreamHeaders(input: Headers): Headers {
  const headers = new Headers(input);
  for (const name of (headers.get('connection') ?? '').split(',')) if (name.trim()) headers.delete(name.trim());
  for (const name of ['host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', FORWARD_TOKEN_HEADER, SERVICE_FORWARD_ORIGIN_HEADER]) headers.delete(name);
  return headers;
}

export async function openServiceForward(options: { hostname: string; fetch(request: Request): Promise<Response>; websocket?(url: URL, headers: Headers): WebSocket }): Promise<ServiceForward> {
  if (!/^[a-z0-9.-]+$/u.test(options.hostname)) throw new Error('Invalid service hostname');
  const upstreams = new Set<WebSocket>();
  const token = crypto.randomUUID() + crypto.randomUUID();
  const server = Bun.serve<{ upstream: WebSocket }>({ hostname: '127.0.0.1', port: 0, async fetch(request, server) {
    const url = new URL(request.url);
    const expectedHost = `127.0.0.1:${server.port}`;
    if (request.headers.get('host') !== expectedHost || request.headers.get(FORWARD_TOKEN_HEADER) !== token) return new Response('Forward authorization required', { status: 403 });
    const origin = request.headers.get('origin');
    if (origin !== null && origin !== `http://${expectedHost}`) return new Response('Forward Origin rejected', { status: 403 });
    const browserOrigin = request.headers.get(SERVICE_FORWARD_ORIGIN_HEADER);
    if (browserOrigin !== null) {
      const parsed = URL.parse(browserOrigin);
      if (origin === null || !parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== browserOrigin) return new Response('Forward browser Origin rejected', { status: 403 });
    }
    const headers = upstreamHeaders(request.headers);
    if (origin !== null) headers.set('origin', browserOrigin ?? `https://${options.hostname}`);
    url.protocol = 'https:'; url.hostname = options.hostname; url.port = '';
    if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      if (!options.websocket) return new Response('WebSocket forwarding unavailable', { status: 400 });
      const upstream = options.websocket(url, headers);
      upstreams.add(upstream);
      upstream.binaryType = 'arraybuffer';
      try {
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => { upstream.close(); reject(new Error('Service WebSocket timed out')); }, 15_000);
          upstream.addEventListener('open', () => { clearTimeout(timeout); resolve(); }, { once: true });
          upstream.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('Service WebSocket rejected')); }, { once: true });
        });
        if (server.upgrade(request, { data: { upstream } })) return;
      } catch { upstream.close(); upstreams.delete(upstream); return new Response('Service WebSocket rejected', { status: 502 }); }
      upstream.close(); upstreams.delete(upstream);
      return new Response('Upgrade failed', { status: 400 });
    }
    return options.fetch(new Request(url, { method: request.method, headers, body: request.body, signal: request.signal }));
  }, websocket: {
    open(socket) {
      socket.data.upstream.addEventListener('message', event => socket.send(event.data));
      socket.data.upstream.addEventListener('close', () => socket.close());
    },
    message(socket, data) { socket.data.upstream.send(typeof data === 'string' ? data : Uint8Array.from(data)); },
    close(socket) { socket.data.upstream.close(); upstreams.delete(socket.data.upstream); },
  } });
  return { url: `http://127.0.0.1:${server.port}`, headers: { [FORWARD_TOKEN_HEADER]: token }, async close() { for (const upstream of upstreams) upstream.close(); await server.stop(true); } };
}
export interface OidcTokenBroker {
  readonly url: string;
  /** The bearer a workspace's commands send, which mints for that workspace alone. */
  requestToken(workspaceId: string): string;
  close(): Promise<void>;
}

interface CachedOidcGrant {
  readonly token: string;
  readonly jti: string;
  readonly issuer: string;
  readonly audience: string;
  readonly subject: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly apiUrl: string;
  readonly oidcDiscoveryUrl: string;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Machine-local loopback OIDC token broker (`http://127.0.0.1:<port>/oidc/token/<workspaceId>`).
 * Workspace apps & services call this with `Authorization: Bearer $GITSPACE_OIDC_REQUEST_TOKEN`
 * to obtain auto-refreshed short-lived (15m) ES256 OIDC JWTs without handling machine signing keys.
 */
export async function openOidcTokenBroker(options: {
  mint(workspaceId: string, body: { subject?: string; audience?: string; ttlSeconds?: number; scopes?: string[] }): Promise<CachedOidcGrant>;
  now?: () => number;
}): Promise<OidcTokenBroker> {
  const key = randomBytes(32);
  const requestToken = (workspaceId: string) => `gsoidc_${createHmac('sha256', key).update(workspaceId).digest('hex')}`;
  const now = options.now ?? (() => Date.now());
  const cache = new Map<string, CachedOidcGrant>();
  const REFRESH_MARGIN_MS = 90_000;

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const auth = request.headers.get('authorization') ?? '';
      const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
      const unauthorized = () => Response.json({ error: 'OIDC_BROKER_UNAUTHORIZED', message: 'Valid GITSPACE_OIDC_REQUEST_TOKEN bearer header of this workspace required' }, { status: 401, headers: { 'cache-control': 'no-store' } });
      if (!bearer) return unauthorized();
      if (request.method !== 'POST' && request.method !== 'GET') {
        return Response.json({ error: 'METHOD_NOT_ALLOWED' }, { status: 405, headers: { 'cache-control': 'no-store' } });
      }
      const url = new URL(request.url);
      const match = /^\/oidc\/token(?:\/([^/]+))?$/u.exec(url.pathname);
      if (!match) return Response.json({ error: 'NOT_FOUND' }, { status: 404, headers: { 'cache-control': 'no-store' } });

      let parsedBody: { workspaceId?: string; subject?: string; audience?: string; ttlSeconds?: number; scopes?: string[]; forceRefresh?: boolean } = {};
      if (request.method === 'POST') {
        const text = await request.text();
        if (text.trim().length > 0) {
          try { parsedBody = JSON.parse(text) as typeof parsedBody; } catch {
            return Response.json({ error: 'INVALID_JSON' }, { status: 400, headers: { 'cache-control': 'no-store' } });
          }
        }
      }
      const workspaceId = (match[1] ? decodeURIComponent(match[1]) : parsedBody.workspaceId ?? url.searchParams.get('workspaceId') ?? '').trim();
      if (!workspaceId) {
        return Response.json({ error: 'MISSING_WORKSPACE_ID', message: 'workspaceId path parameter or body field required' }, { status: 400, headers: { 'cache-control': 'no-store' } });
      }
      if (!constantTimeEqual(bearer, requestToken(workspaceId))) return unauthorized();
      const subject = parsedBody.subject ?? url.searchParams.get('subject') ?? undefined;
      const audience = parsedBody.audience ?? url.searchParams.get('audience') ?? undefined;
      const ttlSeconds = parsedBody.ttlSeconds;
      const scopes = parsedBody.scopes;
      const forceRefresh = parsedBody.forceRefresh === true || url.searchParams.get('forceRefresh') === '1';
      const cacheKey = JSON.stringify([workspaceId, subject ?? '', audience ?? '', scopes ?? []]);

      const cached = !forceRefresh ? cache.get(cacheKey) : undefined;
      if (cached && cached.expiresAt - now() > REFRESH_MARGIN_MS) {
        return Response.json(cached, { status: 200, headers: { 'cache-control': 'no-store', 'x-gitspace-oidc-cache': 'hit' } });
      }
      try {
        const minted = await options.mint(workspaceId, {
          ...(subject ? { subject } : {}),
          ...(audience ? { audience } : {}),
          ...(ttlSeconds ? { ttlSeconds } : {}),
          ...(scopes ? { scopes } : {}),
        });
        cache.set(cacheKey, minted);
        return Response.json(minted, { status: 200, headers: { 'cache-control': 'no-store', 'x-gitspace-oidc-cache': 'miss' } });
      } catch (error) {
        return Response.json({ error: 'OIDC_MINT_FAILED', message: error instanceof Error ? error.message : String(error) }, { status: 502, headers: { 'cache-control': 'no-store' } });
      }
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requestToken,
    async close() {
      cache.clear();
      await server.stop(true);
    },
  };
}


export function createServiceAccessClient(input: Omit<SignedCloudRequestOptions, 'fetcher'>) {
  const options = cloudControlOptions(input);
  async function authenticated(path: string, request?: Request): Promise<Response> {
    const url = new URL(path, options.baseUrl);
    const method = request?.method ?? 'GET';
    const headers = new Headers(request?.headers);
    headers.delete('x-gitspace-service-authorization');
    const applicationAuthorization = headers.get('authorization');
    if (applicationAuthorization) headers.set('x-gitspace-service-authorization', applicationAuthorization);
    headers.set('x-gitspace-machine', options.machineId);
    const send = (timestamp: number) => {
      headers.set('authorization', createRelayAuthorization(options.signingPrivateKey, `${method}\n${url.pathname}${url.search}`, timestamp));
      // `decompress: false`: the local client gets the bytes it negotiated, labelled with their Content-Encoding.
      return fetch(new Request(url, { method, headers, body: request?.body, redirect: 'manual', signal: request?.signal }), { decompress: false });
    };
    // A streamed body is consumed by the first attempt and cannot be re-signed.
    return request?.body ? send(options.clock.now()) : sendSigned(options.clock, send);
  }
  return {
    async trust() {
      const response = await authenticated('/api/services/trust');
      if (!response.ok) throw new Error(`Service trust rejected (${response.status})`);
      const trust = z.object({ accountId: z.string(), publicKey: z.string() }).parse(await response.json());
      if (trust.accountId !== options.userId) throw new Error('Service trust account mismatch');
      return trust;
    },
    async forward(hostname: string) {
      return openServiceForward({ hostname, fetch: request => authenticated(`/api/services/fetch?url=${encodeURIComponent(request.url)}`, request), websocket(service, headers) {
        const url = new URL(`/api/services/fetch?url=${encodeURIComponent(service.href)}`, options.baseUrl);
        const target = `GET\n${url.pathname}${url.search}`;
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        headers.delete('x-gitspace-service-authorization');
        const applicationAuthorization = headers.get('authorization');
        if (applicationAuthorization) headers.set('x-gitspace-service-authorization', applicationAuthorization);
        headers.set('x-gitspace-machine', options.machineId);
        headers.set('authorization', createRelayAuthorization(options.signingPrivateKey, target, options.clock.now()));
        // DOM declarations omit Bun's documented header-bearing constructor overload.
        const socket: unknown = Reflect.construct(WebSocket, [url, { headers: Object.fromEntries(headers) } satisfies Bun.WebSocketOptions]);
        if (!(socket instanceof WebSocket)) throw new Error('Bun WebSocket construction failed');
        return socket;
      } });
    },
    async oidcBroker(): Promise<OidcTokenBroker> {
      return openOidcTokenBroker({
        async mint(workspaceId, body) {
          const path = `/api/spaces/${encodeURIComponent(workspaceId)}/oidc/token`;
          const response = await authenticated(path, new Request(new URL(path, options.baseUrl), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }));
          if (!response.ok) {
            const detail = await response.text().catch(() => '');
            throw new Error(`OIDC mint rejected (${response.status}): ${detail.slice(0, 200)}`);
          }
          const envelope = await response.json() as { status: 'ok'; value: CachedOidcGrant };
          return envelope.value;
        },
      });
    },
  };
}
