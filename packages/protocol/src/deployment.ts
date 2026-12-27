import { isReservedAccountLabel } from '@gitspace/protocol-environment/domains';
import { z } from 'zod';

/**
 * Releases: GitSpace built from a workspace (or from our channel) as three
 * independently selectable bundles - tenant worker, machine, and account
 * frontend - stored in the tenant's data bucket and described by one
 * record. "Launch into" points the tenant's `desired` at a release; the
 * platform swaps the worker, machines converge on complete host bundles,
 * and the frontend is served by hash. The platform never interprets a bundle;
 * the tenant never uploads its own script.
 */

const idSchema = z.string().min(1).max(160);
const hashSchema = z.templateLiteral(['sha256:', z.string().regex(/^[a-f0-9]{64}$/u)]);

export const tenantIdSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u)
  .refine((name) => !isReservedAccountLabel(name), 'Tenant name is reserved for GitSpace\'s own hosts or the release channel');

export const releaseTargetSchema = z.enum(['worker', 'machine', 'frontend']);
export type ReleaseTarget = z.infer<typeof releaseTargetSchema>;

export const releaseArtifactSchema = z.object({
  /** Object key; the worker and executable targets point to an authenticated manifest, frontend to a tree prefix. */
  key: z.string().min(1).max(2_048),
  hash: hashSchema,
  /** Bytes of the referenced object (the manifest for the worker and executables); total bytes for the frontend tree. */
  size: z.number().int().nonnegative(),
});
export type ReleaseArtifact = z.infer<typeof releaseArtifactSchema>;

const workerModuleNameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/u);
const WORKER_MODULE_MAX_BYTES = 32 * 1024 * 1024;
const WORKER_GRAPH_MAX_BYTES = 48 * 1024 * 1024;
/** A split build emits one module for each dynamic-import target and each set of modules they share. */
const WORKER_MANIFEST_MAX_MODULES = 256;

/** What the account answers while one of its objects still runs the release before. The same request succeeds a little
 * later. */
export const RELEASE_UPDATING = 'GitSpace is finishing an update. Try again in a minute.';
/** A Worker release's inventory: each module is its own object (`workerModuleKey`), pinned here by size and digest. */
export const WORKER_MANIFEST_FILE = 'worker.manifest.json';
export const workerManifestSchema = z.object({
  version: z.literal(2),
  mainModule: workerModuleNameSchema,
  modules: z.array(z.object({
    name: workerModuleNameSchema,
    type: z.enum(['esm', 'wasm']),
    size: z.number().int().nonnegative().max(WORKER_MODULE_MAX_BYTES),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  }).strict()).min(1).max(WORKER_MANIFEST_MAX_MODULES),
}).strict().superRefine((manifest, context) => {
  const names = new Set<string>();
  for (const module of manifest.modules) {
    if (names.has(module.name)) context.addIssue({ code: 'custom', message: `Duplicate worker module ${module.name}` });
    names.add(module.name);
  }
  if (manifest.modules.reduce((bytes, module) => bytes + module.size, 0) > WORKER_GRAPH_MAX_BYTES) context.addIssue({ code: 'custom', message: 'Worker module graph exceeds its size limit' });
  if (!manifest.modules.some(module => module.name === manifest.mainModule && module.type === 'esm')) context.addIssue({ code: 'custom', message: 'Worker manifest has no declared main module' });
});
export type WorkerManifest = z.infer<typeof workerManifestSchema>;

/** Modules sit beside their manifest: `<dir>/worker.manifest.json` names `<dir>/worker/<module>`. */
export function workerModuleKey(manifestKey: string, name: string): string {
  return `${manifestKey.slice(0, -WORKER_MANIFEST_FILE.length)}worker/${name}`;
}

/**
 * LEGACY(single-bundle releases): every module base64-encoded in one JSON document. Read only by the platform for
 * deploy requests and stored releases from before module releases; delete with `legacyPlatformDeployRequestSchema`.
 */
export const workerBundleSchema = z.object({
  version: z.literal(1),
  modules: z.array(z.object({
    name: workerModuleNameSchema,
    type: z.enum(['esm', 'wasm']),
    hash: hashSchema,
    bytes: z.number().int().nonnegative().max(WORKER_MODULE_MAX_BYTES),
    base64: z.string().max(44 * 1024 * 1024),
  }).strict()).min(1).max(64),
}).strict();

/** Worker metadata the platform needs to upload the worker; derived from the workspace's wrangler config. */
/** The resource sources this code binds. A release names only these when it is built. `sandbox-service` is a direct
 * install's own sandbox Worker: only the install kit binds it, and GitSpace's platform deployer skips it as unknown. */
export const resourceSourceSchema = z.enum(['object-storage', 'object-storage-name', 'artifacts', 'worker-loader', 'browser-rendering', 'workers-ai', 'images', 'tenant-id', 'account-id', 'root-public-key', 'provider-token', 'platform-url', 'platform-service', 'application-url', 'transport-url', 'public-assets', 'release-channel', 'account-domain', 'service-domain', 'sandbox-service', 'literal']);
export type ResourceSource = z.infer<typeof resourceSourceSchema>;

