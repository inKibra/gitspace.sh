import { join } from 'node:path';
import { supervisorHome } from './process-identity.js';

/** What a socket's address holds on macOS, the zero at its end left out. */
const MAC_ADDRESS = 103;

/** Why GitSpace can't make its sockets under `environmentRoot`; null when it can. On Linux a longer path is named through
 * its folder, which macOS has no way to do. */
export function socketRoomRefusal(environmentRoot: string, platform: NodeJS.Platform = process.platform, brokers = supervisorHome()): string | null {
  if (platform !== 'darwin') return null;
  const over = (path: string) => Buffer.byteLength(path) - MAC_ADDRESS;
  const own = over(join(environmentRoot, 'workspaces/0123456789ab/handoff/gateway.sock')), broker = over(join(brokers, '0123456789abcdef01234567/broker.sock'));
  if (own <= 0 && broker <= 0) return null;
  return `GitSpace can’t run from here: macOS allows a socket’s path ${MAC_ADDRESS} characters, and GitSpace’s would have ${Math.max(own, broker)} more under ${own >= broker ? environmentRoot : brokers}. ${own >= broker
    ? 'Set GITSPACE_CONFIG_HOME to a shorter folder that is yours alone, such as /Users/Shared/gitspace, in your shell’s profile, and run this again.' : 'Set GITSPACE_SUPERVISOR_HOME to a shorter folder that is yours alone, in your shell’s profile, and run this again.'}`;
}
