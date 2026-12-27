// An open file in the viewer's frame: what its bytes are read from (the drive, a link, the repository), what the bar offers
// for it, and the file itself (viewer/FileView.tsx). Loaded with the first file opened.
import type { RepositoryDiffView, RepositoryFileView, RepositoryMode, ReviewThreadView } from '@gitspace/protocol';
import { parseResourceUri, resourceMediaType } from '@gitspace/protocol/resource-uri';
import { Button, Select, SelectTrigger, ThinkingIndicator, useTouchPrimary } from '@gitspace/ui';
import { AlertCircle, Copy01, Download01, File02, Folder, Share07 } from '@untitledui/icons';
import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { EmptyState } from '../GitSpaceShell.js';
import { parseAt, shortTime } from '../chat/time.js';
import { glyph } from '../glyph.js';
import { shownLines } from '../guide/exhibit-segments.js';
import { WorkspaceNotes } from '../notes-context.js';
import { repoUri } from '../resource-files.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { viewWindowUrl } from '../routes.js';
import { useToasts } from '../toasts.js';
import { CodeText, PatchText } from '../viewer/CodeText.js';
import { fileKind, hasSource, type FileKind } from '../viewer/file-kind.js';
import { COLOURED_CHARACTERS, FileView, type DriveFileComments, type ViewedFile } from '../viewer/FileView.js';
import { MarkControls, Marked, MarksContext, useMarks, type Marking } from '../viewer/marks.js';
import type { ViewFrame } from '../viewer/room.js';
import type { RepositoryFile } from '../viewer/standing.js';
import { ViewerFrame, type ViewerMenuItem } from '../viewer/ViewerFrame.js';
import { COMPARED, useEarlier, WhatChanged, type RequestVersions, type Versions } from '../viewer/WhatChanged.js';
import { useArtifactActions, type ArtifactActionsHandlers } from './ArtifactActions.js';
import { repositoryPatch } from './FilesSurface.js';
import { diffIdentities, ic, repositoryModes, selectOptions, type ArtifactReference, type InspectorArtifactContent, type LoadStatus } from './inspector-shared.js';
import { olderNotes } from './OlderComments.js';

const CopyGlyph = glyph(Copy01);
const DownloadGlyph = glyph(Download01);
const ProjectGlyph = glyph(Folder);
const ShareGlyph = glyph(Share07);

/** What an open file's frame needs besides: whether the reader asked for the source or the drawing, undefined until they
 * did. */
interface PaneFrame extends ViewFrame { source: boolean | undefined; onSource(source: boolean): void }
type Reading = { state: 'loading' } | { state: 'failed'; why: string; again: (() => void) | null } | { state: 'ready'; content: InspectorArtifactContent };

const NO_MARKING: Marking = { file: null, focus: null, saveCutout: null, onShowVersion: null };

/** The frame around a file being read. `sourceFirst`: kinds that open as their source, as the code they are. `code`: how a
 * repository file's text shows, with the comments and threads on it. `marking`: the comments on places of the file.
 * `versions`: a drive file's, to see what changed; `earlierShown`: the one shown is not the newest, which is said above
 * it. */
