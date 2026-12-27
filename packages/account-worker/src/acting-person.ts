// The person a turn runs as (TEAMS-DESIGN §6, §7): the starter of the turn a conversation's model request belongs to,
// kept on that request's inference admission (`runtime-inference.ts`). A prompt's admission takes its turn's starter
// from the turn records (`turn-starters.ts`), which a steer joins; an answer's takes whoever gave it, recorded there as
// the starter of the turn it starts; a child conversation's takes its parent's. A request no person started (an
// automation's, the project agent's, a machine's, an expired question's, or one admitted before admissions kept their
// actor) runs as the system.
import { z } from 'zod';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import type { RuntimeTurnStarter } from '@gitspace/protocol-runtime';
import { accountObject, principalObject } from './account-objects.js';

/** Who an admission runs as: `turnId` is the request id of the turn they started. */
export const AdmissionActorSchema = z.object({ principalId: z.string(), via: z.string().nullable(), deviceId: z.string().nullable(), turnId: z.string() });
export type AdmissionActor = z.infer<typeof AdmissionActorSchema>;

/** The person a conversation acts as now. `system`: no person started its turn, so it uses team resources only;
 * `turnId`: the request id of its turn, null when no recorded prompt started it. */
export interface ActingPerson {
  readonly principalId: string;
  readonly via: string | null;
  readonly deviceId: string | null;
  readonly turnId: string | null;
  readonly system: boolean;
}

/** A key of the inference admission records this object keeps. */
export const inferenceKey = (kind: string, ...parts: string[]) => `runtime-inference:${JSON.stringify([kind, ...parts])}`;

/** The key that keeps who asked for an environment run through the account, a management request with id `requestId`,
 * while it is dispatched: a person, or null for the system (setup the cloud runs again once approved). */
export const environmentRunKey = (requestId: string) => `environment-run-requester:${requestId}`;

/** Who a lifecycle run's scripts use secrets as (TEAMS-DESIGN §7): who asked for it through the account
 * (`environmentRunKey`), else the person `conversationId` acts as; null for the system. */
export async function lifecycleRequester(storage: DurableObjectStorage, requestId: string, conversationId: string): Promise<string | null> {
  const asked = z.string().nullable().optional().parse(await storage.get<unknown>(environmentRunKey(requestId)));
  if (asked !== undefined) return asked;
  const actor = await actingFor(storage, conversationId);
  return actor.system ? null : actor.principalId;
}

/** The key that keeps who asked, through the account, which tools a plugin has (`mcp.discover`), a management request with
 * id `requestId`, while it is dispatched. */
export const discoveryAskerKey = (requestId: string) => `mcp-discovery-asker:${requestId}`;
/** Whose plugin connections a call uses: `starter`'s, when it goes on with their answer to its server (null: nobody's);
 * else who asked for it through the account (`discoveryAskerKey`), else the person `conversationId` acts as. */
export async function connectionUser(storage: DurableObjectStorage, call: { requestId: string; conversationId: string; starter?: RuntimeTurnStarter | null }): Promise<ActingPerson> {
  if (call.starter !== undefined) return { ...(call.starter ?? { principalId: SYSTEM_ACTOR, via: null, deviceId: null }), turnId: null, system: call.starter === null };
  const asked = z.string().optional().parse(await storage.get<unknown>(discoveryAskerKey(call.requestId)));
  return asked === undefined ? actingFor(storage, call.conversationId) : { principalId: asked, via: null, deviceId: null, turnId: null, system: false };
}

/** The actor of the prompt `requestId`: the starter of the turn it started or, as a steer, joined; null when no prompt
 * with that request id was recorded. */
export function promptActor(storage: DurableObjectStorage, requestId: string): AdmissionActor | null {
  const row = storage.sql.exec<{ turn_id: string; principal_id: string; via: string | null; device_id: string | null }>(
    'SELECT s.request_id AS turn_id, s.principal_id, s.via, s.device_id FROM turn_prompts p JOIN turn_starters s ON s.request_id = p.turn_id WHERE p.request_id=?', requestId,
  ).toArray()[0];
  return row === undefined ? null : { principalId: row.principal_id, via: row.via, deviceId: row.device_id, turnId: row.turn_id };
}

const ActiveAdmissionSchema = z.object({ actor: AdmissionActorSchema.optional() });

/** The person `conversationId` acts as: the actor of the admission its running model request is bound to. A queued
 * prompt's admission is not bound until its turn runs, so it never answers for the turn running before it. */
export async function actingFor(storage: DurableObjectStorage, conversationId: string): Promise<ActingPerson> {
  const stored = await storage.get<unknown>(inferenceKey('active', conversationId));
  const actor = stored === undefined ? undefined : ActiveAdmissionSchema.parse(stored).actor;
  if (actor === undefined) return { principalId: SYSTEM_ACTOR, via: null, deviceId: null, turnId: null, system: true };
  return { ...actor, system: actor.principalId === SYSTEM_ACTOR };
}

/** The handle holders of `workspaceId`, oldest hold first; none for a workspace the project index does not place. */
export async function workspaceHolders(env: Env, workspaceId: string): Promise<string[]> {
  return (await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).drivingHandle(workspaceId, { principalId: env.ACCOUNT_ID, accountRole: 'owner' }))?.holders ?? [];
}

/** Whose personal skills, default machines (`defaultMachines`) and plugin connections a conversation acting as `actor`
 * in `workspaceId` uses (TEAMS-DESIGN §7), first preferred: the actor, then the workspace's other handle holders,
 * oldest hold first. None for the system, which uses team resources only. The team's are the account id's, which are
 * also the Owner's, except plugin connections, where the account's store marks each one the team's or the first Owner's
 * own (`scope`), and skills, where the first Owner's own are a separate object (`personalObjectName`). */
export async function personalPrincipals(env: Env, workspaceId: string, actor: ActingPerson): Promise<string[]> {
  if (actor.system) return [];
  return [...new Set([actor.principalId, ...await workspaceHolders(env, workspaceId)])];
}

/** The machines a conversation acting as `actor` in `workspaceId` prefers when none is named: the default machines of
 * `personalPrincipals`, in their order. Empty for an automation and for people who chose none: nobody else's choice,
 * the first Owner's included, counts for them. */
export async function defaultMachines(env: Env, workspaceId: string, actor: ActingPerson): Promise<string[]> {
  const settings = await Promise.all((await personalPrincipals(env, workspaceId, actor)).map((principalId) => principalObject(env.USER_SETTINGS, principalId).get('runtime')));
  return settings.flatMap(({ defaults }) => defaults.machineId ?? []);
}

/** How long a workspace object pays with the holders it last read (Q-P2): a holder who let go stops paying within it. */
export const HOLDERS_TTL_MS = 30_000;

/** The handle holders of `workspaceId`, oldest hold first, read from the project index at most every `HOLDERS_TTL_MS`;
 * a failed read is not kept. */
export function holdersOf(env: Env, workspaceId: string): () => Promise<readonly string[]> {
  let read: { at: number; holders: Promise<readonly string[]> } | null = null;
  return () => {
    const now = Date.now();
    if (read === null || now - read.at >= HOLDERS_TTL_MS) {
      const holders = workspaceHolders(env, workspaceId);
      const current = { at: now, holders };
      read = current;
      holders.catch(() => { if (read === current) read = null; });
    }
    return read.holders;
  };
}
