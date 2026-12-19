import { z } from 'zod';
import { hostedServiceUrlKind } from '@gitspace/protocol';
import { githubRepositoryOf } from '@gitspace/protocol/github';
import { projectRepositories } from '@gitspace/protocol/project-authority';
import {
  SERVICE_SHARE_COOKIE,
  SERVICE_SHARE_DEFAULT_LINK_TTL_S,
  SERVICE_SHARE_DEFAULT_PUBLIC_TTL_S,
  SERVICE_SHARE_MAX_GITHUB_TTL_S,
  SERVICE_SHARE_MAX_LINK_TTL_S,
  SERVICE_SHARE_MAX_PUBLIC_TTL_S,
  type CreateServiceShareResult,
  type ServiceShareMode,
  type ServiceShareView,
  type ServiceSharesView,
} from '@gitspace/protocol/service-access';
import { accountObject } from './account-objects.js';
import { base64url, GitHubApiError, githubRequest } from './github-api.js';
import type { HostedRouteResolution, StoredServiceShare } from './hosted-route-registry.js';
import { fetchInternalService, isHostedServiceHostname } from './service-access.js';
import { safeServiceReturn, serviceCookie, SERVICE_STATE_COOKIE } from './service-sessions.js';
import { sha256Hex } from './service-tokens.js';

const READER_COOKIE = '__Host-gitspace-guide-reader';
const SERVICE_SIGN_IN_COOKIE = '__Host-gitspace-service-github-sign-in';
const SIGN_IN_SECONDS = 600;
const LINK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const NO_STORE: Record<string, string> = {
  'cache-control': 'private, no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow, noarchive',
  'x-content-type-options': 'nosniff',
};

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator > 0 && part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return null;
}

