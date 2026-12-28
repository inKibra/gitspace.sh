import type { TranscriptItem, WorkspaceReportBlock } from '@gitspace/blocks';
import { automationEventCount, type AutomationMessage, type AutomationMessageEvent } from '@gitspace/protocol/automations-contract';
import { Button, badgeColors, useShape } from '@gitspace/ui';
import { ArrowUpRight, ChevronDown, ChevronRight, Globe02, MessageChatCircle, MessageQuestionCircle, Server01, Terminal, Users01, Zap } from '@untitledui/icons';
import { createContext, useContext, useState, type CSSProperties, type ReactNode } from 'react';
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

/** Compact collapsible system strip (collapsed by default) for automation wakes and delivered events — visually distinct
 * from user bubbles and agent prose, keeping transcripts scannable. */
function CompactOriginStrip({
  tone,
  dashed = false,
  tag,
  icon,
  title,
  preview,
  previewTone,
  actions,
  at,
  footer,
  children,
}: {
  tone: string;
  dashed?: boolean;
  tag: string;
  icon: ReactNode;
  title: ReactNode;
  preview?: ReactNode;
  previewTone?: string;
  actions?: ReactNode;
  at?: string;
  footer?: ReactNode;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const shape = useShape();
  const Chevron = open ? ChevronDown : ChevronRight;
  const edge: CSSProperties & Record<'--edge', string> = { '--edge': tone };
  return <section
    className={`@container relative isolate min-w-0 overflow-hidden border ${dashed ? 'border-dashed' : ''} ${shape.container}`}
    style={{
      ...edge,
      borderColor: dashed ? `color-mix(in oklab, ${tone} 38%, var(--border))` : `color-mix(in oklab, ${tone} 26%, var(--border))`,
      background: dashed ? `color-mix(in oklab, ${tone} 5%, var(--card))` : 'var(--card)',
    }}
  >
    <span aria-hidden className="pointer-events-none absolute inset-y-1 left-0 w-0.5 rounded-full" style={{ background: tone }} />
    {/* In a narrow conversation the title has a line of its own, above the actions and the time. */}
    <div className="flex min-h-9 min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-2.5 py-1.5 pl-3 @md:flex-nowrap">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex min-w-0 flex-1 basis-full items-center gap-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)] @md:basis-0"
      >
        <span className="flex size-5 shrink-0 items-center justify-center rounded-full" style={{ color: tone, background: `color-mix(in oklab, ${tone} 14%, transparent)` }}>{icon}</span>
        <span
          className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide"
          style={{ color: tone, background: `color-mix(in oklab, ${tone} 14%, transparent)` }}
        >
          {tag}
        </span>
        <span className="min-w-0 truncate text-caption font-medium text-foreground">{title}</span>
        {preview ? (
          <span className="hidden min-w-0 flex-1 truncate text-caption text-muted-foreground @md:inline" style={previewTone ? { color: previewTone } : undefined}>
            {preview}
          </span>
        ) : <span className="flex-1" />}
      </button>
      {actions ? <span className="ml-auto flex shrink-0 items-center gap-1.5 text-caption">{actions}</span> : null}
      <ItemTime at={at} className="shrink-0" />
      <button
        type="button"
        aria-label={open ? 'Collapse details' : 'Expand details'}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-hover hover:text-foreground"
      >
        <Chevron width={14} height={14} strokeWidth={1.75} />
      </button>
    </div>
    {open ? <div className="border-t border-border/70 px-3 py-2.5 text-caption text-foreground">
      {children}
      {footer ? <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-border/60 pt-1.5 text-[11px] text-muted-foreground">{footer}</div> : null}
    </div> : null}
  </section>;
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

export interface OutsideSyncNotice {
  transcriptId: string;
  anchorKind: 'commit' | 'note';
  anchorLabel: string;
  author: string;
  tool: string;
  summary: string;
  tone?: 'blue' | 'violet' | 'green' | 'amber';
}

const OUTSIDE_SYNC_PREFIX = '<!--gitspace:outside-sync:';
const OUTSIDE_SYNC_SUFFIX = '-->';

export const OutsideJournalOpenContext = createContext<((journalEntryId: string) => void) | null>(null);

export function formatOutsideSyncNotice(notice: OutsideSyncNotice): string {
  return `${OUTSIDE_SYNC_PREFIX}${JSON.stringify(notice)}${OUTSIDE_SYNC_SUFFIX}`;
}

export function parseOutsideSyncNotice(text: string): OutsideSyncNotice | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(OUTSIDE_SYNC_PREFIX) || !trimmed.endsWith(OUTSIDE_SYNC_SUFFIX)) return null;
  try {
    const parsed = JSON.parse(trimmed.slice(OUTSIDE_SYNC_PREFIX.length, -OUTSIDE_SYNC_SUFFIX.length)) as Partial<OutsideSyncNotice>;
    if (typeof parsed.author !== 'string' || typeof parsed.tool !== 'string' || typeof parsed.summary !== 'string') return null;
    return {
      transcriptId: typeof parsed.transcriptId === 'string' ? parsed.transcriptId : '',
      anchorKind: parsed.anchorKind === 'note' ? 'note' : 'commit',
      anchorLabel: typeof parsed.anchorLabel === 'string' ? parsed.anchorLabel : '',
      author: parsed.author,
      tool: parsed.tool,
      summary: parsed.summary,
      tone: parsed.tone,
    };
  } catch {
    return null;
  }
}

