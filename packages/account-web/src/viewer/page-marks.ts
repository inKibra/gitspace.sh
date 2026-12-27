// What a sealed page tells the viewer so places can be marked on it: how large it is, how far it is scrolled, and the
// words under a place. The page runs in an origin of its own, so it can only be asked by message, by a script put in
// front of its own. A page whose policy blocks that script answers nothing and takes no marks.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { z } from 'zod';

const IN_PAGE = `(() => {
  document.currentScript.remove();
  const tell = (message) => parent.postMessage({ gitspaceMarks: 1, ...message }, '*');
  const view = () => {
    const page = document.scrollingElement ?? document.documentElement;
    // A page shorter than its frame is as high as what is on it: its frame's height changes with the room it has.
    const height = page.scrollHeight > innerHeight ? page.scrollHeight : Math.min(innerHeight, Math.max(document.documentElement.offsetHeight, document.body?.scrollHeight ?? 0));
    tell({ kind: 'view', x: scrollX, y: scrollY, width: Math.max(page.scrollWidth, innerWidth), height: height || innerHeight });
  };
  // The words nearest the place, in the smallest thing under it that has any: between two cards, those of the nearer.
  const words = (x, y) => {
    for (let at = document.elementFromPoint(x, y); at; at = at.parentElement) {
      const name = (at.alt || at.getAttribute('aria-label') || '').trim();
      if (name) return name.slice(0, 280);
      const texts = document.createTreeWalker(at, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      let nearest = null;
      let least = Infinity;
      for (let seen = 0; seen < 5000 && texts.nextNode(); seen += 1) {
        if (!texts.currentNode.data.trim()) continue;
        range.selectNodeContents(texts.currentNode);
        for (const { left, right, top, bottom } of range.getClientRects()) {
          const away = Math.hypot(Math.max(left - x, 0, x - right), Math.max(top - y, 0, y - bottom));
          if (away < least) { least = away; nearest = texts.currentNode.parentElement; }
        }
      }
      const text = nearest?.innerText?.trim();
      if (text) return text.split('\\n')[0].slice(0, 280);
    }
    return '';
  };
  addEventListener('scroll', view, { passive: true });
  addEventListener('resize', view);
  addEventListener('load', view);
  addEventListener('DOMContentLoaded', () => { new ResizeObserver(view).observe(document.body ?? document.documentElement); view(); });
  addEventListener('message', ({ source, data }) => {
    if (source !== parent || data?.gitspaceMarks !== 1) return;
    if (data.kind === 'scroll') scrollBy(data.x, data.y);
    if (data.kind === 'show') scrollTo({ left: data.x - innerWidth / 2, top: data.y - innerHeight / 3, behavior: 'smooth' });
    if (data.kind === 'words') tell({ kind: 'words', id: data.id, words: words(data.x - scrollX, data.y - scrollY) });
  });
})()`;

/** The page with that script first, behind its document type, which decides how the browser lays it out. */
export function markable(html: string): string {
  const script = `<script>${IN_PAGE}</script>`;
  const type = /^\s*<!doctype[^>]*>/iu.exec(html)?.[0] ?? '';
  return type + script + html.slice(type.length);
}

const size = z.number().positive().max(1_000_000);
const offset = z.number().min(-1_000_000).max(1_000_000);
const PageMessageSchema = z.discriminatedUnion('kind', [
  z.object({ gitspaceMarks: z.literal(1), kind: z.literal('view'), x: offset, y: offset, width: size, height: size }),
  z.object({ gitspaceMarks: z.literal(1), kind: z.literal('words'), id: z.number(), words: z.string().max(1000) }),
]);

/** A page's size and how far it is scrolled, in its own pixels. */
export interface PageView { x: number; y: number; width: number; height: number }
/** How long a page has to say what is under a place. */
const WORDS_MS = 1_000;

/** The page in `frame`: its view (null until it answers), the words at a point of it, and scrolling it. */
export function usePage(frame: RefObject<HTMLIFrameElement | null>): { view: PageView | null; words(x: number, y: number): Promise<string>; scroll(x: number, y: number): void; show(x: number, y: number): void } {
  const [view, setView] = useState<PageView | null>(null);
  const asked = useRef(new Map<number, (words: string) => void>());
  const next = useRef(0);
  useEffect(() => {
    const hear = (event: MessageEvent<unknown>): void => {
      if (event.source === null || event.source !== frame.current?.contentWindow) return;
      const { data: message } = PageMessageSchema.safeParse(event.data);
      if (message?.kind === 'view') setView({ x: message.x, y: message.y, width: message.width, height: message.height });
      if (message?.kind === 'words') asked.current.get(message.id)?.(message.words);
    };
    window.addEventListener('message', hear);
    return () => window.removeEventListener('message', hear);
  }, [frame]);
  const tell = useCallback((message: { kind: 'scroll' | 'show' | 'words'; id?: number; x: number; y: number }): void => {
    // The page's origin is opaque, so no target origin can name it; nothing here is secret.
    frame.current?.contentWindow?.postMessage({ gitspaceMarks: 1, ...message }, '*');
  }, [frame]);
  const words = useCallback((x: number, y: number): Promise<string> => {
    const id = next.current++;
    const { promise, resolve } = Promise.withResolvers<string>();
    asked.current.set(id, resolve);
    const timer = setTimeout(() => resolve(''), WORDS_MS);
    tell({ kind: 'words', id, x, y });
    return promise.finally(() => { clearTimeout(timer); asked.current.delete(id); });
  }, [tell]);
  const scroll = useCallback((x: number, y: number) => tell({ kind: 'scroll', x, y }), [tell]);
  const show = useCallback((x: number, y: number) => tell({ kind: 'show', x, y }), [tell]);
  return { view, words, scroll, show };
}