function normalizeHostname(env: Env, raw: string): string {
  const trimmed = raw.trim().toLowerCase().replace(/^https?:\/\//u, '').replace(/\/.*$/u, '');
  if (!trimmed || !isHostedServiceHostname(env, trimmed) || hostedServiceUrlKind(trimmed) !== 'workspace') {
    throw new Error('Only workspace service URLs can be shared');
  }
  return trimmed;
}

export async function projectGitHubRepositories(env: Env, projectId: string): Promise<string[]> {
  const project = await accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`).getProject();
  if (!project) return [];
  const names = projectRepositories(project)
    .map(repo => (repo.url ? githubRepositoryOf(repo.url) : null))
    .filter((name): name is string => Boolean(name));
  return names.filter((name, index) => names.findIndex(other => other.toLowerCase() === name.toLowerCase()) === index);
}

function toView(hostname: string, record: StoredServiceShare, oneTimeToken: string | null = null): ServiceShareView {
  const shareUrl = record.mode === 'link'
    ? (oneTimeToken ? `https://${hostname}/__gitspace/share/${oneTimeToken}` : null)
    : `https://${hostname}`;
  return {
    id: record.id,
    hostname,
    mode: record.mode,
    createdAt: record.createdAt,
    createdBy: record.createdBy,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt,
    repositories: record.repositories,
    label: record.label,
    shareUrl,
  };
}

function resolveExpiry(mode: ServiceShareMode, ttlSeconds: number | null | undefined, nowMs: number): string | null {
  if (mode === 'public') {
    const ttl = ttlSeconds ?? SERVICE_SHARE_DEFAULT_PUBLIC_TTL_S;
    if (!Number.isFinite(ttl) || ttl < 60 || ttl > SERVICE_SHARE_MAX_PUBLIC_TTL_S) {
      throw new Error(`Public open leases must be between 1 minute and ${SERVICE_SHARE_MAX_PUBLIC_TTL_S / 3600} hours`);
    }
    return new Date(nowMs + Math.floor(ttl) * 1000).toISOString();
  }
  if (mode === 'link') {
    const ttl = ttlSeconds ?? SERVICE_SHARE_DEFAULT_LINK_TTL_S;
    if (!Number.isFinite(ttl) || ttl < 60 || ttl > SERVICE_SHARE_MAX_LINK_TTL_S) {
      throw new Error(`Share links must be between 1 minute and ${SERVICE_SHARE_MAX_LINK_TTL_S / 86400} days`);
    }
    return new Date(nowMs + Math.floor(ttl) * 1000).toISOString();
  }
  // mode === 'github': optional TTL (null = until revoked, or up to 7 days)
  if (ttlSeconds === null || ttlSeconds === undefined) return null;
  if (!Number.isFinite(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > SERVICE_SHARE_MAX_GITHUB_TTL_S) {
    throw new Error(`GitHub shares must be between 1 minute and ${SERVICE_SHARE_MAX_GITHUB_TTL_S / 86400} days, or until revoked`);
  }
  return new Date(nowMs + Math.floor(ttlSeconds) * 1000).toISOString();
}

export async function serviceSharesView(env: Env, projectId: string, spaceId: string, rawHostname: string): Promise<ServiceSharesView> {
  const hostname = normalizeHostname(env, rawHostname);
  const [repositories, stored] = await Promise.all([
    projectGitHubRepositories(env, projectId),
    env.HOSTED_ROUTES.getByName(hostname).listShares(env.ACCOUNT_ID, spaceId),
  ]);
  return {
    hostname,
    url: `https://${hostname}`,
    repositories,
    shares: stored.map(entry => toView(hostname, entry)),
  };
}

export async function createServiceShare(env: Env, input: {
  projectId: string;
  spaceId: string;
  hostname: string;
  mode: ServiceShareMode;
  ttlSeconds?: number | null;
  label?: string | null;
  createdBy: string;
}): Promise<CreateServiceShareResult> {
  const hostname = normalizeHostname(env, input.hostname);
  const nowMs = Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = resolveExpiry(input.mode, input.ttlSeconds, nowMs);
  const repositories = input.mode === 'github' ? await projectGitHubRepositories(env, input.projectId) : [];
  if (input.mode === 'github' && repositories.length === 0) {
    throw new Error('GitHub repo sharing requires at least one GitHub repository attached to this project');
  }
  const oneTimeToken = input.mode === 'link' ? base64url(crypto.getRandomValues(new Uint8Array(32))) : null;
  const tokenHash = oneTimeToken ? await sha256Hex(oneTimeToken) : null;
  const label = input.label?.trim() ? input.label.trim().slice(0, 120) : null;
  const record = await env.HOSTED_ROUTES.getByName(hostname).createShare({
    id: crypto.randomUUID(),
    tenant: env.ACCOUNT_ID,
    workspaceId: input.spaceId,
    mode: input.mode,
    tokenHash,
    repositories,
    label,
    createdBy: input.createdBy,
    createdAt,
    expiresAt,
  });
  const view = await serviceSharesView(env, input.projectId, input.spaceId, hostname);
  return { share: toView(hostname, record, oneTimeToken), view };
}

export async function revokeServiceShare(env: Env, projectId: string, spaceId: string, rawHostname: string, shareId: string): Promise<ServiceSharesView> {
  const hostname = normalizeHostname(env, rawHostname);
  await env.HOSTED_ROUTES.getByName(hostname).revokeShare(env.ACCOUNT_ID, spaceId, shareId);
  return serviceSharesView(env, projectId, spaceId, hostname);
}

/** Checks whether the signed-in GitHub reader cookie can read every repository in `repositories`. */
async function checkGitHubReaderAccess(
  request: Request,
  env: Env,
  repositories: readonly string[],
): Promise<{ status: 'allowed'; login: string } | { status: 'sign-in' } | { status: 'no-access'; login: string; repository: string }> {
  const sealed = readCookie(request, READER_COOKIE);
  const reader = sealed ? await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).openGitHubReader(sealed) : null;
  if (!reader) return { status: 'sign-in' };
  for (const repository of repositories) {
    try {
      await githubRequest(`/repos/${repository}`, { token: reader.token, schema: z.object({ id: z.number() }) });
    } catch (error) {
      if (!(error instanceof GitHubApiError)) throw error;
      if (error.status === 401) return { status: 'sign-in' };
      if (error.status === 403 || error.status === 404) return { status: 'no-access', login: reader.login, repository };
      throw error;
    }
  }
  return { status: 'allowed', login: reader.login };
}

/** Public reader endpoints on the account origin (`/v1/service-share/info` and `/v1/service-share/sign-in`). */
export async function serveServiceShareApi(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { ...NO_STORE, allow: 'GET' } });
  const rawHostname = url.searchParams.get('hostname') ?? '';
  let hostname: string;
  try { hostname = normalizeHostname(env, rawHostname); } catch {
    return Response.json({ error: 'Unknown service address' }, { status: 404, headers: NO_STORE });
  }
  const active = await env.HOSTED_ROUTES.getByName(hostname).activeGitHubShare(env.ACCOUNT_ID);
  if (!active || active.repositories.length === 0) {
    return Response.json({ error: 'GitHub sharing is not enabled for this service' }, { status: 404, headers: NO_STORE });
  }
  if (url.pathname === '/v1/service-share/info') {
    const access = await checkGitHubReaderAccess(request, env, active.repositories);
    return Response.json({
      hostname,
      repositories: active.repositories,
      expiresAt: active.expiresAt,
      access: access.status,
      login: access.status === 'sign-in' ? null : access.login,
      deniedRepository: access.status === 'no-access' ? access.repository : null,
    }, { headers: NO_STORE });
  }
  if (url.pathname === '/v1/service-share/sign-in') {
    const state = url.searchParams.get('state') ?? '';
    const returnTo = url.searchParams.get('returnTo') ?? '/';
    if (!z.string().uuid().safeParse(state).success || !safeServiceReturn(returnTo)) {
      return new Response('Invalid service sign-in parameters. Open the service URL again.', { status: 400, headers: NO_STORE });
    }
    const force = url.searchParams.get('force') === '1';
    if (!force) {
      const access = await checkGitHubReaderAccess(request, env, active.repositories);
      if (access.status === 'allowed') {
        const ticket = await env.HOSTED_ROUTES.getByName(hostname).issueGitHubShareTicket({
          tenant: env.ACCOUNT_ID, shareId: active.id, workspaceId: active.workspaceId, githubLogin: access.login, state, returnTo,
        });
        const callback = new URL('/__gitspace/github-share', `https://${hostname}`);
        callback.searchParams.set('ticket', ticket);
        return new Response(null, { status: 303, headers: { ...NO_STORE, location: callback.href } });
      }
    }
    const oauthState = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const payload = base64url(new TextEncoder().encode(JSON.stringify({ oauthState, hostname, state, returnTo })));
    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.searchParams.set('client_id', await accountObject(env.GITHUB_APP, env.ACCOUNT_ID).readerClientId());
    authorize.searchParams.set('redirect_uri', new URL('/github/callback', env.ACCOUNT_URL).href);
    authorize.searchParams.set('state', oauthState);
    const headers = new Headers({ ...NO_STORE, location: authorize.href });
    headers.append('set-cookie', `${SERVICE_SIGN_IN_COOKIE}=${payload}; Max-Age=${SIGN_IN_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Lax`);
    return new Response(null, { status: 303, headers });
  }
  return new Response('Not found', { status: 404, headers: NO_STORE });
}

