/**
 * What a GitSpace account needs from whatever runs it, beyond its bindings. `platformHost` is GitSpace's platform
 * Worker, reached at `PLATFORM_URL` (through `PLATFORM_SERVICE` when bound) with `PLATFORM_TOKEN`. `directHost` is a
 * direct install: no platform, and the install's own sandbox Worker (`SANDBOX`) for cloud machines when bound.
 */
import { z } from 'zod';
import { cloudImageReferenceSchema } from '@gitspace/protocol/cloud-image';
import { INSTALL_UPGRADES_SENTENCE, platformDeployResponseSchema, RELEASES_INSTALL_MANAGED, type AccountUpgrades, type PlatformDeployRequest, type ReleaseStatus, type ReleaseTarget } from '@gitspace/protocol/deployment';
import type { CreditReserveRequest, CreditSettleRequest } from '@gitspace/protocol/credits';
import { WORKER_VERSION } from './storage-quarantine.js';
import type { WorkerVersion } from './tenant-releases.js';

/** A Worker swap as the account records it: applied, or failed with the host's reason, and the startup Cloudflare
 * measured at its upload (null when the host reported none). */
export interface WorkerSwap {
  status: ReleaseStatus;
  error: string | null;
  startupTimeMs: number | null;
  /** The release the host left running when neither this Worker nor the one from before passed its health check. */
  runs?: string;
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

/** An account environment with the platform's URL and token bound. */
export type PlatformEnv = Env & { PLATFORM_URL: string; PLATFORM_TOKEN: string };

function platformBound(env: Env): env is PlatformEnv {
  return Boolean(env.PLATFORM_URL) && Boolean(env.PLATFORM_TOKEN);
}

function platformFetch(env: PlatformEnv, path: string, init?: RequestInit): Promise<Response> {
  const target = new URL(`/__platform/tenants/${encodeURIComponent(env.TENANT_ID)}${path}`, env.PLATFORM_URL);
  const request = new Request(target, {
    ...init,
    headers: { authorization: `Bearer ${env.PLATFORM_TOKEN}`, ...(init?.body ? { 'content-type': 'application/json' } : {}) },
    redirect: 'manual',
  });
  return env.PLATFORM_SERVICE ? env.PLATFORM_SERVICE.fetch(request) : fetch(request);
}

/** The pause before asking again for a swap Cloudflare refused for startup CPU. */
const STARTUP_RETRY_DELAY_MS = 2_000;

/** The platform's error body for a non-OK `/deploy`. */
const platformErrorSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

/** Whether a `/deploy` error body is Cloudflare refusing the upload because the script's startup exceeded its CPU limit. */
function isStartupRejection(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  const body = platformErrorSchema.safeParse(parsed);
  return body.success && body.data.error.code === 'UPLOAD_REJECTED' && /\b10021\b/.test(body.data.error.message);
}

/** One POST `/deploy`, and whether it failed as Cloudflare's startup CPU rejection. */
async function deployOnce(env: PlatformEnv, body: PlatformDeployRequest & { accountId: string }): Promise<{ swap: WorkerSwap; startupRejected: boolean }> {
  try {
    const response = await platformFetch(env, '/deploy', { method: 'POST', body: JSON.stringify(body) });
    if (!response.ok) {
      const text = await response.text();
      return { swap: { status: 'failed', error: `Platform /deploy failed with HTTP ${response.status}: ${text.slice(0, 512)}`, startupTimeMs: null }, startupRejected: isStartupRejection(text) };
    }
    const result = platformDeployResponseSchema.parse(await response.json());
    const startupTimeMs = result.startupTimeMs ?? null;
    if (result.revertedTo !== null) return { swap: { status: 'failed', error: `Platform reverted to ${result.revertedTo}: ${result.sha} did not pass its health probe`, startupTimeMs }, startupRejected: false };
    if (!result.healthy) {
      const { sha, leftRunning } = result;
      const error = leftRunning === undefined ? `Platform reported ${sha} unhealthy`
        : leftRunning === sha ? `${sha} did not pass its health check, and the Worker from before could not be put back, so ${sha} is what runs now. Launch a release again`
          : `${sha} did not pass its health check, and neither did ${leftRunning}, which was put back. Launch a release again`;
      return { swap: { status: 'failed', error, startupTimeMs, ...(leftRunning === undefined ? {} : { runs: leftRunning }) }, startupRejected: false };
    }
    return { swap: { status: 'applied', error: null, startupTimeMs }, startupRejected: false };
  } catch (error) {
    return { swap: { status: 'failed', error: error instanceof Error ? error.message : 'Platform /deploy failed', startupTimeMs: null }, startupRejected: false };
  }
}

async function platformJson(env: PlatformEnv, path: string, init?: RequestInit): Promise<unknown> {
  const response = await platformFetch(env, path, init);
  if (!response.ok) throw new Error(`Platform request failed (${response.status}): ${(await response.text()).slice(0, 512)}`);
  return await response.json();
}

function isDeploymentState(value: unknown): value is { deployment: { active: string | null; startupTimeMs?: number | null } } {
  return typeof value === 'object' && value !== null && 'deployment' in value;
}

/** GitSpace's platform Worker as the account's host. */
export function platformHost(env: PlatformEnv): PlatformHost {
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
      /** Asks the platform to swap this account's Worker to a release (`/deploy`); only a healthy swap of it is applied.
       * A swap Cloudflare refused for startup CPU (10021) is asked once more: startup time varies by ±300 ms for one
       * bundle, and a refused upload leaves the platform's deployment unchanged. */
      async swap(body) {
        const first = await deployOnce(env, body);
        if (!first.startupRejected) return first.swap;
        console.warn(JSON.stringify({ event: 'worker_startup_retry', sha: body.sha, error: first.swap.error }));
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, STARTUP_RETRY_DELAY_MS);
        await promise;
        const second = await deployOnce(env, body);
        if (second.swap.status === 'applied') return second.swap;
        return { ...second.swap, error: `Both /deploy attempts failed. First: ${first.swap.error} Second: ${second.swap.error}` };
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

/** Why an account has no cloud machines: its host has no sandbox provider. */
export const NO_CLOUD_MACHINES = 'This install has no cloud machines: it binds no sandbox Worker (SANDBOX).';

/** A Worker or frontend launch refused by a direct install: it has no host to swap its Worker, and its Worker and
 * frontend come from its deploy. */
export class InstallManagedReleases extends Error {
  readonly code = RELEASES_INSTALL_MANAGED;
  constructor() { super(INSTALL_UPGRADES_SENTENCE); }
}

/** How the account upgrades: by launching releases its host swaps the Worker to, or as an install, by deploying. */
export function accountUpgrades(host: AccountHost): AccountUpgrades {
  return host.releases ? 'account' : 'install';
}

/** Whether `host` refuses a launch to `targets`: one with the Worker or the frontend, when the host swaps no Worker. A
 * machine-only launch touches no Worker and is never refused. */
export function installManaged(host: AccountHost, targets: readonly ReleaseTarget[]): boolean {
  return !host.releases && (targets.includes('worker') || targets.includes('frontend'));
}

/** Throws `InstallManagedReleases` when `host` refuses a launch to `targets` (`installManaged`). */
export function requireLaunchable(host: AccountHost, targets: readonly ReleaseTarget[]): void {
  if (installManaged(host, targets)) throw new InstallManagedReleases();
}

/** The refusal of a machine image other than the install's: an install changes its image by deploying. */
export const INSTALL_IMAGE_ONLY = 'This install runs one machine image, set by its deploy.';

const RPC_ROUTE = /^\/v1\/sandboxes\/[^/]+\/rpc$/u;
const IMAGE_ROUTE = /^\/v1\/sandboxes\/[^/]+\/image$/u;
const preparedImageSchema = z.object({ image: cloudImageReferenceSchema }).strict();
const imageSwitchSchema = z.object({ image: cloudImageReferenceSchema, operationId: z.string().uuid() }).strict();
const defaultImageSchema = z.object({ status: z.literal('ok'), value: z.object({ image: cloudImageReferenceSchema }) });

function computeError(code: string, message: string, status: number): Response {
  return Response.json({ status: 'error', error: { code, message } }, { status });
}

function sandboxBound(env: Env): env is Env & { SANDBOX: Fetcher } {
  return env.SANDBOX !== undefined;
}

/**
 * The install's sandbox Worker as the sandbox provider. Every request is the account's (`x-gitspace-user-id` is
 * `ACCOUNT_ID`), carries no provider token or image incarnation, and is a POST except machine RPC. The provider's
 * private `/_image/` routes are refused. The install runs the one image its sandbox Worker names
 * (`/v1/images/default`): preparing or switching to that image is answered here, and any other image is refused.
 * Everything else goes to the sandbox Worker unchanged, with the caller's abort signal.
 */
export function directCompute(env: Env & { SANDBOX: Fetcher }): Pick<Fetcher, 'fetch'> {
  return {
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const request = new Request(input, init);
      const { pathname, search } = new URL(request.url);
      if (pathname.includes('/_image/')) return computeError('COMPUTE_ROUTE_PRIVATE', 'Provider transfer route is private', 403);
      if (request.method !== 'POST' && !RPC_ROUTE.test(pathname)) return computeError('METHOD_NOT_ALLOWED', 'Compute operations require POST', 405);
      const prepare = pathname === '/v1/images/prepare';
      if (prepare || IMAGE_ROUTE.test(pathname)) {
        const body: unknown = await request.json().catch(() => null);
        const asked = prepare ? preparedImageSchema.safeParse(body) : imageSwitchSchema.safeParse(body);
        if (!asked.success) return computeError('COMPUTE_REQUEST_INVALID', 'Image request is invalid', 400);
        const answer = await env.SANDBOX.fetch(new Request('https://sandbox.internal/v1/images/default', {
          method: 'POST', headers: { 'x-gitspace-user-id': env.ACCOUNT_ID }, signal: request.signal, redirect: 'manual',
        }));
        if (!answer.ok) return answer;
        const deployed = defaultImageSchema.safeParse(await answer.json().catch(() => null));
        if (!deployed.success) return computeError('COMPUTE_OPERATION_FAILED', 'The sandbox Worker named no image', 502);
        if (deployed.data.value.image !== asked.data.image) return computeError('COMPUTE_IMAGE_UNSUPPORTED', INSTALL_IMAGE_ONLY, 409);
        return Response.json({ status: 'ok', value: prepare ? { image: asked.data.image, deploymentId: 'install' } : asked.data });
      }
      const headers = new Headers(request.headers);
      headers.set('x-gitspace-user-id', env.ACCOUNT_ID);
      headers.delete('x-gitspace-provider-token');
      headers.delete('x-gitspace-image-incarnation');
      headers.delete('host');
      return env.SANDBOX.fetch(new Request(`https://sandbox.internal${pathname}${search}`, {
        method: request.method, headers, body: request.body, signal: request.signal, redirect: 'manual',
      }));
    },
  };
}

/** A direct install: no outside state (the account is always active), no Worker swaps (it upgrades by deploy), no
 * credits ledger and no inbound platform routes. Its cloud machines are its sandbox Worker, when `SANDBOX` is bound. */
export function directHost(env: Env): AccountHost {
  return { compute: sandboxBound(env) ? directCompute(env) : undefined };
}

/** The host this account runs under, chosen by its bindings alone: the platform when `PLATFORM_URL` and
 * `PLATFORM_TOKEN` are both bound, else the direct host. */
export function accountHost(env: Env): AccountHost {
  return platformBound(env) ? platformHost(env) : directHost(env);
}

/** The host's sandbox provider; throws `NO_CLOUD_MACHINES` when it has none. */
export function hostCompute(env: Env): Pick<Fetcher, 'fetch'> {
  const compute = accountHost(env).compute;
  if (!compute) throw new Error(NO_CLOUD_MACHINES);
  return compute;
}

/** The Worker the host runs for this account; with no `releases`, the Worker running this code. */
export function runningWorkerVersion(host: AccountHost, userId: string): Promise<WorkerVersion> {
  if (host.releases) return host.releases.workerVersion(userId);
  return Promise.resolve({ sha: WORKER_VERSION ?? null, version: WORKER_VERSION ?? null, startupTimeMs: null });
}
