/** A machine as a process of its own, for `calls-once.test.ts`: the real executor over the records in `CALLS_ONCE_ROOT`,
 * with the real supervisor, script runner, lifecycle manager and browser manager. Each effect a call has adds a line to
 * `effects`. `CALLS_ONCE_END` names the point at which the process kills itself, as a power cut or a crash would;
 * `told to stop` has an MCP call go on until the process is asked to stop, with `account away` a script gets no
 * secrets, and with `refused` the sandbox of `CALLS_ONCE_LAUNCHERS` can't be put around the second command, which with
 * `confining` is when the process ends. */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { z } from 'zod';
import { cloudWorkspaceDefinitionSchema, type ControlOperation } from '@gitspace/protocol';
import { transitionLifecycle, type EnvironmentLifecycleAuthority, type LifecycleActor, type LifecycleMutation, type LifecycleRunRecord, type LifecycleState } from '@gitspace/protocol-environment';
import { RuntimeAttachmentSchema, RuntimeBrowserAuthorizationSchema, RuntimeGitCheckpointSchema } from '@gitspace/protocol-runtime';
import { ExecutorJournal, MachineBrowser, MachineExecutor, runSupervisorCommand } from '@gitspace/runtime-machine';
import { CommandSandbox, configureCommandSandbox, daemonClientForProject, measureCommandSandbox } from '@gitspace/supervisor';
import { ScriptInputInbox } from '../src/approved-scripts.js';
import { ArtifactsGitRemote } from '../src/artifacts-git-remote.js';
import { CloudRuntimeClient } from '../src/cloud-runtime-client.js';
import { CommitHooks } from '../src/commit-attribution.js';
import { createMachineExecutor } from '../src/runtime-executor.js';
import { machineOperationalTools } from '../src/runtime-operations.js';
import { WorkspaceEnvironmentManager } from '../src/workspace-environment.js';
import { sourcePrograms } from '../src/command-sandbox.js';
import { testGateway } from './gateway-support.js';

const root = process.env.CALLS_ONCE_ROOT ?? '', end = process.env.CALLS_ONCE_END ?? '';
const checkout = join(root, 'spaces', 'project', 'workspace');
const unexpected = (): never => { throw new Error('Unexpected dependency access'); };
const effect = (what: string): void => { appendFileSync(join(root, 'effects'), `${what}\n`); };
const reached = (point: string): void => { if (point === end) process.kill(process.pid, 'SIGKILL'); };
/** How many commands were about to start. */
let prepared = 0;
// Commands start in the machine's sandbox, whose launcher is in the folder named, as on a machine that applies one.
const launchers = process.env.CALLS_ONCE_LAUNCHERS;
if (launchers) configureCommandSandbox(new CommandSandbox({
  environmentRoot: join(root, 'runtime'), launchers, measured: await measureCommandSandbox(launchers), setting: 'on', shared: await sourcePrograms(join(import.meta.dir, '../../..')),
  checkoutRoots: () => [join(root, 'spaces')],
  workspaceOf: path => path === checkout || path.startsWith(`${checkout}/`) ? { workspaceId: 'workspace', rootPath: checkout, repositories: [checkout], objects: [join(root, 'spaces/.gitspace-objects/project')] } : null,
  temporaryFolder: async () => { const folder = join(root, 't'); mkdirSync(folder, { recursive: true, mode: 0o700 }); return folder; },
}));
const { environment } = CommandSandbox.prototype;
let asked = 0;
CommandSandbox.prototype.environment = function (path) {
  // Asked for once as the command's environment is put together, and again as it starts.
  if (prepared > 1 && ++asked === 2) {
    reached('confining');
    if (end === 'refused') throw new Error('The workspace’s folder is gone');
  }
  return environment.call(this, path);
};
// The test's last step: the checkout's supervisor, which outlives every machine, ends with its processes.
if (end === 'shutdown') {
  await (await daemonClientForProject(checkout)).request({ op: 'shutdown' }).catch(() => undefined);
  process.exit(0);
}

