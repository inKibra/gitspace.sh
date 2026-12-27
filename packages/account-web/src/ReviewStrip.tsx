// A workspace's review, under its header: one line, while it waits for the viewer, somebody said something of it, or files
// changed since; what else there is to know opens under it. Whoever sees the workspace says LGTM, or that it needs
// changes, without the handle. Nothing goes before a second click. It blocks nothing. People are asked from the Handle
// menu and the Review Guide (`AskForReview.tsx`).
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, ThinkingIndicator } from '@gitspace/ui';
import type { RepositoryDiffView } from '@gitspace/protocol/inspector-contract';
import { REVIEW_NOTE_MAX, type ReviewDecision, type WorkspaceReview } from '@gitspace/protocol/rpc-contract';
import type { WorkspacePhase } from '@gitspace/protocol-workspace';
import { createContext, Fragment, lazy, Suspense, useContext, useEffect, useState, type ReactNode } from 'react';
import { AskForReview, concerned, KeepReview, useReview, useReviewCalls } from './AskForReview.js';
import { useHandle, useHandleHolders, useViewerProjectRole } from './handle.js';
import { WorkspaceNotes } from './notes-context.js';
import { filesOf, firstNames, needWords, reviewAsks, reviewStands } from './review-stands.js';
import { InboxSourcesContext } from './inbox/data.js';
import { reviewOnGitHub } from './review-on-github.js';
import { rpcClient } from './rpc-client.js';
import { useStackToast } from './sidebar/stack-toast.js';

/** Opens what there is to look at: the Review Guide, or the changed files where there is none. */
export const ReviewNavigation = createContext<(() => void) | null>(null);

// Loaded when a diff is shown, as the Inspector's panes are: it brings the highlighter.
const PierreViewer = lazy(async () => ({ default: (await import('./inspector/FilesSurface.js')).PierreViewer }));
/** How many of what CODEOWNERS still wants, and of one's files, the strip names. */
const NEEDS_SHOWN = 3, FILES_NAMED = 3;

/** Read in Review, and wherever the viewer has a part in a review: they hold the workspace, or are asked. */
export function ReviewStrip({ projectId, workspaceId, phase }: { projectId: string; workspaceId: string; phase: WorkspacePhase | null }) {
  const sources = useContext(InboxSourcesContext), listed = phase !== 'ship' && sources?.reviews.some((review) => review.workspaceId === workspaceId);
  return <Fragment key={workspaceId}>
    <KeepReview projectId={projectId} workspaceId={workspaceId} />
    {phase === 'review' || listed ? <LiveReview projectId={projectId} workspaceId={workspaceId} phase={phase} /> : null}
  </Fragment>;
}

function LiveReview({ projectId, workspaceId, phase }: { projectId: string; workspaceId: string; phase: WorkspacePhase | null }) {
  const { review, refresh } = useReview(projectId, workspaceId);
  return review?.version ? <Strip projectId={projectId} phase={phase} review={review} version={review.version} refresh={refresh} /> : null;
}

