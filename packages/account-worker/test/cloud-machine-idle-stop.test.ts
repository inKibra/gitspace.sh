import { env, runInDurableObject } from 'cloudflare:test';
import { http } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { RuntimeAttachInputSchema } from '@gitspace/protocol-runtime';
import { AttachmentStore, type AttachmentServices } from '@gitspace/runtime-workspace-do';
import type { SpaceAuthorityRecord } from '@gitspace/protocol-workspace';
import { controlFleetMachine } from '../src/application.js';
import { CLOUD_MACHINE_AWAKE_TOLD_MS, CLOUD_MACHINE_IDLE_STOP_MS, MACHINE_PLACEMENT_READ_ATTEMPTS, type FleetCatalogDO } from '../src/fleet-catalog.js';
import * as LiveNotices from '../src/live-notices.js';
import { SpaceAuthorityDO } from '../src/index.js';
import { network } from './network.js';
import { tenantRootPrivateKey } from './setup.js';

const sandbox = { id: 'sandbox-a', label: 'Sandbox A', state: 'online' as const, rpcEndpoint: 'https://sandbox.example/rpc', kind: 'sandbox' as const, provider: 'cloudflare-sandbox' as const, notes: '', desiredState: 'online' as const, lifecycleRevision: 1, operationId: null, error: null };
const services: AttachmentServices = {
  seal: async () => 'test-sealed-execution-secret',
  open: async () => { throw new Error('This fixture does not recover execution secrets'); },
  dispatch: async () => { throw new Error('The idle stop must not dispatch tools'); },
};
const catalog = () => env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
const space = (workspaceId: string) => env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`);
// A workspace's runtime opens with the account's credential vault.
beforeEach(() => env.CREDENTIALS.getByName(env.ACCOUNT_ID).bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(tenantRootPrivateKey)), vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(55)) }));
afterEach(() => { vi.restoreAllMocks(); });

/** The provider answers each action for `sandbox` and records it. `refusal`: what the machine says instead of getting
 * ready to be stopped. */
function provider(refusal?: object): string[] {
  const actions: string[] = [];
  network.use(http.all(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/provider/compute/*`, ({ request }) => {
    const action = new URL(request.url).pathname.split('/').at(-1) ?? '';
    actions.push(action);
    if (action === 'prepare-replacement') return refusal === undefined ? Response.json({ prepared: true }) : Response.json({ error: refusal }, { status: 409 });
    if (action === 'cancel-replacement') return Response.json({ prepared: false });
    if (action === 'sleep') return Response.json({ status: 'ok', value: { ...sandbox, state: 'offline', desiredState: 'offline', rpcEndpoint: null, lifecycleRevision: 5 } });
    return Response.json({ status: 'ok', value: sandbox });
  }));
  return actions;
}

/** One project of the account holding `count` workspaces. */
async function workspaces(count: number) {
  const projectId = 'fleet-project';
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const project = await authority.bootstrap({ id: projectId, name: 'Fleet', repositoryReference: null, baseBranch: 'main', createdBy: 'test' });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await authority.setProjectLifecycle(project.revision, 'active'));
  const workspaceIds = Array.from({ length: count }, (_, index) => `fleet-workspace-${String(index).padStart(2, '0')}`);
  for (const workspaceId of workspaceIds) {
    await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: workspaceId, branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  }
  return { projectId, workspaceIds };
}