// The points every kind of call passes: before anything says it started, once that is recorded, with its result not yet
// saved, and with it saved.
const { startExecution, saveExecutionResult } = ExecutorJournal.prototype;
ExecutorJournal.prototype.startExecution = function (...args) {
  reached('before'); startExecution.apply(this, args); reached('started');
};
ExecutorJournal.prototype.saveExecutionResult = function (...args) {
  reached('after'); saveExecutionResult.apply(this, args); reached('saved');
};

/** The cloud's record of the workspace's lifecycle, in a file. */
class Ledger implements EnvironmentLifecycleAuthority {
  private readonly path = join(root, 'lifecycle.json');
  private read(): { state: LifecycleState; records: LifecycleRunRecord[] } {
    if (existsSync(this.path)) return JSON.parse(readFileSync(this.path, 'utf8'));
    return { records: [], state: {
      revision: 0, projectId: 'project', spaceId: 'workspace', bundleJson: null, selectedProfile: null, values: { global: {}, project: {}, workspace: {} },
      approvals: [], policy: { automatic: false }, bindings: {}, provisioned: null, destroyedAt: null, runs: [], claim: null, executions: [], browserOrigins: [],
    } };
  }
  private write(value: { state: LifecycleState; records: LifecycleRunRecord[] }): void { writeFileSync(this.path, JSON.stringify(value)); }
  approve(hashes: readonly string[]): void {
    const { state, records } = this.read();
    this.write({ records, state: { ...state, approvals: hashes.map(executionHash => ({ scope: 'workspace', executionHash, approvedBy: 'maya', approvedAt: new Date().toISOString() })) } });
  }
  async listProjectWorkspaces() {
    return [cloudWorkspaceDefinitionSchema.parse({
      id: 'workspace', projectId: 'project', kind: 'worktree', name: 'Storefront', branch: 'main', phase: 'code', sourceKind: 'branch', sourceRef: 'main', lifecycle: 'active',
      goalId: null, revision: 1, archivedAt: null, createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
    })];
  }
  async machineProfiles() { return null; }
  async signedCallers() { return null; }
  async lifecycleRetiredAt() { return null; }
  async registerHostedIngress() { return unexpected(); }
  async getLifecycleState() { return this.read().state; }
  async getLifecycleRunLog() { return { output: '', nextOffset: null, cursor: 1 }; }
  async mutateLifecycleState(_projectId: string, _spaceId: string, input: LifecycleMutation) {
    if (input.op === 'claim') reached('before');
    const { state, records } = this.read();
    const actor: LifecycleActor = { actorId: 'machine', machineId: 'machine', kind: 'machine', lifecycleControl: false, ...(input.op === 'claim' && input.attachment ? { attachment: input.attachment } : {}) };
    const changed = transitionLifecycle({ state, runs: records, actor, now: new Date().toISOString(), profileApprovals: {} }, input);
    this.write({ state: changed.state, records: changed.record ? [...records.filter(record => record.run.id !== changed.record?.run.id), changed.record] : records });
    return changed.state;
  }
}
const ledger = new Ledger();
const environments = new WorkspaceEnvironmentManager({
  path: () => checkout, rootFiles: () => checkout, projectId: () => 'project', list: () => ['workspace'], use: async () => {}, environmentRevision: async () => null, signedCallers: async () => null,
}, undefined, {
  async runLifecyclePlan(_spaceId, _phase, steps, env, options) {
    await options?.onStarted?.();
    const results: Array<{ id: string; exitCode: number; output: string }> = [];
    for (const step of steps) {
      const child = Bun.spawn(['/bin/sh', '-c', step.content ?? step.command ?? ''], { cwd: options?.directory ?? checkout, env: { ...env, EFFECTS: join(root, 'effects') }, stdout: 'pipe', stderr: 'ignore' });
      results.push({ id: step.id, output: await new Response(child.stdout).text(), exitCode: await child.exited });
      reached('during');
    }
    return { terminalName: 'runner', exitCode: 0, output: '', steps: results };
  },
}, ledger, { machineId: 'machine', stateRoot: join(root, 'runs'), services: { workspaceUrls: () => [] } });
ledger.approve((await environments.view('workspace')).executions.map(execution => execution.hash));

