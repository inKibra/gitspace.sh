import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceCheckouts, WorkspaceTerminalView } from '../src/workspace-hub.js';
import type { EnvironmentRevisionTerminal } from '@gitspace/protocol/environment-revisions';
import type { ServiceIngressGroup } from '@gitspace/protocol-environment';
import { parseServiceDefinitions, serviceStartBatches, WorkspaceServiceManager } from '../src/workspace-services.js';
import { workspaceCommandEnvironment } from '@gitspace/runtime-machine';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { SERVICE_ASSERTION_HEADER, signServiceAssertion } from '@gitspace/protocol/service-access';
import { openServiceForward } from '../src/service-forward.js';
import { HostedRoutesFake } from './hosted-routes-fake.js';

const roots: string[] = [];
interface TestServer {
  stop(closeActiveConnections?: boolean): void | Promise<void>;
}
const servers: TestServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function terminal(spaceId: string, name: string, state: WorkspaceTerminalView['state'], owner: string): WorkspaceTerminalView {
  return { spaceId, name, id: name, kind: 'service', state, machineId: 'machine-a', owner, command: 'bun service.ts', cwd: '/', createdAt: new Date('2026-08-31T00:00:00.000Z'), exitCode: null };
}

/** The checkout of `space-a` at `rootPath`, its root files read at `rootFiles` (its first repository's root);
 * `revision`: project-a's current saved Environment revision's command environment; `signedCallers`: its Signed callers. */
function checkouts(rootPath: string, rootFiles = rootPath, revision: EnvironmentRevisionTerminal | null = null, signedCallers: ServiceIngressGroup[] | null = null): WorkspaceCheckouts {
  return {
    path: (spaceId) => spaceId === 'space-a' ? rootPath : null,
    rootFiles: (spaceId) => spaceId === 'space-a' ? rootFiles : null,
    projectId: (spaceId) => spaceId === 'space-a' ? 'project-a' : null,
    list: () => ['space-a'],
    use: async () => {},
    environmentRevision: async (projectId) => projectId === 'project-a' ? { revision, variables: {} } : null,
    signedCallers: async (projectId) => projectId === 'project-a' ? signedCallers : null,
  };
}

