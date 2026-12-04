import type { DaemonRequest, DaemonResponse } from '@gitspace/supervisor';
import { checkoutPath } from '@gitspace/runtime-machine';
import { PROTECTED_LIFECYCLE_SOCKET } from './protected-lifecycle.js';

/** Whether a workspace's `proc` sees a supervised process: one started in its checkout that is neither private nor a
 * protected lifecycle run. A machine command (`runSupervisorCommand`) starts with `inheritEnv: false` and no visibility
 * and stays hidden; a `proc start` process and a declared service start the same way and name themselves public. */
export async function workspaceProcessVisible(root: string, process: Extract<DaemonResponse, { op: 'describe' }>): Promise<boolean> {
  if (process.spec.visibility === 'private' || (process.spec.inheritEnv === false && process.spec.visibility !== 'public') || process.spec.envNames.includes(PROTECTED_LIFECYCLE_SOCKET)) return false;
  try { await checkoutPath(root, process.spec.cwd); return true; } catch { return false; }
}

/** The `restart` of a workspace process (`described`). One whose `proc start` gave no `env` of its own
 * (`rebuildableEnv`) launches with `environment()`, its workspace's command environment as it is now, so it restarts
 * after a supervisor restart too. Another launches with the environment the supervisor holds; once a supervisor restart
 * has lost it, the supervisor refuses (`ENVIRONMENT_UNAVAILABLE`) and the process must be started again. */
export async function workspaceProcessRestart(described: Extract<DaemonResponse, { op: 'describe' }>, environment: () => Promise<Record<string, string>>, timeoutMs: number | undefined): Promise<Extract<DaemonRequest, { op: 'restart' }>> {
  return { op: 'restart', name: described.daemon.name, timeoutMs, ...(described.spec.rebuildableEnv ? { env: await environment() } : {}) };
}
