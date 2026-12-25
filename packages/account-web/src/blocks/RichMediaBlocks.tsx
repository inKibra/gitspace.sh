// MediaCompare (Audio A/B, Image Wipe / Side-by-side / Onion-skin, Synced Video) and MediaGallery (grid + carousel lightbox),
// backed by GitSpace's real drive:// and capture:<id> resolver (`useMedia`), ComposerStaging comments, and Dialog lightboxes.
import type { gitspaceUiCatalog } from '@gitspace/protocol/gitspace-ui';
import { Badge, Button, Dialog, DialogContent, DialogTitle, badgeColors, useShape } from '@gitspace/ui';
import { ChevronLeft, ChevronRight, Maximize01, MessageSquare01, PauseCircle, Play, VolumeMax } from '@untitledui/icons';
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import type { z } from 'zod';
import { useComposerStaging } from '../chat/staging.js';
import { ItemComment, commentItem } from '../comments/CommentLayer.js';
import { LightboxComments } from '../comments/LightboxComments.js';
import { usePaneActive } from '../pane.js';
import { MediaPending, useMedia } from './MediaBlocks.js';

type MediaCompareProps = z.output<typeof gitspaceUiCatalog.components.MediaCompare.props>;
type MediaGalleryProps = z.output<typeof gitspaceUiCatalog.components.MediaGallery.props>;

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const whole = Math.floor(sec);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

// ── MediaCompare: Audio A/B ──