function FilePane({ frame, name, uri, mediaType, reading, comments = null, marking = NO_MARKING, versions = null, earlierShown = false, controls, menu = [], actions, sourceFirst, code, children }: {
  frame: PaneFrame;
  name: string;
  uri: string;
  mediaType: string | null;
  reading: Reading;
  comments?: DriveFileComments | null;
  marking?: Marking;
  versions?: Versions | null;
  earlierShown?: boolean;
  controls?: ReactNode;
  menu?: readonly ViewerMenuItem[];
  actions?: { reference: ArtifactReference; handlers: ArtifactActionsHandlers } | null;
  sourceFirst?: Partial<Record<FileKind, true>>;
  code?(): ReactNode;
  /** In place of the file. */
  children?: ReactNode;
}) {
  const touch = useTouchPrimary();
  const [notice, setNotice] = useState<string | null>(null);
  useToasts([notice === null ? null : { key: `viewer:${notice}`, tone: 'info', message: notice, onDismiss: () => setNotice(null) }]);
  const content = reading.state === 'ready' ? reading.content : null;
  const text = content?.source !== null && content?.source !== undefined;
  const kind = content ? fileKind(name, content.mediaType ?? mediaType, text) : null;
  const both = kind !== null && !children && hasSource(kind, text);
  const source = both && (frame.source ?? sourceFirst?.[kind] === true);
  const file: ViewedFile | null = content && kind ? { name, uri, kind, content, comments } : null;
  const [comparing, setComparing] = useState(false);
  // A Markdown file of the drive has its comments on its paragraphs and blocks (MarkdownFileDocument), a repository's on
  // the lines of its source. A comparison takes none.
  const inRepository = marking.file !== null && 'commit' in marking.file;
  const takesMarks = inRepository || (kind !== null && kind !== 'markdown' && !children);
  const marks = useMarks({ ...marking, file: takesMarks ? marking.file : null });
  const compared = kind !== null && COMPARED[kind] === true && !content?.oversized;
  const earlier = useEarlier(compared || earlierShown ? versions : null, marks?.elsewhere.flatMap(({ anchor: { document } }) => document.kind === 'drive' ? [document.hash] : []) ?? []);
  const differences = comparing && compared && versions && earlier.version ? <WhatChanged key={uri} name={name} versions={versions} earlier={earlier} picture={kind === 'picture' && !source} /> : null;
  // The comment looked at shows where it was made: on lines of the source, or on what is drawn.
  const lookedAt = marks?.here.find(({ id }) => id === marks.active)?.anchor.target.kind;
  useEffect(() => {
    if (!both || lookedAt === undefined || lookedAt === 'entity') return;
    if ((lookedAt === 'lines') !== source) frame.onSource(!source);
  }, [marks?.active, lookedAt]);
  const url = content?.downloadUrl ?? (content?.previewUrl || null);
  const items: ViewerMenuItem[] = [
    ...(url ? [{ label: 'Download', icon: DownloadGlyph, onSelect: () => {
      const link = document.createElement('a');
      link.href = url;
      link.download = name.split('/').at(-1) ?? name;
      link.click();
    } }] : []),
    { label: 'Copy address', icon: CopyGlyph, onSelect: () => void navigator.clipboard.writeText(uri).then(() => setNotice('Address copied'), () => setNotice(`Could not copy ${uri}`)) },
    ...menu,
  ];
  const hash = marking.file && 'hash' in marking.file ? marking.file.hash : undefined;
  const shownAt = earlierShown && earlier.version?.hash === hash ? parseAt(earlier.version?.writtenAt ?? undefined) : null;
  const lines = children ?? (file && code && (source || kind === 'text') && (file.content.source?.length ?? 0) <= COLOURED_CHARACTERS ? code() : undefined);
  const inside = lines ?? differences ?? (reading.state === 'loading' ? <span className="m-auto p-6"><ThinkingIndicator aria-label={`Loading ${name}…`} /></span>
    : reading.state === 'failed' ? <div className="m-auto p-6"><EmptyState icon={ic(AlertCircle, 22)} title="This file could not load" description={reading.why} action={reading.again ? <Button variant="secondary" size="compact" type="button" onClick={reading.again}>Try again</Button> : undefined} /></div>
    : file ? <FileView key={uri} file={file} source={source} width={frame.width} marks={inRepository ? null : marks} onWidth={frame.onWidth} /> : null);
  // A repository file's comments are on lines: beside it drawn, their words show, and what is drawn takes none.
  const body = inRepository && marks ? <Marked marks={marks} what="file">{lines ?? <MarksContext.Provider value={null}>{inside}</MarksContext.Provider>}</Marked> : inside;
  const inFrame = (more: readonly ViewerMenuItem[], dialogs: ReactNode): ReactNode => <ViewerFrame
    name={name.split('/').at(-1) ?? name}
    detail={uri}
    run={frame.run}
    room={frame.room}
    controls={<>{controls}
      {compared && earlier.version ? <Button variant="ghost" size="compact" type="button" aria-label="What changed" active={comparing} aria-pressed={comparing} onClick={() => setComparing(!comparing)}><span className="@max-[440px]:hidden">What changed</span><span className="hidden @max-[440px]:inline">Changed</span></Button> : null}
      {both && (!differences || kind === 'picture') ? <Button variant="ghost" size="compact" type="button" active={source} aria-pressed={source} onClick={() => frame.onSource(!source)}>Source</Button> : null}
      {marks && !differences ? <MarkControls marks={marks} /> : null}</>}
    {...(kind === 'page' && !source && !children && !differences ? { width: { value: frame.width, onChange: frame.onWidth } } : {})}
    menu={[...items, ...more]}
    windowUrl={touch ? null : viewWindowUrl(frame.projectId, frame.spaceId, { uri })}
  >{earlierShown && !differences ? <p role="note" data-drive-version={hash} className="shrink-0 border-b border-border px-4 py-1.5 text-caption text-muted-foreground">{shownAt ? `The version of ${shortTime(shownAt)}, not the newest.` : versions ? 'An earlier version, not the newest.' : 'An earlier version of this file.'}</p> : null}{body}{dialogs}</ViewerFrame>;
  return actions ? <WithActions {...actions}>{inFrame}</WithActions> : inFrame([], null);
}

