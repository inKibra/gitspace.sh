// One exhibit of a Review Guide section at the full width: its diff between the guide's base and head, loaded as it
// nears the reader. An exhibit with ranges shows only their lines, each range's note above them; the whole file is a
// click away. At a glance (the walkthrough), an exhibit without ranges shows its first GLANCE_LINES lines of changes.
// Compared with an earlier revision, a changed section's exhibit also shows its code since that revision's head. In the
// workspace its lines take comments, which are the file's own (viewer/marks.tsx): they show in Files too, and in every
// exhibit that shows those lines. A shared guide's diffs are read-only.
import type { ChangeGuideSection, RepositoryDiffView } from '@gitspace/protocol';
import { Badge, Button, ThinkingIndicator, Tooltip, badgeColors, useShape } from '@gitspace/ui';
import { FileCode02 } from '@untitledui/icons';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { DocumentComments } from '../comments/context.js';
import { GitSpaceMarkdown } from '../GitSpaceMarkdown.js';
import { diffIdentities, ic, openWorkspaceFirst, Placeholder, RuntimeAvailability } from '../inspector/inspector-shared.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { PatchText } from '../viewer/CodeText.js';
import { MarkControls, Marked, useMarks } from '../viewer/marks.js';
import type { RepositoryFile } from '../viewer/standing.js';
import { Source } from './Authorship.js';
import { firstChanges, narrowExhibit, shownLines, type NarrowedExhibit } from './exhibit-segments.js';

const LARGE_DIFF_BYTES = 60_000;
/** Lines of changes an exhibit without ranges shows at a glance: what the walkthrough's stage holds under its heading
 * and note at a 900px-high window. */
const GLANCE_LINES = 16;

/** What a workspace reviewer does with a guide's exhibits: opens a file, and comments on its lines. A shared guide's
 * reader has none of it. */
export interface GuideReview {
  onOpenFile(path: string): void;
  /** A file's text at a commit, null where it has none: a comment on its lines keeps what they read. */
  readFile(path: string, commit: string): Promise<string | null>;
}

/** The element the guide scrolls in; diffs start loading 1200px before they reach it. Null: the page itself. */
export const GuideScrollRoot = createContext<{ current: HTMLElement | null }>({ current: null });

type Exhibit = ChangeGuideSection['exhibits'][number];

/** The file's changed lines a narrowed diff leaves out, and the button that shows the whole file. */
function OtherChanges({ count, onWhole }: { count: number; onWhole(): void }) {
  return <button type="button" onClick={onWhole} className="flex min-h-8 w-full items-center gap-1.5 border-t border-border px-3 text-left text-caption text-muted-foreground hover:text-foreground">
    {count} other changed line{count === 1 ? '' : 's'} in this file · Show the whole file
  </button>;
}

function Body({ exhibit, diff, narrowed, blobs, whole, glance, onWhole }: { exhibit: Exhibit; diff: RepositoryDiffView; narrowed: NarrowedExhibit | null; blobs: RepositoryFile['blobs'] | undefined; whole: boolean; glance: boolean; onWhole(): void }) {
  const [gateOpen, setGateOpen] = useState(false);
  const glanced = useMemo(() => glance && !narrowed ? firstChanges(diff.patch, GLANCE_LINES) : null, [glance, diff.patch, narrowed === null]);
  if (glanced && !whole) {
    return <div data-glance-lines="" className="flex flex-col">
      <PatchText name={exhibit.path} patch={glanced.patch} />
      {glanced.otherChanges ? <OtherChanges count={glanced.otherChanges} onWhole={onWhole} /> : null}
    </div>;
  }
  if (!narrowed || whole) {
    const bytes = new TextEncoder().encode(diff.patch).byteLength;
    if (bytes > LARGE_DIFF_BYTES && !gateOpen) return <Placeholder><Button variant="secondary" size="compact" type="button" onClick={() => setGateOpen(true)}>Large diff · {(bytes / 1024).toFixed(0)} KB · Click to render</Button></Placeholder>;
    return <PatchText name={exhibit.path} patch={diff.patch} blobs={blobs} />;
  }
  return <>
    {narrowed.segments.map(({ range, patch }) => <div key={`${range.start}-${range.end}`} className="flex flex-col border-b border-border last:border-b-0">
      {range.note ? <div data-range-note={`${range.start}-${range.end}`} className="flex items-start gap-1.5 bg-background px-3 pb-1.5 pt-3 text-body">
        <span className="mt-1.5"><Source by="agent" what="this range and its note" /></span>
        <div className="min-w-0 flex-1"><GitSpaceMarkdown>{range.note}</GitSpaceMarkdown></div>
      </div> : null}
      {patch ? <div data-range-lines={`${range.start}-${range.end}`} className="flex flex-col"><PatchText name={exhibit.path} patch={patch} blobs={blobs} /></div>
        : <p className="px-3 py-2 text-caption text-muted-foreground">Lines {range.start}–{range.end} are not changed in this diff.</p>}
    </div>)}
    {narrowed.otherChanges ? <OtherChanges count={narrowed.otherChanges} onWhole={onWhole} /> : null}
  </>;
}

