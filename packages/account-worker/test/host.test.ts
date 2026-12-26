import { env } from 'cloudflare:test';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { CreditSettleRequest } from '@gitspace/protocol/credits';
import type { PlatformDeployRequest } from '@gitspace/protocol/deployment';
import { accountHost, platformHost, runningWorkerVersion, type PlatformEnv, type PlatformHost } from '../src/host.js';
import { WORKER_VERSION } from '../src/storage-quarantine.js';

/** One request as the platform receives it. */
interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  redirect: string;
}

const TOKEN = 'platform-token-fixture';
const PLATFORM = 'https://platform.example';
const TENANT = 'tenant a';
const BASE = `${PLATFORM}/__platform/tenants/tenant%20a`;
const bearer = { authorization: `Bearer ${TOKEN}` };
const json = { ...bearer, 'content-type': 'application/json' };

const deploy: PlatformDeployRequest & { accountId: string } = {
  sha: 'release-sha', manifestKey: 'users/u-1/releases/release-sha/worker/manifest.json', manifestHash: `sha256:${'a'.repeat(64)}`,
  metadata: { mainModule: 'index.js', compatibilityDate: '2026-01-01', compatibilityFlags: [], durableObjects: [], resources: [], migrations: [] },
  accountId: env.ACCOUNT_ID,
};
const reserve = { id: 'hold-1', model: 'claude-haiku-5-5', service: 'chat' as const, workspaceId: 'ws-1', amountMicros: 950_000 };
const settle: CreditSettleRequest = { id: 'hold-1', model: 'claude-haiku-5-5', debitMicros: 1_320, usage: { input: 1_200, output: 300, cacheRead: 0, cacheWrite: 0 }, gatewayLogId: null, partial: false };

async function capture(request: Request, sent: Sent[]): Promise<Response> {
  sent.push({ url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body: request.body ? await request.text() : null, redirect: request.redirect });
  if (request.url.endsWith('/deploy')) return Response.json({ sha: 'release-sha', healthy: true, revertedTo: null, appliedMigrationTag: null, startupTimeMs: 12 });
  return Response.json({ control: { status: 'active' }, deployment: { active: 'release-sha' } });
}

/** The platform reached through `PLATFORM_SERVICE` when bound, else the global fetch. */
function platform(service: boolean): { host: PlatformHost; sent: Sent[]; viaFetch: Sent[] } {
  const sent: Sent[] = [];
  const viaFetch: Sent[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => capture(new Request(input, init), viaFetch));
  const bound: PlatformEnv = { ...env, TENANT_ID: TENANT, PLATFORM_URL: PLATFORM, PLATFORM_TOKEN: TOKEN };
  if (service) bound.PLATFORM_SERVICE = { fetch: (input: RequestInfo | URL, init?: RequestInit) => capture(new Request(input, init), sent), connect: () => { throw new Error('unused'); } };
  else Reflect.deleteProperty(bound, 'PLATFORM_SERVICE');
  return { host: platformHost(bound), sent, viaFetch };
}

const calls: { name: string; call: (host: PlatformHost) => Promise<unknown>; expected: Omit<Sent, 'redirect'> }[] = [
  { name: 'state', call: (host) => host.state.read(AbortSignal.timeout(5_000)), expected: { url: `${BASE}/state`, method: 'GET', headers: bearer, body: null } },
  { name: 'worker version', call: (host) => host.releases.workerVersion(env.ACCOUNT_ID), expected: { url: `${BASE}/state`, method: 'GET', headers: bearer, body: null } },
  { name: 'deploy', call: (host) => host.releases.swap(deploy), expected: { url: `${BASE}/deploy`, method: 'POST', headers: json, body: JSON.stringify(deploy) } },
  {
    name: 'compute',
    call: (host) => host.compute.fetch(new Request('https://sandbox.internal/v1/sandboxes/sandbox-a/start?x=1', { method: 'POST', headers: { 'content-type': 'application/json', 'x-gitspace-request-id': 'r-1', host: 'sandbox.internal' }, body: '{"a":1}' })),
    expected: { url: `${BASE}/provider/compute/v1/sandboxes/sandbox-a/start?x=1`, method: 'POST', headers: { 'content-type': 'application/json', 'x-gitspace-provider-token': TOKEN, 'x-gitspace-request-id': 'r-1' }, body: '{"a":1}' },
  },
  { name: 'credits view', call: (host) => host.credits.view(AbortSignal.timeout(5_000)), expected: { url: `${BASE}/credits`, method: 'GET', headers: bearer, body: null } },
  { name: 'credits reserve', call: (host) => host.credits.reserve(reserve, AbortSignal.timeout(5_000)), expected: { url: `${BASE}/credits/reserve`, method: 'POST', headers: json, body: JSON.stringify(reserve) } },
  { name: 'credits settle', call: (host) => host.credits.settle(settle, AbortSignal.timeout(5_000)), expected: { url: `${BASE}/credits/settle`, method: 'POST', headers: json, body: JSON.stringify(settle) } },
];

