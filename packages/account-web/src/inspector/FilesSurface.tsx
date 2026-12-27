import { DIFFS_TAG_NAME, FileDiff, getLineAnnotationName, parsePatchFiles, type DiffLineAnnotation, type FileDiffMetadata, type FileDiffOptions, type SelectedLineRange, type ThemeTypes } from '@pierre/diffs';
import { FileTree, useFileTree } from '@pierre/trees/react';
import type { GitStatusEntry } from '@pierre/trees';
import { Badge, Button, Select, SelectTrigger, TabsSubtle, TabsSubtleItem, ThinkingIndicator } from '@gitspace/ui';
import type { RepositoryFileView, RepositoryMode, RepositoryTreeEntry, ReviewThreadView } from '@gitspace/protocol';
import type { GitLfsHeldBack } from '@gitspace/protocol-workspace';
import { File02, FileCode02, MessageSquare01 } from '@untitledui/icons';
import { createElement, useEffect, useLayoutEffect, useMemo, useRef, type CSSProperties, type ReactNode } from 'react';
import { useDarkScheme } from '../appearance.js';
import { EmptyState } from '../GitSpaceShell.js';
import { syncRepositoryTreePaths } from './repository-tree-paths.js';
import { selectOptions, type ThreadSelection, type ThreadIdentities, repositoryModes, ic, Padded } from './inspector-shared.js';

/** A file's text as a patch that changes nothing, which is what Pierre draws. */
export function repositoryPatch(file: Pick<RepositoryFileView, 'path' | 'content'>): string {
  const lines = file.content.split('\n');
  return `diff --git a/${file.path} b/${file.path}\n--- a/${file.path}\n+++ b/${file.path}\n@@ -1,${lines.length} +1,${lines.length} @@\n${lines.map((line) => ` ${line}`).join('\n')}\n`;
}
/** What stands under a line: an older review thread, or with `null` what `notes` has for the line. */
interface LineAnnotation { thread: ReviewThreadView | null }
/** Something under a line of one side. */
export interface LineNote { side: 'base' | 'head'; line: number; node: ReactNode }
const PIERRE_SIDE = { base: 'deletions', head: 'additions' } as const;
const NO_THREADS: readonly ReviewThreadView[] = [];
/** Pierre's gutter slot: pinned to the hovered row's gutter, as its React wrapper places it. */
const gutterSlotStyle = { position: 'absolute', top: 0, bottom: 0, textAlign: 'center', whiteSpace: 'normal', touchAction: 'none' } satisfies CSSProperties;
/** `patch`: as text, or already read. Without `onSelectRange` the diff is read-only: no line selection starts a thread.
 * Without `identities` no thread anchors to it. `lineNumbers: false` hides the gutter's numbers, for a patch whose hunks
 * do not know their file lines. `notes`: what stands under lines, one for each; `selected`: the lines shown as selected;
 * `onDrawn`: its lines were drawn, first when its colours have loaded, and again whenever they change. */