/** Single-line passive breadcrumb (same visual weight as WorkspaceReportRow) anchored to a git commit or note. */
export function OutsideSyncRow({ notice, at }: { notice: OutsideSyncNotice; at?: string }) {
  const openTranscript = useContext(OutsideJournalOpenContext);
  const color = badgeColors[notice.tone ?? 'blue'];
  return <div className="min-w-0 text-caption text-muted-foreground" data-outside-sync={notice.transcriptId}>
    <div className="flex min-h-6 min-w-0 items-center gap-2">
      <span className="status-dot" style={{ color }} aria-hidden />
      <span className="shrink-0 font-medium text-foreground">{notice.author} ({notice.tool})</span>
      {notice.anchorLabel ? (
        <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10.5px] text-foreground">
          {notice.anchorKind === 'commit' ? notice.anchorLabel : `note · ${notice.anchorLabel}`}
        </span>
      ) : null}
      <span className="min-w-0 truncate">{notice.summary}</span>
      {openTranscript ? (
        <button
          type="button"
          data-open-transcript={notice.transcriptId}
          className="inline-flex shrink-0 items-center gap-0.5 text-primary hover:underline"
          onClick={() => openTranscript(notice.transcriptId)}
        >
          Open transcript<ArrowUpRight width={11} height={11} strokeWidth={1.6} />
        </button>
      ) : null}
      <ItemTime at={at} className="ml-auto shrink-0" />
    </div>
  </div>;
}

const AUTOMATION_SOURCE_TAG: Record<AutomationMessage['source'], string> = {
  github: 'Automation',
  codemode: 'Codemode',
  webhook: 'Webhook',
  schedule: 'Schedule',
  board: 'Board',
  manual: 'Manual',
};

/** An automation run's message: rendered as a compact dashed timeline trigger strip (collapsed by default) so it never
 * looks like a user chat bubble, surfacing the triggering event and GitHub / run link directly on the row. */
