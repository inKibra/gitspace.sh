import { expect, test, onTestFinished, vi } from 'vitest';
import { Harness, MemoryStorage, createRegistry, defineTask, defineExtension, type ConversationId, type Storage } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { holdPhase } from './task-hold.test-support.js';
import { createModels, createAssistantMessageEventStream, type Models, type Model, type Api, type AssistantMessage } from '@earendil-works/pi-ai';
import { createConversationLifecycle, ConversationLifecycleDoc, type ConversationEvent, type OthersWords } from './conversation-lifecycle.js';
import { DurableJobsDoc } from './jobs.js';
import { AgentDefinitionContextDoc } from './subagent-state.js';
import { SessionControlsDoc } from './session-controls.js';
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { RuntimeTurnStarter } from '@gitspace/protocol-runtime';

/** Polls until `done` holds, failing after a second. */
async function until(done: () => boolean): Promise<void> {
  for (let waited = 0; !done(); waited += 10) {
    if (waited > 1_000) throw new Error('Condition not reached');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const context = BACKGROUND_CONTEXT;
const model: Model<Api> = { id: 'lifecycle-fixture', name: 'Lifecycle fixture', provider: 'test', api: 'test', baseUrl: 'https://invalid.test', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 };
/** `backgroundStopHeld`: the background task's abort waits for it, as a process stop its machine never confirms does.
 * `words`: what the host says of others' words. */
async function fixture(storage: Storage = new MemoryStorage(), blocked = false, failFirst?: Promise<void>, backgroundStopHeld?: Promise<void>, words?: OthersWords) {
  const seen: string[] = [];
  const threeStarted = Promise.withResolvers<void>();
  let aborted = 0;
  let backgroundAborted = 0;
  const background = defineTask<null, { phase: 'wait' }, null>({ name: 'proof.BackgroundCommand', version: 1, initial: () => ({ phase: 'wait' }), phases: { async wait(_task, runtime, ctx) { await holdPhase(runtime, Date.now() + 300000, ctx); await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), ctx); } }, async abort(_task, runtime, ctx) { backgroundAborted++; await backgroundStopHeld; await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx); } });
  const registry = createRegistry(); registry.install(defineExtension({ name: 'proof.background', tasks: [background] }));
  const models: Models = Object.assign(createModels(), { getModel: () => model, streamSimple(_model, input, options) {
    seen.push(JSON.stringify(input.messages));
    if (seen.length === 3) threeStarted.resolve();
    const stream = createAssistantMessageEventStream();
    const reply: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'Complete.' }], api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const finish = () => { aborted++; const error = { ...reply, stopReason: 'aborted' as const }; stream.push({ type: 'error', reason: 'aborted', error }); stream.end(error); };
    if (failFirst && seen.length === 1) void failFirst.then(() => { const error = { ...reply, stopReason: 'error' as const, errorMessage: 'Provider unavailable' }; stream.push({ type: 'error', reason: 'error', error }); stream.end(error); });
    else if (blocked) { if (options?.signal?.aborted) finish(); else options?.signal?.addEventListener('abort', finish, { once: true }); }
    else { stream.push({ type: 'done', reason: 'stop', message: reply }); stream.end(reply); }
    return stream;
  } } satisfies Partial<Models>);
  const harness = await Harness.open(storage, { registry, models, settings: { compaction: { enabled: false } } }, context);
  const root = await harness.root(context, { agent: { model: { provider: 'test', modelId: model.id } } });
  if (blocked) await root.commit(tx => tx.createTask(background, null, { ownership: { kind: 'conversation' }, conversationId: root.id, background: true }), context);
  const reports: unknown[] = [];
  /** The requests the lifecycle started, and as whom. */
  const admitted: { requestId: string; starter?: RuntimeTurnStarter | null }[] = [];
  // Admission fails for a selection the profile does not define, as a role label stored before validation does.
  const admitInference = async (input: { requestId: string; selection?: { kind: string; role?: string }; starter?: RuntimeTurnStarter | null }) => {
    if (input.selection?.kind === 'role' && input.selection.role === 'Deep') throw new Error('Inference role Deep is not defined in this profile');
    admitted.push({ requestId: input.requestId, ...(input.starter === undefined ? {} : { starter: input.starter }) });
    return { provider: 'test', modelId: model.id };
  };
  const lifecycle = createConversationLifecycle({ harness, storage, admitInference, ...(words ? { words } : {}), report: error => { reports.push(error); }, async configureModel(id, selected) { const conversation = await harness.conversation(id, context); if (!conversation) throw new Error('Missing fixture conversation'); await conversation.configure({ model: selected }, context); } });
  return { harness, root, lifecycle, storage, seen, admitted, reports, aborted: () => aborted, backgroundAborted: () => backgroundAborted, threeStarted: threeStarted.promise };
}

