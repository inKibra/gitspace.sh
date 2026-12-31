import { createHash } from 'node:crypto';
import { accountObject } from './account-objects.js';
import { domainsFromSettings, hostedServiceSuffix } from '@gitspace/protocol-environment/domains';
import { SERVICE_ASSERTION_HEADER, SERVICE_COOKIE, ServiceCallerSchema, stripGitSpaceCredentials, type ServiceCaller, type ServiceShareMode } from '@gitspace/protocol/service-access';
import type { HostedRouteTarget } from './hosted-route-registry.js';
import type { ProjectViewer } from './project-authority.js';
import { hasWork, type MachineWork } from './team-machine-access.js';
import { forwardTunnelRequest, INTERNAL_SIGNED_TARGET, INTERNAL_SERVICE_SESSION, INTERNAL_SERVICE_VISIT } from './relay-request.js';
import { ServiceSessionSchema, sameServiceCaller, type ServiceSession, type ServiceVisit } from './service-sessions.js';

/** What a service reads about a visitor a share let in: the kind of share, and for GitHub access who signed in. */
const SHARE_MODE_HEADER = 'x-gitspace-share-mode';
const SHARE_GITHUB_LOGIN_HEADER = 'x-gitspace-share-github-login';
export interface SharedVisitor { visit: ServiceVisit; mode: ServiceShareMode; githubLogin?: string }

export function isHostedServiceHostname(env: Pick<Env, 'TENANT_ID' | 'SERVICE_DOMAIN'>, hostname: string): boolean {
  return hostname.endsWith(hostedServiceSuffix(domainsFromSettings(env), env.TENANT_ID));
}

/** Whether `hostname` is a service URL of `workspaceId`: the last part before the team's (`serviceHostname` in
 * account-machine) is the workspace's id as a DNS label, or where that is too long, a prefix of it and eight hex digits
 * of its hash. */
export function hostnameServesWorkspace(env: Pick<Env, 'TENANT_ID' | 'SERVICE_DOMAIN'>, hostname: string, workspaceId: string): boolean {
  if (!isHostedServiceHostname(env, hostname)) return false;
  const parts = hostname.slice(0, -hostedServiceSuffix(domainsFromSettings(env), env.TENANT_ID).length).split('--');
  const part = parts.at(-1) ?? '';
  if (parts.length < 2) return false;
  const label = workspaceId.toLowerCase().replace(/[^a-z0-9-]/gu, '-').replace(/-+/gu, '-').replace(/^-|-$/gu, '') || 'x';
  if (part === label) return true;
  const digest = `-${createHash('sha256').update(label).digest('hex').slice(0, 8)}`;
  return part.endsWith(digest) && part.length < label.length && label.startsWith(part.slice(0, -digest.length));
}

/** The service of this team at `hostname`, live or offline, and its workspace; null for none. */
async function serviceAt(env: Env, hostname: string): Promise<{ target: HostedRouteTarget; workspaceId: string } | null> {
  if (!isHostedServiceHostname(env, hostname)) return null;
  const registry = env.HOSTED_ROUTES.getByName(hostname);
  const route = await registry.get();
  const offline = route === null ? await registry.offline() : null;
  const service = route ?? offline;
  return service?.tenant === env.ACCOUNT_ID ? { target: { route, offline }, workspaceId: service.workspaceId } : null;
}

/** The service at `hostname`, live or offline, when `viewer` is in its workspace's project; null for no such service
 * and for one they may not see alike. An Owner is in every project. */
export async function visibleService(env: Env, viewer: ProjectViewer, hostname: string): Promise<HostedRouteTarget | null> {
  const service = await serviceAt(env, hostname);
  if (service === null) return null;
  return viewer.accountRole === 'owner' || await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).locateWorkspace(service.workspaceId, viewer) !== null ? service.target : null;
}
/** GitSpace's session `token` for the service at `hostname`, as the cookie a cloud browser is given. */
export function serviceCookieFor(hostname: string, { token, expiresAt }: { token: string; expiresAt: number }) {
  return { name: SERVICE_COOKIE, value: token, url: `https://${hostname}/`, path: '/', secure: true, httpOnly: true, sameSite: 'Lax', expires: expiresAt / 1000 };
}
/** `viewer`'s login to the service at `hostname`, for the assistant's browser; null for any other address. Refused for a
 * service they may not open, and for one that isn't up. */
export async function serviceLogin(env: Env, viewer: ProjectViewer, hostname: string) {
  if (!isHostedServiceHostname(env, hostname)) return null;
  const service = await serviceAt(env, hostname);
  const projectId = service && await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).locateWorkspace(service.workspaceId, viewer);
  if (service === null || projectId === null) throw new Error(NO_SUCH_SERVICE);
  if (service.target.route === null) throw new Error(`This service isn't running, or its machine${service.target.offline ? `, ${service.target.offline.machine},` : ''} is offline.`);
  return serviceCookieFor(hostname, await env.RELAY.getByName(env.RELAY_NAME).serviceCloudSession(hostname, { projectId, workspaceId: service.workspaceId }));
}

/** Whether the service at `hostname` is in a project `viewer` is not in; false where no service is, live or offline. */
export async function serviceClosedTo(env: Env, viewer: ProjectViewer, hostname: string): Promise<boolean> {
  if (viewer.accountRole === 'owner') return false;
  const service = await serviceAt(env, hostname);
  return service !== null && await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).locateWorkspace(service.workspaceId, viewer) === null;
}

