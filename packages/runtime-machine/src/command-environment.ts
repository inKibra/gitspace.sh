// The base environment of every command a machine starts for a workspace: an agent's `bash` (and the approved scripts
// that run through it), a `proc start` process, a declared service and a person's hub terminal. Each starts with it
// alone (`inheritEnv: false`) except the hub terminal, whose supervisor adds its own environment beneath it. Inside a
// workspace's boundary that is this same small environment; where commands run unconfined it is the rest of the machine's,
// and their own tools (`SSH_AUTH_SOCK`) work there. Lifecycle scripts keep their own environment and add only
// `machinePlatformEnvironment`.
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { bundleTerminalSection, terminalEnvironment } from '@gitspace/protocol-environment';
import { machineNativePlatformSchema } from '@gitspace/protocol/deployment';
import type { EnvironmentRevisionTerminal } from '@gitspace/protocol/environment-revisions';
import { checkoutPath } from './checkout-path.js';
import { commandSandbox } from '@gitspace/supervisor';

/** Machine variables a supervised command may inherit; everything else is explicit. */
export function inheritedCommandEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TERM', 'TZ', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  return environment;
}

/** The machine's platform: `GITSPACE_PLATFORM` (`linux`, `darwin`), `GITSPACE_ARCH` (`x64`, `arm64`) and
 * `GITSPACE_MACHINE_PLATFORM`, the two joined as the machine reports them to the account (`linux-x64`). */
export function machinePlatformEnvironment(): Record<string, string> {
  return { GITSPACE_PLATFORM: process.platform, GITSPACE_ARCH: process.arch, GITSPACE_MACHINE_PLATFORM: machineNativePlatformSchema.parse(`${process.platform}-${process.arch}`) };
}

/** A checkout's roots: the workspace root, and its first repository's root, where root files are read as the cloud
 * reads them. They are the same folder when the first repository is at `.`; with several repositories the workspace
 * root is a plain folder (multi-repo flag 6). */
export type CheckoutRoots = { workspace: string; firstRepository: string };

/**
 * Applies a command environment to `inherited`. A project with a saved Environment revision (`revision`) uses its
 * `terminal`, whose path entries are relative to the workspace root, so with several repositories an entry names its
 * repository's folder. A project with none (null) uses the checkout's `.gitspace/bundle.json` terminal section at the
 * first repository's root, its entries relative to that root; an unreadable or invalid bundle adds nothing.
 * Path entries must exist and resolve (through symlinks) inside their root or home; others are dropped.
 */
export async function checkoutTerminalEnvironment(roots: CheckoutRoots, revision: EnvironmentRevisionTerminal | null, inherited: Record<string, string>): Promise<Record<string, string>> {
  const rootPath = revision ? roots.workspace : roots.firstRepository;
  const bundle = revision ? revision.terminal
    : bundleTerminalSection(await checkoutPath(rootPath, '.gitspace/bundle.json').then(path => readFile(path, 'utf8')).catch(() => null));
  const root = await realpath(rootPath).catch(() => null);
  if (bundle === null || root === null) return { ...inherited };
  const home = await realpath(inherited.HOME ?? homedir()).catch(() => null);
  const path: string[] = [];
  for (const entry of bundle.path ?? []) {
    const base = entry.startsWith('~/') ? home : root;
    if (base === null) continue;
    const resolved = await realpath(join(base, entry.startsWith('~/') ? entry.slice(2) : entry)).catch(() => null);
    const fromBase = resolved === null ? '..' : relative(base, resolved);
    if (fromBase !== '..' && !fromBase.startsWith('../') && !isAbsolute(fromBase)) path.push(entry);
  }
  return terminalEnvironment({ checkoutRoot: root, home: home ?? '', inherited, bundle: { ...bundle, path } });
}

/** Where a command finds its workspace's own services on this machine (`WorkspaceGateway` in `account-machine`). */
export function workspaceGatewayEnvironment(workspaceId: string): Record<string, string> {
  const folder = commandSandbox()?.handoffFolder(workspaceId);
  return folder === undefined ? {} : { GITSPACE_WORKSPACE_GATEWAY: folder };
}

/** Whose command it is: the checkout's roots, the project's current saved Environment revision's `terminal` (null with
 * none), and the project (null for a checkout with none) and workspace. */
export type WorkspaceCommandScope = { roots: CheckoutRoots; revision: EnvironmentRevisionTerminal | null; projectId: string | null; workspaceId: string };

/** The machine's own token service: `requestToken` answers the bearer that mints for one workspace alone. */
export interface WorkspaceTokenBroker { readonly url: string; requestToken(workspaceId: string): string }
let tokenBroker: WorkspaceTokenBroker | null = null;
export function configureTokenBroker(broker: WorkspaceTokenBroker | null): void { tokenBroker = broker; }

