import { env, runInDurableObject } from 'cloudflare:test';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, test } from 'vitest';
import { createServerClient, serverRpc } from 'result-rpc/server';
import { creditRefusalSentence } from '@gitspace/protocol/credits';
import type { GitSpaceRpcContext } from '@gitspace/protocol/rpc-contract';
import { INSTALL_UPGRADES_SENTENCE, RELEASES_INSTALL_MANAGED } from '@gitspace/protocol/deployment';
import worker from '../src/index.js';
import { backToDefault, launchPublishedRelease, proxyAccountMachineRpc, readTenantDeployment } from '../src/application.js';
import { creditsCloudProcedures } from '../src/account-provider-rpc.js';
import { accountCreditMeter } from '../src/gitspace-credits.js';
import { accountHost, directCompute, INSTALL_IMAGE_ONLY } from '../src/host.js';
import { WORKER_VERSION } from '../src/storage-quarantine.js';
import type { FleetMachineDefinition } from '../src/fleet-catalog.js';
import { network } from './network.js';

/** This project binds no `PLATFORM_TOKEN` (`vitest.config.ts`), so every account object here runs under the direct host. */

const IMAGE = `registry.example/gitspace/sandbox@sha256:${'a'.repeat(64)}`;
const OTHER_IMAGE = `registry.example/gitspace/sandbox@sha256:${'b'.repeat(64)}`;
const OPERATION = '0b7c3d4e-5f60-4a1b-8c2d-3e4f5a6b7c8d';

/** Every request the account sends to the network; a direct install sends none to a platform. */
let outbound: string[] = [];
beforeEach(() => {
  outbound = [];
  network.use(http.all('*', ({ request }) => {
    outbound.push(request.url);
    return new HttpResponse(null, { status: 599 });
  }));
});

/** One request as the sandbox Worker receives it. */
interface Received { url: string; method: string; headers: Record<string, string>; body: string | null; signal: AbortSignal }

/** The install's sandbox Worker: records each request and names `IMAGE` as its image. */
function sandboxWorker(): { env: Env & { SANDBOX: Fetcher }; received: Received[] } {
  const received: Received[] = [];
  const SANDBOX: Fetcher = {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const request = new Request(input, init);
      received.push({ url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body: request.body ? await request.text() : null, signal: request.signal });
      if (new URL(request.url).pathname === '/v1/images/default') return Response.json({ status: 'ok', value: { image: IMAGE } });
      return Response.json({ status: 'ok', value: null });
    },
    connect: () => { throw new Error('unused'); },
  };
  return { env: { ...env, SANDBOX }, received };
}

async function answer(response: Response): Promise<{ status: number; body: unknown }> {
  return { status: response.status, body: await response.json() };
}

