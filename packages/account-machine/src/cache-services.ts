import { daemonClientForProject, type DaemonResponse } from '@gitspace/supervisor';
import { checkoutPath, checkpointRepository, type LocalAttachment } from '@gitspace/runtime-machine';
import { RuntimeServiceOperationSchema, type RuntimeService } from '@gitspace/protocol-runtime/services';
import type { z } from 'zod';
import { parseServiceDefinitions, readServicesJson, serviceStartBatches, type AllocatedServicePorts, type LocalHttpService, type WorkspaceServiceDefinition, type WorkspaceServiceManager } from './workspace-services.js';
import { workspaceProcessRestart, workspaceProcessVisible } from './workspace-process.js';

/** A declared service or visible ad hoc process of the attachment, with its `http` ports (port numbers once known).
 * `processNames` are its processes, a running one first, then the newest; `terminalName` is the first of them, or the
 * name its first start uses. */
interface LocalServiceEntry {
  name: string;
  source: RuntimeService['source'];
  terminalName: string;
  processNames: string[];
  state: RuntimeService['state'];
  portNames: string[];
  ports: LocalHttpService['ports'];
}

const ENDED: Record<RuntimeService['state'], boolean> = { stopped: true, exited: true, failed: true, starting: false, running: false, ready: false, restarting: false, stopping: false };
/** A declared service's process is named for the attachment that first started it, then for the service. */
export const ATTACHMENT_SERVICE = /^gitspace-svc-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-(.+)$/u;

async function inventory(manager: WorkspaceServiceManager, local: LocalAttachment) {
  const { attachment } = local;
  if (attachment.state !== 'ready') throw new Error('Services require a ready attachment');
  const definitions = parseServiceDefinitions(await readServicesJson(checkpointRepository(local).root));
  const client = await daemonClientForProject(local.rootPath);
  const owner = `workspace:${attachment.projectId}:${attachment.workspaceId}`;
  const listed = await client.request({ op: 'list' });
  if (listed.op !== 'list') throw new Error('Invalid supervisor response');
  const processes: Extract<DaemonResponse, { op: 'describe' }>[] = [];
  for (const daemon of listed.daemons) {
    if (daemon.owner !== owner) continue;
    const described = await client.request({ op: 'describe', name: daemon.name });
    if (described.op !== 'describe') throw new Error('Invalid supervisor response');
    if (!await workspaceProcessVisible(local.rootPath, described)) continue;
    processes.push(described);
  }
  // A declared service outlives its attachment: what an earlier attachment of this workspace left in the checkout is
  // the service's process too, under the name that attachment gave it.
  const declared = await Promise.all(definitions.map(async (definition): Promise<LocalServiceEntry> => {
    const name = `gitspace-svc-${attachment.attachmentId}-${definition.name}`;
    const own = processes
      .filter(item => item.daemon.name === name || ATTACHMENT_SERVICE.exec(item.daemon.name)?.[1] === definition.name)
      .toSorted((left, right) => Number(ENDED[left.daemon.state]) - Number(ENDED[right.daemon.state]) || right.daemon.createdAt.localeCompare(left.daemon.createdAt));
    if (listed.daemons.some(item => item.name === name) && !own.some(item => item.daemon.name === name)) throw new Error('Service process is private or outside this attachment');
    const ports = (await manager.definitionPorts(attachment.workspaceId, definition)).filter(port => port.protocol === 'http').map(port => ({ name: port.name, port: port.port }));
    return { name: definition.name, source: 'declared', terminalName: own[0]?.daemon.name ?? name, processNames: own.map(item => item.daemon.name), state: own[0]?.daemon.state ?? 'stopped', portNames: definition.ports.filter(port => port.protocol === 'http').map(port => port.name), ports };
  }));
  const agent = processes.filter(process => !declared.some(service => service.processNames.includes(process.daemon.name))).map((process): LocalServiceEntry => {
    const port = process.spec.ready?.port;
    return { name: process.daemon.name, source: 'process', terminalName: process.daemon.name, processNames: [process.daemon.name], state: process.daemon.state, portNames: port ? ['http'] : [], ports: port ? [{ name: 'http', port }] : [] };
  });
  return { definitions, client, owner, processes, services: [...declared, ...agent] };
}