export function PierreViewer({ path, identities, patch, threads = NO_THREADS, onSelectThread, onSelectRange, lineNumbers = true, notes = [], selected = null, onDrawn }: { path: string; identities?: ThreadIdentities; patch: string | FileDiffMetadata; threads?: readonly ReviewThreadView[]; onSelectThread?: (thread: ReviewThreadView) => void; onSelectRange?: (selection: ThreadSelection) => void; lineNumbers?: boolean; notes?: readonly LineNote[]; selected?: { side: 'base' | 'head'; start: number; end: number } | null; onDrawn?(): void }) {
  const fileDiff = useMemo(() => typeof patch === 'string' ? parsePatchFiles(patch).flatMap((parsed) => parsed.files)[0] ?? null : patch, [patch]);
  const container = useRef<HTMLElement>(null);
  const instance = useRef<FileDiff<LineAnnotation> | null>(null);
  const selectLine = (side: 'base' | 'head', startLine: number, endLine: number): void => { if (identities) onSelectRange?.({ path, identity: identities[side], side, startLine, endLine }); };
  const selectLineRef = useRef(selectLine);
  selectLineRef.current = selectLine;
  const onDrawnRef = useRef(onDrawn);
  onDrawnRef.current = onDrawn;
  const selectable = !!onSelectRange && !!identities;
  const identityKey = JSON.stringify(identities);
  // Pierre holds both GitHub themes and shows the one for the page's scheme; a scheme change switches it in place.
  const themeType: ThemeTypes = useDarkScheme() ? 'dark' : 'light';
  const noted = notes.map(({ side, line }) => `${side}:${line}`).join();
  const { annotations, outdatedThreads } = useMemo(() => {
    const matches = (thread: ReviewThreadView): boolean => {
      if (!identities || thread.anchor.kind !== 'line' || thread.anchor.path !== path) return false;
      const identity = identities[thread.anchor.side];
      return thread.anchorState !== 'stale' && thread.anchor.generation === identity.generation && thread.anchor.baseCommit === identity.baseCommit && thread.anchor.headCommit === identity.headCommit && !!identity.blobId && thread.anchor.blobId === identity.blobId;
    };
    return {
      annotations: [
        ...threads.flatMap((thread): DiffLineAnnotation<LineAnnotation>[] => thread.anchor.kind === 'line' && matches(thread) ? [{ side: PIERRE_SIDE[thread.anchor.side], lineNumber: thread.anchor.startLine, metadata: { thread } }] : []),
        ...notes.map(({ side, line }): DiffLineAnnotation<LineAnnotation> => ({ side: PIERRE_SIDE[side], lineNumber: line, metadata: { thread: null } })),
      ],
      outdatedThreads: threads.filter((thread) => thread.anchor.kind === 'line' && thread.anchor.path === path && !matches(thread)),
    };
  }, [threads, path, identityKey, noted]);
  const options = useMemo<FileDiffOptions<LineAnnotation>>(() => ({
    diffStyle: 'unified', theme: { dark: 'github-dark', light: 'github-light' }, disableFileHeader: true, disableLineNumbers: !lineNumbers, hunkSeparators: 'line-info', enableHoverUtility: selectable, enableLineSelection: selectable,
    onLineSelectionEnd: (range: SelectedLineRange | null) => { if (range) selectLineRef.current(range.side === 'deletions' ? 'base' : 'head', Math.min(range.start, range.end), Math.max(range.start, range.end)); },
    // The gutter's button is the slotted React child below; Pierre only needs to know there is one.
    ...(selectable ? { renderGutterUtility: () => null } : {}),
    onPostRender: (_container, _instance, phase) => { if (phase !== 'unmount') onDrawnRef.current?.(); },
  }), [selectable, lineNumbers]);
  // One instance per mount, drawn into the container this component owns. Cleanup also empties what it drew from the
  // container's shadow root, which outlives the instance: React's StrictMode remounts on the same node, and a second
  // instance that finds the first one's <pre> takes it for server-rendered HTML and never draws the file.
  useLayoutEffect(() => {
    const fileContainer = container.current;
    if (!fileContainer || !fileDiff) return;
    const created = new FileDiff<LineAnnotation>(options, undefined, true);
    created.hydrate({ fileDiff, fileContainer, lineAnnotations: annotations });
    instance.current = created;
    return () => {
      created.cleanUp();
      fileContainer.shadowRoot?.replaceChildren();
      if (instance.current === created) instance.current = null;
    };
  }, [fileDiff, options]);
  useLayoutEffect(() => { instance.current?.render({ fileDiff: fileDiff ?? undefined, lineAnnotations: annotations }); }, [annotations]);
  // Runs after each new instance too, which starts on the OS scheme.
  useLayoutEffect(() => { instance.current?.setThemeType(themeType); }, [themeType, fileDiff, options]);
  useLayoutEffect(() => { instance.current?.setSelectedLines(selected ? { start: selected.start, end: selected.end, side: PIERRE_SIDE[selected.side], endSide: PIERRE_SIDE[selected.side] } : null, { notify: false }); }, [selected?.side, selected?.start, selected?.end, fileDiff, options, annotations]);
  if (!fileDiff) return <Padded><EmptyState icon={ic(FileCode02, 22)} title="No parseable content" description={`The selected ${path} view did not contain a text patch Pierre can render.`} /></Padded>;
  // FLUID-GAP: diff viewer — @pierre/diffs renders the patch with its own theme.
  return <div className="min-h-0 flex-1 overflow-auto bg-surface-3">
    {outdatedThreads.length ? <div className="flex flex-wrap items-center gap-2 p-3"><span className="text-caption text-muted-foreground">Comments on other or unverified content:</span>{outdatedThreads.map((thread) => <Button key={thread.id} variant="tertiary" size="compact" type="button" onClick={() => onSelectThread?.(thread)}>{ic(MessageSquare01, 14)}{thread.anchor.kind === 'line' ? `Lines ${thread.anchor.startLine}–${thread.anchor.endLine}` : 'Thread'}</Button>)}</div> : null}
    {createElement(DIFFS_TAG_NAME, { ref: container },
      annotations.map((annotation) => { const { thread } = annotation.metadata; return <div key={thread?.id ?? `${annotation.side}-${annotation.lineNumber}`} slot={getLineAnnotationName(annotation)}>
        {thread ? <Button variant="tertiary" size="compact" type="button" onClick={() => onSelectThread?.(thread)}>{ic(MessageSquare01, 14)}<span className="tabular-nums">{thread.messages.length}</span></Button> : notes.find(({ side, line }) => PIERRE_SIDE[side] === annotation.side && line === annotation.lineNumber)?.node}</div>; }),
      selectable ? <div slot="gutter-utility-slot" style={gutterSlotStyle}><Button variant="tertiary" size="icon-compact" type="button" aria-label="Add line comment" onMouseDown={(event) => { event.preventDefault(); const line = instance.current?.getHoveredLine(); if (line) selectLine(line.side === 'deletions' ? 'base' : 'head', line.lineNumber, line.lineNumber); }}>+</Button></div> : null)}
  </div>;
}