test('idle event delivery wakes inference with visible durable sender labels and does not duplicate retries', async () => {
  const f = await fixture();
  try {
    const event: ConversationEvent = { conversationId: String(f.root.id), requestId: 'message-1', kind: 'agent-message', sender: { id: 'child-1', name: 'Reviewer' }, text: 'Boundary checked' };
    await f.lifecycle.deliver(event);
    await f.root.waitForIdle(context);
    await f.lifecycle.deliver(event);
    await f.root.waitForIdle(context);
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toContain('source=\\"Reviewer (child-1)\\"');
    const entries = await f.root.entries({}, 100, undefined, context);
    expect(entries.items.filter(entry => entry.kind === 'gitspace.agent-message').map(entry => entry.data)).toEqual([{ requestId: 'message-1', text: 'Boundary checked', sender: { id: 'child-1', name: 'Reviewer' } }]);
  } finally { await f.harness.close(context); }
});

test('somebody else\'s words that wait for a turn to end are not returned to its wait, and go in apart from the turn\'s own events; otherwise they join and are recorded', async () => {
  const entered: string[] = [];
  let waits = true;
  const f = await fixture(undefined, false, undefined, undefined, {
    waits: async () => waits, foreign: async event => event.kind === 'page-comment', enter: async event => { entered.push(event.requestId); }, enterLine: async (_id, author) => { entered.push(author); }, promotionRefusal: async () => null,
  });
  try {
    const id = String(f.root.id);
    const comment = (requestId: string): ConversationEvent => ({ conversationId: id, requestId, kind: 'page-comment', sender: { id: 'thread', name: 'Sam' }, text: `Comment ${requestId}` });
    const own: ConversationEvent = { conversationId: id, requestId: 'own', kind: 'command-completed', text: 'Tests passed' };
    await f.lifecycle.enqueue(comment('one'));
    await f.lifecycle.enqueue(own);
    expect(await f.lifecycle.wait(id, { timeoutMs: 30_000 })).toEqual(own);
    expect(await f.lifecycle.wait(id, { timeoutMs: 30_000 })).toEqual({ kind: 'message' });
    expect(entered).toEqual([]);
    // The turn ended: each side goes in as a message of its own.
    await f.lifecycle.enqueue({ ...own, requestId: 'own-2' });
    await f.lifecycle.recover();
    await until(() => f.seen.length === 2);
    await f.root.waitForIdle(context);
    expect(f.admitted.map(item => item.requestId)).toEqual(['one', 'own-2']);
    expect(entered).toEqual(['one']);
    // With nothing to keep them from, they join.
    waits = false;
    await f.lifecycle.enqueue(comment('two'));
    expect(await f.lifecycle.wait(id, { timeoutMs: 30_000 })).toEqual(comment('two'));
    await f.lifecycle.line(id, { requestId: 'line', author: 'Menu', entry: 'gitspace.machine-notice', data: { source: 'Menu' }, text: 'Menu finished.' });
    await f.lifecycle.line(id, { requestId: 'line', author: 'Menu', entry: 'gitspace.machine-notice', data: { source: 'Menu' }, text: 'Menu finished.' });
    expect(entered).toEqual(['one', 'two', 'Menu']);
    expect((await f.root.entries({}, 100, undefined, context)).items.filter(entry => entry.kind === 'gitspace.machine-notice')).toHaveLength(1);
  } finally { await f.harness.close(context); }
});