export const workerReleaseMetadataSchema = z.object({
  mainModule: z.string().min(1).max(160),
  compatibilityDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
  compatibilityFlags: z.array(z.string().min(1).max(80)).max(32),
  durableObjects: z.array(z.object({ name: idSchema, className: idSchema })).max(64),
  resources: z.array(z.object({
    name: idSchema,
    /** A source this code knows (`resourceSourceSchema`) or, in a release built by newer code, one it does not: a
     * deployer skips those rather than refusing the release. */
    source: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
    value: z.string().max(4096).optional(),
  })).max(64),
  /** Ordered migration tags; the platform applies only the ones after the tenant's current tag. */
  migrations: z.array(z.object({ tag: idSchema, newSqliteClasses: z.array(idSchema).max(32), deletedClasses: z.array(idSchema).max(32).default([]) })).max(64),
}).superRefine((metadata, context) => {
  const names = new Set<string>();
  for (const binding of [...metadata.durableObjects, ...metadata.resources]) {
    if (names.has(binding.name)) context.addIssue({ code: 'custom', message: `Duplicate provider binding ${binding.name}` });
    names.add(binding.name);
  }
  for (const resource of metadata.resources) {
    if (resource.source === 'literal' && resource.value === undefined) context.addIssue({ code: 'custom', message: `Literal provider binding ${resource.name} requires a value` });
  }
});

const executableFilePathSchema = z.string().min(1).max(2_048).refine(
  (path) => !/[\\:\0]/u.test(path) && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
  'Executable artifact paths must be relative POSIX paths without traversal',
);

/** Fits below the 64 MiB signed application-object limit, including transport overhead. */
export const EXECUTABLE_CHUNK_BYTES = 32 * 1024 * 1024;

/** Native generations are host-specific, including libc (Linux) or Darwin kernel ABI. */
export const nativeAbiSchema = z.object({
  platform: z.enum(['linux', 'darwin']),
  arch: z.enum(['x64', 'arm64']),
  minimumVersion: z.string().regex(/^\d+\.\d+(?:\.\d+)?$/u),
}).strict();
export type NativeAbi = z.infer<typeof nativeAbiSchema>;

/** Authenticated host-specific payload: the complete machine files. */
export const executableArtifactManifestSchema = z.object({
  version: z.literal(1),
  target: z.literal('machine'),
  /** Absent on legacy artifacts, which cannot execute profile-managed inference. */
  inferenceVersion: z.literal(1).optional(),
  entrypoint: z.literal('machine.js'),
  compatibility: z.object({
    platform: z.enum(['linux', 'darwin', 'win32']),
    arch: z.enum(['x64', 'arm64']),
    bunVersion: z.string().min(1).max(80),
    protocolVersion: z.literal(1),
    /** Older manifests predate native dependency selection. New builders always record this. */
    nativeAbi: nativeAbiSchema.optional(),
  }),
  treeHash: hashSchema,
  files: z.array(z.object({
    path: executableFilePathSchema,
    hash: hashSchema,
    size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    mode: z.union([z.literal(0o644), z.literal(0o755)]),
    chunks: z.array(z.object({
      key: z.string().regex(/^objects\/sha256\/[a-f0-9]{64}$/u),
      hash: hashSchema,
      size: z.number().int().nonnegative().max(EXECUTABLE_CHUNK_BYTES),
    })).min(1),
  })).min(1),
}).superRefine((manifest, context) => {
  const paths = new Set<string>();
  for (const file of manifest.files) {
    if (paths.has(file.path)) context.addIssue({ code: 'custom', message: `Duplicate executable file ${file.path}` });
    paths.add(file.path);
    if (file.chunks.reduce((size, chunk) => size + chunk.size, 0) !== file.size) {
      context.addIssue({ code: 'custom', message: `File ${file.path} chunk sizes differ from file size` });
    }
    if (file.chunks.length !== Math.max(1, Math.ceil(file.size / EXECUTABLE_CHUNK_BYTES))
      || file.chunks.some((chunk, index) => chunk.size !== Math.min(EXECUTABLE_CHUNK_BYTES, file.size - index * EXECUTABLE_CHUNK_BYTES))) {
      context.addIssue({ code: 'custom', message: `File ${file.path} has noncanonical chunk boundaries` });
    }
    for (const chunk of file.chunks) {
      if (chunk.key !== `objects/sha256/${chunk.hash.slice(7)}`) {
        context.addIssue({ code: 'custom', message: `File ${file.path} has a non-content-addressed chunk key` });
      }
    }
  }
  if (!paths.has(manifest.entrypoint)) {
    context.addIssue({ code: 'custom', message: 'Executable manifest must contain its target entrypoint' });
  }
});
export type ExecutableArtifactManifest = z.infer<typeof executableArtifactManifestSchema>;
export type WorkerReleaseMetadata = z.infer<typeof workerReleaseMetadataSchema>;

/** A target's state for one release. `skipped`: never launched to that target, where a staged release starts;
 * `pending`: launched, its outcome not yet known; `applied` and `failed`: the outcome. Machines parse release records, so
 * a value outside these four would stop a machine on an older release following releases. */
export const releaseStatusSchema = z.enum(['pending', 'applied', 'failed', 'skipped']);
export type ReleaseStatus = z.infer<typeof releaseStatusSchema>;

const commitSchema = z.string().regex(/^[a-f0-9]{40}$/u);
/** A published release: `<commit>:<SHA-256 of that commit's manifest.json>`. The commit locates the manifest in the
 * channel, the hash proves its bytes, and the manifest pins every file. */
export const releasePinSchema = z.string().regex(/^[a-f0-9]{40}:[a-f0-9]{64}$/u);
/** Where a release came from: a workspace checkout at its branch commit plus uncommitted files (unknown for releases
 * recorded before counts were kept), a clean commit of the GitSpace project's repository (no branch for releases
 * recorded before branches were kept), or a release GitHub published to the channel, used by reference. */
