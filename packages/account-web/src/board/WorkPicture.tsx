import { useEffect, useRef, useState } from 'react';
import type { WorkspacePicture } from '@gitspace/protocol/account-directory';
import { rpcClient } from '../rpc-client.js';

/** Where each picture already asked for is, by its version, until that address ends. */
const known = new Map<string, Promise<{ url: string; until: number }>>();

async function placeOf(key: string, spaceId: string, { url, hash }: WorkspacePicture): Promise<string> {
  const before = await known.get(key)?.catch(() => null);
  if (before && before.until > Date.now()) return before.url;
  const asked = rpcClient.inspector.artifacts.file({ spaceId, url, hash }).then((file) => {
    if (file.status === 'error') throw file.error;
    return { url: file.value.url, until: Date.parse(file.value.expiresAt) };
  });
  known.set(key, asked);
  return (await asked).url;
}

/** The newest picture made in a workspace, read once its card comes on screen. Nothing stands there while it is read, nor
 * when it can't be. */
export function WorkPicture({ spaceId, picture }: { spaceId: string; picture: WorkspacePicture }) {
  const place = useRef<HTMLDivElement>(null), [src, setSrc] = useState<string | null>(null), key = `${spaceId} ${picture.url} ${picture.hash}`;
  useEffect(() => {
    const element = place.current;
    if (!element || typeof IntersectionObserver === 'undefined') return;
    let gone = false;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      observer.disconnect();
      void placeOf(key, spaceId, picture).then((url) => { if (!gone) setSrc(url); }, () => undefined);
    }, { rootMargin: '200px' });
    observer.observe(element);
    return () => { gone = true; observer.disconnect(); };
  }, [key]);
  return <div ref={place} className={src === null ? 'h-px' : 'mt-2.5 aspect-[16/9] overflow-hidden rounded-lg border border-border bg-muted'}>
    {src === null ? null : <img src={src} alt="The newest picture made here" className="size-full object-cover object-top" draggable={false} onError={() => { known.delete(key); setSrc(null); }} />}
  </div>;
}
