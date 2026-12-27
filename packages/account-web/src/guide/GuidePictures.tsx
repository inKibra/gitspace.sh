// The pictures of a Review Guide at a glance, at its top: small, in the guide's order, each before beside its after, with
// the section they belong to and the marks of their comments. One opens large, goes on to the next, and leads to its
// section; there a picture of the drive opens in the viewer, where it takes comments.
import type { ChangeGuideSection } from '@gitspace/protocol';
import { Button, Dialog, DialogContent, DialogTitle, useShape } from '@gitspace/ui';
import { ArrowRight, ChevronLeft, ChevronRight, ImageX } from '@untitledui/icons';
import { useContext, useEffect, useMemo, useState } from 'react';
import { useMedia } from '../blocks/MediaBlocks.js';
import { ic } from '../inspector/inspector-shared.js';
import { usePaneActive } from '../pane.js';
import { ResourceNavigation } from '../ResourceNavigation.js';
import { MediaPins } from '../resource-files.js';
import { SmallMarks } from '../viewer/small-marks.js';
import type { GuidePicture, GuidePictureItem } from './guide-pictures.js';

/** How many show at first: each picture is read whole, as nothing keeps a small copy. */
const AT_FIRST = 12;

/** `onLarge`: the picture is shown large, and what to do before the viewer opens it. */
function Still({ picture, onLarge }: { picture: GuidePicture; onLarge?: () => void }) {
  const pins = useMemo(() => picture.hash === null ? null : { [picture.src]: picture.hash }, [picture.src, picture.hash]);
  return <MediaPins.Provider value={pins}><ReadStill picture={picture} {...(onLarge ? { onLarge } : {})} /></MediaPins.Provider>;
}

function ReadStill({ picture, onLarge }: { picture: GuidePicture; onLarge?: () => void }) {
  const { media, error } = useMedia(picture.src, true);
  const openResource = useContext(ResourceNavigation);
  if (media?.kind === 'image') {
    const version = picture.hash ?? media.version;
    const marks = version !== undefined && picture.src.startsWith('drive://') ? <SmallMarks file={{ path: picture.src, hash: version }} /> : null;
    if (!onLarge) return <><img src={media.url} alt={picture.label} className="size-full object-cover object-top" />{marks}</>;
    const image = <><img src={media.url} alt={picture.label} className="block max-h-[70dvh] max-w-full object-contain" />{marks}</>;
    return marks && openResource ? <button type="button" aria-label={`Open ${picture.label} to comment`} className="relative block max-w-full cursor-zoom-in outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]"
      onClick={() => { onLarge(); openResource({ uri: picture.src, ...(version === undefined ? {} : { hash: version }) }); }}>{image}</button> : <span className="relative block max-w-full">{image}</span>;
  }
  if (error === null && media === null) return <span aria-busy="true" aria-label={`Loading ${picture.label}`} className="block size-full min-h-24 animate-pulse bg-surface-2" />;
  return <span role="img" aria-label={`${picture.label}: ${error ?? 'not a picture'}`} className="flex size-full min-h-24 flex-col items-center justify-center gap-1 p-2 text-center text-caption text-muted-foreground">
    {ic(ImageX, 18)}{onLarge ? error ?? 'Not a picture' : null}
  </span>;
}

