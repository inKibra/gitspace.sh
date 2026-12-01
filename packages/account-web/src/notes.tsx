// Notes beside the composer (TEAMS-DESIGN §6, Teams step 5 H6; mock `teams-mock/workspace.tsx` `NotesPanel`): anyone in
// the project who may post leaves one for whoever holds the handle. The writer edits or deletes their own while it is
// open (deleting leaves no trace); a holder sends it to the agent as their prompt or dismisses it (the writer is told);
// a Lead deletes anyone's, which the audit log records. Past notes lists the sent and dismissed ones, and the ones the
// workspace's archive closed. The list is read when the panel opens, after each change, and every 15 seconds.
import { Button, Tooltip, badgeColors } from '@gitspace/ui';
import { Pencil01, Send01, StickerSquare, Trash01, XClose } from '@untitledui/icons';
import { WORKSPACE_NOTE_MAX, type WorkspaceNote } from '@gitspace/protocol/rpc-contract';
import { useEffect, useState, type ReactNode } from 'react';
import { useHandle, useHandleHolders, useViewerProjectRole } from './handle.js';
import { rpcClient } from './rpc-client.js';
import { useStackToast } from './sidebar/stack-toast.js';

const REREAD_MS = 15_000;

/** What the panel does to notes; each resolves once the change is made, or rejects saying why not. */
export interface NoteActions {
  add(text: string): Promise<void>;
  edit(note: WorkspaceNote, text: string): Promise<void>;
  remove(note: WorkspaceNote): Promise<void>;
  send(note: WorkspaceNote): Promise<void>;
  dismiss(note: WorkspaceNote): Promise<void>;
}

function IconAct({ label, tip, onClick, children }: { label: string; tip: string; onClick(): void; children: ReactNode }) {
  return <Tooltip content={tip} side="top"><Button variant="ghost" size="icon-compact" aria-label={label} onClick={onClick}>{children}</Button></Tooltip>;
}

/**
 * The notes panel. `me`: the viewer's principal; `holders`: who holds the handle; `lead`: the viewer may delete
 * others' notes (`notes.delete`); `archived`: the workspace is archived, so its notes are closed and take no changes.
 */
