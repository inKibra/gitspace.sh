// Ubuntu from 23.10 on keeps private file views (user namespaces) from every program without an AppArmor profile that
// allows them. This is that profile for GitSpace's launcher alone. An administrator loads it once: it names the folder
// each version of the launcher is put in, which no workspace's command can write.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/** Whether this computer keeps private file views from programs without a profile. */
export async function restrictsNamespaces(): Promise<boolean> {
  return (await readFile('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').catch(() => '0')).trim() === '1';
}

/** The profile for the launchers in `folder`, whose path holds no link, and the file it belongs in. */
export function launcherProfile(folder: string): { path: string; text: string } {
  // AppArmor reads these as patterns or quotes.
  if (!folder.startsWith('/') || /["\\*?[\]{}^@\p{Cc}]/u.test(folder)) throw new Error(`An AppArmor profile can’t name the folder ${folder}`);
  const name = `gitspace-launcher-${createHash('sha256').update(folder).digest('hex').slice(0, 8)}`;
  return {
    path: `/etc/apparmor.d/${name}`,
    text: `# Lets GitSpace's launcher give each workspace's commands a file view and process list of their own. It allows nothing
# else, and changes nothing for other programs. Written by \`gitspace machine allow-full-sandbox\`.
abi <abi/4.0>,
include <tunables/global>

profile ${name} "${folder}/launcher-*" flags=(unconfined) {
  userns,

  include if exists <local/${name}>
}
`,
  };
}
