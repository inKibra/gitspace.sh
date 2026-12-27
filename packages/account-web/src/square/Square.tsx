// The square at the bottom left: what one can still set up, what's new, and tips, gone through with Prev and Next. It is
// mounted once, over the page, and never moves or narrows what it lies over: `--square-room` lets a list under it scroll
// its last row free, and `--square-width` says how much of the left edge it takes. Closed, it comes back with the next
// news, or from Settings › Profile.
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import type { SquareChange, SquareView } from '@gitspace/protocol/square';
import { whyAccount } from '@gitspace/protocol/teams';
import { Button, useSidebar } from '@gitspace/ui';
import { Check, ChevronLeft, ChevronRight, XClose } from '@untitledui/icons';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { liveNotices, liveState } from '../live-notices.js';
import { navigateProductUrl, setProductRoute, settingsForUrl, SETTINGS_DO_PARAM, SETTINGS_PART_PARAM } from '../routes.js';
import { rpcClient } from '../rpc-client.js';
import { useSynchronizedResource, useViewer } from '../SynchronizationProvider.js';
import { deckOf, firstCard, type Card, type CardAction } from './deck.js';
import { McpAddress } from './McpAddress.js';
import { NEWS } from './news.js';
import { useSquareEnd } from './SquareEnd.js';

const squareSource = liveState('settings:square', ['people', 'machines', 'inference', 'needs-you'].map(accountLiveKey), (signal) => rpcClient.settings.square.get({}, { signal }), liveNotices, false);
export function useSquareView() { return useSynchronizedResource('settings:square', squareSource); }
/** Changes what the square remembers. One that can't be saved is asked again the next time. */
export async function changeSquare(change: SquareChange): Promise<void> {
  const answer = await rpcClient.settings.square.set(change);
  if (answer.status === 'error') console.warn(JSON.stringify({ event: 'square_unsaved', kind: change.kind, message: answer.error.message }));
}

const NEWS_KEPT_MS = 31 * 24 * 60 * 60_000;
const SIZE = { width: 256, height: 304 }, MARGIN = 20;
/** The width from which a list of 820 px in the middle of the window leaves the square its room. */
const BESIDE_LIST = 1400;
/** A window lower than this shows the page, not the square. */
const LOWEST = 560;