/** Opens a file; `among`: the files beside it, which next and previous go through: the changed ones, or its folder's. */
type OpenRepositoryFile = (entry: RepositoryTreeEntry, among: readonly string[]) => void;
function RepositoryTree({ entries, changedOnly, onOpen, onLoadDirectory }: { entries: readonly RepositoryTreeEntry[]; changedOnly: boolean; onOpen: OpenRepositoryFile; onLoadDirectory?: (path: string) => void }) {
  const shownFiles = useMemo(() => entries.filter((entry) => entry.kind !== 'directory' && (!changedOnly || entry.status !== 'clean')), [changedOnly, entries]);
  const directoryPaths = useMemo(() => {
    if (changedOnly) return [] as string[];
    return entries.filter((entry) => entry.kind === 'directory').map((entry) => entry.path);
  }, [changedOnly, entries]);
  const paths = useMemo(() => {
    const filePaths = shownFiles.map((entry) => entry.path);
    if (changedOnly || directoryPaths.length === 0) return filePaths;
    const parentsWithChildren = new Set<string>();
    for (const p of [...filePaths, ...directoryPaths]) {
      const parts = p.split('/');
      for (let depth = 1; depth < parts.length; depth++) parentsWithChildren.add(parts.slice(0, depth).join('/'));
    }
    const leafDirs = directoryPaths.filter((dir) => !parentsWithChildren.has(dir)).map((dir) => `${dir}/`);
    return [...filePaths, ...leafDirs];
  }, [shownFiles, directoryPaths, changedOnly]);
  const status = useMemo<GitStatusEntry[]>(() => shownFiles.filter((entry) => entry.status !== 'clean').map((entry) => ({ path: entry.path, status: entry.status === 'untracked' ? 'untracked' : entry.status === 'clean' ? 'modified' : entry.status } as GitStatusEntry)), [shownFiles]);
  const entriesRef = useRef(shownFiles); entriesRef.current = shownFiles;
  const dirsRef = useRef(directoryPaths); dirsRef.current = directoryPaths;
  const openRef = useRef<(entry: RepositoryTreeEntry) => void>(() => undefined);
  openRef.current = (entry) => {
    const folder = entry.path.slice(0, entry.path.lastIndexOf('/') + 1);
    onOpen(entry, shownFiles.map(({ path }) => path).filter((path) => changedOnly || path.slice(0, path.lastIndexOf('/') + 1) === folder));
  };
  const loadDirRef = useRef(onLoadDirectory); loadDirRef.current = onLoadDirectory;
  const { model } = useFileTree({ paths, gitStatus: status, initialExpandedPaths: onLoadDirectory ? [] : [...new Set(paths.map((path) => path.split('/')[0]!).filter(Boolean))], density: 'compact', onSelectionChange: (selected) => { const entry = entriesRef.current.find((candidate) => selected.includes(candidate.path)); if (entry) openRef.current(entry); } });
  const loadedPaths = useRef(paths);
  useEffect(() => { syncRepositoryTreePaths(model, loadedPaths.current, paths); loadedPaths.current = paths; }, [model, paths]);
  useEffect(() => { model.setGitStatus(status); }, [model, status]);
  useEffect(() => {
    if (!loadDirRef.current) return;
    const checkExpanded = (): void => {
      const load = loadDirRef.current;
      if (!load) return;
      for (const dir of dirsRef.current) {
        const item = model.getItem(dir);
        if (item && 'isExpanded' in item && item.isExpanded()) load(dir);
      }
    };
    checkExpanded();
    return model.subscribe(checkExpanded);
  }, [model]);
  // FLUID-GAP: file tree — @pierre/trees renders the repository tree with its own theme.
  return <FileTree model={model} className="h-full" />;
}

