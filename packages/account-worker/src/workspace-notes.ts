// Notes on a workspace (TEAMS-DESIGN §6): a note is a comment by someone who does not hold the handle. It belongs to the
// turn it was written on, optionally anchored in that turn's agent message or on a drive file, and carries a
// person-to-person thread of replies the agent never sees. A holder includes it in their next message (the message
// carries their edit of it, kept here as they type it so it survives reloads, like the workspace's staged comments; one
// on a drive file goes as a comment, which the agent answers, and its writer is told when it does),
// dismisses it, or deletes it; its writer edits or deletes it while it is open; archiving the workspace closes the open
// ones. They live in the workspace's own object, so they survive phase moves and handle changes and go with the
// workspace when it is deleted.
import { CommentAnchorSchema, noteCommentId, type CommentAnchor, type IncludedNote } from '@gitspace/protocol-runtime/comments';
import { WORKSPACE_NOTE_MAX, WORKSPACE_NOTE_REPLIES_MAX, WORKSPACE_NOTES_PER_MINUTE, WORKSPACE_OPEN_NOTES_MAX, type WorkspaceHandle, type WorkspaceNote, type WorkspaceNoteReply } from '@gitspace/protocol/rpc-contract';

/** The turn a note was written on: the main conversation and the turn's transcript row id. */
export interface NoteTurn { readonly conversationId: string; readonly turnId: string }

/** The newest turn of a comment window (`WorkspaceRuntime.commentTurns`), where a note without an anchor goes; null
 * before the first turn. */
export function newestNoteTurn(window: { conversationId: string; turns: readonly string[] }): NoteTurn | null {
  const turnId = window.turns.at(-1);
  return turnId === undefined ? null : { conversationId: window.conversationId, turnId };
}

type NoteRow = {
  note_id: string; author: string; via: string | null; text: string; conversation_id: string | null; turn_id: string | null; anchor_json: string | null;
  created_at: number; edited_at: number | null; state: WorkspaceNote['state']; decided_by: string | null; decided_at: number | null; included_text: string | null;
};
type ReplyRow = { reply_id: string; note_id: string; author: string; via: string | null; text: string; created_at: number };
const COLUMNS = 'note_id, author, via, text, conversation_id, turn_id, anchor_json, created_at, edited_at, state, decided_by, decided_at, included_text';
const RATE_WINDOW_MS = 60_000;
/** The table notes were kept in before they had turns and threads; `migrateLegacyNotes` moves its rows and drops it. */
const LEGACY_TABLE = 'workspace_notes';