/** The menu's copying to the project and sharing, with their dialogs. */
function WithActions({ reference, handlers, children }: { reference: ArtifactReference; handlers: ArtifactActionsHandlers; children(menu: readonly ViewerMenuItem[], dialogs: ReactNode): ReactNode }) {
  const { canCopy, startCopy, startShare, notice, dialogs } = useArtifactActions(handlers);
  return children([
    ...(canCopy([reference]) ? [{ label: 'Copy to the project…', icon: ProjectGlyph, onSelect: () => startCopy([reference]) }] : []),
    { label: 'Share…', icon: ShareGlyph, onSelect: () => startShare(reference) },
  ], <>{notice ? <p role="status" className="border-t border-border px-3 py-1.5 text-caption text-muted-foreground">{notice}</p> : null}{dialogs}</>);
}

/** A drive file. `reference` is null once the drive no longer lists it. */
export function DrivePane({ frame, label, reference, content, status, error, onRequest, comments, marking, versions, actions }: {
  frame: PaneFrame;
  label: string;
  reference: ArtifactReference | null;
  content: InspectorArtifactContent | null;
  status: LoadStatus;
  error: string | undefined;
  onRequest(reference: ArtifactReference): void;
  comments: Omit<DriveFileComments, 'file'>;
  marking: Pick<Marking, 'saveCutout' | 'commenting' | 'callouts' | 'onShowVersion'>;
  versions: VersionReads;
  actions: ArtifactActionsHandlers | null;
}) {
  if (!reference) return <ViewerFrame name={label} run={frame.run} room={frame.room} windowUrl={null}>
    <div className="m-auto p-6"><EmptyState icon={ic(File02, 22)} title="File is no longer available" description="The drive no longer lists this file. Close it, or open another from the drive." /></div>
  </ViewerFrame>;
  return <FilePane
    frame={frame}
    name={reference.label}
    uri={reference.url}
    mediaType={reference.mediaType ?? null}
    reading={content ? { state: 'ready', content } : status === 'error' ? { state: 'failed', why: error ?? 'The read failed.', again: () => onRequest(reference) } : { state: 'loading' }}
    comments={{ ...comments, file: { path: reference.url, hash: reference.hash } }}
    marking={{ ...marking, focus: comments.focus, file: { path: reference.url, hash: reference.hash } }}
    versions={versionsOf(versions, reference.url, reference.hash, reference.hash)}
    actions={actions ? { reference, handlers: actions } : null}
  />;
}

/** How versions of a drive file are asked for and read. */
export interface VersionReads {
  onRequest: ((uri: string, signal?: AbortSignal, hash?: string) => Promise<InspectorArtifactContent>) | undefined;
  onVersions: RequestVersions | undefined;
}
function versionsOf({ onRequest, onVersions }: VersionReads, uri: string, now: string | null, shown: string | null): Versions | null {
  return onRequest && now !== null && shown !== null ? { uri, now, shown, request: onVersions ?? null, read: (hash, signal) => onRequest(uri, signal, hash) } : null;
}

/** A file a link named, read by its address. `version` is the drive's current hash for it, when the drive lists it, so it
 * is read again once its path gets new bytes. `hash` shows that version of a drive file (the one a ghost read, or a
 * comment is on) and says so, as an address with a commit does for a repository's. */
