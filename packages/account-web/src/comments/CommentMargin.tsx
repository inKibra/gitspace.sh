// A document's comments in a margin beside its column (the chat's, the Goal's, a Review Guide's), Google Docs style:
// each comment is a compact pill at the height of what it is about, comments anchored close together share one stacked
// marker, and none overlap (a pill is pushed down below the one above, as close to its anchor as it fits). Hovering or
// clicking a commented passage, item or tool row opens its comment, and hovering a comment lights what it is about. A
// staged comment is edited or removed in its opened card; a sent one is read-only, with the agent's reply under it. A
// workspace note is a violet pill whose opened card is the note's own, with its thread (notes.tsx).
//
// The column stands in the middle of the page, over the message box, and the margin hangs in the free space right of it.
// Where that is too narrow, the column gives way by what is missing, once there are comments. Where column and margin
// don't fit beside each other (a narrow window, the Inspector open) a 28 px strip right of the column is kept instead,
// and the comments are dots at its right edge, each opening its comments beside its anchor. A line of the Inbox has no
// margin at all: there each comment's card stands in the text, under what it is on. The
// comment icons of paragraphs, items and tool rows go in the gutter right of the column (CommentLayer.tsx), never over
// the text: the gap before the margin, or the strip's left part. The margin also paints the passages the comments quote
// (CSS Custom Highlight API) and marks the paragraphs commented as a whole.
import { Badge, Button, useShape } from '@gitspace/ui';
import { commentExcerpt } from '@gitspace/protocol-runtime/comments';
import { Edit02, Lock01, Trash01 } from '@untitledui/icons';
import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { anchorLabel, locateAnchor } from './CommentLayer.js';
import { CommentLayer, type CommentNote } from './context.js';
import { NoteCard } from '../note-card.js';
import { WorkspaceNotes } from '../notes-context.js';
import { usePaneActive } from '../pane.js';
import { formatRelativeTime } from '../relative-time.js';
import { useWritten } from '../written-words.js';

/** Width of the margin column and its gap from the column; the gap holds the comment icons. */
const MARGIN_WIDTH = 244;
const MARGIN_GAP = 28;
/** Anchors this close (px, from the first of a run) share one stacked marker. */
const GROUP_GAP = 40;
/** Space between margin cards, and between edge dots. */
const CARD_GAP = 6;
const DOT_GAP = 14;
/** Where the margin does not fit: the strip right of the column for the comment icons (its left part) and the edge
 * dots (its right `DOT_STRIP`). */
const EDGE_GUTTER = 28;
const DOT_STRIP = 12;
const PILL_HEIGHT = 30;

interface Group { key: string; notes: CommentNote[]; anchorTop: number }
interface Found { element: Element; range: Range | null; whole: Element | null }

/** Runs of anchors close together, in order down the page. */
function groupsOf(notes: readonly CommentNote[], tops: ReadonlyMap<string, number>): Group[] {
  const groups: Group[] = [];
  for (const note of [...notes].sort((a, b) => (tops.get(a.id) ?? 0) - (tops.get(b.id) ?? 0))) {
    const top = tops.get(note.id);
    if (top === undefined) continue;
    const last = groups.at(-1);
    if (last && top - last.anchorTop < GROUP_GAP) last.notes.push(note);
    else groups.push({ key: note.id, notes: [note], anchorTop: top });
  }
  return groups;
}

/** Each group's top: at its anchor, or pushed below the one above. */
function stack(groups: readonly Group[], heights: ReadonlyMap<string, number>, gap: number, fallback: number): number[] {
  let bottom = Number.NEGATIVE_INFINITY;
  return groups.map((group) => {
    const top = Math.max(group.anchorTop, bottom + gap);
    bottom = top + (heights.get(group.key) ?? fallback);
    return top;
  });
}

const painted = new Map<string, Record<CommentNote['state'] | 'active', Range[]>>();

