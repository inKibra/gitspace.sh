import { missingSecret } from '@gitspace/protocol-environment';
import { questionState, type RuntimeAttachment, type RuntimePlanStep, type RuntimeQuestion, type RuntimeSnapshot, type RuntimeTodoItem, type RuntimeWorkspaceStatus } from '@gitspace/protocol-runtime';
import { RUNS_NAME_MAX, WAITING_ITEMS_MAX, WAITING_TITLE_MAX, type WaitingAutomation, type WaitingItem, type WaitingScript, type WorkspacePlanStep, type WorkspaceRuns, type WorkspaceStatusColor, type WorkspaceStatusSummary, type WorkspaceTodo, type WorkspaceWaiting, WORK_WORDS_MAX } from '@gitspace/protocol-workspace';

type Conversation = RuntimeSnapshot['conversations'][number];

/** What one rebuild of the workspace reads live. A conversation flag stored by an earlier rebuild is never an input. */
export interface LiveAgents {
  conversations: ReadonlyArray<Pick<Conversation, 'id' | 'parentId'> & { failure: string | null }>;
  /** Unfinished tasks the scheduler can still run. Background tasks (commands, process watches, background-agent
   * waits) are work an agent left running, not an agent working. */
  tasks: ReadonlyArray<{ conversationId: string; background: boolean }>;
  questions: ReadonlyArray<Pick<RuntimeSnapshot['questions'][number], 'conversationId' | 'kind' | 'answer' | 'closed'>>;
}

export type AgentActivity = 'approval' | 'question' | 'working' | 'failed' | 'idle';

/** Each conversation's activity. An open question outranks a live task; a live task outranks an earlier failure. Only an
 * open question waits on a person: an answered or closed one holds nothing. */
export function agentActivity(live: LiveAgents): Map<string, AgentActivity> {
  const open = live.questions.filter(question => questionState(question) === 'open');
  const approvals = new Set(open.flatMap(question => question.kind === 'approval' || question.kind === 'lifecycle-approval' || question.kind === 'script-approval' ? [question.conversationId] : []));
  const questions = new Set(open.map(question => question.conversationId));
  const working = new Set(live.tasks.flatMap(task => task.background ? [] : [task.conversationId]));
  return new Map(live.conversations.map(conversation => [conversation.id,
    approvals.has(conversation.id) ? 'approval' : questions.has(conversation.id) ? 'question' : working.has(conversation.id) ? 'working' : conversation.failure ? 'failed' : 'idle']));
}

export function conversationStatus(activity: AgentActivity): Conversation['status'] {
  switch (activity) {
    case 'approval': case 'question': return 'waiting';
    case 'working': return 'running';
    case 'failed': return 'failed';
    case 'idle': return 'idle';
  }
}

/** Agent counts by color. A subagent counts only while it works or waits on a person: its result or failure goes to
 * the conversation that started it. */
export function agentCounts(conversations: LiveAgents['conversations'], activity: ReadonlyMap<string, AgentActivity>): WorkspaceStatusSummary['agents'] {
  const agents = { green: 0, blue: 0, orange: 0, red: 0 };
  for (const conversation of conversations) {
    const main = conversation.parentId === null;
    switch (activity.get(conversation.id) ?? 'idle') {
      // Both wait on a person: amber.
      case 'approval': case 'question': agents.orange += 1; break;
      case 'working': agents.green += 1; break;
      case 'failed': if (main) agents.red += 1; break;
      case 'idle': if (main) agents.blue += 1; break;
    }
  }
  return agents;
}

/** What still runs once the main agent's turn is over, and starts its next one: the subagents that work (`agents`, by
 * conversation) and the commands left running (`commands`). It names the oldest. Null when nothing runs, or the main
 * agent works, asks or failed. */
export function workspaceRuns({ rootId, activity, agents, commands }: { rootId: string; activity: ReadonlyMap<string, AgentActivity>; agents: ReadonlyMap<string, { name: string; since: string | null }>; commands: readonly { command: string; since: string }[] }): WorkspaceRuns | null {
  if (activity.get(rootId) !== 'idle') return null;
  const running: Omit<WorkspaceRuns, 'more'>[] = [];
  for (const [id, { name, since }] of agents) if (activity.get(id) === 'working') running.push({ kind: 'agent', name, since });
  for (const { command, since } of commands) running.push({ kind: 'command', name: command.trim().split('\n')[0] ?? '', since });
  const at = ({ since }: { since: string | null }) => since === null ? Infinity : Date.parse(since);
  const oldest = running.reduce<Omit<WorkspaceRuns, 'more'> | null>((first, next) => first !== null && at(first) <= at(next) ? first : next, null);
  if (!oldest) return null;
  const { kind, name, since } = oldest;
  return { kind, name: name.length > RUNS_NAME_MAX ? `${name.slice(0, RUNS_NAME_MAX - 1)}…` : name, since, more: running.length - 1 };
}

