// This machine's command sandbox (#173): what the computer can apply, measured once when the machine starts, and the
// setting its Owners and Admins gave it (`commandSandbox` on its definition). `@gitspace/supervisor` applies it.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CONTAINERS_REPORTS, MACHINE_FEATURES, OUTSIDE_NAMED_MAX, commandSandboxFeature, containersFeature, homeCopiesFeature, outsideFeature, parseCommandSandbox, commandSandboxSettingSchema, type CommandSandboxReport, type CommandSandboxSetting } from '@gitspace/protocol/deployment';
import { MACHINE_LOGINS, machineLoginFeature } from '@gitspace/protocol/machine-logins';
import { BoundaryStrengthSchema, CommandSandbox, checkCommandSandbox, commandSandbox, computerStart, configureCommandSandbox, foundLogins, isBehind, measureCommandSandbox, type BoundaryStrength, type CommandSandboxOptions } from '@gitspace/supervisor';
import { clonesFiles } from './project-home-files.js';

/** What the machine's process last reported, for the host that started it: the host runs no commands and measures
 * nothing, but its relay connection carries the machine's features. */
const reportFile = (environmentRoot: string) => join(environmentRoot, 'command-sandbox-report');
export function hostCommandSandboxReport(environmentRoot: string): CommandSandboxReport {
  try { return parseCommandSandbox(readFileSync(reportFile(environmentRoot), 'utf8')) ?? 'none'; } catch { return 'none'; }
}

/** The last setting read from the account, for a start that can't read it. Commands can't reach it. */
const settingFile = (environmentRoot: string) => join(environmentRoot, 'command-sandbox-setting');
/** The boundary everything was last found in, and else what still ran outside of it, as features. */
const insideFile = (environmentRoot: string) => join(environmentRoot, 'command-sandbox-inside');
const outsideFile = (environmentRoot: string) => join(environmentRoot, 'command-sandbox-outside');
let inside: BoundaryStrength | null = null;
/** The start of the computer (`computerStart`) during which this machine last ran commands with nothing around them;
 * empty when it never did. A program made then to go unnoticed (`programsLeft`) can run until the computer restarts. */
const bareFile = (environmentRoot: string) => join(environmentRoot, 'command-sandbox-bare');
let untilRestart = false;
/** Every release without a sandbox makes this folder when it starts, and none with one does: it tells that one ran since
 * this machine last looked. */
const FORMER_CREDENTIALS = 'github-credentials';
const readText = (path: string): string => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };

/** What this machine tells its sandbox; what the computer can apply and the setting are found here. */
export type MachineSandboxOptions = Omit<CommandSandboxOptions, 'measured' | 'setting' | 'expected'>;

/** What every workspace may read of a source checkout the machine runs from: its programs and what they load. Not the
 * whole: a developer keeps settings with logins beside them. */
export async function sourcePrograms(root: string): Promise<string[]> {
  const packages = join(root, 'packages');
  return [join(root, 'node_modules'), join(root, 'package.json'), ...(await readdir(packages)).flatMap(name => ['src', 'node_modules', 'package.json', 'tsconfig.json'].map(part => join(packages, name, part)))];
}

/** What this machine knows of its earlier runs: whether one had no sandbox since the computer started, and else whether
 * everything was found inside. */
async function readHistory(environmentRoot: string): Promise<void> {
  const text = (path: string) => readFile(path, 'utf8').catch(() => null);
  const [bare, reported, start] = await Promise.all([text(bareFile(environmentRoot)), text(reportFile(environmentRoot)), computerStart()]);
  const former = join(environmentRoot, FORMER_CREDENTIALS);
  if (existsSync(former) || (bare === null && reported !== null)) {
    await ranBare(environmentRoot);
    await rm(former, { recursive: true, force: true });
    return;
  }
  if (bare === null) await replaceFile(bareFile(environmentRoot), '');
  untilRestart = Boolean(bare) && (start === null || bare === start);
  inside = await readFile(insideFile(environmentRoot), 'utf8').then(value => BoundaryStrengthSchema.parse(JSON.parse(value)), () => null);
}

/** Measures the computer and applies the sandbox to every command from here on. That it applied one is kept: a later
 * start that can't refuses commands instead of running them with nothing around them. */