export const releaseSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('workspace'), workspaceId: idSchema, commit: commitSchema, uncommittedFiles: z.number().int().nonnegative().nullable() }).strict(),
  z.object({ kind: z.literal('canonical'), repository: z.string().min(1), branch: z.string().min(1).nullable(), commit: commitSchema }).strict(),
  /** `tag` is null for a release published before tags named releases. */
  z.object({ kind: z.literal('release'), tag: z.string().min(1).max(160).nullable(), pin: releasePinSchema }).strict(),
]);
export type ReleaseSource = z.infer<typeof releaseSourceSchema>;
/** What a launch applies: a workspace checkout or a commit of the GitSpace project's repository and branch, built on a
 * machine; or a release the account already holds (Back to default, a published release), applied by the account. */
export const launchSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('workspace'), workspaceId: idSchema }).strict(),
  z.object({ kind: z.literal('canonical'), repository: z.string().min(1), branch: z.string().min(1), commit: commitSchema }).strict(),
  z.object({ kind: z.literal('release'), sha: idSchema }).strict(),
]);
export type LaunchSource = z.infer<typeof launchSourceSchema>;
/** The head of the GitSpace project's base branch, as the account last read it from the project's repository. */
export const canonicalHeadSchema = z.object({ repository: z.string().min(1), branch: z.string().min(1), commit: commitSchema, checkedAt: z.string().datetime() }).strict();
export type CanonicalHead = z.infer<typeof canonicalHeadSchema>;
export const releaseRecordSchema = z.object({
  /** The release key: a commit (canonical or published), or a workspace commit with `-dirty.<fingerprint>` for
   * uncommitted changes. */
  sha: z.string().min(1).max(160),
  label: z.string().min(1).max(160),
  /** Null only for releases recorded before sources were kept whose origin cannot be derived. */
  source: releaseSourceSchema.nullable(),
  builtBy: idSchema,
  createdAt: z.string().datetime(),
  /** Capability of every included target, not inferred from a tenant's current selection. */
  inferenceVersion: z.literal(1).optional(),
  artifacts: z.object({
    worker: releaseArtifactSchema.nullable(),
    machine: releaseArtifactSchema.nullable(),
    frontend: releaseArtifactSchema.nullable(),
    /** The portable machine release built with the machine (`portable.manifest.json`, see `machine-release`); absent
     * on releases built before it and from source trees that cannot build one. */
    portable: releaseArtifactSchema.optional(),
  }),
  worker: workerReleaseMetadataSchema.nullable(),
  status: z.object({
    worker: releaseStatusSchema,
    frontend: releaseStatusSchema,
    machines: z.record(idSchema, releaseStatusSchema),
  }),
  /** Why the release itself failed (staging, the Worker); a machine's failure is its own, in `machineErrors`. */
  error: z.string().max(4_096).nullable(),
  /** Each machine's reason it failed to apply the release, until it applies it. */
  machineErrors: z.record(idSchema, z.string().max(4_096)).optional(),
  /** When a launch last selected this release for machines. Each launch asks the machines that failed it to try again:
   * a failure a machine recorded before it belongs to an earlier launch and is not reported again. */
  machineLaunchedAt: z.string().datetime().optional(),
  /** Worker startup (parse and global scope) in milliseconds, as Cloudflare measured it at this release's last upload;
   * null when Cloudflare did not report it, absent until a platform that reads it uploads the release. */
  startupTimeMs: z.number().nonnegative().nullable().optional(),
  /** Set from `startupTimeMs` (`workerStartupWarning`) when the Worker starts close to Cloudflare's limit. */
  startupWarning: z.string().max(4_096).nullable().optional(),
});
export type ReleaseRecord = z.infer<typeof releaseRecordSchema>;

/** Cloudflare refuses a Worker upload whose startup (parse and global scope) exceeds this (`10021`). */
export const WORKER_STARTUP_LIMIT_MS = 1_000;
/** A Worker release whose startup reaches this is close enough to the limit that a slower upload may be refused. */
export const WORKER_STARTUP_WARNING_MS = 700;

/** The warning a Worker startup of `startupTimeMs` carries; null below `WORKER_STARTUP_WARNING_MS` or when unmeasured. */
export function workerStartupWarning(startupTimeMs: number | null): string | null {
  if (startupTimeMs === null || startupTimeMs < WORKER_STARTUP_WARNING_MS) return null;
  return `Worker startup took ${startupTimeMs} ms at upload; Cloudflare refuses a Worker whose startup exceeds ${WORKER_STARTUP_LIMIT_MS} ms`;
}

export const stageReleaseInputSchema = releaseRecordSchema.pick({ sha: true, label: true, source: true, worker: true, inferenceVersion: true }).extend({
  artifacts: releaseRecordSchema.shape.artifacts.strict(),
}).strict();
export type StageReleaseInput = z.infer<typeof stageReleaseInputSchema>;

/** Independently selected release for each target; null follows the account's default release. */
export const tenantDesiredSchema = z.object({
  worker: idSchema.nullable(),
  machine: idSchema.nullable(),
  frontend: idSchema.nullable(),
  updatedAt: z.string().datetime(),
});
export type TenantDesired = z.infer<typeof tenantDesiredSchema>;

