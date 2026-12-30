import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { env, SELF, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { HttpResponse, http } from 'msw';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import {
  createSignedControlRequest,
  credentialProtocolBase64,
  signCredentialAuthorityGrant,
  type ControlOperation,
} from '@gitspace/protocol';
import {
  workerModuleKey,
  deploymentStatusSchema,
  launchProgressSchema,
  INSTALL_UPGRADES_SENTENCE,
  MACHINE_EXECUTION_PROTOCOL_VERSION,
  machineExecutionAdmissionSchema,
  machineReleaseUpdateSchema,
  platformDeployRequestSchema,
  releaseRecordSchema,
  RELEASES_INSTALL_MANAGED,
  tenantDesiredSchema,
  type PlatformDeployRequest,
  type ReleaseRecord,
  type ReleaseTarget,
  type StageReleaseInput,
  type TenantDesired,
} from '@gitspace/protocol/deployment';
import worker, { TenantReleasesDO, UserRelayDO } from '../src/index.js';
import * as LiveNotices from '../src/live-notices.js';
import * as ReleaseWorker from '../src/release-worker.js';
import { backToDefault, launchHeldRelease } from '../src/application.js';
import { network } from './network.js';
import { askLaunch } from './machines.js';
import { tenantRootPrivateKey } from './setup.js';
import { BudgetedDurableObject, WORKER_VERSION } from '../src/storage-quarantine.js';

/** The commit vitest.config.ts stamps this Worker with. */
const RUNNING = WORKER_VERSION ?? '';

// The fixture platform swaps no code: every object already runs the code under test, so none restarts for a launch
// (`release-rollout.test.ts` covers the restart).
beforeAll(() => { vi.spyOn(BudgetedDurableObject.prototype, 'restartForRelease').mockResolvedValue('current'); });

const machineSigningPrivateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 33);
const machineExchangePrivateKey = Uint8Array.from({ length: 32 }, (_, index) => 200 - index);
const HASH: `sha256:${string}` = `sha256:${'ab'.repeat(32)}`;

function stageInput(sha: string): StageReleaseInput {
  return {
    sha,
    inferenceVersion: 1,
    label: `workspace build ${sha}`,
    source: { kind: 'workspace', workspaceId: 'workspace-a', commit: 'a'.repeat(40), uncommittedFiles: 0 },
    artifacts: {
      worker: { key: `releases/${sha}/worker.manifest.json`, hash: HASH, size: 1024 },
      machine: { key: `releases/${sha}/machine.js`, hash: HASH, size: 2048 },
      frontend: { key: `releases/${sha}/frontend`, hash: HASH, size: 4096 },
    },
    worker: {
      mainModule: 'worker.mjs',
      compatibilityDate: '2026-08-27',
      compatibilityFlags: ['nodejs_compat'],
      durableObjects: [{ name: 'CREDENTIALS', className: 'CredentialVaultDO' }],
      resources: [
        { name: 'BLOBS', source: 'object-storage' },
        { name: 'DATA', source: 'object-storage' },
        { name: 'ACCOUNT_ID', source: 'account-id' },
        { name: 'TENANT_ID', source: 'tenant-id' },
        { name: 'AUTH_PUBLIC_KEY', source: 'root-public-key' },
        { name: 'RELAY_NAME', source: 'tenant-id' },
        { name: 'ACCOUNT_URL', source: 'application-url' },
        { name: 'RELAY_URL', source: 'transport-url' },
        { name: 'PLATFORM_URL', source: 'platform-url' },
        { name: 'PLATFORM_TOKEN', source: 'provider-token' },
        { name: 'ASSETS', source: 'public-assets' },
        { name: 'STORAGE_BUCKET', source: 'object-storage-name' },
      ],
      migrations: [{ tag: 'v1', newSqliteClasses: ['CredentialVaultDO'], deletedClasses: [] }],
    },
  };
}

describe('release sources migration', () => {
  it('gives stored records their source once and drops a launch recorded before launch sources', async () => {
    const commit = 'c'.repeat(40);
    const base = { inferenceVersion: 1, builtBy: 'desktop', createdAt: '2026-10-01T00:00:00.000Z', artifacts: { worker: null, machine: null, frontend: null }, worker: null, status: { worker: 'pending', frontend: 'pending', machines: {} }, error: null };
    await runInDurableObject(env.TENANT_RELEASES.getByName(`migration-${crypto.randomUUID()}`), async (_instance, state) => {
      const legacy = [
        { ...base, sha: `${commit}-dirty.0123456789ab`, label: 'feature @ cccccccccccc', workspaceId: 'workspace-a' },
        { ...base, sha: 'd'.repeat(64), label: `Default ${commit}`, workspaceId: null },
        { ...base, sha: 'channel:12', label: 'Channel build', workspaceId: null },
      ];
      for (const record of legacy) state.storage.sql.exec('INSERT OR REPLACE INTO releases(sha, created_at, record_json) VALUES (?, ?, ?)', record.sha, record.createdAt, JSON.stringify(record));
      state.storage.sql.exec('INSERT OR REPLACE INTO latest_launch(id, machine_id, record_json) VALUES (1, ?, ?)', 'desktop', JSON.stringify({ launchId: crypto.randomUUID(), workspaceId: 'workspace-a', targets: ['worker'], sha: null, phase: 'queued', message: '', status: 'running', error: null, startedAt: base.createdAt, updatedAt: base.createdAt }));
      // A new instance runs the constructor's migration over what an older release stored.
      new TenantReleasesDO(state, env);
      const stored = state.storage.sql.exec<{ sha: string; record_json: string }>('SELECT sha, record_json FROM releases').toArray();
      const sources = Object.fromEntries(stored.map(row => [row.sha, releaseRecordSchema.parse(JSON.parse(row.record_json)).source]));
      expect(sources).toEqual({
        [`${commit}-dirty.0123456789ab`]: { kind: 'workspace', workspaceId: 'workspace-a', commit, uncommittedFiles: null },
        ['d'.repeat(64)]: { kind: 'canonical', repository: 'https://github.com/inKibra/gitspace.sh.git', branch: null, commit },
        'channel:12': null,
      });
      expect(state.storage.sql.exec('SELECT id FROM latest_launch').toArray()).toEqual([]);
      // Running it again changes nothing.
      new TenantReleasesDO(state, env);
      expect(state.storage.sql.exec<{ record_json: string }>('SELECT record_json FROM releases ORDER BY sha').toArray().map(row => row.record_json)).toEqual(stored.sort((left, right) => left.sha.localeCompare(right.sha)).map(row => row.record_json));
    });
  });
});

describe('deployed release table', () => {
  it('an object holding releases stored before the deployed release table starts, keeps its default and selection, and takes a deployed release once', async () => {
    const stored = (sha: string) => ({ ...canonicalInput(sha), builtBy: 'account', createdAt: '2026-11-24T00:00:00.000Z', status: { worker: 'skipped', frontend: 'skipped', machines: {} }, error: null });
    await runInDurableObject(env.TENANT_RELEASES.getByName(`deployed-${crypto.randomUUID()}`), async (_instance, state) => {
      // What a release before the table stored: no deployed_release, a default and a selection.
      state.storage.sql.exec('DROP TABLE IF EXISTS deployed_release');
      for (const record of [stored('old-default'), stored('old-trial'), stored(RUNNING)]) {
        state.storage.sql.exec('INSERT INTO releases(sha, created_at, record_json) VALUES (?, ?, ?)', record.sha, record.createdAt, JSON.stringify(record));
      }
      state.storage.sql.exec('INSERT INTO default_release(id, sha) VALUES (1, ?)', 'old-default');
      state.storage.sql.exec('INSERT INTO release_selection(id, worker_sha, machine_sha, frontend_sha, updated_at) VALUES (1, NULL, ?, NULL, ?)', 'old-trial', '2026-11-24T00:00:00.000Z');
      // A new instance runs the constructor over what the older release stored.
      const releases = new TenantReleasesDO(state, env);
      expect(state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map(table => table.name)).toContain('deployed_release');
      expect(releases.defaultRelease()).toBe('old-default');
      expect(releases.deployedRelease()).toBeNull();
      expect(state.storage.sql.exec('SELECT worker_sha, machine_sha, frontend_sha FROM release_selection').toArray()).toEqual([{ worker_sha: null, machine_sha: 'old-trial', frontend_sha: null }]);

      releases.adoptDeployed(RUNNING);
      expect([releases.defaultRelease(), releases.deployedRelease()]).toEqual([RUNNING, RUNNING]);
      // Starting again keeps the table and what it holds.
      const restarted = new TenantReleasesDO(state, env);
      expect([restarted.defaultRelease(), restarted.deployedRelease()]).toEqual([RUNNING, RUNNING]);
    });
  });
});

describe('releases recorded with the OMP runtime', () => {
  it('reads a stored release without its OMP fields, rewrites it without them, and drops the OMP selection columns', async () => {
    const sha = 'e'.repeat(40);
    const omp = { key: `releases/${sha}/omp.manifest.json`, hash: HASH, size: 512 };
    const legacy = {
      ...stageInput(sha), builtBy: 'desktop', createdAt: '2026-09-01T00:00:00.000Z', error: null,
      artifacts: { ...stageInput(sha).artifacts, omp },
      omp: { upstreamVersion: '18.2.11', bunVersion: '1.3.0', packages: {}, patches: [] },
      status: { worker: 'pending', frontend: 'applied', machines: { home: 'applied' }, omps: { home: 'applied' } },
    };
    await runInDurableObject(env.TENANT_RELEASES.getByName(`omp-${crypto.randomUUID()}`), async (_instance, state) => {
      state.storage.sql.exec('DROP TABLE release_selection; DROP TABLE machines');
      state.storage.sql.exec('CREATE TABLE release_selection (id INTEGER PRIMARY KEY CHECK (id = 1), worker_sha TEXT, machine_sha TEXT, omp_sha TEXT, frontend_sha TEXT, updated_at TEXT NOT NULL)');
      state.storage.sql.exec('CREATE TABLE machines (machine_id TEXT PRIMARY KEY, sha TEXT, omp_sha TEXT, generation TEXT, updated_at TEXT NOT NULL)');
      state.storage.sql.exec('INSERT INTO release_selection VALUES (1, ?, ?, ?, ?, ?)', sha, sha, sha, sha, legacy.createdAt);
      state.storage.sql.exec('INSERT INTO machines VALUES (?, ?, ?, ?, ?)', 'home', sha, sha, 'generation-a', legacy.createdAt);
      state.storage.sql.exec('INSERT INTO releases(sha, created_at, record_json) VALUES (?, ?, ?)', sha, legacy.createdAt, JSON.stringify(legacy));
      // A new instance runs the constructor over what an older release stored.
      const releases = new TenantReleasesDO(state, env);
      const columns = (table: string) => state.storage.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map(column => column.name);
      expect(columns('release_selection')).toEqual(['id', 'worker_sha', 'machine_sha', 'frontend_sha', 'updated_at']);
      expect(columns('machines')).toEqual(['machine_id', 'sha', 'generation', 'updated_at']);
      expect(state.storage.sql.exec('SELECT machine_sha, frontend_sha FROM release_selection').toArray()).toEqual([{ machine_sha: sha, frontend_sha: sha }]);

      const read = await releases.setWorkerStatus(sha, { status: 'failed', error: 'upload refused', startupTimeMs: null });
      expect(read?.artifacts).toEqual(stageInput(sha).artifacts);
      expect(read?.status).toEqual({ worker: 'failed', frontend: 'applied', machines: { home: 'applied' } });
      expect(read).not.toHaveProperty('omp');
      const stored: unknown = JSON.parse(state.storage.sql.exec<{ record_json: string }>('SELECT record_json FROM releases WHERE sha = ?', sha).one().record_json);
      expect(stored).not.toHaveProperty('omp');
      expect(stored).toMatchObject({ error: 'upload refused' });
      expect(stored).toHaveProperty('artifacts', stageInput(sha).artifacts);
      expect(stored).toHaveProperty('status', { worker: 'failed', frontend: 'applied', machines: { home: 'applied' } });
    });
  });
});

