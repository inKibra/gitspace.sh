// `gitspace machine allow-full-sandbox`: on a computer that keeps private file views from programs without an AppArmor
// profile (Ubuntu from 23.10 on), an administrator allows them for GitSpace's launcher alone, once.
import { realpath } from 'node:fs/promises';
import { launcherProfile, measureCommandSandbox, sandboxLevel, type SandboxMeasurement } from '@gitspace/supervisor';

/** Run by the shell as root: `$1` is where the profile, its standard input, goes. */
const LOAD = 'install -m 0644 -o root -g root /dev/stdin "$1" && apparmor_parser -r "$1"';

/** Puts the profile in place as root and loads it. `sudo` asks for the password itself. Returns the exit code. */
async function loadProfile(path: string, text: string): Promise<number> {
  const child = Bun.spawn([...process.getuid?.() === 0 ? [] : ['sudo'], 'sh', '-c', LOAD, 'sh', path], { env: process.env, stdin: new Blob([text]), stdout: 'inherit', stderr: 'inherit' });
  return child.exited;
}

/** Allows the launchers in `folder` what the computer keeps from them and says what came of it. `print`: only shows the
 * profile, for an administrator who loads it another way. */
export async function allowFullSandbox(folder: string, options: { print: boolean; measure?: (folder: string) => Promise<SandboxMeasurement>; load?: typeof loadProfile }): Promise<{ text: string; done: boolean }> {
  const { measure = measureCommandSandbox, load = loadProfile } = options;
  const before = await measure(folder);
  if (sandboxLevel(before) === 'full') return { text: 'This computer already lets GitSpace apply the whole sandbox. There is nothing to allow.', done: true };
  if (!before.restricted) return { text: 'This computer doesn’t apply the whole sandbox, but not because of AppArmor’s rule about user namespaces, so this command can’t change it. `gitspace machine check-sandbox` shows what it can apply.', done: false };
  const { path, text } = launcherProfile(await realpath(folder));
  if (options.print) return { text: `${text}\n# Put this in ${path}, then run: sudo apparmor_parser -r ${path}`, done: true };
  console.log(`This lets GitSpace’s launcher, and no other program, give each workspace its own view of this computer’s files and programs.\nIt writes ${path} and loads it, which needs an administrator’s password.\nIf GitSpace runs here, it then ends the commands, terminals and other processes it started for workspaces; commands and terminals get up to a minute. Declared services start again. To choose the moment yourself, stop here with Ctrl-C and run this later.`);
  const code = await load(path, text);
  if (code !== 0) return { text: `The profile was not loaded (exit code ${code}). Nothing changed for GitSpace. \`gitspace machine allow-full-sandbox --print\` shows the profile, to load it another way.`, done: false };
  if (sandboxLevel(await measure(folder)) !== 'full') return { text: `The profile in ${path} is loaded, but this computer still doesn’t apply the whole sandbox. \`gitspace machine check-sandbox\` shows what it can apply.`, done: false };
  return { text: `Done. GitSpace applies the whole sandbox here. A running machine starts using it within a minute and ends what it started before, outside it. Updates keep it.\nTo undo it: sudo apparmor_parser -R ${path} && sudo rm ${path}`, done: true };
}
