// Who started each turn of a workspace and every prompt it took (TEAMS-DESIGN §4, §6): a person's prompt starts a turn
// or, as a steer, joins the running one. An agent acts as its turn's starter (`acting-person.ts`); a turn with no
// starter (an automation's, the project agent's, a machine's, or one taken before starters were recorded) is the system's.
import { SYSTEM_ACTOR, type AuditChange } from '@gitspace/protocol/audit';
import type { ProjectAction } from '@gitspace/protocol/teams';
import { RuntimeGitIdentitySchema, type RuntimeToolDispatch, type RuntimeTurnPerson } from '@gitspace/protocol-runtime';
import type { WorkspaceRuntime } from '@gitspace/runtime-workspace-do';
import { workspaceHolders, type ActingPerson } from './acting-person.js';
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

/** The newest recorded turn the runtime is running; null when none of the newest recorded turns is. */
async function runningStarter(storage: DurableObjectStorage, runtime: Pick<WorkspaceRuntime, 'turn'>): Promise<string | null> {
  const rows = storage.sql.exec<{ request_id: string }>('SELECT request_id FROM turn_starters ORDER BY at DESC, rowid DESC LIMIT ?', RECENT_TURNS).toArray();
  for (const row of rows) {
    if ((await runtime.turn(row.request_id))?.state === 'running') return row.request_id;
  }
  return null;
}

/**
 * Records a prompt and submits it through `submit`: a steer while a recorded turn runs joins that turn, anything else
 * starts its own. The records are written first, so the runtime's admission of the prompt finds its turn's starter
 * (`acting-person.ts`), and removed when `submit` throws: a refused submission records nothing (Q-A7). A retried one
 * (its request id already recorded) records nothing again. Returns the audit row it makes, null for a retry or a
 * system prompt, which the log does not keep. `notes`: the workspace notes the holder included in this prompt, and
 * their writers.
 */
export async function recordPrompt<T>(
  storage: DurableObjectStorage, runtime: Pick<WorkspaceRuntime, 'turn'>, prompt: { requestId: string; text: string; steer: boolean; actor: TurnActor; workspaceId: string; projectId: string; notes?: readonly { noteId: string; author: string }[] },
  submit: () => Promise<T>,
): Promise<{ result: T; audit: AuditChange | null }> {
  if (storage.sql.exec('SELECT 1 FROM turn_prompts WHERE request_id=?', prompt.requestId).toArray().length > 0) return { result: await submit(), audit: null };
  const running = prompt.steer ? await runningStarter(storage, runtime) : null;
  const { actor } = prompt, at = Date.now(), turnId = running ?? prompt.requestId, notes = prompt.notes ?? [];
  if (running === null) storage.sql.exec('INSERT OR IGNORE INTO turn_starters(request_id, principal_id, via, device_id, at) VALUES (?, ?, ?, ?, ?)', prompt.requestId, actor.principalId, actor.via, actor.deviceId, at);
  storage.sql.exec('INSERT OR IGNORE INTO turn_prompts(request_id, turn_id, principal_id, via, device_id, at) VALUES (?, ?, ?, ?, ?, ?)', prompt.requestId, turnId, actor.principalId, actor.via, actor.deviceId, at);
  for (const note of notes) storage.sql.exec('INSERT OR IGNORE INTO turn_prompt_notes(request_id, note_id, author) VALUES (?, ?, ?)', prompt.requestId, note.noteId, note.author);
  let result: T;
  try { result = await submit(); } catch (error) {
    storage.sql.exec('DELETE FROM turn_prompt_notes WHERE request_id=?', prompt.requestId);
    storage.sql.exec('DELETE FROM turn_prompts WHERE request_id=?', prompt.requestId);
    storage.sql.exec('DELETE FROM turn_starters WHERE request_id=?', prompt.requestId);
    throw error;
  }
  if (actor.principalId === SYSTEM_ACTOR) return { result, audit: null };
  return {
    result,
    audit: {
      actor: actor.principalId, action: running === null ? 'prompt.submit' : 'prompt.steer', subject: null, via: actor.via, viaDevice: actor.deviceId,
      projectId: prompt.projectId, workspaceId: prompt.workspaceId,
      detail: { turn: turnId, excerpt: prompt.text.slice(0, PROMPT_EXCERPT), ...(notes.length ? { noteAuthors: [...new Set(notes.map((note) => note.author))] } : {}) },
    },
  };
}