function AudioCompare({ title, before, after, caption, large }: MediaCompareProps & { large?: boolean }) {
  const shape = useShape();
  const staging = useComposerStaging();
  const beforeMedia = useMedia(before.src, false);
  const afterMedia = useMedia(after.src, false);
  const beforeUrl = beforeMedia.media && beforeMedia.media.kind !== 'frames' ? beforeMedia.media.url : null;
  const afterUrl = afterMedia.media && afterMedia.media.kind !== 'frames' ? afterMedia.media.url : null;
  const beforeEl = useRef<HTMLAudioElement>(null);
  const afterEl = useRef<HTMLAudioElement>(null);
  const [active, setActive] = useState<'before' | 'after'>('after');
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);

  useEffect(() => {
    if (beforeEl.current) beforeEl.current.muted = active !== 'before';
    if (afterEl.current) afterEl.current.muted = active !== 'after';
  }, [active]);

  const togglePlay = (): void => {
    const a = beforeEl.current;
    const b = afterEl.current;
    if (!a && !b) return;
    if (playing) {
      a?.pause();
      b?.pause();
      setPlaying(false);
      return;
    }
    if (a) a.currentTime = time;
    if (b) b.currentTime = time;
    void Promise.allSettled([a?.play(), b?.play()]);
    setPlaying(true);
  };

  const seek = (next: number): void => {
    setTime(next);
    if (beforeEl.current) beforeEl.current.currentTime = next;
    if (afterEl.current) afterEl.current.currentTime = next;
  };

  const activeSide = active === 'before' ? before : after;
  const activeSeg = activeSide.segments?.find((s) => time >= s.start && time < s.end) ?? activeSide.segments?.[0] ?? null;

  const stageTimestamp = (): void => {
    staging?.stage({
      key: `audio-compare:${before.src}:${active}:${Math.round(time * 10)}`,
      kind: 'comment',
      label: `${activeSide.label} @ ${formatTime(time)}`,
      detail: activeSeg ? activeSeg.text.slice(0, 120) : activeSide.src,
      payload: null,
    });
  };

  return (
    <div className="flex flex-col gap-3">
      {beforeUrl ? (
        <audio
          ref={beforeEl}
          src={beforeUrl}
          preload="metadata"
          muted={active !== 'before'}
          onLoadedMetadata={(e) => setDuration((d) => Math.max(d, e.currentTarget.duration || 0))}
          onTimeUpdate={(e) => { if (active === 'before') setTime(e.currentTarget.currentTime); }}
          onEnded={() => setPlaying(false)}
        />
      ) : null}
      {afterUrl ? (
        <audio
          ref={afterEl}
          src={afterUrl}
          preload="metadata"
          muted={active !== 'after'}
          onLoadedMetadata={(e) => setDuration((d) => Math.max(d, e.currentTarget.duration || 0))}
          onTimeUpdate={(e) => { if (active === 'after') setTime(e.currentTarget.currentTime); }}
          onEnded={() => setPlaying(false)}
        />
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button size="compact" variant="primary" disabled={!beforeUrl && !afterUrl} onClick={togglePlay}>
          {playing ? <PauseCircle width={14} height={14} /> : <Play width={14} height={14} />}
          {playing ? 'Pause' : 'Play A/B'}
        </Button>
        <div className="inline-flex rounded-lg border border-border bg-surface-2 p-0.5 text-[12px]">
          <button
            type="button"
            onClick={() => setActive('before')}
            className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors ${active === 'before' ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'}`}
            style={active === 'before' ? { color: badgeColors.red } : undefined}
          >
            <VolumeMax width={13} height={13} />A · {before.label}
          </button>
          <button
            type="button"
            onClick={() => setActive('after')}
            className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors ${active === 'after' ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'}`}
            style={active === 'after' ? { color: badgeColors.green } : undefined}
          >
            <VolumeMax width={13} height={13} />B · {after.label}
          </button>
        </div>
        {staging ? (
          <Button size="compact" variant="ghost" onClick={stageTimestamp}>
            <MessageSquare01 width={13} height={13} />Comment @ {formatTime(time)}
          </Button>
        ) : null}
        <span className="ml-auto font-mono text-caption tabular-nums text-muted-foreground">
          {formatTime(time)} / {formatTime(duration || Math.max(...[...(before.segments ?? []), ...(after.segments ?? [])].map((s) => s.end), 0))}
        </span>
      </div>

      <div className="flex items-center gap-2">
        <input
          type="range"
          min={0}
          max={duration || 10}
          step={0.1}
          value={time}
          aria-label={`Scrub ${title ?? 'audio comparison'}`}
          onChange={(e) => seek(Number(e.target.value))}
          className="w-full accent-blue-500"
        />
      </div>

      <div className={`grid gap-2.5 ${large ? 'md:grid-cols-2' : 'sm:grid-cols-2'}`}>
        {([
          { side: 'before' as const, meta: before, media: beforeMedia, tone: badgeColors.red },
          { side: 'after' as const, meta: after, media: afterMedia, tone: badgeColors.green },
        ]).map(({ side, meta, media, tone }) => {
          const selected = active === side;
          return (
            <button
              key={side}
              type="button"
              onClick={() => setActive(side)}
              className={`flex flex-col gap-1.5 border p-3 text-left transition-colors ${shape.container} ${selected ? 'border-foreground/30 bg-background' : 'border-border bg-surface-2/40 opacity-75 hover:opacity-100'}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-caption font-medium text-foreground">{meta.label}</span>
                <span className="inline-flex items-center gap-1 text-[11px] font-medium" style={{ color: tone }}>
                  <span className="size-1.5 rounded-full" style={{ background: tone }} />
                  {selected ? 'Listening' : 'Click to switch'}
                </span>
              </div>
              {media.error ? <span role="alert" className="text-caption text-destructive">{media.error}</span> : null}
              {meta.caption ? <span className="text-caption text-muted-foreground">{meta.caption}</span> : null}
            </button>
          );
        })}
      </div>

      {activeSeg ? (
        <div className={`flex items-center gap-2.5 border border-border bg-background px-3 py-2 ${shape.container}`}>
          {activeSeg.speaker ? <Badge size="compact" color={active === 'before' ? 'red' : 'green'}>{activeSeg.speaker}</Badge> : null}
          <span className="text-body text-foreground">{activeSeg.text}</span>
        </div>
      ) : null}
      {caption ? <p className="text-caption text-muted-foreground">{caption}</p> : null}
    </div>
  );
}

// ── MediaCompare: Image Wipe / Side-by-side / Onion-skin ──

function ImageCompare({ title, before, after, mode, caption, large }: MediaCompareProps & { large?: boolean }) {
  const shape = useShape();
  const beforeMedia = useMedia(before.src, true);
  const afterMedia = useMedia(after.src, true);
  const beforeUrl = beforeMedia.media && beforeMedia.media.kind !== 'frames' ? beforeMedia.media.url : null;
  const afterUrl = afterMedia.media && afterMedia.media.kind !== 'frames' ? afterMedia.media.url : null;
  const [view, setView] = useState<'wipe' | 'side-by-side' | 'onion-skin'>(mode ?? 'wipe');
  const [wipe, setWipe] = useState(50);
  const [onion, setOnion] = useState(55);

  if (!beforeUrl || !afterUrl) {
    return (
      <div className="grid gap-3 sm:grid-cols-2">
        {beforeUrl ? <img src={beforeUrl} alt={before.alt ?? before.label} className={`w-full border border-border ${shape.container}`} /> : <MediaPending label={before.label} error={beforeMedia.error} />}
        {afterUrl ? <img src={afterUrl} alt={after.alt ?? after.label} className={`w-full border border-border ${shape.container}`} /> : <MediaPending label={after.label} error={afterMedia.error} />}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex rounded-lg border border-border bg-surface-2 p-0.5 text-[11.5px]">
          {(['wipe', 'side-by-side', 'onion-skin'] as const).map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => setView(option)}
              className={`rounded-md px-2.5 py-0.5 font-medium transition-colors ${view === option ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'}`}
            >
              {option === 'wipe' ? 'Wipe slider' : option === 'side-by-side' ? 'Side-by-side' : 'Onion-skin'}
            </button>
          ))}
        </div>
        <span className="ml-auto text-caption text-muted-foreground">
          {before.label} vs. {after.label}
        </span>
      </div>

      {view === 'wipe' ? (
        <div className={`relative w-full select-none overflow-hidden border border-border bg-background ${shape.container}`}>
          <img src={afterUrl} alt={after.alt ?? after.label} className={`block w-full object-contain ${large ? 'max-h-[70dvh]' : 'max-h-[34rem]'}`} />
          <div className="absolute inset-0" style={{ clipPath: `inset(0 ${100 - wipe}% 0 0)` }}>
            <img src={beforeUrl} alt={before.alt ?? before.label} className="block size-full object-contain" />
          </div>
          <span className="pointer-events-none absolute left-3 top-3 rounded bg-background/85 px-2 py-0.5 text-[11px] font-medium text-foreground shadow-xs">{before.label}</span>
          <span className="pointer-events-none absolute right-3 top-3 rounded bg-background/85 px-2 py-0.5 text-[11px] font-medium text-foreground shadow-xs">{after.label}</span>
          <div className="pointer-events-none absolute inset-y-0 z-10 w-0.5 bg-white shadow-[0_0_10px_rgba(0,0,0,0.6)]" style={{ left: `${wipe}%` }}>
            <span className="absolute left-1/2 top-1/2 flex size-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-border bg-background text-[11px] font-bold text-foreground shadow-md">↔</span>
          </div>
          <input
            type="range"
            min={2}
            max={98}
            value={wipe}
            aria-label={`Wipe between ${before.label} and ${after.label}${title ? ` (${title})` : ''}`}
            onChange={(e) => setWipe(Number(e.target.value))}
            className="absolute inset-0 z-20 size-full cursor-ew-resize opacity-0"
          />
        </div>
      ) : view === 'side-by-side' ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <figure className={`flex flex-col gap-1.5 overflow-hidden border border-border bg-background p-2 ${shape.container}`}>
            <figcaption className="text-caption font-medium text-muted-foreground">{before.label}</figcaption>
            <img src={beforeUrl} alt={before.alt ?? before.label} className={`w-full rounded object-contain ${large ? 'max-h-[65dvh]' : 'max-h-[28rem]'}`} />
          </figure>
          <figure className={`flex flex-col gap-1.5 overflow-hidden border border-border bg-background p-2 ${shape.container}`}>
            <figcaption className="text-caption font-medium text-muted-foreground">{after.label}</figcaption>
            <img src={afterUrl} alt={after.alt ?? after.label} className={`w-full rounded object-contain ${large ? 'max-h-[65dvh]' : 'max-h-[28rem]'}`} />
          </figure>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <div className={`relative w-full overflow-hidden border border-border bg-background ${shape.container}`}>
            <img src={beforeUrl} alt={before.alt ?? before.label} className={`block w-full object-contain ${large ? 'max-h-[65dvh]' : 'max-h-[34rem]'}`} />
            <img src={afterUrl} alt={after.alt ?? after.label} className="absolute inset-0 block size-full object-contain" style={{ opacity: onion / 100 }} />
          </div>
          <div className="flex items-center gap-3 text-caption text-muted-foreground">
            <span>{before.label}</span>
            <input type="range" min={0} max={100} value={onion} aria-label={`Blend ${before.label} and ${after.label}`} onChange={(e) => setOnion(Number(e.target.value))} className="flex-1 accent-blue-500" />
            <span>{after.label} ({onion}%)</span>
          </div>
        </div>
      )}
      {caption ? <p className="text-caption text-muted-foreground">{caption}</p> : null}
    </div>
  );
}

// ── MediaCompare: Synced Video ──

function VideoCompare({ title, before, after, mode, caption, large }: MediaCompareProps & { large?: boolean }) {
  const shape = useShape();
  const beforeMedia = useMedia(before.src, false);
  const afterMedia = useMedia(after.src, false);
  const beforeUrl = beforeMedia.media && beforeMedia.media.kind !== 'frames' ? beforeMedia.media.url : null;
  const afterUrl = afterMedia.media && afterMedia.media.kind !== 'frames' ? afterMedia.media.url : null;
  const beforeEl = useRef<HTMLVideoElement>(null);
  const afterEl = useRef<HTMLVideoElement>(null);
  const [view, setView] = useState<'side-by-side' | 'wipe'>(mode === 'wipe' ? 'wipe' : 'side-by-side');
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [wipe, setWipe] = useState(50);

  useEffect(() => {
    if (beforeEl.current) beforeEl.current.playbackRate = speed;
    if (afterEl.current) afterEl.current.playbackRate = speed;
  }, [speed]);

  const togglePlay = (): void => {
    const a = beforeEl.current;
    const b = afterEl.current;
    if (!a && !b) return;
    if (playing) {
      a?.pause();
      b?.pause();
      setPlaying(false);
      return;
    }
    if (a) a.currentTime = time;
    if (b) b.currentTime = time;
    void Promise.allSettled([a?.play(), b?.play()]);
    setPlaying(true);
  };

  const seek = (next: number): void => {
    setTime(next);
    if (beforeEl.current) beforeEl.current.currentTime = next;
    if (afterEl.current) afterEl.current.currentTime = next;
  };

  if (!beforeUrl || !afterUrl) {
    return (
      <div className="grid gap-3 sm:grid-cols-2">
        {beforeUrl ? <video src={beforeUrl} controls className="w-full rounded" /> : <MediaPending label={before.label} error={beforeMedia.error} />}
        {afterUrl ? <video src={afterUrl} controls className="w-full rounded" /> : <MediaPending label={after.label} error={afterMedia.error} />}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="compact" variant="primary" onClick={togglePlay}>
          {playing ? <PauseCircle width={14} height={14} /> : <Play width={14} height={14} />}
          {playing ? 'Pause both' : 'Play synced'}
        </Button>
        <div className="inline-flex rounded-lg border border-border bg-surface-2 p-0.5 text-[11.5px]">
          <button type="button" onClick={() => setView('side-by-side')} className={`rounded-md px-2.5 py-0.5 font-medium ${view === 'side-by-side' ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'}`}>Side-by-side</button>
          <button type="button" onClick={() => setView('wipe')} className={`rounded-md px-2.5 py-0.5 font-medium ${view === 'wipe' ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'}`}>Wipe overlay</button>
        </div>
        <div className="inline-flex rounded-md border border-border bg-surface-2 p-0.5 text-[11px]">
          {[0.5, 1, 1.5].map((sp) => (
            <button key={sp} type="button" onClick={() => setSpeed(sp)} className={`rounded px-1.5 py-0.5 font-mono ${speed === sp ? 'bg-background text-foreground' : 'text-muted-foreground'}`}>{sp}×</button>
          ))}
        </div>
        <input
          type="range"
          min={0}
          max={duration || 10}
          step={0.1}
          value={time}
          aria-label={`Scrub ${title ?? 'video comparison'}`}
          onChange={(e) => seek(Number(e.target.value))}
          className="mx-1 min-w-28 flex-1 accent-blue-500"
        />
        <span className="font-mono text-caption tabular-nums text-muted-foreground">{formatTime(time)} / {formatTime(duration)}</span>
      </div>

      {view === 'side-by-side' ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className={`flex flex-col gap-1 overflow-hidden border border-border bg-background p-2 ${shape.container}`}>
            <span className="text-caption font-medium text-muted-foreground">{before.label}</span>
            <video ref={beforeEl} src={beforeUrl} muted playsInline preload="metadata"
              onLoadedMetadata={(e) => setDuration((d) => Math.max(d, e.currentTarget.duration || 0))}
              onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
              onEnded={() => setPlaying(false)}
              className={`w-full rounded ${large ? 'max-h-[60dvh]' : 'max-h-80'}`} />
          </div>
          <div className={`flex flex-col gap-1 overflow-hidden border border-border bg-background p-2 ${shape.container}`}>
            <span className="text-caption font-medium text-muted-foreground">{after.label}</span>
            <video ref={afterEl} src={afterUrl} muted playsInline preload="metadata"
              onLoadedMetadata={(e) => setDuration((d) => Math.max(d, e.currentTarget.duration || 0))}
              className={`w-full rounded ${large ? 'max-h-[60dvh]' : 'max-h-80'}`} />
          </div>
        </div>
      ) : (
        <div className={`relative w-full select-none overflow-hidden border border-border bg-background ${shape.container}`}>
          <video ref={afterEl} src={afterUrl} muted playsInline preload="metadata"
            onLoadedMetadata={(e) => setDuration((d) => Math.max(d, e.currentTarget.duration || 0))}
            onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
            onEnded={() => setPlaying(false)}
            className={`block w-full ${large ? 'max-h-[65dvh]' : 'max-h-[30rem]'}`} />
          <div className="absolute inset-0" style={{ clipPath: `inset(0 ${100 - wipe}% 0 0)` }}>
            <video ref={beforeEl} src={beforeUrl} muted playsInline preload="metadata" className="block size-full object-contain" />
          </div>
          <div className="pointer-events-none absolute inset-y-0 z-10 w-0.5 bg-white" style={{ left: `${wipe}%` }}>
            <span className="absolute left-1/2 top-1/2 flex size-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-border bg-background text-[11px] font-bold text-foreground shadow-md">↔</span>
          </div>
          <input type="range" min={2} max={98} value={wipe} aria-label={`Wipe ${before.label} and ${after.label}`} onChange={(e) => setWipe(Number(e.target.value))} className="absolute inset-0 z-20 size-full cursor-ew-resize opacity-0" />
        </div>
      )}
      {caption ? <p className="text-caption text-muted-foreground">{caption}</p> : null}
    </div>
  );
}

export function MediaCompareView(props: MediaCompareProps): ReactElement {
  const shape = useShape();
  const [open, setOpen] = useState(false);
  const label = props.title ?? `${props.before.label} vs. ${props.after.label}`;
  const renderBody = (large: boolean) => props.kind === 'audio'
    ? <AudioCompare {...props} large={large} />
    : props.kind === 'image'
      ? <ImageCompare {...props} large={large} />
      : <VideoCompare {...props} large={large} />;

  return (
    <>
      <figure className={`flex flex-col gap-3 border border-border bg-surface-1 p-3.5 shadow-surface-1 ${shape.container}`}>
        <figcaption className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Badge size="compact" color={props.kind === 'audio' ? 'blue' : props.kind === 'image' ? 'violet' : 'green'}>
              {props.kind === 'audio' ? 'Audio A/B' : props.kind === 'image' ? 'Image Compare' : 'Video Compare'}
            </Badge>
            <span className="truncate text-caption font-medium text-foreground">{label}</span>
          </div>
          <Button variant="ghost" size="icon-compact" type="button" aria-label={`Open ${label} full-screen`} onClick={() => setOpen(true)}>
            <Maximize01 width={14} height={14} />
          </Button>
        </figcaption>
        {renderBody(false)}
      </figure>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="lg" className="flex h-[calc(100dvh-2rem)] !max-w-[calc(100vw-2rem)] flex-col gap-3 overflow-hidden p-5">
          <DialogTitle className="pr-10">{label}</DialogTitle>
          <LightboxComments><div className="min-h-0 flex-1 overflow-auto">{open ? renderBody(true) : null}</div></LightboxComments>
        </DialogContent>
      </Dialog>
    </>
  );
}

// ── MediaGallery (grid + keyboard carousel Lightbox) ──

function GalleryTile({ item, index, onOpen }: { item: MediaGalleryProps['items'][number]; index: number; onOpen(): void }) {
  const shape = useShape();
  const still = item.kind !== 'video' && item.kind !== 'audio';
  const { media, error } = useMedia(item.src, still);
  const url = media && media.kind !== 'frames' ? media.url : null;
  const kind = item.kind ?? (media && media.kind !== 'frames' ? media.kind : 'image');

  return (
    <div className={`group/item flex flex-col overflow-hidden border border-border bg-background transition-colors hover:border-foreground/30 ${shape.container}`} {...commentItem(`items/${index}`, item.title ?? item.alt)}>
      <button type="button" onClick={onOpen} className="relative flex aspect-video w-full items-center justify-center overflow-hidden bg-surface-2 text-left">
        {url && kind === 'image' ? (
          <img src={url} alt={item.alt} className="size-full object-cover transition-transform duration-200 group-hover/item:scale-[1.02]" />
        ) : url && kind === 'video' ? (
          <video src={url} muted playsInline preload="metadata" className="size-full object-cover" />
        ) : url && kind === 'audio' ? (
          <div className="flex flex-col items-center gap-1.5 text-muted-foreground">
            <VolumeMax width={24} height={24} />
            <span className="text-caption font-medium text-foreground">{item.title ?? item.alt}</span>
          </div>
        ) : (
          <MediaPending label={item.alt} error={error} />
        )}
        <span className="absolute right-2 top-2 rounded bg-background/85 px-1.5 py-0.5 text-[10.5px] font-medium text-foreground opacity-0 transition-opacity group-hover/item:opacity-100">
          Expand
        </span>
      </button>
      <div className="flex items-start justify-between gap-2 px-2.5 py-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-caption font-medium text-foreground">{item.title ?? item.alt}</div>
          {item.caption ? <div className="line-clamp-2 text-[11.5px] text-muted-foreground">{item.caption}</div> : null}
        </div>
        <ItemComment path={`items/${index}`} label={item.title ?? item.alt} quote={item.caption ?? item.alt} />
      </div>
    </div>
  );
}

function LightboxMediaItem({ item }: { item: MediaGalleryProps['items'][number] }) {
  const still = item.kind !== 'video' && item.kind !== 'audio';
  const { media, error } = useMedia(item.src, still);
  const url = media && media.kind !== 'frames' ? media.url : null;
  const kind = item.kind ?? (media && media.kind !== 'frames' ? media.kind : 'image');
  if (!url) return <MediaPending label={item.alt} error={error} />;
  if (kind === 'video') return <video src={url} controls autoPlay className="max-h-[70dvh] max-w-full rounded-md" />;
  if (kind === 'audio') return <div className="flex w-full max-w-xl flex-col items-center gap-3 rounded-lg border border-border bg-surface-1 p-6"><VolumeMax width={28} height={28} /><audio src={url} controls className="w-full" /></div>;
  return <img src={url} alt={item.alt} className="max-h-[72dvh] max-w-full rounded-md object-contain" />;
}

export function MediaGalleryView({ title, columns, items }: MediaGalleryProps): ReactElement {
  const shape = useShape();
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const step = useCallback((delta: number) => {
    setActiveIndex((cur) => (cur === null ? null : (cur + delta + items.length) % items.length));
  }, [items.length]);

  const onScreen = usePaneActive();
  useEffect(() => {
    if (activeIndex === null || !onScreen) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'ArrowRight') { ev.preventDefault(); step(1); }
      else if (ev.key === 'ArrowLeft') { ev.preventDefault(); step(-1); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeIndex, step, onScreen]);

  const colsClass = columns === 2 ? 'sm:grid-cols-2' : columns === 4 ? 'sm:grid-cols-2 lg:grid-cols-4' : 'sm:grid-cols-2 lg:grid-cols-3';
  const active = activeIndex === null ? null : items[activeIndex] ?? null;

  return (
    <>
      <figure className={`flex flex-col gap-3 border border-border bg-surface-1 p-3.5 shadow-surface-1 ${shape.container}`}>
        <figcaption className="flex items-center justify-between gap-2">
          <span className="text-caption font-medium text-foreground">{title ?? 'Media Gallery'}</span>
          <span className="text-[11px] tabular-nums text-muted-foreground">{items.length} item{items.length === 1 ? '' : 's'} · click any to open lightbox</span>
        </figcaption>
        <div className={`grid gap-3 ${colsClass}`}>
          {items.map((item, index) => <GalleryTile key={`${item.src}:${index}`} item={item} index={index} onOpen={() => setActiveIndex(index)} />)}
        </div>
      </figure>

      <Dialog open={active !== null} onOpenChange={(open) => { if (!open) setActiveIndex(null); }}>
        <DialogContent size="lg" className="flex h-[calc(100dvh-2rem)] !max-w-[calc(100vw-2rem)] flex-col gap-3 overflow-hidden p-5">
          <DialogTitle className="flex items-center justify-between gap-3 pr-10">
            <span className="truncate">{active?.title ?? active?.alt ?? title ?? 'Media Gallery'}</span>
            {activeIndex !== null ? <span className="shrink-0 font-mono text-caption text-muted-foreground">{activeIndex + 1} / {items.length}</span> : null}
          </DialogTitle>
          <LightboxComments>
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3">
              {active ? <LightboxMediaItem item={active} /> : null}
              {active?.caption ? <p className="max-w-2xl text-center text-body text-muted-foreground">{active.caption}</p> : null}
              {items.length > 1 ? (
                <div className="flex items-center gap-2">
                  <Button size="compact" variant="secondary" type="button" onClick={() => step(-1)}><ChevronLeft width={14} height={14} />Previous</Button>
                  <Button size="compact" variant="secondary" type="button" onClick={() => step(1)}>Next<ChevronRight width={14} height={14} /></Button>
                </div>
              ) : null}
            </div>
          </LightboxComments>
        </DialogContent>
      </Dialog>
    </>
  );
}
