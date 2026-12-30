import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { defaultReleasePin } from '@gitspace/protocol/default-release';
import { releasePinSchema, resourceSourceSchema, workerManifestSchema, workerModuleKey, type ResourceSource, type WorkerReleaseMetadata } from '@gitspace/protocol/deployment';
import type { WorkerModule } from '@gitspace/protocol/worker-bundle';
import { stripJsonComments } from '../builders.js';
import { defaultObject, type DefaultReleaseBuild } from '../default-release.js';
import { installIdentity, type InstallConfig, type InstallIdentity } from './config.js';

/**
 * The three plain wrangler projects of a direct install, from a built release and the install's config: the account
 * Worker, its sandbox Worker and its release-channel Worker. Each is a directory holding `wrangler.jsonc`, its modules
 * under `worker/` (deployed as built: `no_bundle`) and, for the account, its static assets under `assets/`. `wrangler
 * deploy` deploys one on Cloudflare; Cell reads the same file (`fromWrangler`). Nothing here names GitSpace's platform.
 */

export const PROJECT_FILE = 'wrangler.jsonc';
export const PROJECT_ROLES = ['account', 'sandbox', 'channel'] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];
const MODULES_DIR = 'worker';
const ASSETS_DIR = 'assets';
/** Where the account Worker reads its own frontend in `ASSETS` (`application.ts` `bundledFrontendResponse`). */
const ACCOUNT_ASSETS_PREFIX = '__account';
/** The bundled entry module of the sandbox and channel Workers (`build.ts` `bundleWorker`). */
export const BUNDLED_MAIN_MODULE = 'worker.mjs';

type Route = { pattern: string; custom_domain: true } | { pattern: string; zone_name: string };
type Binding = { binding: string };
type Migration = { tag: string; new_sqlite_classes: string[]; deleted_classes?: string[] };
/** The wrangler configuration keys the kit writes (`wrangler/config-schema.json` `RawConfig`). */
export type WranglerProject = {
  name: string;
  main: string;
  no_bundle: true;
  find_additional_modules: true;
  rules: { type: 'ESModule' | 'CompiledWasm'; globs: string[]; fallthrough: false }[];
  compatibility_date: string;
  compatibility_flags: string[];
  workers_dev: false;
  preview_urls: false;
  observability: typeof OBSERVABILITY;
  vars: Record<string, string>;
  durable_objects?: { bindings: { name: string; class_name: string }[] };
  migrations?: Migration[];
  r2_buckets?: (Binding & { bucket_name: string })[];
  services?: (Binding & { service: string })[];
  artifacts?: (Binding & { namespace: string })[];
  worker_loaders?: Binding[];
  browser?: Binding;
  ai?: Binding;
  images?: Binding;
  assets?: { directory: string; binding: string; run_worker_first: true };
  containers?: { class_name: string; image: string; instance_type: string; max_instances: number }[];
  routes?: Route[];
};

/** As GitSpace's platform uploads an account (`platform/src/deployer.ts`). */
const OBSERVABILITY = { enabled: true, head_sampling_rate: 1, redact_query_string: true, logs: { enabled: true, invocation_logs: false, persist: true } } as const;
/** The only module kinds a release holds (`WorkerModule['type']`); the defaults behind them are never wanted. */
const MODULE_RULES: WranglerProject['rules'] = [{ type: 'ESModule', globs: ['**/*.mjs'], fallthrough: false }, { type: 'CompiledWasm', globs: ['**/*.wasm'], fallthrough: false }];

/** The parts of a GitSpace Worker's own `wrangler.jsonc` an install project keeps. */
export const workerBaseSchema = z.object({
  compatibility_date: z.string(),
  compatibility_flags: z.array(z.string()).default([]),
  durable_objects: z.object({ bindings: z.array(z.object({ name: z.string(), class_name: z.string() })) }).optional(),
  migrations: z.array(z.object({ tag: z.string(), new_sqlite_classes: z.array(z.string()).default([]), deleted_classes: z.array(z.string()).default([]) })).default([]),
  containers: z.array(z.object({ class_name: z.string() })).default([]),
  r2_buckets: z.array(z.object({ binding: z.string() })).default([]),
});
export type WorkerBase = z.infer<typeof workerBaseSchema>;

