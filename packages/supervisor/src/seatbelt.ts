// The workspace boundary as a macOS Seatbelt profile. Everything is denied, then what programs need is allowed; a later
// rule wins, so `keep` denies inside a writable folder. A program can't start others outside: launching apps, sending
// them events and creating launchd jobs all need services this profile doesn't allow.
import type { SandboxGrant } from './command-sandbox.js';

const MAC_SYSTEM = ['/usr', '/bin', '/sbin', '/System', '/Library', '/Applications', '/opt', '/nix', '/private/etc', '/private/var/db/timezone', '/private/var/db/dyld', '/private/var/db/DarwinDirectory', '/private/var/select', '/private/var/db/xcode_select_link', '/private/var/db/mds'];
/** Services that resolve names, check certificates, watch files and draw fonts for a browser. None starts a program or
 * reads another's data. */
const SERVICES = [
  'com.apple.system.opendirectoryd.libinfo', 'com.apple.system.opendirectoryd.membership', 'com.apple.system.logger', 'com.apple.system.notification_center', 'com.apple.logd', 'com.apple.diagnosticd',
  'com.apple.SystemConfiguration.configd', 'com.apple.SystemConfiguration.DNSConfiguration', 'com.apple.networkd', 'com.apple.trustd', 'com.apple.trustd.agent', 'com.apple.ocspd', 'com.apple.mDNSResponder',
  'com.apple.FSEvents', 'com.apple.fonts', 'com.apple.FontObjectsServer', 'com.apple.CoreServices.coreservicesd', 'com.apple.bsd.dirhelper', 'com.apple.PowerManagement.control', 'com.apple.cfprefsd.daemon', 'com.apple.cfprefsd.agent',
];

const quoted = (path: string) => `"${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
const subpath = (path: string) => `(subpath ${quoted(path)})`;

export function seatbeltProfile(grants: readonly SandboxGrant[], options: { listen?: string; home: string }): string {
  const read = grants.filter(grant => grant.kind === 'read').map(grant => grant.path);
  const write = grants.filter(grant => grant.kind === 'write').map(grant => grant.path);
  const keep = grants.filter(grant => grant.kind === 'keep').map(grant => grant.path);
  const pin = grants.filter(grant => grant.kind === 'pin').map(grant => grant.path);
  const reach = [...read, ...write];
  return `(version 1)
(deny default)
(allow process-exec process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow mach-priv-task-port (target same-sandbox))
(allow sysctl-read)
(deny sysctl-read (sysctl-name-prefix "kern.procargs") (sysctl-name-prefix "kern.proc."))
(allow user-preference-read)
(allow system-socket)
(allow iokit-open (iokit-registry-entry-class "RootDomainUserClient"))
(allow ipc-posix-sem)
(allow ipc-posix-shm-read* ipc-posix-shm-write-create ipc-posix-shm-write-data ipc-posix-shm-write-unlink)
(allow mach-register (global-name-prefix "org.chromium.") (global-name-prefix "com.google.Chrome"))
(allow mach-lookup (global-name-prefix "org.chromium.") (global-name-prefix "com.google.Chrome")
${SERVICES.map(name => `  (global-name ${quoted(name)})`).join('\n')})
(allow pseudo-tty)
(allow file-read* file-write* file-ioctl (literal "/dev/ptmx") (literal "/dev/tty") (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/ttys[0-9]+$"))
(allow file-read* (literal "/dev/random") (literal "/dev/urandom") (subpath "/dev/fd") (literal "/dev/dtracehelper"))
(allow file-read-metadata)
(allow file-read* (literal "/") (literal "/private") (literal "/private/var"))
(allow file-read* file-map-executable
${[...MAC_SYSTEM, ...reach].map(path => `  ${subpath(path)}`).join('\n')})
(allow file-write* file-ioctl
${write.map(path => `  ${subpath(path)}`).join('\n')})
(allow network-outbound (remote ip))
(allow network-inbound (local ip))
(allow network-bind (local ip))
(allow network-outbound (literal "/private/var/run/mDNSResponder")
${reach.map(path => `  ${subpath(path)}`).join('\n')})
(allow network-bind network-inbound
${write.map(path => `  ${subpath(path)}`).join('\n')})
(deny file-read* file-write* (subpath ${quoted(`${options.home}/Library/Keychains`)}) (subpath "/Library/Keychains/System.keychain"))
${keep.length ? `(deny file-write*\n${keep.map(path => `  ${subpath(path)}`).join('\n')})\n` : ''}${pin.length ? `(deny file-write-unlink\n${pin.map(path => `  (literal ${quoted(path)})`).join('\n')})\n` : ''}${options.listen ? `(allow network-bind network-inbound (literal ${quoted(options.listen)}))
(allow file-write-create (require-all (literal ${quoted(options.listen)}) (vnode-type SOCKET)))
(allow file-write-mode file-read* (literal ${quoted(options.listen)}))
` : ''}`;
}
