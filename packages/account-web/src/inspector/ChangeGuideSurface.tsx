import { Button, ScrollArea } from '@gitspace/ui';
import type { ChangeGuideRevisionSummary, ChangeGuideView, EvidenceReference, GoalRecordView, RepositoryDiffView } from '@gitspace/protocol';
import { File02 } from '@untitledui/icons';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { CommentMarginLayout } from '../comments/CommentMargin.js';
import { CommentLayer, DocumentComments, type DocumentCommentsValue } from '../comments/context.js';
import { guideNotes } from '../comments/document-notes.js';
import { BlockActionsProvider } from '../blocks/BlockActions.js';
import { useComposerStaging, workspaceBlockActions } from '../chat/staging.js';
import { EmptyState, type AgentScopeView, type WorkspaceView } from '../GitSpaceShell.js';
import { GuideScrollRoot, type GuideReview } from '../guide/ExhibitDiff.js';
import type { GuideCaptures } from '../guide/GuideCapture.js';
import { GuideDocument } from '../guide/GuideDocument.js';
import { GuideRevisionControls, compareSections, type GuideComparison, type GuideDiffTarget, type GuideRevisionHandlers } from '../guide/GuideRevisions.js';
import type { GuideWorkspace } from '../guide/GuideSection.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import type { SetWorkspaceRelations } from '../WorkspaceGraph.js';
import { GuideShareButton, type GuideShareHandlers } from './GuideShare.js';
import type { InspectorProps } from './Inspector.js';
import { ic, settle, Padded } from './inspector-shared.js';
import { useToasts } from '../toasts.js';

/** Where a reader left each guide revision: its open sections and scroll position, kept while the Inspector shows
 * another tab. */
const guideViewCache = new Map<string, { open: readonly string[]; scrollTop: number }>();

