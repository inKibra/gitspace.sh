// The components a gitspace-ui block may use, drawn with @gitspace/ui; the `$computed` functions are the protocol's
// `blockFunctions`, which blockMarkdown reads with too. The json-render
// catalog is the protocol catalog's components with their zod props, so a renderer receives the props GitSpace
// validated when it stored the block.
import { gitspaceUiCatalog } from '@gitspace/protocol/gitspace-ui';
import {
  AskUserQuestions, Badge, Button, Card, CardContent, CardDescription, CardEyebrow, CardFooter, CardHeader, CardTitle, CheckboxGroup, CheckboxItem,
  InputField, InputGroup, RadioGroup, RadioItem, Slider, StatTile, Switch, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TabsSubtle,
  TabsSubtleItem, Tooltip, badgeColors, useShape,
} from '@gitspace/ui';
import { defineCatalog } from '@json-render/core';
import { useBoundProp, type Components } from '@json-render/react';
import { schema } from '@json-render/react/schema';
import { FileDiff, parsePatchFiles } from '@pierre/diffs';
import { ArrowRight, Check, Lock01, PauseCircle, PlayCircle } from '@untitledui/icons';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { GitSpaceMarkdown } from '../GitSpaceMarkdown.js';
import { useBlockActions } from './BlockActions.js';
import { SvgBlock } from './SvgBlock.js';
import { ChartView } from './ChartView.js';
import { ChangeMapView } from '../guide/ChangeMap.js';
import { BlockQuestionClosed, BlockRefView, BlockStagedAnswer } from './BlockDocument.js';
import { BudgetView, CallDiffView, CheckGridView, LogTableView, MetricDeltaView, RankView, SchemaDiffView, TimelineView, TradeoffsView, WorkspaceGraphView } from './ExplainViews.js';
import { ImageView, VideoView } from './MediaBlocks.js';
import { MediaCompareView, MediaGalleryView } from './RichMediaBlocks.js';
import { CalloutView } from './CalloutView.js';
import { SpanWaterfallView, TimedSequenceView } from './ObservabilityViews.js';
import { ApiDiffView, ArchitectureMapView, DepDiffView, PipelineDagView, ServiceWiringDiffView } from './ProjectionsViews.js';
import { ConfigDiffView, HopRaceView } from './RaceAndConfigViews.js';
import { HtmlFrameView, ServiceFrameView } from './InteractiveFrames.js';
import { RoadmapView } from './RoadmapView.js';
import { ChangeSetView, CodeExcerptView, CommandRunView, TestReportView } from './SourceViews.js';
import { SequenceView } from './SequenceView.js';
import { StateFlowView } from './StateFlowView.js';
import { ItemComment, ReplyView, commentItem } from '../comments/CommentLayer.js';

/** The protocol catalog as a json-render catalog: its components' zod props type the renderers, its actions the handlers. */
export const blockCatalog = defineCatalog(schema, gitspaceUiCatalog);

const GAPS = { sm: 'gap-1.5', md: 'gap-3', lg: 'gap-5' };
const JUSTIFY = { start: 'justify-start', between: 'justify-between', end: 'justify-end' };
const TEXT_SIZES = { title: 'text-title font-semibold', body: 'text-body', caption: 'text-caption' };
const TONES: Record<'default' | 'muted' | 'good' | 'bad', CSSProperties> = {
  default: {},
  muted: { color: 'var(--muted-foreground)' },
  good: { color: badgeColors.green },
  bad: { color: badgeColors.red },
};

