// More about a workspace, beside its card or its row, while the pointer rests there: what its agent last wrote, what it
// asks with every answer, its goal, its pull request and its stack. Space keeps it open, Escape closes it.
import { Button } from '@gitspace/ui';
import { Check } from '@untitledui/icons';
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { GitSpaceMarkdown } from '../GitSpaceMarkdown.js';
import { renderRichInlineCode } from '../GitSpaceMarkdownRenderer.js';
import { useHeldActions } from '../inbox/held.js';
import { answerAsk } from '../inbox/useWaits.js';
import { stackOf } from '../sidebar/graph.js';
import { PrChip } from '../sidebar/parts.js';
import { StateChip } from './WorkCard.js';
import { WorkPicture } from './WorkPicture.js';
import { pullSays, sinceText, STATE_CHIP, type Work } from './work.js';

/** What a card has no room for. */
export interface PeekDetails {
  message: { text: string; at: Date | null } | null;
  /** What it asks: the words before the question, and every answer with what it means. */
  question: { id: string; before: string | null; choices: readonly { label: string; about: string | null }[] } | null;
  requirements: readonly { title: string; state: 'accepted' | 'review' | 'open' }[];
  /** The computer it is on. */
  computer: string | null;
}
export interface PeekFile { path: string; added: number; removed: number }
/** Reads it for a workspace, and keeps what it read; `files`: those its open pull request changes most, which come later.
 * Null: no panels. */
export interface PeekSource { read(work: Work): Promise<PeekDetails>; files(work: Work): Promise<readonly PeekFile[]> }
export const PeekDetailsContext = createContext<PeekSource | null>(null);
/** What the browser already has of it. */
export const knownOf = ({ item, ask }: Work): PeekDetails => ({
  message: item.summary?.preview ? { text: item.summary.preview, at: null } : null, question: ask ? { id: ask.questionId, before: null, choices: ask.choices.map((label) => ({ label, about: null })) } : null,
  requirements: [], computer: null,
});
/** Changes when there is something new to read of it. */
export const stampOf = ({ state, says, since, item: { summary } }: Work): string => JSON.stringify([state, says, since, summary?.preview, summary?.goal]);

/** The pointer rests this long before the panel opens, and this long on another card while one is open. */
const RESTS_MS = 450;
const READS_MS = 150;
const RESTS_ON_NEXT_MS = 140;
const LEAVES_MS = 220;
/** What is read has this long before the panel opens without it. */
const WAITS_MS = 350;
/** A resting hand still moves this much. */
const STILL_PX = 3;
const GAP = 10;
const EDGE = 12;
/** A message over a question that is longer than this begins short. */
const LONG_PX = 200;
const CARDS = '[data-card], [data-workspace-shortcut]';

interface Peeked { id: string; element: HTMLElement; pinned: boolean }

/** The card or row under `target`, unless the pointer is on something to press in it, such as an answer or its menu. */
function cardAt(host: HTMLElement, target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element) || !host.contains(target)) return null;
  const card = target.closest<HTMLElement>(CARDS), control = target.closest('button, a, input, textarea, [role="menuitem"]');
  // A row is itself a button, right in its place in the list.
  const row = card?.tagName === 'LI' && control?.parentElement === card;
  return card === null || (control !== null && card.contains(control) && !row) ? null : card;
}
const idOf = (card: HTMLElement): string | null => card.dataset.card ?? card.dataset.workspaceShortcut ?? null;

