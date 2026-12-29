import { afterEach, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream, InMemoryModelsStore, type Api, type AssistantMessage, type Context, type Model, type Provider, type StreamOptions, type TranscriptContext } from '@earendil-works/pi-ai';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { createRequestGate } from './request-gate';
import { createVaultModels } from './index';
import { attemptEvents, attemptEventStream, createAttemptRunner, restoreStandIns, type AttemptRunner } from './attempts';
import type { ImageRequestTransport } from './image-requests';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
import { imageReference } from '@gitspace/protocol-runtime/image-reference';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { MemoryStorage } from '@earendil-works/pi-durable';
import { RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import { createRuntimeHarness } from '../harness';
import { creditRefusalSentence } from '@gitspace/protocol/credits';

const providerId = 'attempt-provider';
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const base = { provider: providerId, baseUrl: 'https://provider.invalid', input: ['text', 'image'] as Array<'text' | 'image'>, cost, reasoning: false, contextWindow: 8192, maxTokens: 1024 };
const chat: Model<Api> = { ...base, id: 'chat', name: 'Chat', api: 'attempt-chat' };
const bedrock: Model<Api> = { ...base, id: 'bedrock', name: 'Bedrock-shaped', api: 'bedrock-converse-stream' };
const reference = imageReference({ workspaceId: 'workspace', size: 6, width: 1, height: 1, sha256: 'a'.repeat(64) });
const context: Context = { messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', mimeType: 'image/png', data: reference }], timestamp: 1 }] };
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

type Seen = { model: string; images: string[]; standInRestored?: string; aborted?: boolean };
function provider(seen: Seen[], options: { hold?: Promise<void>; started?: () => void; aborted?: () => void } = {}): Provider {
  const transport = (model: Model<Api>, received: TranscriptContext, request?: StreamOptions) => {
    const stream = createAssistantMessageEventStream();
    void (async () => {
      const images = received.messages.flatMap(message => message.role === 'user' && typeof message.content !== 'string' ? message.content.flatMap(part => part.type === 'image' ? [part.data] : []) : []);
      const entry: Seen = { model: model.id, images };
      if (model.api === 'bedrock-converse-stream') entry.standInRestored = restoreStandIns(JSON.stringify({ bytes: images[0] }));
      seen.push(entry);
      // Sent through the request's fetch, as pi-ai's providers send: its answer is what the account policy reads.
      await request?.fetch?.('https://provider.invalid/v1', { method: 'POST', body: '{}' });
      if (options.hold) { request?.signal?.addEventListener('abort', () => { entry.aborted = true; options.aborted?.(); }); options.started?.(); await options.hold; }
      const reply: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'seen' }], api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', timestamp: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...cost, total: 0 } } };
      stream.push({ type: 'start', partial: reply });
      stream.push({ type: 'done', reason: 'stop', message: reply });
      stream.end(reply);
    })();
    return stream;
  };
  return {
    id: providerId, name: 'Attempt provider',
    auth: { apiKey: { name: 'Key', async resolve({ credential }) { return credential?.key ? { auth: { apiKey: credential.key } } : undefined; } } },
    getModels: () => [chat, bedrock], getAllModels: () => [chat, bedrock], stream: transport, streamSimple: transport,
  };
}
/** A runner on the far side of a serialization boundary, as the inference worker is. */
function remote(local: AttemptRunner): AttemptRunner {
  return async function* (attempt, signal) {
    const sent = JSON.parse(JSON.stringify(attempt));
    yield* attemptEvents(attemptEventStream(aborted => local(sent, aborted)), signal);
  };
}
async function models(run: AttemptRunner, providers: Provider[]) {
  const account = { id: 'key', provider: providerId, type: 'api_key' as const, revision: 1, expiresAt: null, identity: 'key' };
  return createVaultModels({
    profileId: 'profile', workspaceId: 'workspace', modelsStore: new InMemoryModelsStore(), providers, gate: createRequestGate(), run,
    pins: { async read() { return null; }, async write() {} },
    vault: { async list() { return [account]; }, async resolve() { return { id: 'key', provider: providerId, revision: 1, credential: { type: 'api_key', key: 'key' } }; }, async recordFailure() { return { label: 'key', until: 0 }; }, async recordSpend() {}, async catalog() { return {}; } },
  });
}