/** Attaches the machine the way `runtimeCacheAttachmentRequest` does: indexed in the fleet catalog, then written in the workspace. */
async function attach(projectId: string, workspaceId: string, machineId: string) {
  await catalog().attachMachineWorkspace(machineId, { projectId, workspaceId });
  await space(workspaceId).runtimeSnapshot({ projectId, workspaceId });
  await runInDurableObject(space(workspaceId), async (_instance, state) => {
    await new AttachmentStore(state.storage, services).attach(RuntimeAttachInputSchema.parse({ projectId, workspaceId, machineId, generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), true);
  });
}

/** A placement written by a release from before cloud workspaces: the workspace held by `machineId`. */
async function legacyPlacement(projectId: string, workspaceId: string, machineId: string | null, state: SpaceAuthorityRecord['state']) {
  const record: SpaceAuthorityRecord = { projectId, spaceId: workspaceId, state, machineId, generation: 1, revision: 1, checkpointRevision: 0, publishedRevision: 0, manifestKey: null, manifestHash: null, failures: { open: null, close: null }, resumeMachineId: null, updatedAt: new Date().toISOString() };
  await runInDurableObject(space(workspaceId), (_instance, storage) => {
    storage.storage.sql.exec('INSERT INTO space_authority(id,project_id,space_id,resume_machine_id,record_json) VALUES(1,?,?,NULL,?) ON CONFLICT(id) DO UPDATE SET record_json=excluded.record_json', projectId, workspaceId, JSON.stringify(record));
  });
}

/** A workspace whose placement record no longer parses, so every read of it fails. */
async function unreadable(projectId: string, workspaceId: string) {
  await runInDurableObject(space(workspaceId), (_instance, storage) => {
    storage.storage.sql.exec("INSERT INTO space_authority(id,project_id,space_id,resume_machine_id,record_json) VALUES(1,?,?,NULL,'not json') ON CONFLICT(id) DO UPDATE SET record_json=excluded.record_json", projectId, workspaceId);
  });
}
const unreadWorkspaces = (fleet = catalog()) => runInDurableObject(fleet, (_instance: FleetCatalogDO, state) =>
  state.storage.sql.exec<{ workspace_id: string }>('SELECT workspace_id FROM machine_placement_reads ORDER BY workspace_id').toArray().map(row => row.workspace_id));

/** Runs the catalog's alarm at the time its idle check is due; the workerd alarm, set for that time too, has not fired. */
async function idleCheck(fleet = catalog()) {
  const due = await runInDurableObject(fleet, (_instance: FleetCatalogDO, state) => state.storage.sql.exec<{ timestamp: number }>("SELECT timestamp FROM fleet_alarms WHERE owner='idle'").one().timestamp);
  const now = vi.spyOn(Date, 'now').mockReturnValue(Math.max(due, Date.now()));
  await runInDurableObject(fleet, (instance: FleetCatalogDO) => instance.alarm());
  now.mockRestore();
}
const idleSince = (fleet = catalog()) => runInDurableObject(fleet, (_instance: FleetCatalogDO, state) =>
  state.storage.sql.exec<{ idle_since: number }>('SELECT idle_since FROM machine_idle WHERE machine_id=?', sandbox.id).toArray()[0]?.idle_since);
/** The machine has been idle for the whole idle window. */
const idleLongEnough = (fleet = catalog()) => runInDurableObject(fleet, (_instance: FleetCatalogDO, state) => {
  state.storage.sql.exec('INSERT INTO machine_idle(machine_id,idle_since) VALUES(?,?) ON CONFLICT(machine_id) DO UPDATE SET idle_since=excluded.idle_since', sandbox.id, Date.now() - CLOUD_MACHINE_IDLE_STOP_MS);
});

/** The workspace objects these methods ran on: a workspace object also reads its own placement as it works. */
const objects = (...spies: Array<{ mock: { contexts: unknown[] } }>) => new Set(spies.flatMap(spy => spy.mock.contexts));

it('checks and stops an idle cloud machine through only the 2 of 50 workspaces it is attached to', async () => {
  const fleet = catalog();
  await fleet.putMachine(sandbox);
  const { projectId, workspaceIds } = await workspaces(50);
  // A live account built the catalog's one-time attachment index long ago.
  expect(await fleet.machineWorkspaces(sandbox.id)).toEqual([]);
  const placements = vi.spyOn(SpaceAuthorityDO.prototype, 'get');
  // The one-time placement index reads each workspace.
  expect(await fleet.machinePlacements(sandbox.id)).toEqual([]);
  expect(objects(placements).size).toBe(50);
  const attached = [workspaceIds[7]!, workspaceIds[41]!];
  for (const workspaceId of attached) await attach(projectId, workspaceId, sandbox.id);
  placements.mockClear();
  const attachments = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeMachineAttachments');
  const actions = provider();

  await idleCheck();
  expect(attachments).toHaveBeenCalledTimes(2);
  expect(await idleSince()).toBeUndefined();

  // Detached in both, their index rows kept: idle from this check on.
  for (const workspaceId of attached) {
    await runInDurableObject(space(workspaceId), (_instance, state) => {
      const store = new AttachmentStore(state.storage, services);
      for (const attachment of store.list()) store.detach(attachment);
    });
  }
  await idleCheck();
  expect(await idleSince()).toEqual(expect.any(Number));
  expect(actions).toEqual([]);
  await idleLongEnough();
  await idleCheck();

  expect(attachments).toHaveBeenCalledTimes(6);
  expect(objects(attachments, placements).size).toBe(2);
  expect(actions).toEqual(['status', 'prepare-replacement', 'sleep']);
  expect(await fleet.getMachine(sandbox.id)).toMatchObject({ state: 'offline', desiredState: 'offline', operationId: null, error: null });
});

it('builds the placement index 20 workspaces per idle check and stops nothing until it is built', async () => {
  const fleet = catalog();
  await fleet.putMachine(sandbox);
  await workspaces(45);
  const placements = vi.spyOn(SpaceAuthorityDO.prototype, 'get');
  const actions = provider();
  await idleLongEnough();

  await idleCheck();
  expect(objects(placements).size).toBe(20);
  expect(await fleet.getMachine(sandbox.id)).toMatchObject({ state: 'online', error: 'Idle stop is paused while GitSpace checks this team\'s workspaces for work held on its machines: 25 workspaces left to check.' });
  await idleCheck();
  expect(objects(placements).size).toBe(40);
  expect(actions).toEqual([]);
  expect(await idleSince()).toEqual(expect.any(Number));
  await idleCheck();
  expect(objects(placements).size).toBe(45);
  expect(actions).toEqual(['status', 'prepare-replacement', 'sleep']);
});

it('keeps a cloud machine running while a workspace it holds is open, and stops it once that closes', async () => {
  const fleet = catalog();
  await fleet.putMachine(sandbox);
  const { projectId, workspaceIds } = await workspaces(5);
  const held = workspaceIds[2]!;
  await legacyPlacement(projectId, held, sandbox.id, 'open');
  const actions = provider();

  await idleLongEnough();
  await idleCheck();
  expect(await idleSince()).toBeUndefined();
  expect(actions).toEqual([]);
  expect(await fleet.getMachine(sandbox.id)).toMatchObject({ state: 'online', operationId: null, error: null });
  // A stop asked for directly is refused too, naming the workspace.
  await expect(controlFleetMachine(env, env.ACCOUNT_ID, sandbox.id, 'sleep')).rejects.toThrow(`Machine ${sandbox.id} still owns open space ${held}`);
  expect(await fleet.getMachine(sandbox.id)).toMatchObject({ state: 'online', operationId: null });

  await legacyPlacement(projectId, held, null, 'closed');
  actions.length = 0;
  await idleLongEnough();
  await idleCheck();
  expect(actions).toEqual(['status', 'prepare-replacement', 'sleep']);
  expect(await fleet.getMachine(sandbox.id)).toMatchObject({ state: 'offline', desiredState: 'offline', error: null });
  // The closed placement left the index.
  expect(await runInDurableObject(fleet, (_instance: FleetCatalogDO, state) => state.storage.sql.exec('SELECT workspace_id FROM machine_placements').toArray())).toEqual([]);
});

it('starts a fleet catalog holding only the tables from before the placement index, keeps its data and builds the index', async () => {
  const fleet = catalog();
  await fleet.putMachine(sandbox);
  const { projectId, workspaceIds } = await workspaces(3);
  await legacyPlacement(projectId, workspaceIds[1]!, sandbox.id, 'open');
  await runInDurableObject(fleet, async (_instance: FleetCatalogDO, state) => {
    state.storage.sql.exec('DROP TABLE machine_placements; DROP TABLE machine_placement_reads');
    await state.storage.delete(['machine-placement-index', 'stop-timeouts-resettled']);
  });
  await runInDurableObject(fleet, (_instance: FleetCatalogDO, state) => { state.abort('restart'); }).catch(() => undefined);
  const restarted = env.FLEET_CATALOG.get(fleet.id);

  expect(await restarted.getMachine(sandbox.id)).toMatchObject({ id: sandbox.id, state: 'online', provider: 'cloudflare-sandbox' });
  expect(await restarted.machinePlacements(sandbox.id)).toEqual([expect.objectContaining({ spaceId: workspaceIds[1], machineId: sandbox.id, state: 'open' })]);
});

it('completes the placement index when a workspace deleted after the listing can no longer be read', async () => {
  const fleet = catalog();
  await fleet.putMachine(sandbox);
  const { projectId, workspaceIds } = await workspaces(25);
  const actions = provider();
  await idleLongEnough();
  await idleCheck();
  expect(await unreadWorkspaces()).toEqual(workspaceIds.slice(20));

  const deleted = workspaceIds[22]!;
  await unreadable(projectId, deleted);
  expect(await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).removeWorkspace(deleted)).toBe(true);
  await idleCheck();

  expect(await unreadWorkspaces()).toEqual([]);
  expect(actions).toEqual(['status', 'prepare-replacement', 'sleep']);
  expect(await fleet.getMachine(sandbox.id)).toMatchObject({ state: 'offline', desiredState: 'offline', error: null });
});

