// A Review Guide as one calm document, the same in the Inspector and on a shared link: the title and who made what;
// the pictures of the change at a glance; the introduction and its captures; where the change is; the change map with
// its steps; then the walkthrough, one section at a time. Its header plays the guide's narrated walkthrough. In the
// workspace it is also where a person reads, accepts requirements, comments on sections, exhibits and lines, and routes
// follow-ups; a shared guide shows the same parts read-only, without the pictures.
import { guideCaptureKind, type ChangeGuideSection, type ChangeMap, type EvidenceReference, type RepositoryDiffView } from '@gitspace/protocol';
import { badgeColors } from '@gitspace/ui';
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { GuideWalkthrough } from '@gitspace/protocol/guide-walkthrough';
import { EntityThreads, anchorEntity } from '../comments/CommentLayer.js';
import { DocumentComments } from '../comments/context.js';
import { entitySection } from '../comments/document-notes.js';
import { GitSpaceMarkdown } from '../GitSpaceMarkdown.js';
import { artifactId, RuntimeAvailability, type ArtifactReference } from '../inspector/inspector-shared.js';
import { GuideCapture, type GuideCaptures } from './GuideCapture.js';
import { guidePictures } from './guide-pictures.js';
import { GuidePictures } from './GuidePictures.js';
import { Source } from './Authorship.js';
import { ChangeMapView } from './ChangeMap.js';
import { ChangeTreemap } from './ChangeTreemap.js';
import type { FileChange } from './iso-layout.js';
import { EvidenceLinks, GuideSection, MEASURE, type GuideWorkspace } from './GuideSection.js';
import { ComparisonSummary, type GuideComparison } from './GuideRevisions.js';
import { GuideWalkthroughButton, GuideWalkthroughInline } from './GuideWalkthrough.js';
/** How many of the guide's files are measured at once. */
const MEASURING = 4;

/** The parts of a guide both the workspace and a shared link read. */
export interface GuideContent {
  title: string;
  baseRef: string;
  baseCommit: string | null;
  headCommit: string;
  sections: readonly ChangeGuideSection[];
  intro?: string | undefined;
  captures?: readonly EvidenceReference[] | undefined;
  map?: ChangeMap | undefined;
  /** The narrated walkthrough the agent wrote with the revision; built from the sections without one. */
  walkthrough?: GuideWalkthrough | undefined;
}

function PartHeading({ title, source, detail }: { title: string; source: ReactNode; detail?: string }) {
  return <header className={`flex flex-col gap-1 pb-3 pt-10 ${MEASURE}`}>
    <h2 className="flex items-center gap-1.5 text-title font-semibold text-foreground">{title}{source}</h2>
    {detail ? <p className="text-body text-muted-foreground">{detail}</p> : null}
  </header>;
}

/** The lines each file the guide shows changes, read from the same diffs the walkthrough shows: null until all are
 * read, and while the workspace cannot serve diffs (then `measuring` is false). Only files the guide shows can be read,
 * so a mapped file no section shows is not measured. */
function useFileChanges(sections: readonly ChangeGuideSection[], loadDiff: (path: string) => Promise<RepositoryDiffView>): { changes: ReadonlyMap<string, FileChange> | null; measuring: boolean } {
  const runtimeAvailable = useContext(RuntimeAvailability);
  const [changes, setChanges] = useState<ReadonlyMap<string, FileChange> | null>(null);
  useEffect(() => {
    if (!runtimeAvailable) return;
    const queue = [...new Set(sections.flatMap((section) => section.exhibits.map((exhibit) => exhibit.path)))];
    const measured = new Map<string, FileChange>();
    let active = true;
    const measure = async (): Promise<void> => {
      for (let path = queue.shift(); active && path !== undefined; path = queue.shift()) {
        const file = (await loadDiff(path).catch(() => null))?.files.find((candidate) => candidate.path === path);
        if (file && file.additions !== null && file.deletions !== null) measured.set(path, { additions: file.additions, deletions: file.deletions });
      }
    };
    void Promise.all(Array.from({ length: Math.min(MEASURING, queue.length) }, measure)).then(() => { if (active) setChanges(measured); });
    return () => { active = false; };
  }, [sections, runtimeAvailable]);
  return { changes, measuring: runtimeAvailable && changes === null };
}

