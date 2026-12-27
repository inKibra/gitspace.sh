// Notes on a workspace (TEAMS-DESIGN §6), stored in its object (workspace-notes.ts). The procedure policy has checked
// membership, and `chatter.post` for writing a note or a reply; the handlers apply the rules that depend on the note and
// the holders: a holder writes no note; its writer edits and deletes their own open note (no trace); a holder dismisses,
// includes or takes back one; deleting anyone else's note, or one no longer open, is a holder's or needs
// `notes.delete`, and writes a `note.delete` audit row first, as a dismissal writes `note.dismiss`.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { commentExcerpt } from '@gitspace/protocol-runtime/comments';
import {
  addWorkspaceNoteContract, deleteWorkspaceNoteContract, dismissWorkspaceNoteContract, editWorkspaceNoteContract, includeWorkspaceNoteContract, listWorkspaceNotesContract,
  replyWorkspaceNoteContract, takeBackWorkspaceNoteContract, type WorkspaceHandle, type WorkspaceNote,
} from '@gitspace/protocol/rpc-contract';
import { accountObject } from './account-objects.js';
import { clientLabel, DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE, deviceAuthority } from './device-authority.js';
import type { ProjectViewer } from './project-authority.js';
import { projectRefusal } from './runtime-access.js';
import { includedByOther } from './workspace-notes.js';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
/** Characters of a note an audit row and a dismissal notice keep. */
const NOTE_EXCERPT = 140;

/** A workspace the caller cannot see. */
class NoteWorkspaceMissing extends Error {}

