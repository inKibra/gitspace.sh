// A workspace's review, under its header: whom its holder asks to look, what they said, and what changed since. A holder
// asks people by name; whoever sees the workspace says LGTM, or that it needs changes, without the handle. Nothing goes
// before a second click. It blocks nothing.
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, ThinkingIndicator } from '@gitspace/ui';
import type { RepositoryDiffView } from '@gitspace/protocol/inspector-contract';
import { workspaceLiveKey } from '@gitspace/protocol/live-notice';
import { REVIEW_NOTE_MAX, type ReviewDecision, type WorkspaceReview, type WorkspaceReviewOwners } from '@gitspace/protocol/rpc-contract';
import type { WorkspacePhase } from '@gitspace/protocol-workspace';
import { createContext, lazy, Suspense, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { TookMessageContext } from './board/waits-context.js';
import { useHandle, useHandleHolders, useViewerProjectRole } from './handle.js';
import { WorkspaceNotes } from './notes-context.js';
import { OldBase, useOldBase, useWhenBaseUpdated } from './OldBase.js';
import { filesOf, firstNames, needWords, reviewAsks, reviewStands } from './review-stands.js';
import { InboxSourcesContext } from './inbox/data.js';
import { liveState } from './live-notices.js';
import { rpcClient } from './rpc-client.js';
import { useStackToast } from './sidebar/stack-toast.js';
import { useSynchronizationOwner, useSynchronizedResource } from './SynchronizationProvider.js';

/** Opens what there is to look at: the Review Guide, or the changed files where there is none. */
export const ReviewNavigation = createContext<(() => void) | null>(null);

// Loaded when a diff is shown, as the Inspector's panes are: it brings the highlighter.
const PierreViewer = lazy(async () => ({ default: (await import('./inspector/FilesSurface.js')).PierreViewer }));
/** How many of what CODEOWNERS still wants, and of one's files, the strip names. */
const NEEDS_SHOWN = 3, FILES_NAMED = 3;

/** Shown in Review, wherever the viewer has a part in a review, and in Work to its holders, who ask from there. */
export function ReviewStrip({ projectId, workspaceId, phase }: { projectId: string; workspaceId: string; phase: WorkspacePhase | null }) {
  const sources = useContext(InboxSourcesContext), handle = useHandle(), holders = useHandleHolders(workspaceId), inWork = phase === 'code';
  const row = sources?.rows.find((status) => status.workspaceId === workspaceId);
  if (phase !== 'review' && !(inWork && handle && holders.includes(handle.principalId)) && (phase === 'ship' || !sources?.reviews.some((review) => review.workspaceId === workspaceId))) return null;
  return <LiveReview key={workspaceId} projectId={projectId} workspaceId={workspaceId} since={row?.since ?? null} inWork={inWork} />;
}

/** `since`: when the agent last began or ended a turn; what is committed may be another then. */
function LiveReview({ projectId, workspaceId, since, inWork }: { projectId: string; workspaceId: string; since: string | null; inWork: boolean }) {
  const resource = `review:${workspaceId}`, owner = useSynchronizationOwner();
  const source = useMemo(() => liveState(resource, [workspaceLiveKey(workspaceId, 'review', projectId)], (signal) => rpcClient.workspace.review.get({ workspaceId }, { signal })), [resource, workspaceId, projectId]);
  const review = useSynchronizedResource(resource, source).value;
  const read = useRef(since);
  useEffect(() => {
    if (read.current === since) return;
    read.current = since;
    void owner.channel(resource, source).refresh();
  }, [since, owner, resource, source]);
  useWhenBaseUpdated(projectId, () => void owner.channel(resource, source).refresh());
  return review ? <Strip projectId={projectId} review={review} inWork={inWork} onRead={() => owner.channel(resource, source).refresh()} /> : null;
}

function Strip({ projectId, review, inWork, onRead }: { projectId: string; review: WorkspaceReview; inWork: boolean; onRead(): Promise<void> }) {
  const { workspaceId, version, people, changed, you } = review;
  const handle = useHandle(), holders = useHandleHolders(workspaceId), role = useViewerProjectRole(projectId), notes = useContext(WorkspaceNotes), toast = useStackToast(), look = useContext(ReviewNavigation), tookMessage = useContext(TookMessageContext);
  const [panel, setPanel] = useState<ReviewDecision | null>(null), [note, setNote] = useState(''), [sending, setSending] = useState(false), [choosing, setChoosing] = useState(false), [comparing, setComparing] = useState(false), [taking, setTaking] = useState(false);
  if (!handle) return null;
  const holds = holders.includes(handle.principalId), me = people.find(({ principalId }) => principalId === handle.principalId);
  const others = people.filter((person) => person.principalId !== handle.principalId && person.here);
  const asked = people.filter((person) => person.principalId !== handle.principalId && concerned(person));
  const waitsForMe = version !== null && me?.asked === true && me.said === null;
  // Without a version there is nothing to say yet, and only a holder has something to do about it.
  if (version === null && (!holds || changed === 0)) return null;

  const run = async (call: Promise<{ status: 'ok' } | { status: 'error'; error: Error }>, operation: string, said: string): Promise<boolean> => {
    setSending(true);
    try {
      const answer = await call;
      if (answer.status === 'error') throw answer.error;
      toast.applied(said, null);
      await onRead();
      return true;
    } catch (failure) { toast.refused(failure, operation); return false; }
    finally { setSending(false); }
  };
  const ask = (chosen: readonly { principalId: string; name: string }[]): Promise<boolean> => run(rpcClient.workspace.review.ask({ workspaceId, people: chosen.map(({ principalId }) => principalId) }), 'Ask for a review',
    chosen.length ? `Asked ${firstNames(chosen)}` : 'Nobody is asked any more');
  const send = async (decision: ReviewDecision): Promise<void> => {
    if (!version || !await run(rpcClient.workspace.review.mark({ workspaceId, version: version.n, decision, note: note.trim() || null }), 'Say what you think', decision === 'lgtm' ? 'Said: LGTM' : 'Said: needs changes')) return;
    setPanel(null);
    setNote('');
    tookMessage(workspaceId);
  };
  /** The viewer holds the workspace from then on, with what they wanted changed in their own message, unsent. */
  const takeOver = async (): Promise<void> => {
    if (!await run(rpcClient.workspace.handle.takeOver({ workspaceId }), 'Take over', 'You took over')) return;
    setTaking(false);
    const noteId = me?.said?.noteId;
    if (noteId) await notes?.include(noteId).catch((failure: unknown) => toast.refused(failure, 'Put your note into your message'));
  };
  const stands = version === null ? 'Nobody has looked at this yet' : waitsForMe ? reviewAsks(version.askedBy, { toLook: me.toLook, again: me.before !== null })
    : reviewStands(others.map(({ name, said }) => ({ name, said: said?.decision ?? null }))) ?? (me?.said ? null : 'Nobody is asked to look');
  const mine = me?.said ? `You said ${me.said.decision === 'lgtm' ? 'LGTM' : 'it needs changes'}` : null;
  // Somebody who drove part of it says something of the rest only.
  const mayMark = version !== null && you.ownFiles < version.fileCount, missing = review.needs.filter(({ state }) => state === 'waiting');
  return <section data-review-strip="" aria-label="Review" className="flex shrink-0 flex-col gap-2 border-b border-border bg-surface-2 px-4 py-2 text-[12.5px]">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <p className="min-w-0 flex-1 basis-60 text-foreground [overflow-wrap:anywhere]"><span className="font-medium">{[mine, stands].filter(Boolean).join('. ')}.</span>
        {version && changed ? <span className="text-muted-foreground"> {filesOf(changed)} changed since.</span> : null}
        {waitsForMe && review.uncommitted ? <span className="text-muted-foreground"> {filesOf(review.uncommitted)} {review.uncommitted === 1 ? 'isn’t' : 'aren’t'} committed, and no part of it.</span> : null}
        {(holds || waitsForMe) && review.problem ? <span className="text-muted-foreground"> {review.problem}{/[.!?]$/u.test(review.problem) ? '' : '.'}</span> : null}</p>
      <span className="flex shrink-0 flex-wrap items-center gap-1">
        {you.since !== null && you.toLook > 0 ? <Button variant="ghost" size="compact" onClick={() => setComparing(true)}>What changed</Button> : null}
        {look ? <Button variant="ghost" size="compact" onClick={look}>Look at it</Button> : null}
        {mayMark && !holds && me?.said?.decision !== 'changes' ? <Button variant="secondary" size="compact" active={panel === 'changes'} aria-pressed={panel === 'changes'} onClick={() => setPanel(panel === 'changes' ? null : 'changes')}>Needs changes…</Button> : null}
        {mayMark && me?.said?.decision !== 'lgtm' ? <Button variant={waitsForMe ? 'primary' : 'secondary'} size="compact" active={panel === 'lgtm'} aria-pressed={panel === 'lgtm'} onClick={() => { setTaking(false); setPanel(panel === 'lgtm' ? null : 'lgtm'); }}>LGTM…</Button> : null}
        {me?.said?.decision === 'changes' && !holds && holders.length && role?.allowed.has('workspace.takeover') ? <Button variant="secondary" size="compact" active={taking} aria-pressed={taking} onClick={() => { setPanel(null); setTaking(!taking); }}>Take over and make these changes…</Button> : null}
        {holds && version && asked.length ? <Button variant="ghost" size="compact" onClick={() => setChoosing(true)}>Change who…</Button> : null}
        {holds && version && asked.length && changed ? <Button variant="primary" size="compact" loading={sending} disabled={sending} onClick={() => void ask(asked)}>Ask {firstNames(asked)} again ({filesOf(changed)})</Button> : null}
        {holds && (version ? !asked.length : changed) ? <Button variant={changed ? 'primary' : 'secondary'} size="compact" onClick={() => setChoosing(true)}>Ask for review…</Button> : null}
      </span>
    </div>
    {version && missing.length ? <p data-review-needs="" className="text-muted-foreground [overflow-wrap:anywhere]">CODEOWNERS still wants {missing.slice(0, NEEDS_SHOWN).map((need) => needWords(need, handle.principalId)).join('; ')}{missing.length > NEEDS_SHOWN ? `; and ${missing.length - NEEDS_SHOWN} more` : ''}.</p> : null}
    {version && waitsForMe && you.files.length && you.toLook < version.fileCount ? <p data-review-files="" className="font-mono text-caption text-muted-foreground [overflow-wrap:anywhere]">{you.files.slice(0, FILES_NAMED).join(', ')}{you.toLook > FILES_NAMED ? ` and ${you.toLook - FILES_NAMED} more` : ''}</p> : null}
    {others.map(({ principalId, name, said }) => said?.note ? <p key={principalId} data-review-said="" className="line-clamp-3 text-muted-foreground [overflow-wrap:anywhere]">{firstNames([{ name }])}: “{said.note}”</p> : null)}
    {panel && version ? <form data-review-mark={panel} className="flex flex-col gap-2" onKeyDown={(event) => { if (event.key === 'Escape') setPanel(null); }} onSubmit={(event) => { event.preventDefault(); void send(panel); }}>
      <textarea autoFocus aria-label={panel === 'changes' ? 'What has to change' : 'Note'} rows={2} value={note} maxLength={REVIEW_NOTE_MAX} placeholder={panel === 'changes' ? 'What has to change?' : 'Add a note, if you like'}
        onChange={(event) => setNote(event.currentTarget.value)} onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); if (panel === 'lgtm' || note.trim()) void send(panel); } }}
        className="w-full resize-y rounded-md border border-border bg-background p-2 text-body text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]" />
      <span className="flex flex-wrap items-center justify-end gap-2">
        <span className="min-w-0 flex-1 basis-52 text-muted-foreground">{panel === 'changes' ? 'Goes to whoever holds it, as a note. No agent starts.' : you.ownFiles ? `Not for the ${filesOf(you.ownFiles)} you changed yourself.` : `For ${filesOf(version.fileCount)}, as they were when ${firstNames([version.askedBy])} asked.`}</span>
        <Button variant="ghost" size="compact" onClick={() => setPanel(null)}>Cancel</Button>
        <Button variant="primary" size="compact" type="submit" loading={sending} disabled={sending || panel === 'changes' && !note.trim()}>{panel === 'lgtm' ? 'Send LGTM' : 'Send'}</Button>
      </span>
    </form> : null}
    {taking && version ? <div data-review-take="" className="flex flex-wrap items-center justify-end gap-2" onKeyDown={(event) => { if (event.key === 'Escape') setTaking(false); }}>
      <span className="min-w-0 flex-1 basis-52 text-muted-foreground">You hold it then, not {firstNames(holders.map((holder) => ({ name: handle.nameOf(holder) })))}, who {holders.length === 1 ? 'is' : 'are'} told. Your note goes into your message. Nothing starts until you send it.</span>
      <Button variant="ghost" size="compact" onClick={() => setTaking(false)}>Cancel</Button>
      <Button autoFocus variant="primary" size="compact" loading={sending} disabled={sending} onClick={() => void takeOver()}>Take over</Button>
    </div> : null}
    {choosing ? <AskDialog projectId={projectId} review={review} me={handle.principalId} moves={inWork && role?.allowed.has('phase.review') === true} onClose={() => setChoosing(false)} onAsk={ask} /> : null}
    {comparing ? <SinceDialog workspaceId={workspaceId} onClose={() => setComparing(false)} /> : null}
  </section>;
}

