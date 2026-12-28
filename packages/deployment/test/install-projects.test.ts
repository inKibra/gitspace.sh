import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { resourceSourceSchema, type ResourceSource, type WorkerReleaseMetadata } from '@gitspace/protocol/deployment';
import { workerMetadataFromWrangler } from '../src/builders.js';
import { buildDefaultRelease, publishDefaultRelease, publishToChannel, type DefaultReleaseBuild, type DefaultReleaseStorage } from '../src/default-release.js';
import { InstallConfigSchema, type InstallConfig } from '../src/install/config.js';
import { accountProject, channelProject, installProjects, readWorkerBase, sandboxProject, writeWranglerProjects, type SandboxImage, type WranglerProject } from '../src/install/wrangler-projects.js';

const root = join(import.meta.dir, '..', '..', '..');
/** The local account's key pair in `account-worker/wrangler.jsonc`: its `ACCOUNT_ID` is derived from its `AUTH_PUBLIC_KEY`. */
const ROOT_PUBLIC_KEY = 'vOSduG2Ge02PoTK0oGKKFODyStGjBO46mv9TQXdRmLA=';
const ACCOUNT_ID = 'u-8d3c47723aa85a4d61cac88f960c69b3';
const IMAGE = `registry.example.com/gitspace/sandbox@sha256:${'c'.repeat(64)}`;
const PIN = `${'a'.repeat(40)}:${'b'.repeat(64)}`;
const TWO_DOMAINS = { account: 'example.com', service: 'example.net' };
const ONE_DOMAIN = { account: 'example.com', service: 'example.com' };

function configOf(overrides: Record<string, unknown> = {}): InstallConfig {
  return InstallConfigSchema.parse({
    handle: 'acme',
    rootPublicKey: ROOT_PUBLIC_KEY,
    domains: TWO_DOMAINS,
    scripts: { account: 'gitspace-tenant-acme', sandbox: 'gitspace-sandbox-acme', channel: 'gitspace-channel-acme' },
    buckets: { blobs: 'acme-blobs', channel: 'acme-channel' },
    sandbox: { image: IMAGE },
    channel: { endpoint: 'https://s3.example.com', accessKeyIdSecret: 'CHANNEL_KEY_ID', secretAccessKeySecret: 'CHANNEL_SECRET' },
    ...overrides,
  });
}

function metadataWith(resources: WorkerReleaseMetadata['resources']): WorkerReleaseMetadata {
  return { mainModule: 'worker.mjs', compatibilityDate: '2026-08-27', compatibilityFlags: [], durableObjects: [], resources, migrations: [] };
}

/** The top-level keys of `project` that bind `name`. */
function keysBinding(project: WranglerProject, name: string): string[] {
  return Object.entries(project)
    .filter(([key, value]) => key === 'vars' ? name in project.vars : JSON.stringify(value).includes(`"binding":"${name}"`))
    .map(([key]) => key);
}

const metadata = await workerMetadataFromWrangler(root);
const sandboxBase = await readWorkerBase(root, 'packages/sandbox-worker/wrangler.jsonc');
const channelBase = await readWorkerBase(root, 'packages/release-channel/wrangler.jsonc');
const registryImage: SandboxImage = { reference: IMAGE, dockerfile: null };
const account = accountProject(configOf(), { pin: PIN, metadata });
const sandbox = sandboxProject(configOf(), sandboxBase, registryImage);
const channel = channelProject(configOf(), channelBase);

