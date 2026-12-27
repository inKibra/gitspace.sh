// A workspace note as a card (TEAMS-DESIGN §6): in the notes strip (notes.tsx) and opened in the comment margin
// (comments/CommentMargin.tsx). It reads only the notes context, so the margin draws it without the notes' providers.
import { Badge, Button, Tooltip, useShape } from '@gitspace/ui';
import { WORKSPACE_NOTE_MAX, type WorkspaceNote } from '@gitspace/protocol/rpc-contract';
import { commentExcerpt } from '@gitspace/protocol-runtime/comments';
import { Pencil01, StickerSquare, Trash01 } from '@untitledui/icons';
import { useContext, useState } from 'react';
import { useShowAnchor } from './comments/CommentLayer.js';
import { WorkspaceNotes, type WorkspaceNotesValue } from './notes-context.js';
import { formatRelativeTime } from './relative-time.js';
import { useWritten } from './written-words.js';

/** A note's and a reply's text box. */
export const NOTE_BOX = 'w-full resize-none rounded-lg bg-surface-2 px-2 py-1 text-[12px] text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]';

/** What became of a note, as everyone reads it; null while it is open. */
function stateLine(note: WorkspaceNote, notes: WorkspaceNotesValue): string | null {
  const by = note.decidedBy === null ? 'someone' : note.decidedBy === notes.me ? 'you' : notes.nameOf(note.decidedBy);
  if (note.state === 'included') return note.decidedBy === notes.me ? 'In your next message' : `Included by ${by}`;
  if (note.state === 'sent') return `Sent by ${by}`;
  if (note.state === 'dismissed') return `Dismissed by ${by}`;
  if (note.state === 'closed') return 'Closed with the workspace';
  return null;
}

/** A note as a card: who wrote it and when, what became of it, its quote, its text, its thread with a reply box, and
 * the actions the viewer may take; a refusal shows in the card. */
