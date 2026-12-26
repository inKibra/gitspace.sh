// This machine's command sandbox (#173): what the computer can apply, measured once when the machine starts, and the
// setting its Owners and Admins gave it (`commandSandbox` on its definition). `@gitspace/supervisor` applies it.
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { MACHINE_FEATURES, commandSandboxFeature, parseCommandSandbox, commandSandboxSettingSchema, type CommandSandboxReport, type CommandSandboxSetting } from '@gitspace/protocol/deployment';
import { CommandSandbox, checkCommandSandbox, commandSandbox, configureCommandSandbox, measureCommandSandbox, type CommandSandboxOptions } from '@gitspace/supervisor';

/** What the machine's process last reported, for the host that started it: the host runs no commands and measures
 * nothing, but its relay connection carries the machine's features. */
const reportFile = (environmentRoot: string) => join(environmentRoot, 'command-sandbox-report');
export function hostCommandSandboxReport(environmentRoot: string): CommandSandboxReport {
  try { return parseCommandSandbox(readFileSync(reportFile(environmentRoot), 'utf8')) ?? 'none'; } catch { return 'none'; }
}

/** The last setting read from the account, for a start that can't read it. Commands can't reach it. */
const settingFile = (environmentRoot: string) => join(environmentRoot, 'command-sandbox-setting');

/** Measures the computer and applies the sandbox to every command from here on. */
export async function startCommandSandbox(options: Omit<CommandSandboxOptions, 'measured' | 'setting'>): Promise<void> {
  // What git operations of an earlier machine process left.
  await rm(join(options.environmentRoot, 'scratch'), { recursive: true, force: true });
  const measured = await measureCommandSandbox(join(options.environmentRoot, 'sandbox'));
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
  await configure(new CommandSandbox({ ...options, measured, setting }));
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

export function commandSandboxReport(): CommandSandboxReport {
  const sandbox = commandSandbox();
  if (!sandbox) return 'none';
  if (sandbox.options.setting === 'off') return 'off';
  if (sandbox.level === 'none' && sandbox.options.setting === 'required') return 'refused';
  return sandbox.level;
}

/** What this machine reports in `features`: its build's (`MACHINE_FEATURES`), then its command sandbox. The host
 * reports for the machine it started, whose answer it passes (`report`). */
export function reportedMachineFeatures(report: CommandSandboxReport = commandSandboxReport()): string[] {
  return [...MACHINE_FEATURES, commandSandboxFeature(report)];
}
