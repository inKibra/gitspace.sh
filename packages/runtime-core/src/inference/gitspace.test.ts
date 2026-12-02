import { expect, it } from 'vitest';
import type { Api, Model } from '@earendil-works/pi-ai';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { GITSPACE_MARKUP } from '@gitspace/protocol/credits';
import { createAttemptRunner, inferenceProviderSource, publishedProviderSource, type AttemptEvent } from './attempts';
import { GITSPACE_MODELS, gitspaceProvider } from './gitspace';

const piRows = builtinProviders().find(provider => provider.id === 'cloudflare-ai-gateway')!.getModels();
const rows = gitspaceProvider(builtinProviders()).getModels();
const close = (actual: number, expected: number) => expect(actual).toBeCloseTo(expected, 9);

it('offers each listed gateway model as a gitspace row on the AI binding\'s route, at pi\'s price × 1.10', () => {
  expect(rows.map(row => row.id)).toEqual([...GITSPACE_MODELS]);
  for (const row of rows) {
    const pi = piRows.find(candidate => candidate.id === row.id)!;
    const upstream = pi.baseUrl.split('/').at(-1);
    expect(row).toMatchObject({ provider: 'gitspace', api: pi.api, contextWindow: pi.contextWindow, baseUrl: `https://workers-binding.ai/ai-gateway/gateways/{CLOUDFLARE_GATEWAY_ID}/${upstream}` });
    for (const rate of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) close(row.cost[rate], pi.cost[rate] * GITSPACE_MARKUP);
    expect(row.cost.tiers?.length ?? 0).toBe(pi.cost.tiers?.length ?? 0);
    for (const [index, tier] of (row.cost.tiers ?? []).entries()) {
      const piTier = pi.cost.tiers![index]!;
      expect(tier.inputTokensAbove).toBe(piTier.inputTokensAbove);
      for (const rate of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) close(tier[rate], piTier[rate] * GITSPACE_MARKUP);
    }
  }
  // Anthropic, OpenAI and Workers AI upstreams, each on its own API.
  expect(new Set(rows.map(row => row.baseUrl.split('/').at(-1)))).toEqual(new Set(['anthropic', 'openai', 'compat']));
  close(rows.find(row => row.id === 'claude-opus-5-5')!.cost.input, 4.4);
});

it('is one provider in both sources the vault and runners build catalogs from', () => {
  for (const source of [inferenceProviderSource(), publishedProviderSource()]) expect(source.filter(provider => provider.id === 'gitspace').map(provider => provider.getModels().length)).toEqual([GITSPACE_MODELS.length]);
});

it('sends every row through the gateway fetch to the offered gateway: each row resolves its API', async () => {
  const sent: string[] = [];
  const run = createAttemptRunner({ gatewayFetch: async input => { sent.push(String(input)); return Response.json({ error: { message: 'test gateway' } }, { status: 400 }); } });
  for (const model of rows) {
    const events: AttemptEvent[] = [];
    for await (const event of run(attempt(model), undefined)) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'response', status: 400 }));
  }
  expect(sent.map(url => url.split('/').slice(0, 7).join('/'))).toEqual(rows.map(row => row.baseUrl.replace('{CLOUDFLARE_GATEWAY_ID}', 'test-gateway')));
});

function attempt(model: Model<Api>) {
  return {
    method: 'streamSimple' as const, model, settings: {}, fastMode: false, options: { maxTokens: 64 },
    credential: { id: 'credits', provider: 'gitspace', revision: 1, credential: { type: 'api_key' as const, key: JSON.stringify({ gateway: 'test-gateway' }) } },
    claude: { profileId: 'profile', sessionId: 'session' }, gateway: { reservation: 'gitspace:workspace:hold' },
    context: { messages: [{ role: 'user' as const, content: 'Hi', timestamp: 1 }] },
  };
}