export function NotesPanel({ notes, me, holders, lead, archived, nameOf, actions }: {
  notes: readonly WorkspaceNote[]; me: string; holders: readonly string[]; lead: boolean; archived: boolean; nameOf(principalId: string): string; actions: NoteActions;
}) {
  const toast = useStackToast();
  const [past, setPast] = useState(false);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState(false);
  const holding = holders.includes(me);
  const open = notes.filter((note) => note.state === 'open');
  const done = notes.filter((note) => note.state !== 'open');
  const others = holders.filter((principalId) => principalId !== me).map(nameOf);
  const holderNames = others.length > 1 ? `${others.slice(0, -1).join(', ')} and ${others.at(-1)}` : others.join('');
  /** Runs one change; a refusal says why. */
  const run = (change: Promise<void>, operation: string, after?: () => void): void => {
    setPending(true);
    void change.then(() => after?.(), (failure: unknown) => toast.refused(failure, operation)).finally(() => setPending(false));
  };
  const first = (principalId: string): string => nameOf(principalId).split(/\s+/u)[0] ?? '';
  return <aside data-notes="" aria-label="Notes" className="pointer-events-auto flex max-h-[60vh] w-full max-w-xl shrink-0 flex-col gap-1.5 overflow-y-auto rounded-2xl border border-border bg-background/95 p-2.5 shadow-[0_8px_24px_-12px_rgba(0,0,0,0.3)] backdrop-blur md:w-72">
    <span className="flex flex-wrap items-center gap-x-1.5 px-0.5 text-[11.5px] font-medium text-foreground">
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap"><StickerSquare width={13} height={13} strokeWidth={1.75} />Notes · {open.length}</span>
      <span className="font-normal text-muted-foreground">{archived ? 'closed with the workspace' : holding ? 'send or dismiss' : holders.length ? 'a holder sends or dismisses them' : 'whoever claims it sends or dismisses them'}</span>
      <button type="button" data-past-toggle="" aria-pressed={past} onClick={() => setPast((value) => !value)} className={`ml-auto rounded-md px-1.5 text-[11px] font-medium ${past ? 'bg-active text-foreground' : 'text-muted-foreground hover:bg-hover'}`}>Past · {done.length}</button>
    </span>
    {open.length ? open.map((note) => {
      const writer = note.author === me;
      return <div key={note.noteId} data-note={note.noteId} className="flex min-w-0 items-start gap-2 rounded-xl bg-surface-2 px-2 py-1.5">
        {editing?.id === note.noteId ? <span className="flex min-w-0 flex-1 flex-col gap-1">
          <textarea aria-label="Edit note" value={editing.text} maxLength={WORKSPACE_NOTE_MAX} onChange={(event) => setEditing({ id: note.noteId, text: event.currentTarget.value })} className="min-h-14 w-full resize-none rounded-lg bg-background px-2 py-1 text-[12px] text-foreground shadow-[inset_0_0_0_1px_var(--border)] outline-none" />
          <span className="flex justify-end gap-1">
            <Button variant="ghost" size="compact" onClick={() => setEditing(null)}>Cancel</Button>
            <Button variant="primary" size="compact" disabled={pending || !editing.text.trim()} onClick={() => run(actions.edit(note, editing.text), 'Edit the note', () => setEditing(null))}>Save</Button>
          </span>
        </span> : <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[12px] leading-snug text-foreground/90"><span className="font-medium">{writer ? 'You' : nameOf(note.author)}</span> · {note.text}{note.editedAt ? <span className="text-muted-foreground"> (edited)</span> : null}</span>}
        {archived || editing?.id === note.noteId ? null : <span className="flex shrink-0 items-center">
          {writer ? <IconAct label="Edit your note" tip="Edit · until a holder sends it" onClick={() => setEditing({ id: note.noteId, text: note.text })}><Pencil01 width={13} height={13} strokeWidth={1.75} /></IconAct> : null}
          {writer ? <IconAct label="Delete your note" tip="Delete · leaves no trace" onClick={() => run(actions.remove(note), 'Delete the note')}><Trash01 width={13} height={13} strokeWidth={1.75} /></IconAct> : null}
          {holding && !writer ? <IconAct label={`Send ${first(note.author)}’s note to the agent`} tip="Send to the agent as your prompt, marked as their note" onClick={() => run(actions.send(note), 'Send the note')}><Send01 width={13} height={13} strokeWidth={1.75} /></IconAct> : null}
          {holding && !writer ? <IconAct label={`Dismiss ${first(note.author)}’s note`} tip={`Dismiss · ${first(note.author)} sees “Dismissed by ${first(me)}”`} onClick={() => run(actions.dismiss(note), 'Dismiss the note')}><XClose width={13} height={13} strokeWidth={1.75} /></IconAct> : null}
          {lead && !writer ? <IconAct label={`Delete ${first(note.author)}’s note`} tip="Delete as Lead · recorded in the audit log" onClick={() => run(actions.remove(note), 'Delete the note')}><Trash01 width={13} height={13} strokeWidth={1.75} /></IconAct> : null}
        </span>}
      </div>;
    }) : <p className="px-0.5 text-[11.5px] text-muted-foreground">No open notes</p>}
    {past ? <div data-past-notes="" className="flex flex-col gap-1 border-t border-border pt-1.5">
      {done.length ? done.map((note) => <div key={note.noteId} data-past-note={note.noteId} className="flex min-w-0 items-start gap-2 px-1 py-0.5 text-[11.5px] text-muted-foreground">
        <span className="min-w-0 flex-1 whitespace-pre-wrap break-words"><span className="text-foreground/80">{note.author === me ? 'You' : nameOf(note.author)}</span> · {note.text}
          <span className="block font-medium" style={{ color: note.state === 'sent' ? badgeColors.green : badgeColors.gray }}>
            {note.state === 'closed' ? 'Closed by the archive' : `${note.state === 'sent' ? 'Sent' : 'Dismissed'} by ${note.decidedBy === null ? 'someone' : note.decidedBy === me ? 'you' : first(note.decidedBy)}`}
          </span>
        </span>
        {lead && note.author !== me ? <IconAct label={`Delete ${first(note.author)}’s note`} tip="Delete as Lead · recorded in the audit log" onClick={() => run(actions.remove(note), 'Delete the note')}><Trash01 width={13} height={13} strokeWidth={1.75} /></IconAct> : null}
      </div>) : <p className="px-0.5 text-[11.5px] text-muted-foreground">Nothing sent or dismissed yet</p>}
    </div> : null}
    {archived || holding ? null : <form className="flex flex-col gap-1" onSubmit={(event) => { event.preventDefault(); if (draft.trim()) run(actions.add(draft), 'Leave a note', () => setDraft('')); }}>
      <textarea aria-label="New note" value={draft} maxLength={WORKSPACE_NOTE_MAX} rows={2} placeholder={`Leave a note for ${holderNames || 'whoever claims it'}…`} onChange={(event) => setDraft(event.currentTarget.value)}
        className="w-full resize-none rounded-lg bg-surface-2 px-2 py-1 text-[12px] text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]" />
      <span className="flex justify-end"><Button variant="secondary" size="compact" type="submit" disabled={pending || !draft.trim()}>Leave note</Button></span>
    </form>}
    <p className="px-0.5 text-[10.5px] text-muted-foreground">{archived ? 'Archiving closed these notes.' : 'Notes don’t expire: they stay through phase moves and handle changes, and a new holder inherits them.'}</p>
  </aside>;
}

/** The workspace's notes panel, read from the workspace and acting as the viewer. Shown while there are notes, or to
 * someone who does not hold the handle so they can leave one; an archived workspace without notes shows none. */
export function LiveNotes({ projectId, workspaceId, archived }: { projectId: string; workspaceId: string; archived: boolean }) {
  const handle = useHandle();
  const holders = useHandleHolders(workspaceId);
  const role = useViewerProjectRole(projectId);
  const [notes, setNotes] = useState<readonly WorkspaceNote[]>([]);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    const read = (): void => { void rpcClient.workspace.notes.list({ workspaceId }).then((answer) => { if (current && answer.status === 'ok') setNotes(answer.value.notes); }, () => undefined); };
    read();
    const timer = setInterval(read, REREAD_MS);
    return () => { current = false; clearInterval(timer); };
  }, [workspaceId, revision]);
  if (!handle) return null;
  const holding = holders.includes(handle.principalId);
  if (!notes.length && (holding || archived)) return null;
  const changed = async (answer: Promise<{ status: 'ok' } | { status: 'error'; error: Error }>): Promise<void> => {
    const result = await answer;
    if (result.status === 'error') throw result.error;
    setRevision((value) => value + 1);
  };
  const actions: NoteActions = {
    add: (text) => changed(rpcClient.workspace.notes.add({ workspaceId, text })),
    edit: (note, text) => changed(rpcClient.workspace.notes.edit({ workspaceId, noteId: note.noteId, text })),
    remove: (note) => changed(rpcClient.workspace.notes.delete({ workspaceId, noteId: note.noteId })),
    send: (note) => changed(rpcClient.workspace.notes.send({ workspaceId, noteId: note.noteId, requestId: crypto.randomUUID() })),
    dismiss: (note) => changed(rpcClient.workspace.notes.dismiss({ workspaceId, noteId: note.noteId })),
  };
  return <NotesPanel notes={notes} me={handle.principalId} holders={holders} lead={role?.allowed.has('notes.delete') ?? false} archived={archived} nameOf={handle.nameOf} actions={actions} />;
}
