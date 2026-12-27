// What somebody is writing in a box and has not sent: a comment on any place, a note, a reply, a change to one. This
// browser keeps it, so that a reload loses nothing, and forgets it once it is sent or dropped, a month after it was last
// touched, and, with the message boxes' texts, at sign-out. Each page keeps its own: a box half filled in another open tab
// is that tab's, and becomes this page's only when the tab is gone.
import { CommentDocumentSchema, CommentTargetSchema } from '@gitspace/protocol-runtime/comments';
import { createContext, useCallback, useContext, useSyncExternalStore } from 'react';
import { z } from 'zod';

const WRITING = 'gitspace:writing:';
/** The message boxes' texts (`useWorkspaceDraft`). */
export const MESSAGES = 'gitspace:draft:';
const KEPT_MS = 30 * 24 * 60 * 60_000;
const EntrySchema = z.object({ at: z.number(), value: z.string() });

/** Closed from sign-out to the next sign-in, so that nothing still on the page writes its words back. */
let keeping = true;

/** This browser's storage for what somebody writes; null where it is denied. */
export function wordStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  try {
    const storage = window.localStorage;
    return {
      getItem: (key) => storage.getItem(key),
      setItem: (key, value) => { if (keeping) storage.setItem(key, value); },
      removeItem: (key) => storage.removeItem(key),
    };
  } catch { return null; }
}

function keysOf(...prefixes: readonly string[]): string[] {
  try { return Object.keys(window.localStorage).filter((key) => prefixes.some((prefix) => key.startsWith(prefix))); } catch { return []; }
}

export function keepWords(): void { keeping = true; }
/** Forgets everything somebody wrote here and did not send. */
export function eraseWords(): void {
  keeping = false;
  for (const key of keysOf(WRITING, MESSAGES)) window.localStorage.removeItem(key);
}

/** A comment not finished: where it goes, what is there, and its words so far. */
const UnfinishedCommentSchema = z.object({ document: CommentDocumentSchema, target: CommentTargetSchema, quote: z.string(), words: z.string() });
export type UnfinishedComment = z.infer<typeof UnfinishedCommentSchema>;
/** What a `comment:<id>` box holds; null for none, or for a place this release doesn't know. */
export function unfinishedComment(value: string | null): UnfinishedComment | null {
  return value === null ? null : UnfinishedCommentSchema.safeParse(JSON.parse(value)).data ?? null;
}

/** The boxes of one workspace by name: `comment:<id>` holds an `UnfinishedComment`, `cutout:<id>` its picture as a data
 * URL, any other its words. */
export class WrittenWords {
  private readonly values = new Map<string, string>();
  private readonly here = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private prefix: string | null = null;
  private revision = 0;

  readonly subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  readonly current = (): number => this.revision;
  private changed(): void {
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }

  read(box: string): string | null { return this.values.get(box) ?? null; }

  write(box: string, value: string | null): void {
    if (value === null) this.values.delete(box);
    else this.values.set(box, value);
    this.store(box);
    this.changed();
  }

  private store(box: string, at = Date.now()): void {
    if (this.prefix === null) return;
    const value = this.values.get(box);
    try {
      if (value === undefined) wordStorage()?.removeItem(this.prefix + box);
      else wordStorage()?.setItem(this.prefix + box, JSON.stringify({ at, value }));
    } catch { /* A full storage keeps what fitted; the words are still on the page. */ }
  }

  /** `box` is drawn where it belongs, until the returned function is called. */
  onPage(box: string): () => void {
    this.here.set(box, (this.here.get(box) ?? 0) + 1);
    this.changed();
    return () => {
      const left = (this.here.get(box) ?? 1) - 1;
      if (left > 0) this.here.set(box, left);
      else this.here.delete(box);
      this.changed();
    };
  }

  isOnPage(box: string): boolean { return this.here.has(box); }

  /** The comments not finished whose box is not drawn, by id. */
  unfinished(): { id: string; comment: UnfinishedComment }[] {
    return [...this.values].flatMap(([box, value]) => {
      const comment = box.startsWith('comment:') && !this.here.has(box) ? unfinishedComment(value) : null;
      return comment ? [{ id: box.slice('comment:'.length), comment }] : [];
    });
  }

  /** Keeps the boxes in this browser as `owner`'s (who, on which device, in which workspace) until the returned function is
   * called, and takes up what a page that is gone left there. */
  keepAs(owner: readonly string[]): () => void {
    if (!wordStorage()) return () => undefined;
    const scope = `${WRITING}${JSON.stringify(owner)}:`;
    const page = crypto.randomUUID();
    const before = this.prefix;
    this.prefix = `${scope}${page}:`;
    for (const box of this.values.keys()) {
      this.store(box);
      if (before !== null) wordStorage()?.removeItem(before + box);
    }
    // The lock of its name says that the page is there: the browser lets go of it with the page.
    const { promise, resolve } = Promise.withResolvers<void>();
    void navigator.locks?.request(`${WRITING}${page}`, () => promise);
    void this.takeUp(scope, page);
    return resolve;
  }

  private async takeUp(scope: string, page: string): Promise<void> {
    const alive = new Set((await navigator.locks?.query())?.held?.map(({ name }) => name) ?? []);
    const found = keysOf(WRITING).flatMap((key) => {
      const entry = EntrySchema.safeParse(JSON.parse(window.localStorage.getItem(key) ?? 'null'));
      if (!entry.success || entry.data.at < Date.now() - KEPT_MS) { wordStorage()?.removeItem(key); return []; }
      const [from = '', ...box] = key.slice(scope.length).split(':');
      return key.startsWith(scope) && from !== page && !alive.has(`${WRITING}${from}`) ? [{ key, box: box.join(':'), ...entry.data }] : [];
    });
    const mine = new Set(this.values.keys());
    for (const { key, box, value, at } of found.toSorted((one, other) => one.at - other.at)) {
      wordStorage()?.removeItem(key);
      if (!mine.has(box)) { this.values.set(box, value); this.store(box, at); }
    }
    // A picture whose comment got no words goes.
    for (const box of [...this.values.keys()]) if (box.startsWith('cutout:') && !this.values.has(box.replace('cutout:', 'comment:'))) this.write(box, null);
    this.changed();
  }
}

export const Writing = createContext(new WrittenWords());

/** What is in `box`, null while nothing is, and how to change it. */
export function useWritten(box: string): [string | null, (value: string | null) => void] {
  const words = useContext(Writing);
  const read = (): string | null => words.read(box);
  const value = useSyncExternalStore(words.subscribe, read, read);
  return [value, useCallback((next) => words.write(box, next), [words, box])];
}