/** `runs` makes a workspace green, and is no working agent in `agents`: a command that runs on a machine keeps no
 * heartbeat going here. */
export function workspaceStatusSummary(agents: WorkspaceStatusSummary['agents'], runs: WorkspaceRuns | null, status: Pick<RuntimeWorkspaceStatus, 'cloud' | 'machines'>): WorkspaceStatusSummary {
  const machines = { attached: status.machines.length, online: status.machines.filter(machine => machine.online).length, ready: status.machines.filter(machine => machine.ready).length };
  const sync = { conflicts: status.cloud.conflicts.length, problems: status.machines.filter(machine => machine.sync.problem !== null).length };
  const primaryColor: WorkspaceStatusColor = agents.red ? 'red' : agents.orange || sync.conflicts ? 'orange' : agents.green || runs ? 'green' : agents.blue ? 'blue' : 'dim';
  return { primaryColor, ...(runs && primaryColor === 'green' ? { runs } : {}), agents, machines, sync };
}

/** What conversation `id` is stuck on: its last failure, unless its agent works again. The failed reply stays the newest
 * one until the next is stored, which can take minutes. */
export function standingFailure(id: string, conversations: LiveAgents['conversations'], activity: ReadonlyMap<string, AgentActivity>): string | null {
  return activity.get(id) === 'working' ? null : conversations.find(conversation => conversation.id === id)?.failure ?? null;
}

/** What one rebuild reads to list the workspace's open items. `agents`: subagent names by conversation id;
 * `automationOf`: the automation whose message a request id names, null for any other; `setupApproval`: the scripts a
 * setup step's run waits on, and since when, null when it waits on none; `setupEnded`: when a setup step's run ended.
 * `setUpBefore`: whether that phase of a setup ever succeeded in the workspace, on any machine. `repliedAt`: when the
 * main agent last wrote: a setup that failed before has been dealt with or left, so it waits for nobody, unless it still
 * lacks a secret; nor does one that waited for a script before then, where the workspace was set up already: the agent
 * went on without it, and only that machine's copy lacks it. */
export interface WaitingSources {
  rootId: string;
  agents: ReadonlyMap<string, string>;
  questions: readonly (RuntimeQuestion & { request?: string })[];
  automationOf?(requestId: string): WaitingAutomation | null;
  setupApproval?(runId: string): { since: string; scripts: readonly WaitingScript[] } | null;
  setupEnded?(runId: string): string | null;
  setUpBefore?(phase: string): boolean;
  repliedAt?: string | null;
  /** What the main conversation is stuck on (`standingFailure`). */
  failure: string | null;
  machines: RuntimeWorkspaceStatus['machines'];
  attachments: readonly Pick<RuntimeAttachment, 'attachmentId' | 'updatedAt'>[];
  conflicts: readonly string[];
}

function cut(text: string): { title: string; characters: number } {
  return { title: text.slice(0, WAITING_TITLE_MAX), characters: text.length };
}

function questionItem(question: WaitingSources['questions'][number], { agents, rootId, automationOf }: WaitingSources): WaitingItem {
  const base = { key: question.id, since: question.askedAt ?? null, ...cut(question.prompt), conversation: { id: question.conversationId, agent: question.conversationId === rootId ? null : (agents.get(question.conversationId) ?? 'Subagent').slice(0, 80) } };
  const choices = question.choices.slice(0, 9).map(choice => choice.slice(0, 80));
  switch (question.kind) {
    case 'ask': {
      const automation = question.request === undefined ? null : automationOf?.(question.request);
      return { kind: 'ask', ...base, choices, ...automation ? { automation } : {} };
    }
    // A plan's approval has no tool; a permission prompt names its tool.
    case 'approval': return question.tool ? { kind: 'approval', ...base, choices } : { kind: 'plan', ...base, choices };
    case 'lifecycle-approval': return { kind: 'lifecycle-approval', ...base, phase: question.lifecycle?.phase ?? '', ...scriptsShown(question.lifecycle?.scripts ?? []) };
    // A question posted without its script (none is) still names one, by the question's id.
    case 'script-approval': return { kind: 'script', ...base, scriptId: question.script?.scriptId ?? question.id, n: question.script?.n ?? 1, name: (question.script?.name ?? '').slice(0, 80) };
    case 'takeover': return { kind: 'takeover', ...base };
    case 'secure-input': return { kind: 'secure-input', ...base };
    case 'mcp-elicitation': return { kind: 'mcp-elicitation', ...base };
  }
}