/** `has`: whether the card has a panel; it is asked before one opens, and begins to read it. */
function usePeek(root: RefObject<HTMLElement | null>, panel: RefObject<HTMLElement | null>, enabled: boolean, has: (id: string) => boolean): [Peeked | null, (next: Peeked | null) => void] {
  const [peeked, setPeeked] = useState<Peeked | null>(null);
  const now = useRef(peeked), known = useRef(has);
  now.current = peeked;
  known.current = has;
  useEffect(() => {
    if (!enabled) { setPeeked(null); return; }
    let timer: number | undefined, pressed = false, over: HTMLElement | null = null, at = { x: 0, y: 0 };
    const later = (run: () => void, ms: number): void => { window.clearTimeout(timer); timer = window.setTimeout(run, ms); };
    const show = (element: HTMLElement, pinned: boolean): void => {
      const id = idOf(element);
      if (id !== null && element.isConnected && known.current(id)) setPeeked({ id, element, pinned });
    };
    const move = (event: PointerEvent): void => {
      const host = root.current;
      if (!host || event.pointerType !== 'mouse') return;
      const target = event.target instanceof Node ? event.target : null;
      if (panel.current?.contains(target)) { window.clearTimeout(timer); over = null; return; }
      const card = pressed ? null : cardAt(host, target), still = card === over && Math.hypot(event.clientX - at.x, event.clientY - at.y) < STILL_PX;
      if (still) return;
      over = card;
      at = { x: event.clientX, y: event.clientY };
      const open = now.current;
      if (open?.pinned) { window.clearTimeout(timer); return; }
      if (card === null) { if (open) later(() => setPeeked(null), LEAVES_MS); else window.clearTimeout(timer); return; }
      if (open?.element === card) { window.clearTimeout(timer); return; }
      const openIt = (): void => { if (document.querySelector('[role="menu"]') === null) show(card, false); };
      if (open) { later(openIt, RESTS_ON_NEXT_MS); return; }
      // It is read a little before it opens.
      later(() => { const id = idOf(card); if (id !== null) known.current(id); later(openIt, RESTS_MS - READS_MS); }, READS_MS);
    };
    const down = (event: PointerEvent): void => {
      if (event.target instanceof Node && panel.current?.contains(event.target)) return;
      pressed = true;
      window.clearTimeout(timer);
      setPeeked(null);
    };
    const up = (): void => { pressed = false; };
    const scroll = (event: Event): void => {
      if (now.current?.pinned || (event.target instanceof Node && panel.current?.contains(event.target))) return;
      window.clearTimeout(timer);
      over = null;
      setPeeked(null);
    };
    const key = (event: KeyboardEvent): void => {
      const open = now.current;
      if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); setPeeked(null); return; }
      if (event.key !== ' ' || event.metaKey || event.ctrlKey || event.altKey) return;
      const focused = document.activeElement, card = focused instanceof HTMLElement && root.current ? cardAt(root.current, focused) : null;
      if (card === null && focused !== null && focused !== document.body) return;
      const element = card ?? open?.element ?? over;
      if (!element) return;
      event.preventDefault();
      window.clearTimeout(timer);
      if (open?.pinned && open.element === element) setPeeked(null);
      else show(element, true);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('pointerup', up, true);
    document.addEventListener('pointercancel', up, true);
    document.addEventListener('scroll', scroll, true);
    document.addEventListener('keydown', key, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('pointerup', up, true);
      document.removeEventListener('pointercancel', up, true);
      document.removeEventListener('scroll', scroll, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [enabled, panel, root]);
  return [peeked, setPeeked];
}

function Part({ title, side, children }: { title: ReactNode; side?: ReactNode; children: ReactNode }) {
  return <section className="mt-4 min-w-0">
    <h4 className="mb-1.5 flex min-w-0 items-center gap-2 text-[12px] font-semibold text-muted-foreground"><span className="min-w-0 truncate">{title}</span>{side ? <span className="ml-auto shrink-0 font-normal tabular-nums">{side}</span> : null}</h4>
    {children}
  </section>;
}

/** The agent's words, whole; over a question a long message begins short, so that the answers stay in sight. */
function Message({ text, short }: { text: string; short: boolean }) {
  const [whole, setWhole] = useState(false), [long, setLong] = useState(false);
  const words = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = words.current;
    if (!element) return;
    // Its height comes once the Markdown is drawn. One a little over the cut is shown whole.
    const measure = new ResizeObserver(() => setLong(element.offsetHeight > LONG_PX));
    measure.observe(element);
    return () => measure.disconnect();
  }, []);
  const cut = short && long && !whole;
  return <>
    <div className={cut ? 'max-h-[132px] overflow-hidden [mask-image:linear-gradient(#000_65%,transparent)]' : undefined}><div ref={words} className="text-[13.5px] leading-[1.5] text-foreground [&_:is(ul,ol)]:list-outside [&_:is(ul,ol)]:pl-5"><GitSpaceMarkdown>{text}</GitSpaceMarkdown></div></div>
    {short && long ? <Button variant="ghost" size="compact" className="-ml-2" onClick={() => setWhole(!whole)}>{whole ? 'Show less' : 'Read all of it'}</Button> : null}
  </>;
}

