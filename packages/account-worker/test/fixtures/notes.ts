import { env, runInDurableObject } from 'cloudflare:test';
import type { WorkspaceNote } from '@gitspace/protocol/rpc-contract';

/** A workspace of the account, as a workspace object names it. */
interface Workspace { readonly projectId: string; readonly workspaceId: string }

const placement = (workspaceId: string) => env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`);

/** Gives `workspaceId`'s object a runtime whose comment window is one turn, standing in for the agent. */
export async function commentWindow(workspaceId: string): Promise<void> {
  await runInDurableObject(placement(workspaceId), (instance) => {
    Object.defineProperty(instance, 'getRuntime', { configurable: true, value: async () => ({ turn: async () => null, commentTurns: async () => ({ conversationId: 'c-main', turns: ['pi:c-main:turn:1024'] }) }) });
  });
}

/** A note `author` leaves in `workspace`, written straight into its object. */
export async function storedNote(workspace: Workspace, author: string, text: string): Promise<WorkspaceNote> {
  return await placement(workspace.workspaceId).workspaceNoteAdd(workspace, { author, via: null, text, anchor: null });
}

/** `workspace`'s notes as its object holds them, read past the RPC. */
export async function storedNotes(workspace: Workspace): Promise<WorkspaceNote[]> {
  return await placement(workspace.workspaceId).workspaceNotes(workspace);
}
