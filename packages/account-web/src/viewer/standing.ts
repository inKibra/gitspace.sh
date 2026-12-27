// Where the comments on a repository file stand in the version of it that is shown: on their own lines while the file is
// the one they were made on, else where those lines read as they did (`findLines`), else nowhere.
import { findLines } from '@gitspace/protocol-runtime/comments';
import { useEffect, useMemo, useState } from 'react';
import type { CommentNote } from '../comments/context.js';

export type Side = 'base' | 'head';
/** A repository file as it is shown, by itself (`head` alone) or as its changes. `commit`: its repository's head. */
export interface RepositoryFile {
  path: string;
  commit: string;
  /** The blob on each side shown; null where the file is not there, or its blob isn't known. */
  blobs: Partial<Record<Side, string | null>>;
  /** Of its changes, the lines they show on each side; absent where the whole file is shown. */
  lines?: Record<Side, ReadonlySet<number>>;
  /** The file's whole text on a side; null where it has none. */
  read(side: Side): Promise<string | null>;
  /** Shows what has the lines that are not shown: from the file its changes, from its changes the file. */
  onOther: (() => void) | null;
}

/** One version of the file, as shown. */
export function repositoryVersion({ commit, blobs, lines }: RepositoryFile): string {
  return [commit, blobs.base ?? '', blobs.head ?? '', lines ? 'changes' : 'file'].join(':');
}

const SIDES: readonly Side[] = ['base', 'head'];

export interface Standing {
  /** The comments that stand in what is shown, each on the lines it stands on. */
  here: readonly CommentNote[];
  /** Those that stand on lines not shown: before the change, or of the file beside its changes. */
  other: readonly CommentNote[];
  /** Those whose lines are nowhere in it. */
  gone: readonly CommentNote[];
}

/** A comment is in none of the three until the text that says where it stands is read. */
export function useStanding(file: RepositoryFile | null, notes: readonly CommentNote[]): Standing {
  const version = file && repositoryVersion(file);
  const [read, setRead] = useState<{ version: string; texts: Partial<Record<Side, string | null>> } | null>(null);
  const texts = read !== null && read.version === version ? read.texts : null;
  const needed = file ? SIDES.filter((side) => file.blobs[side] !== undefined && notes.some(({ anchor: { target } }) =>
    target.kind === 'lines' && target.side === side && (target.blobId === null || target.blobId !== file.blobs[side]))) : [];
  useEffect(() => {
    if (!file || version === null) return;
    let live = true;
    for (const side of needed) {
      if (texts?.[side] !== undefined) continue;
      void file.read(side).catch(() => null).then((text) => {
        if (live) setRead((current) => ({ version, texts: { ...current?.version === version ? current.texts : {}, [side]: text } }));
      });
    }
    return () => { live = false; };
  }, [version, needed.join()]);
  return useMemo(() => {
    const here: CommentNote[] = [], other: CommentNote[] = [], gone: CommentNote[] = [];
    if (!file) return { here, other, gone };
    for (const note of notes) {
      const { document, target } = note.anchor;
      if (target.kind !== 'lines') { here.push(note); continue; }
      const { side } = target;
      const blob = file.blobs[side];
      if (blob === undefined) { (side === 'base' ? other : gone).push(note); continue; }
      let lines: { start: number; end: number } | null = target;
      if (blob === null || blob !== target.blobId) {
        const text = texts?.[side];
        if (text === undefined) continue;
        lines = text === null || !target.text ? null : findLines(text, { ...target, text: target.text }, document.kind === 'repo' && document.commit === file.commit);
      }
      if (!lines) { gone.push(note); continue; }
      const { start, end } = lines;
      (file.lines && !file.lines[side].has(end) ? other : here).push({ ...note, anchor: { ...note.anchor, target: { ...target, start, end } } });
    }
    return { here, other, gone };
  }, [notes, version, texts, file?.lines]);
}
