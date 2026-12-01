// Who started each turn of a workspace and every prompt it took (TEAMS-DESIGN §4, §6): a person's prompt starts a turn
// or, as a steer, joins the running one. An agent acts as its turn's starter; a turn with no starter (an automation's,
// the project agent's, a machine's, or one taken before starters were recorded) is the system's.
import { SYSTEM_ACTOR, type AuditChange } from '@gitspace/protocol/audit';
import type { ProjectAction } from '@gitspace/protocol/teams';
import { RuntimeGitIdentitySchema, type RuntimeToolDispatch, type RuntimeTurnPerson } from '@gitspace/protocol-runtime';
import type { WorkspaceRuntime } from '@gitspace/runtime-workspace-do';
import { accountObject, principalObject } from './account-objects.js';
import { DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE, deviceAuthority } from './device-authority.js';
import { projectRefusal } from './runtime-access.js';

/** Who a prompt or phase move is from. `via`: the MCP client's device label when a person acted through one (Q-A8);
 * `deviceId`: the device that sent it, null for the system. */
export interface TurnActor {
  readonly principalId: string;
  readonly via: string | null;
  readonly deviceId: string | null;
}
export const SYSTEM_TURN_ACTOR: TurnActor = { principalId: SYSTEM_ACTOR, via: null, deviceId: null };

/** Characters of a prompt its audit row keeps (Q-A3). */
const PROMPT_EXCERPT = 140;
/** Newest turns read when looking for the one running. */
const RECENT_TURNS = 8;
const AUDIT_ATTEMPTS = 3;
const AUDIT_RETRY_MS = 1_000;

type StarterRow = { request_id: string; principal_id: string; via: string | null; device_id: string | null };

/** The newest recorded turns, newest first, that `keep` accepts by their state; null when none does. */
async function recentStarter(storage: DurableObjectStorage, runtime: Pick<WorkspaceRuntime, 'turn'>, keep: (state: 'queued' | 'running' | 'ended' | null) => boolean): Promise<(TurnActor & { requestId: string }) | null> {
  const rows = storage.sql.exec<StarterRow>('SELECT request_id, principal_id, via, device_id FROM turn_starters ORDER BY at DESC, rowid DESC LIMIT ?', RECENT_TURNS).toArray();
  for (const row of rows) {
    if (keep((await runtime.turn(row.request_id))?.state ?? null)) return { requestId: row.request_id, principalId: row.principal_id, via: row.via, deviceId: row.device_id };
  }
  return null;
}

/**
 * Submits a prompt through `submit` and records it: a steer while a recorded turn runs joins that turn, anything else
 * starts its own. A refused submission records nothing (Q-A7); a retried one (its request id already recorded) records
 * nothing again. Returns the audit row it makes, null for a retry or a system prompt, which the log does not keep.
 * `note`: the note a holder sent as this prompt, and its writer.
 */
