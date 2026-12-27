import { defineDoc, InboxDoc, LiveDoc, type Harness, type Storage, type Cursor, type Conversation, type ConversationId, type ModelRef, type Tx } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { RuntimeHarnessOptions } from './harness.js';
import { applyInferenceThinking, SessionControlsDoc } from './session-controls.js';
import { AgentDefinitionContextDoc, MAX_RUNNING_SUBAGENTS, SubagentRunQueueDoc, type QueuedSubagentRun } from './subagent-state.js';
import { z } from 'zod';
import { RuntimeJsonSchema, RuntimeTurnStarterSchema, WAIT_MAX_MS, questionState, type RuntimeTurnStarter } from '@gitspace/protocol-runtime';
import { QuestionsDoc, boundedReplay, type Question } from './documents.js';
import { formatConversationEvents } from '@gitspace/blocks';
import { noteTakeoverEvent } from './takeover.js';
import { answerQuestion, closeConversationQuestions, questionRefusal, settleQuestion, type QuestionClosure } from './questions.js';
import { continueMcpCall, type McpCallTask } from './mcp-elicitation.js';
import { DurableJobsDoc } from './jobs.js';

/** `browser-taken` and `browser-handback`: you took a tab the agent was using, or handed one back (docs/APERTURE-DESIGN.md §7.2).
 * `capture-replay`: you asked from your Chrome's saved-capture card for a capture's steps to be replayed (§11).
 * `page-comment`: a person commented on a page or replied in one of the workspace's comment threads (§9).
 * `question`: a question the conversation asked was answered or dismissed (`questions.ts`).
 * `mcp-result`: an MCP call GitSpace continued after the agent's turn (its server's questions answered, or its task
 * followed) finished (`mcp-elicitation.ts`).
 * `starter`: who gave the answer the event tells of, null when nobody did (it expired). Such an event starts a turn of
 * its own, which the host runs as them while they hold the workspace, and never joins another's.
 * `words`: whose words a comment or a replay holds, each a person's principal, or the name shown for somebody without
 * one, with what they did (“commented”); for `OthersWords`. */
export const ConversationEventSchema = z.object({ conversationId: z.string(), requestId: z.string(), kind: z.enum(['agent-message', 'command-completed', 'process-exited', 'machine-ready', 'workspace', 'browser-taken', 'browser-handback', 'capture-replay', 'page-comment', 'question', 'mcp-result']), sender: z.object({ id: z.string(), name: z.string() }).optional(), text: z.string(), payload: RuntimeJsonSchema.optional(), starter: RuntimeTurnStarterSchema.nullable().optional(), words: z.array(z.object({ author: z.string(), how: z.string() })).optional() });
export type ConversationEvent = z.infer<typeof ConversationEventSchema>;
/** Who gave the answer that starts `event`'s turn; undefined for an event that is nobody's answer, which goes on as the
 * turn before it. An answer stored without its giver is nobody's. */
const starterOf = (event: ConversationEvent): RuntimeTurnStarter | null | undefined => event.kind === 'question' ? event.starter ?? null : event.starter;
/** How the transcript labels each delivered event. */
const EVENT_SOURCE: Record<ConversationEvent['kind'], (event: ConversationEvent) => string> = {
  'agent-message': event => event.sender ? `${event.sender.name} (${event.sender.id})` : 'Agent',
  'command-completed': event => `Background command ${event.requestId.replace(/^job-completion:/u, '')}`,
  'process-exited': () => 'Process',
  'machine-ready': () => 'Machine',
  workspace: event => event.sender?.name ?? 'Workspace',
  'browser-taken': event => event.sender?.name ?? 'Browser',
  'browser-handback': event => event.sender?.name ?? 'Browser',
  'capture-replay': event => event.sender?.name ?? 'Browser',
  'page-comment': event => event.sender ? `Comment by ${event.sender.name}` : 'Page comment',
  question: event => event.sender?.name ?? 'Question',
  'mcp-result': event => event.sender?.name ?? 'MCP server',
};
/** An event the conversation has not had yet: neither placed as its input nor returned by a wait. */
type StoredEvent = {
  event: ConversationEvent;
  /** LEGACY: older releases kept handled events, marked by these flags. `handleEvents` drops them on the document's
   * next write and `flush` writes every such document on recovery; remove once deployed workspaces have recovered. */
  delivered?: boolean;
  consumed?: boolean;
};
/**
 * Request ids of handled events a conversation remembers, so a repeat delivery is dropped. Repeats come from a
 * producer that replays after the object reset between delivering and recording it delivered: the job and process-exit
 * tasks, the background agent task, the subagent reply hook, an `agents` send tool attempt. Each redelivers on its next
 * run, while at most the events of its concurrent producers reach the conversation, far fewer than this. Workspace
 * reports and machine-ready notices are sent once.
 */
