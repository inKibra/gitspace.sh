// Who started each turn of a workspace and every prompt it took (TEAMS-DESIGN §4, §6): a person's prompt starts a turn
// or, as a steer, joins the running one. An agent acts as its turn's starter (`acting-person.ts`); a turn with no
// starter (an automation's, the project agent's, a machine's, or one taken before starters were recorded) is the system's.
// Nobody starts a turn in a workspace they do not hold: somebody else's answer goes on as whoever's turn asked.
import { gitSpaceIdentity } from '@gitspace/protocol';
import type { WorkspacePhase } from '@gitspace/protocol-workspace';
import { SYSTEM_ACTOR, type AuditChange } from '@gitspace/protocol/audit';
import { AUTOMATION_SHIP_REFUSAL, type SpaceApiSelfAction } from '@gitspace/protocol/codemode-unit';
import type { AccountRole, ProjectAction } from '@gitspace/protocol/teams';
import { RuntimeGitIdentitySchema, type RuntimeToolDispatch, type RuntimeTurnPerson, type RuntimeTurnStarter } from '@gitspace/protocol-runtime';
import type { WorkspaceRuntime } from '@gitspace/runtime-workspace-do';
import { z } from 'zod';
import { actingFor, discoveryAskerKey, promptActor, workspaceHolders, type ActingPerson, type AdmissionActor } from './acting-person.js';
import { accountObject, principalObject } from './account-objects.js';
import { DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE, deviceAuthority } from './device-authority.js';
import { handleRefusal, projectRefusal } from './runtime-access.js';
import { personName, recordRequestWords, requestsEnter, type OtherAuthor } from './turn-words.js';
import type { SpaceApiAsker } from './space-api.js';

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

/** Whether `principalId` started the turn the runtime is running, as recorded; false for one nobody's prompt or answer
 * started, and when none runs. */
export async function startedRunningTurn(storage: DurableObjectStorage, runtime: Pick<WorkspaceRuntime, 'turn'>, principalId: string): Promise<boolean> {
  const running = await runningStarter(storage, runtime);
  return running !== null && storage.sql.exec('SELECT 1 FROM turn_starters WHERE request_id=? AND principal_id=?', running, principalId).toArray().length > 0;
}

/** Whether `principalId` holds the workspace as driving its agent takes it (`handleRefusal`): on the team, in the project
 * with a role that holds workspaces, and holding this one. A team with one active person has no handles, so they do. */
export async function holdsWorkspace(env: Env, place: Place, principalId: string): Promise<boolean> {
  if (await principalRefusal(env, principalId, place.projectId, 'workspace.claim') !== null) return false;
  const member = await teamMember(env, principalId);
  return member !== null && await handleRefusal(env, env.ACCOUNT_ID, { principalId, accountRole: member.accountRole }, place.workspaceId) === null;
}
interface Place { readonly projectId: string; readonly workspaceId: string }

/** Who goes on with `starter`'s answer to a question of `conversationId` (null: nobody's answer): they do while they hold
 * the workspace; else the person whose turn asked, while that one holds it; else the system. */
async function answerActor(env: Env, storage: DurableObjectStorage, place: Place, conversationId: string, starter: RuntimeTurnStarter | null): Promise<TurnActor> {
  if (starter === null) return SYSTEM_TURN_ACTOR;
  if (await holdsWorkspace(env, place, starter.principalId)) return { principalId: starter.principalId, via: starter.via, deviceId: starter.deviceId };
  const asker = starter.askedAt === undefined ? undefined : storage.sql.exec<{ principal_id: string; via: string | null; device_id: string | null }>(
    'SELECT principal_id, via, device_id FROM conversation_turns WHERE conversation_id=? AND at<=? ORDER BY at DESC, rowid DESC LIMIT 1', conversationId, Date.parse(starter.askedAt),
  ).toArray()[0];
  if (asker === undefined || asker.principal_id === SYSTEM_ACTOR || !await holdsWorkspace(env, place, asker.principal_id)) return SYSTEM_TURN_ACTOR;
  return { principalId: asker.principal_id, via: asker.via, deviceId: asker.device_id };
}

