import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { FleetCatalogDO } from '../src/fleet-catalog.js';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { createSignedControlRequest, credentialProtocolBase64 } from '@gitspace/protocol';
import { describe, expect, it } from 'vitest';

describe('fleet machine metadata', () => {
  it('persists shared machine notes, sandbox kind and whether agents may attach it', async () => {
    const catalog = env.FLEET_CATALOG.getByName(`fleet-${crypto.randomUUID()}`);
    await catalog.putMachine({ id: 'machine-a', label: 'Desktop', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: 'Bun and Android SDK', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
    await catalog.putMachine({ id: 'sandbox-a', label: 'Build sandbox', state: 'offline', rpcEndpoint: null, kind: 'sandbox', provider: 'cloudflare-sandbox', notes: 'No production credentials', desiredState: 'offline', lifecycleRevision: 1, operationId: null, error: null });
    expect(await catalog.listMachines()).toEqual([
      { id: 'machine-a', label: 'Desktop', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: 'Bun and Android SDK', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null },
      { id: 'sandbox-a', label: 'Build sandbox', state: 'offline', rpcEndpoint: null, kind: 'sandbox', provider: 'cloudflare-sandbox', notes: 'No production credentials', desiredState: 'offline', lifecycleRevision: 1, operationId: null, error: null },
    ]);
    const desktop = await catalog.getMachine('machine-a');
    if (!desktop) throw new Error('Desktop missing');
    // Forbidding agents is a change of its own, and so is allowing them again.
    await catalog.putMachine({ ...desktop, agentsMayAttach: false });
    expect(await catalog.getMachine('machine-a')).toMatchObject({ agentsMayAttach: false });
    await catalog.putMachine({ ...desktop, agentsMayAttach: true });
    expect(await catalog.getMachine('machine-a')).toMatchObject({ agentsMayAttach: true });
  });

  it('keeps whose machine it is: a machine recorded before owners is the team\'s, and is given to a person and back', async () => {
    const catalog = env.FLEET_CATALOG.getByName(`fleet-${crypto.randomUUID()}`);
    await catalog.putMachine({ id: 'machine-a', label: 'Desktop', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
    expect(await catalog.getMachine('machine-a')).not.toHaveProperty('owner');
    expect(await catalog.setMachineOwner('machine-a', 'p-ada')).toMatchObject({ owner: 'p-ada' });
    // An owner change alone is a change: nothing else about the machine moved.
    expect(await catalog.listMachines()).toEqual([expect.objectContaining({ id: 'machine-a', owner: 'p-ada' })]);
    // A machine's own startup report keeps who owns it.
    await catalog.reportMachine({ id: 'machine-a', label: 'Desktop (renamed)', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
    expect(await catalog.getMachine('machine-a')).toMatchObject({ label: 'Desktop (renamed)', owner: 'p-ada' });
    expect(await catalog.setMachineOwner('machine-a', null)).not.toHaveProperty('owner');
    expect(await catalog.getMachine('machine-a')).not.toHaveProperty('owner');
    // A synchronous DO method's rejection reaches `rejects` only through a plain promise, as in sandbox-provisioner.test.ts.
    await expect(Promise.resolve(catalog.setMachineOwner('machine-b', 'p-ada'))).rejects.toThrow('Machine does not exist');
    // A report adds no machine: one added this way would have no owner, and so count as the team's.
    await expect(Promise.resolve(catalog.reportMachine({ id: 'machine-b', label: 'Laptop', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null }))).rejects.toThrow('not one of the team’s machines');
    expect(await catalog.getMachine('machine-b')).toBeNull();
  });

  it('keeps live host telemetry in memory with a bounded load history and never persists it to SQLite', async () => {
    const catalog = env.FLEET_CATALOG.getByName(`fleet-${crypto.randomUUID()}`);
    await catalog.putMachine({ id: 'machine-a', label: 'Team 1', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
    const sample = (cpuPercent: number) => ({
      measuredAt: '2026-12-13T12:00:00.000Z',
      cpu: { load1m: Number(((cpuPercent / 100) * 16).toFixed(2)), cores: 16, percent: cpuPercent },
      memory: { totalBytes: 64 * 1024 ** 3, usedBytes: 8 * 1024 ** 3, availableBytes: 56 * 1024 ** 3, percent: 13 },
      disk: { totalBytes: 290 * 1024 ** 3, usedBytes: 114 * 1024 ** 3, availableBytes: 176 * 1024 ** 3, percent: 39 },
    });
    for (let i = 1; i <= 25; i++) await catalog.recordMachineTelemetry('machine-a', sample(i));
    const listed = await catalog.listMachines();
    expect(listed[0]?.telemetry?.cpu.percent).toBe(25);
    expect(listed[0]?.telemetry?.disk.percent).toBe(39);
    expect(listed[0]?.telemetry?.loadHistory).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
    // Passing a telemetry-bearing machine view back to putMachine must strip telemetry before writing SQLite.
    await catalog.putMachine({ ...listed[0]!, notes: 'updated' });
    const storedJson = await runInDurableObject(catalog, (_instance, state) =>
      state.storage.sql.exec<{ definition_json: string }>('SELECT definition_json FROM fleet_machines WHERE machine_id=?', 'machine-a').one().definition_json);
    expect(JSON.parse(storedJson)).not.toHaveProperty('telemetry');
    await catalog.removeMachine('machine-a');
    await catalog.putMachine({ id: 'machine-a', label: 'Team 1', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
    expect((await catalog.getMachine('machine-a'))?.telemetry).toBeUndefined();
  });
});

describe('machine profile library', () => {
  const web = { name: 'Web', summary: 'bun and gh', image: null, note: '', checks: [{ label: 'bun', command: 'bun --version', install: 'curl -fsSL https://bun.sh/install | bash' }], setup: 'curl -fsSL https://bun.sh/install | bash\n', teardown: '' };

  it('a new version changes the hash and clears readiness of the old one; the same content saves no version', async () => {
    const catalog = env.FLEET_CATALOG.getByName(`fleet-${crypto.randomUUID()}`);
    // Saved by an Admin, so the team machines here are approved for each version.
    const first = await catalog.saveMachineProfile(web, 'p-ada', 'p-admin');
    expect(first).toMatchObject({ id: 'web', createdBy: 'p-ada', versions: [{ n: 1, by: 'p-ada', note: 'First version' }] });
    const v1 = first.versions[0]!.hash;
    await catalog.recordProfileReadiness('machine-a', [{ profileId: 'web', versionHash: v1, state: 'ready', missing: [] }]);
    await catalog.recordProfileReadiness('machine-b', [{ profileId: 'web', versionHash: v1, state: 'missing', missing: ['bun'] }]);
    expect(await catalog.readyMachines(['web', 'ios'])).toEqual({ web: ['machine-a'] });
    // A name change with the same content is not a version.
    expect((await catalog.saveMachineProfile({ ...web, id: 'web', expected: 1, name: 'Web app' }, 'p-ada')).versions).toHaveLength(1);
    expect(await catalog.readyMachines(['web'])).toEqual({ web: ['machine-a'] });
    const second = await catalog.saveMachineProfile({ ...web, id: 'web', expected: 1, setup: 'mise use -g bun@1.3\n', note: 'bun 1.3' }, 'p-bo', 'p-admin');
    expect(second.versions.map((version) => version.n)).toEqual([2, 1]);
    expect(second.versions[0]!.hash).not.toBe(v1);
    expect((await catalog.machineProfiles()).readiness).toEqual([]);
    expect(await catalog.readyMachines(['web'])).toEqual({ web: [] });
    await catalog.recordProfileReadiness('machine-a', [{ profileId: 'web', versionHash: second.versions[0]!.hash, state: 'ready', missing: [] }]);
    expect(await catalog.readyMachines(['web'])).toEqual({ web: ['machine-a'] });
    // A late report of the old version's checks (it failed there) does not replace the current version's.
    await catalog.recordProfileReadiness('machine-a', [{ profileId: 'web', versionHash: v1, state: 'missing', missing: ['bun'] }]);
    expect(await catalog.readyMachines(['web'])).toEqual({ web: ['machine-a'] });
    // A stale editor is refused rather than overwriting version 2.
    await expect(Promise.resolve(catalog.saveMachineProfile({ ...web, id: 'web', expected: 1, setup: 'true\n' }, 'p-ada'))).rejects.toThrow('Version 2 of Web was saved since you opened it');
    expect(await catalog.removeMachineProfile('web')).toEqual([]);
    expect(await catalog.machineProfiles()).toEqual({ profiles: [], readiness: [], teamApprovals: [], proposals: [], decisions: [] });
    expect(await catalog.readyMachines(['web'])).toEqual({});
  });

  it('a fleet catalog created before the profile tables starts and keeps its machines', async () => {
    const catalog = env.FLEET_CATALOG.getByName(`fleet-${crypto.randomUUID()}`);
    await catalog.putMachine({ id: 'machine-a', label: 'Desktop', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
    await runInDurableObject(catalog, (_instance, state) => {
      for (const table of ['machine_profiles', 'machine_profile_versions', 'machine_profile_readiness', 'machine_profile_team_approvals', 'machine_profile_proposals']) state.storage.sql.exec(`DROP TABLE ${table}`);
      new FleetCatalogDO(state, env);
    });
    expect(await catalog.listMachines()).toEqual([expect.objectContaining({ id: 'machine-a' })]);
    expect(await catalog.machineProfiles()).toEqual({ profiles: [], readiness: [], teamApprovals: [], proposals: [], decisions: [] });
  });

  it('a fleet catalog holding the library before approvals starts: its profiles have no team approval and no proposals', async () => {
    const catalog = env.FLEET_CATALOG.getByName(`fleet-${crypto.randomUUID()}`);
    await catalog.putMachine({ id: 'machine-a', label: 'Desktop', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
    await catalog.saveMachineProfile(web, 'p-ada');
    await runInDurableObject(catalog, (_instance, state) => {
      for (const table of ['machine_profile_team_approvals', 'machine_profile_proposals']) state.storage.sql.exec(`DROP TABLE ${table}`);
      new FleetCatalogDO(state, env);
    });
    expect(await catalog.machineProfiles()).toMatchObject({ profiles: [{ id: 'web' }], teamApprovals: [], proposals: [] });
    // A version saved before approvals runs nowhere until an Owner or Admin approves it for team machines.
    expect(await catalog.machineProfileApprovals('machine-a', ['web'])).toEqual({});
  });

  it('a fleet catalog holding the F1 tables starts: no machine decided anything, so a personal machine waits for its owner', async () => {
    const catalog = env.FLEET_CATALOG.getByName(`fleet-${crypto.randomUUID()}`);
    await catalog.putMachine({ id: 'machine-a', label: 'Desktop', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
    await catalog.setMachineOwner('machine-a', 'p-ada');
    await catalog.saveMachineProfile(web, 'p-ada', env.ACCOUNT_ID);
    await runInDurableObject(catalog, (_instance, state) => {
      state.storage.sql.exec('DROP TABLE machine_profile_decisions');
      new FleetCatalogDO(state, env);
    });
    expect(await catalog.machineProfiles()).toMatchObject({ profiles: [{ id: 'web' }], teamApprovals: [{ profileId: 'web' }], decisions: [] });
    expect(await catalog.machineProfileApprovals('machine-a', ['web'])).toEqual({});
    expect(await catalog.machineProfileAsks('machine-a', ['web'])).toEqual([expect.objectContaining({ profileId: 'web', owner: 'p-ada', n: 1 })]);
  });
});