/** At most 4 of the scripts that wait for approval, and how many more. */
function scriptsShown(scripts: readonly WaitingScript[]): { scripts: WaitingScript[]; more: number } {
  return { more: Math.max(0, scripts.length - 4), scripts: scripts.slice(0, 4).map(script => ({ hash: script.hash, label: script.label.slice(0, 80), fileName: script.fileName?.slice(-160) ?? null, phase: script.phase })) };
}

/** Every open item of the workspace, oldest first (items without a time last), at most `WAITING_ITEMS_MAX`: the open
 * questions of every conversation, the main conversation's failure, setup steps that failed or wait for approval,
 * conflicted paths. */
export function workspaceWaiting(sources: WaitingSources): WorkspaceWaiting {
  const items: WaitingItem[] = sources.questions.filter(question => questionState(question) === 'open').map(question => questionItem(question, sources));
  if (sources.failure) items.push({ kind: 'failed', key: `failed:${sources.rootId}`, since: null, ...cut(sources.failure), conversation: { id: sources.rootId, agent: null } });
  for (const machine of sources.machines) {
    const updatedAt = sources.attachments.find(attachment => attachment.attachmentId === machine.attachmentId)?.updatedAt ?? null;
    for (const step of machine.setup) {
      const approval = step.state === 'waiting-for-approval' && step.runId !== null ? sources.setupApproval?.(step.runId) : null;
      const wentOn = approval && sources.repliedAt != null && approval.since < sources.repliedAt && sources.setUpBefore?.(step.phase) === true;
      if (approval?.scripts.length && !wentOn) items.push({
        kind: 'lifecycle-approval', key: `setup:${machine.machineId}:${step.phase}`, since: approval.since, ...cut(`${step.phase} waits for ${approval.scripts.map(script => script.fileName ?? script.label).join(', ')}`),
        conversation: { id: sources.rootId, agent: null }, phase: step.phase, ...scriptsShown(approval.scripts), machineId: machine.machineId,
      });
      if (step.state !== 'failed') continue;
      const error = step.error ?? 'Setup failed';
      const since = (step.runId === null ? null : sources.setupEnded?.(step.runId)) ?? updatedAt;
      if (missingSecret(error) === null && since !== null && sources.repliedAt != null && since < sources.repliedAt) continue;
      const lastLine = error.split('\n').map(line => line.trim()).filter(Boolean).at(-1) ?? error;
      items.push({ kind: 'setup-failed', key: `setup:${machine.machineId}:${step.phase}`, since, ...cut(error), machineId: machine.machineId, phase: step.phase, runId: step.runId, lastLine: lastLine.slice(0, WAITING_TITLE_MAX) });
    }
  }
  if (sources.conflicts.length) items.push({ kind: 'conflict', key: 'conflict', since: null, ...cut(sources.conflicts.join(', ')), paths: sources.conflicts.length });
  // Items without a time sort last.
  items.sort((left, right) => (left.since ?? '9999').localeCompare(right.since ?? '9999'));
  return { items: items.slice(0, WAITING_ITEMS_MAX), more: Math.max(0, items.length - WAITING_ITEMS_MAX) };
}

/** A to-do list as the board's cards show it; null when it holds nothing. */
export function workspaceTodo(items: readonly RuntimeTodoItem[]): WorkspaceTodo | null {
  if (!items.length) return null;
  const words = (text: string | undefined): string | null => text === undefined ? null : text.replace(/\s+/gu, ' ').trim().slice(0, WORK_WORDS_MAX);
  const running = items.filter(item => item.status === 'active');
  return { done: items.filter(item => item.status === 'completed').length, total: items.length, running: words(running[0]?.text), more: Math.max(0, running.length - 1), next: words(items.find(item => item.status === 'pending')?.text) };
}

/** The step being worked on of the plan in effect (an approved plan, or the one approved before a pending proposal):
 * the active step, else the first pending one; null without an approved plan with a step left. */
export function workspacePlanStep(plan: { status: string; steps?: RuntimePlanStep[]; approved?: { steps: RuntimePlanStep[] } | null } | undefined): WorkspacePlanStep | null {
  const steps = plan?.status === 'approved' ? plan.steps ?? [] : plan?.approved?.steps ?? [];
  const index = steps.findIndex(step => step.status === 'active');
  const current = index >= 0 ? index : steps.findIndex(step => step.status === 'pending');
  const step = steps[current];
  return step ? { index: current + 1, count: steps.length, title: step.title.slice(0, 80) } : null;
}
