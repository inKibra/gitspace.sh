// Comments on the named parts of what is drawn, a table's rows, cells and columns or a JSON file's values: a click marks
// the part with that `data-item`, and its comments stand in it.
import { COMMENT_QUOTE_MAX, commentExcerpt } from '@gitspace/protocol-runtime/comments';
import { useCallback, useContext, useEffect, useMemo, useRef, type MouseEvent, type ReactNode } from 'react';
import { CommentLayer, type CommentNote } from '../comments/context.js';
import { DRIVE_ENTITY } from '../comments/document-notes.js';
import { MarkButton, MarksContext, type Takes } from './marks.js';

/** A comment's label holds at most this much. */
const LABEL_MAX = 120;
/** While a part is being marked, the one a click would mark is tinted. */
export const PLACING = 'cursor-crosshair [&_button]:cursor-crosshair [&_[data-item]:hover]:bg-orange-600/15';

export interface ItemMarks {
  placing: boolean;
  /** The part whose comment is looked at. */
  active: string | null;
  /** The comments standing in a part, before what it holds. */
  at(path: string): ReactNode;
  /** How a part looks: tinted with a comment on it, outlined when it is looked at or being commented on. */
  look(path: string): string;
  /** For what holds the parts: while one is being marked, a click marks it and does nothing else. */
  onClickCapture(event: MouseEvent): void;
}

/** `describe`: what people call a part, and the words in it. */
export function useItemMarks(takes: Takes, describe: (path: string) => { label: string; quote: string }): ItemMarks {
  const marks = useContext(MarksContext);
  const author = useContext(CommentLayer)?.author ?? 'You';
  const latest = useRef(marks);
  latest.current = marks;
  const onReady = marks?.onReady;
  useEffect(() => { onReady?.(takes); return () => onReady?.(null); }, [onReady, takes]);
  const here = marks?.shown ? marks.here : null;
  const byPath = useMemo(() => {
    const found = new Map<string, CommentNote[]>();
    for (const note of here ?? []) {
      const { target } = note.anchor;
      if (target.kind === 'item') found.set(target.path, [...found.get(target.path) ?? [], note]);
    }
    return found;
  }, [here]);
  const lookedAt = marks?.active ?? null;
  const target = marks?.here.find(({ id }) => id === lookedAt)?.anchor.target;
  const active = target?.kind === 'item' ? target.path : null;
  const draft = marks?.draft?.on.hash === marks?.hash && marks?.draft?.target.kind === 'item' ? marks.draft.target.path : null;
  const at = useCallback((path: string): ReactNode => {
    const notes = byPath.get(path);
    return notes ? <span className="mr-2 inline-flex gap-1 align-middle">{notes.map((note) => <MarkButton key={note.id} note={note} author={author} active={note.id === lookedAt} onActive={(id) => latest.current?.onActive(id)} />)}</span> : null;
  }, [byPath, lookedAt, author]);
  const look = useCallback((path: string): string => path === draft || (path === active && byPath.has(path)) ? 'bg-orange-600/15 outline-2 -outline-offset-2 outline-orange-600' : byPath.has(path) ? 'bg-orange-600/10' : '', [byPath, active, draft]);
  return {
    placing: marks?.placing ?? false, active, at, look,
    onClickCapture: (event) => {
      if (!marks?.placing || !(event.target instanceof Element)) return;
      const path = event.target.closest('[data-item]')?.getAttribute('data-item');
      if (!path) return;
      event.preventDefault();
      event.stopPropagation();
      const { label, quote } = describe(path);
      const named = commentExcerpt(label, LABEL_MAX);
      marks.onDraft({ target: { kind: 'item', block: DRIVE_ENTITY, path, label: named }, quote: commentExcerpt(quote, COMMENT_QUOTE_MAX) || named });
    },
  };
}
