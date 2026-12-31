import { z } from 'zod';
import { hostedServiceUrlKind } from '@gitspace/protocol';
import { githubRepositoryOf } from '@gitspace/protocol/github';
import { projectRepositories } from '@gitspace/protocol/project-authority';
import { ServiceIngressPathSchema } from '@gitspace/protocol-environment';
import {
  SERVICE_SHARE_COOKIE,
  SERVICE_SHARE_DEFAULT_LINK_TTL_S,
  SERVICE_SHARE_DEFAULT_PUBLIC_TTL_S,
  SERVICE_SHARE_MAX_GITHUB_TTL_S,
  SERVICE_SHARE_MAX_LINK_TTL_S,
  SERVICE_SHARE_MAX_PUBLIC_TTL_S,
  SERVICE_STATE_COOKIE,
  type CreateServiceShareResult,
  type ServiceShareMode,
  type ServiceShareView,
  type ServiceSharesView,
} from '@gitspace/protocol/service-access';
import { accountObject } from './account-objects.js';
import { base64url, GitHubApiError, githubRequest } from './github-api.js';
import type { ActiveGitHubShare, HostedRouteResolution, StoredServiceShare } from './hosted-route-registry.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';
import { projectRefusal } from './runtime-access.js';
import { fetchInternalService, isHostedServiceHostname } from './service-access.js';
import { safeServiceReturn, serviceCookie } from './service-sessions.js';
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

type RepositoriesVisibility = 'private' | 'public' | 'unknown';

/** `private` when a visitor needs access to at least one private repository; `unknown` when GitHub names none private
 * and one could not be read. */
export async function repositoriesVisibility(env: Env, repositories: readonly string[]): Promise<RepositoriesVisibility> {
  const github = accountObject(env.GITHUB_APP, env.ACCOUNT_ID);
  const each = await Promise.all(repositories.map(repository => github.repositoryIsPublic(repository).then((open): RepositoriesVisibility => open ? 'public' : 'private', (): RepositoriesVisibility => 'unknown')));
  return each.includes('private') ? 'private' : each.includes('unknown') ? 'unknown' : 'public';
}

/**
 * Whether a share takes the project permission `services.share`: it lets in people outside the team who show nothing (a
 * public URL, a private link), or anyone with a GitHub account (GitHub access when no repository is known to be
 * private). The one place that decides it: creating a share, what the view says, and the web app all follow it.
 */
export function sharesOutsideTeam(mode: ServiceShareMode, repositories: RepositoriesVisibility): boolean {
  return mode !== 'github' || repositories !== 'private';
}

/** Why `viewer` may not share a service outside the team, naming the permission and who gives it; null when they may. */
async function outsideRefusal(env: Env, viewer: ProjectViewer, projectId: string): Promise<string | null> {
  const why = projectRefusal(await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).projectAccess(viewer, projectId), 'services.share');
  return why === null ? null : `${why}. An Owner or Admin gives a role “Share a running service outside the team” in Settings › People & roles.`;
}

/** What GitHub access would open here, in front of the refusal: nobody would guess it from the permission alone. */
const GITHUB_OPENS: Readonly<Record<Exclude<RepositoriesVisibility, 'private'>, string>> = {
  public: 'Every repository of this project is public, so anyone with a GitHub account would get in. ',
  unknown: 'GitSpace could not read from GitHub that a repository of this project is private, so anyone with a GitHub account might get in. ',
};

/** Why a viewer who may not share outside the team (`refused`, or null when they may) may not make such a share. */
function shareRefusal(mode: ServiceShareMode, repositories: RepositoriesVisibility, refused: string | null): string | null {
  if (refused === null || !sharesOutsideTeam(mode, repositories)) return null;
  return mode === 'github' && repositories !== 'private' ? `${GITHUB_OPENS[repositories]}${refused}` : refused;
}

