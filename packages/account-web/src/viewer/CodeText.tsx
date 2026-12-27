// A file's text with its colours and line numbers. In a file that takes comments, a click marks a line and a drag some
// lines, and their comments stand under the last of them.
import { useContext, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { CommentLayer, type CommentNote } from '../comments/context.js';
import { DRIVE_ENTITY } from '../comments/document-notes.js';
import { PierreViewer, repositoryPatch } from '../inspector/FilesSurface.js';
import { MarkButton, MarksContext } from './marks.js';

interface Lines { start: number; end: number }

/** The line a pointer is on, in its text or its number; the text is drawn in a shadow root. */
function lineAt(event: PointerEvent): number | null {
  for (const node of event.nativeEvent.composedPath()) {
    if (!(node instanceof HTMLElement)) continue;
    const line = Number(node.dataset.line ?? node.dataset.columnNumber);
    if (line > 0) return line;
  }
  return null;
}

export function CodeText({ name, text }: { name: string; text: string }) {
  const marks = useContext(MarksContext);
  const author = useContext(CommentLayer)?.author ?? 'You';
  const box = useRef<HTMLDivElement>(null);
  const from = useRef<number | null>(null);
  const [drawing, setDrawing] = useState<Lines | null>(null);
  const patch = useMemo(() => repositoryPatch({ path: name, content: text }), [name, text]);
  const onReady = marks?.onReady;
  useEffect(() => { onReady?.('lines'); return () => onReady?.(null); }, [onReady]);
  const placing = marks?.placing ?? false;
  const active = marks?.active ?? null;
  const looked = marks?.here.find(({ id }) => id === active)?.anchor.target;
  const lookedAt = looked?.kind === 'lines' ? looked : null;
  // The lines of the comment looked at come into view once: at once, or when they are drawn.
  const unseen = useRef(false);
  const reach = (): void => {
    const mark = unseen.current && lookedAt ? box.current?.querySelector(`[data-lines-end="${lookedAt.end}"]`) : null;
    if (!mark?.getClientRects().length) return;
    unseen.current = false;
    mark.scrollIntoView({ block: 'nearest' });
  };
  useEffect(() => { unseen.current = lookedAt !== null; reach(); }, [active, lookedAt === null]);
  const under = new Map<number, CommentNote[]>();
  for (const note of marks?.shown ? marks.here : []) {
    const { target } = note.anchor;
    if (target.kind === 'lines') under.set(target.end, [...under.get(target.end) ?? [], note]);
  }
  const draft = marks?.draft?.on.hash === marks?.hash && marks?.draft?.target.kind === 'lines' ? marks.draft.target : null;
  const over = (event: PointerEvent): void => {
    const line = lineAt(event);
    if (from.current !== null && line !== null) setDrawing({ start: Math.min(from.current, line), end: Math.max(from.current, line) });
  };
  const stop = (): void => { from.current = null; setDrawing(null); };
  return <div ref={box} className={`flex min-h-0 flex-1 flex-col ${placing ? 'cursor-crosshair select-none' : ''}`}
    onPointerDown={placing ? (event) => { if (event.button === 0) { from.current = lineAt(event); over(event); } } : undefined}
    onPointerMove={placing ? (event) => { if (event.buttons) over(event); else if (from.current !== null) stop(); } : undefined}
    onPointerCancel={stop}
    onPointerUp={placing ? () => {
      if (drawing) {
        const { start, end } = drawing;
        marks?.onDraft({
          target: { kind: 'lines', exhibit: DRIVE_ENTITY, side: 'head', start, end, blobId: null },
          quote: text.split('\n').slice(start - 1, end).join('\n').trim() || 'An empty line',
        });
      }
      stop();
    } : undefined}>
    <PierreViewer path={name} patch={patch} onDrawn={reach} selected={drawing ?? draft ?? (marks?.shown ? lookedAt : null)}
      notes={new Map([...under].map(([line, notes]) => [line, <span key={line} data-lines-end={line} className="flex gap-1 px-2 py-1">{notes.map((note) =>
        <MarkButton key={note.id} note={note} author={author} active={note.id === active} onActive={(id) => marks?.onActive(id)} />)}</span>]))} />
  </div>;
}