it('runs a streamed request as plain data across a boundary: references in, the reply and the provider\'s answer out', async () => {
  globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200, headers: { 'retry-after': '7' } }));
  const seen: Seen[] = [];
  const answers: Array<{ status: number; headers: Record<string, string> }> = [];
  const catalog = await models(remote(createAttemptRunner({ providers: () => [provider(seen)] })), [provider(seen)]);
  const result = await catalog.streamSimple(catalog.getModel(providerId, 'chat')!, context, { onResponse: response => { answers.push(response); } }).result();
  expect(result.content).toEqual([{ type: 'text', text: 'seen' }]);
  expect(seen).toEqual([{ model: 'chat', images: [reference] }]);
  expect(answers).toEqual([expect.objectContaining({ status: 200, headers: expect.objectContaining({ 'retry-after': '7' }) })]);
});

it('cancels the attempt\'s stream when its request is aborted, and the provider sees the abort', async () => {
  globalThis.fetch = vi.fn(async () => new Response('{}'));
  const seen: Seen[] = [];
  const hold = Promise.withResolvers<void>(), started = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>();
  const catalog = await models(remote(createAttemptRunner({ providers: () => [provider(seen, { hold: hold.promise, started: started.resolve, aborted: aborted.resolve })] })), [provider(seen)]);
  const controller = new AbortController();
  const result = catalog.streamSimple(catalog.getModel(providerId, 'chat')!, context, { signal: controller.signal }).result();
  await started.promise;
  controller.abort(new Error('Stopped'));
  await aborted.promise;
  expect(seen[0]?.aborted).toBe(true);
  hold.resolve();
  expect((await result).stopReason).toBe('aborted');
});

it('gives a Bedrock request base64 stand-ins that become references again in its body, only while it runs', async () => {
  globalThis.fetch = vi.fn(async () => new Response('{}'));
  const seen: Seen[] = [];
  const catalog = await models(remote(createAttemptRunner({ providers: () => [provider(seen)] })), [provider(seen)]);
  await catalog.streamSimple(catalog.getModel(providerId, 'bedrock')!, context).result();
  const standIn = seen[0]!.images[0]!;
  // pi-ai's Bedrock provider decodes the data and the AWS SDK encodes it back: the stand-in survives both.
  expect(btoa(atob(standIn))).toBe(standIn);
  expect(seen[0]!.standInRestored).toBe(JSON.stringify({ bytes: reference }));
  expect(restoreStandIns(JSON.stringify({ bytes: standIn }))).toBe(JSON.stringify({ bytes: standIn }));
});

it('ends an attempt whose stream breaks with the provider\'s error, naming how long it ran, what it received and what its request carried', async () => {
  globalThis.fetch = vi.fn(async () => new Response('{}'));
  const streaming: Provider = { ...provider([]), stream: brokenTransport, streamSimple: brokenTransport };
  function brokenTransport(model: Model<Api>, received: TranscriptContext, request?: StreamOptions) {
    const stream = createAssistantMessageEventStream();
    void (async () => {
      // The body carries the stored image as its reference, as pi-ai's providers serialize it.
      await request?.fetch?.('https://provider.invalid/v1', { method: 'POST', body: JSON.stringify(received) });
      const partial: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'abc' }], api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', timestamp: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...cost, total: 0 } } };
      stream.push({ type: 'start', partial });
      stream.push({ type: 'text_delta', contentIndex: 0, delta: 'abc', partial });
      // As a provider's request does, the stream ends when the attempt is cancelled.
      request?.signal?.addEventListener('abort', () => { const aborted: AssistantMessage = { ...partial, stopReason: 'aborted' }; stream.push({ type: 'error', reason: 'aborted', error: aborted }); stream.end(aborted); }, { once: true });
    })();
    return stream;
  }
  const across = remote(createAttemptRunner({ providers: () => [streaming] }));
  // The inference worker's isolate ends after the first delta: its stream breaks.
  const broken: AttemptRunner = async function* (attempt, signal) {
    for await (const event of across(attempt, signal)) {
      yield event;
      if (event.type === 'text_delta') throw new Error('Network connection lost.');
    }
  };
  const catalog = await models(broken, [streaming]);
  const result = await catalog.streamSimple(catalog.getModel(providerId, 'chat')!, context).result();
  expect(result.stopReason).toBe('error');
  expect(result.errorMessage).toMatch(/^Network connection lost\. \(after \d+\.\d s: 2 events, 3 characters received; request 0\.0 MB, 1 messages, 1 images \(0\.0 MB\)\)$/u);
  expect(isRetryableAssistantError(result)).toBe(true);
});