/** Why GitHub access can't be given to a service, or null: visitors sign in through the team's GitHub App. */
async function gitHubAccessRefusal(env: Env): Promise<string | null> {
  return await accountObject(env.GITHUB_APP, env.ACCOUNT_ID).readerClientId() === null
    ? 'Visitors sign in through the team’s GitHub App, and this team has none. An Owner sets it up in Settings › GitHub.' : null;
}
/** What a visitor of a GitHub share reads when signing in can't work. */
export const NO_GITHUB_SIGN_IN = 'Signing in with GitHub does not work here now: the team that shared this has no GitHub App. Ask whoever sent it for another link.';
export const GITHUB_UNREACHABLE = 'GitHub did not answer, so GitSpace could not check that you may open this. Try again in a minute.';
/** What a visitor reads whom GitHub lets read a repository of the share, when that is `another` one than the project's now,
 * or GitSpace does not know which one the project's is (`unchecked`). */
export const NOT_BY_REPOSITORY = {
  another: 'This link lets nobody in now: on GitHub, a repository it goes by is a different one from when it was shared. Ask whoever sent it.',
  unchecked: 'This link lets nobody in now: GitSpace can’t check which repository on GitHub it goes by. Ask whoever sent it.',
} as const;
/** Why nothing can be shared by `repository`, whose number GitSpace can't read. */
export function repositoryUnreadText(repository: string): string {
  return `GitSpace can’t check which repository ${repository} is on GitHub, so nobody could be let in by it. The team’s GitHub App has to cover it: an Owner installs it there in Settings › GitHub.`;
}

function toView(hostname: string, record: StoredServiceShare, maker: { name: string; revocable: boolean }, oneTimeToken: string | null = null): ServiceShareView {
  const shareUrl = record.mode === 'link'
    ? (oneTimeToken ? `https://${hostname}/__gitspace/share/${oneTimeToken}` : null)
    : `https://${hostname}${record.path?.replace(/\*$/u, '') ?? ''}`;
  return {
    id: record.id,
    hostname,
    mode: record.mode,
    createdAt: record.createdAt,
    createdBy: record.createdBy,
    createdByName: maker.name,
    revocable: maker.revocable,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt,
    repositories: record.repositories,
    label: record.label,
    path: record.path,
    shareUrl,
  };
}

/** The path of a `route` share as typed, or why it can't be one. */
function openPath(typed: string | null | undefined): string {
  const parsed = ServiceIngressPathSchema.safeParse(typed?.trim() ?? '');
  if (!parsed.success) throw new Error('A webhook address needs a path like /webhooks/stripe, or one ending in /* for every path below it');
  if (parsed.data === '/' || parsed.data === '/*') throw new Error('Name one path, like /webhooks/stripe. To open the whole service, use an open lease.');
  return parsed.data;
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
  if (mode === 'route') {
    if (ttlSeconds !== null && ttlSeconds !== undefined) throw new Error('A webhook address has no duration: it stays open until it is revoked, or the workspace is archived');
    return null;
  }
  // mode === 'github': optional TTL (null = until revoked, or up to 7 days)
  if (ttlSeconds === null || ttlSeconds === undefined) return null;
  if (!Number.isFinite(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > SERVICE_SHARE_MAX_GITHUB_TTL_S) {
    throw new Error(`GitHub shares must be between 1 minute and ${SERVICE_SHARE_MAX_GITHUB_TTL_S / 86400} days, or until revoked`);
  }
  return new Date(nowMs + Math.floor(ttlSeconds) * 1000).toISOString();
}

export async function serviceSharesView(env: Env, viewer: ProjectViewer, projectId: string, spaceId: string, rawHostname: string): Promise<ServiceSharesView> {
  const hostname = normalizeHostname(env, rawHostname);
  const [repositories, stored, refused, noSignIn, changed] = await Promise.all([
    projectGitHubRepositories(env, projectId),
    acrossRelease(() => env.HOSTED_ROUTES.getByName(hostname).listShares(env.ACCOUNT_ID, spaceId)),
    outsideRefusal(env, viewer, projectId),
    gitHubAccessRefusal(env),
    acrossRelease(() => accountObject(env.GITHUB_APP, env.ACCOUNT_ID).changedRepositories()),
  ]);
  const visibility = refused === null || repositories.length === 0 ? 'private' : await repositoriesVisibility(env, repositories);
  const another = changed.find(entry => entry.projectId === projectId);
  // Someone who left the team keeps their record, so their shares still say who made them.
  const people = stored.length > 0 ? await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).teamPeople() : [];
  const names = new Map(people.map(person => [person.principalId, person.displayName ?? person.email ?? person.principalId]));
  return {
    hostname,
    url: `https://${hostname}`,
    repositories,
    shares: stored.map(entry => toView(hostname, entry, { name: names.get(entry.createdBy) ?? entry.createdBy, revocable: refused === null || entry.createdBy === viewer.principalId })),
    refusals: { public: shareRefusal('public', visibility, refused), link: shareRefusal('link', visibility, refused), route: shareRefusal('route', visibility, refused), github: noSignIn ?? (another ? `On GitHub, ${another.repository} is a different repository now from the one this project was connected to. An Owner or Admin says which is right in Settings › People & roles.` : shareRefusal('github', visibility, refused)) },
  };
}

