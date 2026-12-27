// A video or a sound recording. A comment on one is on a moment, on a video also on a place in its picture then: Comment
// stops it, looking at a comment goes to its moment, and the marks stand on a line under it where they are in time.
import type { CommentTarget } from '@gitspace/protocol-runtime/comments';
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CommentLayer } from '../comments/context.js';
import { DRIVE_ENTITY } from '../comments/document-notes.js';
import { useBoxSize, type BoxSize } from '../use-box-size.js';
import { cutoutOf, MarkButton, MarkOverlay, MarksContext, type Area, type MarkedPlace } from './marks.js';

const WHOLE: Area = { x: 0, y: 0, w: 1, h: 1 };
/** The moment a comment is on; null for one on the whole recording. */
function momentOf(target: CommentTarget | undefined): number | null {
  return target?.kind === 'time' || target?.kind === 'area' ? target.seconds ?? null : null;
}

/** How high the line with the marks is, in pixels. */
const LINE_ROOM = 40;

export function Recording({ kind, url, name, onFailed }: { kind: 'video' | 'sound'; url: string; name: string; onFailed(): void }) {
  const marks = useContext(MarksContext);
  const author = useContext(CommentLayer)?.author ?? 'You';
  const room = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const sound = useRef<HTMLAudioElement>(null);
  const [now, setNow] = useState(0);
  const [length, setLength] = useState<number | null>(null);
  const [picture, setPicture] = useState<BoxSize | null>(null);
  const space = useBoxSize(room);
  const file = name.split('/').at(-1) ?? name;
  const place = useCallback((area: Area): MarkedPlace => {
    const seconds = Math.round(((video.current ?? sound.current)?.currentTime ?? 0) * 100) / 100;
    if (!video.current) return { target: { kind: 'time', block: DRIVE_ENTITY, seconds }, quote: file };
    // Taken now: it can play on while the comment is written.
    const cutout = cutoutOf(video.current, area).catch(() => null);
    return { target: { kind: 'area', block: DRIVE_ENTITY, area, seconds }, quote: file, cutout: () => cutout };
  }, [file]);
  const moment = useCallback(() => place(WHOLE), [place]);
  const onReady = marks?.onReady;
  useEffect(() => {
    if (kind === 'video') return;
    onReady?.('moments', moment);
    return () => onReady?.(null);
  }, [kind, onReady, moment]);
  const placing = marks?.placing ?? false;
  useLayoutEffect(() => {
    if (!placing) return;
    (video.current ?? sound.current)?.pause();
    // A sound has nothing to point at but the moment it is at.
    if (kind === 'sound') marks?.onDraft(moment());
  }, [placing]);
  const active = marks?.active ?? null;
  const lookedAt = momentOf(marks?.here.find(({ id }) => id === active)?.anchor.target);
  useEffect(() => {
    const player = video.current ?? sound.current;
    if (lookedAt === null || !player) return;
    player.pause();
    player.currentTime = lookedAt;
    setNow(lookedAt);
  }, [active, lookedAt]);
  const moments = marks?.shown && length ? marks.here.flatMap((note) => {
    const seconds = momentOf(note.anchor.target);
    return seconds === null ? [] : [{ note, at: Math.min(1, seconds / length) }];
  }) : [];
  const player = {
    controls: true, preload: 'metadata', src: url, 'aria-label': name, onError: onFailed,
    onTimeUpdate: (event: { currentTarget: HTMLMediaElement }) => setNow(event.currentTarget.currentTime),
    // A recording still being written has no length yet.
    onDurationChange: (event: { currentTarget: HTMLMediaElement }) => setLength(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : null),
  } as const;
  const below = moments.length ? LINE_ROOM : 0;
  const fit = space && picture ? Math.min(space.width / picture.width, Math.max(1, space.height - below) / picture.height) : null;
  const drawn = fit !== null && picture ? { width: picture.width * fit, height: picture.height * fit } : null;
  return <div className="flex min-h-0 flex-1 flex-col p-3"><div ref={room} className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden">
    {kind === 'video' ? <div className="relative shrink-0" style={drawn ?? { width: '100%', height: '100%' }}>
      <video ref={video} {...player} playsInline onLoadedMetadata={({ currentTarget: { videoWidth: width, videoHeight: height } }) => { if (width && height) setPicture({ width, height }); }} className="block size-full rounded-lg bg-black object-contain" />
      {marks ? <MarkOverlay seconds={now} moment={moment} describe={async (area) => place(area)} /> : null}
    </div> : <audio ref={sound} {...player} className="w-full max-w-3xl shrink-0" />}
    {moments.length ? <div role="group" aria-label="Comments along the recording" className="relative w-full max-w-3xl shrink-0" style={{ height: LINE_ROOM, ...(drawn ? { width: drawn.width, maxWidth: 'none' } : {}) }}>
      <span aria-hidden className="absolute inset-x-0 top-1/2 h-px bg-border" />
      {moments.map(({ note, at }) => <span key={note.id} className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2" style={{ left: `clamp(14px, ${at * 100}%, calc(100% - 14px))` }}>
        <MarkButton note={note} author={author} active={note.id === active} onActive={(id) => marks?.onActive(id)} />
      </span>)}
    </div> : null}
  </div></div>;
}