describe('resource sources', () => {
  /** Where each source a release may name lands in the account's wrangler project; null is the platform's, unbound. */
  const WRANGLER_KEY: { readonly [S in ResourceSource]: keyof WranglerProject | null } = {
    'object-storage': 'r2_buckets',
    'object-storage-name': 'vars',
    artifacts: 'artifacts',
    'worker-loader': 'worker_loaders',
    'browser-rendering': 'browser',
    'workers-ai': 'ai',
    images: 'images',
    'tenant-id': 'vars',
    'account-id': 'vars',
    'root-public-key': 'vars',
    'provider-token': null,
    'platform-url': null,
    'platform-service': null,
    'application-url': 'vars',
    'transport-url': 'vars',
    'public-assets': 'assets',
    'release-channel': 'services',
    'account-domain': 'vars',
    'service-domain': 'vars',
    'mail-domain': null,
    'sandbox-service': 'services',
    literal: 'vars',
  };

  it.each(resourceSourceSchema.options)('%s binds under its wrangler key', source => {
    const project = accountProject(configOf(), { pin: PIN, metadata: metadataWith([{ name: 'PROBE', source, ...(source === 'literal' ? { value: 'probe' } : {}) }]) });
    const key = WRANGLER_KEY[source];
    expect(keysBinding(project, 'PROBE')).toEqual(key === null ? [] : [key]);
  });

  it('refuses a source this kit does not know', () => {
    expect(() => accountProject(configOf(), { pin: PIN, metadata: metadataWith([{ name: 'PROBE', source: 'quantum-storage' }]) })).toThrow(/PROBE: the release names resource source quantum-storage/);
  });

  it('binds every resource the checkout\'s account Worker declares', () => {
    const bound = new Set(Object.keys(account.vars));
    for (const key of ['r2_buckets', 'artifacts', 'worker_loaders', 'browser', 'ai', 'images', 'assets', 'services'] as const) {
      for (const resource of metadata.resources) if (keysBinding(account, resource.name).includes(key)) bound.add(resource.name);
    }
    const unbound = metadata.resources.filter(resource => !bound.has(resource.name)).map(resource => resource.name).sort();
    expect(unbound).toEqual(['INBOUND_MAIL_DOMAIN', 'PLATFORM_SERVICE', 'PLATFORM_TOKEN', 'PLATFORM_URL']);
  });
});

describe('the checkout\'s projects', () => {
  it.each<[string, () => unknown, unknown]>([
    ['SANDBOX is a service binding to the install\'s sandbox Worker', () => account.services?.find(entry => entry.binding === 'SANDBOX')?.service, 'gitspace-sandbox-acme'],
    ['RELEASE_CHANNEL binds the install\'s channel Worker', () => account.services?.find(entry => entry.binding === 'RELEASE_CHANNEL')?.service, 'gitspace-channel-acme'],
    ['ASSETS is the account Worker\'s own static assets, the Worker run first', () => account.assets, { directory: 'assets', binding: 'ASSETS', run_worker_first: true }],
    ['DEFAULT_ACCOUNT_RELEASE is the pin', () => account.vars.DEFAULT_ACCOUNT_RELEASE, PIN],
    ['ACCOUNT_ID is derived from the root public key', () => account.vars.ACCOUNT_ID, ACCOUNT_ID],
    ['AUTH_PUBLIC_KEY is the root public key', () => account.vars.AUTH_PUBLIC_KEY, ROOT_PUBLIC_KEY],
    ['TENANT_ID and RELAY_NAME are the handle', () => [account.vars.TENANT_ID, account.vars.RELAY_NAME], ['acme', 'acme']],
    ['ACCOUNT_URL and RELAY_URL follow the domains', () => [account.vars.ACCOUNT_URL, account.vars.RELAY_URL], ['https://acme.example.com', 'https://acme.example.net']],
    ['DATA and BLOBS are the blobs bucket', () => account.r2_buckets, [{ binding: 'BLOBS', bucket_name: 'acme-blobs' }, { binding: 'DATA', bucket_name: 'acme-blobs' }]],
    ['STORAGE_BUCKET names the blobs bucket', () => account.vars.STORAGE_BUCKET, 'acme-blobs'],
    ['ARTIFACTS defaults to gsp-<account id>', () => account.artifacts, [{ binding: 'ARTIFACTS', namespace: `gsp-${ACCOUNT_ID}` }]],
    ['ARTIFACTS takes the config\'s namespace', () => accountProject(configOf({ artifactsNamespace: 'acme-artifacts' }), { pin: PIN, metadata }).artifacts, [{ binding: 'ARTIFACTS', namespace: 'acme-artifacts' }]],
    ['every Durable Object class is bound', () => account.durable_objects?.bindings.map(binding => binding.class_name), metadata.durableObjects.map(binding => binding.className)],
    ['migrations are the account Worker\'s', () => account.migrations?.map(migration => migration.tag), metadata.migrations.map(migration => migration.tag)],
    ['config vars are added', () => accountProject(configOf({ vars: { COMPOSIO_REGION: 'eu' } }), { pin: PIN, metadata }).vars.COMPOSIO_REGION, 'eu'],
    ['CELL_OBJECT_KEYS is set for a runtime with Cell\'s key limit', () => accountProject(configOf({ cellObjectKeys: true }), { pin: PIN, metadata }).vars.CELL_OBJECT_KEYS, 'true'],
    ['CELL_OBJECT_KEYS is unset on any other', () => account.vars.CELL_OBJECT_KEYS, undefined],
    ['the sandbox\'s PROVIDER_ACCOUNT_ID is the derived account id', () => sandbox.vars.PROVIDER_ACCOUNT_ID, ACCOUNT_ID],
    ['the sandbox reports the release\'s image', () => sandbox.vars.PROVIDER_IMAGE, IMAGE],
    ['the sandbox runs one container of the configured image and size', () => sandbox.containers, [{ class_name: 'GitSpaceSandbox', image: IMAGE, instance_type: 'standard-1', max_instances: 20 }]],
    ['a built image is the project\'s own Dockerfile', () => sandboxProject(configOf(), sandboxBase, { reference: `localhost/gitspace-sandbox@sha256:${'d'.repeat(64)}`, dockerfile: 'FROM gitspace-sandbox:x\n' }).containers?.[0]?.image, './image/Dockerfile'],
    ['the sandbox and channel Workers have no routes', () => [sandbox.routes, channel.routes, sandbox.workers_dev, channel.workers_dev], [undefined, undefined, false, false]],
    ['CHANNEL is the install\'s channel bucket', () => channel.r2_buckets, [{ binding: 'CHANNEL', bucket_name: 'acme-channel' }]],
  ])('%s', (_name, actual, expected) => {
    expect(actual()).toEqual(expected);
  });

  it.each([['account', account], ['sandbox', sandbox], ['channel', channel]] as const)('the %s project names nothing PLATFORM_', (_role, project) => {
    expect(JSON.stringify(project)).not.toContain('PLATFORM_');
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['a config var the release binds', { vars: { ACCOUNT_ID: 'u-other' } }, /ACCOUNT_ID is bound twice/],
    ['a config var the kit binds', { vars: { DEFAULT_ACCOUNT_RELEASE: 'x' } }, /DEFAULT_ACCOUNT_RELEASE is bound twice/],
    ['the key limit as a config var beside its field', { cellObjectKeys: true, vars: { CELL_OBJECT_KEYS: 'true' } }, /CELL_OBJECT_KEYS is bound twice/],
    ['a secret the release binds as a var', { secrets: ['TENANT_ID'] }, /secret TENANT_ID is already a var/],
  ])('refuses %s', (_name, overrides, message) => {
    expect(() => accountProject(configOf(overrides), { pin: PIN, metadata })).toThrow(message);
  });
});

