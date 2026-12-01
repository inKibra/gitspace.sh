// Notes on a workspace (TEAMS-DESIGN §6, Teams step 5 H6): anyone in its project who may post leaves one for whoever
// holds the handle. Its writer edits or deletes it while it is open; a holder sends it to the agent (it becomes their
// prompt) or dismisses it; archiving the workspace closes the open ones. They live in the workspace's own object, so
// they survive phase moves and handle changes and go with the workspace when it is deleted.
import { CommentAnchorSchema, commentExcerpt, type CommentAnchor } from '@gitspace/protocol-runtime/comments';
import { WORKSPACE_NOTE_MAX, WORKSPACE_NOTES_PER_MINUTE, WORKSPACE_OPEN_NOTES_MAX, type WorkspaceNote } from '@gitspace/protocol/rpc-contract';

type NoteRow = {
  note_id: string; author: string; via: string | null; text: string; anchor_json: string | null; created_at: number; edited_at: number | null;
  state: WorkspaceNote['state']; decided_by: string | null; decided_at: number | null;
};
const COLUMNS = 'note_id, author, via, text, anchor_json, created_at, edited_at, state, decided_by, decided_at';
const RATE_WINDOW_MS = 60_000;

export function createWorkspaceNotesTable(storage: DurableObjectStorage): void {
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS workspace_notes(
    note_id TEXT PRIMARY KEY, author TEXT NOT NULL, via TEXT, text TEXT NOT NULL, anchor_json TEXT,
    created_at INTEGER NOT NULL, edited_at INTEGER,
    state TEXT NOT NULL CHECK (state IN ('open','sent','dismissed','closed')),
    decided_by TEXT, decided_at INTEGER, sent_request_id TEXT)`);
}

function noteOf(row: NoteRow): WorkspaceNote {
  return {
    noteId: row.note_id, author: row.author, via: row.via, text: row.text, anchor: row.anchor_json === null ? null : CommentAnchorSchema.parse(JSON.parse(row.anchor_json)),
    createdAt: new Date(row.created_at).toISOString(), editedAt: row.edited_at === null ? null : new Date(row.edited_at).toISOString(), state: row.state, decidedBy: row.decided_by,
    decidedAt: row.decided_at === null ? null : new Date(row.decided_at).toISOString(),
  };
}

/** A note's text as written: trimmed, refused when empty or longer than `WORKSPACE_NOTE_MAX`. */
function noteText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('Write something in the note');
  if (trimmed.length > WORKSPACE_NOTE_MAX) throw new Error(`Keep the note to ${WORKSPACE_NOTE_MAX} characters`);
  return trimmed;
}

/** The workspace's notes, oldest first. */
export function listNotes(storage: DurableObjectStorage): WorkspaceNote[] {
  return storage.sql.exec<NoteRow>(`SELECT ${COLUMNS} FROM workspace_notes ORDER BY created_at, rowid`).toArray().map(noteOf);
}

export function readNote(storage: DurableObjectStorage, noteId: string): WorkspaceNote | null {
  const row = storage.sql.exec<NoteRow>(`SELECT ${COLUMNS} FROM workspace_notes WHERE note_id=?`, noteId).toArray()[0];
  return row ? noteOf(row) : null;
}

/** An open note, or why there is none to act on. */
function openNote(storage: DurableObjectStorage, noteId: string): WorkspaceNote {
  const note = readNote(storage, noteId);
  if (note === null) throw new Error('That note is gone: its writer or a Lead deleted it');
  if (note.state !== 'open') throw new Error(`That note is no longer open: it was ${note.state}`);
  return note;
}

/** Leaves a note, refused past `WORKSPACE_OPEN_NOTES_MAX` open notes or `WORKSPACE_NOTES_PER_MINUTE` from its writer. */
export function addNote(storage: DurableObjectStorage, input: { author: string; via: string | null; text: string; anchor: CommentAnchor | null }): WorkspaceNote {
  const text = noteText(input.text), anchor = input.anchor === null ? null : CommentAnchorSchema.parse(input.anchor), at = Date.now();
  const open = storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM workspace_notes WHERE state='open'").one().count;
  if (open >= WORKSPACE_OPEN_NOTES_MAX) throw new Error(`This workspace has ${WORKSPACE_OPEN_NOTES_MAX} open notes: a holder sends or dismisses some first`);
  const recent = storage.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM workspace_notes WHERE author=? AND created_at>?', input.author, at - RATE_WINDOW_MS).one().count;
  if (recent >= WORKSPACE_NOTES_PER_MINUTE) throw new Error(`You left ${WORKSPACE_NOTES_PER_MINUTE} notes here in the last minute: wait a moment`);
  const noteId = `note-${crypto.randomUUID()}`;
  storage.sql.exec("INSERT INTO workspace_notes(note_id, author, via, text, anchor_json, created_at, state) VALUES (?, ?, ?, ?, ?, ?, 'open')",
    noteId, input.author, input.via, text, anchor === null ? null : JSON.stringify(anchor), at);
  return openNote(storage, noteId);
}

/** Its writer changes an open note's text. */
export function editNote(storage: DurableObjectStorage, input: { noteId: string; by: string; text: string }): WorkspaceNote {
  const note = openNote(storage, input.noteId);
  if (note.author !== input.by) throw new Error('Only its writer edits a note');
  storage.sql.exec('UPDATE workspace_notes SET text=?, edited_at=? WHERE note_id=?', noteText(input.text), Date.now(), input.noteId);
  return openNote(storage, input.noteId);
}

/** Deletes a note, leaving no row. Returns it as it was. */
export function deleteNote(storage: DurableObjectStorage, noteId: string): WorkspaceNote {
  const note = readNote(storage, noteId);
  if (note === null) throw new Error('That note is gone: its writer or a Lead deleted it');
  storage.sql.exec('DELETE FROM workspace_notes WHERE note_id=?', noteId);
  return note;
}

/** A holder dismisses an open note. */
export function dismissNote(storage: DurableObjectStorage, input: { noteId: string; by: string }): WorkspaceNote {
  openNote(storage, input.noteId);
  storage.sql.exec("UPDATE workspace_notes SET state='dismissed', decided_by=?, decided_at=? WHERE note_id=?", input.by, Date.now(), input.noteId);
  return deciding(storage, input.noteId);
}

/** Marks an open note sent by `by` as prompt `requestId`, before the prompt goes, so a second send is refused. */
export function markNoteSent(storage: DurableObjectStorage, input: { noteId: string; by: string; requestId: string }): WorkspaceNote {
  openNote(storage, input.noteId);
  storage.sql.exec("UPDATE workspace_notes SET state='sent', decided_by=?, decided_at=?, sent_request_id=? WHERE note_id=?", input.by, Date.now(), input.requestId, input.noteId);
  return deciding(storage, input.noteId);
}

/** Opens a note again whose prompt `requestId` was refused. */
export function unmarkNoteSent(storage: DurableObjectStorage, input: { noteId: string; requestId: string }): void {
  storage.sql.exec("UPDATE workspace_notes SET state='open', decided_by=NULL, decided_at=NULL, sent_request_id=NULL WHERE note_id=? AND sent_request_id=?", input.noteId, input.requestId);
}

function deciding(storage: DurableObjectStorage, noteId: string): WorkspaceNote {
  const note = readNote(storage, noteId);
  if (note === null) throw new Error('That note is gone');
  return note;
}

/** Archiving the workspace closes its open notes (Q-H15). */
export function closeOpenNotes(storage: DurableObjectStorage): void {
  storage.sql.exec("UPDATE workspace_notes SET state='closed', decided_at=? WHERE state='open'", Date.now());
}

/** The prompt a sent note becomes: who wrote it and who sent it, its text, and what it was left on. */
export function notePrompt(note: WorkspaceNote, names: { writer: string; holder: string }): string {
  const where = note.anchor === null ? '' : `\n\nLeft on “${commentExcerpt(note.anchor.quote, 80)}”${note.anchor.document.kind === 'drive' ? ` in ${note.anchor.document.path}` : ''}`;
  return `(note from ${names.writer}, sent by ${names.holder})\n\n${note.text}${where}`;
}