export function FilesSurface({ entries, heldBack, mode, onModeChange, changedOnly, setChangedOnly, onOpen, onOpenHeldBack, loading = false, onLoadDirectory }: { entries: readonly RepositoryTreeEntry[]; heldBack: readonly GitLfsHeldBack[]; mode: RepositoryMode; onModeChange: (mode: RepositoryMode) => void; changedOnly: boolean; setChangedOnly: (value: boolean) => void; onOpen: OpenRepositoryFile; onOpenHeldBack(path: string): void; loading?: boolean; onLoadDirectory?: (path: string) => void }) {
  const changed = new Set([...entries.filter((entry) => entry.kind !== 'directory' && entry.status !== 'clean').map(entry => entry.path), ...heldBack.map(item => item.path)]).size;
  const ordinaryEntries = entries.filter(entry => !heldBack.some(item => item.path === entry.path));
  return <div className="flex min-h-0 flex-1 flex-col">
    <header className="flex flex-col gap-2 px-4 pb-2 pt-4">
      <div className="flex items-center justify-between gap-2"><strong className="text-body font-medium text-foreground">Repository</strong><span className="text-caption text-muted-foreground tabular-nums">{entries[0] ? `generation ${entries[0].generation}` : heldBack.length ? 'Saved LFS changes' : loading ? 'Loading…' : 'No checkout'}</span></div>
      <Select value={mode} onValueChange={(value) => onModeChange(value as RepositoryMode)} size="compact"><SelectTrigger aria-label="Repository comparison" />{selectOptions(repositoryModes.map(({ id, label }) => ({ value: id, label })))}</Select>
      <TabsSubtle size="compact" selectedIndex={changedOnly ? 1 : 0} onSelect={(index) => setChangedOnly(index === 1)} aria-label="Repository filter"><TabsSubtleItem index={0} label="All" /><TabsSubtleItem index={1} label={`Changed · ${changed}`} /></TabsSubtle>
      <p className="text-caption text-muted-foreground">Choose any file from All, or focus the tree to paths changed in this workspace.</p>
    </header>
    {heldBack.length ? <section className="flex flex-col gap-2 px-4 pb-3" aria-label="Machine-local LFS changes"><p className="text-caption text-muted-foreground">LFS changes leave this machine only after a commit</p><ul className="flex max-h-60 flex-col gap-1 overflow-auto">{heldBack.map(item => <li key={item.path} className="flex items-center justify-between gap-2"><Button variant="ghost" size="compact" className="min-w-0 justify-start" onClick={() => onOpenHeldBack(item.path)}><span className="truncate font-mono">{item.path}</span></Button><Badge color="amber">Only on this machine</Badge></li>)}</ul></section> : null}
    <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">{ordinaryEntries.length ? <RepositoryTree entries={ordinaryEntries} changedOnly={changedOnly} onOpen={onOpen} onLoadDirectory={onLoadDirectory} /> : heldBack.length ? null : loading ? <div className="flex items-center justify-center gap-2 p-6 text-caption text-muted-foreground"><ThinkingIndicator /><span>Loading repository tree…</span></div> : <EmptyState icon={ic(File02, 20)} title="Repository unavailable" description="The current workspace generation has no repository tree." />}</div>
  </div>;
}