it('names a workspace that keeps failing to read on the running machine and keeps idle stop paused', async () => {
  const fleet = catalog();
  await fleet.putMachine(sandbox);
  const { projectId, workspaceIds } = await workspaces(3);
  const broken = workspaceIds[1]!;
  await unreadable(projectId, broken);
  const actions = provider();
  await idleLongEnough();

  for (let attempt = 1; attempt < MACHINE_PLACEMENT_READ_ATTEMPTS; attempt += 1) {
    await idleCheck();
    expect(await fleet.getMachine(sandbox.id)).toMatchObject({ state: 'online', error: 'Idle stop is paused while GitSpace checks this team\'s workspaces for work held on its machines: 1 workspace left to check.' });
  }
  await idleCheck();
  const machine = await fleet.getMachine(sandbox.id);
  expect(machine).toMatchObject({ state: 'online', desiredState: 'online', operationId: null });
  expect(machine?.error).toMatch(new RegExp(`^Idle stop is paused: GitSpace could not read workspace “${broken}” \\(${broken}\\) ${MACHINE_PLACEMENT_READ_ATTEMPTS} times in a row \\(.*not valid JSON.*\\)\\. An unread workspace may hold work on this machine, so it keeps running; GitSpace retries every 5 minutes\\.$`));
  await idleLongEnough();
  await idleCheck();
  expect(actions).toEqual([]);
  expect(await unreadWorkspaces()).toEqual([broken]);
  // A stop asked for directly names it too.
  await expect(controlFleetMachine(env, env.ACCOUNT_ID, sandbox.id, 'sleep')).rejects.toThrow(`Machine placement index is incomplete (could not read ${broken}: `);
  expect(actions).not.toContain('sleep');
});

