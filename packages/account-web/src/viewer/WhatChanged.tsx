// What changed in a drive file: the version now beside an earlier one, first the one before, then further back an arrow at
// a time. A picture shows as it was and as it is, with what differs outlined; a file with text shows its lines.
import { parseDiffFromFile } from '@pierre/diffs';
import { Button, ThinkingIndicator } from '@gitspace/ui';
import { ChevronLeft, ChevronRight } from '@untitledui/icons';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { fullTime, shortTime } from '../chat/time.js';
import { PierreViewer } from '../inspector/FilesSurface.js';
import type { InspectorArtifactContent } from '../inspector/inspector-shared.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { comparePictures, type Changed } from './changed.js';
import type { FileKind } from './file-kind.js';
import { COLOURED_CHARACTERS } from './FileView.js';
import { MarkZoom } from './mark-zoom.js';
import { PanZoom } from './PanZoom.js';

export interface FileVersion { hash: string; writtenAt: string | null }
/** Asks for versions of a file before `before`, or before its current one, newest first. */
export type RequestVersions = (uri: string, before: { hash: string; writtenAt: string } | null, limit: number) => Promise<{ versions: readonly FileVersion[]; more: boolean }>;

/** A drive file and its versions. */
export interface Versions {
  uri: string;
  /** The drive's version of it, and the one shown. */
  now: string;
  shown: string;
  /** Null where the drive cannot be asked. */
  request: RequestVersions | null;
  read(hash: string, signal: AbortSignal): Promise<InspectorArtifactContent>;
}

/** The kinds whose versions can be compared; a video, a sound or a PDF would have to be watched twice. */
export const COMPARED: Partial<Record<FileKind, true>> = { picture: true, page: true, markdown: true, table: true, json: true, drawing: true, text: true };

export interface Earlier {
  /** The earlier version looked at; null while the file has none known. */
  version: FileVersion | null;
  /** There are more than this one. */
  several: boolean;
  /** Null at the ends, and while older ones are read. */
  onOlder: (() => void) | null;
  onNewer: (() => void) | null;
}

/** The earlier versions of a file, read as they are looked at. `named`: versions known without the drive's answer, from
 * the comments on them. */
export function useEarlier(versions: Versions | null, named: readonly string[]): Earlier {
  const [known, setKnown] = useState<{ versions: readonly FileVersion[]; more: boolean }>({ versions: [], more: false });
  const [at, setAt] = useState(0);
  const [reading, setReading] = useState(false);
  const { uri, now, shown, request } = versions ?? { uri: null, now: null, shown: null, request: null };
  const asked = useRef(0);
  useEffect(() => {
    const ask = ++asked.current;
    setKnown({ versions: [], more: false });
    setAt(0);
    setReading(false);
    if (uri === null || shown === null) return;
    void (async () => {
      // An earlier version shown is looked for among the last ten, which say when it was written.
      const answer = await request?.(uri, null, shown === now ? 1 : 10).catch(() => null) ?? { versions: named.filter((hash) => hash !== now).map((hash) => ({ hash, writtenAt: null })), more: false };
      if (asked.current !== ask) return;
      const place = shown === now ? 0 : answer.versions.findIndex(({ hash }) => hash === shown);
      setKnown(place < 0 ? { versions: [{ hash: shown, writtenAt: null }], more: false } : answer);
      setAt(Math.max(0, place));
    })();
  }, [uri, now, shown, request === null]);
  const last = known.versions.at(-1);
  const older = (): void => {
    if (at + 1 < known.versions.length) { setAt(at + 1); return; }
    if (uri === null || !request || !last?.writtenAt) return;
    const ask = asked.current;
    setReading(true);
    void request(uri, { hash: last.hash, writtenAt: last.writtenAt }, 10).catch(() => ({ versions: [], more: false })).then((answer) => {
      if (asked.current !== ask) return;
      setKnown({ versions: [...known.versions, ...answer.versions], more: answer.more });
      if (answer.versions.length) setAt(at + 1);
      setReading(false);
    });
  };
  return {
    version: known.versions[at] ?? null,
    several: known.versions.length > 1 || known.more,
    onOlder: !reading && (at + 1 < known.versions.length || known.more) ? older : null,
    onNewer: !reading && at > 0 ? () => setAt(at - 1) : null,
  };
}

