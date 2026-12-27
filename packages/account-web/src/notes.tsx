// Workspace notes (TEAMS-DESIGN §6): a note is a comment by someone who does not hold the handle. Everyone in the
// project sees every note and its thread. The current turn's notes (the comment window's) sit in a strip above the
// composer, collapsed by default ("3 notes · Jules, Ada"); expanded, each is a card with its quote, its thread and a
// reply box, and the actions the viewer may take: a holder includes it in their message (a chip they edit, chat/
// staging.tsx), dismisses or deletes it; its writer edits or deletes it while it is open; a Lead deletes anyone's.
// Someone who does not hold a held workspace gets the note bar in place of the composer, and "+ Note" where a holder
// sees "Comment" (comments/CommentLayer.tsx); older turns' notes stay in the margin (comments/CommentMargin.tsx). The
// notes are read when the workspace opens, after each change, and whenever the workspace's `notes` live notice comes.
import { Badge, Button, useShape } from '@gitspace/ui';
import { WORKSPACE_NOTE_MAX, type WorkspaceNote } from '@gitspace/protocol/rpc-contract';
import { workspaceLiveKey } from '@gitspace/protocol/live-notice';
import { ChevronDown, ChevronUp, StickerSquare } from '@untitledui/icons';
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { inCommentWindow } from './comments/CommentLayer.js';
import { useHandle, useHandleHolders, useViewerProjectRole } from './handle.js';
import { AskHandleDialog, listed } from './handle-requests.js';
import { useLiveChanges } from './live-notices.js';
import { NOTE_BOX, NoteCard } from './note-card.js';
import { WorkspaceNotes, type IncludedNoteDraft, type WorkspaceNotesValue } from './notes-context.js';
import { rpcClient } from './rpc-client.js';
import { useStackToast } from './sidebar/stack-toast.js';
import { useWritten } from './written-words.js';

/** Where this browser keeps, per workspace, when the viewer last opened the notes strip: newer notes and replies by
 * others are new to them. */
const SEEN_KEY = 'gitspace.notes.seen:';
/** How long the viewer's edit of an included note waits after their last keystroke before the workspace keeps it. */
const EDIT_SAVE_MS = 500;

type Answer<T> = { status: 'ok'; value: T } | { status: 'error'; error: Error };
async function settled<T>(answer: Promise<Answer<T>>): Promise<T> {
  const result = await answer;
  if (result.status === 'error') throw result.error;
  return result.value;
}

/** The open workspace's notes, read from the workspace and acting as the viewer. `windowStart`: the turn its comment
 * window starts at (the snapshot's `gitspace.comments`), which decides the current notes. */
