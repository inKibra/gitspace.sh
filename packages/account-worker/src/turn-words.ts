// Whose words a turn holds. A turn's person unlocks secrets for their own work (TEAMS-DESIGN §12), so its commands get
// them only while every word in it is theirs: their messages, their answers and the notes they send along. GitSpace's own
// lines (a sync notice, a process that ended) are nobody's words. Anybody else's (a co-holder who steers, an answer from
// someone who does not hold the workspace, a comment, an automation, another agent) end that for the rest of the turn.
// So that they do not end it unasked, what agents, automations and comments say waits for such a turn to end.
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import type { MessageAuthor } from '@gitspace/blocks';
import type { ConversationEvent, OthersWords } from '@gitspace/runtime-core';
import type { MessageAuthorsReader } from '@gitspace/runtime-workspace-do';
import { actingFor, type ActingPerson, type AdmissionActor } from './acting-person.js';
import { accountObject } from './account-objects.js';
import { shellsReaching } from './secret-delivery.js';

/** Who else spoke in a turn: a principal, `SYSTEM_ACTOR` for an automation or another agent, or the name a comment or a
 * report carries. `how` reads after their name. */
export interface OtherAuthor { readonly author: string; readonly how: string }

/** Request `requestId`, which runs as somebody, holds words of `by`'s. */
export function recordRequestWords(storage: DurableObjectStorage, requestId: string, by: OtherAuthor): void {
  storage.sql.exec('INSERT OR IGNORE INTO request_words(request_id, author, how) VALUES (?, ?, ?)', requestId, by.author, by.how);
}

/** Who wrote a workspace's messages, as its transcript shows them: who gave an answer, also when the turn it started runs
 * as somebody else; an agent for what the project agent or the stack's head sent; else whose prompt it is. Nobody for a
 * prompt the system sent, which shows as what sent it. */
export function messageAuthors(storage: DurableObjectStorage): MessageAuthorsReader {
  return requestIds => Object.fromEntries(storage.sql.exec<{ request_id: string; principal_id: string; via: string | null; author: string | null; how: string | null }>(
    'SELECT p.request_id, p.principal_id, p.via, w.author, w.how FROM turn_prompts p LEFT JOIN request_words w ON w.request_id=p.request_id WHERE p.request_id IN (SELECT value FROM json_each(?))', JSON.stringify(requestIds),
  ).toArray().flatMap(({ request_id: requestId, principal_id: principalId, via, author, how }): [string, MessageAuthor][] => {
    if (author !== null && how === 'answered') return [[requestId, { kind: 'person', principalId: author, via: null }]];
    if (author === SYSTEM_ACTOR) return [[requestId, { kind: 'agent' }]];
    return principalId === SYSTEM_ACTOR ? [] : [[requestId, { kind: 'person', principalId, via }]];
  }));
}

function enterTurn(storage: DurableObjectStorage, turnId: string, by: OtherAuthor): void {
  storage.sql.exec('INSERT OR IGNORE INTO turn_words(turn_id, author, how) VALUES (?, ?, ?)', turnId, by.author, by.how);
}

/** The requests `requestIds` are in the turn of `actor`, whose model reads them next: those in somebody else's words are
 * recorded with it. */
export function requestsEnter(storage: DurableObjectStorage, actor: AdmissionActor | undefined, requestIds: readonly string[]): void {
  if (actor === undefined || actor.principalId === SYSTEM_ACTOR) return;
  for (const requestId of requestIds) {
    const [words] = storage.sql.exec<{ author: string; how: string }>('SELECT author, how FROM request_words WHERE request_id=?', requestId);
    const [prompt] = storage.sql.exec<{ principal_id: string }>('SELECT principal_id FROM turn_prompts WHERE request_id=?', requestId);
    // An answer or an agent's message runs as somebody whose words it isn't, so what it holds comes first.
    for (const by of [...words ? [words] : [], ...prompt ? [{ author: prompt.principal_id, how: 'wrote' }] : []]) if (by.author !== actor.principalId) enterTurn(storage, actor.turnId, by);
  }
}