test('you taking a tab the agent used and handing it back reach the agent as events from that browser', async () => {
  const f = await fixture();
  try {
    const payload = { groupId: 'group', targetId: 'tab', source: 'chrome', pairingId: 'pairing', at: '2026-10-25T00:00:00.000Z', by: 'chrome' };
    const sender = { id: 'group', name: 'Chrome "Work"' };
    await f.lifecycle.deliver({ conversationId: String(f.root.id), requestId: 'browser-taken:group:tab:1', kind: 'browser-taken', sender, text: 'The user took over tab tab in Chrome "Work".', payload });
    await f.root.waitForIdle(context);
    await f.lifecycle.deliver({ conversationId: String(f.root.id), requestId: 'browser-handback:group:tab:2', kind: 'browser-handback', sender, text: 'The user handed tab tab in Chrome "Work" back to you.', payload });
    await f.root.waitForIdle(context);
    expect(f.seen).toHaveLength(2);
    expect(f.seen[0]).toContain('kind=\\"browser-taken\\" source=\\"Chrome \'Work\'\\"');
    expect(f.seen[1]).toContain('kind=\\"browser-handback\\" source=\\"Chrome \'Work\'\\"');
    const entries = await f.root.entries({}, 100, undefined, context);
    const browserEntries = entries.items.filter(entry => entry.kind.startsWith('gitspace.browser-')).map(entry => [entry.kind, entry.data]);
    expect(browserEntries).toHaveLength(2);
    expect(browserEntries).toEqual(expect.arrayContaining([
      ['gitspace.browser-taken', { requestId: 'browser-taken:group:tab:1', text: 'The user took over tab tab in Chrome "Work".', sender, payload }],
      ['gitspace.browser-handback', { requestId: 'browser-handback:group:tab:2', text: 'The user handed tab tab in Chrome "Work" back to you.', sender, payload }],
    ]));
  } finally { await f.harness.close(context); }
});

test('handled events leave the lifecycle document bounded while a recent repeat is still dropped', async () => {
  const f = await fixture();
  try {
    const event = (index: number): ConversationEvent => ({ conversationId: String(f.root.id), requestId: `job-${index}`, kind: 'command-completed', text: `job:${index} completed` });
    for (let index = 0; index < 1000; index++) await f.lifecycle.deliver(event(index));
    await f.root.waitForIdle(context);
    // Whatever arrived during the last run went in on no later delivery; the next drive places it.
    await f.lifecycle.recover();
    await f.root.waitForIdle(context);
    const state = await f.harness.snapshot(ConversationLifecycleDoc, f.root.id, context);
    expect(state?.events).toEqual([]);
    expect(state?.handled).toHaveLength(256);
    const runs = f.seen.length;
    await f.lifecycle.deliver(event(999));
    await f.root.waitForIdle(context);
    expect(f.seen).toHaveLength(runs);
    // Every delivery's entry and each run's input and answer: one page holds them all.
    const entries = await f.root.entries({}, 4000, undefined, context);
    expect(entries.items.filter(entry => entry.kind === 'gitspace.command-completed')).toHaveLength(1000);
  } finally { await f.harness.close(context); }
}, 20000);

test('events consumed by waits leave the lifecycle document empty', async () => {
  const f = await fixture();
  try {
    for (const requestId of ['first', 'second']) {
      const waiting = f.lifecycle.wait(String(f.root.id), { timeoutMs: 1000 });
      await f.lifecycle.deliver({ conversationId: String(f.root.id), requestId, kind: 'agent-message', text: requestId });
      expect(await waiting).toMatchObject({ requestId });
    }
    expect(await f.harness.snapshot(ConversationLifecycleDoc, f.root.id, context)).toMatchObject({ events: [], handled: ['first', 'second'] });
  } finally { await f.harness.close(context); }
});

test('recovery drops the handled events an older release kept, remembering the most recent of them', async () => {
  const f = await fixture();
  try {
    const event = (requestId: string): ConversationEvent => ({ conversationId: String(f.root.id), requestId, kind: 'agent-message', text: requestId });
    await f.root.commit(async tx => {
      const state = await tx.doc(ConversationLifecycleDoc, f.root.id);
      delete state.handled;
      for (let index = 0; index < 1000; index++) state.events.push({ event: event(`old-${index}`), delivered: index % 2 === 0, consumed: index % 2 === 1 });
    }, context);
    await f.lifecycle.recover();
    const state = await f.harness.snapshot(ConversationLifecycleDoc, f.root.id, context);
    expect(state?.events).toEqual([]);
    expect(state?.handled).toEqual(Array.from({ length: 256 }, (_, index) => `old-${744 + index}`));
    expect(f.seen).toEqual([]);
    await f.lifecycle.deliver(event('old-999'));
    await f.root.waitForIdle(context);
    expect(f.seen).toEqual([]);
  } finally { await f.harness.close(context); }
});