describe('WorkspaceServiceManager', () => {
  it('strictly loads services, preserves the local port, and proxies the workspace-service hostname', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-service-'));
    roots.push(root);
    const workspace = join(root, 'workspace');
    mkdirSync(join(workspace, '.gitspace'), { recursive: true });
    writeFileSync(join(workspace, '.gitspace', 'services.json'), JSON.stringify({ services: [{ name: 'web', command: 'bun', args: ['service.ts'], cwd: '.', env: {}, ports: [{ name: 'web', protocol: 'http' }] }] }));
    let active: WorkspaceTerminalView | null = null;
    let observedPort = 0;
    const terminals = {
      list: async () => active ? [active] : [],
      startService: async (spaceId: string, serviceName: string, _application: string, _args: string[], _cwd: string, env: Record<string, string>) => {
        observedPort = Number(env.PORT);
        const server = Bun.serve({ hostname: '127.0.0.1', port: observedPort, fetch: request => new URL(request.url).pathname === '/login' ? Response.json({ cookie: request.headers.get('cookie'), authorization: request.headers.get('authorization'), assertion: request.headers.get(SERVICE_ASSERTION_HEADER) }) : Response.json({ service: serviceName, port: observedPort }) });
        servers.push(server);
        active = terminal(spaceId, `gitspace-svc-${spaceId}-${serviceName}`, 'running', `gitspace:${spaceId}:service:${serviceName}`);
        return active;
      },
      stop: async () => {
        await servers.pop()?.stop(true);
        active = null;
        return terminal('space-a', 'gitspace-svc-space-a-web', 'exited', 'gitspace:space-a:service:web');
      },
    };
    const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    const trust = { accountId: 'user-a', publicKey: credentialProtocolBase64.encode(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey))) };
    const manager = new WorkspaceServiceManager(checkouts(workspace), terminals, 'machine-a', join(root, 'runtime'), 'gssh.dev', 'brad', new HostedRoutesFake([{ id: 'machine-a', label: 'alpha' }]).authority('machine-a'), async () => trust);
    async function signed(request: Request, accountId = 'user-a') {
      const url = new URL(request.url);
      const headers = new Headers(request.headers);
      headers.set(SERVICE_ASSERTION_HEADER, await signServiceAssertion({ version: 1, accountId, hostname: url.hostname, machineId: 'machine-a', caller: { kind: 'device', accountId, deviceId: 'machine-b' }, method: request.method, target: url.pathname + url.search, issuedAt: Date.now(), expiresAt: Date.now() + 30_000, nonce: crypto.randomUUID() }, keys.privateKey));
      return new Request(request, { headers });
    }
    const before = await manager.list('space-a');
    expect(before[0]).toMatchObject({ name: 'web', state: 'stopped', port: null });
    const started = await manager.start('space-a', 'web');
    expect(started).toMatchObject({ state: 'running', port: observedPort, url: 'https://web--space-a--brad-srv.gssh.dev' });
    const local = await fetch(`http://127.0.0.1:${observedPort}/healthz`);
    expect(await local.json()).toEqual({ service: 'web', port: observedPort });
    const unauthenticated = await manager.proxy(new Request('http://web--space-a--brad-srv.gssh.dev/private'));
    expect(unauthenticated?.status).toBe(401);
    const forged = await manager.proxy(new Request('http://127.0.0.1/tunnel/machine-a/private', {
      headers: { 'x-forwarded-host': 'web--space-a--brad-srv.gssh.dev' },
    }));
    expect(forged?.status).toBe(401);
    const authorized = await signed(new Request('http://web--space-a--brad-srv.gssh.dev/healthz'));
    const proxied = await manager.proxy(authorized);
    expect(proxied?.status).toBe(200);
    expect(await proxied?.json()).toEqual({ service: 'web', port: observedPort });
    expect((await manager.proxy(authorized))?.status).toBe(401);
    expect((await manager.proxy(await signed(new Request('http://web--space-a--brad-srv.gssh.dev/healthz'), 'foreign-user')))?.status).toBe(401);
    const login = await manager.proxy(await signed(new Request('http://web--space-a--brad-srv.gssh.dev/login', { headers: { cookie: 'app_session=logged-in; __Host-gitspace-service=private', authorization: 'Bearer app-token' } })));
    expect(await login?.json()).toEqual({ cookie: 'app_session=logged-in', authorization: 'Bearer app-token', assertion: null });
    const forward = await openServiceForward({ hostname: 'web--space-a--brad-srv.gssh.dev', fetch: async request => await manager.proxy(await signed(request)) ?? new Response(null, { status: 404 }) });
    try {
      expect(new URL(forward.url).hostname).toBe('127.0.0.1');
      expect(await (await fetch(`${forward.url}/healthz`, { headers: forward.headers })).json()).toEqual({ service: 'web', port: observedPort });
    } finally { await forward.close(); }
    await manager.stop('space-a', 'web');
    const restarted = await manager.start('space-a', 'web');
    expect(restarted.port).toBe(observedPort);
    await manager.stopOwned('space-a');
    expect(await manager.proxy(new Request('http://web--space-a--brad-srv.gssh.dev/healthz'))).toBeNull();
  });

  it('renews its URLs only while it holds a checkout of their workspace, and again once it is attached again', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-service-renewal-'));
    roots.push(root);
    const workspace = join(root, 'workspace');
    mkdirSync(join(workspace, '.gitspace'), { recursive: true });
    writeFileSync(join(workspace, '.gitspace', 'services.json'), JSON.stringify({ services: [{ name: 'web', command: 'bun', args: ['service.ts'], cwd: '.', env: {}, ports: [{ name: 'web', protocol: 'http' }] }] }));
    let active: WorkspaceTerminalView | null = null;
    const terminals = {
      list: async () => active ? [active] : [],
      startService: async (spaceId: string, serviceName: string) => active = terminal(spaceId, `gitspace-svc-${spaceId}-${serviceName}`, 'running', `gitspace:${spaceId}:service:${serviceName}`),
      stop: async () => terminal('space-a', 'gitspace-svc-space-a-web', 'exited', 'gitspace:space-a:service:web'),
    };
    const routes = new HostedRoutesFake([{ id: 'machine-a', label: 'alpha' }]).authority('machine-a');
    const leases = spyOn(routes, 'leaseHostedRoute');
    const held = checkouts(workspace);
    // Its attachment ends when it is detached, or its workspace is archived or deleted: no checkout is ready.
    let attached = true;
    const timer = spyOn(globalThis, 'setInterval');
    const manager = new WorkspaceServiceManager({ ...held, path: spaceId => attached ? held.path(spaceId) : null }, terminals, 'machine-a', join(root, 'runtime'), 'gssh.dev', 'brad', routes);
    try {
      await manager.rehydrate();
      const minute = timer.mock.calls.find(call => call[1] === 60_000)?.[0];
      if (typeof minute !== 'function') throw new Error('No renewal timer');
      const renewed = () => { leases.mockClear(); minute(); return leases.mock.calls.map(([, route]) => route.workspaceId); };
      await manager.start('space-a', 'web');
      expect(renewed()).toEqual(['space-a', 'space-a']);
      attached = false;
      expect(renewed()).toEqual([]);
      attached = true;
      expect(renewed()).toEqual(['space-a', 'space-a']);
    } finally { timer.mockRestore(); await manager.dispose(); }
  });

  it('starts services with the bundle terminal PATH and env beneath service env and port variables', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-service-bundle-'));
    roots.push(root);
    const workspace = join(root, 'workspace');
    mkdirSync(join(workspace, '.gitspace'), { recursive: true });
    mkdirSync(join(workspace, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(join(workspace, 'node_modules', '.bin', 'bundle-web'), '#!/bin/sh\necho "mode=$BUNDLE_MODE region=$REGION"\n', { mode: 0o755 });
    writeFileSync(join(workspace, '.gitspace', 'services.json'), JSON.stringify({ services: [{ name: 'web', command: 'bundle-web', env: { REGION: 'service' }, ports: [{ name: 'web', protocol: 'http' }] }] }));
    writeFileSync(join(workspace, '.gitspace', 'bundle.json'), JSON.stringify({ version: 1, profiles: { base: {} }, terminal: { path: ['node_modules/.bin'], env: { BUNDLE_MODE: 'preview', REGION: 'bundle' } } }));
    let output = '';
    const terminals = {
      list: async () => [],
      startService: async (spaceId: string, serviceName: string, application: string, args: string[], cwd: string, env: Record<string, string>) => {
        // The supervisor resolves the bare command through the supplied PATH.
        const child = Bun.spawnSync([application, ...args], { cwd, env });
        output = child.stdout.toString();
        return terminal(spaceId, `gitspace-svc-${spaceId}-${serviceName}`, 'exited', `gitspace:${spaceId}:service:${serviceName}`);
      },
      stop: async () => terminal('space-a', 'gitspace-svc-space-a-web', 'exited', 'gitspace:space-a:service:web'),
    };
    const manager = new WorkspaceServiceManager(checkouts(workspace), terminals, 'machine-a', join(root, 'runtime'), null, null, new HostedRoutesFake([{ id: 'machine-a', label: 'alpha' }]).authority('machine-a'));
    try {
      await manager.start('space-a', 'web');
      expect(output).toBe('mode=preview region=service\n');
    } finally { await manager.dispose(); }
  });

  it('reads services.json and bundle.json at the first repository\'s root, below a plain workspace root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-service-root-files-'));
    roots.push(root);
    const workspace = join(root, 'workspace');
    const first = join(workspace, 'api');
    mkdirSync(join(first, '.gitspace'), { recursive: true });
    mkdirSync(join(first, 'bin'), { recursive: true });
    writeFileSync(join(first, 'bin', 'api-web'), '#!/bin/sh\necho "mode=$BUNDLE_MODE"\n', { mode: 0o755 });
    writeFileSync(join(first, '.gitspace', 'services.json'), JSON.stringify({ services: [{ name: 'api', command: 'api-web', ports: [{ name: 'web', protocol: 'http' }] }] }));
    writeFileSync(join(first, '.gitspace', 'bundle.json'), JSON.stringify({ version: 1, profiles: { base: {} }, terminal: { path: ['bin'], env: { BUNDLE_MODE: 'first-repository' } } }));
    let output = '';
    const terminals = {
      list: async () => [],
      startService: async (spaceId: string, serviceName: string, application: string, args: string[], cwd: string, env: Record<string, string>) => {
        output = Bun.spawnSync([application, ...args], { cwd, env }).stdout.toString();
        return terminal(spaceId, `gitspace-svc-${spaceId}-${serviceName}`, 'exited', `gitspace:${spaceId}:service:${serviceName}`);
      },
      stop: async () => terminal('space-a', 'gitspace-svc-space-a-api', 'exited', 'gitspace:space-a:service:api'),
    };
    const manager = new WorkspaceServiceManager(checkouts(workspace, first), terminals, 'machine-a', join(root, 'runtime'), null, null, new HostedRoutesFake([{ id: 'machine-a', label: 'alpha' }]).authority('machine-a'));
    try {
      expect((await manager.list('space-a')).map(service => service.name)).toEqual(['api']);
      await manager.start('space-a', 'api');
      expect(output).toBe('mode=first-repository\n');
    } finally { await manager.dispose(); }
  });

  it('starts services with the saved Environment revision\'s terminal, its paths relative to the workspace root, and not the bundle\'s', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-service-revision-'));
    roots.push(root);
    const workspace = join(root, 'workspace');
    const first = join(workspace, 'api');
    mkdirSync(join(first, '.gitspace'), { recursive: true });
    mkdirSync(join(first, 'bin'), { recursive: true });
    writeFileSync(join(first, 'bin', 'api-web'), '#!/bin/sh\necho "mode=$BUNDLE_MODE"\n', { mode: 0o755 });
    writeFileSync(join(first, '.gitspace', 'services.json'), JSON.stringify({ services: [{ name: 'api', command: 'api-web', ports: [{ name: 'web', protocol: 'http' }] }] }));
    writeFileSync(join(first, '.gitspace', 'bundle.json'), JSON.stringify({ version: 1, profiles: { base: {} }, terminal: { path: ['bin'], env: { BUNDLE_MODE: 'first-repository' } } }));
    const envs: Record<string, string>[] = [];
    const terminals = {
      list: async () => [],
      startService: async (spaceId: string, serviceName: string, _application: string, _args: string[], _cwd: string, env: Record<string, string>) => {
        envs.push(env);
        return terminal(spaceId, `gitspace-svc-${spaceId}-${serviceName}`, 'exited', `gitspace:${spaceId}:service:${serviceName}`);
      },
      stop: async () => terminal('space-a', 'gitspace-svc-space-a-api', 'exited', 'gitspace:space-a:service:api'),
    };
    const start = async (revision: EnvironmentRevisionTerminal) => {
      const manager = new WorkspaceServiceManager(checkouts(workspace, first, revision), terminals, 'machine-a', join(root, `runtime-${revision.n}`), null, null, new HostedRoutesFake([{ id: 'machine-a', label: 'alpha' }]).authority('machine-a'));
      try { await manager.start('space-a', 'api'); } finally { await manager.dispose(); }
    };
    const bin = join(realpathSync(first), 'bin');
    await start({ n: 2, terminal: { path: ['api/bin'], env: { BUNDLE_MODE: 'revision' } } });
    // The bundle's entry is relative to the first repository; a revision's is relative to the workspace root.
    await start({ n: 3, terminal: { path: ['bin'], env: { BUNDLE_MODE: 'revision' } } });
    expect(envs.map(env => env.BUNDLE_MODE)).toEqual(['revision', 'revision']);
    expect(envs[0]?.PATH?.split(':')[0]).toBe(bin);
    expect(envs[1]?.PATH?.split(':')).not.toContain(bin);
  });

  it('starts a service on the workspace command environment: the workspace ids and the machine platform, beneath its own env and ports', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-service-base-'));
    roots.push(root);
    const workspace = join(root, 'workspace');
    mkdirSync(join(workspace, '.gitspace'), { recursive: true });
    writeFileSync(join(workspace, '.gitspace', 'services.json'), JSON.stringify({ services: [{ name: 'web', command: 'web', env: { REGION: 'service' }, ports: [{ name: 'web', protocol: 'http' }] }] }));
    const revision = { n: 4, terminal: { env: { BUNDLE_MODE: 'revision' } } };
    const envs: Record<string, string>[] = [];
    const terminals = {
      list: async () => [],
      startService: async (spaceId: string, serviceName: string, _application: string, _args: string[], _cwd: string, env: Record<string, string>) => {
        envs.push(env);
        return terminal(spaceId, `gitspace-svc-${spaceId}-${serviceName}`, 'exited', `gitspace:${spaceId}:service:${serviceName}`);
      },
      stop: async () => terminal('space-a', 'gitspace-svc-space-a-web', 'exited', 'gitspace:space-a:service:web'),
    };
    const manager = new WorkspaceServiceManager(checkouts(workspace, workspace, revision), terminals, 'machine-a', join(root, 'runtime'), null, null, new HostedRoutesFake([{ id: 'machine-a', label: 'alpha' }]).authority('machine-a'));
    try { await manager.start('space-a', 'web'); } finally { await manager.dispose(); }
    const [env] = envs;
    expect(env).toMatchObject(await workspaceCommandEnvironment({ roots: { workspace, firstRepository: workspace }, revision, projectId: 'project-a', workspaceId: 'space-a' }));
    expect(env).toMatchObject({ GITSPACE_PROJECT_ID: 'project-a', GITSPACE_WORKSPACE_ID: 'space-a', GITSPACE_PLATFORM: process.platform, GITSPACE_ARCH: process.arch, GITSPACE_MACHINE_PLATFORM: `${process.platform}-${process.arch}`, BUNDLE_MODE: 'revision', REGION: 'service', GITSPACE_SERVICE_NAME: 'web' });
  });

  it('tells a declared service every declared http port\'s workspace URL, and refuses invalid signed caller routes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-service-urls-'));
    roots.push(root);
    const workspace = join(root, 'workspace');
    mkdirSync(join(workspace, '.gitspace'), { recursive: true });
    const web = { name: 'web', command: 'bun', ports: [{ name: 'http' }, { name: 'admin' }], ingress: [{ method: 'POST', path: '/hooks/*' }] };
    writeFileSync(join(workspace, '.gitspace', 'services.json'), JSON.stringify({ services: [web, { name: 'web-api', command: 'bun', ports: [{ name: 'http' }] }, { name: 'db', command: 'bun', ports: [{ name: 'pg', protocol: 'tcp' }] }] }));
    let env: Record<string, string> = {};
    const terminals = {
      list: async () => [],
      startService: async (spaceId: string, serviceName: string, _application: string, _args: string[], _cwd: string, received: Record<string, string>) => {
        env = received;
        return terminal(spaceId, `gitspace-svc-${spaceId}-${serviceName}`, 'exited', `gitspace:${spaceId}:service:${serviceName}`);
      },
      stop: async () => terminal('space-a', 'gitspace-svc-space-a-web-api', 'exited', 'gitspace:space-a:service:web-api'),
    };
    const manager = new WorkspaceServiceManager(checkouts(workspace), terminals, 'machine-a', join(root, 'runtime'), 'gssh.dev', 'brad', new HostedRoutesFake([{ id: 'machine-a', label: 'alpha' }]).authority('machine-a'));
    try {
      await manager.start('space-a', 'web-api');
      const urls = { web: 'https://web--space-a--brad-srv.gssh.dev', 'web-admin': 'https://web-admin--space-a--brad-srv.gssh.dev', 'web-api': 'https://web-api--space-a--brad-srv.gssh.dev' };
      expect(env).toMatchObject({ GITSPACE_SERVICE_NAME: 'web-api', GITSPACE_SERVICE_URL_WEB: urls.web, GITSPACE_SERVICE_URL_WEB_ADMIN: urls['web-admin'], GITSPACE_SERVICE_URL_WEB_API: urls['web-api'] });
      expect(JSON.parse(env.GITSPACE_SERVICE_URLS_JSON ?? '')).toEqual(urls);
      writeFileSync(join(workspace, '.gitspace', 'services.json'), JSON.stringify({ services: [{ ...web, ingress: [{ method: 'GET', path: '/../private' }] }] }));
      await expect(manager.start('space-a', 'web')).rejects.toMatchObject({ code: 'InvalidConfiguration' });
    } finally { await manager.dispose(); }
  });

  it('with a saved revision, tells a declared service the workspace URLs of the services its Signed callers name instead', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-service-revision-urls-'));
    roots.push(root);
    const workspace = join(root, 'workspace');
    mkdirSync(join(workspace, '.gitspace'), { recursive: true });
    writeFileSync(join(workspace, '.gitspace', 'services.json'), JSON.stringify({ services: [{ name: 'web', command: 'bun', ports: [{ name: 'http' }, { name: 'admin' }] }] }));
    let env: Record<string, string> = {};
    const terminals = {
      list: async () => [],
      startService: async (spaceId: string, serviceName: string, _application: string, _args: string[], _cwd: string, received: Record<string, string>) => {
        env = received;
        return terminal(spaceId, `gitspace-svc-${spaceId}-${serviceName}`, 'exited', `gitspace:${spaceId}:service:${serviceName}`);
      },
      stop: async () => terminal('space-a', 'gitspace-svc-space-a-web', 'exited', 'gitspace:space-a:service:web'),
    };
    const route = [{ method: 'POST' as const, path: '/hooks/*' }];
    const signedCallers = [{ service: 'api', port: 'admin', routes: route }, { service: 'api', port: 'http', routes: route }];
    const manager = new WorkspaceServiceManager(checkouts(workspace, workspace, { n: 1, terminal: null }, signedCallers), terminals, 'machine-a', join(root, 'runtime'), 'gssh.dev', 'brad', new HostedRoutesFake([{ id: 'machine-a', label: 'alpha' }]).authority('machine-a'));
    try {
      await manager.start('space-a', 'web');
      // The first port the revision lists keeps the service's name.
      const urls = { api: 'https://api--space-a--brad-srv.gssh.dev', 'api-http': 'https://api-http--space-a--brad-srv.gssh.dev' };
      expect(env).toMatchObject({ GITSPACE_SERVICE_NAME: 'web', GITSPACE_SERVICE_URL_API: urls.api, GITSPACE_SERVICE_URL_API_HTTP: urls['api-http'] });
      expect(env.GITSPACE_SERVICE_URL_WEB).toBeUndefined();
      expect(JSON.parse(env.GITSPACE_SERVICE_URLS_JSON ?? '')).toEqual(urls);
    } finally { await manager.dispose(); }
  });

  it('names a revision\'s workspace URLs from the declared port order, as services.json alone does', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-service-revision-order-'));
    roots.push(root);
    const workspace = join(root, 'workspace');
    mkdirSync(join(workspace, '.gitspace'), { recursive: true });
    writeFileSync(join(workspace, '.gitspace', 'services.json'), JSON.stringify({ services: [
      { name: 'web', command: 'bun', ports: [{ name: 'http' }] },
      { name: 'api', command: 'bun', ports: [{ name: 'http' }, { name: 'admin' }] },
    ] }));
    const route = [{ method: 'POST' as const, path: '/hooks/*' }];
    const environment = async (signedCallers: ServiceIngressGroup[] | null) => {
      let env: Record<string, string> = {};
      const terminals = {
        list: async () => [],
        startService: async (spaceId: string, serviceName: string, _application: string, _args: string[], _cwd: string, received: Record<string, string>) => {
          env = received;
          return terminal(spaceId, `gitspace-svc-${spaceId}-${serviceName}`, 'exited', `gitspace:${spaceId}:service:${serviceName}`);
        },
        stop: async () => terminal('space-a', 'gitspace-svc-space-a-web', 'exited', 'gitspace:space-a:service:web'),
      };
      const manager = new WorkspaceServiceManager(checkouts(workspace, workspace, signedCallers === null ? null : { n: 1, terminal: null }, signedCallers), terminals, 'machine-a', join(root, 'runtime'), 'gssh.dev', 'brad', new HostedRoutesFake([{ id: 'machine-a', label: 'alpha' }]).authority('machine-a'));
      try { await manager.start('space-a', 'web'); } finally { await manager.dispose(); }
      return env;
    };
    const urls = { api: 'https://api--space-a--brad-srv.gssh.dev', 'api-admin': 'https://api-admin--space-a--brad-srv.gssh.dev' };
    const fromFile = await environment(null);
    const fromRevision = await environment([{ service: 'api', port: 'admin', routes: route }]);
    expect(fromFile).toMatchObject({ GITSPACE_SERVICE_URL_API: urls.api, GITSPACE_SERVICE_URL_API_ADMIN: urls['api-admin'] });
    expect(JSON.parse(fromRevision.GITSPACE_SERVICE_URLS_JSON ?? '')).toEqual(urls);
  });

  it('pre-allocates sibling local ports, injects GITSPACE_LOCAL_* vars, and expands placeholders in service env', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-local-ports-'));
    roots.push(root);
    const workspace = join(root, 'workspace');
    mkdirSync(join(workspace, '.gitspace'), { recursive: true });
    writeFileSync(join(workspace, '.gitspace/services.json'), JSON.stringify({
      services: [
        { name: 'svc-config', command: 'bun', args: ['config.ts'], ports: [{ name: 'http' }, { name: 'metrics', protocol: 'tcp' }] },
        { name: 'bot-engine', command: 'bun', args: ['bot.ts'], dependsOn: ['svc-config'], env: { CONFIG_URL: '${GITSPACE_LOCAL_URL_SVC_CONFIG}', METRICS_PORT: '${GITSPACE_LOCAL_PORT_SVC_CONFIG_METRICS}', OWN_PORT: '${PORT}', LITERAL: '${KEEP_ME}' }, ports: [{ name: 'http' }] },
      ],
    }));
    let receivedEnv: Record<string, string> = {};
    const terminals = {
      list: async () => [],
      startService: async (spaceId: string, serviceName: string, _application: string, _args: string[], _cwd: string, env: Record<string, string>) => {
        receivedEnv = env;
        return terminal(spaceId, `gitspace-svc-${spaceId}-${serviceName}`, 'running', `gitspace:${spaceId}:service:${serviceName}`);
      },
      stop: async () => terminal('space-a', 'gitspace-svc-space-a-bot-engine', 'exited', 'gitspace:space-a:service:bot-engine'),
    };
    const manager = new WorkspaceServiceManager(checkouts(workspace), terminals, 'machine-a', join(root, 'runtime'), 'gssh.dev', 'brad', new HostedRoutesFake([{ id: 'machine-a', label: 'alpha' }]).authority('machine-a'));
    try {
      await manager.start('space-a', 'bot-engine');
    } finally {
      await manager.dispose();
    }
    const configPort = Number(receivedEnv.GITSPACE_LOCAL_PORT_SVC_CONFIG);
    const metricsPort = Number(receivedEnv.GITSPACE_LOCAL_PORT_SVC_CONFIG_METRICS);
    const botPort = Number(receivedEnv.PORT);
    expect(configPort).toBeGreaterThanOrEqual(17_000);
    expect(metricsPort).toBeGreaterThanOrEqual(17_000);
    expect(botPort).toBeGreaterThanOrEqual(17_000);
    expect(new Set([configPort, metricsPort, botPort]).size).toBe(3);
    expect(receivedEnv.GITSPACE_LOCAL_URL_SVC_CONFIG).toBe(`http://127.0.0.1:${configPort}`);
    expect(receivedEnv.GITSPACE_LOCAL_URL_SVC_CONFIG_METRICS).toBeUndefined();
    expect(receivedEnv.CONFIG_URL).toBe(`http://127.0.0.1:${configPort}`);
    expect(receivedEnv.METRICS_PORT).toBe(String(metricsPort));
    expect(receivedEnv.OWN_PORT).toBe(String(botPort));
    expect(receivedEnv.LITERAL).toBe('${KEEP_ME}');
    expect(JSON.parse(receivedEnv.GITSPACE_LOCAL_PORTS_JSON ?? '')).toEqual({ 'svc-config': configPort, 'svc-config-metrics': metricsPort, 'bot-engine': botPort });
    expect(JSON.parse(receivedEnv.GITSPACE_LOCAL_URLS_JSON ?? '')).toEqual({ 'svc-config': `http://127.0.0.1:${configPort}`, 'bot-engine': `http://127.0.0.1:${botPort}` });
  });

  it('computes dependency waves for dependsOn and rejects unknown, self, and cyclic dependencies', () => {
    const defs = parseServiceDefinitions(JSON.stringify({
      services: [
        { name: 'config', command: 'bun', ports: [{ name: 'http' }] },
        { name: 'auth', command: 'bun', dependsOn: ['config'], ports: [{ name: 'http' }] },
        { name: 'kg2', command: 'bun', dependsOn: ['config'], ports: [{ name: 'http' }] },
        { name: 'bot', command: 'bun', dependsOn: ['auth', 'kg2'], ports: [{ name: 'http' }] },
      ],
    }));
    expect(serviceStartBatches(defs).map((wave) => wave.map((s) => s.name))).toEqual([['config'], ['auth', 'kg2'], ['bot']]);
    expect(serviceStartBatches(defs, 'auth').map((wave) => wave.map((s) => s.name))).toEqual([['config'], ['auth']]);
    expect(() => parseServiceDefinitions(JSON.stringify({ services: [{ name: 'a', command: 'bun', dependsOn: ['missing'] }] }))).toThrow('unknown service missing');
    expect(() => parseServiceDefinitions(JSON.stringify({ services: [{ name: 'a', command: 'bun', dependsOn: ['a'] }] }))).toThrow('cannot depend on itself');
    expect(() => parseServiceDefinitions(JSON.stringify({ services: [{ name: 'a', command: 'bun', dependsOn: ['b'] }, { name: 'b', command: 'bun', dependsOn: ['a'] }] }))).toThrow('dependsOn cycle');
  });
});

