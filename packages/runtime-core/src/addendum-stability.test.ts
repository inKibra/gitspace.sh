import { expect, test } from 'vitest';
import { MemoryStorage } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createAssistantMessageEventStream, createModels, type Api, type AssistantMessage, type Context, type Model } from '@earendil-works/pi-ai';
import { RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import { createRuntimeHarness } from './harness.js';
import { parseRetainedRule } from './retained-rules.js';

const model: Model<Api> = { id: 'stable', name: 'Stable', provider: 'test', api: 'test', baseUrl: 'https://invalid.test', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 4096 };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const unused = async (): Promise<never> => { throw new Error('Unexpected service'); };
/** The system instructions a request carried: its system prompt and every system message, as pi sends them. */
const system = (request: Context) => JSON.stringify([request.systemPrompt, request.messages.filter(message => String(message.role) === 'system')]);

/** A workspace whose instructions come from `source`: the repository's commit and the Environment revision change
 * whenever a test changes them, as an agent's commit or a Lead's save would. `builds` counts project builds, `reads`
 * repository reads; the first `failures` repository reads fail. */
async function fixture(storage = new MemoryStorage(), source = { commit: 'c1', revision: 1, failures: 0, builds: 0, reads: 0 }) {
  const requests: Context[] = [];
  const reports: unknown[] = [];
  const models = Object.assign(createModels(), { getModel: () => model,
    streamSimple(_model: Model<Api>, request: Context) {
      requests.push(request);
      const answer: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', timestamp: Date.now(), usage };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'done', reason: 'stop', message: answer });
      stream.end(answer);
      return stream;
    } });
  const runtime = await createRuntimeHarness({
    identity: RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId: 'workspace' }), storage, models, model: { provider: 'test', modelId: model.id },
    tools: { images: { store: async image => image, load: async image => image }, invoke: unused, prepareBrowser: unused, takeoverTab: unused, lifecycleApproval: async () => null, preflight: async () => {}, results: { put: unused, text: unused },
      async instructions() {
        source.builds++;
        return `Project instructions (Environment revision ${source.revision}):\nBake.`;
      },
      async repositoryInstructions() {
        source.reads++;
        if (source.failures > 0) { source.failures--; throw new Error('Repository not found'); }
        return `AGENTS.md at ${source.commit}`;
      } },
    operations: { execute: unused, reconcile: async () => null, cancel: unused, jobScope: () => ({ projectId: 'project', workspaceId: 'workspace' }), controlJob: unused, observeProcess: unused, stopProcess: unused, wakeAt: async () => {} },
    retainedRules: { loadRules: async () => [parseRetainedRule('.agents/rules/oven.md', `---\nalwaysApply: true\n---\nPreheat at ${source.commit}.`)] }, editTool: () => 'edit',
    onReport: error => { reports.push(error); }, admitInference: unused, bindInferenceConversation: async () => {}, refuseRequest: unused,
    unfinished: { begin: () => 0, end: () => {} },
  });
  let turns = 0;
  const turn = async () => {
    await runtime.root.submit({ type: 'input', content: `Request ${++turns}`, requestId: `turn-${turns}-${crypto.randomUUID()}` }, context);
    await runtime.root.waitForIdle(context);
    return requests.at(-1)!;
  };
  return { ...runtime, storage, source, requests, reports, turn };
}

test('every request\'s system instructions equal the first while the repository commit and the Environment revision change, and are built once', async () => {
  const f = await fixture();
  try {
    const first = await f.turn();
    expect(system(first)).toContain('AGENTS.md at c1');
    expect(system(first)).toContain('Preheat at c1.');
    for (let index = 2; index <= 5; index++) {
      f.source.commit = `c${index}`;
      f.source.revision = index;
      expect(system(await f.turn())).toBe(system(first));
    }
    expect([f.source.builds, f.source.reads]).toEqual([1, 1]);
  } finally { await f.harness.close(context); }
}, 20_000);

test('a restarted workspace object shows the conversation the same instructions without building them again', async () => {
  const f = await fixture();
  const first = await f.turn();
  // The object resets: a new harness opens on the same storage, as after an eviction.
  f.source.commit = 'c2';
  f.source.revision = 2;
  const reopened = await fixture(f.storage, f.source);
  try {
    expect(system(await reopened.turn())).toBe(system(first));
    expect([f.source.builds, f.source.reads]).toEqual([1, 1]);
  } finally { await reopened.harness.close(context); }
}, 20_000);

test('a failed repository read leaves its section out while the project section stays, and the next request adds it once', async () => {
  const f = await fixture(undefined, { commit: 'c1', revision: 1, failures: 1, builds: 0, reads: 0 });
  try {
    const failed = await f.turn();
    expect(system(failed)).not.toContain('repository-instructions');
    expect(system(failed)).toContain('Environment revision 1');
    expect(f.reports).toHaveLength(1);
    const built = await f.turn();
    expect(system(built)).toContain('AGENTS.md at c1');
    f.source.commit = 'c2';
    expect(system(await f.turn())).toBe(system(built));
    expect([f.source.builds, f.source.reads]).toEqual([1, 2]);
  } finally { await f.harness.close(context); }
}, 20_000);