export async function createServiceShare(env: Env, viewer: ProjectViewer, input: {
  projectId: string;
  spaceId: string;
  hostname: string;
  mode: ServiceShareMode;
  ttlSeconds?: number | null;
  label?: string | null;
  /** The one path a `route` share opens. */
  path?: string | null;
}): Promise<CreateServiceShareResult> {
  const hostname = normalizeHostname(env, input.hostname);
  const nowMs = Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = resolveExpiry(input.mode, input.ttlSeconds, nowMs);
  const path = input.mode === 'route' ? openPath(input.path) : null;
  const repositories = input.mode === 'github' ? await projectGitHubRepositories(env, input.projectId) : [];
  if (input.mode === 'github' && repositories.length === 0) {
    throw new Error('GitHub repo sharing requires at least one GitHub repository attached to this project');
  }
  const noSignIn = input.mode === 'github' ? await gitHubAccessRefusal(env) : null;
  if (noSignIn !== null) throw new Error(noSignIn);
  // Refused when a repository's name is another one's now, or GitSpace can't tell.
  if (input.mode === 'github') {
    const unread = await acrossRelease(() => accountObject(env.GITHUB_APP, env.ACCOUNT_ID).checkRepositories(input.projectId, repositories));
    if (unread !== null) throw new Error(repositoryUnreadText(unread));
  }
  const registry = env.HOSTED_ROUTES.getByName(hostname);
  const refused = await outsideRefusal(env, viewer, input.projectId);
  if (refused !== null) {
    const refusal = shareRefusal(input.mode, input.mode === 'github' ? await repositoriesVisibility(env, repositories) : 'private', refused);
    if (refusal !== null) throw new Error(refusal);
    // A new GitHub share replaces the one there is, which ends it.
    const other = (await acrossRelease(() => registry.listShares(env.ACCOUNT_ID, input.spaceId))).find(share => share.mode === 'github' && share.createdBy !== viewer.principalId);
    if (other) throw new Error('Someone else already set up GitHub access for this service. They end it first, or someone who may share it outside the team does.');
  }
  const oneTimeToken = input.mode === 'link' ? base64url(crypto.getRandomValues(new Uint8Array(32))) : null;
  const tokenHash = oneTimeToken ? await sha256Hex(oneTimeToken) : null;
  const label = input.label?.trim() ? input.label.trim().slice(0, 120) : null;
  // Recorded first, so no share is there without its maker's leaving ending it.
  await acrossRelease(() => accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).recordSharer({ hostname, workspaceId: input.spaceId, projectId: input.projectId, principalId: viewer.principalId }));
  const record = await acrossRelease(() => registry.createShare({
    id: crypto.randomUUID(),
    tenant: env.ACCOUNT_ID,
    workspaceId: input.spaceId,
    mode: input.mode,
    tokenHash,
    repositories,
    label,
    createdBy: viewer.principalId,
    createdAt,
    expiresAt,
    path,
    outside: refused === null,
  }));
  // A role changed while the share was made: it ends as one made before the change does.
  if (refused === null && (input.mode !== 'github' || await repositoriesVisibility(env, repositories) !== 'private')) {
    const lost = await outsideRefusal(env, viewer, input.projectId);
    if (lost !== null) {
      await acrossRelease(() => registry.revokeShare(env.ACCOUNT_ID, input.spaceId, record.id));
      throw new Error(lost);
    }
  }
  const view = await serviceSharesView(env, viewer, input.projectId, input.spaceId, hostname);
  const made = view.shares.find(share => share.id === record.id);
  return { share: toView(hostname, record, { name: made?.createdByName ?? viewer.principalId, revocable: true }, oneTimeToken), view };
}