describe('loopback service forwarding boundary', () => {
  it.each([
    ['missing secret', {}],
    ['wrong secret', { 'x-gitspace-forward-token': 'wrong' }],
    ['wrong Host', { host: 'attacker.example' }],
    ['foreign Origin', { origin: 'https://attacker.example' }],
    ['opaque Origin', { origin: 'null' }],
    ['original Origin without local Origin', { 'x-gitspace-forward-origin': 'https://trusted.example' }],
  ])('rejects %s before upstream access', async (_label, headers) => {
    let forwarded = false;
    const forward = await openServiceForward({ hostname: 'app--workspace--test-srv.gssh.dev', fetch: async () => { forwarded = true; return new Response('private'); } });
    try {
      const authenticated = _label === 'missing secret' ? {} : forward.headers;
      const response = await fetch(forward.url, { headers: { ...authenticated, ...headers } });
      expect(response.status).toBe(403);
      expect(forwarded).toBe(false);
    } finally { await forward.close(); }
  });
  it('restores token-bound browser Origin without exposing forwarding metadata', async () => {
    const forward = await openServiceForward({ hostname: 'api--workspace--test-srv.gssh.dev', fetch: async request => Response.json(Object.fromEntries(request.headers)) });
    try {
      const response = await fetch(forward.url, { headers: { ...forward.headers, origin: forward.url, 'x-gitspace-forward-origin': 'https://app--workspace--test-srv.gssh.dev' } });
      expect(response.status).toBe(200);
      const headers = await response.json();
      expect(headers.origin).toBe('https://app--workspace--test-srv.gssh.dev');
      expect(headers['x-gitspace-forward-origin']).toBeUndefined();
      expect(headers['x-gitspace-forward-token']).toBeUndefined();
    } finally { await forward.close(); }
  });
  it('authenticates HTTP without leaking the secret or hop-by-hop headers upstream', async () => {
    const forward = await openServiceForward({ hostname: 'app--workspace--test-srv.gssh.dev', fetch: async request => Response.json({ url: request.url, headers: Object.fromEntries(request.headers) }) });
    try {
      const response = await fetch(`${forward.url}/login?q=1`, { headers: { ...forward.headers, origin: forward.url, cookie: 'app_session=ok', authorization: 'Basic app-login', connection: 'x-hop', 'x-hop': 'private' } });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.url).toBe('https://app--workspace--test-srv.gssh.dev/login?q=1');
      expect(body.headers.origin).toBe('https://app--workspace--test-srv.gssh.dev');
      expect(body.headers.cookie).toBe('app_session=ok');
      expect(body.headers.authorization).toBe('Basic app-login');
      for (const header of ['host', 'connection', 'x-hop', 'x-gitspace-forward-token']) expect(body.headers[header]).toBeUndefined();
    } finally { await forward.close(); }
  });
});