async function views(manager: WorkspaceServiceManager, local: LocalAttachment, services: readonly LocalServiceEntry[]): Promise<RuntimeService[]> {
  const urls = await manager.urls(local.attachment.projectId, local.attachment.workspaceId, services.map(service => ({ source: service.source, name: service.name, ports: service.portNames })));
  return services.map((service, index) => {
    const url = urls[index];
    if (!url) throw new Error(`Service ${service.name} has no URLs`);
    return { name: service.name, source: service.source, terminalName: service.terminalName, state: service.state, url: url.url, machineUrl: url.machineUrl, ports: url.ports };
  });
}

function localHttpService(local: LocalAttachment, service: Pick<LocalServiceEntry, 'source' | 'name' | 'ports'>): LocalHttpService {
  return { projectId: local.attachment.projectId, workspaceId: local.attachment.workspaceId, generation: local.attachment.generation, source: service.source, name: service.name, ports: service.ports };
}

/** A running service of this attachment with an `http` port, for a pin. */
export async function runningHttpService(manager: WorkspaceServiceManager, local: LocalAttachment, source: RuntimeService['source'], name: string): Promise<LocalHttpService> {
  const service = (await inventory(manager, local)).services.find(item => item.source === source && item.name === name);
  if (!service) throw new Error(`No ${source === 'declared' ? 'declared service' : 'process'} named ${name} in this workspace`);
  if (service.state !== 'running' && service.state !== 'ready') throw new Error(`${name} is not running on this machine`);
  if (service.ports.length === 0) throw new Error(`${name} has no http port`);
  return localHttpService(local, service);
}

/** After a machine restart: the attachment's running services lease their URLs again, workspace URLs as their pointers say. */
export async function rehydrateServiceRoutes(manager: WorkspaceServiceManager, local: LocalAttachment): Promise<void> {
  for (const service of (await inventory(manager, local)).services) {
    if ((service.state === 'running' || service.state === 'ready') && service.ports.length > 0) await manager.registerService(localHttpService(local, service));
  }
}