/** Whoever made a share ends it, and so does anyone who may share a service outside the team. */
export async function revokeServiceShare(env: Env, viewer: ProjectViewer, projectId: string, spaceId: string, rawHostname: string, shareId: string): Promise<ServiceSharesView> {
  const hostname = normalizeHostname(env, rawHostname);
  const registry = env.HOSTED_ROUTES.getByName(hostname);
  const refused = await outsideRefusal(env, viewer, projectId);
  if (refused !== null) {
    const share = (await acrossRelease(() => registry.listShares(env.ACCOUNT_ID, spaceId))).find(entry => entry.id === shareId);
    if (share && share.createdBy !== viewer.principalId) throw new Error(`Someone else made this share. ${refused}`);
  }
  await acrossRelease(() => registry.revokeShare(env.ACCOUNT_ID, spaceId, shareId));
  return serviceSharesView(env, viewer, projectId, spaceId, hostname);
}

/**
 * Why a GitHub share lets in nobody new, or null. One made without `services.share` holds only while a repository is
 * private: when every one is public it ends, and when GitHub can't be asked it waits. Asked at each sign-in, which
 * every visitor passes at least every 8 hours; those already in were let in while it was private.
 */
async function closedToReaders(env: Env, hostname: string, share: ActiveGitHubShare): Promise<string | null> {
  if (share.outside) return null;
  const visibility = await repositoriesVisibility(env, share.repositories);
  if (visibility === 'private') return null;
  if (visibility === 'unknown') return 'GitSpace could not read from GitHub whether this project’s repositories are still private. Try again in a minute.';
  await acrossRelease(() => env.HOSTED_ROUTES.getByName(hostname).revokeShare(env.ACCOUNT_ID, share.workspaceId, share.id));
  return 'This share has ended: the project’s repositories are public now. Ask whoever sent it for a new one.';
}

type ReaderAccess = { status: 'allowed'; login: string } | { status: 'sign-in' } | { status: 'no-access'; login: string } | { status: 'another' } | { status: 'unchecked' } | { status: 'unknown' };
/** Whether the GitHub reader of the sealed cookie `sealed` can read every repository of a share of `workspaceId`; `another`
 * when one of their names is another repository's now, `unchecked` when GitSpace does not know which the project's is, and
 * `unknown` when GitHub could not say. */
async function checkGitHubReaderAccess(env: Env, sealed: string | null, { workspaceId, repositories }: Pick<ActiveGitHubShare, 'workspaceId' | 'repositories'>): Promise<ReaderAccess> {
  const reader = sealed ? await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).openGitHubReader(sealed) : null;
  if (!reader) return { status: 'sign-in' };
  for (const repository of repositories) {
    try {
      const { id } = await githubRequest(`/repos/${repository}`, { token: reader.token, schema: z.object({ id: z.number().int().positive() }) });
      const whose = await acrossRelease(() => accountObject(env.GITHUB_APP, env.ACCOUNT_ID).sharedRepository({ workspaceId }, repository, id));
      if (whose !== 'own') return { status: whose === 'another' ? 'another' : 'unchecked' };
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 401) return { status: 'sign-in' };
      if (error instanceof GitHubApiError && (error.status === 403 || error.status === 404)) return { status: 'no-access', login: reader.login };
      console.warn(JSON.stringify({ event: 'github_reader_check_failed', message: error instanceof Error ? error.message : String(error) }));
      return { status: 'unknown' };
    }
  }
  return { status: 'allowed', login: reader.login };
}

/** The page that says why a visitor of a service's GitHub share is not let in, or signs them in (`ServiceSharePage`). */
function sharePage(env: Env, visit: { hostname: string; state: string; returnTo: string }): string {
  const page = new URL('/service-share', env.ACCOUNT_URL);
  for (const [name, value] of Object.entries(visit)) page.searchParams.set(name, value);
  return page.href;
}

