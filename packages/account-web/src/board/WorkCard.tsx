import { badgeColors, Button } from '@gitspace/ui';
import { CheckDone01, Cube01, LayersThree01, Pin01, Star01 } from '@untitledui/icons';
import type { ReactNode } from 'react';
import { answerAsk } from '../inbox/useWaits.js';
import { useHeldActions } from '../inbox/held.js';
import { HandleChips, useHandle } from '../handle.js';
import { PHASE_LABEL } from '../GitSpaceShell.js';
import { LabelText, PrChips, StackMarker } from '../sidebar/parts.js';
import type { StackPosition } from '../sidebar/StackChain.js';
import { pullSays, sinceText, STATE_CHIP, type Work, type WorkChip } from './work.js';
import { WorkPicture } from './WorkPicture.js';

const TONE: Record<WorkChip['tone'], string | null> = { question: badgeColors.orange, approval: badgeColors.violet, review: badgeColors.blue, stuck: badgeColors.red, running: badgeColors.green, still: null };

/** What a workspace is doing, the same chip on a card and on a row. */
export function StateChip({ chip, small = false }: { chip: WorkChip; small?: boolean }) {
  const tone = TONE[chip.tone];
  return <span data-state-chip={chip.label} className={`inline-flex shrink-0 items-center gap-1.5 rounded-full font-semibold ${small ? 'h-[17px] px-1.5 text-[10.5px]' : 'h-[22px] px-2.5 text-[12px]'} ${tone ? '' : 'text-muted-foreground shadow-[inset_0_0_0_1px_var(--border)]'}`}
    style={tone ? { color: `color-mix(in oklab, ${tone} 75%, var(--foreground))`, background: `color-mix(in oklab, ${tone} 13%, transparent)` } : undefined}>
    {chip.tone === 'running' ? <span aria-hidden className="size-1.5 rounded-full bg-current motion-safe:animate-pulse" /> : null}{chip.label}
  </span>;
}

/** That a workspace runs, where something of it waits for somebody meanwhile, then what it is doing. */
export function WorkChips({ work, small = false }: { work: Work; small?: boolean }) {
  return <>{work.runs ? <StateChip chip={STATE_CHIP.running} small={small} /> : null}<StateChip chip={work.chip} small={small} /></>;
}

/** Held by the person looking and nobody else: a card and a row then say nothing of it. */
export const onlyMine = (item: Work['item']): boolean => item.mine && item.handleHolders.length === 1;

/** Where a workspace stands in its stack, in words; `kin`: whom it is stacked on, or what builds on it. */
export interface StackLine { text: string; position: StackPosition | null; ahead: string | null; waits: readonly string[]; blocks: readonly string[] }

/** What the person can do about what a card asks: answer it there, or go to where it is dealt with. */
function CardActs({ work, onAct }: { work: Work; onAct(): void }) {
  const held = useHeldActions(), { ask, line, item } = work;
  if (!line) return null;
  const projectId = item.workspace.projectId, key = ask && `answer:${item.id}:${ask.questionId}`, state = key ? held.state(key) : null;
  if (state?.kind === 'held' && key) return <p role="status" className="text-[13px] font-medium text-foreground">You: {state.action.label}<Button variant="ghost" size="compact" className="ml-1" onClick={() => held.undo(key)}>Undo</Button></p>;
  if (state?.kind === 'sent') return <p role="status" className="text-[13px] text-muted-foreground">Answered</p>;
  const act = { question: 'Answer…', approval: 'Look at it…', review: 'Review…', stuck: 'Look at it…' }[line.kind];
  return <div className="flex flex-wrap gap-1.5">
    {ask && key ? ask.choices.map((choice) => <Button key={choice} variant="secondary" size="sm" className="h-auto min-h-7 max-w-full whitespace-normal py-1 text-left" onClick={() => held.hold(key, { label: choice, about: work.title, run: () => answerAsk(projectId, item.id, ask.questionId, choice) })}>{choice}</Button>)
      : <Button variant={line.kind === 'stuck' ? 'secondary' : 'primary'} size="sm" onClick={onAct}>{act}</Button>}
    {ask ? <Button variant="ghost" size="sm" onClick={onAct}>Read it…</Button> : null}
    {state?.kind === 'failed' ? <p role="alert" className="basis-full text-[12px] text-destructive">{state.error}</p> : null}
  </div>;
}

/**
 * A workspace's card: what it is doing and since when; what it asks, largest, with the answers, over what it is about;
 * or what it is about, over what goes on. Then its steps and requirements, its pull request, its stack in one line, and
 * small, its name, its project (`project` null: one is picked) and who holds it. `elsewhere`: it stands with its stack, in another
 * phase than its own, and says its own.
 */
