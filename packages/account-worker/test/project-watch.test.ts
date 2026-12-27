import { env, runInDurableObject } from 'cloudflare:test';
import { expect, test } from 'vitest';
import { createAssistantMessageEventStream, createModels, type AssistantMessage, type Context } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { AgentDoc, type JsonObject } from '@earendil-works/pi-durable';
import { RuntimeGitCheckpointSchema, RuntimeIdentitySchema, type RuntimeTakeoverQuestion } from '@gitspace/protocol-runtime';
import { QuestionsDoc } from '@gitspace/runtime-core';
import { createWorkspaceRuntime, type WorkspaceRuntime } from '@gitspace/runtime-workspace-do';
import type { AskAnswerSource, WorkspaceTurnReport } from '@gitspace/blocks';
import type { ProjectQuestion } from '@gitspace/runtime-workspace-do';
import { projectProgress, projectWatchHooks, startFromProject } from '../src/project-watch.js';
import { proposeProjectAnswers, settleProjectAnswers } from '../src/project-answers.js';
import { createWorkspaceMetadataTables } from '../src/workspace-metadata.js';
import { automationTurnHooks, cancelAutomationTurn, submitAutomationTurn } from '../src/automation-turns.js';
import type { AutomationTurnReport } from '../src/project-automations.js';
import { readRuntimeHistory, type RuntimeHistoryReadResult } from '../src/runtime-transcript-reader.js';
import { RuntimeHistoryReadArgumentsSchema } from '@gitspace/protocol-runtime';
import type { WorkspaceReport } from '@gitspace/protocol-workspace';
import { recordPrompt, type TurnActor } from '../src/turn-starters.js';

const unsupported = async (): Promise<never> => { throw new Error('Unexpected external operation'); };
const brad: TurnActor = { principalId: 'p-brad', via: null, deviceId: 'device-1' };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/** One scripted model answer; `gate` holds it back, `requested` resolves when the model is asked for it. */
type Reply = { content: AssistantMessage['content']; gate?: Promise<void>; requested: PromiseWithResolvers<void> };