export function NoteCard({ note }: { note: WorkspaceNote }) {
  const notes = useContext(WorkspaceNotes);
  const shape = useShape();
  const showAnchor = useShowAnchor();
  const [editing, setEditing] = useWritten(`edit:${note.noteId}`);
  const [written, setReply] = useWritten(`reply:${note.noteId}`);
  const reply = written ?? '';
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!notes) return null;
  const mine = note.author === notes.me;
  const writer = mine ? 'You' : notes.nameOf(note.author);
  // The first word of a name, or an email's local part, so "Reply to …" fits the reply box.
  const first = writer.split(/[\s@]/u)[0] || writer;
  const open = note.state === 'open';
  const includedByMe = note.state === 'included' && note.decidedBy === notes.me;
  const live = !notes.archived && note.state !== 'closed';
  const line = stateLine(note, notes);
  const anchor = note.anchor;
  /** Runs one change; a refusal says why. */
  const run = (change: Promise<void>, after?: () => void): void => {
    setPending(true);
    setError(null);
    void change.then(() => after?.(), (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure))).finally(() => setPending(false));
  };
  return <article data-note={note.noteId} data-note-state={note.state} aria-label={`Note from ${writer}`} className={`${shape.container} flex min-w-0 flex-col gap-1.5 border border-border bg-background p-2 text-left shadow-surface-1`}>
    {/* The writer and time keep at least 12rem of the row: a state line that doesn't fit beside them wraps to its own
        line and truncates there, so a long name and a long "Dismissed by …" both stay readable. */}
    <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-muted-foreground">
      <span className="flex min-w-0 flex-[1_1_12rem] items-center gap-1.5">
        <StickerSquare width={12} height={12} strokeWidth={1.75} className="shrink-0" />
        <span data-note-writer="" title={writer} className="truncate font-medium text-foreground">{writer}</span>
        <span className="shrink-0">· {formatRelativeTime(new Date(note.createdAt))}{note.editedAt ? ' · edited' : ''}</span>
      </span>
      {line ? <Badge size="compact" variant="dot" color={note.state === 'included' ? 'amber' : note.state === 'sent' ? 'green' : 'gray'} title={line} className="ml-auto min-w-0 max-w-full [&>span:last-child]:min-w-0">
        <span data-note-state-line="" className="truncate">{line}</span>
      </Badge> : null}
    </span>
    {anchor?.quote ? <button type="button" data-note-quote="" onClick={() => showAnchor(anchor)} className="truncate border-l-2 border-border pl-1.5 text-left text-[11px] italic text-muted-foreground hover:text-foreground">{commentExcerpt(anchor.quote, 90)}</button> : null}
    {editing === null ? <p className="whitespace-pre-wrap text-[12.5px] leading-snug text-foreground [overflow-wrap:anywhere]">{note.text}</p> : <span className="flex flex-col gap-1">
      <textarea aria-label="Edit note" value={editing} maxLength={WORKSPACE_NOTE_MAX} rows={3} onChange={(event) => setEditing(event.currentTarget.value)} className={NOTE_BOX} />
      <span className="flex justify-end gap-1">
        <Button variant="ghost" size="compact" onClick={() => setEditing(null)}>Cancel</Button>
        <Button variant="primary" size="compact" disabled={pending || !editing.trim()} onClick={() => run(notes.edit(note.noteId, editing), () => setEditing(null))}>Save</Button>
      </span>
    </span>}
    {note.replies.length ? <ul aria-label="Replies" className="flex flex-col gap-1 border-l border-border pl-2.5">
      {note.replies.map((each) => <li key={each.replyId} data-note-reply={each.replyId} className="whitespace-pre-wrap text-[12px] leading-snug text-foreground/90 [overflow-wrap:anywhere]">
        <span className="font-medium">{each.author === notes.me ? 'You' : notes.nameOf(each.author)}</span> · {each.text}
      </li>)}
    </ul> : null}
    {live && notes.posting ? <form className="flex items-end gap-1 pl-2.5" onSubmit={(event) => { event.preventDefault(); if (reply.trim()) run(notes.reply(note.noteId, reply), () => setReply(null)); }}>
      <textarea aria-label={mine ? 'Reply' : `Reply to ${first}`} value={reply} rows={1} maxLength={WORKSPACE_NOTE_MAX} placeholder={mine ? 'Reply…' : `Reply to ${first}…`} onChange={(event) => setReply(event.currentTarget.value || null)} className={NOTE_BOX} />
      <Button variant="secondary" size="compact" type="submit" disabled={pending || !reply.trim()}>Reply</Button>
    </form> : null}
    {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
    {live && editing === null ? <span className="flex flex-wrap items-center justify-end gap-1">
      {mine && open ? <>
        <Tooltip content="Edit · while it is open" side="top"><Button variant="ghost" size="icon-compact" aria-label="Edit your note" onClick={() => setEditing(note.text)}><Pencil01 width={13} height={13} strokeWidth={1.75} /></Button></Tooltip>
        <Tooltip content="Delete · leaves no trace" side="top"><Button variant="ghost" size="icon-compact" aria-label="Delete your note" onClick={() => run(notes.remove(note.noteId))}><Trash01 width={13} height={13} strokeWidth={1.75} /></Button></Tooltip>
      </> : null}
      {!mine && (notes.holding || notes.lead) ? <Tooltip content={`Delete as ${notes.holding ? 'a holder' : 'Lead'} · recorded in the audit log`} side="top">
        <Button variant="ghost" size="icon-compact" aria-label={`Delete ${first}’s note`} onClick={() => run(notes.remove(note.noteId))}><Trash01 width={13} height={13} strokeWidth={1.75} /></Button>
      </Tooltip> : null}
      {notes.holding && (open || includedByMe) ? <Button variant="ghost" size="compact" disabled={pending} onClick={() => run(notes.dismiss(note.noteId))}>Dismiss</Button> : null}
      {notes.holding && open ? <Button variant="primary" size="compact" disabled={pending} onClick={() => run(notes.include(note.noteId))}>Include in my message</Button> : null}
      {includedByMe ? <Button variant="secondary" size="compact" disabled={pending} onClick={() => run(notes.takeBack(note.noteId))}>Take back</Button> : null}
    </span> : null}
  </article>;
}