export function createNotesTables(storage: DurableObjectStorage): void {
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS turn_notes(
    note_id TEXT PRIMARY KEY, author TEXT NOT NULL, via TEXT, text TEXT NOT NULL, conversation_id TEXT, turn_id TEXT, anchor_json TEXT,
    created_at INTEGER NOT NULL, edited_at INTEGER,
    state TEXT NOT NULL CHECK (state IN ('open','included','sent','dismissed','closed')),
    decided_by TEXT, decided_at INTEGER, request_id TEXT, included_text TEXT)`);
  storage.sql.exec('CREATE INDEX IF NOT EXISTS turn_notes_by_turn ON turn_notes(turn_id, created_at)');
  storage.sql.exec('CREATE TABLE IF NOT EXISTS turn_note_replies(reply_id TEXT PRIMARY KEY, note_id TEXT NOT NULL, author TEXT NOT NULL, via TEXT, text TEXT NOT NULL, created_at INTEGER NOT NULL)');
  storage.sql.exec('CREATE INDEX IF NOT EXISTS turn_note_replies_by_note ON turn_note_replies(note_id, created_at)');
  // `answered_at`: when the writer was told that the agent answered their note.
  if (!storage.sql.exec<{ name: string }>('PRAGMA table_info(turn_notes)').toArray().some((column) => column.name === 'answered_at')) storage.sql.exec('ALTER TABLE turn_notes ADD COLUMN answered_at INTEGER');
}

/** Whether the object still holds notes from before turns and threads (`workspace_notes`). */
export function hasLegacyNotes(storage: DurableObjectStorage): boolean {
  return storage.sql.exec('SELECT 1 FROM sqlite_master WHERE type=? AND name=?', 'table', LEGACY_TABLE).toArray().length > 0;
}

/** Moves the notes of `workspace_notes` into `turn_notes` once, then drops it: every note goes on `latest`, the newest
 * turn when this runs (none before the first turn), and keeps its writer, text, anchor, times and state; a sent or
 * dismissed note keeps who decided it. */
export function migrateLegacyNotes(storage: DurableObjectStorage, latest: NoteTurn | null): void {
  storage.transactionSync(() => {
    storage.sql.exec(`INSERT OR IGNORE INTO turn_notes(note_id, author, via, text, conversation_id, turn_id, anchor_json, created_at, edited_at, state, decided_by, decided_at, request_id)
      SELECT note_id, author, via, text, ?, ?, anchor_json, created_at, edited_at, state, decided_by, decided_at, sent_request_id FROM ${LEGACY_TABLE}`,
    latest?.conversationId ?? null, latest?.turnId ?? null);
    storage.sql.exec(`DROP TABLE ${LEGACY_TABLE}`);
  });
}

function replyOf(row: ReplyRow): WorkspaceNoteReply {
  return { replyId: row.reply_id, author: row.author, via: row.via, text: row.text, createdAt: new Date(row.created_at).toISOString() };
}

function noteOf(row: NoteRow, replies: readonly WorkspaceNoteReply[]): WorkspaceNote {
  return {
    noteId: row.note_id, author: row.author, via: row.via, text: row.text,
    turn: row.conversation_id === null || row.turn_id === null ? null : { conversationId: row.conversation_id, turnId: row.turn_id },
    anchor: row.anchor_json === null ? null : CommentAnchorSchema.parse(JSON.parse(row.anchor_json)),
    createdAt: new Date(row.created_at).toISOString(), editedAt: row.edited_at === null ? null : new Date(row.edited_at).toISOString(), state: row.state, decidedBy: row.decided_by,
    includedText: row.state === 'included' ? row.included_text : null,
    decidedAt: row.decided_at === null ? null : new Date(row.decided_at).toISOString(), replies: [...replies],
  };
}

/** The notes of `rows` with their replies, in the rows' order. */
function withReplies(storage: DurableObjectStorage, rows: readonly NoteRow[]): WorkspaceNote[] {
  if (!rows.length) return [];
  const ids = rows.map((row) => row.note_id);
  const replies = new Map<string, WorkspaceNoteReply[]>();
  for (const row of storage.sql.exec<ReplyRow>(`SELECT reply_id, note_id, author, via, text, created_at FROM turn_note_replies WHERE note_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at, rowid`, ...ids)) {
    const thread = replies.get(row.note_id) ?? [];
    thread.push(replyOf(row));
    replies.set(row.note_id, thread);
  }
  return rows.map((row) => noteOf(row, replies.get(row.note_id) ?? []));
}

/** A note's or a reply's text as written: trimmed, refused when empty or longer than `WORKSPACE_NOTE_MAX`. */
function written(text: string, what: 'note' | 'reply'): string {
  const trimmed = text.trim();
  if (!trimmed) throw new Error(`Write something in the ${what}`);
  if (trimmed.length > WORKSPACE_NOTE_MAX) throw new Error(`Keep the ${what} to ${WORKSPACE_NOTE_MAX} characters`);
  return trimmed;
}

/** Refuses a writer past `WORKSPACE_NOTES_PER_MINUTE` notes and replies here in the last minute. */
function withinRate(storage: DurableObjectStorage, author: string, at: number): void {
  const since = at - RATE_WINDOW_MS;
  const recent = storage.sql.exec<{ count: number }>('SELECT (SELECT COUNT(*) FROM turn_notes WHERE author=? AND created_at>?) + (SELECT COUNT(*) FROM turn_note_replies WHERE author=? AND created_at>?) AS count', author, since, author, since).one().count;
  if (recent >= WORKSPACE_NOTES_PER_MINUTE) throw new Error(`You wrote ${WORKSPACE_NOTES_PER_MINUTE} notes and replies here in the last minute: wait a moment`);
}

/** The workspace's notes with their threads, oldest first: every note, or those written on turn `turnId`. */
export function listNotes(storage: DurableObjectStorage, turnId?: string): WorkspaceNote[] {
  const rows = turnId === undefined
    ? storage.sql.exec<NoteRow>(`SELECT ${COLUMNS} FROM turn_notes ORDER BY created_at, rowid`).toArray()
    : storage.sql.exec<NoteRow>(`SELECT ${COLUMNS} FROM turn_notes WHERE turn_id=? ORDER BY created_at, rowid`, turnId).toArray();
  return withReplies(storage, rows);
}

export function readNote(storage: DurableObjectStorage, noteId: string): WorkspaceNote | null {
  const row = storage.sql.exec<NoteRow>(`SELECT ${COLUMNS} FROM turn_notes WHERE note_id=?`, noteId).toArray()[0];
  return row ? withReplies(storage, [row])[0] ?? null : null;
}

/** A note, or why there is none. */
function existing(storage: DurableObjectStorage, noteId: string): WorkspaceNote {
  const note = readNote(storage, noteId);
  if (note === null) throw new Error('That note is gone: its writer, a holder or a Lead deleted it');
  return note;
}

/** An open note, or why there is none to act on. */
function openNote(storage: DurableObjectStorage, noteId: string): WorkspaceNote {
  const note = existing(storage, noteId);
  if (note.state !== 'open') throw new Error(`That note is no longer open: it was ${note.state}`);
  return note;
}

/** Leaves a note on `turn` (null before the workspace's first turn), refused past `WORKSPACE_OPEN_NOTES_MAX` open notes
 * or the writer's rate. */
export function addNote(storage: DurableObjectStorage, input: { author: string; via: string | null; text: string; turn: NoteTurn | null; anchor: CommentAnchor | null }): WorkspaceNote {
  const text = written(input.text, 'note'), anchor = input.anchor === null ? null : CommentAnchorSchema.parse(input.anchor), at = Date.now();
  const open = storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM turn_notes WHERE state IN ('open','included')").one().count;
  if (open >= WORKSPACE_OPEN_NOTES_MAX) throw new Error(`This workspace has ${WORKSPACE_OPEN_NOTES_MAX} open notes: a holder includes or dismisses some first`);
  withinRate(storage, input.author, at);
  const noteId = `note-${crypto.randomUUID()}`;
  storage.sql.exec("INSERT INTO turn_notes(note_id, author, via, text, conversation_id, turn_id, anchor_json, created_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open')",
    noteId, input.author, input.via, text, input.turn?.conversationId ?? null, input.turn?.turnId ?? null, anchor === null ? null : JSON.stringify(anchor), at);
  return existing(storage, noteId);
}

/** Its writer changes an open note's text. */
export function editNote(storage: DurableObjectStorage, input: { noteId: string; by: string; text: string }): WorkspaceNote {
  const note = openNote(storage, input.noteId);
  if (note.author !== input.by) throw new Error('Only its writer edits a note');
  storage.sql.exec('UPDATE turn_notes SET text=?, edited_at=? WHERE note_id=?', written(input.text, 'note'), Date.now(), input.noteId);
  return existing(storage, input.noteId);
}

/** Deletes a note and its replies, leaving no row. Returns it as it was. */
export function deleteNote(storage: DurableObjectStorage, noteId: string): WorkspaceNote {
  const note = existing(storage, noteId);
  storage.transactionSync(() => {
    storage.sql.exec('DELETE FROM turn_note_replies WHERE note_id=?', noteId);
    storage.sql.exec('DELETE FROM turn_notes WHERE note_id=?', noteId);
  });
  return note;
}

/** Replies under a note, refused past `WORKSPACE_NOTE_REPLIES_MAX` replies or the writer's rate. */
export function replyToNote(storage: DurableObjectStorage, input: { noteId: string; author: string; via: string | null; text: string }): WorkspaceNote {
  const note = existing(storage, input.noteId), text = written(input.text, 'reply'), at = Date.now();
  if (note.replies.length >= WORKSPACE_NOTE_REPLIES_MAX) throw new Error(`This note has ${WORKSPACE_NOTE_REPLIES_MAX} replies, as many as a note keeps`);
  withinRate(storage, input.author, at);
  storage.sql.exec('INSERT INTO turn_note_replies(reply_id, note_id, author, via, text, created_at) VALUES (?, ?, ?, ?, ?, ?)', `reply-${crypto.randomUUID()}`, input.noteId, input.author, input.via, text, at);
  return existing(storage, input.noteId);
}

/** What `by` decides about a note, and who holds the workspace then. */
export interface Decision { noteId: string; by: string; holders: WorkspaceHandle['holders'] }

/** Whether a note waits in the message of somebody who can still send it; one left in the message of somebody who let
 * go is anybody's to decide. */
export function includedByOther(note: WorkspaceNote, { by, holders }: Omit<Decision, 'noteId'>): boolean {
  return note.state === 'included' && note.decidedBy !== by && holders.some((holder) => holder.principalId === note.decidedBy);
}

/** A note a holder may decide: open, or included by them; refused when another holder included it. */
function decidable(storage: DurableObjectStorage, input: Decision): WorkspaceNote {
  const note = existing(storage, input.noteId);
  if (includedByOther(note, input)) throw new Error('Another holder included that note in their message');
  if (note.state !== 'open' && note.state !== 'included') throw new Error(`That note is no longer open: it was ${note.state}`);
  return note;
}

/** A holder dismisses an open note, or one they included. */
export function dismissNote(storage: DurableObjectStorage, input: Decision): WorkspaceNote {
  decidable(storage, input);
  storage.sql.exec("UPDATE turn_notes SET state='dismissed', decided_by=?, decided_at=? WHERE note_id=?", input.by, Date.now(), input.noteId);
  return existing(storage, input.noteId);
}

/** A holder includes an open note in their next message; including one they included already changes nothing. With
 * `text`, it keeps `text` as their edit of the note (empty while they rewrite it; their send refuses an empty one). */
export function includeNote(storage: DurableObjectStorage, input: Decision & { text?: string }): WorkspaceNote {
  const note = decidable(storage, input);
  if (input.text !== undefined && input.text.length > WORKSPACE_NOTE_MAX) throw new Error(`Keep the note to ${WORKSPACE_NOTE_MAX} characters`);
  if (note.state === 'included' && note.decidedBy === input.by) {
    if (input.text !== undefined) storage.sql.exec('UPDATE turn_notes SET included_text=? WHERE note_id=?', input.text, input.noteId);
  } else storage.sql.exec("UPDATE turn_notes SET state='included', decided_by=?, decided_at=?, included_text=? WHERE note_id=?", input.by, Date.now(), input.text ?? null, input.noteId);
  return existing(storage, input.noteId);
}

/** The holder who included a note takes it back: it is open again. */
export function takeBackNote(storage: DurableObjectStorage, input: { noteId: string; by: string }): WorkspaceNote {
  const note = existing(storage, input.noteId);
  if (note.state !== 'included' || note.decidedBy !== input.by) throw new Error('That note is not in your message');
  storage.sql.exec("UPDATE turn_notes SET state='open', decided_by=NULL, decided_at=NULL, included_text=NULL WHERE note_id=?", input.noteId);
  return existing(storage, input.noteId);
}

/** The notes a message from `by` carries, in its order: each must be included by them. */
export function messageNotes(storage: DurableObjectStorage, input: { by: string; notes: readonly IncludedNote[] }): WorkspaceNote[] {
  return input.notes.map(({ noteId }) => {
    const note = existing(storage, noteId);
    if (note.state !== 'included' || note.decidedBy !== input.by) throw new Error('A note in this message is no longer included in it: include it again');
    return note;
  });
}

/** The notes a message carried were sent with it, prompt `requestId`. */
export function markNotesSent(storage: DurableObjectStorage, input: { noteIds: readonly string[]; requestId: string }): void {
  const at = Date.now();
  for (const noteId of input.noteIds) storage.sql.exec("UPDATE turn_notes SET state='sent', decided_at=?, request_id=? WHERE note_id=? AND state='included'", at, input.requestId, noteId);
}

/** The sent notes the agent has now answered, `comments` being every comment it answered, each returned once: their
 * writers are to be told. `sentBy`: the holder who sent it. */
export function takeAnsweredNotes(storage: DurableObjectStorage, comments: ReadonlySet<string>): { noteId: string; author: string; text: string; sentBy: string }[] {
  const answered = storage.sql.exec<{ note_id: string; author: string; text: string; decided_by: string }>("SELECT note_id, author, text, decided_by FROM turn_notes WHERE state='sent' AND anchor_json IS NOT NULL AND decided_by IS NOT NULL AND answered_at IS NULL").toArray()
    .filter((row) => comments.has(noteCommentId(row.note_id)));
  for (const row of answered) storage.sql.exec('UPDATE turn_notes SET answered_at=? WHERE note_id=?', Date.now(), row.note_id);
  return answered.map((row) => ({ noteId: row.note_id, author: row.author, text: row.text, sentBy: row.decided_by }));
}

/** Telling a note's writer failed: the next answer takes the note again. */
export function giveBackAnsweredNote(storage: DurableObjectStorage, noteId: string): void {
  storage.sql.exec('UPDATE turn_notes SET answered_at=NULL WHERE note_id=?', noteId);
}

/** Archiving the workspace closes its open and included notes (Q-H15). */
export function closeOpenNotes(storage: DurableObjectStorage): void {
  storage.sql.exec("UPDATE turn_notes SET state='closed', decided_at=? WHERE state IN ('open','included')", Date.now());
}
