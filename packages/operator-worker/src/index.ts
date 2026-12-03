import { accountUrl as accountUrlOf, DOMAINS_PATH, domainsFromSettings, isInstallHandle, platformSiteHostname, platformSiteUrl, relayUrl, siteUrl, withDomainsPage, type GitSpaceDomains } from '@gitspace/protocol-environment/domains';
import { credentialProtocolBase64, SIGNED_REQUEST_MAX_AGE_MS } from '@gitspace/protocol/credential-vault';
import { verifyRelayAuthorization } from '@gitspace/protocol/relay';
import { SIGNED_REQUEST_EXPIRED_CODE, SIGNED_REQUEST_EXPIRED_MESSAGE } from '@gitspace/protocol/server-clock';
import { tenantIdSchema } from '@gitspace/protocol/deployment';
import type { CreditsView } from '@gitspace/protocol/credits';
import { AccountRegistryDO, type OperatorAccountRecord } from './account-registry.js';
import { InviteRegistryDO } from './invite-registry.js';
import { operatorIdentity } from './access-auth.js';
import { OperatorStorageActionSchema, operatorObjectStorage } from './storage-quarantine.js';
export { AccountRegistryDO } from './account-registry.js';
export { InviteRegistryDO } from './invite-registry.js';
const REQUEST_MAX_BYTES = 512 * 1024;
const ACCOUNT_ID_BYTES = 16;
function publicError(code: string, message: string) { return { status: 'error' as const, error: { code, message } }; }
async function readBoundedJson(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > REQUEST_MAX_BYTES) throw new Error('request too large');
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > REQUEST_MAX_BYTES) throw new Error('request too large');
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}
async function accountIdForRootPublicKey(rootPublicKey: string): Promise<string | null> {
  try {
    const decoded = credentialProtocolBase64.decode(rootPublicKey);
    if (decoded.byteLength !== 32) return null;
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(decoded).buffer));
    return `u-${Array.from(digest.subarray(0, ACCOUNT_ID_BYTES), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  } catch {
    return null;
  }
}
function accountRegistry(env: Env) {
  const namespace = env.ACCOUNTS as DurableObjectNamespace<AccountRegistryDO>;
  return namespace.get(namespace.idFromName('global'));
}
function inviteRegistry(env: Env) {
  const namespace = env.INVITES as DurableObjectNamespace<InviteRegistryDO>;
  return namespace.get(namespace.idFromName('global'));
}
/** `GET /__platform/operator/tenants/<t>`: the platform's control, credit ledger and deployment state of a tenant. */
interface OperatorPlatformState {
  control: { status: 'active' | 'quarantined' | 'suspended'; reason: string | null; updatedAt: string | null };
  /** The ledger's account (`CreditAccount`); null until a grant or `configure` creates it. */
  credits: { balanceMicros: number; reservedMicros: number; riskReserveMicros: number; availableMicros: number; status: 'active' | 'quarantined'; reason?: string } | null;
  creditsView: CreditsView;
  grants: Array<{ id: string; amountMicros: number; reason: string; grantedBy: string; createdAt: string }>;
  /** The newest ledger rows, newest first. */
  ledger: Array<{ id: string; resource: string; quantity: string; debitMicros: number; createdAt: string }>;
  /** The platform has a default allowance and this tenant has no allowance: bootstrap could not set it. */
  allowanceMissing: boolean;
  defaultAllowance: { amountMicros: number; period: 'month' } | null;
  usage: { records: number; debitedMicros: number };
  deployment: { active: string | null; uploadedAt: string | null; appliedMigrationTag: string | null };
}
async function platformOperatorFetch(env: Env, handle: string, init?: RequestInit): Promise<unknown> {
  if (!env.PLATFORM_URL || !env.PLATFORM_BOOTSTRAP_TOKEN) throw new Error('Platform operator connection is not configured');
  const response = await fetch(`${env.PLATFORM_URL.replace(/\/+$/u, '')}/__platform/operator/tenants/${encodeURIComponent(handle)}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.PLATFORM_BOOTSTRAP_TOKEN}`,
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
    },
  });
  const body: unknown = await response.json();
  if (!response.ok) {
    const message = typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'object' && body.error !== null && 'message' in body.error && typeof body.error.message === 'string' ? body.error.message : null;
    throw new Error(message ?? `Platform operator request failed with HTTP ${response.status}`);
  }
  return body;
}
/** The platform's tenant GET answers with a `control` object; its error answers carry none. */
function isOperatorPlatformState(body: unknown): body is OperatorPlatformState {
  return typeof body === 'object' && body !== null && 'control' in body && typeof body.control === 'object' && body.control !== null;
}
async function operatorPlatformRequest(env: Env, handle: string, init?: RequestInit): Promise<OperatorPlatformState> {
  const body = await platformOperatorFetch(env, handle, init);
  if (!isOperatorPlatformState(body)) throw new Error('Platform operator response has no tenant control state');
  return body;
}
async function operatorAccountView(env: Env, account: OperatorAccountRecord) {
  const platform = await operatorPlatformRequest(env, account.handle).catch(() => null);
  return {
    ...account,
    status: account.status === 'active' ? platform?.control.status ?? account.status : account.status,
    reason: platform?.control.reason ?? account.reason,
    credits: platform?.credits ?? null,
    creditsView: platform?.creditsView ?? null,
    grants: platform?.grants ?? [],
    ledger: platform?.ledger ?? [],
    allowanceMissing: platform?.allowanceMissing ?? false,
    defaultAllowance: platform?.defaultAllowance ?? null,
    usage: platform?.usage ?? { records: 0, debitedMicros: 0 },
    deployment: platform?.deployment ?? null,
  };
}
/** The most an allowance may give per period: $100 (map Q-A1). */
const ALLOWANCE_MAX_MICROS = 100_000_000;
const isMicros = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
/**
 * The platform body for an operator credits action, with the operator's identity as `grantedBy`; a string when the
 * request is refused.
 */
function platformCreditAction(body: Record<string, unknown>, operator: string): Record<string, unknown> | string {
  if (body.action === 'grant') {
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!isMicros(body.amountMicros) || body.amountMicros === 0) return 'A grant is a whole number of micros above 0';
    if (!reason || reason.length > 500) return 'A grant needs a reason of 1 to 500 characters';
    return { action: 'grant', id: `operator:${crypto.randomUUID()}`, amountMicros: body.amountMicros, reason, grantedBy: operator };
  }
  if (body.action === 'allowance') {
    if (!isMicros(body.amountMicros) || body.amountMicros > ALLOWANCE_MAX_MICROS) return 'An allowance is $0 to $100 per period';
    if (body.period !== 'week' && body.period !== 'month') return 'An allowance period is week or month';
    return { action: 'allowance', amountMicros: body.amountMicros, period: body.period, source: 'operator' };
  }
  if (body.action === 'caps') {
    const caps = [body.monthMicros, body.weekMicros, body.chatDayMicros];
    if (!caps.every((cap) => cap === null || isMicros(cap))) return 'Each cap is a whole number of micros, or null for the platform default';
    return { action: 'caps', monthMicros: body.monthMicros, weekMicros: body.weekMicros, chatDayMicros: body.chatDayMicros };
  }
  return 'Credits action must be grant, allowance, or caps';
}
/**
 * Which host of the install a request is for: the marketing site at the account domain's apex, the platform site
 * (`platform.<account>`), or another host, answered the same on each: the platform site's older alias
 * (`api.<account>`), an account reaching its fallback frontend through the tenant platform's binding, local development.
 */
type HostSurface = 'site' | 'platform' | 'other';
function hostSurface(url: URL, domains: GitSpaceDomains): HostSurface {
  if (url.hostname === domains.account) return 'site';
  return url.hostname === platformSiteHostname(domains) ? 'platform' : 'other';
}
/** The marketing site's pages besides `/notes` and `/notes/*` (the notes and their media). */
const MARKETING_PAGES: Readonly<Record<string, true>> = { '/specs': true, '/agent-rubric': true, '/enterprise': true, '/feed.xml': true };
/**
 * Where a request to the apex for a platform page has moved on the platform site: the operator console, the operator
 * API (308, which keeps the method and body), an invitation link, the domains document and the installer. Account
 * creation and recovery (`/v1/accounts/*`) are still answered on the apex, for pages loaded there before the move.
 */
