// Comments on places of a file: where they are on it, and their words beside it (under it where it is narrow). On a
// picture or a page a click marks a point and a drag an area, in parts of the whole, so a mark stays put however it is
// zoomed, scrolled or sized; item-marks.tsx marks a table's cells, CodeText.tsx lines. The comments are the workspace's
// (comments/CommentLayer.tsx), on one version of one file; a repository file's stay with their lines (standing.ts).
import { Button, Tooltip, useTouchPrimary } from '@gitspace/ui';
import { COMMENT_QUOTE_MAX, commentExcerpt, keepLines, type CommentAnchor, type CommentDocument, type CommentTarget, type KeptLines } from '@gitspace/protocol-runtime/comments';
import { Annotation, X } from '@untitledui/icons';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { anchorLabel, CommentEditorHost, NoteEditor } from '../comments/CommentLayer.js';
import { CommentCards, useAuthor } from '../comments/CommentMargin.js';
import { CommentLayer, type CommentNote } from '../comments/context.js';
import { usePaneActive } from '../pane.js';
import { DRIVE_ENTITY, REPO_ENTITY } from '../comments/document-notes.js';
import { Writing } from '../written-words.js';
import { CalloutList, CalloutMarks, type NumberedCallout } from './callouts.js';
import { MarkZoom } from './mark-zoom.js';
import { placedNotes, type MarkedFile } from './small-marks.js';
import { repositoryVersion, useStanding, type RepositoryFile } from './standing.js';

export type Area = Extract<CommentTarget, { kind: 'area' }>['area'];
/** What a comment can be put on in what is drawn: a place of a picture or web page, a place on the pages of a PDF, a
 * table's cells, the values of a JSON file, a text's lines, the moments of a sound. */
export type Takes = 'places' | 'pages' | 'cells' | 'values' | 'lines' | 'moments';
/** A place marked, the words there, and of a picture a JPEG of what is around it. */
export interface MarkedPlace { target: CommentTarget; quote: string; cutout?(): Promise<Blob | null> }
/** Comments on lines or a version not shown, and how to show them. */
interface NotHere { title: string; groups: readonly { key: string; notes: readonly CommentNote[]; show: { label: string; run(): void } | null }[] }

export interface Marks {
  /** What a place on the file names it by. */
  entity: typeof DRIVE_ENTITY | typeof REPO_ENTITY;
  /** The version shown. */
  hash: string;
  /** The comments on what is shown. */
  here: readonly CommentNote[];
  /** The file's others. */
  elsewhere: readonly CommentNote[];
  notHere: readonly NotHere[];
  shown: boolean;
  /** The column with their words is open: some are shown, or one is being made. */
  open: boolean;
  onShown(shown: boolean): void;
  /** The next click or drag marks a place. */
  placing: boolean;
  onPlacing(placing: boolean): void;
  /** The place marked, on the version it was marked on (`kept`: what its lines read), while its comment is written; its
   * words are kept under `id`. */
  draft: (MarkedPlace & { on: { hash: string; document: CommentDocument; kept: Promise<KeptLines | null> | null }; id: string }) | null;
  onDraft(draft: MarkedPlace | null): void;
  save(note: string): Promise<void>;
  /** The comment looked at. */
  active: string | null;
  onActive(id: string | null): void;
  /** What is drawn takes these; null while nothing drawn takes marks. */
  ready: Takes | null;
  /** Of a recording: the moment it is at, as a place. */
  moment: (() => MarkedPlace) | null;
  onReady(takes: Takes | null, moment?: () => MarkedPlace): void;
  /** What the agent points at in this picture, shown with `explaining`; `lit`: the one looked at. */
  callouts: readonly NumberedCallout[];
  explaining: boolean;
  onExplaining(explaining: boolean): void;
  lit: number | null;
  onLit(n: number | null): void;
}

export const MarksContext = createContext<Marks | null>(null);

const NO_CALLOUTS: readonly NumberedCallout[] = [];
const NO_NOTES: readonly CommentNote[] = [];

/** What a file's comments need: its version shown, the comment a link opened it for, how a picture's cut-out is kept
 * (answers with its address), and how to open another version of it, a drive file's by its hash and a repository file's
 * by its commit; null where the version shown is itself an earlier one. */
