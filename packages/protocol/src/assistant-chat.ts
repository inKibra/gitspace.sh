// A person's own chat with GitSpace (`assistant.chat.*`), as Cmd+K shows it: what they asked, what GitSpace answered, and
// the changes and workspaces that came of it. Only that person, in a signed-in browser, reads it.
import type { InputOf } from 'result-rpc';
import { wire } from './json-wire.js';

/** Characters of one question. */
export const CHAT_QUESTION_MAX = 4_000;
/** Exchanges one read of the chat gives. */
export const CHAT_PAGE = 20;

/** What is open behind the dialog a question is asked in: a project, and in it a workspace or (null) its own agent. */
export const ChatPlaceCodec = wire.object({ projectId: wire.string, workspaceId: wire.nullable(wire.string) });
export type ChatPlace = InputOf<typeof ChatPlaceCodec>;

const ChatWorkspaceCodec = wire.object({ projectId: wire.string, workspaceId: wire.string, name: wire.string });

/** A change GitSpace made while it answered. `detail`: what a message to a workspace's agent says. `state`: `making` until
 * it is known how it went, for good when GitSpace restarted then; `confirm`: it waits for the person's passkey at
 * `confirmUrl`; `failed`: `reason` says why; `expired`: one an older release only suggested, and nobody made.
 * `workspace`: the one it made or wrote to. */
export const ChatChangeCodec = wire.object({
  nonce: wire.string, title: wire.string, why: wire.string, detail: wire.nullable(wire.string),
  state: wire.enum(['making', 'done', 'confirm', 'failed', 'expired']),
  reason: wire.nullable(wire.string), confirmUrl: wire.nullable(wire.string), workspace: wire.nullable(ChatWorkspaceCodec),
});
export type ChatChange = InputOf<typeof ChatChangeCodec>;

/**
 * One question and its answer, as the person may see it now. An answer's links to projects and workspaces they no longer
 * see are plain words, and `about`, `projectId` and the `workspace`s are null for those.
 * `state`: `answering` until the answer is there (`assistant.chat.follow` gives it as it is written); `failed` has
 * `failure`, or none when GitSpace restarted during the answer. `about`: what the answer is about. `projectId`: where a
 * workspace started from it goes. `workspace`: the one started from it.
 */
export const ChatEntryCodec = wire.object({
  id: wire.string, askedAt: wire.string, question: wire.string,
  state: wire.enum(['answering', 'answered', 'failed']), answer: wire.nullable(wire.string), failure: wire.nullable(wire.string),
  about: wire.nullable(wire.object({ kind: wire.enum(['workspace', 'project']), id: wire.string, projectId: wire.string, name: wire.string })),
  projectId: wire.nullable(wire.string), workspace: wire.nullable(ChatWorkspaceCodec),
  changes: wire.array(ChatChangeCodec),
});
export type ChatEntry = InputOf<typeof ChatEntryCodec>;

/** Part of the chat, oldest first, and whether there is more before and after it. */
export const ChatPageCodec = wire.object({ entries: wire.array(ChatEntryCodec), older: wire.boolean, newer: wire.boolean });
export type ChatPage = InputOf<typeof ChatPageCodec>;

/** An exchange a search found: `excerpt` is the words around the first one found in the answer, or how the answer starts. */
export const ChatHitCodec = wire.object({ id: wire.string, askedAt: wire.string, question: wire.string, excerpt: wire.string });
export type ChatHit = InputOf<typeof ChatHitCodec>;

/** An answer as it is written. `status`: what GitSpace's records say already, until the first words come. `text`: more
 * words of round `round`; a later round's words replace an earlier one's. `page`: the web page its browser just read, with
 * a picture of it (JPEG, base64). `entry`: the exchange when it is done. */
export const ChatEventCodec = wire.union([
  wire.object({ type: wire.literal('status'), text: wire.string }),
  wire.object({ type: wire.literal('text'), round: wire.integer({ min: 0 }), delta: wire.string }),
  wire.object({ type: wire.literal('page'), url: wire.string, title: wire.string, picture: wire.string }),
  wire.object({ type: wire.literal('entry'), entry: ChatEntryCodec }),
]);
export type ChatEvent = InputOf<typeof ChatEventCodec>;