/** A GitSpace Worker's `wrangler.jsonc` in the checkout at `root`, by its path there. */
export async function readWorkerBase(root: string, path: string): Promise<WorkerBase> {
  return workerBaseSchema.parse(JSON.parse(stripJsonComments(await readFile(join(root, path), 'utf8'))));
}

/** The sandbox image: `reference` is what the release records and the sandbox reports (`PROVIDER_IMAGE`);
 * `dockerfile` is the one-line Dockerfile the project builds from a locally built image, or null for a registry image. */
export type SandboxImage = { reference: string; dockerfile: string | null };

function project(name: string, base: Pick<WorkerBase, 'compatibility_date' | 'compatibility_flags'>): WranglerProject {
  return {
    name, main: `${MODULES_DIR}/${BUNDLED_MAIN_MODULE}`, no_bundle: true, find_additional_modules: true, rules: MODULE_RULES,
    compatibility_date: base.compatibility_date, compatibility_flags: base.compatibility_flags,
    workers_dev: false, preview_urls: false, observability: OBSERVABILITY, vars: {},
  };
}

function migrations(base: { tag: string; newSqliteClasses: string[]; deletedClasses: string[] }[]): Migration[] {
  return base.map(migration => ({ tag: migration.tag, new_sqlite_classes: migration.newSqliteClasses, ...(migration.deletedClasses.length ? { deleted_classes: migration.deletedClasses } : {}) }));
}

function setVar(target: WranglerProject, name: string, value: string): void {
  if (name in target.vars) throw new Error(`${target.name}: ${name} is bound twice`);
  target.vars[name] = value;
}

function single<K extends 'browser' | 'ai' | 'images'>(target: WranglerProject, key: K, binding: string): void {
  if (target[key]) throw new Error(`${target.name}: a Worker has one ${key} binding, and ${binding} would be a second`);
  target[key] = { binding };
}

type Resource = WorkerReleaseMetadata['resources'][number];
type Install = { config: InstallConfig; identity: InstallIdentity };
/**
 * How the account binds each resource source a release may name: its wrangler key, or null for the platform's own
 * (`platform-url`, `platform-service`, `provider-token`), which a direct install leaves unbound so the account runs
 * under its direct host. Every source has an entry, so a source added to `resourceSourceSchema` is a type error here.
 */
const ACCOUNT_SOURCES: { readonly [S in ResourceSource]: ((target: WranglerProject, resource: Resource, install: Install) => void) | null } = {
  'object-storage': (target, resource, { config }) => { (target.r2_buckets ??= []).push({ binding: resource.name, bucket_name: config.buckets.blobs }); },
  'object-storage-name': (target, resource, { config }) => setVar(target, resource.name, config.buckets.blobs),
  artifacts: (target, resource, { identity }) => { (target.artifacts ??= []).push({ binding: resource.name, namespace: identity.artifactsNamespace }); },
  'worker-loader': (target, resource) => { (target.worker_loaders ??= []).push({ binding: resource.name }); },
  'browser-rendering': (target, resource) => single(target, 'browser', resource.name),
  'workers-ai': (target, resource) => single(target, 'ai', resource.name),
  images: (target, resource) => single(target, 'images', resource.name),
  'tenant-id': (target, resource, { config }) => setVar(target, resource.name, config.handle),
  'account-id': (target, resource, { identity }) => setVar(target, resource.name, identity.accountId),
  'root-public-key': (target, resource, { config }) => setVar(target, resource.name, config.rootPublicKey),
  'provider-token': null,
  'platform-url': null,
  'platform-service': null,
  'application-url': (target, resource, { identity }) => setVar(target, resource.name, identity.accountUrl),
  'transport-url': (target, resource, { identity }) => setVar(target, resource.name, identity.relayUrl),
  // The account's own static assets, its Worker run first: the account routes every request itself.
  'public-assets': (target, resource) => {
    if (target.assets) throw new Error(`${target.name}: a Worker has one assets binding, and ${resource.name} would be a second`);
    target.assets = { directory: ASSETS_DIR, binding: resource.name, run_worker_first: true };
  },
  'release-channel': (target, resource, { config }) => { (target.services ??= []).push({ binding: resource.name, service: config.scripts.channel }); },
  'account-domain': (target, resource, { config }) => setVar(target, resource.name, config.domains.account),
  'service-domain': (target, resource, { config }) => setVar(target, resource.name, config.domains.service),
  // The platform's teams share its mail domain; an install that receives mail sets its own, several with commas between.
  'mail-domain': null,
  'sandbox-service': (target, resource, { config }) => { (target.services ??= []).push({ binding: resource.name, service: config.scripts.sandbox }); },
  literal: (target, resource) => {
    if (resource.value === undefined) throw new Error(`${target.name}: literal ${resource.name} has no value`);
    setVar(target, resource.name, resource.value);
  },
};

