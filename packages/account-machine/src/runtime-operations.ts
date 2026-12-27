import { z } from 'zod';
import { daemonClientForProject, SupervisorRequestError, type DaemonBrokerClient, type DaemonRequest, type DaemonStartSpec } from '@gitspace/supervisor';
import type { DaemonSnapshot } from '@gitspace/supervisor/protocol';
import { checkoutPath, checkpointRepositories, checkpointRepository, extraRepoId, runBashCommand, runSupervisorCommand, workspaceCommandEnvironment, type CheckoutRepository, type CommandStart, type ExecutorContent, type ExecutorOperationHandler, type LocalAttachment, type RunExecutorCommand } from '@gitspace/runtime-machine';
import type { WorkspaceEnvironmentManager } from './workspace-environment.js';
import type { LocalHttpService, WorkspaceServiceManager } from './workspace-services.js';
import { cacheServiceOperation, runningHttpService } from './cache-services.js';
import { RuntimeServiceOperationSchema } from '@gitspace/protocol-runtime/services';
import { createHash } from 'node:crypto';
import type { CloudSpaceCheckpointAuthority } from './cloud-space-authority.js';
import type { MachineMcpCoordinator } from './local-mcp.js';
import { RuntimeProcessExitedInputSchema, RuntimeBashCommandArgumentsSchema, RuntimeProcArgumentsSchema, RuntimeLifecycleDispatchArgumentsSchema, RuntimeImportRefArgumentsSchema, RuntimePublishCommitArgumentsSchema, RuntimeMcpDiscoverArgumentsSchema, discoveredMcpTools, type RuntimeToolDispatch } from '@gitspace/protocol-runtime';
import { repositoryBindingOf, type ArtifactsGitRemote } from './artifacts-git-remote.js';
import { workspaceProcessRestart, workspaceProcessVisible } from './workspace-process.js';
import { commitAttributionEnvironment, personGitHubEnvironment, type CommitHooks } from './commit-attribution.js';
import { redactKnown } from '@gitspace/protocol/redact';
import type { CheckoutLease, GitHubAttemptAccess } from './github-credential-helper.js';
import { runApprovedScript, type ScriptPrompts, type ScriptSecrets, type ScriptUnlocks } from './approved-scripts.js';
import type { SignIns } from './sign-in.js';
import { hardenedGitEnvironment } from './git-hardening.js';