export async function recordPrompt<T>(
  storage: DurableObjectStorage, runtime: Pick<WorkspaceRuntime, 'turn'>, prompt: { requestId: string; text: string; steer: boolean; actor: TurnActor; workspaceId: string; projectId: string; note?: { noteId: string; author: string } },
  submit: () => Promise<T>,
): Promise<{ result: T; audit: AuditChange | null }> {
  if (storage.sql.exec('SELECT 1 FROM turn_prompts WHERE request_id=?', prompt.requestId).toArray().length > 0) return { result: await submit(), audit: null };
  const running = prompt.steer ? await recentStarter(storage, runtime, state => state === 'running') : null;
  const result = await submit();
  const { actor } = prompt, at = Date.now(), turnId = running?.requestId ?? prompt.requestId;
  if (running === null) storage.sql.exec('INSERT OR IGNORE INTO turn_starters(request_id, principal_id, via, device_id, at) VALUES (?, ?, ?, ?, ?)', prompt.requestId, actor.principalId, actor.via, actor.deviceId, at);
  storage.sql.exec('INSERT OR IGNORE INTO turn_prompts(request_id, turn_id, principal_id, via, device_id, at, via_note, note_author) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    prompt.requestId, turnId, actor.principalId, actor.via, actor.deviceId, at, prompt.note?.noteId ?? null, prompt.note?.author ?? null);
  if (actor.principalId === SYSTEM_ACTOR) return { result, audit: null };
  return {
    result,
    audit: {
      actor: actor.principalId, action: running === null ? 'prompt.submit' : 'prompt.steer', subject: null, via: actor.via, viaDevice: actor.deviceId,
      projectId: prompt.projectId, workspaceId: prompt.workspaceId,
      detail: { turn: turnId, excerpt: prompt.text.slice(0, PROMPT_EXCERPT), ...(prompt.note === undefined ? {} : { noteAuthor: prompt.note.author }) },
    },
  };
}

/** The starter of the turn an agent acts in: the newest recorded turn not still waiting in the queue; the system when
 * there is none. */
export async function currentTurnStarter(storage: DurableObjectStorage, runtime: Pick<WorkspaceRuntime, 'turn'>): Promise<TurnActor & { requestId: string | null }> {
  return await recentStarter(storage, runtime, state => state !== 'queued') ?? { ...SYSTEM_TURN_ACTOR, requestId: null };
}

/** The people who started turns since `since` (epoch ms), oldest first; system turns are left out. */
export function turnStartersSince(storage: DurableObjectStorage, since: number): { principalId: string; at: number }[] {
  return storage.sql.exec<{ principal_id: string; at: number }>('SELECT principal_id, at FROM turn_starters WHERE at >= ? AND principal_id <> ? ORDER BY at', since, SYSTEM_ACTOR).toArray()
    .map((row) => ({ principalId: row.principal_id, at: row.at }));
}

/** Most co-authors a turn's commits name (`RuntimeToolDispatchSchema`). */
const CO_AUTHORS = 64;

/**
 * Who the commits of the turn an agent acts in credit (TEAMS-DESIGN §9): its starter as `principal`, their author, and
 * the other people who prompted the turn and the writers of notes sent as its prompts as `coAuthors`, in the order they
 * first prompted or were sent, each with their personal Git identity (`settings.git`). A turn the system started
 * credits no one: its commits keep the checkout's identity.
 */
export async function turnCommitCredits(env: Env, storage: DurableObjectStorage, runtime: Pick<WorkspaceRuntime, 'turn'>): Promise<Pick<RuntimeToolDispatch, 'principal' | 'coAuthors'>> {
  const starter = await currentTurnStarter(storage, runtime);
  if (starter.requestId === null || starter.principalId === SYSTEM_ACTOR) return {};
  const prompters = storage.sql.exec<{ principal_id: string }>(`
    SELECT principal_id FROM (
      SELECT principal_id, at, rowid AS row FROM turn_prompts WHERE turn_id=?
      UNION ALL SELECT note_author, at, rowid FROM turn_prompts WHERE turn_id=? AND note_author IS NOT NULL
    ) WHERE principal_id NOT IN (?, ?) GROUP BY principal_id ORDER BY MIN(at), MIN(row) LIMIT ?`,
    starter.requestId, starter.requestId, starter.principalId, SYSTEM_ACTOR, CO_AUTHORS,
  ).toArray();
  const person = async (principalId: string): Promise<RuntimeTurnPerson> => {
    const { git } = await principalObject(env.USER_SETTINGS, principalId).get('commit-attribution');
    const identity = RuntimeGitIdentitySchema.safeParse({ name: git.authorName, email: git.authorEmail });
    return { principalId, git: identity.success ? identity.data : null };
  };
  const [principal, coAuthors] = await Promise.all([person(starter.principalId), Promise.all(prompters.map(row => person(row.principal_id)))]);
  return { principal, coAuthors };
}

/** Why `principalId` may not do `action` in the project, or null: an Owner may do everything, a person off the team
 * nothing, anyone else what their project role allows. */
export async function principalRefusal(env: Env, principalId: string, projectId: string, action: ProjectAction): Promise<string | null> {
  if (principalId === env.ACCOUNT_ID) return null;
  const view = await deviceAuthority(env).current();
  if (!view) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
  const principal = view.registry?.principals?.find(record => record.principalId === principalId);
  if (!principal || principal.status === 'removed') return 'The person who started this turn is no longer on the team';
  const accountRole = principal.accountRole ?? 'owner';
  if (accountRole === 'owner') return null;
  return projectRefusal(await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).projectAccess({ principalId, accountRole }, projectId), action);
}

/** Appends a prompt's or phase move's row, best effort (Q-A6): a failed append is tried again, and a last failure is
 * logged, never thrown, since the change it records has already happened. */
export async function appendAuditBestEffort(env: Env, change: AuditChange): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try { await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).appendAccountAudit(change); return; } catch (error) {
      if (attempt === AUDIT_ATTEMPTS) { console.error(JSON.stringify({ event: 'audit_append_failed', action: change.action, workspaceId: change.workspaceId ?? null, message: error instanceof Error ? error.message : String(error) })); return; }
      const waited = Promise.withResolvers<void>();
      setTimeout(waited.resolve, AUDIT_RETRY_MS * attempt);
      await waited.promise;
    }
  }
}
