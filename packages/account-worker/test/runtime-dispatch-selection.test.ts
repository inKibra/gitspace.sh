// Placement by machine profile: a tool's `on: { profile }` takes a machine ready for a library profile's current
// version, else (an environment profile of `.gitspace/bundle.json`) one whose setup runs for it succeeded; a new
// attachment prefers machines ready for the project's profiles and otherwise keeps today's order.
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { emptyLifecycleState, LifecycleRunSchema, type LifecycleState } from '@gitspace/protocol-environment';
import { RuntimeAttachmentSchema, type RuntimeAttachment } from '@gitspace/protocol-runtime';
import { accountObject } from '../src/account-objects.js';
import { createDispatchSelector, placementOrder } from '../src/runtime-dispatch-selection.js';

const attachment = (machineId: string): RuntimeAttachment => RuntimeAttachmentSchema.parse({
  projectId: 'project-a', workspaceId: 'workspace-a', attachmentId: `cache-${machineId}`, machineId, generation: 1, role: 'cache', state: 'ready',
  checkout: { kind: 'shared', branch: 'main' }, capabilities: [], updatedAt: new Date().toISOString(), online: true,
});

/** The machine `on` selects among attached `machine-b` then `machine-a`, with `lifecycle` as the workspace's runs. */
async function select(on: unknown, lifecycle: LifecycleState = emptyLifecycleState('project-a', 'workspace-a')): Promise<string | null> {
  const space = env.SPACE_AUTHORITY.getByName(`selection-${crypto.randomUUID()}`);
  return runInDurableObject(space, async (_instance, state) => {
    const selector = createDispatchSelector({
      storage: state.storage, env, identity: { projectId: 'project-a', workspaceId: 'workspace-a' },
      runtime: () => ({ attachments: { list: () => [attachment('machine-b'), attachment('machine-a')] } }),
      environment: { getLifecycleState: async () => lifecycle },
    });
    return (await selector.find({ on }))?.machineId ?? null;
  });
}

/** A library profile saved and approved for team machines by an Admin. */
async function libraryProfile(name: string): Promise<{ id: string; hash: string }> {
  const saved = await accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).saveMachineProfile({
    name, summary: '', image: null, note: '', checks: [{ label: 'bun', command: `bun --version # ${name}`, install: '' }], setup: '', teardown: '',
  }, 'p-ada', 'p-admin');
  return { id: saved.id, hash: saved.versions[0]!.hash };
}