function Question({ work, question, onAct }: { work: Work; question: PeekDetails['question']; onAct(): void }) {
  const held = useHeldActions(), { line, item } = work;
  if (!line) return null;
  // The card's own answer to it is the same one.
  const key = `answer:${item.id}:${question?.id ?? line.key}`, state = held.state(key), projectId = item.workspace.projectId;
  const act = { question: 'Answer…', approval: 'Look at it…', review: 'Review…', stuck: 'Look at it…' }[line.kind];
  return <section className="mt-4 rounded-xl border border-border bg-surface-1 px-3.5 pb-3 pt-2.5" aria-label="What it asks">
    <div className="mb-1.5 flex items-center gap-2"><StateChip chip={work.chip} small /></div>
    <h3 className="text-pretty text-[15px] font-semibold leading-[1.3] text-foreground [overflow-wrap:anywhere]">{work.says}</h3>
    {question?.before ? <div className="mt-1 text-[13px] leading-[1.45] text-muted-foreground"><GitSpaceMarkdown>{question.before}</GitSpaceMarkdown></div> : null}
    {state?.kind === 'held' ? <p role="status" className="mt-2.5 text-[13px] font-medium text-foreground">You: {state.action.label}<Button variant="ghost" size="compact" className="ml-1" onClick={() => held.undo(key)}>Undo</Button></p>
      : state?.kind === 'sent' ? <p role="status" className="mt-2.5 text-[13px] text-muted-foreground">Answered</p>
      : line.kind === 'question' && question && question.choices.length > 0 ? <ul className="mt-2.5 flex flex-col gap-1.5">{question.choices.map(({ label, about }) => <li key={label}>
        <button type="button" onClick={() => held.hold(key, { label, about: work.title, run: () => answerAsk(projectId, item.id, question.id, label) })}
          className="w-full rounded-lg border border-border bg-card px-3 py-1.5 text-left outline-none transition-colors duration-80 hover:border-foreground/35 hover:bg-hover focus-visible:ring-2 focus-visible:ring-[#6B97FF]/60">
          <span className="block text-[13.5px] font-medium text-foreground">{label}</span>{about ? <span className="mt-0.5 block text-[12.5px] leading-[1.35] text-muted-foreground">{renderRichInlineCode(about)}</span> : null}
        </button></li>)}</ul>
      : <Button variant={line.kind === 'stuck' ? 'secondary' : 'primary'} size="sm" className="mt-2.5" onClick={onAct}>{act}</Button>}
    {state?.kind === 'failed' ? <p role="alert" className="mt-1.5 text-[12px] text-destructive">{state.error}</p> : null}
  </section>;
}

const MARK = { accepted: 'border-emerald-500 bg-emerald-500 text-white', review: 'border-[#6B97FF] text-[#6B97FF]', open: 'border-border text-transparent' };
const MARK_SAYS = { accepted: 'Accepted', review: 'Ready for you to accept', open: 'Open' };