function movedToPlatformSite(request: Request, url: URL, domains: GitSpaceDomains): Response | null {
  const target = `${platformSiteUrl(domains)}${url.pathname}${url.search}`;
  if (url.pathname.startsWith('/v1/operator/')) return Response.redirect(target, 308);
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  const page = url.pathname === '/operator' || url.pathname.startsWith('/operator/') || url.pathname === DOMAINS_PATH || url.pathname === '/install';
  return page || (url.pathname === '/' && url.searchParams.has('invite')) ? Response.redirect(target, 301) : null;
}
/** Where a request to the platform site for a marketing page has moved: the apex. */
function movedToSite(request: Request, url: URL, domains: GitSpaceDomains): Response | null {
  const marketing = MARKETING_PAGES[url.pathname] === true || url.pathname === '/notes' || url.pathname.startsWith('/notes/');
  if ((request.method !== 'GET' && request.method !== 'HEAD') || !marketing) return null;
  return Response.redirect(`${siteUrl(domains)}${url.pathname}${url.search}`, 301);
}
/**
 * `/install`: GitSpace has no global installer, each account serves its own (Settings › Machines › Add a computer).
 * Piped to `sh`, this script says where to find it and exits 1.
 */
function retiredInstaller(domains: GitSpaceDomains): Response {
  const script = [
    '#!/bin/sh',
    '# GitSpace has no global installer: each account serves its own.',
    'cat >&2 <<\'EOF\'',
    'GitSpace installs from your account.',
    'Open your account, go to Settings > Machines > Add a computer, and run the command it shows:',
    `  curl -fsSL ${accountUrlOf(domains, '<handle>')}/install | sh -s -- --pair <token>`,
    'EOF',
    'exit 1',
    '',
  ].join('\n');
  return new Response(script, { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=300' } });
}
const operatorWorker = {
 async fetch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/health' || url.pathname === '/healthz') return Response.json({ status: 'ok' });
  const domains = domainsFromSettings(env);
  const surface = hostSurface(url, domains);
  const moved = surface === 'site' ? movedToPlatformSite(request, url, domains) : surface === 'platform' ? movedToSite(request, url, domains) : null;
  if (moved) return moved;
  // The install's domains, for the browser app this Worker serves and for tools.
  if (url.pathname === DOMAINS_PATH && request.method === 'GET') return Response.json(domains, { headers: { 'cache-control': 'public, max-age=300' } });
  if (url.pathname === '/install' && (request.method === 'GET' || request.method === 'HEAD')) return retiredInstaller(domains);
  if (url.pathname.startsWith('/v1/operator/')) {
      const identity = await operatorIdentity(request, env);
      if (!identity) {
        return Response.json(publicError('OPERATOR_UNAUTHORIZED', 'A valid Cloudflare Access operator session is required'), {
          status: 401,
          headers: { 'cache-control': 'no-store' },
        });
      }
      const invites = inviteRegistry(env);
      const accounts = accountRegistry(env);
      if (url.pathname === '/v1/operator/storage' && request.method === 'POST') {
        const input = OperatorStorageActionSchema.safeParse(await request.json().catch(() => null));
        if (!input.success) return Response.json(publicError('INVALID_STORAGE_ACTION', 'Expected { objectId, action, reason? }'), { status: 400, headers: { 'cache-control': 'no-store' } });
        const status = await operatorObjectStorage(env, input.data);
        if (!status) return Response.json(publicError('OBJECT_NOT_FOUND', 'No operator Durable Object has that id'), { status: 404, headers: { 'cache-control': 'no-store' } });
        return Response.json({ status: 'ok', value: status }, { headers: { 'cache-control': 'no-store' } });
      }
      if (url.pathname === '/v1/operator/session' && request.method === 'GET') {
        return Response.json({ status: 'ok', value: { authenticated: true, email: identity.email } }, { headers: { 'cache-control': 'no-store' } });
      }
      if (url.pathname === '/v1/operator/overview' && request.method === 'GET') {
        const [accountViews, inviteViews] = await Promise.all([
          Promise.all((await accounts.list()).map((account) => operatorAccountView(env, account))),
          invites.list(),
        ]);
        return Response.json({
          status: 'ok',
          value: {
            accounts: {
              total: accountViews.length,
              active: accountViews.filter((account) => account.status === 'active').length,
              attention: accountViews.filter((account) => account.status !== 'active').length,
            },
            credits: {
              configuredAccounts: accountViews.filter((account) => account.credits !== null).length,
              balanceMicros: accountViews.reduce((total, account) => total + (account.credits?.balanceMicros ?? 0), 0),
              debitedMicros: accountViews.reduce((total, account) => total + account.usage.debitedMicros, 0),
            },
            invitations: {
              available: inviteViews.filter((invite) => invite.status === 'available').length,
              consumed: inviteViews.filter((invite) => invite.status === 'consumed').length,
            },
          },
        }, { headers: { 'cache-control': 'no-store' } });
      }
      if (url.pathname === '/v1/operator/accounts' && request.method === 'GET') {
        const accountViews = await Promise.all((await accounts.list()).map((account) => operatorAccountView(env, account)));
        return Response.json({ status: 'ok', value: { accounts: accountViews } }, { headers: { 'cache-control': 'no-store' } });
      }
      const accountMatch = /^\/v1\/operator\/accounts\/(u-[a-f0-9]{32})$/u.exec(url.pathname);
      if (accountMatch && request.method === 'GET') {
        const account = await accounts.get(accountMatch[1]!);
        if (!account) return Response.json(publicError('ACCOUNT_NOT_FOUND', 'Operator account record was not found'), { status: 404 });
        const [view, events] = await Promise.all([operatorAccountView(env, account), accounts.listEvents(account.userId)]);
        return Response.json({ status: 'ok', value: { account: view, events } }, { headers: { 'cache-control': 'no-store' } });
      }
      const actionMatch = /^\/v1\/operator\/accounts\/(u-[a-f0-9]{32})\/actions$/u.exec(url.pathname);
      if (actionMatch && request.method === 'POST') {
        try {
          const account = await accounts.get(actionMatch[1]!);
          if (!account) return Response.json(publicError('ACCOUNT_NOT_FOUND', 'Operator account record was not found'), { status: 404 });
          const body = await readBoundedJson(request) as { action?: unknown; reason?: unknown };
          if (body.action !== 'suspend' && body.action !== 'quarantine' && body.action !== 'restore') {
            return Response.json(publicError('INVALID_ACCOUNT_ACTION', 'Account action must be suspend, quarantine, or restore'), { status: 400 });
          }
          const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) || null : null;
          // Restrict locally before the remote write; a platform outage must not
          // leave direct APIs open. Restore only after the platform accepts it.
          if (body.action !== 'restore') {
            await accounts.setStatus({
              userId: account.userId,
              status: body.action === 'suspend' ? 'suspended' : 'quarantined',
              reason,
              actor: identity.email,
              action: body.action,
            });
          }
          const platform = await operatorPlatformRequest(env, account.handle, {
            method: 'POST',
            body: JSON.stringify({ action: body.action, reason }),
          });
          const updated = body.action === 'restore'
            ? await accounts.setStatus({
              userId: account.userId,
              status: platform.control.status,
              reason: platform.control.reason,
              actor: identity.email,
              action: body.action,
            })
            : await accounts.get(account.userId);
          if (!updated) throw new Error('Account disappeared during operator action');
          return Response.json({ status: 'ok', value: { account: await operatorAccountView(env, updated) } }, { headers: { 'cache-control': 'no-store' } });
        } catch (error) {
          return Response.json(publicError('ACCOUNT_ACTION_FAILED', error instanceof Error ? error.message : 'Account action failed'), { status: 502 });
        }
      }
      const creditsMatch = /^\/v1\/operator\/accounts\/(u-[a-f0-9]{32})\/credits$/u.exec(url.pathname);
      if (creditsMatch && request.method === 'POST') {
        const account = await accounts.get(creditsMatch[1]!);
        if (!account) return Response.json(publicError('ACCOUNT_NOT_FOUND', 'Operator account record was not found'), { status: 404 });
        const body: unknown = await readBoundedJson(request).catch(() => null);
        const action = typeof body === 'object' && body !== null ? platformCreditAction({ ...body }, identity.email) : 'Credits request must be a JSON object';
        if (typeof action === 'string') return Response.json(publicError('INVALID_CREDITS_ACTION', action), { status: 400, headers: { 'cache-control': 'no-store' } });
        try {
          await platformOperatorFetch(env, account.handle, { method: 'POST', body: JSON.stringify(action) });
          return Response.json({ status: 'ok', value: { account: await operatorAccountView(env, account) } }, { headers: { 'cache-control': 'no-store' } });
        } catch (error) {
          return Response.json(publicError('CREDITS_ACTION_FAILED', error instanceof Error ? error.message : 'Credits action failed'), { status: 502, headers: { 'cache-control': 'no-store' } });
        }
      }
      if (url.pathname === '/v1/operator/invites' && request.method === 'GET') {
        return Response.json({ status: 'ok', value: { invites: await invites.list() } }, { headers: { 'cache-control': 'no-store' } });
      }
      if (url.pathname === '/v1/operator/invites' && request.method === 'POST') {
        try {
          const body = await readBoundedJson(request) as { note?: unknown; expiresInDays?: unknown };
          const note = typeof body.note === 'string' ? body.note.trim().slice(0, 160) : '';
          const expiresInDays = body.expiresInDays === null || body.expiresInDays === undefined ? 7 : body.expiresInDays;
          if (!Number.isInteger(expiresInDays) || Number(expiresInDays) < 1 || Number(expiresInDays) > 365) {
            return Response.json(publicError('INVALID_INVITE', 'Invite expiry must be between 1 and 365 days'), { status: 400 });
          }
          const created = await invites.create({ note, expiresAt: Date.now() + Number(expiresInDays) * 24 * 60 * 60 * 1000 });
          return Response.json({
            status: 'ok',
            value: {
              ...created,
              signupUrl: `${platformSiteUrl(domains)}/?invite=${encodeURIComponent(created.token)}`,
            },
          }, { status: 201, headers: { 'cache-control': 'no-store' } });
        } catch (error) {
          return Response.json(publicError('INVALID_INVITE', error instanceof Error ? error.message : 'Invite request is invalid'), { status: 400 });
        }
      }
      const inviteMatch = /^\/v1\/operator\/invites\/([0-9a-f-]{36})$/u.exec(url.pathname);
      if (inviteMatch && request.method === 'DELETE') {
        const result = await invites.revoke(inviteMatch[1]!);
        if (!result.revoked) return Response.json(publicError('INVITE_NOT_REVOCABLE', 'Invite is missing or no longer revocable'), { status: 409 });
        return Response.json({ status: 'ok', value: result }, { headers: { 'cache-control': 'no-store' } });
      }
      return new Response('Not found', { status: 404 });
    }
  if (url.pathname === '/v1/accounts/bootstrap' && request.method === 'POST') {
    let reservation: { token: string; userId: string } | undefined;
    let accountId: string | undefined;
    try {
      const payload = await readBoundedJson(request) as { rootPublicKey?: unknown; handle?: unknown; invite?: unknown };
      if (typeof payload.rootPublicKey !== 'string' || typeof payload.handle !== 'string' || typeof payload.invite !== 'string') return Response.json(publicError('INVALID_BOOTSTRAP', 'Invitation, root key and handle are required'), { status: 400 });
      const handle = payload.handle.trim().toLowerCase();
      if (handle.length > 30 || !tenantIdSchema.safeParse(handle).success || !isInstallHandle(domainsFromSettings(env), handle)) return Response.json(publicError('INVALID_HANDLE', 'Handle is invalid or reserved'), { status: 400 });
      const userId = await accountIdForRootPublicKey(payload.rootPublicKey);
      if (!userId) return Response.json(publicError('INVALID_ROOT', 'Root key is invalid'), { status: 400 });
      const verified = verifyRelayAuthorization({ header: request.headers.get('authorization'), signingPublicKey: payload.rootPublicKey, target: url.pathname + url.search, maxSkewMs: SIGNED_REQUEST_MAX_AGE_MS });
      if (verified.status === 'error') return Response.json(verified.error.expired ? publicError(SIGNED_REQUEST_EXPIRED_CODE, SIGNED_REQUEST_EXPIRED_MESSAGE) : verified, { status: 401 });
      const invites = inviteRegistry(env);
      const reserved = await invites.reserve({ token: payload.invite.trim(), userId, handle });
      if (reserved.status === 'invalid') return Response.json(publicError('INVITE_INVALID', 'Invitation is unavailable'), { status: 403 });
      if (reserved.status === 'reserved') reservation = { token: payload.invite.trim(), userId };
      const accounts = accountRegistry(env);
      await accounts.upsertProvisioning({ userId, handle });
      accountId = userId;
      const platform = await fetch(new URL('/__platform/bootstrap/' + handle, env.PLATFORM_URL), { method: 'POST', headers: { authorization: 'Bearer ' + env.PLATFORM_BOOTSTRAP_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify({ rootPublicKey: payload.rootPublicKey }) });
      const deployment = await platform.json() as { deployment?: { sha: string }; allowance?: string; error?: { message: string } };
      if (!platform.ok) throw new Error(deployment.error?.message ?? 'Provider bootstrap failed');
      // The account opens either way; the operator view flags the missing allowance with a Retry.
      if (deployment.allowance === 'failed') console.error(JSON.stringify({ event: 'default-allowance-not-applied', userId, handle }));
      const domains = domainsFromSettings(env);
      const accountUrl = accountUrlOf(domains, handle);
      if (reservation && !(await invites.consume({ ...reservation, handle })).consumed) throw new Error('Invitation consumption failed');
      reservation = undefined;
      await accounts.markActive({ userId, release: deployment.deployment?.sha ?? null });
      return Response.json({ status: 'ok', value: { userId, handle, relayUrl: relayUrl(domains, handle), accountUrl, apiUrl: accountUrl } }, { headers: { 'cache-control': 'private, no-store' } });
    } catch (error) {
      if (reservation) await inviteRegistry(env).release(reservation);
      if (accountId) await accountRegistry(env).markFailed({ userId: accountId, message: error instanceof Error ? error.message : 'Bootstrap failed' });
      return Response.json(publicError('BOOTSTRAP_FAILED', error instanceof Error ? error.message : 'Bootstrap failed'), { status: 502 });
    }
  }
  if (url.pathname === '/v1/accounts/recover' && request.method === 'POST') {
    const body = await readBoundedJson(request) as { rootPublicKey?: unknown; handle?: unknown };
    if (typeof body.rootPublicKey !== 'string' || typeof body.handle !== 'string') return Response.json(publicError('INVALID_RECOVERY', 'Root key and handle are required'), { status: 400 });
    const userId = await accountIdForRootPublicKey(body.rootPublicKey);
    const verified = verifyRelayAuthorization({ header: request.headers.get('authorization'), signingPublicKey: body.rootPublicKey, target: url.pathname + url.search, maxSkewMs: SIGNED_REQUEST_MAX_AGE_MS });
    if (userId && verified.status === 'error' && verified.error.expired) return Response.json(publicError(SIGNED_REQUEST_EXPIRED_CODE, SIGNED_REQUEST_EXPIRED_MESSAGE), { status: 401 });
    if (!userId || verified.status === 'error') return Response.json(publicError('ROOT_UNAUTHORIZED', 'Recovery signature is invalid'), { status: 401 });
    const account = await accountRegistry(env).get(userId);
    if (!account) return Response.json(publicError('ACCOUNT_NOT_FOUND', 'No account uses this recovery key'), { status: 404 });
    if (account.handle !== body.handle) return Response.json(publicError('ACCOUNT_UNAVAILABLE', 'Account is unavailable'), { status: 403 });
    if (account.status === 'provisioning' || account.status === 'failed') return Response.json(publicError('ACCOUNT_INCOMPLETE', 'Account setup has not finished'), { status: 409 });
    if (account.status !== 'active') return Response.json(publicError('ACCOUNT_UNAVAILABLE', 'Account is unavailable'), { status: 403 });
    const platform = await operatorPlatformRequest(env, account.handle);
    if (platform.control.status !== 'active') return Response.json(publicError('ACCOUNT_UNAVAILABLE', 'Account is blocked'), { status: 403 });
    return Response.json({ status: 'ok', value: { userId, handle: account.handle, relayUrl: relayUrl(domainsFromSettings(env), account.handle), accountUrl: accountUrlOf(domainsFromSettings(env), account.handle), apiUrl: accountUrlOf(domainsFromSettings(env), account.handle) } });
  }
  if (request.method === 'GET' || request.method === 'HEAD') {
    // A page of a browser app names the install's domains, which the app reads at startup.
    return withDomainsPage(await env.ASSETS.fetch(request), domainsFromSettings(env));
  }
  return new Response('Not found', { status: 404 });
 }
} satisfies ExportedHandler<Env>;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path !== '/v1/accounts/bootstrap' && path !== '/v1/accounts/recover') return operatorWorker.fetch(request, env);
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'authorization, content-type', 'cache-control': 'private, no-store' };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const response = await operatorWorker.fetch(request, env);
    return new Response(response.body, { status: response.status, headers: { ...Object.fromEntries(response.headers), ...cors } });
  },
} satisfies ExportedHandler<Env>;
