// The Inbox's rows as the board's Needs you column draws them (docs/INBOX-DESIGN.md §2): inside a workspace's card its
// questions and plans (answered in place), problems and approval waits; heading the column the account's own rows, the
// approvals one per content hash with Approve all declared, and the open issue topics. An acted-on row stays one line
// high with Undo for six seconds; its call goes when that ends (held.ts).
import { useEffect, useState, type ComponentType, type CSSProperties, type ReactNode } from 'react';
import { AskUserQuestions, Badge, badgeColors, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, InputField, InputGroup, Tooltip, type AskUserAnswer } from '@gitspace/ui';
import { AlertCircle, ArrowUpRight, Bell01, Check, ClipboardCheck, Clock, Code02, Fingerprint01, Flag01, GitBranch01, Hourglass03, Key01, MessageQuestionCircle, PauseCircle, Server01, TerminalSquare, Zap } from '@untitledui/icons';
import { SPONSOR_DENY_REASON_MAX, sponsorUseLine } from '@gitspace/protocol/bots';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { glyph } from '../glyph.js';
import { rpcClient, stepUpRpcClient } from '../rpc-client.js';
import { itemId } from '../settings/secrets-data.js';
import { useConfirmedChange } from '../settings/team-flows.js';
import { Field, FlowDialog, FlowError, FlowSuccess, Summary, refusalOf } from '../settings/team-kit.js';
import type { ScriptAsk } from '@gitspace/protocol/approved-scripts';
import type { PrincipalNotice } from '@gitspace/protocol/rpc-contract';
import type { WaitingItem } from '@gitspace/protocol-workspace';
import type { ChatterTopicAction } from '@gitspace/protocol/chatter-contract';
import { GitSpaceMarkdown } from '../GitSpaceMarkdown.js';
import { noticeTitle } from '../PeoplePage.js';
import { automationsUrl, environmentRevisionUrl, navigateProductUrl, projectSettingsUrl, scriptApprovalUrl, SETTINGS_ITEM_PARAM, SETTINGS_PART_PARAM, settingsOfProjectUrl, settingsUrl } from '../routes.js';
import { profileDecisionUrl } from '../settings/machine-profile-decisions.js';
import { StorageInspection } from '../StorageIncidents.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { actOnTopic, answerLifecycle, clearNotice, pauseObject, resumeObject, retryAutomationRun, retryProblem, runLog, sendAnswer, setMachineDismissed, startMachine, takeOverBot, useInboxSources, type AnswerValue } from './data.js';
import { UNDO_MS, useHeldActions, type HeldActions } from './held.js';
import { accountItems, approvalGroups, entrySince, issueItems, noticeItems, workspaceItems, type AccountItem, type ApprovalEntry, type ApprovalGroup, type InboxSources, type IssueItem, type Scope, type WorkspaceItem } from './model.js';

/** Opens a workspace beside the board. */
export type OpenWorkspace = (projectId: string, workspaceId: string) => void;

type Glyph = ComponentType<{ width?: number; height?: number; strokeWidth?: number; className?: string; style?: CSSProperties }>;