export function AutomationCard({ message, delivery, at }: { message: AutomationMessage; delivery: 'turn' | 'notice'; at?: string }) {
  const count = automationEventCount(message.events);
  const firstEvent = message.events[0] ?? null;
  const eventUrl = message.events.find((event) => Boolean(event.url))?.url ?? null;
  const triggerLabel = message.trigger ?? firstEvent?.event ?? null;
  const title = [message.name, message.subject, count].filter(Boolean).join(' · ');
  const preview = [triggerLabel, message.summary].filter(Boolean).join(' · ');
  return <div data-automation-source={message.source}>
    <CompactOriginStrip
      tone={badgeColors.amber}
      dashed
      tag={AUTOMATION_SOURCE_TAG[message.source]}
      icon={<Zap {...ICON} />}
      title={title}
      preview={preview || undefined}
      at={at}
      actions={<>
        {eventUrl ? (
          <a
            href={eventUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-0.5 text-caption text-primary hover:underline"
          >
            GitHub<ArrowUpRight width={11} height={11} strokeWidth={1.75} />
          </a>
        ) : null}
        <Button
          variant="ghost"
          size="compact"
          type="button"
          onClick={() => navigateProductUrl(automationsUrl(new URL(window.location.href).searchParams.get('project'), message.run))}
        >
          Open run<ArrowUpRight width={11} height={11} strokeWidth={1.5} className="ml-0.5 opacity-60" />
        </Button>
      </>}
      footer={<>
        <span>{delivery === 'turn' ? 'Started this turn' : 'The agent reads this on its next turn'}</span>
        <span className="ml-auto">Automated trigger · not a message from you</span>
      </>}
    >
      {message.events.length > 0 ? (
        <div className="mb-2.5 space-y-1.5">
          <p className="text-[11px] font-medium text-muted-foreground">Trigger events · {count}</p>
          <ul aria-label="Events" className="flex min-w-0 flex-col gap-2">
            {message.events.map((event, index) => <AutomationEventRow key={`${index}:${event.event}`} event={event} />)}
          </ul>
        </div>
      ) : null}
      {message.instruction ? (
        <div className="space-y-1">
          <p className="text-[11px] font-medium text-muted-foreground">Instruction</p>
          <FoldedMarkdown text={message.instruction} />
        </div>
      ) : null}
    </CompactOriginStrip>
  </div>;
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

function firstMeaningfulLine(text: string): string {
  for (const line of stripAnsi(text).split('\n')) {
    const trimmed = line.trim();
    if (trimmed) return trimmed.slice(0, 140);
  }
  return '';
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
  const tag = cmd?.failed ? 'Failed' : item.kind === 'command-completed' ? 'Job' : item.kind === 'workspace' || item.kind === 'agent-message' ? 'Msg' : 'Event';
  const failSnippet = cmd?.failed
    ? (stripAnsi(cmd.body).split('\n').map((l) => l.trim()).find((l) => /^(FAIL\s+|Exit code:\s*[1-9]|Error:)/u.test(l)) ?? firstMeaningfulLine(cmd.body))
    : null;
  const preview = failSnippet ?? cmd?.truncationNote ?? firstMeaningfulLine(cmd ? cmd.body : (head || text));
  const source = cmd?.truncationNote ?? (SOURCED_EVENT[item.kind ?? ''] ? item.title : undefined);
  return <div data-event={item.kind ?? 'event'}>
    <CompactOriginStrip
      tone={tone}
      tag={tag}
      icon={baseStyle.icon}
      title={kind}
      preview={preview || undefined}
      previewTone={cmd?.failed ? badgeColors.red : undefined}
      at={item.at}
      footer={<>{source ? <span>{source}</span> : null}<span className="ml-auto">Delivered to the agent</span></>}
    >
      {structured ? (
        <>{head ? <p className="mb-1.5 [overflow-wrap:anywhere]">{head}</p> : null}<JsonTree value={structured} name={item.kind ?? 'event'} /></>
      ) : cmd ? (
        <FoldedPre text={cmd.body} />
      ) : (
        <FoldedMarkdown text={text} />
      )}
    </CompactOriginStrip>
  </div>;
}

const NOTICE_SOURCE_COLOR: Record<string, string> = { Stack: badgeColors.gray, 'Told the agent': badgeColors.gray, Blocks: badgeColors.amber, 'Chatter since its last turn': badgeColors.blue };

/** One of GitSpace's own notices to the agent (a machine, the stack, an invalid block, the workspace board, a Chatter
 * digest), a quiet line; the agent reads it on its next turn. One that says more than its line unfolds when clicked; of
 * a failure two lines stay in sight. */
export function NoticeRow({ item }: { item: InterruptionBlock }) {
  const text = item.detail ?? '';
  const color = NOTICE_SOURCE_COLOR[item.title]
    ?? (/\b(fail(ed|s)?|error|conflict|could not|not published|offline)\b/iu.test(text) ? badgeColors.red
      : /\b(ready|attached|online|published|restored|connected)\b/iu.test(text) ? badgeColors.green : badgeColors.gray);
  const says = <><span className="font-medium text-foreground/80">{item.title}</span> · {text}</>;
  return <div data-notice={item.title} className="flex min-w-0 items-start gap-2 px-1 text-caption text-muted-foreground">
    <span className="status-dot mt-1 shrink-0" style={{ color }} />
    {item.body ? <details className="group/notice min-w-0 flex-1"><summary className="flex cursor-pointer list-none items-start gap-1 hover:text-foreground [&::-webkit-details-marker]:hidden">
      <span className={`min-w-0 [overflow-wrap:anywhere] group-open/notice:line-clamp-none ${color === badgeColors.red ? 'line-clamp-2' : 'line-clamp-1'}`}>{says}</span><ChevronRight width={14} height={14} strokeWidth={1.5} aria-hidden className="mt-0.5 shrink-0 transition-transform duration-80 group-open/notice:rotate-90" />
    </summary><pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-caption">{item.body}</pre></details>
      : <span className="min-w-0 flex-1 whitespace-pre-line [overflow-wrap:anywhere]">{says}</span>}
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