test('events delivered during a run that ends without an answer reach the agent on the next drive', async () => {
  const f = await fixture(new MemoryStorage(), true);
  try {
    const first: ConversationEvent = { conversationId: String(f.root.id), requestId: 'job-1', kind: 'command-completed', text: 'Background command job:1 completed:\nfirst' };
    await f.lifecycle.deliver(first);
    await f.lifecycle.deliver({ ...first, requestId: 'job-2', text: 'Background command job:2 completed:\nsecond' });
    await until(() => f.seen.length === 1);
    await f.root.abort(context);
    await f.root.waitForIdle(context);
    await f.lifecycle.recover();
    await until(() => f.seen.length === 2);
    expect(f.seen[1]).toContain('Background command job:2 completed');
    await f.root.abort(context);
  } finally { await f.harness.close(context); }
}, 5000);

test('a conversation whose admission fails does not keep recovery from delivering to the others', async () => {
  const f = await fixture();
  try {
    const broken = await f.harness.createConversation({ ownership: { kind: 'ownerless' }, agent: { model: { provider: 'test', modelId: model.id } } }, context);
    // As a spawn stored it before roles were validated: the label in both the child record and its session controls.
    await broken.commit(async tx => {
      (await tx.doc(AgentDefinitionContextDoc, broken.id)).child = { parentId: String(f.root.id), name: 'Broken', attemptId: 'broken', definition: null, selection: { kind: 'role', role: 'Deep' }, role: 'Deep', thinking: null, tools: [], model: null };
      const controls = await tx.doc(SessionControlsDoc, broken.id);
      controls.selection = { kind: 'role', role: 'Deep' };
      controls.role = 'Deep';
    }, context);
    await expect(f.lifecycle.deliver({ conversationId: String(broken.id), requestId: 'to-broken', kind: 'agent-message', text: 'Unadmittable' })).rejects.toThrow('role Deep');
    // Pending for the root since before a reset: only recovery delivers it.
    const pending: ConversationEvent = { conversationId: String(f.root.id), requestId: 'to-root', kind: 'command-completed', text: 'Background command job:9 completed' };
    await f.root.commit(async tx => { (await tx.doc(ConversationLifecycleDoc, f.root.id)).events.push({ event: pending }); }, context);
    await f.lifecycle.recover();
    await f.root.waitForIdle(context);
    expect(f.seen.some(messages => messages.includes('Background command job:9 completed'))).toBe(true);
    expect(f.reports.map(String)).toEqual([`Error: Conversation ${String(broken.id)} could not resume: Inference role Deep is not defined in this profile`]);
  } finally { await f.harness.close(context); }
}, 5000);

test('events that pile up while the agent is busy reach it together as one message', async () => {
  const f = await fixture(new MemoryStorage(), true);
  try {
    const first: ConversationEvent = { conversationId: String(f.root.id), requestId: 'job-1', kind: 'command-completed', text: 'job:1 completed' };
    await f.lifecycle.deliver(first);
    await until(() => f.seen.length === 1);
    await f.lifecycle.deliver({ ...first, requestId: 'job-2', text: 'job:2 completed' });
    await f.lifecycle.deliver({ conversationId: String(f.root.id), requestId: 'reply-1', kind: 'agent-message', sender: { id: 'child-1', name: 'Reviewer' }, text: 'No findings' });
    await f.root.abort(context);
    await f.root.waitForIdle(context);
    await f.lifecycle.recover();
    await until(() => f.seen.length === 2);
    expect(f.seen[1]).toContain('job:2 completed');
    expect(f.seen[1]).toContain('source=\\"Reviewer (child-1)\\"');
    await f.root.abort(context);
    await f.root.waitForIdle(context);
    await f.lifecycle.recover();
    expect(f.seen).toHaveLength(2);
  } finally { await f.harness.close(context); }
}, 5000);

