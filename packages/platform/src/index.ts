import { accountUrl, domainsFromSettings, handleOfAccountHostname, handleOfRelayHostname, relayUrl, siteUrl, type GitSpaceDomains } from '@gitspace/protocol-environment/domains';
import { credentialProtocolBase64 } from '@gitspace/protocol/credential-vault';
import { verifyRelayAuthorization } from '@gitspace/protocol/relay';
import { PlatformStorageActionSchema, platformObjectStorage } from './storage-quarantine.js';
import { runStorageWatchdog } from './storage-watchdog.js';
import { sendSpendDigestIfDue } from './spend-digest.js';
import { reconcileGatewayLogs } from './gateway-reconcile.js';

/** `wrangler.jsonc` cron of the storage watchdog, the spend digest and Gateway reconciliation; the other cron is the daily usage report. */
const STORAGE_WATCHDOG_CRON = '*/10 * * * *';
import { legacyPlatformDeployRequestSchema, platformDeployRequestSchema, platformRevertRequestSchema, tenantIdSchema, workerStartupWarning } from '@gitspace/protocol/deployment';
import { CloudflareR2PlatformClient } from './storage-provider.js';
import { CreditLedgerDO, isCreditLedgerRecord } from './credit-ledger.js';
import { deployTenantWorker, type DeployResult } from './deployer.js';
import { TenantControlDO } from './tenant-control.js';
import { deliverTenantMail } from './tenant-mail.js';
import { invokeCompute } from './compute-provider.js';
import { fetchUsageReport, usageReportKey, usageReportSchema, usageReportScripts, usageSpikes, utcDate, utcDayWindow, HOURLY_SPIKE_FLOORS, SPIKE_FLOORS, SPIKE_RATIO, type UsageReport } from './usage-report.js';

import { CreditReserveRequestSchema, CreditSettleRequestSchema, type CreditsOffer } from '@gitspace/protocol/credits';
import { z } from 'zod';
export { CreditLedgerDO } from './credit-ledger.js';
export { TenantDeploymentsDO } from './tenant-deployments.js';
export { TenantControlDO } from './tenant-control.js';

const CREDIT_ADMIN_PATH = /^\/__platform\/credits\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/u;
const TOKEN_ADMIN_PATH = /^\/__platform\/admin\/tenants\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\/token$/u;
const TENANT_DEPLOY_PATH = /^\/__platform\/tenants\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\/(deploy|revert)$/u;
const TENANT_BOOTSTRAP_PATH = /^\/__platform\/bootstrap\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/u;
const OPERATOR_TENANT_PATH = /^\/__platform\/operator\/tenants\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/u;
const OPERATOR_TENANT_ACCESS_PATH = /^\/__platform\/operator\/tenants\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\/access$/u;
const OPERATOR_DEPLOY_PATH = /^\/__platform\/operator\/tenants\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\/(deploy|revert)$/u;

interface TenantDispatchTarget {
  tenant: string;
  service: boolean;
}

/** The tenant a hostname of the install dispatches to: a hosted service (`<name>--<workspace>--<tenant>-srv`), a relay
 * (`relayHostname`) or an account (`<handle>.<account>`); null for any other host. */
function tenantFromHostname(hostname: string, domains: GitSpaceDomains): TenantDispatchTarget | null {
  const host = hostname.toLowerCase();
  for (const domain of new Set([domains.service, domains.account])) {
    if (!host.endsWith(`.${domain}`)) continue;
    const service = /^.+--.+--([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)-srv$/u.exec(host.slice(0, -(domain.length + 1)));
    if (service) return tenantIdSchema.safeParse(service[1]).success ? { tenant: service[1]!, service: true } : null;
  }
  const handle = handleOfRelayHostname(domains, host) ?? handleOfAccountHostname(domains, host);
  return handle !== null && tenantIdSchema.safeParse(handle).success ? { tenant: handle, service: false } : null;
}

/**
 * Labels of the account domain that reach this Worker through the zone's wildcard route but are not tenants: `www` goes
 * to the site at the apex. (`api.<account domain>` and `platform.<account domain>` have their own routes and custom
 * domains on the operator Worker, so they never arrive here.)
 */
const PLATFORM_RESERVED_ACCOUNT_LABELS = new Set(['www']);

/** Sends a reserved platform hostname to the platform's own site for the zone; null for a tenant hostname. */
function canonicalPlatformRedirect(url: URL, domains: GitSpaceDomains): Response | null {
  const label = handleOfAccountHostname(domains, url.hostname);
  if (label === null || !PLATFORM_RESERVED_ACCOUNT_LABELS.has(label)) return null;
  return Response.redirect(new URL(`${url.pathname}${url.search}`, siteUrl(domains)).toString(), 308);
}

function platformError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}