export function ChangeGuideSurface({ guide, reviewerId, review, goal, onSetAcceptance, onOpenEvidence, captures, scope, workspaces, onSetRelations, onLoadDiff, onMarkRead, onGenerate, shares, revisions, focusSection }: {
  /** The latest revision. */
  guide: ChangeGuideView | null;
  reviewerId: string;
  review: GuideReview;
  /** The Goal whose requirements the sections show; their checkboxes accept them. */
  goal: GoalRecordView | null;
  onSetAcceptance?(requirementId: string, accepted: boolean): Promise<void>;
  onOpenEvidence(reference: EvidenceReference): void;
  captures: GuideCaptures;
  /** The workspace the guide belongs to and its project's workspaces, for relating a follow-up to one. */
  scope?: AgentScopeView;
  workspaces: readonly WorkspaceView[];
  onSetRelations?: SetWorkspaceRelations;
  onLoadDiff(path: string, target: GuideDiffTarget): Promise<RepositoryDiffView>;
  onMarkRead: InspectorProps['onMarkGuideSectionRead'];
  onGenerate?: InspectorProps['onGenerateChangeGuide'];
  shares?: GuideShareHandlers;
  /** The stored revisions: an older one is shown read-only, and the shown one compared with an earlier one. */
  revisions?: GuideRevisionHandlers;
  /** A link to one section (a Journal decision's, a chat block's): opens it and scrolls to it, once per serial. */
  focusSection?: { id: string; serial: number } | null;
}) {
  const latest = guide?.revision ?? 0;
  const [list, setList] = useState<readonly ChangeGuideRevisionSummary[]>([]);
  const [loaded, setLoaded] = useState<ReadonlyMap<number, ChangeGuideView>>(new Map());
  const [revisionError, setRevisionError] = useState<string | null>(null);
  /** The revision shown; null: the latest. */
  const [viewing, setViewing] = useState<number | null>(null);
  /** The revision compared with; undefined: the newest earlier one this reviewer read in. */
  const [chosenSince, setChosenSince] = useState<number | null | undefined>(undefined);
  const shownRevision = viewing ?? latest;
  const shown = shownRevision === latest ? guide : loaded.get(shownRevision) ?? null;
  const since = chosenSince === undefined
    ? list.find((entry) => entry.revision < shownRevision && entry.readerIds.includes(reviewerId))?.revision ?? null
    : chosenSince !== null && chosenSince < shownRevision ? chosenSince : null;
  const earlier = since === null ? null : loaded.get(since) ?? null;
  // The handlers are recreated on every render of the workspace; the Inspector remounts per workspace.
  useEffect(() => {
    if (!revisions || !latest) return;
    let active = true;
    void revisions.list().then((entries) => { if (active) setList(entries); }, (cause: unknown) => { if (active) setRevisionError(rpcErrorMessage(cause, 'inspector.guide.revisions')); });
    return () => { active = false; };
  }, [latest]);
  // The revisions the shown one's comments were written on, read to carry each forward or show it outdated.
  const layer = useContext(CommentLayer);
  const commentRevisions = [...new Set((layer?.notes ?? []).flatMap(({ anchor: { document } }) => document.kind === 'guide' && document.revision < shownRevision ? [document.revision] : []))].sort((a, b) => a - b);
  const commentKey = commentRevisions.join(',');
  useEffect(() => {
    if (!revisions) return;
    for (const revision of [shownRevision, since, ...commentRevisions]) {
      if (revision === null || revision === latest || loaded.has(revision)) continue;
      void revisions.get(revision).then(
        (view) => setLoaded((current) => new Map(current).set(view.revision, view)),
        (cause: unknown) => setRevisionError(rpcErrorMessage(cause, 'inspector.guide.get')),
      );
    }
  }, [shownRevision, since, latest, commentKey]);
  const notes = useMemo(() => {
    if (!shown) return [];
    const earlierSections = new Map([...loaded].map(([revision, view]) => [revision, view.sections]));
    if (guide) earlierSections.set(guide.revision, guide.sections);
    return guideNotes(layer?.notes ?? [], shown.revision, shown.sections, earlierSections);
  }, [layer?.notes, shown, loaded, guide]);
  // Only the latest revision takes new comments; an older one shows its comments read-only.
  const documentComments = useMemo((): DocumentCommentsValue => ({
    document: shown && shown.revision === latest ? { kind: 'guide', revision: shown.revision } : null,
    notes,
    onShowRevision: (revision) => setViewing(revision === latest ? null : revision),
  }), [shown, latest, notes]);
  const viewKey = shown ? `${shown.projectId}:${shown.spaceId}:${shown.revision}` : 'empty';
  const scrollRef = useRef<HTMLElement | null>(null);
  const openRef = useRef<readonly string[]>([]);
  const staging = useComposerStaging();
  const serial = useRef(0);
  const [focus, setFocus] = useState<{ id: string; serial: number } | null>(null);
  const focusOn = (id: string): void => { serial.current += 1; setFocus({ id, serial: serial.current }); };
  useEffect(() => { if (focusSection) { setViewing(null); focusOn(focusSection.id); } }, [focusSection?.serial]);
  const blockActions = useMemo(() => workspaceBlockActions({ staging, setAcceptance: onSetAcceptance, openGuideSection: focusOn }), [staging, onSetAcceptance]);
  // Restore where the reader left this revision, again for a few frames while the diffs above load and change height.
  useEffect(() => {
    const cached = guideViewCache.get(viewKey);
    if (!cached?.scrollTop) return;
    let frame = 0;
    const restore = (): void => {
      if (scrollRef.current) scrollRef.current.scrollTop = cached.scrollTop;
      if (frame++ < 30) requestAnimationFrame(restore);
    };
    requestAnimationFrame(restore);
  }, [viewKey]);
  useEffect(() => () => { guideViewCache.set(viewKey, { open: openRef.current, scrollTop: scrollRef.current?.scrollTop ?? 0 }); }, [viewKey]);
  // An older revision is read-only: reading, accepting requirements and follow-ups happen on the latest revision.
  useToasts([guide?.sections.length && shown && shown.revision !== latest ? {
    key: `guide-older-revision:${shown.revision}:${latest}`, tone: 'info', persistent: true,
    message: `Viewing r${shown.revision} of ${latest} · read-only: reading, accepting requirements and follow-ups happen on the latest revision.`,
    action: { label: 'Back to latest', onClick: () => setViewing(null) },
  } : null]);
  if (!guide?.sections.length) return <Padded><EmptyState icon={ic(File02, 22)} title="No Review Guide" description="Ask the canonical agent to delegate a narrator grounded in the Journal, artifacts, and current changes." action={onGenerate ? <Button variant="secondary" size="compact" type="button" onClick={() => settle(onGenerate())}>Generate Review Guide</Button> : undefined} /></Padded>;
  if (!shown) return <Padded>{revisionError ? <p role="alert" className="text-caption text-destructive">{revisionError}</p> : <p className="text-caption text-muted-foreground">Loading revision {shownRevision}…</p>}</Padded>;
  const readOnly = shown.revision !== latest;
  const reviewer = shown.reviewerStates.find((state) => state.reviewerId === reviewerId) ?? null;
  const stale = !!reviewer && (reviewer.revision !== shown.revision || reviewer.headCommit !== shown.headCommit);
  const readIds = new Set(stale ? [] : reviewer?.readSectionIds ?? []);
  const relatable = scope && 'relations' in scope && onSetRelations ? workspaces.filter((workspace) => workspace.projectId === scope.projectId && workspace.id !== scope.id && !workspace.closedAt && !scope.relations.relatedTo.includes(workspace.id)) : [];
  const workspace: GuideWorkspace = {
    review, readIds, goal, onOpenEvidence, staging, onSetAcceptance, readOnly,
    onMarkRead: (sectionId) => { if (!readOnly && !readIds.has(sectionId)) settle(onMarkRead(sectionId, shown.revision, shown.headCommit)); },
    relate: scope && 'relations' in scope && onSetRelations && relatable.length ? {
      workspaces: relatable.map((candidate) => ({ id: candidate.id, name: candidate.name })),
      onRelate: async (workspaceId) => { await onSetRelations(scope.id, { ...scope.relations, relatedTo: [...scope.relations.relatedTo, workspaceId] }); },
    } : null,
  };
  const comparison: GuideComparison | null = earlier ? {
    since: earlier.revision,
    ...compareSections(shown.sections, earlier.sections),
    onLoadSinceDiff: earlier.headCommit === shown.headCommit ? null : (path) => onLoadDiff(path, { revision: shown.revision, sinceRevision: earlier.revision }),
  } : null;
  const firstUnread = shown.sections.find((section) => !readIds.has(section.id)) ?? shown.sections[0];
  return <ScrollArea ref={(element) => { scrollRef.current = element?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null; }} className="min-h-0 flex-1" viewportClassName="h-full">
    <GuideScrollRoot.Provider value={scrollRef}>
      <BlockActionsProvider actions={blockActions}><DocumentComments.Provider value={documentComments}><CommentMarginLayout columnMax={1120} notes={notes}>
        <GuideDocument key={viewKey} guide={shown} kicker={`Review Guide · revision ${shown.revision}`} workspace={workspace} captures={captures} comparison={comparison} focusSection={focus}
          onLoadDiff={(path) => onLoadDiff(path, { revision: shown.revision })}
          actions={<>
            {list.length > 1 ? <GuideRevisionControls revisions={list} shown={shown.revision} since={since} reviewerId={reviewerId} onShow={(revision) => setViewing(revision === latest ? null : revision)} onSince={setChosenSince} /> : null}
            {shares && !readOnly ? <GuideShareButton revision={shown.revision} shares={shares} /> : null}
            {revisionError ? <p role="alert" className="w-full text-caption text-destructive">{revisionError}</p> : null}
          </>}
          initialOpen={guideViewCache.get(viewKey)?.open ?? (firstUnread ? [firstUnread.id] : [])} onOpenChange={(open) => { openRef.current = [...open]; }} />
      </CommentMarginLayout></DocumentComments.Provider></BlockActionsProvider>
    </GuideScrollRoot.Provider>
  </ScrollArea>;
}
