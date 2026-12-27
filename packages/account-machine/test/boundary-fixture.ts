// Two workspaces of two projects on one machine, with its command sandbox as the machine sets it up, for tests that try
// to leave one of them. Each boundary this computer can apply is tried: the whole one, Landlock without namespaces (as
// where the system blocks them), and the whole one of a project whose programs may set up sandboxes of their own.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { RuntimeAttachmentSchema, RuntimeToolDispatchSchema } from '@gitspace/protocol-runtime';
import { executeMachineTool, runBashCommand, runSupervisorCommand, type LocalAttachment, type MachineToolOptions } from '@gitspace/runtime-machine';
import { CommandSandbox, closeDaemonClients, configureCommandSandbox, measureCommandSandbox, sandboxLevel, stopProjectBrokers, type SandboxMeasurement } from '@gitspace/supervisor';
import { sourcePrograms } from '../src/command-sandbox.js';
import type { ContainerEngines } from '../src/container-engines.js';

const linux = process.platform === 'linux';
// Beside the checkouts and not in /tmp, which every boundary replaces with the workspace's own folder.
const base = linux ? await mkdtemp(join(homedir(), '.gsb-')) : '';
const shared = await sourcePrograms(join(import.meta.dir, '../../..'));
/** Where the launcher is put: a folder an administrator has allowed private file views, where a computer needs that
 * (`gitspace machine allow-full-sandbox`), else one of the test's own. */
export const launchers = process.env.GITSPACE_SANDBOX_LAUNCHERS ?? join(base, 'launchers');
export const measured: SandboxMeasurement = linux ? await measureCommandSandbox(launchers) : { namespaces: false, landlock: 0, sockets: false, seatbelt: false };
/** What a boundary is made of: what the computer can apply, and whether people let the project's programs set up a
 * sandbox of their own. */
export type Applied = SandboxMeasurement & { ownSandboxes?: boolean };
const states: [string, 'full' | 'partial', Applied][] = [
  ['full', 'full', measured],
  ['partial', 'partial', { ...measured, namespaces: false }],
  ['full with sandboxes of its own', 'full', { ...measured, ownSandboxes: true }],
];
/** Those this computer can apply as this process runs. The others are left out, never tried with nothing around the
 * commands. */
export const boundaries = states.filter(([, level, applied]) => sandboxLevel(applied) === level).map(([name, , applied]): [string, Applied] => [name, applied]);
/** Why some are missing, for the test that requires all of them. */
export const missing = states.filter(([name]) => !boundaries.some(([applied]) => applied === name)).map(([name]) => `${name}${measured.watched ? ': something watches this process’s system calls already (another sandbox?); run the tests from an ordinary terminal' : ''}`);
/** Whether this computer can apply any; tests that need one skip where it can't. */
export const applicable = boundaries.length > 0;
if (missing.length) console.warn('SKIPPED: boundaries this computer can’t apply here', missing, measured);
/** For a test file's last `afterAll`. */
export const removeBoundaryFixtures = async (): Promise<void> => { if (base) await rm(base, { recursive: true, force: true }); };

/** Python that asks for up to 600 user namespaces, says how many it got, and holds them for as long as the file it makes
 * at its first argument is there. */
