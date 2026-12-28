import { defineDoc, type ConversationId, type Harness } from '@earendil-works/pi-durable';
import type { Context } from '@earendil-works/chord/context';
import type { Message, UserMessage } from '@earendil-works/pi-ai';
import { utf8ByteLength } from '@earendil-works/chord/output';
import { boundedReplay } from './documents.js';

/**
 * Context addenda: what changes during a conversation reaches it as a message, never as a change to its system
 * instructions, which stay byte-identical so the prompt cache holds. Each addendum has a key and a version; one is
 * added when its version differs from the one the conversation was last told under that key, so a key is said once and
 * again only when it changes. A compaction summarizes them away: the summary ends with the current set.
 */
export type Addendum = { key: string; version: string; text: string };
/** The kind of the entry that holds what a request added. */
export const ADDENDUM = 'gitspace.addendum';
/** What a source reads about the request: its conversation, whether it is a subagent's, the system sections the
 * conversation currently shows (its pinned instructions among them), and the version of each key it was told and still
 * has in its context (so a source can say once that something it told no longer holds). */
export type AddendumInput = { conversationId: string; child: boolean; shown: Readonly<Record<string, string>>; told: Readonly<Record<string, string>> };
/** The request facts the harness passes; `told` comes from the conversation's record. */
export type AddendumRequest = Omit<AddendumInput, 'told'>;
/** One kind of addendum: the addenda that are current for the conversation. A source that throws adds nothing to that
 * request and is asked again on the next. */
export type AddendumSource = { name: string; read(input: AddendumInput, context: Context): Promise<readonly Addendum[]> };

/** The version of each key a conversation was told and still has in its context, and the entry that told it (0: a
 * compaction summary). Each conversation has its own, subagents included; a fork keeps the parent's. */
export const ContextAddendaDoc = defineDoc<{ told: Record<string, string>; at: Record<string, number> }>({ kind: 'gitspace.context-addenda', version: 1, scope: 'conversation', history: 'latest', fork: 'current', initial: () => ({ told: {}, at: {} }), checkpointWhen: boundedReplay });

/** The system sections in effect after `messages`' system messages, as pi replays them: a later value replaces an
 * earlier one, null removes it. */
export function shownSections(messages: readonly Message[]): Record<string, string> {
  const shown: Record<string, string> = {};
  for (const message of messages) {
    if (message.role !== 'system' || !message.sections) continue;
    for (const [key, value] of Object.entries(message.sections)) {
      if (value === null) delete shown[key];
      else shown[key] = value;
    }
  }
  return shown;
}

/** Every source's current addenda, in source order; a failed source is logged and left out. */
async function current(sources: readonly AddendumSource[], input: AddendumInput, context: Context): Promise<Addendum[]> {
  const read = await Promise.all(sources.map(source => source.read(input, context).catch((error: unknown) => {
    console.warn(JSON.stringify({ event: 'addendum_unread', source: source.name, conversationId: input.conversationId, error: error instanceof Error ? error.message : String(error) }));
    return [];
  })));
  return read.flat();
}

/**
 * The addenda a request adds: those whose version differs from the one the conversation was told. They are appended to
 * the conversation as one `gitspace.addendum` entry, so every later request carries them at the same place, and the
 * returned message is appended to this request. Null when nothing is new.
 */
export async function addendaForRequest(harness: Harness, conversationId: ConversationId, sources: readonly AddendumSource[], request: AddendumRequest, context: Context): Promise<UserMessage | null> {
  const told = (await harness.snapshot(ContextAddendaDoc, conversationId, context))?.told ?? {};
  const added = (await current(sources, { ...request, told }, context)).filter(item => told[item.key] !== item.version);
  if (!added.length) return null;
  const message: UserMessage = { role: 'user', content: added.map(item => item.text).join('\n\n'), timestamp: Date.now() };
  await harness.commit(async tx => {
    const doc = await tx.doc(ContextAddendaDoc, conversationId);
    const entry = await tx.appendEntry(conversationId, { kind: ADDENDUM, data: { keys: added.map(item => item.key) }, model: [message] });
    for (const item of added) {
      doc.told[item.key] = item.version;
      doc.at[item.key] = Number(entry.id);
    }
  }, context);
  return message;
}

/**
 * A compaction summarizes away every addendum before `firstKept`: the summary, the top of the new history, ends with the
 * current ones the kept entries do not already hold, as many as keep its JSON within `limit` UTF-8 bytes, and the
 * conversation is told exactly those and the kept ones. The rest come with the next request.
 */
export async function addendaAfterCompaction(harness: Harness, conversationId: ConversationId, summary: string, sources: readonly AddendumSource[], request: AddendumRequest, firstKept: number, limit: number, context: Context): Promise<string> {
  const previous = await harness.snapshot(ContextAddendaDoc, conversationId, context);
  const told: Record<string, string> = {};
  const at: Record<string, number> = {};
  for (const [key, entry] of Object.entries(previous?.at ?? {})) {
    const version = previous?.told[key];
    if (entry < firstKept || version === undefined) continue;
    told[key] = version;
    at[key] = entry;
  }
  let text = summary;
  for (const item of await current(sources, { ...request, told: { ...told } }, context)) {
    if (told[item.key] === item.version) continue;
    const next = `${text}\n\n${item.text}`;
    if (utf8ByteLength(JSON.stringify(next)) > limit) continue;
    text = next;
    told[item.key] = item.version;
    at[item.key] = 0;
  }
  await harness.commit(async tx => { Object.assign(await tx.doc(ContextAddendaDoc, conversationId), { told, at }); }, context);
  return text;
}
