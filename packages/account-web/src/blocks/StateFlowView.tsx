// A StateFlow block: services and the state each holds, played one step at a time. Each step's call travels as a token
// from one service to the other and the state it sets updates there; removed services and calls are struck, added green.
// In a Sequence frame, its steps play while the frame plays and pause with it.
import type { gitspaceUiCatalog } from '@gitspace/protocol/gitspace-ui';
import { badgeColors } from '@gitspace/ui';
import { ChevronLeft, ChevronRight, PauseCircle, PlayCircle, RefreshCcw01 } from '@untitledui/icons';
import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { z } from 'zod';
import { ItemComment, commentItem } from '../comments/CommentLayer.js';
import { SequenceFrame } from './BlockDocument.js';

type StateFlowProps = z.output<typeof gitspaceUiCatalog.components.StateFlow.props>;
type Service = StateFlowProps['services'][number];
type Change = NonNullable<Service['change']>;

const TONE: Record<Change, string> = { added: badgeColors.green, removed: badgeColors.red, same: badgeColors.blue };
const STEP_MS = 2200;

/** Each service's state after the steps up to `upTo` (inclusive), and which keys the step at `upTo` set. */
function stateAt(props: StateFlowProps, upTo: number): { values: Map<string, Map<string, string>>; fresh: Set<string> } {
  const values = new Map(props.services.map(service => [service.id, new Map((service.state ?? []).map(entry => [entry.key, entry.value]))]));
  const fresh = new Set<string>();
  props.steps.slice(0, upTo + 1).forEach((step, index) => {
    for (const set of step.sets ?? []) {
      values.get(set.service)?.set(set.key, set.value);
      if (index === upTo) fresh.add(`${set.service}/${set.key}`);
    }
  });
  return { values, fresh };
}

type FlowMode = 'all' | 'before' | 'after';