export const HOLD_NAMESPACES = `
import ctypes, os, sys, time
libc, held = ctypes.CDLL(None), []
while len(held) < 600:
    ready, made = os.pipe()
    child = os.fork()
    if not child:
        os.write(made, b"1" if libc.unshare(0x10000000) == 0 else b"0")
        time.sleep(60)
    got = os.read(ready, 1) == b"1"
    os.close(ready); os.close(made)
    if got: held.append(os.open("/proc/%d/ns/user" % child, os.O_RDONLY))
    os.kill(child, 9); os.waitpid(child, 0)
    if not got: break
print("held", len(held), flush=True)
if len(sys.argv) > 1:
    open(sys.argv[1], "w").close()
    while os.path.exists(sys.argv[1]): time.sleep(0.2)
`;
/** Python that asks for a lease on each file named, and prints the error's number, or 0. */
export const TAKE_LEASE = `
import fcntl, sys
for path in sys.argv[1:]:
    file = open(path)
    fcntl.fcntl(file, fcntl.F_SETFD, fcntl.fcntl(file, fcntl.F_GETFD))
    try: fcntl.fcntl(file, 1024, fcntl.F_RDLCK); print(path, 0)
    except OSError as error: print(path, error.errno)
`;

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(['git', '-c', 'user.name=Maya', '-c', 'user.email=maya@crumbco.example', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [code, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(error);
  return output;
}

export function attachment(projectId: string, workspaceId: string, rootPath: string): LocalAttachment {
  return {
    attachment: RuntimeAttachmentSchema.parse({ projectId, workspaceId, attachmentId: `attachment-${workspaceId}`, machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: [], updatedAt: new Date().toISOString() }),
    rootPath, executionSecret: 'secret', prerequisitesComplete: true,
  };
}

/** `storefront` is the workspace commands try to leave; `secret` is a file of `ledger`, a workspace of another project.
 * `engines`: the projects' container engines, for a test of those. `home`: a folder all of it lies in besides. */
export function boundaryFixture(name: string, applied: Applied, engines?: Pick<ContainerEngines, 'of' | 'open'>, home = '') {
  const root = join(base, name.replace(/\B\w|\s/gu, ''), home);
  const state = join(root, 'state');
  const storefront = attachment('riverbend-bakery', 'storefront', join(root, 'spaces/riverbend-bakery/storefront'));
  const ledger = attachment('crumb-co', 'ledger', join(root, 'spaces/crumb-co/ledger'));
  const checkouts = [storefront, ledger];
  const previousHome = process.env.GITSPACE_SUPERVISOR_HOME;
  const options: MachineToolOptions = { runCommand: runSupervisorCommand, environmentRevision: async () => null };
  const dispatch = (local: LocalAttachment, tool: string, args: Record<string, unknown>) => RuntimeToolDispatchSchema.parse({
    conversationKind: 'main', version: 1, conversationId: 'conversation', taskId: 'task', attachmentId: local.attachment.attachmentId, projectId: local.attachment.projectId, workspaceId: local.attachment.workspaceId, machineId: 'machine', generation: 1,
    requestId: crypto.randomUUID(), attemptId: crypto.randomUUID(), tool, args, deadlineAt: new Date(Date.now() + 60_000).toISOString(), replay: 'unsafe',
  });
  const temporaryFolder = async (workspaceId: string) => { const folder = join(root, 't', workspaceId); await mkdir(folder, { recursive: true, mode: 0o700 }); return folder; };
  const sandbox = new CommandSandbox({
    environmentRoot: state, launchers, measured: applied, setting: 'on', shared, checkoutRoots: () => [join(root, 'spaces')],
    workspaceOf: path => {
      const local = checkouts.find(entry => path === entry.rootPath || path.startsWith(`${entry.rootPath}/`));
      return local ? { workspaceId: local.attachment.workspaceId, rootPath: local.rootPath, repositories: [local.rootPath], objects: [join(root, 'spaces/.gitspace-objects', local.attachment.projectId)], containers: engines?.of(local.attachment.projectId), ownSandboxes: applied.ownSandboxes } : null;
    },
    temporaryFolder,
    beforeUse: async workspace => {
      const local = checkouts.find(entry => entry.rootPath === workspace.rootPath);
      if (local) await engines?.open(local.attachment.projectId);
    },
  });
  return {
    root, state, storefront, ledger, checkouts, secret: join(ledger.rootPath, 'prices.txt'), options, dispatch, sandbox, temporaryFolder,
    /** Runs `command` as the agent's `bash` tool does and returns what the agent reads. */
    async bash(command: string, local = storefront, environment: Record<string, string> = {}): Promise<string> {
      const content = await runBashCommand(dispatch(local, 'bash', { command }), local, new AbortController().signal, { ...options, environment: async checkout => ({ ...checkout, ...environment }) });
      return content.flatMap(item => item.type === 'text' ? [item.text] : []).join('');
    },
    /** Runs another of the agent's tools in `storefront`. */
    async tool(tool: string, args: Record<string, unknown>): Promise<string> {
      return (await executeMachineTool(dispatch(storefront, tool, args), storefront, new AbortController().signal, options)).flatMap(item => item.type === 'text' ? [item.text] : []).join('');
    },
    async open(): Promise<void> {
      process.env.GITSPACE_SUPERVISOR_HOME = join(root, 's');
      for (const { rootPath } of checkouts) {
        await mkdir(rootPath, { recursive: true });
        await git(rootPath, 'init', '-q', '-b', 'main');
        await writeFile(join(rootPath, 'prices.txt'), `prices of ${rootPath.split('/').at(-1)}\n`);
        await git(rootPath, 'add', '.');
        await git(rootPath, 'commit', '-qm', 'Add prices');
      }
      await mkdir(join(state, 'executor'), { recursive: true });
      await writeFile(join(state, 'executor/attempts.sqlite'), 'execution-secret');
      await mkdir(join(state, 'git-identity'), { recursive: true });
      await writeFile(join(state, 'git-identity/id_ed25519'), 'team-ssh-key');
      configureCommandSandbox(sandbox);
    },
    async close(): Promise<void> {
      for (const { rootPath } of checkouts) await stopProjectBrokers(rootPath);
      await closeDaemonClients();
      configureCommandSandbox(null);
      if (previousHome === undefined) delete process.env.GITSPACE_SUPERVISOR_HOME; else process.env.GITSPACE_SUPERVISOR_HOME = previousHome;
    },
  };
}
