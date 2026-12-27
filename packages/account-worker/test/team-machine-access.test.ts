import { env, runInDurableObject } from 'cloudflare:test';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { createRelayAuthorization, createSignedControlRequest, credentialProtocolBase64, signCredentialAuthorityGrant, type LaunchProgress } from '@gitspace/protocol';
import { auditSentence } from '@gitspace/protocol/audit';
import { emptyLifecycleState, type LifecycleMutation } from '@gitspace/protocol-environment';
import { RuntimeToolDispatchSchema } from '@gitspace/protocol-runtime';
import { ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CloudDataCheckpointBlobStore, CloudRuntimeClient, CloudSpaceCheckpointAuthority, createCloudGitLfsPublisher } from './machine-client.js';
import { invalidateDeviceAuthority } from '../src/device-authority.js';
import { FleetCatalogDO, type MachineTask } from '../src/fleet-catalog.js';
import worker from '../src/index.js';
import { ProjectAuthorityDO } from '../src/project-authority.js';
import { TEAM_MACHINE_RULES } from '../src/team-machine-access.js';
import { listComputers } from './machines.js';
import { actAs } from './principals.js';
import { tenantRootPrivateKey } from './setup.js';

// `team-mac` and `rack` are the team's machines. Oven Ops and Storefront are projects of the team; Crumb & Co is one
// imported from GitHub whose code is not in GitSpace yet. Maya is the team's Owner, Mina an Engineer in Oven Ops.
// Every request is one the machine's own release makes: its cloud clients, with their requests answered here.
const OVEN = 'oven-ops', STOREFRONT = 'storefront', CRUMB = 'crumb-and-co';
const TIMERS = 'timers-ws', LABELS = 'labels-ws', TILL = 'till-ws';
type Machine = 'team-mac' | 'rack';
const keyOf = (machine: Machine) => new Uint8Array(32).fill(machine === 'team-mac' ? 91 : 92);
const lease = { remote: 'https://artifacts.test/oven.git', plaintext: 'oven-repository-token', expiresAt: '2099-01-01T00:00:00.000Z' };
const repository = { id: 'oven', name: 'oven', description: null, defaultBranch: 'main', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', lastPushAt: null, source: null, readOnly: false, remote: lease.remote };
const vault = () => env.CREDENTIALS.getByName(env.ACCOUNT_ID);
const catalog = () => env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
const secrets = () => env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID);
const space = (workspaceId: string) => env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`);
const project = (projectId: string) => env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);

/** `machine`'s cloud clients, as its release makes them. */
function clients(machine: Machine) {
  const options = { baseUrl: 'https://auth.test', userId: env.ACCOUNT_ID, machineId: machine, signingPrivateKey: keyOf(machine), fetcher: Object.assign((input: RequestInfo | URL, init?: RequestInit) => worker.fetch(new Request(input, init), env), { preconnect: () => undefined }) };
  const runtime = new CloudRuntimeClient(options), blobs = new CloudDataCheckpointBlobStore(options);
  return {
    authority: new CloudSpaceCheckpointAuthority(options), runtime, blobs,
    call: (operation: Parameters<CloudRuntimeClient['call']>[0], payload: Record<string, unknown>) => runtime.call(operation, payload, z.unknown()),
    lfs: (projectId: string) => createCloudGitLfsPublisher({ projectId, publicationId: 'publication', blobs, controlOptions: options }),
  };
}
const team = clients('team-mac');

const Attached = z.object({ attachment: z.object({ attachmentId: z.string(), generation: z.number() }) });
/** A person or agent attaches `machine` to a workspace, through the workspace as both do. */
async function attach(machine: Machine, projectId: string, workspaceId: string) {
  const { attachment } = Attached.parse(await space(workspaceId).runtimeCacheAttachmentRequest({ projectId, workspaceId, machineId: machine }, { principalId: env.ACCOUNT_ID, via: null, deviceId: null }));
  return { projectId, workspaceId, machineId: machine, attachmentId: attachment.attachmentId, generation: attachment.generation };
}
const NO_WORK = 'team-mac has no work from this';
const configure: LifecycleMutation = { op: 'configure', bundleJson: JSON.stringify({ version: 1, defaultProfile: 'base', profiles: { base: {} } }) };
const claim = (runId: string, attachment?: { attachmentId: string; generation: number }, rerun = false): LifecycleMutation => ({ op: 'claim', runId, phase: 'machine/prepare', profile: 'base', executionHashes: [], generation: null, rerun, ...(attachment ? { attachment: { attachmentId: attachment.attachmentId, generation: attachment.generation } } : {}) });
const finish = (runId: string): LifecycleMutation => ({ op: 'finish', runId, status: 'succeeded', exitCode: 0, results: [], output: '', bindings: {} });
const asked = (task: Partial<MachineTask> & Pick<MachineTask, 'kind'>): MachineTask => ({ projectId: null, ref: 'asked-1', ...task });

beforeEach(async () => {
  // Only the Artifacts service is replaced: the signed routes, the catalog, the index and the workspaces are real.
  vi.spyOn(ArtifactsCodeStore.prototype, 'ensureEmptyProject').mockResolvedValue(repository);
  vi.spyOn(ArtifactsCodeStore.prototype, 'forkWorkspace').mockResolvedValue(repository);
  vi.spyOn(ArtifactsCodeStore.prototype, 'credentials').mockResolvedValue(lease);
  vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockResolvedValue(null);
  vi.spyOn(ArtifactsCodeStore.prototype, 'initialCheckpoint').mockResolvedValue(null);
  vi.spyOn(ArtifactsCodeStore.prototype, 'awaitsMachineSeed').mockResolvedValue(true);
  const vaultKey = credentialProtocolBase64.encode(new Uint8Array(32).fill(9));
  await vault().bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey });
  await secrets().bootstrap({ userId: env.ACCOUNT_ID, vaultKey });
  for (const machine of ['team-mac', 'rack'] as const) await vault().registerDevice(signCredentialAuthorityGrant({
    version: 1, userId: env.ACCOUNT_ID, machineId: machine, generation: 1, capabilities: ['space.control', 'storage.access', 'credential.access'],
    signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(keyOf(machine))), exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(keyOf(machine))),
  }, tenantRootPrivateKey));
  await actAs('mina-browser', 'p-mina', 'member');
  for (const [id, name, repositoryReference] of [[OVEN, 'Oven Ops', null], [STOREFRONT, 'Storefront', null], [CRUMB, 'Crumb & Co', 'https://github.com/crumb-and-co/menu']] as const) {
    const created = await project(id).bootstrap({ id, name, repositoryReference, baseBranch: 'main', createdBy: 'team-mac' });
    await index().put(created);
    await project(id).setProjectLifecycle(created.revision, 'active');
  }
  for (const [id, projectId] of [[TIMERS, OVEN], [LABELS, OVEN], [TILL, STOREFRONT]] as const) {
    await project(projectId).putWorkspace({ id, projectId, kind: 'worktree', name: id, branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await index().putWorkspaceLocation(id, projectId);
  }
  await index().putProjectMember({ projectId: OVEN, principalId: 'p-mina', roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  await secrets().put({ projectId: OVEN, name: 'OVEN_KEY', value: 'oven-value', updatedBy: env.ACCOUNT_ID });
  await secrets().put({ projectId: STOREFRONT, name: 'TILL_KEY', value: 'till-value', updatedBy: env.ACCOUNT_ID });
  await listComputers(['team-mac', 'rack']);
  invalidateDeviceAuthority();
});
afterEach(() => { vi.restoreAllMocks(); });

/** The refusals an Owner finds in the audit log. */
const refusals = async () => (await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: {}, scope: { kind: 'all' }, cursor: null, limit: 200 })).rows.filter((row) => row.action === 'machine.refused');

describe('a team machine’s key in a project the machine has no work from', () => {
  /** What the machine's release asks about one workspace and its project. */
  const requests = (projectId: string, workspaceId: string, name: string): Record<string, () => Promise<unknown>> => ({
    'the project': () => team.authority.getProject(projectId),
    'its workspaces': () => team.authority.listProjectWorkspaces(projectId),
    'its environment revision': () => team.authority.environmentRevision(projectId),
    'its machine profiles': () => team.authority.machineProfiles(projectId),
    'its signed callers': () => team.authority.signedCallers(projectId),
    'its service URLs': () => team.authority.listHostedRoutes(projectId),
    'its plugin grants': () => team.authority.listProjectMcpGrants(projectId),
    'a workspace’s environment': () => team.authority.getLifecycleState(projectId, workspaceId),
    'a change to it': () => team.authority.mutateLifecycleState(projectId, workspaceId, configure),
    'its secrets’ names': () => team.authority.listEffectiveSecrets(projectId, workspaceId),
    'a secret, as no one': () => team.authority.materializeProjectSecrets(projectId, [name], workspaceId, { principalId: null, channel: 'script', purpose: 'machine/prepare' }),
    'a secret, as the Owner': () => team.authority.materializeProjectSecrets(projectId, [name], workspaceId, { principalId: env.ACCOUNT_ID, channel: 'script', purpose: 'machine/prepare' }),
    'an attachment': () => team.call('runtime.attachment.cache.request', { projectId, workspaceId, machineId: 'team-mac' }),
    'an LFS pin': () => team.lfs(projectId).protect([{ oid: 'a'.repeat(64), size: 3 }]),
    'an LFS object': async () => { if (await team.blobs.getStream(`lfs/projects/${projectId}/objects/${'a'.repeat(64)}`, { hash: `sha256:${'a'.repeat(64)}`, size: 3 }) === null) return null; throw new Error('No such object was stored'); },
    'a service token': () => team.authority.mintServiceToken(projectId, workspaceId, { service: 'api', subject: 'admin' }),
    'a project event': () => team.authority.appendProjectEvent({ projectId, eventId: crypto.randomUUID(), scope: 'code', entity: 'machine-generation', entityId: 'x', revision: 1, operation: 'code-version', payload: {} }),
  });

  it('is refused everything, also while it works for another project', async () => {
    await attach('team-mac', OVEN, TIMERS);
    const reached: string[] = [];
    for (const [what, ask] of Object.entries(requests(STOREFRONT, TILL, 'TILL_KEY'))) {
      const outcome = await ask().then(() => 'answered', (error: unknown) => error instanceof Error ? error.message : String(error));
      if (!outcome.includes(NO_WORK) && !(what.includes('LFS') && outcome.includes('403'))) reached.push(`${what}: ${outcome}`);
    }
    expect(reached).toEqual([]);
    expect(await space(TILL).runtimeAttachmentRecords({ projectId: STOREFRONT, workspaceId: TILL })).toEqual([]);
    await expect(team.call('runtime.repository.credentials', { projectId: CRUMB, repository: `project-${CRUMB}`, scope: 'write' })).rejects.toThrow(NO_WORK);
  });

  it('is answered in the project of a workspace it is attached to, from the moment someone attaches it', async () => {
    await attach('team-mac', OVEN, TIMERS);
    const refused: string[] = [];
    for (const [what, ask] of Object.entries(requests(OVEN, TIMERS, 'OVEN_KEY'))) {
      const outcome = await ask().then(() => 'answered', (error: unknown) => error instanceof Error ? error.message : String(error));
      // The workspace itself says that nothing is committed in it.
      if (outcome !== 'answered' && !outcome.includes('no committed source in the cloud yet')) refused.push(what);
    }
    // No run asks for the secrets and no service takes tokens yet.
    expect(refused).toEqual(['a secret, as no one', 'a secret, as the Owner', 'a service token']);
    // Another workspace of the project is not its own to change, attach to or take tokens of.
    await expect(team.authority.mutateLifecycleState(OVEN, LABELS, configure)).rejects.toThrow('team-mac has no work from this workspace');
    await expect(team.call('runtime.attachment.cache.request', { projectId: OVEN, workspaceId: LABELS, machineId: 'team-mac' })).rejects.toThrow('team-mac has no work from this workspace');
    // The other team machine has none of this.
    await expect(clients('rack').authority.getProject(OVEN)).rejects.toThrow('rack has no work from this project');
  });

  it('has a rule for every operation, and none is open that names a project the handler does not check', () => {
    const open = Object.entries(TEAM_MACHINE_RULES).filter(([, rule]) => rule({ projectId: STOREFRONT, workspaceId: TILL, spaceId: TILL, repository: `project-${STOREFRONT}`, input: configure }).needs === 'own').map(([operation]) => operation).sort();
    expect(open).toEqual([
      'browser.pair', 'catalog.machine.commands', 'catalog.machine.list', 'catalog.machine.put', 'data.get', 'data.head', 'deploy.launcherStarted', 'deploy.machineApplied', 'deploy.machineChannelApplied', 'deploy.machineProtocol', 'deploy.status',
      'devices.list', 'lfs.release', 'project.routes.release', 'runtime.assignments', 'runtime.checkouts.retired', 'runtime.mcp.call', 'runtime.mcp.test', 'settings.get', 'settings.git.get', 'settings.subscribe',
    ]);
  });

  it('reaches no service of it', async () => {
    const reach = async (hostname: string) => {
      const path = `/api/services/fetch?url=${encodeURIComponent(`https://${hostname}/`)}`;
      return (await worker.fetch(new Request(`https://auth.test${path}`, { headers: { 'x-gitspace-machine': 'team-mac', authorization: createRelayAuthorization(keyOf('team-mac'), `GET\n${path}`) } }), env)).status;
    };
    const suffix = `--${env.TENANT_ID}-srv.gssh.dev`;
    for (const [projectId, workspaceId] of [[STOREFRONT, TILL], [OVEN, LABELS]] as const) {
      const hostname = `web--${workspaceId}${suffix}`;
      await env.HOSTED_ROUTES.getByName(hostname).lease(env.ACCOUNT_ID, projectId, { hostname, workspaceId, machineId: 'rack', serviceName: 'web', source: 'declared', ingress: 'http://127.0.0.1:3000', portName: 'http', port: 3000, generation: 1, leaseExpiresAt: '2099-01-01T00:00:00.000Z', health: 'healthy', updatedAt: '2026-12-25T10:00:00.000Z' }, 'rack');
    }
    expect(await reach(`web--${TILL}${suffix}`)).toBe(404);
    expect(await reach(`web--${LABELS}${suffix}`)).toBe(404);
    // Reached as far as its machine, which is not connected here: any workspace of a project it has work from.
    await attach('team-mac', OVEN, TIMERS);
    expect(await reach(`web--${LABELS}${suffix}`)).toBe(503);
    expect(await reach(`web--${TILL}${suffix}`)).toBe(404);
  });

  it('is in the audit log, once a day for each thing it asked, with why', async () => {
    // A project of its own: this isolate recorded the refusals of the tests before.
    const annex = 'storefront-annex';
    for (let asks = 0; asks < 3; asks++) await expect(team.authority.getProject(annex)).rejects.toThrow(NO_WORK);
    await expect(clients('rack').authority.launchRelease('f'.repeat(40), ['worker'])).rejects.toThrow('Nobody asked rack to launch a release');
    await vi.waitFor(async () => expect(await refusals()).toHaveLength(2));
    const read = (await refusals()).find((row) => row.projectId === annex), launch = (await refusals()).find((row) => row.projectId === null);
    if (!launch || !read) throw new Error('The refusals were not recorded');
    expect(read.detail).toMatchObject({ machine: 'team-mac', machineId: 'team-mac', operation: 'project.get' });
    const names = { person: (id: string) => id, project: () => 'Storefront Annex', projectRole: (id: string) => id };
    expect(auditSentence(read, names).text).toBe('Refused team-mac (project.get) in Storefront Annex: team-mac has no work from this project, so its key does not reach it. Whoever holds one of its workspaces can attach the machine on the workspace’s page.');
    expect(auditSentence(launch, names).text).toContain('Nobody asked rack to launch a release');
  });

  it('is in the audit log whichever check answers it, by workspace and by reason', async () => {
    const texts = async (operation: string) => (await refusals()).filter((row) => row.detail.operation === operation).map((row) => `${row.projectId}/${row.workspaceId}: ${String(row.detail.why)}`).sort();
    const till = { projectId: STOREFRONT, workspaceId: TILL };
    await expect(team.call('runtime.repository.credentials', { ...till, scope: 'read' })).rejects.toThrow('current checkout ownership');
    await expect(team.call('runtime.snapshot', till)).rejects.toThrow('no active assignment');
    await expect(team.call('runtime.snapshot', { projectId: STOREFRONT, workspaceId: 'proofing-ws' })).rejects.toThrow();
    for (const workspaceId of ['cooling-ws', 'resting-ws']) await expect(team.authority.mutateLifecycleState(STOREFRONT, workspaceId, { op: 'cancel', runId: 'no-such-run' })).rejects.toThrow('team-mac has no work from this workspace');
    const drive = `accounts/${env.ACCOUNT_ID}/artifacts/space:${TILL}/sha256/${'0'.repeat(64)}`;
    const signed = createSignedControlRequest({ userId: env.ACCOUNT_ID, machineId: 'team-mac', operation: 'data.get', payload: { key: drive, ...till }, signingPrivateKey: keyOf('team-mac') });
    expect((await worker.fetch(new Request(`https://auth.test/v1/data/${drive.split('/').map(encodeURIComponent).join('/')}`, { headers: { 'x-gitspace-control': btoa(JSON.stringify(signed)) } }), env)).status).toBe(403);
    // Attached, it is refused other things, for other reasons.
    const place = await attach('team-mac', OVEN, TIMERS);
    const secret = (principalId: string | null) => team.authority.materializeProjectSecrets(OVEN, ['OVEN_KEY'], LABELS, { principalId, channel: 'script', purpose: 'logged' });
    await expect(secret(null)).rejects.toThrow(NO_WORK);
    await attach('team-mac', OVEN, LABELS);
    await team.authority.mutateLifecycleState(OVEN, LABELS, configure);
    await expect(secret(null)).rejects.toThrow('runs no setup or script here now');
    await expect(secret('p-mina')).rejects.toThrow('runs nothing here now');
    await expect(team.call('runtime.repository.originAccess', { ...place, generation: place.generation + 7 })).rejects.toThrow('current assigned checkout');
    // What can't be read refuses nothing, about its own workspace as about another's.
    await expect(team.call('runtime.repository.originAccess', { ...place, generation: 'two' })).rejects.toThrow();
    await expect(team.call('runtime.repository.credentials', { ...till, scope: 'all' })).rejects.toThrow();
    await vi.waitFor(async () => {
      expect(await texts('runtime.repository.credentials')).toEqual([`${STOREFRONT}/${TILL}: Repository lease requires current checkout ownership`]);
      expect(await texts('runtime.snapshot')).toEqual([expect.stringContaining(`${STOREFRONT}/proofing-ws: `), `${STOREFRONT}/${TILL}: Machine has no active assignment in this workspace`]);
      expect(await texts('project.environment.mutate')).toEqual(expect.arrayContaining(['cooling-ws', 'resting-ws'].map((workspaceId) => expect.stringContaining(`${STOREFRONT}/${workspaceId}: team-mac has no work`))));
      expect(await texts('data.get')).toEqual([`${STOREFRONT}/${TILL}: This machine has no checkout of the workspace`]);
      expect(await texts('secrets.materialize')).toEqual(expect.arrayContaining([expect.stringContaining(`${OVEN}/${LABELS}: team-mac has no work`), expect.stringContaining(`${OVEN}/${LABELS}: team-mac runs no setup`), expect.stringContaining(`${OVEN}/${LABELS}: team-mac runs nothing`)]));
      expect(await texts('runtime.repository.originAccess')).toEqual([`${OVEN}/${TIMERS}: Origin access requires a current assigned checkout`]);
    });
  });

  it('fills no more than twenty rows a day for one operation, however many things it asks for, and the last says so', async () => {
    for (let asks = 0; asks < 25; asks++) await expect(team.authority.listProjectMcpGrants(`loop-${asks}`)).rejects.toThrow(NO_WORK);
    const looped = async () => (await refusals()).filter((row) => row.detail.operation === 'project.mcp.grants.list' && row.projectId?.startsWith('loop-'));
    await vi.waitFor(async () => expect((await looped()).filter((row) => row.detail.last === 'true')).toHaveLength(1));
    expect((await looped()).length).toBeLessThanOrEqual(20);
    const last = (await looped()).find((row) => row.detail.last === 'true');
    expect(last && auditSentence(last, { person: (id) => id, project: (id) => id, projectRole: (id) => id }).text).toContain('Its further refusals of this operation today are not listed.');
    // Another operation still has its own.
    await expect(team.authority.listHostedRoutes('loop-routes')).rejects.toThrow(NO_WORK);
    await vi.waitFor(async () => expect((await refusals()).some((row) => row.projectId === 'loop-routes')).toBe(true));
  });

  it('is in the audit log when the key itself lacks what the request takes', async () => {
    await vault().registerDevice(signCredentialAuthorityGrant({
      version: 1, userId: env.ACCOUNT_ID, machineId: 'rack', generation: 2, capabilities: ['storage.access'],
      signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(keyOf('rack'))), exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(keyOf('rack'))),
    }, tenantRootPrivateKey));
    invalidateDeviceAuthority();
    await expect(clients('rack').authority.listMachineDefinitions()).rejects.toThrow('Device lacks space.control');
    await vi.waitFor(async () => expect((await refusals()).map((row) => [row.detail.machineId, row.detail.operation, row.detail.why])).toContainEqual(['rack', 'catalog.machine.list', 'Device lacks space.control']));
  });
});