export function notesCloudProcedures(env: Env, userId: string, deviceId: string, viewer: ProjectViewer) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const index = accountObject(env.USER_PROJECTS, userId);
  const vault = accountObject(env.CREDENTIALS, userId);

  /** The workspace's handle (its project and holders) and its object; refused when the caller cannot see it. */
  const located = async (workspaceId: string) => {
    const handle = await index.workspaceHandle(workspaceId, viewer);
    if (handle === null) throw new NoteWorkspaceMissing(workspaceId);
    return { handle, identity: { projectId: handle.projectId, workspaceId }, authority: accountObject(env.SPACE_AUTHORITY, `${userId}:${workspaceId}`) };
  };
  /** The MCP client the caller acts through (`clientLabel`); null for a browser. */
  const via = async (): Promise<string | null> => {
    const view = await deviceAuthority(env).current();
    if (!view) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
    return clientLabel(view.device(deviceId, Date.now()));
  };
  const workspaceName = async (handle: WorkspaceHandle): Promise<string> =>
    (await accountObject(env.PROJECT_AUTHORITY, `${userId}:${handle.projectId}`).getWorkspace(handle.workspaceId))?.name ?? handle.workspaceId;
  const holds = (handle: WorkspaceHandle): boolean => handle.holders.some((holder) => holder.principalId === viewer.principalId);
  /** Refuses a caller who does not hold the workspace's handle. */
  const holding = async (handle: WorkspaceHandle, verb: string): Promise<void> => {
    if (!holds(handle)) throw new Error(`You don’t hold ${await workspaceName(handle)}: only its holders ${verb} notes`);
  };
  /** `located`, with the note `noteId`; refused when it is gone. */
  const locatedNote = async (workspaceId: string, noteId: string) => {
    const place = await located(workspaceId);
    const note = await place.authority.workspaceNote(place.identity, noteId);
    if (note === null) throw new Error('That note is gone: its writer, a holder or a Lead deleted it');
    return { ...place, note };
  };
  /** Appends a note's audit row (`note.delete`, `note.dismiss`) before the change: no row, no change. */
  const audited = async (action: 'note.delete' | 'note.dismiss', handle: WorkspaceHandle, note: WorkspaceNote, detail: Record<string, string>): Promise<void> => {
    await vault.appendAccountAudit({
      actor: viewer.principalId, action, subject: note.author, via: await via(), viaDevice: deviceId, projectId: handle.projectId, workspaceId: handle.workspaceId,
      detail: { workspace: await workspaceName(handle), excerpt: commentExcerpt(note.text, NOTE_EXCERPT), state: note.state, ...detail },
    });
  };
  const list = server.implement(listWorkspaceNotesContract).handler(async ({ input, errors }) => {
    try {
      const { identity, authority } = await located(input.workspaceId);
      return ok({ notes: await authority.workspaceNotes(identity, input.turnId) });
    } catch (error) { return err(error instanceof NoteWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'read the notes', message: message(error) })); }
  });
  /** Anyone in the project who may post and does not hold the handle leaves a note. */
  const add = server.implement(addWorkspaceNoteContract).handler(async ({ input, errors }) => {
    try {
      const { handle, identity, authority } = await located(input.workspaceId);
      if (holds(handle)) throw new Error(`You hold ${await workspaceName(handle)}: holders message the agent, and notes are for everyone else`);
      return ok(await authority.workspaceNoteAdd(identity, { author: viewer.principalId, via: await via(), text: input.text, anchor: input.anchor ?? null }));
    } catch (error) { return err(error instanceof NoteWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'leave a note', message: message(error) })); }
  });
  const edit = server.implement(editWorkspaceNoteContract).handler(async ({ input, errors }) => {
    try {
      const { identity, authority } = await located(input.workspaceId);
      return ok(await authority.workspaceNoteEdit(identity, { noteId: input.noteId, by: viewer.principalId, text: input.text }));
    } catch (error) { return err(error instanceof NoteWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'edit the note', message: message(error) })); }
  });
  /** The writer's own open note goes without a trace. Anything else is a holder's to delete, or needs `notes.delete`,
   * and its `note.delete` row is written before the note goes: no row, no deletion. */
  const remove = server.implement(deleteWorkspaceNoteContract).handler(async ({ input, errors }) => {
    try {
      const { handle, identity, authority, note } = await locatedNote(input.workspaceId, input.noteId);
      if (note.author !== viewer.principalId || note.state !== 'open') {
        const holder = holds(handle);
        if (!holder) {
          const refusal = projectRefusal(await index.projectAccess(viewer, handle.projectId), 'notes.delete');
          if (refusal !== null) throw new Error(note.author === viewer.principalId ? `${refusal}: your note is no longer open` : refusal);
        }
        await audited('note.delete', handle, note, { as: holder ? 'holder' : 'lead' });
      }
      await authority.workspaceNoteDelete(identity, input.noteId);
      return ok({ noteId: input.noteId });
    } catch (error) { return err(error instanceof NoteWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'delete the note', message: message(error) })); }
  });
  const reply = server.implement(replyWorkspaceNoteContract).handler(async ({ input, errors }) => {
    try {
      const { identity, authority } = await located(input.workspaceId);
      return ok(await authority.workspaceNoteReply(identity, { noteId: input.noteId, author: viewer.principalId, via: await via(), text: input.text }));
    } catch (error) { return err(error instanceof NoteWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'reply to the note', message: message(error) })); }
  });
  /** A holder dismisses an open note, or one they included; its `note.dismiss` row is written first, and its writer gets
   * a notice. */
  const dismiss = server.implement(dismissWorkspaceNoteContract).handler(async ({ input, errors }) => {
    try {
      const { handle, identity, authority, note: before } = await locatedNote(input.workspaceId, input.noteId);
      await holding(handle, 'dismiss');
      const decision = { noteId: input.noteId, by: viewer.principalId, holders: handle.holders };
      if (includedByOther(before, decision)) throw new Error('Another holder included that note in their message');
      if (before.state !== 'open' && before.state !== 'included') throw new Error(`That note is no longer open: it was ${before.state}`);
      await audited('note.dismiss', handle, before, {});
      const note = await authority.workspaceNoteDismiss(identity, decision);
      if (note.author !== viewer.principalId) {
        await vault.leaveHandleNotices({
          to: [note.author], actor: viewer.principalId,
          notice: { kind: 'note.dismissed', workspace: { workspaceId: handle.workspaceId, name: await workspaceName(handle), projectId: handle.projectId }, excerpt: commentExcerpt(note.text, NOTE_EXCERPT) },
        });
      }
      return ok(note);
    } catch (error) { return err(error instanceof NoteWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'dismiss the note', message: message(error) })); }
  });
  /** A holder includes a note in their next message, or keeps their edit of one: the answer names its writer as the
   * message's line does. */
  const include = server.implement(includeWorkspaceNoteContract).handler(async ({ input, errors }) => {
    try {
      const { handle, identity, authority } = await located(input.workspaceId);
      await holding(handle, 'include');
      const note = await authority.workspaceNoteInclude(identity, { noteId: input.noteId, by: viewer.principalId, holders: handle.holders, include: true, ...input.text === undefined ? {} : { text: input.text } });
      const writer = (await vault.teamPeople()).find((person) => person.principalId === note.author);
      return ok({ note, writer: writer?.displayName ?? writer?.email ?? note.author });
    } catch (error) { return err(error instanceof NoteWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'include the note', message: message(error) })); }
  });
  /** The holder who included a note takes it back, holding the handle or not. */
  const takeBack = server.implement(takeBackWorkspaceNoteContract).handler(async ({ input, errors }) => {
    try {
      const { identity, authority } = await located(input.workspaceId);
      return ok(await authority.workspaceNoteInclude(identity, { noteId: input.noteId, by: viewer.principalId, holders: [], include: false }));
    } catch (error) { return err(error instanceof NoteWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'take the note back', message: message(error) })); }
  });

  return { list, add, edit, delete: remove, reply, dismiss, include, takeBack };
}