/** Whom asking again asks: whoever is asked, and whoever wants changes without having been. */
function concerned({ asked, here, said }: WorkspaceReview['people'][number]): boolean {
  return here && (asked || said?.decision === 'changes');
}

/** What changed in the files the viewer has to look at again, since the version they last spoke of. */
function SinceDialog({ workspaceId, onClose }: { workspaceId: string; onClose(): void }) {
  const toast = useStackToast();
  const [diff, setDiff] = useState<RepositoryDiffView | null>(null);
  useEffect(() => {
    let current = true;
    void rpcClient.workspace.review.since({ workspaceId }).then((answer) => {
      if (!current) return;
      if (answer.status === 'error') throw answer.error;
      setDiff(answer.value);
    }).catch((failure: unknown) => { if (current) { toast.refused(failure, 'Read what changed'); onClose(); } });
    return () => { current = false; };
  }, [workspaceId]);
  const patches = diff?.patch.split(/^(?=diff --git )/mu).filter(Boolean) ?? [];
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}><DialogContent className="flex max-h-[85dvh] max-w-3xl flex-col">
    <DialogHeader>
      <DialogTitle>What changed</DialogTitle>
      <DialogDescription>{diff === null ? 'Since you last looked.' : diff.files.length ? `${filesOf(diff.files.length)}, since you last looked.` : 'Your files read the same as when you last looked.'}</DialogDescription>
    </DialogHeader>
    <div className="flex min-h-0 flex-col gap-4 overflow-y-auto">
      {diff === null ? <ThinkingIndicator aria-label="Loading what changed…" /> : diff.files.map(({ path, binary }, index) => <section key={path} aria-label={path} className="flex flex-col gap-1">
        <h3 className="font-mono text-caption text-foreground [overflow-wrap:anywhere]">{path}</h3>
        {binary || !patches[index]?.includes('\n@@ ') ? <p className="text-caption text-muted-foreground">No text to compare.</p> : <Suspense fallback={<ThinkingIndicator aria-label={`Loading ${path}…`} />}><PierreViewer path={path} patch={patches[index]} /></Suspense>}
      </section>)}
    </div>
  </DialogContent></Dialog>;
}