export async function startCommandSandbox(options: MachineSandboxOptions, measure = measureCommandSandbox): Promise<void> {
  // What git operations of an earlier machine process left.
  await rm(join(options.environmentRoot, 'scratch'), { recursive: true, force: true });
  const measured = await measure(join(options.environmentRoot, 'sandbox'));
  // Seatbelt's rules differ between macOS releases, and rules one doesn't take would refuse every command. So this Mac
  // tries the whole boundary first. It says "Full" only when all of it held, "Partial" when no more than names or
  // terminals showed, and "Not sandboxed" when anything else got out or programs don't run in it.
  if (measured.seatbelt) {
    const check = await checkCommandSandbox({ programs: options.shared });
    const failed = check.results.filter(result => !result.held && !result.network);
    if (failed.length || !check.results.length) {
      console.error(JSON.stringify({ event: 'command_sandbox_unusable', failed: failed.map(({ name, detail, gap }) => ({ name, detail, gap })) }));
      if (check.results.length && failed.every(result => result.gap)) measured.gaps = true;
      else measured.seatbelt = false;
    }
  }
  const setting = commandSandboxSettingSchema.catch('on').parse(await readFile(settingFile(options.environmentRoot), 'utf8').catch(() => 'on'));
  const applied = join(options.environmentRoot, 'command-sandbox-applied');
  const expected = await readFile(applied).then(() => true, () => false);
  const sandbox = new CommandSandbox({ ...options, measured, setting, expected });
  if (sandbox.level !== 'none' && !expected) await replaceFile(applied, sandbox.level);
  if (sandbox.lost) console.error(JSON.stringify({ event: 'command_sandbox_lost', measured }));
  await readHistory(options.environmentRoot);
  await configure(sandbox);
}

async function configure(sandbox: CommandSandbox): Promise<void> {
  const { environmentRoot, setting } = sandbox.options;
  // Whatever starts from here on is in no boundary.
  if (setting === 'off' || !(sandbox.applies || sandbox.refuses || sandbox.lost)) await ranBare(environmentRoot);
  configureCommandSandbox(sandbox);
  await replaceFile(reportFile(environmentRoot), commandSandboxReport());
}

/** Records that commands run, or ran, with nothing around them during this start of the computer. A later boundary finds
 * what they left outside. */
async function ranBare(environmentRoot: string): Promise<void> {
  inside = null;
  untilRestart = true;
  await replaceFile(bareFile(environmentRoot), await computerStart() ?? 'unknown');
  await rm(insideFile(environmentRoot), { force: true });
}

async function replaceFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(`${path}.next`, text, { mode: 0o600 });
  await rename(`${path}.next`, path);
}

/** Whether nothing GitSpace started for a workspace runs in less of a boundary than programs get now, as far as this
 * machine has made sure (`BoundaryRenewal`). */
export function everythingInside(): boolean {
  const wanted = commandSandbox()?.strength ?? null;
  return wanted === null || !isBehind(inside, wanted);
}

/** Records that everything runs in a boundary of `strength`, so a later start need not look again. */
export async function allInside(strength: BoundaryStrength): Promise<void> {
  const sandbox = commandSandbox();
  if (!sandbox) return;
  const { environmentRoot } = sandbox.options;
  inside = strength;
  await replaceFile(insideFile(environmentRoot), JSON.stringify(strength));
  await rm(outsideFile(environmentRoot), { force: true });
  await replaceFile(reportFile(environmentRoot), commandSandboxReport());
}

/** Records what still runs outside, for the machine's report. Returns whether that is news. */
export async function showOutside(running: readonly { workspaceId: string; programs: number }[]): Promise<boolean> {
  const environmentRoot = commandSandbox()?.options.environmentRoot;
  if (environmentRoot === undefined) return false;
  const text = running.slice(0, OUTSIDE_NAMED_MAX).flatMap(({ workspaceId, programs }) => outsideFeature(workspaceId, programs) ?? []).join('\n');
  if (readText(outsideFile(environmentRoot)) === text) return false;
  await replaceFile(outsideFile(environmentRoot), text);
  return true;
}

/** Applies the machine's setting to commands started from now on; `BoundaryRenewal` ends what ran in less. Returns
 * whether it changed. */