test('answers that pile up while the agent is busy each get a turn of their own, in order, as whoever gave them; events between them stay nobody\'s', async () => {
  const hold = Promise.withResolvers<void>();
  const f = await fixture(new MemoryStorage(), false, hold.promise);
  try {
    const at = { conversationId: String(f.root.id) }, maya = { principalId: 'maya', via: null, deviceId: null }, theo = { principalId: 'theo', via: 'Codex', deviceId: 'd' };
    await f.lifecycle.deliver({ ...at, requestId: 'job-1', kind: 'command-completed', text: 'job:1 completed' });
    await until(() => f.seen.length === 1);
    await f.lifecycle.deliver({ ...at, requestId: 'job-2', kind: 'command-completed', text: 'job:2 completed' });
    await f.lifecycle.deliver({ ...at, requestId: 'answer-1', kind: 'question', text: 'Maya says yes', starter: maya });
    await f.lifecycle.deliver({ ...at, requestId: 'answer-2', kind: 'mcp-result', text: 'Theo says no', starter: theo });
    await f.lifecycle.deliver({ ...at, requestId: 'job-3', kind: 'command-completed', text: 'job:3 completed' });
    // One stored before answers kept their giver runs as nobody.
    await f.lifecycle.deliver({ ...at, requestId: 'answer-3', kind: 'question', text: 'Somebody said maybe' });
    hold.resolve();
    await until(() => f.seen.length === 6);
    await f.root.waitForIdle(context);
    expect(f.admitted).toEqual([{ requestId: 'job-1' }, { requestId: 'job-2' }, { requestId: 'answer-1', starter: maya }, { requestId: 'answer-2', starter: theo }, { requestId: 'job-3' }, { requestId: 'answer-3', starter: null }]);
  } finally { await f.harness.close(context); }
}, 10_000);

test('input queued behind a run that fails without an answer starts on the next drive', async () => {
  const fail = Promise.withResolvers<void>();
  const f = await fixture(new MemoryStorage(), false, fail.promise);
  try {
    await f.root.submit({ type: 'input', requestId: 'first', content: 'First request' }, context);
    await until(() => f.seen.length === 1);
    await f.root.submit({ type: 'input', requestId: 'second', content: 'Queued request', whenBusy: 'followUp' }, context);
    fail.resolve();
    await f.root.waitForIdle(context);
    expect(f.seen).toHaveLength(1);
    await f.lifecycle.recover();
    await f.root.waitForIdle(context);
    expect(f.seen).toHaveLength(2);
    expect(f.seen[1]).toContain('Queued request');
  } finally { await f.harness.close(context); }
}, 5000);

test('Stop aborts three actual running child conversations and persists the latch across restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gitspace-agent-lifecycle-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const f = await fixture(await openNodeJsonlStorage(directory, context), true);
  const children: ConversationId[] = [];
  try {
    for (const name of ['One', 'Two', 'Three']) {
      const child = await f.harness.createConversation({ ownership: { kind: 'ownerless' }, agent: { model: { provider: 'test', modelId: model.id } } }, context);
      children.push(child.id);
      await child.commit(async tx => { (await tx.doc(AgentDefinitionContextDoc, child.id)).child = { parentId: String(f.root.id), name, attemptId: name, definition: null, selection: { kind: 'role', role: 'review' }, role: 'review', thinking: null, tools: [], model: { provider: 'test', modelId: model.id } }; }, context);
      await child.submit({ type: 'input', requestId: name, content: 'Remain running' }, context);
    }
    await f.threeStarted;
    await f.lifecycle.stop(String(f.root.id));
    expect(f.aborted()).toBe(3);
    await until(() => f.backgroundAborted() === 1);
    for (const id of children) expect((await f.harness.snapshot(ConversationLifecycleDoc, id, context))?.stopped).toBe(true);
    await f.lifecycle.deliver({ conversationId: String(f.root.id), requestId: 'late-completion', kind: 'command-completed', text: 'Background command finished after Stop' });
    expect(f.seen).toHaveLength(3);
  } finally { await f.harness.close(context); }
  const reopened = await fixture(await openNodeJsonlStorage(directory, context));
  try {
    await reopened.lifecycle.deliver({ conversationId: String(reopened.root.id), requestId: 'late-message', kind: 'agent-message', sender: { id: String(children[0]), name: 'One' }, text: 'Durable followup' });
    await reopened.lifecycle.deliver({ conversationId: String(children[0]), requestId: 'late-child-message', kind: 'agent-message', sender: { id: String(reopened.root.id), name: 'parent' }, text: 'Queued child followup' });
    await reopened.lifecycle.recover();
    expect(reopened.seen).toEqual([]);
    expect(await reopened.lifecycle.wait(String(reopened.root.id), { timeoutMs: 100 })).toEqual({ kind: 'stopped' });
    await reopened.lifecycle.resume(String(reopened.root.id));
    await reopened.harness.waitForIdle(context);
    await reopened.lifecycle.recover();
    await reopened.harness.waitForIdle(context);
    expect(reopened.seen.join('\n')).toContain('Background command finished after Stop');
    expect(reopened.seen.join('\n')).toContain('source=\\"One');
    expect(reopened.seen.join('\n')).toContain('Queued child followup');
    for (const id of children) expect((await reopened.harness.snapshot(ConversationLifecycleDoc, id, context))?.stopped).toBe(false);
  } finally { await reopened.harness.close(context); }
}, 5000);

