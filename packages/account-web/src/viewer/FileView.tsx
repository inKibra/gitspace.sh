// One file as people want to see it: a page as a page, a table as a table, a picture at its size. The parts that are heavy
// load with the first file that needs them. What cannot be shown says why, with the file to download.
import type { CommentAnchor } from '@gitspace/protocol-runtime/comments';
import { RESOURCE_TEXT_PREVIEW_BYTES } from '@gitspace/protocol/resource-uri';
import { ThinkingIndicator } from '@gitspace/ui';
import { File02 } from '@untitledui/icons';
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DRIVE_ENTITY } from '../comments/document-notes.js';
import { EmptyState } from '../GitSpaceShell.js';
import { PierreViewer, repositoryPatch } from '../inspector/FilesSurface.js';
import { ic, type InspectorArtifactContent } from '../inspector/inspector-shared.js';
import { PartBoundary } from '../on-demand.js';
import type { FileKind } from './file-kind.js';
import { LAYOUT, PageStage, SealedPage } from './PageStage.js';
import { cutoutOf, Marked, MarkOverlay, useActivePlace, type Marks } from './marks.js';
import { MarkZoom } from './mark-zoom.js';
import { markable, usePage } from './page-marks.js';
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

/** A picture, video or sound; `marked`: a picture whose places can be commented on. One the browser cannot show or play
 * says so. */
function Media({ file, kind, marked }: { file: ViewedFile; kind: 'picture' | 'video' | 'sound'; marked: boolean }) {
  const [failed, setFailed] = useState(false);
  const image = useRef<HTMLImageElement>(null);
  const { name, content: { previewUrl: url } } = file;
  if (failed) return <CannotShow title="This file can’t be shown" why="It may be damaged, or of a kind this browser doesn’t know." file={file} />;
  switch (kind) {
    case 'picture': return <div className="flex min-h-0 flex-1 flex-col p-3"><PanZoom label={name} maxFit={1}><div className="relative">
      <img ref={image} src={url} alt={name} draggable={false} onError={() => setFailed(true)} className="block max-w-none" />
      {marked ? <MarkOverlay describe={async (area) => ({ target: { kind: 'area', block: DRIVE_ENTITY, area }, quote: name.split('/').at(-1) ?? name, cutout: async () => image.current && cutoutOf(image.current, area) })} /> : null}
    </div></PanZoom></div>;
    case 'video': return <div className="flex min-h-0 flex-1 items-center justify-center p-3"><video controls playsInline preload="metadata" src={url} aria-label={name} onError={() => setFailed(true)} className="max-h-full w-full rounded-lg bg-black object-contain" /></div>;
    case 'sound': return <div className="flex min-h-0 flex-1 items-center justify-center p-4"><audio controls preload="metadata" src={url} aria-label={name} onError={() => setFailed(true)} className="w-full max-w-3xl" /></div>;
  }
}

/** The kinds that take comments on places, and what people call them. */
export const TAKES_MARKS: Partial<Record<FileKind, string>> = { picture: 'picture', page: 'page', table: 'table' };

/** A page whose places can be commented on: the marks lie over it and move as it scrolls. With them it is laid out at
 * `exact`ly its width, so that a place is the same on every screen. */
function MarkedPage({ html, title, width, exact, onWidth }: { html: string; title: string; width: PageWidth; exact: boolean; onWidth?(width: PageWidth): void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const document = useMemo(() => markable(html), [html]);
  const { view, words, scroll, show } = usePage(frame);
  const place = useActivePlace();
  // The same place read again is not another one: the page stays where its reader took it.
  const placed = JSON.stringify(place);
  useEffect(() => {
    if (place?.layout === LAYOUT.phone && width !== 'phone') onWidth?.('phone');
    else if (place?.layout === LAYOUT.computer && width !== 'computer') onWidth?.('computer');
  }, [placed]);
  useEffect(() => {
    if (place && view && (place.layout === undefined || place.layout === LAYOUT[width])) show((place.area.x + place.area.w / 2) * view.width, place.area.y * view.height);
  }, [placed, view === null, view?.width]);
  return <PageStage width={width} exact={exact}>{(style, scale) => <>
    <SealedPage frame={frame} html={document} title={title} style={style} className="bg-white" />
    {view ? <div className="pointer-events-none absolute left-0 top-0 overflow-hidden" style={style}>
      <div className="absolute" style={{ left: -view.x, top: -view.y, width: view.width, height: view.height }}><MarkZoom.Provider value={scale}>
        <MarkOverlay layout={LAYOUT[width]} onWheel={(x, y) => scroll(x / scale, y / scale)}
          describe={async (area) => ({ target: { kind: 'area', block: DRIVE_ENTITY, area, layout: LAYOUT[width] }, quote: await words((area.x + area.w / 2) * view.width, (area.y + area.h / 2) * view.height) || 'This page' })} />
      </MarkZoom.Provider></div>
    </div> : null}
  </>}</PageStage>;
}

function Drawn({ file, width, marks, onWidth }: { file: ViewedFile; width: PageWidth; marks: Marks | null; onWidth?(width: PageWidth): void }) {
  const { content, kind, name, comments } = file;
  if (kind === 'picture' || kind === 'video' || kind === 'sound') return <Media key={content.previewUrl} file={file} kind={kind} marked={marks !== null} />;
  if (kind === 'pdf') return <PdfPages url={content.previewUrl} name={name} cannot={(why) => <CannotShow title="Can’t show this PDF" why={why} file={file} />} />;
  const text = content.source;
  if (kind === 'other' || text === null) return <CannotShow title="No view for this kind of file" why="Download it to open it on your computer." file={file} />;
  switch (kind) {
    case 'page': return marks ? <MarkedPage html={text} title={name} width={width} exact={marks.open} {...(onWidth ? { onWidth } : {})} />
      : <PageStage width={width}>{(style) => <SealedPage html={text} title={name} style={style} className="bg-white" />}</PageStage>;
    case 'markdown': return <MarkdownFileDocument markdown={text} documentUrl={file.uri} file={comments?.file ?? null} readVersion={comments?.readVersion} focus={comments?.focus ?? null} />;
    case 'table': return <TableView text={text} name={name} />;
    case 'json': return <JsonTree text={text} fallback={<SourceText name={name} text={text} />} />;
    case 'drawing': return <DrawingView source={text} name={name} />;
    case 'text': return <SourceText name={name} text={text} />;
  }
}

/** `source`: as its source rather than drawn. `marks`: the comments on places of it (`TAKES_MARKS`), beside it. `onWidth`
 * shows a page as on the other device, where the comment looked at was made. */
export function FileView({ file, source, width, marks = null, onWidth }: { file: ViewedFile; source: boolean; width: PageWidth; marks?: Marks | null; onWidth?(width: PageWidth): void }) {
  const { content, kind, name } = file;
  if (content.oversized) return <CannotShow title="Too large to show" why={`Text over ${RESOURCE_TEXT_PREVIEW_BYTES / 1024 / 1024} MB opens as a download.`} file={file} />;
  if (source && content.source !== null) return <SourceText name={name} text={content.source} />;
  const drawn = <PartBoundary what="This file"><Suspense fallback={<span className="m-auto p-6"><ThinkingIndicator aria-label={`Loading ${name}…`} /></span>}><Drawn file={file} width={width} marks={marks} {...(onWidth ? { onWidth } : {})} /></Suspense></PartBoundary>;
  return marks ? <Marked marks={marks} what={TAKES_MARKS[kind] ?? 'file'}>{drawn}</Marked> : drawn;
}
