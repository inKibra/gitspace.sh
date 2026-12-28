import { ScrollArea } from '@gitspace/ui';
import { ChevronRight, Cube01 } from '@untitledui/icons';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import { PHASE_LABEL, type WorkspaceView } from '../GitSpaceShell.js';
import { useNow } from '../pane.js';
import { AgentChip, QuietLine, StandingCard, WorkCard, type StackLine } from './WorkCard.js';
import { WorkPeek } from './WorkPeek.js';
import { StackPile } from '../sidebar/parts.js';
import { downward, matters, phasesOf, pileOf, shows, stageOf, tracks, type Run, type Stage, type Standing, type Work, type WorkFilter, type WorkPhase } from './work.js';

/** Quiet lines a phase shows before one asks for the rest. */
const QUIET_SHOWN = 4;
/** How far a press moves before it carries the card. */
const DRAG_AFTER = 5;

/** What a card's height comes to, near enough to share a phase's cards out evenly over its columns. */
function weight({ state, says, title, note, ask, item }: Work): number {
  const lines = (text: string | null, width: number): number => text === null ? 0 : Math.ceil(text.length / width);
  return 92 + lines(says, 30) * 21 + (state === 'needs' ? 40 + (ask ? ask.choices.length * 22 : 0) + Math.min(2, lines(title, 40)) * 19 : 0) + Math.min(3, lines(note, 42)) * 19 + (item.summary?.goal?.step ? 24 : 0);
}

/** The members of a stack that stand under its head as cards: all of an unfolded one, else those that need somebody; the
 * others are its pile. */
function stood({ members }: Run, open: boolean): { out: readonly Work[]; piled: readonly Work[] } {
  return open ? { out: members, piled: [] } : { out: members.filter(({ state }) => state === 'needs'), piled: members.filter(({ state }) => state !== 'needs') };
}

/** `runs` over `count` columns: each goes to the shortest so far, the first to the first. */
function sharedOut(runs: readonly Run[], count: number, open: ReadonlySet<string>): Run[][] {
  const columns = Array.from({ length: count }, (): { runs: Run[]; height: number } => ({ runs: [], height: 0 }));
  for (const run of runs) {
    const shortest = columns.reduce((least, column) => column.height < least.height ? column : least), { out, piled } = stood(run, open.has(run.key));
    shortest.runs.push(run);
    shortest.height += [run.head, ...out].reduce((sum, work) => sum + weight(work), 0) + (piled.length || out.length ? 38 : 0);
  }
  return columns.map((column) => column.runs);
}