test('a Stop whose background work never finishes stopping lets the next message through', async () => {
  const held = Promise.withResolvers<void>();
  const f = await fixture(new MemoryStorage(), true, undefined, held.promise);
  try {
    await f.root.submit({ type: 'input', requestId: 'first', content: 'Remain running' }, context);
    await until(() => f.seen.length === 1);
    void f.lifecycle.stop(String(f.root.id));
    await until(() => f.backgroundAborted() === 1);
    let accepted = false;
    void f.lifecycle.userInput(String(f.root.id), () => f.root.submit({ type: 'input', requestId: 'second', content: 'After Stop', whenBusy: 'followUp' }, context)).then(() => { accepted = true; });
    await until(() => accepted);
    await until(() => f.seen.length === 2);
    expect(f.aborted()).toBe(1);
    expect(f.seen[1]).toContain('After Stop');
  } finally { held.resolve(); await f.harness.close(context); }
}, 5000);

test('a message sent after Stop goes ahead of the events that arrived while stopped', async () => {
  const f = await fixture();
  try {
    await f.lifecycle.stop(String(f.root.id));
    await f.lifecycle.deliver({ conversationId: String(f.root.id), requestId: 'exit-1', kind: 'process-exited', text: 'Process exited: bench' });
    await f.lifecycle.userInput(String(f.root.id), () => f.root.submit({ type: 'input', requestId: 'after-stop', content: 'After Stop', whenBusy: 'followUp' }, context));
    await until(() => f.seen.length === 2);
    expect(f.seen[0]).toContain('After Stop');
    expect(f.seen[0]).not.toContain('Process exited: bench');
    expect(f.seen[1]).toContain('Process exited: bench');
  } finally { await f.harness.close(context); }
});

test('wait returns first durable event of every kind, then times out, and supports cancellation', async () => {
  const f = await fixture();
  try {
    const kinds = ['agent-message', 'command-completed', 'process-exited'] as const;
    for (const kind of kinds) {
      const waiting = f.lifecycle.wait(String(f.root.id), { timeoutMs: 1000 });
      const event: ConversationEvent = { conversationId: String(f.root.id), requestId: kind, kind, text: kind };
      await f.lifecycle.deliver(event);
      expect(await waiting).toEqual(event);
    }
    expect(await f.lifecycle.wait(String(f.root.id), { timeoutMs: 1 })).toEqual({ kind: 'timeout' });
    const controller = new AbortController();
    const waiting = f.lifecycle.wait(String(f.root.id), { timeoutMs: 300000, signal: controller.signal });
    controller.abort(new Error('cancel wait'));
    await expect(waiting).rejects.toThrow('cancel wait');
    await f.root.waitForIdle(context);
  } finally { await f.harness.close(context); }
});

test('a wait for messages ends once a message waits for the busy conversation, and a plain wait does not', async () => {
  const f = await fixture(new MemoryStorage(), true);
  try {
    await f.root.submit({ type: 'input', content: 'Start.' }, context);
    await until(() => f.seen.length === 1);
    const plain = f.lifecycle.wait(String(f.root.id), { timeoutMs: 300 });
    const forMessage = f.lifecycle.wait(String(f.root.id), { timeoutMs: 300000, untilMessage: true });
    await f.root.submit({ type: 'input', content: 'Look at this instead.', whenBusy: 'followUp' }, context);
    expect(await forMessage).toEqual({ kind: 'message' });
    expect(await plain).toEqual({ kind: 'timeout' });
  } finally { await f.harness.close(context); }
});

