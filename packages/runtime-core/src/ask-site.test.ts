import { expect, test } from 'vitest';
import { MemoryStorage } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createAssistantMessageEventStream, createModels, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import { RuntimeIdentitySchema, SITE_CHOICES, SITE_OPENED, type RuntimeSiteQuestion } from '@gitspace/protocol-runtime';
import { createRuntimeHarness } from './harness.js';
import { QuestionsDoc } from './documents.js';

const model: Model<Api> = { id: 'site', name: 'Site', provider: 'test', api: 'test', baseUrl: 'https://invalid.test', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1000 };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const unused = async (): Promise<never> => { throw new Error('Unexpected service'); };
const asked = { url: 'https://orders.example/today', level: 'read', reason: 'To check that the supplier accepted the order.' };

/** A workspace whose model asks for a site once and then answers "Done.". */
async function open(answer: () => Promise<RuntimeSiteQuestion>) {
  const requests: string[] = [];
  const models = Object.assign(createModels(), { getModel: () => model, streamSimple(_model: Model<Api>, request: { messages: unknown[] }) {
    const text = JSON.stringify(request.messages), ask = !text.includes('"role":"toolResult"');
    const reply: AssistantMessage = { role: 'assistant', content: ask ? [{ type: 'toolCall', id: 'site-call', name: 'ask_site', arguments: asked }] : [{ type: 'text', text: 'Done.' }], api: model.api, provider: model.provider, model: model.id, stopReason: ask ? 'toolUse' : 'stop', usage, timestamp: Date.now() };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'done', reason: ask ? 'toolUse' : 'stop', message: reply }); stream.end(reply);
    requests.push(text);
    return stream;
  } });
  const runtime = await createRuntimeHarness({
    identity: RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId: 'workspace' }), storage: new MemoryStorage(), models, model: { provider: 'test', modelId: model.id },
    tools: { images: { store: async image => image, load: async image => image }, results: { put: unused, text: unused }, invoke: unused, prepareBrowser: unused, takeoverTab: unused, askSite: answer, lifecycleApproval: async () => null, instructions: async () => '', preflight: async () => {} },
    operations: { execute: unused, reconcile: async () => null, cancel: unused, jobScope: () => ({ projectId: 'project', workspaceId: 'workspace' }), controlJob: unused, observeProcess: unused, stopProcess: unused, wakeAt: async () => {} },
    retainedRules: { loadRules: async () => [] }, editTool: () => 'edit',
    onReport: () => {}, admitInference: async () => ({ provider: 'test', modelId: model.id }), bindInferenceConversation: async () => {},
    refuseRequest: unused, unfinished: { begin: () => 0, end: () => {} },
  });
  await runtime.root.submit({ type: 'input', requestId: 'check', content: 'Did the flour order arrive?' }, context);
  await runtime.root.waitForIdle(context);
  const questions = async () => (await runtime.harness.snapshot(QuestionsDoc, context))?.items ?? [];
  return { ...runtime, requests, questions };
}

test('ask_site posts a question that names the site and ends the turn; its answer is the agent’s next message', async () => {
  const site: RuntimeSiteQuestion = { host: 'orders.example', level: 'read', reason: asked.reason, callId: 'site-call', browser: 'Work laptop', owner: { principalId: 'sam', name: 'Sam' } };
  const f = await open(async () => site);
  try {
    expect(f.requests).toHaveLength(1);
    const [question] = await f.questions();
    // Anywhere but on its card it offers only what opens nothing.
    expect(question).toMatchObject({ kind: 'ask', site, choices: Object.values(SITE_CHOICES), answer: null });
    await f.lifecycle.closeQuestion(question?.id ?? '', null, async () => ({ closure: { answer: [SITE_OPENED], text: 'orders.example is open to you now.' }, value: undefined }));
    await f.root.waitForIdle(context);
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1]).toContain('orders.example is open to you now.');
  } finally { await f.harness.close(context); }
});

test('a site that is open already is refused at once: nobody is asked', async () => {
  const f = await open(async () => { throw new Error('orders.example is open to you already'); });
  try {
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1]).toContain('orders.example is open to you already');
    expect(await f.questions()).toEqual([]);
  } finally { await f.harness.close(context); }
});