/** The width of `ref`'s element, in steps so that a drag of the edge draws again only now and then. */
function useWidth(ref: RefObject<HTMLElement | null>, first: number): number {
  const [width, setWidth] = useState(first);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const measure = (): void => { if (element.offsetWidth > 0) setWidth(Math.floor(element.offsetWidth / 8) * 8); };
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** Cards that stand elsewhere than before the last change of `key` glide there: `before` is measured as that change is
 * drawn, so a drag of the edge or a pick shows where each went. */
function useGlide(root: RefObject<HTMLElement | null>, key: string): void {
  const drawn = useRef(key), settled = useRef(false), before = useRef<ReadonlyMap<string, DOMRect> | null>(null);
  const measure = (): Map<string, DOMRect> => new Map([...root.current?.querySelectorAll<HTMLElement>('[data-card]') ?? []].map((card) => [card.dataset.card ?? '', card.getBoundingClientRect()]));
  if (drawn.current !== key) { before.current = settled.current ? measure() : null; drawn.current = key; }
  // The first widths measured only find the page its shape.
  useEffect(() => { const timer = window.setTimeout(() => { settled.current = true; }, 400); return () => window.clearTimeout(timer); }, []);
  useLayoutEffect(() => {
    const was = before.current;
    before.current = null;
    if (!was || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    for (const card of root.current?.querySelectorAll<HTMLElement>('[data-card]') ?? []) {
      const from = was.get(card.dataset.card ?? ''), to = card.getBoundingClientRect();
      if (from && Math.abs(from.left - to.left) + Math.abs(from.top - to.top) > 2) card.animate?.([{ transform: `translate(${from.left - to.left}px, ${from.top - to.top}px)` }, { transform: 'none' }], { duration: 220, easing: 'cubic-bezier(.2,.7,.2,1)' });
    }
  }, [key, root]);
}

/** Whether a click or a press is the card's own: not one of its buttons', nor of a menu it opened (which React also hands
 * to the card, though it stands elsewhere). */
const onCard = ({ currentTarget, target }: { currentTarget: HTMLElement; target: EventTarget }): boolean => target instanceof Element && currentTarget.contains(target) && target.closest('button, a, input, textarea') === null;

/** A card on its way: where it is, the phase under it, and why it may not go there. */
interface Carried { work: Work; x: number; y: number; dx: number; dy: number; width: number; over: string | null; stands: string | undefined; why: string | null }

/** Where a card can go: a phase, or beside its project's agent. */
export type Destination = WorkspaceView['phase'] | 'pinned';
const DESTINATIONS: readonly Destination[] = ['plan', 'code', 'review', 'ship', 'pinned'];
const placeOf = ({ item }: Work): Destination | null => item.pinned ? 'pinned' : item.phase;

/** The phase under a point: the nearest `[data-column]` of the elements there. */
function phaseAt(x: number, y: number): string | null {
  for (const element of document.elementsFromPoint(x, y)) {
    const key = element.closest<HTMLElement>('[data-column]')?.dataset.column;
    if (key !== undefined) return key;
  }
  return null;
}

/** How a row stands in its stack: `stacked` under its head; the head's own `fold`, null for one without members; `dimmed`:
 * only there to keep the stack whole; `elsewhere`: in another phase than its own. */
export interface RowPlace { stacked: boolean; fold: { open: boolean } | null; dimmed: boolean; elsewhere: boolean }

/** The left inset of what stands under a head in the list, and the line that leads there from it. */
const PILE_INSET = 32;
const GUIDES: readonly number[] = [8];

export interface WorkBoardProps {
  works: readonly Work[];
  filter: WorkFilter;
  /** Shows every quiet workspace, as while one of them all is picked. */
  whole: boolean;
  /** Whether a card says its project: not while one is picked. */
  projects: boolean;
  /** Fixes how it is drawn: the list while it chooses, and a phone's page. */
  stage?: Stage | undefined;
  /** Drawn before the page is measured. */
  firstWidth: number;
  selectedId: string | null;
  /** The phases folded away. */
  folded: ReadonlySet<string>;
  onFold(phase: string): void;
  onOpen(work: Work): void;
  /** Goes to where what a card asks is dealt with. */
  onAct(work: Work): void;
  /** What stands over the phases: each project's agent and its pinned workspaces. `agentRow`: an agent in the list. */
  standing: readonly Standing[];
  agentRow(project: Standing): ReactNode;
  /** Moves a card; `refusal` says why one can't go there. Null: nothing moves. */
  onMove: ((work: Work, to: Destination) => void) | null;
  refusal(work: Work, to: Destination): string | null;
  stackOf(work: Work): StackLine | null;
  /** Who stands in one stack with a workspace. */
  kinOf(work: Work): ReadonlySet<string>;
  menu(work: Work): ReactNode;
  volume(work: Work): ReactNode;
  /** The workspace as a row of the list, as `place` says it stands there. */
  row(work: Work, place: RowPlace): ReactNode;
  /** The stacks the list folds, those the Board unfolds, and what does either; `onPile` opens a member from its pile. */
  stacks: { collapsed: ReadonlySet<string>; open: ReadonlySet<string> };
  onStack(key: string, open: boolean, where: 'list' | 'board'): void;
  onPile(work: Work): void;
  /** Where the list shows what a choice would make of a stack: after which row or heading (`heading-<phase>`). */
  landing?: { after: string; ghost: ReactNode } | null;
  /** Over the phases, and under them: what the list has besides (starred, recent, archived). */
  before?: ReactNode;
  after?: ReactNode;
}

/**
 * The work, always by phase: the sidebar's list and the Board are this one page at different widths. Narrow, each
 * workspace is a row under its phase; wider, a card; from there the phases stand side by side, and a card is dragged to
 * another one to move its phase, or up beside the project's agent to pin it. A phase with nothing in it stays, narrow, to
 * drop a card on. A stack stands whole in its head's phase: rows under the head, or a pile that folds; on the Board the pile
 * is how it begins. Under each other the phases run from Ship to Plan.
 */
export function WorkBoard({ works, filter, whole, projects, stage: fixed, firstWidth, selectedId, folded, onFold, onOpen, onAct, onMove, refusal, standing, agentRow, stackOf, kinOf, menu, volume, row, stacks, onStack, onPile, landing = null, before, after }: WorkBoardProps) {
  const root = useRef<HTMLDivElement>(null), width = useWidth(root, firstWidth), stage = fixed ?? stageOf(width), now = useNow(60_000);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set()), [hovered, setHovered] = useState<string | null>(null), [carried, setCarried] = useState<Carried | null>(null), [restingOpen, setRestingOpen] = useState(false);
  const phases = useMemo(() => phasesOf(works, filter), [works, filter]);
  const plan = tracks(width, phases.map(({ key, loud, quiet }) => folded.has(key) ? { loud: 0, quiet: 0 } : { loud: loud.length, quiet: quiet.length }));
  const cards = (index: number): number => stage === 'columns' ? plan[index]?.cards ?? 1 : stage === 'cards' && width >= 640 ? 2 : 1;
  useGlide(root, JSON.stringify([stage, filter, phases.map(({ key, loud }, index) => [key, cards(index), loud.map((run) => [run.head.item.id, ...stood(run, stacks.open.has(run.key)).out.map(({ item }) => item.id)])])]));
  const kin = useMemo(() => { const work = hovered === null ? undefined : works.find(({ item }) => item.id === hovered); return work ? kinOf(work) : new Set<string>(); }, [hovered, works, kinOf]);

  const carry = (work: Work, event: ReactPointerEvent<HTMLElement>): void => {
    if (!onMove || stage === 'rows' || event.button !== 0 || event.pointerType === 'touch' || !onCard(event)) return;
    const card = event.currentTarget.getBoundingClientRect(), start = { x: event.clientX, y: event.clientY };
    // A member stands in its head's phase: dropped there it stays as it is, and its own phase is no move either.
    const stands = event.currentTarget.closest<HTMLElement>('[data-column]')?.dataset.column, moves = (to: Destination): boolean => to !== stands && to !== placeOf(work);
    let last: Carried | null = null;
    const move = (pointer: PointerEvent): void => {
      if (!last && Math.hypot(pointer.clientX - start.x, pointer.clientY - start.y) < DRAG_AFTER) return;
      const over = phaseAt(pointer.clientX, pointer.clientY), to = DESTINATIONS.find((place) => place === over);
      last = { work, x: pointer.clientX, y: pointer.clientY, dx: start.x - card.left, dy: start.y - card.top, width: card.width, over, stands, why: to && moves(to) ? refusal(work, to) : null };
      setCarried(last);
    };
    // The page's text is not selected on the way: the next press on it would drag that.
    const still = (event: Event): void => event.preventDefault();
    const end = (drop: boolean): void => {
      window.removeEventListener('selectstart', still);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', escape, true);
      if (!last) return;
      const to = DESTINATIONS.find((place) => place === last?.over);
      setCarried(null);
      // The click that follows a drag, in the same task, does not open the card.
      const swallow = (click: MouseEvent): void => click.stopPropagation();
      window.addEventListener('click', swallow, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener('click', swallow, { capture: true }));
      if (drop && to && moves(to)) onMove(work, to);
    };
    const up = (): void => end(true), cancel = (): void => end(false);
    const escape = (key: KeyboardEvent): void => { if (key.key === 'Escape') { key.stopPropagation(); end(false); } };
    window.addEventListener('selectstart', still);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', escape, true);
  };
  const keys = (work: Work, event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter') { event.preventDefault(); onOpen(work); return; }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const all = [...root.current?.querySelectorAll<HTMLElement>('[data-card]') ?? []];
    all[all.indexOf(event.currentTarget) + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
  };
  const placed = (work: Work, children: ReactNode, carries = true, shape = 'rounded-[14px]', dimmed = false): ReactNode => <article key={work.item.id} data-card={work.item.id} data-state={work.state} aria-label={work.item.name} aria-current={selectedId === work.item.id || undefined} tabIndex={0}
    onClick={(event) => { if (onCard(event)) onOpen(work); }} onKeyDown={(event) => keys(work, event)} onPointerDown={carries ? (event) => carry(work, event) : undefined} onPointerEnter={() => setHovered(work.item.id)} onPointerLeave={() => setHovered(null)}
    className={`group/work relative min-w-0 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-[#6B97FF]/60 data-[peeked]:after:pointer-events-none data-[peeked]:after:absolute data-[peeked]:after:inset-0 data-[peeked]:after:rounded-[inherit] data-[peeked]:after:shadow-[inset_0_0_0_1.5px_#6B97FF] ${shape} ${dimmed ? 'opacity-40' : ''}`}>{children}</article>;
  const card = (work: Work, head: Work): ReactNode => placed(work, <WorkCard work={work} now={now} project={projects ? work.project : null} stack={stackOf(work)} menu={menu(work)} volume={volume(work)} lifted={carried?.work.item.id === work.item.id} kin={kin.has(work.item.id) && hovered !== work.item.id} elsewhere={!head.item.pinned && work.item.phase !== head.item.phase} onAct={() => onAct(work)} />, true, undefined, !shows(work, filter));

  const inPile = (run: Run, piled: readonly Work[], inset: number, guides: readonly number[], where: 'list' | 'board'): ReactNode => <StackPile head={run.head.item.name} members={pileOf(piled, filter)} inset={inset} guides={guides} selectedId={selectedId}
    onExpand={() => onStack(run.key, true, where)} onOpen={(id) => { const work = piled.find(({ item }) => item.id === id); if (work) onPile(work); }} />;
  // On the Board a stack stands together in its head's phase: the head's card, whoever needs somebody under it, and the
  // others as a pile until it is unfolded.
  const stackOfCards = (run: Run, draw: (work: Work) => ReactNode): ReactNode => {
    if (!run.members.length) return draw(run.head);
    const open = stacks.open.has(run.key), { out, piled } = stood(run, open), foldable = open && run.members.some(({ state }) => state !== 'needs');
    return <div key={run.key} data-stack={run.head.item.id} className="flex min-w-0 flex-col gap-2">
      {draw(run.head)}
      <div className="ml-2 flex min-w-0 flex-col gap-2 border-l border-border pl-2.5">
        {foldable ? <button type="button" aria-expanded aria-label={`Collapse ${run.head.item.name}'s stack`} onClick={() => onStack(run.key, false, 'board')} className="flex items-center gap-1 self-start rounded-md px-1 text-[12px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-[#6B97FF]/50"><ChevronRight width={12} height={12} strokeWidth={2} aria-hidden className="rotate-90" />{run.members.length} stacked on it</button> : null}
        {out.map(draw)}
        {piled.length ? <ul className="-ml-0.5">{inPile(run, piled, 6, [], 'board')}</ul> : null}
      </div>
    </div>;
  };
  const landed = (key: string): ReactNode => landing?.after === key ? landing.ghost : null;
  const stackOfRows = (run: Run): ReactNode => {
    const open = whole || !stacks.collapsed.has(run.key), at = (work: Work, stacked: boolean, fold: RowPlace['fold']): ReactNode => <Fragment key={work.item.id}>{row(work, { stacked, fold, dimmed: !shows(work, filter), elsewhere: stacked && !run.head.item.pinned && work.item.phase !== run.head.item.phase })}{landed(work.item.id)}</Fragment>;
    return <Fragment key={run.key}>{at(run.head, false, run.members.length ? { open } : null)}{open ? run.members.map((work) => at(work, true, null)) : inPile(run, run.members, PILE_INSET, GUIDES, 'list')}</Fragment>;
  };

  const quietOf = (phase: WorkPhase): ReactNode => {
    if (!phase.quiet.length) return null;
    const only = whole || filter === 'quiet', shown = stage === 'rows' && phase.loud.length ? 0 : QUIET_SHOWN, all = only || unfolded.has(phase.key) || (shown > 0 && phase.quiet.length <= shown + 1);
    // The open workspace stays in the list, folded or not.
    const lines = all ? phase.quiet : phase.quiet.filter(({ head, members }, index) => index < shown || [head, ...members].some(({ item }) => item.id === selectedId));
    const count = phase.quiet.reduce((sum, { members }) => sum + 1 + members.length, 0);
    const toggle = (): void => setUnfolded((current) => { const next = new Set(current); if (!next.delete(phase.key)) next.add(phase.key); return next; });
    return <div className="@container flex min-w-0 flex-col" data-quiet="">
      {only ? null : <button type="button" aria-expanded={lines.length === phase.quiet.length} onClick={toggle} className={`flex items-baseline gap-1.5 rounded-md py-1 pr-1.5 ${stage === 'rows' ? 'pl-4' : 'pl-1.5'} text-left text-[12.5px] font-semibold text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-[#6B97FF]/50`}>
        Quiet <span className="font-normal tabular-nums">{count}</span>{unfolded.has(phase.key) || !all ? <span className="ml-auto text-[12px] font-normal">{unfolded.has(phase.key) ? 'Fold' : 'Show all'}</span> : null}
      </button>}
      {stage === 'rows' ? lines.map(stackOfRows) : lines.flatMap(({ head, members }) => [head, ...members].map((work) => <div key={work.item.id} className={work === head ? 'min-w-0' : 'ml-2.5 min-w-0 border-l border-border pl-1'}>{placed(work, <QuietLine work={work} now={now} project={projects && work === head ? work.project : null} />, true, 'rounded-md', !shows(work, filter))}</div>))}
    </div>;
  };
  const headOf = (phase: WorkPhase): ReactNode => {
    const { needs, rest } = matters(phase), open = !folded.has(phase.key), small = stage === 'rows';
    return <button type="button" aria-expanded={open} data-group-heading="" onClick={() => onFold(phase.key)} title={open ? `Fold ${phase.label}` : `Show ${phase.label}`}
      className={`group/head flex w-full min-w-0 items-baseline gap-2 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-[#6B97FF]/50 ${small ? 'pb-1 pl-4 pr-2 pt-3' : 'px-1 pb-2 pt-1.5'}`}>
      <span className={`shrink-0 font-semibold tracking-[-0.01em] ${small ? 'text-[13px]' : 'text-[15px]'} ${phase.own.length || phase.loud.length || phase.quiet.length ? 'text-foreground' : 'text-muted-foreground'}`}>{phase.label}</span>
      <span className="min-w-0 truncate text-[12.5px] text-muted-foreground">
        {filter === 'all' ? <>{needs ? <span className="font-semibold" style={{ color: 'color-mix(in oklab, #f97316 72%, var(--foreground))' }}>{needs}</span> : null}{needs && rest ? ', ' : ''}{rest}</> : phase.own.length || ''}
      </span>
      <ChevronRight width={12} height={12} strokeWidth={2} aria-hidden className={`ml-auto shrink-0 self-center text-muted-foreground transition-[rotate,opacity] duration-80 ${open ? 'rotate-90 opacity-0 group-hover/head:opacity-100' : ''}`} />
    </button>;
  };
  const inside = (phase: WorkPhase, index: number): ReactNode => {
    if (stage === 'rows') return <><ul className="flex flex-col">{phase.loud.map(stackOfRows)}</ul>{quietOf(phase)}</>;
    const columns = sharedOut(phase.loud, phase.loud.length ? cards(index) : 1, stacks.open), last = columns.length - 1;
    return <div className="flex min-w-0 items-start gap-3">{columns.map((held, column) => <div key={column} className="flex min-w-0 max-w-[560px] flex-1 flex-col gap-2.5">
      {held.map((run) => stackOfCards(run, (work) => card(work, run.head)))}{column === last ? quietOf(phase) : null}
    </div>)}</div>;
  };
  const target = (key: string): string => carried && carried.over === key && key !== placeOf(carried.work) && key !== carried.stands && key !== 'unknown' ? carried.why ? 'shadow-[inset_0_0_0_1.5px_color-mix(in_oklab,var(--destructive)_55%,transparent)]' : 'bg-[#6B97FF]/8 shadow-[inset_0_0_0_1.5px_#6B97FF]' : '';
  const over = DESTINATIONS.find((place) => place === carried?.over), from = carried && placeOf(carried.work);
  const standingCard = (work: Work, agent: boolean, name: string): ReactNode => placed(work, <StandingCard work={work} now={now} agent={agent} project={projects ? name : null} menu={menu(work)} volume={volume(work)} lifted={carried?.work.item.id === work.item.id} onAct={() => onAct(work)} />, !agent, undefined, !shows(work, filter));
  // Under each other, the agents of several projects that have nothing going on and nothing pinned share one line.
  const rests = ({ agent, pinned, marked }: Standing): boolean => standing.length > 1 && !marked && pinned.length === 0 && agent?.state === 'standing' && agent.item.id !== selectedId;
  const resting = standing.filter(rests), awake = restingOpen ? standing : standing.filter((project) => !rests(project));
  const restingLine = <button type="button" aria-expanded={restingOpen} onClick={() => setRestingOpen((open) => !open)} className="flex h-8 w-full items-center gap-2 rounded-[10px] px-2 text-left text-[13px] text-foreground/90 outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-[#6B97FF]/50">
    <Cube01 width={14} height={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-muted-foreground" />Project agents<span className="tabular-nums text-muted-foreground">{resting.length}</span><ChevronRight width={12} height={12} strokeWidth={2} aria-hidden className={`ml-auto shrink-0 text-muted-foreground transition-[rotate] duration-80 ${restingOpen ? 'rotate-90' : ''}`} />
  </button>;
  // Over the phases, one row: each project's agent with its pinned workspaces. A card is dropped there to pin it.
  const strip = <div data-column="pinned" aria-label="Project agents and pinned workspaces" role="group" className={`relative rounded-2xl transition-colors duration-150 ${stage === 'columns' ? 'mx-2.5 mb-2' : 'mb-1 mt-1'} ${target('pinned')}`}>
    <div className={stage === 'columns' ? 'flex items-start gap-2 overflow-x-auto [scrollbar-width:none]' : 'flex flex-col gap-2'}>
      {stage === 'columns' && standing.length > 1 ? <span className="shrink-0 py-1.5 pr-1 text-[12.5px] text-muted-foreground">Project agents</span> : null}
      {stage === 'columns' ? standing.map(({ id, name, agent, pinned }) => <div key={id} className={`flex shrink-0 items-start gap-2 ${pinned.length && standing.length > 1 ? 'mx-2 first:ml-0' : ''}`}>
        {agent ? agent.state === 'standing' ? placed(agent, <AgentChip project={standing.length > 1 ? name : null} />, false, 'rounded-full') : <div className="w-[288px]">{standingCard(agent, true, name)}</div> : null}
        {pinned.map((run) => <div key={run.key} className="w-[288px]">{stackOfCards(run, (work) => standingCard(work, false, name))}</div>)}
      </div>) : <>
        {resting.length ? restingLine : null}
        <div className="grid gap-2" style={width >= 640 ? { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' } : undefined}>{awake.flatMap(({ name, agent, pinned }) => [...agent ? [standingCard(agent, true, name)] : [], ...pinned.map((run) => stackOfCards(run, (work) => standingCard(work, false, name)))])}</div>
      </>}
    </div>
    {carried && from !== 'pinned' ? <div aria-hidden className="pointer-events-none absolute inset-0 flex items-center justify-end rounded-2xl border border-dashed border-foreground/25 pr-4 text-[12.5px] font-medium text-muted-foreground"><span className="rounded-full bg-background px-2.5 py-1">Drop here to pin</span></div> : null}
  </div>;

  return <div ref={root} data-work={stage} className="flex min-h-0 min-w-0 flex-1 flex-col">
    {stage === 'columns' && standing.length ? strip : null}
    {stage === 'columns' ? <div className="flex min-h-0 flex-1" data-board="" data-return-scroll="board">
      {phases.map((phase, index) => {
        const { px, share } = plan[index] ?? { px: null, share: 1 }, open = !folded.has(phase.key);
        return <section key={phase.key} data-column={phase.key} data-folded={open ? undefined : ''} aria-label={phase.label} style={{ flex: px === null ? `${share} 1 0` : `0 0 ${px}px` }}
          className={`flex min-h-0 min-w-0 flex-col rounded-2xl px-2.5 transition-colors duration-150 first:min-w-[var(--square-width,0px)] ${target(phase.key)}`}>
          {headOf(phase)}
          {open ? <ScrollArea className="min-h-0 flex-1" viewportClassName="h-full" data-return-scroll={`board:${phase.key}`}><div className={index === 0 ? 'pb-[max(4rem,var(--square-room,0px))]' : 'pb-16'}>{inside(phase, index)}</div></ScrollArea> : null}
        </section>;
      })}
    </div> : <ScrollArea className="min-h-0 flex-1" viewportClassName="h-full" data-return-scroll="sidebar">
      <div className={`flex flex-col pb-[max(1.5rem,var(--square-room,0px))] ${stage === 'cards' ? 'gap-4 px-3' : 'px-1'}`}>
        {before}
        {stage === 'cards' ? standing.length ? strip : null : <ul aria-label="Project agents and pinned workspaces">{resting.length ? <li className="list-none">{restingLine}</li> : null}{awake.map((project) => <Fragment key={project.id}>{agentRow(project)}{project.pinned.map(stackOfRows)}</Fragment>)}</ul>}
        {downward(phases).map((phase, index) => <section key={phase.key} data-column={phase.key} aria-label={phase.label} className={`min-w-0 rounded-2xl ${target(phase.key)}`}>{headOf(phase)}{landed(`heading-${phase.key}`)}{folded.has(phase.key) ? null : inside(phase, index)}</section>)}
        {works.length ? null : <p className="px-2 py-6 text-center text-[12.5px] text-muted-foreground">No workspaces yet</p>}
        {after}
      </div>
    </ScrollArea>}
    {carried ? <div aria-hidden data-carried="" className="pointer-events-none fixed z-[70] flex flex-col gap-1.5 rounded-[14px] border border-[#6B97FF] bg-card px-3.5 py-3 shadow-[0_18px_40px_-12px_rgba(0,0,0,0.45)]" style={{ left: carried.x - carried.dx, top: carried.y - carried.dy, width: carried.width }}>
      <span className="line-clamp-2 text-[14.5px] font-semibold tracking-tight text-foreground">{carried.work.says}</span>
      <span className="text-[12.5px] font-medium text-[#6B97FF]">{carried.why ?? (over && over !== from && over !== carried.stands ? over === 'pinned' ? 'Drop to pin it beside the project agent' : `Drop to move to ${PHASE_LABEL[over]}` : from === 'pinned' ? 'Pinned' : from ? `In ${PHASE_LABEL[from]}` : 'Phase unknown')}</span>
    </div> : null}
    <WorkPeek root={root} works={works} enabled={carried === null} now={now} onOpen={onOpen} onAct={onAct} />
  </div>;
}