/** The people who started turns since `since` (epoch ms), oldest first; system turns are left out. */
export function turnStartersSince(storage: DurableObjectStorage, since: number): { principalId: string; at: number }[] {
  return storage.sql.exec<{ principal_id: string; at: number }>('SELECT principal_id, at FROM turn_starters WHERE at >= ? AND principal_id <> ? ORDER BY at', since, SYSTEM_ACTOR).toArray()
    .map((row) => ({ principalId: row.principal_id, at: row.at }));
}

/** The most recent non-system person who prompted this workspace, or null if none recorded yet. */
export function lastHumanPrompter(storage: DurableObjectStorage): string | null {
  const row = storage.sql.exec<{ principal_id: string }>('SELECT principal_id FROM turn_prompts WHERE principal_id <> ? ORDER BY at DESC, rowid DESC LIMIT 1', SYSTEM_ACTOR).toArray()[0];
  return row?.principal_id ?? null;
}

/** Standalone conversation notice emitted before a user prompt when the prompter changes (or starts on a shared handle). */
export function formatPrompterHeader(actorName: string, previousName: string | null): string {
  return previousName ? `Prompter changed: now ${actorName} (was ${previousName}).` : `Prompter: ${actorName}.`;
}

/** Conversation notice emitted when a workspace's handle holders change. */
export function formatHandleChangeNotice(holders: readonly { name: string }[]): string {
  if (holders.length === 0) return 'Workspace handle is now free (no current holders).';
  if (holders.length === 1) return `Workspace handle changed: ${holders[0]!.name} now holds this workspace.`;
  return `Workspace handle changed: ${holders.map((holder) => holder.name).join(', ')} now share this workspace's handle.`;
}

/** Most co-authors a turn's commits name (`RuntimeToolDispatchSchema`). */
const CO_AUTHORS = 64;

/**
 * Who the commits of the turn `actor` acts in credit (TEAMS-DESIGN §9): its starter as `principal`, their author, and
 * the other people who prompted the turn and the writers of notes included in its prompts as `coAuthors`, in the order
 * they first prompted or were sent, each with their personal Git identity (`settings.git`). A starter with none authors as
 * their GitSpace identity (`gitSpaceIdentity`), so a commit never lacks an author; a co-author with none gets no
 * trailer. A turn the system started credits no one: its commits keep the checkout's identity.
 */
export async function turnCommitCredits(env: Env, storage: DurableObjectStorage, actor: ActingPerson): Promise<Pick<RuntimeToolDispatch, 'principal' | 'coAuthors'>> {
  if (actor.system || actor.turnId === null) return {};
  const prompters = storage.sql.exec<{ principal_id: string }>(`
    SELECT principal_id FROM (
      SELECT principal_id, at, rowid AS row, 0 AS part FROM turn_prompts WHERE turn_id=?
      UNION ALL SELECT notes.author, prompts.at, prompts.rowid, notes.rowid FROM turn_prompt_notes AS notes JOIN turn_prompts AS prompts ON prompts.request_id = notes.request_id WHERE prompts.turn_id=?
    ) WHERE principal_id NOT IN (?, ?) GROUP BY principal_id ORDER BY MIN(at), MIN(row), MIN(part) LIMIT ?`,
    actor.turnId, actor.turnId, actor.principalId, SYSTEM_ACTOR, CO_AUTHORS,
  ).toArray();
  const person = async (principalId: string, fallback: boolean): Promise<RuntimeTurnPerson> => ({ principalId, git: await personGitIdentity(env, principalId, fallback) });
  const [principal, coAuthors] = await Promise.all([person(actor.principalId, true), Promise.all(prompters.map(row => person(row.principal_id, false)))]);
  return { principal, coAuthors };
}

