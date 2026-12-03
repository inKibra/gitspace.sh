import type { DaemonResponse } from '@gitspace/supervisor';
import { checkoutPath } from '@gitspace/runtime-machine';
import { PROTECTED_LIFECYCLE_SOCKET } from './protected-lifecycle.js';

/** Whether a workspace's `proc` sees a supervised process: one started in its checkout that is neither private nor a
 * protected lifecycle run. A machine command (`runSupervisorCommand`) starts with `inheritEnv: false` and no visibility
 * and stays hidden; a `proc start` process starts the same way and names itself public. */
export async function workspaceProcessVisible(root: string, process: Extract<DaemonResponse, { op: 'describe' }>): Promise<boolean> {
  if (process.spec.visibility === 'private' || (process.spec.inheritEnv === false && process.spec.visibility !== 'public') || process.spec.envNames.includes(PROTECTED_LIFECYCLE_SOCKET)) return false;
  try { await checkoutPath(root, process.spec.cwd); return true; } catch { return false; }
}