/** Whose plugin connections a call uses: those of who goes on with `starter`'s answer to its server (`answerActor`);
 * else of who asked for it through the account (`discoveryAskerKey`), else of the person `conversationId` acts as. */
export async function connectionUser(env: Env, storage: DurableObjectStorage, place: Place, call: { requestId: string; conversationId: string; starter?: RuntimeTurnStarter | null }): Promise<ActingPerson> {
  if (call.starter !== undefined) {
    const actor = await answerActor(env, storage, place, call.conversationId, call.starter);
    return { ...actor, turnId: null, system: actor.principalId === SYSTEM_ACTOR };
  }
  const asked = z.string().optional().parse(await storage.get<unknown>(discoveryAskerKey(call.requestId)));
  return asked === undefined ? actingFor(storage, call.conversationId) : { principalId: asked, via: null, deviceId: null, turnId: null, system: false };
}

/** Who a workspace's requests run as. */
export interface TurnActors {
  /** The actor of prompt `requestId` (`promptActor`), null for a request no prompt made. A request that is an answer
   * names who gave it (`starter`, null: nobody did): the turn it starts is first recorded as `answerActor`'s, and the
   * answer written to the audit log as theirs, once. `spokenBy`: their name, when the turn is not theirs. */
  admitted(input: { conversationId: string; requestId: string; starter?: RuntimeTurnStarter | null }): Promise<{ actor: AdmissionActor; spokenBy?: string } | null>;
  /** The turn of request `requestId`, admitted as `actor`, starts now: records whom it runs as and answers them. One that
   * its own prompt or answer starts runs as nobody when that person stopped holding the workspace since. */
  started(conversationId: string, requestId: string, actor: AdmissionActor | undefined): Promise<AdmissionActor | undefined>;
  /** The model of the turn that runs as `actor` reads the requests `requestIds` next: whose words they hold is kept with
   * the turn (`requestsEnter`). */
  entered(actor: AdmissionActor | undefined, requestIds: readonly string[]): void;
}

