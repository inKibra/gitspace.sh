// The boundary around every program a machine runs for a workspace (#173). One function applies it, `confinedCommand`:
// a workspace's process broker starts through it, so everything the broker starts is inside; so do the programs started
// without the broker (GitSpace's git on a checkout, MCP servers, the managed Chrome). Inside, a program reaches the
// system and the shared tools read-only, and its workspace's own folders.
//
// Linux: `native/launcher.c`, a private file view and process list with Landlock (`full`), or Landlock and refused
// socket files where the system blocks those (`partial`). macOS: Seatbelt. Elsewhere, and on a kernel without them,
// there is no boundary (`none`) and commands run as the machine's user.
import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { access, lstat, mkdir, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { z } from 'zod';
import { LAUNCHER_BINARIES } from './launcher-binaries.js';
import { ContainedFiles } from './contained-files.js';
import { restrictsNamespaces } from './launcher-profile.js';
import { RULES_BUILD, TIGHTENED } from './rules.js';
import { seatbeltProfile } from './seatbelt.js';

/** What this computer can apply. */
export const SandboxMeasurementSchema = z.object({
  /** A private file view, process list and System V IPC (Linux). */
  namespaces: z.boolean(),
  /** The kernel's Landlock ABI version; 0 without Landlock. */
  landlock: z.number().int().nonnegative(),
  /** Whether connections can be checked one by one (seccomp user notification). */
  sockets: z.boolean(),
  seatbelt: z.boolean(),
  /** macOS: its own check found something beyond the boundary to see, though no file's content, login or key. */
  gaps: z.boolean().optional(),
  /** `sockets` is refused because something already watches this process's system calls that way: the kernel allows one.
   * A program started outside it gets another answer. */
  watched: z.boolean().optional(),
  /** `namespaces` is refused because the system keeps them from programs without a profile, which an administrator can
   * give the launcher once (`launcherProfile`). */
  restricted: z.boolean().optional(),
});
export type SandboxMeasurement = z.infer<typeof SandboxMeasurementSchema>;

/** `full`: the whole boundary. `partial`: files, logins, keys and socket files, but something of other programs shows
 * (their names, terminals or shared memory). `none`: this computer can apply no boundary. */
export type SandboxLevel = 'full' | 'partial' | 'none';

/** A machine's setting: `on` confines commands as far as the computer can and runs them unconfined where it never could,
 * `required` runs them only in the whole boundary, `off` never confines. */
export type SandboxSetting = 'on' | 'required' | 'off';

/** Landlock before version 3 lets a program empty files outside the boundary, before 2 it refuses every move between
 * folders. The private file view covers the first alone; the second makes Landlock unusable. */
const PARTIAL_LANDLOCK = 3;
const USABLE_LANDLOCK = 2;

export function sandboxLevel(measured: SandboxMeasurement): SandboxLevel {
  if (measured.seatbelt) return measured.gaps ? 'partial' : 'full';
  // A connection has to be looked at in every boundary: folders all workspaces read can hold a daemon's socket file.
  if (!measured.sockets) return 'none';
  return measured.namespaces ? 'full' : measured.landlock >= PARTIAL_LANDLOCK ? 'partial' : 'none';
}

/** What a program was started with: how much its boundary keeps in, the number of the rules (`TIGHTENED`) and their name
 * (`RULES_BUILD`), which programs of an earlier release may lack. */
export const BoundaryStrengthSchema = z.object({ level: z.enum(['partial', 'full']), rules: z.number().int(), build: z.string().optional() });
export type BoundaryStrength = z.infer<typeof BoundaryStrengthSchema>;
/** Whether a boundary of strength `held` (null: none) keeps in less than one of strength `wanted`. */
export function isBehind(held: BoundaryStrength | null, wanted: BoundaryStrength): boolean {
  return held === null || held.rules < wanted.rules || (held.level === 'partial' && wanted.level === 'full');
}
/** Whether `held` is behind `wanted`, or was made by other rules that keep in as much. */
export function hasOtherRules(held: BoundaryStrength | null, wanted: BoundaryStrength): boolean {
  return isBehind(held, wanted) || held?.build !== wanted.build;
}

const NOTHING: SandboxMeasurement = { namespaces: false, landlock: 0, sockets: false, seatbelt: false };

/** Measures this computer by applying each part to a process that does nothing else. `folder` holds the launcher. */
export async function measureCommandSandbox(folder: string): Promise<SandboxMeasurement> {
  if (process.platform === 'darwin') {
    if (!existsSync(SEATBELT)) return NOTHING;
    const child = Bun.spawn([SEATBELT, '-p', '(version 1)(allow default)', '/usr/bin/true'], { env: {}, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    return { ...NOTHING, seatbelt: await child.exited === 0 };
  }
  if (process.platform !== 'linux') return NOTHING;
  const child = Bun.spawn([await installLauncher(folder), '--probe'], { env: {}, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
  const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0) return NOTHING;
  const measured = SandboxMeasurementSchema.omit({ seatbelt: true }).parse(JSON.parse(output));
  return { ...measured, seatbelt: false, ...!measured.namespaces && await restrictsNamespaces() ? { restricted: true } : {} };
}

const SEATBELT = '/usr/bin/sandbox-exec';

/** The launcher for this computer under `folder`, named for its digest. */
async function installLauncher(folder: string): Promise<string> {
  const binary = process.arch === 'x64' || process.arch === 'arm64' ? LAUNCHER_BINARIES[process.arch] : null;
  if (binary === null) throw new Error(`GitSpace has no sandbox launcher for ${process.arch}`);
  const path = join(folder, `launcher-${binary.sha256.slice(0, 16)}`);
  const intact = await readFile(path).then(bytes => createHash('sha256').update(bytes).digest('hex') === binary.sha256, () => false);
  if (intact) return path;
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const staged = `${path}.${randomUUID()}`;
  await writeFile(staged, gunzipSync(Buffer.from(binary.gzip, 'base64')), { mode: 0o500 });
  await rename(staged, path);
  return path;
}

/** A workspace's checkout, as the boundary needs it. */
export interface SandboxWorkspace {
  readonly workspaceId: string;
  readonly rootPath: string;
  /** Each repository's folder. */
  readonly repositories: readonly string[];
  /** The stores its repositories borrow Git objects from, made if absent: read-only inside. */
  readonly objects: readonly string[];
  /** The project's container engine (`ContainerEngines`): the folder of its socket, Docker's command and its plugins.
   * `setup`: an administrator of the computer can give projects one. Absent where the computer can't. */
  readonly containers?: 'setup' | {
    readonly socket: string; readonly client: string; readonly plugins: string;
    /** GitSpace ended it for its older rules within the last minutes. */
    readonly renewed?: boolean;
  };
  /** People let the project's programs set up a sandbox of their own (`ownSandboxes`). */
  readonly ownSandboxes?: boolean;
}

/** One path a program inside may use. `lend`: as `read`, and programs may connect to the socket files in it. `pin`: it
 * stays where it is, where the boundary can express it. `own`: `source`, a folder of the workspace's, stands there.
 * `show`: `source`, a file it may read, stands there. */
export type SandboxGrant = { readonly kind: 'read' | 'lend' | 'write' | 'temp' | 'pin'; readonly path: string; readonly optional?: boolean }
  | { readonly kind: 'own' | 'show'; readonly path: string; readonly source: string; readonly optional?: undefined };
/** `extra`: what a program may use besides. `listen`: a socket path bound outside the boundary and handed in as descriptor
 * 3 (Linux). */
interface BoundaryOptions { readonly extra?: readonly SandboxGrant[]; readonly listen?: string }

export interface CommandSandboxOptions {
  /** GitSpace's state on this machine. The boundary's own files and each workspace's private folders live under it. */
  readonly environmentRoot: string;
  /** The folder the launcher is put in, which an administrator may have allowed private file views (`launcherProfile`):
   * `sandbox` under `environmentRoot` unless given. */
  readonly launchers?: string;
  /** The checkout `path` lies in, or null when it lies in none. */
  readonly workspaceOf: (path: string) => SandboxWorkspace | null;
  /** The folders this machine keeps checkouts in or has one at. Nothing in or around them is shared as a tool. */
  readonly checkoutRoots: () => readonly string[];
  /** The temporary folder a workspace's commands use, made if absent. */
  readonly temporaryFolder: (workspaceId: string) => Promise<string>;
  /** GitSpace's own files every workspace reads: its programs, its commit hooks. */
  readonly shared: readonly string[];
  readonly measured: SandboxMeasurement;
  readonly setting: SandboxSetting;
  /** Awaited before a boundary of the workspace is made. */
  readonly beforeUse?: (workspace: SandboxWorkspace) => Promise<void>;
  /** This computer applied a boundary before. */
  readonly expected?: boolean;
}

/** Refused before anything started: the machine's setting requires a boundary this computer can't apply, or the
 * boundary doesn't know the folder. */
export class CommandSandboxRefusal extends Error {
  constructor(message: string) { super(message); this.name = 'CommandSandboxRefusal'; }
}

/** Folders of `home` that hold tools and no logins, linked into a workspace's own home at the same place. */
const HOME_TOOLS = ['.rustup', '.nvm', '.pyenv', '.asdf', '.volta', '.sdkman', '.rbenv', '.fnm', '.local/share/fnm', '.local/share/mise', '.local/share/uv/python', 'Library/Android/sdk', 'Android/Sdk'];
/** Tool folders whose entries are linked one by one, so a workspace can add its own beside them. */
const HOME_TOOL_COLLECTIONS = ['.cache/ms-playwright', '.cache/puppeteer/chrome', 'Library/Caches/ms-playwright'];
/** Settings of the machine user's git that say how git behaves, and name no command, address or login. */
const USER_GIT = ['user.name', 'user.email', 'init.defaultbranch', 'core.autocrlf', 'core.eol', 'core.quotepath', 'core.precomposeunicode', 'pull.rebase', 'pull.ff', 'push.default', 'push.autosetupremote', 'fetch.prune', 'merge.conflictstyle', 'diff.algorithm', 'diff.renames', 'rebase.autosquash', 'rebase.autostash', 'rerere.enabled'];
/** Beside a `bin` folder on the machine's `PATH`: what its programs load. */
const TOOL_PARTS = ['lib', 'lib64', 'libexec', 'include', 'share', 'install'];
/** Beside programs that package managers install (`~/.bun/install`, `~/.local/share/pnpm`): packages every project of
 * the machine's user installed, private ones included. */
const PACKAGE_CACHES = ['cache', 'store', '.cache', '_cacache'];

/** What tools say when nobody is signed in. `instead`: what to do about it, where that isn't signing in. */
const NOT_SIGNED_IN: readonly { name: string; missing: RegExp; instead?: string }[] = [
  { name: 'AWS', missing: /Unable to locate credentials|NoCredentials|Error loading SSO Token|SSO session \S+ has expired|Token has expired and refresh failed/u },
  { name: 'Cloudflare (wrangler)', missing: /run `?wrangler login/u },
  { name: 'PlanetScale (pscale)', missing: /pscale auth login/u },
  { name: 'Pulumi', missing: /PULUMI_ACCESS_TOKEN must be set|run `?pulumi login/u },
  { name: 'npm', missing: /ENEEDAUTH|npm adduser/u },
  { name: 'App Store Connect (asc)', missing: /asc auth login/u },
  { name: 'Claude Code', missing: /Not logged in · Please run \/login/u },
  { name: 'The GitHub command (gh)', missing: /gh auth login/u, instead: 'Once the project is connected to GitHub, commands get a token of their own for its repositories.' },
];
/** What programs say when the kernel refuses them a mount in a view of their own, which Landlock makes it do. */
const REFUSED_MOUNT = /^bwrap: .*(?:Operation not permitted|Permission denied)|^unshare: cannot change root filesystem propagation|^mount: .*: (?:permission denied|mount failed)|\b(?:mount|pivot_root)\b.*(?:Operation not permitted|EPERM)/mu;

const LINUX_SYSTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/etc', '/opt', '/nix', '/sys', '/run/current-system', '/home/linuxbrew/.linuxbrew', '/var/cache/fontconfig', '/var/lib/dpkg'];

const inside = (parent: string, path: string): boolean => {
  const from = relative(parent, path);
  return from === '' || (from !== '..' && !from.startsWith('../') && !isAbsolute(from));
};
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
/** The home the machine runs with, and its user's own where that is another. Bun answers both `homedir` and `userInfo` with
 * HOME, so the user's own is read from the account's record; macOS keeps none in that file. */
async function realHomes(): Promise<string[]> {
  const accounts = await readFile('/etc/passwd', 'utf8').catch(() => ''), uid = String(process.getuid?.());
  const named = accounts.split('\n').map(line => line.split(':')).find(fields => fields[2] === uid)?.[5];
  return [...new Set(await Promise.all([homedir(), ...named ? [named] : []].map(home => realpath(home).catch(() => home))))];
}

interface WorkspaceFolders { readonly root: string; readonly home: string; readonly tools: string; readonly handoff: string; readonly policies: string }
/** How long what a boundary is made of is taken as it was found. */
const RECENT_MS = 5_000;

/** How long after its last use a boundary kept for GitSpace's git is still used. The launcher ends it a minute later. */
const GIT_HOST_MS = 14 * 60_000;

export interface ConfinedCommand { readonly argv: string[]; readonly digest: string }
/** A written policy. `places`: folders it names that can be made again at the same path. */
interface Boundary { readonly file: string; readonly digest: string; readonly places: readonly string[] }

/** Which folders stand at `places` now: a checkout made again at the same path is another boundary. */
const identity = (places: readonly string[]) => Promise.all(places.map(path => lstat(path).then(entry => `${entry.dev}:${entry.ino}`, () => null)));

function policyLine(grant: SandboxGrant): string {
  const value = grant.kind === 'own' || grant.kind === 'show' ? [grant.path, grant.source] : [grant.path];
  if (value.some(path => /[\n\t\0]/u.test(path))) throw new CommandSandboxRefusal(`${JSON.stringify(grant.path)} can’t be part of a sandbox, so the command did not run.`);
  return `${grant.kind}${grant.optional ? '?' : ''}\t${value.join('\t')}`;
}

/** Cargo keeps what it downloads in its own home, which a setup script may have put among the tools in `folder`. Each
 * workspace finds its own `~/.cargo` there, under its private `home`. */
async function ownCargoCaches(folder: string, home: string): Promise<SandboxGrant[]> {
  const grants: SandboxGrant[] = [];
  for (const name of await readdir(folder).catch(() => [])) {
    const cargo = join(folder, name);
    if (!await access(join(cargo, 'bin/cargo')).then(() => true, () => false)) continue;
    for (const cache of ['registry', 'git']) {
      await mkdir(join(cargo, cache), { recursive: true }).catch(() => undefined);
      await new ContainedFiles(home).makeFolder(join('.cargo', cache)).catch(() => undefined);
      grants.push({ kind: 'own', path: join(cargo, cache), source: join(await realpath(home), '.cargo', cache) });
    }
  }
  return grants;
}

/** Starts a boundary that runs what is asked for on `socket`, and answers once it does. It ends with this process. */
async function startGitHost(launcher: string, socket: string, policy: string): Promise<{ ended: Promise<number> }> {
  const child = Bun.spawn([launcher, '--serve', socket, policy], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH ?? '' } });
  child.unref();
  const errors = new Response(child.stderr).text();
  const reader = child.stdout.getReader();
  const { value } = await reader.read();
  void reader.cancel();
  if (value === undefined) throw new Error((await errors).trim() || 'GitSpace could not start the sandbox for its own git');
  return { ended: child.exited };
}

export class CommandSandbox {
  readonly level: SandboxLevel;
  private readonly prepared = new Map<string, { at: number; folders: Promise<WorkspaceFolders> }>();
  private launcher?: Promise<string>;
  private readonly recent = new Map<string, { at: number; boundary: Promise<Boundary> }>();
  private readonly gitHosts = new Map<string, { key: string; socket: string; used: number; ready: Promise<{ ended: Promise<number> }> }>();
  private git?: { at: number; settings: Promise<{ text: string; ignore: string | null }> };
  private tools?: { at: number; path: string; grants: Promise<SandboxGrant[]> };
  constructor(readonly options: CommandSandboxOptions) {
    this.level = sandboxLevel(options.measured);
  }

  /** Whether `path` lies in a workspace's checkout here. */
  holds(path: string): boolean { return this.options.workspaceOf(resolve(path)) !== null; }
  /** The root of the checkout `path` lies in, or null when it lies in none. */
  checkoutRoot(path: string): string | null { return this.options.workspaceOf(resolve(path))?.rootPath ?? null; }
  /** Whether commands run confined here. */
  get applies(): boolean { return this.options.setting !== 'off' && this.level !== 'none' && !this.refuses; }
  /** Whether the setting asks for more than this computer applies, so no command runs. */
  get refuses(): boolean { return this.options.setting === 'required' && this.level !== 'full'; }
  /** Whether this computer can apply a boundary though it can't now: commands are refused, never run without one. */
  get lost(): boolean { return this.level === 'none' && (this.options.expected === true || this.options.measured.watched === true); }
  /** How much of a boundary programs started now are in; null where they start in none. */
  get strength(): BoundaryStrength | null { return this.applies && this.level !== 'none' ? { level: this.level, rules: TIGHTENED.length, build: RULES_BUILD } : null; }
  /** Whether a workspace's programs can write at `path`: in a checkout here, or a workspace's private folders. */
  reaches(path: string): boolean { return this.holds(path) || inside(join(this.options.environmentRoot, 'workspaces'), resolve(path)); }

  /** A workspace's private folders, outside every checkout and named for its id. */
  private folders(workspaceId: string): WorkspaceFolders {
    const root = join(this.options.environmentRoot, 'workspaces', digest(workspaceId).slice(0, 12));
    return { root, home: join(root, 'home'), tools: join(root, 'tools'), handoff: join(root, 'handoff'), policies: join(root, 'policies') };
  }
  /** Everything GitSpace keeps for a workspace here besides its checkout and temporary folder. */
  privateFolder(workspaceId: string): string { return this.folders(workspaceId).root; }
  /** The folder a workspace's own tools are installed in. */
  toolsFolder(workspaceId: string): string { return this.folders(workspaceId).tools; }

  /** Where `handoff` is, made or not. */
  handoffFolder(workspaceId: string): string { return this.folders(workspaceId).handoff; }

  /** A folder GitSpace writes and only this workspace's commands read: scripts, credential helpers and their sockets.
   * Commands inside can't change what is there. */
  async handoff(workspaceId: string): Promise<string> {
    const { handoff } = this.folders(workspaceId);
    await mkdir(handoff, { recursive: true, mode: 0o700 });
    return handoff;
  }

  private scratch?: string;
  /** Where the scratch folders of GitSpace's git are made: a folder of GitSpace's own, of which a call sees the one it is
   * handed. In the system's temporary folder each would leave its name in the workspace's. */
  gitScratch(): string {
    if (this.scratch !== undefined) return this.scratch;
    const folder = join(this.options.environmentRoot, 'scratch');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.scratch = realpathSync(folder);
    return this.scratch;
  }

  /** The workspace whose boundary a program working in `path` belongs to; null where commands run unconfined. Refuses a
   * folder no checkout of this machine holds, so a forgotten one never runs unconfined. */
  workspace(path: string): SandboxWorkspace | null {
    if (this.options.setting === 'off') return null;
    if (this.refuses) throw new CommandSandboxRefusal(`This machine is set to run commands only in the whole sandbox, and this computer applies ${this.level === 'none' ? 'none' : 'only part of it'}, so the command did not run. An Owner or Admin can change that setting on the machine’s page${this.options.measured.restricted ? ', or an administrator of the computer can allow the rest once with `gitspace machine allow-full-sandbox`' : ''}.`);
    if (this.level === 'none') {
      if (this.lost) throw new CommandSandboxRefusal(`This computer can sandbox commands, but not as GitSpace runs now, so the command did not run. ${this.options.measured.watched ? 'GitSpace was started from inside another sandbox or tool that watches its system calls: start it from an ordinary terminal.' : 'Something about the computer changed (a system update, or where GitSpace was started from): restart GitSpace from an ordinary terminal.'} An Owner or Admin can turn the sandbox off on the machine’s page.`);
      return null;
    }
    const workspace = this.options.workspaceOf(resolve(path));
    if (!workspace) throw new CommandSandboxRefusal(`GitSpace has no workspace checkout at ${path}, so it has no sandbox for a command there and did not run it.`);
    return workspace;
  }

  /** Where GitSpace makes the files it hands one of `workspaceId`'s commands and reads back: the workspace's temporary
   * folder where commands are confined, since they see no other. */
  async scratchRoot(workspaceId: string): Promise<string> {
    return this.applies ? this.options.temporaryFolder(workspaceId) : tmpdir();
  }

  /** `argv` for an MCP server that belongs to no checkout (one pinned to this machine, or one being tried): its own
   * boundary and home, named for `id`. It starts in a folder of its own. A person who chose another one gets that,
   * readable, unless other workspaces' files, GitSpace's or somebody's logins lie in it or around it. Null where commands
   * run unconfined. */
  async confineServer(id: string, argv: readonly string[], cwd: string | null): Promise<{ argv: string[]; env: Record<string, string>; cwd: string } | null> {
    if (this.options.setting === 'off') return null;
    const rootPath = join(this.folders(`server:${id}`).root, 'server');
    if (this.level === 'none') { this.workspace(rootPath); return null; }
    await mkdir(rootPath, { recursive: true, mode: 0o700 });
    const own: SandboxWorkspace = { workspaceId: `server:${id}`, rootPath, repositories: [], objects: [] };
    const folder = cwd === null ? null : await realpath(cwd).catch(() => cwd);
    if (folder !== null && this.isPrivate(folder, await realHomes())) throw new CommandSandboxRefusal(`An MCP server on this machine can’t start in ${cwd}: workspaces’ files, GitSpace’s or somebody’s logins are in or around that folder. Leave the folder empty, and it starts in one of its own.`);
    const server = new CommandSandbox({ ...this.options, workspaceOf: path => inside(rootPath, path) ? own : this.options.workspaceOf(path) });
    const command = await server.confine(rootPath, argv, { extra: folder === null ? [] : [{ kind: 'read', path: folder }] });
    return command && { argv: command.argv, env: await server.environment(rootPath), cwd: folder ?? rootPath };
  }

  /** The environment a workspace's commands need inside the boundary: a home and temporary folder of their own. Empty where commands run
   * unconfined. */
  async environment(path: string): Promise<Record<string, string>> {
    const workspace = this.workspace(path);
    if (!workspace) return {};
    const [{ home, tools, handoff }, temporary] = await Promise.all([this.prepare(workspace), this.options.temporaryFolder(workspace.workspaceId)]);
    const { containers } = workspace;
    return {
      TMPDIR: temporary, TMP: temporary, TEMP: temporary,
      HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local/share'),
      GITSPACE_WORKSPACE_TOOLS: tools, GITSPACE_COMMAND_SANDBOX: this.level,
      // Pulumi takes the home from the account's record, which only a private file view can change (`passwd`).
      ...this.options.measured.namespaces ? {} : { PULUMI_HOME: join(home, '.pulumi') },
      ...containers === undefined ? {} : { PATH: [containers === 'setup' ? join(handoff, 'no-docker') : containers.client, process.env.PATH ?? '/usr/bin:/bin'].join(':') },
      ...typeof containers === 'object' ? { DOCKER_HOST: await this.dockerHost(containers.socket, temporary) } : {},
    };
  }

  /** Where Docker's programs find the socket in `folder`. They take no path over 107 characters, and a home folder can be
   * long: a longer one gets a link in the workspace's temporary folder, which is its `/tmp`. */
  private async dockerHost(folder: string, temporary: string): Promise<string> {
    const socket = join(folder, 'docker.sock'), name = '.gitspace-docker.sock', files = new ContainedFiles(temporary);
    if (Buffer.byteLength(socket) <= 107) return `unix://${socket}`;
    if (await files.readLink(name).catch(() => null) !== socket) {
      await files.remove(name).catch(() => undefined);
      await files.makeLink(name, socket);
    }
    return `unix:///tmp/${name}`;
  }

  /** Makes the workspace's private folders, and links the shared tools into its home. */
  private prepare(workspace: SandboxWorkspace): Promise<WorkspaceFolders> {
    // GitSpace's git runs many short programs in a row on one checkout.
    const known = this.prepared.get(workspace.workspaceId);
    if (known && Date.now() - known.at < RECENT_MS) return known.folders;
    const folders = this.makeFolders(workspace);
    this.prepared.set(workspace.workspaceId, { at: Date.now(), folders });
    void folders.catch(() => this.prepared.delete(workspace.workspaceId));
    return folders;
  }

  private async makeFolders({ workspaceId, containers }: SandboxWorkspace): Promise<WorkspaceFolders> {
    const folders = this.folders(workspaceId);
    await Promise.all(Object.values(folders).map(path => mkdir(path, { recursive: true, mode: 0o700 })));
    // Both are the workspace's to write. What it put in the way of these is its own to live with.
    const home = new ContainedFiles(folders.home), tools = new ContainedFiles(folders.tools);
    await Promise.all([home.makeFolder('.config'), home.makeFolder('.cache'), home.makeFolder('.local/share'), tools.makeFolder('bin')].map(made => made.catch(() => undefined)));
    const real = await realpath(homedir());
    const link = async (name: string) => {
      const target = await realpath(join(real, name)).catch(() => null);
      if (target !== null && !await home.exists(name)) await home.makeLink(name, target).catch(() => undefined);
    };
    await Promise.all(HOME_TOOLS.map(link));
    for (const collection of HOME_TOOL_COLLECTIONS) {
      for (const name of await readdir(join(real, collection)).catch(() => [])) if (!name.startsWith('.')) await link(join(collection, name));
    }
    // The workspace's own git configuration starts from what it may know of the machine user's.
    const shared = join(folders.handoff, 'gitconfig');
    const { text } = await this.userGit();
    if (await readFile(shared, 'utf8').catch(() => null) !== text) {
      await writeFile(`${shared}.next`, text, { mode: 0o600 });
      await rename(`${shared}.next`, shared);
    }
    await writeFile(join(folders.home, '.gitconfig'), `[include]\n\tpath = ${JSON.stringify(shared)}\n`, { flag: 'wx', mode: 0o600 }).catch(() => undefined);
    // SSH, Java, Pulumi and others take the home from the account's record and not from HOME.
    if (this.options.measured.namespaces) {
      const accounts = await readFile('/etc/passwd', 'utf8').catch(() => ''), uid = String(process.getuid?.());
      await writeFile(join(folders.handoff, 'passwd.next'), accounts.split('\n').map(line => {
        const fields = line.split(':');
        return fields.length === 7 && fields[2] === uid ? [...fields.slice(0, 5), folders.home, fields[6]].join(':') : line;
      }).join('\n'), { mode: 0o644 });
      await rename(join(folders.handoff, 'passwd.next'), join(folders.handoff, 'passwd'));
    }
    if (typeof containers === 'object') {
      // Docker finds its parts there. A link of GitSpace's to an earlier version is made anew; the workspace's own stay.
      for (const name of ['docker-compose', 'docker-buildx']) {
        const place = join('.docker/cli-plugins', name), target = join(containers.plugins, name);
        const linked = await home.readLink(place).catch(() => null);
        if (linked !== target && linked?.startsWith(`${this.options.environmentRoot}/`)) await home.remove(place).catch(() => undefined);
        await home.makeLink(place, target).catch(() => undefined);
      }
    } else if (containers === 'setup') {
      const folder = join(folders.handoff, 'no-docker'), command = join(folder, 'docker');
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await writeFile(command, `#!/bin/sh\necho 'Docker is not set up on this machine. An administrator of the computer sets it up once, by running this there: gitspace machine allow-docker' >&2\nexit 127\n`, { flag: 'wx', mode: 0o500 }).catch(() => undefined);
    }
    return folders;
  }

  /** What of the machine user's git configuration a workspace gets: how git behaves, whom commits are by, which files
   * are never tracked, and Git LFS. Not the rest: it can hold logins and commands. `ignore`: the file naming what is
   * never tracked. */
  private userGit(): Promise<{ text: string; ignore: string | null }> {
    if (this.git && Date.now() - this.git.at < 60_000) return this.git.settings;
    const settings = (async () => {
      const child = Bun.spawn(['git', 'config', '--global', '--includes', '--null', '--list'], { env: process.env, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
      const [listed] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      const found = new Map(listed.split('\0').flatMap(entry => {
        const at = entry.indexOf('\n');
        return at === -1 ? [] : [[entry.slice(0, at), entry.slice(at + 1)] as const];
      }));
      const named = found.get('core.excludesfile')?.replace(/^~(?=\/)/u, homedir()) ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'git/ignore');
      const ignore = await realpath(named).catch(() => null);
      const lines = ['[filter "lfs"]', '\tclean = git-lfs clean -- %f', '\tsmudge = git-lfs smudge -- %f', '\tprocess = git-lfs filter-process', '\trequired = true'];
      for (const [name, value] of [...USER_GIT.map(setting => [setting, found.get(setting)] as const), ['core.excludesfile', ignore ?? undefined] as const]) {
        if (value === undefined) continue;
        const [section, key] = name.split('.');
        lines.push(`[${section}]`, `\t${key} = ${JSON.stringify(value)}`);
      }
      return { text: `${lines.join('\n')}\n`, ignore };
    })();
    this.git = { at: Date.now(), settings };
    return settings;
  }

  /** The configuration GitSpace's own git reads in place of the machine user's, on a workspace's checkout. */
  gitConfiguration(path: string): string | null {
    const workspace = this.workspace(path);
    return workspace && join(this.folders(workspace.workspaceId).handoff, 'gitconfig');
  }
  /** The machine user's list of files never tracked, which a workspace's git reads too; null when there is none. */
  async excludesFile(): Promise<string | null> { return (await this.userGit()).ignore; }

  /** The tools every workspace shares: folders on the machine's `PATH` with what their programs load, and known tool
   * folders of its home. Never a folder that holds GitSpace's state, a checkout or a login. */
  private sharedTools(): Promise<SandboxGrant[]> {
    const path = process.env.PATH ?? '';
    const known = this.tools;
    if (known?.path === path && Date.now() - known.at < 60_000) return known.grants;
    const grants = (async () => {
      const homes = await realHomes();
      const found = new Set<string>();
      const add = async (candidate: string) => {
        const real = await realpath(candidate).catch(() => null);
        if (real === null || LINUX_SYSTEM.some(system => inside(system, real)) || this.isPrivate(real, homes)) return;
        found.add(real);
      };
      for (const entry of new Set([dirname(process.execPath), ...path.split(':')])) {
        if (!isAbsolute(entry)) continue;
        const bin = await realpath(entry).catch(() => null);
        if (bin === null || this.isPrivate(bin, homes)) continue;
        await add(bin);
        // `~/.local/share` holds more than tools, in anybody's home.
        if (basename(bin) === 'bin' && !homes.includes(dirname(bin))) for (const part of TOOL_PARTS) if (part !== 'share' || basename(dirname(bin)) !== '.local') await add(join(dirname(bin), part));
        // A program that is a link out of the folder: the file it names. A package in a folder of its own beside `bin`
        // (`~/.local/aws-cli/v2/…`) needs that folder, and the links in it on the way.
        for (const program of await readdir(bin, { withFileTypes: true }).catch(() => [])) {
          if (!program.isSymbolicLink()) continue;
          const target = await realpath(join(bin, program.name)).catch(() => null);
          if (target === null || inside(bin, target)) continue;
          const local = dirname(bin), [folder] = relative(local, target).split('/');
          await add(basename(local) === '.local' && folder && !['..', 'share', 'state'].includes(folder) ? join(local, folder) : target);
        }
      }
      const home = await realpath(homedir());
      // Rust's own programs, which others start by that path; the folders beside them hold a login.
      for (const name of [...HOME_TOOLS, ...HOME_TOOL_COLLECTIONS, '.cargo/bin']) await add(join(home, name));
      // A folder beside a package cache is shared entry by entry, without it.
      for (const folder of [...found]) {
        const entries = await readdir(folder).catch(() => []);
        if (!entries.some(name => PACKAGE_CACHES.includes(name))) continue;
        found.delete(folder);
        for (const name of entries) if (!PACKAGE_CACHES.includes(name)) await add(join(folder, name));
      }
      const sorted = [...found].sort();
      return sorted.filter(candidate => !sorted.some(other => other !== candidate && inside(other, candidate))).map((candidate): SandboxGrant => ({ kind: 'read', path: candidate, optional: true }));
    })();
    if (known?.path !== path) { this.tools = { at: Date.now(), path, grants }; return grants; }
    // Looking through every tool folder takes a while: the last answer serves until this one is there.
    known.at = Date.now();
    void grants.then(() => { if (this.tools === known) this.tools = { at: Date.now(), path, grants }; }, () => undefined);
    return known.grants;
  }

  /** Whether sharing `path` would share something that isn't a tool. */
  private isPrivate(path: string, homes: readonly string[]): boolean {
    const hidden = [this.options.environmentRoot, ...homes.flatMap(home => ['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.config', '.gitspace', '.password-store', '.local/share/keyrings', '.mozilla', 'gitspace', 'Library/Keychains', 'Library/Application Support'].map(name => join(home, name)))];
    return path === '/' || homes.some(home => inside(path, home)) || inside(path, '/mnt') || inside('/mnt', path) || inside(tmpdir(), path) || inside(path, tmpdir())
      || hidden.some(folder => inside(folder, path) || inside(path, folder)) || this.options.checkoutRoots().some(root => inside(root, path) || inside(path, root)) || this.options.workspaceOf(path) !== null;
  }

  /** Everything `workspace`'s programs may use, in the order it is applied. */
  async grants(workspace: SandboxWorkspace, { extra = [] }: BoundaryOptions = {}): Promise<SandboxGrant[]> {
    await this.options.beforeUse?.(workspace);
    const { home, tools, handoff } = await this.prepare(workspace);
    const temporary = await realpath(await this.options.temporaryFolder(workspace.workspaceId));
    const root = await realpath(workspace.rootPath);
    const grants: SandboxGrant[] = [
      { kind: 'temp', path: temporary },
      ...LINUX_SYSTEM.map((path): SandboxGrant => ({ kind: 'read', path, optional: true })),
      ...await this.sharedTools(),
    ];
    // The resolver's file is often a link into /run or /mnt.
    for (const file of ['/etc/resolv.conf', '/etc/localtime']) {
      const real = await realpath(file).catch(() => null);
      if (real !== null && !LINUX_SYSTEM.some(system => inside(system, real))) grants.push({ kind: 'read', path: real, optional: true });
    }
    const { ignore } = await this.userGit();
    if (ignore !== null) grants.push({ kind: 'read', path: ignore, optional: true });
    for (const path of this.options.shared) {
      const real = await realpath(path).catch(() => null);
      if (real === null) continue;
      grants.push({ kind: 'read', path: real });
      if (this.options.measured.namespaces) grants.push(...await ownCargoCaches(real, home));
    }
    // The machine's own answers to this workspace (`WorkspaceGateway`) come through a socket file there.
    grants.push({ kind: 'lend', path: await realpath(handoff) });
    if (this.options.measured.namespaces) grants.push({ kind: 'show', path: '/etc/passwd', source: join(await realpath(handoff), 'passwd') });
    if (typeof workspace.containers === 'object') {
      grants.push({ kind: 'lend', path: workspace.containers.socket, optional: true });
      for (const path of [workspace.containers.client, workspace.containers.plugins]) grants.push({ kind: 'read', path, optional: true });
    }
    for (const path of [home, tools]) grants.push({ kind: 'write', path: await realpath(path) });
    grants.push({ kind: 'write', path: temporary }, { kind: 'write', path: root }, ...extra);
    for (const store of workspace.objects) {
      await mkdir(store, { recursive: true, mode: 0o700 });
      grants.push({ kind: 'read', path: await realpath(store) });
    }
    for (const repository of workspace.repositories) {
      const at = join(root, relative(workspace.rootPath, repository));
      if (at !== root) for (let folder = at; folder !== root; folder = dirname(folder)) grants.push({ kind: 'pin', path: folder });
      const git = join(at, '.git');
      // One still to be cloned is held in place by the next boundary, which its arrival changes (`identity`).
      if (await lstat(git).then(entry => entry.isDirectory(), () => false)) grants.push({ kind: 'pin', path: git });
    }
    // An outer folder is attached before what lies in it.
    const depth = (path: string) => path.split('/').length;
    return grants.map((grant, index) => ({ grant, index })).sort((left, right) => depth(left.grant.path) - depth(right.grant.path) || left.index - right.index).map(({ grant }) => grant);
  }

  /** `argv` as it runs inside the boundary of the workspace `path` lies in; null where commands run unconfined.
   * `lock`: a file held locked while the program lives; the launcher exits 75 when another holds it (Linux). */
  async confine(path: string, argv: readonly string[], options: BoundaryOptions & { lock?: string } = {}): Promise<ConfinedCommand | null> {
    const workspace = this.workspace(path);
    if (!workspace) return null;
    const { file, digest: policy, places } = await this.boundary(workspace, options, argv.length > 0);
    // Other rules make another boundary, so nothing new starts by the old ones where a program from before still runs.
    const name = digest(JSON.stringify([policy, await identity(places), RULES_BUILD])).slice(0, 32);
    if (this.options.measured.seatbelt) return { digest: name, argv: [SEATBELT, '-f', file, ...argv] };
    return { digest: name, argv: [await this.launcherPath(), ...options.listen ? ['--listen', options.listen] : [], ...options.lock ? ['--lock', options.lock] : [], file, ...argv] };
  }

  /** `argv`, GitSpace's git, started in `cwd` inside the boundary of the workspace `path` lies in, and where the process
   * for it starts; null where commands run unconfined. On Linux one boundary per workspace is kept running for these,
   * which run many times a minute; each still has its own process list and rules, and alone sees the folders in `extra`.
   * The workspace's own commands can't reach it. */
  async confineGit(path: string, argv: readonly string[], extra: readonly SandboxGrant[], cwd = path): Promise<{ argv: string[]; cwd: string } | null> {
    const found = this.workspace(path);
    if (!found) return null;
    // Only the workspace's own programs may be let set up a sandbox.
    const workspace = { ...found, ownSandboxes: false };
    if (this.options.measured.seatbelt) { const command = await this.confine(path, argv, { extra }); return command && { argv: command.argv, cwd }; }
    const lines = extra.flatMap(grant => ['--extra', policyLine(grant)]);
    const { file, digest: policy, places } = await this.boundary(workspace, {}, true);
    const [launcher, present] = await Promise.all([this.launcherPath(), identity(places)]);
    const key = JSON.stringify([policy, present]);
    let host = this.gitHosts.get(workspace.workspaceId);
    if (host?.key !== key || Date.now() - host.used >= GIT_HOST_MS) {
      const socket = join(this.folders(workspace.workspaceId).policies, `git-${randomUUID().slice(0, 8)}.sock`);
      host = { key, socket, used: 0, ready: startGitHost(launcher, socket, file) };
      const started = host;
      // The one it replaces finishes what it runs and ends on its own.
      this.gitHosts.set(workspace.workspaceId, started);
      const forget = () => { if (this.gitHosts.get(workspace.workspaceId) === started) this.gitHosts.delete(workspace.workspaceId); };
      void started.ready.then(({ ended }) => ended.then(forget), forget);
    }
    host.used = Date.now();
    await host.ready;
    return { argv: [launcher, '--join', host.socket, cwd, ...lines, '--', ...argv], cwd: '/' };
  }

  /** The launcher, put in place first where it isn't. */
  launcherPath(): Promise<string> {
    this.launcher ??= installLauncher(this.options.launchers ?? join(this.options.environmentRoot, 'sandbox')).catch((error: unknown) => { this.launcher = undefined; throw error; });
    return this.launcher;
  }

  /** Whether the programs of `workspace` can set up a sandbox of their own (`bwrap`, `unshare --mount`), and why not.
   * Under Landlock the kernel refuses every mount, and those need some; so their boundary leaves it out where the project
   * was let. The private file view keeps the rest out without it, in a view a program makes inside it too, so there is
   * nothing to leave out where a computer allows no such view (`partial`). Commands that are root (a cloud machine's) keep
   * it: root could write the kernel's settings through a /proc it mounted. */
  private ownSandboxes(workspace: SandboxWorkspace): 'yes' | 'not allowed' | 'not on this machine' {
    const { measured } = this.options;
    if (measured.seatbelt || !measured.namespaces || process.getuid?.() === 0) return 'not on this machine';
    return workspace.ownSandboxes ? 'yes' : 'not allowed';
  }

  /** The workspace's policy file, as written in the last seconds where `reuse` allows it. */
  private boundary(workspace: SandboxWorkspace, options: BoundaryOptions, reuse: boolean): Promise<Boundary> {
    const key = JSON.stringify([workspace.workspaceId, workspace.rootPath, workspace.repositories, workspace.ownSandboxes === true, options.extra ?? [], options.listen ?? null]);
    const known = options.listen === undefined && reuse ? this.recent.get(key) : undefined;
    if (known && Date.now() - known.at < RECENT_MS) return known.boundary;
    const boundary = this.policy(workspace, options);
    for (const [other, entry] of this.recent) if (Date.now() - entry.at >= RECENT_MS) this.recent.delete(other);
    this.recent.set(key, { at: Date.now(), boundary });
    void boundary.catch(() => this.recent.delete(key));
    return boundary;
  }

  /** Writes the workspace's policy where the launcher reads it. */
  private async policy(workspace: SandboxWorkspace, options: BoundaryOptions): Promise<Boundary> {
    const grants = await this.grants(workspace, options);
    const lines = grants.map(policyLine);
    const { measured } = this.options;
    const policy = measured.seatbelt ? seatbeltProfile(grants, { listen: options.listen, home: await realpath(homedir()) }) : [
      `namespaces\t${measured.namespaces ? 1 : 0}`,
      `landlock\t${measured.landlock >= USABLE_LANDLOCK && this.ownSandboxes(workspace) !== 'yes' ? 1 : 0}`,
      'sockets\t1',
      `scratch\t${this.gitScratch()}`,
      ...lines,
    ].map(line => `${line}\n`).join('');
    const file = join(this.folders(workspace.workspaceId).policies, digest(policy).slice(0, 32));
    if (!await access(file, constants.R_OK).then(() => true, () => false)) {
      const staged = `${file}.${randomUUID()}`;
      await writeFile(staged, policy, { mode: 0o400 });
      await rename(staged, file);
    }
    const places = [...workspace.repositories.map(repository => join(repository, '.git')), ...grants.filter(grant => grant.kind === 'write' && !grant.optional).map(grant => grant.path)];
    return { file, digest: digest(policy), places };
  }

  /** Lines telling an agent why a command failed at the boundary, for the paths and programs its `output` names; empty
   * when it names none. `cwd`: where it ran. */
  async refusals(path: string, output: string): Promise<string> {
    const workspace = this.workspace(path);
    if (!workspace) return '';
    const failure = /No such file or directory|ENOENT|Permission denied|EACCES|Operation not permitted|EPERM|Read-only file system|EROFS|Device or resource busy|EBUSY|cannot access|not found/u;
    // A shell's own name (`/bin/bash: line 1: `) is not what was refused.
    const lines = output.split('\n').filter(line => failure.test(line)).slice(-200).map(line => line.replace(/^\S+: line \d+: /u, ''));
    const allowed = (await this.grants(workspace)).filter(grant => grant.kind !== 'pin');
    const real = await realpath(homedir());
    const named = new Set<string>();
    const readOnly = new Set<string>();
    for (const line of lines) {
      for (const [found] of line.matchAll(/(?<![\w.~:/-])\/[^\s'"`:;,()[\]<>|]+/gu)) {
        // As written: whether it is there, or where a link leads, is not told.
        const target = resolve(found);
        const grant = allowed.filter(entry => inside(entry.path, target)).at(-1);
        if (grant?.kind === 'read' || grant?.kind === 'lend') { if (/Read-only|EROFS|Permission denied|EACCES|not permitted|EPERM|busy|EBUSY/u.test(line)) readOnly.add(target); }
        else if (!grant && (inside(real, target) || ['/home', '/root', '/Users', '/mnt', '/media', '/srv', '/var', '/run', '/tmp', '/private', '/Volumes', this.options.environmentRoot].some(area => inside(area, target))) && !(this.options.measured.namespaces && inside('/tmp', target))) named.add(target);
      }
    }
    const notes: string[] = [];
    for (const target of [...named].slice(0, 5)) notes.push(`${target} is outside this workspace: its commands may not reach it.`);
    for (const target of [...readOnly].slice(0, 5)) notes.push(`${target} is read-only for this workspace’s commands.`);
    if (workspace.containers === undefined && /docker\.sock|docker (?:daemon|API)|docker: (?:command )?not found|docker.*Permission denied/iu.test(output)) notes.push('Docker is not available to this workspace’s commands: the computer’s own can open every file on it, other projects’ included, and this computer can’t give projects one of their own.');
    if (/no new privileges|sudo: (?:effective uid|unable|\/)|must be setuid/u.test(output)) notes.push('sudo does not work in this workspace’s commands: they never get more rights than they start with. Ask a person to install what needs it.');
    const sandboxes = this.ownSandboxes(workspace);
    if (sandboxes !== 'yes' && !this.options.measured.seatbelt && REFUSED_MOUNT.test(output)) notes.push(sandboxes === 'not allowed'
      ? 'Programs in this project may not set up a sandbox of their own (`bwrap`, `unshare --mount`), so no command can mount anything. A Lead of the project, or an Owner or Admin of the team, can allow it: Project settings › Environment › Command sandbox.'
      : 'Programs can’t set up a sandbox of their own (`bwrap`, `unshare --mount`) on this machine, whatever the project allows: that needs a machine that says Full and whose commands aren’t root. Use one, or do it in a container.');
    for (const { name, missing, instead } of NOT_SIGNED_IN) if (missing.test(output)) notes.push(`${name} isn’t signed in here: a workspace’s commands have a home folder of their own, without the logins of the computer’s user. ${instead ?? 'Whoever holds this workspace can sign in in its terminal. Ask them with a question card, and never for a token or password in the chat.'}`);
    // Not something to ask a person about, so it comes without the advice below.
    const again = typeof workspace.containers === 'object' && workspace.containers.renewed && /Cannot connect to the Docker daemon|error during connect|unexpected EOF|connection reset|broken pipe/iu.test(output)
      ? '\n[GitSpace sandbox]\n- This project’s Docker was just started again, to run by this release’s rules. Its images and volumes are kept, and containers that ran are started again. Run the command again.\n' : '';
    if (!notes.length) return again;
    return `${again}\n[GitSpace sandbox]\n${notes.map(note => `- ${note}`).join('\n')}\n- Trying again won’t change this. Ask a person if the work needs it.\n`;
  }
}

let current: CommandSandbox | null = null;
/** Sets this process's sandbox; every program it starts for a workspace goes through it. Null: none is configured (a
 * tool or test that runs no machine), and programs run unconfined. */
export function configureCommandSandbox(sandbox: CommandSandbox | null): void { current = sandbox; }
export function commandSandbox(): CommandSandbox | null { return current; }

/** `argv` for a program working in `path`, inside its workspace's boundary where this machine applies one. Every
 * program a machine starts for a workspace without its process broker starts with this. */
export async function confinedCommand(path: string, argv: readonly string[], options: { extra?: readonly SandboxGrant[] } = {}): Promise<string[]> {
  return (await current?.confine(path, argv, options))?.argv ?? [...argv];
}

/** The folder GitSpace makes the folders of its git operations in (`GitScratch`). */
export function gitScratchRoot(): string { return current?.applies ? current.gitScratch() : tmpdir(); }