/** Public reader endpoints on the account origin (`/v1/service-share/info` and `/v1/service-share/sign-in`). */
export async function serveServiceShareApi(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { ...NO_STORE, allow: 'GET' } });
  const rawHostname = url.searchParams.get('hostname') ?? '';
  let hostname: string;
  try { hostname = normalizeHostname(env, rawHostname); } catch {
    return Response.json({ error: 'Unknown service address' }, { status: 404, headers: NO_STORE });
  }
  const active = await acrossRelease(() => env.HOSTED_ROUTES.getByName(hostname).activeGitHubShare(env.ACCOUNT_ID));
  if (!active || active.repositories.length === 0) {
    return Response.json({ error: 'GitHub sharing is not enabled for this service' }, { status: 404, headers: NO_STORE });
  }
  const clientId = await accountObject(env.GITHUB_APP, env.ACCOUNT_ID).readerClientId();
  if (url.pathname === '/v1/service-share/info') {
    if (clientId === null) return Response.json({ error: NO_GITHUB_SIGN_IN }, { status: 503, headers: NO_STORE });
    const access = await checkGitHubReaderAccess(env, readCookie(request, READER_COOKIE), active);
    if (access.status === 'unknown') return Response.json({ error: GITHUB_UNREACHABLE }, { status: 503, headers: NO_STORE });
    if (access.status === 'another' || access.status === 'unchecked') return Response.json({ error: NOT_BY_REPOSITORY[access.status] }, { status: 403, headers: NO_STORE });
    const closed = access.status === 'allowed' ? await closedToReaders(env, hostname, active) : null;
    if (closed !== null) return Response.json({ error: closed }, { status: 403, headers: NO_STORE });
    return Response.json({
      hostname,
      // Anyone may open this page: the repositories, which may be private, are named only to someone who can read them.
      repositories: access.status === 'allowed' ? active.repositories : [],
      expiresAt: active.expiresAt,
      access: access.status,
      login: access.status === 'sign-in' ? null : access.login,
    }, { headers: NO_STORE });
  }
  if (url.pathname === '/v1/service-share/sign-in') {
    const state = url.searchParams.get('state') ?? '';
    const returnTo = url.searchParams.get('returnTo') ?? '/';
    if (!z.string().uuid().safeParse(state).success || !safeServiceReturn(returnTo)) {
      return new Response('Invalid service sign-in parameters. Open the service URL again.', { status: 400, headers: NO_STORE });
    }
    if (clientId === null) return new Response(null, { status: 303, headers: { ...NO_STORE, location: sharePage(env, { hostname, state, returnTo }) } });
    const force = url.searchParams.get('force') === '1';
    if (!force) {
      const access = await checkGitHubReaderAccess(env, readCookie(request, READER_COOKIE), active);
      if (access.status === 'unknown' || access.status === 'another' || access.status === 'unchecked') return new Response(null, { status: 303, headers: { ...NO_STORE, location: sharePage(env, { hostname, state, returnTo }) } });
      if (access.status === 'allowed') {
        const closed = await closedToReaders(env, hostname, active);
        if (closed !== null) return new Response(closed, { status: 403, headers: NO_STORE });
        const ticket = await acrossRelease(() => env.HOSTED_ROUTES.getByName(hostname).issueGitHubShareTicket({
          tenant: env.ACCOUNT_ID, shareId: active.id, workspaceId: active.workspaceId, githubLogin: access.login, state, returnTo,
        }));
        const callback = new URL('/__gitspace/github-share', `https://${hostname}`);
        callback.searchParams.set('ticket', ticket);
        return new Response(null, { status: 303, headers: { ...NO_STORE, location: callback.href } });
      }
    }
    const oauthState = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const payload = base64url(new TextEncoder().encode(JSON.stringify({ oauthState, hostname, state, returnTo })));
    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.searchParams.set('client_id', clientId);
    authorize.searchParams.set('redirect_uri', new URL('/github/callback', env.ACCOUNT_URL).href);
    authorize.searchParams.set('state', oauthState);
    const headers = new Headers({ ...NO_STORE, location: authorize.href });
    headers.append('set-cookie', `${SERVICE_SIGN_IN_COOKIE}=${payload}; Max-Age=${SIGN_IN_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Lax`);
    return new Response(null, { status: 303, headers });
  }
  return new Response('Not found', { status: 404, headers: NO_STORE });
}

