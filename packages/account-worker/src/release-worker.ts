import { accountObject, accountPrincipalIds, personalObjectName } from './account-objects.js';
import { RELEASE_UPDATING, type ReleaseRecord } from '@gitspace/protocol/deployment';
import { accountHost, InstallManagedReleases, type WorkerSwap } from './host.js';
import type { BudgetedDurableObject } from './storage-quarantine.js';

/** Swaps the account's Worker to `record`'s. The platform reads its manifest and modules through this account
 * (`/__platform/objects`), from account storage or, for a published release, from the channel. A host that swaps no
 * Worker (a direct install) throws `InstallManagedReleases`. */
export async function deployReleaseWorker(env: Env, userId: string, record: ReleaseRecord): Promise<WorkerSwap> {
  const releases = accountHost(env).releases;
  if (!releases) throw new InstallManagedReleases();
  const worker = record.artifacts.worker;
  if (!worker || !record.worker) return { status: 'failed', error: 'Worker artifact and metadata are required', startupTimeMs: null };
  return releases.swap({ sha: record.sha, manifestKey: `users/${userId}/${worker.key}`, manifestHash: worker.hash, metadata: record.worker, accountId: userId });
}

type ReleaseObject = [DurableObjectNamespace<BudgetedDurableObject>, string];

/**
 * A release went live: the account's objects, each principal's, its projects' and its workspaces' hear of it, and each one still
 * running older code restarts on the new code (a workspace once its running work ends). An object that was not
 * running starts on the new code to answer, so only the ones Cloudflare left on older code restart. The release object
 * itself is told last, once every other object has answered: its caller finishes the launch before this.
 */
export async function restartObjectsForRelease(env: Env, userId: string, sha: string): Promise<void> {
  const [spaces, projects, principalIds] = await Promise.all([
    accountObject(env.FLEET_CATALOG, userId).listSpaces(), accountObject(env.USER_PROJECTS, userId).list(), accountPrincipalIds(env, userId),
  ]);
  const objects: ReleaseObject[] = [
    [env.RELAY, env.RELAY_NAME], [env.CREDENTIALS, userId], [env.USER_STORAGE, userId], [env.FLEET_CATALOG, userId],
    [env.PROJECT_SECRETS, userId], [env.USER_PROJECTS, userId], [env.GITHUB_APP, userId], [env.AUDIT_LOG, userId],
    [env.ACCOUNT_STATE, 'account'], [env.ACCOUNT_STATE, userId], [env.USER_SKILLS, userId], [env.USER_SETTINGS, personalObjectName(userId, userId)],
    ...principalIds.flatMap((principalId): ReleaseObject[] => [[env.USER_SETTINGS, principalId], [env.USER_SKILLS, personalObjectName(userId, principalId)], [env.USER_MCP_CONNECTIONS, principalId]]),
    ...projects.flatMap((project): ReleaseObject[] => [
      [env.PROJECT_AUTHORITY, `${userId}:${project.id}`], [env.PROJECT_AUTOMATIONS, `${userId}:${project.id}`], [env.PROJECT_CHATTER, `${userId}:${project.id}`],
    ]),
    ...spaces.map((definition): ReleaseObject => [env.SPACE_AUTHORITY, `${userId}:${definition.spaceId}`]),
  ];
  const counts: Record<string, number> = {};
  for (const batch of [objects, [[env.TENANT_RELEASES, userId]] satisfies ReleaseObject[]]) {
    const outcomes = await Promise.all(batch.map(([namespace, name]) => namespace.getByName(name).restartForRelease(sha).catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'release_restart_failed', sha, name, message: error instanceof Error ? error.message : String(error) }));
      return 'failed';
    })));
    for (const outcome of outcomes) counts[outcome] = (counts[outcome] ?? 0) + 1;
  }
  console.info(JSON.stringify({ event: 'release_restarts', sha, ...counts }));
}

/** Thrown by `acrossRelease` when the object called still runs code from before the release that added the method. */
export class ReleaseUpdatingError extends Error {
  override readonly name = 'ReleaseUpdatingError';
  constructor() { super(RELEASE_UPDATING); }
}

/** Waits before each retry; the restart after a release lands an object on the new code within a second, seldom later. All
 * of them end before a browser gives up on its call (30 s). */
const RELEASE_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000, 6_000, 6_000];
/** Waits before a read is repeated on an object that failed by itself. */
const FAILURE_RETRY_DELAYS_MS = [100, 400, 1_000];

/** Resolves after `ms`. Not `scheduler.wait`: an install on inkibra Cell may lack that global in its Durable Objects. */
export async function pause(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  await promise;
}

/** How the reason starts with which an object ends its calls to restart on a release's code (`abortForRelease`). */
export const RELEASE_RESTART = 'Restarting on release';

/** Whether the object called runs code from before the release that added the method. Nothing ran. */
function lacksMethod(error: unknown): error is Error {
  return error instanceof Error && error.message.includes('does not implement the method');
}

/** Whether an object failed by itself, so what it threw decides nothing about the request: the runtime marks a reset, an
 * overload and a broken connection; an object that restarts on a release's code ends its calls; and one on another
 * release lacks a method or says so (`ReleaseUpdatingError`, whose class an object's caller does not see). */
export function objectFailed(error: unknown): boolean {
  return lacksMethod(error) || (error instanceof Error && (('retryable' in error && error.retryable === true)
    || ('overloaded' in error && error.overloaded === true) || error.message.includes(RELEASE_RESTART) || error.message.includes(RELEASE_UPDATING)));
}

/**
 * Calls a method of another Durable Object that a recent release added. Right after a release the object can still
 * run the previous code, whose RPC receiver answers "does not implement the method" without running anything, so the
 * call is safe to repeat: it is retried for about 20 seconds, then fails with `ReleaseUpdatingError`. Any other error is
 * thrown at once. What a machine asks never waits here (`onEitherRelease`): an object can stay on the previous code for minutes.
 */
export async function acrossRelease<T>(call: () => Promise<T>): Promise<T> {
  for (const delay of [...RELEASE_RETRY_DELAYS_MS, null]) {
    try {
      return await call();
    } catch (error) {
      if (!lacksMethod(error)) throw error;
      console.warn(JSON.stringify({ event: 'rpc_receiver_outdated', message: error.message, retrying: delay !== null }));
      if (delay === null) break;
      await pause(delay);
    }
  }
  throw new ReleaseUpdatingError();
}

/**
 * Calls a method a recent release added, for a machine's request. An object still on the previous code answers with
 * `older` at once, which uses only what that code has, and the log says so. A machine that is refused while an object
 * catches up stops, and nobody is there to start it again.
 */
export async function onEitherRelease<T>(call: () => Promise<T>, older: () => T | Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!lacksMethod(error)) throw error;
    console.warn(JSON.stringify({ event: 'answered_from_previous_release', message: error.message }));
    return older();
  }
}

/** Repeats a read while the object it asks fails by itself, as one does that restarts on a release's code. `read` takes
 * a new stub each time: the one an object failed on stays broken. */
export async function repeatedRead<T>(read: () => Promise<T>): Promise<T> {
  for (const delay of FAILURE_RETRY_DELAYS_MS) {
    try {
      return await read();
    } catch (error) {
      if (!objectFailed(error)) throw error;
      await pause(delay);
    }
  }
  return read();
}