describe('what a team machine does without an attachment', () => {
  it('starts, restores and updates with work from no project', async () => {
    expect(await team.authority.listMachineDefinitions()).toHaveLength(2);
    expect(await team.authority.getGitIdentity()).toBeNull();
    await team.authority.getUserSettings();
    await team.authority.listDeviceGrants();
    await team.authority.machineProtocol({ version: null, platform: 'linux-x64', features: [] });
    await team.authority.launcherStarted({ runningSha: null, startedAt: new Date().toISOString() });
    await team.authority.deploymentStatus();
    await team.call('runtime.assignments', { machineId: 'team-mac' });
    expect(await team.call('runtime.checkouts.retired', { machineId: 'team-mac', checkouts: [{ projectId: STOREFRONT, workspaceId: TILL }] })).toEqual({ retired: [] });
  });

  it('stores the team’s Git key while there is none, and replaces none', async () => {
    const key = (letter: string) => ({ expectedGeneration: 0, privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${letter.repeat(80)}\n-----END OPENSSH PRIVATE KEY-----\n`, publicKey: `ssh-ed25519 ${letter.repeat(68)}`, fingerprint: `SHA256:${letter.repeat(43)}` });
    expect(await team.authority.updateGitIdentity(key('A'))).toMatchObject({ generation: 1 });
    // The code has the machine read the key there is, as when two machines made one at once.
    for (const expectedGeneration of [0, 1]) await expect(clients('rack').authority.updateGitIdentity({ ...key('B'), expectedGeneration })).rejects.toMatchObject({ code: 'SETTINGS_CONFLICT' });
    expect(await clients('rack').authority.getGitIdentity()).toMatchObject({ fingerprint: key('A').fingerprint });
    // One made at the same time is no attempt to replace it; the other is, and is in the log.
    await vi.waitFor(async () => expect((await refusals()).filter((row) => row.detail.operation === 'settings.git.update').map((row) => row.detail.why)).toEqual(['The team has an SSH key already, and a machine does not replace it.']));
  });

  it('sets up its first checkout before it is ready, using secrets only while its own run does', async () => {
    const place = await attach('team-mac', OVEN, TIMERS);
    const use = { principalId: null, channel: 'script', purpose: 'machine/prepare' } as const;
    const materialize = () => team.authority.materializeProjectSecrets(OVEN, ['OVEN_KEY'], TIMERS, use);
    await expect(team.authority.getLifecycleState(OVEN, TIMERS)).rejects.toThrow('no committed source in the cloud yet');
    await team.authority.mutateLifecycleState(OVEN, TIMERS, configure);
    await expect(materialize()).rejects.toThrow('team-mac runs no setup or script here now');
    expect(await team.authority.mutateLifecycleState(OVEN, TIMERS, claim('setup', place))).toMatchObject({ claim: { status: 'claimed' } });
    expect(await materialize()).toEqual({ OVEN_KEY: 'oven-value' });
    await team.authority.mutateLifecycleState(OVEN, TIMERS, { op: 'start', runId: 'setup' });
    await team.authority.mutateLifecycleState(OVEN, TIMERS, finish('setup'));
    await expect(materialize()).rejects.toThrow('team-mac runs no setup or script here now');
    // Another machine's run here is not its own.
    const other = await attach('rack', OVEN, TIMERS);
    expect(await clients('rack').authority.mutateLifecycleState(OVEN, TIMERS, claim('rack-setup', other))).toMatchObject({ claim: { status: 'claimed' } });
    await expect(materialize()).rejects.toThrow('team-mac runs no setup or script here now');
  });

  it('after a detach ends its run, lets go of its URLs, and reads that run and no more', async () => {
    const oven = { projectId: OVEN, workspaceId: TIMERS };
    const place = await attach('team-mac', OVEN, TIMERS);
    await team.authority.mutateLifecycleState(OVEN, TIMERS, configure);
    await space(TIMERS).mutateLifecycleState(oven, { op: 'value', scope: 'workspace', name: 'OVEN_HEAT', value: '240' }, { machineId: 'maya-browser', actorId: env.ACCOUNT_ID, kind: 'client', lifecycleControl: true });
    expect(await team.authority.mutateLifecycleState(OVEN, TIMERS, claim('setup', place))).toMatchObject({ values: { workspace: { OVEN_HEAT: '240' } } });
    await team.authority.mutateLifecycleState(OVEN, TIMERS, { op: 'start', runId: 'setup' });
    await space(TIMERS).runtimeAttachmentDetachRequest(place);
    const own = (status: string) => ({ ...emptyLifecycleState(OVEN, TIMERS), revision: expect.any(Number), runs: [expect.objectContaining({ id: 'setup', status })] });
    expect(await team.authority.mutateLifecycleState(OVEN, TIMERS, { op: 'append', runId: 'setup', output: 'still baking' })).toEqual(own('running'));
    expect(await team.authority.getLifecycleState(OVEN, TIMERS)).toEqual(own('running'));
    expect(await team.authority.mutateLifecycleState(OVEN, TIMERS, finish('setup'))).toEqual(own('succeeded'));
    expect(await team.authority.getLifecycleState(OVEN, TIMERS)).toEqual(own('succeeded'));
    // Not another machine's, nor a time only cleaning up takes.
    await expect(clients('rack').authority.getLifecycleState(OVEN, TIMERS)).rejects.toThrow('rack has no work');
    await expect(team.authority.lifecycleRetiredAt(OVEN)).rejects.toThrow(NO_WORK);
    expect(await team.authority.releaseHostedRoute(OVEN, `web--${TIMERS}--${env.TENANT_ID}-srv.gssh.dev`, 1)).toBe(false);
    // Its own detach, said again, reaches the workspace, which says it is over.
    await expect(team.call('runtime.detach', place)).rejects.toThrow('Machine has no active assignment in this workspace');
    for (const ask of [() => team.authority.getProject(OVEN), () => team.authority.mutateLifecycleState(OVEN, TIMERS, configure), () => team.authority.getLifecycleState(OVEN, LABELS), () => team.call('runtime.attachment.cache.request', { projectId: OVEN, workspaceId: TIMERS, machineId: 'team-mac' })]) await expect(ask()).rejects.toThrow(NO_WORK);
    // Sent after the detach, unsent work was refused before too: it stays on the machine until it is attached again.
    await expect(team.call('runtime.repository.credentials', { projectId: OVEN, workspaceId: TIMERS, scope: 'write' })).rejects.toThrow('current checkout ownership');
    await attach('team-mac', OVEN, TIMERS);
    expect(await team.call('runtime.repository.credentials', { projectId: OVEN, workspaceId: TIMERS, scope: 'write' })).toEqual(lease);
  });

  it('cleans up the checkout of a retired workspace, reading whether its resources stand, and nothing once it has', async () => {
    const place = await attach('team-mac', OVEN, TIMERS);
    await space(TIMERS).runtimeAttachmentDetachRequest(place);
    const ask = (...workspaceIds: string[]) => team.call('runtime.checkouts.retired', { machineId: 'team-mac', checkouts: workspaceIds.map((workspaceId) => ({ projectId: OVEN, workspaceId })) });
    // Active still: nothing to clean up, whatever it asks.
    expect(await ask(TIMERS)).toEqual({ retired: [] });
    await expect(team.authority.getLifecycleState(OVEN, TIMERS)).rejects.toThrow(NO_WORK);
    vi.spyOn(ProjectAuthorityDO.prototype, 'retiredWorkspaces').mockImplementation((workspaceIds) => [...workspaceIds]);
    expect(await ask(TIMERS, LABELS)).toEqual({ retired: [TIMERS, LABELS] });
    expect(await team.authority.getLifecycleState(OVEN, TIMERS)).toEqual({ ...emptyLifecycleState(OVEN, TIMERS), revision: expect.any(Number) });
    expect(await team.authority.lifecycleRetiredAt(OVEN)).toBeNull();
    // It never had a checkout of the other, and rack asked about none.
    await expect(team.authority.getLifecycleState(OVEN, LABELS)).rejects.toThrow(NO_WORK);
    await expect(clients('rack').authority.lifecycleRetiredAt(OVEN)).rejects.toThrow('rack has no work');
    // Cleaning up is no work it was asked for in the project.
    expect((await catalog().machineAdmission('team-mac'))?.tasks).toEqual([]);
    // The checkout is gone, so its next ask leaves it out.
    expect(await ask()).toEqual({ retired: [] });
    await expect(team.authority.getLifecycleState(OVEN, TIMERS)).rejects.toThrow(NO_WORK);
    await expect(team.authority.lifecycleRetiredAt(OVEN)).rejects.toThrow(NO_WORK);
    // Or it never asks again.
    await ask(TIMERS);
    await runInDurableObject(catalog(), (_instance, state) => { state.storage.sql.exec("UPDATE machine_tasks SET expires_at=? WHERE kind='cleanup'", Date.now() - 1); });
    await expect(team.authority.getLifecycleState(OVEN, TIMERS)).rejects.toThrow(NO_WORK);
  });

  it('reads the whole environment while it is attached, also when the fleet’s list lost its row', async () => {
    await attach('team-mac', OVEN, TIMERS);
    expect((await catalog().machineAdmission('team-mac'))?.workspaces).toHaveLength(1);
    await runInDurableObject(catalog(), (_instance, state) => { state.storage.sql.exec('DELETE FROM machine_workspaces'); });
    await expect(team.authority.getLifecycleState(OVEN, TIMERS)).rejects.toThrow('no committed source in the cloud yet');
  });

  it('no longer reads its run an hour after that ended', async () => {
    const place = await attach('team-mac', OVEN, TIMERS);
    await team.authority.mutateLifecycleState(OVEN, TIMERS, configure);
    await team.authority.mutateLifecycleState(OVEN, TIMERS, claim('setup', place));
    await team.authority.mutateLifecycleState(OVEN, TIMERS, { op: 'start', runId: 'setup' });
    await team.authority.mutateLifecycleState(OVEN, TIMERS, finish('setup'));
    await space(TIMERS).runtimeAttachmentDetachRequest(place);
    expect(await team.authority.getLifecycleState(OVEN, TIMERS)).toMatchObject({ runs: [{ id: 'setup' }] });
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + 61 * 60_000);
    await expect(team.authority.getLifecycleState(OVEN, TIMERS)).rejects.toThrow(NO_WORK);
  });

  it.each(['https://github.com/crumb-and-co/menu', 'git@git.crumb.example:kitchen/menu.git'])('copies %s in, and reads its origin, only while someone asked it to, and only that project', async (address) => {
    await project(CRUMB).setRepository((await project(CRUMB).getProject())?.revision ?? 0, address);
    const copy = asked({ kind: 'copy', projectId: CRUMB }), origin = asked({ kind: 'origin', projectId: CRUMB });
    const push = () => team.call('runtime.repository.credentials', { projectId: CRUMB, repository: `project-${CRUMB}`, scope: 'write' });
    await catalog().beginMachineTask('team-mac', copy);
    expect(await team.authority.getProject(CRUMB)).toMatchObject({ id: CRUMB });
    expect(await push()).toEqual(lease);
    await expect(team.authority.updateProjectBase(CRUMB, { baseBranch: 'main', previous: null, commit: 'a'.repeat(40) })).rejects.not.toThrow(NO_WORK);
    await expect(team.authority.getProject(STOREFRONT)).rejects.toThrow(NO_WORK);
    await expect(team.authority.listProjectWorkspaces(CRUMB)).rejects.toThrow(NO_WORK);
    await expect(clients('rack').authority.getProject(CRUMB)).rejects.toThrow('rack has no work');
    await catalog().endMachineTask('team-mac', copy);
    await expect(push()).rejects.toThrow(NO_WORK);
    await catalog().beginMachineTask('team-mac', origin);
    expect(await team.authority.getProject(CRUMB)).toMatchObject({ id: CRUMB });
    await expect(push()).rejects.toThrow(NO_WORK);
    await catalog().endMachineTask('team-mac', origin);
    await expect(team.authority.getProject(CRUMB)).rejects.toThrow(NO_WORK);
  });

  it('no request outlives its time', async () => {
    await catalog().beginMachineTask('team-mac', asked({ kind: 'copy', projectId: CRUMB }));
    await runInDurableObject(catalog(), (_instance, state) => { state.storage.sql.exec('UPDATE machine_tasks SET expires_at=?', Date.now() - 1); });
    await expect(team.authority.getProject(CRUMB)).rejects.toThrow(NO_WORK);
  });

  it('runs a plugin server it hosts for a project it has no checkout of, with the secrets that server uses', async () => {
    const connections = env.USER_MCP_CONNECTIONS.getByName(env.ACCOUNT_ID);
    const draft = (id: string, machineId: string, name: string) => ({ id, label: id, enabled: true, target: { kind: 'machine' as const, machineId }, transport: { type: 'stdio' as const, command: '/usr/bin/node', args: [], cwd: null, environment: [{ name: 'KEY', secret: { source: 'project' as const, name } }] }, timeoutMs: 1_000 });
    await connections.create(env.ACCOUNT_ID, 'team', draft('ovens', 'team-mac', 'OVEN_KEY'));
    await connections.create(env.ACCOUNT_ID, 'team', draft('elsewhere', 'rack', 'OTHER_KEY'));
    await secrets().put({ projectId: OVEN, name: 'OTHER_KEY', value: 'other-value', updatedBy: env.ACCOUNT_ID });
    for (const connectionId of ['ovens', 'elsewhere']) await project(OVEN).putMcpGrant({ connectionId, enabled: true, projectSpaceEnabled: false, workspacesEnabled: true, expectedRevision: 0, createdBy: env.ACCOUNT_ID });
    const task = asked({ kind: 'mcp', projectId: OVEN, ref: 'call-1' });
    const use = (principalId: string) => ({ principalId, channel: 'connection', team: true, purpose: 'ovens' }) as const;
    const audit = () => team.authority.appendMcpAudit({ projectId: OVEN, connectionId: 'ovens', owner: env.ACCOUNT_ID, type: 'tool-invocation', toolName: 'bake', outcome: 'started', message: null });
    await expect(team.authority.listProjectMcpGrants(OVEN)).rejects.toThrow(NO_WORK);
    await catalog().beginMachineTask('team-mac', task);
    expect(await team.authority.getMcpConnectionStatus('ovens', env.ACCOUNT_ID)).toMatchObject({ id: 'ovens' });
    expect(await team.authority.listProjectMcpGrants(OVEN)).toHaveLength(2);
    expect(await team.authority.materializeProjectSecrets(OVEN, ['OVEN_KEY'], TIMERS, use(env.ACCOUNT_ID))).toEqual({ OVEN_KEY: 'oven-value' });
    // A server with no project secret asks for none.
    expect(await team.authority.materializeProjectSecrets(OVEN, [], TIMERS, use(env.ACCOUNT_ID))).toEqual({});
    await audit();
    // Another server's secret, a person whose connection it is not, and the project's own space, where it is not on.
    await expect(team.authority.materializeProjectSecrets(OVEN, ['OTHER_KEY'], TIMERS, use(env.ACCOUNT_ID))).rejects.toThrow('No plugin connection that runs on team-mac here uses OTHER_KEY');
    await expect(team.authority.materializeProjectSecrets(OVEN, ['OVEN_KEY'], TIMERS, use('p-mina'))).rejects.toThrow('No plugin connection');
    await expect(team.authority.materializeProjectSecrets(OVEN, ['OVEN_KEY'], null, use(env.ACCOUNT_ID))).rejects.toThrow('No plugin connection');
    await expect(team.authority.getProject(OVEN)).rejects.toThrow(NO_WORK);
    await catalog().endMachineTask('team-mac', task);
    await expect(audit()).rejects.toThrow(NO_WORK);
  });
});

describe('whose secrets a machine’s run uses', () => {
  it('those of the person GitSpace sent it the run for, while that run is active, and of no one else it names', async () => {
    const place = await attach('team-mac', OVEN, TIMERS);
    const as = (principalId: string) => team.authority.materializeProjectSecrets(OVEN, ['OVEN_KEY'], TIMERS, { principalId, channel: 'script', purpose: 'checks' });
    const send = (tool: string, runId: string, machineId = 'team-mac', expiresAt = Date.parse('2099-01-02T00:00:00.000Z')) => runInDurableObject(space(TIMERS), (_instance, state) => {
      const attemptId = crypto.randomUUID();
      const dispatch = RuntimeToolDispatchSchema.parse({ version: 1, ...place, machineId, conversationId: 'conversation', conversationKind: 'main', taskId: 'task', requestId: attemptId, attemptId, principal: { principalId: 'p-mina', git: null }, tool, args: tool === 'bash' ? { command: 'bake', runId } : { runId, phase: 'machine/prepare' }, deadlineAt: '2099-01-01T00:00:00.000Z', replay: 'unsafe' });
      state.storage.sql.exec('INSERT INTO runtime_host_dispatch(id, dispatch, expires_at) VALUES (?, ?, ?)', attemptId, JSON.stringify(dispatch), expiresAt);
    });
    const NOT_NOW = 'team-mac runs nothing here now that GitSpace sent it for the person it named';
    const run = async (runId: string) => expect(await team.authority.mutateLifecycleState(OVEN, TIMERS, claim(runId, place, true))).toMatchObject({ claim: { status: 'claimed' } });
    const end = async (runId: string) => { for (const input of [{ op: 'start', runId } as const, finish(runId)]) await team.authority.mutateLifecycleState(OVEN, TIMERS, input); };
    await team.authority.mutateLifecycleState(OVEN, TIMERS, configure);
    // A command of Mina's, a run of hers sent to another machine, and one no longer kept are no run of hers here.
    await send('bash', 'by-bash');
    await send('lifecycle', 'at-rack', 'rack');
    await send('lifecycle', 'long-over', 'team-mac', Date.now() - 1);
    for (const runId of ['by-bash', 'at-rack', 'long-over', 'its-own']) {
      await run(runId);
      await expect(as('p-mina')).rejects.toThrow(NOT_NOW);
      await end(runId);
    }
    // Sent and not begun, running, and over.
    await send('lifecycle', 'baking');
    await expect(as('p-mina')).rejects.toThrow(NOT_NOW);
    await run('baking');
    expect(await as('p-mina')).toEqual({ OVEN_KEY: 'oven-value' });
    await expect(as(env.ACCOUNT_ID)).rejects.toThrow(NOT_NOW);
    await end('baking');
    await expect(as('p-mina')).rejects.toThrow(NOT_NOW);
    // A phase that prepares for a run runs before it, and none does for a run that is over.
    await send('lifecycle', 'icing');
    await run('icing:machine-prepare');
    expect(await as('p-mina')).toEqual({ OVEN_KEY: 'oven-value' });
    await end('icing:machine-prepare');
    await expect(as('p-mina')).rejects.toThrow(NOT_NOW);
    await run('baking:machine-prepare');
    await expect(as('p-mina')).rejects.toThrow(NOT_NOW);
  });
});

describe('a launch a team machine was asked for', () => {
  const SHA = 'a'.repeat(40), OTHER = 'b'.repeat(40);
  const progress = (launchId: string, status: LaunchProgress['status'], updatedAt = '2026-12-25T10:00:00.000Z'): LaunchProgress => ({ launchId, source: { kind: 'canonical', repository: 'https://github.com/crumb-and-co/ovens', branch: 'main', commit: SHA }, targets: ['machine'], sha: SHA, phase: 'build', message: 'Building', status, error: null, startedAt: '2026-12-25T09:00:00.000Z', updatedAt });
  const launch = (sha: string) => team.authority.launchRelease(sha, ['machine']);
  const asks = crypto.randomUUID();

  it('is for one release, and ends with its last report', async () => {
    const task = asked({ kind: 'launch', ref: asks });
    await expect(launch(SHA)).rejects.toThrow('Nobody asked team-mac');
    await expect(team.authority.reportLaunchProgress(progress(asks, 'running'))).rejects.toThrow('Nobody asked team-mac for this launch');
    await catalog().beginMachineTask('team-mac', task);
    // Admitted: this release was never staged here.
    await expect(launch(SHA)).rejects.toThrow('is not staged');
    await expect(launch(OTHER)).rejects.toThrow('was asked to launch another release than bbbbbbbbbbbb');
    await expect(clients('rack').authority.launchRelease(SHA, ['machine'])).rejects.toThrow('Nobody asked rack');
    await team.authority.reportLaunchProgress(progress(asks, 'running'));
    await team.authority.reportLaunchProgress(progress(asks, 'succeeded', '2026-12-25T10:05:00.000Z'));
    await expect(launch(SHA)).rejects.toThrow('Nobody asked team-mac');
    // The launch it reported may still be reported on; another may not.
    await team.authority.reportLaunchProgress(progress(asks, 'succeeded', '2026-12-25T10:06:00.000Z'));
    await expect(team.authority.reportLaunchProgress(progress(crypto.randomUUID(), 'running'))).rejects.toThrow('Nobody asked team-mac for this launch');
  });

  it('of a commit is for that commit from the start', async () => {
    await catalog().beginMachineTask('team-mac', asked({ kind: 'launch' }), SHA);
    await expect(launch(OTHER)).rejects.toThrow('was asked to launch another release');
    await expect(launch(SHA)).rejects.toThrow('is not staged');
  });

  it('ends when the machine’s process that ran it is replaced, and one asked after stands', async () => {
    await catalog().beginMachineTask('team-mac', asked({ kind: 'launch' }));
    await team.authority.launcherStarted({ runningSha: null, startedAt: new Date(Date.now() - 60_000).toISOString() });
    await expect(launch(SHA)).rejects.toThrow('is not staged');
    await team.authority.launcherStarted({ runningSha: null, startedAt: new Date(Date.now() + 1_000).toISOString() });
    await expect(launch(SHA)).rejects.toThrow('Nobody asked team-mac');
  });
});

describe('the fleet’s list of a machine’s work', () => {
  const listed = async () => (await catalog().machineAdmission('team-mac'))?.workspaces ?? [];

  it('keeps a machine attached again when the detach of its older attachment is repeated late', async () => {
    const older = await attach('team-mac', OVEN, TIMERS);
    await space(TIMERS).runtimeDetach(older);
    expect(await listed()).toEqual([]);
    const newer = await attach('team-mac', OVEN, TIMERS);
    expect(newer.attachmentId).not.toBe(older.attachmentId);
    await team.call('runtime.detach', older);
    expect(await listed()).toEqual([{ projectId: OVEN, workspaceId: TIMERS }]);
    expect(await team.authority.getProject(OVEN)).toMatchObject({ id: OVEN });
    expect(await team.call('runtime.assignments', { machineId: 'team-mac' })).toMatchObject({ assignments: [{ grant: { attachment: { attachmentId: newer.attachmentId } } }] });
    await space(TIMERS).runtimeDetach(newer);
    expect(await listed()).toEqual([]);
  });

  it('follows what the workspace writes when an attach and a detach cross', async () => {
    const workspace = { projectId: OVEN, workspaceId: TIMERS };
    await attach('team-mac', OVEN, TIMERS);
    // The first read builds the list from the workspaces, once.
    expect(await listed()).toEqual([workspace]);
    const held = await runInDurableObject(catalog(), (_instance, state) => state.storage.sql.exec<{ revision: number; record_json: string }>("SELECT revision, record_json FROM machine_assignments WHERE machine_id='team-mac'").one());
    const record = z.object({ attachments: z.array(z.unknown()) }).loose().parse(JSON.parse(held.record_json));
    expect(record.attachments).toHaveLength(1);
    // The row the detach took is there again with the attach's write; one with no attachment takes it.
    await runInDurableObject(catalog(), (instance, state) => {
      state.storage.sql.exec('DELETE FROM machine_workspaces');
      instance.putMachineAssignments(workspace, held.revision + 1, { 'team-mac': JSON.parse(held.record_json) });
    });
    expect(await listed()).toEqual([workspace]);
    await runInDurableObject(catalog(), (instance) => { instance.putMachineAssignments(workspace, held.revision, { 'team-mac': { ...JSON.parse(held.record_json), attachments: [] } }); });
    expect(await listed()).toEqual([workspace]);
    await runInDurableObject(catalog(), (instance) => { instance.putMachineAssignments(workspace, held.revision + 2, { 'team-mac': { ...JSON.parse(held.record_json), attachments: [] } }); });
    expect(await listed()).toEqual([]);
    // A machine that was removed is not listed again.
    await runInDurableObject(catalog(), (instance) => { instance.putMachineAssignments(workspace, held.revision + 3, { gone: JSON.parse(held.record_json) }); });
    expect(await runInDurableObject(catalog(), (_instance, state) => state.storage.sql.exec("SELECT 1 FROM machine_workspaces WHERE machine_id='gone'").toArray())).toEqual([]);
  });

  it('drops a workspace that is archived or deleted', async () => {
    await attach('team-mac', OVEN, TIMERS);
    await catalog().detachMachineWorkspace('team-mac', TIMERS);
    expect(await listed()).toHaveLength(1);
    await catalog().detachMachineWorkspace('team-mac', TIMERS, true);
    expect(await listed()).toEqual([]);
  });

  it('starts from an object of the release before, which has no table of what machines were asked', async () => {
    await attach('team-mac', OVEN, TIMERS);
    await runInDurableObject(catalog(), async (_instance, state) => {
      state.storage.sql.exec('DROP TABLE machine_tasks');
      const upgraded = new FleetCatalogDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      expect(await upgraded.machineAdmission('team-mac')).toEqual({ label: 'team-mac', owner: null, workspaces: [{ projectId: OVEN, workspaceId: TIMERS }], tasks: [] });
      upgraded.beginMachineTask('team-mac', asked({ kind: 'copy', projectId: CRUMB }));
      expect((await upgraded.machineAdmission('team-mac'))?.tasks).toEqual([{ kind: 'copy', projectId: CRUMB, ref: 'asked-1' }]);
      upgraded.removeMachine('team-mac');
      expect(state.storage.sql.exec('SELECT 1 FROM machine_tasks').toArray()).toEqual([]);
    });
  });
});
