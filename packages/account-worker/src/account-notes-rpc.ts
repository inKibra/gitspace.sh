// Notes on a workspace (TEAMS-DESIGN §6, Teams step 5 H6), stored in its object (workspace-notes.ts). The procedure
// policy has checked membership, and `chatter.post` for writing one; the handlers apply the rules that depend on the
// note and the holders: its writer edits and deletes their own open note (no trace), a holder sends or dismisses one,
// and deleting anyone else's, or a note no longer open, needs `notes.delete` and writes a `note.delete` audit row first.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { commentExcerpt } from '@gitspace/protocol-runtime/comments';
import {
  addWorkspaceNoteContract, deleteWorkspaceNoteContract, dismissWorkspaceNoteContract, editWorkspaceNoteContract, listWorkspaceNotesContract,
  sendWorkspaceNoteContract, type WorkspaceHandle,
} from '@gitspace/protocol/rpc-contract';
import { accountObject } from './account-objects.js';
import { DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE, deviceAuthority } from './device-authority.js';
import type { ProjectViewer } from './project-authority.js';
import { projectRefusal } from './runtime-access.js';
import type { TurnActor } from './turn-starters.js';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
/** Characters of a note a Lead's deletion row and a dismissal notice keep. */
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
  /** The caller as a prompt names them: an MCP client by its device label (Q-A8). */
  const actor = async (): Promise<TurnActor> => {
    const view = await deviceAuthority(env).current();
    if (!view) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
    const device = view.device(deviceId, Date.now());
    return { principalId: viewer.principalId, via: device?.kind === 'client' ? device.label : null, deviceId };
  };
  const nameOf = async (principalIds: readonly string[]): Promise<string[]> => {
    const people = new Map((await vault.teamPeople()).map((person) => [person.principalId, person.displayName ?? person.email ?? person.principalId]));
    return principalIds.map((principalId) => people.get(principalId) ?? principalId);
  };
  const workspaceName = async (handle: WorkspaceHandle): Promise<string> =>
    (await accountObject(env.PROJECT_AUTHORITY, `${userId}:${handle.projectId}`).getWorkspace(handle.workspaceId))?.name ?? handle.workspaceId;
  /** Refuses a caller who does not hold the workspace's handle. */
  const holding = async (handle: WorkspaceHandle, verb: string): Promise<void> => {
    if (handle.holders.some((holder) => holder.principalId === viewer.principalId)) return;
    throw new Error(`You don’t hold ${await workspaceName(handle)}: only its holders ${verb} notes`);
  };
  const list = server.implement(listWorkspaceNotesContract).handler(async ({ input, errors }) => {
    try {
      const { identity, authority } = await located(input.workspaceId);
      return ok({ notes: await authority.workspaceNotes(identity) });
    } catch (error) { return err(error instanceof NoteWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'read the notes', message: message(error) })); }
  });
  const add = server.implement(addWorkspaceNoteContract).handler(async ({ input, errors }) => {
    try {
      const { identity, authority } = await located(input.workspaceId);
      const { via } = await actor();
      return ok(await authority.workspaceNoteAdd(identity, { author: viewer.principalId, via, text: input.text, anchor: input.anchor ?? null }));
    } catch (error) { return err(error instanceof NoteWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'leave a note', message: message(error) })); }
  });
  const edit = server.implement(editWorkspaceNoteContract).handler(async ({ input, errors }) => {
    try {
      const { identity, authority } = await located(input.workspaceId);
      return ok(await authority.workspaceNoteEdit(identity, { noteId: input.noteId, by: viewer.principalId, text: input.text }));
    } catch (error) { return err(error instanceof NoteWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'edit the note', message: message(error) })); }
  });
  /** The writer's own open note goes without a trace. Anything else needs `notes.delete`, and its `note.delete` row is
   * written before the note goes: no row, no deletion. */
  const remove = server.implement(deleteWorkspaceNoteContract).handler(async ({ input, errors }) => {
    try {
      const { handle, identity, authority } = await located(input.workspaceId);
      const note = await authority.workspaceNote(identity, input.noteId);
      if (note === null) throw new Error('That note is gone: its writer or a Lead deleted it');
      if (note.author !== viewer.principalId || note.state !== 'open') {
        const refusal = projectRefusal(await index.projectAccess(viewer, handle.projectId), 'notes.delete');
        if (refusal !== null) throw new Error(note.author === viewer.principalId ? `${refusal}: your note is no longer open` : refusal);
        const { via } = await actor();
        await vault.appendAccountAudit({
          actor: viewer.principalId, action: 'note.delete', subject: note.author, via, viaDevice: deviceId, projectId: handle.projectId, workspaceId: input.workspaceId,
          detail: { workspace: await workspaceName(handle), excerpt: commentExcerpt(note.text, NOTE_EXCERPT), state: note.state },
        });
      }
      await authority.workspaceNoteDelete(identity, input.noteId);
      return ok({ noteId: input.noteId });
    } catch (error) { return err(error instanceof NoteWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'delete the note', message: message(error) })); }
  });
  /** A holder sends an open note to the agent as their prompt, labelled with its writer and them. */
  const send = server.implement(sendWorkspaceNoteContract).handler(async ({ input, errors }) => {
    try {
      const { handle, identity, authority } = await located(input.workspaceId);
      await holding(handle, 'send');
      const note = await authority.workspaceNote(identity, input.noteId);
      if (note === null) throw new Error('That note is gone: its writer or a Lead deleted it');
      const [writer = note.author, holder = viewer.principalId] = await nameOf([note.author, viewer.principalId]);
      return ok(await authority.workspaceNoteSend(identity, { noteId: input.noteId, requestId: input.requestId, holder: await actor(), names: { writer, holder } }));
    } catch (error) { return err(error instanceof NoteWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'send the note', message: message(error) })); }
  });
  /** A holder dismisses an open note; its writer gets a notice. */
  const dismiss = server.implement(dismissWorkspaceNoteContract).handler(async ({ input, errors }) => {
    try {
      const { handle, identity, authority } = await located(input.workspaceId);
      await holding(handle, 'dismiss');
      const note = await authority.workspaceNoteDismiss(identity, { noteId: input.noteId, by: viewer.principalId });
      if (note.author !== viewer.principalId) {
        await vault.leaveHandleNotices({
          to: [note.author], actor: viewer.principalId,
          notice: { kind: 'note.dismissed', workspace: { workspaceId: handle.workspaceId, name: await workspaceName(handle), projectId: handle.projectId }, excerpt: commentExcerpt(note.text, NOTE_EXCERPT) },
        });
      }
      return ok(note);
    } catch (error) { return err(error instanceof NoteWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'dismiss the note', message: message(error) })); }
  });

  return { list, add, edit, delete: remove, send, dismiss };
}
