/**
 * What a GitSpace account needs from whatever runs it, beyond its bindings. `platformHost` is GitSpace's platform
 * Worker, reached at `PLATFORM_URL` (through `PLATFORM_SERVICE` when bound) with `PLATFORM_TOKEN`.
 */
import { platformDeployResponseSchema, type PlatformDeployRequest, type ReleaseStatus } from '@gitspace/protocol/deployment';
import type { CreditReserveRequest, CreditSettleRequest } from '@gitspace/protocol/credits';
import { WORKER_VERSION } from './storage-quarantine.js';
import type { WorkerVersion } from './tenant-releases.js';

/** A Worker swap as the account records it: applied, or failed with the host's reason, and the startup Cloudflare
 * measured at its upload (null when the host reported none). */
export interface WorkerSwap {
  status: ReleaseStatus;
  error: string | null;
  startupTimeMs: number | null;
}

/** The parts an account host may provide. */
export interface AccountHost {
  /** The account's control state (the platform's `/state` JSON, unparsed). */
  state?: { read(signal: AbortSignal): Promise<unknown> };
  /** The Worker the host runs for this account, and swaps of it to a release. */
  releases?: {
    workerVersion(userId: string): Promise<WorkerVersion>;
    swap(body: PlatformDeployRequest & { accountId: string }): Promise<WorkerSwap>;
  };
  /** The sandbox provider as a fetcher. */
  compute?: Pick<Fetcher, 'fetch'>;
  /** The credits ledger: the view, holds and settles, as the host's raw responses. */
  credits?: {
    view(signal: AbortSignal): Promise<Response>;
    reserve(request: CreditReserveRequest, signal: AbortSignal): Promise<Response>;
    settle(request: CreditSettleRequest, signal: AbortSignal): Promise<Response>;
  };
  /** The bearer the host presents on `/__platform/*` requests to this account. */
  inbound?: { token: string };
}

/** A host that provides every part. */
export type PlatformHost = Required<AccountHost>;

function platformFetch(env: Env, path: string, init?: RequestInit): Promise<Response> {
  const target = new URL(`/__platform/tenants/${encodeURIComponent(env.TENANT_ID)}${path}`, env.PLATFORM_URL);
  const request = new Request(target, {
    ...init,
    headers: { authorization: `Bearer ${env.PLATFORM_TOKEN}`, ...(init?.body ? { 'content-type': 'application/json' } : {}) },
    redirect: 'manual',
  });
  return env.PLATFORM_SERVICE ? env.PLATFORM_SERVICE.fetch(request) : fetch(request);
}

async function platformJson(env: Env, path: string, init?: RequestInit): Promise<unknown> {
  const response = await platformFetch(env, path, init);
  if (!response.ok) throw new Error(`Platform request failed (${response.status}): ${(await response.text()).slice(0, 512)}`);
  return await response.json();
}

function isDeploymentState(value: unknown): value is { deployment: { active: string | null; startupTimeMs?: number | null } } {
  return typeof value === 'object' && value !== null && 'deployment' in value;
}

/** GitSpace's platform Worker as the account's host. */
export function platformHost(env: Env): PlatformHost {
  return {
    state: { read: (signal) => platformJson(env, '/state', { signal }) },
    releases: {
      /** The Worker the platform records for this tenant; a channel version has no release sha. A platform that
       * predates startup reporting sends no `startupTimeMs`. */
      async workerVersion(userId) {
        if (userId !== env.ACCOUNT_ID) throw new Error('Tenant identity does not match');
        const state = await platformJson(env, '/state');
        if (!isDeploymentState(state)) throw new Error('Platform /state carries no deployment');
        const version = state.deployment.active;
        return { sha: version === 'channel' || version?.startsWith('channel:') ? null : version, version, startupTimeMs: state.deployment.startupTimeMs ?? null };
      },
      /** Asks the platform to swap this account's Worker to a release (`/deploy`); only a healthy swap of it is applied. */
      async swap(body) {
        try {
          const response = await platformFetch(env, '/deploy', { method: 'POST', body: JSON.stringify(body) });
          if (!response.ok) return { status: 'failed', error: `Platform /deploy failed with HTTP ${response.status}: ${(await response.text()).slice(0, 512)}`, startupTimeMs: null };
          const result = platformDeployResponseSchema.parse(await response.json());
          const startupTimeMs = result.startupTimeMs ?? null;
          if (result.revertedTo !== null) return { status: 'failed', error: `Platform reverted to ${result.revertedTo}: ${result.sha} did not pass its health probe`, startupTimeMs };
          if (!result.healthy) return { status: 'failed', error: `Platform reported ${result.sha} unhealthy`, startupTimeMs };
          return { status: 'applied', error: null, startupTimeMs };
        } catch (error) {
          return { status: 'failed', error: error instanceof Error ? error.message : 'Platform /deploy failed', startupTimeMs: null };
        }
      },
    },
    /** The platform binds the request to its stored tenant identity, not caller headers. */
    compute: {
      async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        const request = new Request(input, init);
        const original = new URL(request.url);
        const url = new URL(`/__platform/tenants/${encodeURIComponent(env.TENANT_ID)}/provider/compute${original.pathname}${original.search}`, env.PLATFORM_URL);
        const headers = new Headers(request.headers);
        headers.set('x-gitspace-provider-token', env.PLATFORM_TOKEN);
        headers.delete('host');
        return (env.PLATFORM_SERVICE ?? { fetch }).fetch(new Request(url, { method: request.method, headers, body: request.body, signal: request.signal, redirect: 'manual' }));
      },
    },
    credits: {
      view: (signal) => platformFetch(env, '/credits', { signal }),
      reserve: (request, signal) => platformFetch(env, '/credits/reserve', { method: 'POST', body: JSON.stringify(request), signal }),
      settle: (request, signal) => platformFetch(env, '/credits/settle', { method: 'POST', body: JSON.stringify(request), signal }),
    },
    inbound: { token: env.PLATFORM_TOKEN },
  };
}

/** The host this account runs under: the platform. */
export function accountHost(env: Env): PlatformHost {
  return platformHost(env);
}

/** The Worker the host runs for this account; with no `releases`, the Worker running this code. */
export function runningWorkerVersion(host: AccountHost, userId: string): Promise<WorkerVersion> {
  if (host.releases) return host.releases.workerVersion(userId);
  return Promise.resolve({ sha: WORKER_VERSION ?? null, version: WORKER_VERSION ?? null, startupTimeMs: null });
}
