// The workspace boundary as a macOS Seatbelt profile. Everything is denied, then what programs need is allowed; a later
// rule wins, so `pin` denies inside a writable folder. A program can't start others outside: launching apps, sending
// them events and creating launchd jobs all need services this profile doesn't allow. It uses only terminals it opened
// itself (`com.apple.sandbox.pty`), reads no app's preferences, makes no POSIX shared memory, which has no owner but the
// user, and learns nothing of files it can't read, their names included. `com.apple.FSEvents` is the exception: watching
// a folder needs it, and whether it tells of other folders is for `checkCommandSandbox` to find out.
import { dirname } from 'node:path';
import type { SandboxGrant } from './command-sandbox.js';

const MAC_SYSTEM = ['/usr', '/bin', '/sbin', '/System', '/Library', '/Applications', '/opt', '/nix', '/private/etc', '/private/var/db/timezone', '/private/var/db/dyld', '/private/var/db/DarwinDirectory', '/private/var/select', '/private/var/db/xcode_select_link', '/private/var/db/mds'];
/** Services that resolve names, check certificates, watch files and draw fonts for a browser. None starts a program or
 * reads another's data. */
const SERVICES = [
  'com.apple.system.opendirectoryd.libinfo', 'com.apple.system.opendirectoryd.membership', 'com.apple.system.logger', 'com.apple.system.notification_center', 'com.apple.logd', 'com.apple.diagnosticd',
  'com.apple.SystemConfiguration.configd', 'com.apple.SystemConfiguration.DNSConfiguration', 'com.apple.networkd', 'com.apple.trustd', 'com.apple.trustd.agent', 'com.apple.ocspd', 'com.apple.mDNSResponder',
  'com.apple.FSEvents', 'com.apple.fonts', 'com.apple.FontObjectsServer', 'com.apple.CoreServices.coreservicesd', 'com.apple.bsd.dirhelper', 'com.apple.PowerManagement.control', 'com.apple.cfprefsd.daemon', 'com.apple.cfprefsd.agent',
];
/** Where a browser's own processes find the one that started them, which answers no other. */
const BROWSER = '#"^(org\\.chromium\\.Chromium|com\\.google\\.Chrome(\\.for\\.testing)?)\\.MachPortRendezvousServer\\.[0-9]+$"';

const quoted = (path: string) => `"${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
const subpath = (path: string) => `(subpath ${quoted(path)})`;

export function seatbeltProfile(grants: readonly SandboxGrant[], options: { listen?: string; home: string }): string {
  const lend = grants.filter(grant => grant.kind === 'lend').map(grant => grant.path);
  const read = [...grants.filter(grant => grant.kind === 'read').map(grant => grant.path), ...lend];
  const write = grants.filter(grant => grant.kind === 'write').map(grant => grant.path);
  const renew = grants.filter(grant => grant.kind === 'renew').map(grant => grant.path);
  const pin = grants.filter(grant => grant.kind === 'pin').map(grant => grant.path);
  const reach = [...read, ...write, ...renew];
  // Programs ask about each folder above the one they are in.
  const above = new Set<string>();
  for (const path of [...reach, ...MAC_SYSTEM]) for (let folder = dirname(path); !above.has(folder); folder = dirname(folder)) above.add(folder);
  return `(version 1)
(deny default)
(allow process-exec process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow mach-priv-task-port (target same-sandbox))
(allow sysctl-read)
(deny sysctl-read (sysctl-name-prefix "kern.procargs") (sysctl-name-prefix "kern.proc."))
(allow user-preference-read (preference-domain "kCFPreferencesAnyApplication"))
(allow system-socket)
(allow iokit-open (iokit-registry-entry-class "RootDomainUserClient"))
(allow ipc-posix-sem)
(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple."))
(allow mach-register (global-name-regex ${BROWSER}))
(allow mach-lookup (global-name-regex ${BROWSER})
${SERVICES.map(name => `  (global-name ${quoted(name)})`).join('\n')})
(allow pseudo-tty)
(allow file-read* file-write* file-ioctl (literal "/dev/ptmx") (literal "/dev/tty") (literal "/dev/null") (literal "/dev/zero")
  (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))
(allow file-read* (literal "/dev/random") (literal "/dev/urandom") (subpath "/dev/fd") (literal "/dev/dtracehelper"))
(allow file-read-metadata (subpath "/dev") (literal "/tmp") (literal "/var") (literal "/etc")
${[...MAC_SYSTEM, ...reach].map(path => `  ${subpath(path)}`).join('\n')}
${[...above].map(path => `  (literal ${quoted(path)})`).join('\n')})
(allow file-read* (literal "/") (literal "/private") (literal "/private/var"))
(allow file-read* file-map-executable
${[...MAC_SYSTEM, ...reach].map(path => `  ${subpath(path)}`).join('\n')})
(allow file-write* file-ioctl
${write.map(path => `  ${subpath(path)}`).join('\n')})
(allow network-outbound (remote ip))
(allow network-inbound (local ip))
(allow network-bind (local ip))
(allow network-outbound (literal "/private/var/run/mDNSResponder")
${[...lend, ...write].map(path => `  ${subpath(path)}`).join('\n')})
(allow network-bind network-inbound
${write.map(path => `  ${subpath(path)}`).join('\n')})
(deny file-read* file-write* (subpath ${quoted(`${options.home}/Library/Keychains`)}) (subpath "/Library/Keychains/System.keychain"))
${renew.map(path => `(allow file-write* ${subpath(path)})\n(deny file-write-create (require-all ${subpath(path)} (vnode-type SYMLINK)))\n`).join('')}\
${pin.length ? `(deny file-write-unlink\n${pin.map(path => `  (literal ${quoted(path)})`).join('\n')})\n` : ''}${options.listen ? `(allow network-bind network-inbound (literal ${quoted(options.listen)}))
(allow file-write-create (require-all (literal ${quoted(options.listen)}) (vnode-type SOCKET)))
(allow file-write-mode file-read* (literal ${quoted(options.listen)}))
` : ''}`;
}