export function GuidePictures({ items, sections, onOpenSection }: {
  items: readonly GuidePictureItem[];
  sections: readonly ChangeGuideSection[];
  onOpenSection(id: string): void;
}) {
  const shape = useShape();
  const onScreen = usePaneActive();
  const [all, setAll] = useState(false);
  const [at, setAt] = useState<number | null>(null);
  const open = at === null ? undefined : items[at];
  useEffect(() => {
    if (!open || !onScreen) return;
    const onKey = (event: KeyboardEvent): void => {
      const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
      if (step) { event.preventDefault(); setAt((now) => now === null ? null : (now + step + items.length) % items.length); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open === undefined, onScreen, items.length]);

  const nameOf = (item: GuidePictureItem): string | null => {
    const index = sections.findIndex((section) => section.id === item.sectionId), section = sections[index];
    return section ? `${index + 1}. ${section.title}` : null;
  };
  const shown = all ? items : items.slice(0, AT_FIRST);
  return <div data-guide-pictures="" className="flex flex-col gap-3">
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-x-3 gap-y-4">{shown.map((item, index) => {
      const section = nameOf(item), line = item.line || section || 'The change';
      return <li key={`${item.before?.src ?? ''} ${item.after.src}`} className="min-w-0">
        <button type="button" onClick={() => setAt(index)} aria-label={`Open ${line}${item.before ? ', before and after' : ''}`}
          className="group flex w-full cursor-zoom-in flex-col gap-1.5 text-left outline-none">
          <span className={`grid h-28 w-full gap-px overflow-hidden border border-border bg-border group-hover:border-foreground/30 group-focus-visible:ring-1 group-focus-visible:ring-[color:var(--focus-ring,#6B97FF)] ${item.before ? 'grid-cols-2' : 'grid-cols-1'} ${shape.container}`}>
            {(item.before ? [item.before, item.after] : [item.after]).map((picture, side) => <span key={side} className="relative min-w-0 overflow-hidden bg-surface-1">
              <Still picture={picture} />
              {item.before ? <span className="pointer-events-none absolute left-1.5 top-1.5 max-w-[calc(100%-0.75rem)] truncate rounded bg-background/85 px-1.5 py-0.5 text-[11px] font-medium text-foreground shadow-xs">{picture.label}</span> : null}
            </span>)}
          </span>
          <span className="flex w-full min-w-0 flex-col text-caption">
            <span className="truncate text-foreground">{line}</span>
            {section && section !== line ? <span className="truncate text-muted-foreground">{section}</span> : null}
          </span>
        </button>
      </li>;
    })}</ul>
    {shown.length < items.length ? <div><Button variant="tertiary" size="compact" type="button" onClick={() => setAll(true)}>Show all {items.length}</Button></div> : null}
    <Dialog open={open !== undefined} onOpenChange={(next) => { if (!next) setAt(null); }}>
      <DialogContent size="lg" className="flex max-h-[calc(100dvh-2rem)] !max-w-[calc(100vw-2rem)] flex-col gap-3 overflow-hidden bg-surface-1 p-4">
        <DialogTitle className="shrink-0 truncate pr-10">{open ? open.line || nameOf(open) || 'The change' : ''}</DialogTitle>
        {open ? <div className="flex min-h-0 flex-1 items-start justify-center gap-3 overflow-auto">
          {(open.before ? [open.before, open.after] : [open.after]).map((picture) => <figure key={`${picture.src} ${picture.label}`} className={`flex min-w-0 flex-col items-center gap-1.5 ${open.before ? 'max-w-[50%]' : ''}`}>
            {open.before ? <figcaption className="text-caption font-medium text-muted-foreground">{picture.label}</figcaption> : null}
            <Still picture={picture} onLarge={() => setAt(null)} />
          </figure>)}
        </div> : null}
        {open ? <div className="flex flex-wrap items-center gap-2">
          {items.length > 1 ? <>
            <Button size="compact" variant="secondary" type="button" onClick={() => setAt((now) => now === null ? null : (now - 1 + items.length) % items.length)}>{ic(ChevronLeft, 14)}Previous</Button>
            <Button size="compact" variant="secondary" type="button" onClick={() => setAt((now) => now === null ? null : (now + 1) % items.length)}>Next{ic(ChevronRight, 14)}</Button>
            <span className="text-caption tabular-nums text-muted-foreground">{(at ?? 0) + 1} of {items.length}</span>
          </> : null}
          {open.sectionId !== null ? <Button size="compact" variant="primary" type="button" className="ml-auto min-w-0" onClick={() => { const id = open.sectionId; setAt(null); if (id !== null) onOpenSection(id); }}>
            <span className="truncate">{nameOf(open)}</span>{ic(ArrowRight, 14)}
          </Button> : null}
        </div> : null}
      </DialogContent>
    </Dialog>
  </div>;
}