it('names what a request carried when its connection to the provider is lost, before or during the answer, and leaves a final error as the provider stated it', async () => {
  const refusing: Provider = { ...provider([]), stream: refusingTransport, streamSimple: refusingTransport };
  function refusingTransport(model: Model<Api>, received: TranscriptContext, request?: StreamOptions) {
    const stream = createAssistantMessageEventStream();
    void (async () => {
      let errorMessage: string;
      try {
        const response = await request?.fetch?.('https://provider.invalid/v1', { method: 'POST', body: JSON.stringify(received) });
        // An answered 200 whose body is then cut off reads as the lost connection; any other answer is the provider's own.
        errorMessage = response?.ok ? 'Network connection lost.' : `Provider answered ${response?.status}`;
      } catch (error) { errorMessage = error instanceof Error ? error.message : String(error); }
      const failed: AssistantMessage = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, stopReason: 'error', errorMessage, timestamp: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...cost, total: 0 } } };
      stream.push({ type: 'error', reason: 'error', error: failed });
      stream.end(failed);
    })();
    return stream;
  }
  /** The request's catalog, its image request sent by `send` (the request carries a stored image). */
  const catalogSending = (send: ImageRequestTransport) => models(remote(createAttemptRunner({ providers: () => [refusing], imageTransport: send })), [refusing]);
  const measures = /^Network connection lost\. \(after \d+\.\d s: 1 events, 0 characters received; request 0\.0 MB, 1 messages, 1 images \(0\.0 MB\)\)$/u;
  // Lost while the request goes out: no answer arrives.
  const unanswered = await (await catalogSending(async () => { throw new Error('Network connection lost.'); })).streamSimple(chat, context).result();
  expect(unanswered.errorMessage).toMatch(measures);
  expect(isRetryableAssistantError(unanswered)).toBe(true);
  // Lost after the provider answered 200.
  const cut = await (await catalogSending(async () => new Response('{}', { status: 200 }))).streamSimple(chat, context).result();
  expect(cut.errorMessage).toMatch(measures);
  const refused = await (await catalogSending(async () => new Response('{}', { status: 400 }))).streamSimple(chat, context).result();
  expect(refused.errorMessage).toBe('Provider answered 400');
  // Node's own words for a broken connection, which pi alone would stop at.
  for (const code of ['read ECONNRESET', 'connect ETIMEDOUT 192.0.2.1:443', 'ECONNREFUSED: Unable to connect.']) {
    const coded = await (await catalogSending(async () => { throw new Error(code); })).streamSimple(chat, context).result();
    expect(coded.errorMessage?.startsWith(`Connection error: ${code} (after `)).toBe(true);
    expect(isRetryableAssistantError(coded)).toBe(true);
  }
});

it('tries again a request whose inference worker ended without an answer', async () => {
  const silent: AttemptRunner = async function* () { /* Its isolate ended before the first event. */ };
  const catalog = await models(silent, [provider([])]);
  const result = await catalog.streamSimple(chat, context).result();
  expect(result.errorMessage).toContain('The inference worker ended without an answer');
  expect(isRetryableAssistantError(result)).toBe(true);
});

