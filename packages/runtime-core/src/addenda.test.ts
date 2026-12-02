import { expect, test } from 'vitest';
import { MemoryStorage } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createAssistantMessageEventStream, createModels, type Api, type AssistantMessage, type Context, type Model } from '@earendil-works/pi-ai';
import { RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import { createRuntimeHarness } from './harness.js';
import { addendaAfterCompaction, addendaForRequest, ContextAddendaDoc, type Addendum } from './addenda.js';

const model: Model<Api> = { id: 'addenda', name: 'Addenda', provider: 'test', api: 'test', baseUrl: 'https://invalid.test', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 4096 };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const unused = async (): Promise<never> => { throw new Error('Unexpected service'); };
const reply = (text: string): AssistantMessage => ({ role: 'assistant', content: [{ type: 'text', text }], api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', timestamp: Date.now(), usage });
/** How many times `text` appears in what a request sent. */
const count = (request: Context, text: string) => JSON.stringify(request.messages).split(text).length - 1;

/** A workspace whose one addendum source returns `current` (the keys of a phase and a notice, say). */
async function fixture() {
  const requests: Context[] = [];
  const current: Addendum[] = [{ key: 'phase', version: 'code', text: 'Phase · Code.' }];
  const sources = [{ name: 'proof', read: async () => current }];
  const models = Object.assign(createModels(), { getModel: () => model,
    async completeSimple() { return reply('Handoff: the person is baking.'); },
    streamSimple(_model: Model<Api>, request: Context) {
      requests.push(request);
      const answer = reply('Done.');
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'done', reason: 'stop', message: answer });
      stream.end(answer);
      return stream;
    } });
  const runtime = await createRuntimeHarness({
    identity: RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId: 'workspace' }), storage: new MemoryStorage(), models, model: { provider: 'test', modelId: model.id },
    tools: { images: { store: async image => image, load: async image => image }, invoke: unused, prepareBrowser: unused, takeoverTab: unused, lifecycleApproval: async () => null, instructions: async () => 'Bake.', preflight: async () => {}, results: { put: unused, text: unused }, addenda: sources },
    operations: { execute: unused, reconcile: async () => null, cancel: unused, jobScope: () => ({ projectId: 'project', workspaceId: 'workspace' }), controlJob: unused, observeProcess: unused, stopProcess: unused, wakeAt: async () => {} },
    retainedRules: { loadRules: async () => [] }, editTool: () => 'edit',
    onReport: error => { throw error; }, admitInference: unused, bindInferenceConversation: async () => {}, refuseRequest: (_signal, reason) => { throw new Error(reason); },
    unfinished: { begin: () => 0, end: () => {} },
  });
  let turns = 0;
  const turn = async (padding = '') => {
    await runtime.root.submit({ type: 'input', content: `Request ${++turns}${padding}`, requestId: `turn-${turns}` }, context);
    await runtime.root.waitForIdle(context);
    return requests.at(-1)!;
  };
  return { ...runtime, current, sources, requests, turn };
}

test('an addendum is added once per key, after the request\'s message, and later requests carry it at the same place', async () => {
  const f = await fixture();
  try {
    const first = await f.turn();
    expect(first.messages.at(-1)).toMatchObject({ role: 'user', content: 'Phase · Code.' });
    const second = await f.turn();
    expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);
    expect(count(second, 'Phase · Code.')).toBe(1);
  } finally { await f.harness.close(context); }
}, 20_000);

test('a new version of a key is added again; an unchanged key is not', async () => {
  const f = await fixture();
  try {
    await f.turn();
    f.current.push({ key: 'notice', version: '1', text: 'Notice · ovens on.' });
    f.current[0] = { key: 'phase', version: 'review', text: 'Phase · Review.' };
    const changed = await f.turn();
    expect(changed.messages.at(-1)).toMatchObject({ role: 'user', content: 'Phase · Review.\n\nNotice · ovens on.' });
    const after = await f.turn();
    expect(count(after, 'Phase · Review.')).toBe(1);
    expect(count(after, 'Notice · ovens on.')).toBe(1);
    expect(count(after, 'Phase · Code.')).toBe(1);
  } finally { await f.harness.close(context); }
}, 20_000);

test('after a compaction the current set is at the top of the new history, once; one the kept entries still hold is not repeated', async () => {
  const f = await fixture();
  try {
    await f.turn();
    // Later turns large enough that the compaction summarizes the first turn's addendum away.
    for (let index = 0; index < 4; index++) await f.turn(` ${'flour '.repeat(12_000)}`);
    await f.root.compact(undefined, context);
    await f.root.waitForIdle(context);
    const next = await f.turn();
    // The summary, the new history's first message, ends with the set; the request adds nothing again.
    const summary = JSON.stringify(next.messages.find(message => message.role !== 'system'));
    expect(summary).toContain('Handoff: the person is baking.');
    expect(summary).toContain('Phase · Code.');
    expect(count(next, 'Phase · Code.')).toBe(1);
    expect((await f.harness.snapshot(ContextAddendaDoc, f.root.id, context))?.told).toEqual({ phase: 'code' });

    // A notice added in the kept entries stays where it is: the next compaction does not add it to the summary.
    f.current.push({ key: 'notice', version: '1', text: 'Notice · ovens on.' });
    await f.turn();
    await f.root.compact(undefined, context);
    await f.root.waitForIdle(context);
    const kept = await f.turn();
    expect(count(kept, 'Notice · ovens on.')).toBe(1);
    expect(count(kept, 'Phase · Code.')).toBe(1);
  } finally { await f.harness.close(context); }
}, 20_000);

test('a child conversation keeps its own record of what it was told', async () => {
  const f = await fixture();
  try {
    await f.turn();
    const child = await f.harness.commit(async tx => (await tx.createConversation({ ownership: { kind: 'ownerless' } })).id, context);
    const input = { conversationId: String(child), child: true, shown: {} };
    const told = await addendaForRequest(f.harness, child, f.sources, input, context);
    expect(told?.content).toBe('Phase · Code.');
    expect(await addendaForRequest(f.harness, child, f.sources, input, context)).toBeNull();
    expect((await f.harness.snapshot(ContextAddendaDoc, child, context))?.told).toEqual({ phase: 'code' });
    expect((await f.harness.snapshot(ContextAddendaDoc, f.root.id, context))?.told).toEqual({ phase: 'code' });
  } finally { await f.harness.close(context); }
}, 20_000);

test('an addendum that would take the summary past its byte limit is left for the next request', async () => {
  const f = await fixture();
  try {
    await f.turn();
    const input = { conversationId: String(f.root.id), child: false, shown: {} };
    const summary = 'Handoff.';
    // Room for the summary and nothing more.
    expect(await addendaAfterCompaction(f.harness, f.root.id, summary, f.sources, input, Number.MAX_SAFE_INTEGER, JSON.stringify(summary).length + 4, context)).toBe(summary);
    expect((await f.harness.snapshot(ContextAddendaDoc, f.root.id, context))?.told).toEqual({});
    expect((await addendaForRequest(f.harness, f.root.id, f.sources, input, context))?.content).toBe('Phase · Code.');
  } finally { await f.harness.close(context); }
}, 20_000);