it('recovers from a workspace read that failed, clears the idle-stop status and stops the machine once idle', async () => {
  const fleet = catalog();
  await fleet.putMachine(sandbox);
  const { projectId, workspaceIds } = await workspaces(3);
  const flaky = workspaceIds[0]!;
  await unreadable(projectId, flaky);
  const actions = provider();

  await idleCheck();
  expect(await fleet.getMachine(sandbox.id)).toMatchObject({ state: 'online', error: 'Idle stop is paused while GitSpace checks this team\'s workspaces for work held on its machines: 1 workspace left to check.' });
  await legacyPlacement(projectId, flaky, null, 'closed');
  await idleCheck();
  expect(await unreadWorkspaces()).toEqual([]);
  expect(await fleet.getMachine(sandbox.id)).toMatchObject({ state: 'online', error: null });
  expect(await idleSince()).toEqual(expect.any(Number));

  await idleLongEnough();
  await idleCheck();
  expect(actions).toEqual(['status', 'prepare-replacement', 'sleep']);
  expect(await fleet.getMachine(sandbox.id)).toMatchObject({ state: 'offline', desiredState: 'offline', error: null });
});

it('keeps an idle machine running while work is only on it, tells of it after an hour, and stops it once the work is gone', async () => {
  const fleet = catalog(), told = vi.spyOn(LiveNotices, 'notifyBrowsers');
  const needsRead = () => told.mock.calls.filter(([, notices]) => JSON.stringify(notices).includes('needs-you')).length;
  await fleet.putMachine(sandbox);
  await workspaces(1);
  const work = [{ projectId: 'fleet-project', workspaceId: 'fleet-workspace-00', what: 'large files in it are in no commit: art/sign.psd' }];
  const actions = provider({ _tag: 'MachineHoldsWork', message: 'This machine has work that is nowhere else.', work });
  const refused = async () => { await idleLongEnough(); await idleCheck(); };
  await idleCheck();
  await refused();
  expect(actions).toEqual(['status', 'prepare-replacement', 'cancel-replacement', 'status']);
  expect(await fleet.getMachine(sandbox.id)).toMatchObject({ state: 'online', desiredState: 'online', operationId: null, error: 'This machine has work that is nowhere else.' });
  expect(await fleet.machinesKeptAwake()).toEqual([]);
  // Refused again within the hour, it counts from the first time.
  const [first] = await runInDurableObject(fleet, (_instance: FleetCatalogDO, state) => {
    state.storage.sql.exec('UPDATE machine_awake SET since=since-?', CLOUD_MACHINE_AWAKE_TOLD_MS);
    return state.storage.sql.exec<{ since: number }>('SELECT since FROM machine_awake').toArray();
  });
  expect(needsRead()).toBe(0);
  await refused();
  expect(await fleet.machinesKeptAwake()).toEqual([{ machineId: sandbox.id, since: first?.since, work }]);
  expect(needsRead()).toBe(1);
  await idleCheck();
  expect(needsRead()).toBe(1);

  network.resetHandlers();
  provider();
  await refused();
  expect(await fleet.getMachine(sandbox.id)).toMatchObject({ state: 'offline', error: null });
  expect(await fleet.machinesKeptAwake()).toEqual([]);
  expect(needsRead()).toBe(2);
});