function Strip({ projectId, phase, review, version, refresh }: { projectId: string; phase: WorkspacePhase | null; review: WorkspaceReview; version: NonNullable<WorkspaceReview['version']>; refresh(): Promise<void> }) {
  const { workspaceId, people, changed, you } = review;
  const handle = useHandle(), holders = useHandleHolders(workspaceId), role = useViewerProjectRole(projectId), notes = useContext(WorkspaceNotes), toast = useStackToast(), look = useContext(ReviewNavigation), { sending, run, ask } = useReviewCalls(workspaceId, refresh);
  const [panel, setPanel] = useState<ReviewDecision | null>(null), [note, setNote] = useState(''), [choosing, setChoosing] = useState(false), [comparing, setComparing] = useState(false), [taking, setTaking] = useState(false), [more, setMore] = useState(false);
  if (!handle) return null;
  const holds = holders.includes(handle.principalId), me = people.find(({ principalId }) => principalId === handle.principalId);
  const others = people.filter((person) => person.principalId !== handle.principalId && person.here);
  const asked = people.filter((person) => person.principalId !== handle.principalId && concerned(person));
  const waitsForMe = me?.asked === true && me.said === null, wantsChanges = me?.said?.decision === 'changes' && !holds;
  // In Work it goes on once everybody asked has answered, until files change; whoever wants changes can still make them.
  // A holder has nothing to do before somebody said something: the Handle menu says whom the review waits for.
  const settled = phase !== 'review' && people.every((person) => !person.asked || !person.here || person.said !== null);
  const shows = waitsForMe || changed || (settled ? wantsChanges : !holds || others.some((person) => person.said !== null));
  if (!shows) return null;

  const send = async (decision: ReviewDecision): Promise<void> => {
    const words = note.trim() || null, said = decision === 'lgtm' ? 'Said: LGTM' : 'Said: needs changes';
    if (!await run(rpcClient.workspace.review.mark({ workspaceId, version: version.n, decision, note: words }), 'Say what you think', said)) return;
    setPanel(null);
    setNote('');
    const line = await reviewOnGitHub(workspaceId, version.n, decision, words);
    if (line !== null) toast.applied(`${said}. ${line}`, null);
  };
  /** The viewer holds the workspace from then on, with what they wanted changed in their own message, unsent. */
  const takeOver = async (): Promise<void> => {
    if (!await run(rpcClient.workspace.handle.takeOver({ workspaceId }), 'Take over', 'You took over')) return;
    setTaking(false);
    const noteId = me?.said?.noteId;
    if (noteId) await notes?.include(noteId).catch((failure: unknown) => toast.refused(failure, 'Put your note into your message'));
  };
  const stands = waitsForMe ? reviewAsks(version.askedBy, { toLook: me.toLook, again: me.before !== null })
    : reviewStands(others.map(({ name, said }) => ({ name, said: said?.decision ?? null }))) ?? (me?.said ? null : 'Nobody is asked to look');
  const mine = me?.said ? `You said ${me.said.decision === 'lgtm' ? 'LGTM' : 'it needs changes'}` : null;
  // Somebody who drove part of it says something of the rest only.
  const mayMark = you.ownFiles < version.fileCount, missing = review.needs.filter(({ state }) => state === 'waiting'), said = others.filter((person) => person.said?.note);
  const lgtm = mayMark && me?.said?.decision !== 'lgtm' ? <Button variant={waitsForMe ? 'primary' : 'secondary'} size="compact" active={panel === 'lgtm'} aria-pressed={panel === 'lgtm'} onClick={() => { setTaking(false); setPanel(panel === 'lgtm' ? null : 'lgtm'); }}>LGTM…</Button> : null;
  // What the viewer most likely does next stays in the line where it is narrow; the others open with the rest.
  const first = waitsForMe ? lgtm : !holds || !changed ? null
    : asked.length ? <Button variant="primary" size="compact" loading={sending} disabled={sending} onClick={() => void ask(asked)}>Ask {firstNames(asked)} again</Button>
    : <Button variant="primary" size="compact" onClick={() => setChoosing(true)}>Ask for review…</Button>;
  const buttons = [
    you.since !== null && you.toLook > 0 ? <Button key="since" variant="ghost" size="compact" onClick={() => setComparing(true)}>What changed</Button> : null,
    look ? <Button key="look" variant="ghost" size="compact" onClick={look}>Look at it</Button> : null,
    mayMark && !holds && me?.said?.decision !== 'changes' ? <Button key="changes" variant="secondary" size="compact" active={panel === 'changes'} aria-pressed={panel === 'changes'} onClick={() => setPanel(panel === 'changes' ? null : 'changes')}>Needs changes…</Button> : null,
    lgtm && first !== lgtm ? <span key="lgtm" className="contents">{lgtm}</span> : null,
    wantsChanges && holders.length && role?.allowed.has('workspace.takeover') ? <Button key="take" variant="secondary" size="compact" active={taking} aria-pressed={taking} onClick={() => { setPanel(null); setTaking(!taking); }}>Take over and make these changes…</Button> : null,
  ].filter((button) => button !== null);
  const details: readonly ReactNode[] = [
    review.uncommitted && waitsForMe ? <p key="uncommitted">{filesOf(review.uncommitted)} {review.uncommitted === 1 ? 'isn’t' : 'aren’t'} committed, and no part of it.</p> : null,
    review.problem && (holds || waitsForMe) ? <p key="problem">{review.problem}{/[.!?]$/u.test(review.problem) ? '' : '.'}</p> : null,
    missing.length ? <p key="needs" data-review-needs="">CODEOWNERS still wants {missing.slice(0, NEEDS_SHOWN).map((need) => needWords(need, handle.principalId)).join('; ')}{missing.length > NEEDS_SHOWN ? `; and ${missing.length - NEEDS_SHOWN} more` : ''}.</p> : null,
    waitsForMe && you.files.length && you.toLook < version.fileCount ? <p key="files" data-review-files="" className="font-mono text-caption">{you.files.slice(0, FILES_NAMED).join(', ')}{you.toLook > FILES_NAMED ? ` and ${you.toLook - FILES_NAMED} more` : ''}</p> : null,
    ...said.map((person) => <p key={person.principalId} data-review-said="" className="whitespace-pre-wrap">{firstNames([person])}: “{person.said?.note}”</p>),
  ].filter((detail) => detail !== null);
  return <section data-review-strip="" aria-label="Review" className="@container flex shrink-0 flex-col gap-2 border-b border-border bg-surface-2 px-4 py-1.5 text-[12.5px]">
    <div className="flex items-center gap-3">
      <p className={`min-w-0 flex-1 text-foreground ${more ? '[overflow-wrap:anywhere]' : 'truncate'}`}><span className="font-medium">{[mine, stands].filter(Boolean).join('. ')}.</span>
        {changed ? <span className="text-muted-foreground"> {filesOf(changed)} changed since.</span> : null}
        {!more && said[0]?.said?.note ? <span className="text-muted-foreground"> {others.length > 1 ? `${firstNames([said[0]])}: ` : ''}“{said[0].said.note}”</span> : null}</p>
      <span className="flex shrink-0 items-center gap-1">
        <span className="hidden items-center gap-1 @3xl:flex">{buttons}</span>
        {first}
        {details.length || buttons.length ? <Button variant="ghost" size="compact" aria-expanded={more} className={details.length ? undefined : '@3xl:hidden'} onClick={() => setMore(!more)}>{more ? 'Less' : 'More'}</Button> : null}
      </span>
    </div>
    {more ? <div data-review-more="" className="flex flex-col gap-1.5 pb-1 text-muted-foreground [overflow-wrap:anywhere]">
      {details}
      <span className="flex flex-wrap items-center gap-1 @3xl:hidden">{buttons}</span>
    </div> : null}
    {panel ? <form data-review-mark={panel} className="flex flex-col gap-2 pb-1" onKeyDown={(event) => { if (event.key === 'Escape') setPanel(null); }} onSubmit={(event) => { event.preventDefault(); void send(panel); }}>
      <textarea autoFocus aria-label={panel === 'changes' ? 'What has to change' : 'Note'} rows={2} value={note} maxLength={REVIEW_NOTE_MAX} placeholder={panel === 'changes' ? 'What has to change?' : 'Add a note, if you like'}
        onChange={(event) => setNote(event.currentTarget.value)} onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); if (panel === 'lgtm' || note.trim()) void send(panel); } }}
        className="w-full resize-y rounded-md border border-border bg-background p-2 text-body text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]" />
      <span className="flex flex-wrap items-center justify-end gap-2">
        <span className="min-w-0 flex-1 basis-52 text-muted-foreground">{panel === 'changes' ? 'Goes to whoever holds it, as a note. No agent starts.' : you.ownFiles ? `Not for the ${filesOf(you.ownFiles)} you changed yourself.` : `For ${filesOf(version.fileCount)}, as they were when ${firstNames([version.askedBy])} asked.`}</span>
        <Button variant="ghost" size="compact" onClick={() => setPanel(null)}>Cancel</Button>
        <Button variant="primary" size="compact" type="submit" loading={sending} disabled={sending || panel === 'changes' && !note.trim()}>{panel === 'lgtm' ? 'Send LGTM' : 'Send'}</Button>
      </span>
    </form> : null}
    {taking ? <div data-review-take="" className="flex flex-wrap items-center justify-end gap-2 pb-1" onKeyDown={(event) => { if (event.key === 'Escape') setTaking(false); }}>
      <span className="min-w-0 flex-1 basis-52 text-muted-foreground">You hold it then, not {firstNames(holders.map((holder) => ({ name: handle.nameOf(holder) })))}, who {holders.length === 1 ? 'is' : 'are'} told. Your note goes into your message. Nothing starts until you send it.</span>
      <Button variant="ghost" size="compact" onClick={() => setTaking(false)}>Cancel</Button>
      <Button autoFocus variant="primary" size="compact" loading={sending} disabled={sending} onClick={() => void takeOver()}>Take over</Button>
    </div> : null}
    {choosing ? <AskForReview projectId={projectId} workspaceId={workspaceId} phase={phase} onClose={() => setChoosing(false)} /> : null}
    {comparing ? <SinceDialog workspaceId={workspaceId} onClose={() => setComparing(false)} /> : null}
  </section>;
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