export function WorkCard({ work, now, project, stack, menu, volume, lifted, kin, elsewhere, onAct }: { work: Work; now: number; project: string | null; stack: StackLine | null; menu: ReactNode; volume: ReactNode; lifted: boolean; kin: boolean; elsewhere: boolean; onAct(): void }) {
  const { item, state } = work, goal = item.summary?.goal ?? null, handled = useHandle() !== null, needs = state === 'needs', step = goal?.step ?? null, todo = item.summary?.work?.todo ?? null, picture = item.summary?.picture ?? null;
  const says = work.pulls[0] ? pullSays(work.pulls[0], item.summary?.pulls ?? []) : [];
  return <div className={`flex min-w-0 flex-col rounded-[14px] border px-3.5 pb-2.5 pt-3 transition-[border-color,opacity] duration-150 ${needs ? 'border-foreground/20 bg-card shadow-[0_8px_20px_-14px_rgba(0,0,0,0.35)]' : state === 'running' ? 'border-border bg-card' : 'border-border'} ${kin ? 'border-dashed border-foreground/45' : 'hover:border-foreground/35'} ${lifted ? 'opacity-30' : ''}`}>
    <div className="mb-2 flex min-w-0 items-center gap-2">
      <WorkChips work={work} />
      {item.starred ? <Star01 width={12} height={12} strokeWidth={2} className="shrink-0 fill-amber-400 text-amber-500" aria-label="Starred" /> : null}
      <span className="ml-auto shrink-0 text-[12px] tabular-nums text-muted-foreground transition-opacity [@media(hover:hover)]:group-focus-within/work:opacity-0 [@media(hover:hover)]:group-hover/work:opacity-0">{work.since ? `${state === 'running' || state === 'waiting' ? 'since ' : ''}${sinceText(work.since, now)}` : null}</span>
      <span className="absolute right-2 top-2.5 flex size-7 items-center justify-center opacity-0 transition-opacity group-focus-within/work:opacity-100 group-hover/work:opacity-100 [@media(hover:none)]:relative [@media(hover:none)]:inset-auto [@media(hover:none)]:-mr-2 [@media(hover:none)]:opacity-100">{menu}</span>
    </div>
    <h3 className={`text-pretty font-semibold tracking-[-0.012em] text-foreground [overflow-wrap:anywhere] ${needs ? 'text-[16.5px] leading-[1.28]' : 'line-clamp-3 text-[15px] leading-[1.32]'}`}>{work.says}</h3>
    {needs ? <div className="mt-2.5"><CardActs work={work} onAct={onAct} /></div> : null}
    {work.note ? <p data-workspace-preview="" className={`mt-1.5 line-clamp-3 text-[13.5px] leading-[1.42] ${state === 'running' ? 'text-foreground/90' : 'text-muted-foreground'}`}>{work.note}</p> : null}
    {needs && work.title !== work.says ? <p className="mt-3 line-clamp-2 border-t border-border pt-2 text-[13.5px] font-medium leading-[1.36] text-foreground">{work.title}</p> : null}
    {picture ? <WorkPicture spaceId={item.id} picture={picture} /> : null}
    {todo && todo.done < todo.total ? <div className="mt-2.5 flex min-w-0 items-center gap-2 text-[12px] text-muted-foreground" title={todo.next ? `Next: ${todo.next}` : undefined}>
      <span aria-hidden className="h-1 w-14 shrink-0 overflow-hidden rounded-full bg-muted"><span className={`block h-full rounded-full ${state === 'running' ? 'bg-emerald-500' : 'bg-foreground/45'}`} style={{ width: `${todo.done / todo.total * 100}%` }} /></span>
      <span className="shrink-0 tabular-nums">{todo.done} of {todo.total} done</span>{todo.next && state !== 'running' ? <span className="min-w-0 truncate">next: {todo.next}</span> : null}
    </div> : null}
    {step ? <p className="mt-2 text-[12.5px] leading-[1.4] text-muted-foreground"><span className="font-semibold text-foreground">Step {step.index} of {step.count}</span> {step.title}</p> : null}
    <div className="mt-2 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px] text-muted-foreground empty:hidden">
      {elsewhere ? <span className="font-medium text-foreground">{item.phase ? `In ${PHASE_LABEL[item.phase]}` : 'Phase unknown'}</span> : null}<PrChips pulls={work.pulls} />{says.map(({ text, bad }) => <span key={text} className={bad ? 'font-medium text-destructive' : ''}>{text}</span>)}
      {goal?.total ? <span className="inline-flex shrink-0 items-center gap-1 tabular-nums" title="Requirements accepted"><CheckDone01 width={11} height={11} strokeWidth={1.75} />{goal.met} of {goal.total}{goal.ready ? `, ${goal.ready} ready` : ''}</span> : null}
      {stack ? <><StackMarker position={stack.position} ahead={stack.ahead} /><LabelText waits={stack.waits} blocks={stack.blocks} /></> : null}
    </div>
    {stack?.text ? <p className="mt-1.5 flex min-w-0 items-center gap-1.5 text-[12px] text-muted-foreground"><LayersThree01 width={13} height={13} strokeWidth={1.75} className="shrink-0" /><span className="truncate">{stack.text}</span></p> : null}
    <div className="mt-1 flex min-w-0 items-center gap-2.5 text-[12px] text-muted-foreground/80">
      <span className="min-w-0 flex-[0_1_auto] truncate" title={`${item.name} · ${item.branch}`}>{item.name}</span>
      {project === null ? null : <span className="max-w-[45%] shrink-0 truncate">{project}</span>}
      <span className="ml-auto flex shrink-0 items-center gap-1.5">{handled && !onlyMine(item) ? <HandleChips holders={item.handleHolders} size={16} /> : null}{volume}</span>
    </div>
  </div>;
}