afterEach(() => { vi.restoreAllMocks(); });

describe('platformHost', () => {
  test.each(calls)('$name goes to PLATFORM_SERVICE when bound, with the platform bearer', async ({ call, expected }) => {
    const { host, sent, viaFetch } = platform(true);
    await call(host);
    expect(viaFetch).toEqual([]);
    expect(sent).toEqual([{ ...expected, redirect: 'manual' }]);
  });

  test.each(calls)('$name goes to the global fetch without PLATFORM_SERVICE', async ({ call, expected }) => {
    const { host, sent, viaFetch } = platform(false);
    await call(host);
    expect(sent).toEqual([]);
    expect(viaFetch).toEqual([{ ...expected, redirect: 'manual' }]);
  });

  test('a deploy answers the swap, and the worker version is the recorded deployment', async () => {
    const { host } = platform(true);
    expect(await host.releases.swap(deploy)).toEqual({ status: 'applied', error: null, startupTimeMs: 12 });
    expect(await runningWorkerVersion(host, env.ACCOUNT_ID)).toEqual({ sha: 'release-sha', version: 'release-sha', startupTimeMs: null });
    await expect(host.releases.workerVersion('u-someone-else')).rejects.toThrow('Tenant identity does not match');
  });

  describe('a swap Cloudflare refused for startup CPU', () => {
    const startupRejection = { error: { code: 'UPLOAD_REJECTED', message: 'Cloudflare rejected the script upload (HTTP 400): 10021: Error: Script startup exceeded CPU time limit.' } };
    const otherRejection = { error: { code: 'UPLOAD_REJECTED', message: 'Cloudflare rejected the script upload (HTTP 400): 10027: Script too large.' } };
    const applied = { sha: 'release-sha', healthy: true, revertedTo: null, appliedMigrationTag: null, startupTimeMs: 502 };

    /** A host whose platform answers each `/deploy` with the next of `answers`. */
    function answering(answers: Response[]): { host: PlatformHost; deploys: () => number } {
      let deploys = 0;
      const bound: PlatformEnv = { ...env, TENANT_ID: TENANT, PLATFORM_URL: PLATFORM, PLATFORM_TOKEN: TOKEN };
      bound.PLATFORM_SERVICE = {
        fetch: () => {
          const answer = answers[deploys++];
          if (!answer) throw new Error('unexpected /deploy');
          return Promise.resolve(answer);
        },
        connect: () => { throw new Error('unused'); },
      };
      return { host: platformHost(bound), deploys: () => deploys };
    }

    async function swapWithTimers(host: PlatformHost): Promise<unknown> {
      vi.useFakeTimers();
      try {
        const swapped = host.releases.swap(deploy);
        await vi.advanceTimersByTimeAsync(2_000);
        return await swapped;
      } finally {
        vi.useRealTimers();
      }
    }

    test('is asked once more, and the second answer is the swap', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { host, deploys } = answering([Response.json(startupRejection, { status: 502 }), Response.json(applied)]);
      expect(await swapWithTimers(host)).toEqual({ status: 'applied', error: null, startupTimeMs: 502 });
      expect(deploys()).toBe(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"event":"worker_startup_retry","sha":"release-sha"'));
    });

    test('another upload rejection is not asked again', async () => {
      const { host, deploys } = answering([Response.json(otherRejection, { status: 502 }), Response.json(applied)]);
      const swapped = await swapWithTimers(host);
      expect(swapped).toMatchObject({ status: 'failed', startupTimeMs: null });
      expect(deploys()).toBe(1);
    });

    test('refused twice, the swap fails naming both attempts', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { host, deploys } = answering([Response.json(startupRejection, { status: 502 }), Response.json(startupRejection, { status: 502 })]);
      const swapped = await swapWithTimers(host);
      expect(swapped).toMatchObject({ status: 'failed', startupTimeMs: null, error: expect.stringMatching(/^Both \/deploy attempts failed\. First: Platform \/deploy failed with HTTP 502: .*10021.* Second: Platform \/deploy failed with HTTP 502: .*10021/) });
      expect(deploys()).toBe(2);
    });
  });

  test('an unhealthy Worker the platform could not put back is named as what runs', async () => {
    const unhealthy = { sha: 'release-sha', healthy: false, revertedTo: null, appliedMigrationTag: null, startupTimeMs: 40 };
    const answer = async (body: Record<string, unknown>) => {
      const bound: PlatformEnv = { ...env, TENANT_ID: TENANT, PLATFORM_URL: PLATFORM, PLATFORM_TOKEN: TOKEN };
      bound.PLATFORM_SERVICE = { fetch: () => Promise.resolve(Response.json(body)), connect: () => { throw new Error('unused'); } };
      return platformHost(bound).releases.swap(deploy);
    };
    expect(await answer({ ...unhealthy, leftRunning: 'release-sha' })).toEqual({ status: 'failed', startupTimeMs: 40, runs: 'release-sha', error: 'release-sha did not pass its health check, and the Worker from before could not be put back, so release-sha is what runs now. Launch a release again' });
    expect(await answer({ ...unhealthy, leftRunning: 'before' })).toEqual({ status: 'failed', startupTimeMs: 40, runs: 'before', error: 'release-sha did not pass its health check, and neither did before, which was put back. Launch a release again' });
    // A platform that does not say.
    expect(await answer(unhealthy)).toEqual({ status: 'failed', startupTimeMs: 40, error: 'Platform reported release-sha unhealthy' });
  });

  test('inbound is the platform token', () => {
    expect(platform(true).host.inbound).toEqual({ token: TOKEN });
  });

  test('with no releases, the running worker version is this Worker', async () => {
    expect(await runningWorkerVersion({}, env.ACCOUNT_ID)).toEqual({ sha: WORKER_VERSION ?? null, version: WORKER_VERSION ?? null, startupTimeMs: null });
  });
});