export function StateFlowView(props: StateFlowProps) {
  const { title, services, steps } = props;
  const hasBeforeAfter = steps.some(s => s.change === 'removed') && steps.some(s => s.change === 'added');
  const [mode, setMode] = useState<FlowMode>('all');
  const visibleSteps = mode === 'before'
    ? steps.filter(s => s.change !== 'added')
    : mode === 'after'
      ? steps.filter(s => s.change !== 'removed')
      : steps;
  const [step, setStep] = useState(() => (steps.length > 0 ? 0 : -1));
  const [playing, setPlaying] = useState(false);
  const [arrived, setArrived] = useState(false);
  const frame = useRef<HTMLDivElement>(null);
  const boxes = useRef(new Map<string, HTMLDivElement>());
  const [points, setPoints] = useState<{ from: { x: number; y: number }; to: { x: number; y: number } } | null>(null);
  const clampedStep = step >= visibleSteps.length ? visibleSteps.length - 1 : step;
  const current = clampedStep >= 0 ? visibleSteps[clampedStep] : undefined;
  const framePlaying = useContext(SequenceFrame)?.playing ?? null;

  useEffect(() => {
    if (framePlaying !== null) setPlaying(framePlaying);
  }, [framePlaying]);

  useEffect(() => {
    if (!playing) return;
    const timer = setTimeout(() => {
      if (clampedStep + 1 >= visibleSteps.length) { setPlaying(false); return; }
      setStep(clampedStep + 1);
    }, clampedStep < 0 ? 200 : STEP_MS);
    return () => clearTimeout(timer);
  }, [playing, clampedStep, visibleSteps.length]);

  // The token starts on the calling service and, a frame later, moves to the called one.
  useLayoutEffect(() => {
    setArrived(false);
    const origin = frame.current?.getBoundingClientRect();
    const from = current ? boxes.current.get(current.from)?.getBoundingClientRect() : undefined;
    const to = current ? boxes.current.get(current.to)?.getBoundingClientRect() : undefined;
    if (!origin || !from || !to) { setPoints(null); return; }
    // The token rides on the box's top edge, clear of its name and state.
    const centre = (box: DOMRect) => ({ x: box.left - origin.left + box.width / 2, y: box.top - origin.top });
    setPoints({ from: centre(from), to: centre(to) });
    const next = requestAnimationFrame(() => requestAnimationFrame(() => setArrived(true)));
    return () => cancelAnimationFrame(next);
  }, [current, mode]);

  const { values, fresh } = stateAt({ ...props, steps: visibleSteps }, clampedStep);
  const visibleServices = mode === 'before'
    ? services.filter(s => s.change !== 'added')
    : mode === 'after'
      ? services.filter(s => s.change !== 'removed')
      : services;
  const children = (parent: string | null) => visibleServices.filter(service => (service.parent ?? null) === parent);
  const tone = TONE[current?.change ?? 'same'];

  const box = (service: Service): ReactNode => {
    const change = service.change ?? 'same';
    const active = current && (current.from === service.id || current.to === service.id);
    const inner = children(service.id);
    const state = [...(values.get(service.id) ?? new Map<string, string>())];
    return <div key={service.id} ref={element => { if (element) boxes.current.set(service.id, element); else boxes.current.delete(service.id); }}
      className={`flex min-w-36 flex-col gap-1.5 rounded-lg bg-background p-2.5 transition-shadow duration-300 ${change === 'removed' ? 'border border-dashed' : ''}`}
      style={{
        borderColor: change === 'removed' ? TONE.removed : undefined,
        boxShadow: [change === 'added' ? `inset 0 0 0 1.5px ${TONE.added}` : change === 'same' ? 'inset 0 0 0 1px var(--border)' : null, active ? `0 0 0 3px color-mix(in oklab, ${tone} 30%, transparent)` : null].filter(Boolean).join(', ') || undefined,
        background: change === 'removed' ? `color-mix(in oklab, ${TONE.removed} 6%, var(--background))` : undefined,
      }}>
      <span className="flex items-baseline gap-1.5">
        <span className={`text-caption font-semibold ${change === 'removed' ? 'text-foreground/70 line-through' : 'text-foreground'}`}>{service.name}</span>
        {service.role ? <span className="text-[11px] text-muted-foreground">{service.role}</span> : null}
      </span>
      {state.length ? <span className="flex flex-col gap-0.5 font-mono text-[11px]">
        {state.map(([key, value]) => <span key={key} className="flex gap-2 rounded px-1 transition-colors duration-500" style={{ background: fresh.has(`${service.id}/${key}`) ? `color-mix(in oklab, ${tone} 18%, transparent)` : 'var(--surface-2)' }}>
          <span className="text-muted-foreground">{key}</span><span className="text-foreground">{value}</span>
        </span>)}
      </span> : null}
      {inner.length ? <div className="flex flex-wrap gap-2 pt-1">{inner.map(box)}</div> : null}
    </div>;
  };

  return <figure className="flex flex-col gap-3 rounded-lg bg-surface-1 p-3 shadow-surface-1">
    {(title || hasBeforeAfter) ? <div className="flex flex-wrap items-center justify-between gap-2">
      {title ? <figcaption className="text-caption font-medium text-muted-foreground">{title}</figcaption> : <span />}
      {hasBeforeAfter ? <div className="flex items-center rounded-md bg-surface-2 p-0.5 text-[11px]" role="group" aria-label="Flow comparison mode">
        {([['before', 'Before (broken)'], ['after', 'After (fixed)'], ['all', 'Diff']] as const).map(([key, label]) => (
          <button key={key} type="button" onClick={() => { setMode(key); setStep(0); setPlaying(false); }}
            className={`rounded px-2 py-0.5 font-medium transition-colors ${mode === key ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>
            {label}
          </button>
        ))}
      </div> : null}
    </div> : null}
    <p className="group/item min-h-9 text-caption leading-snug text-foreground/90" {...(current ? commentItem(`steps/${clampedStep}`, `step ${clampedStep + 1}`) : {})}>
      {current ? <>{current.change && current.change !== 'same' ? <span className="font-semibold" style={{ color: TONE[current.change] }}>{current.change === 'added' ? 'Fixed: ' : 'Broken: '}</span> : null}{current.caption} <ItemComment path={`steps/${clampedStep}`} label={`step ${clampedStep + 1}`} quote={current.caption} /></> : <span className="text-muted-foreground">Press play to walk through it.</span>}
    </p>
    <div className="flex items-center gap-1">
      <button type="button" aria-label="Restart" className="rounded p-1 text-muted-foreground hover:text-foreground" onClick={() => { setStep(0); setPlaying(false); }}><RefreshCcw01 width={14} height={14} /></button>
      <button type="button" aria-label="Previous step" className="rounded p-1 text-muted-foreground hover:text-foreground disabled:opacity-40" disabled={clampedStep <= 0} onClick={() => { setPlaying(false); setStep(clampedStep - 1); }}><ChevronLeft width={14} height={14} /></button>
      <button type="button" aria-label={playing ? 'Pause' : 'Play'} className="flex items-center gap-1 rounded-md px-2 py-0.5 text-caption shadow-[inset_0_0_0_1px_var(--border)] hover:bg-surface-2" onClick={() => { if (!playing && clampedStep + 1 >= visibleSteps.length) setStep(-1); setPlaying(!playing); }}>
        {playing ? <PauseCircle width={14} height={14} /> : <PlayCircle width={14} height={14} />}{playing ? 'Pause' : 'Play'}
      </button>
      <button type="button" aria-label="Next step" className="rounded p-1 text-muted-foreground hover:text-foreground disabled:opacity-40" disabled={clampedStep + 1 >= visibleSteps.length} onClick={() => { setPlaying(false); setStep(clampedStep + 1); }}><ChevronRight width={14} height={14} /></button>
      <span className="ml-2 flex flex-1 gap-1">{visibleSteps.map((item, index) => <button key={index} type="button" aria-label={`Step ${index + 1}`} onClick={() => { setPlaying(false); setStep(index); }} className="h-1.5 flex-1 cursor-pointer rounded-full transition-opacity" style={{ background: TONE[item.change ?? 'same'], opacity: index <= clampedStep ? 0.95 : 0.2 }} />)}</span>
      <span className="ml-2 text-[11px] tabular-nums text-muted-foreground">{Math.max(0, clampedStep + 1)} / {visibleSteps.length}</span>
    </div>
    <div ref={frame} className="relative flex flex-row flex-wrap items-start justify-center gap-6 px-2 pb-3 pt-7">
      {points ? <svg className="pointer-events-none absolute inset-0 size-full overflow-visible" aria-hidden>
        <path d={`M ${points.from.x} ${points.from.y} Q ${(points.from.x + points.to.x) / 2} ${Math.min(points.from.y, points.to.y) - 24} ${points.to.x} ${points.to.y}`} fill="none" stroke={tone} strokeWidth="1.75" strokeDasharray="4 4" opacity="0.8" />
      </svg> : null}
      {children(null).map(box)}
      {points && current ? <span className="pointer-events-none absolute z-10 flex -translate-x-1/2 -translate-y-1/2 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-0.5 font-mono text-[11px] font-medium text-white shadow-md transition-all duration-700 ease-in-out motion-reduce:transition-none"
        style={{ left: arrived ? points.to.x : points.from.x, top: (arrived ? points.to.y : points.from.y) - 10, background: tone, textDecoration: current.change === 'removed' ? 'line-through' : undefined }}>
        <span className="size-1.5 rounded-full bg-white/80" />{current.label}
      </span> : null}
    </div>
  </figure>;
}