export function LiveNotesProvider({ projectId, workspaceId, archived, windowStart, children }: { projectId: string; workspaceId: string; archived: boolean; windowStart: string | null; children: ReactNode }) {
  const handle = useHandle();
  const holders = useHandleHolders(workspaceId);
  const role = useViewerProjectRole(projectId);
  const live = useLiveChanges(workspaceLiveKey(workspaceId, 'notes', projectId));
  const toast = useStackToast();
  const [notes, setNotes] = useState<readonly WorkspaceNote[]>([]);
  const [revision, setRevision] = useState(0);
  // The writers' names include answered, and the viewer's edits of the notes they included that the workspace has not
  // answered yet; a saved edit comes back as the note's `includedText`.
  const [writers, setWriters] = useState<ReadonlyMap<string, string>>(new Map());
  const [texts, setTexts] = useState<ReadonlyMap<string, string>>(new Map());
  const saving = useRef(new Map<string, number>());
  useEffect(() => {
    let current = true;
    rpcClient.workspace.notes.list({ workspaceId }).then((answer) => { if (current && answer.status === 'ok') setNotes(answer.value.notes); }, () => undefined);
    return () => { current = false; };
  }, [workspaceId, live, revision]);
  const changed = useCallback(async <T,>(answer: Promise<Answer<T>>): Promise<T> => {
    const value = await settled(answer);
    setRevision((count) => count + 1);
    return value;
  }, []);
  // The viewer's edit of an included note is kept in the workspace, as staged comments are, so it survives reloads; each
  // waits `EDIT_SAVE_MS` after the last keystroke, and a send or leaving the workspace saves the ones still waiting.
  const save = useCallback(async (noteId: string, text: string): Promise<void> => {
    saving.current.delete(noteId);
    const { note } = await settled(rpcClient.workspace.notes.include({ workspaceId, noteId, text }));
    setNotes((current) => current.map((each) => each.noteId === noteId ? note : each));
    setTexts((current) => { if (current.get(noteId) !== text) return current; const next = new Map(current); next.delete(noteId); return next; });
  }, [workspaceId]);
  const latest = useRef(texts);
  latest.current = texts;
  const flushEdits = useCallback(async (): Promise<void> => {
    const waiting = [...saving.current];
    await Promise.all(waiting.flatMap(([noteId, timer]) => {
      window.clearTimeout(timer);
      const text = latest.current.get(noteId);
      return text === undefined ? [] : [save(noteId, text)];
    }));
  }, [save]);
  useEffect(() => () => { flushEdits().catch((failure: unknown) => toast.refused(failure, 'Keep your edit of the note')); }, [flushEdits, toast]);
  const me = handle?.principalId ?? null;
  const value = useMemo((): WorkspaceNotesValue | null => {
    if (!handle || me === null) return null;
    const holding = holders.includes(me);
    const included = notes.flatMap((note): IncludedNoteDraft[] => note.state === 'included' && note.decidedBy === me
      ? [{ note, writer: writers.get(note.noteId) ?? handle.nameOf(note.author), text: texts.get(note.noteId) ?? note.includedText ?? note.text }] : []);
    return {
      notes, me, holders, holding, archived,
      writing: !archived && !holding && holders.length > 0,
      posting: role?.allowed.has('chatter.post') ?? true,
      lead: role?.allowed.has('notes.delete') ?? false,
      nameOf: handle.nameOf,
      myName: handle.viewerName,
      current: (note) => note.turn === null || inCommentWindow(note.turn.turnId, windowStart),
      included,
      add: async (text, anchor) => { await changed(rpcClient.workspace.notes.add({ workspaceId, text, ...(anchor ? { anchor } : {}) })); },
      edit: async (noteId, text) => { await changed(rpcClient.workspace.notes.edit({ workspaceId, noteId, text })); },
      remove: async (noteId) => { await changed(rpcClient.workspace.notes.delete({ workspaceId, noteId })); },
      reply: async (noteId, text) => { await changed(rpcClient.workspace.notes.reply({ workspaceId, noteId, text })); },
      dismiss: async (noteId) => { await changed(rpcClient.workspace.notes.dismiss({ workspaceId, noteId })); },
      include: async (noteId) => {
        const { note, writer } = await changed(rpcClient.workspace.notes.include({ workspaceId, noteId }));
        setWriters((current) => new Map(current).set(note.noteId, writer));
        setNotes((current) => current.map((each) => each.noteId === note.noteId ? note : each));
      },
      takeBack: async (noteId) => {
        window.clearTimeout(saving.current.get(noteId));
        saving.current.delete(noteId);
        const note = await changed(rpcClient.workspace.notes.takeBack({ workspaceId, noteId }));
        setTexts((current) => { const next = new Map(current); next.delete(noteId); return next; });
        setNotes((current) => current.map((each) => each.noteId === note.noteId ? note : each));
      },
      setIncludedText: (noteId, text) => {
        setTexts((current) => new Map(current).set(noteId, text));
        latest.current = new Map(latest.current).set(noteId, text);
        window.clearTimeout(saving.current.get(noteId));
        saving.current.set(noteId, window.setTimeout(() => { save(noteId, text).catch((failure: unknown) => toast.refused(failure, 'Keep your edit of the note')); }, EDIT_SAVE_MS));
      },
      flushEdits,
    };
  }, [handle, me, holders, notes, archived, role, writers, texts, windowStart, workspaceId, changed, save, flushEdits, toast]);
  return <WorkspaceNotes.Provider value={value}>{children}</WorkspaceNotes.Provider>;
}

/** When this browser last saw the workspace's notes (epoch ms), 0 when never or unreadable. */
function seenAt(workspaceId: string): number {
  try { return Number(window.localStorage.getItem(`${SEEN_KEY}${workspaceId}`)) || 0; } catch { return 0; }
}

/** The current turn's notes above the composer or the note bar, collapsed by default: how many and whose, marked while a
 * note or reply by someone else came since the viewer last opened it. Expanded, their cards. Nothing without notes. */
