import { env, runInDurableObject } from 'cloudflare:test';
import { http } from 'msw';
import { afterEach, expect, it, vi } from 'vitest';
import { controlFleetMachine } from '../src/application.js';
import { MACHINE_OPERATION_LEASE_MS, type FleetCatalogDO } from '../src/fleet-catalog.js';
import { SANDBOX_PROVIDER_DEADLINE_MS, controlCloudflareSandboxMachine } from '../src/sandbox-provisioner.js';
import { network } from './network.js';

const sandbox = { id: 'sandbox-a', label: 'Sandbox A', state: 'online' as const, rpcEndpoint: 'https://sandbox.example/rpc', kind: 'sandbox' as const, provider: 'cloudflare-sandbox' as const, notes: '', desiredState: 'online' as const, lifecycleRevision: 1, operationId: null, error: null };
function mockProvider(fetch: (action: string) => Promise<Response>) {
  network.use(http.all(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/provider/compute/*`, ({ request }) => fetch(new URL(request.url).pathname.split('/').at(-1) ?? '')));
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('fails a provider call that never answers at its deadline instead of hanging', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const reached = Promise.withResolvers<void>();
  const status = controlCloudflareSandboxMachine({ env, userId: env.ACCOUNT_ID, machineId: sandbox.id, action: 'status', service: { fetch: () => { reached.resolve(); return new Promise<Response>(() => {}); } } });
  const outcome = status.catch((error: unknown) => error);
  await reached.promise;
  await vi.advanceTimersByTimeAsync(SANDBOX_PROVIDER_DEADLINE_MS.status - 1);
  await vi.advanceTimersByTimeAsync(1);
  expect(await outcome).toMatchObject({ name: 'SandboxProviderTimeout', message: 'Cloudflare Sandbox status timed out after 30 s' });
});

it('records a hung checkpoint on the machine and ends the stop request, clearing its operation', async () => {
  const catalog = env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
  await catalog.putMachine(sandbox);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const preparing = Promise.withResolvers<void>();
  const actions: string[] = [];
  mockProvider(async action => {
    actions.push(action);
    if (action === 'prepare-replacement') { preparing.resolve(); return new Promise<Response>(() => {}); }
    if (action === 'cancel-replacement') return Response.json({ prepared: false });
    return Response.json({ status: 'ok', value: sandbox });
  });
  const stop = controlFleetMachine(env, env.ACCOUNT_ID, sandbox.id, 'sleep').catch((error: unknown) => error);
  await preparing.promise;
  expect(await catalog.getMachine(sandbox.id)).toMatchObject({ state: 'sleeping', operationId: expect.any(String) });
  await vi.advanceTimersByTimeAsync(SANDBOX_PROVIDER_DEADLINE_MS['prepare-replacement']);
  expect(await stop).toMatchObject({ message: 'Cloudflare Sandbox prepare-replacement timed out after 600 s' });
  expect(actions).toEqual(['status', 'prepare-replacement', 'cancel-replacement', 'status']);
  expect(await catalog.getMachine(sandbox.id)).toMatchObject({ state: 'online', desiredState: 'online', operationId: null, error: 'Cloudflare Sandbox prepare-replacement timed out after 600 s' });
});

it.each([
  {
    provider: 'reports it offline', response: () => Response.json({ status: 'ok', value: { ...sandbox, state: 'offline', desiredState: 'offline', rpcEndpoint: null } }), actions: ['status'],
    settled: { state: 'offline', desiredState: 'offline', rpcEndpoint: null, error: null },
  },
  {
    provider: 'reports it online', response: (action: string) => action === 'cancel-replacement' ? Response.json({ prepared: false }) : Response.json({ status: 'ok', value: sandbox }), actions: ['status', 'cancel-replacement'],
    settled: { state: 'online', desiredState: 'online', error: 'Stopping this machine did not finish within 20 minutes; it is still running and takes work again. Stop it again, or it stops on its own once idle.' },
  },
  {
    provider: 'is unreachable', response: () => Response.json({ status: 'error', error: 'Container is starting' }, { status: 503 }), actions: ['status'],
    settled: { state: 'error', desiredState: 'online', error: 'Machine stop operation timed out after 20 minutes; the provider could not be reached. Retry the action.' },
  },
])('settles a stop whose request died once its lease lapses, when the provider $provider', async ({ response, actions, settled }) => {
  const catalog = env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
  await catalog.putMachine(sandbox);
  // The request wrote its transition and then died (isolate evicted, client gone): nothing will ever finish it.
  const started = Date.now();
  await catalog.putMachine({ ...sandbox, state: 'sleeping', lifecycleRevision: 2, operationId: 'dead-request' });
  const deadline = await runInDurableObject(catalog, (_instance: FleetCatalogDO, state) => state.storage.sql.exec<{ timestamp: number }>("SELECT timestamp FROM fleet_alarms WHERE owner='operations'").one().timestamp);
  expect(deadline - started).toBeGreaterThanOrEqual(MACHINE_OPERATION_LEASE_MS);
  const called: string[] = [];
  mockProvider(async action => { called.push(action); return response(action); });
  vi.spyOn(Date, 'now').mockReturnValue(deadline - 1);
  await runInDurableObject(catalog, (instance: FleetCatalogDO) => instance.alarm());
  expect(await catalog.getMachine(sandbox.id)).toMatchObject({ state: 'sleeping', operationId: 'dead-request' });
  vi.spyOn(Date, 'now').mockReturnValue(deadline);
  await runInDurableObject(catalog, (instance: FleetCatalogDO) => instance.alarm());
  expect(await catalog.getMachine(sandbox.id)).toMatchObject({ ...settled, operationId: null });
  expect(called).toEqual(actions);
  expect(await runInDurableObject(catalog, (_instance: FleetCatalogDO, storage) => storage.storage.sql.exec("SELECT owner FROM fleet_alarms WHERE owner='operations'").toArray())).toEqual([]);
});

it('settles on its own a stop an earlier release left timed out, as the provider reports it now, once', async () => {
  const catalog = env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
  // As a customer account's machines were left: the expiry recorded the provider's state and kept online intent.
  const stuck = (id: string, state: 'offline' | 'online') => ({ ...sandbox, id, label: id, state, rpcEndpoint: state === 'online' ? sandbox.rpcEndpoint : null, lifecycleRevision: 3, error: `Machine stop operation timed out after 20 minutes; the provider reports it ${state}. Retry the action.` });
  await catalog.putMachine(stuck('sandbox-off', 'offline'));
  await catalog.putMachine(stuck('sandbox-on', 'online'));
  await catalog.putMachine({ ...sandbox, id: 'sandbox-other', label: 'Other', state: 'error', error: 'Cloudflare Sandbox resume failed with 500' });
  await runInDurableObject(catalog, async (_instance: FleetCatalogDO, state) => { await state.storage.delete('stop-timeouts-resettled'); });
  const called: string[] = [];
  network.use(http.all(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/provider/compute/*`, ({ request }) => {
    const [machineId = '', action = ''] = new URL(request.url).pathname.split('/').slice(-2);
    called.push(`${machineId} ${action}`);
    if (action === 'cancel-replacement') return Response.json({ prepared: false });
    const machine = stuck(machineId, machineId === 'sandbox-off' ? 'offline' : 'online');
    return Response.json({ status: 'ok', value: { ...machine, desiredState: machine.state } });
  }));
  await runInDurableObject(catalog, (_instance: FleetCatalogDO, state) => { state.abort('restart'); }).catch(() => undefined);
  const restarted = env.FLEET_CATALOG.get(catalog.id);

  // The next alarm settles both; the object's own alarm may run it first.
  await runInDurableObject(restarted, (instance: FleetCatalogDO) => instance.alarm());
  expect(await restarted.getMachine('sandbox-off')).toMatchObject({ state: 'offline', desiredState: 'offline', operationId: null, error: null });
  expect(await restarted.getMachine('sandbox-on')).toMatchObject({ state: 'online', desiredState: 'online', operationId: null, error: 'Stopping this machine did not finish within 20 minutes; it is still running and takes work again. Stop it again, or it stops on its own once idle.' });
  expect(await restarted.getMachine('sandbox-other')).toMatchObject({ state: 'error', operationId: null, error: 'Cloudflare Sandbox resume failed with 500' });
  expect(called).toContain('sandbox-on cancel-replacement');
  expect(called.every(call => !call.startsWith('sandbox-other'))).toBe(true);

  // Settled once: a later start reopens nothing.
  const revision = (await restarted.getMachine('sandbox-on'))?.lifecycleRevision;
  await runInDurableObject(restarted, (_instance: FleetCatalogDO, state) => { state.abort('restart'); }).catch(() => undefined);
  expect(await env.FLEET_CATALOG.get(catalog.id).getMachine('sandbox-on')).toMatchObject({ lifecycleRevision: revision, operationId: null });
});

it('keeps the lease of a transition that is still the current operation and drops it once the operation finishes', async () => {
  const catalog = env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
  await catalog.putMachine({ ...sandbox, state: 'resuming', operationId: 'live-request' });
  const lease = () => runInDurableObject(catalog, (_instance: FleetCatalogDO, state) => state.storage.sql.exec<{ operation_id: string; deadline_at: number }>('SELECT operation_id,deadline_at FROM machine_operations').toArray());
  const [first] = await lease();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  await catalog.putMachine({ ...sandbox, state: 'resuming', lifecycleRevision: 2, operationId: 'live-request' });
  expect(await lease()).toEqual([first]);
  await catalog.putMachine({ ...sandbox, lifecycleRevision: 3 });
  expect(await lease()).toEqual([]);
});