/** Completes GitHub OAuth on `/github/callback` when a service-share sign-in cookie is present; returns null otherwise. */
export async function completeServiceGitHubSignIn(request: Request, env: Env, url: URL): Promise<Response | null> {
  const savedRaw = readCookie(request, SERVICE_SIGN_IN_COOKIE);
  if (!savedRaw) return null;
  let saved: { oauthState: string; hostname: string; state: string; returnTo: string };
  try {
    const decoded = atob(savedRaw.replaceAll('-', '+').replaceAll('_', '/'));
    saved = z.object({
      oauthState: z.string().min(1),
      hostname: z.string().min(1),
      state: z.string().uuid(),
      returnTo: z.string().min(1),
    }).parse(JSON.parse(decoded));
  } catch {
    return new Response('This sign-in expired. Open the service link again.', { status: 400, headers: NO_STORE });
  }
  const oauthState = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  if (!oauthState || !code || oauthState !== saved.oauthState || !safeServiceReturn(saved.returnTo)) {
    return new Response('This sign-in expired. Open the service link again.', { status: 400, headers: NO_STORE });
  }
  let hostname: string;
  try { hostname = normalizeHostname(env, saved.hostname); } catch {
    return new Response('Unknown service address.', { status: 404, headers: NO_STORE });
  }
  let reader: { sealed: string; expiresAt: number };
  try {
    reader = await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).sealGitHubReader(
      await accountObject(env.GITHUB_APP, env.ACCOUNT_ID).readerClientId(), code, new URL('/github/callback', env.ACCOUNT_URL).href,
    );
  } catch (error) {
    return new Response(error instanceof Error ? error.message : String(error), { status: 400, headers: NO_STORE });
  }
  const readerCookieHeader = `${READER_COOKIE}=${reader.sealed}; Max-Age=${Math.max(1, Math.floor((reader.expiresAt - Date.now()) / 1000))}; Path=/; HttpOnly; Secure; SameSite=Lax`;
  const clearSignInCookie = `${SERVICE_SIGN_IN_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;
  const active = await env.HOSTED_ROUTES.getByName(hostname).activeGitHubShare(env.ACCOUNT_ID);
  const serviceSharePage = new URL('/service-share', env.ACCOUNT_URL);
  serviceSharePage.searchParams.set('hostname', hostname);
  serviceSharePage.searchParams.set('state', saved.state);
  serviceSharePage.searchParams.set('returnTo', saved.returnTo);
  if (!active || active.repositories.length === 0) {
    const headers = new Headers({ ...NO_STORE, location: serviceSharePage.href });
    headers.append('set-cookie', clearSignInCookie);
    headers.append('set-cookie', readerCookieHeader);
    return new Response(null, { status: 303, headers });
  }
  // Verify live repository read access with the freshly sealed GitHub token.
  const opened = await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).openGitHubReader(reader.sealed);
  let allowed = Boolean(opened);
  if (opened) {
    for (const repository of active.repositories) {
      try {
        await githubRequest(`/repos/${repository}`, { token: opened.token, schema: z.object({ id: z.number() }) });
      } catch (error) {
        if (error instanceof GitHubApiError && (error.status === 401 || error.status === 403 || error.status === 404)) {
          allowed = false;
          break;
        }
        throw error;
      }
    }
  }
  if (!allowed || !opened) {
    const headers = new Headers({ ...NO_STORE, location: serviceSharePage.href });
    headers.append('set-cookie', clearSignInCookie);
    headers.append('set-cookie', readerCookieHeader);
    return new Response(null, { status: 303, headers });
  }
  const ticket = await env.HOSTED_ROUTES.getByName(hostname).issueGitHubShareTicket({
    tenant: env.ACCOUNT_ID, shareId: active.id, workspaceId: active.workspaceId, githubLogin: opened.login, state: saved.state, returnTo: saved.returnTo,
  });
  const callback = new URL('/__gitspace/github-share', `https://${hostname}`);
  callback.searchParams.set('ticket', ticket);
  const headers = new Headers({ ...NO_STORE, location: callback.href });
  headers.append('set-cookie', clearSignInCookie);
  headers.append('set-cookie', readerCookieHeader);
  return new Response(null, { status: 303, headers });
}

