import { DurableObject } from 'cloudflare:workers';
import { createModels, createAssistantMessageEventStream, type Model, type StreamFunction, type AssistantMessage, type ToolCall } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createOperationalTasks, type OperationalServices } from '../../runtime-core/src/tasks.js';
import { RuntimeAnswerInputSchema, RuntimeIdentitySchema, RuntimeSessionInputSchema, RuntimeSnapshotSchema, type RuntimeSecureInputQuestion } from '@gitspace/protocol-runtime';
import { WorkspaceDraftSaveSchema } from '@gitspace/protocol-runtime/draft';
import { workspaceTurnReportSchema } from '@gitspace/blocks';
import { createWorkspaceRuntime, type WorkspaceRuntimeOptions } from '../src/runtime.js';
import { createRunningMarks } from '../src/running-marks.js';
import { createReplicaStore } from '../src/replica-store.js';
import { BlockAsksDoc, CommentLookupDoc, QuestionsDoc } from '../../runtime-core/src/documents.js';
import { AgentDefinitionContextDoc } from '../../runtime-core/src/subagent-state.js';
import { BackgroundAgentsDoc, createBackgroundAgentTask } from '../../runtime-core/src/background-agents.js';
import { z } from 'zod';

const identity = RuntimeIdentitySchema.parse({ projectId: 'smoke-project', workspaceId: 'smoke-workspace' });
const modelRef = { provider: 'fixture', modelId: 'fixture' };
const cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
/** A window as large as a real model's: a request compacts first only once its context passes the window less pi's
 * reserve, as after the seeded history, and not because of the tool catalog's size. */