/** Text with `code` spans. */
function InlineText({ text }: { text: string }): ReactNode {
  return text.split(/(`[^`]+`)/u).map((part, index) => part.startsWith('`') && part.endsWith('`') && part.length > 1
    ? <code key={index} className="rounded bg-surface-3 px-1 font-mono text-[0.92em]">{part.slice(1, -1)}</code>
    : part);
}

/** Reports a Checklist row's ticked state by row index, for CheckboxGroup's merged highlight. */
const ChecklistContext = createContext<((index: number, checked: boolean) => void) | null>(null);

function ChecklistGroup({ title, children }: { title: string | null; children: ReactNode }) {
  const [checked, setChecked] = useState<ReadonlySet<number>>(new Set());
  const report = useCallback((index: number, isChecked: boolean) => setChecked((current) => {
    if (current.has(index) === isChecked) return current;
    const next = new Set(current);
    if (isChecked) next.add(index);
    else next.delete(index);
    return next;
  }), []);
  return <div className="flex flex-col gap-1">
    {title ? <span className="text-caption font-medium text-muted-foreground">{title}</span> : null}
    <ChecklistContext.Provider value={report}><CheckboxGroup className="w-full" checkedIndices={new Set(checked)}>{children}</CheckboxGroup></ChecklistContext.Provider>
  </div>;
}

function ChecklistRow({ index, label, note, checked, bindingPath, onChanged }: { index: number; label: string; note: string | null; checked: boolean; bindingPath: string | undefined; onChanged: () => void }) {
  const report = useContext(ChecklistContext);
  const [value, setValue] = useBoundProp<boolean>(checked, bindingPath);
  const previous = useRef(checked);
  useEffect(() => { report?.(index, checked); }, [report, index, checked]);
  // "change" fires once the new value has rendered, so the action's params read the row as ticked or unticked.
  useEffect(() => {
    if (previous.current === checked) return;
    previous.current = checked;
    onChanged();
  }, [checked, onChanged]);
  return <div className="group/item flex items-center gap-2" {...commentItem(`items/${index}`, `item “${label}”`)}>
    <CheckboxItem className="min-w-0 flex-1" index={index} label={label} checked={value ?? false} onToggle={() => setValue(!(value ?? false))} />
    {note ? <span className="shrink-0 pr-2 text-caption text-muted-foreground">{note}</span> : null}
    <ItemComment path={`items/${index}`} label={`item “${label}”`} quote={label} />
  </div>;
}

interface Step { title: string; detail: string; where?: string | null }

function StepsView({ steps, active, play, intervalMs, onActive }: { steps: readonly Step[]; active: number; play: boolean; intervalMs: number; onActive: (index: number) => void }) {
  const shape = useShape();
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (!playing) return;
    const timer = setTimeout(() => {
      if (active + 1 >= steps.length) setPlaying(false);
      else onActive(active + 1);
    }, intervalMs);
    return () => clearTimeout(timer);
  }, [playing, active, steps.length, intervalMs, onActive]);
  const toggle = () => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (active + 1 >= steps.length) onActive(0);
    setPlaying(true);
  };
  const current = steps[active];
  return <div className="flex flex-col gap-3">
    <ol className="flex flex-wrap items-center gap-1">
      {steps.map((step, index) => <li key={`${index}:${step.title}`} className="flex items-center gap-1">
        {index > 0 ? <ArrowRight width={12} height={12} className="text-muted-foreground" /> : null}
        <button type="button" aria-current={index === active ? 'step' : undefined} onClick={() => { setPlaying(false); onActive(index); }}
          className={`border px-2 py-1 font-mono text-[11.5px] transition-colors ${shape.item} ${index === active ? 'border-transparent text-white' : index < active ? 'border-border bg-surface-2 text-foreground' : 'border-border text-muted-foreground'}`}
          style={index === active ? { background: badgeColors.blue } : undefined}>{step.title}</button>
      </li>)}
    </ol>
    {current ? <div className={`flex flex-col gap-1 border border-border bg-surface-2 p-3 ${shape.container}`}>
      <span className="text-caption text-muted-foreground">Step {active + 1} of {steps.length}</span>
      <span className="text-body"><InlineText text={current.detail} /></span>
      {current.where ? <span className="font-mono text-[11px] text-muted-foreground">{current.where}</span> : null}
    </div> : null}
    {play ? <div className="flex items-center gap-2">
      <Button variant="secondary" size="compact" onClick={toggle}>{playing ? <PauseCircle width={14} height={14} /> : <PlayCircle width={14} height={14} />}{playing ? 'Pause' : 'Play'}</Button>
      <span className="text-caption text-muted-foreground">{playing ? 'Stepping through the path' : 'Click a step, or play the path'}</span>
    </div> : null}
  </div>;
}

function DiffView({ patch, title }: { patch: string; title: string | null }) {
  const shape = useShape();
  const host = useRef<HTMLDivElement>(null);
  const fileDiff = useMemo(() => parsePatchFiles(patch).flatMap((parsed) => parsed.files)[0] ?? null, [patch]);
  useEffect(() => {
    const element = host.current;
    if (!element || !fileDiff) return;
    // Both themes render as light-dark() colours; the host below inherits the page's color-scheme to pick one.
    const instance = new FileDiff({ diffStyle: 'unified', theme: { light: 'github-light', dark: 'github-dark' }, themeType: 'system', disableFileHeader: true, hunkSeparators: 'line-info', overflow: 'scroll' });
    instance.render({ fileDiff, containerWrapper: element });
    return () => instance.cleanUp();
  }, [fileDiff]);
  return <div className={`flex flex-col overflow-hidden border border-border ${shape.container}`}>
    {title || fileDiff ? <span className="border-b border-border bg-surface-2 px-3 py-1.5 font-mono text-[11.5px] text-muted-foreground">{title ?? fileDiff?.name}</span> : null}
    {/* FLUID-GAP: diff viewer — @pierre/diffs renders the patch with its own theme, as the Inspector does. */}
    {/* The diff's shadow host sets `color-scheme: light dark` (the OS's); the page's own scheme overrides it here. */}
    {fileDiff ? <div ref={host} className="max-h-[320px] overflow-auto bg-surface-3 [&>*]:[color-scheme:inherit]" />
      : <pre className="overflow-auto bg-surface-3 p-3 font-mono text-[11.5px]">{patch}</pre>}
  </div>;
}

interface Pane { label: string; title?: string | null; body: string }

function PaneView({ pane, after }: { pane: Pane; after: boolean }) {
  const shape = useShape();
  return <div className={`flex h-full min-w-0 flex-col gap-1.5 border border-border bg-surface-1 p-3.5 ${shape.container}`}>
    <span className="flex items-center gap-1.5"><Badge size="compact" variant="dot" color={after ? 'green' : 'gray'}>{pane.label}</Badge>{pane.title ? <span className="text-body font-medium">{pane.title}</span> : null}</span>
    <div className="text-body"><GitSpaceMarkdown>{pane.body}</GitSpaceMarkdown></div>
  </div>;
}

function BeforeAfterView({ before, after, slider }: { before: Pane; after: Pane; slider: boolean }) {
  const [split, setSplit] = useState(50);
  if (!slider) return <div className="grid gap-2 sm:grid-cols-2"><PaneView pane={before} after={false} /><PaneView pane={after} after /></div>;
  // The slider moves the divider: each pane gets its share of the width and reflows; a pane under 8% is hidden.
  return <div className="flex flex-col gap-2">
    <div className="flex gap-2">
      {split >= 8 ? <div className="min-w-0 overflow-hidden" style={{ flex: `${split} 1 0` }}><PaneView pane={before} after={false} /></div> : null}
      {split <= 92 ? <div className="min-w-0 overflow-hidden" style={{ flex: `${100 - split} 1 0` }}><PaneView pane={after} after /></div> : null}
    </div>
    <Slider size="compact" label={`${before.label} ← → ${after.label}`} value={split} min={0} max={100} step={1} showValue={false} onChange={(value) => { if (typeof value === 'number') setSplit(value); }} />
  </div>;
}

interface AskOption { value: string; label: string; description?: string | null }

/**
 * A question card. Picking an option stages it for the person's next message (a workspace question's staged answer, or
 * the block's own chip): the card stays whole with the pick marked, and another pick replaces it. Once sent or answered
 * the card locks: the question, the chosen option checked and the rest struck through.
 */
function AskCardView({ questionId, question, prompt, options, value, staged, sent, answered, onPick }: { questionId: string; question: string; prompt: string; options: readonly AskOption[]; value: string; staged: string | null; sent: string | null; answered: string | null; onPick: (value: string) => void }) {
  const shape = useShape();
  const stagedAnswer = useContext(BlockStagedAnswer);
  const closed = useContext(BlockQuestionClosed);
  const surface = useBlockActions();
  const pickOf = (label: string | null): AskOption | undefined => label === null ? undefined : options.find((option) => option.label === label || option.value === label);
  const done = sent ?? answered;
  if (done) {
    const chosen = pickOf(done) ?? pickOf(value);
    const status = sent ? 'Sent with your message' : 'Answered';
    return <section aria-label={`${question}, ${status}`} className={`flex flex-col gap-2 border border-border bg-card px-3 py-2.5 ${shape.container}`}>
      <span className="inline-flex items-center gap-1.5 text-caption text-muted-foreground"><Lock01 width={12} height={12} strokeWidth={1.5} />{question} · {status}</span>
      <div className="text-body text-foreground"><GitSpaceMarkdown>{prompt}</GitSpaceMarkdown></div>
      <ul className="flex flex-col gap-1">{options.map((option) => option === chosen
        ? <li key={option.value} className="flex items-center gap-1.5 text-body text-foreground"><Check width={14} height={14} aria-label="Chosen" />{option.label}</li>
        : <li key={option.value} className="pl-5 text-body text-muted-foreground line-through decoration-border">{option.label}</li>)}</ul>
      {chosen ? null : <span className="text-body text-foreground">{done}</span>}
    </section>;
  }
  // Its question closed unanswered: read only, like a closed question card, saying why.
  if (closed !== null) return <section aria-label={`${question}, ${closed}`} className={`flex flex-col gap-2 border border-border bg-card px-3 py-2.5 ${shape.container}`}>
    <span className="inline-flex items-center gap-1.5 text-caption text-muted-foreground"><Lock01 width={12} height={12} strokeWidth={1.5} />{question} · {closed}</span>
    <div className="text-body text-foreground"><GitSpaceMarkdown>{prompt}</GitSpaceMarkdown></div>
    <ul className="flex flex-col gap-1">{options.map((option) => <li key={option.value} className="text-body text-muted-foreground">{option.label}</li>)}</ul>
  </section>;
  const picked = pickOf(stagedAnswer ?? staged);
  return <div className="flex flex-col gap-1.5" data-ask-staged={picked ? picked.value : undefined}>
    {/* FLUID-GAP: AskUserQuestions submits a single-choice question when a row is picked; it has no button to relabel. */}
    <AskUserQuestions
      questions={[{ id: questionId, title: prompt, layout: 'stacked', options: options.map((option) => ({ id: option.value, title: option.label, description: option.description ?? undefined })) }]}
      answers={{ [questionId]: { questionId, selectedIds: picked ? [picked.value] : [] } }}
      renderTitle={(title) => <div className="max-h-80 overflow-y-auto"><GitSpaceMarkdown>{title}</GitSpaceMarkdown></div>}
      onComplete={(answers) => { const next = answers[questionId]?.selectedIds[0]; if (next) onPick(next); }}
    />
    {picked ? <span className="flex flex-wrap items-center gap-2 px-1 text-caption"><span className="text-foreground">{picked.label}</span><Badge size="compact" variant="dot" color="amber">staged · in your message</Badge></span> : null}
    <span className="px-1 text-caption text-muted-foreground">{surface !== null ? 'Your answer goes with your next message.' : 'Answering is not available here.'}</span>
  </div>;
}

export const BLOCK_COMPONENTS: Components<typeof blockCatalog> = {
  Card: ({ props, children, slots }) => <Card>
    {props.title || props.description || props.eyebrow ? <CardHeader>
      {props.eyebrow ? <CardEyebrow>{props.eyebrow}</CardEyebrow> : null}
      {props.title ? <CardTitle>{props.title}</CardTitle> : null}
      {props.description ? <CardDescription>{props.description}</CardDescription> : null}
    </CardHeader> : null}
    <CardContent><div className="flex flex-col gap-3">{children}</div></CardContent>
    {slots?.footer ? <CardFooter>{slots.footer}</CardFooter> : null}
  </Card>,
  Stack: ({ props, children }) => <div className={`flex flex-col ${GAPS[props.gap ?? 'md']}`}>{children}</div>,
  Row: ({ props, children }) => <div className={`flex items-center ${GAPS[props.gap ?? 'sm']} ${JUSTIFY[props.justify ?? 'start']} ${props.wrap === false ? '' : 'flex-wrap'}`}>{children}</div>,
  Text: ({ props }) => <p className={`${TEXT_SIZES[props.size ?? 'body']} ${props.mono ? 'font-mono' : ''}`} style={TONES[props.tone ?? 'default']}><InlineText text={props.text} /></p>,
  Markdown: ({ props }) => <div className="text-body"><GitSpaceMarkdown>{props.content}</GitSpaceMarkdown></div>,
  // The span keeps the badge as wide as its label inside a column.
  Badge: ({ props }) => <span className="w-fit"><Badge size="compact" color={props.color ?? 'gray'} variant={props.variant ?? 'solid'}>{props.label}</Badge></span>,
  Table: ({ props }) => <div className="flex flex-col gap-1 overflow-x-auto">
    <Table size="compact">
      <TableHeader><TableRow>{props.columns.map((column) => <TableHead key={column.key} className={column.align === 'right' ? 'text-right' : undefined}><InlineText text={column.label} /></TableHead>)}</TableRow></TableHeader>
      <TableBody>{props.rows.map((row, index) => <TableRow key={index} index={index} className="group/item" {...commentItem(`rows/${index}`, `row ${index + 1}`)}>{props.columns.map((column, position) => {
        const value = row[column.key];
        // The last cell carries the row's comment icon.
        const handle = position === props.columns.length - 1 ? <> <ItemComment path={`rows/${index}`} label={`row ${index + 1}`} quote={props.columns.map((each) => row[each.key]).filter((cell) => cell !== undefined && cell !== '').join(' · ')} /></> : null;
        return <TableCell key={column.key} className={`${column.align === 'right' ? 'text-right' : ''} ${column.mono ? 'font-mono tabular-nums' : ''}`}>{typeof value === 'number' ? value.toLocaleString('en-US') : <InlineText text={value ?? ''} />}{handle}</TableCell>;
      })}</TableRow>)}</TableBody>
    </Table>
    {props.caption ? <span className="text-caption text-muted-foreground">{props.caption}</span> : null}
  </div>,
  Stats: ({ props }) => <div className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-2">
    {props.tiles.map((tile, index) => <StatTile key={`${index}:${tile.label}`} label={tile.label} value={tile.value} detail={tile.detail ?? undefined} tone={tile.tone ?? 'neutral'} />)}
  </div>,
  Chart: ({ props }) => <ChartView props={props} />,
  Checklist: ({ props, children }) => <ChecklistGroup title={props.title ?? null}>{children}</ChecklistGroup>,
  ChecklistItem: ({ props, bindings, emit }) => <ChecklistRow index={props.index} label={props.label} note={props.note ?? null} checked={props.checked} bindingPath={bindings?.checked} onChanged={() => emit('change')} />,
  Steps: ({ props, bindings }) => {
    const [active, setActive] = useBoundProp<number>(props.active, bindings?.active);
    return <StepsView steps={props.steps} active={active ?? 0} play={props.play ?? false} intervalMs={props.intervalMs ?? 1400} onActive={setActive} />;
  },
  Switch: ({ props, bindings, emit }) => {
    const [checked, setChecked] = useBoundProp<boolean>(props.checked, bindings?.checked);
    return <Switch label={props.label} checked={checked ?? false} onToggle={() => { setChecked(!(checked ?? false)); emit('change'); }} />;
  },
  Segmented: ({ props, bindings, emit }) => {
    const [value, setValue] = useBoundProp<string>(props.value, bindings?.value);
    return <div><TabsSubtle size="compact" selectedIndex={props.options.findIndex((option) => option.value === value)} onSelect={(index) => { const option = props.options[index]; if (option) { setValue(option.value); emit('change'); } }} aria-label="View">
      {props.options.map((option, index) => <TabsSubtleItem key={option.value} index={index} label={option.label} />)}
    </TabsSubtle></div>;
  },
  RadioGroup: ({ props, bindings, emit }) => {
    const [value, setValue] = useBoundProp<string>(props.value, bindings?.value);
    const selected = props.options.find((option) => option.value === value);
    return <div className="flex flex-col gap-1">
      {props.label ? <span className="text-caption font-medium text-muted-foreground">{props.label}</span> : null}
      <RadioGroup value={value ?? ''} onValueChange={(next) => { setValue(next); emit('change'); }} aria-label={props.label ?? 'Options'}>
        {props.options.map((option, index) => <RadioItem key={option.value} index={index} value={option.value} label={option.label} />)}
      </RadioGroup>
      {selected?.description ? <span className="px-2 text-caption text-muted-foreground"><InlineText text={selected.description} /></span> : null}
    </div>;
  },
  TextField: ({ props, bindings }) => {
    const [value, setValue] = useBoundProp<string>(props.value, bindings?.value);
    return <InputGroup className="w-full"><InputField index={0} label={props.label} value={value ?? ''} placeholder={props.placeholder ?? undefined} onChange={setValue} /></InputGroup>;
  },
  Button: ({ props, emit }) => <Button variant={props.variant ?? 'secondary'} size="compact" disabled={props.disabled ?? false} onClick={() => emit('press')}>{props.label}</Button>,
  Diff: ({ props }) => <DiffView patch={props.patch} title={props.title ?? null} />,
  CodeExcerpt: ({ props }) => <CodeExcerptView {...props} />,
  CommandRun: ({ props }) => <CommandRunView {...props} />,
  TestReport: ({ props }) => <TestReportView {...props} />,
  ChangeSet: ({ props }) => <ChangeSetView {...props} />,
  RunTag: ({ props }) => {
    const text = <span className="inline-flex w-fit max-w-full items-center self-start whitespace-nowrap rounded border border-border bg-background px-1 font-mono text-[10.5px] leading-4 text-muted-foreground"><span className="text-foreground">{props.commit}</span>&nbsp;· {props.machine} · {props.sample}</span>;
    return props.label ? <Tooltip content={props.label} side="top">{text}</Tooltip> : text;
  },
  BeforeAfter: ({ props }) => <BeforeAfterView before={props.before} after={props.after} slider={props.slider ?? false} />,
  AskCard: ({ props, bindings, emit }) => {
    const [, setValue] = useBoundProp<string>(props.value, bindings?.value);
    return <AskCardView questionId={props.questionId} question={props.question} prompt={props.prompt} options={props.options} value={props.value} staged={props.staged ?? null} sent={props.sent ?? null} answered={props.answered ?? null}
      onPick={(picked) => { setValue(picked); emit('answer'); }} />;
  },
  Svg: ({ props }) => <SvgBlock svg={props.svg} />,
  // A Mermaid diagram goes through the Markdown renderer's Mermaid plugin, as a ```mermaid fence does; the fence is
  // longer than any backtick run in the source.
  Mermaid: ({ props }) => {
    const fence = '`'.repeat(Math.max(3, ...[...props.source.matchAll(/`+/gu)].map((run) => run[0].length + 1)));
    return <GitSpaceMarkdown>{`${fence}mermaid\n${props.source}\n${fence}`}</GitSpaceMarkdown>;
  },
  // The Review Guide's map, without a guide: no sections to open, no diffs to size the areas.
  FlowMap: ({ props }) => <ChangeMapView measured={false} sections={[]} map={{
    areas: props.areas.map((area) => ({ id: area.id, name: area.name, package: area.group, role: area.role ?? '', whatItDoes: area.note ?? '', files: [] })),
    paths: props.paths,
    steps: (props.steps ?? []).map((step) => ({ ...step, sectionId: '' })),
  }} />,
  Roadmap: ({ props }) => <RoadmapView phases={props.phases} />,
  CallDiff: ({ props }) => <CallDiffView {...props} />,
  StateFlow: ({ props }) => <StateFlowView {...props} />,
  MetricDelta: ({ props }) => <MetricDeltaView {...props} />,
  LogTable: ({ props }) => <LogTableView {...props} />,
  Timeline: ({ props }) => <TimelineView {...props} />,
  Tradeoffs: ({ props }) => <TradeoffsView {...props} />,
  CheckGrid: ({ props }) => <CheckGridView {...props} />,
  Callout: ({ props }) => <CalloutView {...props} />,
  HopRace: ({ props }) => <HopRaceView {...props} />,
  ConfigDiff: ({ props }) => <ConfigDiffView {...props} />,
  SpanWaterfall: ({ props }) => <SpanWaterfallView {...props} />,
  TimedSequence: ({ props }) => <TimedSequenceView {...props} />,
  ArchitectureMap: ({ props }) => <ArchitectureMapView {...props} />,
  ApiDiff: ({ props }) => <ApiDiffView {...props} />,
  DepDiff: ({ props }) => <DepDiffView {...props} />,
  PipelineDag: ({ props }) => <PipelineDagView {...props} />,
  ServiceWiringDiff: ({ props }) => <ServiceWiringDiffView {...props} />,
  SchemaDiff: ({ props }) => <SchemaDiffView {...props} />,
  WorkspaceGraph: ({ props }) => <WorkspaceGraphView {...props} />,
  Rank: ({ props }) => <RankView {...props} />,
  Budget: ({ props }) => <BudgetView {...props} />,
  BlockRef: ({ props }) => <BlockRefView id={props.id} />,
  Image: ({ props }) => <ImageView {...props} />,
  Video: ({ props }) => <VideoView {...props} />,
  MediaCompare: ({ props }) => <MediaCompareView {...props} />,
  MediaGallery: ({ props }) => <MediaGalleryView {...props} />,
  HtmlFrame: ({ props }) => <HtmlFrameView {...props} />,
  ServiceFrame: ({ props }) => <ServiceFrameView {...props} />,
  Sequence: ({ props }) => <SequenceView {...props} />,
  Reply: ({ props }) => <ReplyView comment={props.comment} quote={props.quote ?? null} text={props.text} />,
};