export function ResourcePane({ frame, uri, version, hash, marking, onRequest, onVersions }: VersionReads & {
  frame: PaneFrame;
  uri: string;
  version: string | null;
  hash?: string;
  marking: Pick<Marking, 'saveCutout' | 'commenting' | 'callouts'>;
}) {
  const [attempt, setAttempt] = useState(0);
  const [reading, setReading] = useState<Reading>({ state: 'loading' });
  useEffect(() => {
    const controller = new AbortController();
    let loaded: InspectorArtifactContent | undefined;
    setReading({ state: 'loading' });
    void (async () => {
      try {
        if (!onRequest) throw new Error('Files cannot be read in this workspace.');
        const content = await onRequest(uri, controller.signal, hash);
        if (controller.signal.aborted) content.dispose?.();
        else { loaded = content; setReading({ state: 'ready', content }); }
      } catch (error) {
        if (!controller.signal.aborted) setReading({ state: 'failed', why: `${uri}: ${rpcErrorMessage(error, 'Read workspace resource')}`, again: () => setAttempt((value) => value + 1) });
      }
    })();
    return () => { controller.abort(); loaded?.dispose?.(); };
  }, [uri, hash ?? version, attempt]);
  const repo = parseResourceUri(uri);
  const source = reading.state === 'ready' ? reading.content.source : null;
  const atCommit = repo?.kind === 'repo' && repo.commit !== null && !repo.suffix && source !== null ? { path: repo.path, commit: repo.commit, blobs: { head: null }, read: async () => source, onOther: null } : null;
  const file = hash === undefined ? atCommit : { path: uri, hash };
  return <FilePane frame={frame} name={repo?.kind === 'repo' ? repo.path : uri.replace(/^[a-z-]+:\/\//u, '')} uri={uri} mediaType={null} reading={reading}
    {...(file === null ? {} : { marking: { ...marking, file, focus: null, onShowVersion: null } })}
    {...(atCommit && source !== null ? { sourceFirst: AS_CODE, code: () => <CodeText name={atCommit.path} text={source} /> } : {})}
    versions={versionsOf({ onRequest, onVersions }, uri, version, hash ?? version)}
    earlierShown={hash === undefined ? repo?.kind === 'repo' && repo.commit !== null : hash !== version} />;
}

/** Repository files whose drawing would miss what lies beside them, or that are read as code: they open as their source. */
const AS_CODE: Partial<Record<FileKind, true>> = { page: true, json: true };

/** A repository file: as it is now, or what changed in it. `onRequest` reads the text of a side of its changes, which
 * says where comments on another version stand. */
export function RepositoryPane({ frame, path, mode, onMode, file, diff, failed, marking, threads, onRequest }: {
  frame: PaneFrame;
  path: string;
  mode: RepositoryMode;
  onMode(mode: RepositoryMode): void;
  /** The file or the change asked for, once read. */
  file: RepositoryFileView | null;
  diff: RepositoryDiffView | null;
  /** It could not be read. */
  failed: { why: string; again(): void } | null;
  marking: Pick<Marking, 'commenting' | 'focus' | 'onShowVersion'>;
  /** Comments from before comments went with messages; those on this file show beside its own. */
  threads: readonly ReviewThreadView[];
  onRequest: VersionReads['onRequest'];
}) {
  const mediaType = resourceMediaType(path);
  const [content, setContent] = useState<InspectorArtifactContent | null>(null);
  useEffect(() => {
    if (!file) { setContent(null); return; }
    const bytes = file.encoding === 'base64' ? Uint8Array.from(atob(file.content), (character) => character.charCodeAt(0)) : new TextEncoder().encode(file.content);
    const previewUrl = URL.createObjectURL(new Blob([bytes], { type: mediaType ?? 'application/octet-stream' }));
    setContent({ url: path, source: file.binary ? null : file.content, mediaType, previewUrl });
    return () => URL.revokeObjectURL(previewUrl);
  }, [path, file?.content, file?.encoding, file?.binary, mediaType]);
  const uri = repoUri(path);
  const nameOf = useContext(WorkspaceNotes)?.nameOf;
  const older = useMemo(() => olderNotes(threads, path, nameOf), [threads, path, nameOf]);
  const identities = diff ? diffIdentities(diff, path) : undefined;
  const lines = useMemo(() => diff ? shownLines(diff.patch) : null, [diff]);
  const textAt = async (address: string): Promise<string | null> => {
    const read = await onRequest?.(address);
    read?.dispose?.();
    return read?.source ?? null;
  };
  // What is staged is neither the file as it is nor as it was: its lines take no comments.
  const shown: RepositoryFile | null = file ? { path, commit: file.headCommit, blobs: { head: file.blobId }, read: async () => file.binary ? null : file.content, onOther: () => onMode('base') }
    : diff && lines && identities && diff.mode !== 'staged' ? {
      path, commit: identities.head.headCommit, blobs: { base: identities.base.blobId, head: identities.head.blobId }, lines,
      read: (side) => textAt(side === 'head' ? uri : repoUri(path, identities.base.baseCommit)), onOther: () => onMode('current'),
    } : null;
  return <FilePane
    frame={frame}
    name={path}
    uri={uri}
    mediaType={mediaType}
    reading={content ? { state: 'ready', content } : failed ? { state: 'failed', ...failed } : { state: 'loading' }}
    marking={{ ...marking, file: shown, saveCutout: null, older }}
    sourceFirst={AS_CODE}
    controls={<div className="w-44 min-w-0 shrink"><Select value={mode} onValueChange={(value) => { const next = repositoryModes.find((entry) => entry.id === value); if (next) onMode(next.id); }} size="compact"><SelectTrigger aria-label="Repository view mode" />{selectOptions(repositoryModes.map(({ id, label }) => ({ value: id, label })))}</Select></div>}
    {...(file ? { code: () => <PatchText name={path} patch={repositoryPatch(file)} blobs={{ head: file.blobId }} /> } : {})}
  >{diff ? <PatchText name={path} patch={diff.patch} {...(shown ? { blobs: shown.blobs } : {})} /> : undefined}</FilePane>;
}
