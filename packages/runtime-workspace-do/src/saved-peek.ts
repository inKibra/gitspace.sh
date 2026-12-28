// What the panel beside a workspace's card shows of its main conversation: the agent's last reply, whole, and the question
// it waits on with what each answer means. Read from Pi's tables, one entry at a time, without opening the runtime.
import { AssistantEntry, type ConversationId, type DocumentAddress, type EntryRecord } from '@earendil-works/pi-durable';
import type { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { PI_ENTRY_ORDINALS } from '@gitspace/blocks';
import { blockAskElement, extractBlocks, requiredBlockAsks } from '@gitspace/protocol/gitspace-ui';
import { questionState, RuntimeQuestionSchema } from '@gitspace/protocol-runtime';
import { BlockCorrectionsDoc, correctedReply, QuestionsDoc } from '@gitspace/runtime-core';
import { BLOCK_FIX_REQUEST } from '@gitspace/runtime-core/transcript-rows';
import { z } from 'zod';
import { findSavedMainConversation, hasConversationsTable, openReadOnlyStorage } from './saved-transcript.js';

const ctx = BACKGROUND_CONTEXT;
/** The newest entries a reply is looked for in, as many as the runtime's own view of a conversation holds. */
const RECENT_ENTRIES = 256;
const MESSAGE_CHARACTERS = 12_000;

export interface SavedPeek {
  message: { text: string; at: string | null } | null;
  question: { id: string; before: string | null; choices: { label: string; about: string | null }[] } | null;
}

const QuestionsSchema = z.object({ items: z.array(RuntimeQuestionSchema.pick({ id: true, conversationId: true, kind: true, choices: true, answer: true, askedAt: true, closed: true })) });
const CorrectionsSchema = z.object({ replies: z.record(z.string(), z.number()) });

/** A part that can't be read is null, and logged. */
export async function readSavedPeek(durable: DurableObjectStorage, workspaceId: string): Promise<SavedPeek> {
  if (!hasConversationsTable(durable)) return { message: null, question: null };
  const storage = await openReadOnlyStorage(durable), main = await findSavedMainConversation(durable, storage);
  if (!main) return { message: null, question: null };
  const part = <T>(name: string, read: Promise<T | null>): Promise<T | null> => read.catch((error: unknown) => {
    console.warn(JSON.stringify({ event: 'workspace_peek_part_failed', workspaceId, part: name, error: error instanceof Error ? error.message : String(error) }));
    return null;
  });
  const [message, question] = await Promise.all([part('message', lastReply(durable, storage, main.id)), part('question', openQuestion(storage, main.id))]);
  return { message, question };
}

async function storedDocument(storage: SqliteStorage, address: DocumentAddress): Promise<unknown> {
  const record = await storage.findDocument(address, 'current', ctx);
  return record && (await storage.document(record.id, 'current', ctx))?.value;
}

async function entryAt(storage: SqliteStorage, conversationId: ConversationId, id: number): Promise<EntryRecord | undefined> {
  const [found] = (await storage.scanEntries({ conversationId }, 1, { after: id + 1 }, ctx)).items;
  return found !== undefined && Number(found.id) === id ? found : undefined;
}

/** The newest reply with words, as the transcript shows it: with its block corrections, and none of a block fix step. */
async function lastReply(durable: DurableObjectStorage, storage: SqliteStorage, conversationId: ConversationId): Promise<SavedPeek['message']> {
  const root = Number(conversationId);
  const oldest = durable.sql.exec<{ id: number | null }>('SELECT MIN(id) AS id FROM (SELECT id FROM entries WHERE conversation_id=? ORDER BY id DESC LIMIT ?)', root, RECENT_ENTRIES).one().id;
  if (oldest === null) return null;
  for (let below = Number.MAX_SAFE_INTEGER; ;) {
    // SQLite picks the reply, so no tool result, which can hold images, is read into memory.
    const row = durable.sql.exec<{ id: number }>(`SELECT id FROM entries WHERE conversation_id=? AND id>=? AND id<? AND record->>'$.kind'=?
      AND EXISTS (SELECT 1 FROM json_each(record,'$.model') AS message, json_each(message.value,'$.content') AS part WHERE part.value->>'$.type'='text' AND trim(part.value->>'$.text')<>'')
      ORDER BY id DESC LIMIT 1`, root, oldest, below, AssistantEntry.kind).toArray()[0];
    if (!row) return null;
    below = row.id;
    // The newest input placed at or below it is what it answers.
    const input = durable.sql.exec<{ request: string | null }>(`SELECT record->>'$.requestId' AS request FROM submissions WHERE conversation_id=? AND record->>'$.type'='input'
      AND CAST(record->>'$.entry' AS INTEGER)<=? ORDER BY CAST(record->>'$.entry' AS INTEGER) DESC LIMIT 1`, root, row.id).toArray()[0];
    if (input?.request?.startsWith(BLOCK_FIX_REQUEST)) continue;
    const entry = await entryAt(storage, conversationId, row.id);
    if (!entry) return null;
    const corrections = CorrectionsSchema.safeParse(await storedDocument(storage, { kind: BlockCorrectionsDoc.definition.kind, scope: { kind: 'conversation', conversationId } }));
    const correction = corrections.success ? corrections.data.replies[String(entry.id)] : undefined;
    const model = (correction === undefined ? undefined : correctedReply(entry, await entryAt(storage, conversationId, correction)))?.model ?? entry.model ?? [];
    const reply = model.findLast((message) => message.role === 'assistant');
    if (reply?.role !== 'assistant') return null;
    const text = withoutUiBlocks(reply.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n'));
    return text ? { text: text.slice(0, MESSAGE_CHARACTERS), at: new Date(reply.timestamp).toISOString() } : null;
  }
}

function withoutUiBlocks(markdown: string): string {
  const prose: string[] = [];
  let at = 0;
  for (const block of extractBlocks(markdown)) {
    if (block.kind !== 'gitspace-ui') continue;
    prose.push(markdown.slice(at, block.start).trim());
    at = block.end;
  }
  return [...prose, markdown.slice(at).trim()].filter(Boolean).join('\n\n');
}

/** The oldest open question of the conversation. The question keeps its answers' labels; the block that posted it, in the
 * reply its id names, has the rest. */
async function openQuestion(storage: SqliteStorage, conversationId: ConversationId): Promise<SavedPeek['question']> {
  const stored = await storedDocument(storage, { kind: QuestionsDoc.definition.kind, scope: { kind: 'session' } });
  if (stored === undefined) return null;
  const waiting = QuestionsSchema.parse(stored).items.filter((item) => item.kind === 'ask' && item.conversationId === String(conversationId) && questionState(item) === 'open');
  // One without a time sorts last, as on the card.
  const [question] = waiting.sort((left, right) => (left.askedAt ?? '9999').localeCompare(right.askedAt ?? '9999'));
  if (!question) return null;
  const at = /^block-ask:.*?:message:(\d+):(\d+):/u.exec(question.id), ordinal = Number(at?.[1]);
  const entry = at ? await entryAt(storage, conversationId, Math.floor(ordinal / PI_ENTRY_ORDINALS)) : undefined;
  const message = entry?.model?.[ordinal % PI_ENTRY_ORDINALS], part = message?.role === 'assistant' ? message.content[Number(at?.[2])] : undefined;
  const ask = part?.type === 'text' ? requiredBlockAsks(part.text).find(({ id }) => id === blockAskElement(question.id)) : undefined;
  return { id: question.id, ...(ask ? { before: ask.detail, choices: ask.choices } : { before: null, choices: question.choices.map((label) => ({ label, about: null })) }) };
}