/** A workspace runtime with real pi and a scripted model, its watch hooks recording what reaches the project. */
async function watchFixture(ctx: DurableObjectState) {
  const identity = RuntimeIdentitySchema.parse({ projectId: 'watch-project', workspaceId: 'watch-workspace' });
  createWorkspaceMetadataTables(ctx.storage);
  const script: Reply[] = [];
  const reply = (text: string, gate?: Promise<void>) => { const next: Reply = { content: [{ type: 'text', text }], gate, requested: Promise.withResolvers() }; script.push(next); return next; };
  const call = (name: string, args: JsonObject, gate?: Promise<void>) => { const next: Reply = { content: [{ type: 'toolCall', id: crypto.randomUUID(), name, arguments: args }], gate, requested: Promise.withResolvers() }; script.push(next); return next; };
  /** The text of the newest user message of each model request. */
  const requests: string[] = [];
  const stream = (_model: unknown, context: Context) => {
    const user = context.messages.findLast(message => message.role === 'user');
    requests.push(typeof user?.content === 'string' ? user.content : (user?.content ?? []).flatMap(part => part.type === 'text' ? [part.text] : []).join(''));
    const next = script.shift();
    if (!next) throw new Error('The model was asked for an unscripted answer');
    next.requested.resolve();
    const toolUse = next.content.some(part => part.type === 'toolCall');
    const message: AssistantMessage = { role: 'assistant', content: next.content, api: 'fixture', provider: 'fixture', model: 'fixture', stopReason: toolUse ? 'toolUse' : 'stop', timestamp: Date.now(), usage };
    const events = createAssistantMessageEventStream();
    void (next.gate ?? Promise.resolve()).then(() => { events.push({ type: 'done', reason: toolUse ? 'toolUse' : 'stop', message }); events.end(message); });
    return events;
  };
  const models = createModels();
  models.setProvider({ id: 'fixture', name: 'Fixture', auth: { apiKey: { name: 'Fixture', resolve: async () => ({ auth: { apiKey: 'fixture' } }) } }, getModels: () => [{ id: 'fixture', name: 'Fixture', provider: 'fixture', api: 'fixture', baseUrl: 'https://fixture.invalid', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: false, contextWindow: 200000, maxTokens: 1024 }], stream, streamSimple: stream });
  const reports: Array<{ report: WorkspaceTurnReport; onDone: string; to: string }> = [];
  let reported = Promise.withResolvers<void>();
  const hooks = projectWatchHooks(ctx.storage, identity, (report, onDone, to) => { reports.push({ report, onDone, to }); reported.resolve(); reported = Promise.withResolvers(); });
  const waits: Promise<unknown>[] = [];
  const failures: unknown[] = [];
  /** When the runtime asked its object's alarm to wake it. */
  const wakes: number[] = [];
  const automationReports: AutomationTurnReport[] = [];
  const automationTurns = automationTurnHooks(ctx.storage, identity, async report => { automationReports.push(report); }, (_label, promise) => { waits.push(promise); });
  const checkpoint = RuntimeGitCheckpointSchema.parse({ checkpointRef: 'refs/gitspace/checkpoints', headCommit: 'a'.repeat(40), branch: 'main', indexCommit: 'b'.repeat(40), trackedWorktreeCommit: 'c'.repeat(40), worktreeCommit: 'c'.repeat(40), indexTree: 'd'.repeat(40), worktreeTree: 'e'.repeat(40) });
  /** Every report the runtime published, oldest first. */
  const published: WorkspaceReport[] = [];
  const runtime: WorkspaceRuntime = await createWorkspaceRuntime({
    storage: ctx.storage, identity, models, model: { provider: 'fixture', modelId: 'fixture' },
    tools: { images: { store: async image => image, load: async image => image }, invoke: async input => ({ requestId: input.requestId, attemptId: input.attemptId, status: 'completed', content: [{ type: 'text', text: `${input.tool} ran` }] }), prepareBrowser: unsupported, takeoverTab: unsupported, lifecycleApproval: async () => null, instructions: async () => '', preflight: async () => {} },
    operations: { execute: async input => ({ requestId: input.requestId, attemptId: input.attemptId, status: 'completed', content: [{ type: 'text', text: 'bash ran' }] }), reconcile: async () => null, cancel: unsupported, jobScope: () => identity, controlJob: unsupported, observeProcess: unsupported, stopProcess: unsupported, wakeAt: async () => {} },
    code: { readFile: async () => null, listSnapshotPaths: async () => [], changedSnapshotPaths: unsupported, mergeSnapshot: unsupported, writeSnapshot: unsupported, reader: () => ({ readTree: async () => [], readBlob: async () => null, close: async () => {} }) },
    initialCheckpoint: async () => checkpoint,
    lfs: { has: unsupported, get: unsupported, put: unsupported }, retainLfs: async () => {},
    retainedRules: { loadRules: async () => [] }, editTool: () => 'edit',
    admitInference: async () => ({ provider: 'fixture', modelId: 'fixture', thinking: 'high' }), bindInferenceConversation: async () => undefined, refuseRequest: () => {},
    session: { catalog: async () => ({ models: [], roles: [] }), reload: unsupported },
    attachments: { seal: async value => value, open: async value => value, dispatch: unsupported },
    onReport: error => { failures.push(error); }, waitUntil: promise => { waits.push(promise); }, schedule: async timestamp => { wakes.push(timestamp); },
    published: (_snapshot, report) => { published.push(report); hooks.published(report); automationTurns.published(report); },
    turnChanged: (requestId, turn) => { hooks.turnChanged(requestId, turn); automationTurns.turnChanged(requestId, turn); },
    personPrompted: hooks.personPrompted,
  });
  const root = await runtime.harness.root(BACKGROUND_CONTEXT);
  /** Every turn done and every hook it set off delivered. */
  const settle = async () => {
    await root.waitForIdle(withAbortSignal(AbortSignal.timeout(10_000), BACKGROUND_CONTEXT));
    while (waits.length) await Promise.all(waits.splice(0));
    if (failures.length) throw new AggregateError(failures, 'The runtime reported failures');
  };
  /** An instruction from `from`: the project's base workspace (the project agent) unless a stack's head is named. */
  const start = (requestId: string, text: string, onDone: 'quiet' | 'wake' = 'quiet', whenBusy: 'steer' | 'followUp' = 'steer', from: string = identity.projectId) => startFromProject(ctx.storage, runtime, { ...identity, requestId, text: `Instruction from ${from === identity.projectId ? 'the project agent' : 'Billing export, the head of your stack'}:\n\n${text}`, whenBusy }, { name: 'FEAT-33', from, onDone });
  const submit = (requestId: string, text: string, deviceId?: string) => runtime.submit({ ...identity, requestId, text }, deviceId);
  const automate = (requestId: string, text: string, whenBusy?: 'steer' | 'followUp') => submitAutomationTurn(ctx.storage, runtime, { requestId, text, ...(whenBusy === undefined ? {} : { whenBusy }) });
  /** The open questions once there are any: a block ask is posted after the commit that stored its reply. */
  const asked = async (): Promise<ProjectQuestion[]> => {
    let committed = Promise.withResolvers<void>();
    const observation = runtime.harness.observeCommits({ end() {}, advance() { const done = committed; committed = Promise.withResolvers(); done.resolve(); } });
    try {
      for (let open = await runtime.projectQuestions(); ; open = await runtime.projectQuestions()) {
        if (open.length > 0) return open;
        await committed.promise;
      }
    } finally { observation.detach(); }
  };
  return { identity, runtime, root, reply, call, requests, reports, published, automationReports, wakes, waits, reported: () => reported.promise, settle, start, submit, automate, asked, progress: () => projectProgress(ctx.storage, async () => runtime) };
}

const room = () => env.SPACE_AUTHORITY.getByName(`project-watch:${crypto.randomUUID()}`);
/** A reply that asks "Which bucket?" as an agent asks: an AskCard whose required ask makes it a question. */
const ASK_BUCKET = `Before I move them:\n\`\`\`gitspace-ui\n${JSON.stringify({ root: 'bucket', state: { answer: '', options: [{ value: 'assets', label: 'assets' }, { value: 'uploads', label: 'uploads' }] }, elements: { bucket: { type: 'AskCard', id: 'bucket', ask: { required: true, prompt: 'Which bucket?' }, props: { questionId: 'bucket', question: 'Which bucket?', prompt: 'Which bucket?', options: { $state: '/options' }, value: { $bindState: '/answer' }, answered: { $state: '/answered' } }, children: [] } } })}\n\`\`\``;