describe('domains and relay', () => {
  it.each<[string, Record<string, unknown>, string, string[]]>([
    ['two domains', {}, 'https://acme.example.net', ['acme.example.com', 'acme.example.net', '*--acme-srv.example.net/*']],
    ['one domain: the relay is <handle>-relay', { domains: ONE_DOMAIN }, 'https://acme-relay.example.com', ['acme.example.com', 'acme-relay.example.com', '*--acme-srv.example.com/*']],
    ['no hosted services', { hostedServices: false }, 'https://acme.example.net', ['acme.example.com', 'acme.example.net']],
  ])('%s', (_name, overrides, relay, patterns) => {
    const project = accountProject(configOf(overrides), { pin: PIN, metadata });
    expect(project.vars.RELAY_URL).toBe(relay);
    expect(project.routes?.map(route => route.pattern)).toEqual(patterns);
    expect(project.routes?.filter(route => 'custom_domain' in route).length).toBe(2);
  });

  it.each<[string, { account: string; service: string }]>([
    ['acme-relay', ONE_DOMAIN],
    ['ac--me', ONE_DOMAIN],
    ['api', TWO_DOMAINS],
    ['www', TWO_DOMAINS],
    ['a'.repeat(31), TWO_DOMAINS],
    ['Acme', TWO_DOMAINS],
  ])('refuses the handle %s', (handle, domains) => {
    expect(() => configOf({ handle, domains })).toThrow();
  });

  it('accepts a -relay handle on two domains', () => {
    expect(configOf({ handle: 'acme-relay' }).handle).toBe('acme-relay');
  });
});

describe('the config', () => {
  it.each<[string, Record<string, unknown>]>([
    ['a PLATFORM_ var', { vars: { PLATFORM_URL: 'https://platform.example.net' } }],
    ['a PLATFORM_ secret', { secrets: ['PLATFORM_TOKEN'] }],
    ['a sandbox script that is the account\'s', { scripts: { account: 'gs', sandbox: 'gs', channel: 'gs-channel' } }],
    ['a root public key that is not 32 bytes', { rootPublicKey: 'AAAA' }],
    ['a sandbox image by tag', { sandbox: { image: 'registry.example.com/gitspace/sandbox:latest' } }],
    ['a Dockerfile outside the checkout', { sandbox: { image: '../Dockerfile' } }],
    ['an unknown key', { suspended: true }],
  ])('refuses %s', (_name, overrides) => {
    expect(() => configOf(overrides)).toThrow();
  });

  it('defaults the sandbox to GitSpace\'s Dockerfile, standard-1 and 20 instances', () => {
    expect(configOf({ sandbox: {} }).sandbox).toEqual({ image: 'packages/sandbox-worker/Dockerfile', instanceType: 'standard-1', maxInstances: 20 });
  });
});

