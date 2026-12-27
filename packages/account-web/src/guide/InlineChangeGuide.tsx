// The Review Guide in Main Chat, under a call that wrote or changed it (`space_guide` put, putSection, removeSection,
// moveSection): the same <GuideDocument> as the Inspector's Review Guide, at its latest revision, with the same comments,
// composer staging and reading state. Every copy on the page, the Inspector's too, reads one cached overview.
import type { RepositoryDiffView } from '@gitspace/protocol';
import { Badge, Button, useShape } from '@gitspace/ui';
import { ArrowUpRight, File02 } from '@untitledui/icons';
import { useResultQuery } from 'result-rpc/react';
import { createContext, useContext, useEffect, useMemo, useRef, type ReactElement } from 'react';
import { BlockActionsProvider } from '../blocks/BlockActions.js';
import { GuideSectionNavigation, useComposerStaging, workspaceBlockActions } from '../chat/staging.js';
import { CommentLayer, DocumentComments, type DocumentCommentsValue } from '../comments/context.js';
import { guideNotes } from '../comments/document-notes.js';
import { settle } from '../inspector/inspector-shared.js';
import { rpcClient } from '../rpc-client.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { useViewer } from '../SynchronizationProvider.js';
import { GuideDocument } from './GuideDocument.js';
import type { GuideWorkspace } from './GuideSection.js';
import { readSections } from './read-sections.js';

/** The workspace whose guide the chat shows. */
export interface InlineGuideSource {
  projectId: string;
  spaceId: string;
  generation: number;
  /** One exhibit's diff in a guide revision, read once for every copy. */
  loadDiff(path: string, revision: number): Promise<RepositoryDiffView>;
  /** A file's text at a commit; null where it has none. */
  readFile(path: string, commit: string): Promise<string | null>;
}

export const InlineGuideContext = createContext<InlineGuideSource | null>(null);

/** `writtenAt`: when the call wrote the guide (epoch ms); an overview read before then is read again. */
export function InlineChangeGuide({ writtenAt }: { writtenAt: number }): ReactElement | null {
  const source = useContext(InlineGuideContext);
  return source ? <SharedGuideCopy source={source} writtenAt={writtenAt} /> : null;
}

function SharedGuideCopy({ source, writtenAt }: { source: InlineGuideSource; writtenAt: number }): ReactElement | null {
  const shape = useShape();
  const layer = useContext(CommentLayer);
  const staging = useComposerStaging();
  const openSection = useContext(GuideSectionNavigation);
  const reviewerId = useViewer()?.principalId ?? null;
  const { projectId, spaceId, generation } = source;
  // Never stale by age: a copy scrolled into view shows what the page already read.
  const overview = useResultQuery(rpcClient.inspector.overview, { spaceId, expectedGeneration: generation }, { staleTime: Number.POSITIVE_INFINITY });
  const asked = useRef(0);
  useEffect(() => {
    if (overview.state !== 'success' || writtenAt <= overview.updatedAt || writtenAt <= asked.current) return;
    asked.current = writtenAt;
    void overview.refetch();
  }, [overview.state, overview.updatedAt, writtenAt]);

  const read = overview.state === 'success' ? overview.value : overview.state === 'failure' ? overview.previous : undefined;
  const guide = read?.changeGuide ?? null;
  const goal = read?.goal ?? null;
  const notes = useMemo(() => guide ? guideNotes(layer?.notes ?? [], guide.revision, guide.sections, new Map([[guide.revision, guide.sections]])) : [], [layer?.notes, guide]);
  const documentComments = useMemo((): DocumentCommentsValue => ({
    document: guide ? { kind: 'guide', revision: guide.revision } : null,
    notes,
    onShowRevision: null,
  }), [guide, notes]);
  const blockActions = useMemo(() => workspaceBlockActions({ staging, ...(openSection ? { openGuideSection: openSection } : {}) }), [staging, openSection]);
  const [firstSection] = guide?.sections ?? [];
  if (!guide || !firstSection) return overview.state === 'failure'
    ? <p role="alert" className="text-caption text-destructive">Could not load the Review Guide: {rpcErrorMessage(overview.error, 'inspector.overview')}</p> : null;

  const readIds = reviewerId === null ? new Set<string>() : readSections(guide, reviewerId);
  const workspace: GuideWorkspace = {
    review: { onOpenFile: () => undefined, readFile: source.readFile },
    readIds,
    onMarkRead: (sectionId) => {
      if (reviewerId === null || readIds.has(sectionId)) return;
      settle(rpcClient.inspector.guide.markSectionRead({ expectedGeneration: generation, input: { projectId, spaceId, sectionId, revision: guide.revision, headCommit: guide.headCommit, reviewerId } }).then(async (result) => {
        if (result.status === 'error') throw result.error;
        await overview.refetch();
      }));
    },
    // Until it is known who reads, nothing can be marked read.
    readOnly: reviewerId === null,
    goal,
    onOpenEvidence: () => undefined,
    staging,
    relate: null,
  };
  return (
    <section
      aria-label={`Review Guide: ${guide.title}`}
      data-inline-change-guide={guide.revision}
      className={`mt-2 overflow-hidden border border-border bg-card shadow-surface-1 ${shape.container}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-1 px-4 py-2 text-caption">
        <span className="flex items-center gap-2 font-medium text-foreground">
          <File02 width={14} height={14} className="text-muted-foreground" />
          Review Guide · rev {guide.revision}
          <Badge size="compact" color="blue">Pinned in Inspector</Badge>
        </span>
        {openSection ? (
          <Button size="compact" variant="ghost" type="button" onClick={() => openSection(firstSection.id)}>
            Open in Inspector<ArrowUpRight width={13} height={13} />
          </Button>
        ) : null}
      </div>
      <BlockActionsProvider actions={blockActions}>
        <DocumentComments.Provider value={documentComments}>
          <GuideDocument
            guide={guide}
            kicker={`Review Guide · revision ${guide.revision}`}
            workspace={workspace}
            captures={null}
            onLoadDiff={(path) => source.loadDiff(path, guide.revision)}
          />
        </DocumentComments.Provider>
      </BlockActionsProvider>
    </section>
  );
}