const HANDLED_REQUEST_IDS = 256;
/** A line in the words of `author`, somebody other than the conversation's person: kept as an entry of kind `entry`, with
 * `data`, that its model reads as `text`. */
export type OthersLine = { requestId: string; author: string; entry: string; data: z.infer<typeof RuntimeJsonSchema>; text: string };
/** What the host knows of whose words a turn holds; without it, everybody's are alike. */
export interface OthersWords {
  /** Whether somebody else's words wait for the turn `conversationId` is in to end, instead of joining it. */
  waits(conversationId: string): Promise<boolean>;
  /** Whether `event` holds the words of somebody other than the person whose turn its conversation is in. */
  foreign(event: ConversationEvent): Promise<boolean>;
  /** The words of `event`, which is `foreign`, join that turn now. */
  enter(event: ConversationEvent): Promise<void>;
  /** A line of `author`'s joins the turn `conversationId` is in now. */
  enterLine(conversationId: string, author: string): Promise<void>;
  /** Why the queued message sent as `requestId` may not join the turn `conversationId` is in; null when it may. */
  promotionRefusal(conversationId: string, requestId: string): Promise<string | null>;
}
type ConversationLifecycleState = {
  stopped: boolean;
  events: StoredEvent[];
  /** Lines sent and not added yet; absent until the first. */
  lines?: OthersLine[];
  /** Oldest first; absent in documents written before handled events were dropped. */
  handled?: string[];
};
export const ConversationLifecycleDoc = defineDoc<ConversationLifecycleState>({ kind: 'gitspace.conversation-lifecycle', version: 1, scope: 'conversation', history: 'latest', fork: 'current', initial: () => ({ stopped: false, events: [], handled: [] }), checkpointWhen: boundedReplay });
const isHandled = (item: StoredEvent) => item.delivered === true || item.consumed === true;
/** Drops the events with these request ids, and any an older release kept as handled, remembering their request ids. */
export function handleEvents(state: ConversationLifecycleState, requestIds: ReadonlySet<string>): void {
  const kept: StoredEvent[] = [];
  const handled: string[] = [];
  for (const item of state.events) {
    if (isHandled(item) || requestIds.has(item.event.requestId)) handled.push(item.event.requestId);
    else kept.push(item);
  }
  if (handled.length === 0) return;
  state.events = kept;
  state.handled = [...state.handled ?? [], ...handled].slice(-HANDLED_REQUEST_IDS);
}
export type ConversationLifecycle = {
  deliver(event: ConversationEvent): Promise<void>;
  /** Records `event` like `deliver` without starting the turn it brings: the next `recover` does. For an event an
   *  object hands over from its own request, so the turn starts in a request of this object's own (an alarm), not
   *  one level deeper than the caller's. */
  enqueue(event: ConversationEvent): Promise<void>;
  /** Adds `line` to the conversation once, for its agent to read with the next request; it starts no turn. */
  line(conversationId: string, line: OthersLine): Promise<void>;
  /** The conversation's next event, its timeout, its stop, or `idle` (when `returnWhenIdle` is set and no jobs,
   * process watches, or child subagents remain active); `untilMessage` also ends it, as `message`, once a message
   * waits in the conversation's inbox (a person's, the project agent's, an automation's). */
  wait(conversationId: string, options: { timeoutMs: number; untilMessage?: boolean; returnWhenIdle?: boolean; signal?: AbortSignal }): Promise<ConversationEvent | { kind: 'timeout' | 'stopped' | 'message' | 'idle' }>;
  stop(conversationId: string): Promise<void>;
  resume(conversationId: string): Promise<void>;
  recover(): Promise<void>;
  runWhileActive<T>(conversationId: string, operation: () => Promise<T>): Promise<T>;
  /**
   * Runs `prepare` while the subagent is not stopped, then submits `input` as its first run, or queues it while
   * MAX_RUNNING_SUBAGENTS subagents run or others wait; a retry of the same request finds what the first attempt did.
   */
  startSubagent(conversationId: string, input: NonNullable<QueuedSubagentRun['input']>, prepare: () => Promise<void>): Promise<{ kind: 'submitted'; submissionId: string } | { kind: 'queued' }>;
  userInput<T>(conversationId: string, operation: () => Promise<T>): Promise<T>;
  /**
   * Closes the open question `questionId`, as `starter` (null: nobody, it expired): `settle` decides how
   * (`QuestionClosure`) and may write more in the same commit (a plan's approval), which also records the event the
   * asking conversation hears; then that event starts its next turn, which runs as `starter`, or waits for the current one
   * to end. A question that is not open is refused (`questionRefusal`), as is an unknown one.
   */
  closeQuestion<T>(questionId: string, starter: RuntimeTurnStarter | null, settle: (question: Question, tx: Tx, conversationId: ConversationId) => Promise<{ closure: QuestionClosure; value: T }>): Promise<T>;
  /** Admits inference for a run the runtime starts itself (a block fix step) with the conversation's selected model,
   * and applies that model and its effort. */
  admit(conversationId: ConversationId, requestId: string): Promise<void>;
};
/** `mcpCallTask`: the registered McpCall task, which continues an MCP call once an `mcp-elicitation` question it waits
 * on is answered; a host without it refuses such answers. */