/** Ready attachment worktrees own runtime services. */
export async function cacheServiceOperation(manager: WorkspaceServiceManager, local: LocalAttachment, raw: z.input<typeof RuntimeServiceOperationSchema>) {
  const operation = RuntimeServiceOperationSchema.parse(raw);
  const { attachment } = local;
  const { definitions, client, owner, processes, services } = await inventory(manager, local);
  if (operation.op === 'list') return views(manager, local, services);

  const startDeclared = async (
    definition: WorkspaceServiceDefinition,
    allAllocated: readonly AllocatedServicePorts[],
    restartIfRunning: boolean,
  ): Promise<RuntimeService['state']> => {
    const entry = services.find(item => item.source === 'declared' && item.name === definition.name);
    if (!entry) throw new Error(`Service ${definition.name} is not configured`);
    const ports = allAllocated.find(item => item.service === definition.name)?.ports ?? [];
    const http = ports.filter(port => port.protocol === 'http').map(port => ({ name: port.name, port: port.port }));
    if (!restartIfRunning && (entry.state === 'running' || entry.state === 'ready')) {
      if (http.length > 0) await manager.registerService(localHttpService(local, { ...entry, ports: http }));
      return entry.state;
    }
    if (restartIfRunning) for (const name of entry.processNames) await client.request({ op: 'stop', name });
    const cwd = await checkoutPath(local.rootPath, definition.cwd);
    const env = await manager.serviceEnvironment({ workspace: local.rootPath, firstRepository: checkpointRepository(local).root }, attachment.projectId, attachment.workspaceId, definitions, definition, ports, allAllocated);
    const ready = ports[0] ? { port: ports[0].port, host: '127.0.0.1', timeoutMs: 30_000 } : undefined;
    // A declared service gets its environment alone, as a `proc start` process does; `visibility: 'public'` keeps it a
    // workspace process (`workspaceProcessVisible`).
    const started = await client.request({ op: 'start', owner, spec: { name: entry.terminalName, application: definition.command, args: definition.args, cwd, env, inheritEnv: false, visibility: 'public', pty: false, restart: 'no', persist: true, detached: false, ready } });
    if (started.op !== 'start') throw new Error('Invalid supervisor start response');
    let daemon = started.daemon;
    if (ready) {
      const observed = await client.request({ op: 'wait', name: entry.terminalName, for: 'ready', timeoutMs: ready.timeoutMs });
      if (observed.op !== 'wait' || observed.daemon.id !== started.daemon.id || observed.timedOut || observed.daemon.readiness?.timedOut || observed.daemon.state !== 'ready') throw new Error(`Service ${definition.name} did not become ready`);
      daemon = observed.daemon;
    }
    await manager.registerService(localHttpService(local, { ...entry, ports: http }));
    entry.state = daemon.state;
    entry.ports = http;
    return daemon.state;
  };

  if (operation.op === 'startAll') {
    const allAllocated = await manager.allocateAllDefinitionPorts(attachment.workspaceId, definitions);
    for (const wave of serviceStartBatches(definitions)) {
      await Promise.all(wave.map((definition) => startDeclared(definition, allAllocated, false)));
    }
    return views(manager, local, (await inventory(manager, local)).services);
  }
  if (operation.op === 'stopAll') {
    for (const wave of serviceStartBatches(definitions).reverse()) {
      await Promise.all(wave.map(async (definition) => {
        const entry = services.find(item => item.source === 'declared' && item.name === definition.name);
        if (!entry) return;
        if (!ENDED[entry.state]) for (const name of entry.processNames) await client.request({ op: 'stop', name });
        await manager.releaseService(attachment.workspaceId, 'declared', definition.name);
      }));
    }
    return views(manager, local, (await inventory(manager, local)).services);
  }

  const current = services.find(item => item.name === operation.name && item.source === operation.source);
  if (!current) throw new Error('Service is not configured or is outside this attachment');
  const view = async (state: RuntimeService['state']) => {
    const [service] = await views(manager, local, [{ ...current, state }]);
    if (!service) throw new Error(`Service ${current.name} has no view`);
    return service;
  };
  if (operation.op === 'logs') {
    if (current.state === 'stopped') return { name: current.name, text: '' };
    const logs = await client.request({ op: 'logs', name: current.terminalName, lines: 200 });
    if (logs.op !== 'logs') throw new Error('Invalid supervisor logs response');
    return { name: current.name, text: logs.text };
  }
  if (operation.op === 'stop') {
    for (const name of current.processNames) await client.request({ op: 'stop', name });
    await manager.releaseService(attachment.workspaceId, current.source, current.name);
    return view('stopped');
  }
  if (current.source === 'process') {
    const process = processes.find(item => item.daemon.name === current.terminalName);
    if (!process) throw new Error('Process unavailable');
    const restarted = await client.request(await workspaceProcessRestart(process, () => manager.commandEnvironment({ workspace: local.rootPath, firstRepository: checkpointRepository(local).root }, attachment.projectId, attachment.workspaceId), undefined));
    if (restarted.op !== 'restart') throw new Error('Invalid supervisor restart response');
    let daemon = restarted.daemon;
    if (process.spec.ready) {
      const ready = await client.request({ op: 'wait', name: current.terminalName, for: 'ready', timeoutMs: process.spec.ready.timeoutMs ?? 30_000 });
      if (ready.op !== 'wait' || ready.daemon.id !== daemon.id || ready.timedOut || ready.daemon.readiness?.timedOut || ready.daemon.state !== 'ready') throw new Error('Process did not become ready');
      daemon = ready.daemon;
      await manager.registerService(localHttpService(local, current));
    }
    return view(daemon.state);
  }
  const definition = definitions.find(item => item.name === current.name);
  if (!definition) throw new Error('Service is not configured');
  const allAllocated = await manager.allocateAllDefinitionPorts(attachment.workspaceId, definitions);
  const waves = serviceStartBatches(definitions, definition.name);
  for (const wave of waves.slice(0, -1)) {
    await Promise.all(wave.map((dep) => startDeclared(dep, allAllocated, false)));
  }
  const finalState = await startDeclared(definition, allAllocated, operation.op === 'restart');
  return view(finalState);
}