type Read = { hash: string; content: InspectorArtifactContent } | { hash: string; why: string } | null;
/** The file at one version, read for as long as it is compared. */
function useVersion(versions: Versions, hash: string): Read {
  const [read, setRead] = useState<Read>(null);
  useEffect(() => {
    const controller = new AbortController();
    let loaded: InspectorArtifactContent | undefined;
    void versions.read(hash, controller.signal).then((content) => {
      if (controller.signal.aborted) content.dispose?.();
      else { loaded = content; setRead({ hash, content }); }
    }, (error: unknown) => { if (!controller.signal.aborted) setRead({ hash, why: rpcErrorMessage(error, 'Read the version') }); });
    return () => { controller.abort(); loaded?.dispose?.(); };
  }, [versions.uri, hash]);
  return read?.hash === hash ? read : null;
}

/** Both pictures at one place, one of them seen, and an outline around each area that differs. */
function Pictures({ name, before, now, side, onCompared }: { name: string; before: string; now: string; side: 'before' | 'now'; onCompared(changed: Changed | null): void }) {
  const [differing, setDiffering] = useState<{ areas: Changed['areas']; ratio: number } | null>(null);
  const images = { before: useRef<HTMLImageElement>(null), now: useRef<HTMLImageElement>(null) };
  const loaded = useRef(new Set<string>());
  const onLoad = (which: 'before' | 'now'): void => {
    loaded.current.add(which);
    if (loaded.current.size < 2 || !images.before.current || !images.now.current) return;
    let compared: Changed | null = null;
    // A picture from elsewhere may be seen and not read.
    try { compared = comparePictures(images.before.current, images.now.current); } catch { /* It is shown without outlines, and said. */ }
    setDiffering(compared && { areas: compared.areas, ratio: images.now.current.naturalWidth / images.now.current.naturalHeight });
    onCompared(compared);
  };
  return <div className="flex min-h-0 flex-1 flex-col p-3"><PanZoom label={name} maxFit={1}><div className="relative">
    {(['before', 'now'] as const).map((which) => <img key={which} ref={images[which]} src={which === 'before' ? before : now} alt={which === 'before' ? `${name}, before` : name}
      draggable={false} onLoad={() => onLoad(which)} onError={() => onCompared(null)} className={`max-w-none ${which === side ? 'block' : 'hidden'}`} />)}
    {differing ? <Outlines {...differing} /> : null}
  </div></PanZoom></div>;
}