test('only the turn the project agent started reports, once; later turns, a person\'s included, never do', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    try {
      f.reply('Plan drafted.');
      await f.start('start:one', 'Draft the plan.');
      await f.settle();
      expect(f.reports).toEqual([{ onDone: 'quiet', to: f.identity.projectId, report: { projectId: f.identity.projectId, workspaceId: f.identity.workspaceId, name: 'FEAT-33', requestId: 'start:one', outcome: 'finished', excerpt: 'Plan drafted.', source: { conversationId: expect.any(String), ordinal: expect.any(Number), characters: 13 } } }]);
      // The watch is gone with its report: the project agent sees no watched turn.
      expect((await f.progress()).turn).toBeNull();
      f.reply('Done with your edit.');
      await f.submit('person', 'Rename the bucket too.', 'device-1');
      await f.settle();
      f.reply('Synced.');
      await f.submit('machine', 'Sync finished on Desktop.');
      await f.settle();
      expect(f.reports).toHaveLength(1);
    } finally { await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('a steered instruction reaches the running turn at its next model call, and that turn reports once', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    try {
      const tool = Promise.withResolvers<void>();
      const first = f.call('bash', { command: 'pnpm test' }, tool.promise);
      f.reply('Tests pass, and the bucket is renamed.');
      await f.submit('person', 'Run the tests.', 'device-1');
      await first.requested.promise;
      // The person's turn is mid-call: a queued instruction would wait for it to end, a steered one joins it.
      await f.start('start:steer', 'Also rename the bucket.', 'quiet', 'steer');
      tool.resolve();
      await f.settle();
      expect(f.requests).toEqual(['Run the tests.', 'Instruction from the project agent:\n\nAlso rename the bucket.']);
      expect(f.reports).toEqual([{ onDone: 'quiet', to: f.identity.projectId, report: { projectId: f.identity.projectId, workspaceId: f.identity.workspaceId, name: 'FEAT-33', requestId: 'start:steer', outcome: 'finished', excerpt: 'Tests pass, and the bucket is renamed.', source: { conversationId: expect.any(String), ordinal: expect.any(Number), characters: 38 } } }]);
    } finally { await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('closing the runtime with a rebuild queued drops the rebuild: nothing it was waiting on fails', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    await f.settle();
    const committed = Promise.withResolvers<void>();
    const observation = f.runtime.harness.observeCommits({ end() {}, advance() { committed.resolve(); } });
    const notice = f.runtime.notice('Desktop went offline.');
    await committed.promise;
    observation.detach();
    // The notice's commit queued a rebuild; the harness closes before it runs.
    await f.runtime.harness.close(BACKGROUND_CONTEXT);
    await notice;
    expect((await Promise.allSettled(f.waits)).filter(outcome => outcome.status === 'rejected')).toEqual([]);
  });
});

test('a person\'s prompt records its starter and MCP client, a steer joins the running turn\'s prompts, and a later prompt starts its own turn', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    const maya = { principalId: 'p-maya', via: 'Pixel CLI', deviceId: 'device-maya' }, jules = { principalId: 'p-jules', via: null, deviceId: 'device-jules' };
    const prompt = (requestId: string, text: string, actor: TurnActor) => recordPrompt(ctx.storage, f.runtime, { requestId, text, steer: true, actor, ...f.identity }, () => f.runtime.submit({ ...f.identity, requestId, text, whenBusy: 'steer' }, actor.deviceId ?? undefined));
    try {
      const tool = Promise.withResolvers<void>();
      const first = f.call('bash', { command: 'pnpm test' }, tool.promise);
      f.reply('Tests pass.');
      expect((await prompt('maya-1', `Run the tests. ${'x'.repeat(200)}`, maya)).audit).toEqual({
        actor: 'p-maya', action: 'prompt.submit', subject: null, via: 'Pixel CLI', viaDevice: 'device-maya', projectId: f.identity.projectId, workspaceId: f.identity.workspaceId,
        detail: { turn: 'maya-1', excerpt: `Run the tests. ${'x'.repeat(125)}` },
      });
      await first.requested.promise;
      expect((await prompt('jules-1', 'Also rename the bucket.', jules)).audit).toMatchObject({ actor: 'p-jules', action: 'prompt.steer', via: null, detail: { turn: 'maya-1' } });
      tool.resolve();
      await f.settle();
      f.reply('Renamed.');
      expect((await prompt('jules-2', 'Rename it back.', jules)).audit).toMatchObject({ action: 'prompt.submit', detail: { turn: 'jules-2' } });
      await f.settle();
      // A retried prompt records and audits nothing again.
      expect((await prompt('jules-2', 'Rename it back.', jules)).audit).toBeNull();
      expect(ctx.storage.sql.exec('SELECT request_id, principal_id, via, device_id FROM turn_starters ORDER BY rowid').toArray()).toEqual([
        { request_id: 'maya-1', principal_id: 'p-maya', via: 'Pixel CLI', device_id: 'device-maya' },
        { request_id: 'jules-2', principal_id: 'p-jules', via: null, device_id: 'device-jules' },
      ]);
      expect(ctx.storage.sql.exec('SELECT request_id, turn_id, principal_id FROM turn_prompts ORDER BY rowid').toArray()).toEqual([
        { request_id: 'maya-1', turn_id: 'maya-1', principal_id: 'p-maya' },
        { request_id: 'jules-1', turn_id: 'maya-1', principal_id: 'p-jules' },
        { request_id: 'jules-2', turn_id: 'jules-2', principal_id: 'p-jules' },
      ]);
    } finally { await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('a workspace\'s latest reply is one history read, older ones page back from it, and everything since a start reads from its historyFrom', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    /** A history_read as the tool runs it: the range it asks the runtime for, then the reader. */
    const read = async (args: Record<string, unknown>): Promise<Extract<RuntimeHistoryReadResult, { mode: 'page' }>> => {
      const request = RuntimeHistoryReadArgumentsSchema.parse(args);
      if (request.mode !== 'page') throw new Error('Expected a page read');
      const range = request.fromEnd ? { newestFirst: true, ...(request.before === undefined ? {} : { before: request.before }) } : { from: request.offset };
      const page = await readRuntimeHistory(await f.runtime.transcript(undefined, 'ndjson', range), request, 'watch-workspace');
      if (page.mode !== 'page') throw new Error('Expected a page');
      return page;
    };
    const texts = (page: Extract<RuntimeHistoryReadResult, { mode: 'page' }>) => page.items.map(item => item.type === 'event' ? item.event.payload.message : null);
    try {
      f.reply('First answer.');
      await f.submit('person', 'Hello.', 'device-1');
      await f.settle();
      const report = `Second answer: ${'x'.repeat(500)}`;
      f.call('bash', { command: 'pnpm test' });
      f.reply(report);
      const accepted = await f.start('start:two', 'Run the tests and report.');
      await f.settle();

      const latest = await read({ fromEnd: true, role: 'assistant', textOnly: true, limit: 1 });
      expect(texts(latest)).toEqual([{ role: 'assistant', content: report }]);
      expect(latest.nextBefore).toEqual(expect.any(Number));
      // The page before it skips the tool call (no text) and finds the first answer.
      expect(texts(await read({ fromEnd: true, before: latest.nextBefore, role: 'assistant', textOnly: true, limit: 1 }))).toEqual([{ role: 'assistant', content: 'First answer.' }]);
      // From the instruction on: the instruction, then everything the turn did; nothing from before it.
      const since = await read({ offset: accepted.historyFrom, textOnly: true });
      expect(texts(since)).toEqual([{ role: 'user', content: 'Instruction from the project agent:\n\nRun the tests and report.' }, { role: 'assistant', content: report }]);
      // The report's source is the reply's own ordinal, so the call a cut note gives reads the whole reply.
      const replyOrdinal = latest.items[0]?.type === 'event' ? latest.items[0].event.ordinal : null;
      const source = f.reports[0]?.report.source;
      expect(source).toMatchObject({ ordinal: replyOrdinal, characters: report.length });
      expect(texts(await read({ offset: source?.ordinal, limit: 1, textOnly: true }))).toEqual([{ role: 'assistant', content: report }]);
      // So is the source the workspace publishes with its latest reply, which the board and status cut.
      expect(f.published.at(-1)?.lastReplySource).toMatchObject({ ordinal: replyOrdinal, characters: report.length });
    } finally { await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('an automation run reports its turn to the project\'s automations as it starts and once as it ends; no other turn does', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    try {
      f.reply('Audit clean.');
      await f.automate('automation:run-1', 'Run the audit.');
      await f.settle();
      const run = { projectId: f.identity.projectId, workspaceId: f.identity.workspaceId, requestId: 'automation:run-1' };
      expect(f.automationReports).toEqual([{ ...run, state: 'running' }, { ...run, state: 'ended', outcome: 'finished', text: 'Audit clean.' }]);
      // A retried submission delivers nothing new, and a person's turn is not an automation's.
      await f.automate('automation:run-1', 'Run the audit.');
      f.reply('Done with your edit.');
      await f.submit('person', 'Rename the bucket too.', 'device-1');
      await f.settle();
      expect(f.requests.filter(text => text === 'Run the audit.')).toHaveLength(1);
      expect(f.automationReports).toHaveLength(2);
      expect(f.reports).toEqual([]);
    } finally { await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('an automation instruction withdrawn while it waits reports its turn withdrawn, not failed, and never reaches the model', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    const held = Promise.withResolvers<void>();
    try {
      const earlier = f.reply('Earlier work done.', held.promise);
      await f.submit('earlier', 'Nightly cleanup.');
      await earlier.requested.promise;
      await f.automate('automation:run-2', 'Fix the failed checks.');
      expect(await cancelAutomationTurn(ctx.storage, f.runtime, 'automation:run-2')).toMatchObject({ state: 'withdrawn' });
      held.resolve();
      await f.settle();
      const run = { projectId: f.identity.projectId, workspaceId: f.identity.workspaceId, requestId: 'automation:run-2' };
      expect(f.automationReports).toEqual([{ ...run, state: 'ended', outcome: 'withdrawn', text: 'it was withdrawn before it started' }]);
      expect(f.requests).not.toContain('Fix the failed checks.');
    } finally { held.resolve(); await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('an automation message with no when steers the running turn at its next tool boundary, and that turn reports as its run', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    const tool = Promise.withResolvers<void>();
    try {
      const first = f.call('bash', { command: 'pnpm test' }, tool.promise);
      f.reply('Tests pass, and the audit is clean.');
      await f.submit('person', 'Run the tests.', 'device-1');
      await first.requested.promise;
      await f.automate('automation:steer', 'Run the audit.');
      tool.resolve();
      await f.settle();
      expect(f.requests).toEqual(['Run the tests.', 'Run the audit.']);
      const run = { projectId: f.identity.projectId, workspaceId: f.identity.workspaceId, requestId: 'automation:steer' };
      expect(f.automationReports).toEqual([{ ...run, state: 'running' }, { ...run, state: 'ended', outcome: 'finished', text: 'Tests pass, and the audit is clean.' }]);
    } finally { tool.resolve(); await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('an automation message queued with followUp waits for the running turn to end and runs its own turn', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    const tool = Promise.withResolvers<void>();
    try {
      const first = f.call('bash', { command: 'pnpm test' }, tool.promise);
      f.reply('Tests pass.');
      f.reply('Audit clean.');
      await f.submit('person', 'Run the tests.', 'device-1');
      await first.requested.promise;
      await f.automate('automation:queue', 'Run the audit.', 'followUp');
      tool.resolve();
      await f.settle();
      expect(f.requests).toEqual(['Run the tests.', 'Run the tests.', 'Run the audit.']);
      const run = { projectId: f.identity.projectId, workspaceId: f.identity.workspaceId, requestId: 'automation:queue' };
      expect(f.automationReports).toEqual([{ ...run, state: 'running' }, { ...run, state: 'ended', outcome: 'finished', text: 'Audit clean.' }]);
    } finally { tool.resolve(); await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('a turn the project agent starts runs at the effort its admission chose', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    try {
      f.reply('Plan drafted.');
      await f.start('start:effort', 'Draft the plan.');
      await f.settle();
      expect((await f.runtime.harness.snapshot(AgentDoc, f.root.id, BACKGROUND_CONTEXT))?.thinkingLevel).toBe('high');
    } finally { await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('a person prompting in the workspace ends the watch before the turn ends: nothing reports', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    const held = Promise.withResolvers<void>();
    const again = Promise.withResolvers<void>();
    try {
      const working = f.reply('Half the plan.', held.promise);
      await f.start('start:submit', 'Draft the plan.');
      await working.requested.promise;
      expect((await f.progress()).turn).toMatchObject({ requestId: 'start:submit', state: 'running' });
      f.reply('Taking your direction.');
      await f.submit('person', 'Stop, I will steer this.', 'device-1');
      expect((await f.progress()).turn).toBeNull();
      held.resolve();
      await f.settle();

      // The same through a session prompt, the browser's composer path.
      const busy = f.reply('Second plan, half done.', again.promise);
      await f.start('start:session', 'Draft another plan.');
      await busy.requested.promise;
      f.reply('Understood.');
      await f.runtime.session(undefined, { type: 'prompt', text: 'Let me drive.' }, false, 'device-2');
      again.resolve();
      await f.settle();
      expect(f.reports).toEqual([]);
    } finally { held.resolve(); again.resolve(); await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('an instruction queued behind a running turn reports its own turn, not the one it waited for', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    const held = Promise.withResolvers<void>();
    try {
      const earlier = f.reply('Earlier work done.', held.promise);
      await f.submit('earlier', 'Nightly cleanup.');
      await earlier.requested.promise;
      f.reply('Queued work done.');
      await f.start('start:queued', 'Then write the tests.');
      // Waiting behind the running turn: nothing to show yet, and the runtime is not opened for it.
      expect((await projectProgress(ctx.storage, unsupported)).turn).toMatchObject({ requestId: 'start:queued', state: 'queued', startedAt: null });
      held.resolve();
      await f.settle();
      expect(f.reports.map(({ report }) => [report.outcome, report.excerpt])).toEqual([['finished', 'Queued work done.']]);
    } finally { held.resolve(); await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('progress shows the running turn\'s newest messages; a question in it reports once as asked', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    const held = Promise.withResolvers<void>();
    try {
      f.call('find', { pattern: '*.md' });
      const asking = f.reply(ASK_BUCKET, held.promise);
      await f.start('start:progress', 'Move the uploads.');
      await asking.requested.promise;
      const progress = await f.progress();
      expect(progress.turn).toMatchObject({ requestId: 'start:progress', state: 'running', onDone: 'quiet' });
      expect(progress.turn?.startedAt).not.toBeNull();
      expect(progress.items).toEqual([
        { role: 'user', text: 'Instruction from the project agent:\n\nMove the uploads.' },
        { role: 'assistant', text: '[find {"pattern":"*.md"}]' },
        { role: 'tool', text: 'find: find ran' },
      ]);
      const reported = f.reported();
      held.resolve();
      await reported;
      expect(f.reports.map(({ report }) => [report.outcome, report.excerpt])).toEqual([['asked', 'Which bucket?']]);
      expect((await f.progress()).turn).toBeNull();
      // The person answering finishes the turn; it already reported.
      f.reply('Moved to uploads.');
      const [question] = await f.asked();
      if (!question) throw new Error('The ask left no open question');
      await f.runtime.answer({ ...f.identity, questionId: question.id, answer: [{ id: 'bucket', selectedOptions: ['uploads'], customInput: null }] }, { deviceId: 'device-1', canApprove: false, starter: brad });
      await f.settle();
      expect(f.reports).toHaveLength(1);
    } finally { held.resolve(); await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('the project agent answers an open ask for the person: the answer is the asking conversation\'s next input, and a closed question takes no other answer', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    try {
      const asking = f.reply(ASK_BUCKET);
      // The reply that asks ends the turn at once: the report is armed before the instruction goes in.
      const reported = f.reported();
      await f.start('start:ask', 'Move the uploads.');
      await asking.requested.promise;
      await reported;
      expect(f.reports.map(({ report }) => [report.outcome, report.excerpt])).toEqual([['asked', 'Which bucket?']]);
      const [question, ...others] = await f.asked();
      if (!question) throw new Error('The ask left no open question');
      expect(others).toEqual([]);
      expect(question).toEqual({ id: question.id, conversation: 'main', kind: 'ask', prompt: 'Which bucket?', choices: ['assets', 'uploads'], answerable: true, why: null });
      // An option the question does not offer is refused before anything is recorded.
      await expect(f.runtime.projectAnswer({ questionId: question.id, answers: [{ id: question.id, selectedOptions: ['archive'], customInput: null }], for: 'Brad', by: { by: 'project-agent' }, starter: brad })).rejects.toThrow('archive is not one of its choices: assets, uploads');
      f.reply('Moved to uploads.');
      const answers = [{ id: question.id, selectedOptions: ['uploads'], customInput: null }];
      expect(await f.runtime.projectAnswer({ questionId: question.id, answers, for: 'Brad', by: { by: 'project-agent' }, starter: brad })).toEqual({ delivered: true });
      await f.settle();
      const stored = (await f.runtime.harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT))?.items.find(item => item.id === question.id);
      expect(stored).toMatchObject({ answer: answers, answeredBy: { by: 'project-agent', for: 'Brad' } });
      expect(Number.isNaN(Date.parse(stored?.answeredBy?.at ?? ''))).toBe(false);
      const heard = (await f.root.context(BACKGROUND_CONTEXT)).messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(`The project agent answered your question (question ${question.id}) for Brad`));
      expect(heard).toBe(true);
      expect(await f.runtime.projectQuestions()).toEqual([]);
      // A retried delivery of the same answer is delivered; another answer is not.
      expect(await f.runtime.projectAnswer({ questionId: question.id, answers, for: 'Brad', by: { by: 'project-agent' }, starter: brad })).toEqual({ delivered: true });
      expect(await f.runtime.projectAnswer({ questionId: question.id, answers: [{ id: question.id, selectedOptions: ['assets'], customInput: null }], for: 'Brad', by: { by: 'project-agent' }, starter: brad })).toEqual({ delivered: false, reason: `Question ${question.id} is already answered (by the project agent); it takes no other answer.` });
    } finally { await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('the project agent\'s batch of answers posts one approval card and sends nothing; approved, each answer\'s outcome is reported, rejected, nothing is sent', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    try {
      const open = (id: string, prompt: string): ProjectQuestion => ({ id, conversation: 'main', kind: 'ask', prompt, choices: ['assets', 'uploads'], answerable: true, why: null });
      const workspaces: Record<string, { name: string; questions: ProjectQuestion[] }> = { 'ws-a': { name: 'Uploads', questions: [open('question:1', 'Which bucket?')] }, 'ws-b': { name: 'Docs', questions: [open('question:2', 'Where do the docs go?'), open('question:3', 'Keep the old page?')] } };
      const workspace = async (id: string) => { const found = workspaces[id]; if (!found) throw new Error(`Workspace ${id} is not a workspace in this project`); return found; };
      const answers = [{ workspaceId: 'ws-a', questionId: 'question:1', answer: 'uploads' }, { workspaceId: 'ws-b', questionId: 'question:2', answer: 'In the wiki' }, { workspaceId: 'ws-b', questionId: 'question:3', answer: ['assets'] }];
      // A question that is not open is refused before any card is posted.
      await expect(proposeProjectAnswers({ runtime: f.runtime, conversationId: String(f.root.id), attemptId: 'attempt-0', by: { by: 'project-agent' }, answers: [{ workspaceId: 'ws-a', questionId: 'question:9', answer: 'uploads' }], workspace })).rejects.toThrow('Question question:9 is not open in workspace Uploads');
      const posted = await proposeProjectAnswers({ runtime: f.runtime, conversationId: String(f.root.id), attemptId: 'attempt-1', by: { by: 'project-agent' }, answers, workspace });
      const card = (await f.runtime.harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT))?.items.find(item => item.id === posted.questionId);
      expect(card).toMatchObject({ kind: 'approval', answer: null, conversationId: String(f.root.id), tool: { name: 'space_workspace' } });
      expect(card?.prompt).toContain('The project agent asks to answer these 3 questions for you:\n1. Uploads: Which bucket?\n   Answer: uploads');
      expect(card?.prompt).toContain('2. Docs: Where do the docs go?\n   Answer: In the wiki');
      const delivered: { workspaceId: string; questionId: string; answers: unknown; for: string; by: unknown }[] = [];
      const settle = (approved: boolean) => settleProjectAnswers({ questionId: posted.questionId, card: card?.tool?.args, decision: { approved, note: null }, person: 'Brad', async deliver(to, answer) {
        delivered.push({ workspaceId: to.id, ...answer });
        if (answer.questionId === 'question:2') return { delivered: false, reason: 'Question question:2 is closed (the person dismissed it), so it can no longer be answered.' };
        if (answer.questionId === 'question:3') throw new Error('Workspace ws-b did not respond');
        return { delivered: true };
      } });
      const rejected = await settle(false);
      expect(delivered).toEqual([]);
      expect(rejected).toBe(`The user rejected your proposed answers (question ${posted.questionId}); nothing was sent.`);
      const outcome = await settle(true);
      expect(delivered).toEqual([
        { workspaceId: 'ws-a', questionId: 'question:1', answers: [{ id: 'question:1', selectedOptions: ['uploads'], customInput: null }], for: 'Brad', by: { by: 'project-agent' } },
        { workspaceId: 'ws-b', questionId: 'question:2', answers: [{ id: 'question:2', selectedOptions: [], customInput: 'In the wiki' }], for: 'Brad', by: { by: 'project-agent' } },
        { workspaceId: 'ws-b', questionId: 'question:3', answers: [{ id: 'question:3', selectedOptions: ['assets'], customInput: null }], for: 'Brad', by: { by: 'project-agent' } },
      ]);
      expect(outcome).toContain('- Uploads (ws-a), question question:1: delivered');
      expect(outcome).toContain('- Docs (ws-b), question question:2: not delivered, the question had already closed.');
      expect(outcome).toContain('- Docs (ws-b), question question:3: failed: Workspace ws-b did not respond');
    } finally { await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('plan, tool and lifecycle approvals and take-over requests are listed as a person\'s, and answering them is refused without changing them', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    try {
      const conversationId = String(f.root.id);
      const takeover: RuntimeTakeoverQuestion = { source: 'cloud', pairingId: null, browser: 'Cloud browser', groupId: '0b6a4c1e-2f3d-4a5b-8c7d-9e0f1a2b3c4d', targetId: 'tab', url: 'https://shop.test/checkout', title: 'Checkout', holder: 'agent', callId: 'call', askedAt: '2026-11-07T10:00:00.000Z' };
      await f.runtime.harness.commit(async tx => {
        (await tx.doc(QuestionsDoc)).items.push(
          { id: 'plan', conversationId, kind: 'approval', prompt: 'Approve the plan?', choices: [], answer: null },
          { id: 'machine', conversationId, kind: 'approval', prompt: 'Attach Desktop?', choices: ['Approve', 'Reject'], answer: null, tool: { name: 'machines', args: { op: 'attach', machine: 'desktop' } } },
          { id: 'scripts', conversationId, kind: 'lifecycle-approval', prompt: 'Run setup?', choices: ['project', 'workspace', 'not-now'], answer: null },
          { id: 'tab', conversationId, kind: 'takeover', prompt: 'Sign in for me.', choices: ['Take over', 'Not now'], answer: null, takeover },
        );
      }, BACKGROUND_CONTEXT);
      const listed = await f.runtime.projectQuestions();
      expect(listed.map(question => [question.id, question.kind, question.answerable])).toEqual([['plan', 'plan-approval', false], ['machine', 'tool-approval', false], ['scripts', 'lifecycle-approval', false], ['tab', 'takeover', false]]);
      expect(listed.every(question => question.why?.startsWith('A person'))).toBe(true);
      for (const { id, choice, kind } of [{ id: 'plan', choice: 'Approve', kind: 'plan-approval' }, { id: 'machine', choice: 'Approve', kind: 'tool-approval' }, { id: 'scripts', choice: 'project', kind: 'lifecycle-approval' }, { id: 'tab', choice: 'Not now', kind: 'takeover' }]) {
        await expect(f.runtime.projectAnswer({ questionId: id, answers: [{ id, selectedOptions: [choice], customInput: null }], for: 'Brad', by: { by: 'project-agent' }, starter: brad })).rejects.toThrow(`Question ${id} is a ${kind}, not a plain question`);
      }
      const items = (await f.runtime.harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT))?.items ?? [];
      expect(items.map(item => [item.id, item.answer, item.answeredBy])).toEqual([['plan', null, undefined], ['machine', null, undefined], ['scripts', null, undefined], ['tab', null, undefined]]);
    } finally { await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('a wake report starts the project agent\'s turn with a workspace event from its own alarm, not inside the report call; a quiet one does not', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    try {
      const report: WorkspaceTurnReport = { projectId: 'watch-project', workspaceId: 'feat-33', name: 'FEAT-33', requestId: 'start:a', outcome: 'finished', excerpt: 'Plan drafted.', source: { conversationId: '1', ordinal: 2048, characters: 13 } };
      await f.runtime.workspaceReport(report, 'quiet');
      // A question names the workspace's id, which the project agent's questions and answer take.
      await f.runtime.workspaceReport({ ...report, requestId: 'start:asked', outcome: 'asked', excerpt: 'Which bucket?', source: null }, 'quiet');
      // A reply longer than the report keeps says how long it is and where the whole is, even when its kept part fits.
      await f.runtime.workspaceReport({ ...report, requestId: 'start:long', excerpt: 'r'.repeat(280), source: { conversationId: '1', ordinal: 13_498_368, characters: 4_000 } }, 'quiet');
      await f.settle();
      expect(f.requests).toEqual([]);
      const context = (await f.root.context(BACKGROUND_CONTEXT)).messages.map(message => message.role === 'user' ? message.content : null);
      expect(context).toContain('Workspace FEAT-33 finished: "Plan drafted."');
      expect(context).toContain('Workspace FEAT-33 asked: "Which bucket?" (space_workspace questions, workspaceId feat-33, lists it.)');
      expect(context).toContain(`Workspace FEAT-33 finished: "${'r'.repeat(280)}…" (280 of 4,000 characters; whole: tools.history_read({ workspaceId: "feat-33", conversationId: "1", offset: 13498368, limit: 1, textOnly: true }))`);

      const answered = f.reply('I will review FEAT-33 next.');
      const before = Date.now();
      await f.runtime.workspaceReport({ ...report, requestId: 'start:b', outcome: 'failed', excerpt: 'Model request failed', source: null }, 'wake');
      await f.settle();
      // The report call starts no turn: it asks the object's alarm for one now, which starts it in a request of its own.
      expect(f.requests).toEqual([]);
      expect(f.wakes.some(at => at >= before && at <= Date.now())).toBe(true);
      await f.runtime.wake();
      await answered.requested.promise;
      await f.settle();
      expect(f.requests).toEqual(['<gitspace-event kind="workspace" source="FEAT-33">\nWorkspace FEAT-33 failed: "Model request failed"\n</gitspace-event>']);
    } finally { await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('a stack head\'s instruction reports to the head, quiet or wake, steered or queued; a newer instruction from the project agent replaces its watch', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    const held = Promise.withResolvers<void>();
    try {
      f.reply('Ledger synced.');
      await f.start('start:head-quiet', 'Sync onto Billing export.', 'quiet', 'steer', 'billing');
      await f.settle();
      f.reply('Ledger rebased.');
      await f.start('start:head-wake', 'Rebase again.', 'wake', 'followUp', 'billing');
      await f.settle();
      expect(f.requests).toEqual(['Instruction from Billing export, the head of your stack:\n\nSync onto Billing export.', 'Instruction from Billing export, the head of your stack:\n\nRebase again.']);
      expect(f.reports.map(({ report, onDone, to }) => [report.requestId, report.excerpt, onDone, to])).toEqual([['start:head-quiet', 'Ledger synced.', 'quiet', 'billing'], ['start:head-wake', 'Ledger rebased.', 'wake', 'billing']]);

      // Both wait behind a running turn; the project agent's instruction, the newer one, is the one watched.
      const earlier = f.reply('Earlier work done.', held.promise);
      await f.submit('earlier', 'Nightly cleanup.');
      await earlier.requested.promise;
      f.reply('Queued work done.');
      f.reply('Queued work done.');
      await f.start('start:head-queued', 'Sync later.', 'quiet', 'followUp', 'billing');
      await f.start('start:project-queued', 'Then report.', 'quiet', 'followUp');
      held.resolve();
      await f.settle();
      expect(f.reports.slice(2).map(({ report, to }) => [report.requestId, to])).toEqual([['start:project-queued', f.identity.projectId]]);
    } finally { held.resolve(); await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('a stack\'s head answers a member\'s plain question through its own approval card: the card, the answer and the asking agent say the head answered', async () => {
  await runInDurableObject(room(), async (_instance, ctx) => {
    const f = await watchFixture(ctx);
    const head: AskAnswerSource = { by: 'stack-head', workspaceId: 'billing', name: 'Billing export' };
    try {
      const asking = f.reply(ASK_BUCKET);
      const reported = f.reported();
      await f.start('start:ask', 'Move the uploads.', 'quiet', 'steer', 'billing');
      await asking.requested.promise;
      await reported;
      const [question] = await f.asked();
      if (!question) throw new Error('The ask left no open question');
      // This runtime plays both the member that asked and the head's conversation the card is posted in.
      const posted = await proposeProjectAnswers({ runtime: f.runtime, conversationId: String(f.root.id), attemptId: 'attempt-head', by: head, answers: [{ workspaceId: 'ledger', questionId: question.id, answer: 'uploads' }], workspace: async () => ({ name: 'Ledger', questions: await f.runtime.projectQuestions() }) });
      const card = (await f.runtime.harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT))?.items.find(item => item.id === posted.questionId);
      expect(card?.prompt).toMatch(/^Billing export \(stack head\) asks to answer this question for you:\n1\. Ledger: Which bucket\?\n {3}Answer: uploads\n/u);
      f.reply('Moved to uploads.');
      const outcome = await settleProjectAnswers({ questionId: posted.questionId, card: card?.tool?.args, decision: { approved: true, note: null }, person: 'Brad', deliver: (_workspace, answer) => f.runtime.projectAnswer({ ...answer, starter: brad }) });
      expect(outcome).toBe(`The user approved your proposed answers (question ${posted.questionId}); each went to its workspace as answered by Billing export (stack head) for Brad:\n- Ledger (ledger), question ${question.id}: delivered`);
      await f.settle();
      const stored = (await f.runtime.harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT))?.items.find(item => item.id === question.id);
      expect(stored?.answeredBy).toEqual({ by: 'stack-head', workspaceId: 'billing', name: 'Billing export', at: expect.any(String), for: 'Brad' });
      const heard = (await f.root.context(BACKGROUND_CONTEXT)).messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(`Billing export, the head of your stack, answered your question (question ${question.id}) for Brad`));
      expect(heard).toBe(true);
      // A retry from the head is delivered; the same answer from the project agent is another answerer's, and refused.
      const answers = [{ id: question.id, selectedOptions: ['uploads'], customInput: null }];
      expect(await f.runtime.projectAnswer({ questionId: question.id, answers, for: 'Brad', by: head, starter: brad })).toEqual({ delivered: true });
      expect(await f.runtime.projectAnswer({ questionId: question.id, answers, for: 'Brad', by: { by: 'project-agent' }, starter: brad })).toEqual({ delivered: false, reason: `Question ${question.id} is already answered (by Billing export (stack head)); it takes no other answer.` });
    } finally { await f.runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});