describe('the direct host', () => {
  test('is chosen with no PLATFORM_TOKEN: no state, releases, credits or inbound, and no compute without SANDBOX', () => {
    expect(env.PLATFORM_TOKEN).toBeUndefined();
    expect(accountHost(env)).toEqual({ compute: undefined });
    expect(accountHost(sandboxWorker().env).compute).toBeDefined();
  });

  test('authorizes the account as active with no fetch and nothing stored, and makes no credits offer', async () => {
    const state = env.ACCOUNT_STATE.getByName('account');
    const before = Date.now();
    const authorization = await state.authorization(env.ACCOUNT_ID);
    expect(authorization).toMatchObject({ status: 'active' });
    if (authorization.status !== 'active') throw new Error('not active');
    expect(authorization.checkedAt).toBeGreaterThanOrEqual(before);
    expect(authorization.expiresAt).toBeGreaterThan(authorization.refreshAt);
    expect(await state.authorization('u-someone-else')).toEqual({ status: 'blocked' });
    expect(await state.creditsOffer()).toBeNull();
    await runInDurableObject(state, async (_instance, objectState) => {
      expect(await objectState.storage.get('platform-authority')).toBeUndefined();
    });
    expect(outbound).toEqual([]);
  });

  test('offers no GitSpace credits: the view is not offered and a GitSpace attempt is refused unsent', async () => {
    const notOffered = creditRefusalSentence({ kind: 'not-offered' });
    const client = createServerClient(serverRpc.context<GitSpaceRpcContext>().router({ credits: creditsCloudProcedures(env) }), { context: {} });
    expect(await client.credits.view({})).toMatchObject({ status: 'ok', value: { offered: false, reason: notOffered, view: null } });
    await expect(accountCreditMeter(env, null).reserve({ id: 'hold-1', model: 'claude-haiku-5-5', amountMicros: 1_000 })).rejects.toThrow(notOffered);
    expect(outbound).toEqual([]);
  });

  test('reports this Worker as what runs, with no platform record, and that it upgrades by deploying', async () => {
    const status = await readTenantDeployment(env, env.ACCOUNT_ID);
    expect(status.current.worker).toEqual({ sha: WORKER_VERSION ?? null, version: WORKER_VERSION ?? null });
    expect(status.current).not.toHaveProperty('platformWorker');
    expect(status.upgrades).toBe('install');
    expect(outbound).toEqual([]);
  });

  test.each([
    { name: 'Back to default', run: () => backToDefault(env, env.ACCOUNT_ID) },
    { name: 'a published release', run: () => launchPublishedRelease(env, env.ACCOUNT_ID, 'v1.0.0') },
  ])('refuses $name with RELEASES_INSTALL_MANAGED before reading the channel or changing anything', async ({ run }) => {
    await expect(run()).rejects.toMatchObject({ code: RELEASES_INSTALL_MANAGED, message: INSTALL_UPGRADES_SENTENCE });
    expect((await readTenantDeployment(env, env.ACCOUNT_ID)).launch).toBeNull();
    expect(outbound).toEqual([]);
  });

  test.each([
    { name: 'storage', url: 'https://tenant.test/__platform/storage', method: 'POST' },
    { name: 'objects', url: 'https://tenant.test/__platform/objects/users/missing', method: 'GET' },
  ])('answers the platform $name route as not found, whatever the bearer', async ({ url, method }) => {
    for (const authorization of ['Bearer undefined', 'Bearer ', 'Bearer test-platform-token']) {
      const response = await worker.fetch(new Request(url, { method, headers: { authorization }, body: method === 'POST' ? '{}' : undefined }), env);
      expect(await answer(response)).toEqual({ status: 404, body: { error: { code: 'NOT_FOUND', message: 'Platform route not found' } } });
    }
  });
});