test('a wait hands no answer to the turn that waits: it ends as a message\'s does, and the answer starts a turn of its own as whoever gave it', async () => {
  const f = await fixture();
  try {
    const theo = { principalId: 'theo', via: null, deviceId: null };
    const waiting = f.lifecycle.wait(String(f.root.id), { timeoutMs: 300000 });
    await f.lifecycle.deliver({ conversationId: String(f.root.id), requestId: 'answer', kind: 'question', text: 'Yes', starter: theo });
    expect(await waiting).toEqual({ kind: 'message' });
    await until(() => f.seen.length === 1);
    expect(f.admitted).toEqual([{ requestId: 'answer', starter: theo }]);
  } finally { await f.harness.close(context); }
});

test('Stop resolves after stopGraceMs instead of deadlocking when target.abort never settles', async () => {
  const f = await fixture();
  try {
    const reported: unknown[] = [];
    const hungAbort = vi.spyOn(f.root, 'abort').mockImplementation(() => new Promise<void>(() => {}));
    const origConv = f.harness.conversation.bind(f.harness);
    vi.spyOn(f.harness, 'conversation').mockImplementation(async (id, ctx) => String(id) === String(f.root.id) ? f.root : origConv(id, ctx));
    const lifecycle = createConversationLifecycle({
      harness: f.harness,
      storage: f.storage,
      admitInference: async () => ({ provider: 'test', modelId: model.id }),
      configureModel: async () => {},
      report: error => { reported.push(error); },
      stopGraceMs: 40,
    });
    const started = Date.now();
    await lifecycle.stop(String(f.root.id));
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(hungAbort).toHaveBeenCalledTimes(1);
    expect((await f.harness.snapshot(ConversationLifecycleDoc, f.root.id, context))?.stopped).toBe(true);
    expect(reported.map(String).join('\n')).toContain('Stop grace period (40 ms) exceeded');
  } finally { await f.harness.close(context); }
}, 5000);

test('Stop force-aborts unfinished foreground tasks when stopGraceMs is exceeded so status never sticks Working', async () => {
  const f = await fixture();
  try {
    const reported: unknown[] = [];
    vi.spyOn(f.root, 'abort').mockImplementation(() => new Promise<void>(() => {}));
    const origConv = f.harness.conversation.bind(f.harness);
    vi.spyOn(f.harness, 'conversation').mockImplementation(async (id, ctx) => String(id) === String(f.root.id) ? f.root : origConv(id, ctx));
    const fakeFgId = 99999 as unknown as Awaited<ReturnType<typeof f.harness.inspect>>['tasks'][number]['record']['id'];
    vi.spyOn(f.harness, 'inspect').mockResolvedValue({
      tasks: [{ record: { id: fakeFgId, conversationId: f.root.id, background: false, owner: undefined }, state: { kind: 'running' } }],
    } as unknown as Awaited<ReturnType<typeof f.harness.inspect>>);
    const abortTask = vi.spyOn(f.harness, 'abortTask').mockResolvedValue(undefined as never);
    const lifecycle = createConversationLifecycle({
      harness: f.harness,
      storage: f.storage,
      admitInference: async () => ({ provider: 'test', modelId: model.id }),
      configureModel: async () => {},
      report: error => { reported.push(error); },
      stopGraceMs: 25,
    });
    await lifecycle.stop(String(f.root.id));
    expect(abortTask).toHaveBeenCalledWith(fakeFgId, context);
    expect(reported.map(String).join('\n')).toContain('Stop grace period (25 ms) exceeded');
  } finally { await f.harness.close(context); }
}, 5000);

