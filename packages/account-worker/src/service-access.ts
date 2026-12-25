import { createHash } from 'node:crypto';
import { accountObject } from './account-objects.js';
import { domainsFromSettings, hostedServiceSuffix } from '@gitspace/protocol-environment/domains';
import { SERVICE_ASSERTION_HEADER, ServiceCallerSchema, stripGitSpaceCredentials, type ServiceCaller } from '@gitspace/protocol/service-access';
import type { HostedRouteTarget } from './hosted-route-registry.js';
import type { ProjectViewer } from './project-authority.js';
import { forwardTunnelRequest, INTERNAL_SIGNED_TARGET, INTERNAL_SERVICE_SESSION } from './relay-request.js';
import { ServiceSessionSchema, sameServiceCaller, type ServiceSession } from './service-sessions.js';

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

/** The service at `hostname`, live or offline, when `viewer` is in its workspace's project; null for no such service
 * and for one they may not see alike. An Owner is in every project. */
export async function visibleService(env: Env, viewer: ProjectViewer, hostname: string): Promise<HostedRouteTarget | null> {
  if (!isHostedServiceHostname(env, hostname)) return null;
  const registry = env.HOSTED_ROUTES.getByName(hostname);
  const route = await registry.get();
  const offline = route === null ? await registry.offline() : null;
  const service = route ?? offline;
  if (service?.tenant !== env.ACCOUNT_ID) return null;
  if (viewer.accountRole !== 'owner' && await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).locateWorkspace(service.workspaceId, viewer) === null) return null;
  return { route, offline };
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

/** Internal callers supply identity established by their owner, never request headers. A caller that already resolved the hostname passes its target. */
export async function fetchInternalService(env: Env, rawCaller: ServiceCaller, request: Request, session?: ServiceSession, resolved?: HostedRouteTarget): Promise<Response> {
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
