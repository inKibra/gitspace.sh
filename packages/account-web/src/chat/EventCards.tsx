import type { TranscriptItem, WorkspaceReportBlock } from '@gitspace/blocks';
import { automationEventCount, type AutomationMessage, type AutomationMessageEvent } from '@gitspace/protocol/automations-contract';
import { Button, badgeColors, useShape } from '@gitspace/ui';
import { ArrowUpRight, ChevronDown, ChevronRight, Globe02, MessageChatCircle, MessageQuestionCircle, Server01, Terminal, Users01, Zap } from '@untitledui/icons';
import { useState, type CSSProperties, type ReactNode } from 'react';
import { GitSpaceMarkdown } from '../GitSpaceMarkdown.js';
import { automationsUrl, navigateProductUrl, setProductRoute } from '../routes.js';
import { JsonTree } from './JsonTree.js';
import { isJsonValue } from './staging.js';
import type { ItemInteractionProps } from './TranscriptItemView.js';
import { ItemTime } from './time.js';

export const PERMISSION_BADGE: Record<string, 'green' | 'red' | 'amber' | 'gray'> = { pending: 'amber', 'allowed-once': 'green', 'allowed-always': 'green', denied: 'red' };
const REPORT_OUTCOME: Record<WorkspaceReportBlock['outcome'], { label: string; color: keyof typeof badgeColors }> = {
  finished: { label: 'finished', color: 'blue' },
  failed: { label: 'failed', color: 'red' },
  asked: { label: 'asked', color: 'orange' },
  approval: { label: 'needs approval', color: 'orange' },
};

/** A turn a workspace ran for the project agent, in one line: the workspace (a link to it), how the turn came out, and
 * its reply, failure or question folded to one line until clicked. */
export function WorkspaceReportRow({ item, state, onStateChange }: { item: WorkspaceReportBlock } & ItemInteractionProps) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = state?.open ?? localOpen;
  const outcome = REPORT_OUTCOME[item.outcome];
  const href = `/?project=${encodeURIComponent(item.projectId)}&workspace=${encodeURIComponent(item.workspaceId)}`;
  const Chevron = open ? ChevronDown : ChevronRight;
  return <div className="min-w-0 text-caption text-muted-foreground" data-workspace-report={item.outcome}>
    <div className="flex min-h-6 min-w-0 items-center gap-2">
      <span className="status-dot" style={{ color: badgeColors[outcome.color] }} aria-hidden />
      <a className="shrink-0 font-medium text-foreground underline-offset-4 hover:underline" href={href} onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        navigateProductUrl(setProductRoute(new URL(href, window.location.href), 'agent'));
      }}>{item.name}</a>
      <span className="shrink-0">{outcome.label}</span>
      {item.excerpt ? <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-1 text-left outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]"
        aria-expanded={open}
        aria-label={open ? 'Hide details' : undefined}
        onClick={() => { setLocalOpen(!open); onStateChange?.({ open: !open }); }}
      ><Chevron width={14} height={14} strokeWidth={1.5} className="shrink-0" />{open ? null : <span className="min-w-0 truncate">{item.excerpt}</span>}</button> : null}
      <ItemTime at={item.at} className="ml-auto" />
    </div>
    {open && item.excerpt ? <p className="whitespace-pre-wrap pb-1 pl-4 [overflow-wrap:anywhere]">{item.excerpt}</p> : null}
  </div>;
}

export function Notice({ icon, title, detail, body, badge, at }: { icon: ReactNode; title: string; detail?: string; body?: string; badge?: ReactNode; at?: string }) {
  const shape = useShape();
  return <div className={`${shape.container} flex min-w-0 items-start gap-3 bg-surface-3 px-3 py-2.5 shadow-surface-1`}>
    <span className="mt-0.5 shrink-0 text-muted-foreground">{icon}</span>
    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]"><span className="block text-body text-foreground">{title}</span>{detail ? <span className="block whitespace-pre-line text-caption text-muted-foreground">{detail}</span> : null}
      {body ? <details className="mt-1 text-caption"><summary className="cursor-pointer text-muted-foreground">Show full message</summary><pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-caption text-muted-foreground">{body}</pre></details> : null}</span>
    <ItemTime at={at} className="mt-1" />
    {badge}
  </div>;
}