/** Who else spoke in turn `turnId`, first to last; `told`: its agent read that they did. */
export function otherAuthors(storage: DurableObjectStorage, turnId: string): (OtherAuthor & { told: boolean })[] {
  return storage.sql.exec<{ author: string; how: string; told: number }>('SELECT author, how, told FROM turn_words WHERE turn_id=? ORDER BY rowid', turnId).toArray()
    .map(row => ({ author: row.author, how: row.how, told: row.told === 1 }));
}

/** `by` as a sentence starts with them: “Sam answered”. */
async function said(env: Env, by: OtherAuthor): Promise<string> {
  if (by.author === SYSTEM_ACTOR) return `An automation or another agent ${by.how}`;
  return `${await personName(env, by.author)} ${by.how}`;
}
/** What `principalId` is called; themselves when they are nobody of the team, such as the name a comment carries. */
export async function personName(env: Env, principalId: string): Promise<string> {
  const person = (await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).teamPeople()).find(found => found.principalId === principalId);
  return person?.displayName ?? person?.email ?? principalId;
}

interface Place { readonly projectId: string; readonly workspaceId: string }

/** What a command of the turn `actor` acts in gets of what its person unlocked: the ids of the cleared shells that reach
 * it on machine `machineId`. None once somebody else spoke in the turn; `off` then says so, for the agent, until it was
 * told (`offTold`). */
export async function commandShells(env: Env, storage: DurableObjectStorage, place: Place, actor: ActingPerson, machineId: string): Promise<{ ids: string[]; off: string | null }> {
  if (actor.system || actor.turnId === null || otherAuthors(storage, actor.turnId).some(by => by.told)) return { ids: [], off: null };
  const shells = (await shellsReaching(env, { principalId: actor.principalId, ...place, machineId })).filter(shell => shell.refused === null);
  const [by] = otherAuthors(storage, actor.turnId);
  if (by === undefined || shells.length === 0) return { ids: shells.map(shell => shell.id), off: null };
  const name = await personName(env, actor.principalId), one = shells.length === 1;
  return { ids: [], off: `[${await said(env, by)}, so ${name}’s ${shells.map(shell => shell.name).join(', ')} ${one ? 'is' : 'are'} off until ${name}’s next message.]` };
}

/** The agent of turn `turnId` read that others spoke in it. */
export function offTold(storage: DurableObjectStorage, turnId: string): void {
  storage.sql.exec('UPDATE turn_words SET told=1 WHERE turn_id=?', turnId);
}

/** A command of turn `turnId` was sent with unlocks `ids`. */
export function sentWith(storage: DurableObjectStorage, turnId: string, ids: readonly string[]): void {
  for (const id of ids) storage.sql.exec('INSERT OR IGNORE INTO turn_unlocks(turn_id, unlock_id) VALUES (?, ?)', turnId, id);
}

/** What the agent reads after a command that is done, sent with unlocks `sent`: which of those its turn's commands were
 * sent with have ended, once each, and how they come back. Null when none did, and once somebody else spoke in the turn,
 * which has none any more (`commandShells`). */
export async function unlocksEnded(env: Env, storage: DurableObjectStorage, place: Place, actor: ActingPerson, sent: readonly string[]): Promise<string | null> {
  const { turnId, principalId } = actor;
  if (actor.system || turnId === null || otherAuthors(storage, turnId).length > 0) return null;
  const ids = storage.sql.exec<{ unlock_id: string }>('SELECT unlock_id FROM turn_unlocks WHERE turn_id=?', turnId).toArray().map(row => row.unlock_id);
  if (ids.length === 0) return null;
  const { live, ended } = await accountObject(env.PROJECT_SECRETS, env.ACCOUNT_ID).endedShells({ projectId: place.projectId, principalId, ids });
  for (const id of ids) if (!live.includes(id)) storage.sql.exec('DELETE FROM turn_unlocks WHERE turn_id=? AND unlock_id=?', turnId, id);
  if (ended.length === 0) return null;
  const name = await personName(env, principalId);
  return ended.map(({ id, name: what, endedAt, script }) => {
    const at = `${endedAt.slice(11, 16)} UTC`;
    const how = sent.includes(id) ? `[${what} ended at ${at} while this ran. It may be half done: check before you repeat it.` : `[${what} ended at ${at}, so this ran without it.`;
    return `${how} ${script === null ? `Only ${name} can unlock it again, in this workspace’s Environment tab.` : `The approved script ${script} unlocks it again.`}]`;
  }).join('\n');
}