/** Space API and OIDC endpoint variables derived from `GITSPACE_CONTROL_URL` (and the machine's token service when it
 * runs one). */
export function spaceApiCommandEnvironment(
  workspaceId: string,
  controlUrl = process.env.GITSPACE_CONTROL_URL,
  broker = tokenBroker,
): Record<string, string> {
  const trimmed = controlUrl?.trim().replace(/\/+$/u, '');
  if (!trimmed) return {};
  const encoded = encodeURIComponent(workspaceId);
  return {
    GITSPACE_SPACE_API_URL: `${trimmed}/api/spaces/${encoded}/api`,
    GITSPACE_OIDC_DISCOVERY_URL: `${trimmed}/api/spaces/${encoded}/.well-known/openid-configuration`,
    GITSPACE_OIDC_TOKEN_URL: broker
      ? `${broker.url.replace(/\/+$/u, '')}/oidc/token/${encoded}`
      : `${trimmed}/api/spaces/${encoded}/oidc/token`,
    ...(broker ? { GITSPACE_OIDC_REQUEST_TOKEN: broker.requestToken(workspaceId) } : {}),
  };
}

/** The folder holding every workspace's temporary folder: this user's own, inside the temp folder the machine already
 * has. That is private on macOS, and `/tmp` on Linux, where the file tools reach it too. */
export function workspaceTempRoot(base = tmpdir()): string {
  return join(base, `gitspace-${process.getuid?.() ?? 'user'}`);
}

/** One workspace's temporary folder under `root`. Its name is short: a Unix socket's whole path has 104 characters on
 * macOS, whose own temp folder takes about 49 of them. */
export function workspaceTempDir(workspaceId: string, root = workspaceTempRoot()): string {
  return join(root, createHash('sha256').update(workspaceId).digest('hex').slice(0, 12));
}

/** Whether `path` is a folder this user owns, itself and not through a link. */
export async function isOwnFolder(path: string): Promise<boolean> {
  const entry = await lstat(path).catch(() => null);
  return entry !== null && entry.isDirectory() && entry.uid === process.getuid?.();
}

const refusedTempFolders = new Set<string>();
/** Makes a workspace's temporary folder, open to this user alone. Null when it cannot be: another user of the computer
 * may have made it first, and what a command writes there would be theirs to read or replace. */
export async function prepareWorkspaceTempDir(workspaceId: string, root = workspaceTempRoot()): Promise<string | null> {
  const folder = workspaceTempDir(workspaceId, root);
  for (const path of [root, folder]) {
    await mkdir(path, { mode: 0o700 }).catch(() => undefined);
    if (!await isOwnFolder(path)) {
      if (!refusedTempFolders.has(path)) console.warn('[workspace-temp]', `${path} is not this user's own folder; commands use the machine's temp folder`);
      refusedTempFolders.add(path);
      return null;
    }
    if ((await lstat(path)).mode & 0o077) await chmod(path, 0o700);
  }
  return folder;
}

/** A workspace command's base environment: the inherited machine variables (`inheritedCommandEnvironment`), the
 * workspace's own `TMPDIR`/`TMP`/`TEMP` (`prepareWorkspaceTempDir`; the machine's without one), `GITSPACE_PROJECT_ID`
 * (with a project), `GITSPACE_WORKSPACE_ID`, Space API / OIDC URLs when `GITSPACE_CONTROL_URL` is set, and the machine's
 * platform (`machinePlatformEnvironment`), with the project's command environment applied
 * (`checkoutTerminalEnvironment`). Where commands are confined, `HOME` and the `XDG_*` folders are the workspace's own. */
export async function workspaceCommandEnvironment(scope: WorkspaceCommandScope): Promise<Record<string, string>> {
  const temporary = await prepareWorkspaceTempDir(scope.workspaceId);
  const base: Record<string, string> = {
    ...inheritedCommandEnvironment(),
    ...(temporary === null ? {} : { TMPDIR: temporary, TMP: temporary, TEMP: temporary }),
    ...(scope.projectId === null ? {} : { GITSPACE_PROJECT_ID: scope.projectId }),
    GITSPACE_WORKSPACE_ID: scope.workspaceId,
    ...workspaceGatewayEnvironment(scope.workspaceId),
    ...spaceApiCommandEnvironment(scope.workspaceId),
    ...machinePlatformEnvironment(),
  };
  const environment = await checkoutTerminalEnvironment(scope.roots, scope.revision, base);
  // The workspace's own home, over the machine's but not over what the project sets.
  for (const [name, value] of Object.entries(await commandSandbox()?.environment(scope.roots.workspace) ?? {})) if (environment[name] === base[name]) environment[name] = value;
  return environment;
}
