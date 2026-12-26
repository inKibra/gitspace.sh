import { test, expect } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeAttachmentSchema } from '@gitspace/protocol-runtime';
import { RuntimeServiceSchema } from '@gitspace/protocol-runtime/services';
import { daemonClientForProject } from '@gitspace/supervisor';
import { cacheServiceOperation, rehydrateServiceRoutes } from '../src/cache-services.js';
import { WorkspaceServiceManager } from '../src/workspace-services.js';
import type { WorkspaceCheckouts } from '../src/workspace-hub.js';
import { HostedRoutesFake } from './hosted-routes-fake.js';

const noCheckouts: WorkspaceCheckouts = { path: () => null, rootFiles: () => null, projectId: () => null, list: () => [], use: async () => {}, environmentRevision: async () => null, signedCallers: async () => null };
const BETA = '1a2b3c4d-0000-4000-8000-000000000002';

test('a declared service gets its workspace URL and a machine URL naming the machine, and stop releases both leases', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cache-service-'));
  try {
    await mkdir(join(root, 'checkout/.gitspace'), { recursive: true });
    await writeFile(join(root, 'checkout/.gitspace/services.json'), JSON.stringify({ services: [{ name: 'web', command: process.execPath, args: ['-e', 'Bun.serve({hostname:\"127.0.0.1\",port:Number(process.env.PORT),fetch:()=>new Response(\"cache service\")})'], ports: [{ name: 'http' }] }] }));
    const registry = new HostedRoutesFake([{ id: BETA, label: 'beta' }]);
    const manager = new WorkspaceServiceManager(noCheckouts, { list: async () => [], startService: async () => { throw new Error('Workspace terminal is not allowed'); }, stop: async () => { throw new Error('Workspace terminal is not allowed'); } }, BETA, root, 'gssh.dev', 'test', registry.authority(BETA));
    const attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', attachmentId: 'cache', machineId: BETA, generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: ['read', 'service'], updatedAt: new Date().toISOString() });
    const local = { attachment, rootPath: join(root, 'checkout'), executionSecret: 'secret', prerequisitesComplete: true };
    const started = RuntimeServiceSchema.parse(await cacheServiceOperation(manager, local, { op: 'start', name: 'web' }));
    expect(started).toMatchObject({ name: 'web', state: 'ready', url: 'https://web--workspace--test-srv.gssh.dev', machineUrl: 'https://web--beta-1a2b--workspace--test-srv.gssh.dev' });
    const listed = RuntimeServiceSchema.array().parse(await cacheServiceOperation(manager, local, { op: 'list' }));
    expect(listed).toEqual([started]);
    expect([...registry.leases.keys()].sort()).toEqual(['web--beta-1a2b--workspace--test-srv.gssh.dev', 'web--workspace--test-srv.gssh.dev']);
    if (!started.url) throw new Error('The service has no workspace URL');
    expect((await manager.proxy(new Request(started.url)))?.status).toBe(401);
    await cacheServiceOperation(manager, local, { op: 'stop', name: 'web' });
    expect(registry.leases.size).toBe(0);
    expect(await manager.proxy(new Request(started.url))).toBeNull();
    await expect(cacheServiceOperation(manager, { ...local, attachment: { ...attachment, state: 'attaching' } }, { op: 'list' })).rejects.toThrow('ready attachment');
    await manager.dispose();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('declared services resolve their command through bundle terminal.path and receive terminal.env, their own env, ids, name and the workspace URLs, and no machine variable outside the allowlist', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cache-service-bundle-'));
  const manager = new WorkspaceServiceManager(noCheckouts, { list: async () => [], startService: async () => { throw new Error('Workspace terminal is not allowed'); }, stop: async () => { throw new Error('Workspace terminal is not allowed'); } }, BETA, root, 'gssh.dev', 'test', new HostedRoutesFake([{ id: BETA, label: 'beta' }]).authority(BETA));
  // The checkout's supervisor starts from this process, so it carries the variable.
  const previous = process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK = join(root, 'agent.sock');
  try {
    const checkout = join(root, 'checkout');
    await mkdir(join(checkout, '.gitspace'), { recursive: true });
    await mkdir(join(checkout, 'node_modules/.bin'), { recursive: true });
    await writeFile(join(checkout, 'node_modules/.bin/bundle-web'), `#!/bin/sh\necho "mode=$BUNDLE_MODE name=$GITSPACE_SERVICE_NAME url=$GITSPACE_SERVICE_URL_WEB own=$OWN workspace=$GITSPACE_WORKSPACE_ID ssh=\${SSH_AUTH_SOCK-unset}"\nexec '${process.execPath}' -e 'Bun.serve({hostname:"127.0.0.1",port:Number(process.env.PORT),fetch:()=>new Response("ok")})'\n`, { mode: 0o755 });
    await writeFile(join(checkout, '.gitspace/services.json'), JSON.stringify({ services: [{ name: 'web', command: 'bundle-web', env: { OWN: 'service' }, ports: [{ name: 'http' }] }] }));
    await writeFile(join(checkout, '.gitspace/bundle.json'), JSON.stringify({ version: 1, profiles: { base: {} }, terminal: { path: ['node_modules/.bin'], env: { BUNDLE_MODE: 'preview' } } }));
    const attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', attachmentId: 'cache-bundle', machineId: 'machine-b', generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: ['read', 'service'], updatedAt: new Date().toISOString() });
    const local = { attachment, rootPath: checkout, executionSecret: 'secret', prerequisitesComplete: true };
    expect(RuntimeServiceSchema.parse(await cacheServiceOperation(manager, local, { op: 'start', name: 'web' })).state).toBe('ready');
    // Reading it finds it among the workspace's processes first.
    expect(await cacheServiceOperation(manager, local, { op: 'logs', name: 'web', source: 'declared' })).toMatchObject({ text: expect.stringContaining('mode=preview name=web url=https://web--workspace--test-srv.gssh.dev own=service workspace=workspace ssh=unset') });
    await cacheServiceOperation(manager, local, { op: 'stop', name: 'web', source: 'declared' });
  } finally {
    if (previous === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = previous;
    await manager.dispose(); await rm(root, { recursive: true, force: true });
  }
});

test('startAll and stopAll respect dependsOn, inject sibling local URLs, and start(target) boots missing dependencies first', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cache-service-deps-'));
  const manager = new WorkspaceServiceManager(noCheckouts, { list: async () => [], startService: async () => { throw new Error('Workspace terminal is not allowed'); }, stop: async () => { throw new Error('Workspace terminal is not allowed'); } }, BETA, root, 'gssh.dev', 'test', new HostedRoutesFake([{ id: BETA, label: 'beta' }]).authority(BETA));
  try {
    const checkout = join(root, 'checkout');
    await mkdir(join(checkout, '.gitspace'), { recursive: true });
    // `api` fetches `cfg` over loopback at startup: it only becomes ready if `cfg` is already listening on its injected local URL.
    const cfgScript = 'Bun.serve({hostname:"127.0.0.1",port:Number(process.env.PORT),fetch:()=>new Response("cfg-ok")})';
    const apiScript = 'const r=await fetch(process.env.CFG_URL); if(!r.ok||await r.text()!=="cfg-ok") process.exit(1); Bun.serve({hostname:"127.0.0.1",port:Number(process.env.PORT),fetch:()=>new Response("api-ok")})';
    await writeFile(join(checkout, '.gitspace/services.json'), JSON.stringify({
      services: [
        { name: 'api', command: process.execPath, args: ['-e', apiScript], dependsOn: ['cfg'], env: { CFG_URL: '${GITSPACE_LOCAL_URL_CFG}' }, ports: [{ name: 'http' }] },
        { name: 'cfg', command: process.execPath, args: ['-e', cfgScript], ports: [{ name: 'http' }] },
      ],
    }));
    const attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', attachmentId: 'cache-deps', machineId: BETA, generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: ['read', 'service'], updatedAt: new Date().toISOString() });
    const local = { attachment, rootPath: checkout, executionSecret: 'secret', prerequisitesComplete: true };
    // startAll starts cfg first, waits for it to be ready, then starts api which fetches cfg over 127.0.0.1.
    const all = RuntimeServiceSchema.array().parse(await cacheServiceOperation(manager, local, { op: 'startAll' }));
    expect(all.map((s) => [s.name, s.state])).toEqual([['api', 'ready'], ['cfg', 'ready']]);
    // stopAll stops both in reverse dependency order and releases routes.
    const stopped = RuntimeServiceSchema.array().parse(await cacheServiceOperation(manager, local, { op: 'stopAll' }));
    expect(stopped.map((s) => [s.name, s.state])).toEqual([['api', 'exited'], ['cfg', 'exited']]);
    // Starting api alone automatically starts its stopped dependency cfg first.
    const api = RuntimeServiceSchema.parse(await cacheServiceOperation(manager, local, { op: 'start', name: 'api' }));
    expect(api.state).toBe('ready');
    const listed = RuntimeServiceSchema.array().parse(await cacheServiceOperation(manager, local, { op: 'list' }));
    expect(listed.map((s) => [s.name, s.state])).toEqual([['api', 'ready'], ['cfg', 'ready']]);
    await cacheServiceOperation(manager, local, { op: 'stopAll' });
  } finally {
    await manager.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

/** A checkout declaring `web` and `my-web`, each answering with its source file, and a machine to attach it to. */
async function reattachable(run: (input: { checkout: string; manager: WorkspaceServiceManager; registry: HostedRoutesFake; attached: (attachmentId: string, generation: number) => Parameters<typeof cacheServiceOperation>[1] }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'cache-service-reattach-'));
  const registry = new HostedRoutesFake([{ id: BETA, label: 'beta' }]);
  const manager = new WorkspaceServiceManager(noCheckouts, { list: async () => [], startService: async () => { throw new Error('Workspace terminal is not allowed'); }, stop: async () => { throw new Error('Workspace terminal is not allowed'); } }, BETA, root, 'gssh.dev', 'test', registry.authority(BETA));
  try {
    const checkout = join(root, 'checkout');
    await mkdir(join(checkout, '.gitspace'), { recursive: true });
    await writeFile(join(checkout, 'menu.js'), 'Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT), fetch: () => new Response("rye") });');
    await writeFile(join(checkout, '.gitspace/services.json'), JSON.stringify({ services: ['web', 'my-web'].map(name => ({ name, command: process.execPath, args: ['menu.js'], ports: [{ name: 'http' }] })) }));
    await run({ checkout, manager, registry, attached: (attachmentId, generation) => ({
      attachment: RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', attachmentId, machineId: BETA, generation, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: ['read', 'service'], updatedAt: new Date().toISOString() }),
      rootPath: checkout, executionSecret: 'secret', prerequisitesComplete: true,
    }) });
  } finally { await manager.dispose(); await rm(root, { recursive: true, force: true }); }
}
const FIRST = '5f1c2a34-1111-4aaa-8bbb-0123456789ab', SECOND = '6e2d3b45-2222-4bbb-9ccc-123456789abc', THIRD = '7d3e4c56-3333-4ccc-8ddd-23456789abcd';

test('a service left running by an earlier attachment is running after the next one: its URLs come back, and Restart and Stop act on it', () => reattachable(async ({ checkout, manager, registry, attached }) => {
  const first = attached(FIRST, 1);
  for (const name of ['web', 'my-web']) await cacheServiceOperation(manager, first, { op: 'start', name });
  // The detach ended its URLs; its files changed before the next attachment.
  registry.leases.clear();
  await writeFile(join(checkout, 'menu.js'), 'Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT), fetch: () => new Response("sourdough") });');
  const second = attached(SECOND, 2);
  const listed = RuntimeServiceSchema.array().parse(await cacheServiceOperation(manager, second, { op: 'list' }));
  expect(listed.map(service => [service.name, service.source, service.state, service.terminalName])).toEqual([
    ['web', 'declared', 'ready', `gitspace-svc-${FIRST}-web`], ['my-web', 'declared', 'ready', `gitspace-svc-${FIRST}-my-web`],
  ]);
  await rehydrateServiceRoutes(manager, second);
  const lease = registry.leases.get('web--workspace--test-srv.gssh.dev');
  if (!lease) throw new Error('The service has no workspace URL');
  expect(lease.generation).toBe(2);
  const answers = async () => (await fetch(lease.ingress)).text();
  expect(await answers()).toBe('rye');
  expect(await cacheServiceOperation(manager, second, { op: 'restart', name: 'web' })).toMatchObject({ state: 'ready' });
  expect(await answers()).toBe('sourdough');
  await cacheServiceOperation(manager, attached(THIRD, 3), { op: 'stop', name: 'web' });
  await expect(answers()).rejects.toThrow();
  expect(registry.leases.has('web--workspace--test-srv.gssh.dev')).toBe(false);
  expect(RuntimeServiceSchema.array().parse(await cacheServiceOperation(manager, attached(THIRD, 3), { op: 'list' })).map(service => [service.name, service.state])).toEqual([['web', 'exited'], ['my-web', 'ready']]);
}), 60_000);

test('of a service\'s processes from several attachments the running one is shown, and Stop, Restart and stopping all leave none running', () => reattachable(async ({ checkout, manager, attached }) => {
  const client = await daemonClientForProject(checkout);
  const start = (attachmentId: string) => client.request({ op: 'start', owner: 'workspace:project:workspace', spec: { name: `gitspace-svc-${attachmentId}-web`, application: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: checkout, env: {}, inheritEnv: false, visibility: 'public', pty: false, restart: 'no', persist: true, detached: false } });
  const running = async () => {
    const listed = await client.request({ op: 'list' });
    if (listed.op !== 'list') throw new Error('Invalid supervisor response');
    return listed.daemons.filter(daemon => daemon.state !== 'exited' && daemon.state !== 'failed').map(daemon => daemon.name);
  };
  const local = attached(THIRD, 3);
  await start(FIRST);
  await start(SECOND);
  await client.request({ op: 'stop', name: `gitspace-svc-${SECOND}-web` });
  expect(RuntimeServiceSchema.array().parse(await cacheServiceOperation(manager, local, { op: 'list' })).map(service => [service.name, service.source, service.state, service.terminalName])).toEqual([['web', 'declared', 'ready', `gitspace-svc-${FIRST}-web`], ['my-web', 'declared', 'stopped', `gitspace-svc-${THIRD}-my-web`]]);
  await start(SECOND);
  await cacheServiceOperation(manager, local, { op: 'stop', name: 'web' });
  expect(await running()).toEqual([]);
  await start(FIRST);
  await start(SECOND);
  await cacheServiceOperation(manager, local, { op: 'restart', name: 'web' });
  expect(await running()).toHaveLength(1);
  await cacheServiceOperation(manager, local, { op: 'stopAll' });
  await start(FIRST);
  await start(SECOND);
  await cacheServiceOperation(manager, local, { op: 'stopAll' });
  expect(await running()).toEqual([]);
}), 60_000);
