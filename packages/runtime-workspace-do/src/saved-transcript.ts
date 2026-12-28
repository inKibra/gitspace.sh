import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import type { Conversation, ConversationId } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { TranscriptContentPage, TranscriptContentRequest, TranscriptPage, TranscriptPageRequest } from '@gitspace/blocks';
import type { RuntimeTranscriptRange } from '@gitspace/runtime-core/history';
import { DurableObjectSqliteDatabase } from './sqlite.js';
import { createStorageReads } from './storage-reads.js';
import { createTranscriptReader, transcriptResponse, type MessageAuthorsReader, type RuntimeTranscriptFormat } from './transcript.js';
import { createWithdrawnNotices } from './withdrawn-notices.js';
const ctx = BACKGROUND_CONTEXT;

export function hasConversationsTable(durable: DurableObjectStorage): boolean {
  return durable.sql.exec("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='conversations' LIMIT 1").toArray().length > 0;
}

/** Finds the workspace's main (root, unparented) conversation directly from Pi's SQLite tables without starting a runtime. */
export async function findSavedMainConversation(durable: DurableObjectStorage, storage: SqliteStorage): Promise<Conversation | null> {
  if (!hasConversationsTable(durable)) return null;
  const row = durable.sql
    .exec<{ id: number }>("SELECT id FROM conversations WHERE json_extract(record,'$.parent') IS NULL ORDER BY id ASC LIMIT 1")
    .toArray()[0];
  if (!row) return null;
  const record = (await storage.scanConversations({}, 1, { after: row.id - 1 }, ctx)).items[0];
  if (!record || Number(record.id) !== row.id) return null;
  return { id: record.id as ConversationId, record } as unknown as Conversation;
}

/** Pi's storage over the workspace's own tables, for reads that open no runtime. */
export async function openReadOnlyStorage(durable: DurableObjectStorage): Promise<SqliteStorage> {
  return SqliteStorage.open(new DurableObjectSqliteDatabase(durable, createStorageReads()));
}

/** Reads a saved transcript page directly from Durable Object SQLite without opening or waking the workspace runtime;
 * `messageAuthors`: who wrote its messages. */
export async function readSavedTranscriptPage(durable: DurableObjectStorage, request: TranscriptPageRequest, messageAuthors: MessageAuthorsReader): Promise<TranscriptPage> {
  if (!hasConversationsTable(durable)) throw new Error('This workspace has no conversation yet');
  const storage = await openReadOnlyStorage(durable);
  const main = await findSavedMainConversation(durable, storage);
  if (!main) throw new Error('This workspace has no conversation yet');
  const reader = createTranscriptReader(storage, createWithdrawnNotices(durable.sql), { messageAuthors });
  return reader.page(main.id, request);
}

/** Reads saved transcript row content directly from Durable Object SQLite without opening or waking the workspace runtime. */
export async function readSavedTranscriptContent(durable: DurableObjectStorage, request: TranscriptContentRequest): Promise<TranscriptContentPage> {
  if (!hasConversationsTable(durable)) throw new Error('This workspace has no conversation yet');
  const storage = await openReadOnlyStorage(durable);
  const main = await findSavedMainConversation(durable, storage);
  if (!main) throw new Error('This workspace has no conversation yet');
  const reader = createTranscriptReader(storage, createWithdrawnNotices(durable.sql));
  return reader.content(main.id, request);
}

/** Streams saved transcript events directly from Durable Object SQLite without opening or waking the workspace runtime. */
export async function readSavedTranscriptResponse(
  durable: DurableObjectStorage,
  format: RuntimeTranscriptFormat = 'ndjson',
  range: RuntimeTranscriptRange = {},
): Promise<{ conversationId: string; response: Response } | null> {
  if (!hasConversationsTable(durable)) return null;
  const storage = await openReadOnlyStorage(durable);
  const main = await findSavedMainConversation(durable, storage);
  if (!main) return null;
  const response = await transcriptResponse(storage, main, createWithdrawnNotices(durable.sql), format, range);
  return { conversationId: String(main.id), response };
}
