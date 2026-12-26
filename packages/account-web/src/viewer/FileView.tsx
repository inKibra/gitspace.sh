// One file as people want to see it: a page as a page, a table as a table, a picture at its size. The parts that are heavy
// load with the first file that needs them. What cannot be shown says why, with the file to download.
import type { CommentAnchor } from '@gitspace/protocol-runtime/comments';
import { RESOURCE_TEXT_PREVIEW_BYTES } from '@gitspace/protocol/resource-uri';
import { ThinkingIndicator } from '@gitspace/ui';
import { File02 } from '@untitledui/icons';
import { lazy, Suspense, useState, type ReactNode } from 'react';
import { EmptyState } from '../GitSpaceShell.js';
import { PierreViewer, repositoryPatch } from '../inspector/FilesSurface.js';
import { ic, type InspectorArtifactContent } from '../inspector/inspector-shared.js';
import { PartBoundary } from '../on-demand.js';
import type { FileKind } from './file-kind.js';
import { PageStage, SealedPage } from './PageStage.js';
import { PanZoom } from './PanZoom.js';
import type { PageWidth } from './ViewerFrame.js';

const PdfPages = lazy(async () => ({ default: (await import('./PdfPages.js')).PdfPages }));
const TableView = lazy(async () => ({ default: (await import('./TableView.js')).TableView }));
const JsonTree = lazy(async () => ({ default: (await import('./JsonTree.js')).JsonTree }));
const DrawingView = lazy(async () => ({ default: (await import('./DrawingView.js')).DrawingView }));
const MarkdownFileDocument = lazy(async () => ({ default: (await import('../inspector/MarkdownFileDocument.js')).MarkdownFileDocument }));

/** Text longer than this shows without its colours, which take the browser seconds. */
export const COLOURED_CHARACTERS = 300_000;

/** A drive file's comments: the version shown, how to read an earlier one by hash, and the comment to scroll to. */
export interface DriveFileComments {
  file: { path: string; hash: string };
  readVersion(hash: string): Promise<string | null>;
  focus: { anchor: CommentAnchor; serial: number } | null;
}
export interface ViewedFile {
  name: string;
  /** Its address (`drive://…`, `repo://…`): links and images relative to it name the files beside it. */
  uri: string;
  kind: FileKind;
  content: InspectorArtifactContent;
  /** Set for a drive file: a Markdown file then takes comments. */
  comments: DriveFileComments | null;
}

/** Nothing to see: what it is and why, with the file itself where there is one. */
function CannotShow({ title, why, file }: { title: string; why: string; file: ViewedFile }) {
  const url = file.content.downloadUrl ?? (file.content.previewUrl || null);
  const name = file.name.split('/').at(-1);
  return <div className="m-auto p-6"><EmptyState icon={ic(File02, 22)} title={title} description={why} action={url ? <a href={url} download={name} className="text-body text-primary underline">Download {name}</a> : undefined} /></div>;
}

function SourceText({ name, text }: { name: string; text: string }) {
  if (!text.trim()) return <p className="p-6 text-center text-caption text-muted-foreground">This file is empty.</p>;
  if (text.length > COLOURED_CHARACTERS) return <pre tabIndex={0} aria-label={`Source of ${name}`} className="min-h-0 flex-1 overflow-auto p-4 font-mono text-caption text-foreground">{text}</pre>;
  return <PierreViewer path={name} patch={repositoryPatch({ path: name, content: text })} />;
}

/** A picture, video or sound. One the browser cannot show or play says so. */
function Media({ file, kind }: { file: ViewedFile; kind: 'picture' | 'video' | 'sound' }) {
  const [failed, setFailed] = useState(false);
  const { name, content: { previewUrl: url } } = file;
  if (failed) return <CannotShow title="This file can’t be shown" why="It may be damaged, or of a kind this browser doesn’t know." file={file} />;
  switch (kind) {
    case 'picture': return <div className="flex min-h-0 flex-1 flex-col p-3"><PanZoom label={name} maxFit={1}><img src={url} alt={name} draggable={false} onError={() => setFailed(true)} className="block max-w-none" /></PanZoom></div>;
    case 'video': return <div className="flex min-h-0 flex-1 items-center justify-center p-3"><video controls playsInline preload="metadata" src={url} aria-label={name} onError={() => setFailed(true)} className="max-h-full w-full rounded-lg bg-black object-contain" /></div>;
    case 'sound': return <div className="flex min-h-0 flex-1 items-center justify-center p-4"><audio controls preload="metadata" src={url} aria-label={name} onError={() => setFailed(true)} className="w-full max-w-3xl" /></div>;
  }
}

function Drawn({ file, width }: { file: ViewedFile; width: PageWidth }) {
  const { content, kind, name, comments } = file;
  if (kind === 'picture' || kind === 'video' || kind === 'sound') return <Media key={content.previewUrl} file={file} kind={kind} />;
  if (kind === 'pdf') return <PdfPages url={content.previewUrl} name={name} cannot={(why) => <CannotShow title="Can’t show this PDF" why={why} file={file} />} />;
  const text = content.source;
  if (kind === 'other' || text === null) return <CannotShow title="No view for this kind of file" why="Download it to open it on your computer." file={file} />;
  switch (kind) {
    case 'page': return <PageStage width={width}>{(style) => <SealedPage html={text} title={name} style={style} className="bg-white" />}</PageStage>;
    case 'markdown': return <MarkdownFileDocument markdown={text} documentUrl={file.uri} file={comments?.file ?? null} readVersion={comments?.readVersion} focus={comments?.focus ?? null} />;
    case 'table': return <TableView text={text} name={name} />;
    case 'json': return <JsonTree text={text} fallback={<SourceText name={name} text={text} />} />;
    case 'drawing': return <DrawingView source={text} name={name} />;
    case 'text': return <SourceText name={name} text={text} />;
  }
}

/** `source`: as its source rather than drawn. */
export function FileView({ file, source, width }: { file: ViewedFile; source: boolean; width: PageWidth }) {
  const { content, name } = file;
  if (content.oversized) return <CannotShow title="Too large to show" why={`Text over ${RESOURCE_TEXT_PREVIEW_BYTES / 1024 / 1024} MB opens as a download.`} file={file} />;
  if (source && content.source !== null) return <SourceText name={name} text={content.source} />;
  return <PartBoundary what="This file"><Suspense fallback={<span className="m-auto p-6"><ThinkingIndicator aria-label={`Loading ${name}…`} /></span>}><Drawn file={file} width={width} /></Suspense></PartBoundary>;
}