describe('writing the projects', () => {
  const commit = 'e'.repeat(40);
  const encoder = new TextEncoder();
  const directories: string[] = [];
  afterAll(async () => { for (const directory of directories) await rm(directory, { recursive: true, force: true }); });

  async function release(): Promise<DefaultReleaseBuild> {
    const main = new Bun.Transpiler({ define: { GITSPACE_WORKER_SHA: JSON.stringify(commit) } }).transformSync('import wasm from "./rregex.wasm"; const WORKER_VERSION = typeof GITSPACE_WORKER_SHA === "string" ? GITSPACE_WORKER_SHA : "dev"; export default { fetch() { return new Response(WORKER_VERSION + String(wasm)); } };');
    return buildDefaultRelease(commit, {
      verifyCommit: async () => commit,
      worker: async () => ({ commit, version: commit, metadata, modules: [{ name: 'worker.mjs', type: 'esm', content: encoder.encode(main) }, { name: 'rregex.wasm', type: 'wasm', content: Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]) }] }),
      frontend: async () => ({ commit, files: [{ path: 'index.html', bytes: encoder.encode('<html><head></head></html>'), contentType: 'text/html' }, { path: 'assets/app.js', bytes: encoder.encode('app'), contentType: 'text/javascript' }] }),
      image: async () => ({ commit, image: IMAGE, provenance: encoder.encode(JSON.stringify({ commit, image: IMAGE })) }),
    });
  }

  async function files(directory: string): Promise<string[]> {
    const entries = await readdir(directory, { recursive: true, withFileTypes: true });
    return entries.filter(entry => entry.isFile()).map(entry => relative(directory, join(entry.parentPath, entry.name))).sort();
  }

  it.each<[string, SandboxImage, string[]]>([
    ['a registry image', registryImage, []],
    ['a locally built image', { reference: `localhost/gitspace-sandbox@sha256:${'d'.repeat(64)}`, dockerfile: `FROM gitspace-sandbox:${commit}\n` }, ['sandbox/image/Dockerfile']],
  ])('writes three wrangler projects with %s', async (_name, image, imageFiles) => {
    const out = await mkdtemp(join(tmpdir(), 'install-projects-'));
    directories.push(out);
    const built = await release();
    const input = {
      config: configOf(), release: built,
      sandbox: { base: sandboxBase, image, modules: [{ name: 'worker.mjs', type: 'esm' as const, content: encoder.encode('export default {};') }] },
      channel: { base: channelBase, modules: [{ name: 'worker.mjs', type: 'esm' as const, content: encoder.encode('export default {};') }] },
    };
    const written = await writeWranglerProjects(out, input);
    expect(await files(out)).toEqual([
      'account/assets/__account/assets/app.js', 'account/assets/__account/index.html', 'account/worker/rregex.wasm', 'account/worker/worker.mjs', 'account/wrangler.jsonc',
      'channel/worker/worker.mjs', 'channel/wrangler.jsonc',
      ...imageFiles, 'sandbox/worker/worker.mjs', 'sandbox/wrangler.jsonc',
    ].sort());
    for (const role of ['account', 'sandbox', 'channel'] as const) expect(JSON.parse(await readFile(join(out, role, 'wrangler.jsonc'), 'utf8'))).toEqual(written.projects[role]);
    expect(written).toEqual(installProjects(input));
    expect(written.projects.account.main).toBe('worker/worker.mjs');
    expect(await Bun.file(join(out, 'account/worker/worker.mjs')).text()).toContain(commit);

    // The pin the account names is the one publishing this release to a channel returns.
    const objects = new Map<string, { bytes: Uint8Array; etag: string }>();
    let revision = 0;
    const storage: DefaultReleaseStorage = {
      async get(key) { return objects.get(key) ?? null; },
      async put(key, bytes, expected) { if ((objects.get(key)?.etag ?? null) !== expected) throw new Error('conflict'); objects.set(key, { bytes, etag: String(++revision) }); },
    };
    await publishDefaultRelease(built, storage);
    expect(written.projects.account.vars.DEFAULT_ACCOUNT_RELEASE).toBe(await publishToChannel(storage, storage, commit, 'install-1', new Date(0).toISOString()));
  });
});
