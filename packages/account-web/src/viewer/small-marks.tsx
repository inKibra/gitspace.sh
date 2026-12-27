// The comments on places of a file, and their marks on a small picture of it: in a message, in the Review Guide. The
// picture opens in the viewer, where the marks have their words (marks.tsx).
import { useContext, useEffect, useMemo } from 'react';
import { CommentLayer, type CommentLayerValue, type CommentNote } from '../comments/context.js';

/** The version of a file that is shown: its address in the drive and its content hash. */
export interface MarkedFile { path: string; hash: string }

/** The comments on the file at `path`, whatever its version. What waits in a holder's message is not said yet: only
 * holders see it. */
export function placedNotes(layer: CommentLayerValue | null, kind: 'drive' | 'repo', path: string | null): readonly CommentNote[] {
  return (layer?.notes ?? []).filter(({ state, anchor: { document } }) =>
    document.kind === kind && document.path === path && !(state === 'staged' && layer?.mode === 'note'));
}

/** How many comments are on this version of the file; read for as long as it is shown. */
export function usePlacedHere(file: MarkedFile | null): readonly CommentNote[] {
  const layer = useContext(CommentLayer);
  const showFile = layer?.showFile;
  const path = file?.path ?? null;
  const hash = file?.hash ?? null;
  useEffect(() => path === null ? undefined : showFile?.('drive', path), [path, showFile]);
  return useMemo(() => placedNotes(layer, 'drive', path).filter(({ anchor: { document } }) => document.kind === 'drive' && document.hash === hash), [layer?.notes, layer?.mode, path, hash]);
}

/** The marks, laid over the whole picture: full while open, hollow once answered. */
export function SmallMarks({ file }: { file: MarkedFile }) {
  const notes = usePlacedHere(file).filter(({ anchor: { target } }) => target.kind === 'area');
  if (!notes.length) return null;
  return <span role="img" aria-label={`${notes.length} ${notes.length === 1 ? 'comment' : 'comments'}`} data-small-marks={notes.length} className="pointer-events-none absolute inset-0">
    {notes.map(({ id, anchor: { target }, replies }) => target.kind === 'area' ? <span key={id}
      className={`absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 shadow-surface-2 ${replies.length ? 'border-orange-600 bg-white' : 'border-white bg-orange-600'}`}
      style={{ left: `${(target.area.x + target.area.w / 2) * 100}%`, top: `${(target.area.y + target.area.h / 2) * 100}%` }} /> : null)}
  </span>;
}