const model: Model<'fixture'> = { id: 'fixture', name: 'Local deterministic provider', provider: 'fixture', api: 'fixture', baseUrl: 'https://fixture.invalid', input: ['text'], cost, reasoning: false, contextWindow: 200_000, maxTokens: 1024 };
const unsupported = async (): Promise<never> => { throw new Error('Smoke unexpectedly invoked an external service'); };
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
const receiptText = 'full durable receipt '.repeat(1000);
const repositoryDefinition = '---\nname: Repository Scout\nmodel: pi/scout\ntools: read, grep\n---\nInspect the committed workspace source.';
const definitionCheckpoint = { checkpointRef: 'refs/gitspace/spaces/smoke/checkpoints', branch: 'main', headCommit: '1'.repeat(40), indexCommit: '2'.repeat(40), trackedWorktreeCommit: '3'.repeat(40), worktreeCommit: '4'.repeat(40), indexTree: '5'.repeat(40), worktreeTree: '6'.repeat(40) };
const entry = (name: string, hash: string, type: ArtifactsTreeEntry['type']): ArtifactsTreeEntry => ({ name, hash, mode: type === 'tree' ? '40000' : '100644', type });
const definitionTrees = new Map<string, ArtifactsTreeEntry[]>([
  [definitionCheckpoint.worktreeTree, [entry('.agents', 'a'.repeat(40), 'tree'), entry('README.md', 'd'.repeat(40), 'blob')]],
  ['a'.repeat(40), [entry('agents', 'b'.repeat(40), 'tree')]],
  ['b'.repeat(40), [entry('repository.md', 'c'.repeat(40), 'blob')]],
]);
/** Requests the runtime refused, by signal: they fail with the reason, as the cloud router fails them. */
const refused = new WeakMap<AbortSignal, string>();
/** Whether "overload the model once" was already refused: its first attempt fails as overloaded, which pi retries. */
let overloaded = false;
/** Whether "reject once" was already refused: its first attempt fails for good, so the run ends unanswered. */
let rejectedOnce = false;
const stream: StreamFunction = (_model, context, options) => {
  const result = createAssistantMessageEventStream();
  const refusal = options?.signal ? refused.get(options.signal) : undefined;
  if (refusal !== undefined) {
    const failure: AssistantMessage = { role: 'assistant', api: 'fixture', provider: 'fixture', model: 'fixture', content: [], stopReason: 'error', errorMessage: refusal, timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    result.push({ type: 'error', reason: 'error', error: failure });
    result.end();
    return result;
  }
  const last = context.messages.findLast(message => message.role !== 'system');
  const text = typeof last?.content === 'string' ? last.content : (last?.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n');
  const ask = last?.role === 'user' && text === 'ask for a color';
  if (last?.role === 'user' && text === 'reject once' && !rejectedOnce) {
    rejectedOnce = true;
    const failure: AssistantMessage = { role: 'assistant', api: 'fixture', provider: 'fixture', model: 'fixture', content: [], stopReason: 'error', errorMessage: 'fixture provider rejected the request once', timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    result.push({ type: 'error', reason: 'error', error: failure });
    result.end();
    return result;
  }
  if (last?.role === 'user' && text === 'overload the model once' && !overloaded) {
    overloaded = true;
    const failure: AssistantMessage = { role: 'assistant', api: 'fixture', provider: 'fixture', model: 'fixture', content: [], stopReason: 'error', errorMessage: 'fixture provider overloaded', timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    result.push({ type: 'error', reason: 'error', error: failure });
    result.end();
    return result;
  }
  if (last?.role === 'user' && text === 'fail the model') {
    // A provider that rejects a request reports no usage.
    const failure: AssistantMessage = { role: 'assistant', api: 'fixture', provider: 'fixture', model: 'fixture', content: [], stopReason: 'error', errorMessage: 'fixture provider rejected the request', timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    result.push({ type: 'error', reason: 'error', error: failure });
    result.end();
    return result;
  }
  if (last?.role === 'user' && text === 'hold until stopped') {
    // A turn that keeps its conversation working until a Stop aborts its request; the request read its prompt, so it
    // has usage, as the scoped usage report expects.
    const message = (stopReason: 'stop' | 'aborted'): AssistantMessage => ({ role: 'assistant', api: 'fixture', provider: 'fixture', model: 'fixture', content: [], stopReason, timestamp: Date.now(), usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { input: 0.000001, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.000001 } } });
    result.push({ type: 'start', partial: message('stop') });
    const abort = () => { result.push({ type: 'error', reason: 'aborted', error: { ...message('aborted'), errorMessage: 'stopped' } }); result.end(); };
    if (options?.signal?.aborted) abort(); else options?.signal?.addEventListener('abort', abort, { once: true });
    return result;
  }
  if (last?.role === 'user' && text === 'write slowly') {
    // Fifteen words, one every 200 ms, each delta carrying the reply so far, as a provider streams it.
    const words = Array.from({ length: 15 }, (_, index) => `word${index}`);
    const message = (written: string): AssistantMessage => ({ role: 'assistant', api: 'fixture', provider: 'fixture', model: 'fixture', content: [{ type: 'text', text: written }], stopReason: 'stop', timestamp: Date.now(), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    result.push({ type: 'start', partial: message('') });
    result.push({ type: 'text_start', contentIndex: 0, partial: message('') });
    void (async () => {
      let written = '';
      for (const word of words) {
        const paused = Promise.withResolvers<void>();
        setTimeout(paused.resolve, 200);
        await paused.promise;
        written += `${word} `;
        result.push({ type: 'text_delta', contentIndex: 0, delta: `${word} `, partial: message(written) });
      }
      result.push({ type: 'text_end', contentIndex: 0, content: written, partial: message(written) });
      result.push({ type: 'done', reason: 'stop', message: message(written) });
      result.end();
    })();
    return result;
  }
  const plan = last?.role === 'user' && text === 'propose a plan';
  // A block fix step: the fixture corrects block 1 as a Mermaid graph.
  const fix = last?.role === 'user' && text.includes('call fix_block once per block');
  // "ask for a secret" asks for secure input on the user's Chrome; the request expires 4 s later (`secureInput`).
  const secret = last?.role === 'user' && text === 'ask for a secret';
  const call: Pick<ToolCall, 'name' | 'arguments'> = plan ? { name: 'propose_plan', arguments: { prompt: 'Approve this deterministic smoke plan?', choices: ['Misleading model choice', 'Another model choice'], steps: [{ id: 'smoke', title: 'Run the smoke step', detail: 'One deterministic step.' }] } }
    : secret ? { name: 'ask_secure_input', arguments: { source: 'relay', targetId: 'tab', origin: 'https://github.com', selector: '#password', kind: 'password', purpose: 'Sign in to GitHub' } }
    : { name: 'fix_block', arguments: { block: 1, source: 'graph TD; A-->B' } };
  const calls = plan || fix || secret;
  // "ask for a color" asks as an agent does: a reply ending with an AskCard that carries a required ask.
  const reply = ask ? `Pick one:\n\`\`\`gitspace-ui\n${JSON.stringify({ root: 'color', state: { answer: '', options: [{ value: 'blue', label: 'blue' }, { value: 'green', label: 'green' }] }, elements: { color: { type: 'AskCard', id: 'color', ask: { required: true, prompt: 'Choose a color' }, props: { questionId: 'color', question: 'Choose a color', prompt: 'Choose a color', options: { $state: '/options' }, value: { $bindState: '/answer' }, answered: { $state: '/answered' } }, children: [] } } })}\n\`\`\`` : `fixture reply: ${text}`;
  const output: AssistantMessage = { role: 'assistant', api: 'fixture', provider: 'fixture', model: 'fixture', content: calls ? [{ type: 'toolCall', id: crypto.randomUUID(), ...call }] : [{ type: 'text', text: reply }], stopReason: calls ? 'toolUse' : 'stop', timestamp: Date.now(), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0.000001, output: 0.000002, cacheRead: 0, cacheWrite: 0, total: 0.000003 } } };
  result.push({ type: 'start', partial: output });
  result.push({ type: 'done', reason: calls ? 'toolUse' : 'stop', message: output });
  result.end();
  return result;
};

/** The object's storage with every SQL cursor recorded while `counting`, so a step's rows read are workerd's own count. */
function countedStorage(storage: DurableObjectStorage) {
  const cursors: Array<{ readonly rowsRead: number }> = [];
  const state = { counting: false };
  const sql = new Proxy(storage.sql, { get(target, key) {
    if (key === 'exec') return (query: string, ...bindings: SqlStorageValue[]) => { const cursor = target.exec(query, ...bindings); if (state.counting) cursors.push(cursor); return cursor; };
    const value: unknown = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const counted = new Proxy(storage, { get(target, key) {
    if (key === 'sql') return sql;
    const value: unknown = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  return {
    storage: counted,
    async rowsReadDuring(step: () => Promise<void>): Promise<number> {
      cursors.length = 0; state.counting = true;
      try { await step(); } finally { state.counting = false; }
      return cursors.reduce((total, cursor) => total + cursor.rowsRead, 0);
    },
  };
}
/** The smoke workspace runtime over `storage`; `services` replaces any of its services. */
function openSmokeRuntime(ctx: DurableObjectState, storage: DurableObjectStorage, operations: OperationalServices, services: Partial<WorkspaceRuntimeOptions> = {}) {
  const models = createModels();
  models.setProvider({ id: 'fixture', name: 'Smoke fixture', auth: { apiKey: { name: 'Fixture only', async resolve() { return { auth: { apiKey: 'not-a-real-key' } }; } } }, getModels: () => [model], stream, streamSimple: stream });
  return createWorkspaceRuntime({
    storage, identity, models, model: modelRef,
    code: { readFile: unsupported, writeSnapshot: unsupported, mergeSnapshot: unsupported, listSnapshotPaths: async () => ['.agents/agents/repository.md'], changedSnapshotPaths: unsupported, reader: () => ({ readTree: async oid => definitionTrees.get(oid) ?? null, readBlob: async oid => oid === 'c'.repeat(40) ? new Blob([repositoryDefinition]) : null, close: async () => {} }) },
    initialCheckpoint: async () => await ctx.storage.get('definitions-enabled') ? definitionCheckpoint : null,
    lfs: { has: unsupported, get: unsupported, put: unsupported }, retainLfs: async () => {},
    tools: { images: { store: async image => image, load: async image => image }, invoke: unsupported, prepareBrowser: unsupported, takeoverTab: unsupported, lifecycleApproval: async () => null, instructions: async () => 'Deterministic local-only smoke. No external services or machine.', preflight: async () => {},
      async secureInput(input): Promise<RuntimeSecureInputQuestion> {
        const id = 's'.repeat(43), now = Date.now();
        return { requestId: id, url: `https://account.example/secure-input/${id}`, source: 'chrome', pairingId: '00000000-0000-4000-8000-0000000000b2', browser: 'Chrome "Smoke"', groupId: '00000000-0000-4000-8000-0000000000a1', targetId: input.args.targetId, title: 'Sign in', workspace: 'Smoke', origin: input.args.origin, selector: '#password', kind: input.args.kind, purpose: input.args.purpose, expiresAt: new Date(now + 4000).toISOString(), callId: input.callId, askedAt: new Date(now).toISOString() };
      } },
    operations, retainedRules: { loadRules: async () => [] }, editTool: () => 'edit',
    onReport: error => console.error('RUNTIME_REPORT', String(error)),
    admitInference: async input => { await ctx.storage.put(`admission:${input.requestId}`, input.conversationId); return modelRef; },
    refuseRequest: (signal, reason) => { refused.set(signal, reason); },
    bindInferenceConversation: async (conversationId, _signal, _submissions, requests) => {
      if (await ctx.storage.get('fail-binding')) throw new Error('fixture inference binding failed');
      for (const id of requests) check(await ctx.storage.get(`admission:${id}`) === conversationId, 'Missing durable admission');
    },
    session: { catalog: async () => ({ inference: { profileId: 'fixture-profile', profileName: 'Fixture', profileRevision: 1, assignmentRevision: 1 }, models: [{ provider: 'fixture', id: 'fixture', name: 'Smoke', contextWindow: model.contextWindow, unavailable: null }], roles: [{ id: 'scout', label: 'Scout', provider: 'fixture', model: 'fixture', thinking: null, current: false }] }), reload: unsupported },
    attachments: { seal: unsupported, open: unsupported, dispatch: unsupported },
    waitUntil: promise => ctx.waitUntil(promise), schedule: timestamp => ctx.storage.setAlarm(timestamp),
    ...services,
  });
}
export class RuntimeSmoke extends DurableObject<unknown> {
  protected readonly runtime;
  private readonly operations: OperationalServices;
  private readonly counted;
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    this.counted = countedStorage(ctx.storage);
    this.operations = { execute: async input => ({ requestId: input.requestId, attemptId: input.attemptId, status: 'completed', content: [{ type: 'text', text: receiptText }] }), reconcile: async () => null, cancel: unsupported, jobScope: () => identity, controlJob: unsupported, observeProcess: unsupported, stopProcess: unsupported, wakeAt: timestamp => ctx.storage.setAlarm(timestamp) };
    this.runtime = openSmokeRuntime(ctx, this.counted.storage, this.operations);
  }
  async alarm() { await (await this.runtime).wake(); }
  async fetch(request: Request): Promise<Response> {
    try {
      const runtime = await this.runtime;
      const url = new URL(request.url);
      if (url.pathname === '/fail-binding') { await this.ctx.storage.put('fail-binding', url.searchParams.get('on') !== 'false'); return Response.json({ armed: url.searchParams.get('on') !== 'false' }); }
      // An alarm's work, as the platform would run it, with its rows read and the alarm it leaves behind.
      if (url.pathname === '/idle-wake') {
        await this.ctx.storage.deleteAlarm();
        const rowsRead = await this.counted.rowsReadDuring(() => runtime.wake());
        return Response.json({ alarm: await this.ctx.storage.getAlarm(), rowsRead });
      }
      // A workspace's report that wakes the main conversation: an event delivered to it, held while it is busy.
      if (url.pathname === '/report') { await runtime.workspaceReport(workspaceTurnReportSchema.parse(await request.json()), 'wake'); return Response.json({ delivered: true }); }
      if (url.pathname === '/enable-definitions') { await this.ctx.storage.put('definitions-enabled', true); return Response.json({ enabled: true }); }
      if (url.pathname === '/one-time-steps') return Response.json(this.ctx.storage.sql.exec<{ name: string }>('SELECT name FROM runtime_one_time_steps ORDER BY name').toArray().map(row => row.name));
      if (url.pathname === '/draft') return Response.json(await runtime.saveDraft(WorkspaceDraftSaveSchema.parse(await request.json()), request.headers.get('x-fixture-device') ?? 'fixture-browser'));
      if (url.pathname === '/events') {
        const after = url.searchParams.get('after');
        return Response.json(await runtime.events(after === null ? null : Number(after)));
      }
      if (url.pathname === '/session') {
        const body: unknown = await request.json();
        const input = RuntimeSessionInputSchema.parse(body);
        const canApprove = typeof body === 'object' && body !== null && 'canApprove' in body && body.canApprove === true;
        return Response.json(await runtime.session(input.conversationId, input.command, canApprove, 'fixture-browser'));
      }
      if (url.pathname === '/answer') {
        const input = RuntimeAnswerInputSchema.parse(await request.json());
        return Response.json(await runtime.answer(input, { deviceId: 'fixture-browser', canApprove: true, starter: { principalId: 'fixture-person', via: null, deviceId: 'fixture-browser' } }));
      }
      if (url.pathname === '/scoped-stop-seed') {
        const root = await runtime.harness.root(BACKGROUND_CONTEXT);
        await this.ctx.storage.put('definitions-enabled', true);
        const definition = (await runtime.session(String(root.id), { type: 'agentSetup' })).setup?.agents.find(agent => agent.path === '.agents/agents/repository.md');
        check(definition, 'Repository definition was not available for the retained child selection');
        const anchor = await root.commit(tx => tx.appendEntry(root.id, { kind: 'smoke.scope' }), BACKGROUND_CONTEXT);
        const child = await root.fork(anchor.id, { ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
        const sibling = await root.fork(anchor.id, { ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
        const grandchild = await root.fork(anchor.id, { ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
        for (const [target, parent, name] of [[child, root, 'child'], [sibling, root, 'sibling'], [grandchild, child, 'grandchild']] as const) {
          await target.commit(async tx => { (await tx.doc(AgentDefinitionContextDoc, target.id)).child = { parentId: String(parent.id), name, attemptId: `scope-${name}`, definition, selection: { kind: 'role', role: 'scout' }, role: 'scout', thinking: null, tools: definition.tools, model: modelRef }; }, BACKGROUND_CONTEXT);
        }
        for (const target of [root, child, sibling, grandchild]) {
          // A first reply gives each conversation usage; the turn after it keeps working until a Stop.
          for (const [requestId, content] of [[`scope-warm-${target.id}`, 'warm up'], [`scope-${target.id}`, 'hold until stopped']]) {
            await this.ctx.storage.put(`admission:${requestId}`, String(target.id));
            await target.submit({ type: 'input', requestId, content }, BACKGROUND_CONTEXT);
          }
        }
        runtime.harness.resume();
        const operation = createOperationalTasks(this.operations).find(task => task.definition.name === 'gitspace.Checkpoint');
        check(operation, 'Missing checkpoint task');
        const spawningTask = await root.commit(tx => tx.createTask(operation, { args: {}, deadlineAt: new Date(Date.now() + 120_000).toISOString(), replay: 'safe' }, { ownership: { kind: 'conversation' }, conversationId: root.id, background: true }), BACKGROUND_CONTEXT);
        await root.commit(async tx => {
          for (const target of [child, sibling]) {
            const attemptId = `background-scope-${target.id}`;
            const owner = await tx.createTask(createBackgroundAgentTask(unsupported), { spawningTask, attemptId }, { ownership: { kind: 'conversation' }, conversationId: root.id, background: true });
            (await tx.doc(BackgroundAgentsDoc, root.id)).children[attemptId] = { conversationId: target.id, owner };
          }
        }, BACKGROUND_CONTEXT);
        runtime.harness.resume();
        return Response.json({ root: String(root.id), child: String(child.id), sibling: String(sibling.id), grandchild: String(grandchild.id) });
      }
      if (url.pathname === '/live-tasks') {
        const inspection = await runtime.harness.inspect(BACKGROUND_CONTEXT);
        return Response.json(inspection.tasks.map(task => ({ id: String(task.record.id), conversationId: String(task.record.conversationId), kind: task.record.kind, state: task.record.state.status })));
      }
      if (url.pathname === '/submit') {
        // `from=project` submits as the project agent's instruction does: from no device, so it is not the person's reply.
        await runtime.submit({ ...identity, requestId: url.searchParams.get('requestId') ?? crypto.randomUUID(), text: url.searchParams.get('text') ?? '', conversationId: url.searchParams.get('conversationId') ?? undefined, ...(url.searchParams.has('draftRevision') ? { draftRevision: Number(url.searchParams.get('draftRevision')) } : {}), draftText: url.searchParams.get('draftText') ?? undefined }, url.searchParams.get('from') === 'project' ? undefined : 'fixture-browser');
      }
      if (url.pathname === '/burst') {
        const root = await runtime.harness.root(BACKGROUND_CONTEXT);
        const operation = createOperationalTasks(this.operations).find(task => task.definition.name === 'gitspace.Checkpoint');
        check(operation, 'Missing checkpoint task definition');
        const ids = await root.commit(async tx => {
          const ids = [];
          for (let i = 0; i < 140; i++) ids.push(await tx.createTask(operation, { args: { i }, deadlineAt: new Date(Date.now() + 120_000).toISOString(), replay: 'safe' }, { ownership: { kind: 'conversation' }, conversationId: root.id, background: true }));
          return ids;
        }, BACKGROUND_CONTEXT);
        runtime.harness.resume();
        const results = await Promise.all(ids.map(id => runtime.harness.waitForTask(id, BACKGROUND_CONTEXT)));
        for (const result of results) check(JSON.stringify(result).includes(receiptText), 'Durable operation result was truncated');
        const snapshot = await runtime.snapshot();
        const terminal = snapshot.tasks.filter(task => task.state === 'completed');
        check(terminal.length === 128, 'Terminal projection must retain the newest 128 tasks');
        check(terminal.every(task => !JSON.stringify(task.result).includes(receiptText)), 'Projection retained unbounded results');
        check(terminal.some(task => task.id === String(ids.at(-1))), 'Newest terminal receipt missing');
        check(!terminal.some(task => task.id === String(ids[0])), 'Old terminal projection was not evicted');
        // Read again after projection to defend against pruning the durable receipts themselves.
        check(JSON.stringify(await runtime.harness.waitForTask(ids[0]!, BACKGROUND_CONTEXT)).includes(receiptText), 'Projection deleted full old receipt');
        return Response.json({ tasks: ids.length, projected: terminal.length, receiptCharacters: receiptText.length });
      }
      if (url.pathname === '/history-seed') {
        const root = await runtime.harness.root(BACKGROUND_CONTEXT);
        // Each prompt a person's input placed (stopped before an answer): a user entry no input placed shows as a note.
        const ids = await root.commit(async tx => {
          const ids = [];
          for (let i = 0; i < 620; i++) {
            const entry = await tx.appendEntry(root.id, { kind: 'smoke.history', model: [{ role: 'user', content: `history-${i} ${'x'.repeat(i === 619 ? 600000 : i % 2 ? 6000 : 800)}`, timestamp: Date.now() }] });
            await tx.createSubmission({ conversationId: root.id, type: 'input', status: 'unanswered', entry: entry.id, reason: 'aborted' });
            ids.push(entry.id);
          }
          return ids;
        }, BACKGROUND_CONTEXT);
        const pivot = ids[20]!;
        const branches: string[] = [];
        for (let i = 0; i < 205; i++) {
          const branch = await root.fork(pivot, { ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
          const entry = await branch.commit(tx => tx.appendEntry(branch.id, { kind: 'smoke.branch', model: [{ role: 'user', content: `branch-${i}`, timestamp: Date.now() }] }), BACKGROUND_CONTEXT);
          branches.push(String(entry.id));
        }
        return Response.json({ conversationId: String(root.id), ids: ids.map(String), pivot: String(pivot), branches });
      }
      if (url.pathname === '/transcript') return runtime.transcript();
      return Response.json(await runtime.snapshot());
    } catch (error) { return Response.json({ error: String(error) }, { status: 500 }); }
  }
}
export class ReplicaSmoke extends DurableObject {
  async fetch(): Promise<Response> {
    const sql = this.ctx.storage.sql;
    // A store written by the previous release: snapshot and delta parts at cursor 7, and a draft.
    sql.exec('CREATE TABLE runtime_replica(kind TEXT NOT NULL,cursor INTEGER NOT NULL,part INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(kind,cursor,part))');
    const legacy: Array<[string, number, number]> = [['snapshot', 7, 0], ['snapshot', 7, 1], ['event', 6, 0], ['event', 7, 0], ['draft', 3, 0]];
    for (const [kind, cursor, part] of legacy) sql.exec('INSERT INTO runtime_replica VALUES(?,?,?,?)', kind, cursor, part, '{}');
    const store = createReplicaStore(this.ctx.storage);
    const kinds = () => sql.exec<{ kind: string }>('SELECT kind FROM runtime_replica ORDER BY kind').toArray().map(row => row.kind);
    check(store.cursor() === 7 && JSON.stringify(kinds()) === '["draft"]', 'Migration kept snapshot parts or lost the cursor');
    // A publish stores its cursor only, however large the snapshot and its delta.
    const delta = (base: number, cursor: number, text = '') => JSON.stringify({ type: 'delta', baseCursor: base, cursor, ops: text ? [['s', ['documents', 'text'], text]] : [] });
    store.commit(8, delta(7, 8, 'x'.repeat(200_000)));
    check(store.cursor() === 8 && JSON.stringify(kinds()) === '["draft"]', 'A publish stored more than its cursor');
    check(store.events(7)?.length === 1, 'A delta was not replayed from memory');
    store.commit(9, delta(8, 9, 'y'.repeat(1_100_000)));
    check(store.events(7) === null, 'Oversized replay must request a lossless reset');
    store.commit(10, null);
    check(store.events(9)?.length === 0, 'A placeholder publish offered a delta');
    // Reopened, the cursor holds and no delta survives: readers behind it get a reset.
    const reopened = createReplicaStore(this.ctx.storage);
    check(reopened.cursor() === 10 && reopened.events(9)?.length === 0, 'Reopened store lost its cursor or kept deltas');
    const text = 'x' + '\u{1d11e}'.repeat(1_100_000);
    reopened.commitDraft(4, text);
    check(createReplicaStore(this.ctx.storage).draft() === text, 'Large Unicode draft was corrupted');
    return Response.json({ cursor: reopened.cursor() });
  }
}
/** A reset cuts off whatever the object was running; the next open reports it from the running marks. Each proof hangs
 * one stage in a fresh object and answers the marks the next open would report. */
export class ResetMarksSmoke extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    const operations: OperationalServices = { execute: unsupported, reconcile: async () => null, cancel: unsupported, jobScope: () => identity, controlJob: unsupported, observeProcess: unsupported, stopProcess: unsupported, wakeAt: timestamp => this.ctx.storage.setAlarm(timestamp) };
    if (new URL(request.url).searchParams.get('stage') === 'open') {
      // A conversation holding a 0.3 MB message; the next open's rebuild reads it, then asks for the workspace's Chrome
      // groups, which never come.
      await (await openSmokeRuntime(this.ctx, this.ctx.storage, operations)).notice('n'.repeat(300_000));
      const listed = Promise.withResolvers<void>();
      void openSmokeRuntime(this.ctx, this.ctx.storage, operations, { browsers: () => { listed.resolve(); return Promise.withResolvers<never>().promise; } });
      await listed.promise;
    } else {
      // A workspace report the conversation has not taken in: admission fails, then never answers while recovery delivers it.
      let admit = async (): Promise<never> => { throw new Error('Inference admission is unavailable'); };
      const runtime = await openSmokeRuntime(this.ctx, this.ctx.storage, operations, { admitInference: () => admit() });
      await runtime.workspaceReport({ projectId: identity.projectId, workspaceId: 'feature', name: `Feature ${'x'.repeat(200_000)}`, requestId: 'report', outcome: 'finished', excerpt: null, source: null }, 'wake').catch(() => {});
      const admitting = Promise.withResolvers<void>();
      admit = () => { admitting.resolve(); return Promise.withResolvers<never>().promise; };
      void runtime.wake();
      await admitting.promise;
    }
    return Response.json(createRunningMarks(this.ctx.storage.sql).leftover.map(({ step, detail }) => ({ step, detail })));
  }
}
/** The memory estimate and database table lines this isolate logged, parsed, as the runtime writes them to the console. */
const memoryLines: Array<Record<string, unknown>> = [];
const consoleInfo = console.info.bind(console);
console.info = (...args: unknown[]) => {
  const [line] = args;
  if (typeof line === 'string' && (line.startsWith('{"event":"workspace_memory_estimate"') || line.startsWith('{"event":"workspace_database_tables"'))) memoryLines.push(z.record(z.string(), z.unknown()).parse(JSON.parse(line)));
  consoleInfo(...args);
};
/** A workspace with a table of 50 notes of 2,000 characters, a large main conversation and a turn, then 140 finished
 * tasks with large results and a turn right after, then the runtime opened again beside the first, then the first
 * closed and a third opened: the lines its runtimes logged. The model's window is large enough that nothing compacts. */
export class MemorySmoke extends DurableObject {
  /** The runtime schedules its heartbeat; this object runs nothing on it. */
  async alarm() {}
  async fetch(): Promise<Response> {
    memoryLines.length = 0;
    this.ctx.storage.sql.exec('CREATE TABLE smoke_notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
    for (let i = 0; i < 50; i++) this.ctx.storage.sql.exec('INSERT INTO smoke_notes(body) VALUES(?)', 'n'.repeat(2_000));
    const operations: OperationalServices = { execute: async input => ({ requestId: input.requestId, attemptId: input.attemptId, status: 'completed', content: [{ type: 'text', text: receiptText }] }), reconcile: async () => null, cancel: unsupported, jobScope: () => identity, controlJob: unsupported, observeProcess: unsupported, stopProcess: unsupported, wakeAt: timestamp => this.ctx.storage.setAlarm(timestamp) };
    const models = createModels();
    models.setProvider({ id: 'fixture', name: 'Smoke fixture', auth: { apiKey: { name: 'Fixture only', async resolve() { return { auth: { apiKey: 'not-a-real-key' } }; } } }, getModels: () => [{ ...model, contextWindow: 10_000_000 }], stream, streamSimple: stream });
    // Every rebuild reads the browsers document once: this counts them.
    let rebuilds = 0;
    const runtime = await openSmokeRuntime(this.ctx, this.ctx.storage, operations, { models, browsers: async () => { rebuilds++; return { chrome: [] }; } });
    /** Runs `step`, then waits for one more `phase` line; returns what `step` returned. */
    const logged = async <T>(phase: string, step: () => Promise<T>): Promise<T> => {
      const before = memoryLines.filter(line => line.phase === phase).length;
      const result = await step();
      const deadline = Date.now() + 30_000;
      while (memoryLines.filter(line => line.phase === phase).length === before) {
        check(Date.now() < deadline, `No ${phase} memory estimate line`);
        const waited = Promise.withResolvers<void>();
        setTimeout(waited.resolve, 20);
        await waited.promise;
      }
      return result;
    };
    const root = await runtime.harness.root(BACKGROUND_CONTEXT);
    await root.commit(async tx => {
      for (let i = 0; i < 300; i++) await tx.appendEntry(root.id, { kind: 'smoke.history', model: [{ role: 'user', content: `memory-${i} ${'m'.repeat(10_000)}`, timestamp: Date.now() }] });
    }, BACKGROUND_CONTEXT);
    await logged('turn-end', () => runtime.submit({ ...identity, requestId: 'conversation-turn', text: 'conversation-turn' }));
    // A commit that only moves the stored-entry follow-up marks (back one entry, then forward again) shows nothing new
    // and rebuilds nothing; one that moves the comment lookup's revision rebuilds once, and the snapshot shows it.
    const newest = Number((await root.entries({}, 1, undefined, BACKGROUND_CONTEXT)).items[0]?.id);
    for (const deadline = Date.now() + 30_000; (await runtime.harness.snapshot(BlockAsksDoc, BACKGROUND_CONTEXT))?.through !== newest;) {
      check(Date.now() < deadline, 'The turn\'s entries were never followed up');
      const waited = Promise.withResolvers<void>();
      setTimeout(waited.resolve, 20);
      await waited.promise;
    }
    await runtime.snapshot();
    const settled = rebuilds;
    for (const through of [newest - 1, newest]) await root.commit(async tx => { (await tx.doc(BlockAsksDoc)).through = through; (await tx.doc(CommentLookupDoc)).through = through; }, BACKGROUND_CONTEXT);
    await runtime.snapshot();
    check(rebuilds === settled, `Commits that only moved the follow-up marks rebuilt ${rebuilds - settled} times`);
    const revision = await root.commit(async tx => ++(await tx.doc(CommentLookupDoc)).revision, BACKGROUND_CONTEXT);
    const shown = await runtime.snapshot();
    check(rebuilds === settled + 1 && z.object({ lookupRevision: z.number() }).parse(shown.documents['gitspace.comments']).lookupRevision === revision, `A moved lookup revision rebuilt ${rebuilds - settled} times`);
    const operation = createOperationalTasks(operations).find(task => task.definition.name === 'gitspace.Checkpoint');
    check(operation, 'Missing checkpoint task definition');
    const ids = await root.commit(async tx => {
      const ids = [];
      for (let i = 0; i < 140; i++) ids.push(await tx.createTask(operation, { args: { i }, deadlineAt: new Date(Date.now() + 120_000).toISOString(), replay: 'safe' }, { ownership: { kind: 'conversation' }, conversationId: root.id, background: true }));
      return ids;
    }, BACKGROUND_CONTEXT);
    runtime.harness.resume();
    await Promise.all(ids.map(id => runtime.harness.waitForTask(id, BACKGROUND_CONTEXT)));
    await logged('turn-end', () => runtime.submit({ ...identity, requestId: 'tasks-turn', text: 'tasks-turn' }));
    // A subagent forked from the main conversation, its 200 entries of 10,000 characters after the inherited history.
    const anchor = await root.commit(tx => tx.appendEntry(root.id, { kind: 'smoke.scope' }), BACKGROUND_CONTEXT);
    const subagent = await root.fork(anchor.id, { ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
    await subagent.commit(async tx => {
      for (let i = 0; i < 200; i++) await tx.appendEntry(subagent.id, { kind: 'smoke.history', model: [{ role: 'user', content: `subagent-${i} ${'s'.repeat(10_000)}`, timestamp: Date.now() }] });
    }, BACKGROUND_CONTEXT);
    const second = await logged('wake', () => openSmokeRuntime(this.ctx, this.ctx.storage, operations, { models }));
    const listed = (await second.snapshot()).conversations.find(item => item.id === String(subagent.id));
    check(listed?.parentId === String(root.id) && listed.messages.length === 0, `The reopened runtime listed the subagent as ${JSON.stringify(listed && { ...listed, messages: listed.messages.length })}`);
    // The first runtime closes; a third opens beside the second.
    await runtime.harness.close(BACKGROUND_CONTEXT);
    await logged('wake', () => openSmokeRuntime(this.ctx, this.ctx.storage, operations, { models }));
    return Response.json(memoryLines);
  }
}
export default { fetch(request: Request, env: { SMOKE: DurableObjectNamespace<RuntimeSmoke>; REPLICA: DurableObjectNamespace<ReplicaSmoke>; RESET: DurableObjectNamespace<ResetMarksSmoke>; MEMORY: DurableObjectNamespace<MemorySmoke> }) {
  const url = new URL(request.url);
  if (url.pathname === '/reset-marks') return env.RESET.getByName(url.searchParams.get('stage') ?? '').fetch(request);
  if (url.pathname === '/memory-estimate') return env.MEMORY.getByName('memory').fetch(request);
  return url.pathname === '/replica-proof' ? env.REPLICA.getByName('replica').fetch(request) : env.SMOKE.getByName('runtime-regressions').fetch(request);
} };
