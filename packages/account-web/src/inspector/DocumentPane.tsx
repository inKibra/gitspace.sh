// An open file in the viewer's frame: what its bytes are read from (the drive, a link, the repository), what the bar offers
// for it, and the file itself (viewer/FileView.tsx). Loaded with the first file opened.
import type { RepositoryDiffView, RepositoryFileView, RepositoryMode, ReviewThreadView } from '@gitspace/protocol';
import { resourceMediaType } from '@gitspace/protocol/resource-uri';
import { Button, Select, SelectTrigger, ThinkingIndicator, useTouchPrimary } from '@gitspace/ui';
import { AlertCircle, Copy01, Download01, File02, Folder, Share07 } from '@untitledui/icons';
import { useEffect, useState, type ReactNode } from 'react';
import { EmptyState } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { viewWindowUrl } from '../routes.js';
import { useToasts } from '../toasts.js';
import { fileKind, hasSource, type FileKind } from '../viewer/file-kind.js';
import { COLOURED_CHARACTERS, FileView, type DriveFileComments, type ViewedFile } from '../viewer/FileView.js';
import { MarkControls, useMarks, type Marking } from '../viewer/marks.js';
import type { ViewFrame } from '../viewer/room.js';
import { ViewerFrame, type ViewerMenuItem } from '../viewer/ViewerFrame.js';
import { useArtifactActions, type ArtifactActionsHandlers } from './ArtifactActions.js';
import { PierreViewer, repositoryPatch } from './FilesSurface.js';
import { diffIdentities, ic, repositoryModes, selectOptions, type ArtifactReference, type InspectorArtifactContent, type LoadStatus } from './inspector-shared.js';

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
 * repository file's text shows, with the threads on it. `marking`: the comments on places of a drive file. */