export interface Marking {
  file: MarkedFile | RepositoryFile | null;
  focus: { anchor: CommentAnchor; serial: number } | null;
  /** It was opened to be commented on; another number asks again. */
  commenting?: number | null;
  /** What the agent points at in it, where a message showed it. */
  callouts?: readonly NumberedCallout[] | undefined;
  saveCutout: ((picture: Blob) => Promise<string>) | null;
  onShowVersion: ((hash: string) => void) | null;
  /** Those from before comments went with messages, shown with the file's. */
  older?: readonly CommentNote[];
}

/** The comments on a file; null where it takes none. */
export function useMarks({ file, focus, commenting = null, callouts = NO_CALLOUTS, saveCutout, onShowVersion, older = NO_NOTES }: Marking): Marks | null {
  const layer = useContext(CommentLayer);
  const onScreen = usePaneActive();
  const repository = file && 'commit' in file ? file : null;
  const path = file?.path ?? null;
  const hash = file === null ? null : 'commit' in file ? repositoryVersion(file) : file.hash;
  const kind = repository ? 'repo' : 'drive';
  const entity = repository ? REPO_ENTITY : DRIVE_ENTITY;
  const showFile = layer?.showFile;
  useEffect(() => path === null ? undefined : showFile?.(kind, path), [kind, path, showFile]);
  const [shown, setShown] = useState(true);
  const [placing, setPlacing] = useState(false);
  // The place and the words stay while the file is read again: they are on the version they were made on. Once the file
  // is left they wait above the message box (comments/UnfinishedComments.tsx).
  const written = useContext(Writing);
  const [draft, setDraft] = useState<Marks['draft']>(null);
  const drafting = draft?.id ?? null;
  useEffect(() => drafting === null ? undefined : written.onPage(`comment:${drafting}`), [written, drafting]);
  const begin = (next: Marks['draft']): void => {
    if (drafting !== null) for (const box of ['comment', 'cutout']) written.write(`${box}:${drafting}`, null);
    setDraft(next);
  };
  const [chosen, setChosen] = useState<string | null>(null);
  const [ready, setReady] = useState<Takes | null>(null);
  const [moment, setMoment] = useState<Marks['moment']>(null);
  const onReady = useCallback<Marks['onReady']>((takes, now) => { setReady(takes); setMoment(() => now ?? null); }, []);
  const [explaining, setExplaining] = useState(true);
  const [lit, setLit] = useState<number | null>(null);
  // A comment a link named can be read after the file is: it is looked at once it is there, until another is chosen.
  const [wanted, setWanted] = useState<string | null>(null);
  useEffect(() => {
    if (!focus) return;
    setWanted(JSON.stringify(focus.anchor));
    setChosen(null);
    setShown(true);
  }, [focus?.serial]);
  const placed = useMemo(() => [...placedNotes(layer, kind, path), ...older], [layer?.notes, layer?.mode, kind, path, older]);
  const standing = useStanding(repository, placed);
  const onVersion = useMemo(() => placed.filter(({ anchor: { document } }) => document.kind === 'drive' && document.hash === hash), [placed, hash]);
  const here = repository ? standing.here : onVersion;
  // An earlier version shows its own comments only.
  const elsewhere = useMemo(() => !onShowVersion ? [] : repository ? [...standing.other, ...standing.gone] : placed.filter((note) => !onVersion.includes(note)), [placed, onVersion, standing, onShowVersion !== null]);
  // Once what was opened to be commented on is drawn, its place can be marked.
  useEffect(() => { if (commenting !== null && ready !== null) { setPlacing(true); setShown(true); } }, [commenting, ready !== null]);
  const busy = placing || draft !== null;
  useEffect(() => {
    if (!busy || !onScreen) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      begin(null);
      setPlacing(false);
    };
    // Before the viewer hears it, for which Escape leaves the whole window.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [busy, drafting, onScreen]);
  if (!layer || file === null || path === null || hash === null) return null;
  const document: CommentDocument = 'commit' in file ? { kind: 'repo', path, commit: file.commit } : { kind: 'drive', path, hash };
  const mark = (next: MarkedPlace): void => {
    const id = crypto.randomUUID();
    const { target } = next;
    // The picture is cut out once, and kept with the words.
    const picture = next.cutout?.().catch(() => null);
    const kept = repository && target.kind === 'lines' ? repository.read(target.side).then((text) => {
      if (text === null) return null;
      // A release before this one drops a comment with `beside`: it is written once this one has been out.
      const { beside: _, ...lines } = keepLines(text, target.start, target.end);
      return lines;
    }).catch(() => null) : null;
    begin({ ...next, ...(picture ? { cutout: () => picture } : {}), on: { hash, document, kept }, id });
    // What the lines read is kept with the words too.
    void kept?.then((text) => { if (text && target.kind === 'lines') setDraft((current) => current?.id === id ? { ...current, target: { ...target, text } } : current); });
    void picture?.then(async (blob) => {
      if (!blob) return;
      const { promise, resolve } = Promise.withResolvers<void>();
      const reader = new FileReader();
      reader.onloadend = () => resolve();
      reader.readAsDataURL(blob);
      await promise;
      if (typeof reader.result === 'string' && written.isOnPage(`comment:${id}`)) written.write(`cutout:${id}`, reader.result);
    });
  };
  const byVersion = (title: string, notes: readonly CommentNote[]): NotHere => ({
    title,
    groups: Object.entries(Object.groupBy(notes, ({ anchor: { document: on } }) => on.kind === 'drive' ? on.hash : on.kind === 'repo' ? on.commit : '')).map(([version, those]) => ({
      key: version, notes: those ?? [], show: onShowVersion && { label: 'Show that version', run: () => onShowVersion(version) },
    })),
  });
  const notHere = !elsewhere.length ? [] : !repository ? [byVersion('On another version', elsewhere)] : [
    ...standing.other.length ? [{
      title: repository.lines ? 'On lines that didn’t change' : 'On lines before the change',
      groups: [{ key: 'other', notes: standing.other, show: repository.onOther && { label: repository.lines ? 'Show the file' : 'Show the changes', run: repository.onOther } }],
    }] : [],
    ...standing.gone.length ? [byVersion('On an earlier version', standing.gone)] : [],
  ];
  return {
    entity, hash, here, elsewhere, notHere, shown, placing, draft, ready, moment,
    callouts, explaining, onExplaining: setExplaining, lit, onLit: setLit,
    open: placing || draft !== null || (shown && here.length + elsewhere.length > 0) || (explaining && callouts.length > 0),
    onShown: setShown,
    onPlacing: (next) => { setPlacing(next); begin(null); if (next) setShown(true); },
    onDraft: (next) => { if (next) { mark(next); setPlacing(false); } else begin(null); },
    save: async (note) => {
      if (!draft) return;
      const { target, quote, on } = draft;
      // The comment goes without its cut-out when there is none or it can't be kept.
      const picture = await draft.cutout?.().catch(() => null);
      const cutout = picture && saveCutout ? await saveCutout(picture).catch(() => null) : null;
      let place = target.kind === 'area' && cutout ? { ...target, cutout } : target;
      if (place.kind === 'lines' && on.kept) {
        const text = await on.kept;
        if (!text) throw new Error('These lines could not be read just now. Choose them again.');
        place = { ...place, text };
      }
      await layer.stage({ row: entity, document: on.document }, place, commentExcerpt(quote, COMMENT_QUOTE_MAX), note);
    },
    active: chosen ?? placed.find(({ anchor }) => JSON.stringify(anchor) === wanted)?.id ?? null,
    onActive: (id) => { setWanted(null); setChosen(id); },
    onReady,
  };
}

/** The viewer's bar: Comment, and how many comments there are, which shows and hides them. */
export function MarkControls({ marks }: { marks: Marks }) {
  const count = marks.here.length + marks.elsewhere.length;
  const label = `${count} ${count === 1 ? 'comment' : 'comments'}`;
  return <>
    {marks.ready ? <Button variant="ghost" size="compact" type="button" aria-label="Comment" active={marks.placing} aria-pressed={marks.placing} onClick={() => marks.onPlacing(!marks.placing)}>
      <Annotation width={15} height={15} strokeWidth={1.5} /><span className="@max-[440px]:hidden">Comment</span>
    </Button> : null}
    {marks.callouts.length ? <Button variant="ghost" size="compact" type="button" active={marks.explaining} aria-pressed={marks.explaining} onClick={() => marks.onExplaining(!marks.explaining)}>Explained</Button> : null}
    {count ? <Tooltip content={`${marks.shown ? 'Hide' : 'Show'} ${label}`} side="bottom">
      <Button variant="ghost" size="compact" type="button" aria-label={label} active={marks.shown} aria-pressed={marks.shown} onClick={() => marks.onShown(!marks.shown)}>{count}</Button>
    </Tooltip> : null}
  </>;
}

/** How a place is marked, after "Click" or "Tap". */
const HOW: Record<Takes, string> = { places: 'a place, or drag over an area.', pages: 'a place, or drag over an area.', cells: 'a cell, a row’s number or a column’s name.', values: 'a value or its name.', lines: 'a line, or drag over several.', moments: 'the moment.' };

/** The thing itself with the words of its comments beside it, or under it where the viewer is narrow. `what`: what people
 * call it. */
export function Marked({ marks, what, children }: { marks: Marks; what: string; children: ReactNode }) {
  const touch = useTouchPrimary();
  const [host, setHost] = useState<HTMLElement | null>(null);
  const list = useRef<HTMLElement>(null);
  const { here, elsewhere, active, draft, placing, ready, entity, open } = marks;
  const count = here.length + elsewhere.length;
  useEffect(() => {
    if (open && active !== null) list.current?.querySelector(`[data-comment-id="${CSS.escape(active)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, open, count]);
  return <MarksContext.Provider value={marks}><div className="flex min-h-0 min-w-0 flex-1 flex-col @min-[640px]:flex-row">
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
    {open ? <aside ref={list} aria-label="Comments" className="flex max-h-[45%] shrink-0 flex-col gap-3 overflow-y-auto overscroll-contain border-t border-border bg-background p-3 @min-[640px]:max-h-none @min-[640px]:w-72 @min-[640px]:border-l @min-[640px]:border-t-0">
      {placing && ready ? <div className="flex flex-col items-start gap-2">
        <span className="flex w-full items-start gap-2"><p className="min-w-0 flex-1 text-caption text-foreground">{touch ? 'Tap' : 'Click'} {touch && ready === 'lines' ? 'a line.' : HOW[ready]}</p>
          <Button variant="ghost" size="icon-compact" type="button" aria-label="Stop commenting" onClick={() => marks.onPlacing(false)}><X width={14} height={14} strokeWidth={1.5} /></Button></span>
        <Button variant="secondary" size="compact" type="button" onClick={() => marks.onDraft(marks.moment?.() ?? {
          target: ready === 'places' ? { kind: 'area', block: entity, area: { x: 0, y: 0, w: 1, h: 1 } } : { kind: 'entity', ref: entity },
          quote: `The whole ${what}`,
        })}>{marks.moment ? 'This moment' : `The whole ${what}`}</Button>
      </div> : null}
      <div ref={setHost} className={draft ? '' : 'hidden'} />
      {draft && host ? <CommentEditorHost.Provider value={host}><NoteEditor key={draft.id} id={draft.id} on={{ document: draft.on.document, target: draft.target }} quote={draft.quote} at={null}
        label={draft.on.hash !== marks.hash ? `an earlier version of this ${what}`
          : draft.target.kind === 'entity' || (draft.target.kind === 'area' && draft.target.page === undefined && draft.target.seconds === undefined) ? `this ${what}`
          : anchorLabel({ document: draft.on.document, target: draft.target, quote: draft.quote })}
        onSave={marks.save} onClose={() => marks.onDraft(null)} /></CommentEditorHost.Provider> : null}
      {marks.explaining && marks.callouts.length ? <CalloutList callouts={marks.callouts} onLit={marks.onLit} /> : null}
      {marks.shown && here.length ? <CommentCards notes={here} active={active} onActive={marks.onActive} /> : null}
      {marks.shown ? marks.notHere.map(({ title, groups }) => <section key={title} aria-label={title} className="flex flex-col gap-2">
        <h3 className="text-caption font-medium text-muted-foreground">{title}</h3>
        {groups.map(({ key, notes, show }) => <div key={key} className="flex flex-col items-start gap-1.5">
          <div className="w-full"><CommentCards notes={notes} active={active} onActive={marks.onActive} /></div>
          {show ? <Button variant="ghost" size="compact" type="button" onClick={show.run}>{show.label}</Button> : null}
        </div>)}
      </section>) : null}
    </aside> : null}
  </div></MarksContext.Provider>;
}

/** A press this short, in pixels, marks a point. */
const POINT_SLOP = 6;
const part = (value: number): number => Math.round(Math.min(1, Math.max(0, value)) * 10_000) / 10_000;

/** The button of one comment: the initial of who wrote it, full while open, hollow once answered. */
export function MarkButton({ note, author, active, onActive }: { note: CommentNote; author: string; active: boolean; onActive(id: string): void }) {
  const who = useAuthor(note, author);
  const answered = note.replies.length > 0;
  return <button type="button" data-mark={note.id} aria-label={`${who}: ${note.note ?? note.anchor.quote}${answered ? ' · answered' : ''}`} aria-current={active}
    onPointerDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); onActive(note.id); }}
    className={`pointer-events-auto inline-flex size-6 cursor-pointer items-center justify-center rounded-full border-2 text-[11px] font-semibold shadow-surface-2 outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring,#6B97FF)] ${answered ? 'border-orange-600 bg-white text-orange-700' : 'border-white bg-orange-600 text-white'} ${active ? 'ring-2 ring-orange-600' : ''}`}>{who.trim().slice(0, 1).toUpperCase() || '?'}</button>;
}

/** Something at a place: on its point, or inside the corner of its outlined area. */
function Place({ area, zoom, active, children }: { area: Area; zoom: number; active: boolean; children?: ReactNode }) {
  const point = area.w === 0 && area.h === 0;
  return <>
    {point ? null : <span aria-hidden data-mark-area="" className={`absolute border-orange-600 ${active ? 'bg-orange-600/15' : 'bg-orange-600/5'}`}
      style={{ left: `${area.x * 100}%`, top: `${area.y * 100}%`, width: `${area.w * 100}%`, height: `${area.h * 100}%`, borderWidth: 2 / zoom, borderStyle: 'solid' }} />}
    <span className="absolute size-0" style={{ left: `${area.x * 100}%`, top: `${area.y * 100}%`, transform: `scale(${1 / zoom})` }}>
      <span className={`absolute ${point ? '-translate-x-1/2 -translate-y-1/2' : 'left-1 top-1'}`}>{children}</span>
    </span>
  </>;
}

/** The marks over a picture or page, laid over the whole of it. While a place is being marked it takes the pointer, and
 * hands `onWheel` the wheel, which would have scrolled the page. `describe` says what is at a place. `layout`: the width
 * a page is laid out at; marks made at another are not where they were, so they are left out. `page`: the page of a PDF
 * it lies over. Over a video, `seconds`: the moment it is at, which its marks show at, and `moment`: that as a place. */
export function MarkOverlay({ layout, page, seconds, moment, describe, onWheel }: { layout?: number; page?: number; seconds?: number; moment?: () => MarkedPlace; describe(area: Area): Promise<MarkedPlace>; onWheel?(x: number, y: number): void }) {
  const marks = useContext(MarksContext);
  const author = useContext(CommentLayer)?.author ?? 'You';
  const zoom = useContext(MarkZoom);
  const box = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const [drawing, setDrawing] = useState<Area | null>(null);
  const onReady = marks?.onReady;
  useEffect(() => { onReady?.(page === undefined ? 'places' : 'pages', moment); return () => onReady?.(null); }, [onReady, page === undefined, moment]);
  if (!marks) return null;
  const { placing, draft, active } = marks;
  const areaTo = (event: PointerEvent): Area => {
    const rect = box.current?.getBoundingClientRect();
    const from = start.current;
    if (!rect || !from) return { x: 0, y: 0, w: 0, h: 0 };
    const x = part((Math.min(from.x, event.clientX) - rect.left) / rect.width);
    const y = part((Math.min(from.y, event.clientY) - rect.top) / rect.height);
    if (Math.abs(event.clientX - from.x) < POINT_SLOP && Math.abs(event.clientY - from.y) < POINT_SLOP) return { x: part((from.x - rect.left) / rect.width), y: part((from.y - rect.top) / rect.height), w: 0, h: 0 };
    return { x, y, w: part((Math.max(from.x, event.clientX) - rect.left) / rect.width - x), h: part((Math.max(from.y, event.clientY) - rect.top) / rect.height - y) };
  };
  const isHere = (target: Extract<CommentTarget, { kind: 'area' }>): boolean => target.page === page
    && (target.layout === undefined || layout === undefined || target.layout === layout)
    && (seconds === undefined ? target.seconds === undefined : target.seconds !== undefined && Math.abs(target.seconds - seconds) < 1);
  const drafted = draft?.target.kind === 'area' && draft.on.hash === marks.hash && isHere(draft.target) ? draft.target.area : null;
  return <div ref={box} data-mark-overlay={placing ? 'placing' : ''} className={`absolute inset-0 ${placing ? 'pointer-events-auto cursor-crosshair touch-none' : 'pointer-events-none'}`}
    onWheel={onWheel ? (event) => onWheel(event.deltaX, event.deltaY) : undefined}
    onPointerDown={placing ? (event) => {
      if (event.button !== 0 || start.current) return;
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      start.current = { x: event.clientX, y: event.clientY, id: event.pointerId };
      setDrawing(areaTo(event));
    } : undefined}
    onPointerMove={(event) => { if (start.current?.id === event.pointerId) setDrawing(areaTo(event)); }}
    onPointerCancel={() => { start.current = null; setDrawing(null); }}
    onPointerUp={(event) => {
      if (start.current?.id !== event.pointerId) return;
      const area = areaTo(event);
      start.current = null;
      void describe(area).then((place) => { setDrawing(null); marks.onDraft(place); });
    }}>
    {marks.explaining && page === undefined && seconds === undefined ? <CalloutMarks callouts={marks.callouts} zoom={zoom} lit={marks.lit} /> : null}
    {marks.shown ? marks.here.map((note) => {
      const { target } = note.anchor;
      if (target.kind !== 'area' || !isHere(target)) return null;
      return <Place key={note.id} area={target.area} zoom={zoom} active={note.id === active}><MarkButton note={note} author={author} active={note.id === active} onActive={marks.onActive} /></Place>;
    }) : null}
    {drawing ?? drafted ? <Place area={drawing ?? drafted ?? { x: 0, y: 0, w: 0, h: 0 }} zoom={zoom} active><span aria-hidden className="block size-4 rounded-full border-2 border-white bg-orange-600 shadow-surface-2" /></Place> : null}
  </div>;
}

/** The place looked at, for a page to be laid out as it was and scroll to it. */
export function useActivePlace(): Extract<CommentTarget, { kind: 'area' }> | null {
  const marks = useContext(MarksContext);
  const target = marks?.here.find(({ id }) => id === marks.active)?.anchor.target;
  return target?.kind === 'area' ? target : null;
}

/** A cut-out shows at least this much of the picture's own pixels, and is at most `CUTOUT_MAX` wide or high. */
const CUTOUT_MIN = 360;
const CUTOUT_MARGIN = 60;
const CUTOUT_MAX = 900;

/** A JPEG of what is around `area` of a picture or a drawn page; null where the browser won't give its pixels. */
export async function cutoutOf(image: HTMLImageElement | HTMLCanvasElement | HTMLVideoElement, area: Area): Promise<Blob | null> {
  const [width, height] = image instanceof HTMLImageElement ? [image.naturalWidth, image.naturalHeight] : image instanceof HTMLVideoElement ? [image.videoWidth, image.videoHeight] : [image.width, image.height];
  const across = Math.min(width, Math.max(CUTOUT_MIN, area.w * width + 2 * CUTOUT_MARGIN));
  const down = Math.min(height, Math.max(CUTOUT_MIN, area.h * height + 2 * CUTOUT_MARGIN));
  const left = Math.min(width - across, Math.max(0, (area.x + area.w / 2) * width - across / 2));
  const top = Math.min(height - down, Math.max(0, (area.y + area.h / 2) * height - down / 2));
  const scale = Math.min(1, CUTOUT_MAX / Math.max(across, down));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(across * scale);
  canvas.height = Math.round(down * scale);
  const drawing = canvas.getContext('2d');
  if (!drawing || !canvas.width || !canvas.height) return null;
  drawing.fillStyle = '#fff';
  drawing.fillRect(0, 0, canvas.width, canvas.height);
  drawing.drawImage(image, left, top, across, down, 0, 0, canvas.width, canvas.height);
  const { promise, resolve } = Promise.withResolvers<Blob | null>();
  canvas.toBlob(resolve, 'image/jpeg', 0.85);
  return promise;
}