/** `principalId`'s personal Git identity (`settings.git`); with none, their GitSpace identity (`gitSpaceIdentity`) when
 * `fallback`, else null. */
export async function personGitIdentity(env: Env, principalId: string, fallback: boolean): Promise<RuntimeTurnPerson['git']> {
  const { git, profile } = await principalObject(env.USER_SETTINGS, principalId).get('commit-attribution');
  const identity = RuntimeGitIdentitySchema.safeParse({ name: git.authorName, email: git.authorEmail });
  if (identity.success) return identity.data;
  return fallback ? gitSpaceIdentity(principalId, profile, new URL(env.ACCOUNT_URL).host) : null;
}

/** A person's GitSpace commit identity, for one with no personal Git identity: their profile name (else their handle,
 * else their id) at `<handle or id>@users.<account host>`, as a bot's is `<handle>@bots.<account host>` (Q-B7). */
function gitSpaceIdentity(principalId: string, profile: { readonly displayName: string; readonly handle: string | null }, host: string): { name: string; email: string } {
  const local = profile.handle ?? principalId;
  const name = profile.displayName.replace(/[<>\r\n\0]/gu, '').trim().slice(0, 160) || local;
  return { name, email: `${local}@users.${host}` };
}

/** Why `principalId` may not do `action` in the project, or null: an Owner may do everything, an Admin may also move
 * into Ship, a person off the team nothing, a bot never ships on its own authority, anyone else what their project role allows. */
export async function principalRefusal(env: Env, principalId: string, projectId: string, action: ProjectAction): Promise<string | null> {
  if (principalId === env.ACCOUNT_ID) return null;
  const view = await deviceAuthority(env).current();
  if (!view) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
  const principal = view.registry?.principals?.find(record => record.principalId === principalId);
  if (!principal || principal.status === 'removed') return 'The person who started this turn is no longer on the team';
  if (action === 'phase.ship' && principal.kind === 'bot') return 'Bots can only move a workspace into Ship while a project Lead or Admin holds the handle';
  const accountRole = principal.accountRole ?? 'owner';
  if (accountRole === 'owner') return null;
  if (action === 'phase.ship' && accountRole === 'admin') return null;
  return projectRefusal(await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).projectAccess({ principalId, accountRole }, projectId), action);
}

/** Whether `principalId` is registered as a bot principal on this account. */
export async function isBotPrincipal(env: Env, principalId: string): Promise<boolean> {
  if (principalId === env.ACCOUNT_ID) return false;
  const view = await deviceAuthority(env).current();
  if (!view) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
  return view.registry?.principals?.find(record => record.principalId === principalId)?.kind === 'bot';
}

export const SHIP_BOT_REFUSAL = 'Only a project Lead or Admin can move a workspace into Ship, and bots can only do so while a Lead or Admin holds the handle.';

/** Null when at least one active human handle holder on `workspaceId` is a project Lead, Admin, or Owner (may move into
 * Ship in `projectId`); else `SHIP_BOT_REFUSAL`. Bots holding a handle never satisfy this check. */
export async function shipHolderRefusal(env: Env, projectId: string, workspaceId: string): Promise<string | null> {
  const holders = await workspaceHolders(env, workspaceId);
  if (holders.length === 0) return SHIP_BOT_REFUSAL;
  const view = await deviceAuthority(env).current();
  if (!view) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
  const principals = view.registry?.principals ?? [];
  const index = accountObject(env.USER_PROJECTS, env.ACCOUNT_ID);
  for (const holderId of holders) {
    if (holderId === env.ACCOUNT_ID) return null;
    const principal = principals.find(record => record.principalId === holderId);
    if (!principal || principal.status === 'removed' || principal.kind !== 'person') continue;
    const accountRole = principal.accountRole ?? 'owner';
    if (accountRole === 'owner' || accountRole === 'admin') return null;
    const access = await index.projectAccess({ principalId: holderId, accountRole }, projectId);
    if (access.status === 'member' && projectRefusal(access, 'phase.ship') === null) return null;
  }
  return SHIP_BOT_REFUSAL;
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