async function tenant() {
  const userId = env.ACCOUNT_ID;
  const vault = env.CREDENTIALS.getByName(userId);
  const handle = env.TENANT_ID;
  network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({ control: { status: 'active' }, deployment: { active: null } })));
  await vault.bootstrap({
    userId,
    rootPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(tenantRootPrivateKey)),
    vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(7)),
  });
  await vault.registerDevice(signCredentialAuthorityGrant({
    version: 1,
    userId,
    machineId: 'machine-a',
    signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(machineSigningPrivateKey)),
    exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(machineExchangePrivateKey)),
    capabilities: ['space.control'],
    generation: 1,
  }, tenantRootPrivateKey));
  await env.FLEET_CATALOG.getByName(userId).putMachine({
    id: 'machine-a', label: 'Machine A', state: 'online', rpcEndpoint: 'https://machine-a.test/rpc',
    kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 1, operationId: null, error: null,
  });
  const control = async (operation: ControlOperation, payload: Record<string, unknown>, overrides: Partial<Env> = {}): Promise<unknown> => {
    // Someone asked the machine for each release it stages, launches or reports building.
    if (operation === 'deploy.stage' || operation === 'deploy.launch' || operation === 'deploy.launchProgress') await askLaunch('machine-a', typeof payload.sha === 'string' ? payload.sha : null);
    const request = new Request('https://tenant.test/v1/control', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(createSignedControlRequest({ userId, machineId: 'machine-a', operation, payload, signingPrivateKey: machineSigningPrivateKey })),
    });
    const response = Object.keys(overrides).length === 0 ? await SELF.fetch(request) : await worker.fetch(request, { ...env, ...overrides });
    const body = await response.json() as { status: string; value?: unknown; error?: { code: string; message: string } };
    if (response.status !== 200) throw new Error(`${operation} failed: ${body.error?.code} ${body.error?.message}`);
    return body.value;
  };
  return { userId, handle, control, origin: `https://${handle}.gitspace.sh` };
}

/** What the machines are told from here on: after the release object has told them of its first start. */
async function noticesFrom(releases: DurableObjectStub<TenantReleasesDO>) {
  await vi.waitFor(() => runInDurableObject(releases, (_instance, state) => { state.storage.sql.exec('SELECT 1 FROM announced_version').one(); }));
  const notices = vi.spyOn(UserRelayDO.prototype, 'notifyMachines');
  onTestFinished(() => { notices.mockRestore(); });
  return notices;
}

/** The account's status once its latest launch has ended, read from the release object, not through a browser. */
async function launchEnded(userId: string) {
  const releases = env.TENANT_RELEASES.getByName(userId);
  return vi.waitFor(async () => {
    const status = deploymentStatusSchema.parse(await releases.status(userId, { sha: null, version: null, startupTimeMs: null }));
    if (status.launch?.status === 'running') throw new Error('The launch is still running');
    return status;
  });
}

/** A commit of the GitSpace project, as the account's canonical launch stages it. */
function canonicalInput(sha: string): StageReleaseInput {
  return { ...stageInput(sha), source: { kind: 'canonical', repository: 'https://github.com/inKibra/gitspace.sh.git', branch: 'develop', commit: 'c'.repeat(40) } };
}

