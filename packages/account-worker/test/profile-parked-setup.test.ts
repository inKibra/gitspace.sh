// A machine sets up an attachment once: setup whose machine profile version is not yet approved there parks waiting
// for approval. The approval that makes the version runnable on the machine (its owner's on a personal machine, the
// team approval on a team machine) runs the parked `machine/prepare` and then `checks` again through the machine's
// lifecycle tool, each once, and the attachment's setup steps show those runs.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { applyMachineProfiles, executionHash, machineProfileHash, SCRIPTS_UNAPPROVED, type LifecycleActor, type LifecycleExecution } from '@gitspace/protocol-environment';
import { RuntimeAttachmentSchema, RuntimeLifecycleDispatchArgumentsSchema, type RuntimeCacheObservation, type RuntimeToolDispatch } from '@gitspace/protocol-runtime';
import { RuntimeHeartbeatInputSchema } from '@gitspace/protocol-runtime/machine-controls';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { parse, stringify } from 'devalue';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { readWorkspaceReport } from '../src/workspace-metadata.js';
import { actAs } from './principals.js';
import { browser, recoveryProof, type TestBrowser } from './fixtures/passkeys.js';

type Caller = TestBrowser & { principalId: string };
async function caller(accountRole: 'admin' | 'member'): Promise<Caller> {
  const from = await browser();
  const principalId = `p-${accountRole}-${crypto.randomUUID()}`;
  await actAs(from.deviceId, principalId, accountRole);
  return { ...from, principalId };
}
/** Calls `path` as `from` with a passkey proof of its step-up; fails unless it answers ok. */
async function confirmed(from: TestBrowser, path: 'machine.profiles.machineDecision' | 'machine.profiles.approveForTeam', input: unknown): Promise<void> {
  const stepUp = procedureStepUp(path, input);
  if (!stepUp) throw new Error(`${path} takes a step-up`);
  const body = stringify({ v: 1, path, input });
  const headers = new Headers({
    'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID,
    'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body) }),
    [STEP_UP_HEADER]: await recoveryProof(from, stepUp.action),
  });
  const text = await (await SELF.fetch(new Request(new URL('/rpc', env.ACCOUNT_URL), { method: 'POST', body, headers }))).text();
  if (z.object({ status: z.string() }).loose().parse(parse(text)).status !== 'ok') throw new Error(`${path}: ${text}`);
}
const catalog = () => env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
const content = (name: string) => ({ checks: [{ label: 'bun', command: `bun --version # ${name}`, install: '' }], setup: `echo setting up ${name}\n`, teardown: '' });
async function machine(id: string, owner: string | null): Promise<void> {
  await catalog().putMachine({ id, label: id, state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
  if (owner !== null) await catalog().setMachineOwner(id, owner);
}
const checkpoint = { checkpointRef: 'refs/gitspace/checkpoints', headCommit: '1'.repeat(40), branch: 'review', indexCommit: '2'.repeat(40), trackedWorktreeCommit: '3'.repeat(40), worktreeCommit: '4'.repeat(40), indexTree: '5'.repeat(40), worktreeTree: '6'.repeat(40) };

type SetupPhase = 'machine/prepare' | 'checks' | 'workspace/materialize';
interface ParkedWorkspace {
  runIdOf(phase: SetupPhase): string;
  /** The lifecycle runs the machine was sent, as run id and phase. */
  sent(): string[][];
  /** The attachment's setup steps, as phase and state. */
  steps(): Promise<string[][] | undefined>;
  /** The machine runs `runId` to success. */
  finish(runId: string): Promise<void>;
  /** The machine's heartbeat repeats the setup it saw when it set up: both steps waiting for approval. */
  staleReport(): Promise<void>;
  /** The runs the ledger holds for the attachment's setup steps, as run id and status. */
  runs(): Promise<string[][]>;
  /** A pass of `SpaceAuthority.runParkedSetup` for the machine. */
  runParked(): Promise<void>;
  /** The machine's report of its setup as it saw it, as `runtime.heartbeat` takes it. */
  heartbeat(): Promise<void>;
  /** The setup's open items, as the workspace's report has them: the scripts each waits for. */
  waits(): Promise<(string | null)[][]>;
  /** Approves the script as an engineer would on the Environment page. */
  approve(executionHash: string, scope: 'project' | 'workspace'): Promise<void>;
  projectId: string;
}

/** A workspace of a project whose revision names `profileId`, attached to `machineId`, whose setup parked
 * `machine/prepare` and `checks` waiting for approval. Its machine's lifecycle tool claims each run it is sent on the
 * attachment, as the machine's own setup did. `holder`: who holds the workspace, which a personal machine's owner does
 * for anything to start on it. */
async function parkedWorkspace(machineId: string, profileId: string, holder: string | null = null, script: LifecycleExecution | null = null): Promise<ParkedWorkspace> {
  const projectId = `project-${crypto.randomUUID()}`;
  const workspaceId = `space-${crypto.randomUUID()}`;
  const identity = { projectId, workspaceId };
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name: `Bakery ${projectId.slice(8, 16)}`, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await authority.setProjectLifecycle(created.revision, 'active'));
  const workspaces: Array<[string, 'base' | 'worktree']> = [[projectId, 'base'], [workspaceId, 'worktree']];
  for (const [id, kind] of workspaces) {
    await authority.putWorkspace({ id, projectId, kind, name: kind === 'base' ? 'Project' : 'Oven', branch: kind === 'base' ? 'main' : 'review', phase: kind === 'base' ? null : 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putWorkspaceLocation(id, projectId);
  }
  if (holder !== null) {
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    await index.putProjectMember({ projectId, principalId: holder, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    await index.claimHandle({ workspaceId, principalId: holder, via: 'claim' });
  }
  await authority.putArtifactScope({ id: `artifacts-${workspaceId}`, workspaceId, expectedGeneration: 0, generation: 0, manifestHash: null, committedAt: new Date().toISOString() });
  // A repository's own setup scripts run only where no Environment replaced them.
  if (!script) await authority.saveEnvironmentRevision({ expected: null, snapshot: { instructions: '# Bakery', profiles: [profileId], browser: { origins: [] } }, summary: 'Bakery', by: env.ACCOUNT_ID, via: null });
  const space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`);
  await space.runtimeSnapshot(identity);
  const executions = [...await applyMachineProfiles([], await catalog().projectMachineProfiles([profileId])), ...script ? [script] : []];
  const attachmentId = crypto.randomUUID();
  const runIdOf = (phase: SetupPhase) => `attachment:${attachmentId}:1:${phase}`;
  const machineActor: LifecycleActor = { actorId: machineId, machineId, kind: 'machine', lifecycleControl: false, attachment: { attachmentId, generation: 1 } };
  await space.mutateLifecycleState(identity, { op: 'configure', bundleJson: JSON.stringify({ version: 1, profiles: { base: {} } }), executions }, machineActor);
  const waiting = (phase: SetupPhase): RuntimeCacheObservation['setup'][number] => ({ phase, state: 'waiting-for-approval', runId: runIdOf(phase), error: script ? SCRIPTS_UNAPPROVED : 'not approved for this machine' });
  const cache: RuntimeCacheObservation = { state: 'live', platform: 'darwin', lastSyncAt: null, unsent: 0, syncProblem: null, setup: script ? [waiting('workspace/materialize')] : [waiting('machine/prepare'), waiting('checks')] };
  const attachment = RuntimeAttachmentSchema.parse({ ...identity, attachmentId, machineId, generation: 1, state: 'ready', checkout: { kind: 'shared', branch: 'review' }, capabilities: [], updatedAt: new Date().toISOString(), online: true, cache });
  await catalog().attachMachineWorkspace(machineId, identity);
  const dispatched: RuntimeToolDispatch[] = [];
  await runInDurableObject(space, async (instance, state) => {
    state.storage.sql.exec('INSERT OR REPLACE INTO runtime_attachments(id,record,secret) VALUES(?,?,?)', attachmentId, JSON.stringify(attachment), 'fixture');
    const runtime = await instance['runtime'];
    if (!runtime) throw new Error('Workspace runtime did not open');
    vi.spyOn(runtime.cloudFiles, 'initializeSnapshot').mockResolvedValue(checkpoint);
    vi.spyOn(runtime.attachments, 'execute').mockImplementation(async (dispatch) => {
      dispatched.push(dispatch);
      const request = RuntimeLifecycleDispatchArgumentsSchema.parse(dispatch.args);
      const executionHashes = executions.filter((execution) => request.phase === 'checks' ? execution.kind === 'check' : execution.phase === request.phase).map((execution) => execution.hash);
      const claimed = await instance.mutateLifecycleState(identity, { op: 'claim', runId: request.runId, phase: request.phase, profile: 'base', executionHashes, generation: null, rerun: request.rerun ?? true, attachment: { attachmentId, generation: 1 } }, machineActor);
      if (claimed.status === 'error') return { status: 'failed', requestId: dispatch.requestId, attemptId: dispatch.attemptId, content: [], error: { code: claimed.failure.code, message: claimed.failure.message } };
      return { status: 'completed', requestId: dispatch.requestId, attemptId: dispatch.attemptId, content: [{ type: 'text', text: JSON.stringify(claimed.state.runs.find((run) => run.id === request.runId)) }] };
    });
  });
  return {
    runIdOf,
    sent: () => dispatched.map((dispatch) => RuntimeLifecycleDispatchArgumentsSchema.parse(dispatch.args)).map((request) => [request.runId, request.phase]),
    steps: () => runInDurableObject(space, async (instance) => {
      const runtime = await instance['runtime'];
      return runtime?.attachments.list().find((item) => item.attachmentId === attachmentId)?.cache?.setup.map((step) => [step.phase, step.state]);
    }),
    finish: (runId) => runInDurableObject(space, async (instance) => {
      await instance.mutateLifecycleState(identity, { op: 'start', runId }, machineActor);
      await instance.mutateLifecycleState(identity, { op: 'finish', runId, status: 'succeeded', exitCode: 0, results: [], output: 'setting up bakery\n', bindings: {} }, machineActor);
    }),
    staleReport: () => runInDurableObject(space, async (instance) => {
      const runtime = await instance['runtime'];
      runtime?.attachments.observe(RuntimeHeartbeatInputSchema.parse({ ...identity, machineId, attachmentId, generation: 1, executionObservation: { activeExecutions: 0, observedAt: new Date().toISOString() }, cache }));
    }),
    runs: async () => (await space.getLifecycleState(identity)).runs.filter((run) => run.id.startsWith(`attachment:${attachmentId}:`)).map((run) => [run.id, run.status]),
    runParked: () => space.runParkedSetup({ ...identity, machineId }),
    heartbeat: async () => { await space.runtimeHeartbeat({ ...identity, machineId, attachmentId, generation: 1, executionObservation: { activeExecutions: 0, observedAt: new Date().toISOString() }, cache }); },
    waits: () => runInDurableObject(space, async (_instance, state) => (readWorkspaceReport(state.storage)?.waiting.items ?? []).flatMap((item) => item.kind === 'lifecycle-approval' && item.machineId === machineId ? [item.scripts.map(({ fileName }) => fileName)] : [])),
    approve: async (executionHash, scope) => { await space.mutateLifecycleState(identity, { op: 'approval', scope, executionHash, approved: true }, { actorId: 'p-engineer', machineId: 'browser', kind: 'browser', lifecycleControl: true }); },
    projectId,
  };
}

/** `machine/prepare` runs once the approval lands, then `checks` once it ends; each once, shown on its step. */
async function runsParkedSetupOnce(parked: ParkedWorkspace, approve: () => Promise<void>): Promise<void> {
  const before = parked.sent().length;
  const sent = () => parked.sent().slice(before);
  await approve();
  await vi.waitFor(() => expect(sent()).toEqual([[parked.runIdOf('machine/prepare'), 'machine/prepare']]));
  await vi.waitFor(async () => expect(await parked.steps()).toEqual([['machine/prepare', 'running'], ['checks', 'waiting-for-approval']]));
  // The machine's later reports of the step waiting, from before the run, do not hide it.
  await parked.staleReport();
  expect(await parked.steps()).toEqual([['machine/prepare', 'running'], ['checks', 'waiting-for-approval']]);
  await parked.finish(parked.runIdOf('machine/prepare'));
  await vi.waitFor(() => expect(sent()).toEqual([[parked.runIdOf('machine/prepare'), 'machine/prepare'], [parked.runIdOf('checks'), 'checks']]));
  await vi.waitFor(async () => expect(await parked.steps()).toEqual([['machine/prepare', 'succeeded'], ['checks', 'running']]));
  await parked.finish(parked.runIdOf('checks'));
  await vi.waitFor(async () => expect(await parked.steps()).toEqual([['machine/prepare', 'succeeded'], ['checks', 'succeeded']]));
  // Nothing parked is left to run: another approval or pass runs nothing again.
  await parked.runParked();
  expect(sent()).toHaveLength(2);
  expect(await parked.runs()).toEqual(expect.arrayContaining([[parked.runIdOf('machine/prepare'), 'succeeded'], [parked.runIdOf('checks'), 'succeeded']]));
  expect(await parked.runs()).toHaveLength(2);
}

it('the owner\'s approval of a profile on their personal machine runs the setup that machine parked waiting for it, once', async () => {
  const [admin, ada] = [await caller('admin'), await caller('member')];
  const name = `Bakery ${crypto.randomUUID().slice(0, 6)}`;
  const saved = await catalog().saveMachineProfile({ name, summary: '', image: null, note: '', ...content(name) }, admin.principalId, admin.principalId);
  const machineId = `darktop-${saved.id}`;
  await machine(machineId, ada.principalId);
  const parked = await parkedWorkspace(machineId, saved.id, ada.principalId);
  // Before the owner decides, a pass runs nothing: the claim is refused and the steps stay waiting.
  await parked.runParked();
  expect(parked.sent().map(([, phase]) => phase)).toEqual(['machine/prepare', 'checks']);
  expect(await parked.runs()).toEqual([]);
  expect(await parked.steps()).toEqual([['machine/prepare', 'waiting-for-approval'], ['checks', 'waiting-for-approval']]);
  const decision = { machineId, profileId: saved.id, hash: await machineProfileHash(content(name)), decision: 'approved' };
  await runsParkedSetupOnce(parked, () => confirmed(ada, 'machine.profiles.machineDecision', decision));
});

it('an Admin\'s approval of a profile version for team machines runs the setup a team machine parked waiting for it, once', async () => {
  const admin = await caller('admin');
  const name = `Oven ${crypto.randomUUID().slice(0, 6)}`;
  // Saved without a team approval: team machines refuse its setup.
  const saved = await catalog().saveMachineProfile({ name, summary: '', image: null, note: '', ...content(name) }, admin.principalId);
  const machineId = `bakery-node-${saved.id}`;
  await machine(machineId, null);
  const parked = await parkedWorkspace(machineId, saved.id);
  const approve = { id: saved.id, hash: await machineProfileHash(content(name)) };
  await runsParkedSetupOnce(parked, () => confirmed(admin, 'machine.profiles.approveForTeam', approve));
});

it('a setup that waits for a script says so, and the script\'s approval lets it go on, once', async () => {
  const admin = await caller('admin'), name = `Printer ${crypto.randomUUID().slice(0, 6)}`;
  const saved = await catalog().saveMachineProfile({ name, summary: '', image: null, note: '', ...content(name) }, admin.principalId, admin.principalId);
  const machineId = `bakery-node-${saved.id}`, command = '#!/bin/bash\necho ready\n', hash = await executionHash({ kind: 'script', command });
  await machine(machineId, null);
  const parked = await parkedWorkspace(machineId, saved.id, null, { id: 'workspace/materialize/10-printer.sh', kind: 'script', label: '10-printer.sh', hash, command, content: command, phase: 'workspace/materialize', fileName: '10-printer.sh' });
  await parked.heartbeat();
  await vi.waitFor(async () => expect(await parked.waits()).toEqual([['10-printer.sh']]));
  // Nothing runs before somebody approves it, however often the machine reports.
  await parked.heartbeat();
  expect(parked.sent()).toEqual([]);
  await parked.approve(hash, 'project');
  await vi.waitFor(() => expect(parked.sent()).toEqual([[parked.runIdOf('workspace/materialize'), 'workspace/materialize']]));
  await vi.waitFor(async () => expect(await parked.waits()).toEqual([]));
  await parked.heartbeat();
  await parked.finish(parked.runIdOf('workspace/materialize'));
  await vi.waitFor(async () => expect(await parked.steps()).toEqual([['workspace/materialize', 'succeeded']]));
  expect(parked.sent()).toHaveLength(1);
});

it('a setup whose scripts were all approved before anybody looked goes on once', async () => {
  const admin = await caller('admin'), name = `Till ${crypto.randomUUID().slice(0, 6)}`;
  const saved = await catalog().saveMachineProfile({ name, summary: '', image: null, note: '', ...content(name) }, admin.principalId, admin.principalId);
  const machineId = `bakery-node-${saved.id}`, command = '#!/bin/bash\necho till\n', hash = await executionHash({ kind: 'script', command });
  await machine(machineId, null);
  const parked = await parkedWorkspace(machineId, saved.id, null, { id: 'workspace/materialize/20-till.sh', kind: 'script', label: '20-till.sh', hash, command, content: command, phase: 'workspace/materialize', fileName: '20-till.sh' });
  await parked.approve(hash, 'project');
  const once = [[parked.runIdOf('workspace/materialize'), 'workspace/materialize']];
  await vi.waitFor(() => expect(parked.sent()).toEqual(once));
  // The machine still reports the step waiting, as it saw it.
  await parked.heartbeat();
  await parked.heartbeat();
  expect(parked.sent()).toEqual(once);
  expect(await parked.waits()).toEqual([]);
  await parked.finish(parked.runIdOf('workspace/materialize'));
  await vi.waitFor(async () => expect(await parked.steps()).toEqual([['workspace/materialize', 'succeeded']]));
});