describe('placement by machine profile', () => {
  it('a machine ready for the library profile is chosen over one that is not', async () => {
    const profile = await libraryProfile(`Web ${crypto.randomUUID().slice(0, 8)}`);
    const catalog = accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID);
    await catalog.recordProfileReadiness('machine-a', [{ profileId: profile.id, versionHash: profile.hash, state: 'ready', missing: [] }]);
    await catalog.recordProfileReadiness('machine-b', [{ profileId: profile.id, versionHash: profile.hash, state: 'missing', missing: ['bun'] }]);
    expect(await select({ profile: profile.id })).toBe('machine-a');
    // With no machine ready for it, the profile selects none; without a profile the first ready machine is taken.
    const other = await libraryProfile(`iOS ${crypto.randomUUID().slice(0, 8)}`);
    expect(await select({ profile: other.id })).toBeNull();
    expect(await select(undefined)).toBe('machine-b');
  });

  it('a machine declined for the profile is not chosen, though its checks passed', async () => {
    const profile = await libraryProfile(`Mac ${crypto.randomUUID().slice(0, 8)}`);
    const catalog = accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID);
    for (const id of ['machine-a', 'machine-b']) {
      await catalog.putMachine({ id, label: id, state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
      await catalog.recordProfileReadiness(id, [{ profileId: profile.id, versionHash: profile.hash, state: 'ready', missing: [] }]);
    }
    expect(await select({ profile: profile.id })).toBe('machine-b');
    await catalog.decideMachineProfile({ machineId: 'machine-b', profileId: profile.id, hash: profile.hash, decision: 'declined', reason: 'no room' }, { principalId: 'p-admin', accountRole: 'admin' });
    expect(await select({ profile: profile.id })).toBe('machine-a');
  });

  it('a name the library lacks is an environment profile: machines with succeeded setup runs for it', async () => {
    const run = (machineId: string, phase: 'machine/prepare' | 'checks') => LifecycleRunSchema.parse({
      id: `${machineId}-${phase}`, projectId: 'project-a', spaceId: 'workspace-a', phase, status: 'succeeded', profile: 'android', machineId, generation: null,
      executionHashes: [], terminalName: null, results: [], output: '', exitCode: 0, startedAt: '2026-11-01T00:00:00.000Z', finishedAt: '2026-11-01T00:01:00.000Z',
      deadlineAt: '2026-11-01T01:00:00.000Z', cancelRequestedAt: null, failure: null, incidents: [],
    });
    const lifecycle = { ...emptyLifecycleState('project-a', 'workspace-a'), runs: [run('machine-a', 'machine/prepare'), run('machine-a', 'checks'), run('machine-b', 'checks')] };
    expect(await select({ profile: 'android' }, lifecycle)).toBe('machine-a');
  });

  it('a new attachment tries machines ready for more of the project\'s profiles first; with none ready, today\'s order', () => {
    const machines = [{ id: 'default' }, { id: 'ready-web' }, { id: 'ready-both' }];
    const preference = (machineId: string) => machineId === 'default' ? 0 : 1;
    expect(placementOrder(machines, preference, { web: ['ready-web', 'ready-both'], ios: ['ready-both'] }).map((machine) => machine.id)).toEqual(['ready-both', 'ready-web', 'default']);
    expect(placementOrder(machines, preference, { web: [], ios: [] }).map((machine) => machine.id)).toEqual(['default', 'ready-web', 'ready-both']);
    expect(placementOrder(machines, preference, {}).map((machine) => machine.id)).toEqual(['default', 'ready-web', 'ready-both']);
  });

  it('breaks ties across equal-preference pool machines by fewest active workspaces, then round-robin cursor', () => {
    const machines = [{ id: 'team-1' }, { id: 'team-2' }, { id: 'team-3' }];
    const auto = () => 0;
    expect(placementOrder(machines, auto, {}, { counts: { 'team-1': 3, 'team-2': 1, 'team-3': 2 }, cursor: 0 }).map((m) => m.id)).toEqual(['team-2', 'team-3', 'team-1']);
    // Equal counts rotate cleanly across calls so concurrent opens don't pile onto team-1.
    expect(placementOrder(machines, auto, {}, { counts: { 'team-1': 1, 'team-2': 1, 'team-3': 1 }, cursor: 0 }).map((m) => m.id)).toEqual(['team-1', 'team-2', 'team-3']);
    expect(placementOrder(machines, auto, {}, { counts: { 'team-1': 1, 'team-2': 1, 'team-3': 1 }, cursor: 1 }).map((m) => m.id)).toEqual(['team-2', 'team-3', 'team-1']);
    expect(placementOrder(machines, auto, {}, { counts: { 'team-1': 1, 'team-2': 1, 'team-3': 1 }, cursor: 2 }).map((m) => m.id)).toEqual(['team-3', 'team-1', 'team-2']);
    // Explicit default machine preference still beats load balancing.
    const preferFirst = (id: string) => id === 'team-1' ? 0 : 1;
    expect(placementOrder(machines, preferFirst, {}, { counts: { 'team-1': 5, 'team-2': 0, 'team-3': 0 }, cursor: 1 }).map((m) => m.id)).toEqual(['team-1', 'team-2', 'team-3']);
  });

  it('FleetCatalog.placementLoad counts active machine_workspaces and advances the round-robin cursor', async () => {
    const catalog = accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID);
    for (const id of ['pool-a', 'pool-b']) {
      await catalog.putMachine({ id, label: id, state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
    }
    await catalog.attachMachineWorkspace('pool-a', { projectId: 'project-a', workspaceId: 'ws-1' });
    await catalog.attachMachineWorkspace('pool-a', { projectId: 'project-a', workspaceId: 'ws-2' });
    await catalog.attachMachineWorkspace('pool-b', { projectId: 'project-a', workspaceId: 'ws-3' });
    const first = await catalog.placementLoad();
    const second = await catalog.placementLoad();
    expect(first.counts['pool-a']).toBe(2);
    expect(first.counts['pool-b']).toBe(1);
    expect(second.cursor).toBe(first.cursor + 1);
    await catalog.detachMachineWorkspace('pool-a', 'ws-1');
    const third = await catalog.placementLoad();
    expect(third.counts['pool-a']).toBe(1);
  });
});
