import { accountObject, accountPrincipalIds, personalObjectName, spaceContextNames } from './account-objects.js';
import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import { installDurableObjectBreaker, type StorageBreaker, type StorageBreakerStatus } from '@gitspace/protocol/storage-breaker';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { storageIncidentsInspectContract, storageIncidentsListContract, storageIncidentsPauseContract, storageIncidentsResumeContract, type StorageInspectionView } from '@gitspace/protocol/rpc-contract';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { acrossRelease, RELEASE_RESTART } from './release-worker.js';
import type { ProjectViewer } from './project-authority.js';
import { whyAccount } from '@gitspace/protocol/teams';
import { ObjectMoveStepSchema } from '@gitspace/protocol/account-move';
import { closeWhileAsleep, isAsleep } from './asleep.js';
import { ObjectMove, type MovePolicy } from './object-move.js';

declare const GITSPACE_WORKER_SHA: string | undefined;

/** Build stamp injected by `Bun.build({ define })`; channel/dev builds carry none. */
export const WORKER_VERSION: string | undefined = typeof GITSPACE_WORKER_SHA === 'string' ? GITSPACE_WORKER_SHA : undefined;

/** What an object answers when told a release went live: it already runs it, it restarts on it now, or (a workspace
 * object with running work) it restarts once that work ends. */
export type ReleaseRestart = 'current' | 'restarting' | 'when-idle';

/** Something the account should know about one Durable Object's storage: it quarantined itself or was quarantined
 * (`quarantine`), or the platform's watchdog found it past one of its alert thresholds (`alert`). */
export const StorageIncidentReportSchema = z.object({
  objectId: z.string().regex(/^[0-9a-f]{64}$/u),
  className: z.string(),
  name: z.string().nullable(),
  kind: z.enum(['quarantine', 'alert']),
  reason: z.string(),
  at: z.string(),
});
export type StorageIncidentReport = z.infer<typeof StorageIncidentReportSchema>;
/** A recorded storage incident; `resolvedAt` is null while it is active. */
export const StorageIncidentSchema = StorageIncidentReportSchema.extend({ resolvedAt: z.string().nullable().default(null) });
export type StorageIncident = z.infer<typeof StorageIncidentSchema>;

/** Tables an inspection shows the newest rows of (the largest), and how many rows of each; values are cut to `INSPECT_VALUE_CHARACTERS`. */
const INSPECT_TABLES = 8;
const INSPECT_ROWS = 20;
const INSPECT_VALUE_CHARACTERS = 300;

/** A stored value as inspection text: long text cut short, binary as its size. */
function inspectValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (value instanceof ArrayBuffer) return `<${value.byteLength} bytes>`;
  const text = String(value);
  return text.length > INSPECT_VALUE_CHARACTERS ? `${text.slice(0, INSPECT_VALUE_CHARACTERS)}… (${text.length} characters)` : text;
}

/** Every Durable Object class of the account. The storage breaker is installed before the class touches its storage;
 * the object can be inspected, quarantined and resumed by its id, and moved to the same object of another install. */
export abstract class BudgetedDurableObject extends DurableObject<Env> {
  readonly #breaker: StorageBreaker;
  readonly #identity: { objectId: string; className: string; name: string | null };
  readonly #move: ObjectMove;
  /** Classes whose methods ask first whether the object works (`#askFirst`). */
  static readonly #asking = new WeakSet<object>();