/** The account Worker's project: the release's Worker, its declared resources bound by the install, and its routes. */
export function accountProject(config: InstallConfig, release: { pin: string; metadata: WorkerReleaseMetadata }): WranglerProject {
  const install = { config, identity: installIdentity(config) };
  const target = project(config.scripts.account, { compatibility_date: release.metadata.compatibilityDate, compatibility_flags: release.metadata.compatibilityFlags });
  target.main = `${MODULES_DIR}/${release.metadata.mainModule}`;
  target.durable_objects = { bindings: release.metadata.durableObjects.map(binding => ({ name: binding.name, class_name: binding.className })) };
  target.migrations = migrations(release.metadata.migrations);
  for (const resource of release.metadata.resources) {
    const source = resourceSourceSchema.safeParse(resource.source);
    // Unlike the platform, which skips a source from newer code: the kit and the release come from one checkout.
    if (!source.success) throw new Error(`${resource.name}: the release names resource source ${resource.source}, which this kit does not bind`);
    ACCOUNT_SOURCES[source.data]?.(target, resource, install);
  }
  setVar(target, 'DEFAULT_ACCOUNT_RELEASE', releasePinSchema.parse(release.pin));
  if (config.cellObjectKeys) setVar(target, 'CELL_OBJECT_KEYS', 'true');
  for (const [name, value] of Object.entries(config.vars)) setVar(target, name, value);
  for (const name of config.secrets) if (name in target.vars) throw new Error(`${target.name}: secret ${name} is already a var`);
  target.routes = [
    { pattern: install.identity.accountHostname, custom_domain: true },
    { pattern: install.identity.relayHostname, custom_domain: true },
    // Custom domains take no wildcard: hosted services are a zone route, with a proxied `*.<service domain>` DNS record.
    ...(config.hostedServices ? [{ pattern: `*--${config.handle}-srv.${config.domains.service}/*`, zone_name: config.domains.service }] : []),
  ];
  return target;
}

/** The sandbox Worker's project (`packages/sandbox-worker/wrangler.jsonc`): one tenant, one image, no routes. */
export function sandboxProject(config: InstallConfig, base: WorkerBase, image: SandboxImage): WranglerProject {
  const identity = installIdentity(config);
  const [container, ...others] = base.containers;
  if (!container || others.length > 0) throw new Error('The sandbox Worker declares one container class');
  const target = project(config.scripts.sandbox, base);
  if (base.durable_objects) target.durable_objects = { bindings: base.durable_objects.bindings };
  target.migrations = migrations(base.migrations.map(migration => ({ tag: migration.tag, newSqliteClasses: migration.new_sqlite_classes, deletedClasses: migration.deleted_classes })));
  target.containers = [{ class_name: container.class_name, image: image.dockerfile === null ? image.reference : './image/Dockerfile', instance_type: config.sandbox.instanceType, max_instances: config.sandbox.maxInstances }];
  // The sandbox refuses any account but this one (`x-gitspace-user-id`) and reports the image the release records.
  target.vars = { SANDBOX_HOSTNAME: identity.accountHostname, PROVIDER_ACCOUNT_ID: identity.accountId, PROVIDER_IMAGE: image.reference };
  return target;
}

/** The release-channel Worker's project (`packages/release-channel/wrangler.jsonc`) over the install's channel bucket. */
export function channelProject(config: InstallConfig, base: WorkerBase): WranglerProject {
  if (base.r2_buckets.length !== 1 || base.r2_buckets[0]?.binding !== 'CHANNEL') throw new Error('The release-channel Worker binds one bucket, CHANNEL');
  const target = project(config.scripts.channel, base);
  target.r2_buckets = [{ binding: 'CHANNEL', bucket_name: config.buckets.channel }];
  return target;
}