function paint(): void {
  if (typeof CSS === 'undefined' || !('highlights' in CSS) || typeof Highlight === 'undefined') return;
  const all = [...painted.values()];
  CSS.highlights.set('gitspace-comment-staged', new Highlight(...all.flatMap((entry) => entry.staged)));
  CSS.highlights.set('gitspace-comment-sent', new Highlight(...all.flatMap((entry) => entry.sent)));
  CSS.highlights.set('gitspace-comment-note', new Highlight(...all.flatMap((entry) => entry.note)));
  CSS.highlights.set('gitspace-comment-active', new Highlight(...all.flatMap((entry) => entry.active)));
}

/** A margin entry's colour: amber while staged, violet for a workspace note, grey once sent. */
const STATE_COLOR: Record<CommentNote['state'], 'amber' | 'violet' | 'gray'> = { staged: 'amber', note: 'violet', sent: 'gray' };

/** Who wrote a margin entry: You for the viewer, `author` for a comment that doesn't name its writer. */
export function useAuthor(note: CommentNote, author: string): string {
  const notes = useContext(WorkspaceNotes);
  if (note.state !== 'note' || !notes) return note.by === undefined ? author : note.by === notes?.myName ? 'You' : note.by;
  const writer = notes.notes.find((each) => each.noteId === note.id)?.author;
  return writer === undefined ? author : writer === notes.me ? 'You' : notes.nameOf(writer);
}

function Initial({ name }: { name: string }) {
  return <span aria-hidden className="flex size-5 shrink-0 items-center justify-center rounded-full bg-surface-3 text-[10px] font-semibold text-foreground ring-2 ring-background">{name.trim().slice(0, 1).toUpperCase() || '?'}</span>;
}

/** What a comment's pill says first: its note, or what it is on while its message is not loaded. */
function firstLine(note: CommentNote): string {
  return note.note ?? note.anchor.quote ?? anchorLabel(note.anchor);
}

/** A comment collapsed: who, its first line, its state, and the agent's reply under a sent one. */
function Pill({ note, author, onOpen, onHover }: { note: CommentNote; author: string; onOpen(): void; onHover(on: boolean): void }) {
  const shape = useShape();
  const who = useAuthor(note, author);
  const reply = note.replies.find((each) => each.text !== null)?.text ?? null;
  return <button type="button" data-comment-pill={note.state} data-comment-id={note.id} aria-label={`${note.state === 'note' ? `Note from ${who}` : 'Comment'}: ${commentExcerpt(firstLine(note), 60)} · ${note.state}`}
    onClick={onOpen} onMouseEnter={() => onHover(true)} onMouseLeave={() => onHover(false)}
    className={`${shape.container} flex w-full min-w-0 flex-col gap-1 border border-border bg-background px-1.5 py-1 text-left shadow-surface-1 transition-colors hover:bg-surface-1`}>
    <span className="flex min-h-5 w-full min-w-0 items-center gap-1.5">
      <Initial name={who} />
      <span className="min-w-0 flex-1 truncate text-caption text-foreground">{firstLine(note)}</span>
      {note.state === 'sent' ? <Lock01 width={11} height={11} className="shrink-0 text-muted-foreground" /> : null}
      <Badge size="compact" variant="dot" color={STATE_COLOR[note.state]}>{note.state}</Badge>
    </span>
    {note.replies.length ? <span data-comment-reply-line="" className="flex min-w-0 items-center gap-1 pl-6 text-[11px] text-muted-foreground"><span className="shrink-0 font-medium text-foreground">Agent</span><span className="min-w-0 truncate">{reply ? commentExcerpt(reply, 80) : 'replied'}</span></span> : null}
  </button>;
}

/** A workspace note opened in the margin: its card, with its thread and the viewer's actions (notes.tsx). */
function NoteMarginCard({ id, onHover }: { id: string; onHover(on: boolean): void }) {
  const note = useContext(WorkspaceNotes)?.notes.find((each) => each.noteId === id);
  return note ? <div data-comment-card="note" data-comment-id={id} onMouseEnter={() => onHover(true)} onMouseLeave={() => onHover(false)}><NoteCard note={note} /></div> : null;
}

/** A margin entry opened: a workspace note's card, else the comment's. */
function Card({ note, author, onHover, onClose }: { note: CommentNote; author: string; onHover(on: boolean): void; onClose(): void }) {
  if (note.state === 'note') return <NoteMarginCard id={note.id} onHover={onHover} />;
  return <CommentCard note={note} author={author} onHover={onHover} onClose={onClose} />;
}

