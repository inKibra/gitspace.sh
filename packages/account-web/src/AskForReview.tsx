// Asking people to look at a workspace: what its holder asks from, in the header's Handle menu and at the top of the
// Review Guide, each with a line that says where it stands, and the dialog that picks whom.
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, MenuItem } from '@gitspace/ui';
import { workspaceLiveKey } from '@gitspace/protocol/live-notice';
import type { WorkspaceReview, WorkspaceReviewOwners } from '@gitspace/protocol/rpc-contract';
import type { WorkspacePhase } from '@gitspace/protocol-workspace';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Refusal } from './AppSidebar.js';
import { useHandle, useHandleHolders, useViewerProjectRole } from './handle.js';
import { InboxSourcesContext } from './inbox/data.js';
import { liveState } from './live-notices.js';
import { OldBase, useOldBase, useWhenBaseUpdated } from './OldBase.js';
import { filesOf, firstNames, reviewStands } from './review-stands.js';
import { rpcClient } from './rpc-client.js';
import { useStackToast } from './sidebar/stack-toast.js';
import { useSynchronizationOwner, useSynchronizedResource } from './SynchronizationProvider.js';

/** A workspace's review and how it is read; every place that shows it shares one read. */
function useReviewSource(projectId: string, workspaceId: string) {
  const resource = `review:${workspaceId}`, owner = useSynchronizationOwner();
  const source = useMemo(() => liveState(resource, [workspaceLiveKey(workspaceId, 'review', projectId)], (signal) => rpcClient.workspace.review.get({ workspaceId }, { signal })), [resource, workspaceId, projectId]);
  return { resource, source, refresh: (): Promise<void> => owner.channel(resource, source).refresh() };
}

/** A workspace's review as it is now, for as long as something shows it. */
export function useReview(projectId: string, workspaceId: string): { review: WorkspaceReview | undefined; refresh(): Promise<void> } {
  const { resource, source, refresh } = useReviewSource(projectId, workspaceId);
  return { review: useSynchronizedResource(resource, source).value, refresh };
}

/** Beside an open workspace, once: reads its review again, where something shows it, when its agent began or ended a turn
 * (what is committed may be another then) and with every newer base. Its key is the workspace. */
export function KeepReview({ projectId, workspaceId }: { projectId: string; workspaceId: string }) {
  const since = useContext(InboxSourcesContext)?.rows.find((status) => status.workspaceId === workspaceId)?.since ?? null;
  const { refresh } = useReviewSource(projectId, workspaceId), read = useRef(since);
  useEffect(() => {
    if (read.current === since) return;
    read.current = since;
    void refresh();
  }, [since]);
  useWhenBaseUpdated(projectId, () => void refresh());
  return null;
}

export interface ReviewCalls {
  /** A call is on its way. */
  sending: boolean;
  /** Makes one call, says `said` or what it was refused for, and reads the review again. False when it was refused. */
  run(call: Promise<{ status: 'ok' } | { status: 'error'; error: Error }>, operation: string, said: string): Promise<boolean>;
  /** Asks these people, and nobody else any more. */
  ask(people: readonly { principalId: string; name: string }[]): Promise<boolean>;
}
export function useReviewCalls(workspaceId: string, refresh: () => Promise<void>): ReviewCalls {
  const toast = useStackToast(), [sending, setSending] = useState(false);
  const run: ReviewCalls['run'] = async (call, operation, said) => {
    setSending(true);
    try {
      const answer = await call;
      if (answer.status === 'error') throw answer.error;
      toast.applied(said, null);
      await refresh();
      return true;
    } catch (failure) { toast.refused(failure, operation); return false; }
    finally { setSending(false); }
  };
  return { sending, run, ask: (people) => run(rpcClient.workspace.review.ask({ workspaceId, people: people.map(({ principalId }) => principalId) }), 'Ask for a review', people.length ? `Asked ${firstNames(people)}` : 'Nobody is asked any more') };
}