/** The platform swapping the tenant Worker: healthy while `healthy()` says so, else rolled back. Records each sha. */
function platformDeploys(healthy: () => boolean = () => true) {
  const deployed: string[] = [];
  network.use(http.post(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/deploy`, async ({ request }) => {
    const body = platformDeployRequestSchema.parse(await request.json());
    deployed.push(body.sha);
    return HttpResponse.json(healthy() ? { sha: body.sha, healthy: true, revertedTo: null, appliedMigrationTag: 'v1' } : { sha: body.sha, healthy: false, revertedTo: 'previous', appliedMigrationTag: 'v1' });
  }));
  return deployed;
}

describe('tenant releases', () => {
  it('reports the answering Worker stamp separately from a different platform deployment record', async () => {
    const { control } = await tenant();
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({ control: { status: 'active' }, deployment: { active: 'platform-record' } })));
    expect(await control('deploy.status', {})).toMatchObject({
      current: {
        worker: { sha: RUNNING, version: RUNNING },
        platformWorker: { sha: 'platform-record', version: 'platform-record' },
      },
      upgrades: 'account',
    });
  });

  it('keeps the latest launch its building machine reports and ignores an older report of the same launch', async () => {
    const { control } = await tenant();
    expect(deploymentStatusSchema.parse(await control('deploy.status', {})).launch).toBeNull();
    const queued = { launchId: crypto.randomUUID(), source: { kind: 'workspace', workspaceId: 'workspace-a' }, targets: ['frontend'], sha: null, phase: 'queued', message: 'Preparing the build', status: 'running', error: null, startedAt: '2026-10-09T10:00:00.000Z', updatedAt: '2026-10-09T10:00:00.000Z' };
    const building = { ...queued, sha: 'b'.repeat(40), phase: 'build', message: 'building frontend', updatedAt: '2026-10-09T10:01:00.000Z' };
    await control('deploy.launchProgress', queued);
    await control('deploy.launchProgress', building);
    await control('deploy.launchProgress', queued);
    expect(deploymentStatusSchema.parse(await control('deploy.status', {})).launch).toEqual(building);
    const next = { ...queued, launchId: crypto.randomUUID(), startedAt: '2026-10-09T09:00:00.000Z', updatedAt: '2026-10-09T09:00:00.000Z' };
    await control('deploy.launchProgress', next);
    expect(deploymentStatusSchema.parse(await control('deploy.status', {})).launch).toEqual(next);
  });

  it('records a launch finished when its release is applied, without the launching machine reporting it', async () => {
    const { control } = await tenant();
    const input = stageInput('self-launch');
    await control('deploy.stage', input);
    // The building machine's last report before it is replaced by the release it launches.
    const launching = { launchId: crypto.randomUUID(), source: { kind: 'workspace', workspaceId: 'workspace-a' }, targets: ['frontend'], sha: input.sha, phase: 'launch', message: 'launching into frontend', status: 'running', error: null, startedAt: '2026-10-09T10:00:00.000Z', updatedAt: '2026-10-09T10:01:00.000Z' };
    await control('deploy.launchProgress', launching);
    await control('deploy.launch', { sha: input.sha, targets: ['frontend'] });
    expect(deploymentStatusSchema.parse(await control('deploy.status', {})).launch).toMatchObject({ launchId: launching.launchId, phase: 'launched', status: 'succeeded', message: 'worker=skipped machine=skipped frontend=applied', error: null });
  });

  it('a Worker launch is finished by the version it launched, whose old version may never answer the launch call', async () => {
    const { userId, control } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    const input = stageInput('worker-self-launch');
    await control('deploy.stage', input);
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({ control: { status: 'active' }, deployment: { active: RUNNING } })));
    await env.CREDENTIALS.getByName(userId).ensureInference();
    const launching = { launchId: crypto.randomUUID(), source: { kind: 'workspace', workspaceId: 'workspace-a' }, targets: ['worker', 'frontend'], sha: input.sha, phase: 'launch', message: 'launching into worker, frontend', status: 'running', error: null, startedAt: '2026-10-09T10:00:00.000Z', updatedAt: '2026-10-09T10:01:00.000Z' };
    await control('deploy.launchProgress', launching);
    // The launch call deploys the Worker and is cut off before it records anything.
    await releases.launch({ sha: input.sha, targets: ['worker', 'frontend'] });
    await releases.certifyOwnLaunch('some-other-version');
    // It starts to answer the platform's probe, which rolls it back: the platform never runs it.
    const waits = vi.spyOn(ReleaseWorker, 'pause').mockResolvedValue(undefined);
    onTestFinished(() => { waits.mockRestore(); });
    await releases.certifyOwnLaunch(input.sha);
    expect(deploymentStatusSchema.parse(await control('deploy.status', {}))).toMatchObject({ launch: { status: 'running', phase: 'launch' }, desired: { frontend: null } });
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({ control: { status: 'active' }, deployment: { active: input.sha } })));
    await releases.certifyOwnLaunch(input.sha);
    expect(await releases.status(userId, { sha: null, version: null, startupTimeMs: null })).toMatchObject({
      launch: { launchId: launching.launchId, phase: 'launched', status: 'succeeded', message: 'worker=applied machine=skipped frontend=applied' },
      desired: { worker: input.sha, frontend: input.sha },
    });
  });

  it('keeps each machine\'s reason it failed a release, which the Worker applying it does not clear, until that machine applies it or the release is launched to machines again', async () => {
    const { userId, control } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    const input = stageInput('machine-errors');
    await control('deploy.stage', input);
    await releases.machineApplied('machine-a', { sha: input.sha, target: 'machine', generation: 'generation-a', status: 'failed', error: 'Executable platform linux is incompatible with host darwin' });
    await releases.machineApplied('machine-b', { sha: input.sha, target: 'machine', generation: 'generation-b', status: 'failed', error: 'This release runs on Bun 1.4.0; this machine runs Bun 1.3.2' });
    await releases.launch({ sha: input.sha, targets: ['worker'] });
    await releases.setWorkerStatus(input.sha, { status: 'applied', error: null, startupTimeMs: null });
    const record = async () => deploymentStatusSchema.parse(await releases.status(userId, { sha: null, version: null, startupTimeMs: null })).releases.find(release => release.sha === input.sha);
    expect((await record())?.machineErrors).toEqual({ 'machine-a': 'Executable platform linux is incompatible with host darwin', 'machine-b': 'This release runs on Bun 1.4.0; this machine runs Bun 1.3.2' });
    await releases.machineApplied('machine-a', { sha: input.sha, target: 'machine', generation: 'generation-a2', status: 'applied' });
    expect((await record())?.machineErrors).toEqual({ 'machine-b': 'This release runs on Bun 1.4.0; this machine runs Bun 1.3.2' });
    // Launching it to machines again asks the machine that failed it to try again.
    await releases.launch({ sha: input.sha, targets: ['machine'] });
    expect(await record()).toMatchObject({ status: { machines: { 'machine-a': 'applied' } }, machineErrors: {}, machineLaunchedAt: expect.any(String) });
    expect((await record())?.status.machines['machine-b']).toBeUndefined();
  });

  it('reports a machine that failed the release it is asked to follow as running its old release, with the failed one and its reason', async () => {
    const { userId, control } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    const running = stageInput('machine-runs');
    const taken = stageInput('machine-takes');
    await control('deploy.stage', running);
    await control('deploy.stage', taken);
    await releases.launch({ sha: running.sha, targets: ['machine'] });
    await releases.machineApplied('machine-a', { sha: running.sha, target: 'machine', generation: 'generation-a', status: 'applied' });
    await releases.machineProtocol('machine-a', { version: MACHINE_EXECUTION_PROTOCOL_VERSION });
    await releases.launch({ sha: taken.sha, targets: ['machine'] });
    const execution = async () => deploymentStatusSchema.parse(await releases.status(userId, { sha: null, version: null, startupTimeMs: null })).machineExecution?.['machine-a'];
    expect(await execution()).toMatchObject({ targetSha: taken.sha, runningSha: running.sha, update: { sha: taken.sha, state: 'updating', error: null } });
    // A machine holding the update back says since when; a wait for another release, and one a later report leaves out, are over.
    const since = '2026-12-26T09:05:00.000Z';
    await releases.machineProtocol('machine-a', { version: MACHINE_EXECUTION_PROTOCOL_VERSION, waiting: { sha: taken.sha, since } });
    expect((await execution())?.update).toEqual({ sha: taken.sha, state: 'updating', error: null, waitingSince: since });
    await releases.machineProtocol('machine-a', { version: MACHINE_EXECUTION_PROTOCOL_VERSION, waiting: { sha: running.sha, since } });
    expect((await execution())?.update).toEqual({ sha: taken.sha, state: 'updating', error: null });
    await releases.machineProtocol('machine-a', { version: MACHINE_EXECUTION_PROTOCOL_VERSION, waiting: { sha: taken.sha, since } });
    await releases.machineProtocol('machine-a', { version: MACHINE_EXECUTION_PROTOCOL_VERSION });
    expect((await execution())?.update).toEqual({ sha: taken.sha, state: 'updating', error: null });
    expect(await releases.failedUpdates(['machine-a'])).toEqual([]);
    await releases.machineApplied('machine-a', { sha: taken.sha, target: 'machine', generation: 'generation-a', status: 'failed', error: 'This release runs on Bun 1.4.4; this machine runs Bun 1.4.0' });
    expect(await releases.failedUpdates(['machine-a', 'machine-b'])).toEqual([{ machineId: 'machine-a', release: taken.label, error: 'This release runs on Bun 1.4.4; this machine runs Bun 1.4.0' }]);
    // `admission` is the execution protocol's: the machine is admitted to run agents while it runs its old release.
    expect(await execution()).toEqual({ version: MACHINE_EXECUTION_PROTOCOL_VERSION, required: MACHINE_EXECUTION_PROTOCOL_VERSION, admission: 'ready', targetSha: taken.sha, error: null, runningSha: running.sha, update: { sha: taken.sha, state: 'failed', error: 'This release runs on Bun 1.4.4; this machine runs Bun 1.4.0' } });
    // What a machine reads keeps its names, so one on an older release still follows its target: its admission says
    // `state`/`releaseSha`, and its status carries no `machineExecution` for the older schema (rc.98's) to refuse.
    expect(await releases.machineProtocol('machine-a', { version: MACHINE_EXECUTION_PROTOCOL_VERSION })).toEqual({ version: MACHINE_EXECUTION_PROTOCOL_VERSION, required: MACHINE_EXECUTION_PROTOCOL_VERSION, state: 'ready', releaseSha: taken.sha, error: null });
    const sent = await control('deploy.status', {});
    expect(sent).not.toHaveProperty('machineExecution');
    const olderMachineStatus = deploymentStatusSchema.extend({ machineExecution: z.record(z.string(), machineExecutionAdmissionSchema.extend({ runningSha: z.string().nullable().optional(), update: machineReleaseUpdateSchema.nullable().optional() })).optional() });
    expect(olderMachineStatus.parse(sent).desired.machine).toBe(taken.sha);
    await releases.machineApplied('machine-a', { sha: taken.sha, target: 'machine', generation: 'generation-b', status: 'applied' });
    expect(await execution()).toMatchObject({ targetSha: taken.sha, runningSha: taken.sha, update: null });
  });

  it('launching the selected release to machines again tells the machines, which is how one that failed it hears to try again', async () => {
    const { userId, control } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    const input = stageInput('machine-retry');
    await control('deploy.stage', input);
    await releases.launch({ sha: input.sha, targets: ['machine'] });
    await releases.machineApplied('machine-a', { sha: input.sha, target: 'machine', generation: 'generation-a', status: 'failed', error: 'Complete successor host failed readiness' });
    const notices = vi.spyOn(UserRelayDO.prototype, 'notifyMachines');
    onTestFinished(() => { notices.mockRestore(); });
    await releases.launch({ sha: input.sha, targets: ['machine'] });
    await vi.waitFor(() => expect(notices).toHaveBeenCalledWith('all', { topics: ['release'] }));
  });

  it('a staged release is not launched to any target until a launch starts it there', async () => {
    const { userId } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    const status = async (sha: string) => deploymentStatusSchema.parse(await releases.status(userId, { sha: null, version: null, startupTimeMs: null })).releases.find(release => release.sha === sha)?.status;
    expect((await releases.stage(stageInput('staged-only'), 'machine-a')).status).toEqual({ worker: 'skipped', frontend: 'skipped', machines: {} });
    expect(await status('staged-only')).toEqual({ worker: 'skipped', frontend: 'skipped', machines: {} });
    expect((await releases.launch({ sha: 'staged-only', targets: ['frontend'] }))?.record.status).toEqual({ worker: 'skipped', frontend: 'applied', machines: {} });
    expect((await releases.launch({ sha: 'staged-only', targets: ['worker'] }))?.record.status).toEqual({ worker: 'pending', frontend: 'applied', machines: {} });
    expect(await status('staged-only')).toEqual({ worker: 'pending', frontend: 'applied', machines: {} });
  });

  it('a release stored pending where it was never launched, or whose pending Worker another release replaced, reads as not launched there', async () => {
    const { userId, control } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    const deployed = platformDeploys();
    const status = async (sha: string) => deploymentStatusSchema.parse(await releases.status(userId, { sha: null, version: null, startupTimeMs: null })).releases.find(release => release.sha === sha)?.status;
    // Stored by a release whose staging started every target `pending`: a default adopted at account setup, never launched.
    const adopted = { ...canonicalInput('adopted-default'), builtBy: 'account', createdAt: '2026-11-24T00:00:00.000Z', status: { worker: 'pending', frontend: 'pending', machines: {} }, error: null };
    await runInDurableObject(releases, async (_instance, state) => {
      state.storage.sql.exec('INSERT INTO releases(sha, created_at, record_json) VALUES (?, ?, ?)', adopted.sha, adopted.createdAt, JSON.stringify(adopted));
      state.storage.sql.exec('INSERT INTO default_release(id, sha) VALUES (1, ?)', adopted.sha);
    });
    expect(await status('adopted-default')).toEqual({ worker: 'skipped', frontend: 'skipped', machines: {} });
    // Launching its frontend starts no Worker swap.
    await control('deploy.launch', { sha: 'adopted-default', targets: ['frontend'] });
    expect(await status('adopted-default')).toEqual({ worker: 'skipped', frontend: 'applied', machines: {} });
    expect(deployed).toEqual([]);
    // A Worker launch awaiting its swap is pending until another release takes the Worker.
    await releases.stage(stageInput('first-worker'), 'machine-a');
    await releases.launch({ sha: 'first-worker', targets: ['worker'] });
    expect(await status('first-worker')).toMatchObject({ worker: 'pending' });
    // Launching its frontend meanwhile leaves the Worker launch to its swap.
    await control('deploy.launch', { sha: 'first-worker', targets: ['frontend'] });
    expect(await status('first-worker')).toMatchObject({ worker: 'pending', frontend: 'applied' });
    expect(deployed).toEqual([]);
    await releases.stage(stageInput('second-worker'), 'machine-a');
    await releases.launch({ sha: 'second-worker', targets: ['worker'] });
    expect(await status('first-worker')).toMatchObject({ worker: 'skipped' });
    expect(await status('second-worker')).toMatchObject({ worker: 'pending' });
  });

  it('every release status the account sends machines parses under the schema of machines on rc.81', async () => {
    // rc.81's `releaseStatusSchema` (437b9fe2): a value outside it fails that machine's parse of the whole answer.
    const rc81Status = z.enum(['pending', 'applied', 'failed', 'skipped']);
    const rc81Record = z.object({ status: z.object({ worker: rc81Status, frontend: rc81Status, machines: z.record(z.string(), rc81Status) }) });
    const { userId, control } = await tenant();
    const stored = { ...canonicalInput('stored-pending'), builtBy: 'account', createdAt: '2026-11-24T00:00:00.000Z', status: { worker: 'pending', frontend: 'pending', machines: {} }, error: null };
    await runInDurableObject(env.TENANT_RELEASES.getByName(userId), async (_instance, state) => {
      state.storage.sql.exec('INSERT INTO releases(sha, created_at, record_json) VALUES (?, ?, ?)', stored.sha, stored.createdAt, JSON.stringify(stored));
    });
    rc81Record.parse(await control('deploy.stage', stageInput('never-launched')));
    rc81Record.parse(await control('deploy.stage', stageInput('launched')));
    z.object({ record: rc81Record }).parse(await control('deploy.launch', { sha: 'launched', targets: ['frontend', 'machine'] }));
    const sent = z.object({ releases: z.array(rc81Record.extend({ sha: z.string() })) }).parse(await control('deploy.status', {}));
    expect(sent.releases.map(release => release.sha).sort()).toEqual(['launched', 'never-launched', 'stored-pending']);
  });

  it('machines and new computers follow the default release, never a newer release a machine applied', async () => {
    const { userId } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    const portable = (sha: string) => ({ ...canonicalInput(sha), artifacts: { worker: null, machine: null, frontend: null, portable: { key: `releases/${sha}/portable.manifest.json`, hash: HASH, size: 1 } }, worker: null });
    const followed = async (machineId: string) => deploymentStatusSchema.parse(await releases.status(userId, { sha: null, version: null, startupTimeMs: null }, machineId)).desired.machine;
    await releases.stage(portable('default-one'), 'machine-a');
    expect(await followed('machine-b')).toBeNull();
    expect(await releases.installRelease()).toBeNull();
    await releases.adoptDefault('default-one');
    expect(await followed('machine-b')).toBe('default-one');
    expect(await releases.installRelease()).toMatchObject({ sha: 'default-one' });
    await releases.stage(portable('trial-two'), 'machine-a');
    await releases.machineApplied('machine-a', { sha: 'trial-two', target: 'machine', generation: 'generation-2', status: 'applied' });
    expect(await followed('machine-b')).toBe('default-one');
    expect(await releases.installRelease()).toMatchObject({ sha: 'default-one' });
    // A selected machine release is what every machine and new computer runs.
    await releases.launch({ sha: 'trial-two', targets: ['machine'] });
    expect(await followed('machine-b')).toBe('trial-two');
    expect(await releases.installRelease()).toMatchObject({ sha: 'trial-two' });
  });

  const creations: Array<{ name: string; sha: string; adopt: 'deployed' | 'default'; status: { worker: string; frontend: string } }> = [
    { name: 'this Worker\'s own commit, applied', sha: RUNNING, adopt: 'deployed', status: { worker: 'applied', frontend: 'applied' } },
    { name: 'another commit, not launched', sha: 'not-this-worker', adopt: 'default', status: { worker: 'skipped', frontend: 'skipped' } },
  ];
  it.each(creations)('a new account takes the release it was created from as its default: $name', async ({ sha, adopt, status }) => {
    const { userId } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    await releases.stage(canonicalInput(sha), 'machine-a');
    await (adopt === 'deployed' ? releases.adoptDeployed(sha) : releases.adoptDefault(sha));
    const read = deploymentStatusSchema.parse(await releases.status(userId, { sha: null, version: null, startupTimeMs: null }));
    expect(read.defaultRelease).toBe(sha);
    expect(read.desired).toEqual({ worker: null, machine: null, frontend: null, updatedAt: new Date(0).toISOString() });
    expect(read.releases.find(release => release.sha === sha)?.status).toMatchObject(status);
  });

  it('the release this Worker was deployed with becomes the default over another, once, and every target follows it', async () => {
    const { userId } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    const read = async () => deploymentStatusSchema.parse(await releases.status(userId, { sha: null, version: null, startupTimeMs: null }));
    for (const sha of ['first-deploy', RUNNING, 'trial', 'next']) await releases.stage(canonicalInput(sha), 'machine-a');
    await releases.adoptDefault('first-deploy');
    await releases.launch({ sha: 'trial', targets: ['machine', 'frontend'] });
    // A release of another commit is not what runs: nothing changes.
    await releases.adoptDeployed('trial');
    expect(await read()).toMatchObject({ defaultRelease: 'first-deploy', desired: { worker: null, machine: 'trial', frontend: 'trial' } });

    // A launch still waiting for its Worker is over: the platform naming that Worker later selects nothing.
    await releases.launch({ sha: 'next', targets: ['worker', 'machine'] });
    await releases.adoptDeployed(RUNNING);
    await releases.status(userId, { sha: 'next', version: null, startupTimeMs: null });
    const adopted = await read();
    expect(adopted).toMatchObject({ defaultRelease: RUNNING, desired: { worker: null, machine: null, frontend: null } });
    expect(adopted.releases.find(release => release.sha === RUNNING)?.status).toMatchObject({ worker: 'applied', frontend: 'applied' });
    expect(adopted.releases.find(release => release.sha === 'first-deploy')?.status).toMatchObject({ worker: 'skipped', frontend: 'skipped' });

    // Once: a default a later launch makes, and a trial, stand while a Worker deployed with this pin still answers.
    await releases.launch({ sha: 'next', targets: ['worker', 'machine', 'frontend'] });
    await releases.setWorkerStatus('next', { status: 'applied', error: null, startupTimeMs: null });
    await releases.launch({ sha: 'trial', targets: ['machine'] });
    await releases.adoptDeployed(RUNNING);
    expect(await read()).toMatchObject({ defaultRelease: 'next', desired: { worker: 'next', machine: 'trial', frontend: 'next' } });
  });

  it('a direct install launches a release to machines only: a Worker or frontend target is refused with RELEASES_INSTALL_MANAGED', async () => {
    const { control } = await tenant();
    const direct: Partial<Env> = { PLATFORM_URL: undefined, PLATFORM_TOKEN: undefined };
    await control('deploy.stage', stageInput('install-trial'));
    for (const targets of [['worker'], ['frontend'], ['worker', 'machine', 'frontend']]) {
      await expect(control('deploy.launch', { sha: 'install-trial', targets }, direct)).rejects.toThrow(`deploy.launch failed: ${RELEASES_INSTALL_MANAGED} ${INSTALL_UPGRADES_SENTENCE}`);
    }
    expect(deploymentStatusSchema.parse(await control('deploy.status', {})).desired).toMatchObject({ worker: null, machine: null, frontend: null });
    const launched = z.object({ desired: tenantDesiredSchema }).parse(await control('deploy.launch', { sha: 'install-trial', targets: ['machine'] }, direct));
    expect(launched.desired).toMatchObject({ worker: null, machine: 'install-trial', frontend: null });
  });

  it('a launch left running is ended by its building machine restarting, and only by that', async () => {
    const { userId, control } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    const input = stageInput('restart-settles');
    await control('deploy.stage', input);
    const base = { source: { kind: 'workspace', workspaceId: 'workspace-a' }, targets: ['frontend', 'machine'], sha: input.sha, status: 'running', error: null, startedAt: '2026-10-09T10:00:00.000Z', updatedAt: '2026-10-09T10:01:00.000Z' };
    const status = async () => deploymentStatusSchema.parse(await control('deploy.status', {})).launch;

    // Died during the build: another machine's restart and a process that started before the last report change nothing.
    const building = { ...base, launchId: crypto.randomUUID(), phase: 'build', message: 'building frontend' };
    await control('deploy.launchProgress', building);
    await releases.launcherStarted('machine-b', { runningSha: null, startedAt: '2026-10-09T10:05:00.000Z' });
    await releases.launcherStarted('machine-a', { runningSha: null, startedAt: '2026-10-09T10:00:30.000Z' });
    expect(await status()).toMatchObject({ status: 'running', phase: 'build' });
    await releases.launcherStarted('machine-a', { runningSha: null, startedAt: '2026-10-09T10:05:00.000Z' });
    expect(await status()).toMatchObject({ launchId: building.launchId, status: 'failed', error: 'Interrupted: the building machine restarted during build.' });

    // Replaced by the release it was launching: the launch went through.
    const launching = { ...base, launchId: crypto.randomUUID(), phase: 'launch', message: 'launching into frontend, machine' };
    await control('deploy.launchProgress', launching);
    await releases.launch({ sha: input.sha, targets: ['frontend', 'machine'] });
    await releases.launcherStarted('machine-a', { runningSha: input.sha, startedAt: '2026-10-09T10:05:00.000Z' });
    expect(await status()).toMatchObject({ launchId: launching.launchId, status: 'succeeded', phase: 'launched' });
  });

  it('discarding ends only the running launch it names, and the machine\'s next report still wins', async () => {
    const { userId, control } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    const running = { launchId: crypto.randomUUID(), source: { kind: 'workspace', workspaceId: 'workspace-a' }, targets: ['frontend'], sha: null, phase: 'install', message: 'installing', status: 'running', error: null, startedAt: '2026-10-09T10:00:00.000Z', updatedAt: '2026-10-09T10:01:00.000Z' };
    await control('deploy.launchProgress', running);
    await releases.discardLaunch(crypto.randomUUID());
    expect(deploymentStatusSchema.parse(await control('deploy.status', {})).launch).toMatchObject({ status: 'running' });
    await releases.discardLaunch(running.launchId);
    expect(deploymentStatusSchema.parse(await control('deploy.status', {})).launch).toMatchObject({ status: 'failed', error: 'Discarded: no machine was reporting this launch.' });
    await control('deploy.launchProgress', { ...running, phase: 'build', message: 'building frontend', updatedAt: new Date(Date.now() + 60_000).toISOString() });
    expect(deploymentStatusSchema.parse(await control('deploy.status', {})).launch).toMatchObject({ status: 'running', phase: 'build' });
  });

  it('does not let a compatible machine-only rebuild certify retained legacy Worker and frontend artifacts', async () => {
    const { userId } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    const input = stageInput('mixed-capabilities');
    await releases.stage({ ...input, inferenceVersion: undefined }, 'machine-a');
    await releases.stage({
      ...input, artifacts: { worker: null, frontend: null, machine: input.artifacts.machine }, worker: null,
    }, 'machine-a');
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({ control: { status: 'active' }, deployment: { active: RUNNING } })));
    await env.CREDENTIALS.getByName(userId).ensureInference();
    await expect(Promise.resolve(releases.launch({ sha: input.sha, targets: ['worker', 'frontend'] }))).rejects.toThrow();
    const rejected = await releases.status(userId, { sha: null, version: null, startupTimeMs: null });
    expect(rejected.desired).toMatchObject({ worker: null, machine: null, frontend: null });

    // Replacing every legacy target with a compatible build permits forward repair.
    await releases.stage(input, 'machine-a');
    await releases.stage({
      ...input, artifacts: { worker: null, frontend: null, machine: input.artifacts.machine }, worker: null,
    }, 'machine-a');
    const launched = await releases.launch({ sha: input.sha, targets: ['worker', 'frontend'] });
    expect(launched!.desired).toMatchObject({ worker: input.sha });
  });

  it('keeps the deployed frontend and Worker launchable when machine recovery stages the same revision', async () => {
    const { userId, control, origin } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    const input = stageInput('split-targets');
    const html = '<!doctype html><title>retained frontend</title>';
    await env.DATA.put(`users/${userId}/releases/split-targets/frontend/index.html`, html);
    await control('deploy.stage', { ...input, artifacts: { ...input.artifacts, machine: null } });
    await releases.launch({ sha: input.sha, targets: ['worker', 'frontend'] });
    await releases.setWorkerStatus(input.sha, { status: 'applied', error: null, startupTimeMs: null });
    await control('deploy.stage', {
      ...input, artifacts: { worker: null, machine: input.artifacts.machine, frontend: null },
      worker: null,
    });
    await control('deploy.launch', { sha: input.sha, targets: ['machine'] });
    expect(await (await SELF.fetch(new Request(`${origin}/`))).text()).toBe(html);
    const status = deploymentStatusSchema.parse(await control('deploy.status', {}));
    expect(status.desired).toMatchObject({ worker: input.sha, frontend: input.sha, machine: input.sha });
    expect(status.releases[0]?.status).toMatchObject({ worker: 'applied', frontend: 'applied' });
    const relaunched = await releases.launch({ sha: input.sha, targets: ['worker'] });
    expect(relaunched?.record.status.worker).toBe('pending');
  });

  it('a Worker the platform refuses leaves the computers and the web app where they are, and its error says so', async () => {
    const { userId, control } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    network.use(http.post(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/deploy`, () => new HttpResponse(null, { status: 503 })));
    const staged = releaseRecordSchema.parse(await control('deploy.stage', stageInput('abc123')));
    expect(staged).toMatchObject({ sha: 'abc123', builtBy: 'machine-a', status: { worker: 'skipped', frontend: 'skipped', machines: {} }, error: null });
    await releases.stage(stageInput('running'), 'machine-a');
    const notices = await noticesFrom(releases);
    await releases.launch({ sha: 'running', targets: ['machine'] });
    await vi.waitFor(() => expect(notices).toHaveBeenCalledOnce());
    notices.mockClear();
    const launching = { launchId: crypto.randomUUID(), source: { kind: 'workspace', workspaceId: 'workspace-a' }, targets: ['worker', 'machine', 'frontend'], sha: 'abc123', phase: 'launch', message: 'launching', status: 'running', error: null, startedAt: '2026-10-09T10:00:00.000Z', updatedAt: '2026-10-09T10:01:00.000Z' };
    await control('deploy.launchProgress', launching);

    const launched = z.object({ record: releaseRecordSchema, desired: tenantDesiredSchema }).parse(await control('deploy.launch', { sha: 'abc123', targets: ['worker', 'machine', 'frontend'] }));
    expect(launched.record.status).toEqual({ worker: 'failed', frontend: 'skipped', machines: {} });
    expect(launched.desired).toMatchObject({ worker: null, machine: 'running', frontend: null });
    expect(notices).not.toHaveBeenCalled();

    const status = deploymentStatusSchema.parse(await control('deploy.status', {}));
    expect(status.desired).toMatchObject({ worker: null, machine: 'running', frontend: null });
    expect(status.current).toEqual({
      worker: { sha: RUNNING, version: RUNNING },
      platformWorker: { sha: null, version: null }, machines: {},
    });
    const refused = status.releases.find((release) => release.sha === 'abc123');
    expect(refused?.status.worker).toBe('failed');
    expect(refused?.error).toMatch(/HTTP 503.*Nothing else changed\. Still on the release from before: the computers and the web app\.$/);
    // The person who launched it reads the same.
    expect(status.launch).toMatchObject({ status: 'failed', error: refused?.error });
  });

  it('selects the computers and the web app of a Worker launch, and tells the machines, once the Worker is live', async () => {
    const { userId } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    await releases.stage(canonicalInput('whole'), 'machine-a');
    const notices = await noticesFrom(releases);
    expect((await releases.launch({ sha: 'whole', targets: ['worker', 'machine', 'frontend'] }))?.desired).toMatchObject({ worker: 'whole', machine: null, frontend: null });
    expect(notices).not.toHaveBeenCalled();
    await releases.setWorkerStatus('whole', { status: 'applied', error: null, startupTimeMs: null });
    expect(await releases.status(userId, { sha: null, version: null, startupTimeMs: null })).toMatchObject({ defaultRelease: 'whole', desired: { worker: 'whole', machine: 'whole', frontend: 'whole' } });
    await vi.waitFor(() => expect(notices).toHaveBeenCalledWith('all', { topics: ['release'] }));
  });

  it('a Worker recorded as failed because the platform\'s answer was lost is applied once the platform says it runs, and its launch with it', async () => {
    const { userId, control } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    await releases.stage(stageInput('lost-answer'), 'machine-a');
    await control('deploy.launchProgress', { launchId: crypto.randomUUID(), source: { kind: 'workspace', workspaceId: 'workspace-a' }, targets: ['worker', 'machine'], sha: 'lost-answer', phase: 'launch', message: 'launching', status: 'running', error: null, startedAt: '2026-10-09T10:00:00.000Z', updatedAt: '2026-10-09T10:01:00.000Z' });
    await releases.launch({ sha: 'lost-answer', targets: ['worker', 'machine'] });
    const failed = await releases.setWorkerStatus('lost-answer', { status: 'failed', error: 'Platform /deploy failed', startupTimeMs: null });
    await releases.finishLaunch(releaseRecordSchema.parse(failed), ['worker', 'machine']);
    expect(await releases.status(userId, { sha: 'other', version: null, startupTimeMs: null })).toMatchObject({ desired: { worker: null, machine: null }, launch: { status: 'failed' } });
    const live = deploymentStatusSchema.parse(await releases.status(userId, { sha: 'lost-answer', version: null, startupTimeMs: null }));
    expect(live).toMatchObject({ desired: { worker: 'lost-answer', machine: 'lost-answer' }, launch: { status: 'succeeded', error: null } });
    expect(live.releases[0]).toMatchObject({ status: { worker: 'applied' }, error: null });
  });

  it('a machine that reads the status as the version it launched starts is answered once the platform says that version runs', async () => {
    const { userId } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    await releases.stage(stageInput(RUNNING), 'machine-a');
    await releases.launch({ sha: RUNNING, targets: ['worker', 'machine'] });
    // The platform's probe has not ended when the version starts. It ends once the machine's read waits for it.
    let asked = 0;
    const waiting = Promise.withResolvers<void>();
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, async () => {
      if (++asked > 1) await waiting.promise;
      return HttpResponse.json({ control: { status: 'active' }, deployment: { active: asked > 1 ? RUNNING : 'former' } });
    }));
    // The wait between two questions passes at once; the bound on the machine's wait never does.
    const waits = vi.spyOn(ReleaseWorker, 'pause').mockImplementation(ms => {
      if (ms !== 10_000) return Promise.resolve();
      waiting.resolve();
      return new Promise(() => {});
    });
    onTestFinished(() => { waiting.resolve(); waits.mockRestore(); });
    await runInDurableObject(releases, async (_instance, state) => {
      const started = new TenantReleasesDO(state, env);
      const read = await started.status(userId, { sha: 'former', version: null, startupTimeMs: null }, 'machine-a');
      expect(read).toMatchObject({ desired: { worker: RUNNING, machine: RUNNING } });
      expect(read.releases[0]).toMatchObject({ status: { worker: 'applied' }, error: null });
    });
  });

  it.each(['selected', 'followed as the default'])('a refused relaunch of the Worker that already runs, %s, leaves the computers and that Worker as they are; only the launch failed', async (how) => {
    const { userId, control } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    const sha = how === 'selected' ? 'again' : RUNNING;
    await releases.stage(canonicalInput(sha), 'machine-a');
    if (how === 'selected') {
      await releases.launch({ sha, targets: ['worker'] });
      await releases.setWorkerStatus(sha, { status: 'applied', error: null, startupTimeMs: null });
    } else await releases.adoptDeployed(sha);
    const read = async () => deploymentStatusSchema.parse(await releases.status(userId, { sha, version: null, startupTimeMs: null }));
    const before = await read();
    await control('deploy.launchProgress', { launchId: crypto.randomUUID(), source: { kind: 'workspace', workspaceId: 'workspace-a' }, targets: ['worker', 'machine'], sha, phase: 'launch', message: 'launching', status: 'running', error: null, startedAt: '2026-10-09T10:00:00.000Z', updatedAt: '2026-10-09T10:01:00.000Z' });
    await releases.launch({ sha, targets: ['worker', 'machine'] });
    // A page reads the status meanwhile: that this Worker runs says nothing about its launch.
    expect(await read()).toMatchObject({ desired: { machine: null }, launch: { status: 'running' } });
    // The machine that launched it is told that its launch failed.
    expect(await releases.setWorkerStatus(sha, { status: 'failed', error: 'upload refused', startupTimeMs: null })).toMatchObject({ status: { worker: 'failed' }, error: expect.stringContaining('upload refused') });
    const after = await read();
    expect(after).toMatchObject({ desired: { worker: before.desired.worker, machine: null }, launch: { status: 'failed', error: expect.stringContaining('upload refused') } });
    expect(after.releases[0]).toMatchObject({ status: { worker: 'applied' }, error: null });
    // The launch is over: the release object starting again as this release does not take it up.
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({ control: { status: 'active' }, deployment: { active: sha } })));
    await releases.certifyOwnLaunch(sha);
    expect(await read()).toMatchObject({ desired: { machine: null }, launch: { status: 'failed' } });
  });

  it('a Worker the platform could not replace again is the one selected, though its launch failed, and the computers stay', async () => {
    const { userId } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    for (const sha of ['before', 'stuck']) await releases.stage(stageInput(sha), 'machine-a');
    await releases.launch({ sha: 'before', targets: ['worker', 'machine'] });
    await releases.setWorkerStatus('before', { status: 'applied', error: null, startupTimeMs: null });
    await releases.launch({ sha: 'stuck', targets: ['worker', 'machine'] });
    await releases.setWorkerStatus('stuck', { status: 'failed', error: 'stuck is what runs now', startupTimeMs: null, runs: 'stuck' });
    // The platform still records the Worker from before as its last healthy one.
    for (const sha of ['before', RUNNING]) {
      const read = deploymentStatusSchema.parse(await releases.status(userId, { sha, version: null, startupTimeMs: null }));
      expect(read.desired).toMatchObject({ worker: 'stuck', machine: 'before' });
      expect(read.releases.find(release => release.sha === 'stuck')).toMatchObject({ status: { worker: 'failed' }, error: 'stuck is what runs now. Nothing else changed. Still on the release from before: the computers.' });
    }
    // The one that was put back, unhealthy too, is not this launch's.
    await releases.launch({ sha: 'before', targets: ['worker'] });
    await releases.setWorkerStatus('before', { status: 'failed', error: 'neither passed', startupTimeMs: null, runs: 'other' });
    expect((await releases.status(userId, { sha: null, version: null, startupTimeMs: null })).desired).toMatchObject({ worker: 'stuck', machine: 'before' });
  });

  it('while a machine\'s launch runs, another machine\'s is refused and leaves its record and its selection alone', async () => {
    const { userId } = await tenant();
    await runInDurableObject(env.TENANT_RELEASES.getByName(userId), async (releases) => {
      for (const sha of ['first', 'second']) await releases.stage(stageInput(sha), 'machine-a');
      const progress = (sha: string) => launchProgressSchema.parse({ launchId: crypto.randomUUID(), source: { kind: 'workspace', workspaceId: 'workspace-a' }, targets: ['worker', 'machine'], sha, phase: 'launch', message: 'launching', status: 'running', error: null, startedAt: '2026-10-09T10:00:00.000Z', updatedAt: '2026-10-09T10:01:00.000Z' });
      const first = progress('first');
      expect(releases.launchRunning()).toBe(false);
      releases.recordLaunchProgress('machine-a', first, true);
      expect(releases.launchRunning()).toBe(true);
      await releases.launch({ sha: 'first', targets: ['worker', 'machine'] }, 'machine-a');
      expect(() => releases.recordLaunchProgress('machine-b', progress('second'), true)).toThrow('Another launch is running');
      for (const targets of [['worker', 'machine'], ['machine']] satisfies ReleaseTarget[][]) await expect(releases.launch({ sha: 'second', targets }, 'machine-b')).rejects.toThrow('Another launch is running');
      releases.finishLaunch(releaseRecordSchema.parse(await releases.setWorkerStatus('first', { status: 'applied', error: null, startupTimeMs: null })), ['worker', 'machine']);
      expect(await releases.status(userId, { sha: null, version: null, startupTimeMs: null })).toMatchObject({ desired: { worker: 'first', machine: 'first' }, launch: { launchId: first.launchId, status: 'succeeded' } });
      // It has ended: the next one goes.
      releases.recordLaunchProgress('machine-b', progress('second'), true);
      expect((await releases.launch({ sha: 'second', targets: ['machine'] }, 'machine-b'))?.desired).toMatchObject({ machine: 'second' });
    });
  });

  it('a later launch keeps what it selected while an earlier Worker goes live or is refused', async () => {
    const { userId } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    const desired = async () => (await releases.status(userId, { sha: null, version: null, startupTimeMs: null })).desired;
    for (const sha of ['runs', 'first', 'second', 'trial']) await releases.stage(stageInput(sha), 'machine-a');
    await releases.launch({ sha: 'runs', targets: ['worker'] });
    await releases.setWorkerStatus('runs', { status: 'applied', error: null, startupTimeMs: null });
    // The computers were launched to another release while the Worker was being replaced.
    await releases.launch({ sha: 'first', targets: ['worker', 'machine', 'frontend'] });
    await releases.launch({ sha: 'trial', targets: ['machine'] });
    await releases.launch({ sha: 'second', targets: ['worker', 'frontend'] });
    await releases.setWorkerStatus('first', { status: 'failed', error: 'refused', startupTimeMs: null });
    expect(await desired()).toMatchObject({ worker: 'second', machine: 'trial', frontend: null });
    // Refused too: the Worker selected is the one that runs, not the first that never did.
    await releases.setWorkerStatus('second', { status: 'failed', error: 'refused', startupTimeMs: null });
    expect(await desired()).toMatchObject({ worker: 'runs', machine: 'trial', frontend: null });

    await releases.launch({ sha: 'first', targets: ['worker', 'machine', 'frontend'] });
    await releases.launch({ sha: 'trial', targets: ['machine'] });
    await releases.setWorkerStatus('first', { status: 'applied', error: null, startupTimeMs: null });
    expect(await desired()).toMatchObject({ worker: 'first', machine: 'trial', frontend: 'first' });
  });

  it('a Worker launch over one whose Worker is not live keeps the computers where they were, not where that one would move them', async () => {
    const { userId } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    for (const sha of ['runs', 'first', 'second']) await releases.stage(stageInput(sha), 'machine-a');
    await releases.launch({ sha: 'runs', targets: ['machine'] });
    await releases.launch({ sha: 'first', targets: ['worker', 'machine', 'frontend'] });
    await releases.launch({ sha: 'second', targets: ['worker', 'frontend'] });
    await releases.setWorkerStatus('second', { status: 'applied', error: null, startupTimeMs: null });
    expect((await releases.status(userId, { sha: null, version: null, startupTimeMs: null })).desired).toMatchObject({ worker: 'second', machine: 'runs', frontend: 'second' });
  });

  it('a refused Worker launch gives the release back its web app status and the failures of its computers, except what changed since', async () => {
    const { userId } = await tenant();
    const releases = env.TENANT_RELEASES.getByName(userId);
    const read = async (sha: string) => {
      const { desired, releases: records } = deploymentStatusSchema.parse(await releases.status(userId, { sha: null, version: null, startupTimeMs: null }));
      return { desired, record: records.find(release => release.sha === sha) };
    };
    const refuse = (sha: string) => releases.setWorkerStatus(sha, { status: 'failed', error: 'refused', startupTimeMs: null });
    for (const sha of ['again', 'other']) await releases.stage(stageInput(sha), 'machine-a');
    await releases.launch({ sha: 'again', targets: ['machine'] });
    for (const machineId of ['machine-a', 'machine-b']) await releases.machineApplied(machineId, { sha: 'again', target: 'machine', generation: 'generation-a', status: 'failed', error: `${machineId} is out of space` });
    const before = await read('again');

    // Launched twice before the platform refuses it: the second launch does not take the first one's marks for its own.
    await releases.launch({ sha: 'again', targets: ['worker', 'machine', 'frontend'] });
    await releases.launch({ sha: 'again', targets: ['worker', 'machine', 'frontend'] });
    await refuse('again');
    const { status, machineErrors, machineLaunchedAt } = before.record ?? {};
    expect((await read('again')).record).toMatchObject({ status: { ...status, worker: 'failed' }, machineErrors, machineLaunchedAt, error: expect.stringContaining('refused') });

    // Another Worker's launch takes its place.
    await releases.launch({ sha: 'again', targets: ['worker', 'machine', 'frontend'] });
    await releases.launch({ sha: 'other', targets: ['worker'] });
    expect((await read('again')).record).toMatchObject({ status: { ...status, worker: 'skipped' }, machineErrors, machineLaunchedAt });
    await refuse('other');

    // What a computer reports, and what a person launches, while the Worker is being replaced stays.
    await releases.launch({ sha: 'again', targets: ['worker', 'machine', 'frontend'] });
    await releases.machineApplied('machine-b', { sha: 'again', target: 'machine', generation: 'generation-b', status: 'applied' });
    await releases.launch({ sha: 'again', targets: ['frontend'] });
    await refuse('again');
    expect(await read('again')).toMatchObject({
      desired: { worker: null, machine: 'again', frontend: 'again' },
      record: { status: { worker: 'failed', frontend: 'applied', machines: { 'machine-a': 'failed', 'machine-b': 'applied' } }, machineErrors: { 'machine-a': 'machine-a is out of space' } },
    });
  });

  it('the code of a former release that starts before the platform\'s answer is recorded finds every target of its launch selected, and what it selects later stands', async () => {
    const { userId } = await tenant();
    await runInDurableObject(env.TENANT_RELEASES.getByName(userId), async (releases, state) => {
      const asked = { sha: null, version: null, startupTimeMs: null };
      const stored = () => state.storage.sql.exec('SELECT worker_sha, machine_sha, frontend_sha FROM release_selection').one();
      for (const sha of ['newer', 'former', 'trial']) await releases.stage(stageInput(sha), 'machine-a');
      await releases.launch({ sha: 'newer', targets: ['worker', 'machine', 'frontend'] });
      await releases.setWorkerStatus('newer', { status: 'applied', error: null, startupTimeMs: null });

      await releases.launch({ sha: 'former', targets: ['worker', 'machine', 'frontend'] });
      expect(stored()).toEqual({ worker_sha: 'former', machine_sha: 'former', frontend_sha: 'former' });
      expect((await releases.status(userId, asked)).desired).toMatchObject({ worker: 'former', machine: 'newer', frontend: 'newer' });
      // Refused: nothing of it stays stored for whatever code reads it next.
      await releases.setWorkerStatus('former', { status: 'failed', error: 'refused', startupTimeMs: null });
      expect(stored()).toEqual({ worker_sha: 'newer', machine_sha: 'newer', frontend_sha: 'newer' });

      // The former release's code records its Worker as applied, and later selects another; it knows no waiting launch.
      await releases.launch({ sha: 'former', targets: ['worker', 'machine', 'frontend'] });
      state.storage.sql.exec("UPDATE releases SET record_json = json_set(record_json, '$.status.worker', 'applied') WHERE sha = 'former'");
      // Moving the web app alone: that stands at once, while the computers wait for the platform's word on the Worker.
      state.storage.sql.exec("UPDATE release_selection SET frontend_sha = 'trial'");
      expect((await new TenantReleasesDO(state, env).status(userId, asked)).desired).toMatchObject({ worker: 'former', machine: 'newer', frontend: 'trial' });
      state.storage.sql.exec("UPDATE release_selection SET worker_sha = 'trial', frontend_sha = 'former'");
      expect((await new TenantReleasesDO(state, env).status(userId, asked)).desired).toMatchObject({ worker: 'trial', machine: 'former', frontend: 'former' });
    });
  });

  it.each(['answered', 'answered to its code', 'cut off'])('a former release\'s Worker that recorded itself as applied during the probe and was rolled back moves nothing: launch %s', async (ended) => {
    const { userId } = await tenant();
    await runInDurableObject(env.TENANT_RELEASES.getByName(userId), async (releases, state) => {
      const all: ReleaseTarget[] = ['worker', 'machine', 'frontend'];
      for (const sha of [RUNNING, 'former']) await releases.stage(canonicalInput(sha), 'machine-a');
      await releases.launch({ sha: RUNNING, targets: all });
      await releases.setWorkerStatus(RUNNING, { status: 'applied', error: null, startupTimeMs: null });
      const launching = { launchId: crypto.randomUUID(), source: { kind: 'release', sha: 'former' }, targets: all, sha: 'former', phase: 'launch', message: 'launching', status: 'running', error: null, startedAt: '2026-10-09T10:00:00.000Z', updatedAt: '2026-10-09T10:01:00.000Z' };
      releases.recordLaunchProgress('account', launchProgressSchema.parse(launching), true);
      await releases.launch({ sha: 'former', targets: all });
      // What the former release's code records as it starts, before the probe of its Worker has ended.
      state.storage.sql.exec("UPDATE releases SET record_json = json_set(record_json, '$.status.worker', 'applied') WHERE sha = 'former'");
      state.storage.sql.exec("UPDATE default_release SET sha = 'former'");
      state.storage.sql.exec("UPDATE latest_launch SET record_json = json_set(record_json, '$.status', 'succeeded', '$.phase', 'launched')");
      if (ended === 'answered to its code') state.storage.sql.exec("UPDATE releases SET record_json = json_set(record_json, '$.status.worker', 'failed', '$.error', 'The platform rolled it back') WHERE sha = 'former'");

      const again = new TenantReleasesDO(state, env);
      const kept = { defaultRelease: RUNNING, desired: { machine: RUNNING, frontend: RUNNING } };
      expect(await again.status(userId, { sha: null, version: null, startupTimeMs: null })).toMatchObject(kept);
      if (ended === 'answered') await again.setWorkerStatus('former', { status: 'failed', error: 'The platform rolled it back', startupTimeMs: null });
      const read = await again.status(userId, { sha: RUNNING, version: RUNNING, startupTimeMs: null });
      expect(read).toMatchObject({ defaultRelease: RUNNING, desired: { worker: RUNNING, machine: RUNNING, frontend: RUNNING }, launch: { status: 'failed', error: expect.stringContaining('Still on the release from before: the computers and the web app.') } });
      expect(read.releases.find(release => release.sha === 'former')?.status).toMatchObject({ worker: 'failed', frontend: 'skipped' });
      // The code of any release that reads what is stored finds the same.
      expect(state.storage.sql.exec('SELECT worker_sha, machine_sha, frontend_sha, (SELECT sha FROM default_release) AS default_sha FROM release_selection').one()).toEqual({ worker_sha: RUNNING, machine_sha: RUNNING, frontend_sha: RUNNING, default_sha: RUNNING });
    });
  });

  it('a launch made before that rollback is read keeps the default from before both', async () => {
    const { userId } = await tenant();
    await runInDurableObject(env.TENANT_RELEASES.getByName(userId), async (releases, state) => {
      for (const sha of ['runs', 'former', 'next']) await releases.stage(canonicalInput(sha), 'machine-a');
      await releases.adoptDefault('runs');
      await releases.launch({ sha: 'former', targets: ['worker', 'machine', 'frontend'] });
      state.storage.sql.exec("UPDATE releases SET record_json = json_set(record_json, '$.status.worker', 'applied') WHERE sha = 'former'");
      state.storage.sql.exec("UPDATE default_release SET sha = 'former'");

      const again = new TenantReleasesDO(state, env);
      await again.launch({ sha: 'next', targets: ['worker', 'frontend'] });
      expect(await again.status(userId, { sha: null, version: null, startupTimeMs: null })).toMatchObject({ defaultRelease: 'runs', desired: { worker: 'next', machine: null, frontend: null } });
      await again.setWorkerStatus('next', { status: 'failed', error: 'refused', startupTimeMs: null });
      expect(await again.status(userId, { sha: null, version: null, startupTimeMs: null })).toMatchObject({ defaultRelease: 'runs', desired: { worker: null, machine: null, frontend: null } });
    });
  });

  it('swaps the worker through the platform and surfaces auto-reverts', async () => {
    const { userId, control } = await tenant();
    const platform: Partial<Env> = { PLATFORM_URL: 'https://platform.test', PLATFORM_TOKEN: 'tenant-token' };
    const deploys: Array<{ authorization: string | null; body: PlatformDeployRequest }> = [];
    let serving: string | null = null;
    network.use(
      http.get(`https://platform.test/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({ control: { status: 'active' }, credits: null, deployment: { active: serving } })),
      http.post(`https://platform.test/__platform/tenants/${env.TENANT_ID}/deploy`, async ({ request }) => {
        const body = await request.json() as PlatformDeployRequest;
        deploys.push({ authorization: request.headers.get('authorization'), body });
        if (body.sha === 'good111') serving = body.sha;
        return body.sha === 'good111'
          ? HttpResponse.json({ sha: body.sha, healthy: true, revertedTo: null, appliedMigrationTag: 'v1' })
          : HttpResponse.json({ sha: body.sha, healthy: false, revertedTo: 'good111', appliedMigrationTag: 'v1' });
      }),
    );

    await control('deploy.stage', stageInput('good111'));
    const good = await control('deploy.launch', { sha: 'good111', targets: ['worker'] }, platform) as { record: ReleaseRecord };
    expect(good.record.status).toEqual({ worker: 'applied', frontend: 'skipped', machines: {} });
    expect(good.record.error).toBeNull();
    expect(deploys).toHaveLength(1);
    expect(deploys[0]).toEqual({
      authorization: 'Bearer tenant-token',
      body: { accountId: userId, sha: 'good111', manifestKey: `users/${userId}/releases/good111/worker.manifest.json`, manifestHash: HASH, metadata: stageInput('good111').worker },
    });

    await control('deploy.stage', stageInput('bad222'));
    const bad = await control('deploy.launch', { sha: 'bad222', targets: ['worker', 'frontend'] }, platform) as { record: ReleaseRecord; desired: TenantDesired };
    expect(bad.record.status).toEqual({ worker: 'failed', frontend: 'skipped', machines: {} });
    expect(bad.record.error).toMatch(/reverted to good111.*Still on the release from before: the web app\.$/);
    expect(bad.desired).toMatchObject({ worker: 'good111', frontend: null });
    await control('deploy.stage', stageInput('machine333'));
    await control('deploy.launch', { sha: 'machine333', targets: ['machine'] });
    const status = deploymentStatusSchema.parse(await control('deploy.status', {}, platform));
    expect(status.desired).toMatchObject({ worker: 'good111', machine: 'machine333', frontend: null });
    expect(status.current.worker).toEqual({ sha: RUNNING, version: RUNNING });
    expect(status.current.platformWorker).toEqual({ sha: 'good111', version: 'good111' });
  });

  it('shows the startup the platform measured for each Worker release, warns from 700 ms, and takes it from the platform when the swap answer lacked it', async () => {
    const { control } = await tenant();
    const platform: Partial<Env> = { PLATFORM_URL: 'https://platform.test', PLATFORM_TOKEN: 'tenant-token' };
    const startups: Record<string, number> = { quick111: 699, slow222: 700 };
    let serving: { active: string | null; startupTimeMs?: number } = { active: null };
    network.use(
      http.get(`https://platform.test/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({ control: { status: 'active' }, deployment: serving })),
      http.post(`https://platform.test/__platform/tenants/${env.TENANT_ID}/deploy`, async ({ request }) => {
        const body = platformDeployRequestSchema.parse(await request.json());
        serving = { active: body.sha };
        const startupTimeMs = startups[body.sha];
        return HttpResponse.json({ sha: body.sha, healthy: true, revertedTo: null, appliedMigrationTag: 'v1', ...(startupTimeMs === undefined ? {} : { startupTimeMs }) });
      }),
    );
    for (const sha of ['quick111', 'slow222', 'unmeasured333']) {
      await control('deploy.stage', stageInput(sha));
      await control('deploy.launch', { sha, targets: ['worker'] }, platform);
    }
    const startup = async () => Object.fromEntries(deploymentStatusSchema.parse(await control('deploy.status', {}, platform)).releases.map(release => [release.sha, [release.status.worker, release.startupTimeMs, release.startupWarning]]));
    expect(await startup()).toEqual({
      quick111: ['applied', 699, null],
      slow222: ['applied', 700, expect.stringContaining('700 ms')],
      unmeasured333: ['applied', null, null],
    });

    // A swap that replaced this Worker before its answer arrived: the platform still holds the startup it measured.
    serving = { active: 'unmeasured333', startupTimeMs: 950 };
    expect((await startup()).unmeasured333).toEqual(['applied', 950, expect.stringContaining('950 ms')]);
  });

  it('a commit of the GitSpace project selected for every target becomes the default once its Worker runs; a workspace trial never does', async () => {
    const { control } = await tenant();
    platformDeploys();
    const defaultRelease = async () => deploymentStatusSchema.parse(await control('deploy.status', {})).defaultRelease;
    await control('deploy.stage', canonicalInput('canonical-one'));
    await control('deploy.launch', { sha: 'canonical-one', targets: ['worker', 'frontend'] });
    expect(await defaultRelease()).toBeNull();
    // Its Worker already runs; selecting its last target makes it the default.
    await control('deploy.launch', { sha: 'canonical-one', targets: ['machine'] });
    expect(await defaultRelease()).toBe('canonical-one');
    await control('deploy.stage', stageInput('workspace-trial'));
    await control('deploy.launch', { sha: 'workspace-trial', targets: ['worker', 'machine', 'frontend'] });
    expect(await defaultRelease()).toBe('canonical-one');
    await control('deploy.stage', canonicalInput('canonical-two'));
    await control('deploy.launch', { sha: 'canonical-two', targets: ['worker', 'machine', 'frontend'] });
    expect(await defaultRelease()).toBe('canonical-two');
  });

  it('Back to default launches the default to every target with no machine, and reports a swap the platform rolled back as the launch failing', async () => {
    const { userId, control } = await tenant();
    let healthy = true;
    const deployed = platformDeploys(() => healthy);
    await expect(backToDefault(env, userId)).rejects.toThrow('no default release');
    await control('deploy.stage', canonicalInput('canonical-one'));
    await control('deploy.launch', { sha: 'canonical-one', targets: ['worker', 'machine', 'frontend'] });
    await control('deploy.stage', stageInput('workspace-trial'));
    await control('deploy.launch', { sha: 'workspace-trial', targets: ['worker', 'frontend'] });

    const started = deploymentStatusSchema.parse(await backToDefault(env, userId));
    expect(started.launch).toMatchObject({ source: { kind: 'release', sha: 'canonical-one' }, targets: ['worker', 'machine', 'frontend'] });
    const back = await launchEnded(userId);
    expect(back.launch).toMatchObject({ launchId: started.launch?.launchId, status: 'succeeded', error: null });
    expect(back.desired).toMatchObject({ worker: 'canonical-one', machine: 'canonical-one', frontend: 'canonical-one' });
    expect(deployed).toEqual(['canonical-one', 'workspace-trial', 'canonical-one']);

    healthy = false;
    await control('deploy.launch', { sha: 'workspace-trial', targets: ['frontend'] });
    const retried = deploymentStatusSchema.parse(await backToDefault(env, userId));
    const failed = await launchEnded(userId);
    expect(failed.launch).toMatchObject({ launchId: retried.launch?.launchId, status: 'failed', error: expect.stringContaining('reverted to previous') });
    expect(failed.defaultRelease).toBe('canonical-one');
  });

  it('launches an older release it holds to the chosen parts with no machine, as a trial, or as the default when every part takes it', async () => {
    const { userId, control } = await tenant();
    const deployed = platformDeploys();
    for (const sha of ['canonical-old', 'canonical-new']) {
      await control('deploy.stage', canonicalInput(sha));
      await control('deploy.launch', { sha, targets: ['worker', 'machine', 'frontend'] });
    }
    await launchHeldRelease(env, userId, 'canonical-old', ['frontend']);
    const trial = await launchEnded(userId);
    expect(trial).toMatchObject({ defaultRelease: 'canonical-new', desired: { worker: 'canonical-new', machine: 'canonical-new', frontend: 'canonical-old' }, launch: { status: 'succeeded', targets: ['frontend'] } });
    expect(deployed).toEqual(['canonical-old', 'canonical-new']);
    await launchHeldRelease(env, userId, 'canonical-old', ['worker', 'machine', 'frontend']);
    expect(await launchEnded(userId)).toMatchObject({ defaultRelease: 'canonical-old', desired: { worker: 'canonical-old', machine: 'canonical-old', frontend: 'canonical-old' }, launch: { status: 'succeeded' } });
    expect(deployed).toEqual(['canonical-old', 'canonical-new', 'canonical-old']);
  });

  it('tells the open tabs when a launch starts and ends, and nobody when the status is only read', async () => {
    const { userId, control } = await tenant();
    platformDeploys();
    await control('deploy.stage', canonicalInput('canonical-one'));
    const told = vi.spyOn(LiveNotices, 'notifyBrowsers').mockResolvedValue([]);
    onTestFinished(() => told.mockRestore());
    // A call tells before it answers.
    const tells = (): number => told.mock.calls.splice(0).filter(([, notices]) => notices.some(({ resource }) => resource === 'deployment')).length;
    await launchHeldRelease(env, userId, 'canonical-one', ['frontend']);
    expect((await launchEnded(userId)).launch?.status).toBe('succeeded');
    expect(tells()).toBeGreaterThanOrEqual(2);
    for (let reads = 0; reads < 3; reads++) await control('deploy.status', {});
    expect(tells()).toBe(0);
  });

  it('says a release from before the storage the running one made can’t be launched, and refuses it for any part before anything changes', async () => {
    const { userId, control } = await tenant();
    const deployed = platformDeploys();
    const running = canonicalInput(RUNNING);
    if (!running.worker) throw new Error('The fixture release has a Worker');
    const migrated = { ...running, worker: { ...running.worker, migrations: [...running.worker.migrations, { tag: 'v2-mail', newSqliteClasses: ['MailDO'], deletedClasses: [] }] } };
    await control('deploy.stage', migrated);
    await control('deploy.stage', { ...migrated, sha: 'same-storage' });
    await control('deploy.stage', canonicalInput('older-storage'));
    await control('deploy.launch', { sha: RUNNING, targets: ['worker', 'machine', 'frontend'] });
    const before = await launchEnded(userId);
    expect(before.refusals).toEqual({ 'older-storage': expect.stringContaining('storage has changed') });
    for (const targets of [['worker', 'machine', 'frontend'], ['frontend']] as const) {
      await expect(launchHeldRelease(env, userId, 'older-storage', targets)).rejects.toThrow('storage has changed');
    }
    const after = await launchEnded(userId);
    expect([after.desired, after.launch, deployed]).toEqual([before.desired, before.launch, [RUNNING]]);
    await launchHeldRelease(env, userId, 'same-storage', ['worker']);
    expect((await launchEnded(userId)).desired.worker).toBe('same-storage');
  });

  it('refuses a part a held release was built without, and leaves no launch running', async () => {
    const { userId, control } = await tenant();
    const input = stageInput('frontend-only');
    await control('deploy.stage', { ...input, worker: null, artifacts: { worker: null, machine: null, frontend: input.artifacts.frontend } });
    await expect(launchHeldRelease(env, userId, 'frontend-only', ['machine', 'frontend'])).rejects.toThrow('has no machine artifact');
    expect(deploymentStatusSchema.parse(await control('deploy.status', {})).launch).toBeNull();
  });

  it('deploys only the bound tenant despite caller-supplied routing', async () => {
    const { userId, control } = await tenant();
    const foreignId = `foreign-${crypto.randomUUID()}`;
    const actions: Array<{ tenant: string; accountId: string; action: string }> = [];
    let serving: string | null = null;
    network.use(
      http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({ control: { status: 'active' }, deployment: { active: serving } })),
      http.post(`${env.PLATFORM_URL}/__platform/tenants/:tenant/:action`, async ({ params, request }) => {
        const body = await request.json() as { accountId: string; sha: string };
        actions.push({ tenant: String(params.tenant), accountId: body.accountId, action: String(params.action) });
        serving = body.sha;
        return HttpResponse.json({ sha: serving, healthy: true, revertedTo: null, appliedMigrationTag: 'v1' });
      }),
    );
    await control('deploy.stage', stageInput('tenant-release'));
    await control('deploy.launch', { sha: 'tenant-release', targets: ['worker'], tenant: 'foreign', accountId: foreignId });
    expect(serving).toBe('tenant-release');
    expect(actions).toEqual([{ tenant: env.TENANT_ID, accountId: userId, action: 'deploy' }]);
    const foreignLaunch = await SELF.fetch('https://tenant.test/v1/control', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(createSignedControlRequest({
        userId: foreignId, machineId: 'machine-a', operation: 'deploy.launch',
        payload: { sha: 'tenant-release', targets: ['worker'] },
        signingPrivateKey: machineSigningPrivateKey,
      })),
    });
    expect(foreignLaunch.status).toBe(401);
    expect(actions).toHaveLength(1);
    const status = deploymentStatusSchema.parse(await control('deploy.status', {}));
    expect(status.desired.worker).toBe('tenant-release');
  });

  it('serves each module of a staged worker release to the platform with its exact length', async () => {
    const manifestKey = `users/${env.ACCOUNT_ID}/releases/route-release/worker.manifest.json`;
    const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
    await env.DATA.put(workerModuleKey(manifestKey, 'engine.wasm'), wasm);
    const get = (key: string, token = env.PLATFORM_TOKEN) => SELF.fetch(`https://tenant.test/__platform/objects/${key.split('/').map(encodeURIComponent).join('/')}`, { headers: { authorization: `Bearer ${token}` } });
    const module = await get(workerModuleKey(manifestKey, 'engine.wasm'));
    expect(module.status).toBe(200);
    expect(module.headers.get('content-length')).toBe(String(wasm.byteLength));
    expect([...new Uint8Array(await module.arrayBuffer())]).toEqual([...wasm]);
    expect((await get(workerModuleKey(manifestKey, 'missing.wasm'))).status).toBe(404);
    expect((await get(workerModuleKey(manifestKey, 'engine.wasm'), 'not-the-platform')).status).toBe(401);
  });

  it('serves the channel SPA and its assets without leaking the internal asset namespace', async () => {
    const { origin } = await tenant();
    const html = '<!doctype html><link rel="stylesheet" href="/assets/app.css"><main>Account</main>';
    const css = 'main { color: green; }';
    const assets = {
      async fetch(request: Request) {
        const path = new URL(request.url).pathname;
        // Cloudflare's default HTML handling redirects directory index files.
        if (path === '/__account/index.html') return Response.redirect(`${origin}/__account/`, 307);
        if (path === '/__account/') return new Response(request.method === 'HEAD' ? null : html, { headers: { 'content-type': 'text/html' } });
        if (path === '/__account/assets/app.css') return new Response(css, { headers: { 'content-type': 'text/css' } });
        return new Response('<main>Operator SPA fallback</main>', { headers: { 'content-type': 'text/html' } });
      },
    } as Fetcher;
    const runtime = { ...env, ASSETS: assets };
    const root = await worker.fetch(new Request(`${origin}/`), runtime);
    expect(root.status).toBe(200);
    expect(root.headers.get('location')).toBeNull();
    expect(await root.text()).toBe(html);

    const route = await worker.fetch(new Request(`${origin}/projects/project-a/spaces/space-a`), runtime);
    expect(route.status).toBe(200);
    expect(route.headers.get('location')).toBeNull();
    expect(await route.text()).toBe(html);
    const stylesheet = await worker.fetch(new Request(`${origin}/assets/app.css?v=1`), runtime);
    expect(stylesheet.status).toBe(200);
    expect(stylesheet.headers.get('content-type')).toBe('text/css');
    expect(await stylesheet.text()).toBe(css);
    expect((await worker.fetch(new Request(`${origin}/assets/missing.js`), runtime)).status).toBe(404);
    const head = await worker.fetch(new Request(`${origin}/`, { method: 'HEAD' }), runtime);
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe('text/html');
    expect(await head.text()).toBe('');
  });

  it('resolves account asset redirects internally and rejects namespace escapes and cycles', async () => {
    const { origin } = await tenant();
    const assets = {
      async fetch(request: Request) {
        const path = new URL(request.url).pathname;
        if (path === '/__account/assets/app.css') return Response.redirect(`${origin}/__account/assets/app.min.css`, 307);
        if (path === '/__account/assets/app.min.css') return new Response('main{color:green}', { headers: { 'content-type': 'text/css' } });
        if (path === '/__account/assets/escape.css') return Response.redirect(`${origin}/index.html`, 307);
        return Response.redirect(request.url, 307);
      },
    } as Fetcher;
    const runtime = { ...env, ASSETS: assets };
    const stylesheet = await worker.fetch(new Request(`${origin}/assets/app.css`), runtime);
    expect(stylesheet.status).toBe(200);
    expect(stylesheet.headers.get('location')).toBeNull();
    expect(await stylesheet.text()).toBe('main{color:green}');
    const escape = await worker.fetch(new Request(`${origin}/assets/escape.css`), runtime);
    expect(escape.status).toBe(502);
    expect(escape.headers.get('location')).toBeNull();
    const cycle = await worker.fetch(new Request(`${origin}/assets/cycle.css`), runtime);
    expect(cycle.status).toBe(502);
    expect(cycle.headers.get('location')).toBeNull();
  });

  it('uses the channel favicon when absent from a release without replacing a release-owned icon', async () => {
    const { userId, control, origin } = await tenant();
    await control('deploy.stage', stageInput('release-favicon'));
    await control('deploy.launch', { sha: 'release-favicon', targets: ['frontend'] });
    const channelIcon = new Uint8Array([0, 0, 1, 0, 1, 0]);
    const runtime = { ...env, ASSETS: {
      async fetch(request: Request) {
        return new URL(request.url).pathname === '/__account/favicon.ico'
          ? new Response(channelIcon, { headers: { 'content-type': 'image/x-icon' } })
          : new Response('Not found', { status: 404 });
      },
    } as Fetcher };
    const fallback = await worker.fetch(new Request(`${origin}/favicon.ico`), runtime);
    expect(fallback.status).toBe(200);
    expect(fallback.headers.get('content-type')).toBe('image/x-icon');
    expect(new Uint8Array(await fallback.arrayBuffer())).toEqual(channelIcon);

    const releaseIcon = new Uint8Array([0, 0, 1, 0, 2, 0]);
    await env.DATA.put(`users/${userId}/releases/release-favicon/frontend/favicon.ico`, releaseIcon);
    const owned = await worker.fetch(new Request(`${origin}/favicon.ico`), runtime);
    expect(owned.status).toBe(200);
    expect(owned.headers.get('content-type')).toBe('image/x-icon');
    expect(owned.headers.get('x-gitspace-frontend-release')).toBe('release-favicon');
    expect(new Uint8Array(await owned.arrayBuffer())).toEqual(releaseIcon);
  });

  it('serves released frontend only on its owning account hostname', async () => {
    const { userId, control, origin } = await tenant();
    const channelHtml = '<!doctype html><title>channel</title>';
    const runtime = { ...env, ASSETS: {
      async fetch(request: Request) {
        return new URL(request.url).pathname === '/__account/'
          ? new Response(channelHtml, { headers: { 'content-type': 'text/html; charset=utf-8' } })
          : new Response('Not found', { status: 404 });
      },
    } as Fetcher };
    const fetchFrontend = (url: string) => worker.fetch(new Request(url), runtime);
    const prefix = `users/${userId}/releases/fe333/frontend/`;
    const index = new TextEncoder().encode('<!doctype html><title>release</title>');
    const asset = new TextEncoder().encode('console.log("release")');
    await env.DATA.put(`${prefix}index.html`, index, { customMetadata: { sha256: HASH } });
    await env.DATA.put(`${prefix}assets/app-1234.js`, asset, { customMetadata: { sha256: HASH } });
    await control('deploy.stage', stageInput('fe333'));
    expect(await (await fetchFrontend(`${origin}/`)).text()).toBe(channelHtml);
    await control('deploy.launch', { sha: 'fe333', targets: ['frontend'] });

    const root = await fetchFrontend(`${origin}/`);
    expect(root.status).toBe(200);
    expect(root.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(root.headers.get('x-gitspace-frontend-release')).toBe('fe333');
    expect(await root.text()).toBe('<!doctype html><title>release</title>');

    const script = await fetchFrontend(`${origin}/assets/app-1234.js`);
    expect(script.status).toBe(200);
    expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(script.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await script.text()).toBe('console.log("release")');

    const appRoute = await fetchFrontend(`${origin}/projects/project-a/spaces/space-a`);
    expect(appRoute.status).toBe(200);
    expect(await appRoute.text()).toBe('<!doctype html><title>release</title>');
    expect((await fetchFrontend(`${origin}/assets/missing.js`)).status).toBe(404);
    expect((await fetchFrontend(`${origin}/health`)).status).toBe(200);
    expect((await fetchFrontend(`${origin}/v1/control`)).status).toBe(404);
    for (const host of ['https://gitspace.sh', 'https://api.gitspace.sh', 'https://foreign.gitspace.sh']) {
      const response = await fetchFrontend(`${host}/`);
      expect(response.headers.get('x-gitspace-frontend-release')).toBeNull();
      expect(await response.text()).not.toContain('<title>release</title>');
    }
    expect(await (await fetchFrontend(`${origin}/`)).text()).toBe('<!doctype html><title>release</title>');
    await control('deploy.stage', stageInput('machine-only'));
    await control('deploy.launch', { sha: 'machine-only', targets: ['machine'] });
    const afterMachineLaunch = await fetchFrontend(`${origin}/`);
    expect(afterMachineLaunch.headers.get('x-gitspace-frontend-release')).toBe('fe333');
    expect(await afterMachineLaunch.text()).toBe('<!doctype html><title>release</title>');
  });
});
