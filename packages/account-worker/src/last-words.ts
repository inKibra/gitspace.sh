import { WORKSPACE_WORDS_MAX, type WorkspaceWords } from '@gitspace/protocol/account-directory';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import type { RuntimeSnapshot } from '@gitspace/protocol-runtime';
import { withoutChatAttachments } from '@gitspace/protocol-runtime/chat-attachments';
import { withoutComments } from '@gitspace/protocol-runtime/comments';

/** A message is placed in its conversation a moment after its prompt was recorded, or when its turn comes. */
const PLACED_MS = 1_000;
/** What GitSpace itself tells an agent comes as user input too (`formatConversationEvents`), and is nobody's words. */
export const isEventText = (text: string): boolean => text.startsWith('<gitspace-event ');
/** How the lines began that rc.168 took for a person's: the phase, the Goal with its Workflow and Rubric, the workspace. */
const ADDED_LINE = /^(?:Phase: \w+\. This workspace is in this phase now|Current canonical workspace instructions\.|Workspace .{1,200}; project .{1,200}; branch )/u;

/** What a person last wrote here themselves, not through an agent or a client of theirs, cut to one line: what the work
 * is about, for whoever reads it in a list. `messages`: the main conversation's newest. Kept once found, since the
 * conversation goes on; null while nobody has written. */
export function lastWords(storage: DurableObjectStorage, messages: RuntimeSnapshot['conversations'][number]['messages']): WorkspaceWords | null {
  const stored = storage.sql.exec<{ principal_id: string; text: string; at: number }>('SELECT principal_id,text,at FROM last_words WHERE id=1').toArray()[0];
  // rc.167 could keep an event as somebody's words, and rc.168 a line GitSpace adds for the agent.
  const kept = stored && !isEventText(stored.text) && !ADDED_LINE.test(stored.text) ? stored : undefined;
  const latest = storage.sql.exec<{ principal_id: string; at: number }>('SELECT principal_id,at FROM turn_prompts WHERE via IS NULL AND principal_id<>? ORDER BY at DESC LIMIT 1', SYSTEM_ACTOR).toArray()[0];
  if (latest && latest.at !== kept?.at) {
    const written = messages.flatMap(({ role, createdAt, content }) => role === 'user' && Date.parse(createdAt) >= latest.at - PLACED_MS ? [content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')] : [])
      .find(said => !isEventText(said));
    // What a message carries beside the words (chosen answers, comments, files) stands after them.
    const text = withoutChatAttachments(withoutComments(written ?? '')).split('\n~~~')[0]?.replace(/\s+/gu, ' ').trim().slice(0, WORKSPACE_WORDS_MAX);
    if (text) {
      storage.sql.exec('INSERT OR REPLACE INTO last_words(id,principal_id,text,at) VALUES(1,?,?,?)', latest.principal_id, text, latest.at);
      return { by: latest.principal_id, text };
    }
  }
  return kept ? { by: kept.principal_id, text: kept.text } : null;
}