it('streams a long tool call across the attempt boundary in bytes linear in its arguments, every delta still carrying the message so far', async () => {
  const anthropic = builtinProviders().find(candidate => candidate.id === 'anthropic');
  const model = anthropic?.getModels().find(candidate => candidate.id === 'claude-opus-5-5');
  if (!anthropic || !model) throw new Error('Anthropic catalog missing');
  // A 40 KB file written in 4,000 deltas, as a model writes a large mock in one call.
  const piece = 'x'.repeat(10);
  const events = [
    { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: model.id, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'write', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"mock.html","content":"' } },
    ...Array.from({ length: 4_000 }, () => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: piece } })),
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"}' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 4_000 } },
    { type: 'message_stop' },
  ];
  globalThis.fetch = vi.fn(async () => new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } }));
  const attempt = { method: 'streamSimple' as const, model, context: { messages: [{ role: 'user' as const, content: 'write it', timestamp: 1 }] }, options: {}, credential: { id: 'key', provider: 'anthropic', revision: 1, credential: { type: 'api_key' as const, key: 'sk-ant-api03-test' } }, settings: {}, fastMode: false, claude: { profileId: 'profile', sessionId: 'session' } };
  let bytes = 0;
  const counted = attemptEventStream(signal => createAttemptRunner({ providers: () => [anthropic] })(attempt, signal)).pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) { bytes += chunk.byteLength; controller.enqueue(chunk); } }));
  const received = [];
  for await (const event of attemptEvents(counted)) received.push(event);
  // Each delta resending the whole message so far made this 163 MB.
  expect(bytes).toBeLessThan(2_000_000);
  const deltas = received.filter(event => event.type === 'toolcall_delta');
  expect(deltas).toHaveLength(4_002);
  expect(deltas.every(event => event.type === 'toolcall_delta' && event.partial.content[0]?.type === 'toolCall')).toBe(true);
  const done = received.find(event => event.type === 'done');
  expect(done?.type === 'done' && done.message.content[0]).toMatchObject({ type: 'toolCall', name: 'write', arguments: { path: 'mock.html', content: piece.repeat(4_000) } });
});

/** A provider that builds a Bedrock-shaped body with pi-ai's own thinking beta, passes it through the request's
 * `onPayload` as pi-ai's providers do, and records what it would send. */
function payloadProvider(sent: unknown[], models: Model<Api>[]): Provider {
  const transport = (model: Model<Api>, _received: TranscriptContext, request?: StreamOptions) => {
    const stream = createAssistantMessageEventStream();
    void (async () => {
      const body = { modelId: model.id, additionalModelRequestFields: { anthropic_beta: ['interleaved-thinking-2025-05-14'] } };
      sent.push(await request?.onPayload?.(body, model) ?? body);
      const reply: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'sent' }], api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', timestamp: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...cost, total: 0 } } };
      stream.push({ type: 'done', reason: 'stop', message: reply });
      stream.end(reply);
    })();
    return stream;
  };
  return { id: providerId, name: 'Payload provider', auth: { apiKey: { name: 'Key', async resolve({ credential }) { return credential?.key ? { auth: { apiKey: credential.key } } : undefined; } } }, getModels: () => models, getAllModels: () => models, stream: transport, streamSimple: transport };
}

it('accepts the onPayload pi passes on every request; the request sent is the attempt\'s, across the worker boundary', async () => {
  const sent: unknown[] = [];
  const catalog = await models(remote(createAttemptRunner({ providers: () => [payloadProvider(sent, [chat])] })), [payloadProvider(sent, [chat])]);
  const result = await catalog.streamSimple(catalog.getModel(providerId, 'chat')!, context, { onPayload: async () => ({ replaced: true }) }).result();
  expect(result.content).toEqual([{ type: 'text', text: 'sent' }]);
  expect(sent).toEqual([{ modelId: 'chat', additionalModelRequestFields: { anthropic_beta: ['interleaved-thinking-2025-05-14'] } }]);
});

it('streams a request carrying pi\'s tracing context, which cannot cross to the inference worker', async () => {
  const sent: unknown[] = [];
  const catalog = await models(remote(createAttemptRunner({ providers: () => [payloadProvider(sent, [chat])] })), [payloadProvider(sent, [chat])]);
  const result = await catalog.streamSimple(catalog.getModel(providerId, 'chat')!, context, { telemetry: BACKGROUND_CONTEXT.telemetry }).result();
  expect(result.stopReason).toBe('stop');
  expect(result.content).toEqual([{ type: 'text', text: 'sent' }]);
});

