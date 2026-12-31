import { dirname, join } from 'node:path';
import {
  CloudDataCheckpointBlobStore,
  CloudSpaceCheckpointAuthority,
  BrowserRelaySupervisor,
  CanonicalSettingsCoordinator,
  MachineMcpCoordinator,
  SharedGitIdentityCoordinator,
  ArtifactsGitRemote,
  WorkspaceHubTerminalCoordinator,
  createGitSpaceRpcHandler,
  startGitSpaceRpcHttpServer,
  type WorkspaceCheckouts,
} from './index.js';
import { installDefaultGitSpaceSkills } from './default-skills.js';
import { WorkspaceServiceManager } from './workspace-services.js';
import { rehydrateServiceRoutes } from './cache-services.js';
import { commandSandbox } from './command-sandbox.js';
import { createServiceAccessClient } from './service-forward.js';
import { WorkspaceEnvironmentManager } from './workspace-environment.js';
import { createServerClock, credentialProtocolBase64, machineLiveNoticeSchema, machineLiveResource, projectRepositories, relayNoticeSchema, type MachineLiveNotice, type RelayNoticeTopic } from '@gitspace/protocol';
import { checkoutRootOf, workspaceRepositories } from '@gitspace/protocol/workspace-repositories';
import { MachineHoldsWork } from '@gitspace/protocol/machine-discard';
import { untilAnswered } from './account-wait.js';
import { coalesced } from './coalesced.js';
import { createNoticeRetries, receiveMachineNotices, type MachineNoticeTargets } from './machine-notices.js';
import { appendFileSync, existsSync } from 'node:fs';
import { DeviceRegistry } from './device-registry.js';
import { createSignedRpcHandler } from './signed-rpc.js';
import { DeploymentLauncher } from './deployment-launcher.js';
import { atomicJson } from './machine-update.js';
import { ReleaseFollower } from './release-follower.js';
import { createCloudGitLfsKeeper, createCloudGitLfsPublisher, createCloudGitLfsStore } from './cloud-lfs-store.js';
import { CommitHooks } from './commit-attribution.js';
import type { MachineGitLfsAccess } from './git-lfs.js';
import { machineToolEnvironment, prepareMachineNativeRuntime } from '../../deployment/src/native-runtime.js';
import { pinnedGitLfs, pinnedRipgrep } from '../../deployment/src/native-build.js';
import { CloudRuntimeClient } from './cloud-runtime-client.js';
import { z } from 'zod';
import { MACHINE_SIGN_IN_PATH } from '@gitspace/protocol-runtime/sign-in';
import { RuntimeDispatchSecretsInputSchema, RuntimeDispatchSecretsSchema, RuntimeHistoryMissingInputSchema, RuntimeHistoryMissingSchema, RuntimeMcpHostCallInputSchema, RuntimeMcpHostCallSchema, RuntimeMcpTestCallSchema, RuntimeMcpTestInputSchema, RuntimeScriptUnlockedSchema, RuntimeScriptUnlockInputSchema, RuntimeTerminalSecretsInputSchema, RuntimeTerminalSecretsSchema } from '@gitspace/protocol-runtime/machine-controls';
import { hostMcpCall, testMcpCall } from './local-mcp.js';
import { ScriptInputInbox, scriptPromptInput, serveScriptInput } from './approved-scripts.js';
import { createMachineExecutor, type MachineExecutorRuntime, type WorkspaceIdentity } from './runtime-executor.js';
import { machineOperationalTools } from './runtime-operations.js';
import { driveTransferOperation } from './drive-transfer.js';
import { machineImageStore } from './machine-images.js';
import { createGitHubCredentialHelper } from './github-credential-helper.js';
import { SignIns } from './sign-in.js';
import { RuntimeSnapshotCommitInputSchema, RuntimeSnapshotCommitResultSchema } from '@gitspace/protocol-runtime';
import { checkpointRepository, configureLinkHelpers, type CheckoutRepository, type LocalAttachment } from '@gitspace/runtime-machine';
import { daemonClientForProject, reconcileBrokers, SIGN_IN_SOCKET_ENV } from '@gitspace/supervisor';
import { ProjectCopies, readProjectOriginBranches, type ProjectCopyOptions } from './project-lifecycle.js';

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function signingKey(): Uint8Array {
  const key = Uint8Array.from(Buffer.from(requiredEnvironment('GITSPACE_MACHINE_SIGNING_PRIVATE_KEY'), 'base64'));
  if (key.byteLength !== 32) throw new Error('GITSPACE_MACHINE_SIGNING_PRIVATE_KEY must decode to 32 bytes');
  return key;
}

