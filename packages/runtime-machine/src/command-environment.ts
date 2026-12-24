// The base environment of every command a machine starts for a workspace: an agent's `bash` (and the approved scripts
// that run through it), a `proc start` process, a declared service and a person's hub terminal. Each starts with it
// alone (`inheritEnv: false`) except the hub terminal, whose supervisor adds the rest of the machine's environment
// beneath it: that is a person's interactive shell, and their own tools (`SSH_AUTH_SOCK`) belong there. Lifecycle scripts
// keep their own wider environment and add only `machinePlatformEnvironment`.
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { bundleTerminalSection, terminalEnvironment } from '@gitspace/protocol-environment';
import { machineNativePlatformSchema } from '@gitspace/protocol/deployment';
import type { EnvironmentRevisionTerminal } from '@gitspace/protocol/environment-revisions';
import { checkoutPath } from './checkout-path.js';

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

/** Whose command it is: the checkout's roots, the project's current saved Environment revision's `terminal` (null with
 * none), and the project (null for a checkout with none) and workspace. */
export type WorkspaceCommandScope = { roots: CheckoutRoots; revision: EnvironmentRevisionTerminal | null; projectId: string | null; workspaceId: string };

/** Space API and OIDC endpoint variables derived from `GITSPACE_CONTROL_URL` (and loopback `GITSPACE_OIDC_BROKER_URL` when active). */
export function spaceApiCommandEnvironment(
  workspaceId: string,
  controlUrl = process.env.GITSPACE_CONTROL_URL,
  brokerUrl = process.env.GITSPACE_OIDC_BROKER_URL,
  brokerToken = process.env.GITSPACE_OIDC_REQUEST_TOKEN,
): Record<string, string> {
  const trimmed = controlUrl?.trim().replace(/\/+$/u, '');
  if (!trimmed) return {};
  const encoded = encodeURIComponent(workspaceId);
  const cleanBroker = brokerUrl?.trim().replace(/\/+$/u, '');
  const cleanToken = brokerToken?.trim();
  return {
    GITSPACE_SPACE_API_URL: `${trimmed}/api/spaces/${encoded}/api`,
    GITSPACE_OIDC_DISCOVERY_URL: `${trimmed}/api/spaces/${encoded}/.well-known/openid-configuration`,
    GITSPACE_OIDC_TOKEN_URL: cleanBroker && cleanToken
      ? `${cleanBroker}/oidc/token/${encoded}`
      : `${trimmed}/api/spaces/${encoded}/oidc/token`,
    ...(cleanBroker && cleanToken ? { GITSPACE_OIDC_REQUEST_TOKEN: cleanToken } : {}),
  };
}

/** Root directory under `/tmp` holding per-workspace temporary directories (`TMPDIR`/`TMP`/`TEMP`).
 * Lives inside `/tmp` so existing `/tmp` path authorization and Landlock rules apply unchanged. */
export const WORKSPACE_TMP_ROOT = process.platform === 'darwin' ? '/private/tmp/gitspace' : '/tmp/gitspace';

/** Returns the isolated temporary directory path for one workspace under `tmpRoot`. */
export function workspaceTempDir(workspaceId: string, tmpRoot = WORKSPACE_TMP_ROOT): string {
  const safe = workspaceId.replace(/[^A-Za-z0-9._-]+/gu, '_').slice(0, 128) || 'workspace';
  return join(tmpRoot, safe);
}

/** A workspace command's base environment: the inherited machine variables (`inheritedCommandEnvironment`),
 * per-workspace `TMPDIR`/`TMP`/`TEMP` under `/tmp/gitspace/<workspaceId>`, `GITSPACE_PROJECT_ID` (with a project),
 * `GITSPACE_WORKSPACE_ID`, Space API / OIDC URLs when `GITSPACE_CONTROL_URL` is set, and the machine's platform
 * (`machinePlatformEnvironment`), with the project's command environment applied (`checkoutTerminalEnvironment`). */
export async function workspaceCommandEnvironment(scope: WorkspaceCommandScope): Promise<Record<string, string>> {
  const tmpDir = workspaceTempDir(scope.workspaceId);
  await mkdir(tmpDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
  return checkoutTerminalEnvironment(scope.roots, scope.revision, {
    ...inheritedCommandEnvironment(),
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    ...(scope.projectId === null ? {} : { GITSPACE_PROJECT_ID: scope.projectId }),
    GITSPACE_WORKSPACE_ID: scope.workspaceId,
    ...spaceApiCommandEnvironment(scope.workspaceId),
    ...machinePlatformEnvironment(),
  });
}