describe('directCompute', () => {
  test('sends a request as the account, without the provider token, the image incarnation or the host', async () => {
    const { env: bound, received } = sandboxWorker();
    const response = await directCompute(bound).fetch(new Request('https://anywhere.test/v1/sandboxes?probe=1', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-gitspace-user-id': 'u-someone-else', 'x-gitspace-provider-token': 'must-not-leak', 'x-gitspace-image-incarnation': OPERATION, host: 'anywhere.test', 'x-gitspace-request-id': 'r-1' },
      body: '{"machineId":"sandbox-a"}',
    }));
    expect(response.status).toBe(200);
    expect(received.map(({ signal: _signal, ...request }) => request)).toEqual([{
      url: 'https://sandbox.internal/v1/sandboxes?probe=1', method: 'POST',
      headers: { 'content-type': 'application/json', 'x-gitspace-user-id': env.ACCOUNT_ID, 'x-gitspace-request-id': 'r-1' },
      body: '{"machineId":"sandbox-a"}',
    }]);
  });

  test.each(['/_image/preflight', '/v1/sandboxes/sandbox-a/_image/transfer'])('refuses the private route %s unsent', async (path) => {
    const { env: bound, received } = sandboxWorker();
    expect(await answer(await directCompute(bound).fetch(new Request(`https://sandbox.internal${path}`, { method: 'POST' }))))
      .toEqual({ status: 403, body: { status: 'error', error: { code: 'COMPUTE_ROUTE_PRIVATE', message: 'Provider transfer route is private' } } });
    expect(received).toEqual([]);
  });

  test('refuses a method other than POST, except machine RPC', async () => {
    const { env: bound, received } = sandboxWorker();
    expect((await directCompute(bound).fetch(new Request('https://sandbox.internal/v1/sandboxes/sandbox-a/status'))).status).toBe(405);
    expect(received).toEqual([]);
    expect((await directCompute(bound).fetch(new Request('https://sandbox.internal/v1/sandboxes/sandbox-a/rpc'))).status).toBe(200);
    expect(received.map((request) => `${request.method} ${request.url}`)).toEqual(['GET https://sandbox.internal/v1/sandboxes/sandbox-a/rpc']);
  });

  const images = [
    { name: 'prepare', path: '/v1/images/prepare', same: { image: IMAGE }, other: { image: OTHER_IMAGE }, value: { image: IMAGE, deploymentId: 'install' } },
    { name: 'switch', path: '/v1/sandboxes/sandbox-a/image', same: { image: IMAGE, operationId: OPERATION }, other: { image: OTHER_IMAGE, operationId: OPERATION }, value: { image: IMAGE, operationId: OPERATION } },
  ];

  test.each(images)('accepts $name to the install\'s image, read from the sandbox Worker', async ({ path, same, value }) => {
    const { env: bound, received } = sandboxWorker();
    expect(await answer(await directCompute(bound).fetch(new Request(`https://sandbox.internal${path}`, { method: 'POST', body: JSON.stringify(same) }))))
      .toEqual({ status: 200, body: { status: 'ok', value } });
    expect(received.map(({ url, method, headers, body }) => ({ url, method, headers, body }))).toEqual([
      { url: 'https://sandbox.internal/v1/images/default', method: 'POST', headers: { 'x-gitspace-user-id': env.ACCOUNT_ID }, body: null },
    ]);
  });

  test.each(images)('refuses $name to another image', async ({ path, other }) => {
    const { env: bound } = sandboxWorker();
    expect(await answer(await directCompute(bound).fetch(new Request(`https://sandbox.internal${path}`, { method: 'POST', body: JSON.stringify(other) }))))
      .toEqual({ status: 409, body: { status: 'error', error: { code: 'COMPUTE_IMAGE_UNSUPPORTED', message: INSTALL_IMAGE_ONLY } } });
  });
});

describe('machine RPC under the direct host', () => {
  test('reaches the sandbox Worker as the account and keeps the caller\'s abort signal', async () => {
    const { env: bound, received } = sandboxWorker();
    const machine: FleetMachineDefinition = {
      id: 'sandbox-a', label: 'Cloudflare a', state: 'online', rpcEndpoint: null, kind: 'sandbox', provider: 'cloudflare-sandbox',
      notes: '', desiredState: 'online', lifecycleRevision: 1, operationId: null, error: null,
    };
    const caller = new AbortController();
    const response = await proxyAccountMachineRpc(new Request('https://test.gitspace.sh/v1/machines/sandbox-a/rpc', {
      method: 'POST', headers: { 'x-gitspace-provider-token': 'must-not-leak' }, body: 'frame', signal: caller.signal,
    }), bound, env.ACCOUNT_ID, machine);
    expect(response.status).toBe(200);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ url: 'https://sandbox.internal/v1/sandboxes/sandbox-a/rpc', method: 'POST', body: 'frame' });
    expect(received[0]?.headers['x-gitspace-user-id']).toBe(env.ACCOUNT_ID);
    expect(received[0]?.headers).not.toHaveProperty('x-gitspace-provider-token');
    expect(received[0]?.signal.aborted).toBe(false);
    caller.abort();
    expect(received[0]?.signal.aborted).toBe(true);
  });
});