it('streams Claude on Bedrock\'s tool input beside pi-ai\'s own betas; other Bedrock models and GovCloud are sent as built', async () => {
  const claude: Model<Api> = { ...base, id: 'us.anthropic.claude-opus-5-5', name: 'Claude Opus', api: 'bedrock-converse-stream' };
  const nova: Model<Api> = { ...base, id: 'amazon.nova-pro-v1:0', name: 'Nova Pro', api: 'bedrock-converse-stream' };
  const govCloud: Model<Api> = { ...base, id: 'us-gov.anthropic.claude-opus-5-5', name: 'Claude Opus', api: 'bedrock-converse-stream' };
  const sent: unknown[] = [];
  const catalog = await models(remote(createAttemptRunner({ providers: () => [payloadProvider(sent, [claude, nova, govCloud])] })), [payloadProvider(sent, [claude, nova, govCloud])]);
  for (const model of [claude, nova, govCloud]) await catalog.streamSimple(catalog.getModel(providerId, model.id)!, { messages: [{ role: 'user', content: 'write it', timestamp: 1 }] }).result();
  expect(sent).toEqual([
    { modelId: claude.id, additionalModelRequestFields: { anthropic_beta: ['interleaved-thinking-2025-05-14', 'fine-grained-tool-streaming-2025-05-14'] } },
    { modelId: nova.id, additionalModelRequestFields: { anthropic_beta: ['interleaved-thinking-2025-05-14'] } },
    { modelId: govCloud.id, additionalModelRequestFields: { anthropic_beta: ['interleaved-thinking-2025-05-14'] } },
  ]);
});

it('answers a turn of the workspace harness through profile inference and the inference worker boundary', async () => {
  // pi passes its own request options (hooks, tracing) on every model request; each must survive this path or the
  // turn fails, as both did once: a refused option and a tracing context copied without its methods.
  const sent: unknown[] = [];
  const catalog = await models(remote(createAttemptRunner({ providers: () => [payloadProvider(sent, [chat])] })), [payloadProvider(sent, [chat])]);
  const unused = async (): Promise<never> => { throw new Error('Unexpected service'); };
  const { harness, root } = await createRuntimeHarness({
    identity: RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId: 'workspace' }), storage: new MemoryStorage(), models: catalog, model: { provider: providerId, modelId: 'chat' },
    tools: { images: { store: async image => image, load: async image => image }, prepareBrowser: unused, takeoverTab: unused, lifecycleApproval: async () => null, instructions: async () => '', preflight: async () => {}, results: { put: unused, text: unused },
      async invoke(input) { return { requestId: input.requestId, attemptId: input.attemptId, status: 'completed', content: [{ type: 'text', text: '[]' }] }; } },
    operations: { execute: unused, reconcile: async () => null, cancel: unused, jobScope: () => ({ projectId: 'project', workspaceId: 'workspace' }), controlJob: unused, observeProcess: unused, stopProcess: unused, wakeAt: async () => {} },
    retainedRules: { loadRules: async () => [] }, editTool: () => 'edit',
    onReport: error => { throw error; }, admitInference: unused, bindInferenceConversation: async () => {}, refuseRequest: unused,
    unfinished: { begin: () => 0, end: () => {} },
  });
  try {
    await root.submit({ type: 'input', content: 'Reply.', requestId: 'turn' }, BACKGROUND_CONTEXT);
    await root.waitForIdle(BACKGROUND_CONTEXT);
    const replies = (await root.entries({}, 16, undefined, BACKGROUND_CONTEXT)).items.flatMap(entry => entry.model ?? []).filter(message => message.role === 'assistant');
    expect(replies.map(reply => reply.role === 'assistant' ? [reply.stopReason, reply.content] : null)).toEqual([['stop', [{ type: 'text', text: 'sent' }]]]);
    expect(sent).toHaveLength(1);
  } finally { await harness.close(BACKGROUND_CONTEXT); }
});

/** A profile whose one account is GitSpace credits, resolving to `key`: the offered gateway's JSON, or anything else
 * when nothing is offered. Requests run across the worker boundary with `gatewayFetch`, or without one. */
async function creditsModels(key: string, gatewayFetch?: typeof fetch) {
  const account = { id: 'credits', provider: 'gitspace', type: 'api_key' as const, revision: 1, expiresAt: null, identity: null };
  return createVaultModels({
    profileId: 'profile', workspaceId: 'workspace', modelsStore: new InMemoryModelsStore(), gate: createRequestGate(),
    run: remote(createAttemptRunner(gatewayFetch ? { gatewayFetch } : {})),
    pins: { async read() { return null; }, async write() {} },
    vault: { async list() { return [account]; }, async resolve() { return { id: 'credits', provider: 'gitspace', revision: 1, credential: { type: 'api_key', key } }; }, async recordFailure() { return { label: 'credits', until: 0 }; }, async recordSpend() {}, async catalog() { return {}; }, meter: { async reserve() {}, async settle() {} } },
  });
}