/** Whom asking again asks: whoever is asked, and whoever wants changes without having been. */
export function concerned({ asked, here, said }: WorkspaceReview['people'][number]): boolean {
  return here && (asked || said?.decision === 'changes');
}

/** Where a holder's review stands, in one line; `ready`: there is something to ask about. Before anybody was asked: how
 * many files changed, or why nobody can be asked yet. */
function standing(review: WorkspaceReview | undefined, me: string): { line: string; ready: boolean } {
  if (!review) return { line: 'Reading what changed…', ready: false };
  const { version, changed, problem, people } = review;
  if (version === null) return changed ? { line: `${filesOf(changed)} changed`, ready: true } : { line: problem ?? 'Nothing has changed yet', ready: false };
  const stands = reviewStands(people.filter((person) => person.principalId !== me && person.here).map(({ name, said }) => ({ name, said: said?.decision ?? null }))) ?? 'Nobody is asked to look';
  return { line: [stands, changed ? `${filesOf(changed)} changed since` : problem].filter(Boolean).join(' · '), ready: true };
}

/** Whether the viewer asks from here: they hold the workspace, and its work is in Work or Review. */
export function useMayAsk(workspaceId: string, phase: WorkspacePhase | null): boolean {
  const handle = useHandle(), holders = useHandleHolders(workspaceId);
  return (phase === 'code' || phase === 'review') && handle !== null && holders.includes(handle.principalId);
}

/** The Handle menu's row, for a holder. It reads the review each time the menu opens. */
export function AskForReviewItem({ projectId, workspaceId, index, onSelect }: { projectId: string; workspaceId: string; index: number; onSelect(): void }) {
  const { review } = useReview(projectId, workspaceId), { line, ready } = standing(review, useHandle()?.principalId ?? '');
  return <>
    <MenuItem index={index} label="Ask for review…" disabled={!ready} onSelect={onSelect} />
    {ready || !review ? <span data-review-standing="" className="block px-2 pb-1.5 text-[11px] leading-snug text-muted-foreground">{line}</span> : <Refusal why={line} />}
  </>;
}

/** The first line of the Review Guide's tab, for a holder. */
export function AskForReviewLine({ projectId, workspaceId, phase }: { projectId: string; workspaceId: string; phase: WorkspacePhase | null }) {
  return useMayAsk(workspaceId, phase) ? <Line projectId={projectId} workspaceId={workspaceId} phase={phase} /> : null;
}
function Line({ projectId, workspaceId, phase }: { projectId: string; workspaceId: string; phase: WorkspacePhase | null }) {
  const { review } = useReview(projectId, workspaceId), { line, ready } = standing(review, useHandle()?.principalId ?? ''), [asking, setAsking] = useState(false);
  return <div data-review-ask="" className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-2 text-caption">
    <p className="min-w-0 flex-1 truncate text-muted-foreground" title={line}>{line}</p>
    <Button variant="secondary" size="compact" disabled={!ready} onClick={() => setAsking(true)}>Ask for review…</Button>
    {asking ? <AskForReview projectId={projectId} workspaceId={workspaceId} phase={phase} onClose={() => setAsking(false)} /> : null}
  </div>;
}

/** The dialog, opened from anywhere; it asks, says so and closes. */
export function AskForReview({ projectId, workspaceId, phase, onClose }: { projectId: string; workspaceId: string; phase: WorkspacePhase | null; onClose(): void }) {
  const { review, refresh } = useReview(projectId, workspaceId), handle = useHandle(), role = useViewerProjectRole(projectId), { ask } = useReviewCalls(workspaceId, refresh);
  return review && handle ? <AskDialog projectId={projectId} review={review} me={handle.principalId} moves={phase === 'code' && role?.allowed.has('phase.review') === true} onClose={onClose} onAsk={ask} /> : null;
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