/** As `visibleService`, for a team machine: the services of the projects it has work from. */
export async function machineService(env: Env, machine: Pick<MachineWork, 'workspaces'>, hostname: string): Promise<HostedRouteTarget | null> {
  const service = await serviceAt(env, hostname);
  if (service === null) return null;
  if (machine.workspaces.some((held) => held.workspaceId === service.workspaceId)) return service.target;
  const projectId = await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).locateWorkspace(service.workspaceId, { principalId: env.ACCOUNT_ID, accountRole: 'owner' });
  return projectId !== null && hasWork(machine, projectId) ? service.target : null;
}
/** What someone reads for a service `visibleService` answers null for. */
export const NO_SUCH_SERVICE = 'No service is running at this address, or it belongs to a project you’re not in. A Lead of the project can add you.';

/** A CDP `Fetch` URL pattern covering every hosted service URL. Its wildcards also match paths, so it only narrows. */
export function hostedServiceUrlPattern(env: Pick<Env, 'TENANT_ID' | 'SERVICE_DOMAIN'>): string {
  return `*://*${hostedServiceSuffix(domainsFromSettings(env), env.TENANT_ID)}/*`;
}

/** Whether `hostname` is a hosted service of `workspace` with a live route: the services its cloud browser may reach.
 * `scope` is the browser group's workspace, which must be that workspace. */
export async function isWorkspaceServiceHostname(env: Env, workspace: { projectId: string; workspaceId: string }, hostname: string, scope: { projectId: string; workspaceId: string }): Promise<boolean> {
  if (!isHostedServiceHostname(env, hostname) || scope.projectId !== workspace.projectId || scope.workspaceId !== workspace.workspaceId) return false;
  const route = await env.HOSTED_ROUTES.getByName(hostname).get();
  return !!route && route.tenant === env.ACCOUNT_ID && route.workspaceId === scope.workspaceId && Date.parse(route.leaseExpiresAt) > Date.now();
}

/** Internal callers supply identity established by their owner, never request headers. A caller that already resolved the hostname passes its target.
 * `visitor`: the request came in by a share, whose end ends it. */
export async function fetchInternalService(env: Env, rawCaller: ServiceCaller, request: Request, session?: ServiceSession, resolved?: HostedRouteTarget, visitor?: SharedVisitor): Promise<Response> {
  const caller = ServiceCallerSchema.parse(rawCaller);
  const url = new URL(request.url);
  if (caller.accountId !== env.ACCOUNT_ID || !isHostedServiceHostname(env, url.hostname) || !['https:', 'http:'].includes(url.protocol) || url.port || url.username || url.password) return new Response('Service access denied', { status: 403 });
  const registry = env.HOSTED_ROUTES.getByName(url.hostname);
  const route = resolved ? resolved.route : await registry.get();
  if (!route || route.tenant !== env.ACCOUNT_ID || Date.parse(route.leaseExpiresAt) <= Date.now()) {
    const offline = resolved ? resolved.offline : await registry.offline();
    return offline && offline.tenant === env.ACCOUNT_ID ? new Response(`Service is offline on ${offline.machine}`, { status: 503 }) : new Response('Service route unavailable', { status: 404 });
  }
  if ((caller.kind === 'cloud' || caller.kind === 'ingress') && caller.workspaceId !== route.workspaceId) return new Response('Service workspace mismatch', { status: 403 });
  const target = `${url.pathname}${url.search}`;
  const headers = new Headers(request.headers);
  headers.delete(INTERNAL_SERVICE_SESSION);
  headers.delete(INTERNAL_SERVICE_VISIT);
  // Said by GitSpace alone: anyone else a service lets in could otherwise claim to be a GitHub user.
  headers.delete(SHARE_MODE_HEADER);
  headers.delete(SHARE_GITHUB_LOGIN_HEADER);
  if (visitor) {
    headers.set(INTERNAL_SERVICE_VISIT, JSON.stringify(visitor.visit));
    headers.set(SHARE_MODE_HEADER, visitor.mode);
    if (visitor.githubLogin) headers.set(SHARE_GITHUB_LOGIN_HEADER, visitor.githubLogin);
  }
  if (session) {
    const metadata = ServiceSessionSchema.parse(session);
    if (!sameServiceCaller(metadata.caller, caller) || metadata.hostname !== url.hostname || metadata.expiresAt <= Date.now()) return new Response('Service session mismatch', { status: 403 });
    headers.set(INTERNAL_SERVICE_SESSION, JSON.stringify(metadata));
  }
  stripGitSpaceCredentials(headers);
  headers.delete('x-gitspace-device');
  headers.delete('x-gitspace-machine-grant');
  headers.delete('x-gitspace-websocket-probe');
  headers.set('x-forwarded-host', url.hostname);
  headers.set(INTERNAL_SIGNED_TARGET, target);
  headers.set(SERVICE_ASSERTION_HEADER, await accountObject(env.ACCOUNT_STATE, env.ACCOUNT_ID).signServiceRequest({ version: 1, accountId: env.ACCOUNT_ID, hostname: url.hostname, machineId: route.machineId, caller, method: request.method, target, issuedAt: Date.now(), expiresAt: Date.now() + 30_000, nonce: crypto.randomUUID() }));
  url.pathname = `/tunnel/${encodeURIComponent(route.machineId)}${url.pathname}`;
  return forwardTunnelRequest(new Request(url, { method: request.method, headers, body: request.body, redirect: 'manual', signal: request.signal }), env, { machineId: route.machineId, path: target });
}