type InterruptionBlock = Extract<TranscriptItem, { type: 'interruption' }>;
const ICON = { width: 14, height: 14, strokeWidth: 1.75 };

/** A turn that is neither the person's nor the agent's own: what started it and from where, edged in its kind's colour. */
function OriginCard({ tone, icon, kind, source, children, footer }: { tone: string; icon: ReactNode; kind: ReactNode; source?: ReactNode; children?: ReactNode; footer?: ReactNode }) {
  const shape = useShape();
  const edge: CSSProperties & Record<'--edge', string> = { '--edge': tone };
  return <section className={`relative isolate min-w-0 overflow-hidden border border-border bg-card ${shape.container}`} style={edge}>
    <span aria-hidden className="pointer-events-none absolute inset-y-0 left-0 -z-10 w-40 bg-[radial-gradient(100%_75%_at_0%_50%,color-mix(in_oklab,var(--edge)_9%,transparent),transparent)] dark:bg-[radial-gradient(100%_75%_at_0%_50%,color-mix(in_oklab,var(--edge)_14%,transparent),transparent)]" />
    <span aria-hidden className="pointer-events-none absolute inset-y-0 left-0 w-0.5 bg-[linear-gradient(180deg,transparent,var(--edge)_14%,var(--edge)_86%,transparent)] dark:shadow-[0_0_12px_color-mix(in_oklab,var(--edge)_65%,transparent)]" />
    <header className="flex min-w-0 items-start gap-2.5 px-4 pb-1 pt-3">
      <span className="mt-px flex size-6 shrink-0 items-center justify-center rounded-full" style={{ color: tone, background: `color-mix(in oklab, ${tone} 14%, transparent)` }}>{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-body font-medium text-foreground [overflow-wrap:anywhere]">{kind}</span>
        {source ? <span className="block text-caption text-muted-foreground [overflow-wrap:anywhere]">{source}</span> : null}
      </span>
    </header>
    {children ? <div className="min-w-0 px-4 pb-3 pl-[50px] text-body text-foreground">{children}</div> : null}
    {footer ? <footer className="flex min-w-0 flex-wrap items-center gap-1 border-t border-border px-3 py-1.5 pl-[46px] text-caption text-muted-foreground">{footer}</footer> : null}
  </section>;
}

function Disclosure({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const Chevron = open ? ChevronDown : ChevronRight;
  return <div className="mt-2 flex min-w-0 flex-col gap-1.5">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex items-center gap-1 self-start text-caption text-muted-foreground hover:text-foreground">
      <Chevron width={14} height={14} strokeWidth={1.5} />{label}
    </button>
    {open ? children : null}
  </div>;
}

/** Strips terminal ANSI CSI/OSC escape sequences so captured command output reads cleanly. */
function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, '');
}

/** Keeps collapsed cards lightweight in the DOM instead of parsing hundreds of KB of hidden output on every scroll. */
function foldPreview(text: string, maxChars = 1_200, maxLines = 12): string {
  const lines = text.split('\n');
  const sliced = lines.length > maxLines ? lines.slice(0, maxLines).join('\n') : text;
  return sliced.length > maxChars ? `${sliced.slice(0, maxChars)}…` : sliced;
}