/** Which place the square has now: over the bottom left (`bottom` px from it), at the end of a page's list, or none. */
type Place = { kind: 'corner'; bottom: number } | { kind: 'end'; element: HTMLElement } | null;
function useViewport(): { width: number; height: number } {
  const [size, setSize] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  useEffect(() => {
    const resize = (): void => setSize({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  return size;
}
/** `free`: the page is no list and no sidebar holds its left edge. */
function usePlace(free: boolean): Place {
  const { open, isMobile, width } = useSidebar(), end = useSquareEnd(), viewport = useViewport();
  const [foot, setFoot] = useState(0);
  // The sidebar's last row (name, Settings) stays free. The wide Board has none.
  useLayoutEffect(() => {
    const footer = document.querySelector('[data-sidebar="footer"]');
    if (!footer) { setFoot(0); return; }
    const measure = (): void => setFoot(Math.max(0, window.innerHeight - footer.getBoundingClientRect().top));
    const observer = new ResizeObserver(measure);
    observer.observe(footer);
    return () => observer.disconnect();
  }, [open, isMobile, width, free, viewport.height]);
  if (end !== null && (isMobile || viewport.width < BESIDE_LIST)) return { kind: 'end', element: end };
  if (isMobile || viewport.height < LOWEST) return null;
  const wide = width.endsWith('%') || Number.parseFloat(width) * (width.endsWith('rem') ? 16 : 1) >= SIZE.width + MARGIN;
  return end !== null || free || open && wide ? { kind: 'corner', bottom: foot > 0 ? foot + 8 : MARGIN } : null;
}

/** `settingsOpen`: Settings covers the page; what was done there is read once it closes. `free`: see `usePlace`.
 * `onCreate`: opens a new workspace, null where they may start none. */
export function Square({ settingsOpen, free, onCreate }: { settingsOpen: boolean; free: boolean; onCreate: (() => void) | null }) {
  const read = useSquareView(), view = read.value ?? null, viewer = useViewer(), place = usePlace(free);
  const refetch = useRef(read.refetch);
  refetch.current = read.refetch;
  const covered = useRef(settingsOpen);
  useEffect(() => {
    if (covered.current && !settingsOpen) void refetch.current();
    covered.current = settingsOpen;
  }, [settingsOpen]);
  // Whoever connected something elsewhere (an app, over MCP) comes back to the window.
  const [away, setAway] = useState(false);
  useEffect(() => {
    if (!away) return;
    const back = (): void => { setAway(false); void refetch.current(); };
    window.addEventListener('focus', back);
    return () => window.removeEventListener('focus', back);
  }, [away]);

  // What was news when the page opened stays in the deck after it was seen.
  const [since, setSince] = useState<string | null | undefined>(undefined);
  useEffect(() => { if (view !== null && since === undefined) setSince(view.newsSince); }, [view, since]);
  const news = useMemo(() => since === undefined || viewer === null ? [] : NEWS.filter(({ at, action }) => (since === null || at > since) && Date.now() - Date.parse(at) < NEWS_KEPT_MS && (action === undefined || whyAccount(viewer.accountRole, action) === null)), [since, viewer]);
  const fresh = view !== null && news.some(({ at }) => view.newsSince === null || at > view.newsSince);
  const [closed, setClosed] = useState(false);
  // Shown again in Settings.
  const hidden = view?.hidden === true, wasHidden = useRef(hidden);
  useEffect(() => { if (wasHidden.current && !hidden) setClosed(false); wasHidden.current = hidden; }, [hidden]);
  const shown = view !== null && viewer !== null && !settingsOpen && !closed && (!hidden || fresh) && since !== undefined;
  const drawn = shown && place !== null;

  const corner = drawn && place.kind === 'corner';
  useLayoutEffect(() => {
    const root = document.documentElement.style;
    if (!corner) return;
    root.setProperty('--square-room', `${SIZE.height + MARGIN}px`);
    root.setProperty('--square-width', `${SIZE.width + MARGIN + 12}px`);
    return () => { root.removeProperty('--square-room'); root.removeProperty('--square-width'); };
  }, [corner]);

  if (!drawn) return null;
  const go = ({ to }: CardAction): void => {
    if (to.kind === 'create') { onCreate?.(); return; }
    if (to.kind === 'link') { window.open(to.url, '_blank', 'noopener,noreferrer'); return; }
    if (to.kind === 'waits') { navigateProductUrl(setProductRoute(new URL(window.location.href), 'inbox')); return; }
    const url = settingsForUrl(to.page, null);
    if (to.part !== undefined) url.searchParams.set(SETTINGS_PART_PARAM, to.part);
    if (to.does !== undefined) url.searchParams.set(SETTINGS_DO_PARAM, to.does);
    navigateProductUrl(url);
  };
  const newest = news[0]?.at ?? null;
  const deck = <Deck view={view} news={news} staff={viewer.accountRole !== 'member'} acts={onCreate !== null} inline={place.kind === 'end'} onGo={go} onAway={() => setAway(true)} onTick={(id) => { void rpcClient.settings.joining.set({ kind: 'tick', id, done: true }).then(() => refetch.current()); }}
    onNews={() => { if (fresh && newest !== null) void changeSquare({ kind: 'news', at: newest }).then(() => refetch.current()); }}
    onClose={() => {
      setClosed(true);
      // Closing it says that its news was seen, or they would bring it back at once.
      void (async () => { if (fresh && newest !== null) await changeSquare({ kind: 'news', at: newest }); await changeSquare({ kind: 'hide' }); await refetch.current(); })();
    }} />;
  return place.kind === 'end' ? createPortal(deck, place.element) : <div className="fixed left-5 z-20" style={{ bottom: place.bottom }}>{deck}</div>;
}

const TONE: Readonly<Record<'step' | 'news' | 'tip' | 'done', string>> = { step: '#3b82f6', news: '#f97316', tip: '#a855f7', done: '#22c55e' };
const HEADING = { step: 'Get started', mcp: 'Get started', news: 'New', tip: 'Tip' } as const;

/** The deck itself. `inline`: it stands in the page, as wide as its list and as high as it needs. */
export function Deck({ view, news, staff, acts, inline, onGo, onAway, onTick, onNews, onClose }: {
  view: SquareView; news: typeof NEWS; staff: boolean; acts: boolean; inline: boolean; onGo(action: CardAction): void; onAway(): void; onTick?(id: string): void; onNews(): void; onClose(): void;
}) {
  const deck = useMemo(() => deckOf(view, news, { staff, acts, keyboard: window.matchMedia('(hover: hover)').matches, mac: /mac|iphone|ipad/iu.test(navigator.platform) }), [view, news, staff, acts]);
  // Named, not counted: a step that comes or goes leaves the card in front where it is.
  const [open, setOpen] = useState(() => firstCard(deck));
  const at = Math.max(0, deck.findIndex(({ id }) => id === open)), card = deck[at];
  const seen = useRef(onNews);
  seen.current = onNews;
  const kind = card?.kind;
  useEffect(() => { if (kind === 'news') seen.current(); }, [kind]);
  if (card === undefined) return null;
  const turn = (by: -1 | 1): void => { const next = deck[at + by]; if (next) setOpen(next.id); };
  const Icon = card.icon, tone = TONE[card.done !== null ? 'done' : card.kind === 'mcp' ? 'step' : card.kind];
  const [main, ...others] = card.actions;
  return <aside aria-label="Get started, news and tips" data-square={card.id} className={`flex flex-col overflow-hidden rounded-[18px] border border-border bg-card text-foreground ${inline ? 'mt-7 w-full' : 'shadow-[0_1px_2px_rgb(0_0_0/0.05),0_14px_32px_-14px_rgb(0_0_0/0.3)]'}`} style={inline ? undefined : SIZE}>
    <header className="flex shrink-0 items-center gap-2 py-1.5 pl-4 pr-1.5 text-[12.5px] font-semibold">{HEADING[card.kind]}
      <span className="ml-auto font-medium tabular-nums text-muted-foreground">{at + 1} of {deck.length}</span>
      <Button variant="ghost" size="icon-compact" aria-label="Close until there is something new" onClick={onClose}><XClose width={14} height={14} strokeWidth={1.9} /></Button>
    </header>
    <div aria-hidden className="h-0.5 shrink-0 bg-border"><i className="block h-full bg-foreground transition-[width] duration-150 motion-reduce:transition-none" style={{ width: `${((at + 1) / deck.length) * 100}%` }} /></div>
    <div className={`flex min-h-0 flex-1 flex-col items-start overflow-y-auto px-4 pt-3 ${inline ? 'pb-4' : 'pb-2'}`}>
      {card.kind === 'mcp' || card.kind === 'news' ? null : <span aria-hidden className="mb-2 grid size-8 shrink-0 place-items-center rounded-[10px]" style={{ color: `color-mix(in oklab, ${tone} 82%, var(--foreground))`, background: `color-mix(in oklab, ${tone} 15%, transparent)` }}>{card.done === null ? <Icon size={18} strokeWidth={1.8} /> : <Check width={18} height={18} strokeWidth={2.2} />}</span>}
      <h2 className="text-[15px] font-semibold leading-tight tracking-[-0.01em] [text-wrap:pretty]">{card.title}</h2>
      {card.text === null ? null : <p className="mt-1 text-[13px] leading-snug text-muted-foreground [text-wrap:pretty]">{card.text}</p>}
      {card.lines.length ? <ul className="mt-1 flex list-disc flex-col gap-1 pl-4 text-[13px] leading-snug text-muted-foreground">{card.lines.map((line) => <li key={line}>{line}</li>)}</ul> : null}
      {card.done !== null ? <p className="mt-2 line-clamp-2 text-[13px] font-medium [overflow-wrap:anywhere]" style={{ color: `color-mix(in oklab, ${TONE.done} 70%, var(--foreground))` }}>{card.done}</p>
        : card.kind === 'mcp' ? <div className="mt-2 w-full"><McpAddress address={`${window.location.origin}/mcp`} onCopy={onAway} /></div>
        : main || card.tick !== undefined ? <div className="mt-2.5 flex flex-wrap items-center gap-1.5">{main ? <Button variant="primary" size="compact" onClick={() => onGo(main)}>{main.label}</Button> : null}{card.tick === undefined ? null : <Button variant={main ? 'ghost' : 'primary'} size="compact" onClick={() => onTick?.(card.tick ?? '')}>I’ve done it</Button>}{others.map((action, index) => <Button key={action.label} variant={index === others.length - 1 ? 'ghost' : 'primary'} size="compact" onClick={() => onGo(action)}>{action.label}</Button>)}</div> : null}
    </div>
    <footer className="grid shrink-0 grid-cols-2 divide-x divide-border border-t border-border text-[13px] font-semibold">
      <button type="button" disabled={at === 0} onClick={() => turn(-1)} className="flex items-center justify-center gap-1 py-2.5 hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 disabled:pointer-events-none disabled:opacity-40"><ChevronLeft width={14} height={14} strokeWidth={1.9} />Prev</button>
      <button type="button" disabled={at === deck.length - 1} onClick={() => turn(1)} className="flex items-center justify-center gap-1 py-2.5 hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 disabled:pointer-events-none disabled:opacity-40">Next<ChevronRight width={14} height={14} strokeWidth={1.9} /></button>
    </footer>
  </aside>;
}
