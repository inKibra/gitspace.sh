// This machine's command sandbox (#173): what the computer can apply, measured once when the machine starts, and the
// setting its Owners and Admins gave it (`commandSandbox` on its definition). `@gitspace/supervisor` applies it.
import { mkdirSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CONTAINERS_REPORTS, MACHINE_FEATURES, commandSandboxFeature, containersFeature, homeCopiesFeature, parseCommandSandbox, commandSandboxSettingSchema, type CommandSandboxReport, type CommandSandboxSetting } from '@gitspace/protocol/deployment';
import { CommandSandbox, checkCommandSandbox, commandSandbox, configureCommandSandbox, measureCommandSandbox, type CommandSandboxOptions } from '@gitspace/supervisor';
import { clonesFiles } from './project-home-files.js';

/** What the machine's process last reported, for the host that started it: the host runs no commands and measures
 * nothing, but its relay connection carries the machine's features. */
const reportFile = (environmentRoot: string) => join(environmentRoot, 'command-sandbox-report');
export function hostCommandSandboxReport(environmentRoot: string): CommandSandboxReport {
  try { return parseCommandSandbox(readFileSync(reportFile(environmentRoot), 'utf8')) ?? 'none'; } catch { return 'none'; }
}

/** The last setting read from the account, for a start that can't read it. Commands can't reach it. */
const settingFile = (environmentRoot: string) => join(environmentRoot, 'command-sandbox-setting');

/** What this machine tells its sandbox; what the computer can apply and the setting are found here. */
export type MachineSandboxOptions = Omit<CommandSandboxOptions, 'measured' | 'setting' | 'expected'>;

/** What every workspace may read of a source checkout the machine runs from: its programs and what they load. Not the
 * whole: a developer keeps settings with logins beside them. */
export async function sourcePrograms(root: string): Promise<string[]> {
  const packages = join(root, 'packages');
  return [join(root, 'node_modules'), join(root, 'package.json'), ...(await readdir(packages)).flatMap(name => ['src', 'node_modules', 'package.json', 'tsconfig.json'].map(part => join(packages, name, part)))];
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
  await configure(sandbox);
}

async function configure(sandbox: CommandSandbox): Promise<void> {
  configureCommandSandbox(sandbox);
  await replaceFile(reportFile(sandbox.options.environmentRoot), commandSandboxReport());
}

async function replaceFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(`${path}.next`, text, { mode: 0o600 });
  await rename(`${path}.next`, path);
}

/** Applies the machine's setting to commands started from now on; what already runs stays as it started. Returns
 * whether it changed. */
export async function applyCommandSandboxSetting(setting: CommandSandboxSetting): Promise<boolean> {
  const sandbox = commandSandbox();
  if (!sandbox || sandbox.options.setting === setting) return false;
  await replaceFile(settingFile(sandbox.options.environmentRoot), setting);
  await configure(new CommandSandbox({ ...sandbox.options, setting }));
  return true;
}

/** Looks whether an administrator has allowed the launcher what this computer kept from it, and applies the whole
 * sandbox to commands started from then on. Returns whether it changed. */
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
  return sandbox.level === 'partial' && sandbox.options.measured.restricted ? 'restricted' : sandbox.level;
}

/** The folders project homes and workspaces' own homes are kept in: a copy goes from the first to the second. */
export const homeFolders = (environmentRoot: string) => ({ projects: join(environmentRoot, 'project-homes'), workspaces: join(environmentRoot, 'workspaces') });

/** Whether projects here get a Docker of their own (`ContainerEngines.look`): a containers report, or nothing. */
export const containersReportFile = (environmentRoot: string) => join(environmentRoot, 'containers-report');

/** What this machine reports in `features`: its build's (`MACHINE_FEATURES`), then its command sandbox and, where that
 * applies, whether projects get a Docker of their own and how it copies project homes, tried on their folders each time.
 * The host reports for the machine it started, whose answer (`report`) and state folder it passes. */
export function reportedMachineFeatures(report: CommandSandboxReport = commandSandboxReport(), environmentRoot = commandSandbox()?.options.environmentRoot): string[] {
  const features = [...MACHINE_FEATURES, commandSandboxFeature(report)];
  if (environmentRoot === undefined || (report !== 'full' && report !== 'partial' && report !== 'restricted')) return features;
  let written = '';
  try { written = readFileSync(containersReportFile(environmentRoot), 'utf8'); } catch { /* Not looked at yet. */ }
  const containers = CONTAINERS_REPORTS.find(value => value === written);
  if (containers) features.push(containersFeature(containers));
  const { projects, workspaces } = homeFolders(environmentRoot);
  for (const folder of [projects, workspaces]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  return [...features, homeCopiesFeature(clonesFiles(projects, workspaces) ? 'instant' : 'full')];
}