/** How long a stop waits for calls a next process can't pick up again, well inside the 120 s a replacement allows it. */
const CALLS_SETTLE_MS = 20_000;

export async function startMachineRuntime() {
  const processStartedAt = new Date().toISOString();
  const started = Date.now();
  // A host waits 120 s for "GitSpace RPC ready"; each step says how far startup got and when.
  const startup = (step: string) => console.info(JSON.stringify({ event: 'machine_startup', step, ms: Date.now() - started }));
  // A bundle runs from its generation's directory; the CommonJS bundle has import.meta.dir fixed at the build's source.
  const nativeRoot = process.env.GITSPACE_MACHINE_RUNTIME_PATH ?? (import.meta.main ? dirname(Bun.main) : import.meta.dir);
  const packaged = Boolean(process.env.GITSPACE_MACHINE_RUNTIME_PATH) || await Bun.file(join(nativeRoot, 'machine-native.json')).exists();
  process.env.GITSPACE_SUPERVISOR_WORKER_ENTRY = packaged ? join(nativeRoot, 'machine-worker.js') : join(import.meta.dir, 'terminal-worker.ts');
  const native = packaged
    ? await prepareMachineNativeRuntime(nativeRoot)
    : { gitLfs: (await pinnedGitLfs()).path, ripgrep: (await pinnedRipgrep()).path };
  if (packaged) process.env.GITSPACE_MACHINE_RUNTIME_PATH = nativeRoot;
  // Hosts already start this process with the tool directory; this also covers source runs and older hosts
  // for children spawned from process.env (OMP sessions, terminals, lifecycle scripts).
  Object.assign(process.env, machineToolEnvironment(process.env, native));
  startup('native-tools');
  // Process brokers outlive machine processes: keep those running something, end the rest before any is used.
  const brokers = await reconcileBrokers();
  if (brokers.length) {
    console.info(JSON.stringify({
      event: 'supervisor_reconciled',
      captured: brokers.filter(broker => broker.outcome === 'captured').map(broker => ({ project: broker.project ?? broker.directory, live: broker.live })),
      stopped: brokers.filter(broker => broker.outcome === 'stopped').map(broker => broker.project),
      shutDown: brokers.filter(broker => broker.outcome === 'shut-down').length,
      pruned: brokers.filter(broker => broker.outcome === 'pruned').length,
    }));
  }
  startup('process-brokers');
  const environmentRoot = requiredEnvironment('GITSPACE_ENVIRONMENT_ROOT');
  const machineId = requiredEnvironment('GITSPACE_MACHINE_ID');
  const controlOptions = {
    baseUrl: requiredEnvironment('GITSPACE_CONTROL_URL'),
    userId: requiredEnvironment('GITSPACE_USER_ID'),
    machineId,
    signingPrivateKey: signingKey(),
    // One account clock for every signer in this process, including the settings socket that cannot see its rejection.
    clock: createServerClock(),
  };
  const serviceAccess = createServiceAccessClient(controlOptions);
  const oidcBroker = await serviceAccess.oidcBroker();
  process.env.GITSPACE_OIDC_BROKER_URL = oidcBroker.url;
  process.env.GITSPACE_OIDC_REQUEST_TOKEN = oidcBroker.requestToken;
  const authority = new CloudSpaceCheckpointAuthority(controlOptions);
  const checkpointBlobs = new CloudDataCheckpointBlobStore(controlOptions);
  const cloudRuntime = new CloudRuntimeClient(controlOptions);
  const bootstrapProjectId = process.env.GITSPACE_BOOTSTRAP_PROJECT_ID;
  let executorRuntime: MachineExecutorRuntime | null = null;
  const readyCheckout = (spaceId: string): LocalAttachment | null =>
    executorRuntime?.journal.attachments().find(local => local.attachment.workspaceId === spaceId && local.attachment.state === 'ready') ?? null;
  const checkouts: WorkspaceCheckouts = {
    path: spaceId => readyCheckout(spaceId)?.rootPath ?? null,
    rootFiles: spaceId => {
      const local = readyCheckout(spaceId);
      return local ? checkpointRepository(local).root : null;
    },
    projectId: spaceId => readyCheckout(spaceId)?.attachment.projectId ?? null,
    list: () => [...new Set((executorRuntime?.journal.attachments() ?? []).filter(local => local.attachment.state === 'ready').map(local => local.attachment.workspaceId))],
    use: async spaceId => { if (executorRuntime) await executorRuntime.useWorkspace(spaceId); },
    environmentRevision: (projectId, workspaceId) => authority.environmentRevision(projectId, workspaceId),
    signedCallers: projectId => authority.signedCallers(projectId),
  };
  // Every checkout this machine holds, so a covered origin's credential helper answers only for a live grant.
  const machineCheckouts = () => executorRuntime?.journal.attachments() ?? [];
  const github = await createGitHubCredentialHelper(join(environmentRoot, 'github-credentials'), cloudRuntime, machineCheckouts);
  startup('github-credentials');
  const gitIdentity = new SharedGitIdentityCoordinator(
    authority,
    environmentRoot,
    // Checkouts commit as the account unless a command's turn names its people (`commit-attribution.ts`), and reach
    // their origin the way the account decides.
    () => machineCheckouts().filter(local => local.attachment.state !== 'detached'),
    github,
  );
  await untilAnswered('the Git identity', () => gitIdentity.refresh());
  const commitHooks = await CommitHooks.install(join(environmentRoot, 'commit-hooks'));
  startup('git-identity');
  const signIns = await SignIns.open({ folder: join(environmentRoot, 'browser'), keyFile: join(environmentRoot, 'sign-in.key'), cloud: cloudRuntime, checkouts: machineCheckouts, brokerOf: daemonClientForProject });
  configureLinkHelpers(join(environmentRoot, 'browser'));
  // Process brokers this machine starts inherit it.
  process.env[SIGN_IN_SOCKET_ENV] = signIns.socket;
  startup('sign-in');
  await installDefaultGitSpaceSkills(join(environmentRoot, 'agent'));
  startup('skills');
  const mcp = new MachineMcpCoordinator(authority, machineId);
  const machineReleaseSha = process.env.GITSPACE_MACHINE_RELEASE_SHA || null;
  const releases = new ReleaseFollower({
    authority,
    blobs: checkpointBlobs,
    machineId,
    environmentRoot,
    hostUrl: process.env.GITSPACE_HOST_URL ?? null,
    controlToken: process.env.GITSPACE_CONTROL_TOKEN ?? null,
    runningMachineSha: machineReleaseSha,
    generation: process.env.GITSPACE_GENERATION_HASH ?? null,
    // A packaged generation's own updater; a source run's module.
    assembler: packaged ? join(nativeRoot, 'machine-update.js') : join(import.meta.dir, 'machine-update.ts'),
    onError: (error) => console.error('[gitspace-deploy]', error),
    longOperations: {
      running: () => [
        ...projectCopies.copying().map(projectId => `copying project ${projectId}`),
        ...(executorRuntime?.working() ?? []).map(workspaceId => `working on the checkout of workspace ${workspaceId}`),
      ],
      idle: async () => { await Promise.all([projectCopies.idle(), executorRuntime?.idle()]); },
    },
  });
  const managedSpaceRoot = requiredEnvironment('GITSPACE_MANAGED_SPACE_ROOT');
  const settings = new CanonicalSettingsCoordinator(
    authority,
    (userSettings) => gitIdentity.apply(userSettings),
  );
  const existingMachine = (await untilAnswered('its own definition', () => authority.listMachineDefinitions())).find((machine) => machine.id === machineId);
  startup('machine-definition');
  const browserEnabled = existingMachine?.kind === 'physical' && existingMachine.provider === 'physical';
  const browserRelay = new BrowserRelaySupervisor({
    environmentRoot, machineId, enabled: browserEnabled, accountUrl: controlOptions.baseUrl,
  });
  // An installed extension folder gets this release's extension; the extension reloads into it once idle.
  if (browserEnabled && !process.env.GITSPACE_UPDATE_OWNER && (await browserRelay.status()).installed) {
    void browserRelay.setup().catch((error) => console.error('[gitspace-browser-relay]', error));
  }
  const repositoryCredentialsSchema = z.object({ remote: z.url(), plaintext: z.string().min(1), expiresAt: z.iso.datetime() });
  const gitRemote = new ArtifactsGitRemote({
    credentials: (binding, scope, signal) => cloudRuntime.call('runtime.repository.credentials', { ...binding, scope }, repositoryCredentialsSchema, signal),
  });
  // A repository's LFS origin is its project repository's origin.
  const lfsOrigin = async (checkout: LocalAttachment, target: CheckoutRepository) => {
    const project = await authority.getProject(checkout.attachment.projectId);
    if (!project) throw new Error('LFS project is unavailable');
    const canonicalOrigin = projectRepositories(project).find(entry => entry.id === target.repo.repoId)?.url ?? null;
    return { canonicalOrigin, originEnvironment: () => gitIdentity.originEnvironment(checkout, target) };
  };
  const lfs: MachineGitLfsAccess = {
    read: async (checkout, target) => {
      const origin = await lfsOrigin(checkout, target);
      const store = createCloudGitLfsStore({ projectId: checkout.attachment.projectId, blobs: checkpointBlobs, controlOptions });
      return { ...origin, store };
    },
    publish: async (checkout, publicationId, target) => {
      const origin = await lfsOrigin(checkout, target);
      const store = createCloudGitLfsPublisher({ projectId: checkout.attachment.projectId, publicationId, blobs: checkpointBlobs, controlOptions });
      return {
        ...origin, store,
        releasePublication: () => store.releasePublication(),
      };
    },
    keeper: ({ attachment: { projectId, workspaceId } }, { repo }) => createCloudGitLfsKeeper({ projectId, workspaceId, repoId: repo.repoId, blobs: checkpointBlobs, controlOptions }),
  };
  // Observed terminal changes go to the host, whose relay connection tells the tabs watching them. One delivery runs at
  // a time; changes during it cost one more, carrying each resource's latest cursor.
  const pendingLiveNotices = new Map<string, MachineLiveNotice>();
  const deliverLiveNotices = coalesced(async () => {
    const notices = [...pendingLiveNotices.values()];
    pendingLiveNotices.clear();
    const hostUrl = process.env.GITSPACE_HOST_URL;
    if (!hostUrl) return;
    for (let start = 0; start < notices.length; start += 256) {
      const response = await fetch(`${hostUrl}/__environment/live-notices`, {
        method: 'POST',
        headers: { authorization: `Bearer ${process.env.GITSPACE_CONTROL_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ notices: notices.slice(start, start + 256) }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`Live notice delivery answered ${response.status}`);
    }
  });
  const announceLive = (notice: MachineLiveNotice): void => {
    pendingLiveNotices.set(notice.resource, notice);
    void deliverLiveNotices().catch((error: unknown) => console.error('[gitspace-live]', error));
  };
  const terminals = new WorkspaceHubTerminalCoordinator(machineId, checkouts, undefined, announceLive, signIns, async (spaceId, deviceId) => {
    const local = readyCheckout(spaceId);
    if (!local) throw new Error('This machine holds no ready checkout of that workspace');
    const unlocked = await cloudRuntime.call('runtime.terminal.secrets', RuntimeTerminalSecretsInputSchema.parse({ ...local.attachment, deviceId }), RuntimeTerminalSecretsSchema);
    for (const value of Object.values(unlocked.values)) signIns.delivered.add(value);
    return unlocked;
  });
  const serviceManager = new WorkspaceServiceManager(
    checkouts,
    terminals,
    machineId,
    environmentRoot,
    process.env.GITSPACE_SERVICE_DOMAIN ?? null,
    process.env.GITSPACE_SERVICE_NAMESPACE ?? null,
    authority,
    serviceAccess.trust,
  );
  const environments = new WorkspaceEnvironmentManager(checkouts, authority, terminals, authority, {
    machineId,
    stateRoot: join(environmentRoot, 'lifecycle-runs'),
    services: serviceManager,
  });
  const rehydrateRoutes = (local: LocalAttachment) => rehydrateServiceRoutes(serviceManager, local)
    .catch((error: unknown) => console.error('[gitspace-services]', local.attachment.workspaceId, error));
  /** Re-leases routes after a restart: the attachments' running services, workspace URLs as their stored pointers say. */
  const rehydrateServices = async () => {
    await serviceManager.rehydrate();
    for (const local of machineCheckouts()) if (local.attachment.state === 'ready') await rehydrateRoutes(local);
  };
  let startupCommitted = !process.env.GITSPACE_UPDATE_OWNER;
  // This process was not started by an update, so the machine may have been off when a release came.
  if (startupCommitted) releases.updateFirst();
  // Pinned at enrollment, never fetched from the worker: every device grant is
  // verified against this key locally, so the control plane cannot mint callers.
  const devices = new DeviceRegistry({
    authority,
    rootSigningPublicKey: credentialProtocolBase64.decode(requiredEnvironment('GITSPACE_ROOT_PUBLIC_KEY')),
    onError: (error) => console.error('[gitspace-devices]', error),
  });
  // A read a notice asked for that fails is asked for again with backoff until it succeeds; a healthy machine reads only
  // when notified.
  const noticeRetries = createNoticeRetries((topic, workspace) => receiveMachineNotices([{ topics: [topic], ...workspace }], noticeTargets));
  const settled = async (topic: RelayNoticeTopic, read: Promise<void>, workspace: WorkspaceIdentity | null = null) => { await read; noticeRetries.settled(topic, workspace); };
  const noticeTargets: MachineNoticeTargets = {
    projectOf: workspaceId => executorRuntime?.journal.attachments().find(local => local.attachment.workspaceId === workspaceId)?.attachment.projectId ?? null,
    connected: () => {
      releases.updateFirst();
      // A notice sent while nothing was connected is lost.
      for (const spaceId of checkouts.list()) void terminals.handleMoved(spaceId).catch((error: unknown) => noticeTargets.failed('settings', error));
    },
    assignments: workspace => settled('assignments', (async () => { await executorRuntime?.sync(workspace ?? undefined); })(), workspace),
    snapshot: async (workspaceId) => { await executorRuntime?.refreshWorkspace(workspaceId); },
    release: () => settled('release', releases.nudge()),
    devices: () => devices.invalidate(),
    // A holder change names its workspace: only that workspace's checkouts apply their new holder's profile and route.
    settings: async workspaceIds => {
      if (workspaceIds === null) return settled('settings', settings.refresh());
      const held = machineCheckouts().filter(local => local.attachment.state !== 'detached' && workspaceIds.has(local.attachment.workspaceId));
      await Promise.all([...workspaceIds].map(spaceId => terminals.handleMoved(spaceId)));
      if (held.length > 0) await gitIdentity.apply(await settings.getUserSettings(), held);
    },
    environment: (workspaceId) => { void environments.environmentChanged(workspaceId).catch((error: unknown) => noticeTargets.failed('environment', error)); },
    failed: (topic, error, workspace = null) => {
      console.error('[gitspace-notice]', topic, workspace?.workspaceId ?? null, error);
      noticeRetries.failed(topic, workspace);
    },
  };
  // A launch this machine was building in an earlier process has no builder now: report this process's start so the
  // account settles it. Right after a release the account may still answer with the previous version, so a failed
  // report is retried with the notice backoff for about ten minutes; the start time keeps a retry from ending a launch
  // this process began meanwhile.
  const reportLauncherStart = (attempt: number): void => {
    void authority.launcherStarted({ runningSha: machineReleaseSha, startedAt: processStartedAt }).catch((error: unknown) => {
      console.error('[gitspace-deploy] launcher start was not reported', error);
      if (attempt < 12) setTimeout(() => reportLauncherStart(attempt + 1), Math.min(60_000, 1000 * 2 ** (attempt + 1)));
    });
  };
  reportLauncherStart(0);
  // Account-owned releases build from this executor's ready canonical cache.
  const launcher = new DeploymentLauncher({
    attachments: () => executorRuntime?.journal.attachments() ?? [],
    machineId,
    authority,
    blobs: checkpointBlobs,
    buildRoot: join(environmentRoot, 'builds'),
  });
  const projectCopy: ProjectCopyOptions = {
    project: id => authority.getProject(id), root: environmentRoot,
    // The base checkout (workspace id = project id) first: it holds the base branch's history.
    checkouts: (projectId, repoId) => machineCheckouts()
      .filter(local => local.attachment.projectId === projectId && local.attachment.state === 'ready')
      .toSorted((left, right) => Number(right.attachment.workspaceId === projectId) - Number(left.attachment.workspaceId === projectId))
      .flatMap(local => {
        const list = workspaceRepositories(local);
        return list.some(repo => repo.repoId === repoId) ? [checkoutRootOf(list, local.rootPath, repoId)] : [];
      }),
    // A copy only ever fetches, whichever machine makes it.
    gitEnvironment: repositoryUrl => gitIdentity.gitEnvironment(repositoryUrl, true), projectRepository: gitRemote,
    updateBase: async (projectId, copied) => (await authority.updateProjectBase(projectId, copied)).operationId,
  };
  const projectCopies = new ProjectCopies(projectCopy);
  const rpc = createGitSpaceRpcHandler({
    machineId,
    terminals,
    environments,
    deployment: { launch: (input) => launcher.launch(input) },
    projects: {
      seed: (projectId, then, reset) => projectCopies.start(projectId, then, reset),
      seedOperation: (projectId, operationId) => projectCopies.read(projectId, operationId),
      originBranches: (projectId, branches) => readProjectOriginBranches(projectCopy, projectId, branches),
    },
    onInternalError: ({ incidentId, phase, cause, procedurePath }) => {
      console.error('[gitspace-rpc]', { incidentId, phase, procedurePath, cause });
    },
  });
  let preparingReplacement = !startupCommitted;
  let activeRpcRequests = 0;
  let replacementControl: Promise<unknown> = Promise.resolve();
  /** Stops local work and pushes the machine's changes; the cloud store then holds everything a successor needs. Refused
   * while something is only on this disk. */
  const prepareReplacement = async () => {
    preparingReplacement = true;
    await executorRuntime?.executor.settle(CALLS_SETTLE_MS);
    while (activeRpcRequests > 0) await Bun.sleep(25);
    for (const spaceId of checkouts.list()) await terminals.stopOwned(spaceId);
    await projectCopies.stop();
    await serviceManager.dispose();
    await executorRuntime?.sync();
    const lost = await executorRuntime?.lostWithDisk();
    if (lost) throw lost;
    return { prepared: true, machineId };
  };
  const cancelReplacement = async () => {
    await rehydrateServices();
    await projectCopies.resume();
    preparingReplacement = false;
    return { prepared: false, machineId };
  };
  // The account's answers to approved script runs' prompts (`/runtime/script-input`), for the runs waiting here.
  const scriptInbox = new ScriptInputInbox();
  const rpcHandler = createSignedRpcHandler({
    handler: rpc.handler,
    lookupDevice: (deviceId) => devices.lookup(deviceId),
    procedureKind: rpc.procedureKind,
    workspaceProject: (workspaceId) => checkouts.projectId(workspaceId),
  });
  const http = startGitSpaceRpcHttpServer({
    handler: async (request) => {
      if (preparingReplacement) return Response.json({ error: 'Machine is prepared for provider replacement' }, { status: 503 });
      activeRpcRequests += 1;
      try { return await rpcHandler(request); }
      finally { activeRpcRequests -= 1; }
    },
    hostname: process.env.GITSPACE_RPC_HOST ?? '127.0.0.1',
    machineStatus: () => ({ machineRelease: machineReleaseSha, commandSandbox: commandSandbox() }),
    port: Number(process.env.GITSPACE_RPC_PORT ?? 0),
    additionalFetch: async (request) => {
      const service = preparingReplacement ? null : await serviceManager.proxy(request);
      if (new URL(request.url).pathname === '/runtime/execute') {
        if (preparingReplacement || !executorRuntime) return Response.json({ error: 'Executor unavailable' }, { status: 503 });
        return executorRuntime.executor.fetch(request);
      }
      if (new URL(request.url).pathname === '/runtime/mcp') {
        if (preparingReplacement) return Response.json({ error: 'Machine is prepared for provider replacement' }, { status: 503 });
        return hostMcpCall(request, { mcp, claim: input => cloudRuntime.call('runtime.mcp.call', RuntimeMcpHostCallInputSchema.parse(input), RuntimeMcpHostCallSchema) });
      }
      if (new URL(request.url).pathname === '/runtime/mcp/test') {
        if (preparingReplacement) return Response.json({ error: 'Machine is prepared for provider replacement' }, { status: 503 });
        return testMcpCall(request, { machineId: mcp.machineId, claim: input => cloudRuntime.call('runtime.mcp.test', RuntimeMcpTestInputSchema.parse(input), RuntimeMcpTestCallSchema) });
      }
      if (new URL(request.url).pathname === '/runtime/script-input') return serveScriptInput(request, scriptInbox);
      if (new URL(request.url).pathname === MACHINE_SIGN_IN_PATH) return signIns.serve(request);
      if (service) return service;
      const url = new URL(request.url);
      if (!url.pathname.startsWith('/__control/') || request.method !== 'POST') return null;
      const token = process.env.GITSPACE_CONTROL_TOKEN;
      if (!token || request.headers.get('authorization') !== `Bearer ${token}`) {
        return Response.json({ error: 'unauthorized' }, { status: 401 });
      }
      // A successor retires this generation; stopping holds no workspace state to hand over.
      if (url.pathname === '/__control/retire') return Response.json({ stopMode: 'replace' });
      if (url.pathname === '/__control/prepare-replacement' || url.pathname === '/__control/cancel-replacement') {
        const operation = replacementControl.then(() => url.pathname === '/__control/prepare-replacement' ? prepareReplacement() : cancelReplacement());
        replacementControl = operation.catch(() => undefined);
        try { return Response.json(await operation); }
        catch (error) {
          try { await cancelReplacement(); } catch { /* The provider retries cancellation. */ }
          return Response.json({ error: error instanceof MachineHoldsWork ? { _tag: error._tag, message: error.message, work: error.work } : error instanceof Error ? error.message : String(error) }, { status: 409 });
        }
      }
      if (preparingReplacement) return Response.json({ error: 'Provider replacement preparation is active' }, { status: 409 });
      if (url.pathname === '/__control/notice') {
        const { notices } = z.object({ notices: z.array(relayNoticeSchema).max(256) }).parse(await request.json());
        receiveMachineNotices(notices, noticeTargets);
        return Response.json({ received: true });
      }
      if (url.pathname === '/__control/live-unwatched') {
        const notice = machineLiveNoticeSchema.parse(await request.json());
        terminals.unwatched(notice.resource, notice.cursor);
        return Response.json({ received: true });
      }
      if (url.pathname !== '/__control/code-version') return null;
      const input = z.object({ hash: z.string().optional() }).parse(await request.json());
      const hash = input.hash ?? 'unknown';
      if (!bootstrapProjectId) return Response.json({ offset: null });
      const event = await authority.appendProjectEvent({ eventId: crypto.randomUUID(), projectId: bootstrapProjectId,
        scope: 'code',
        entity: 'frontend-generation',
        entityId: hash,
        revision: Date.now(),
        operation: 'code-version',
        payload: { hash, replacing: false } });
      return Response.json({ offset: event.offset });
    },
  });
  startup('rpc-server');
  executorRuntime = await createMachineExecutor({
    environmentRoot, managedSpaceRoot, machineId, cloud: cloudRuntime, gitRemote, lfs,
    machineName: async () => (await authority.listMachineDefinitions()).find(machine => machine.id === machineId)?.label ?? 'this machine',
    environmentRevision: (projectId, workspaceId) => authority.environmentRevision(projectId, workspaceId),
    browser: { enabled: true, services: {
      serviceHostname: hostname => hostname.endsWith(`--${process.env.GITSPACE_SERVICE_NAMESPACE}-srv.${process.env.GITSPACE_SERVICE_DOMAIN}`),
      workspaceServiceHostname: async (hostname, scope) => (await authority.listHostedRoutes(scope.projectId)).routes.some(route => route.workspaceId === scope.workspaceId && route.hostname === hostname),
      serviceForward: serviceAccess.forward,
    } },
    prepareAttachment: async (local, signal, progress) => {
      await gitIdentity.apply(await settings.getUserSettings(), [local]);
      await environments.prepareAttachment(local, signal, progress);
    },
    // The services an earlier attachment of the workspace left running here get their URLs back.
    attached: local => { if (!preparingReplacement) void rehydrateRoutes(local); },
    upToDate: () => releases.upToDate(),
    lifecycleRetired: local => environments.lifecycleRetired(local.attachment.projectId, local.attachment.workspaceId),
    ...(process.env.GITSPACE_ARTIFACTFS_BINARY ? { artifactFsBinary: process.env.GITSPACE_ARTIFACTFS_BINARY } : {}),
    operations: {
      ...machineOperationalTools({ environments, services: serviceManager, reportProcessExit: async input => { await cloudRuntime.call('runtime.process.exited', input, z.null()); }, authority, environmentRevision: (projectId, workspaceId) => authority.environmentRevision(projectId, workspaceId), mcp, gitRemote, originEnvironment: (checkout, target) => gitIdentity.originEnvironment(checkout, target), commitHooks, github,
        shells: (attachment, attemptId) => cloudRuntime.call('runtime.dispatch.secrets', RuntimeDispatchSecretsInputSchema.parse({ ...attachment, attemptId }), RuntimeDispatchSecretsSchema),
        scriptSecrets: (attachment, attemptId) => cloudRuntime.call('runtime.script.secrets', RuntimeDispatchSecretsInputSchema.parse({ ...attachment, attemptId }), RuntimeDispatchSecretsSchema),
        scriptUnlock: (attachment, attemptId, login) => cloudRuntime.call('runtime.script.unlock', RuntimeScriptUnlockInputSchema.parse({ ...RuntimeDispatchSecretsInputSchema.parse({ ...attachment, attemptId }), ...login }), RuntimeScriptUnlockedSchema),
        scriptPrompts: { inbox: scriptInbox, report: async (attachment, attemptId, event) => { await cloudRuntime.call('runtime.script.prompt', scriptPromptInput(attachment, attemptId, event), z.null()); } }, signIns }),
      drive_transfer: driveTransferOperation({ blobs: checkpointBlobs, accountId: controlOptions.userId }),
    },
    storeImage: machineImageStore({ blobs: checkpointBlobs, accountId: controlOptions.userId }),
    originEnvironment: (checkout, target) => gitIdentity.originEnvironment(checkout, target),
    missingHistory: async ({ attachment: { projectId, workspaceId } }, repoId, head) => (await cloudRuntime.call('runtime.history.missing', RuntimeHistoryMissingInputSchema.parse({ projectId, workspaceId, repoId, head }), RuntimeHistoryMissingSchema)).missing,
    commitSnapshot: async (local, checkpoint, previousWorktreeCommit, signal, repoId) => {
      const accepted = await cloudRuntime.call('runtime.snapshot.commit', RuntimeSnapshotCommitInputSchema.parse({
        projectId: local.attachment.projectId, workspaceId: local.attachment.workspaceId,
        attachmentId: local.attachment.attachmentId, generation: local.attachment.generation, checkpoint, previousWorktreeCommit, repoId, takesLargeFiles: true, namesUncommitted: true,
      }), RuntimeSnapshotCommitResultSchema, signal);
      return accepted.checkpoint;
    },
  });
  startup('executor');
  // Copies a stop cut short continue from the origin cache, once checkouts that can fill one are known.
  void projectCopies.resume().catch((error: unknown) => console.error('[gitspace-project-copy] copies were not resumed', error));
  // After the journal is restored: checkouts that survived a restart get the account's Git identity and origin access
  // (a new release may configure them differently, e.g. a repository that became reachable through the GitHub App).
  // It reads each checkout's origin access from the account, so it runs after startup instead of holding readiness:
  // a release's readiness limit (120 s) was spent on it on 2026-11-02.
  void settings.refresh().then(() => startup('settings'), (error: unknown) => noticeTargets.failed('settings', error));

  let stopping = false;
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    preparingReplacement = true;
    await executorRuntime?.executor.settle(CALLS_SETTLE_MS);
    if (bootstrapProjectId) {
      await authority.appendProjectEvent({ eventId: crypto.randomUUID(), projectId: bootstrapProjectId,
        scope: 'code',
        entity: 'machine-generation',
        entityId: process.env.GITSPACE_GENERATION_HASH ?? 'unknown',
        revision: Date.now(),
        operation: 'code-version',
        payload: { replacing: true } });
      await Bun.sleep(150);
    }
    releases.stop();
    await projectCopies.stop();
    await serviceManager.dispose();
    await executorRuntime?.close();
    await oidcBroker.close();
    await github.close();
    await signIns.close();
    await http.stop();
  };
  const shutdown = (): void => {
    void stop()
      .catch((error) => {
        try { appendFileSync(join(environmentRoot, 'stop.log'), `${new Date().toISOString()} [gitspace-stop] failed ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`); } catch { /* diagnostics only */ }
      })
      .finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.env.GITSPACE_MACHINE_LOCAL_URL = http.url;
  await atomicJson(join(environmentRoot, 'host-machine.json'), {
    pid: process.pid, hostPid: Number(process.env.GITSPACE_HOST_PID) || process.ppid,
    url: http.url, hash: process.env.GITSPACE_GENERATION_HASH,
  });
  console.log(`GitSpace RPC ready at ${http.url}/rpc generation=${process.env.GITSPACE_GENERATION_HASH ?? 'unknown'} machine=${machineReleaseSha ?? 'local'} runtime=cloud`);
  if (startupCommitted) {
    await rehydrateServices();
  } else {
    // Health is available to the updater, but no service or user RPC may run
    // until the whole host's durable transaction has finished.
    while (existsSync(join(environmentRoot, 'machine-update.json'))) {
      if (stopping) return { environmentRoot, settings, http, stop };
      await Bun.sleep(100);
    }
    if (stopping) return { environmentRoot, settings, http, stop };
    await rehydrateServices();
    if (browserEnabled && (await browserRelay.status()).installed) {
      void browserRelay.setup().catch((error) => console.error('[gitspace-browser-relay]', error));
    }
    startupCommitted = true;
    preparingReplacement = false;
  }
  // Observers of an earlier generation are gone: tabs showing this machine's terminals read them again.
  announceLive({ workspace: null, resource: machineLiveResource(machineId), cursor: Date.now() });
  await releases.start();
  return { environmentRoot, settings, http, stop };
}

// No top-level await: the bundle is CommonJS so that it can carry bytecode. A failed start ends the process, as an
// awaited one did.
if (import.meta.main) startMachineRuntime().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