function Panel({ work, works, details, files, pinned, now, row, onOpen, onAct, onShow }: { work: Work; works: readonly Work[]; details: PeekDetails; files: readonly PeekFile[]; pinned: boolean; now: number; row: boolean; onOpen(work: Work): void; onAct(work: Work): void; onShow(id: string): void }) {
  const { item } = work, pull = work.pulls.find(({ state }) => state === 'open' || state === 'draft') ?? work.pulls[0], says = pull ? pullSays(pull, item.summary?.pulls ?? []) : [], goal = item.summary?.goal ?? null, picture = item.summary?.picture ?? null;
  const stack = stackOf(works.map((other) => other.item), item.id), depth = (id: string | null): number => { const parent = stack.find((other) => other.id === id)?.stackedOn ?? null; return parent === null ? 0 : 1 + depth(parent); };
  const accepted = details.requirements.filter(({ state }) => state === 'accepted').length;
  return <>
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4 pt-3.5">
      <p className="flex min-w-0 items-center gap-2 text-[12px] text-muted-foreground">
        <span className="min-w-0 truncate font-semibold text-foreground">{item.name}</span><span className="shrink-0">{work.project}</span>{details.computer ? <span className="shrink-0">on {details.computer}</span> : null}
        <span className="ml-auto shrink-0">{work.runs ? <StateChip chip={STATE_CHIP.running} small /> : work.line ? null : <StateChip chip={work.chip} small />}</span>
      </p>
      {work.title !== item.name && (!work.line || work.title !== work.says) ? <h2 title={work.title} className="mt-1.5 line-clamp-2 text-pretty text-[15.5px] font-semibold leading-[1.3] tracking-[-0.01em] text-foreground">{work.title}</h2> : null}
      {details.message ? <Part title="Its last message" side={details.message.at ? sinceText(details.message.at, now) : null}><Message key={item.id} text={details.message.text} short={work.line !== null} /></Part> : null}
      <Question work={work} question={details.question} onAct={() => onAct(work)} />
      {row && picture ? <div className="mt-4"><WorkPicture spaceId={item.id} picture={picture} /></div> : null}
      {details.requirements.length ? <Part title={goal?.title ?? 'Goal'} side={`${accepted} of ${details.requirements.length} accepted`}><ul className="flex flex-col gap-1.5">{details.requirements.map(({ title, state }) => <li key={title} className="flex min-w-0 items-start gap-2 text-[13px] leading-[1.4]">
        <span role="img" aria-label={MARK_SAYS[state]} title={MARK_SAYS[state]} className={`mt-[2px] flex size-[14px] shrink-0 items-center justify-center rounded-full border ${MARK[state]}`}><Check width={9} height={9} strokeWidth={3} aria-hidden /></span>
        <span className={state === 'accepted' ? 'text-muted-foreground' : 'text-foreground'}>{title}</span></li>)}</ul></Part> : null}
      {pull ? <Part title={pull.title}>
        <p className="mb-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px] text-muted-foreground"><PrChip pr={pull} />{says.map(({ text, bad }) => <span key={text} className={bad ? 'font-medium text-destructive' : ''}>{text}</span>)}</p>
        {files.length ? <ul className="flex flex-col gap-0.5">{files.map(({ path, added, removed }) => <li key={path} className="flex min-w-0 items-baseline gap-2 text-[12px]"><span title={path} className="min-w-0 flex-1 truncate text-left font-mono text-[11.5px] text-foreground/85 [direction:rtl]"><bdi>{path}</bdi></span><span className="shrink-0 tabular-nums text-success">+{added.toLocaleString('en')}</span><span className="shrink-0 tabular-nums text-destructive">−{removed.toLocaleString('en')}</span></li>)}</ul> : null}
      </Part> : null}
      {stack.length > 1 ? <Part title="Its stack, in the order it merges"><ol className="flex flex-col">{stack.map((other) => <li key={other.id} style={{ paddingLeft: depth(other.id) * 16 }}>
        {other.id === item.id ? <span aria-current="true" className="block truncate rounded-md bg-hover px-2 py-1 text-[13px] font-semibold text-foreground">{other.name}</span>
          : <button type="button" onClick={() => onShow(other.id)} className="block w-full truncate rounded-md px-2 py-1 text-left text-[13px] text-foreground/85 outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-[#6B97FF]/60">{other.name}</button>}
      </li>)}</ol></Part> : null}
    </div>
    <footer className="flex shrink-0 items-center gap-3 border-t border-border px-4 py-2.5 text-[12px] text-muted-foreground">
      <Button variant="secondary" size="sm" onClick={() => onOpen(work)}>Open</Button>
      <span><kbd className="rounded border border-border px-1.5 py-px font-mono text-[11px]">{pinned ? 'Esc' : 'Space'}</kbd> {pinned ? 'closes it' : 'keeps it open'}</span>
    </footer>
  </>;
}

