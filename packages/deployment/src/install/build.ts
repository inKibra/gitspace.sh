import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cloudImageReferenceSchema } from '@gitspace/protocol/cloud-image';
import { workspaceRevision } from '../builders.js';
import { checkoutReleaseBuilders } from '../default-release-cli.js';
import { buildDefaultRelease } from '../default-release.js';
import type { InstallConfig } from './config.js';
import { BUNDLED_MAIN_MODULE, PROJECT_FILE, readWorkerBase, writeWranglerProjects, type ModuleFile, type ProjectRole, type SandboxImage } from './wrangler-projects.js';

/**
 * `install-cli build`: from a clean GitSpace checkout and an install's config, writes into `out`
 * - `release/`: the default release of the checkout's commit, by object key, as `deploy` publishes it to the channel;
 * - `account/`, `sandbox/`, `channel/`: the three wrangler projects (`wrangler-projects.ts`);
 * - `install.json`: the commit, the release's pin and the sandbox image.
 * The account Worker is the release's own, so it reports the release's commit (`WORKER_VERSION`) and names the release
 * as its default (`DEFAULT_ACCOUNT_RELEASE`).
 */

export const INSTALL_BUILD_FILE = 'install.json';
export const RELEASE_DIR = 'release';
const SANDBOX_IMAGE_REPOSITORY = 'gitspace-sandbox';

export type InstallBuild = { commit: string; pin: string; image: string; projects: Record<ProjectRole, string> };

/** One of GitSpace's small Workers (sandbox, release channel) as one ES module, bundled as wrangler would bundle it.
 * Not `buildWorkerRelease`'s bundle: that one requires `node:module`, and the release channel runs without
 * `nodejs_compat`. */
async function bundleWorker(entrypoint: string): Promise<ModuleFile[]> {
  const result = await Bun.build({ entrypoints: [entrypoint], target: 'browser', format: 'esm', conditions: ['workerd', 'worker', 'browser'], external: ['cloudflare:*', 'node:*'] });
  if (!result.success) throw new AggregateError(result.logs, `Bundling ${entrypoint} failed`);
  const [output, ...others] = result.outputs;
  if (!output || others.length > 0) throw new Error(`${entrypoint} bundles to ${result.outputs.length} files, not one module`);
  return [{ name: BUNDLED_MAIN_MODULE, type: 'esm', content: new Uint8Array(await output.arrayBuffer()) }];
}

async function run(command: string[], cwd: string): Promise<string> {
  const child = Bun.spawn(command, { cwd, stdout: 'pipe', stderr: 'inherit' });
  const output = await new Response(child.stdout).text();
  if (await child.exited !== 0) throw new Error(`${command.slice(0, 2).join(' ')} failed`);
  return output.trim();
}

/** The sandbox image: a registry image as given; else the checkout's Dockerfile built here, its reference the local
 * image's id, and the sandbox project built `FROM` it so the deployed image is that build. */
async function sandboxImage(root: string, commit: string, image: string): Promise<SandboxImage> {
  if (cloudImageReferenceSchema.safeParse(image).success) return { reference: image, dockerfile: null };
  const tag = `${SANDBOX_IMAGE_REPOSITORY}:${commit}`;
  await run(['docker', 'build', '--platform', 'linux/amd64', '--label', `org.opencontainers.image.revision=${commit}`, '--file', join(root, image), '--tag', tag, root], root);
  const id = await run(['docker', 'image', 'inspect', '--format', '{{.Id}}', tag], root);
  return { reference: cloudImageReferenceSchema.parse(`localhost/${SANDBOX_IMAGE_REPOSITORY}@${id}`), dockerfile: `FROM ${tag}\n` };
}

export async function buildInstall(options: { root: string; config: InstallConfig; out: string }): Promise<InstallBuild> {
  const { root, config, out } = options;
  const revision = await workspaceRevision(root);
  if (revision.key !== revision.commit) throw new Error(`${root} has ${revision.uncommittedFiles} uncommitted files: an install is built from a clean checkout, so its account Worker reports the release's commit`);
  const commit = revision.commit;
  await mkdir(out, { recursive: true });
  if ((await readdir(out)).length !== 0) throw new Error(`${out} is not empty: build writes a new directory`);
  const temporary = await mkdtemp(join(tmpdir(), 'gitspace-install-'));
  try {
    const image = await sandboxImage(root, commit, config.sandbox.image);
    const release = await buildDefaultRelease(commit, {
      ...checkoutReleaseBuilders(root, commit, temporary),
      image: async () => ({ commit, image: image.reference, provenance: new TextEncoder().encode(JSON.stringify({ commit, image: image.reference, builder: image.dockerfile === null ? 'reference' : 'docker', source: config.sandbox.image })) }),
    });
    const [sandboxModules, channelModules, sandboxBase, channelBase] = await Promise.all([
      bundleWorker(join(root, 'packages/sandbox-worker/src/index.ts')),
      bundleWorker(join(root, 'packages/release-channel/src/index.ts')),
      readWorkerBase(root, 'packages/sandbox-worker/wrangler.jsonc'),
      readWorkerBase(root, 'packages/release-channel/wrangler.jsonc'),
    ]);
    const { pin } = await writeWranglerProjects(out, {
      config, release,
      sandbox: { base: sandboxBase, modules: sandboxModules, image },
      channel: { base: channelBase, modules: channelModules },
    });
    for (const [key, bytes] of release.objects) {
      const path = join(out, RELEASE_DIR, key);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes, { flag: 'wx' });
    }
    const built: InstallBuild = { commit, pin, image: image.reference, projects: { account: `account/${PROJECT_FILE}`, sandbox: `sandbox/${PROJECT_FILE}`, channel: `channel/${PROJECT_FILE}` } };
    await writeFile(join(out, INSTALL_BUILD_FILE), `${JSON.stringify(built, null, 2)}\n`, { flag: 'wx' });
    return built;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
