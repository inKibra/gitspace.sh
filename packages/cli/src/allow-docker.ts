// `gitspace machine allow-docker`: sets this computer up, once, so that each project here gets a Docker of its own. Asks
// for an administrator only for what the system keeps to them: three small packages, a range of user ids and, on Ubuntu
// from 23.10 on, the launcher's profile. Docker's own programs go into GitSpace's folder; no service is installed, and a
// Docker the computer has already stays as it is.
import { realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { containerSystem, freeIds, IDS_NEEDED, installContainerPrograms, installedContainerPrograms, type ContainerSystem } from '@gitspace/account-machine';
import { launcherProfile, measureCommandSandbox, sandboxLevel, type SandboxMeasurement } from '@gitspace/supervisor';

/** What an administrator does: `script` is run by the shell as root, with `values` as `$1` and on. */
export interface AdministratorStep { readonly script: string; readonly values: readonly string[]; readonly says: string }

async function asAdministrator(steps: readonly AdministratorStep[]): Promise<number> {
  for (const { script, values } of steps) {
    const child = Bun.spawn(['sudo', 'sh', '-ec', script, 'sh', ...values], { env: process.env, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
    const code = await child.exited;
    if (code !== 0) return code;
  }
  return 0;
}

const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** What is missing here that needs an administrator, in order. */
async function missingSteps(launchers: string, measured: SandboxMeasurement, system: ContainerSystem, ids: readonly string[]): Promise<AdministratorStep[]> {
  const steps: AdministratorStep[] = [];
  if (measured.restricted) {
    const { path, text } = launcherProfile(await realpath(launchers));
    steps.push({ script: 'printf %s "$2" > "$1" && chmod 0644 "$1" && apparmor_parser -r "$1"', values: [path, text], says: `lets GitSpace’s launcher, and no other program, give programs their own view of this computer (${path})` });
  }
  if (system.packages.length) steps.push({ script: 'apt-get update && apt-get install -y --no-install-recommends "$@"', values: system.packages, says: `installs ${system.packages.join(', ')} from this system’s own packages` });
  if (!system.users || !system.groups) {
    const start = freeIds(...ids), range = `${start}-${start + IDS_NEEDED - 1}`;
    steps.push({ script: 'usermod --add-subuids "$1" --add-subgids "$1" "$2"', values: [range, userInfo().username], says: `gives ${userInfo().username} the unused user ids ${range} for the users inside containers` });
  }
  return steps;
}

export interface AllowDockerOptions {
  readonly print: boolean;
  /** Starts an engine of its own and asks it something; what went wrong, or null. */
  readonly attempt: () => Promise<string | null>;
  readonly measure?: (folder: string) => Promise<SandboxMeasurement>;
  readonly system?: () => Promise<ContainerSystem>;
  readonly administrator?: (steps: readonly AdministratorStep[]) => Promise<number>;
  readonly install?: (environmentRoot: string) => Promise<unknown>;
  readonly apt?: boolean;
}

/** Sets the computer up and says what came of it. `launchers`: the folder the machine keeps its launcher in;
 * `environmentRoot`: the machine's state. `print`: only shows what an administrator would run. */
export async function allowDocker(environmentRoot: string, launchers: string, options: AllowDockerOptions): Promise<{ text: string; done: boolean }> {
  const { print, attempt, measure = measureCommandSandbox, system = containerSystem, administrator = asAdministrator, install = installContainerPrograms, apt = Bun.which('apt-get') !== null } = options;
  if (process.platform !== 'linux') return { text: 'On a Mac, GitSpace can’t give projects a Docker of their own yet: containers need Linux.', done: false };
  if (process.getuid?.() === 0) return { text: 'Run this as the user GitSpace runs as, not as root. Where GitSpace itself runs as root, projects get no Docker: a container’s root would be the computer’s.', done: false };
  const measured = await measure(launchers);
  if (sandboxLevel(measured) !== 'full' && !measured.restricted) return { text: 'Projects get a Docker of their own only where GitSpace applies the whole sandbox, which this computer can’t. `gitspace machine check-sandbox` shows what it can apply.', done: false };
  const found = await system();
  if (found.packages.length && !apt) return { text: `Install these first, with this system’s own tools: newuidmap and newgidmap (often “uidmap” or “shadow-utils”), slirp4netns, iptables. Missing by their Debian names: ${found.packages.join(', ')}. Then run this again.`, done: false };
  const ids = await Promise.all(['/etc/subuid', '/etc/subgid'].map(path => Bun.file(path).text().catch(() => '')));
  const steps = await missingSteps(launchers, measured, found, ids);
  if (print) {
    const text = steps.map(({ script, values, says }) => `# ${says[0]?.toUpperCase()}${says.slice(1)}.\nsudo sh -ec ${quoted(script)} sh ${values.map(quoted).join(' ')}`).join('\n\n');
    return { text: text || 'There is nothing an administrator has to do here.', done: true };
  }
  if (steps.length) {
    console.log(`This gives each project on this computer a Docker of its own. It asks for an administrator’s password, because it\n${steps.map(({ says }) => `  - ${says}`).join('\n')}`);
    const code = await administrator(steps);
    if (code !== 0) return { text: `That did not finish (exit code ${code}), so projects here have no Docker yet. \`gitspace machine allow-docker --print\` shows the commands, to run them another way. Running this again continues.`, done: false };
  }
  if ((await installedContainerPrograms(environmentRoot))?.older !== false) console.log('Getting Docker’s own programs (about 180 MB, once; they go into GitSpace’s folder) …');
  await install(environmentRoot);
  const failure = await attempt();
  if (failure !== null) return { text: `Everything is in place, but a container engine did not start: ${failure}`, done: false };
  return { text: 'Done. Each project here has a Docker of its own: a running machine offers it within a minute, for commands started after that. `docker` and `docker compose` work in its workspaces, and open only that project’s folders.', done: true };
}
