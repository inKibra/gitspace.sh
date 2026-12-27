// What an open workspace's notes share (notes.tsx provides it): the notes and their threads, who the viewer is to
// them, and what they may do. The comment layer reads it to take notes in place of comments for someone who does not
// hold the handle and to draw notes in the margin; the composer's staging reads the notes the viewer included.
import type { CommentAnchor } from '@gitspace/protocol-runtime/comments';
import type { WorkspaceNote } from '@gitspace/protocol/rpc-contract';
import { createContext } from 'react';

/** A note the viewer, a holder, included in their next message: the note, its writer's name as the message's "Note
 * from <writer>" line names them, and the text they send for it (their edit, kept in the workspace as the note's
 * `includedText`, else the note's own text). */
export interface IncludedNoteDraft { note: WorkspaceNote; writer: string; text: string }

export interface WorkspaceNotesValue {
  notes: readonly WorkspaceNote[];
  me: string;
  holders: readonly string[];
  /** The viewer holds the handle: they include, dismiss and delete notes, and write none. */
  holding: boolean;
  /** The viewer writes notes here: others hold the handle and the workspace is not archived. */
  writing: boolean;
  /** The viewer may write notes and replies (`chatter.post`). */
  posting: boolean;
  /** The viewer may delete others' notes (`notes.delete`). */
  lead: boolean;
  archived: boolean;
  nameOf(principalId: string): string;
  /** The viewer's own name, which `nameOf` gives as You; null while it isn't known. */
  myName: string | null;
  /** The note is on a turn of the comment window (since the last message from a person), or on no turn: the strip's. */
  current(note: WorkspaceNote): boolean;
  /** The notes the viewer included, in the order they included them. */
  included: readonly IncludedNoteDraft[];
  /** Each resolves once the change is made, or rejects saying why not. */
  add(text: string, anchor?: CommentAnchor): Promise<void>;
  edit(noteId: string, text: string): Promise<void>;
  remove(noteId: string): Promise<void>;
  reply(noteId: string, text: string): Promise<void>;
  dismiss(noteId: string): Promise<void>;
  include(noteId: string): Promise<void>;
  takeBack(noteId: string): Promise<void>;
  /** The viewer's edit of a note they included; the workspace keeps it shortly after they stop typing. */
  setIncludedText(noteId: string, text: string): void;
  /** Has the workspace keep the edits still waiting now; resolves once it has, or rejects saying why not. */
  flushEdits(): Promise<void>;
}

export const WorkspaceNotes = createContext<WorkspaceNotesValue | null>(null);