/** A comment opened: the full note, editable and removable while staged; a sent one locked, with the agent's replies. */
function CommentCard({ note, author, onHover, onClose }: { note: CommentNote; author: string; onHover(on: boolean): void; onClose(): void }) {
  const shape = useShape();
  const layer = useContext(CommentLayer);
  const who = useAuthor(note, author);
  const sent = note.state === 'sent';
  const [changed, setDraft] = useWritten(`edit:${note.id}`);
  const draft = sent ? null : changed;
  const [error, setError] = useState<string | null>(null);
  const act = (operation: Promise<void>, after: () => void): void => {
    setError(null);
    operation.then(after, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)));
  };
  const save = (): void => { if (draft?.trim() && layer) act(layer.edit(note.id, draft.trim()), () => setDraft(null)); };
  return <article data-comment-card={note.state} data-comment-id={note.id} aria-label={sent ? 'Sent comment' : 'Comment in your message'} onMouseEnter={() => onHover(true)} onMouseLeave={() => onHover(false)}
    className={`${shape.container} flex min-w-0 flex-col gap-1.5 border border-border border-l-2 bg-background p-2 shadow-surface-2`}
    style={{ borderLeftColor: sent ? 'var(--border)' : 'var(--color-amber-500, #f59e0b)' }}>
    <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
      <Initial name={who} />
      <span className="min-w-0 flex-1 truncate">{anchorLabel(note.anchor)}</span>
      {note.written !== undefined ? <time dateTime={note.written} className="shrink-0">Older · {formatRelativeTime(new Date(note.written))}</time>
        : !sent ? <Badge size="compact" variant="dot" color="amber">staged</Badge>
        : note.replies.length ? <Badge size="compact" variant="dot" color="green">answered</Badge>
        : <Badge size="compact" variant="dot" color="gray"><Lock01 width={10} height={10} />sent</Badge>}
      {!sent && draft === null ? <>
        <button type="button" aria-label="Edit comment" className="rounded p-0.5 hover:bg-surface-2 hover:text-foreground" onClick={() => setDraft(note.note ?? '')}><Edit02 width={12} height={12} /></button>
        <button type="button" aria-label="Remove comment" className="rounded p-0.5 hover:bg-surface-2 hover:text-foreground" onClick={() => { if (layer) act(layer.remove(note.id), onClose); }}><Trash01 width={12} height={12} /></button>
      </> : null}
    </span>
    {note.anchor.quote ? <span className="truncate border-l-2 border-border pl-1.5 text-[11px] italic text-muted-foreground">{commentExcerpt(note.anchor.quote, 90)}</span> : null}
    {note.part ? <span data-comment-part="" className="text-[11px] text-muted-foreground">Part of it changed</span> : null}
    {draft === null ? <p className="whitespace-pre-wrap text-caption text-foreground [overflow-wrap:anywhere]">{note.note ?? 'Sent with your message.'}</p> : <>
      {/* FLUID-GAP: multi-line textarea — the registry has no textarea field. */}
      <textarea aria-label="Your comment" rows={3} value={draft} autoFocus onChange={(event) => setDraft(event.currentTarget.value)}
        onKeyDown={(event) => { if (event.key === 'Escape') setDraft(null); if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) save(); }}
        className={`${shape.input} w-full resize-y border border-border bg-surface-2 px-2 py-1 text-caption text-foreground`} />
      <span className="flex gap-1.5">
        <Button variant="primary" size="compact" type="button" disabled={!draft.trim()} onClick={save}>Save</Button>
        <Button variant="ghost" size="compact" type="button" onClick={() => setDraft(null)}>Cancel</Button>
      </span>
    </>}
    {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
    {note.replies.map((reply) => <p key={reply.row} data-comment-reply-text="" className="border-t border-border pt-1.5 text-caption text-foreground [overflow-wrap:anywhere]"><span className="font-medium">Agent · </span>{reply.text ?? 'Replied in the chat.'}</p>)}
  </article>;
}