it('sends a GitSpace request through the gateway fetch to the offered gateway, with the binding\'s sentinel, no key and the attempt\'s tags', async () => {
  const sent: Array<{ url: string; headers: Headers }> = [];
  globalThis.fetch = async () => { throw new Error('A GitSpace request went to the global fetch'); };
  const catalog = await creditsModels(JSON.stringify({ gateway: 'test-gateway' }), async (input, init) => {
    sent.push({ url: String(input), headers: new Headers(init?.headers) });
    return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'test gateway' } }, { status: 400 });
  });
  for (const id of ['claude-haiku-5-5', 'gpt-6-luna', 'workers-ai/@cf/zai-org/glm-5.3-flash']) await catalog.completeSimple(catalog.getModel('gitspace', id)!, { messages: [{ role: 'user', content: 'Hi', timestamp: 1 }] });
  expect(sent.map(request => request.url)).toEqual([
    'https://workers-binding.ai/ai-gateway/gateways/test-gateway/anthropic/v1/messages?beta=true',
    'https://workers-binding.ai/ai-gateway/gateways/test-gateway/openai/responses',
    'https://workers-binding.ai/ai-gateway/gateways/test-gateway/compat/chat/completions',
  ]);
  const reservations = new Set<string>();
  for (const { headers } of sent) {
    expect(headers.get('cf-aig-authorization')).toBe('Bearer cloudflare-gateway-binding');
    expect(headers.has('x-api-key')).toBe(false);
    expect(headers.has('authorization')).toBe(false);
    const tags = JSON.parse(headers.get('cf-aig-metadata')!);
    expect(tags).toEqual({ reservation: expect.stringMatching(/^gitspace:workspace:[0-9a-f-]{36}$/u), service: 'chat' });
    reservations.add(tags.reservation);
  }
  // Each attempt is its own hold.
  expect(reservations.size).toBe(3);
});

it('refuses a GitSpace request when nothing is offered, or when its runner has no gateway, and sends nothing', async () => {
  const sent: string[] = [];
  globalThis.fetch = async input => { sent.push(String(input)); return new Response(null, { status: 500 }); };
  const gatewayFetch: typeof fetch = async input => { sent.push(String(input)); return new Response(null, { status: 500 }); };
  const context: Context = { messages: [{ role: 'user', content: 'Hi', timestamp: 1 }] };
  const unoffered = await creditsModels('gitspace-credits', gatewayFetch);
  const refused = await unoffered.completeSimple(unoffered.getModel('gitspace', 'claude-haiku-5-5')!, context);
  expect(refused.stopReason).toBe('error');
  expect(refused.errorMessage).toContain(creditRefusalSentence({ kind: 'not-offered' }));
  const gatewayless = await creditsModels(JSON.stringify({ gateway: 'test-gateway' }));
  const stranded = await gatewayless.completeSimple(gatewayless.getModel('gitspace', 'claude-haiku-5-5')!, context);
  expect(stranded.stopReason).toBe('error');
  expect(stranded.errorMessage).toContain('GitSpace models have no gateway here');
  expect(sent).toEqual([]);
});

it('fails a silent remote stream after idleTimeoutMs and unblocks immediately on abort even if reader.cancel hangs', async () => {
  const neverCancels = () => new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ type: 'start', partial: { role: 'assistant', content: [], api: chat.api, provider: providerId, model: chat.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...cost, total: 0 } }, stopReason: 'stop', timestamp: 0 } })}\n`));
    },
    cancel() { return new Promise<void>(() => {}); },
  });
  // 1. Silent stream hits idle watchdog and throws even though cancel() never resolves.
  const seen: unknown[] = [];
  await expect((async () => {
    for await (const event of attemptEvents(neverCancels(), undefined, { idleTimeoutMs: 40 })) seen.push(event);
  })()).rejects.toThrow(/Model stream idle for \d+ s without an event/u);
  expect(seen).toHaveLength(1);

  // 2. Aborting signal exits promptly even when both read() and cancel() hang forever.
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('Stop clicked')), 25);
  const onAbort: unknown[] = [];
  const started = Date.now();
  for await (const event of attemptEvents(neverCancels(), controller.signal, { idleTimeoutMs: 60_000 })) onAbort.push(event);
  expect(onAbort).toHaveLength(1);
  expect(Date.now() - started).toBeLessThan(1_000);
});