/** The environment with exactly these platform bindings, and `SANDBOX` when `sandbox` is set. */
function bindings(url: string | undefined, token: string | undefined, sent: Sent[], sandbox: boolean): Env {
  const bound: Env = { ...env, PLATFORM_SERVICE: { fetch: (input: RequestInfo | URL, init?: RequestInit) => capture(new Request(input, init), sent), connect: () => { throw new Error('unused'); } } };
  Reflect.deleteProperty(bound, 'PLATFORM_URL');
  Reflect.deleteProperty(bound, 'PLATFORM_TOKEN');
  if (url !== undefined) bound.PLATFORM_URL = url;
  if (token !== undefined) bound.PLATFORM_TOKEN = token;
  if (sandbox) bound.SANDBOX = { fetch: (input: RequestInfo | URL, init?: RequestInit) => capture(new Request(input, init), sent), connect: () => { throw new Error('unused'); } };
  return bound;
}

const choices = [
  { name: 'URL and token bound', url: PLATFORM, token: TOKEN, platform: true },
  { name: 'no token', url: PLATFORM, token: undefined, platform: false },
  { name: 'an empty token', url: PLATFORM, token: '', platform: false },
  { name: 'no URL', url: undefined, token: TOKEN, platform: false },
  { name: 'an empty URL', url: '', token: TOKEN, platform: false },
  { name: 'neither bound', url: undefined, token: undefined, platform: false },
];

describe('accountHost', () => {
  test.each(choices)('with $name it is the platform host only when both are bound', async ({ url, token, platform: hosted }) => {
    for (const sandbox of [false, true]) {
      const sent: Sent[] = [];
      const host = accountHost(bindings(url, token, sent, sandbox));
      expect({ state: host.state !== undefined, releases: host.releases !== undefined, credits: host.credits !== undefined, inbound: host.inbound })
        .toEqual({ state: hosted, releases: hosted, credits: hosted, inbound: hosted ? { token: TOKEN } : undefined });
      // Compute is the platform's when hosted, the sandbox Worker when direct with `SANDBOX`, and absent otherwise.
      expect(host.compute !== undefined).toBe(hosted || sandbox);
      await host.compute?.fetch(new Request('https://sandbox.internal/v1/sandboxes/sandbox-a/status', { method: 'POST' }));
      expect(sent.map((request) => request.url)).toEqual(hosted ? [`${PLATFORM}/__platform/tenants/${env.TENANT_ID}/provider/compute/v1/sandboxes/sandbox-a/status`]
        : sandbox ? ['https://sandbox.internal/v1/sandboxes/sandbox-a/status'] : []);
    }
  });
});