/** Markdown that folds to its first lines until opened. */
function FoldedMarkdown({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 420;
  const visible = long && !open ? foldPreview(text) : text;
  return <>
    <div className={`relative ${long && !open ? 'max-h-40 overflow-hidden' : ''}`}>
      <GitSpaceMarkdown>{visible}</GitSpaceMarkdown>
      {long && !open ? <span aria-hidden className="absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-card to-transparent" /> : null}
    </div>
    {long ? <button type="button" onClick={() => setOpen(!open)} className="mt-1 text-caption text-muted-foreground hover:text-foreground">{open ? 'Show less' : 'Show all'}</button> : null}
  </>;
}

/** Terminal/command output that strips ANSI codes and only mounts the full log when expanded. */
function FoldedPre({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const clean = stripAnsi(text);
  const long = clean.length > 420 || clean.split('\n').length > 8;
  const visible = long && !open ? foldPreview(clean) : clean;
  return <>
    <div className={`relative ${long && !open ? 'max-h-40 overflow-hidden' : ''}`}>
      <pre className="whitespace-pre-wrap break-words font-mono text-caption text-foreground/90">{visible}</pre>
      {long && !open ? <span aria-hidden className="absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-card to-transparent" /> : null}
    </div>
    {long ? <button type="button" onClick={() => setOpen(!open)} className="mt-1 text-caption text-muted-foreground hover:text-foreground">{open ? 'Show less' : 'Show all'}</button> : null}
  </>;
}

const REVIEW_STATE: Record<string, string> = { approved: 'approved', changes_requested: 'requested changes', commented: 'commented', dismissed: 'dismissed' };

/** One GitHub event of a run: who, where (`path:line` for a review comment), a review's verdict, its text and link. */
function AutomationEventRow({ event }: { event: AutomationMessageEvent }) {
  return <li className="flex min-w-0 flex-col gap-1 border-l-2 border-border pl-3">
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-caption text-muted-foreground">
      <span className="font-medium text-foreground">{event.author ? `@${event.author}` : 'GitHub'}</span>
      {event.kind === 'review' ? <span>{event.state ? `review · ${REVIEW_STATE[event.state] ?? event.state}` : 'review'}</span> : null}
      {event.path ? <span className="font-mono [overflow-wrap:anywhere]">{event.line === null ? event.path : `${event.path}:${event.line}`}</span> : null}
      {event.kind === 'event' ? <span className="font-mono">{event.event}</span> : null}
      {event.url ? <a href={event.url} target="_blank" rel="noreferrer" className="ml-auto inline-flex items-center gap-0.5 hover:text-foreground hover:underline">GitHub<ArrowUpRight width={12} height={12} strokeWidth={1.5} /></a> : null}
    </span>
    {event.text ? <FoldedMarkdown text={event.text} /> : null}
  </li>;
}

/** An automation run's message: the turn it started, or a notice the agent reads on its next turn. Its GitHub events
 * fold under the instruction. */
export function AutomationCard({ message, delivery, at }: { message: AutomationMessage; delivery: 'turn' | 'notice'; at?: string }) {
  const count = automationEventCount(message.events);
  return <OriginCard tone={badgeColors.amber} icon={<Zap {...ICON} />}
    kind={[message.name, message.subject, count].filter(Boolean).join(' · ')}
    source="Automation · GitHub events, not a message from you"
    footer={<>
      <Button variant="ghost" size="compact" type="button" onClick={() => navigateProductUrl(automationsUrl(new URL(window.location.href).searchParams.get('project'), message.run))}>Open run<ArrowUpRight width={12} height={12} strokeWidth={1.5} className="ml-0.5 opacity-60" /></Button>
      <span className="ml-auto pr-1">{delivery === 'turn' ? 'Started this turn' : 'The agent reads this on its next turn'}</span>
      <ItemTime at={at} className="pr-1" />
    </>}>
    <FoldedMarkdown text={message.instruction} />
    {message.events.length ? <Disclosure label={`Events · ${count}`}><ul aria-label="Events" className="flex min-w-0 flex-col gap-3">{message.events.map((event, index) => <AutomationEventRow key={`${index}:${event.event}`} event={event} />)}</ul></Disclosure> : null}
  </OriginCard>;
}

const EVENT_KIND: Record<string, { tone: string; icon: ReactNode; kind: (source: string) => ReactNode }> = {
  'agent-message': { tone: badgeColors.indigo, icon: <Users01 {...ICON} />, kind: (source) => <>Message from {source}</> },
  workspace: { tone: badgeColors.teal, icon: <MessageChatCircle {...ICON} />, kind: (source) => <>Message from workspace {source}</> },
  'command-completed': { tone: badgeColors.gray, icon: <Terminal {...ICON} />, kind: (source) => <>{source} finished</> },
  'mcp-result': { tone: badgeColors.gray, icon: <Server01 {...ICON} />, kind: (source) => <>{source} finished</> },
  'process-exited': { tone: badgeColors.gray, icon: <Terminal {...ICON} />, kind: () => 'Process exited' },
  'browser-taken': { tone: badgeColors.blue, icon: <Globe02 {...ICON} />, kind: (source) => source },
  'browser-handback': { tone: badgeColors.blue, icon: <Globe02 {...ICON} />, kind: (source) => source },
  'capture-replay': { tone: badgeColors.blue, icon: <Globe02 {...ICON} />, kind: (source) => source },
  'page-comment': { tone: badgeColors.blue, icon: <Globe02 {...ICON} />, kind: (source) => source },
  question: { tone: badgeColors.orange, icon: <MessageQuestionCircle {...ICON} />, kind: (source) => <>Question · {source}</> },
};
/** Events whose card also names their sender under the kind. */
const SOURCED_EVENT: Record<string, true> = { 'process-exited': true, 'mcp-result': true };

/** What GitSpace delivered to the agent on someone else's behalf: a subagent's or workspace's message, a finished
 * background command, an exited process, a browser event, the result of an MCP call a person answered a request for. A
 * message whose first line heads a JSON value shows the line and the value as a tree. */
/** Formats a `command-completed` background job body for human reading: strips the redundant leading
 * `Background command job:N completed:` line, separates any internal LLM truncation note into a compact
 * subtitle, and detects command failure (`failed`, non-zero exit code, or `FAIL ` test output). */
function formatCommandCompleted(text: string): { failed: boolean; truncationNote: string | null; body: string } {
  const lines = text.split('\n');
  let start = 0;
  const first = lines[0] ?? '';
  const headerFailed = /\bfailed\b|\bdid not start\b/iu.test(first);
  if (/^Background command\s+\S+\s+(completed|failed|did not start)\b/iu.test(first)) {
    start = 1;
  }
  let truncationNote: string | null = null;
  const remaining = lines.slice(start).join('\n');
  const truncMatch = /^\[Output truncated:\s*([^\]]+)\]\n?/u.exec(remaining);
  let body = remaining;
  if (truncMatch) {
    const raw = truncMatch[1] ?? '';
    const summary = raw.split(/\.\s+The whole output/iu)[0]?.trim() ?? raw.trim();
    truncationNote = `Output truncated · ${summary}`;
    body = remaining.slice(truncMatch[0].length).replace(/^\n+/, '');
  }
  const bodyFailed = /(?:^|\n)\s*(?:Exit code:\s*[1-9]\d*|FAIL\s+\S)/u.test(body);
  return { failed: headerFailed || bodyFailed, truncationNote, body: body || text };
}

export function EventCard({ item }: { item: InterruptionBlock }) {
  const text = item.body ?? item.detail ?? '';
  const [head = '', ...rest] = text.split('\n');
  let value: unknown = null;
  try { value = rest.length ? JSON.parse(rest.join('\n')) : null; } catch { value = null; }
  const structured = value !== null && typeof value === 'object' && isJsonValue(value) ? value : null;
  const baseStyle = EVENT_KIND[item.kind ?? ''] ?? { tone: badgeColors.violet, icon: <Zap {...ICON} />, kind: (source: string) => source };
  const cmd = item.kind === 'command-completed' && !structured ? formatCommandCompleted(text) : null;
  const tone = cmd?.failed ? badgeColors.red : baseStyle.tone;
  const kind = cmd?.failed ? <>{item.title} failed</> : baseStyle.kind(item.title);
  const source = cmd?.truncationNote ?? (SOURCED_EVENT[item.kind ?? ''] ? item.title : undefined);
  return <div data-event={item.kind ?? 'event'}><OriginCard tone={tone} icon={baseStyle.icon} kind={kind} source={source}
    footer={<><span className="ml-auto pr-1">Delivered to the agent</span><ItemTime at={item.at} className="pr-1" /></>}>
    {structured ? <>{head ? <p className="[overflow-wrap:anywhere]">{head}</p> : null}<Disclosure label="Details"><JsonTree value={structured} name={item.kind ?? 'event'} /></Disclosure></> : cmd ? <FoldedPre text={cmd.body} /> : <FoldedMarkdown text={text} />}
  </OriginCard></div>;
}

const NOTICE_SOURCE_COLOR: Record<string, string> = { Stack: badgeColors.gray, Blocks: badgeColors.amber, 'Chatter since its last turn': badgeColors.blue };

/** One of GitSpace's own notices to the agent (a machine, the stack, an invalid block, the workspace board, a Chatter
 * digest), a quiet line; the agent reads it on its next turn. A notice longer than its line folds the rest underneath. */
export function NoticeRow({ item }: { item: InterruptionBlock }) {
  const text = item.detail ?? '';
  const color = NOTICE_SOURCE_COLOR[item.title]
    ?? (/\b(fail(ed|s)?|error|conflict|could not|not published|offline)\b/iu.test(text) ? badgeColors.red
      : /\b(ready|attached|online|published|restored|connected)\b/iu.test(text) ? badgeColors.green : badgeColors.gray);
  return <div data-notice={item.title} className="flex min-w-0 items-start gap-2 px-1 text-caption text-muted-foreground">
    <span className="status-dot mt-1 shrink-0" style={{ color }} />
    <span className="min-w-0 flex-1 whitespace-pre-line [overflow-wrap:anywhere]"><span className="font-medium text-foreground/80">{item.title}</span> · {text}
      {item.body ? <details className="mt-1"><summary className="cursor-pointer">Show all</summary><pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-caption">{item.body}</pre></details> : null}</span>
    <ItemTime at={item.at} className="mt-px" />
  </div>;
}

/** Where a compaction summarized the conversation, as a rule across the transcript: how many earlier turns its summary
 * stands for, the summary unfolding underneath when clicked. `data-compaction` names the compaction's Pi entry, the
 * point in time a ghost asked from this row starts at (GHOSTS-DESIGN.md §9, milestone 8). */
export function CompactionRow({ item, state, onStateChange }: { item: InterruptionBlock } & ItemInteractionProps) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = state?.open ?? localOpen;
  const label = item.detail ? `${item.title} · ${item.detail}` : item.title;
  const Chevron = open ? ChevronDown : ChevronRight;
  return <div data-compaction={item.entryId ?? ''} className="min-w-0 text-caption text-muted-foreground">
    <div className="flex min-h-6 min-w-0 items-center gap-2">
      <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
      {item.body ? <button
        type="button"
        className="flex min-w-0 items-center gap-1 outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]"
        aria-expanded={open}
        onClick={() => { setLocalOpen(!open); onStateChange?.({ open: !open }); }}
      ><Chevron width={14} height={14} strokeWidth={1.5} className="shrink-0" /><span className="min-w-0 truncate">{label}</span></button> : <span className="min-w-0 truncate">{label}</span>}
      <ItemTime at={item.at} />
      <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
    </div>
    {open && item.body ? <div role="region" aria-label="Compaction summary" className="mt-2 max-h-96 overflow-auto border-l-2 border-border pl-3 text-body text-foreground [overflow-wrap:anywhere]"><GitSpaceMarkdown>{item.body}</GitSpaceMarkdown></div> : null}
  </div>;
}