/** Signed admin request (ed25519 over method target) + single-use nonce per tenant; null when authorized. */
async function authorizeAdmin(request: Request, env: Env, tenant: string): Promise<Response | null> {
  const url = new URL(request.url);
  const target = `${url.pathname}${url.search}`;
  const authorization = verifyRelayAuthorization({
    header: request.headers.get('authorization'),
    signingPublicKey: env.ADMIN_PUBLIC_KEY,
    target,
    maxSkewMs: Number(env.ADMIN_AUTH_MAX_SKEW_MS),
  });
  if (authorization.status === 'error') return platformError(401, 'ADMIN_UNAUTHORIZED', authorization.error.message);

  const credits = env.CREDITS.getByName(tenant);
  if (!await credits.consumeAdminNonce(authorization.value.nonce, authorization.value.timestamp, Number(env.ADMIN_AUTH_MAX_SKEW_MS))) {
    return platformError(401, 'ADMIN_REPLAY', 'Administrative authorization was already used');
  }
  return null;
}
async function accountIdForRoot(rootPublicKey: string): Promise<string> {
  const key = credentialProtocolBase64.decode(rootPublicKey);
  if (key.byteLength !== 32) throw new Error('Tenant root key is invalid');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(key).buffer));
  return `u-${Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

async function deploymentAccess(env: Env, tenant: string): Promise<Response | null> {
  try {
    const control = await env.TENANT_CONTROL.getByName(tenant).get();
    if (control.status !== 'active') {
      return platformError(423, 'TENANT_UNAVAILABLE', 'Tenant is suspended or quarantined');
    }
    return null;
  } catch {
    return platformError(503, 'TENANT_AUTHORITY_UNAVAILABLE', 'Tenant authorization authority is unavailable');
  }
}
async function handleTenantBootstrap(request: Request, env: Env, tenant: string): Promise<Response> {
  if (request.method !== 'POST') return platformError(405, 'METHOD_NOT_ALLOWED', 'Tenant bootstrap supports POST');
  if (!env.PLATFORM_BOOTSTRAP_TOKEN || request.headers.get('authorization') !== 'Bearer ' + env.PLATFORM_BOOTSTRAP_TOKEN) return platformError(401, 'BOOTSTRAP_UNAUTHORIZED', 'Bootstrap authorization is required');
  if (!tenantIdSchema.safeParse(tenant).success) return platformError(400, 'INVALID_TENANT', 'Tenant name is invalid or reserved');
  try {
    const body = await request.json() as { rootPublicKey?: unknown };
    if (typeof body.rootPublicKey !== 'string') return platformError(400, 'INVALID_BOOTSTRAP', 'Root public key is required');
    const accountId = await accountIdForRoot(body.rootPublicKey);
    const blobBucket = 'gsp-relay-' + accountId;
    const denied = await deploymentAccess(env, tenant);
    if (denied) return denied;
    const deployments = env.DEPLOYMENTS.getByName(tenant);
    await deployments.configure(body.rootPublicKey, blobBucket);
    const storage = new CloudflareR2PlatformClient({ accountId: env.CF_ACCOUNT_ID, apiToken: env.R2_API_TOKEN, parentAccessKeyId: env.R2_PARENT_ACCESS_KEY_ID });
    await storage.ensureBucket({ bucketName: blobBucket });
    await deployments.providerToken();
    const current = await deployments.getState();
    const deployed: DeployResult = current.active ? { status: 'ok', value: { sha: current.active.sha, healthy: current.active.healthy, revertedTo: null, appliedMigrationTag: current.appliedMigrationTag, startupTimeMs: current.active.startupTimeMs } } : await deployments.deploy(tenant, { kind: 'bootstrap' }, null);
    if (deployed.status === 'error') return platformError(deployed.error.status, deployed.error.code, deployed.error.message);
    const domains = domainsFromSettings(env);
    const allowance = await applyDefaultAllowance(env, tenant);
    return Response.json({ tenant, relayUrl: relayUrl(domains, tenant), accountUrl: accountUrl(domains, tenant), deployment: deployed.value, allowance });
  } catch (error) { return platformError(409, 'TENANT_PROVISIONING_FAILED', error instanceof Error ? error.message : 'Tenant provisioning failed'); }
}

/** Ledger rows the operator tenant view lists, newest first. */
const OPERATOR_LEDGER_ROWS = 50;

/** The free allowance a new tenant starts with (`CREDIT_DEFAULT_ALLOWANCE_MICROS` a month); null when the var is 0 or unset. */
function defaultAllowance(env: Env): { amountMicros: number; period: 'month' } | null {
  const amountMicros = Number(env.CREDIT_DEFAULT_ALLOWANCE_MICROS ?? 0);
  return Number.isSafeInteger(amountMicros) && amountMicros > 0 ? { amountMicros, period: 'month' } : null;
}

/**
 * Sets the default allowance on a tenant that has none; a bootstrap retry keeps whatever the operator set since.
 * A failure is logged and answered as `failed`: the tenant stays provisioned, and the operator view flags the
 * missing allowance (`allowanceMissing`) with a Retry.
 */
async function applyDefaultAllowance(env: Env, tenant: string): Promise<'applied' | 'kept' | 'none' | 'failed'> {
  const allowance = defaultAllowance(env);
  if (!allowance) return 'none';
  try {
    const credits = env.CREDITS.getByName(tenant);
    if ((await credits.view()).allowance) return 'kept';
    const result = await credits.setAllowance({ amountMicros: allowance.amountMicros, period: allowance.period, source: 'default' });
    if (result.status === 'error') throw new Error(result.error.message);
    return 'applied';
  } catch (error) {
    console.error(JSON.stringify({ event: 'default-allowance-failed', tenant, reason: error instanceof Error ? error.message : String(error) }));
    return 'failed';
  }
}


async function handleCreditAdmin(request: Request, env: Env, tenant: string): Promise<Response> {
  const unauthorized = await authorizeAdmin(request, env, tenant);
  if (unauthorized) return unauthorized;
  const credits = env.CREDITS.getByName(tenant);

  if (request.method === 'GET') {
    return Response.json({ account: await credits.getAccount(), ledger: await credits.listLedger() });
  }
  if (request.method !== 'POST') return platformError(405, 'METHOD_NOT_ALLOWED', 'Credit admin supports GET and POST');

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return platformError(400, 'INVALID_ADMIN_REQUEST', 'Administrative request must be JSON');
  }
  if (!body || typeof body !== 'object' || !('action' in body) || typeof body.action !== 'string') {
    return platformError(400, 'INVALID_ADMIN_REQUEST', 'Administrative action is required');
  }

  if (body.action === 'configure') {
    if (!('balanceMicros' in body) || !('riskReserveMicros' in body)
      || typeof body.balanceMicros !== 'number' || typeof body.riskReserveMicros !== 'number') {
      return platformError(400, 'INVALID_ADMIN_REQUEST', 'Configure requires numeric balanceMicros and riskReserveMicros');
    }
    return Response.json(await credits.configure({
      balanceMicros: body.balanceMicros,
      riskReserveMicros: body.riskReserveMicros,
    }));
  }
  if (body.action === 'usage') {
    if (!('record' in body) || !isCreditLedgerRecord(body.record)) {
      return platformError(400, 'INVALID_ADMIN_REQUEST', 'Usage ledger record is malformed');
    }
    return Response.json(await credits.applyUsage(body.record));
  }
  if (body.action === 'quarantine') {
    if (!('reason' in body) || typeof body.reason !== 'string') {
      return platformError(400, 'INVALID_ADMIN_REQUEST', 'Quarantine requires a reason');
    }
    return Response.json(await credits.quarantine(body.reason));
  }
  return await applyCreditAction(credits, body, 'admin')
    ?? platformError(400, 'INVALID_ADMIN_REQUEST', `Unknown credit action ${body.action}`);
}

const creditGrantSchema = z.object({
  action: z.literal('grant'),
  id: z.string().min(1).max(200),
  amountMicros: z.number().int().positive(),
  reason: z.string().min(1).max(500),
  grantedBy: z.string().min(1).max(320),
});
const creditAllowanceSchema = z.object({
  action: z.literal('allowance'),
  amountMicros: z.number().int().nonnegative(),
  period: z.enum(['week', 'month']),
  source: z.string().regex(/^(?:operator|invite:[A-Za-z0-9_-]{1,100})$/u).default('operator'),
});
const capMicros = z.number().int().nonnegative().nullable().default(null);
const creditCapsSchema = z.object({ action: z.literal('caps'), monthMicros: capMicros, weekMicros: capMicros, chatDayMicros: capMicros });

/**
 * The ledger actions the signed admin route and the operator route share: `grant`, `allowance` and `caps`. A null cap
 * falls back to the platform default. Null when `body.action` is none of them.
 */
async function applyCreditAction(credits: DurableObjectStub<CreditLedgerDO>, body: { action?: unknown }, actor: 'admin' | 'operator'): Promise<Response | null> {
  const code = actor === 'admin' ? 'INVALID_ADMIN_REQUEST' : 'INVALID_OPERATOR_ACTION';
  if (body.action === 'grant') {
    const grant = creditGrantSchema.safeParse(body);
    if (!grant.success) return platformError(400, code, 'Grant requires id, positive integer amountMicros, reason and grantedBy');
    return Response.json(await credits.grant({ id: grant.data.id, amountMicros: grant.data.amountMicros, reason: grant.data.reason, grantedBy: grant.data.grantedBy }));
  }
  if (body.action === 'allowance') {
    const allowance = creditAllowanceSchema.safeParse(body);
    if (!allowance.success) return platformError(400, code, 'Allowance requires integer amountMicros and a week or month period');
    return Response.json(await credits.setAllowance({ amountMicros: allowance.data.amountMicros, period: allowance.data.period, source: allowance.data.source }));
  }
  if (body.action === 'caps') {
    const caps = creditCapsSchema.safeParse(body);
    if (!caps.success) return platformError(400, code, 'Caps are integer micros or null');
    return Response.json(await credits.setCaps({ monthMicros: caps.data.monthMicros, weekMicros: caps.data.weekMicros, chatDayMicros: caps.data.chatDayMicros, updatedBy: actor }));
  }
  return null;
}

/** The credits offer in `/state`: only with a gateway id and a ledger that is configured or has an allowance. */
async function creditsOffer(env: Env, tenant: string): Promise<CreditsOffer | null> {
  if (!env.AI_GATEWAY_ID) return null;
  const view = await env.CREDITS.getByName(tenant).view();
  return view.account || view.allowance ? { gateway: env.AI_GATEWAY_ID } : null;
}

/** Mints (or rotates) the bearer token the tenant worker presents to `/deploy` and `/revert`; shown once. */
async function handleTokenAdmin(request: Request, env: Env, tenant: string): Promise<Response> {
  if (request.method !== 'POST') return platformError(405, 'METHOD_NOT_ALLOWED', 'Token admin supports POST');
  const unauthorized = await authorizeAdmin(request, env, tenant);
  if (unauthorized) return unauthorized;

  let appliedMigrationTag: string | null | undefined;
  if (request.headers.get('content-length') !== '0' && request.headers.get('content-type')?.includes('application/json')) {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return platformError(400, 'INVALID_ADMIN_REQUEST', 'Administrative request must be JSON');
    }
    if (body && typeof body === 'object' && 'appliedMigrationTag' in body) {
      if (body.appliedMigrationTag !== null && typeof body.appliedMigrationTag !== 'string') {
        return platformError(400, 'INVALID_ADMIN_REQUEST', 'appliedMigrationTag must be a string or null');
      }
      appliedMigrationTag = body.appliedMigrationTag;
    }
  }

  const deployments = env.DEPLOYMENTS.getByName(tenant);
  const token = await deployments.rotateToken();
  const state = appliedMigrationTag === undefined
    ? await deployments.getState()
    : await deployments.setAppliedMigrationTag(appliedMigrationTag);
  return Response.json({ token, appliedMigrationTag: state.appliedMigrationTag, active: state.active?.sha ?? null });
}

/** Account for dispatched requests without making credit availability an access policy. */
async function meterDispatch(env: Env, tenant: string): Promise<void> {
  try {
    const credits = env.CREDITS.getByName(tenant);
    const account = await credits.getAccount();
    if (account.status === 'error') {
      if (account.error.code !== 'ACCOUNT_UNCONFIGURED') {
        console.error(JSON.stringify({ event: 'credit-settlement-failed', tenant, code: account.error.code }));
      }
      return;
    }
    const now = new Date().toISOString();
    const applied = await credits.applyUsage({
      id: `dispatch:${crypto.randomUUID()}`,
      resource: 'worker-request',
      quantity: '1',
      rateVersion: 'cloudflare-2026-08-27',
      debitMicros: Number(env.DISPATCH_SETTLEMENT_MICROS),
      windowStart: now,
      windowEnd: now,
      createdAt: now,
    });
    if (applied.status === 'error') console.error(JSON.stringify({ event: 'credit-settlement-failed', tenant, code: applied.error.code }));
  } catch (error) {
    console.error(JSON.stringify({ event: 'credit-settlement-failed', tenant, message: error instanceof Error ? error.message : String(error) }));
  }
}

/** Tenant-authenticated worker swap: `deploy` a staged release or `revert` to the previous release / our channel. The
 * swap runs in the tenant's deployment object and finishes (metered) even when this request's caller leaves. */
async function handleTenantDeployment(request: Request, env: Env, tenant: string, action: 'deploy' | 'revert', operator = false): Promise<Response> {
  if (request.method !== 'POST') return platformError(405, 'METHOD_NOT_ALLOWED', 'Tenant deployment supports POST');
  if (operator) {
    if (!env.PLATFORM_BOOTSTRAP_TOKEN || request.headers.get('authorization') !== `Bearer ${env.PLATFORM_BOOTSTRAP_TOKEN}`) {
      return platformError(401, 'OPERATOR_UNAUTHORIZED', 'Platform operator authorization is required');
    }
  } else {
    const bearer = /^Bearer (\S+)$/u.exec(request.headers.get('authorization') ?? '');
    if (!bearer || !await env.DEPLOYMENTS.getByName(tenant).verifyToken(bearer[1]!)) {
      return platformError(401, 'TENANT_UNAUTHORIZED', 'Tenant deployment token is missing or invalid');
    }
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return platformError(400, 'INVALID_DEPLOY_REQUEST', 'Deployment request must be JSON');
  }

  // The root-key binding is immutable and survives deploys/reverts. Neither a
  // tenant path nor an operator-supplied account id can select another account's data.
  const config = await env.DEPLOYMENTS.getByName(tenant).tenantConfig();
  if (!config) return platformError(409, 'TENANT_UNPROVISIONED', 'Tenant has no account binding');
  const accountId = await accountIdForRoot(config.rootPublicKey);
  if (operator && (!body || typeof body !== 'object' || !('accountId' in body) || body.accountId !== accountId)) {
    return platformError(403, 'TENANT_ACCOUNT_MISMATCH', 'Deployment account does not own this tenant');
  }
  const denied = await deploymentAccess(env, tenant);
  if (denied) return denied;
  let result: DeployResult;
  if (action === 'deploy') {
    // LEGACY(single-bundle releases): tenants on a release from before module releases still send `bundleKey`.
    const parsed = platformDeployRequestSchema.or(legacyPlatformDeployRequestSchema).safeParse(body);
    if (!parsed.success) return platformError(400, 'INVALID_DEPLOY_REQUEST', parsed.error.message);
    const key = 'manifestKey' in parsed.data ? parsed.data.manifestKey : parsed.data.bundleKey;
    if (!key.startsWith(`users/${accountId}/`) || key.split('/').some((part) => !part || part === '.' || part === '..' || part.includes('\\'))) {
      return platformError(403, 'BUNDLE_ACCOUNT_MISMATCH', 'Worker release does not belong to this account');
    }
    result = await deployTenantWorker(env, tenant, parsed.data);
  } else {
    const parsed = platformRevertRequestSchema.safeParse(body);
    if (!parsed.success) return platformError(400, 'INVALID_DEPLOY_REQUEST', parsed.error.message);
    const { operationId, ...revert } = parsed.data;
    result = await env.DEPLOYMENTS.getByName(tenant).deploy(tenant, { kind: 'revert', request: revert }, operationId ?? null);
  }
  if (result.status === 'error') return platformError(result.error.status, result.error.code, result.error.message);
  return Response.json(result.value);
}

async function handleOperatorTenant(request: Request, env: Env, tenant: string, accessOnly = false): Promise<Response> {
  if (!env.PLATFORM_BOOTSTRAP_TOKEN || request.headers.get('authorization') !== `Bearer ${env.PLATFORM_BOOTSTRAP_TOKEN}`) {
    return platformError(401, 'OPERATOR_UNAUTHORIZED', 'Platform operator authorization is required');
  }
  if (accessOnly) {
    if (request.method !== 'GET') return platformError(405, 'METHOD_NOT_ALLOWED', 'Platform operator tenant access supports GET');
    try {
      return Response.json({ control: await env.TENANT_CONTROL.getByName(tenant).get() }, { headers: { 'cache-control': 'private, no-store' } });
    } catch {
      return platformError(503, 'TENANT_AUTHORITY_UNAVAILABLE', 'Tenant authorization authority is unavailable');
    }
  }
  const control = env.TENANT_CONTROL.getByName(tenant);
  const credits = env.CREDITS.getByName(tenant);
  const deployments = env.DEPLOYMENTS.getByName(tenant);
  if (request.method === 'GET') {
    const [controlState, creditAccount, usage, deploymentState, creditsView, grants, ledger] = await Promise.all([
      control.get(),
      credits.getAccount(),
      credits.usageSummary(),
      deployments.getState(),
      credits.view(),
      credits.listGrants(),
      credits.listLedger(OPERATOR_LEDGER_ROWS),
    ]);
    const allowance = defaultAllowance(env);
    return Response.json({
      control: controlState,
      credits: creditAccount.status === 'ok' ? creditAccount.value : null,
      creditsView,
      grants,
      ledger,
      allowanceMissing: allowance !== null && creditsView.allowance === null,
      defaultAllowance: allowance,
      usage,
      deployment: {
        active: deploymentState.active?.sha ?? null,
        uploadedAt: deploymentState.active?.uploadedAt ?? null,
        appliedMigrationTag: deploymentState.appliedMigrationTag,
        startupTimeMs: deploymentState.active?.startupTimeMs ?? null,
        startupWarning: workerStartupWarning(deploymentState.active?.startupTimeMs ?? null),
      },
    }, { headers: { 'cache-control': 'private, no-store' } });
  }
  if (request.method !== 'POST') return platformError(405, 'METHOD_NOT_ALLOWED', 'Platform operator tenant control supports GET and POST');
  let body: { action?: unknown; reason?: unknown };
  try {
    body = await request.json() as { action?: unknown; reason?: unknown };
  } catch {
    return platformError(400, 'INVALID_OPERATOR_ACTION', 'Tenant control request must be JSON');
  }
  const reason = typeof body.reason === 'string' ? body.reason : null;
  if (body.action === 'suspend') {
    return Response.json({ control: await control.set({ status: 'suspended', reason: reason ?? 'Suspended by operator' }) });
  }
  if (body.action === 'quarantine') {
    const creditAccount = await credits.getAccount();
    if (creditAccount.status === 'ok') await credits.quarantine(reason ?? 'Quarantined by operator');
    return Response.json({ control: await control.set({ status: 'quarantined', reason: reason ?? 'Quarantined by operator' }) });
  }
  if (body.action === 'restore') {
    const previous = await control.get();
    const creditAccount = await credits.getAccount();
    if (previous.status === 'quarantined' && creditAccount.status === 'ok') await credits.resume();
    return Response.json({ control: await control.set({ status: 'active', reason: null }) });
  }
  const creditAction = await applyCreditAction(credits, body, 'operator');
  if (creditAction) return creditAction;
  return platformError(400, 'INVALID_OPERATOR_ACTION', 'Tenant action must be suspend, quarantine, restore, grant, allowance, or caps');
}



async function handleTenantResource(request: Request, env: Env, tenant: string, path: string): Promise<Response> {
  const deployments = env.DEPLOYMENTS.getByName(tenant);
  const token = path.startsWith('/provider/') ? request.headers.get('x-gitspace-provider-token') : /^Bearer (\S+)$/u.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!token || !await deployments.verifyToken(token)) return platformError(401, 'TENANT_UNAUTHORIZED', 'Tenant resource token is invalid');
  const denied = await deploymentAccess(env, tenant);
  if (denied) return denied;
  const config = await deployments.tenantConfig();
  if (!config) return platformError(409, 'TENANT_UNPROVISIONED', 'Tenant resource namespace is missing');
  const operation = /^\/operations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u.exec(path);
  if (operation && request.method === 'GET') {
    // Waits while the swap still runs: the caller that started it may have left without its answer.
    const result = await deployments.operation(operation[1]!);
    if (!result) return platformError(404, 'OPERATION_NOT_FOUND', 'No deployment was started under this operation id');
    if (result.status === 'error') return platformError(result.error.status, result.error.code, result.error.message);
    return Response.json(result.value);
  }
  if (path === '/state' && request.method === 'GET') {
    const [control, deployment, credits] = await Promise.all([env.TENANT_CONTROL.getByName(tenant).get(), deployments.getState(), creditsOffer(env, tenant)]);
    return Response.json({ control, deployment: { active: deployment.active?.sha ?? null, startupTimeMs: deployment.active?.startupTimeMs ?? null }, ...(credits ? { credits } : {}) }, { headers: { 'cache-control': 'private, no-store' } });
  }
  if (path === '/credits' && request.method === 'GET') {
    return Response.json(await env.CREDITS.getByName(tenant).view(), { headers: { 'cache-control': 'private, no-store' } });
  }
  if (path === '/credits/reserve' && request.method === 'POST') {
    const body = CreditReserveRequestSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) return platformError(400, 'INVALID_CREDIT_REQUEST', 'Credit reservation is malformed');
    return Response.json(await env.CREDITS.getByName(tenant).reserve(body.data));
  }
  if (path === '/credits/settle' && request.method === 'POST') {
    const body = CreditSettleRequestSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) return platformError(400, 'INVALID_CREDIT_REQUEST', 'Credit settle is malformed');
    const settled = await env.CREDITS.getByName(tenant).settle(body.data);
    if (settled.status === 'error') return platformError(409, settled.error.code, settled.error.message);
    return Response.json(settled.value);
  }
  if (path === '/storage' && request.method === 'GET') return Response.json({ bucket: config.blobBucket, endpoint: 'https://' + env.CF_ACCOUNT_ID + '.r2.cloudflarestorage.com', region: 'auto' });
  if (path === '/storage/credentials' && request.method === 'POST') {
    try {
      const body = await request.json() as { prefixes?: unknown; ttlSeconds?: unknown; permission?: unknown };
      if (!Array.isArray(body.prefixes) || !body.prefixes.every((value): value is string => typeof value === 'string') || body.prefixes.length > 100) return platformError(400, 'INVALID_STORAGE_SCOPE', 'Storage prefixes are invalid');
      if (body.permission !== undefined && body.permission !== 'object-read-only' && body.permission !== 'object-read-write') return platformError(400, 'INVALID_STORAGE_PERMISSION', 'Storage permission is invalid');
      const client = new CloudflareR2PlatformClient({ accountId: env.CF_ACCOUNT_ID, apiToken: env.R2_API_TOKEN, parentAccessKeyId: env.R2_PARENT_ACCESS_KEY_ID });
      const credentials = await client.mintTemporaryCredentials({ bucketName: config.blobBucket, prefixes: body.prefixes, ttlSeconds: Number(body.ttlSeconds ?? 3600), permission: body.permission });
      return Response.json(credentials, { headers: { 'cache-control': 'private, no-store' } });
    } catch (error) { return platformError(400, 'STORAGE_CREDENTIALS_FAILED', error instanceof Error ? error.message : 'Storage credentials failed'); }
  }
  if (path.startsWith('/provider/compute/')) {
    const userId = await accountIdForRoot(config.rootPublicKey);
    const headers = new Headers(request.headers);
    headers.delete('x-gitspace-provider-token');
    headers.set('x-gitspace-user-id', userId);
    headers.delete('host');
    const url = new URL(request.url);
    const computePath = path.slice('/provider/compute'.length);
    const rpcMachine = request.method === 'POST' ? /^\/v1\/sandboxes\/(sandbox-[a-z0-9-]{1,64})\/rpc$/u.exec(computePath)?.[1] : undefined;
    if (rpcMachine) {
      // Machine RPC streams (terminal output, events) are forwarded here, not through the tenant object: an AbortSignal
      // cannot cross Durable Object RPC, so a stream proxied there keeps the sandbox call alive after the caller leaves.
      const target = await deployments.computeRpcTarget(tenant, userId, rpcMachine);
      try {
        return await invokeCompute(env, userId, target, computePath + url.search, { method: 'POST', headers, body: request.body, signal: request.signal });
      } catch (error) {
        return platformError(409, 'COMPUTE_OPERATION_FAILED', error instanceof Error ? error.message : 'Provider operation failed');
      }
    }
    return deployments.compute(tenant, userId, new Request('https://compute.internal' + computePath + url.search, { method: request.method, headers, body: request.body, redirect: 'manual' }));
  }
  return platformError(404, 'RESOURCE_NOT_FOUND', 'Tenant resource route does not exist');
}

/**
 * Inspects, quarantines or resumes one of the platform's own Durable Objects (signed admin request). The admin nonce is
 * not consumed: it lives in `CreditLedgerDO`, which may be the quarantined object; replaying a resume changes nothing.
 */
async function handleStorageAdmin(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const authorization = verifyRelayAuthorization({
    header: request.headers.get('authorization'), signingPublicKey: env.ADMIN_PUBLIC_KEY,
    target: `${url.pathname}${url.search}`, maxSkewMs: Number(env.ADMIN_AUTH_MAX_SKEW_MS),
  });
  if (authorization.status === 'error') return platformError(401, 'ADMIN_UNAUTHORIZED', authorization.error.message);
  const input = PlatformStorageActionSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return platformError(400, 'INVALID_STORAGE_ACTION', 'Expected { objectId, action, reason? }');
  const status = await platformObjectStorage(env, input.data);
  return status ? Response.json(status) : platformError(404, 'OBJECT_NOT_FOUND', 'No platform Durable Object has that id');
}

/** Stored report for `date`, or null when absent or written by an incompatible version. */
async function storedUsageReport(env: Env, script: string, date: string): Promise<UsageReport | null> {
  const object = await env.RELEASES.get(usageReportKey(script, date));
  if (!object) return null;
  const parsed = usageReportSchema.safeParse(await object.json());
  return parsed.success ? parsed.data : null;
}

/**
 * Daily usage report of the previous UTC day per `USAGE_REPORT_SCRIPTS` entry, stored in R2 and logged so a runaway
 * loop alerts within a day. Failures are logged, never thrown: a cron retry would only repeat the same queries.
 */
async function reportUsage(env: Env, scheduledTime: number): Promise<void> {
  if (!env.CF_ANALYTICS_TOKEN) {
    console.error(JSON.stringify({ event: 'usage-report-unconfigured', message: 'CF_ANALYTICS_TOKEN secret is not set' }));
    return;
  }
  const date = utcDate(scheduledTime, -1);
  const previousDate = utcDate(scheduledTime, -2);
  for (const script of usageReportScripts(env.USAGE_REPORT_SCRIPTS)) {
    try {
      const request = { accountId: env.CF_ACCOUNT_ID, script, analyticsToken: env.CF_ANALYTICS_TOKEN, namespaceToken: env.CF_API_TOKEN };
      const [report, previous] = await Promise.all([
        fetchUsageReport({ ...request, window: utcDayWindow(date) }),
        storedUsageReport(env, script, previousDate).then((stored) => stored ?? fetchUsageReport({ ...request, window: utcDayWindow(previousDate) })),
      ]);
      const spikes = usageSpikes(report, previous);
      await env.RELEASES.put(usageReportKey(script, date), JSON.stringify({ ...report, spikes }), { httpMetadata: { contentType: 'application/json' } });
      // Hourly series stay in R2; the log line carries the totals only.
      const namespaces = report.namespaces.map(({ hourly: _hourly, ...namespace }) => namespace);
      console.log(JSON.stringify({
        event: 'usage-report', date, ...report, namespaces, previousWindow: previous.window, spikes: spikes.length,
        spikeRatio: SPIKE_RATIO, spikeFloors: SPIKE_FLOORS, hourlySpikeFloors: HOURLY_SPIKE_FLOORS,
      }));
      for (const spike of spikes) console.error(JSON.stringify({ event: 'usage-report-spike', date, ...spike }));
    } catch (error) {
      console.error(JSON.stringify({ event: 'usage-report-failed', script, date, message: error instanceof Error ? error.message : String(error) }));
    }
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/__platform/health') return Response.json({ status: 'ok' });
    if (url.pathname === '/__platform/admin/storage' && request.method === 'POST') return handleStorageAdmin(request, env);

    const resource = /^\/__platform\/tenants\/([a-z0-9-]+)(\/(?:state|storage|provider|machine-release|operations|credits)(?:\/.*)?)$/u.exec(url.pathname);
    if (resource && tenantIdSchema.safeParse(resource[1]).success) return handleTenantResource(request, env, resource[1]!, resource[2]!);
    const adminMatch = CREDIT_ADMIN_PATH.exec(url.pathname);
    if (adminMatch) return handleCreditAdmin(request, env, adminMatch[1]!);
    const tokenMatch = TOKEN_ADMIN_PATH.exec(url.pathname);
    if (tokenMatch) return handleTokenAdmin(request, env, tokenMatch[1]!);
    const bootstrapMatch = TENANT_BOOTSTRAP_PATH.exec(url.pathname);
    if (bootstrapMatch) return handleTenantBootstrap(request, env, bootstrapMatch[1]!);
    const deployMatch = TENANT_DEPLOY_PATH.exec(url.pathname);
    if (deployMatch) return handleTenantDeployment(request, env, deployMatch[1]!, deployMatch[2] === 'deploy' ? 'deploy' : 'revert');
    const operatorDeployMatch = OPERATOR_DEPLOY_PATH.exec(url.pathname);
    if (operatorDeployMatch) return handleTenantDeployment(request, env, operatorDeployMatch[1]!, operatorDeployMatch[2] === 'deploy' ? 'deploy' : 'revert', true);
    const operatorAccessMatch = OPERATOR_TENANT_ACCESS_PATH.exec(url.pathname);
    if (operatorAccessMatch) return handleOperatorTenant(request, env, operatorAccessMatch[1]!, true);
    const operatorTenantMatch = OPERATOR_TENANT_PATH.exec(url.pathname);
    if (operatorTenantMatch) return handleOperatorTenant(request, env, operatorTenantMatch[1]!);

    const domains = domainsFromSettings(env);
    const canonical = canonicalPlatformRedirect(url, domains);
    if (canonical) return canonical;

    const target = tenantFromHostname(url.hostname, domains);
    if (!target) return platformError(404, 'TENANT_NOT_FOUND', 'Tenant hostname is not registered');
    const tenant = target.tenant;
    try {
      const tenantControlState = await env.TENANT_CONTROL.getByName(tenant).get();
      if (tenantControlState.status !== 'active') {
        return platformError(423, `TENANT_${tenantControlState.status.toUpperCase()}`, tenantControlState.reason ?? `Tenant is ${tenantControlState.status}`);
      }
    } catch {
      return platformError(503, 'TENANT_AUTHORITY_UNAVAILABLE', 'Tenant authorization authority is unavailable');
    }

    let response: Response;
    try {
      const userWorker = request.headers.get('upgrade')?.toLowerCase() === 'websocket'
        ? env.DISPATCHER.get(`${env.DISPATCH_NAMESPACE}-tenant-${tenant}`)
        : env.DISPATCHER.get(`${env.DISPATCH_NAMESPACE}-tenant-${tenant}`, {}, { limits: { cpuMs: Number(env.DEFAULT_CPU_MS), subRequests: Number(env.DEFAULT_SUBREQUESTS) } });
      const headers = new Headers(request.headers);
      headers.delete('x-gitspace-provider-token');
      headers.delete('x-gitspace-tenant');
      response = await userWorker.fetch(new Request(request, { headers }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ event: 'tenant-dispatch-failed', tenant, hostname: url.hostname, path: url.pathname, message }));
      response = message.startsWith('Worker not found')
        ? platformError(404, 'RELAY_NOT_DEPLOYED', 'Tenant relay is not deployed')
        : platformError(502, 'RELAY_DISPATCH_FAILED', 'Tenant relay dispatch failed');
    }

    ctx.waitUntil(meterDispatch(env, tenant));
    return response;
  },

  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    await deliverTenantMail(message, env);
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    if (controller.cron === STORAGE_WATCHDOG_CRON) {
      await runStorageWatchdog(env, controller.scheduledTime);
      await sendSpendDigestIfDue(env, controller.scheduledTime);
      await reconcileGatewayLogs(env, controller.scheduledTime);
    }
    else await reportUsage(env, controller.scheduledTime);
  },
} satisfies ExportedHandler<Env>;
