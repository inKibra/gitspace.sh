import { env, runInDurableObject } from 'cloudflare:test';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { credentialProtocolBase64, signCredentialAuthorityGrant, type LaunchProgress } from '@gitspace/protocol';
import type { LifecycleMutation } from '@gitspace/protocol-environment';
import { ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CloudRuntimeClient, CloudSpaceCheckpointAuthority } from './machine-client.js';
import { computer, listComputers } from './machines.js';
import { actAs } from './principals.js';
import { tenantRootPrivateKey } from './setup.js';
import { AccountStateDO } from '../src/account-state.js';
import { CredentialVaultDO } from '../src/application.js';
import { AccountAuditDO } from '../src/audit-log.js';
import { invalidateDeviceAuthority } from '../src/device-authority.js';
import { FleetCatalogDO } from '../src/fleet-catalog.js';
import worker from '../src/index.js';
import { ProjectAuthorityDO } from '../src/project-authority.js';
import { RELEASE_RESTART } from '../src/release-worker.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';
import { TenantReleasesDO } from '../src/tenant-releases.js';
import { UserSettingsDO } from '../src/user-settings.js';

// For minutes after a release an object can run the former one, whose code lacks the methods the release added. A
// machine updates and starts in just that time: what it asks is answered from what the former code has, at once.
// `team-mac` is the team's, `mina-laptop` Mina's own. Mina is an Engineer in Oven Ops, not in Storefront.
const OVEN = 'oven-ops', STOREFRONT = 'storefront', TIMERS = 'timers-ws', TILL = 'till-ws';
const MACHINES = ['team-mac', 'mina-laptop'] as const;
type Machine = typeof MACHINES[number];
const keyOf = (machine: Machine) => new Uint8Array(32).fill(machine === 'team-mac' ? 93 : 94);
const lease = { remote: 'https://artifacts.test/oven.git', plaintext: 'oven-repository-token', expiresAt: '2099-01-01T00:00:00.000Z' };
const repository = { id: 'oven', name: 'oven', description: null, defaultBranch: 'main', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', lastPushAt: null, source: null, readOnly: false, remote: lease.remote };
const vault = () => env.CREDENTIALS.getByName(env.ACCOUNT_ID);
const catalog = () => env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
const space = (workspaceId: string) => env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`);
const project = (projectId: string) => env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);

/** What the objects of each former release lack of what a machine's requests use. */
const AUDIT = [AccountAuditDO.prototype, ['appendMachineRefusal']] as const;
const RUNS = [SpaceAuthorityDO.prototype, ['releasedLifecycleState', 'runtimeRunsFor']] as const;
const TASKS = ['beginMachineCleanups', 'beginMachineTask', 'claimMachineLaunch', 'endMachineLaunchesBefore', 'endMachineTask', 'machineAdmission', 'machineCleaning', 'nameMachineTask'];
const LACKS: Readonly<Record<string, readonly (readonly [object, readonly string[]])[]>> = {
  'rc.100': [AUDIT, RUNS, [FleetCatalogDO.prototype, [...TASKS, 'machineAttached', 'machineEntry']], [ProjectAuthorityDO.prototype, ['endMachineRoutes']], [TenantReleasesDO.prototype, ['formerFrontends']]],
  'rc.128': [AUDIT, RUNS, [FleetCatalogDO.prototype, [...TASKS, 'machineAttached']], [ProjectAuthorityDO.prototype, ['endMachineRoutes']], [TenantReleasesDO.prototype, ['formerFrontends']]],
  'rc.129': [AUDIT, RUNS, [FleetCatalogDO.prototype, TASKS], [TenantReleasesDO.prototype, ['formerFrontends']]],
  'rc.130': [AUDIT, [SpaceAuthorityDO.prototype, ['releasedLifecycleState']], [FleetCatalogDO.prototype, ['beginMachineCleanups', 'machineCleaning']]],
};
const RELEASES = Object.keys(LACKS);
const restore: (() => void)[] = [];
/** From here on `prototype`'s objects answer for `methods` as code without them does. */
function lacking(prototype: object, methods: readonly string[]): void {
  for (const method of methods) {
    const held = Object.getOwnPropertyDescriptor(prototype, method);
    if (held === undefined) throw new Error(`No object has a method ${method}`);
    restore.push(() => { Object.defineProperty(prototype, method, held); });
    Object.defineProperty(prototype, method, { ...held, value: () => { throw new TypeError(`The RPC receiver does not implement the method "${method}".`); } });
  }
}
/** Every object still runs `release`. */
const objectsRun = (release: string) => { for (const [prototype, methods] of LACKS[release] ?? []) lacking(prototype, methods); };
const caughtUp = () => { for (const undo of restore.splice(0)) undo(); };

/** `machine`'s cloud clients, as its release makes them. */
function clients(machine: Machine) {
  const options = { baseUrl: 'https://auth.test', userId: env.ACCOUNT_ID, machineId: machine, signingPrivateKey: keyOf(machine), fetcher: Object.assign((input: RequestInfo | URL, init?: RequestInit) => worker.fetch(new Request(input, init), env), { preconnect: () => undefined }) };
  const runtime = new CloudRuntimeClient(options);
  return { authority: new CloudSpaceCheckpointAuthority(options), call: (operation: Parameters<CloudRuntimeClient['call']>[0], payload: Record<string, unknown>) => runtime.call(operation, payload, z.unknown()) };
}
/** What a machine asks the account before it takes work, in the order it does; each fails its start when refused. */
const starting = (machine: Machine): Record<string, () => Promise<unknown>> => {
  const { authority, call } = clients(machine);
  return {
    'settings.git.get': () => authority.getGitIdentity(),
    'catalog.machine.list': () => authority.listMachineDefinitions(),
    'settings.get': () => authority.getUserSettings(),
    'deploy.machineProtocol': () => authority.machineProtocol({ version: null, platform: 'linux-x64', features: [] }),
    'deploy.launcherStarted': () => authority.launcherStarted({ runningSha: null, startedAt: new Date().toISOString() }),
    'deploy.status': () => authority.deploymentStatus(),
    'devices.list': () => authority.listDeviceGrants(),
    'catalog.machine.put': () => call('catalog.machine.put', { ...computer(machine) }),
    'runtime.assignments': () => call('runtime.assignments', { machineId: machine }),
    'runtime.checkouts.retired': () => call('runtime.checkouts.retired', { machineId: machine, checkouts: [{ projectId: OVEN, workspaceId: TIMERS }] }),
  };
};
const outcomes = async (asks: Record<string, () => Promise<unknown>>) => {
  const failed: string[] = [];
  for (const [what, ask] of Object.entries(asks)) await ask().catch((error: unknown) => failed.push(`${what}: ${String(error)}`));
  return failed;
};

const Attached = z.object({ attachment: z.object({ attachmentId: z.string(), generation: z.number() }) });
async function attach(machine: Machine, projectId = OVEN, workspaceId = TIMERS) {
  const { attachment } = Attached.parse(await space(workspaceId).runtimeCacheAttachmentRequest({ projectId, workspaceId, machineId: machine }, { principalId: env.ACCOUNT_ID, via: null, deviceId: null }));
  return { projectId, workspaceId, machineId: machine, attachmentId: attachment.attachmentId, generation: attachment.generation };
}
const NO_WORK = 'team-mac has no work from this';
const configure: LifecycleMutation = { op: 'configure', bundleJson: JSON.stringify({ version: 1, defaultProfile: 'base', profiles: { base: {} } }) };
const claim = (runId: string, attachment: { attachmentId: string; generation: number }): LifecycleMutation => ({ op: 'claim', runId, phase: 'machine/prepare', profile: 'base', executionHashes: [], generation: null, rerun: false, attachment: { attachmentId: attachment.attachmentId, generation: attachment.generation } });
const progress = (launchId: string, status: LaunchProgress['status'] = 'running'): LaunchProgress => ({ launchId, source: { kind: 'canonical', repository: 'https://github.com/crumb-and-co/ovens', branch: 'main', commit: 'a'.repeat(40) }, targets: ['machine'], sha: 'a'.repeat(40), phase: 'build', message: 'Building', status, error: null, startedAt: '2026-12-26T09:00:00.000Z', updatedAt: '2026-12-26T10:00:00.000Z' });
const latestLaunch = () => runInDurableObject(env.TENANT_RELEASES.getByName(env.ACCOUNT_ID), (_instance, state) => state.storage.sql.exec<{ id: string }>("SELECT json_extract(record_json,'$.launchId') AS id FROM latest_launch").toArray()[0]?.id);

beforeEach(async () => {
  vi.spyOn(ArtifactsCodeStore.prototype, 'ensureEmptyProject').mockResolvedValue(repository);
  vi.spyOn(ArtifactsCodeStore.prototype, 'forkWorkspace').mockResolvedValue(repository);
  vi.spyOn(ArtifactsCodeStore.prototype, 'credentials').mockResolvedValue(lease);
  vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockResolvedValue(null);
  vi.spyOn(ArtifactsCodeStore.prototype, 'initialCheckpoint').mockResolvedValue(null);
  vi.spyOn(ArtifactsCodeStore.prototype, 'awaitsMachineSeed').mockResolvedValue(true);
  const vaultKey = credentialProtocolBase64.encode(new Uint8Array(32).fill(9));
  await vault().bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey });
  await env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID).bootstrap({ userId: env.ACCOUNT_ID, vaultKey });
  for (const machine of MACHINES) await vault().registerDevice(signCredentialAuthorityGrant({
    version: 1, userId: env.ACCOUNT_ID, machineId: machine, generation: 1, capabilities: ['space.control', 'storage.access', 'credential.access'],
    signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(keyOf(machine))), exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(keyOf(machine))),
  }, tenantRootPrivateKey));
  await actAs('mina-browser', 'p-mina', 'member');
  for (const [id, name, workspaceId] of [[OVEN, 'Oven Ops', TIMERS], [STOREFRONT, 'Storefront', TILL]] as const) {
    const created = await project(id).bootstrap({ id, name, repositoryReference: null, baseBranch: 'main', createdBy: 'team-mac' });
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(created);
    await project(id).setProjectLifecycle(created.revision, 'active');
    await project(id).putWorkspace({ id: workspaceId, projectId: id, kind: 'worktree', name: workspaceId, branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putWorkspaceLocation(workspaceId, id);
  }
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId: OVEN, principalId: 'p-mina', roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  await env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID).put({ projectId: OVEN, name: 'OVEN_KEY', value: 'oven-value', updatedBy: env.ACCOUNT_ID });
  await listComputers(['team-mac']);
  await listComputers(['mina-laptop'], 'p-mina');
  invalidateDeviceAuthority();
});
afterEach(() => { caughtUp(); vi.restoreAllMocks(); });

describe.each(RELEASES)('while the objects still run %s', (release) => {
  it.each(MACHINES)('%s starts, without waiting for them', async (machine) => {
    const log = vi.spyOn(console, 'warn');
    objectsRun(release);
    expect(await outcomes(starting(machine))).toEqual([]);
    const events = log.mock.calls.map(([line]) => z.object({ event: z.string() }).safeParse(JSON.parse(String(line))).data?.event);
    // `acrossRelease` waits for an object to catch up; what answered from the former code is in the log.
    expect(events).not.toContain('rpc_receiver_outdated');
    if (release !== 'rc.130' || machine === 'team-mac') expect(events).toContain('answered_from_previous_release');
  });

  it('a team machine works in the project it is attached to, and is still refused every other', async () => {
    const place = await attach('team-mac');
    const { authority, call } = clients('team-mac');
    await authority.mutateLifecycleState(OVEN, TIMERS, configure);
    objectsRun(release);
    expect(await authority.getProject(OVEN)).toMatchObject({ id: OVEN });
    expect(await call('runtime.assignments', { machineId: 'team-mac' })).toMatchObject({ assignments: [{ grant: { attachment: { attachmentId: place.attachmentId } } }] });
    expect(await call('runtime.repository.credentials', { projectId: OVEN, workspaceId: TIMERS, scope: 'write' })).toEqual(lease);
    // Its run's secrets, and none once it runs nothing, whomever it names.
    const secret = (principalId: string | null) => authority.materializeProjectSecrets(OVEN, ['OVEN_KEY'], TIMERS, { principalId, channel: 'script', purpose: 'machine/prepare' });
    await expect(secret('p-mina')).rejects.toThrow('runs nothing here now');
    expect(await authority.mutateLifecycleState(OVEN, TIMERS, claim('setup', place))).toMatchObject({ claim: { status: 'claimed' } });
    expect(await secret(null)).toEqual({ OVEN_KEY: 'oven-value' });
    if (release !== 'rc.130') expect(await secret('p-mina')).toEqual({ OVEN_KEY: 'oven-value' });
    // `project.get` is among what an imported project's copy takes, which nobody can say it was not asked for.
    for (const ask of [() => authority.listProjectWorkspaces(STOREFRONT), () => authority.mutateLifecycleState(STOREFRONT, TILL, configure), () => authority.materializeProjectSecrets(STOREFRONT, ['TILL_KEY'], TILL, { principalId: null, channel: 'script', purpose: 'x' })]) await expect(ask()).rejects.toThrow(NO_WORK);
  });

  it('Mina’s own computer does what Mina may, and no more', async () => {
    objectsRun(release);
    const { authority } = clients('mina-laptop');
    expect(await authority.getProject(OVEN)).toMatchObject({ id: OVEN });
    await expect(authority.getProject(STOREFRONT)).rejects.toThrow('p-mina is not in this project');
  });

  it('a refusal is in the audit log', async () => {
    objectsRun(release);
    // A project of its own: this isolate recorded the refusals of the tests before.
    await expect(clients('team-mac').authority.listProjectWorkspaces(`annex-${release}`)).rejects.toThrow(NO_WORK);
    await vi.waitFor(async () => {
      const { rows } = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: {}, scope: { kind: 'all' }, cursor: null, limit: 200 });
      expect(rows.filter((row) => row.action === 'machine.refused').map((row) => row.projectId)).toEqual([`annex-${release}`]);
    });
  });

  it('a team machine ends and reads its run after a detach', async () => {
    const place = await attach('team-mac');
    const { authority } = clients('team-mac');
    await authority.mutateLifecycleState(OVEN, TIMERS, configure);
    await authority.mutateLifecycleState(OVEN, TIMERS, claim('setup', place));
    await authority.mutateLifecycleState(OVEN, TIMERS, { op: 'start', runId: 'setup' });
    await space(TIMERS).runtimeAttachmentDetachRequest(place);
    objectsRun(release);
    expect(await authority.mutateLifecycleState(OVEN, TIMERS, { op: 'finish', runId: 'setup', status: 'succeeded', exitCode: 0, results: [], output: '', bindings: {} })).toMatchObject({ runs: [{ id: 'setup', status: 'succeeded' }] });
    // Read whole, as the former release answers it: this workspace says that nothing is committed in it.
    await expect(authority.getLifecycleState(OVEN, TIMERS)).rejects.toThrow('no committed source in the cloud yet');
    // Where it never was, it still reads nothing.
    await expect(authority.getLifecycleState(STOREFRONT, TILL)).rejects.toThrow(NO_WORK);
  });
});

describe('while the fleet catalog cannot say what a machine was asked', () => {
  it('a launch already under way goes on, and its progress is recorded', async () => {
    objectsRun('rc.129');
    const { authority } = clients('team-mac'), launchId = crypto.randomUUID();
    await expect(authority.launchRelease('a'.repeat(40), ['machine'])).rejects.toThrow('is not staged');
    await authority.reportLaunchProgress(progress(launchId));
    await authority.reportLaunchProgress(progress(launchId, 'succeeded'));
    expect(await latestLaunch()).toBe(launchId);
  });

  it('a machine cleans up the checkout of a retired workspace', async () => {
    const place = await attach('team-mac');
    await space(TIMERS).runtimeAttachmentDetachRequest(place);
    objectsRun('rc.130');
    vi.spyOn(ProjectAuthorityDO.prototype, 'retiredWorkspaces').mockImplementation((workspaceIds) => [...workspaceIds]);
    const { authority, call } = clients('team-mac');
    expect(await call('runtime.checkouts.retired', { machineId: 'team-mac', checkouts: [{ projectId: OVEN, workspaceId: TIMERS }] })).toEqual({ retired: [TIMERS] });
    expect(await authority.lifecycleRetiredAt(OVEN)).toBeNull();
    // The catalog catches up before the workspace does.
    caughtUp();
    lacking(SpaceAuthorityDO.prototype, ['releasedLifecycleState']);
    await expect(authority.getLifecycleState(OVEN, TIMERS)).rejects.toThrow('no committed source in the cloud yet');
  });

  it('a machine renews its service’s URL where it is attached, and no other', async () => {
    await attach('team-mac');
    objectsRun('rc.128');
    const { call } = clients('team-mac');
    const route = (projectId: string, workspaceId: string) => ({ projectId, route: { hostname: `web--${workspaceId}--${env.TENANT_ID}-srv.gssh.dev`, workspaceId, machineId: 'team-mac', serviceName: 'web', source: 'declared', ingress: 'http://127.0.0.1:3000', portName: 'http', port: 3000, generation: 1, leaseExpiresAt: '2099-01-01T00:00:00.000Z', health: 'healthy' } });
    await call('project.routes.lease', route(OVEN, TIMERS));
    await expect(call('project.routes.lease', route(STOREFRONT, TILL))).rejects.toThrow('is not attached to this workspace');
  });
});

describe('an object that fails by itself', () => {
  /** `method`'s next call ends as the object restarts. */
  const restartsUnder = (prototype: object, method: string) => {
    const held = Object.getOwnPropertyDescriptor(prototype, method);
    if (held === undefined) throw new Error(`No object has a method ${method}`);
    restore.push(() => { Object.defineProperty(prototype, method, held); });
    Object.defineProperty(prototype, method, { ...held, value: () => { Object.defineProperty(prototype, method, held); throw new Error(`${RELEASE_RESTART} next`); } });
  };

  it.each<[string, object, string]>([
    ['whose key it is', CredentialVaultDO.prototype, 'deviceRegistrySnapshot'],
    ['whether the account is active', AccountStateDO.prototype, 'authorization'],
    ['whose machine it is', FleetCatalogDO.prototype, 'machineAdmission'],
    ['the Git key', UserSettingsDO.prototype, 'getGitIdentity'],
    ['the settings', UserSettingsDO.prototype, 'get'],
    ['the machines', FleetCatalogDO.prototype, 'listMachines'],
    ['which release to run', TenantReleasesDO.prototype, 'status'],
    ['whether it may run commands', TenantReleasesDO.prototype, 'machineProtocol'],
  ])('is asked again %s, when it restarts on the release under a machine that starts', async (_what, prototype, method) => {
    restartsUnder(prototype, method);
    expect(await outcomes(starting('team-mac'))).toEqual([]);
  });

  it.each([`${RELEASE_RESTART} next`, 'The RPC receiver does not implement the method "retiredWorkspaces".', 'Error: GitSpace is finishing an update. Try again in a minute.'])('answers 503, which a machine asks again after, never 400: %s', async (message) => {
    vi.spyOn(ProjectAuthorityDO.prototype, 'retiredWorkspaces').mockImplementation(() => { throw new Error(message); });
    await expect(clients('team-mac').call('runtime.checkouts.retired', { machineId: 'team-mac', checkouts: [{ projectId: OVEN, workspaceId: TIMERS }] })).rejects.toThrow('The control request failed; try again');
  });
});

describe('a Worker of a former release, asking objects that run this one', () => {
  it('reads whose machine it is', async () => {
    expect(await catalog().machineEntry('team-mac')).toEqual({ label: 'team-mac', owner: null });
    expect(await catalog().machineEntry('mina-laptop')).toEqual({ label: 'mina-laptop', owner: 'p-mina' });
    expect(await catalog().machineEntry('no-such-machine')).toBeNull();
  });

  it('attaches a machine, starts a service and records a launch, naming no one', async () => {
    // A former Worker leaves the argument out, which arrives as undefined.
    await space(TIMERS).runtimeCacheAttachmentRequest({ projectId: OVEN, workspaceId: TIMERS, machineId: 'team-mac' }, undefined);
    expect((await catalog().machineAdmission('team-mac'))?.workspaces).toEqual([{ projectId: OVEN, workspaceId: TIMERS }]);
    // Asked as no one, it gets as far as the attachment, which is another one by now.
    await runInDurableObject(space(TIMERS), async (instance) => {
      await expect(instance.runtimeServices({ projectId: OVEN, workspaceId: TIMERS, command: { op: 'start', machineId: 'team-mac', attachmentId: 'an-older-one', generation: 1, name: 'web', source: 'declared' } }, undefined)).rejects.toThrow('Service attachment changed or is unavailable');
    });
    const launchId = crypto.randomUUID();
    expect(await env.TENANT_RELEASES.getByName(env.ACCOUNT_ID).recordLaunchProgress('team-mac', progress(launchId), undefined)).toBe(true);
    expect(await latestLaunch()).toBe(launchId);
  });
});