function FilePane({ frame, name, uri, mediaType, reading, comments = null, marking = NO_MARKING, controls, menu = [], actions, sourceFirst, code, note, children }: {
  frame: PaneFrame;
  name: string;
  uri: string;
  mediaType: string | null;
  reading: Reading;
  comments?: DriveFileComments | null;
  marking?: Marking;
  controls?: ReactNode;
  menu?: readonly ViewerMenuItem[];
  actions?: { reference: ArtifactReference; handlers: ArtifactActionsHandlers } | null;
  sourceFirst?: Partial<Record<FileKind, true>>;
  code?(): ReactNode;
  note?: ReactNode;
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
  // A Markdown file has its comments on its paragraphs and blocks (MarkdownFileDocument).
  const marks = useMarks({ ...marking, file: kind !== null && kind !== 'markdown' && !children ? marking.file : null });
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
  const body = children ?? (reading.state === 'loading' ? <span className="m-auto p-6"><ThinkingIndicator aria-label={`Loading ${name}…`} /></span>
    : reading.state === 'failed' ? <div className="m-auto p-6"><EmptyState icon={ic(AlertCircle, 22)} title="This file could not load" description={reading.why} action={reading.again ? <Button variant="secondary" size="compact" type="button" onClick={reading.again}>Retry</Button> : undefined} /></div>
    : file && code && (source || kind === 'text') && (file.content.source?.length ?? 0) <= COLOURED_CHARACTERS ? code()
    : file ? <FileView key={uri} file={file} source={source} width={frame.width} marks={marks} onWidth={frame.onWidth} /> : null);
  const inFrame = (more: readonly ViewerMenuItem[], dialogs: ReactNode): ReactNode => <ViewerFrame
    name={name.split('/').at(-1) ?? name}
    detail={uri}
    run={frame.run}
    room={frame.room}
    controls={<>{controls}{both ? <Button variant="ghost" size="compact" type="button" active={source} aria-pressed={source} onClick={() => frame.onSource(!source)}>Source</Button> : null}{marks ? <MarkControls marks={marks} /> : null}</>}
    {...(kind === 'page' && !source && !children ? { width: { value: frame.width, onChange: frame.onWidth } } : {})}
    menu={[...items, ...more]}
    windowUrl={touch ? null : viewWindowUrl(frame.projectId, frame.spaceId, { uri })}
  >{note}{body}{dialogs}</ViewerFrame>;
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
export function DrivePane({ frame, label, reference, content, status, error, onRequest, comments, marking, actions }: {
  frame: PaneFrame;
  label: string;
  reference: ArtifactReference | null;
  content: InspectorArtifactContent | null;
  status: LoadStatus;
  error: string | undefined;
  onRequest(reference: ArtifactReference): void;
  comments: Omit<DriveFileComments, 'file'>;
  marking: Pick<Marking, 'saveCutout' | 'commenting' | 'callouts' | 'onShowVersion'>;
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
    actions={actions ? { reference, handlers: actions } : null}
  />;
}

/** A file a link named, read by its address. `version` is the drive's current hash for it, when the drive lists it, so it
 * is read again once its path gets new bytes. `hash` shows that version of a drive file (the one a ghost read, or a
 * comment is on) and says so. */
export function ResourcePane({ frame, uri, version, hash, marking, onRequest }: {
  frame: PaneFrame;
  uri: string;
  version: string | null;
  hash?: string;
  marking: Pick<Marking, 'saveCutout' | 'commenting' | 'callouts'>;
  onRequest: ((uri: string, signal?: AbortSignal, hash?: string) => Promise<InspectorArtifactContent>) | undefined;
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
  }, [uri, version, attempt]);
  return <FilePane frame={frame} name={uri.replace(/^[a-z-]+:\/\//u, '')} uri={uri} mediaType={null} reading={reading}
    {...(hash === undefined ? {} : { marking: { ...marking, file: { path: uri, hash }, focus: null, onShowVersion: null } })}
    note={hash === undefined ? null : <p role="note" data-drive-version={hash} className="shrink-0 border-b border-border px-4 py-1.5 text-caption text-muted-foreground">Version {hash.replace(/^sha256:/u, '').slice(0, 7)} of this file. There may be a newer one in the drive.</p>} />;
}

/** Repository files whose drawing would miss what lies beside them, or that are read as code: they open as their source. */
const AS_CODE: Partial<Record<FileKind, true>> = { page: true, json: true };

/** A repository file: as it is now, or what changed in it. */
export function RepositoryPane({ frame, path, mode, onMode, file, diff, threads, onSelectThread }: {
  frame: PaneFrame;
  path: string;
  mode: RepositoryMode;
  onMode(mode: RepositoryMode): void;
  /** The file or the change asked for, once read. */
  file: RepositoryFileView | null;
  diff: RepositoryDiffView | null;
  threads: readonly ReviewThreadView[];
  onSelectThread(thread: ReviewThreadView): void;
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
  const uri = `repo://${path.split('/').map(encodeURIComponent).join('/')}`;
  const now = file ? { generation: file.generation, baseCommit: file.commitId, headCommit: file.headCommit, blobId: file.blobId } : null;
  return <FilePane
    frame={frame}
    name={path}
    uri={uri}
    mediaType={mediaType}
    reading={content ? { state: 'ready', content } : { state: 'loading' }}
    sourceFirst={AS_CODE}
    controls={<div className="w-44 min-w-0 shrink"><Select value={mode} onValueChange={(value) => { const next = repositoryModes.find((entry) => entry.id === value); if (next) onMode(next.id); }} size="compact"><SelectTrigger aria-label="Repository view mode" />{selectOptions(repositoryModes.map(({ id, label }) => ({ value: id, label })))}</Select></div>}
    {...(file && now ? { code: () => <PierreViewer path={path} identities={{ base: now, head: now }} patch={repositoryPatch(file)} threads={threads} onSelectThread={onSelectThread} /> } : {})}
  >{diff ? <PierreViewer path={path} identities={diffIdentities(diff, path)} patch={diff.patch} threads={threads} onSelectThread={onSelectThread} /> : undefined}</FilePane>;
}
