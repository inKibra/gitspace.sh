// Inline Change Guide rendered directly inside Main Chat whenever an agent writes or updates the Review Guide
// (`space_guide put` / `putSection`). Shows the exact same <GuideDocument> pinned in Inspector -> Review Guide,
// sharing the live CommentLayer, ComposerStaging, and diff loader so reviewers read and comment right in chat.
import type { ChangeGuideView, GoalRecordView, RepositoryDiffView } from '@gitspace/protocol';
import { Badge, Button, useShape } from '@gitspace/ui';
import { ArrowUpRight, File02 } from '@untitledui/icons';
import { createContext, useContext, useEffect, useMemo, useState, type ReactElement } from 'react';
import { BlockActionsProvider } from '../blocks/BlockActions.js';
import { useComposerStaging, workspaceBlockActions } from '../chat/staging.js';
import { CommentLayer, DocumentComments, type DocumentCommentsValue } from '../comments/context.js';
import { guideNotes } from '../comments/document-notes.js';
import { GuideDocument } from './GuideDocument.js';

export interface InlineGuideBridge {
  /** Loads the latest Change Guide and Goal for this workspace. */
  load(): Promise<{ guide: ChangeGuideView | null; goal: GoalRecordView | null }>;
  /** Loads a repository diff for one exhibit in the guide revision. */
  loadDiff(path: string, revision: number): Promise<RepositoryDiffView>;
  /** Opens the pinned Review Guide tab in Inspector. */
  openInInspector?(): void;
}

export const InlineGuideContext = createContext<InlineGuideBridge | null>(null);

export function InlineChangeGuide(): ReactElement | null {
  const shape = useShape();
  const bridge = useContext(InlineGuideContext);
  const layer = useContext(CommentLayer);
  const staging = useComposerStaging();
  const [data, setData] = useState<{ guide: ChangeGuideView | null; goal: GoalRecordView | null } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    void bridge.load()
      .then((loaded) => { if (active) setData(loaded); })
      .catch((err: unknown) => { if (active) setError(err instanceof Error ? err.message : String(err)); });
    return () => { active = false; };
  }, [bridge]);

  const guide = data?.guide ?? null;
  const notes = useMemo(() => {
    if (!guide) return [];
    const sections = new Map([[guide.revision, guide.sections]]);
    return guideNotes(layer?.notes ?? [], guide.revision, guide.sections, sections);
  }, [layer?.notes, guide]);

  const documentComments = useMemo((): DocumentCommentsValue => ({
    document: guide ? { kind: 'guide', revision: guide.revision } : null,
    notes,
    onShowRevision: null,
  }), [guide, notes]);

  const blockActions = useMemo(() => workspaceBlockActions({ staging }), [staging]);
  const emptyReadIds = useMemo(() => new Set<string>(), []);
  const workspace = useMemo(() => ({
    review: { threads: [], onOpenFile: () => undefined, onSelectThread: () => undefined },
    readIds: emptyReadIds,
    onMarkRead: () => undefined,
    readOnly: false,
    goal: data?.goal ?? null,
    onOpenEvidence: () => undefined,
    staging,
    relate: null,
  }), [data?.goal, emptyReadIds, staging]);

  if (!bridge) return null;
  if (error) return <p role="alert" className="text-caption text-destructive">Could not load Review Guide inline: {error}</p>;
  if (!guide || !guide.sections.length) return null;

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
        {bridge.openInInspector ? (
          <Button size="compact" variant="ghost" type="button" onClick={bridge.openInInspector}>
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
            onLoadDiff={(path) => bridge.loadDiff(path, guide.revision)}
          />
        </DocumentComments.Provider>
      </BlockActionsProvider>
    </section>
  );
}