export function GuideDocument({ guide, kicker, actions, onLoadDiff, workspace, captures, comparison, focusSection, initialOpen, onOpenChange }: {
  guide: GuideContent;
  /** The line above the title: where the guide is from. */
  kicker: ReactNode;
  /** Controls beside the header (revisions, sharing). */
  actions?: ReactNode;
  onLoadDiff(path: string): Promise<RepositoryDiffView>;
  /** The workspace's actions; null on a shared guide, which is read-only. */
  workspace: GuideWorkspace | null;
  captures: GuideCaptures | null;
  /** The earlier revision the reader compares this one with. */
  comparison?: GuideComparison | null;
  /** Opens a section and scrolls to it, once per serial. */
  focusSection?: { id: string; serial: number } | null;
  /** The sections open at first; the first section when absent. */
  initialOpen?: readonly string[];
  onOpenChange?(open: ReadonlySet<string>): void;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(initialOpen ?? guide.sections.slice(0, 1).map((section) => section.id)));
  useEffect(() => { onOpenChange?.(open); }, [open]);
  // Each file's diff is read once: the map measures its lines from the same diff its exhibit shows.
  const diffs = useRef(new Map<string, Promise<RepositoryDiffView>>());
  const loadDiff = (path: string): Promise<RepositoryDiffView> => {
    const cached = diffs.current.get(path);
    if (cached) return cached;
    const loading = onLoadDiff(path);
    diffs.current.set(path, loading);
    void loading.catch(() => diffs.current.delete(path));
    return loading;
  };
  const { changes, measuring } = useFileChanges(guide.sections, loadDiff);
  const [mapSection, setMapSection] = useState<string | null>(null);
  // The page can show several copies of a guide (the chat's and the Inspector's): each scrolls to its own section.
  const article = useRef<HTMLElement>(null);
  const openSection = (id: string): void => {
    setOpen((current) => current.has(id) ? current : new Set(current).add(id));
    requestAnimationFrame(() => article.current?.querySelector(`[data-section="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'start' }));
  };
  useEffect(() => { if (focusSection && guide.sections.some((section) => section.id === focusSection.id)) openSection(focusSection.id); }, [focusSection?.serial]);
  const files = new Set(guide.sections.flatMap((section) => section.exhibits.map((exhibit) => exhibit.path))).size;
  const requirementIds = new Set(guide.sections.flatMap((section) => section.requirementIds));
  const accepted = workspace?.goal?.requirements.filter((requirement) => requirementIds.has(requirement.id) && requirement.status === 'accepted').length ?? 0;
  const otherCaptures = guide.captures?.filter((reference) => reference.kind !== 'artifact') ?? [];
  const pictures = useMemo(() => guidePictures(guide), [guide]);
  // An opening picture the workspace's reader has at the top is not shown again; what plays or is read stays here.
  const artifacts = guide.captures?.filter((reference): reference is ArtifactReference => reference.kind === 'artifact' && !(workspace && guideCaptureKind(reference) === 'image')) ?? [];
  // Comments on sections and exhibits this revision no longer has: outdated, shown under the header.
  const notes = useContext(DocumentComments)?.notes;
  const orphaned = useMemo(() => [...new Set((notes ?? []).flatMap((note) => {
    const entity = anchorEntity(note.anchor);
    return entity !== null && entitySection(entity, guide.sections) === undefined ? [entity] : [];
  }))], [notes, guide.sections]);
  return <article ref={article} className="flex w-full min-w-0 flex-col px-5 pb-16 pt-4">
    <header className={`flex flex-col gap-3 ${MEASURE}`}>
      <span className="text-caption text-muted-foreground">{kicker}</span>
      <h1 className="flex flex-wrap items-center gap-x-1.5 text-[22px] font-semibold leading-snug text-foreground">{guide.title}<Source by="agent" what="the title, the introduction and the sections" /></h1>
      <p className="flex flex-wrap items-center gap-x-1.5 text-caption tabular-nums text-muted-foreground">
        <span className="font-mono">{guide.baseRef} · {guide.baseCommit ? guide.baseCommit.slice(0, 7) : '—'}…{guide.headCommit.slice(0, 7)}</span>
        <span>· {guide.sections.length} section{guide.sections.length === 1 ? '' : 's'} · {files} file{files === 1 ? '' : 's'}</span>
        <Source by="gitspace" what="the base and head commits the guide's diffs compare" />
      </p>
      <div className="flex flex-wrap items-center gap-1"><GuideWalkthroughButton guide={guide} changes={changes} onLoadDiff={loadDiff} />{actions}</div>
      {comparison ? <ComparisonSummary comparison={comparison} /> : null}
      {workspace ? <div className="flex flex-col gap-1.5">
        <div className="flex gap-1" aria-hidden>{guide.sections.map((section) => <span key={section.id} className="h-1 flex-1 rounded-full" style={{ background: workspace.readIds.has(section.id) ? badgeColors.green : 'var(--border)' }} />)}</div>
        <span className="flex flex-wrap items-center gap-1 text-caption tabular-nums text-muted-foreground">
          {guide.sections.filter((section) => workspace.readIds.has(section.id)).length} of {guide.sections.length} sections read
          {requirementIds.size ? ` · ${accepted} of ${requirementIds.size} requirements accepted` : ''}
          <Source by="gitspace" what="your read progress, and the requirements accepted in the Goal" />
        </span>
      </div> : null}
      {orphaned.length ? <div data-orphaned-threads="" className="flex flex-col gap-1">
        <span className="text-caption text-muted-foreground">Comments on sections this revision no longer has</span>
        {orphaned.map((entity) => <EntityThreads key={entity} entity={entity} />)}
      </div> : null}
    </header>

    {/* The change at a glance; a shared guide's reader can't read the workspace's files. */}
    {workspace && pictures.length ? <>
      <PartHeading title="The change in pictures" source={<Source by="gitspace" what="which pictures of the guide belong together, and their sections" />} />
      <div className={MEASURE}><GuidePictures items={pictures} sections={guide.sections} onOpenSection={openSection} /></div>
    </> : null}

    {/* 1. The Story: Why this change exists, the "so what", and immediate visual proof */}
    {guide.intro || artifacts.length || otherCaptures.length ? <>
      <PartHeading title="Why & what changed" source={<Source by="agent" what="the why, outcome, and captures that show the change" />} />
      {guide.intro ? <div className={`text-body leading-relaxed ${MEASURE}`}><GitSpaceMarkdown>{guide.intro}</GitSpaceMarkdown></div> : null}
      {artifacts.length ? <div className={`mt-4 grid gap-4 ${artifacts.length > 1 ? 'grid-cols-2' : 'grid-cols-1'} ${MEASURE}`}>{artifacts.map((reference) => <GuideCapture key={artifactId(reference)} reference={reference} captures={captures}
        onOpen={workspace ? (opened) => workspace.onOpenEvidence(opened, artifacts.map((each) => each === reference ? opened : each)) : null} />)}</div> : null}
      {otherCaptures.length ? <div className={`mt-3 ${MEASURE}`}><EvidenceLinks evidence={otherCaptures} onOpen={workspace ? workspace.onOpenEvidence : null} /></div> : null}
    </> : null}

    {/* 2. Narrated video walkthrough inline right at the top */}
    {guide.sections.length ? <GuideWalkthroughInline guide={guide} changes={changes} onLoadDiff={loadDiff} /> : null}

    {/* 3. Story sections in reading order */}
    <PartHeading title="Walkthrough" source={<Source by="agent" what="the order the sections are read in" />}
      detail={workspace ? 'Read the change one beat at a time. Select line numbers in a diff to comment.' : 'Read the change one beat at a time.'} />
    <div className="flex flex-col">
      {guide.sections.map((section, index) => <GuideSection key={section.id} section={section} index={index} map={guide.map} open={open.has(section.id)} onMapNow={mapSection === section.id}
        onToggle={() => setOpen((current) => { const next = new Set(current); if (next.has(section.id)) next.delete(section.id); else next.add(section.id); return next; })}
        onReadNext={workspace && !workspace.readOnly ? () => { workspace.onMarkRead(section.id); const next = guide.sections[index + 1]; if (next) openSection(next.id); } : null}
        onLoadDiff={loadDiff} workspace={workspace} comparison={comparison ?? null} />)}
    </div>

    {/* 4. Architecture / Change Map */}
    {guide.map?.areas.length ? <>
      <PartHeading title="The change map" source={<Source by="agent" what="the map's areas, paths and steps" />}
        detail="How areas and paths changed across packages. Green paths are new, red dashed paths were removed." />
      <ChangeMapView map={guide.map} sections={guide.sections} changes={changes} onOpenSection={openSection} onStep={setMapSection} />
    </> : null}

    {/* 5. File footprint treemap (secondary reference at bottom instead of hijacking the opening story) */}
    {files ? <details className="mt-8 border-t border-border pt-4">
      <summary className={`cursor-pointer text-caption font-medium text-muted-foreground hover:text-foreground ${MEASURE}`}>
        Where it changed · file footprint ({files} file{files === 1 ? '' : 's'})
      </summary>
      <div className="mt-3">
        <ChangeTreemap sections={guide.sections} map={guide.map} changes={changes} measuring={measuring} onOpenSection={openSection} />
      </div>
    </details> : null}
  </article>;
}