test('wait does not drop an event whose watch notification arrives while check() is mid-commit (Quint BuggyWait race)', async () => {
  const f = await fixture();
  try {
    // Hold the initial check()'s commit open while a watch callback fires concurrently, reproducing the
    // 4-step BuggyWait counterexample where `if (checking) return;` silently lost the wakeup until timeoutMs.
    const origWatchDoc = f.harness.watchDoc.bind(f.harness);
    let notifyWatch: (() => void) | undefined;
    vi.spyOn(f.harness, 'watchDoc').mockImplementation(async (doc, ...rest) => {
      const w = await (origWatchDoc as (...args: unknown[]) => Promise<unknown>)(doc, ...rest) as { start(cb: () => unknown): void };
      if ((doc as unknown) === ConversationLifecycleDoc && w) {
        const origStart = w.start.bind(w);
        w.start = cb => { notifyWatch = () => { void cb(); }; origStart(cb); };
      }
      return w as never;
    });
    const origCommit = f.root.commit.bind(f.root);
    const enteredCheck = Promise.withResolvers<void>();
    const releaseCheck = Promise.withResolvers<void>();
    let commitCount = 0;
    vi.spyOn(f.root, 'commit').mockImplementation(async (fn, ctx) => {
      commitCount++;
      // Commit #1 is wait()'s initial handleEvents cleanup; commit #2 is the first check() read.
      if (commitCount === 2) {
        const res = await origCommit(fn, ctx);
        enteredCheck.resolve();
        await releaseCheck.promise;
        return res;
      }
      return origCommit(fn, ctx);
    });
    const origConv = f.harness.conversation.bind(f.harness);
    vi.spyOn(f.harness, 'conversation').mockImplementation(async (id, ctx) => String(id) === String(f.root.id) ? f.root : origConv(id, ctx));

    const event: ConversationEvent = { conversationId: String(f.root.id), requestId: 'race-evt', kind: 'command-completed', text: 'Job done' };
    const waiting = f.lifecycle.wait(String(f.root.id), { timeoutMs: 30_000 });
    await enteredCheck.promise;
    // Write event directly while check() is still inside checking=true and fire watch callback mid-commit.
    await origCommit(async tx => { (await tx.doc(ConversationLifecycleDoc, f.root.id)).events.push({ event }); }, context);
    notifyWatch?.();
    releaseCheck.resolve();
    expect(await waiting).toEqual(event);
  } finally { await f.harness.close(context); }
}, 5000);

test('wait with returnWhenIdle returns idle immediately when no background jobs or subagents are active', async () => {
  const f = await fixture();
  try {
    const started = Date.now();
    expect(await f.lifecycle.wait(String(f.root.id), { timeoutMs: 300_000, untilMessage: true, returnWhenIdle: true })).toEqual({ kind: 'idle' });
    expect(Date.now() - started).toBeLessThan(1_000);
  } finally { await f.harness.close(context); }
}, 5000);

test('wait with returnWhenIdle wakes as idle when the last DurableJobsDoc job ends without a lifecycle event', async () => {
  const f = await fixture();
  try {
    const job = {
      jobId: 'job-1' as never,
      requestId: 'req-1' as never,
      taskId: '99' as never,
      conversationId: String(f.root.id) as never,
      projectId: 'proj' as never,
      workspaceId: 'ws' as never,
      machineId: 'm1' as never,
      attachmentId: 'a1' as never,
      generation: 1,
    };
    const nowIso = new Date().toISOString();
    await f.root.commit(async tx => {
      const doc = await tx.doc(DurableJobsDoc, f.root.id);
      doc.records['job-1'] = {
        acceptance: { status: 'accepted', job, acceptedAt: nowIso },
        observation: { status: 'accepted', job, acceptedAt: nowIso },
        args: { command: 'echo hi' },
        fingerprint: 'fp',
        spawningTask: 1 as never,
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        attemptId: 'att-1',
        cancelRequested: false,
        delivered: false,
      };
    }, context);

    const waiting = f.lifecycle.wait(String(f.root.id), { timeoutMs: 300_000, untilMessage: true, returnWhenIdle: true });
    // Give initial check() time to observe the active job and remain waiting.
    await new Promise(resolve => setTimeout(resolve, 40));
    // Mark the job terminal/delivered without delivering a lifecycle event (Quint jobEndsWithoutEvent).
    await f.root.commit(async tx => {
      const doc = await tx.doc(DurableJobsDoc, f.root.id);
      doc.records['job-1'].delivered = true;
      doc.records['job-1'].observation = { status: 'not-started', job, reason: 'cancelled', completedAt: new Date().toISOString() };
    }, context);
    expect(await waiting).toEqual({ kind: 'idle' });
  } finally { await f.harness.close(context); }
}, 5000);