/** The turns of workspace `identity`; `waitUntil` keeps an answer's audit row going. */
export function turnActors(env: Env, storage: DurableObjectStorage, identity: Place, waitUntil: (audit: Promise<void>) => void): TurnActors {
  return {
    async admitted({ conversationId, requestId, starter }) {
      if (starter !== undefined && promptActor(storage, requestId) === null) {
        const { principalId, via, deviceId } = await answerActor(env, storage, identity, conversationId, starter), at = Date.now();
        storage.sql.exec('INSERT INTO turn_starters(request_id, principal_id, via, device_id, at) VALUES (?, ?, ?, ?, ?)', requestId, principalId, via, deviceId, at);
        storage.sql.exec('INSERT INTO turn_prompts(request_id, turn_id, principal_id, via, device_id, at) VALUES (?, ?, ?, ?, ?, ?)', requestId, requestId, principalId, via, deviceId, at);
        if (starter !== null && principalId !== starter.principalId) recordRequestWords(storage, requestId, { author: starter.principalId, how: 'answered' });
        if (starter !== null) waitUntil((async () => {
          const workspace = await accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${identity.projectId}`).getWorkspace(identity.workspaceId).then(found => found?.name ?? null, () => null);
          await appendAuditBestEffort(env, { actor: starter.principalId, action: 'prompt.answer', subject: null, via: starter.via, viaDevice: starter.deviceId, projectId: identity.projectId, workspaceId: identity.workspaceId, detail: { turn: requestId, workspace } });
        })());
      }
      const actor = promptActor(storage, requestId);
      if (actor === null || !starter || actor.principalId === starter.principalId) return actor && { actor };
      return { actor, spokenBy: await personName(env, starter.principalId) };
    },
    async started(conversationId, requestId, actor) {
      let runs = actor;
      if (actor?.turnId === requestId && actor.principalId !== SYSTEM_ACTOR && !await holdsWorkspace(env, identity, actor.principalId)) {
        runs = { ...SYSTEM_TURN_ACTOR, turnId: requestId };
        storage.sql.exec('UPDATE turn_starters SET principal_id=?, via=NULL, device_id=NULL WHERE request_id=?', SYSTEM_ACTOR, requestId);
      }
      const { principalId, via, deviceId } = runs ?? SYSTEM_TURN_ACTOR;
      storage.sql.exec('INSERT INTO conversation_turns(conversation_id, at, principal_id, via, device_id) VALUES (?, ?, ?, ?, ?)', conversationId, Date.now(), principalId, via, deviceId);
      return runs;
    },
    entered(actor, requestIds) { requestsEnter(storage, actor, requestIds); },
  };
}

/**
 * Records a prompt and submits it through `submit`: a steer while a recorded turn runs joins that turn, anything else
 * starts its own. The records are written first, so the runtime's admission of the prompt finds its turn's starter
 * (`acting-person.ts`), and removed when `submit` throws: a refused submission records nothing (Q-A7). A retried one
 * (its request id already recorded) records nothing again. Returns the audit row it makes, null for a retry or a
 * system prompt, which the log does not keep. `notes`: the workspace notes the holder included in this prompt, and
 * their writers. `words`: whose words it holds beside `actor`'s, such as the agent's that wrote it, though it runs as
 * `actor`, or those of who commented on a capture it names.
 */
export async function recordPrompt<T>(
  storage: DurableObjectStorage, runtime: Pick<WorkspaceRuntime, 'turn'>, prompt: { requestId: string; text: string; steer: boolean; actor: TurnActor; workspaceId: string; projectId: string; notes?: readonly { noteId: string; author: string }[]; words?: readonly OtherAuthor[] },
  submit: () => Promise<T>,
): Promise<{ result: T; audit: AuditChange | null }> {
  if (storage.sql.exec('SELECT 1 FROM turn_prompts WHERE request_id=?', prompt.requestId).toArray().length > 0) return { result: await submit(), audit: null };
  const running = prompt.steer ? await runningStarter(storage, runtime) : null;
  const { actor } = prompt, at = Date.now(), turnId = running ?? prompt.requestId, notes = prompt.notes ?? [];
  if (running === null) storage.sql.exec('INSERT OR IGNORE INTO turn_starters(request_id, principal_id, via, device_id, at) VALUES (?, ?, ?, ?, ?)', prompt.requestId, actor.principalId, actor.via, actor.deviceId, at);
  storage.sql.exec('INSERT OR IGNORE INTO turn_prompts(request_id, turn_id, principal_id, via, device_id, at) VALUES (?, ?, ?, ?, ?, ?)', prompt.requestId, turnId, actor.principalId, actor.via, actor.deviceId, at);
  for (const note of notes) storage.sql.exec('INSERT OR IGNORE INTO turn_prompt_notes(request_id, note_id, author) VALUES (?, ?, ?)', prompt.requestId, note.noteId, note.author);
  const other = actor.principalId === SYSTEM_ACTOR ? undefined : prompt.words?.find(by => by.author !== actor.principalId);
  if (other !== undefined) recordRequestWords(storage, prompt.requestId, other);
  let result: T;
  try { result = await submit(); } catch (error) {
    storage.sql.exec('DELETE FROM turn_prompt_notes WHERE request_id=?', prompt.requestId);
    storage.sql.exec('DELETE FROM request_words WHERE request_id=?', prompt.requestId);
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

/** What `principalId` is on the team; null once they left it. */
export async function teamMember(env: Env, principalId: string): Promise<{ kind: 'person' | 'bot'; accountRole: AccountRole } | null> {
  if (principalId === env.ACCOUNT_ID) return { kind: 'person', accountRole: 'owner' };
  const view = await deviceAuthority(env).current();
  if (!view) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
  const principal = view.registry?.principals?.find(record => record.principalId === principalId);
  return !principal || principal.status === 'removed' ? null : { kind: principal.kind === 'bot' ? 'bot' : 'person', accountRole: principal.accountRole ?? 'owner' };
}

const LEFT_TEAM = 'The person who started this turn is no longer on the team';

/** Why `principalId` may not do `action` in the project, or null: an Owner may do everything, a person off the team
 * nothing, anyone else what their project role allows. A phase move is `phaseRefusal`'s. */
export async function principalRefusal(env: Env, principalId: string, projectId: string, action: Exclude<ProjectAction, `phase.${WorkspacePhase}`>): Promise<string | null> {
  const member = await teamMember(env, principalId);
  if (member === null) return LEFT_TEAM;
  if (member.accountRole === 'owner') return null;
  return projectRefusal(await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).projectAccess({ principalId, accountRole: member.accountRole }, projectId), action);
}

export const SHIP_HOLDER_REFUSAL = 'A bot or an automation’s turn moves a workspace into Ship only while a project Lead, an Admin or an Owner holds it';

/** Why the person who calls a workspace's Space API may not have it do `action`, or null: what the route does with the
 * agent takes what doing it themselves takes, the right to drive for a message, and for a phase move the phase's own and
 * the handle, or a role that assigns holders. */
export async function askerRefusal(env: Env, asker: SpaceApiAsker, { projectId, workspaceId }: { projectId: string; workspaceId: string }, action: SpaceApiSelfAction): Promise<string | null> {
  const { principalId } = asker;
  if (action.kind === 'setPhase') {
    if (!asker.administers) return 'This access moves no workspace into another phase';
    const refused = await phaseRefusal(env, { projectId, phase: action.phase, by: { principalId }, workspaceId });
    if (refused !== null) return refused;
    if (await principalRefusal(env, principalId, projectId, 'workspace.assign') === null) return null;
  } else {
    if (!asker.prompts) return 'This access sends no messages to agents';
    const refused = await principalRefusal(env, principalId, projectId, 'workspace.claim');
    if (refused !== null) return refused;
  }
  return handleRefusal(env, env.ACCOUNT_ID, asker, workspaceId);
}

/** A move of a workspace into `phase`, or the start of one there. `by`: a person or bot, themselves or through the turn
 * they started; `system`, a turn no person started; `automation`, an automation, script or Space API acting without a
 * turn. `workspaceId`: the workspace moved, or the one whose agent starts another; null when neither is there. */
export interface PhaseMove {
  projectId: string;
  phase: WorkspacePhase;
  by: { principalId: string } | 'system' | 'automation';
  workspaceId: string | null;
}

/**
 * Why a phase move is refused, or null: the one rule every way into a phase asks. Into Ship go Owners, Admins and
 * project roles that may (Lead by default), and with them the turns they start; a bot, or a turn no person started,
 * while one of those people holds the workspace; an automation never. Any other phase takes a person's or bot's project
 * role, and is open to the system.
 */
export async function phaseRefusal(env: Env, move: PhaseMove): Promise<string | null> {
  const { projectId, phase, by } = move, ship = phase === 'ship';
  if (by === 'automation') return ship ? AUTOMATION_SHIP_REFUSAL : null;
  if (by === 'system') return ship ? shipHolderRefusal(env, move) : null;
  const member = await teamMember(env, by.principalId);
  if (member === null) return LEFT_TEAM;
  if (ship && member.kind === 'bot') return shipHolderRefusal(env, move);
  if (member.accountRole === 'owner' || (ship && member.accountRole === 'admin')) return null;
  return projectRefusal(await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).projectAccess({ principalId: by.principalId, accountRole: member.accountRole }, projectId), `phase.${phase}`);
}

/** Null while a person who may move the workspace into Ship holds it; a bot holding it counts for nothing. */
async function shipHolderRefusal(env: Env, { projectId, workspaceId }: PhaseMove): Promise<string | null> {
  for (const holder of workspaceId === null ? [] : await workspaceHolders(env, workspaceId)) {
    const member = await teamMember(env, holder);
    if (member?.kind === 'person' && await phaseRefusal(env, { projectId, phase: 'ship', by: { principalId: holder }, workspaceId }) === null) return null;
  }
  return SHIP_HOLDER_REFUSAL;
}

/** Appends a prompt's, answer's or phase move's row, best effort (Q-A6): a failed append is tried again, and a last failure is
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