export async function applyCommandSandboxSetting(setting: CommandSandboxSetting): Promise<boolean> {
  const sandbox = commandSandbox();
  if (!sandbox || sandbox.options.setting === setting) return false;
  await replaceFile(settingFile(sandbox.options.environmentRoot), setting);
  await configure(new CommandSandbox({ ...sandbox.options, setting }));
  return true;
}

/** Looks whether an administrator has allowed the launcher what this computer kept from it, and applies the whole
 * sandbox to commands started from then on (`BoundaryRenewal` ends the others). Returns whether it changed. */
export async function allowedCommandSandbox(measure = measureCommandSandbox): Promise<boolean> {
  const sandbox = commandSandbox();
  if (!sandbox?.options.measured.restricted) return false;
  const measured = await measure(join(sandbox.options.environmentRoot, 'sandbox'));
  // The setting may have changed meanwhile.
  if (measured.restricted || commandSandbox() !== sandbox) return false;
  await configure(new CommandSandbox({ ...sandbox.options, measured }));
  return true;
}

export function commandSandboxReport(): CommandSandboxReport {
  const sandbox = commandSandbox();
  if (!sandbox) return 'none';
  if (sandbox.options.setting === 'off') return 'off';
  if (sandbox.refuses) return 'refused';
  if (sandbox.lost) return 'lost';
  if (!everythingInside()) return 'earlier';
  if (sandbox.level === 'full') return untilRestart ? 'restart' : 'full';
  return sandbox.options.measured.restricted ? 'restricted' : sandbox.level;
}

/** The folders project homes and workspaces' own homes are kept in: a copy goes from the first to the second. */
export const homeFolders = (environmentRoot: string) => ({ projects: join(environmentRoot, 'project-homes'), workspaces: join(environmentRoot, 'workspaces') });

/** Whether projects here get a Docker of their own (`ContainerEngines.look`): a containers report, or nothing. */
export const containersReportFile = (environmentRoot: string) => join(environmentRoot, 'containers-report');

/** The logins of the computer's user, by tool, as this machine last found them. */
const loginsFile = (environmentRoot: string) => join(environmentRoot, 'logins-found');
/** Looks which logins the computer's user has, for that person to let projects use. On a computer that is nobody's own
 * there are none to let in, so none is looked for. Returns whether that is news. */
export async function lookForLogins(personal: boolean): Promise<boolean> {
  const sandbox = commandSandbox();
  if (sandbox?.options.loginHome === undefined) return false;
  const { environmentRoot, loginHome } = sandbox.options;
  const found = personal ? (await foundLogins(loginHome)).join('\n') : '';
  if (readText(loginsFile(environmentRoot)) === found) return false;
  await replaceFile(loginsFile(environmentRoot), found);
  return true;
}

/** What this machine reports in `features`: its build's (`MACHINE_FEATURES`), then its command sandbox and, where that
 * applies, whether projects get a Docker of their own, the logins found (`lookForLogins`) and how it copies project
 * homes, tried on their folders each time. The host reports for the machine it started, whose answer (`report`) and
 * state folder it passes. */
export function reportedMachineFeatures(report: CommandSandboxReport = commandSandboxReport(), environmentRoot = commandSandbox()?.options.environmentRoot): string[] {
  const features = [...MACHINE_FEATURES, commandSandboxFeature(report)];
  if (environmentRoot === undefined || !['full', 'partial', 'restricted', 'earlier', 'restart'].includes(report)) return features;
  if (report === 'earlier') features.push(...readText(outsideFile(environmentRoot)).split('\n').filter(Boolean));
  const written = readText(containersReportFile(environmentRoot)), containers = CONTAINERS_REPORTS.find(value => value === written);
  if (containers) features.push(containersFeature(containers));
  const logins = readText(loginsFile(environmentRoot)).split('\n');
  features.push(...MACHINE_LOGINS.filter(login => logins.includes(login)).map(machineLoginFeature));
  const { projects, workspaces } = homeFolders(environmentRoot);
  for (const folder of [projects, workspaces]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  return [...features, homeCopiesFeature(clonesFiles(projects, workspaces) ? 'instant' : 'full')];
}
