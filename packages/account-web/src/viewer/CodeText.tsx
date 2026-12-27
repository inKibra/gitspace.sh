// A file's text, or its changes, with colours and line numbers. In a file that takes comments, a click marks a line and a
// drag some lines, and their comments stand under the last of them.
import type { ReviewThreadView } from '@gitspace/protocol';
import { useContext, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { CommentLayer, type CommentNote } from '../comments/context.js';
import { patchLines } from '../guide/exhibit-segments.js';
import { PierreViewer, repositoryPatch } from '../inspector/FilesSurface.js';
import type { ThreadIdentities } from '../inspector/inspector-shared.js';
import { MarkButton, MarksContext } from './marks.js';
import type { Side } from './standing.js';

interface Lines { side: Side; start: number; end: number }

/** The line a pointer is on, in its text or its number; the text is drawn in a shadow root. A removed line is one of the
 * file before its change. */
function lineAt(event: PointerEvent): { side: Side; line: number } | null {
  for (const node of event.nativeEvent.composedPath()) {
    if (!(node instanceof HTMLElement)) continue;
    const line = Number(node.dataset.line ?? node.dataset.columnNumber);
    if (line > 0) return { side: node.dataset.lineType === 'change-deletion' ? 'base' : 'head', line };
  }
  return null;
}

const NO_BLOBS: Partial<Record<Side, string | null>> = {};

export function CodeText({ name, text }: { name: string; text: string }) {
  const patch = useMemo(() => repositoryPatch({ path: name, content: text }), [name, text]);
  return <PatchText name={name} patch={patch} />;
}

/** `blobs`: a repository file's on each side. `threads`: the older review threads on it. */
export function PatchText({ name, patch, blobs = NO_BLOBS, ...older }: {
  name: string;
  patch: string;
  blobs?: Partial<Record<Side, string | null>>;
  identities?: ThreadIdentities;
  threads?: readonly ReviewThreadView[];
  onSelectThread?(thread: ReviewThreadView): void;
}) {
  const marks = useContext(MarksContext);
  const author = useContext(CommentLayer)?.author ?? 'You';
  const box = useRef<HTMLDivElement>(null);
  const from = useRef<{ side: Side; line: number } | null>(null);
  const [drawing, setDrawing] = useState<Lines | null>(null);
  const onReady = marks?.onReady;
  useEffect(() => { onReady?.('lines'); return () => onReady?.(null); }, [onReady]);
  const placing = marks?.placing ?? false;
  const active = marks?.active ?? null;
  const looked = marks?.here.find(({ id }) => id === active)?.anchor.target;
  const lookedAt = looked?.kind === 'lines' ? looked : null;
  // The lines of the comment looked at come into view once: at once, or when they are drawn.
  const unseen = useRef(false);
  const reach = (): void => {
    const mark = unseen.current && lookedAt ? box.current?.querySelector(`[data-lines-end="${lookedAt.end}"][data-side="${lookedAt.side}"]`) : null;
    if (!mark?.getClientRects().length) return;
    unseen.current = false;
    mark.scrollIntoView({ block: 'nearest' });
  };
  useEffect(() => { unseen.current = lookedAt !== null; reach(); }, [active, lookedAt === null]);
  const under = new Map<string, { side: Side; line: number; notes: CommentNote[] }>();
  for (const note of marks?.shown ? marks.here : []) {
    const { target } = note.anchor;
    if (target.kind !== 'lines') continue;
    const key = `${target.side}:${target.end}`;
    under.set(key, { side: target.side, line: target.end, notes: [...under.get(key)?.notes ?? [], note] });
  }
  const draft = marks?.draft?.on.hash === marks?.hash && marks?.draft?.target.kind === 'lines' ? marks.draft.target : null;
  const over = (event: PointerEvent): void => {
    const at = lineAt(event);
    const first = from.current;
    if (first !== null && at?.side === first.side) setDrawing({ side: at.side, start: Math.min(first.line, at.line), end: Math.max(first.line, at.line) });
  };
  const stop = (): void => { from.current = null; setDrawing(null); };
  return <div ref={box} className={`flex min-h-0 flex-1 flex-col ${placing ? 'cursor-crosshair select-none' : ''}`}
    onPointerDown={placing ? (event) => { if (event.button === 0) { from.current = lineAt(event); over(event); } } : undefined}
    onPointerMove={placing ? (event) => { if (event.buttons) over(event); else if (from.current !== null) stop(); } : undefined}
    onPointerCancel={stop}
    onPointerUp={placing ? () => {
      if (drawing && marks) {
        const { side, start, end } = drawing;
        marks.onDraft({ target: { kind: 'lines', exhibit: marks.entity, side, start, end, blobId: blobs[side] ?? null }, quote: patchLines(patch, side, start, end).trim() || 'An empty line' });
      }
      stop();
    } : undefined}>
    <PierreViewer path={name} patch={patch} {...older} onDrawn={reach} selected={drawing ?? draft ?? (marks?.shown ? lookedAt : null)}
      notes={[...under.values()].map(({ side, line, notes }) => ({ side, line, node: <span data-lines-end={line} data-side={side} className="flex gap-1 px-2 py-1">{notes.map((note) =>
        <MarkButton key={note.id} note={note} author={author} active={note.id === active} onActive={(id) => marks?.onActive(id)} />)}</span> }))} />
  </div>;
}