export function ExhibitDiff({ exhibit, onLoadDiff, review, since, glance = false }: {
  exhibit: Exhibit;
  onLoadDiff(path: string): Promise<RepositoryDiffView>;
  review: GuideReview | null;
  /** An earlier revision to show this file's diff since: between its head commit and this revision's. */
  since?: { revision: number; onLoad(path: string): Promise<RepositoryDiffView> } | null;
  /** Shown at a glance: without ranges, only the first lines of changes. */
  glance?: boolean;
}) {
  const takesComments = useContext(DocumentComments)?.document != null;
  const shape = useShape();
  const runtimeAvailable = useContext(RuntimeAvailability);
  const root = useContext(GuideScrollRoot);
  const hostRef = useRef<HTMLElement>(null);
  const [requested, setRequested] = useState(false);
  const [diff, setDiff] = useState<RepositoryDiffView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [whole, setWhole] = useState(false);
  const [sinceShown, setSinceShown] = useState(false);
  const fromSince = sinceShown && !!since;
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !runtimeAvailable || requested) return;
    const observer = new IntersectionObserver(([entry]) => { if (entry?.isIntersecting) setRequested(true); }, { root: root.current, rootMargin: '1200px 0px', threshold: 0 });
    observer.observe(host);
    return () => observer.disconnect();
  }, [root, runtimeAvailable, requested]);
  useEffect(() => {
    setDiff(null);
    setError(null);
    if (!runtimeAvailable || !requested) return;
    let active = true;
    void (fromSince ? since.onLoad : onLoadDiff)(exhibit.path).then((loaded) => {
      if (!active) return;
      if (loaded.path !== exhibit.path || loaded.mode !== 'base') throw new Error('The diff response does not match this guide exhibit.');
      setDiff(loaded);
    }).catch((cause: unknown) => { if (active) setError(rpcErrorMessage(cause, 'Review Guide diff')); });
    return () => { active = false; };
  }, [requested, exhibit.path, runtimeAvailable, fromSince]);
  const file = diff?.files.find((entry) => entry.path === exhibit.path);
  const narrowed = useMemo(() => diff && exhibit.ranges?.length ? narrowExhibit(diff.patch, exhibit.ranges) : null, [diff, exhibit.ranges]);
  // The lines shown, which are the ones whose comments show.
  const lines = useMemo(() => {
    if (!diff) return null;
    if (!narrowed || whole) return shownLines(diff.patch);
    return { base: new Set(narrowed.segments.flatMap((segment) => [...segment.lines.base])), head: new Set(narrowed.segments.flatMap((segment) => [...segment.lines.head])) };
  }, [diff, narrowed, whole]);
  const sides = diff ? diffIdentities(diff, exhibit.path) : undefined;
  const blobs = sides ? { base: sides.base.blobId, head: sides.head.blobId } : undefined;
  const marks = useMarks({
    file: review && takesComments && !fromSince && sides && blobs && lines ? {
      path: exhibit.path, commit: sides.head.headCommit, blobs, lines, read: (side) => review.readFile(exhibit.path, side === 'head' ? sides.head.headCommit : sides.base.baseCommit), onOther: null,
    } : null,
    focus: null, saveCutout: null, onShowVersion: null,
  });
  const name = <span className="min-w-0 truncate font-mono text-caption">{exhibit.path}</span>;
  const body = diff ? <Body exhibit={exhibit} diff={diff} narrowed={narrowed} blobs={blobs} whole={whole || fromSince} glance={glance} onWhole={() => setWhole(true)} /> : null;
  return <figure ref={hostRef} className={`@container flex flex-col overflow-hidden border border-border ${shape.container}`}>
    <figcaption className="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-2 py-1">
      {review && runtimeAvailable ? <Button variant="ghost" size="compact" type="button" className="min-w-0" onClick={() => review.onOpenFile(exhibit.path)}>{ic(FileCode02, 14)}{name}</Button>
        : <span className="flex min-w-0 items-center gap-2 px-1">{ic(FileCode02, 14)}{name}</span>}
      {file ? <span className="flex items-center gap-1 text-caption tabular-nums"><span style={{ color: badgeColors.green }}>+{file.additions}</span><span style={{ color: badgeColors.red }}>−{file.deletions}</span><Source by="gitspace" what={fromSince ? `the diff and its line counts, between r${since.revision}'s head and this revision's` : "the diff and its line counts, between the guide's base and head"} /></span> : null}
      {exhibit.slowRead ? <Badge size="compact" variant="dot" color="amber">slow read</Badge> : null}
      <span className="ml-auto flex items-center gap-1">
        {since ? <Button variant="ghost" size="compact" type="button" aria-pressed={fromSince} onClick={() => setSinceShown((value) => !value)}>{fromSince ? 'Whole change' : `Since r${since.revision}`}</Button> : null}
        {exhibit.ranges?.length && diff && !fromSince ? <Button variant="ghost" size="compact" type="button" aria-pressed={whole} onClick={() => setWhole((value) => !value)}>{whole ? 'Lines for this section' : 'Whole file'}</Button> : null}
        {marks ? <MarkControls marks={marks} /> : null}
      </span>
    </figcaption>
    {!runtimeAvailable ? <Tooltip content={openWorkspaceFirst}><span><Placeholder>Saved file reference. {openWorkspaceFirst} to inspect its diff.</Placeholder></span></Tooltip>
      : !requested ? <Placeholder>The diff loads as it nears the reading position.</Placeholder>
        : error ? <Placeholder><span className="text-destructive">{error}</span></Placeholder>
          : !diff ? <div className="flex min-h-28 items-center justify-center"><ThinkingIndicator aria-label="Loading diff…" /></div>
            : marks ? <Marked marks={marks} what="file">{body}</Marked> : body}
  </figure>;
}
