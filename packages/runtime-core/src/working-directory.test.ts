import { expect, test } from 'vitest';
import { MemoryStorage } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createAssistantMessageEventStream, createModels, type Api, type AssistantMessage, type Context, type Model } from '@earendil-works/pi-ai';
import { RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import { createRuntimeHarness } from './harness.js';
import { resolveCwd } from './working-directory.js';

const model: Model<Api> = { id: 'sized', name: 'Sized', provider: 'test', api: 'test', baseUrl: 'https://invalid.test', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16_384, maxTokens: 4096 };
const unused = async (): Promise<never> => { throw new Error('Unexpected service'); };
const NUDGE = 'The context is large';
const count = (request: Context, text: string) => JSON.stringify(request.messages).split(text).length - 1;

/** A workspace whose model reports `tokens.next` as each reply's context size. */
async function fixture() {
  const requests: Context[] = [];
  const tokens = { next: 0 };
  const reply = (text: string): AssistantMessage => ({ role: 'assistant', content: [{ type: 'text', text }], api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', timestamp: Date.now(), usage: { input: tokens.next, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens.next, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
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
    // No compaction of its own below 15,360 tokens; the test's keeps only the latest turn.
    settings: { compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 1, backgroundTokens: 0 } },
    tools: { images: { store: async image => image, load: async image => image }, invoke: unused, prepareBrowser: unused, takeoverTab: unused, lifecycleApproval: async () => null, instructions: async () => 'Bake.', preflight: async () => {}, results: { put: unused, text: unused } },
    operations: { execute: unused, reconcile: async () => null, cancel: unused, jobScope: () => ({ projectId: 'project', workspaceId: 'workspace' }), controlJob: unused, observeProcess: unused, stopProcess: unused, wakeAt: async () => {} },
    retainedRules: { loadRules: async () => [] }, editTool: () => 'edit',
    onReport: error => { throw error; }, admitInference: unused, bindInferenceConversation: async () => {}, refuseRequest: (_signal, reason) => { throw new Error(reason); },
    unfinished: { begin: () => 0, end: () => {} },
  });
  let turns = 0;
  const turn = async () => {
    await runtime.root.submit({ type: 'input', content: `Request ${++turns}`, requestId: `turn-${turns}` }, context);
    await runtime.root.waitForIdle(context);
    return requests.at(-1)!;
  };
  return { ...runtime, tokens, turn };
}

test('the size nudge comes once past 60% of the window, not twice, and again once a compaction summarized it away', async () => {
  const f = await fixture();
  try {
    f.tokens.next = 9_000;
    expect(count(await f.turn(), NUDGE)).toBe(0);
    f.tokens.next = 10_000;
    expect(count(await f.turn(), NUDGE)).toBe(0);
    f.tokens.next = 1_000;
    const nudged = await f.turn();
    expect(count(nudged, NUDGE)).toBe(1);
    expect(JSON.stringify(nudged.messages)).toContain('61% of the model');
    expect(count(await f.turn(), NUDGE)).toBe(1);
    await f.root.compact(undefined, context);
    await f.root.waitForIdle(context);
    f.tokens.next = 10_000;
    expect(count(await f.turn(), NUDGE)).toBe(0);
    expect(count(await f.turn(), NUDGE)).toBe(1);
  } finally { await f.harness.close(context); }
}, 20_000);

test('a working directory resolves from the current one, inside the workspace or /tmp', () => {
  expect(resolveCwd('app/src', null)).toBe('app/src');
  expect(resolveCwd('..', 'app/src')).toBe('app');
  expect(resolveCwd('../lib', 'app')).toBe('lib');
  expect(resolveCwd('..', 'app')).toBeNull();
  expect(resolveCwd('/tmp/x', 'app')).toBe('/tmp/x');
  expect(resolveCwd('y', '/tmp/x')).toBe('/tmp/x/y');
  expect(() => resolveCwd('../..', 'app')).toThrow('leaves the workspace');
  expect(() => resolveCwd('/etc', null)).toThrow('outside the workspace and /tmp');
  expect(() => resolveCwd('../..', '/tmp/x')).toThrow('outside the workspace and /tmp');
  expect(() => resolveCwd('app/.git', null)).toThrow('.git');
});