async function runGit(cwd: string, args: string[], environment: Record<string, string>, signal: AbortSignal): Promise<string> {
  const child = Bun.spawn(['git', ...args], { cwd, env: hardenedGitEnvironment({ ...Bun.env, ...environment, GIT_TERMINAL_PROMPT: '0' }), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', signal });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`git ${args[0]} failed: ${stderr.trim() || `exited with ${code}`}`);
  return stdout.trim();
}

/** The checkout's repository `repoId` names; absent, its first. */
function checkoutRepository(local: LocalAttachment, repoId: string | undefined): CheckoutRepository {
  const targets = checkpointRepositories(local);
  const target = repoId === undefined ? targets[0] : targets.find(entry => entry.repo.repoId === repoId);
  if (!target) throw new Error(repoId === undefined ? `Workspace ${local.attachment.workspaceId} has no repositories` : `Repository ${repoId} is not in the workspace`);
  return target;
}

/** Stands for the output of a command whose secrets this machine no longer knows, and so can't redact. */
const OUTPUT_LEFT_OUT = '[Output left out: GitSpace restarted on this machine since the command started, and the secrets unlocked for it have ended since]\n';

/** A command's cleared shells (`shells` on its dispatch, TEAMS-DESIGN §12): their secrets' values by name, which the
 * account answers by the dispatch's attempt (`runtime.dispatch.secrets`). */
export type ShellSecrets = (attachment: CheckoutLease, attemptId: string) => Promise<Record<string, string>>;

/** How commands ask their person to sign in (`SignIns`). */
export type CommandSignIns = Pick<SignIns, 'delivered' | 'pass' | 'ended' | 'promptLink' | 'linkPrompts'>;

/** `commitHooks`: the wrapper hooks a command's commits run through, verified before each command that names them.
 * `github`: how a command sent as its person (`github` on its dispatch) reaches GitHub as them. `shells`: the values of
 * a command's cleared shells. `scriptSecrets`: an approved script run's secrets (`runApprovedScript`). `scriptUnlock`:
 * how a login it unlocks reaches the account. `scriptPrompts`: how its prompts reach a person. `signIns`: how a command
 * asks its person to sign in; without it, none does. */
export function machineOperationalTools(options: { environments: Pick<WorkspaceEnvironmentManager, 'acceptRun'>; services: WorkspaceServiceManager; reportProcessExit: ProcessExitReporter; authority: CloudSpaceCheckpointAuthority; environmentRevision: CloudSpaceCheckpointAuthority['environmentRevision']; mcp: MachineMcpCoordinator; gitRemote: Pick<ArtifactsGitRemote, 'publishRef'>; originEnvironment: (checkout: LocalAttachment, target: CheckoutRepository) => Promise<Record<string, string>>; commitHooks: CommitHooks; github: GitHubAttemptAccess; shells: ShellSecrets; scriptSecrets: ScriptSecrets; scriptUnlock: ScriptUnlocks; scriptPrompts: ScriptPrompts; signIns?: CommandSignIns }): Record<string, ExecutorOperationHandler> {
  // Every secret value delivered to a bash command or an approved script here (`GH_TOKEN`, a cleared shell's secrets, a
  // script run's, a sign-in's code), kept in memory: a command's result and any command's background logs are redacted
  // for all of them (`redactKnown`).
  const delivered = options.signIns?.delivered ?? new Set<string>();
  /** The cleared shells whose commands' output is redacted: each value one of them was sent with is in `delivered`. */
  const known = new Set<string>();
  const unknown = (dispatch: RuntimeToolDispatch) => dispatch.shells?.some(id => !known.has(id)) === true;
  /** The values of `dispatch`'s cleared shells, asked by the command `attemptId`. One picked up after GitSpace restarted
   * here (`again`) runs with values this process may no longer be told: they ended, or their person let go. */
  const unlocked = async (dispatch: RuntimeToolDispatch, local: LocalAttachment, attemptId: string, again: boolean): Promise<Record<string, string>> => {
    const { shells } = dispatch;
    if (!shells || again && !unknown(dispatch)) return {};
    const values = await options.shells(local.attachment, attemptId).catch((error: unknown) => { if (again) return {}; throw error; });
    for (const value of Object.values(values)) delivered.add(value);
    if (!again || Object.keys(values).length === shells.length) for (const id of shells) known.add(id);
    return values;
  };
  /** Runs a command that may ask its person to sign in. How that went follows its output, for its agent. */
  const asking = async (dispatch: RuntimeToolDispatch, local: LocalAttachment, call: CommandStart | undefined, run: (runCommand: RunExecutorCommand) => Promise<ExecutorContent>): Promise<ExecutorContent> => {
    const pass = options.signIns?.pass(local.attachment.workspaceId, { kind: 'command', attemptId: dispatch.attemptId });
    let content: ExecutorContent;
    try { content = await run(command => runSupervisorCommand({ ...command, call, env: { ...command.env, ...pass } })); }
    catch (error) { await options.signIns?.ended(local, dispatch.attemptId); throw error; }
    const lines = await options.signIns?.ended(local, dispatch.attemptId) ?? [];
    return lines.length === 0 ? content : [...content, { type: 'text', text: lines.map(line => `\n[${line}]`).join('') }];
  };
  return {
    // Fetches into a private ref and publishes from there: the base checkout's HEAD, index and branches never change.
    // The first repository's project repository is `project-<projectId>`; another's is the base workspace's copy of it.
    import_ref: async (dispatch, local, signal) => {
      if (String(dispatch.workspaceId) !== String(dispatch.projectId)) throw new Error('Refs are imported through the project base checkout');
      const { ref, repo } = RuntimeImportRefArgumentsSchema.parse(dispatch.args);
      const owned = `refs/gitspace/import/${createHash('sha256').update(dispatch.attemptId).digest('hex').slice(0, 32)}`;
      const target = checkoutRepository(local, repo);
      const { root } = target;
      const binding = extraRepoId(local, target) === undefined ? { projectId: dispatch.projectId, repository: `project-${dispatch.projectId}` } : repositoryBindingOf(local, target.repo);
      await runGit(root, ['fetch', '--no-tags', '--refmap=', '--no-write-fetch-head', 'origin', `+${ref}:${owned}`], { ...await options.originEnvironment(local, target), GIT_LFS_SKIP_SMUDGE: '1' }, signal);
      try {
        const commit = await runGit(root, ['rev-parse', '--verify', `${owned}^{commit}`], {}, signal);
        await options.gitRemote.publishRef({ binding, repositoryPath: root, ref, commit });
        return [{ type: 'text', text: JSON.stringify({ ref, commit }) }];
      } finally {
        await runGit(root, ['update-ref', '-d', owned], {}, AbortSignal.timeout(10_000)).catch(() => undefined);
      }
    },
    // A commit the checkout lacks is fetched into a private ref, removed once published: the checkout's HEAD, index and
    // branches never change. A shallow checkout fetches it one commit deep; a full-history one fetches what it lacks and
    // stays unshallow. The cloud ref keeps the commit reachable in the workspace repository.
    publish_commit: async (dispatch, local, signal) => {
      const { commit, repo: repoId } = RuntimePublishCommitArgumentsSchema.parse(dispatch.args);
      const ref = `refs/gitspace/commits/${commit}`;
      const target = checkoutRepository(local, repoId);
      const { repo, root } = target;
      const present = await runGit(root, ['cat-file', '-e', `${commit}^{commit}`], {}, signal).then(() => true, () => false);
      const owned = `refs/gitspace/import/${createHash('sha256').update(dispatch.attemptId).digest('hex').slice(0, 32)}`;
      try {
        if (!present) {
          const shallow = await runGit(root, ['rev-parse', '--is-shallow-repository'], {}, signal) === 'true';
          await runGit(root, ['fetch', '--no-tags', '--refmap=', '--no-write-fetch-head', ...shallow ? ['--depth=1'] : [], 'origin', `+${commit}:${owned}`], { ...await options.originEnvironment(local, target), GIT_LFS_SKIP_SMUDGE: '1' }, signal)
            .catch((error: unknown) => { throw new Error(`Commit ${commit} is not in this checkout and its origin did not serve it: ${error instanceof Error ? error.message : String(error)}`); });
        }
        await options.gitRemote.publishRef({ binding: repositoryBindingOf(local, repo), repositoryPath: root, ref, commit });
        return [{ type: 'text', text: JSON.stringify({ ref, commit }) }];
      } finally {
        if (!present) await runGit(root, ['update-ref', '-d', owned], {}, AbortSignal.timeout(10_000)).catch(() => undefined);
      }
    },
    mcp_discover: async (dispatch, local, signal) => {
      const workspace = (await options.authority.listProjectWorkspaces(dispatch.projectId)).find(workspace => workspace.id === dispatch.workspaceId);
      if (!workspace) throw new Error('MCP workspace is no longer registered');
      const result = await options.mcp.execute({ projectId: dispatch.projectId, workspaceId: workspace.kind === 'base' ? null : workspace.id, workspacePath: local.rootPath, operation: 'discover', args: dispatch.args, signal });
      const requested = RuntimeMcpDiscoverArgumentsSchema.parse(dispatch.args);
      const tools = z.array(z.object({ name: z.string() }).passthrough()).parse(result);
      return [{ type: 'text', text: JSON.stringify(discoveredMcpTools(tools, 'name' in requested ? requested.name : undefined)) }];
    },
    mcp_invoke: async (dispatch, local, signal) => {
      const workspace = (await options.authority.listProjectWorkspaces(dispatch.projectId)).find(workspace => workspace.id === dispatch.workspaceId);
      if (!workspace) throw new Error('MCP workspace is no longer registered');
      const result = await options.mcp.execute({ projectId: dispatch.projectId, workspaceId: workspace.kind === 'base' ? null : workspace.id, workspacePath: local.rootPath, operation: 'invoke', args: dispatch.args, signal });
      return [{ type: 'text', text: JSON.stringify(result) }];
    },
    lifecycle: async (dispatch, local) => {
      const { on: _on, ...args } = RuntimeLifecycleDispatchArgumentsSchema.parse(dispatch.args);
      // Its scripts use secrets as the person who asked for the run (`principal`); none: the account's own run.
      const accepted = await options.environments.acceptRun(dispatch.workspaceId, args, local, dispatch.principal?.principalId ?? null);
      return [{ type: 'text', text: JSON.stringify(accepted) }];
    },
    service: async (dispatch, local) => {
      const args = RuntimeServiceOperationSchema.parse(dispatch.args);
      const result = await cacheServiceOperation(options.services, local, args);
      return [{ type: 'text', text: JSON.stringify(result) }];
    },
    bash: async (dispatch, local, signal, call) => {
      const args = z.union([
        RuntimeBashCommandArgumentsSchema,
        z.object({ op: z.enum(['logs', 'cancel']), attemptId: z.string().min(1), lines: z.number().int().positive().max(10_000).optional(), head: z.boolean().optional(), cursor: z.number().int().nonnegative().optional() }).strict(),
      ]).parse(dispatch.args);
      if ('command' in args) return asking(dispatch, local, call, runCommand => runBashCommand(dispatch, local, signal, {
        runCommand, environmentRevision: options.environmentRevision,
        environment: async checkout => {
          // Sent with `github`, git asks only the attempt's helper, even when the account answered no token now.
          const github = dispatch.github ? await options.github.attempt(local.attachment, dispatch.attemptId) : null;
          if (github?.token) delivered.add(github.token);
          // A cleared shell's secrets join this command's environment only (the supervisor writes their names to disk,
          // never their values), so the next command starts without them.
          const shell = await unlocked(dispatch, local, dispatch.attemptId, call?.resume === true);
          return commitAttributionEnvironment(dispatch, { ...github ? personGitHubEnvironment(checkout, github) : checkout, ...shell }, options.commitHooks);
        },
        redact: output => unknown(dispatch) ? OUTPUT_LEFT_OUT : redactKnown(output, delivered),
      }));
      const client = await daemonClientForProject(local.rootPath);
      const name = `exec-${createHash('sha256').update(`${args.attemptId}:0`).digest('hex').slice(0, 40)}`;
      const described = await client.request({ op: 'describe', name }, signal);
      if (described.op !== 'describe' || described.daemon.owner !== args.attemptId) throw new Error('No background command with that id in this workspace');
      if (args.op === 'logs') await unlocked(dispatch, local, args.attemptId, true);
      const result = args.op === 'cancel' ? await client.request({ op: 'stop', name, timeoutMs: 5000 }, signal)
        : await client.request({ op: 'logs', name, lines: args.lines, head: args.head, cursor: args.cursor }, signal);
      const hidden = result.op === 'logs' && unknown(dispatch) ? { ...result, text: OUTPUT_LEFT_OUT } : result;
      return [{ type: 'text', text: JSON.stringify(hidden, (_key, child: unknown) => typeof child === 'string' ? redactKnown(child, delivered) : child) }];
    },
    script: (dispatch, local, signal, call) => asking(dispatch, local, call, runCommand => runApprovedScript(dispatch, local, signal, { runCommand, environmentRevision: options.environmentRevision, secrets: options.scriptSecrets, unlock: options.scriptUnlock, prompts: options.scriptPrompts, signIns: options.signIns, delivered, pickedUp: call?.resume })),
    proc: machineProcessOperation(options),
  };
}

/** Sends the account a workspace process's exit, so the workspace's watch ends without polling this machine. */
export type ProcessExitReporter = (input: z.infer<typeof RuntimeProcessExitedInputSchema>) => Promise<void>;
/** A supervisor exit wait never needs to end early: it is a local socket request. Re-issued after this long. */
const EXIT_WAIT_MS = 6 * 3_600_000;
/** Holds the supervisor's exit wait for one workspace process and reports each exit, following automatic restarts, until
 * it stops for good or its name is reused. A machine that restarts loses the wait; the workspace checks its watched
 * processes when the machine reconnects, and that check holds the wait again. */
function reportExits(client: DaemonBrokerClient, started: DaemonSnapshot, identity: { projectId: string; workspaceId: string }, report: ProcessExitReporter, watching: Set<string>): void {
  const key = `${identity.workspaceId}:${started.id}`;
  if (watching.has(key)) return;
  watching.add(key);
  void (async () => {
    let reported = -1;
    for (;;) {
      const waited = await client.request({ op: 'wait', name: started.name, for: 'exit', timeoutMs: EXIT_WAIT_MS });
      if (waited.op !== 'wait' || waited.daemon.id !== started.id) return;
      const daemon = waited.daemon;
      if (waited.timedOut || (daemon.state !== 'exited' && daemon.state !== 'failed')) continue;
      if (daemon.restartCount > reported) {
        const input = RuntimeProcessExitedInputSchema.parse({ ...identity, daemon });
        for (let attempt = 0; ; attempt++) {
          try { await report(input); break; }
          catch (error) { if (attempt >= 4) throw error; await Bun.sleep(1_000 * 2 ** attempt); }
        }
        reported = daemon.restartCount;
      }
      if (daemon.nextRestartCount === undefined) return;
      // Its automatic restart has not begun: until it does, the wait answers with this exit again.
      await Bun.sleep(1_000);
    }
  })().catch((error: unknown) => console.error(JSON.stringify({ event: 'process_exit_report_failed', workspaceId: identity.workspaceId, name: started.name, message: error instanceof Error ? error.message : String(error) })))
    .finally(() => watching.delete(key));
}

/** `environmentRevision`: the project's command environment, which a started process's environment is built on
 * (`workspaceCommandEnvironment`), and a restarted one's when its start gave no `env` of its own. `signIns` as for
 * `machineOperationalTools`. */
export function machineProcessOperation(options: { services: WorkspaceServiceManager; reportProcessExit: ProcessExitReporter; environmentRevision: CloudSpaceCheckpointAuthority['environmentRevision']; signIns?: CommandSignIns }): ExecutorOperationHandler {
  const watching = new Set<string>();
  return async (dispatch, local, signal) => {
      const args = RuntimeProcArgumentsSchema.parse(dispatch.args);
      const client = await daemonClientForProject(local.rootPath);
      const owner = `workspace:${dispatch.projectId}:${dispatch.workspaceId}`;
      const mutate = async (request: DaemonRequest) => {
        try { return await client.request(request, signal); }
        catch (error) {
          // Refused before anything stopped: the refusal is the outcome.
          if (error instanceof SupervisorRequestError && error.code === 'ENVIRONMENT_UNAVAILABLE') throw error;
          throw new Error('Supervisor mutation outcome requires reconciliation', { cause: error });
        }
      };
      // The workspace's command environment, as an agent's `bash` gets it.
      const commandEnvironment = async () => ({ ...await workspaceCommandEnvironment({ roots: { workspace: local.rootPath, firstRepository: checkpointRepository(local).root }, revision: await options.environmentRevision(local.attachment.projectId), projectId: local.attachment.projectId, workspaceId: local.attachment.workspaceId }), ...options.signIns?.pass(local.attachment.workspaceId, { kind: 'command', attemptId: dispatch.attemptId }) });
      /** An ad hoc process with a ready port gets its machine URL, and a workspace URL only where a pin points one at it. */
      const registerProcess = async (name: string, port: number) => {
        const service: LocalHttpService = { projectId: dispatch.projectId, workspaceId: dispatch.workspaceId, generation: dispatch.generation, source: 'process', name, ports: [{ name: 'http', port }] };
        await options.services.registerService(service);
        const [urls] = await options.services.urls(service.projectId, service.workspaceId, [{ source: 'process', name, ports: ['http'] }]);
        return { url: urls?.url ?? null, machineUrl: urls?.machineUrl ?? null };
      };
      if (args.op === 'pin') {
        const service = await runningHttpService(options.services, local, args.source, args.name);
        const url = await options.services.pin(service, args.as ?? args.name, args.port);
        return [{ type: 'text', text: JSON.stringify({ op: 'pin', name: args.name, source: args.source, url }) }];
      }
      if (args.op === 'start') {
        const processes = await client.request({ op: 'list' }, signal);
        if (processes.op !== 'list') throw new Error('Invalid supervisor list response');
        if (processes.daemons.some(process => process.name === args.spec.name)) {
          const existing = await client.request({ op: 'describe', name: args.spec.name }, signal);
          if (existing.op !== 'describe' || !await workspaceProcessVisible(local.rootPath, existing)) throw new Error('Process name belongs to a private or out-of-workspace process');
        }
        // The process starts with the workspace's command environment and nothing else of the machine's;
        // `visibility: 'public'` keeps it a workspace process (`workspaceProcessVisible`). Without `env` of its own, a
        // restart builds its environment again (`rebuildableEnv`), since the supervisor keeps no value across its restart.
        const spec: DaemonStartSpec = { ...args.spec, cwd: args.spec.cwd ? await checkoutPath(local.rootPath, args.spec.cwd) : local.rootPath, env: { ...await commandEnvironment(), ...args.spec.env }, inheritEnv: false, rebuildableEnv: Object.keys(args.spec.env).length === 0, visibility: 'public' };
        const result = await mutate({ op: 'start', spec, owner });
        if (result.op !== 'start') throw new Error('Invalid supervisor start response');
        reportExits(client, result.daemon, { projectId: dispatch.projectId, workspaceId: dispatch.workspaceId }, options.reportProcessExit, watching);
        if (spec.ready) {
          const readiness = await client.request({ op: 'wait', name: spec.name, for: 'ready', timeoutMs: spec.ready.timeoutMs ?? 30_000 }, signal);
          if (readiness.op !== 'wait' || readiness.daemon.id !== result.daemon.id || readiness.timedOut || readiness.daemon.readiness?.timedOut || readiness.daemon.state !== 'ready') throw new Error('Process did not become ready with the admitted identity');
          const urls = spec.ready.port ? await registerProcess(spec.name, spec.ready.port) : { url: null, machineUrl: null };
          return [{ type: 'text', text: JSON.stringify({ op: 'start', daemon: readiness.daemon, ...urls }) }];
        }
        return [{ type: 'text', text: JSON.stringify(result) }];
      }
      if (args.op === 'list') {
        const result = await client.request(args, signal);
        if (result.op !== 'list') throw new Error('Invalid supervisor list response');
        const visible = [];
        for (const process of result.daemons) {
          const described = await client.request({ op: 'describe', name: process.name }, signal);
          if (described.op === 'describe' && await workspaceProcessVisible(local.rootPath, described)) visible.push(process);
        }
        return [{ type: 'text', text: JSON.stringify(visible) }];
      }
      const existing = await client.request({ op: 'describe', name: args.name, ...(args.op === 'status' || args.op === 'describe' || args.op === 'stop' ? { instanceId: args.instanceId, restartCount: args.restartCount } : {}) }, signal);
      if (existing.op !== 'describe' || !await workspaceProcessVisible(local.rootPath, existing)) throw new Error('Private or out-of-workspace processes are not accessible');
      const result = args.op === 'restart' ? await mutate(await workspaceProcessRestart(existing, commandEnvironment, args.timeoutMs))
        : args.op === 'send' || args.op === 'stop' ? await mutate(args) : args.op === 'status' || args.op === 'describe' ? existing : await client.request(args, signal);
      if (args.op === 'stop') await options.services.releaseService(dispatch.workspaceId, 'process', args.name);
      if (args.op === 'restart' && result.op === 'restart') reportExits(client, result.daemon, { projectId: dispatch.projectId, workspaceId: dispatch.workspaceId }, options.reportProcessExit, watching);
      if (args.op === 'status' && result.op === 'describe' && result.daemon.state !== 'exited' && result.daemon.state !== 'failed') reportExits(client, result.daemon, { projectId: dispatch.projectId, workspaceId: dispatch.workspaceId }, options.reportProcessExit, watching);
      if (args.op === 'restart' && result.op === 'restart' && existing.spec.ready) {
        const readiness = await client.request({ op: 'wait', name: args.name, for: 'ready', timeoutMs: existing.spec.ready.timeoutMs ?? 30_000 }, signal);
        if (readiness.op !== 'wait' || readiness.daemon.id !== result.daemon.id || readiness.timedOut || readiness.daemon.readiness?.timedOut || readiness.daemon.state !== 'ready') throw new Error('Process did not become ready with the admitted identity');
        const urls = existing.spec.ready.port ? await registerProcess(args.name, existing.spec.ready.port) : { url: null, machineUrl: null };
        return [{ type: 'text', text: JSON.stringify({ op: 'restart', daemon: readiness.daemon, ...urls }) }];
      }
      return [{ type: 'text', text: JSON.stringify(result) }];
  };
}