/** Whom to ask: the people of the project, those asked now already picked. `moves`: asking takes it out of Work. */
function AskDialog({ projectId, review, me, moves, onClose, onAsk }: { projectId: string; review: WorkspaceReview; me: string; moves: boolean; onClose(): void; onAsk(people: readonly { principalId: string; name: string }[]): Promise<boolean> }) {
  const handle = useHandle(), toast = useStackToast();
  const [people, setPeople] = useState<readonly { principalId: string; name: string }[] | null>(null), [owners, setOwners] = useState<WorkspaceReviewOwners | null>(null);
  // Somebody who took over to make the changes has nobody left to ask: whoever asked them can look at what they changed.
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => {
    const before = review.people.filter((person) => person.principalId !== me && concerned(person)).map(({ principalId }) => principalId);
    return new Set(before.length || !review.version || review.version.askedBy.principalId === me ? before : [review.version.askedBy.principalId]);
  });
  const [sending, setSending] = useState(false), asked = review.people.some((person) => person.asked);
  // With an old base CODEOWNERS would pick whoever owns what others changed: nobody is picked until it is updated.
  const oldBase = useOldBase(projectId) !== null;
  useEffect(() => {
    let current = true;
    void Promise.all([rpcClient.projects.members.list({ projectId }), oldBase ? { status: 'ok' as const, value: null } : rpcClient.workspace.review.owners({ workspaceId: review.workspaceId })]).then(([members, found]) => {
      if (!current) return;
      if (members.status === 'error') throw members.error;
      if (found.status === 'error') toast.refused(found.error, 'Read who owns the files');
      else {
        setOwners(found.value);
        // Later the holder has chosen, and the strip says what is still missing.
        if (found.value && review.version === null) setPicked(new Set(found.value.people.map(({ principalId }) => principalId)));
      }
      setPeople(members.value.filter(({ principalId }) => principalId !== me && !handle?.sponsors.has(principalId)).map(({ principalId, displayName }) => ({ principalId, name: displayName ?? handle?.nameOf(principalId) ?? principalId })));
    }).catch((failure: unknown) => { if (current) { toast.refused(failure, 'Read who is in the project'); onClose(); } });
    return () => { current = false; };
  }, [projectId, review.workspaceId, oldBase]);
  const chosen = (people ?? []).filter(({ principalId }) => picked.has(principalId)), owned = new Map(owners?.people.map(({ principalId, fileCount }) => [principalId, fileCount]));
  const files = review.changed || review.version?.fileCount || 0;
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}><DialogContent>
    <DialogHeader>
      <DialogTitle>Ask for a review</DialogTitle>
      <DialogDescription>{filesOf(files)} changed{review.version && review.changed ? ' since the last time' : ''}. You keep the handle{moves ? ', and the workspace moves into Review' : ''}.{review.uncommitted ? ` ${filesOf(review.uncommitted)} ${review.uncommitted === 1 ? 'isn’t' : 'aren’t'} committed and won’t be part of it.` : ''}</DialogDescription>
    </DialogHeader>
    <div className="mb-3 empty:hidden"><OldBase projectId={projectId} /></div>
    {people === null ? <p className="text-caption text-muted-foreground">Reading who is in the project…</p> : people.length === 0 ? <p className="text-caption text-muted-foreground">Nobody else is in this project.</p>
      : <div role="group" aria-label="People" className="flex flex-wrap gap-1.5">{people.map(({ principalId, name }) => <Button key={principalId} variant={picked.has(principalId) ? 'primary' : 'secondary'} size="compact" aria-pressed={picked.has(principalId)}
        onClick={() => setPicked((current) => { const next = new Set(current); if (!next.delete(principalId)) next.add(principalId); return next; })}>{name}{owned.has(principalId) ? <span className="opacity-70"> · {filesOf(owned.get(principalId)!)}</span> : null}</Button>)}</div>}
    {owners?.codeowners.length ? <ul data-review-owners="" className="mt-2 flex flex-col gap-1 text-caption text-muted-foreground [overflow-wrap:anywhere]">
      {owners.people.length ? <li>Picked by CODEOWNERS. One owner’s LGTM is enough for each file.</li> : null}
      {owners.outside.map(({ owner, fileCount }) => <li key={owner}>{owner} owns {filesOf(fileCount)} and is nobody here: pick somebody.</li>)}
      {owners.byLead ? <li>Whoever owns {filesOf(owners.byLead)} of these made the changes: a Lead has to look.</li> : null}
      {owners.you ? <li>Only you own {filesOf(owners.you)} of these: your own LGTM counts.</li> : null}
      {owners.codeowners.map(({ path, problem, skipped }) => problem ? <li key={path}>{path} wasn’t read. {problem}.</li>
        : skipped.length ? <li key={path}>{path} has mistakes, which GitHub skips too:{skipped.map(({ line, why }) => <span key={line} className="block">Line {line}: {why}.</span>)}</li> : null)}
    </ul> : null}
    <DialogFooter>
      <Button variant="ghost" onClick={onClose}>Cancel</Button>
      <Button variant="primary" loading={sending} disabled={sending || !chosen.length && !asked} onClick={() => { setSending(true); void onAsk(chosen).then((done) => { setSending(false); if (done) onClose(); }); }}>{chosen.length || !asked ? 'Ask' : 'Ask nobody'}</Button>
    </DialogFooter>
  </DialogContent></Dialog>;
}