/** The pin of a built release: what `publishToChannel` returns for it, and what the account's deploy names. */
export function releasePinOf(release: DefaultReleaseBuild): string {
  const key = `defaults/releases/${release.manifest.commit}/manifest.json`;
  const bytes = release.objects.get(key);
  if (!bytes) throw new Error(`The release has no ${key}`);
  return defaultReleasePin(defaultObject(key, bytes));
}

export type InstallProjectsInput = {
  config: InstallConfig;
  release: DefaultReleaseBuild;
  sandbox: { base: WorkerBase; modules: ModuleFile[]; image: SandboxImage };
  channel: { base: WorkerBase; modules: ModuleFile[] };
};
export type InstallProjects = { pin: string; projects: Record<ProjectRole, WranglerProject> };

/** A Worker module as the project holds it: a file under `worker/`. */
export type ModuleFile = { name: string; type: WorkerModule['type']; content: Uint8Array };

/** The account Worker's modules and frontend files, as the release holds them. */
function accountFiles(release: DefaultReleaseBuild): { modules: ModuleFile[]; assets: { path: string; bytes: Uint8Array }[] } {
  const object = (key: string): Uint8Array => {
    const bytes = release.objects.get(key);
    if (!bytes) throw new Error(`The release has no ${key}`);
    return bytes;
  };
  if (!('manifest' in release.manifest.worker)) throw new Error('The release has a single-bundle Worker, which the kit does not deploy');
  const manifestKey = release.manifest.worker.manifest.key;
  const manifest = workerManifestSchema.parse(JSON.parse(new TextDecoder().decode(object(manifestKey))));
  return {
    modules: manifest.modules.map(module => ({ name: module.name, type: module.type, content: object(workerModuleKey(manifestKey, module.name)) })),
    assets: release.manifest.frontend.files.map(file => ({ path: file.path, bytes: object(file.key) })),
  };
}

/** The three projects for `input`, as `writeWranglerProjects` writes them. */
export function installProjects(input: InstallProjectsInput): InstallProjects {
  const pin = releasePinOf(input.release);
  const projects = {
    account: accountProject(input.config, { pin, metadata: input.release.manifest.worker.metadata }),
    sandbox: sandboxProject(input.config, input.sandbox.base, input.sandbox.image),
    channel: channelProject(input.config, input.channel.base),
  };
  for (const [role, written] of Object.entries(projects)) if (JSON.stringify(written).includes('PLATFORM_')) throw new Error(`The ${role} project names GitSpace's platform`);
  return { pin, projects };
}

async function writeModules(directory: string, modules: readonly ModuleFile[]): Promise<void> {
  for (const module of modules) {
    if (!(module.type === 'esm' ? /\.mjs$/u : /\.wasm$/u).test(module.name)) throw new Error(`Module ${module.name} is ${module.type}, which its file name must say (.mjs or .wasm)`);
    await writeFile(join(directory, MODULES_DIR, module.name), module.content, { flag: 'wx' });
  }
}

/** Writes `<out>/{account,sandbox,channel}/` (each a wrangler project) and returns them. `out` holds none of them yet. */
export async function writeWranglerProjects(out: string, input: InstallProjectsInput): Promise<InstallProjects> {
  const written = installProjects(input);
  const account = accountFiles(input.release);
  const files: Record<ProjectRole, ModuleFile[]> = { account: account.modules, sandbox: input.sandbox.modules, channel: input.channel.modules };
  for (const role of PROJECT_ROLES) {
    const directory = join(out, role);
    await mkdir(join(directory, MODULES_DIR), { recursive: true });
    await writeFile(join(directory, PROJECT_FILE), `${JSON.stringify(written.projects[role], null, 2)}\n`, { flag: 'wx' });
    await writeModules(directory, files[role]);
  }
  for (const asset of account.assets) {
    const path = join(out, 'account', ASSETS_DIR, ACCOUNT_ASSETS_PREFIX, asset.path);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, asset.bytes, { flag: 'wx' });
  }
  if (input.sandbox.image.dockerfile !== null) {
    await mkdir(join(out, 'sandbox', 'image'));
    await writeFile(join(out, 'sandbox', 'image', 'Dockerfile'), input.sandbox.image.dockerfile, { flag: 'wx' });
  }
  return written;
}