/** Native executor protocol, independent of relay framing and cloud inference. */
export const MACHINE_EXECUTION_PROTOCOL_VERSION = 1;
export const machineNativePlatformSchema = z.enum(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']);
/** How long a machine update waits for long operations. Busy checkouts can keep some work running at every moment, and
 * a copy or an attach cut short continues in the next process, so past this the update goes ahead. */
export const UPDATE_HOLD_LIMIT_MS = 30 * 60_000;
/** `features`: what the machine's executor supports beyond the protocol version, such as `repositories` (it checks out
 * workspaces whose repositories sit in subfolders). Free strings, so a cloud older than a feature keeps parsing the
 * report. `waiting`: the release whose update waits for work on the machine to end, and since when. Each is absent from
 * machines that predate it. */
export const machineProtocolInputSchema = z.object({
  version: z.number().int().positive().nullable(),
  blocker: z.string().max(4_096).nullable().optional(),
  platform: machineNativePlatformSchema.nullable().optional(),
  features: z.array(z.string().min(1).max(64)).max(32).optional(),
  waiting: z.object({ sha: idSchema, since: z.string().datetime() }).optional(),
});
/** The feature of a machine that commits an agent command's work as its turn's people: the dispatch's `principal` as
 * author, GitSpace as committer, `Co-authored-by` and `GitSpace-Conversation` trailers. The cloud sends those fields only
 * to an attachment whose machine reports it. */
export const COMMIT_ATTRIBUTION_FEATURE = 'commit-attribution';
/** The feature of a machine that runs an agent command with its holder's GitHub, else the team's (TEAMS-DESIGN §11):
 * for a dispatch with `github: { mode: 'person' }` it asks the account for a token by the dispatch's attempt, sets
 * `GH_TOKEN` to it and, through `GIT_CONFIG_*`, makes the command's only github.com credential helper one that asks by
 * the attempt too. When the account answers no token (no personal token, and no installation covers the repository) the
 * command keeps its checkout's environment. The cloud sends `github` only to an attachment whose machine reports it;
 * any other keeps its checkout's helper and the App's installation tokens. */
export const PERSON_GITHUB_FEATURE = 'person-github';
/** The feature of a machine that runs an agent command in its person's cleared shells (TEAMS-DESIGN §12): for a
 * dispatch with `shells` it asks the account for those shells' values by the dispatch's attempt, adds them to that
 * command's environment only, and redacts them from its output. The cloud sends `shells` only to an attachment whose
 * machine reports it, and opens no shell in a workspace none of whose machines does. */
export const SECRET_SHELL_FEATURE = 'secret-shell';
/** The feature of a machine that hosts the MCP servers pinned to it (TEAMS-DESIGN §13): it answers `/runtime/mcp`
 * through its relay for a workspace on any machine, or on none. A call carries only its id; the machine claims the call
 * from the account (`runtime.mcp.call`) before it runs the server. The cloud sends a pinned server's calls to a host
 * that reports it; any other runs them only on a checkout of the calling workspace there, as before. */
export const MCP_HOST_FEATURE = 'mcp-host';
/** The feature of a machine that tests a server before it is saved (`mcp.connections.test`): it answers
 * `/runtime/mcp/test` through its relay, claiming the draft from the account (`runtime.mcp.test`) by the request's id,
 * then starts it and lists its tools. The cloud tests only on a machine that reports it. */
export const MCP_TEST_FEATURE = 'mcp-test';
/** The feature of a machine that applies the project's current saved Environment revision's `terminal` to agent
 * commands, hub terminals and services (`project.environment.revision`), and reads the checkout's
 * `.gitspace/bundle.json` only for a project with no saved revision. A machine without it reads the file always, so a
 * repository keeps `.gitspace/` until its machines report it. */
export const PROJECT_ENVIRONMENT_FEATURE = 'project-environment';
/** The feature of a machine that starts a pinned MCP server with the values its draft binds `{source:'machine'}`, read
 * from its own store (`~/.gitspace/mcp/<connectionId>.env`, set with `gitspace machine mcp env set`). The account saves
 * such a draft only for a machine that reports it, and the Add-server wizard offers "On this machine" only there. */
export const MCP_MACHINE_ENV_FEATURE = 'mcp-machine-env';
/** The feature of a machine that runs an approved script by name (TEAMS-DESIGN §14, `script` dispatches): it hashes
 * the body again and refuses one that differs from the approved version's, pulls the run's secrets by the dispatch's
 * attempt (`runtime.script.secrets`) into that one process, and redacts them from its output. The cloud runs approved
 * scripts only on a machine that reports it. */
export const APPROVED_SCRIPTS_FEATURE = 'approved-scripts';
/** The feature of a machine that lets an approved script ask a person while it runs (ENVIRONMENT-DESIGN §5): the run
 * gets a `gitspace` command first on its `PATH` that only asks the prompts its version declares, over a private socket,
 * and the account's answer comes back through the relay (`/runtime/script-input`) to that one process. The cloud runs a
 * version that declares prompts only on a machine that reports it. */
export const SCRIPT_PROMPTS_FEATURE = 'script-prompts';
/** The feature of a machine that checks the files of the working copy an approved version runs: a `script` dispatch names
 * each with its hash, and one that no longer holds what was approved refuses the run before its secrets are pulled. The
 * cloud runs a version that names files only on a machine that reports it. */
export const SCRIPT_FILES_FEATURE = 'approved-script-files';
/** What this build of the machine reports in `features`. `repositories`: its acquisition checks out each of a
 * workspace's repositories in its folder, so it takes workspaces whose layout needs it (`layoutNeeds`). */
export const MACHINE_FEATURES: readonly string[] = ['repositories', COMMIT_ATTRIBUTION_FEATURE, PERSON_GITHUB_FEATURE, SECRET_SHELL_FEATURE, MCP_HOST_FEATURE, MCP_TEST_FEATURE, PROJECT_ENVIRONMENT_FEATURE, MCP_MACHINE_ENV_FEATURE, APPROVED_SCRIPTS_FEATURE, SCRIPT_PROMPTS_FEATURE, SCRIPT_FILES_FEATURE];
/** What keeps a workspace's commands on a machine to their own workspace (#173), as the machine reports it:
 * - `full`: its files, the programs it can see and the services it can reach are its own and the system's;
 * - `partial`: the same for files and services, with the gaps `commandSandboxDetail` names;
 * - `restricted`: `partial`, because the computer's system keeps the rest from GitSpace until its administrator runs
 *   `ALLOW_FULL_SANDBOX`;
 * - `none`: the computer can apply no sandbox, and commands run as the machine's user;
 * - `off`: an Owner or Admin turned it off;
 * - `untried`: off on a Mac, where nobody chose a setting;
 * - `refused`: the computer can't apply the whole of it, and the machine is set to refuse commands without that;
 * - `lost`: the computer applied one before, or could if GitSpace were started elsewhere, and can't now: commands are
 *   refused until it can again or an Owner or Admin turns it off.
 * - `earlier`: programs it started before its sandbox applied, or by rules that keep in less, still run; it is ending
 *   them (`reportedOutside`, `reportedDocker`);
 * - `restart`: `full`, but it ran without a sandbox since the computer started: what was made then to go unnoticed can
 *   still run outside.
 * The machine reports it in `features` as `command-sandbox:<value>`, after its build's `MACHINE_FEATURES`. */
export const COMMAND_SANDBOX_REPORTS = ['full', 'partial', 'restricted', 'none', 'off', 'untried', 'refused', 'lost', 'earlier', 'restart'] as const;
/** What an administrator of the computer runs there, once, to make a `restricted` sandbox `full`. */
export const ALLOW_FULL_SANDBOX = 'gitspace machine allow-full-sandbox';
export type CommandSandboxReport = (typeof COMMAND_SANDBOX_REPORTS)[number];
const COMMAND_SANDBOX_FEATURE = 'command-sandbox:';
export function commandSandboxFeature(sandbox: CommandSandboxReport): string {
  return `${COMMAND_SANDBOX_FEATURE}${sandbox}`;
}
/** `value` as a command sandbox; null when it names none. A release that only measured what the kernel offers reported
 * that (`landlock-abi-7`, `seatbelt`, `unavailable`) and applied nothing: `none`. */
export function parseCommandSandbox(value: string): CommandSandboxReport | null {
  if (value === 'seatbelt' || value === 'unavailable' || /^landlock-abi-\d{1,4}$/u.test(value)) return 'none';
  return COMMAND_SANDBOX_REPORTS.find(report => report === value) ?? null;
}
/** The command sandbox a machine's `features` report; null from a machine that reports none. */
export function reportedCommandSandbox(features: readonly string[]): CommandSandboxReport | null {
  for (const feature of features) if (feature.startsWith(COMMAND_SANDBOX_FEATURE)) return parseCommandSandbox(feature.slice(COMMAND_SANDBOX_FEATURE.length));
  return null;
}
/** How many workspaces' programs and projects' Docker a machine names, of those outside or, when there are none, of those
 * by older rules: its features have an end. */
export const PROGRAMS_NAMED_MAX = 12;
/** `<kind>:<id><counts>`. An id too long to report is `?`, which nothing is named. */
function programsFeature(kind: string, id: string, counts = ''): string {
  const feature = `${kind}:${id}${counts}`;
  return feature.length <= 64 ? feature : `${kind}:?${counts}`;
}
/** How many programs of a workspace a machine still runs outside its sandbox, or by rules that keep in less. */
export interface WorkspaceOutside { workspaceId: string; programs: number }
/** Beside `command-sandbox:earlier`. */
export function outsideFeature({ workspaceId, programs }: WorkspaceOutside): string { return programsFeature('outside', workspaceId, `=${programs}`); }
export function reportedOutside(features: readonly string[]): WorkspaceOutside[] {
  return features.flatMap(feature => {
    const [, workspaceId, programs] = /^outside:(.+)=(\d+)$/u.exec(feature) ?? [];
    return workspaceId === undefined ? [] : [{ workspaceId, programs: Number(programs) }];
  });
}
/** What of a workspace goes on by the rules of an earlier release, which keep in as much: services, terminals, and other
 * programs an agent started. */
export interface WorkspaceOlder { workspaceId: string; services: number; terminals: number; others: number }
export function olderFeature({ workspaceId, services, terminals, others }: WorkspaceOlder): string { return programsFeature('older', workspaceId, `=${services}.${terminals}.${others}`); }
export function reportedOlder(features: readonly string[]): WorkspaceOlder[] {
  return features.flatMap(feature => {
    const [, workspaceId, services, terminals, others] = /^older:(.+)=(\d+)\.(\d+)\.(\d+)$/u.exec(feature) ?? [];
    return workspaceId === undefined ? [] : [{ workspaceId, services: Number(services), terminals: Number(terminals), others: Number(others) }];
  });
}
/** The same of projects' Docker. */
export function outsideDockerFeature(projectId: string): string { return programsFeature('outside-docker', projectId); }
export function olderDockerFeature(projectId: string): string { return programsFeature('older-docker', projectId); }
/** The projects whose Docker is `outside`, or `older`. */
export function reportedDocker(features: readonly string[], kind: 'outside' | 'older'): string[] {
  return features.flatMap(feature => feature.startsWith(`${kind}-docker:`) ? [feature.slice(kind.length + '-docker:'.length)] : []);
}
/** A command sandbox as a person reads it. `shared`: on a team machine, where any project's work can run. */
export function commandSandboxLabel(sandbox: CommandSandboxReport | null, shared = false): string {
  switch (sandbox) {
    case null: return 'Unknown';
    case 'full': return 'Full';
    case 'partial':
    case 'restricted': return shared ? 'Not enough for several projects' : 'Partial';
    case 'none': return 'Not sandboxed';
    case 'off':
    case 'untried': return 'Off';
    case 'refused': return 'Commands refused';
    case 'lost': return 'Commands stopped';
    case 'earlier': return 'Not everything is inside yet';
    case 'restart': return 'Full once this computer restarts';
  }
}
const PARTIAL_DETAIL = 'Commands can’t reach other projects’ files, logins or GitSpace’s keys. They can still see other programs’ command lines and whether a file exists, and open the same user’s other terminals and shared memory.';
/** What the label means for the people whose work is on the machine. `manages`: the reader may change the setting. */
export function commandSandboxDetail(sandbox: CommandSandboxReport | null, shared = false, manages = false): string {
  const short = shared ? ' Keep this machine to one project until it says Full.' : '';
  switch (sandbox) {
    case 'untried': return `Not tried on a Mac yet; ${manages ? 'you' : 'an Owner or Admin'} can turn it on. Until then, commands in any workspace can read and change every project, login and key here.`;
    case null: return 'This machine doesn’t say whether it keeps projects apart. Treat it as not sandboxed.';
    case 'full': return 'Commands in one workspace can’t reach other projects, logins or GitSpace’s keys on this machine.';
    case 'partial': return `${PARTIAL_DETAIL}${short}`;
    case 'restricted': return `${PARTIAL_DETAIL}${short} An administrator of the computer makes it Full once, by running this there: ${ALLOW_FULL_SANDBOX}`;
    case 'none': return 'This computer can’t keep projects apart: commands in any workspace can read and change every project, login and key here. Updating GitSpace there, or its system, may allow it.';
    case 'off': return 'An Owner or Admin turned the sandbox off: commands in any workspace can read and change every project, login and key here.';
    case 'refused': return `This computer can’t apply the whole sandbox, and an Owner or Admin set it to run no commands without it. On Ubuntu this may allow it, run there once by an administrator of the computer: ${ALLOW_FULL_SANDBOX}`;
    case 'lost': return 'This computer can keep projects apart, but not as GitSpace runs now, so it runs no commands. Restart GitSpace there from an ordinary terminal, not from inside another sandbox. If a system update changed it, an Owner or Admin can turn the sandbox off.';
    case 'earlier': return 'New commands run in the sandbox. Programs GitSpace started before it applied, or before it got stricter, still run without that and may reach other projects. GitSpace ends them once running commands are done, within a minute, and starts declared services and projects’ Docker again.';
    case 'restart': return `Commands run in the whole sandbox. This machine ran without one since the computer last started, and a program somebody hid then could still run outside. Restarting the computer ends it (WSL: run wsl --shutdown in Windows).${short}`;
  }
}
/** Whether people should be warned: commands here run with nothing around them, or stopped running, or programs from
 * before still run outside, or, on a team machine (`shared`), with less around them than keeping projects apart takes.
 * A person's own Mac whose sandbox nobody turned on is no reason to. */
export function commandSandboxWarns(sandbox: CommandSandboxReport | null, shared = false): boolean {
  return sandbox === 'none' || sandbox === 'off' || sandbox === 'lost' || sandbox === 'earlier' || sandbox === null || (shared && (sandbox === 'untried' || sandbox === 'partial' || sandbox === 'restricted' || sandbox === 'restart'));
}
/** A machine's setting: `on` sandboxes commands as far as the computer can and runs them without where it never could,
 * `required` runs them only where it applies the whole sandbox, `off` never sandboxes. One nobody chose is `on`, but on a
 * Mac `off`, whose sandbox nobody has tried yet (`untried`). */
export const commandSandboxSettingSchema = z.enum(['on', 'required', 'off']);
export type CommandSandboxSetting = z.infer<typeof commandSandboxSettingSchema>;
/** How a machine with a command sandbox copies a project home for each new workspace (`project-home.ts`): `instant`, its
 * disk shares the files' contents until one is changed; `full`, every file is written again. The machine tries it on the
 * folders themselves and reports `home-copies:<value>` in `features`; one without a sandbox makes no copies and none. */
export const HOME_COPIES = ['instant', 'full'] as const;
export type HomeCopies = (typeof HOME_COPIES)[number];
const HOME_COPIES_FEATURE = 'home-copies:';
export function homeCopiesFeature(copies: HomeCopies): string { return `${HOME_COPIES_FEATURE}${copies}`; }
export function reportedHomeCopies(features: readonly string[]): HomeCopies | null {
  return HOME_COPIES.find((copies) => features.includes(homeCopiesFeature(copies))) ?? null;
}
/** How a machine copies project homes, as a person reads it. */
export function homeCopiesDetail(copies: HomeCopies): string {
  return copies === 'instant' ? 'Project home copies: instant. A new workspace’s copy takes almost no time or disk space.'
    : 'Project home copies: slow. Each new workspace gets a full copy, which GitSpace makes ahead of time when it can. For instant copies, keep GitSpace’s folder on an XFS, btrfs or APFS disk.';
}
/** Whether each project on a machine gets a Docker of its own (`container-engines.ts`): `ready`, or `setup` until an
 * administrator of the computer ran `ALLOW_DOCKER` there. Reported as `containers:<value>` in `features`; a machine that
 * can't, or doesn't know, reports none. */
export const CONTAINERS_REPORTS = ['ready', 'setup'] as const;
export type ContainersReport = (typeof CONTAINERS_REPORTS)[number];
export const ALLOW_DOCKER = 'gitspace machine allow-docker';
const CONTAINERS_FEATURE = 'containers:';
export function containersFeature(containers: ContainersReport): string { return `${CONTAINERS_FEATURE}${containers}`; }
export function reportedContainers(features: readonly string[]): ContainersReport | null {
  return CONTAINERS_REPORTS.find((containers) => features.includes(containersFeature(containers))) ?? null;
}
/** What it means, as a person reads it. */
export function containersDetail(containers: ContainersReport): string {
  return containers === 'ready' ? 'Docker: each project has its own here. Its containers open that project’s folders and no other’s.'
    : `Docker: not set up. An administrator of the computer sets it up once, by running this there: ${ALLOW_DOCKER}`;
}
/** A machine's admission to agent execution, as the machine reads it (`deploy.machineProtocol` and its enrollment).
 * Machines on older releases read these names, so they stay: `state` is the execution protocol's, `ready` meaning the
 * machine speaks the protocol this account requires, not that it runs `releaseSha`, the release it is asked to follow.
 * Deployment status names them `admission` and `targetSha` (`machineExecutionStatusSchema`). */
export const machineExecutionAdmissionSchema = z.object({
  version: z.number().int().positive().nullable(),
  required: z.literal(MACHINE_EXECUTION_PROTOCOL_VERSION),
  state: z.enum(['ready', 'updating', 'blocked']),
  releaseSha: z.string().nullable(),
  error: z.string().nullable(),
});
export type MachineExecutionAdmission = z.infer<typeof machineExecutionAdmissionSchema>;
/** A machine moving to a release it does not run yet: `updating` while it has not reported the release, `failed`
 * with the machine's reason once it reported failing it. `waitingSince`: while `updating`, when the machine began to
 * wait for work the update would cut short; absent once the update starts, and from a machine that doesn't report it. */
export const machineReleaseUpdateSchema = z.object({
  sha: z.string(),
  state: z.enum(['updating', 'failed']),
  error: z.string().nullable(),
  waitingSince: z.string().datetime().optional(),
});
export type MachineReleaseUpdate = z.infer<typeof machineReleaseUpdateSchema>;
/** A machine in deployment status: `admission` is the execution protocol's (`ready` means the machine speaks the
 * protocol this account requires, not that it runs `targetSha`); `targetSha` is the release it is asked to follow;
 * `runningSha` the release it runs (null when it reported none); `update` its move to `targetSha` when it runs another
 * (null when it does or follows none). */
export const machineExecutionStatusSchema = z.object({
  version: z.number().int().positive().nullable(),
  required: z.literal(MACHINE_EXECUTION_PROTOCOL_VERSION),
  admission: z.enum(['ready', 'updating', 'blocked']),
  targetSha: z.string().nullable(),
  error: z.string().nullable(),
  runningSha: z.string().nullable(),
  update: machineReleaseUpdateSchema.nullable(),
});
export type MachineExecutionStatus = z.infer<typeof machineExecutionStatusSchema>;

/** The latest launch, reported phase by phase by the machine that builds it and kept by the account. */
/** A machine process started: any launch it was building and last reported before `startedAt` has no builder now. */
export const launcherStartedInputSchema = z.object({ runningSha: z.string().min(1).max(160).nullable(), startedAt: z.string().datetime() });
export type LauncherStartedInput = z.infer<typeof launcherStartedInputSchema>;

export const launchProgressSchema = z.object({
  launchId: z.string().uuid(),
  source: launchSourceSchema,
  targets: z.array(releaseTargetSchema).min(1),
  sha: z.string().min(1).max(160).nullable(),
  phase: z.string().min(1).max(64),
  message: z.string().max(4_096),
  status: z.enum(['running', 'succeeded', 'failed']),
  error: z.string().max(4_096).nullable(),
  startedAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type LaunchProgress = z.infer<typeof launchProgressSchema>;

/** A published GitSpace release in the channel's catalog (`CHANNEL_CATALOG` in `release-channel.ts`), newest first. */
export const channelReleaseSchema = z.object({ tag: z.string().min(1).max(160), commit: commitSchema, pin: releasePinSchema, publishedAt: z.string().datetime() }).strict();
export type ChannelRelease = z.infer<typeof channelReleaseSchema>;
export const channelCatalogSchema = z.object({ schemaVersion: z.literal(1), releases: z.array(channelReleaseSchema) }).strict();
export type ChannelCatalog = z.infer<typeof channelCatalogSchema>;

/** How an account's GitSpace upgrades: `account`, by launching releases its host swaps the Worker to; `install`, a
 * direct install with no host to swap its Worker, by deploying a new release with its kit. */
export const accountUpgradesSchema = z.enum(['account', 'install']);
export type AccountUpgrades = z.infer<typeof accountUpgradesSchema>;
/** The error code a direct install refuses a Worker or frontend launch with. */
export const RELEASES_INSTALL_MANAGED = 'RELEASES_INSTALL_MANAGED';
/** Why a direct install refuses a Worker or frontend launch. */
export const INSTALL_UPGRADES_SENTENCE = 'This install upgrades by deploying a new release with its kit.';

export const deploymentStatusSchema = z.object({
  desired: tenantDesiredSchema,
  /** The release the GitSpace project runs: what a target with no selection, and every new computer, follows. */
  defaultRelease: idSchema.nullable(),
  current: z.object({
    /** Worker version string as reported by the tenant's own `/healthz`. */
    worker: z.object({ sha: z.string().nullable(), version: z.string().nullable() }),
    /** Platform deployment record, included only when it differs from the answering Worker. */
    platformWorker: z.object({ sha: z.string().nullable(), version: z.string().nullable() }).optional(),
    /** Last acknowledgements for machines still in the fleet, including offline members; release results retain removed-machine history. */
    machines: z.record(idSchema, z.object({ sha: z.string().nullable(), generation: z.string().nullable() })),
  }),
  releases: z.array(releaseRecordSchema),
  /** By release: why it can't be launched any more, for those that can't. */
  refusals: z.record(idSchema, z.string()).optional(),
  machineExecution: z.record(idSchema, machineExecutionStatusSchema).optional(),
  /** The features each current machine last reported (`MACHINE_FEATURES` of its build); a machine that reported none is absent. */
  machineFeatures: z.record(idSchema, z.array(z.string())).optional(),
  launch: launchProgressSchema.nullable(),
  canonical: canonicalHeadSchema.nullable(),
  /** Absent from an account that predates it, which upgrades by launching. */
  upgrades: accountUpgradesSchema.optional(),
});
export type DeploymentStatus = z.infer<typeof deploymentStatusSchema>;
/** Deployment status as a machine reads it (`deploy.status`): without `machineExecution`, which no machine reads. The
 * account sends machines none, since older machines parse it as `state`/`releaseSha`; an older account Worker sends it
 * in those names, which this schema drops. */
export const machineDeploymentStatusSchema = deploymentStatusSchema.omit({ machineExecution: true });
export type MachineDeploymentStatus = z.infer<typeof machineDeploymentStatusSchema>;

/** Body the tenant sends the platform to swap its own worker. */
export const platformDeployRequestSchema = z.object({
  sha: z.string().min(1).max(160),
  /** Key of the release's worker manifest in the shared data bucket, under the tenant's prefix; its modules sit beside it. */
  manifestKey: z.string().min(1).max(2_048).refine(key => key.endsWith(`/${WORKER_MANIFEST_FILE}`), 'Worker release has no module manifest; rebuild it'),
  /** Digest of the manifest bytes; the manifest pins every module. */
  manifestHash: hashSchema,
  metadata: workerReleaseMetadataSchema,
});
export type PlatformDeployRequest = z.infer<typeof platformDeployRequestSchema>;

/**
 * LEGACY(single-bundle releases): the body a tenant running a release from before module releases sends. Its key names
 * a single bundle, or a module manifest when a newer machine built the release. Delete once every tenant sends `manifestKey`.
 */
export const legacyPlatformDeployRequestSchema = z.object({
  sha: z.string().min(1).max(160),
  bundleKey: z.string().min(1).max(2_048),
  bundleHash: hashSchema,
  metadata: workerReleaseMetadataSchema,
});
export type LegacyPlatformDeployRequest = z.infer<typeof legacyPlatformDeployRequestSchema>;

export const platformDeployResponseSchema = z.object({
  sha: z.string(),
  healthy: z.boolean(),
  /** Set when the health probe failed and the platform restored the previous script. */
  revertedTo: z.string().nullable(),
  appliedMigrationTag: z.string().nullable(),
  /** Startup Cloudflare measured for the uploaded `sha` (`result.startup_time_ms`); null when it did not report one.
   * Absent from platforms that predate it and from outcomes they stored. */
  startupTimeMs: z.number().nonnegative().nullable().optional(),
  /** The script left running when `sha` is unhealthy and nothing healthy was restored: `sha` itself when the previous
   * script could not be uploaded, else the previous one. Absent from platforms that predate it. */
  leftRunning: z.string().optional(),
});
export type PlatformDeployResponse = z.infer<typeof platformDeployResponseSchema>;

export const platformRevertRequestSchema = z.object({
  to: z.literal('previous'),
  /** Names the swap: the platform keeps its outcome under this id, at `GET /__platform/tenants/<tenant>/operations/<id>`,
  * for a caller that did not get the answer. The same id never starts a second swap. */
  operationId: z.string().uuid().optional(),
});
export type PlatformRevertRequest = z.infer<typeof platformRevertRequestSchema>;

/** Tenant → platform: the worker's own version stamp, served at `/healthz` and compared after upload. */
export const WORKER_VERSION_HEADER = 'x-gitspace-worker-version';
/** Account Worker → page: the release whose frontend served a file, and how many releases before the current one that is. */
export const FRONTEND_RELEASE_HEADER = 'x-gitspace-frontend-release';
export const FRONTEND_RELEASES_BEHIND_HEADER = 'x-gitspace-frontend-releases-behind';