/** `root`: where the cards and rows are; `works`: all that stand there; `enabled`: not while a card is dragged. */
export function WorkPeek({ root, works, enabled, now, onOpen, onAct }: { root: RefObject<HTMLElement | null>; works: readonly Work[]; enabled: boolean; now: number; onOpen(work: Work): void; onAct(work: Work): void }) {
  const source = useContext(PeekDetailsContext), panel = useRef<HTMLDivElement>(null), [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const [shown, setShown] = useState<{ id: string; element: HTMLElement; details: PeekDetails } | null>(null), [files, setFiles] = useState<{ id: string; list: readonly PeekFile[] } | null>(null);
  const workOf = (id: string): Work | undefined => works.find(({ item }) => item.id === id);
  const [peeked, setPeeked] = usePeek(root, panel, enabled && source !== null, (id) => { const work = workOf(id); if (work) void source?.read(work).catch(() => undefined); return work !== undefined; });
  const next = peeked && workOf(peeked.id), latest = useRef(next), stamp = next ? stampOf(next) : null;
  latest.current = next;
  // The panel of the card before stays until this one's is read, or takes too long: then it opens with what is known.
  useEffect(() => {
    const work = latest.current;
    if (!source || !work || !peeked) { setShown(null); return; }
    let live = true;
    const show = (details: PeekDetails): void => { window.clearTimeout(late); if (live) setShown({ id: work.item.id, element: peeked.element, details }); };
    const late = window.setTimeout(() => { if (live) setShown((now) => now?.id === work.item.id ? now : { id: work.item.id, element: peeked.element, details: knownOf(work) }); }, WAITS_MS);
    source.read(work).then(show, () => show(knownOf(work)));
    source.files(work).then((list) => { if (live) setFiles({ id: work.item.id, list }); }, () => undefined);
    return () => { live = false; window.clearTimeout(late); };
  }, [source, peeked?.id, peeked?.element, stamp]);
  const work = peeked && shown ? workOf(shown.id) : undefined, element = peeked && shown ? shown.element : undefined;
  useLayoutEffect(() => {
    const box = panel.current;
    if (!box || !element) { setPlace(null); return; }
    const settle = (): void => {
      const card = element.getBoundingClientRect(), { width, height } = box.getBoundingClientRect(), right = card.right + GAP, left = card.left - GAP - width;
      setPlace({
        left: right + width <= window.innerWidth - EDGE ? right : left >= EDGE ? left : window.innerWidth - EDGE - width,
        top: Math.max(EDGE, Math.min(card.top, window.innerHeight - EDGE - height)),
      });
    };
    settle();
    const measure = new ResizeObserver(settle);
    measure.observe(box);
    window.addEventListener('resize', settle);
    return () => { measure.disconnect(); window.removeEventListener('resize', settle); };
  }, [element, work?.item.id]);
  // The card it belongs to is marked: the panel may stand far from the pointer.
  useEffect(() => {
    if (!element) return;
    element.dataset.peeked = '';
    return () => { delete element.dataset.peeked; };
  }, [element]);
  if (!peeked || !shown || !work) return null;
  return createPortal(<div ref={panel} data-peek={work.item.id} data-pinned={peeked.pinned || undefined} role="group" aria-label={`More about ${work.item.name}`}
    className="fixed z-[60] flex max-h-[min(78vh,760px)] w-[440px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-2xl border border-foreground/15 bg-card text-foreground shadow-[0_24px_60px_-18px_rgba(0,0,0,0.45)] transition-[left,top] duration-100 motion-reduce:transition-none"
    style={place ?? { left: 0, top: 0, visibility: 'hidden' }}>
    <Panel work={work} works={works} details={shown.details} files={files?.id === work.item.id ? files.list : []} pinned={peeked.pinned} now={now} row={shown.element.tagName === 'LI'}
      onOpen={(opened) => { setPeeked(null); onOpen(opened); }} onAct={(acted) => { setPeeked(null); onAct(acted); }}
      onShow={(id) => setPeeked({ ...peeked, id })} />
  </div>, document.body);
}