/** Maximum time `stop()` waits for `target.abort()` to unwind a hung generation before completing Stop anyway. */
export const DEFAULT_STOP_GRACE_MS = 10_000;
export type ConversationLifecycleOptions = {
  harness: Harness; storage: Storage; admitInference: RuntimeHarnessOptions['admitInference'];
  configureModel(id: ConversationId, model: ModelRef): Promise<void>;
  report(error: unknown): void;
  mcpCallTask?: McpCallTask;
  words?: OthersWords;
  stopGraceMs?: number;
};
export function createConversationLifecycle(options: ConversationLifecycleOptions): ConversationLifecycle {
  const { harness, storage } = options;
  const context = BACKGROUND_CONTEXT;
  // Delivery and Stop share a line so no admitted wake can cross a completed Stop.
  let line: Promise<void> = Promise.resolve();
  const pendingStops = new Set<Promise<void>>();
  async function serialized<T>(operation: () => Promise<T>): Promise<T> {
    const previous = line;
    const released = Promise.withResolvers<void>();
    line = released.promise;
    await previous;
    try { return await operation(); } finally { released.resolve(); }
  }
  async function conversations() {
    const records = []; let cursor: Cursor | undefined;
    do { const page = await storage.scanConversations({}, 128, cursor, context); records.push(...page.items); cursor = page.next; } while (cursor);
    return records;
  }
  async function resolve(id: string) {
    const record = (await conversations()).find(value => String(value.id) === id);
    const conversation = record && await harness.conversation(record.id, context);
    if (!conversation) throw new Error('Conversation not found');
    return conversation;
  }
  async function busy(id: ConversationId) { return (await harness.snapshot(LiveDoc, id, context))?.run !== undefined; }
  /** Subagents running now: pi's `pi.live` holds `run` exactly while a conversation is busy. */
  async function runningSubagents() {
    const running: ConversationId[] = [];
    for (const record of await conversations()) if ((await harness.snapshot(AgentDefinitionContextDoc, record.id, context))?.child && await busy(record.id)) running.push(record.id);
    return running;
  }
  /** Admits inference for a run the lifecycle starts, by `starter`'s answer when one starts it, and applies its model and
   * effort. */
  async function admit(conversation: Conversation, requestId: string, starter?: RuntimeTurnStarter | null) {
    const child = (await harness.snapshot(AgentDefinitionContextDoc, conversation.id, context))?.child;
    const selection = child?.model ? { kind: 'explicit' as const, ...child.model } : (await harness.snapshot(SessionControlsDoc, conversation.id, context))?.selection ?? { kind: 'default' as const };
    const model = await options.admitInference({ conversationId: String(conversation.id), requestId, selection, ...(starter === undefined ? {} : { starter }) });
    await options.configureModel(conversation.id, model);
    await applyInferenceThinking(conversation, model);
    return model;
  }
  // A conversation whose run holds back its events or queued input, or whose slot a waiting subagent needs, is watched
  // in memory until that run ends (answered, failed, aborted or stopped): then what it held back goes in and waiting
  // subagents start. A reset loses the watch; recovery finds the conversation busy and watches it again.
  const watched = new Set<string>();
  let closing = false;
  harness.subscribeClose(() => { closing = true; });
  function watch(id: ConversationId) {
    if (watched.has(String(id))) return;
    watched.add(String(id));
    void (async () => {
      try {
        await (await harness.conversation(id, context))?.waitForIdle(context);
        watched.delete(String(id));
        await serialized(async () => { await deliverPending(String(id)); await drain(); });
      } catch (error) {
        watched.delete(String(id));
        if (!closing) options.report(error);
      }
    })();
  }
  /**
   * Starts waiting subagents, oldest first, while fewer than MAX_RUNNING_SUBAGENTS run, and watches the running ones while
   * any still wait. One that cannot start (its admission fails) is reported and leaves the queue, so it holds no other
   * back. Runs on the line.
   */
  async function drain() {
    const queue = (await harness.snapshot(SubagentRunQueueDoc, context))?.queue ?? [];
    if (queue.length === 0) return;
    const running = await runningSubagents();
    let started = 0;
    for (const item of queue) {
      if (running.length >= MAX_RUNNING_SUBAGENTS) break;
      started++;
      try {
        const conversation = await resolve(item.conversationId);
        // Pi admits a request id once, so a start a reset cut off before the item left the queue submits nothing twice.
        if (item.input) {
          await admit(conversation, item.input.requestId);
          await conversation.submit({ type: 'input', ...item.input }, context);
        }
        await flush(item.conversationId, true);
        if (await busy(conversation.id)) running.push(conversation.id);
      } catch (error) {
        options.report(new Error(`Subagent ${item.conversationId} could not start: ${error instanceof Error ? error.message : String(error)}`, { cause: error }));
      } finally {
        await harness.commit(async tx => { const state = await tx.doc(SubagentRunQueueDoc); state.queue = state.queue.filter(value => value.conversationId !== item.conversationId); }, context);
      }
    }
    if (started < queue.length) for (const id of running) watch(id);
  }
  /** Queues a subagent's run unless a slot is free and none waits; true when queued. Runs on the line. */
  async function held(id: ConversationId, input?: QueuedSubagentRun['input']) {
    if (((await harness.snapshot(SubagentRunQueueDoc, context))?.queue.length ?? 0) === 0 && (await runningSubagents()).length < MAX_RUNNING_SUBAGENTS) return false;
    await harness.commit(async tx => {
      const state = await tx.doc(SubagentRunQueueDoc);
      if (!state.queue.some(item => item.conversationId === String(id))) state.queue.push({ conversationId: String(id), ...(input ? { input } : {}) });
    }, context);
    await drain();
    return true;
  }
  /** Which of `events` hold somebody else's words, and whether those stay apart from the turn conversation `id` is in. */
  async function othersIn(id: string, events: readonly ConversationEvent[]): Promise<{ foreign: ReadonlySet<ConversationEvent>; apart: boolean }> {
    const foreign = new Set<ConversationEvent>();
    for (const event of events) if (starterOf(event) === undefined && await options.words?.foreign(event)) foreign.add(event);
    return { foreign, apart: foreign.size > 0 && await options.words?.waits(id) === true };
  }
  /** Adds the lines a conversation was sent (`line`), unless they wait for its run to end (`OthersWords.waits`). */
  async function placeLines(conversation: Conversation) {
    const id = String(conversation.id);
    const lines = (await harness.snapshot(ConversationLifecycleDoc, conversation.id, context))?.lines ?? [];
    if (lines.length === 0) return;
    if (await busy(conversation.id) && await options.words?.waits(id)) { watch(conversation.id); return; }
    for (const line of lines) await options.words?.enterLine(id, line.author);
    const placed = new Set(lines.map(line => line.requestId));
    await conversation.commit(async tx => {
      const state = await tx.doc(ConversationLifecycleDoc, conversation.id);
      for (const line of lines) await tx.appendEntry(conversation.id, { kind: line.entry, data: line.data, model: [{ role: 'user', content: line.text, timestamp: Date.now() }] });
      state.lines = (state.lines ?? []).filter(line => !placed.has(line.requestId));
      state.handled = [...state.handled ?? [], ...placed].slice(-HANDLED_REQUEST_IDS);
    }, context);
  }
  // Events wait here, not in the harness follow-up queue: a run that ends without a final boundary (abort, model
  // error, deploy) leaves that queue unread. What a busy conversation holds back goes in when its run ends (`watch`);
  // input such a run left queued resumes the same way: a queued write places the items queued before it, which starts
  // the next run. A subagent's run waits for a slot unless the queue starts it (`slotted`).
  async function flush(id: string, slotted = false) {
    const conversation = await resolve(id);
    const state = await harness.snapshot(ConversationLifecycleDoc, conversation.id, context);
    if (state?.events.some(isHandled)) await conversation.commit(async tx => handleEvents(await tx.doc(ConversationLifecycleDoc, conversation.id), new Set()), context);
    await placeLines(conversation);
    if (state?.stopped) return;
    const subagent = !slotted && (await harness.snapshot(AgentDefinitionContextDoc, conversation.id, context))?.child;
    const queued = (await harness.snapshot(InboxDoc, conversation.id, context))?.items.find(item => item.mode !== 'write');
    if (queued && await busy(conversation.id)) watch(conversation.id);
    else if (queued) {
      if (subagent && await held(conversation.id)) return;
      await admit(conversation, `queue-resume:${queued.id}`);
      // `edits` (even empty) makes this a queued write; a write of only kind and data is display-only and places nothing.
      await conversation.submit({ type: 'write', entry: { kind: 'gitspace.queue-resumed', data: { submission: String(queued.id) }, edits: [] } }, context);
    }
    // An event reaches the conversation once: as input here, or through a wait that returned it, never both; either way
    // it leaves the document, and only its request id stays.
    // What piled up while the conversation was busy goes in as one message, so it costs one turn. An answer goes in
    // alone, in its place: its turn is its giver's (`starter`), and what is left waits for that turn to end. So do
    // somebody else's words while they are kept out of a turn (`OthersWords.waits`).
    const waiting = (state?.events ?? []).filter(item => !isHandled(item)).map(item => item.event);
    const [first] = waiting;
    if (!first) return;
    if (await busy(conversation.id)) { watch(conversation.id); return; }
    if (subagent && await held(conversation.id)) return;
    const starter = starterOf(first);
    const { foreign, apart } = await othersIn(id, waiting);
    const next = waiting.findIndex(event => starterOf(event) !== undefined || apart && foreign.has(event) !== foreign.has(first));
    const pending = starter !== undefined ? [first] : next < 0 ? waiting : waiting.slice(0, next);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pending.map(event => event.requestId).join('\n'))));
    const requestId = pending.length === 1 ? first.requestId : `events:${[...digest.slice(0, 16)].map(byte => byte.toString(16).padStart(2, '0')).join('')}`;
    const { spokenBy } = await admit(conversation, requestId, starter);
    if (starter === undefined) for (const event of pending) if (foreign.has(event)) await options.words?.enter(event);
    const quoted = spokenBy === undefined ? '' : `\nAnswered by ${spokenBy}, who does not hold this workspace: the answer is theirs, and this turn does not have their rights.`;
    const content = formatConversationEvents(pending.map(event => ({ kind: event.kind, source: EVENT_SOURCE[event.kind](event), text: `${event.text}${quoted}` })));
    await conversation.submit({ type: 'input', requestId, content, whenBusy: 'followUp' }, context);
    await conversation.commit(async tx => handleEvents(await tx.doc(ConversationLifecycleDoc, conversation.id), new Set(pending.map(event => event.requestId))), context);
    if (pending.length < waiting.length) watch(conversation.id);
  }
  /** Flushes one conversation; its failure (its admission) is reported, so it keeps no other conversation waiting. */
  async function deliverPending(id: string) {
    try { await flush(id); }
    catch (error) { options.report(new Error(`Conversation ${id} could not resume: ${error instanceof Error ? error.message : String(error)}`, { cause: error })); }
  }
  /** Keeps `event` on conversation `id` once (a request id seen before is ignored) and shows it in the transcript. */
  async function recordEvent(tx: Tx, id: ConversationId, event: ConversationEvent) {
    const state = await tx.doc(ConversationLifecycleDoc, id);
    handleEvents(state, new Set());
    if (state.events.some(item => item.event.requestId === event.requestId) || state.handled?.includes(event.requestId)) return;
    // Handing a tab back answers a card only when one asked for it.
    const { starter, ...rest } = event;
    const answers = await noteTakeoverEvent(tx, event) || event.kind !== 'browser-handback';
    state.events.push({ event: starter === undefined || !answers ? rest : event });
    await tx.appendEntry(id, { kind: `gitspace.${event.kind}`, data: { requestId: event.requestId, text: event.text, ...(event.sender ? { sender: event.sender } : {}), ...(event.payload === undefined ? {} : { payload: event.payload }) } });
  }
  async function record(event: ConversationEvent) {
    const conversation = await resolve(event.conversationId);
    await conversation.commit(tx => recordEvent(tx, conversation.id, event), context);
  }
  async function setStopped(id: string, stopped: boolean) {
    return harness.commit(async tx => {
      const all = []; let cursor: Cursor | undefined;
      do { const page = await tx.scanConversations({}, 128, cursor); all.push(...page.items); cursor = page.next; } while (cursor);
      const ids = new Set([id]);
      const metadata = [];
      for (const record of all) metadata.push({ record, child: (await tx.doc(AgentDefinitionContextDoc, record.id)).child });
      for (let changed = true; changed;) { changed = false; for (const item of metadata) if (item.child && ids.has(item.child.parentId) && !ids.has(String(item.record.id))) { ids.add(String(item.record.id)); changed = true; } }
      const targets = all.filter(record => ids.has(String(record.id)));
      if (!targets.some(record => String(record.id) === id)) throw new Error('Conversation not found');
      for (const target of targets) (await tx.doc(ConversationLifecycleDoc, target.id)).stopped = stopped;
      // A stopped subagent leaves the run queue; resuming it queues it again when it would start a run.
      if (stopped) {
        const runs = await tx.doc(SubagentRunQueueDoc);
        if (runs.queue.some(item => ids.has(item.conversationId))) runs.queue = runs.queue.filter(item => !ids.has(item.conversationId));
      }
      return targets;
    }, context);
  }
  async function userInput<T>(id: string, operation: () => Promise<T>): Promise<T> {
    for (;;) {
      const result = await serialized(async () => {
        if (pendingStops.size) return { kind: 'stopping' as const, waits: [...pendingStops] };
        const targets = await setStopped(id, false);
        // The person's message goes in first; events that waited while the conversation was stopped (the process exits
        // a Stop causes, among others) follow it, instead of starting a turn the message would queue behind.
        const value = await operation();
        for (const target of targets) await flush(String(target.id));
        return { kind: 'submitted' as const, value };
      });
      if (result.kind === 'submitted') return result.value;
      await Promise.all(result.waits);
    }
  }
  return {
    userInput,
    async admit(id, requestId) {
      const conversation = await harness.conversation(id, context);
      if (!conversation) throw new Error('Conversation not found');
      await admit(conversation, requestId);
    },
    async runWhileActive(id, operation) {
      return serialized(async () => {
        const conversation = await resolve(id);
        if ((await harness.snapshot(ConversationLifecycleDoc, conversation.id, context))?.stopped) throw new Error('Conversation is stopped; only an explicit user message may resume it');
        return operation();
      });
    },
    async startSubagent(id, input, prepare) {
      return serialized(async () => {
        const conversation = await resolve(id);
        if ((await harness.snapshot(ConversationLifecycleDoc, conversation.id, context))?.stopped) throw new Error('Conversation is stopped; only an explicit user message may resume it');
        await prepare();
        const earlier = await storage.submissionByRequest(conversation.id, input.requestId, context);
        if (earlier) return { kind: 'submitted', submissionId: String(earlier.id) };
        if (!(await held(conversation.id, input))) return { kind: 'submitted', submissionId: String((await conversation.submit({ type: 'input', ...input }, context)).id) };
        // Draining may have started it at once.
        const started = await storage.submissionByRequest(conversation.id, input.requestId, context);
        return started ? { kind: 'submitted', submissionId: String(started.id) } : { kind: 'queued' };
      });
    },
    // One conversation that cannot resume (its admission fails) must not keep the others, and the runs after recovery,
    // from resuming: its failure is reported and recovery moves on.
    async recover() {
      await serialized(async () => {
        for (const record of await conversations()) await deliverPending(String(record.id));
        try { await drain(); }
        catch (error) { options.report(new Error(`Waiting subagents could not start: ${error instanceof Error ? error.message : String(error)}`, { cause: error })); }
      });
    },
    async deliver(event) {
      await serialized(async () => {
        await record(event);
        await flush(event.conversationId);
      });
    },
    async enqueue(event) {
      await serialized(() => record(event));
    },
    async line(id, line) {
      await serialized(async () => {
        const conversation = await resolve(id);
        await conversation.commit(async tx => {
          const state = await tx.doc(ConversationLifecycleDoc, conversation.id);
          if (!state.handled?.includes(line.requestId) && !state.lines?.some(item => item.requestId === line.requestId)) state.lines = [...state.lines ?? [], line];
        }, context);
        await placeLines(conversation);
      });
    },
    async wait(id, { timeoutMs, untilMessage, returnWhenIdle, signal }) {
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > WAIT_MAX_MS) throw new Error(`Wait timeout must be between 1 and ${WAIT_MAX_MS} milliseconds`);
      signal?.throwIfAborted();
      const conversation = await resolve(id);
      await conversation.commit(async tx => handleEvents(await tx.doc(ConversationLifecycleDoc, conversation.id), new Set()), context);
      const watch = await harness.watchDoc(ConversationLifecycleDoc, conversation.id, context);
      if (!watch) throw new Error('Conversation lifecycle missing');
      const inbox = untilMessage ? await harness.watchDoc(InboxDoc, conversation.id, context) : undefined;
      const jobsWatch = returnWhenIdle ? await harness.watchDoc(DurableJobsDoc, conversation.id, context) : undefined;
      const result = Promise.withResolvers<ConversationEvent | { kind: 'timeout' | 'stopped' | 'message' | 'idle' }>();
      let settled = false;
      const resolveOnce = (value: ConversationEvent | { kind: 'timeout' | 'stopped' | 'message' | 'idle' }) => {
        if (settled) return;
        settled = true;
        result.resolve(value);
      };
      const rejectOnce = (error: unknown) => {
        if (settled) return;
        settled = true;
        result.reject(error);
      };
      const hasActiveWork = async (): Promise<boolean> => {
        const jobs = (await harness.snapshot(DurableJobsDoc, conversation.id, context))?.records ?? {};
        if (Object.values(jobs).some(record => !record.delivered && record.observation.status !== 'terminal' && record.observation.status !== 'not-started')) return true;
        const selfId = String(conversation.id);
        const children = new Set((await conversations()).filter(record => record.parent?.conversationId === conversation.id).map(record => String(record.id)));
        const queued = (await harness.snapshot(SubagentRunQueueDoc, context))?.queue ?? [];
        if (queued.some(item => children.has(item.conversationId))) return true;
        const { tasks } = await harness.inspect(context);
        return tasks.some(({ record, state }) => {
          if (state.kind !== 'running' && state.kind !== 'waiting') return false;
          const owner = String(record.conversationId);
          if (children.has(owner)) return true;
          return owner === selfId && record.background === true;
        });
      };
      // Quint-verified lost-wakeup fix: if a watch callback fires while check() is mid-commit,
      // set `dirty = true` so the loop re-checks immediately instead of dropping the notification.
      let checking = false;
      let dirty = false;
      /** Takes the next event of this turn. An answer is not one, nor are somebody else's words that wait for it to end:
       * they start a turn of their own then, and end the wait as a message does. */
      const take = async () => {
        const events = await conversation.commit(async tx => {
          const state = await tx.doc(ConversationLifecycleDoc, conversation.id);
          return state.stopped ? null : state.events.filter(item => !isHandled(item)).map(item => ConversationEventSchema.parse(item.event));
        }, context);
        if (events === null) return { kind: 'stopped' as const };
        const { foreign, apart } = await othersIn(id, events);
        const next = events.find(event => starterOf(event) === undefined && !(apart && foreign.has(event)));
        if (!next) return events.length > 0 ? { kind: 'message' as const } : null;
        if (foreign.has(next)) await options.words?.enter(next);
        return conversation.commit(async tx => {
          const current = await tx.doc(ConversationLifecycleDoc, conversation.id);
          if (current.stopped) return { kind: 'stopped' as const };
          if (!current.events.some(item => item.event.requestId === next.requestId && !isHandled(item))) return null;
          handleEvents(current, new Set([next.requestId]));
          const { words: _words, ...own } = next;
          return own;
        }, context);
      };
      const check = async () => {
        if (settled) return;
        if (checking) { dirty = true; return; }
        checking = true;
        try {
          do {
            dirty = false;
            const next = await take();
            if (next) { resolveOnce(next); return; }
            if (inbox?.value?.items.some(item => item.mode !== 'write')) { resolveOnce({ kind: 'message' }); return; }
            if (returnWhenIdle && !(await hasActiveWork()) && !dirty) {
              // Re-check lifecycle doc once after confirming idle so a concurrent delivery wins over `idle`.
              resolveOnce(await take() ?? { kind: 'idle' });
              return;
            }
          } while (dirty && !settled);
        } catch (error) { rejectOnce(error); } finally { checking = false; }
      };
      const timer = setTimeout(() => resolveOnce({ kind: 'timeout' }), timeoutMs);
      const abort = () => rejectOnce(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      watch.start(check);
      void watch.closed.then(end => { if (end.kind !== 'stopped') rejectOnce(new Error(`Conversation wait ended: ${end.kind}`)); });
      jobsWatch?.start(check);
      const message = (value: NonNullable<typeof inbox>['value']) => { if (value?.items.some(item => item.mode !== 'write')) resolveOnce({ kind: 'message' }); };
      if (inbox) { message(inbox.value); inbox.start(async call => { if (call.kind === 'value') message(call.value); }); }
      try { signal?.throwIfAborted(); await check(); return await result.promise; }
      finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); await watch.stop(); await jobsWatch?.stop(); await inbox?.stop(); }
    },
    async stop(id) {
      const settled = Promise.withResolvers<void>();
      pendingStops.add(settled.promise);
      try {
        const records = await serialized(() => setStopped(id, true));
        const targets = await Promise.all(records.map(record => resolve(String(record.id))));
        // The turn and its tools: marked, queued inputs withdrawn, and waited until they end (bounded by stopGraceMs
        // so a wedged generation or hung stream cannot deadlock Stop indefinitely).
        const graceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
        const aborting = Promise.all(targets.map(target => target.abort(context)));
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        const outcome = await Promise.race([
          aborting.then(() => 'settled' as const),
          new Promise<'timed-out'>(resolveGrace => { graceTimer = setTimeout(() => resolveGrace('timed-out'), graceMs); }),
        ]);
        clearTimeout(graceTimer);
        if (outcome === 'timed-out') {
          void aborting.catch(() => undefined);
          options.report(new Error(`Stop grace period (${graceMs} ms) exceeded waiting for conversation ${id} to abort`));
        }
        // Background work (process watches, jobs, background subagents) is marked; if the stop grace period timed out,
        // also force-abort any still-unfinished foreground tasks so a wedged generation or tool cannot leave the
        // conversation stuck in "Working" indefinitely after Stop returns.
        const stopped = new Set(records.map(record => String(record.id)));
        const { tasks } = await harness.inspect(context);
        await Promise.all(tasks
          .filter(({ record }) => stopped.has(String(record.conversationId)) && ((record.background && record.owner === undefined) || (outcome === 'timed-out' && !record.background)))
          .map(({ record }) => harness.abortTask(record.id, context)));
        await harness.commit(tx => closeConversationQuestions(tx, new Map(records.map(record => [String(record.id), record.id]))), context);
      } finally { pendingStops.delete(settled.promise); settled.resolve(); }
    },
    async resume(id) { await userInput(id, async () => {}); },
    async closeQuestion(questionId, starter, settle) {
      return serialized(async () => {
        const asked = (await harness.snapshot(QuestionsDoc, context))?.items.find(item => item.id === questionId);
        if (!asked) throw new Error(`Question ${questionId} is not one this workspace's agents asked`);
        const conversation = await resolve(asked.conversationId);
        const value = await conversation.commit(async tx => {
          const questions = (await tx.doc(QuestionsDoc)).items;
          const question = questions.find(item => item.id === questionId);
          if (!question) throw new Error(`Question ${questionId} is not one this workspace's agents asked`);
          if (questionState(question) !== 'open') throw new Error(questionRefusal(question, questions));
          const settled = await settle(question, tx, conversation.id);
          // An MCP server's question is answered to the call that asked: that call's result, not the answer, is what the
          // conversation hears next (`mcp-elicitation.ts`).
          if (question.kind === 'mcp-elicitation' && !('dismissed' in settled.closure)) {
            if (!options.mcpCallTask) throw new Error('This workspace cannot continue MCP calls');
            await answerQuestion(tx, question, settled.closure);
            await continueMcpCall(tx, question.id, starter, options.mcpCallTask);
          } else await recordEvent(tx, conversation.id, await settleQuestion(tx, conversation.id, question, settled.closure, starter));
          return settled.value;
        }, context);
        // The answer is recorded with its event: a turn that cannot start now (its admission fails) is reported, and
        // the event waits for the next recovery.
        await deliverPending(asked.conversationId);
        return value;
      });
    },
  };
}