/** Whose turn `conversationId` is in, and who else spoke in it first, for the Environment panel; null when nobody did. */
export async function turnOff(env: Env, storage: DurableObjectStorage, conversationId: string): Promise<{ principalId: string; said: string } | null> {
  const actor = await actingFor(storage, conversationId);
  const [by] = actor.system || actor.turnId === null ? [] : otherAuthors(storage, actor.turnId);
  return by === undefined ? null : { principalId: actor.principalId, said: await said(env, by) };
}

/** What the runtime of workspace `place` asks about others' words. */
export function othersWords(env: Env, storage: DurableObjectStorage, place: Place): OthersWords & { waits(conversationId: string): Promise<boolean> } {
  /** Whether the turn `conversationId` runs has something to lose: its person has secrets unlocked, and nobody else spoke
   * in it. */
  const waits = async (conversationId: string) => {
    const actor = await actingFor(storage, conversationId);
    return !actor.system && actor.turnId !== null && otherAuthors(storage, actor.turnId).length === 0
      && (await accountObject(env.PROJECT_SECRETS, env.ACCOUNT_ID).liveShells(place.projectId, actor.principalId)).length > 0;
  };
  /** Whose words `event` brings into the turn its conversation is in, when they are not all its person's. A subagent and
   * its parent are one turn's; a message from an agent of another turn is that turn's person's, or whoever else spoke in
   * it. A comment or a replay an earlier release kept says only who sent it. */
  const authorOf = async (event: ConversationEvent): Promise<OtherAuthor | null> => {
    const name = event.sender?.name ?? SYSTEM_ACTOR;
    if (event.kind === 'workspace') return { author: name, how: 'reported' };
    if (event.kind === 'page-comment' || event.kind === 'capture-replay') {
      const { principalId } = await actingFor(storage, event.conversationId);
      return (event.words ?? [{ author: name, how: event.kind === 'page-comment' ? 'commented' : 'asked for a replay' }]).find(by => by.author !== principalId) ?? null;
    }
    if (event.kind !== 'agent-message' || event.sender === undefined) return null;
    const [from, to] = await Promise.all([actingFor(storage, event.sender.id), actingFor(storage, event.conversationId)]);
    if (from.turnId === to.turnId) return null;
    if (from.principalId !== to.principalId) return { author: from.principalId, how: 'wrote' };
    return (from.turnId === null ? undefined : otherAuthors(storage, from.turnId)[0]) ?? null;
  };
  const enter = async (conversationId: string, by: OtherAuthor | null) => {
    const actor = await actingFor(storage, conversationId);
    if (by !== null && !actor.system && actor.turnId !== null) enterTurn(storage, actor.turnId, by);
  };
  return {
    waits,
    foreign: async event => await authorOf(event) !== null,
    enter: async event => enter(event.conversationId, await authorOf(event)),
    enterLine: (conversationId, author) => enter(conversationId, { author, how: 'wrote' }),
    async promotionRefusal(conversationId, requestId) {
      const [words] = storage.sql.exec<{ author: string }>('SELECT COALESCE(w.author, p.principal_id) AS author FROM turn_prompts p LEFT JOIN request_words w ON w.request_id=p.request_id WHERE p.request_id=?', requestId);
      if (words?.author !== SYSTEM_ACTOR || !await waits(conversationId)) return null;
      return 'An automation or another agent wrote this message, and secrets are unlocked in the turn running now. It gets a turn of its own when this one ends. Stop this turn to have it sooner.';
    },
  };
}