/** Re-renders every second while a row is held, so its Undo counts down. */
function useNow(held: HeldActions, keys: readonly string[]): number {
  const [now, setNow] = useState(() => Date.now());
  const counting = keys.some(key => held.state(key)?.kind === 'held');
  useEffect(() => {
    if (!counting) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [counting]);
  return now;
}

/** Names the directory knows: projects (with their base branch) and workspaces. */
function names(sources: InboxSources) {
  const projects = new Map((sources.directory?.projects ?? []).map(project => [project.id, project]));
  const workspaces = new Map((sources.directory?.workspaces ?? []).map(workspace => [workspace.id, workspace.name]));
  return { project: (id: string | null) => id === null ? 'Team' : projects.get(id)?.name ?? id, branch: (id: string) => projects.get(id)?.baseBranch ?? 'the base branch', workspace: (id: string) => workspaces.get(id) ?? id };
}

export function waitedFor(since: string | null, now: number): string | null {
  if (since === null) return null;
  const minutes = Math.max(0, Math.round((now - Date.parse(since)) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
}

/** The kind's mark: a tinted circle with its glyph. */
function KindMark({ icon: Icon, tone, size = 'default' }: { icon: Glyph; tone: string; size?: 'default' | 'small' }) {
  return <span aria-hidden className={`flex shrink-0 items-center justify-center rounded-full ${size === 'small' ? 'size-5' : 'size-6'}`} style={{ color: tone, background: `color-mix(in oklab, ${tone} 14%, transparent)` }}>
    <Icon width={size === 'small' ? 12 : 13} height={size === 'small' ? 12 : 13} strokeWidth={1.75} />
  </span>;
}

function Waited({ since, now, agent }: { since: string | null; now: number; agent: boolean }) {
  const waited = waitedFor(since, now);
  return <span className="inline-flex items-center gap-1 text-[12px] text-muted-foreground">
    <Clock width={11} height={11} strokeWidth={1.75} className="shrink-0" style={agent ? { color: badgeColors.orange } : undefined} />
    {agent ? waited === null ? 'agent waiting' : `agent waiting ${waited}` : waited === null ? 'open' : `since ${waited}`}
  </span>;
}

/** A cleared row, one line high for six seconds so its action can be taken back. */
function ResolvedRow({ label, about, secondsLeft, onUndo }: { label: string; about: string; secondsLeft: number; onUndo(): void }) {
  return <div className="flex min-h-9 items-center gap-3 rounded-xl px-1 py-1.5 text-[13px]" data-resolved="">
    <span aria-hidden className="flex size-6 shrink-0 items-center justify-center rounded-full" style={{ color: badgeColors.green, background: `color-mix(in oklab, ${badgeColors.green} 14%, transparent)` }}><Check width={13} height={13} strokeWidth={2} /></span>
    <span className="min-w-0 flex-1 truncate"><span className="font-medium text-foreground">{label}</span><span className="text-muted-foreground"> · {about}</span></span>
    <Button variant="ghost" size="compact" onClick={onUndo}>Undo <span className="tabular-nums text-muted-foreground">{secondsLeft}s</span></Button>
  </div>;
}

/** A row's place in the tab: cleared with Undo while held, gone once sent, the row with why while its call failed. */
function Held({ rowKey, held, now, children }: { rowKey: string; held: HeldActions; now: number; children: ReactNode }) {
  const state = held.state(rowKey);
  if (state?.kind === 'sent') return null;
  if (state?.kind === 'held') return <ResolvedRow label={state.action.label} about={state.action.about} secondsLeft={Math.max(1, Math.ceil((UNDO_MS - (now - state.action.at)) / 1000))} onUndo={() => held.undo(rowKey)} />;
  return <>
    {children}
    {state?.kind === 'failed' ? <p role="alert" className="text-caption text-destructive">{state.error}</p> : null}
  </>;
}

const PLAN_OPTIONS = [{ id: 'approve', title: 'Approve · moves to Work' }, { id: 'reject', title: 'Reject' }];

/** An agent's question or plan, answered in place: the chat's own option rows, an optional note, and Send. The answer
 * and the note go as one message to the asking conversation, after the Undo window (decision 4a). */
function QuestionRow({ entry, said, about, held, now }: { entry: WorkspaceItem & { item: Extract<WaitingItem, { kind: 'ask' | 'plan' }> }; said: string | null; about: string; held: HeldActions; now: number }) {
  const { item } = entry;
  const [answers, setAnswers] = useState<Record<string, AskUserAnswer>>({});
  const [note, setNote] = useState('');
  const plan = item.kind === 'plan';
  const options = plan ? PLAN_OPTIONS : item.choices.map(choice => ({ id: choice, title: choice }));
  const picked = answers[item.key]?.selectedIds ?? [];
  const written = note.trim();
  // An ask without choices is answered by what is written.
  const ready = options.length ? picked.length > 0 : written.length > 0;
  const send = (): void => {
    if (!ready) return;
    const approved = picked[0] === 'approve';
    const answer: AnswerValue = plan ? { approved, note: written || null } : [{ id: item.key, selectedOptions: picked, customInput: options.length ? null : written }];
    const text = plan || !options.length ? '' : written;
    const outcome = plan ? approved ? 'Plan approved · moves to Work' : 'Plan rejected' : options.length ? `Answered · ${picked.join(', ')}` : 'Answered';
    held.hold(entry.key, {
      label: written && options.length ? `${outcome} · “${written}”` : outcome, about,
      run: () => sendAnswer({ projectId: entry.projectId, workspaceId: entry.workspaceId, conversationId: item.conversation.id, questionId: item.key, answer, text }),
    });
  };
  return <div className="flex min-w-0 flex-col gap-2" data-item={entry.key}>
    <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
      <KindMark icon={plan ? ClipboardCheck : MessageQuestionCircle} tone={badgeColors.orange} size="small" />
      <span className="text-foreground">{plan ? 'Plan approval' : 'Question'}</span>
      {item.conversation.agent ? <span>· {item.conversation.agent}</span> : null}
      <Waited since={item.since} now={now} agent />
    </p>
    {said ? <p className="border-l-2 border-border pl-3 text-[12.5px] leading-relaxed text-muted-foreground">{said}</p> : null}
    {options.length ? <AskUserQuestions size="compact"
      questions={[{ id: item.key, title: item.title, options, allowOther: false, skippable: false, layout: 'inline' }]}
      answers={answers} onAnswersChange={setAnswers}
      renderTitle={(prompt) => <div className="text-[13.5px] [&_p]:my-0"><GitSpaceMarkdown>{prompt}</GitSpaceMarkdown></div>} />
      : <div className="text-[13.5px] [&_p]:my-0"><GitSpaceMarkdown>{item.title}</GitSpaceMarkdown></div>}
    {item.characters > item.title.length ? <p className="text-caption text-muted-foreground">The first {item.title.length} of {item.characters.toLocaleString('en-US')} characters · open the workspace for the rest</p> : null}
    <div className="flex items-center gap-2">
      <InputGroup size="compact" className="min-w-0 flex-1"><InputField label={options.length ? 'Note' : 'Answer'} labelHidden index={0} placeholder={options.length ? 'Add a note (optional)…' : 'Write your answer…'} value={note} onChange={setNote} onKeyDown={(event) => { if (event.key === 'Enter') send(); }} /></InputGroup>
      <Button variant="primary" size="compact" disabled={!ready} onClick={send}>Send</Button>
    </div>
  </div>;
}

const PROBLEM_TITLE: Record<'failed' | 'setup-failed' | 'conflict', string> = { failed: 'Agent stopped on an error', 'setup-failed': 'Setup script failed', conflict: 'Sync conflict' };

/** Something broken in the workspace: its error (a failed step's last log line), Retry, and its log or the workspace. */
function ProblemRow({ entry, about, held, now, onOpen }: { entry: WorkspaceItem & { item: Extract<WaitingItem, { kind: 'failed' | 'setup-failed' | 'conflict' }> }; about: string; held: HeldActions; now: number; onOpen: OpenWorkspace }) {
  const { item } = entry;
  const [log, setLog] = useState<{ state: 'loading' } | { state: 'ready'; text: string } | { state: 'error'; error: string } | null>(null);
  const openLog = (runId: string): void => {
    if (log) { setLog(null); return; }
    setLog({ state: 'loading' });
    runLog(entry.workspaceId, runId).then(text => setLog({ state: 'ready', text }), (cause: unknown) => setLog({ state: 'error', error: rpcErrorMessage(cause, 'Read the run log') }));
  };
  const detail = item.kind === 'setup-failed' ? `${item.title.split('\n')[0] ?? item.title} · ${item.phase} on ${item.machineId}` : item.kind === 'conflict' ? `${item.paths} conflicted ${item.paths === 1 ? 'path' : 'paths'}: ${item.title}` : item.title;
  return <div className="flex min-w-0 flex-col gap-1.5" data-item={entry.key}>
    <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
      <KindMark icon={item.kind === 'failed' ? AlertCircle : TerminalSquare} tone={badgeColors.red} size="small" />
      <span className="text-foreground">{PROBLEM_TITLE[item.kind]}</span>
      <Waited since={item.since} now={now} agent={false} />
    </p>
    <p className="text-[13px] leading-snug text-foreground/90 [overflow-wrap:anywhere]">{detail}</p>
    {item.kind === 'setup-failed' ? <pre className="overflow-x-auto whitespace-pre rounded-[10px] bg-surface-2 px-2.5 py-1.5 font-mono text-[11.5px] text-destructive"><span className="select-none text-muted-foreground">last line │ </span>{item.lastLine}</pre> : null}
    {log?.state === 'ready' ? <pre aria-label="Run log" className="max-h-60 overflow-auto whitespace-pre-wrap rounded-[10px] bg-surface-2 px-2.5 py-1.5 font-mono text-[11.5px] text-muted-foreground">{log.text.split('\n').slice(-80).join('\n')}</pre> : null}
    {log?.state === 'error' ? <p role="alert" className="text-caption text-destructive">{log.error}</p> : null}
    <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
      {item.kind === 'setup-failed' && item.runId !== null ? <Button variant="ghost" size="compact" loading={log?.state === 'loading'} onClick={() => openLog(item.runId ?? '')}>{log ? 'Hide log' : 'Open log'}</Button> : null}
      {item.kind === 'conflict' ? <Button variant="primary" size="compact" onClick={() => onOpen(entry.projectId, entry.workspaceId)}>Open</Button>
        : <Button variant="primary" size="compact" onClick={() => held.hold(entry.key, { label: item.kind === 'failed' ? 'Retrying the turn' : 'Retrying setup', about, run: () => retryProblem(entry.projectId, entry.workspaceId, item) })}>Retry</Button>}
    </div>
  </div>;
}

const CARD_KIND: Record<'approval' | 'takeover' | 'secure-input' | 'mcp-elicitation', string> = { approval: 'Permission', takeover: 'Take over the browser', 'secure-input': 'Secure input', 'mcp-elicitation': 'Plugin request' };

/** The rows inside a workspace's card: everything open in it, answered in place where the Inbox can. */
export function InboxRows({ projectId, workspaceId, onOpen }: { projectId: string; workspaceId: string; onOpen: OpenWorkspace }) {
  const sources = useInboxSources();
  const held = useHeldActions();
  const entries = workspaceItems(sources, new Set([projectId]), Date.now()).filter(entry => entry.workspaceId === workspaceId);
  const now = useNow(held, entries.map(entry => entry.key));
  const row = sources.rows.find(candidate => candidate.workspaceId === workspaceId);
  const more = row?.waiting?.more ?? 0;
  const groups = entries.some(entry => entry.item.kind === 'lifecycle-approval') ? approvalGroups(sources, new Set([projectId])) : [];
  if (!entries.some(entry => held.state(entry.key)?.kind !== 'sent')) return null;
  const about = names(sources).workspace(workspaceId);
  return <div className="flex flex-col gap-3 border-t border-border pt-3" data-inbox-rows={workspaceId}>
    {entries.map(entry => {
      const { item } = entry;
      switch (item.kind) {
        // The main agent's latest message is what it said before asking; a subagent's is not in the row.
        case 'ask': case 'plan': return <Held key={entry.key} rowKey={entry.key} held={held} now={now}><QuestionRow entry={{ ...entry, item }} said={item.conversation.agent === null ? row?.preview ?? null : null} about={about} held={held} now={now} /></Held>;
        case 'failed': case 'setup-failed': case 'conflict': return <Held key={entry.key} rowKey={entry.key} held={held} now={now}><ProblemRow entry={{ ...entry, item }} about={about} held={held} now={now} onOpen={onOpen} /></Held>;
        case 'lifecycle-approval': {
          const approval = groups.flatMap(group => group.entries).find(candidate => candidate.waiting.some(wait => wait.workspaceId === workspaceId && wait.questionId === item.key));
          const what = item.scripts.map(script => script.fileName ?? script.label).join(', ') || item.title;
          return <div key={entry.key} className="flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
            <KindMark icon={Hourglass03} tone={badgeColors.amber} size="small" />
            <span className="min-w-0 flex-1 truncate"><span className="text-foreground">Waits on {what}</span> · <Waited since={item.since} now={now} agent /></span>
            {approval ? <button type="button" onClick={() => document.querySelector(`[data-approval="${CSS.escape(approval.key)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })} className="shrink-0 font-medium text-foreground/80 underline decoration-border underline-offset-4 hover:text-foreground">Approval ↓</button> : null}
          </div>;
        }
        case 'approval': case 'takeover': case 'secure-input': case 'mcp-elicitation': return <div key={entry.key} className="flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
          <KindMark icon={MessageQuestionCircle} tone={badgeColors.orange} size="small" />
          <span className="min-w-0 flex-1 truncate"><span className="text-foreground">{CARD_KIND[item.kind]}</span> · {item.title}</span>
          <Button variant="ghost" size="compact" className="shrink-0" onClick={() => onOpen(projectId, workspaceId)}>Answer in the workspace</Button>
        </div>;
      }
    })}
    {more ? <button type="button" onClick={() => onOpen(projectId, workspaceId)} className="self-start text-caption text-muted-foreground underline decoration-border underline-offset-4 hover:text-foreground">and {more} more in this workspace · Open</button> : null}
  </div>;
}

/** A frame for the rows heading the column: rounded, bordered, the card surface. */
function ColumnCard({ children, tone, id }: { children: ReactNode; tone?: string; id?: string }) {
  return <section data-column-card={id} className="flex min-w-0 flex-col gap-2 rounded-2xl border border-border bg-card px-3 py-2.5" style={tone ? { boxShadow: `inset 3px 0 0 color-mix(in oklab, ${tone} 70%, transparent)` } : undefined}>{children}</section>;
}

/** A script the viewer may approve, is asked about, or whose agent is stuck on it: what is wanted of them, and why. */
function ScriptRow({ item, held, now, onOpen }: { item: Extract<AccountItem, { kind: 'script' }>; held: HeldActions; now: number; onOpen: OpenWorkspace }) {
  const sources = useInboxSources();
  const name = names(sources);
  const { script, since } = item.item;
  const workspaceId = script.workspaceId;
  const scope = script.scope === 'team' ? 'for the team' : script.scope === 'project' ? `for ${name.project(item.projectId)}` : 'for the holder';
  const asks = sources.scriptAsks.asks.filter(ask => ask.scriptId === script.scriptId && ask.n === script.n);
  const asked = asks.find(ask => ask.state === 'open' && ask.from.principalId !== sources.viewer);
  const answered = asks.find(ask => ask.state !== 'open' && ask.from.principalId === sources.viewer);
  const stuck = sources.scriptAsks.stuck.find(entry => entry.scriptId === script.scriptId && entry.n === script.n);
  const help = asks.find(ask => ask.kind === 'help' && ask.state === 'open' && ask.from.principalId === sources.viewer);
  const code = <span className="font-mono">{script.name}</span>;
  const title = asked?.kind === 'check' ? <>Check {code} for {asked.from.name}</> : asked?.kind === 'help' ? <>{asked.from.name} asks for help with {code}</> : asked ? <>{asked.from.name} has no {asked.about} for {code}</>
    : stuck ? <>Your agent is stuck on {code}</> : <>Approve script {code}{script.n > 1 ? ` v${script.n}` : ''}</>;
  const people = (ask: ScriptAsk) => ask.by?.name ?? ask.to.map(person => person.name).join(', ');
  const why = asked ? asked.note === null ? null : `“${asked.note}”` : help ? `Asked ${people(help)}. Your agent waits until then.` : stuck ? `It ${stuck.why}.` : script.refusal;
  const answer = !answered || asked || help ? null : answered.state === 'yes' ? answered.kind === 'check' ? `${people(answered)} checked it: it looks right.` : `${people(answered)}: “${answered.answer}”`
    : `${people(answered)} ${answered.kind === 'check' ? 'found a problem' : 'said no'}: “${answered.answer}”`;
  const [helper] = stuck?.helpers ?? [];
  return <ColumnCard tone={badgeColors.amber}><Held rowKey={item.key} held={held} now={now}>
    <div className="flex min-w-0 items-start gap-2.5" data-needs-you={item.item.id}>
      <KindMark icon={Code02} tone={badgeColors.amber} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline justify-between gap-2"><span className="truncate text-[13.5px] font-medium text-foreground">{title}</span><Waited since={since} now={now} agent={false} /></span>
        <span className="text-[12px] leading-snug text-muted-foreground"><span className="text-foreground/80">{name.project(item.projectId)} · {scope}</span> · {script.description} · submitted by {script.by.name}{workspaceId ? ` in ${name.workspace(workspaceId)}` : ''}{script.forwarded && !asked ? ' · forwarded to you' : ''}</span>
        {why ? <span className="text-[12px] leading-snug text-foreground">{why}</span> : null}
        {answer ? <span className="text-[12px] leading-snug text-foreground">{answer}</span> : null}
      </div>
    </div>
    <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
      {workspaceId && !asked ? <Button variant="ghost" size="compact" onClick={() => onOpen(item.projectId, workspaceId)}>Open workspace</Button> : null}
      <Button variant="primary" size="compact" onClick={() => window.location.assign(scriptApprovalUrl(script.scriptId, script.n))}>{stuck && !asked && !help && helper ? `Ask ${stuck.helpers.length === 1 ? helper.name : 'for help'}…` : 'Review'}</Button>
    </div>
  </Held></ColumnCard>;
}

/** The account's own rows: no model provider connected (Your own accounts, Connect a provider: Inference, Connections),
 * a machine offline (Start, Move workspace, Dismiss), a failing automation (Open log,
 * Automation settings, Run again), a blocked bot (Take it over), the legacy API clients revoked soon (Open them), an
 * Environment proposal (Review: its diff on the Environment page, where it is approved or declined), an approved-script
 * version to decide (Open workspace; Review: its card on `/approve/<scriptId>/<n>`), a bot's request to use its own
 * secret once (Deny, Approve with passkey), somebody who has none of a secret the viewer asked for (Answer: its panel in
 * Secrets & values), an object the storage watchdog paused or flagged (Inspect, Pause, Resume, Dismiss). */
function AccountRow({ item, held, now, onOpen }: { item: AccountItem; held: HeldActions; now: number; onOpen: OpenWorkspace }) {
  const sources = useInboxSources();
  const name = names(sources);
  const [inspecting, setInspecting] = useState(false);
  if (item.kind === 'automation') {
    const { automation, count, since } = item.item;
    return <ColumnCard tone={badgeColors.red}><Held rowKey={item.key} held={held} now={now}>
      <div className="flex min-w-0 items-start gap-2.5" data-needs-you={item.item.id}>
        <KindMark icon={Zap} tone={badgeColors.red} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline justify-between gap-2"><span className="truncate text-[13.5px] font-medium text-foreground">{automation.name} failed{count > 1 ? ` ${count} times in a row` : ''}</span><Waited since={since} now={now} agent={false} /></span>
          <span className="text-[12px] leading-snug text-muted-foreground"><span className="text-foreground/80">{name.project(item.projectId)} · automation</span> · {automation.enabledBy ? `Enabled by ${automation.enabledBy.name}` : 'Who enabled it is not recorded'} · {automation.outcome}</span>
        </div>
      </div>
      <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
        <Button variant="ghost" size="compact" onClick={() => navigateProductUrl(automationsUrl(item.projectId, automation.runId))}>Open log</Button>
        <Button variant="secondary" size="compact" onClick={() => navigateProductUrl(projectSettingsUrl(item.projectId, 'automations'))}>Automation settings</Button>
        <Button variant="primary" size="compact" onClick={() => held.hold(item.key, { label: 'Running again', about: automation.name, run: () => retryAutomationRun(item.projectId, automation.runId) })}>Run again</Button>
      </div>
    </Held></ColumnCard>;
  }
  if (item.kind === 'bot') {
    const { bot, since } = item.item;
    const viewer = sources.viewer;
    const expires = new Date(bot.expiresAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const tone = bot.stage === 'blocked' ? badgeColors.amber : badgeColors.red;
    return <ColumnCard tone={tone}><Held rowKey={item.key} held={held} now={now}>
      <div className="flex min-w-0 items-start gap-2.5" data-needs-you={item.item.id}>
        <KindMark icon={AlertCircle} tone={tone} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline justify-between gap-2"><span className="truncate text-[13.5px] font-medium text-foreground">{bot.name} is blocked</span><Waited since={since} now={now} agent={false} /></span>
          <span className="text-[12px] leading-snug text-muted-foreground"><span className="text-foreground/80">Team · bots</span> · its sponsor {bot.formerSponsor.name} {bot.reason === 'left' ? 'left the team' : 'lost Admin'} · {bot.stage === 'expired' ? `its sign-ins expired ${expires}` : `its sign-ins are refused and expire ${expires}`}</span>
        </div>
      </div>
      {viewer ? <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
        <Button variant="primary" size="compact" onClick={() => held.hold(item.key, { label: 'Taking it over', about: bot.name, run: () => takeOverBot(bot.principalId, viewer) })}>Take it over</Button>
      </div> : null}
    </Held></ColumnCard>;
  }
  if (item.kind === 'api-clients') {
    const { apiClients, since } = item.item;
    const revokes = new Date(apiClients.revokesAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const count = apiClients.clients.length;
    return <ColumnCard tone={badgeColors.amber}><Held rowKey={item.key} held={held} now={now}>
      <div className="flex min-w-0 items-start gap-2.5" data-needs-you={item.item.id}>
        <KindMark icon={AlertCircle} tone={badgeColors.amber} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline justify-between gap-2"><span className="truncate text-[13.5px] font-medium text-foreground">{count === 1 ? 'An API client is' : `${count} API clients are`} revoked {revokes}</span><Waited since={since} now={now} agent={false} /></span>
          <span className="text-[12px] leading-snug text-muted-foreground"><span className="text-foreground/80">Team · API clients</span> · {apiClients.clients.map((client) => `${client.label} (${client.holder.name})`).join(', ')} · GitSpace no longer makes API clients; make a bot for each</span>
        </div>
      </div>
      <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
        <Button variant="primary" size="compact" onClick={() => navigateProductUrl(settingsUrl('passkeys'))}>Open them</Button>
      </div>
    </Held></ColumnCard>;
  }
  if (item.kind === 'machine-profile') {
    const { proposal, since } = item.item;
    return <ColumnCard tone={badgeColors.blue}><Held rowKey={item.key} held={held} now={now}>
      <div className="flex min-w-0 items-start gap-2.5" data-needs-you={item.item.id}>
        <KindMark icon={Server01} tone={badgeColors.blue} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline justify-between gap-2"><span className="truncate text-[13.5px] font-medium text-foreground">{proposal.profileId === null ? `New machine profile ${proposal.name}` : `New version of ${proposal.name}`}</span><Waited since={since} now={now} agent={false} /></span>
          <span className="text-[12px] leading-snug text-muted-foreground"><span className="text-foreground/80">Team · machine profile proposal</span> · {proposal.by.name} proposed it{proposal.base === null ? '' : ` against version ${proposal.base}`}{proposal.note ? ` · ${proposal.note}` : ''}</span>
        </div>
      </div>
      <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
        <Button variant="primary" size="compact" onClick={() => navigateProductUrl(settingsUrl('machine-profiles'))}>Review</Button>
      </div>
    </Held></ColumnCard>;
  }
  if (item.kind === 'profile-machine') {
    const { profileMachine: ask, since } = item.item;
    return <ColumnCard tone={badgeColors.blue}><Held rowKey={item.key} held={held} now={now}>
      <div className="flex min-w-0 items-start gap-2.5" data-needs-you={item.item.id}>
        <KindMark icon={Server01} tone={badgeColors.blue} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline justify-between gap-2"><span className="truncate text-[13.5px] font-medium text-foreground">Approve {ask.name} on {ask.machine}?</span><Waited since={since} now={now} agent={false} /></span>
          <span className="text-[12px] leading-snug text-muted-foreground"><span className="text-foreground/80">Team · your machine</span> · a workspace needs version {ask.n} of the {ask.name} profile on {ask.machine}; its checks and setup run there only once you approve this version</span>
        </div>
      </div>
      <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
        <Button variant="ghost" size="compact" onClick={() => navigateProductUrl(profileDecisionUrl(ask.machineId, ask.profileId, 'declined'))}>Decline</Button>
        <Button variant="primary" size="compact" onClick={() => navigateProductUrl(profileDecisionUrl(ask.machineId, ask.profileId, 'approved'))}>Approve on {ask.machine}</Button>
      </div>
    </Held></ColumnCard>;
  }
  if (item.kind === 'environment') {
    const { environment, since } = item.item;
    return <ColumnCard tone={badgeColors.blue}><Held rowKey={item.key} held={held} now={now}>
      <div className="flex min-w-0 items-start gap-2.5" data-needs-you={item.item.id}>
        <KindMark icon={ClipboardCheck} tone={badgeColors.blue} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline justify-between gap-2"><span className="truncate text-[13.5px] font-medium text-foreground">Revision {environment.n}: {environment.summary}</span><Waited since={since} now={now} agent={false} /></span>
          <span className="text-[12px] leading-snug text-muted-foreground"><span className="text-foreground/80">{name.project(item.projectId)} · Environment proposal</span> · {environment.by.name} proposed it against {environment.baseN === null ? 'no saved revision' : `revision ${environment.baseN}`} · {environment.sections.length ? `changes ${environment.sections.join(', ')}` : 'changes nothing'}</span>
        </div>
      </div>
      <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
        <Button variant="primary" size="compact" onClick={() => navigateProductUrl(environmentRevisionUrl(item.projectId, environment.n))}>Review</Button>
      </div>
    </Held></ColumnCard>;
  }
  if (item.kind === 'script') return <ScriptRow item={item} held={held} now={now} onOpen={onOpen} />;
  if (item.kind === 'bot-secret') return <BotSecretRow item={item} now={now} onOpen={onOpen} />;
  if (item.kind === 'secret-ask') {
    const { person, name: secret, note, at } = item.told;
    const answer = settingsOfProjectUrl('secrets', item.projectId);
    answer.searchParams.set(SETTINGS_ITEM_PARAM, itemId('ask', item.projectId, secret));
    return <ColumnCard tone={badgeColors.blue}><Held rowKey={item.key} held={held} now={now}>
      <div className="flex min-w-0 items-start gap-2.5" data-account-row="secret-ask">
        <KindMark icon={Key01} tone={badgeColors.blue} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline justify-between gap-2"><span className="truncate text-[13.5px] font-medium text-foreground">{person.name} has no <span className="font-mono">{secret}</span></span><Waited since={at} now={now} agent={false} /></span>
          <span className="text-[12px] leading-snug text-muted-foreground"><span className="text-foreground/80">{name.project(item.projectId)} · secrets</span> · {note ? `“${note}” · ` : ''}waits to hear where to get one, or that they don’t need it</span>
        </div>
      </div>
      <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
        <Button variant="primary" size="compact" onClick={() => navigateProductUrl(answer)}>Answer</Button>
      </div>
    </Held></ColumnCard>;
  }
  if (item.kind === 'script-prompt') {
    const { scriptPrompt: prompt, since } = item.item;
    const asks = prompt.kind === 'code' ? 'a code' : prompt.kind === 'password' ? 'a password' : prompt.kind === 'choice' ? 'a choice' : 'a finished sign-in';
    return <ColumnCard tone={badgeColors.amber}><Held rowKey={item.key} held={held} now={now}>
      <div className="flex min-w-0 items-start gap-2.5" data-needs-you={item.item.id}>
        <KindMark icon={Code02} tone={badgeColors.amber} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline justify-between gap-2"><span className="truncate text-[13.5px] font-medium text-foreground"><span className="font-mono">{prompt.script}</span> asks: {prompt.label}</span><Waited since={since} now={now} agent={false} /></span>
          <span className="text-[12px] leading-snug text-muted-foreground"><span className="text-foreground/80">{name.project(item.projectId)} · {prompt.workspace}</span> · approved script v{prompt.n} is paused until someone gives it {asks} · the answer goes only to the script</span>
        </div>
      </div>
      <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
        <Button variant="ghost" size="compact" onClick={() => onOpen(item.projectId, prompt.workspaceId)}>Open workspace</Button>
        <Button variant="primary" size="compact" onClick={() => window.location.assign(prompt.url)}>Answer</Button>
      </div>
    </Held></ColumnCard>;
  }
  if (item.kind === 'slack-update') {
    const { slackUpdate, since } = item.item;
    return <ColumnCard tone={badgeColors.amber}><Held rowKey={item.key} held={held} now={now}>
      <div className="flex min-w-0 items-start gap-2.5" data-needs-you={item.item.id}>
        <KindMark icon={AlertCircle} tone={badgeColors.amber} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline justify-between gap-2"><span className="truncate text-[13.5px] font-medium text-foreground">Update GitSpace’s Slack app</span><Waited since={since} now={now} agent={false} /></span>
          <span className="text-[12px] leading-snug text-muted-foreground"><span className="text-foreground/80">Team · Slack</span> · open the app’s settings in Slack, paste the new manifest, then reinstall it · its install lacks {slackUpdate.scopes.join(', ')}</span>
        </div>
      </div>
      <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
        <Button variant="primary" size="compact" onClick={() => navigateProductUrl(settingsUrl('team-slack'))}>Open Slack settings</Button>
      </div>
    </Held></ColumnCard>;
  }
  if (item.kind === 'inference') {
    const providers = settingsUrl('inference');
    providers.searchParams.set(SETTINGS_PART_PARAM, 'connections');
    return <ColumnCard tone={badgeColors.amber}><Held rowKey={item.key} held={held} now={now}>
      <div className="flex min-w-0 items-start gap-2.5" data-account-row="inference">
        <KindMark icon={Zap} tone={badgeColors.amber} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-[13.5px] font-medium text-foreground">Connect a model provider</span>
          <span className="text-[12px] leading-snug text-muted-foreground"><span className="text-foreground/80">Team · inference</span> · neither the team’s default profile nor you have a provider connected, so agents on that profile can’t run until one is</span>
        </div>
      </div>
      <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
        <Button variant="ghost" size="compact" onClick={() => navigateProductUrl(settingsUrl('my-inference'))}>Your own accounts</Button>
        <Button variant="primary" size="compact" onClick={() => navigateProductUrl(providers)}>Connect a provider</Button>
      </div>
    </Held></ColumnCard>;
  }
  if (item.kind === 'machine') {
    const first = item.workspaces[0];
    const waiting = item.workspaces.map(workspace => name.workspace(workspace.workspaceId));
    return <ColumnCard tone={badgeColors.red}><Held rowKey={item.key} held={held} now={now}>
      <div className="flex min-w-0 items-start gap-2.5">
        <KindMark icon={Server01} tone={badgeColors.red} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline justify-between gap-2"><span className="truncate text-[13.5px] font-medium text-foreground">Machine {item.label} is {item.state === 'error' ? 'failing' : 'offline'}</span></span>
          <span className="text-[12px] leading-snug text-muted-foreground"><span className="text-foreground/80">Team · machines</span>{item.error ? ` · ${item.error}` : ''}{waiting.length ? ` · ${waiting.join(', ')} ${waiting.length === 1 ? 'runs on it and waits' : 'run on it and wait'}.` : ''}</span>
        </div>
      </div>
      <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
        <Button variant="ghost" size="compact" onClick={() => held.hold(item.key, { label: 'Dismissed · stays in Settings → Machines', about: item.label, run: async () => setMachineDismissed(item.machineId, true) })}>Dismiss</Button>
        {first ? <Button variant="secondary" size="compact" onClick={() => onOpen(first.projectId, first.workspaceId)}>Move workspace</Button> : null}
        <Button variant="primary" size="compact" onClick={() => held.hold(item.key, { label: `Starting ${item.label}`, about: 'Team', run: () => startMachine(item.machineId) })}>Start machine</Button>
      </div>
    </Held></ColumnCard>;
  }
  const { incident, paused, count, workspaceId, projectId } = item;
  // Which workspace or project the object is about; an object of the account itself, or one not found, by its class.
  const label = workspaceId !== null ? name.workspace(workspaceId) : projectId !== null ? name.project(projectId) : incident.className;
  return <ColumnCard tone={badgeColors.red}><Held rowKey={item.key} held={held} now={now}>
    <div className="flex min-w-0 items-start gap-2.5">
      <KindMark icon={PauseCircle} tone={badgeColors.red} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline justify-between gap-2"><span className="truncate text-[13.5px] font-medium text-foreground">{paused ? 'Paused' : 'Storage alert'}: {label}</span><Waited since={incident.at} now={now} agent={false} /></span>
        <span className="text-[12px] leading-snug text-muted-foreground"><span className="text-foreground/80">{projectId !== null ? `${name.project(projectId)} · watchdog` : 'Team · watchdog'}</span>{count > 1 ? ` · ${count} alerts, newest` : ''} · {incident.reason}</span>
        <span className="truncate font-mono text-[11px] text-muted-foreground">{incident.className} · {incident.objectId.slice(0, 12)}…</span>
      </div>
    </div>
    {sources.managesStorage && inspecting ? <StorageInspection objectId={incident.objectId} label={label} /> : null}
    <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
      {workspaceId !== null && projectId !== null ? <Button variant="ghost" size="compact" onClick={() => onOpen(projectId, workspaceId)}>Open</Button> : null}
      {sources.managesStorage ? <>
        <Button variant="ghost" size="compact" aria-expanded={inspecting} onClick={() => setInspecting(open => !open)}>{inspecting ? 'Hide storage' : 'Inspect'}</Button>
        {paused ? null : <>
          <Button variant="ghost" size="compact" onClick={() => held.hold(item.key, { label: 'Dismissed · alerts snoozed 6 h', about: label, run: () => resumeObject(incident.objectId) })}>Dismiss</Button>
          <Button variant="secondary" size="compact" onClick={() => held.hold(item.key, { label: 'Paused', about: label, run: () => pauseObject(incident.objectId, `Paused from the Inbox after an alert: ${incident.reason}`) })}>Pause</Button>
        </>}
        {paused ? <Button variant="primary" size="compact" onClick={() => held.hold(item.key, { label: 'Resumed', about: label, run: () => resumeObject(incident.objectId) })}>Resume</Button> : null}
      </> : null}
    </div>
  </Held></ColumnCard>;
}

/** A bot the viewer sponsors asks to use its own secret once (TEAMS-DESIGN §10): the bot, the secret's name, the
 * workspace and the use. Approve with passkey lets exactly that use have it; Deny fails it with the reason. */
function BotSecretRow({ item, now, onOpen }: { item: Extract<AccountItem, { kind: 'bot-secret' }>; now: number; onOpen: OpenWorkspace }) {
  const sources = useInboxSources();
  const name = names(sources);
  const { botSecret: ask, since } = item.item;
  const [flow, setFlow] = useState<'approved' | 'denied' | null>(null);
  const expires = new Date(ask.expiresAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const workspaceId = ask.workspaceId;
  return <ColumnCard tone={badgeColors.amber}>
    <div className="flex min-w-0 items-start gap-2.5" data-needs-you={item.item.id}>
      <KindMark icon={Key01} tone={badgeColors.amber} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline justify-between gap-2"><span className="truncate text-[13.5px] font-medium text-foreground">{ask.bot.name} asks to use <span className="font-mono">{ask.name}</span></span><Waited since={since} now={now} agent /></span>
        <span className="text-[12px] leading-snug text-muted-foreground"><span className="text-foreground/80">{name.project(item.projectId)} · {ask.workspace}</span> · for {sponsorUseLine(ask.use)} · once, and it waits until you decide · expires {expires}</span>
      </div>
    </div>
    <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
      {workspaceId ? <Button variant="ghost" size="compact" onClick={() => onOpen(item.projectId, workspaceId)}>Open workspace</Button> : null}
      <Button variant="ghost" size="compact" onClick={() => setFlow('denied')}>Deny</Button>
      <Button variant="primary" size="compact" leadingIcon={glyph(Fingerprint01)} onClick={() => setFlow('approved')}>Approve with passkey</Button>
    </div>
    {flow ? <SponsorDecisionFlow ask={ask} decision={flow} onClose={() => setFlow(null)} /> : null}
  </ColumnCard>;
}

type BotSecretAsk = Extract<AccountItem, { kind: 'bot-secret' }>['item']['botSecret'];

/** Approves one use with the sponsor's passkey (`secret.sponsor.approve`, the request id), or denies it with a reason. */
function SponsorDecisionFlow({ ask, decision, onClose }: { ask: BotSecretAsk; decision: 'approved' | 'denied'; onClose(): void }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const approval = { requestId: ask.requestId, decision: 'approved' as const };
  const approve = useConfirmedChange(done || decision !== 'approved' ? null : procedureStepUp('bots.secretRequests.decide', approval)?.action ?? null, async (proof) => {
    const result = await (proof ? stepUpRpcClient(proof) : rpcClient).bots.secretRequests.decide(approval);
    if (result.status === 'error') return refusalOf(result.error, `Approve ${ask.bot.name}’s use of ${ask.name}`);
    setDone(true);
    return null;
  });
  const deny = async (): Promise<void> => {
    const trimmed = reason.trim();
    if (!trimmed) { setError(`Say why, in a line: ${ask.bot.name}’s use fails with it.`); return; }
    if (trimmed.length > SPONSOR_DENY_REASON_MAX) { setError(`At most ${SPONSOR_DENY_REASON_MAX} characters.`); return; }
    setBusy(true);
    const result = await rpcClient.bots.secretRequests.decide({ requestId: ask.requestId, decision: 'denied', reason: trimmed });
    setBusy(false);
    if (result.status === 'error') { setError(refusalOf(result.error, `Deny ${ask.bot.name}’s use of ${ask.name}`)); return; }
    setDone(true);
  };
  const use = sponsorUseLine(ask.use);
  return <FlowDialog id={decision === 'denied' ? 'sponsor-deny' : 'sponsor-approve'} title={decision === 'denied' ? `Deny ${ask.bot.name}’s use of ${ask.name}` : `Approve ${ask.bot.name}’s use of ${ask.name}`} done={done} onClose={onClose}
    description={done ? undefined : decision === 'denied' ? `The ${use} fails with your reason. A later use asks you again.` : `This approves the ${use} in ${ask.workspace} once. A later use asks you again.`}
    footer={done ? <Button variant="primary" onClick={onClose}>Done</Button> : decision === 'denied' ? <>
      <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" loading={busy} disabled={busy} onClick={() => void deny()}>Deny</Button>
    </> : <>
      <Button variant="ghost" disabled={approve.busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={approve.busy} disabled={approve.busy || !approve.ready} onClick={approve.confirm}>Approve with passkey</Button>
    </>}>
    {done ? <FlowSuccess title={decision === 'denied' ? `Denied ${ask.name} for this use` : `${ask.name} approved for this use`}>
      {decision === 'denied' ? `${ask.bot.name}’s next try of this use fails with your reason.` : ask.use.kind === 'script' ? `${ask.bot.name}’s agent runs it again with its runId to start it.` : `The next ${use} in ${ask.workspace} reads it once.`}
    </FlowSuccess> : decision === 'denied' ? <>
      <Field label="Why" value={reason} onChange={(value) => { setReason(value); setError(null); }} placeholder="not for production" />
      {error ? <FlowError>{error}</FlowError> : null}
    </> : <>
      <Summary rows={[['Bot', ask.bot.name], ['Secret', <span key="name" className="font-mono">{ask.name}</span>], ['Workspace', ask.workspace], ['Use', use]]} />
      {approve.prompt}
      {approve.error ? <FlowError>{approve.error}</FlowError> : null}
    </>}
  </FlowDialog>;
}

/** Something done to the viewer's things or asked of them: listed, never counted; Got it clears it here, and the People
 * page keeps it. */
function NoticeRow({ notice, held, now }: { notice: PrincipalNotice; held: HeldActions; now: number }) {
  const key = `notice:${notice.id}`;
  const waited = waitedFor(notice.at, now);
  return <ColumnCard tone={badgeColors.gray}><Held rowKey={key} held={held} now={now}>
    <div className="flex min-w-0 items-start gap-2.5" data-notice-row={notice.id}>
      <KindMark icon={Bell01} tone={badgeColors.gray} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-[13.5px] font-medium text-foreground">{noticeTitle(notice)}</span>
        <span className="text-[12px] leading-snug text-muted-foreground">{waited === null ? '' : `${waited} ago · `}not counted</span>
      </div>
      <Button variant="ghost" size="compact" onClick={() => held.hold(key, { label: 'Cleared', about: `notice from ${notice.actor}`, run: () => clearNotice(notice.id) })}>Got it</Button>
    </div>
  </Held></ColumnCard>;
}

/** Answers every question waiting on these approvals, once each. */
async function answerAll(projectId: string, entries: readonly ApprovalEntry[], answer: 'project' | 'not-now'): Promise<void> {
  const questions = new Map(entries.flatMap(entry => entry.waiting.map((wait): [string, ApprovalEntry['waiting'][number]] => [`${wait.workspaceId}:${wait.questionId}`, wait])));
  for (const wait of questions.values()) await answerLifecycle(projectId, wait.workspaceId, wait.questionId, answer);
}

function EntryRow({ entry, held, now }: { entry: ApprovalEntry; held: HeldActions; now: number }) {
  const sources = useInboxSources();
  const name = names(sources);
  const others = entry.declaredIn.filter(workspaceId => workspaceId !== entry.projectId).map(name.workspace);
  const base = entry.declaredIn.includes(entry.projectId);
  const where = [base ? `On ${name.branch(entry.projectId)}` : null, others.length ? `${base ? 'in' : 'In'} ${others.length} ${others.length === 1 ? 'workspace' : 'workspaces'}: ${others.join(', ')}` : null].filter(Boolean).join(' and ');
  const only = entry.waiting[0];
  const file = entry.fileName ?? entry.label;
  return <div className="flex min-w-0 flex-col gap-1.5 border-t border-border pt-2.5 first:border-t-0 first:pt-0" data-approval={entry.key}><Held rowKey={entry.key} held={held} now={now}>
    <div className="flex min-w-0 items-start gap-2.5">
      <KindMark icon={TerminalSquare} tone={badgeColors.amber} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-[12px] font-medium" style={{ color: `color-mix(in oklab, ${badgeColors.amber} 70%, var(--foreground))` }}>Lifecycle script{entry.phase ? ` · ${entry.phase}` : ''}</span>
        <span className="flex min-w-0 items-baseline gap-1.5"><span className="truncate font-mono text-[12.5px] text-foreground">{file}</span><span className="shrink-0 font-mono text-[10.5px] text-muted-foreground" title="Content hash: one approval covers every place that declares it">#{entry.hash.replace(/^sha256:/u, '').slice(0, 7)}</span></span>
        {entry.fileName ? <span className="text-[12px] text-muted-foreground">{entry.label}</span> : null}
        <span className="inline-flex min-w-0 items-center gap-1 truncate text-[12px] text-muted-foreground" title={where}><GitBranch01 width={11} height={11} strokeWidth={1.75} className="shrink-0" /><span className="truncate">{where}</span></span>
        <span className="inline-flex items-center gap-1 text-[12px] text-muted-foreground"><Clock width={11} height={11} strokeWidth={1.75} className="shrink-0" style={{ color: badgeColors.orange }} />
          {entry.waiting.map(wait => `${name.workspace(wait.workspaceId)}’s agent waiting${waitedFor(wait.since, now) === null ? '' : ` ${waitedFor(wait.since, now)}`}`).join(' · ')}</span>
      </div>
    </div>
    <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
      <Button variant="ghost" size="compact" onClick={() => held.hold(entry.key, { label: 'Not now · asks again on the next run', about: file, run: () => answerAll(entry.projectId, [entry], 'not-now') })}>Not now</Button>
      {only ? <Tooltip content={`Only ${name.workspace(only.workspaceId)}; the other workspaces keep asking`} side="top"><Button variant="secondary" size="compact" onClick={() => held.hold(entry.key, { label: `Approved for ${name.workspace(only.workspaceId)} only`, about: file, run: () => answerLifecycle(entry.projectId, only.workspaceId, only.questionId, 'workspace') })}>Only this workspace</Button></Tooltip> : null}
      <Button variant="primary" size="compact" onClick={() => held.hold(entry.key, { label: `Approved for ${name.project(entry.projectId)}`, about: file, run: () => answerAll(entry.projectId, [entry], 'project') })}>Approve for the project</Button>
    </div>
  </Held></div>;
}

/** One declaration place's approvals, one per content hash, with Approve all declared (after a confirmation) when it
 * holds more than one. */
function ApprovalGroupCard({ group, held, now }: { group: ApprovalGroup; held: HeldActions; now: number }) {
  const sources = useInboxSources();
  const name = names(sources);
  const [confirming, setConfirming] = useState(false);
  const entries = group.entries.filter(entry => held.state(entry.key)?.kind !== 'sent');
  if (!entries.length) return null;
  const pending = entries.filter(entry => !held.cleared(entry.key));
  const place = group.place.kind === 'base' ? `Declared on ${name.branch(group.projectId)}` : `Declared in ${name.workspace(group.place.workspaceId)}`;
  const approveAll = (): void => {
    setConfirming(false);
    // A card waiting on several of these is answered once, with the first of them.
    const answered = new Set<string>();
    for (const entry of pending) {
      const waiting = entry.waiting.filter(wait => !answered.has(`${wait.workspaceId}:${wait.questionId}`));
      for (const wait of waiting) answered.add(`${wait.workspaceId}:${wait.questionId}`);
      held.hold(entry.key, { label: `Approved for ${name.project(group.projectId)}`, about: entry.fileName ?? entry.label, run: () => answerAll(group.projectId, [{ ...entry, waiting }], 'project') });
    }
  };
  return <ColumnCard tone={badgeColors.amber} id={group.key}>
    <div className="flex min-w-0 items-center gap-2">
      <span className="min-w-0 truncate text-[13px] font-medium text-foreground">{name.project(group.projectId)} · {place}</span>
      <span className="shrink-0 text-[12px] text-muted-foreground">· {pending.length} pending</span>
      <span className="h-px min-w-2 flex-1 bg-border" />
      {pending.length > 1 ? <Button variant="secondary" size="compact" className="shrink-0 whitespace-nowrap" onClick={() => setConfirming(true)}>Approve all declared</Button> : null}
    </div>
    {entries.map(entry => <EntryRow key={entry.key} entry={entry} held={held} now={now} />)}
    <Dialog open={confirming} onOpenChange={setConfirming}><DialogContent>
      <DialogHeader><DialogTitle>Approve {pending.length} for {name.project(group.projectId)}?</DialogTitle><DialogDescription>Each runs, or opens, in every {name.project(group.projectId)} workspace that declares it, now and later, until its content changes. Agents waiting on them continue at once.</DialogDescription></DialogHeader>
      <ul className="flex flex-col divide-y divide-border">{pending.map(entry => <li key={entry.key} className="flex min-w-0 flex-col gap-0.5 py-2">
        <span className="flex min-w-0 items-baseline gap-1.5"><span className="truncate text-[13.5px] font-medium text-foreground">{entry.fileName ?? entry.label}</span><span className="shrink-0 font-mono text-[11px] text-muted-foreground">#{entry.hash.replace(/^sha256:/u, '').slice(0, 7)}</span></span>
        <span className="text-[12px] text-muted-foreground">Lifecycle script{entry.phase ? ` · ${entry.phase}` : ''} · {entry.declaredIn.map(name.workspace).join(', ')}</span>
      </li>)}</ul>
      <DialogFooter><Button variant="secondary" onClick={() => setConfirming(false)}>Cancel</Button><Button variant="primary" onClick={approveAll}>Approve {pending.length} for {name.project(group.projectId)}</Button></DialogFooter>
    </DialogContent></Dialog>
  </ColumnCard>;
}

/** An open issue: listed, never counted. The chip names its project, or how many projects have it open; the line says
 * how many posts and repeats, from which workspaces. Open shows it in the workspace that posted last (a project picker
 * first when several projects have it); Resolve… takes the fixing commit (optional); Dismiss closes it, in every
 * project it is listed for. */
function IssueRow({ issue, held, now, onOpen }: { issue: IssueItem; held: HeldActions; now: number; onOpen: OpenWorkspace }) {
  const sources = useInboxSources();
  const name = names(sources);
  const [resolving, setResolving] = useState(false);
  const [picking, setPicking] = useState(false);
  const [commit, setCommit] = useState('');
  const first = issue.places[0];
  const several = issue.places.length > 1;
  const act = (label: string, action: ChatterTopicAction): void => {
    held.hold(issue.key, { label, about: issue.display, run: async () => { for (const place of issue.places) await actOnTopic(place.projectId, issue.topicKey, action); } });
  };
  const resolve = (): void => {
    const fixedIn = commit.trim() || null;
    setResolving(false);
    act(fixedIn ? `Resolved in ${fixedIn}` : 'Resolved', { kind: 'state', state: 'resolved', fixedIn });
  };
  const open = (place: IssueItem['places'][number]): void => onOpen(place.projectId, place.workspaceId ?? place.projectId);
  const from = issue.workspaces.length === 0 ? '' : issue.workspaces.length <= 2 ? ` from ${issue.workspaces.map(name.workspace).join(' and ')}` : ` from ${issue.workspaces.length} workspaces`;
  return <ColumnCard><Held rowKey={issue.key} held={held} now={now}>
    <div className="flex min-w-0 items-start gap-2.5">
      <KindMark icon={Flag01} tone={issue.gitspace ? badgeColors.violet : badgeColors.blue} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5"><span className="truncate text-[13.5px] font-medium text-foreground" title={issue.display}>{issue.display}</span>
          <Badge size="compact" color={issue.gitspace ? 'violet' : 'blue'}>{several ? `${issue.places.length} projects` : name.project(first?.projectId ?? null)}</Badge></span>
        <span className="text-[12px] text-muted-foreground [overflow-wrap:anywhere]">{issue.posts} {issue.posts === 1 ? 'post' : 'posts'}{issue.repeats ? ` · ${issue.repeats} ${issue.repeats === 1 ? 'repeat' : 'repeats'}` : ''}{from}{several ? ` · in ${issue.places.map(place => name.project(place.projectId)).join(', ')}` : ''} · not counted{issue.marked ? ' · marked for filing' : ''}</span>
        <span className="-mx-1 flex min-w-0 items-center justify-end gap-1">
          <Button variant="ghost" size="compact" className="h-6 shrink-0 px-2" onClick={() => act('Dismissed', { kind: 'state', state: 'dismissed', fixedIn: null })}>Dismiss</Button>
          <Button variant="ghost" size="compact" className="h-6 shrink-0 px-2" aria-expanded={resolving} onClick={() => setResolving(value => !value)}>Resolve…</Button>
        </span>
      </div>
      <button type="button" aria-expanded={several ? picking : undefined} onClick={() => { if (several) setPicking(value => !value); else if (first) open(first); }} className="inline-flex h-6 shrink-0 items-center gap-0.5 rounded-lg px-1.5 text-[12px] font-medium text-muted-foreground hover:bg-hover hover:text-foreground">Open<ArrowUpRight width={12} height={12} strokeWidth={2} /></button>
    </div>
    {picking ? <div role="group" aria-label="Open in project" className="flex flex-wrap items-center gap-1.5 pl-8">
      {issue.places.map(place => <Button key={place.projectId} variant="secondary" size="compact" onClick={() => { setPicking(false); open(place); }}>{name.project(place.projectId)} · {place.topic.posts + place.topic.repeats}</Button>)}
    </div> : null}
    {resolving ? <div className="flex items-center gap-2">
      <InputGroup size="compact" className="min-w-0 flex-1"><InputField label="Fixed in" labelHidden index={0} placeholder="Fixed in commit (optional)…" value={commit} onChange={setCommit} onKeyDown={(event) => { if (event.key === 'Enter') resolve(); }} /></InputGroup>
      <Button variant="primary" size="compact" onClick={resolve}>Resolve</Button>
    </div> : null}
  </Held></ColumnCard>;
}

/** The rows heading the Needs you column for the projects in `scope`: the account's, the approvals by declaration, the
 * open issue topics, then the viewer's notices. Nothing when there are none. */
export function AccountRows({ scope, onOpen }: { scope: Scope; onOpen: OpenWorkspace }) {
  const sources = useInboxSources();
  const held = useHeldActions();
  const account = accountItems(sources, scope, Date.now());
  const [olderOpen, setOlderOpen] = useState(false);
  const groups = approvalGroups(sources, scope);
  const issues = issueItems(sources, scope);
  const notices = noticeItems(sources, scope);
  const keys = [...account.map(item => item.key), ...groups.flatMap(group => group.entries.map(entry => entry.key)), ...issues.map(issue => issue.key), ...notices.map(notice => `notice:${notice.id}`)];
  const now = useNow(held, keys);
  if (keys.every(key => held.state(key)?.kind === 'sent')) return null;
  return <div className="flex flex-col gap-2" data-inbox-account="">
    {account.filter(item => !item.stale).map(item => <AccountRow key={item.key} item={item} held={held} now={now} onOpen={onOpen} />)}
    {account.some(item => item.stale) ? <button type="button" aria-expanded={olderOpen} onClick={() => setOlderOpen(open => !open)} data-older-alerts=""
      className="flex min-h-8 items-center gap-2 rounded-xl border border-dashed border-border px-3 text-left text-[12.5px] text-muted-foreground hover:bg-hover hover:text-foreground">
      <Clock width={12} height={12} strokeWidth={1.75} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">Older alerts · {account.filter(item => item.stale).length} · over 2 days, not counted</span>
      <span aria-hidden>{olderOpen ? '−' : '+'}</span>
    </button> : null}
    {olderOpen ? account.filter(item => item.stale).map(item => <AccountRow key={item.key} item={item} held={held} now={now} onOpen={onOpen} />) : null}
    {groups.map(group => ({ group, since: group.entries.map(entrySince).filter(since => since !== null).sort()[0] ?? '' })).sort((left, right) => left.since.localeCompare(right.since))
      .map(({ group }) => <ApprovalGroupCard key={group.key} group={group} held={held} now={now} />)}
    {issues.map(issue => <IssueRow key={issue.key} issue={issue} held={held} now={now} onOpen={onOpen} />)}
    {notices.map(notice => <NoticeRow key={notice.id} notice={notice} held={held} now={now} />)}
  </div>;
}
