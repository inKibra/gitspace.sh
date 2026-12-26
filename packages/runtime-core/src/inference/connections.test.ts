import { createAssistantMessageEventStream, createModels, type Api, type AssistantMessage, type Model, type Provider } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import { connectionProviders, harnessModels } from './connections.js';

const model: Model<Api> = { provider: 'anthropic', id: 'claude-test', name: 'Claude Test', api: 'anthropic-messages', baseUrl: 'https://example.invalid', reasoning: false, input: ['text'], contextWindow: 8192, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

it('shows a conversation one model by its company\'s name, and sends each request to the provider it was admitted at', async () => {
  const reached: string[] = [];
  const answer = (at: string) => (asked: Model<Api>) => {
    reached.push(at);
    const message: AssistantMessage = { role: 'assistant', content: [], api: asked.api, provider: asked.provider, model: asked.id, stopReason: 'stop', timestamp: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'done', reason: 'stop', message });
    stream.end();
    return stream;
  };
  const source: Provider = {
    id: 'anthropic', name: 'Anthropic', getModels: () => [model], stream: answer('source'), streamSimple: answer('source'),
    auth: { apiKey: { name: 'Local fake', resolve: async () => ({ auth: { apiKey: 'unused' }, source: 'test' }) } },
  };
  const providers = connectionProviders([source]);
  expect(providers.map(({ id }) => id).sort()).toEqual(['anthropic', 'claude-subscription']);
  const models = createModels();
  for (const provider of providers) models.setProvider({ ...provider, stream: answer(provider.id), streamSimple: answer(provider.id) });

  for (const provider of ['anthropic', 'claude-subscription']) {
    const seen = harnessModels(models, { provider, id: model.id });
    expect(seen.getModels().map(row => `${row.provider}/${row.id}`)).toEqual(['anthropic/claude-test']);
    expect(seen.getProviders().map(({ id }) => id)).toEqual(['anthropic']);
    await seen.completeSimple(model, { messages: [] });
  }
  expect(reached).toEqual(['anthropic', 'claude-subscription']);
});
