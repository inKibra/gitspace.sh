// The commit after each one that stores entries: a reply's required block asks become questions (questions.ts), and
// sent comments and Reply blocks join the comment lookup (comments.ts). pi stores entries in its own commits, so these
// follow in the next one, which also moves both marks (`BlockAsksDoc.through`, `CommentLookupDoc.through`) to the
// newest entry stored. Only an open reads entries back from storage, and only those after the marks: the entries a
// reset between the two commits left without their follow-up.
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Cursor, EntryRecord, Harness, Storage } from '@earendil-works/pi-durable';
import { BlockAsksDoc, CommentLookupDoc } from './documents.js';
import { asksQuestions, blockAskPosts, postBlockAsks } from './questions.js';
import { addToCommentLookup, carriesComments, commentLookupAdditions } from './comments.js';

/** Conversations or entries one scan reads. */
const SCAN_ENTRIES = 64;

/** Entries commits stored: the newest entry ID among them, and those of them that need a follow-up (`needsFollowUp`). */
export type StoredEntries = { newest: number; entries: EntryRecord[] };

/** Whether a stored entry needs a follow-up: a reply with a required block ask, or a message with comments or Replies. */
export function needsFollowUp(entry: EntryRecord): boolean {
  return asksQuestions(entry) || carriesComments(entry);
}

/** The entries every conversation stored after entry `after`, oldest first; no entry at or before it is read. */
async function storedAfter(storage: Storage, after: number): Promise<StoredEntries> {
  const stored: StoredEntries = { newest: after, entries: [] };
  let conversations: Cursor | undefined;
  do {
    const page = await storage.scanConversations({}, SCAN_ENTRIES, conversations, BACKGROUND_CONTEXT);
    for (const conversation of page.items) {
      let cursor: Cursor | undefined = { after, order: 'ascending' };
      while (cursor) {
        const entries = await storage.scanEntries({ conversationId: conversation.id, order: 'ascending' }, SCAN_ENTRIES, cursor, BACKGROUND_CONTEXT);
        for (const entry of entries.items) {
          // A fork's scan reads its ancestors' entries up to the fork first; they are theirs.
          if (entry.conversationId !== conversation.id) continue;
          stored.newest = Math.max(stored.newest, Number(entry.id));
          if (needsFollowUp(entry)) stored.entries.push(entry);
        }
        cursor = entries.next;
      }
    }
    conversations = page.next;
  } while (conversations);
  return stored;
}

/**
 * One commit following up stored entries: posts the questions the required block asks among them make
 * (`postBlockAsks`), adds their comments and Replies to the comment lookup (`addToCommentLookup`), and moves both marks
 * to the newest of them. `stored` is what the commit observer saw; without it, the entries after the older mark are
 * read from storage.
 */
export async function followStoredEntries(harness: Harness, storage: Storage, stored?: StoredEntries): Promise<void> {
  const [asks, lookup] = await Promise.all([harness.snapshot(BlockAsksDoc, BACKGROUND_CONTEXT), harness.snapshot(CommentLookupDoc, BACKGROUND_CONTEXT)]);
  const asked = asks?.through ?? 0;
  const looked = lookup?.through ?? 0;
  const { newest, entries } = stored ?? await storedAfter(storage, Math.min(asked, looked));
  if (newest <= asked && newest <= looked) return;
  const posts = await blockAskPosts(storage, entries.filter(entry => Number(entry.id) > asked));
  const additions = await commentLookupAdditions(storage, entries.filter(entry => Number(entry.id) > looked));
  await harness.commit(async tx => {
    await postBlockAsks(tx, posts, newest);
    await addToCommentLookup(tx, additions, newest);
  }, BACKGROUND_CONTEXT);
}

/** Rebuilds the comment lookup from the whole transcript. */
export async function rebuildCommentLookup(harness: Harness, storage: Storage): Promise<void> {
  await harness.commit(async tx => {
    const lookup = await tx.doc(CommentLookupDoc);
    lookup.through = null;
    lookup.comments = {};
    lookup.replies = {};
  }, BACKGROUND_CONTEXT);
  await followStoredEntries(harness, storage);
}