/** A project's agent with nothing going on, over the phases: its project's name, or what it is where one is shown. */
export function AgentChip({ project }: { project: string | null }) {
  return <span className="inline-flex h-8 max-w-[220px] items-center gap-1.5 rounded-full border border-border bg-card px-3 text-[12.5px] font-medium text-foreground/85 transition-colors duration-150 hover:border-foreground/35 hover:text-foreground" title={project === null ? 'Project agent' : `The project agent of ${project}`}>
    <Cube01 width={13} height={13} strokeWidth={1.75} aria-hidden className="shrink-0 text-muted-foreground" /><span className="truncate">{project ?? 'Project agent'}</span>
  </span>;
}

/** The project's agent, or a pinned workspace, over the phases: what it is called and what goes on, in two lines; what it
 * asks, with the answers, when it needs the person. */
export function StandingCard({ work, now, agent, project, menu, volume, lifted, onAct }: { work: Work; now: number; agent: boolean; project: string | null; menu: ReactNode; volume: ReactNode; lifted: boolean; onAct(): void }) {
  const { state } = work, needs = state === 'needs', at = state === 'standing' || needs ? null : work.since;
  return <div className={`flex min-w-0 flex-col rounded-[12px] border bg-card px-3 pb-2 pt-2 transition-[border-color,opacity] duration-150 hover:border-foreground/35 ${needs ? 'border-foreground/20' : 'border-border'} ${lifted ? 'opacity-30' : ''}`}>
    <div className="flex h-6 min-w-0 items-center gap-1.5">
      {agent ? <Cube01 width={13} height={13} strokeWidth={1.75} aria-hidden className="shrink-0 text-muted-foreground" /> : <Pin01 width={12} height={12} strokeWidth={1.75} aria-hidden className="shrink-0 text-muted-foreground" />}
      <h3 className="min-w-0 truncate text-[13.5px] font-semibold tracking-[-0.01em] text-foreground">{agent ? 'Project agent' : work.title}</h3>
      {project === null || needs ? null : <span className="max-w-[45%] shrink truncate text-[12px] text-muted-foreground">{project}</span>}
      <span className="ml-auto flex shrink-0 items-center gap-1.5">{state === 'standing' ? null : <WorkChips work={work} small />}{at ? <span className="text-[11.5px] tabular-nums text-muted-foreground">{sinceText(at, now)}</span> : null}{volume}
        <span className="relative -mr-1.5 flex size-6 items-center justify-center opacity-0 group-focus-within/work:opacity-100 group-hover/work:opacity-100 [@media(hover:none)]:opacity-100">{menu}</span></span>
    </div>
    {needs ? <><p className="mb-1.5 mt-0.5 line-clamp-2 text-[13.5px] font-medium leading-[1.35] text-foreground">{work.says}</p><CardActs work={work} onAct={onAct} /></>
      : work.note ? <p data-workspace-preview="" className="truncate text-[12.5px] text-muted-foreground">{work.note}</p> : null}
  </div>;
}

/** A quiet workspace: one line. */
export function QuietLine({ work, now, project }: { work: Work; now: number; project: string | null }) {
  return <span className="flex min-w-0 items-baseline gap-2 rounded-md px-1.5 py-[3px] text-[12.5px] text-muted-foreground group-hover/work:bg-hover group-hover/work:text-foreground" title={`${work.item.name}${work.since ? `, quiet since ${sinceText(work.since, now)}` : ''}`}>
    <span className="min-w-0 flex-1 truncate">{work.title}</span>
    {project === null ? null : <span className="max-w-[92px] shrink-0 truncate text-right text-[11.5px] text-muted-foreground/75 @max-[200px]:hidden">{project}</span>}
    {work.since ? <span className={`shrink-0 text-[11.5px] tabular-nums text-muted-foreground/75 ${project === null ? '' : '@max-[330px]:hidden'}`}>{sinceText(work.since, now)}</span> : null}
  </span>;
}