/** `ratio`: the width to the height of the picture now, which the areas are parts of; the one before can be longer. */
function Outlines({ areas, ratio }: { areas: Changed['areas']; ratio: number }) {
  const zoom = useContext(MarkZoom);
  return <span aria-hidden className="pointer-events-none absolute inset-x-0 top-0" style={{ aspectRatio: ratio }}>{areas.map(({ x, y, w, h }) => <span key={`${x},${y}`} data-changed=""
    className="absolute rounded-[2px] outline-dashed outline-orange-600"
    style={{ left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%`, outlineWidth: 2 / zoom, outlineOffset: 2 / zoom, boxShadow: `0 0 0 ${5 / zoom}px rgb(255 255 255 / 0.6)` }} />)}</span>;
}

/** The comparison in place of the file: a line that says what differs from which version, and the file under it.
 * `picture`: seen as a picture, not by its lines. */
export function WhatChanged({ name, versions, earlier: { version, several, onOlder, onNewer }, picture }: { name: string; versions: Versions; earlier: Earlier; picture: boolean }) {
  const [side, setSide] = useState<'before' | 'now'>('now');
  const [compared, setCompared] = useState<{ hash: string; changed: Changed | null } | null>(null);
  const hash = version?.hash ?? versions.now;
  const before = useVersion(versions, hash);
  const now = useVersion(versions, versions.now);
  const onCompared = useCallback((changed: Changed | null) => setCompared({ hash, changed }), [hash]);
  const contents = before && 'content' in before && now && 'content' in now ? { before: before.content, now: now.content } : null;
  const texts = !picture && contents && contents.before.source !== null && contents.now.source !== null ? { before: contents.before.source, now: contents.now.source } : null;
  const tooLong = !picture && contents !== null && (!texts || texts.before.length > COLOURED_CHARACTERS || texts.now.length > COLOURED_CHARACTERS);
  const diff = useMemo(() => texts && !tooLong ? parseDiffFromFile({ name, contents: texts.before }, { name, contents: texts.now }) : null, [name, texts?.before, texts?.now, tooLong]);
  const written = version?.writtenAt ? new Date(version.writtenAt) : null;
  const than = written ? `the version of ${shortTime(written)}` : 'an earlier version';
  const says = (): string => {
    if (picture) {
      if (compared?.hash !== hash) return `Comparing with ${than}…`;
      if (!compared.changed) return `Now and ${than}`;
      if (compared.changed.most) return `Most of the picture differs from ${than}`;
      const places = compared.changed.areas.length;
      return places === 0 ? `Nothing you would see differs from ${than}` : `${places} ${places === 1 ? 'place differs' : 'places differ'} from ${than}`;
    }
    if (!diff) return tooLong ? `Too long to compare with ${than}` : `Comparing with ${than}…`;
    // A line in place of another is one line changed.
    let changed = 0, added = 0, removed = 0;
    for (const block of diff.hunks.flatMap(({ hunkContent }) => hunkContent)) {
      if (block.type !== 'change') continue;
      const both = Math.min(block.additions, block.deletions);
      changed += both;
      added += block.additions - both;
      removed += block.deletions - both;
    }
    const [first, ...others] = Object.entries({ changed, added, removed }).filter(([, count]) => count > 0);
    if (!first) return `No line differs from ${than}`;
    return `${[`${first[1]} ${first[1] === 1 ? 'line' : 'lines'} ${first[0]}`, ...others.map(([what, count]) => `${count} ${what}`)].join(', ')} since ${than}`;
  };
  const failed = before && 'why' in before ? before.why : now && 'why' in now ? now.why : null;
  return <>
    <div role="group" aria-label="What changed" className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-2 py-1">
      {several ? <span className="flex shrink-0 items-center">
        <Button variant="ghost" size="icon-compact" type="button" aria-label="Earlier version" disabled={!onOlder} onClick={onOlder ?? undefined}><ChevronLeft width={16} height={16} strokeWidth={1.5} /></Button>
        <Button variant="ghost" size="icon-compact" type="button" aria-label="Later version" disabled={!onNewer} onClick={onNewer ?? undefined}><ChevronRight width={16} height={16} strokeWidth={1.5} /></Button>
      </span> : null}
      <span role="status" title={fullTime(version?.writtenAt)} className={`min-w-0 flex-1 basis-40 text-caption text-muted-foreground ${several ? '' : 'pl-2'}`}>{failed ? `Could not read ${than}` : says()}</span>
      {picture ? <span role="group" aria-label="Shown" className="flex shrink-0 items-center">
        <Button variant="ghost" size="compact" type="button" active={side === 'before'} aria-pressed={side === 'before'} onClick={() => setSide('before')}>Before</Button>
        <Button variant="ghost" size="compact" type="button" active={side === 'now'} aria-pressed={side === 'now'} onClick={() => setSide('now')}>Now</Button>
      </span> : null}
    </div>
    {failed ? <p className="m-auto max-w-md p-6 text-center text-caption text-muted-foreground">{failed}</p>
      : picture && contents ? <Pictures key={hash} name={name} before={contents.before.previewUrl} now={contents.now.previewUrl} side={side} onCompared={onCompared} />
        : diff ? <PierreViewer path={name} patch={diff} />
          : tooLong ? null : <span className="m-auto p-6"><ThinkingIndicator aria-label={`Comparing ${name}…`} /></span>}
  </>;
}