/** Forwards a shared/leased request to the hosted service with clean share metadata and noindex. */
export async function forwardSharedServiceRequest(
  env: Env,
  request: Request,
  resolved: HostedRouteResolution,
  share: { workspaceId: string; mode: ServiceShareMode; shareId: string; githubLogin?: string },
): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.delete('x-gitspace-share-mode');
  headers.delete('x-gitspace-share-github-login');
  headers.set('x-gitspace-share-mode', share.mode);
  if (share.githubLogin) headers.set('x-gitspace-share-github-login', share.githubLogin);
  const forwarded = new Request(request, { headers });
  const response = await fetchInternalService(
    env,
    // Reuses the existing workspace-scoped 'ingress' assertion shape so deployed machines verify without binary upgrades.
    { kind: 'ingress', accountId: env.ACCOUNT_ID, workspaceId: share.workspaceId, credential: 'managed' },
    forwarded,
    undefined,
    resolved,
  );
  if (response.status === 101) return response;
  const outHeaders = new Headers(response.headers);
  if (!outHeaders.has('x-robots-tag')) outHeaders.set('x-robots-tag', 'noindex, nofollow');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: outHeaders });
}

/** Handles `/__gitspace/share/<token>` and `/__gitspace/github-share?ticket=...` on a hosted service hostname. */
export async function handleServiceShareRedeem(env: Env, request: Request, url: URL): Promise<Response | null> {
  if (url.pathname.startsWith('/__gitspace/share/')) {
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: NO_STORE });
    const token = url.pathname.slice('/__gitspace/share/'.length);
    if (!LINK_TOKEN_PATTERN.test(token)) {
      return new Response('This share link is invalid or has expired.', { status: 403, headers: NO_STORE });
    }
    const tokenHash = await sha256Hex(token);
    const redeemed = await env.HOSTED_ROUTES.getByName(url.hostname).redeemLinkShare(env.ACCOUNT_ID, tokenHash);
    if (!redeemed) {
      return new Response('This share link expired or was revoked.', { status: 403, headers: NO_STORE });
    }
    const rawReturn = url.searchParams.get('returnTo') ?? '/';
    const returnTo = safeServiceReturn(rawReturn) ? rawReturn : '/';
    const headers = new Headers({ ...NO_STORE, location: returnTo });
    headers.append('set-cookie', `${SERVICE_SHARE_COOKIE}=${redeemed.cookie}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${redeemed.maxAgeSeconds}`);
    return new Response(null, { status: 303, headers });
  }
  if (url.pathname === '/__gitspace/github-share') {
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: NO_STORE });
    const ticket = url.searchParams.get('ticket') ?? '';
    const state = serviceCookie(request, SERVICE_STATE_COOKIE);
    const redeemed = await env.HOSTED_ROUTES.getByName(url.hostname).redeemGitHubShareTicket(env.ACCOUNT_ID, ticket, state);
    if (!redeemed) {
      return new Response('This GitHub sign-in expired or was already used. Open the service URL again.', { status: 401, headers: NO_STORE });
    }
    const headers = new Headers({ ...NO_STORE, location: redeemed.returnTo });
    headers.append('set-cookie', `${SERVICE_SHARE_COOKIE}=${redeemed.cookie}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${redeemed.maxAgeSeconds}`);
    headers.append('set-cookie', `${SERVICE_STATE_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`);
    return new Response(null, { status: 303, headers });
  }
  return null;
}