const accepted = join(root, 'accepted.json');
let attachment = RuntimeAttachmentSchema.parse({
  projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'cache', generation: 0, checkout: { kind: 'shared', branch: 'main' },
  state: existsSync(accepted) ? 'ready' : 'attaching', capabilities: [], updatedAt: new Date().toISOString(),
});
class Cloud extends CloudRuntimeClient {
  override async call<S extends z.ZodType>(operation: ControlOperation, _payload: Record<string, unknown>, schema: S): Promise<z.output<S>> {
    if (operation === 'runtime.assignments') {
      const checkpoint = existsSync(accepted) ? RuntimeGitCheckpointSchema.parse(JSON.parse(readFileSync(accepted, 'utf8'))) : null;
      return schema.parse({ assignments: [{ grant: { attachment, executionSecret: 'c2VjcmV0' }, source: null, checkpoint }] });
    }
    if (operation === 'runtime.attachment.ready') attachment = { ...attachment, state: 'ready' };
    else if (operation !== 'runtime.heartbeat') throw new Error(`Unexpected operation: ${operation}`);
    return schema.parse({ attachment });
  }
}
class Remote extends ArtifactsGitRemote {
  override async publishCheckpoint(): Promise<void> {}
  override async fetchCheckpoint(): Promise<void> {}
}
const hooks = await CommitHooks.install(join(root, 'commit-hooks'));
let commanded = false;
const toldToStop = Promise.withResolvers<void>();
const runtime = await createMachineExecutor({
  environmentRoot: join(root, 'runtime'), managedSpaceRoot: join(root, 'spaces'), machineId: 'machine', environmentRevision: async () => null, checkpointEvents: () => () => {},
  cloud: new Cloud({ baseUrl: 'https://calls-once.invalid', userId: 'account', machineId: 'machine', signingPrivateKey: new Uint8Array(32) }),
  gitRemote: new Remote({ credentials: async () => unexpected() }),
  gateway: testGateway, prepareAttachment: async () => {}, lifecycleRetired: async () => false, submoduleEnvironments: async () => [],
  operations: {
    ...machineOperationalTools({
      environments, commitHooks: hooks, shells: async () => ({}),
      environmentRevision: async () => { reached('preparing'); prepared++; return null; },
      scriptSecrets: async () => { if (end === 'account away') throw new Error('The account did not answer'); return {}; },
      scriptPrompts: { inbox: new ScriptInputInbox(), report: async () => {} },
      get services() { return unexpected(); }, get reportProcessExit() { return unexpected(); }, get authority() { return unexpected(); }, get mcp() { return unexpected(); },
      get gitRemote() { return unexpected(); }, get originEnvironment() { return unexpected(); }, get github() { return unexpected(); },
    }),
    mcp_invoke: async () => {
      effect('order placed'); reached('during');
      if (end === 'told to stop') await toldToStop.promise;
      return [{ type: 'text', text: 'Order placed' }];
    },
  },
  commitSnapshot: async (_local, candidate) => {
    if (commanded) reached('sync');
    writeFileSync(accepted, JSON.stringify(candidate));
    return candidate;
  },
});
await runtime.sync();
// The browser's own effect is the person's Chrome, reached through the relay.
const browser = new MachineBrowser({
  directory: join(root, 'browser'), enabled: true, verifyAuthorization: async authorization => RuntimeBrowserAuthorizationSchema.parse(authorization).body,
  relay: {
    status: async () => ({ connected: true }), authorize: async () => {}, prepare: async () => {}, revoke: async () => {}, open: async () => unexpected(),
    tabs: async () => { effect('tabs asked'); reached('during'); return [{ targetId: 'tab', title: 'Crumb & Co', url: 'https://example.com/' }]; },
  },
});
const browsing = new MachineExecutor({ machineId: 'machine', journal: runtime.journal, runCommand: runSupervisorCommand, environmentRevision: async () => null, operations: { browser: (dispatch, local, signal) => browser.execute(dispatch, local, signal) } });

const server = Bun.serve({
  hostname: '127.0.0.1', port: 0, idleTimeout: 0,
  fetch: async request => {
    commanded = true;
    return (request.headers.get('x-tool') === 'browser' ? browsing : runtime.executor).fetch(request);
  },
});
process.on('SIGTERM', () => {
  toldToStop.resolve();
  void runtime.executor.settle(20_000).then(() => runtime.close()).then(() => server.stop()).finally(() => process.exit(0));
});
console.log(`ready ${server.port}`);