export function NotesStrip({ workspaceId }: { workspaceId: string }) {
  const notes = useContext(WorkspaceNotes);
  const shape = useShape();
  const [expanded, setExpanded] = useState(false);
  const [seen, setSeen] = useState(() => seenAt(workspaceId));
  const current = useMemo(() => notes?.notes.filter((note) => notes.current(note)) ?? [], [notes]);
  // The newest note and the newest reply by someone else.
  const newest = useMemo(() => {
    let note = 0, reply = 0;
    for (const each of current) {
      if (each.author !== notes?.me) note = Math.max(note, Date.parse(each.createdAt));
      for (const answer of each.replies) if (answer.author !== notes?.me) reply = Math.max(reply, Date.parse(answer.createdAt));
    }
    return { note, reply };
  }, [current, notes?.me]);
  useEffect(() => {
    if (!expanded) return;
    const at = Math.max(newest.note, newest.reply, seen);
    if (at === seen) return;
    setSeen(at);
    try { window.localStorage.setItem(`${SEEN_KEY}${workspaceId}`, String(at)); } catch { /* A browser without storage marks nothing seen. */ }
  }, [expanded, newest, seen, workspaceId]);
  if (!notes || !current.length) return null;
  const writers = [...new Set(current.map((note) => note.author === notes.me ? 'You' : (notes.nameOf(note.author).split(/\s+/u)[0] ?? '')))];
  const mine = current.filter((note) => note.author === notes.me).length;
  const includers = [...new Set(current.flatMap((note) => note.state === 'included' && note.decidedBy !== null ? [note.decidedBy === notes.me ? 'you' : notes.nameOf(note.decidedBy)] : []))];
  const includedCount = current.filter((note) => note.state === 'included').length;
  const fresh = newest.reply > seen ? 'New reply' : newest.note > seen ? 'New note' : null;
  const summary = notes.holding
    ? `${current.length} ${current.length === 1 ? 'note' : 'notes'} · ${listed(writers)}`
    : [`Notes · ${current.length}`, ...mine ? [`${mine} yours`] : [], ...includedCount ? [`${includedCount} included by ${listed(includers)}`] : []].join(' · ');
  return <section data-notes-strip="" aria-label="Notes on this turn" className={`${shape.container} pointer-events-auto mb-2 flex min-w-0 flex-col gap-1.5 border border-border bg-background/95 p-1.5 shadow-surface-2 backdrop-blur`}>
    <button type="button" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)} className="flex min-w-0 items-center gap-1.5 rounded-md px-1 py-0.5 text-left text-[12px] text-foreground hover:bg-hover">
      <StickerSquare width={13} height={13} strokeWidth={1.75} className="shrink-0" />
      <span data-notes-summary="" className="min-w-0 flex-1 truncate">{summary}</span>
      {fresh && !expanded ? <Badge size="compact" variant="dot" color="blue">{fresh}</Badge> : null}
      {expanded ? <ChevronDown width={14} height={14} /> : <ChevronUp width={14} height={14} />}
    </button>
    {expanded ? <div data-notes-cards="" className="flex max-h-[50dvh] flex-col gap-1.5 overflow-y-auto">
      {current.map((note) => <NoteCard key={note.noteId} note={note} />)}
    </div> : null}
  </section>;
}

/** Who holds the workspace, with Ask for handle. */
export function HeldBy({ workspaceId, workspaceName }: { workspaceId: string; workspaceName: string }) {
  const notes = useContext(WorkspaceNotes);
  const [asking, setAsking] = useState(false);
  if (!notes) return null;
  return <>
    <p data-held-by="" className="pointer-events-auto flex flex-wrap items-center gap-x-1.5 px-0.5 text-caption text-muted-foreground">
      <span><span className="font-medium text-foreground">{listed(notes.holders.map((principalId) => notes.nameOf(principalId)))}</span> {notes.holders.length > 1 ? 'hold' : 'holds'} this workspace</span>
      <span aria-hidden>·</span>
      <button type="button" onClick={() => setAsking(true)} className="font-medium text-foreground underline-offset-2 hover:underline">Ask for handle</button>
    </p>
    <AskHandleDialog open={asking} onClose={() => setAsking(false)} workspaceId={workspaceId} workspaceName={workspaceName} />
  </>;
}

/** In place of the composer for someone who does not hold a held workspace: who holds it, and a box for a note to
 * them. */
export function NoteBar({ workspaceId, workspaceName }: { workspaceId: string; workspaceName: string }) {
  const notes = useContext(WorkspaceNotes);
  const toast = useStackToast();
  const shape = useShape();
  const [written, setDraft] = useWritten('note');
  const draft = written ?? '';
  const [pending, setPending] = useState(false);
  if (!notes) return null;
  const first = listed(notes.holders.map((principalId) => notes.nameOf(principalId).split(/\s+/u)[0] ?? ''));
  const add = (): void => {
    if (!draft.trim() || pending) return;
    setPending(true);
    void notes.add(draft).then(() => setDraft(null), (failure: unknown) => toast.refused(failure, 'Leave a note')).finally(() => setPending(false));
  };
  return <div data-note-bar="" className={`${shape.container} pointer-events-auto flex flex-col gap-2 bg-surface-3 p-2.5 shadow-surface-3`}>
    <HeldBy workspaceId={workspaceId} workspaceName={workspaceName} />
    <form className="flex items-end gap-2" onSubmit={(event) => { event.preventDefault(); add(); }}>
      <textarea aria-label="New note" value={draft} rows={2} maxLength={WORKSPACE_NOTE_MAX} placeholder={`Leave a note for ${first}…`} disabled={!notes.posting}
        onChange={(event) => setDraft(event.currentTarget.value || null)} onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); add(); } }}
        className={`${NOTE_BOX} min-h-12 bg-background text-body`} />
      <Button variant="primary" size="compact" type="submit" className="shrink-0" disabled={pending || !draft.trim() || !notes.posting}>Add note</Button>
    </form>
  </div>;
}