/** What a pile holds, by kind: "3 notes", "2 comments", or "1 comment · 2 notes". */
export function pileLabel(group: readonly CommentNote[]): string {
  const notes = group.filter((note) => note.state === 'note').length;
  const comments = group.length - notes;
  const kinds: ReadonlyArray<readonly [number, string]> = [[comments, 'comment'], [notes, 'note']];
  return kinds.filter(([count]) => count > 0).map(([count, kind]) => `${count} ${kind}${count === 1 ? '' : 's'}`).join(' · ');
}

/** Several comments and notes anchored close together, collapsed: their authors and what they are. */
function Stacked({ group, author, onOpen }: { group: Group; author: string; onOpen(): void }) {
  const shape = useShape();
  const notes = useContext(WorkspaceNotes);
  const state = group.notes.some((note) => note.state === 'staged') ? 'staged' : group.notes.some((note) => note.state === 'note') ? 'note' : 'sent';
  const initial = (note: CommentNote): string => {
    const writer = note.state === 'note' ? notes?.notes.find((each) => each.noteId === note.id)?.author : undefined;
    return writer === undefined || !notes ? author : notes.nameOf(writer);
  };
  const label = pileLabel(group.notes);
  return <button type="button" data-comment-stack={group.notes.length} aria-label={`${label}: show them`} onClick={onOpen}
    className={`${shape.container} flex h-[30px] w-full items-center gap-1.5 border border-border bg-background px-1.5 text-left shadow-surface-1 hover:bg-surface-1`}>
    <span className="flex -space-x-1.5">{group.notes.slice(0, 3).map((note) => <Initial key={note.id} name={initial(note)} />)}</span>
    <span className="flex-1 text-caption text-foreground">{label}</span>
    <Badge size="compact" variant="dot" color={STATE_COLOR[state]}>{state}</Badge>
  </button>;
}

/** Comments as opened cards (staged ones editable, sent ones locked): the lightbox's comment panel, and beside a picture
 * or page. `active`: the one looked at; `onActive`: a card was pressed. */
export function CommentCards({ notes, active = null, onActive }: { notes: readonly CommentNote[]; active?: string | null; onActive?(id: string): void }) {
  const layer = useContext(CommentLayer);
  if (!notes.length) return <p className="text-caption text-muted-foreground">No comments on this yet.</p>;
  return <div data-comment-card-list="" className="flex flex-col gap-2">
    {notes.map((note) => <div key={note.id} onClick={onActive ? () => onActive(note.id) : undefined} className={note.id === active ? 'rounded-lg ring-2 ring-orange-600' : ''}>
      <Card note={note} author={layer?.author ?? 'You'} onHover={() => undefined} onClose={() => undefined} />
    </div>)}
  </div>;
}

/** What stands whole: a comment inside one goes under all of it. */
const WHOLE = '[data-comment-block], [data-call], [data-streamdown="table-wrapper"], [data-streamdown="code-block"], table, pre, blockquote';
/** What a comment in the text stands under: the outermost block, table, code or quote it is in, else its paragraph,
 * heading or list item. */
function placeOf(found: Found | undefined): Element | null {
  if (!found) return null;
  const end = found.range?.endContainer, at = (end instanceof Element ? end : end?.parentElement) ?? found.element;
  let whole: Element | null = null;
  for (let up = at.closest(WHOLE); up; up = up.parentElement?.closest(WHOLE) ?? null) whole = up;
  return whole ?? at.closest('p, li, h1, h2, h3, h4, h5, h6') ?? found.element;
}
/** The box comments stand in under a place; `data-comment-ui` keeps their words out of what is quoted. */
function hostUnder(): HTMLElement {
  const host = document.createElement('div');
  host.dataset.commentUi = '';
  host.dataset.commentMargin = 'text';
  host.className = 'my-2 flex min-w-0 flex-col gap-1.5';
  return host;
}
/** A list item's box stands in the item, after its own words and before the list under it. */
function putUnder(place: Element, host: HTMLElement): void {
  if (place.tagName !== 'LI') { place.after(host); return; }
  place.insertBefore(host, place.querySelector(':scope > ul, :scope > ol'));
}