  constructor(ctx: DurableObjectState, env: Env, options?: { storageBreakerRows?: number }) {
    closeWhileAsleep(env);
    super(ctx, env);
    const object = { objectId: ctx.id.toString(), className: new.target.name, name: ctx.id.name ?? null };
    this.#identity = object;
    this.#move = new ObjectMove(ctx, env, () => this.movePolicy());
    this.#breaker = installDurableObjectBreaker(ctx, {
      ...(options?.storageBreakerRows === undefined ? {} : { limit: options.storageBreakerRows }),
      refusal: () => this.#move.refusal(),
      onTrip: status => {
        console.error(JSON.stringify({ event: 'storage_quarantined', ...object, ...status }));
        this.#recordQuarantine(status);
      },
    });
    if (isAsleep(env) || this.#move.refusal()) BudgetedDurableObject.#askFirst(new.target.prototype);
  }

  /** What a move to another install does with this class's storage besides copying it. */
  protected movePolicy(): MovePolicy { return {}; }

  /** One step of this object's move, as JSON (`ObjectMoveStep`), and its answer. An install has it only while it is
   * deployed with a move's operator key. */
  async accountMove(step: string): Promise<string> {
    if (!this.env.ACCOUNT_MOVE_KEY) throw new Error('This install is not being moved (ACCOUNT_MOVE_KEY)');
    const answer = JSON.stringify(await this.#move.run(ObjectMoveStepSchema.parse(JSON.parse(step))));
    if (this.#move.refusal()) BudgetedDurableObject.#askFirst(Object.getPrototypeOf(this));
    return answer;
  }

  /**
   * Has every method of a class, inherited ones included, refuse while its object left, arrives or is only a rehearsal,
   * and its alarm do nothing on an install that is asleep. Changed once for a class, and only in an isolate that needs
   * it, so an account that never moves pays nothing. The storage refuses besides (the breaker's `refusal`), which ends
   * work that was under way.
   */
  static #askFirst(prototype: object): void {
    for (let level = prototype; level !== BudgetedDurableObject.prototype && !BudgetedDurableObject.#asking.has(level); level = Object.getPrototypeOf(level)) {
      BudgetedDurableObject.#asking.add(level);
      for (const name of Object.getOwnPropertyNames(level)) {
        const method: unknown = Object.getOwnPropertyDescriptor(level, name)?.value;
        // `movePolicy` is what the refusal itself asks.
        if (name === 'constructor' || name === 'movePolicy' || typeof method !== 'function') continue;
        Object.defineProperty(level, name, {
          configurable: true, writable: true,
          value(this: BudgetedDurableObject, ...args: unknown[]): unknown {
            if (!this.#breaker.exempt()) {
              if (name === 'alarm' && this.#move.keepsAlarm()) return undefined;
              const refusal = this.#move.refusal();
              if (refusal && !this.movePolicy().answers?.includes(name)) return BudgetedDurableObject.#refused(name, refusal, args);
            }
            return Reflect.apply(method, this, args);
          },
        });
      }
    }
  }

  static #refused(name: string, refusal: Error, args: readonly unknown[]): unknown {
    if (name === 'fetch') return Response.json({ status: 'error', error: { code: 'ACCOUNT_MOVED', message: refusal.message } }, { status: 503, headers: { 'cache-control': 'no-store' } });
    if (!name.startsWith('webSocket')) throw refusal;
    const [socket] = args;
    if (name === 'webSocketMessage' && socket instanceof WebSocket) socket.close(1012, 'This GitSpace account moved');
    return undefined;
  }

  #recordQuarantine(status: StorageBreakerStatus): void {
    const object = this.#identity;
    this.ctx.waitUntil(accountObject(this.env.ACCOUNT_STATE, 'account').recordStorageIncident({ ...object, kind: 'quarantine', reason: status.reason ?? '', at: status.since ?? new Date().toISOString() })
      .catch((error: unknown) => console.error(JSON.stringify({ event: 'storage_incident_unrecorded', ...object, error: error instanceof Error ? error.message : String(error) }))));
  }

  storageBreakerStatus(): StorageBreakerStatus { return this.#breaker.status(); }
  quarantineStorage(reason: string): StorageBreakerStatus { return this.#breaker.quarantine(reason); }
  resumeStorage(): StorageBreakerStatus { return this.#breaker.resume(); }

  /**
   * A release went live. Cloudflare keeps an object that is active during an upload on the code it started with until
   * it hibernates or for at most five minutes (deferred code updates), so callers on the new code reach methods it
   * lacks. An object on older code restarts: its next request starts it on the new code.
   */
  async restartForRelease(version: string): Promise<ReleaseRestart> {
    if (WORKER_VERSION === undefined || version === WORKER_VERSION) return 'current';
    this.abortForRelease(version, 0);
    return 'restarting';
  }

  /** Restarts this object after the current call has answered, so the release sees the outcome. The abort waits for
   * written storage: one right after a write loses it. */
  protected abortForRelease(version: string, waitedMs: number): void {
    console.info(JSON.stringify({ event: 'release_restart', ...this.#identity, from: WORKER_VERSION, to: version, waitedMs }));
    setTimeout(() => { void this.ctx.storage.sync().catch(() => {}).then(() => this.ctx.abort(`${RELEASE_RESTART} ${version}`)); }, 0);
  }

  /** Pauses this object and lists it on the account's Monitoring page: the object's own decision, or an operator's. */
  pauseStorage(reason: string): StorageBreakerStatus {
    const already = this.#breaker.status().quarantined;
    const status = this.#breaker.quarantine(reason);
    if (!already) {
      console.error(JSON.stringify({ event: 'storage_paused', ...this.#identity, reason }));
      this.#recordQuarantine(status);
    }
    return status;
  }

  /** A few synchronous reads or writes a paused object still needs (an archive's own rows). */
  protected unguardedStorage<T>(work: () => T): T { return this.#breaker.unguarded(work); }

  /** What this object stores, read even while it is paused and without running any of its own code: each table's row
   * count (largest first), and the newest rows of the largest tables with every value cut short. */
  inspectStorage(): StorageInspectionView {
    return this.#breaker.unguarded(() => {
      const sql = this.ctx.storage.sql;
      const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
      const names = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").toArray().map(row => row.name);
      const tables = names.map(name => ({ name, rows: sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM ${quoted(name)}`).one().count })).sort((left, right) => right.rows - left.rows);
      const newest = tables.slice(0, INSPECT_TABLES).filter(table => table.rows > 0).map(table => {
        // A table without a rowid keeps no insertion order: its first rows stand in for its newest.
        let rows: Record<string, SqlStorageValue>[];
        try { rows = sql.exec<Record<string, SqlStorageValue>>(`SELECT * FROM ${quoted(table.name)} ORDER BY rowid DESC LIMIT ${INSPECT_ROWS}`).toArray(); }
        catch { rows = sql.exec<Record<string, SqlStorageValue>>(`SELECT * FROM ${quoted(table.name)} LIMIT ${INSPECT_ROWS}`).toArray(); }
        return { table: table.name, rows: rows.map(row => Object.fromEntries(Object.entries(row).map(([column, value]) => [column, inspectValue(value)]))) };
      });
      const status = this.#breaker.status();
      return { ...this.#identity, databaseBytes: sql.databaseSize, quarantined: status.quarantined, reason: status.reason, tables, newest };
    });
  }
}

/** The stub of the object `objectId` names, in whichever of the account's namespaces issued it. */
export function budgetedObject(env: Env, objectId: string): DurableObjectStub<BudgetedDurableObject> | null {
  const namespaces: DurableObjectNamespace<BudgetedDurableObject>[] = [env.RELAY, env.CREDENTIALS, env.USER_STORAGE, env.SPACE_AUTHORITY, env.FLEET_CATALOG, env.USER_SETTINGS, env.PROJECT_SECRETS, env.PROJECT_AUTOMATIONS, env.PROJECT_CHATTER, env.SPACE_CONTEXT, env.USER_SKILLS, env.USER_PROJECTS, env.PROJECT_AUTHORITY, env.USER_MCP_CONNECTIONS, env.TENANT_RELEASES, env.HOSTED_ROUTES, env.ACCOUNT_STATE, env.GITHUB_APP, env.BROWSER_SESSION, env.STORAGE_MIGRATION, env.AUDIT_LOG, env.ASSISTANT_THREADS, env.MAILBOX_REGISTRY, env.WORKSPACE_MAILBOX];
  for (const namespace of namespaces) {
    try { return namespace.get(namespace.idFromString(objectId)); }
    catch { /* Another namespace's id. */ }
  }
  return null;
}

const PlatformStorageRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status'), objectId: z.string() }),
  z.object({ action: z.literal('quarantine'), objectId: z.string(), reason: z.string().min(1).max(500), className: z.string().max(100) }),
  z.object({ action: z.literal('resume'), objectId: z.string() }),
  z.object({ action: z.literal('alert'), objectId: z.string(), reason: z.string().min(1).max(500), className: z.string().max(100) }),
  z.object({ action: z.literal('healthy'), objectId: z.string() }),
]);

/**
 * The platform's control of this account's Durable Objects (`POST /__platform/storage`, platform token): its usage
 * watchdog alerts on and quarantines objects by id, and reports an alerted object `healthy` once it is back under
 * every alert threshold. It answers without the account's own authority object, so a quarantined `AccountStateDO`
 * can still be resumed here.
 */
export async function platformStorageControl(request: Request, env: Env): Promise<Response> {
  const parsed = PlatformStorageRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'Invalid storage control request' }, { status: 400 });
  const input = parsed.data;
  const object = budgetedObject(env, input.objectId);
  if (!object) return Response.json({ error: 'No Durable Object of this team has that id' }, { status: 404 });
  const incident = (kind: StorageIncidentReport['kind'], reason: string, className: string) => accountObject(env.ACCOUNT_STATE, 'account')
    .recordStorageIncident({ objectId: input.objectId, className, name: null, kind, reason, at: new Date().toISOString() })
    .catch((error: unknown) => console.error(JSON.stringify({ event: 'storage_incident_unrecorded', objectId: input.objectId, error: error instanceof Error ? error.message : String(error) })));
  switch (input.action) {
    case 'status': return Response.json(await object.storageBreakerStatus());
    case 'quarantine': {
      const status = await object.quarantineStorage(input.reason);
      await incident('quarantine', input.reason, input.className);
      return Response.json(status);
    }
    case 'alert': {
      await incident('alert', input.reason, input.className);
      return Response.json(await object.storageBreakerStatus());
    }
    case 'resume': {
      const status = await object.resumeStorage();
      await accountObject(env.ACCOUNT_STATE, 'account').resolveStorageIncident(input.objectId, 'cleared').catch(() => {});
      return Response.json(status);
    }
    // A failure answers 500: the watchdog keeps the alert open and reports it healthy again on its next run.
    case 'healthy': {
      await accountObject(env.ACCOUNT_STATE, 'account').resolveStorageIncident(input.objectId, 'healthy');
      return new Response(null, { status: 204 });
    }
  }
}

/** The ids and names of a principal's own objects: settings, MCP connections and skills. */
function principalObjectNames(env: Env, principalId: string): [objectId: string, name: string][] {
  // A person's own skills and own machines' Git identity; the first Owner's are apart from the team's.
  const own = personalObjectName(env.ACCOUNT_ID, principalId);
  return [
    ...[env.USER_SETTINGS, env.USER_MCP_CONNECTIONS, env.USER_SKILLS].map((namespace): [string, string] => [namespace.idFromName(principalId).toString(), principalId]),
    ...[env.USER_SKILLS, env.USER_SETTINGS].map((namespace): [string, string] => [namespace.idFromName(own).toString(), own]),
  ];
}

/** The ids and names of the objects of the projects and workspaces `locations` places: each project's authority,
 * automations and Chatter, each workspace's authority and context. */
function projectObjectNames(env: Env, locations: readonly { workspaceId: string; projectId: string }[]): [objectId: string, name: string][] {
  const names: [string, string][] = [];
  for (const projectId of new Set(locations.map(location => location.projectId))) {
    const name = `${env.ACCOUNT_ID}:${projectId}`;
    for (const namespace of [env.PROJECT_AUTHORITY, env.PROJECT_AUTOMATIONS, env.PROJECT_CHATTER]) names.push([namespace.idFromName(name).toString(), name]);
  }
  for (const { workspaceId, projectId } of locations) {
    names.push([env.SPACE_AUTHORITY.idFromName(`${env.ACCOUNT_ID}:${workspaceId}`).toString(), `${env.ACCOUNT_ID}:${workspaceId}`]);
    // Both of its names, where they differ: a context that moved keeps its old-named object.
    for (const context of new Set(Object.values(spaceContextNames(env.ACCOUNT_ID, projectId, workspaceId)))) names.push([env.SPACE_CONTEXT.idFromName(context).toString(), context]);
  }
  return names;
}

/**
 * Incidents the platform's watchdog recorded by object id alone get the name their object was made under, found among
 * the account's principals, projects and workspaces (`idFromName` is computed here, no object is opened), so a reader
 * can say whose, which workspace or which project each is about. Without the directory's locations (an index object
 * still on the previous release) or the vault's principals, they stay unnamed.
 */
export async function namedIncidents(env: Env, incidents: StorageIncident[]): Promise<StorageIncident[]> {
  if (incidents.every(incident => incident.name !== null || incident.resolvedAt !== null)) return incidents;
  let locations: { workspaceId: string; projectId: string }[];
  let principalIds: string[];
  try {
    [locations, principalIds] = await Promise.all([acrossRelease(() => accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).workspaceLocations()), accountPrincipalIds(env, env.ACCOUNT_ID)]);
  } catch (error) {
    console.error(JSON.stringify({ event: 'storage_incident_names_unread', error: error instanceof Error ? error.message : String(error) }));
    return incidents;
  }
  const names = new Map([...principalIds.flatMap(principalId => principalObjectNames(env, principalId)), ...projectObjectNames(env, locations)]);
  return incidents.map(incident => incident.name !== null ? incident : { ...incident, name: names.get(incident.objectId) ?? null });
}

/**
 * The incidents `viewer` is shown. Owners and Admins (`account.resources`, which pauses, resumes and inspects) see
 * every one. Anyone else sees those of the objects of projects they are in (`visibleWorkspaceLocations`) and of their
 * own objects, matched by object id: an incident of a team-wide object, of another project or person, or of an object
 * this finds no owner for is left out, so its name tells them nothing of a project they are not in.
 */
export async function visibleIncidents(env: Env, viewer: ProjectViewer, incidents: StorageIncident[]): Promise<StorageIncident[]> {
  if (whyAccount(viewer.accountRole, 'account.resources') === null) return incidents;
  const locations = await acrossRelease(() => accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).visibleWorkspaceLocations(viewer));
  const shown = new Set([...principalObjectNames(env, viewer.principalId), ...projectObjectNames(env, locations)].map(([objectId]) => objectId));
  return incidents.filter(incident => shown.has(incident.objectId));
}

/** The storage incidents `viewer` is shown (`visibleIncidents`), and pausing, inspecting and resuming an object
 * (`account.resources`, which the account RPC checks before dispatch). */
export function storageIncidentProcedures(env: Env, viewer: ProjectViewer) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const account = accountObject(env.ACCOUNT_STATE, 'account');
  const list = server.implement(storageIncidentsListContract).handler(async ({ errors }) => {
    try { return ok(await namedIncidents(env, await visibleIncidents(env, viewer, await account.listStorageIncidents()))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read storage incidents', message: error instanceof Error ? error.message : String(error) })); }
  });
  const resume = server.implement(storageIncidentsResumeContract).handler(async ({ input, errors }) => {
    try {
      const object = budgetedObject(env, input.objectId);
      const resumed = object ? !(await object.resumeStorage()).quarantined : false;
      await account.resolveStorageIncident(input.objectId, 'cleared');
      return ok({ resumed });
    } catch (error) { return err(errors.OperationFailed({ operation: 'resume storage', message: error instanceof Error ? error.message : String(error) })); }
  });
  const pause = server.implement(storageIncidentsPauseContract).handler(async ({ input, errors }) => {
    try {
      const object = budgetedObject(env, input.objectId);
      if (!object) throw new Error('No Durable Object of this team has that id');
      return ok({ quarantined: (await object.pauseStorage(input.reason)).quarantined });
    } catch (error) { return err(errors.OperationFailed({ operation: 'pause storage', message: error instanceof Error ? error.message : String(error) })); }
  });
  const inspect = server.implement(storageIncidentsInspectContract).handler(async ({ input, errors }) => {
    try {
      const object = budgetedObject(env, input.objectId);
      if (!object) throw new Error('No Durable Object of this team has that id');
      return ok(await object.inspectStorage());
    } catch (error) { return err(errors.OperationFailed({ operation: 'inspect storage', message: error instanceof Error ? error.message : String(error) })); }
  });
  return { list, resume, pause, inspect };
}
