// A PDF as its pages, one under the other, drawn by pdf.js rather than by the browser's own viewer, which some browsers
// and every phone leave out. A page is drawn when it comes near and let go when it is far, so a long file stays light;
// its text can be selected and found. Only the parts of the file a page needs are fetched.
import { ThinkingIndicator } from '@gitspace/ui';
import { getDocument, GlobalWorkerOptions, TextLayer, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useBoxSize } from '../use-box-size.js';
import { DRIVE_ENTITY } from '../comments/document-notes.js';
import { cutoutOf, MarkOverlay, useActivePlace, type Area } from './marks.js';
import './pdf-text.css';

GlobalWorkerOptions.workerSrc = workerUrl;

/** A page is never drawn wider than this, however wide the room. */
const MAX_WIDTH = 1100;
/** How far outside the view a page is drawn already. */
const NEAR = '1200px 0px';

type Read = { state: 'loading' } | { state: 'ready'; pdf: PDFDocumentProxy; ratio: number } | { state: 'failed'; locked: boolean };

/** `cannot`: what shows for a file that cannot be read, saying why. */
export function PdfPages({ url, name, cannot }: { url: string; name: string; cannot(why: string): ReactNode }) {
  const [read, setRead] = useState<Read>({ state: 'loading' });
  const scroller = useRef<HTMLDivElement>(null);
  const room = useBoxSize(scroller);
  useEffect(() => {
    let current = true;
    setRead({ state: 'loading' });
    const task = getDocument({ url, disableAutoFetch: true });
    void (async () => {
      try {
        const pdf = await task.promise;
        const { width, height } = (await pdf.getPage(1)).getViewport({ scale: 1 });
        if (current) setRead({ state: 'ready', pdf, ratio: height / width });
      } catch (error) {
        if (current) setRead({ state: 'failed', locked: error instanceof Error && error.name === 'PasswordException' });
      }
    })();
    return () => { current = false; void task.destroy(); };
  }, [url]);
  if (read.state === 'failed') return <>{cannot(read.locked ? 'This PDF asks for a password.' : 'This PDF can’t be read. It may be damaged.')}</>;
  const width = room ? Math.min(MAX_WIDTH, room.width) : 0;
  return <div ref={scroller} tabIndex={0} role="region" aria-label={read.state === 'ready' ? `${name}, ${read.pdf.numPages} ${read.pdf.numPages === 1 ? 'page' : 'pages'}` : name} className="flex min-h-0 flex-1 flex-col items-center gap-3 overflow-auto bg-surface-3 p-3">
    {read.state === 'loading' ? <span className="m-auto"><ThinkingIndicator aria-label={`Loading ${name}…`} /></span>
      : width ? Array.from({ length: read.pdf.numPages }, (_, index) => <PdfPage key={index} pdf={read.pdf} number={index + 1} width={width} ratio={read.ratio} />) : null}
  </div>;
}

/** `ratio`: the first page's shape, which the page has until its own is known. */
function PdfPage({ pdf, number, width, ratio }: { pdf: PDFDocumentProxy; number: number; width: number; ratio: number }) {
  const holder = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [page, setPage] = useState<PDFPageProxy | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!holder.current) return;
    const observer = new IntersectionObserver(([entry]) => { if (entry) setNear(entry.isIntersecting); }, { rootMargin: NEAR });
    observer.observe(holder.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!near || page) return;
    let current = true;
    pdf.getPage(number).then((next) => { if (current) setPage(next); }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [near, page, pdf, number]);
  const natural = page?.getViewport({ scale: 1 });
  const scale = natural ? width / natural.width : 1;
  useEffect(() => {
    if (!near || !page || !canvas.current || !text.current) return;
    const surface = canvas.current, layer = text.current;
    const viewport = page.getViewport({ scale });
    const sharp = window.devicePixelRatio || 1;
    surface.width = Math.floor(viewport.width * sharp);
    surface.height = Math.floor(viewport.height * sharp);
    const drawing = page.render({ canvas: surface, viewport, transform: sharp === 1 ? undefined : [sharp, 0, 0, sharp, 0, 0] });
    drawing.promise.catch((error: unknown) => { if (!(error instanceof Error && error.name === 'RenderingCancelledException')) setFailed(true); });
    const words = new TextLayer({ textContentSource: page.streamTextContent(), container: layer, viewport });
    // A page drawn again, or let go, cancels its words; the picture stands without them.
    words.render().catch(() => undefined);
    return () => {
      drawing.cancel();
      words.cancel();
      layer.replaceChildren();
      surface.width = 0;
      surface.height = 0;
    };
  }, [near, page, scale]);
  // The page of the comment looked at comes into view, at its place.
  const place = useActivePlace();
  const placed = place?.page === number ? JSON.stringify(place) : null;
  useEffect(() => { if (placed) holder.current?.querySelector('[data-mark][aria-current="true"]')?.scrollIntoView({ block: 'center', inline: 'nearest' }); }, [placed]);
  const textScale: Readonly<Record<string, number>> = { '--total-scale-factor': scale };
  return <div ref={holder} data-pdf-page={number} className="relative shrink-0 bg-white shadow-surface-1" style={{ ...textScale, width, height: natural ? natural.height * scale : width * ratio }}>
    {failed ? <p role="alert" className="p-6 text-center text-caption text-neutral-600">Page {number} can’t be drawn.</p>
      : near ? <><canvas ref={canvas} aria-label={`Page ${number}`} role="img" className="block size-full" /><div ref={text} className="pdf-text isolate" /></> : null}
    <MarkOverlay page={number} describe={async (area) => ({
      target: { kind: 'area', block: DRIVE_ENTITY, area, page: number },
      quote: text.current && holder.current ? wordsAt(text.current, holder.current.getBoundingClientRect(), area) || `Page ${number}` : `Page ${number}`,
      cutout: async () => canvas.current && cutoutOf(canvas.current, area),
    })} />
  </div>;
}

/** Words further than this from a point, in pixels, are not what it is about. */
const WORDS_NEAR = 60;
/** The words of a page's text layer in `area` of `page`, or the nearest to it. */
function wordsAt(layer: HTMLElement, page: DOMRect, area: Area): string {
  const left = page.left + area.x * page.width, top = page.top + area.y * page.height;
  const right = left + area.w * page.width, bottom = top + area.h * page.height;
  const inside: string[] = [];
  let nearest = '';
  let least = WORDS_NEAR;
  for (const span of layer.querySelectorAll('span:not(.markedContent)')) {
    const words = span.textContent?.trim();
    if (!words) continue;
    const at = span.getBoundingClientRect();
    const away = Math.hypot(Math.max(at.left - right, 0, left - at.right), Math.max(at.top - bottom, 0, top - at.bottom));
    if (away === 0) inside.push(words);
    if (away < least) { least = away; nearest = words; }
  }
  return inside.join(' ') || nearest;
}