/** A document's column with its comment margin. `columnMax` is the column's widest; it stands in the middle, and the
 * margin hangs beside it. Null where no margin has room, as in a line of the Inbox: the column is as wide as its place,
 * and each comment stands in the text, under what it is on. `notes`: the comments it shows (the Goal's or a Guide
 * revision's); the chat's when absent. */
export function CommentMarginLayout({ columnMax, notes: shownNotes, children }: { columnMax: number | null; notes?: readonly CommentNote[]; children: ReactNode }) {
  const layer = useContext(CommentLayer);
  const id = useId();
  const outer = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const notes = useMemo(() => shownNotes ?? (layer?.notes ?? []).filter((note) => note.anchor.document.kind === 'turn'), [shownNotes, layer?.notes]);
  const author = layer?.author ?? 'You';
  const [width, setWidth] = useState(0);
  const [tick, setTick] = useState(0);
  const [tops, setTops] = useState<ReadonlyMap<string, number>>(new Map());
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(new Map());
  const [hover, setHover] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(new Set());
  const anchors = useRef(new Map<string, Found>());
  /** The paragraphs, headings and list items commented on as a whole: marked, not their text highlighted. */
  const marked = useRef(new Set<Element>());
  /** In the text: the box under each commented paragraph, item or block, and the comments that stand in it. */
  const hosts = useRef(new Map<Element, HTMLElement>()), [under, setUnder] = useState<readonly { host: HTMLElement; ids: readonly string[] }[]>([]);
  const inText = columnMax === null;
  const wide = !inText && width >= columnMax + MARGIN_WIDTH + MARGIN_GAP;
  const shown = notes.length > 0;
  const reserved = wide && layer !== null;
  const edge = !wide && layer !== null;

  // The column's size, the page around it, and the rows drawn (the chat draws only the rows in view): re-measure when
  // any changes.
  const onScreen = usePaneActive();
  useLayoutEffect(() => {
    const outerElement = outer.current;
    const rowElement = row.current;
    if (!outerElement || !rowElement || !onScreen) return;
    let frame = 0;
    const again = (): void => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => setTick((value) => value + 1)); };
    const resize = new ResizeObserver(() => { setWidth(outerElement.clientWidth); again(); });
    resize.observe(outerElement);
    resize.observe(rowElement);
    const mounted = new MutationObserver(again);
    const items = rowElement.querySelector('[data-transcript-items]');
    if (items) mounted.observe(items, { childList: true });
    return () => { cancelAnimationFrame(frame); resize.disconnect(); mounted.disconnect(); };
  }, [onScreen]);

  // Where each comment's anchor is, relative to the row, and the passages to paint.
  const signature = notes.map((note) => `${note.id}:${note.state}`).join('|');
  useLayoutEffect(() => {
    const rowElement = row.current;
    if (!rowElement || !onScreen) return;
    const origin = rowElement.getBoundingClientRect().top;
    const next = new Map<string, number>();
    const ranges: Record<CommentNote['state'] | 'active', Range[]> = { staged: [], sent: [], note: [], active: [] };
    const marks = new Map<Element, CommentNote['state']>();
    anchors.current.clear();
    for (const note of notes) {
      const found = locateAnchor(rowElement, note.anchor);
      if (!found) continue;
      anchors.current.set(note.id, found);
      // A passage's first line, else the element's top.
      next.set(note.id, Math.round((found.range?.getClientRects()[0] ?? found.element.getBoundingClientRect()).top - origin));
      if (found.range) ranges[note.state].push(found.range);
      else if (found.whole && marks.get(found.whole) !== 'staged') marks.set(found.whole, note.state);
    }
    for (const element of marked.current) if (!marks.has(element)) element.removeAttribute('data-comment-marked');
    for (const [element, state] of marks) element.setAttribute('data-comment-marked', state);
    marked.current = new Set(marks.keys());
    painted.set(id, ranges);
    paint();
    setTops((current) => current.size === next.size && [...next].every(([key, top]) => current.get(key) === top) ? current : next);
    if (!inText) return;
    const places = Map.groupBy(anchors.current.keys(), (key) => placeOf(anchors.current.get(key)));
    for (const [place, host] of hosts.current) if (!places.has(place)) { host.remove(); hosts.current.delete(place); }
    const stand = [...places].flatMap(([place, ids]) => {
      if (!place) return [];
      const host = hosts.current.get(place) ?? hostUnder();
      if (!host.isConnected) putUnder(place, host);
      hosts.current.set(place, host);
      return [{ host, ids }];
    });
    setUnder((current) => current.length === stand.length && stand.every(({ host, ids }, index) => current[index]?.host === host && current[index].ids.join(' ') === ids.join(' ')) ? current : stand);
  }, [signature, tick, wide, id, onScreen, inText]);
  useEffect(() => () => { painted.delete(id); paint(); for (const element of marked.current) element.removeAttribute('data-comment-marked'); for (const host of hosts.current.values()) host.remove(); }, [id]);

  // The anchor lit for the comment hovered or opened: its passage, else its element.
  const active = hover ?? focus;
  useEffect(() => {
    const found = active ? anchors.current.get(active) : undefined;
    const entry = painted.get(id);
    if (entry) { entry.active = found?.range ? [found.range] : []; paint(); }
    if (!found || found.range) return;
    found.element.setAttribute('data-comment-active', '');
    return () => found.element.removeAttribute('data-comment-active');
  }, [active, id, tops]);

  // Hovering or clicking a commented passage, item or tool row opens its comment; pressing elsewhere closes it.
  useEffect(() => {
    const rowElement = row.current;
    if (!rowElement || !shown) return;
    const hit = (event: MouseEvent): string | null => {
      if (!(event.target instanceof Element) || event.target.closest('[data-comment-margin]')) return null;
      for (const [key, found] of anchors.current) {
        if (found.range) {
          if ([...found.range.getClientRects()].some((rect) => event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom)) return key;
        } else if (found.element.matches('[data-comment-item], [data-call], [data-comment-marked]') && found.element.contains(event.target)) return key;
      }
      return null;
    };
    let frame = 0;
    const move = (event: MouseEvent): void => {
      if (event.target instanceof Element && event.target.closest('[data-comment-margin]')) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setHover(hit(event)));
    };
    const leave = (): void => setHover(null);
    // A click on a commented passage opens its comment and nothing else (not the block's full-screen view).
    const click = (event: MouseEvent): void => {
      const key = hit(event);
      if (!key || window.getSelection()?.toString()) return;
      event.preventDefault();
      setFocus(key);
    };
    const press = (event: PointerEvent): void => {
      if (event.target instanceof Element && (event.target.closest('[data-comment-margin], [data-comment-editor]') || hit(event))) return;
      setFocus(null);
      setOpenGroups(new Set());
    };
    rowElement.addEventListener('mousemove', move);
    rowElement.addEventListener('mouseleave', leave);
    rowElement.addEventListener('click', click, true);
    document.addEventListener('pointerdown', press, true);
    return () => {
      cancelAnimationFrame(frame);
      rowElement.removeEventListener('mousemove', move);
      rowElement.removeEventListener('mouseleave', leave);
      rowElement.removeEventListener('click', click, true);
      document.removeEventListener('pointerdown', press, true);
    };
  }, [shown, onScreen]);

  const groups = groupsOf(notes, tops);
  const placed = stack(groups, heights, wide ? CARD_GAP : DOT_GAP, wide ? PILL_HEIGHT : 12);
  const measure = (key: string) => (element: HTMLElement | null): void => {
    if (!element) return;
    const height = Math.round(element.offsetHeight);
    if (heights.get(key) !== height) setHeights((current) => new Map(current).set(key, height));
  };
  const groupOpen = (group: Group): boolean => group.notes.length === 1 || openGroups.has(group.key) || group.notes.some((note) => note.id === active);
  const open = (group: Group, key?: string): void => { setOpenGroups((current) => new Set(current).add(group.key)); if (key) setFocus(key); };

  const column = <div data-comment-column="" className="relative min-w-0">
    {children}
    {layer ? <div data-comment-gutter="" className="pointer-events-none absolute inset-y-0 left-full [&>*]:pointer-events-auto" style={{ width: wide ? MARGIN_GAP : EDGE_GUTTER - DOT_STRIP }} /> : null}
  </div>;
  const dots = shown && !wide && !inText ? <div data-comment-margin="edge" className="pointer-events-none absolute inset-y-0 right-0" style={{ width: DOT_STRIP }}>
    {groups.map((group, index) => {
      const top = placed[index] ?? group.anchorTop;
      const state = group.notes.some((note) => note.state === 'staged') ? 'staged' : group.notes.some((note) => note.state === 'note') ? 'note' : 'sent';
      const popover = focus !== null && group.notes.some((note) => note.id === focus);
      return <div key={group.key} className="pointer-events-auto absolute right-0" style={{ top }} ref={measure(group.key)}>
        <button type="button" data-comment-dot={group.notes.length} aria-label={`${group.notes.length} comment${group.notes.length === 1 ? '' : 's'} here: show`}
          onClick={() => { const first = group.notes[0]; if (first) open(group, first.id); }}
          onMouseEnter={() => setHover(group.notes[0]?.id ?? null)} onMouseLeave={() => setHover(null)}
          className="flex size-3 items-center justify-center rounded-full text-[8px] font-bold text-white shadow-sm ring-2 ring-background"
          style={{ background: state === 'staged' ? 'var(--color-amber-500, #f59e0b)' : state === 'note' ? 'var(--color-violet-500, #8b5cf6)' : 'var(--muted-foreground)' }}>{group.notes.length > 1 ? group.notes.length : ''}</button>
        {/* Below the anchor's first line, so the commented text stays in view. */}
        {popover ? <div data-comment-margin="popover" className="absolute right-5 top-6 z-40 flex w-72 flex-col gap-1.5">
          {group.notes.map((note) => <Card key={note.id} note={note} author={author} onHover={(on) => setHover(on ? note.id : null)} onClose={() => setFocus(null)} />)}
        </div> : null}
      </div>;
    })}
  </div> : null;

  // Half of what is left of the page is free on each side of the column; what the margin lacks there, the column gives
  // way by, and only once there are comments to show. In the text, the comment icons hang in the space around the column.
  const lacks = columnMax !== null && reserved && shown ? Math.max(0, MARGIN_WIDTH + MARGIN_GAP - (width - columnMax) / 2) : 0;
  const strip = !edge ? undefined : inText ? { paddingRight: EDGE_GUTTER - DOT_STRIP, marginRight: DOT_STRIP - EDGE_GUTTER }
    : { paddingRight: EDGE_GUTTER, paddingLeft: width >= columnMax + 2 * EDGE_GUTTER ? EDGE_GUTTER : undefined };

  return <div ref={outer} className="w-full min-w-0">
    {under.map(({ host, ids }) => createPortal(notes.filter((note) => ids.includes(note.id)).map((note) => <Card key={note.id} note={note} author={author} onHover={(on) => setHover(on ? note.id : null)} onClose={() => setFocus(null)} />), host, ids.join(' ')))}
    <div ref={row} data-comment-row="" className={reserved ? 'relative mx-auto w-full' : inText ? 'relative' : 'relative w-full'} style={reserved ? { maxWidth: columnMax ?? undefined, left: lacks ? -lacks : undefined } : strip}>
      {column}{reserved ? null : dots}
      {reserved && shown ? <aside data-comment-margin="wide" aria-label="Comments" className="absolute inset-y-0 left-full" style={{ width: MARGIN_WIDTH, marginLeft: MARGIN_GAP }}>
        {groups.map((group, index) => <div key={group.key} ref={measure(group.key)} className="absolute inset-x-0 flex flex-col gap-1.5 transition-[top] duration-150" style={{ top: placed[index] ?? group.anchorTop }}>
          {groupOpen(group) ? group.notes.map((note) => note.id === active
            ? <Card key={note.id} note={note} author={author} onHover={(on) => setHover(on ? note.id : null)} onClose={() => setFocus(null)} />
            : <Pill key={note.id} note={note} author={author} onOpen={() => open(group, note.id)} onHover={(on) => setHover(on ? note.id : null)} />)
            : <Stacked group={group} author={author} onOpen={() => open(group)} />}
        </div>)}
      </aside> : null}
    </div>
  </div>;
}