/** Completes GitHub OAuth on `/github/callback` for the service-share sign-in the callback's `state` names; null for any
 * other sign-in, whose own handler answers it even while an unfinished service sign-in's cookie remains. */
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
  } catch { return null; }
  if (url.searchParams.get('state') !== saved.oauthState) return null;
  const code = url.searchParams.get('code');
  if (!code || !safeServiceReturn(saved.returnTo)) {
    return new Response('This sign-in expired. Open the service link again.', { status: 400, headers: NO_STORE });
  }
  let hostname: string;
  try { hostname = normalizeHostname(env, saved.hostname); } catch {
    return new Response('Unknown service address.', { status: 404, headers: NO_STORE });
  }
  const clientId = await accountObject(env.GITHUB_APP, env.ACCOUNT_ID).readerClientId();
  if (clientId === null) return new Response(NO_GITHUB_SIGN_IN, { status: 503, headers: NO_STORE });
  let reader: { sealed: string; expiresAt: number };
  try {
    reader = await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).sealGitHubReader(clientId, code, new URL('/github/callback', env.ACCOUNT_URL).href);
  } catch (error) {
    return new Response(error instanceof Error ? error.message : String(error), { status: 400, headers: NO_STORE });
  }
  const readerCookieHeader = `${READER_COOKIE}=${reader.sealed}; Max-Age=${Math.max(1, Math.floor((reader.expiresAt - Date.now()) / 1000))}; Path=/; HttpOnly; Secure; SameSite=Lax`;
  const clearSignInCookie = `${SERVICE_SIGN_IN_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;
  const active = await acrossRelease(() => env.HOSTED_ROUTES.getByName(hostname).activeGitHubShare(env.ACCOUNT_ID));
  // The share page says what is wrong: no share, no access to a repository, or a share that has ended.
  const access = active && active.repositories.length > 0 ? await checkGitHubReaderAccess(env, reader.sealed, active) : null;
  if (!active || access?.status !== 'allowed' || await closedToReaders(env, hostname, active) !== null) {
    const headers = new Headers({ ...NO_STORE, location: sharePage(env, { hostname, state: saved.state, returnTo: saved.returnTo }) });
    headers.append('set-cookie', clearSignInCookie);
    headers.append('set-cookie', readerCookieHeader);
    return new Response(null, { status: 303, headers });
  }
  const ticket = await acrossRelease(() => env.HOSTED_ROUTES.getByName(hostname).issueGitHubShareTicket({
    tenant: env.ACCOUNT_ID, shareId: active.id, workspaceId: active.workspaceId, githubLogin: access.login, state: saved.state, returnTo: saved.returnTo,
  }));
  const callback = new URL('/__gitspace/github-share', `https://${hostname}`);
  callback.searchParams.set('ticket', ticket);
  const headers = new Headers({ ...NO_STORE, location: callback.href });
  headers.append('set-cookie', clearSignInCookie);
  headers.append('set-cookie', readerCookieHeader);
  return new Response(null, { status: 303, headers });
}

/** Forwards a shared/leased request to the hosted service with clean share metadata and noindex; it ends at `endsAt` or
 * when the share is revoked. */
export async function forwardSharedServiceRequest(
  env: Env,
  request: Request,
  resolved: HostedRouteResolution,
  share: { workspaceId: string; mode: ServiceShareMode; shareId: string; endsAt: number; githubLogin?: string },
): Promise<Response> {
  const response = await fetchInternalService(
    env,
    // Reuses the existing workspace-scoped 'ingress' assertion shape so deployed machines verify without binary upgrades.
    { kind: 'ingress', accountId: env.ACCOUNT_ID, workspaceId: share.workspaceId, credential: 'managed' },
    request,
    undefined,
    resolved,
    { visit: { shareId: share.shareId, endsAt: share.endsAt }, mode: share.mode, githubLogin: share.githubLogin },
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
    const redeemed = await acrossRelease(() => env.HOSTED_ROUTES.getByName(url.hostname).redeemLinkShare(env.ACCOUNT_ID, tokenHash));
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
    const redeemed = await acrossRelease(() => env.HOSTED_ROUTES.getByName(url.hostname).redeemGitHubShareTicket(env.ACCOUNT_ID, ticket, state));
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
