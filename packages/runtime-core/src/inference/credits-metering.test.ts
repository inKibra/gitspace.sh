import { expect, it } from 'vitest';
import { InMemoryModelsStore, type Api, type AssistantMessage, type AssistantMessageEvent, type Model, type Provider } from '@earendil-works/pi-ai';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { MemoryStorage, UserEntry, AssistantEntry } from '@earendil-works/pi-durable';
import { creditRefusalSentence, usdToMicros, type CreditSettleRequest } from '@gitspace/protocol/credits';
import { RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import { createRuntimeHarness } from '../harness';
import { createRequestGate } from './request-gate';
import { createVaultModels, estimatedInputTokens, gitspaceProvider, holdMicros, type AttemptEvent, type AttemptRunner, type InferenceAttempt } from './index';
import type { AccountFailure, CredentialSpend } from './selection';

const MODEL = 'claude-haiku-5-5';
const LOG_ID = 'test-gateway-log';
const prompt = { messages: [{ role: 'user' as const, content: 'Summarize the plan.', timestamp: 1 }] };
const unused = async (): Promise<never> => { throw new Error('Unexpected service'); };
/** A provider's own stream: every request here is sent by the runner instead. */
const notStreamed = (): never => { throw new Error('Sent by the provider instead of the runner'); };
/** A request's result resolves on its last event; its settle and spend follow as its stream closes. */
const closed = () => new Promise(resolve => setTimeout(resolve, 10));

/** pi's message for `model` with `input`/`output` tokens, priced at the row's (marked-up) rates. */
function reply(model: Model<Api>, stopReason: AssistantMessage['stopReason'], text: string, input: number, output: number): AssistantMessage {
  const cost = { input: input * model.cost.input / 1e6, output: output * model.cost.output / 1e6, cacheRead: 0, cacheWrite: 0 };
  return { role: 'assistant', content: text ? [{ type: 'text', text }] : [], api: model.api, provider: model.provider, model: model.id, stopReason, timestamp: 1,
    usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { ...cost, total: cost.input + cost.output } }, ...(stopReason === 'error' ? { errorMessage: 'upstream overloaded' } : {}) };
}
function textDelta(message: AssistantMessage, delta: string): AssistantMessageEvent {
  return { type: 'text_delta', contentIndex: 0, delta, partial: message };
}

/**
 * A profile whose one account is GitSpace credits, sent by `script` in place of the inference worker. Records the
 * ledger's holds and settles, the order of reserve, gate permit, request and settle, the spends and account failures.
 * `refusal` refuses every hold with that sentence; `other` adds a provider of its own with its own account.
 */
async function credits(script: (attempt: InferenceAttempt, signal?: AbortSignal) => AsyncIterable<AttemptEvent>, options: { refusal?: string; other?: Provider } = {}) {
  const order: string[] = [];
  const reserves: Array<{ id: string; model: string; amountMicros: number }> = [];
  const settles: CreditSettleRequest[] = [];
  const spends: CredentialSpend[] = [];
  const failures: AccountFailure[] = [];
  const attempts: InferenceAttempt[] = [];
  const accounts = [{ id: 'credits', provider: 'gitspace', type: 'api_key' as const, revision: 1, expiresAt: null, identity: null }, { id: 'own', provider: 'other', type: 'api_key' as const, revision: 1, expiresAt: null, identity: null }];
  const run: AttemptRunner = (attempt, signal) => { order.push('request'); attempts.push(attempt); return script(attempt, signal); };
  const gate = createRequestGate();
  const catalog = await createVaultModels({
    profileId: 'profile', workspaceId: 'workspace', modelsStore: new InMemoryModelsStore(), run,
    providers: [gitspaceProvider(builtinProviders()), ...options.other ? [options.other] : []],
    gate: { async acquire(signal) { order.push('permit'); return gate.acquire(signal); } },
    pins: { async read() { return null; }, async write() {} },
    vault: {
      async list(_profileId, provider) { return accounts.filter(account => provider === undefined || account.provider === provider); },
      async resolve(input) { return input.credentialId === 'own' ? { id: 'own', provider: 'other', revision: 1, credential: { type: 'api_key', key: 'own' } } : { id: 'credits', provider: 'gitspace', revision: 1, credential: { type: 'api_key', key: JSON.stringify({ gateway: 'test-gateway' }) } }; },
      async recordFailure(failure) { failures.push(failure); return { label: failure.credentialId, until: 0 }; },
      async recordSpend(spend) { spends.push(spend); },
      async catalog() { return {}; },
      meter: {
        async reserve(hold) { order.push('reserve'); reserves.push(hold); if (options.refusal) throw new Error(options.refusal); },
        async settle(charge) { order.push('settle'); settles.push(charge); },
      },
    },
  });
  const model = catalog.getModel('gitspace', MODEL)!;
  return { catalog, model, order, reserves, settles, spends, failures, attempts };
}

it('a finished attempt reserves its hold before its permit and request, then settles its usage once with the Gateway log id', async () => {
  const ledger = await credits(async function* (attempt) {
    const message = reply(attempt.model, 'stop', 'The plan.', 1_200, 300);
    yield { type: 'response', status: 200, headers: { 'cf-aig-log-id': LOG_ID } };
    yield { type: 'start', partial: message };
    yield textDelta(message, 'The plan.');
    yield { type: 'done', reason: 'stop', message };
  });
  // A long conversation: its input is most of the hold.
  const long = { messages: [{ role: 'user' as const, content: 'Summarize the plan. '.repeat(10_000), timestamp: 1 }] };
  const answer = await ledger.catalog.completeSimple(ledger.model, long, { maxTokens: 4_096 });
  await closed();
  expect(answer.stopReason).toBe('stop');
  expect(ledger.order).toEqual(['reserve', 'permit', 'request', 'settle']);
  const [hold] = ledger.reserves;
  expect(hold).toEqual({ id: expect.stringMatching(/^gitspace:workspace:[0-9a-f-]{36}$/u), model: MODEL, amountMicros: holdMicros(ledger.model, estimatedInputTokens(long), 4_096) });
  // The hold is C0's over pi's unmarked catalog price: the row's marked-up price is not marked up again.
  const catalogPrice = builtinProviders().find(provider => provider.id === 'cloudflare-ai-gateway')!.getModels().find(row => row.id === MODEL)!.cost;
  expect(hold!.amountMicros).toBe(Math.ceil(Math.round((estimatedInputTokens(long) * catalogPrice.input + 4_096 * catalogPrice.output) * 1_000) * 11 / 10_000));
  // The request carries the hold's ledger id to the gateway.
  expect(ledger.attempts[0]!.gateway).toEqual({ reservation: hold!.id });
  expect(ledger.settles).toEqual([{ id: hold!.id, model: MODEL, debitMicros: usdToMicros(answer.usage.cost.total), usage: { input: 1_200, output: 300, cacheRead: 0, cacheWrite: 0 }, gatewayLogId: LOG_ID, partial: false }]);
  expect(ledger.settles[0]!.debitMicros).toBeGreaterThan(0);
  // "Who paid" shows the attempt at its marked-up charge.
  expect(ledger.spends).toEqual([{ profileId: 'profile', credentialId: 'credits', model: `gitspace/${MODEL}`, input: 1_200, output: 300, costUsd: ledger.settles[0]!.debitMicros / 1e6 }]);
});

it('a finished attempt that reports no usage settles its estimate, partial', async () => {
  const ledger = await credits(async function* (attempt) {
    const message = reply(attempt.model, 'stop', 'x'.repeat(350), 0, 0);
    yield { type: 'start', partial: message };
    yield textDelta(message, 'x'.repeat(350));
    yield { type: 'done', reason: 'stop', message };
  });
  expect((await ledger.catalog.completeSimple(ledger.model, prompt)).stopReason).toBe('stop');
  await closed();
  expect(ledger.settles).toEqual([expect.objectContaining({ usage: { input: estimatedInputTokens(prompt), output: 100, cacheRead: 0, cacheWrite: 0 }, gatewayLogId: null, partial: true })]);
  expect(ledger.settles[0]!.debitMicros).toBeGreaterThan(0);
});

it('an aborted stream settles once, partial, on the input estimate and the output it received', async () => {
  const controller = new AbortController();
  const ledger = await credits(async function* (attempt, signal) {
    const message = reply(attempt.model, 'stop', '', 0, 0);
    yield { type: 'response', status: 200, headers: { 'cf-aig-log-id': LOG_ID } };
    yield { type: 'start', partial: message };
    yield textDelta(message, 'x'.repeat(700));
    controller.abort();
    if (!signal?.aborted) throw new Error('The request was not aborted');
  });
  const answer = await ledger.catalog.completeSimple(ledger.model, prompt, { signal: controller.signal });
  await closed();
  expect(answer.stopReason).toBe('aborted');
  const input = estimatedInputTokens(prompt);
  expect(ledger.settles).toEqual([{ id: ledger.reserves[0]!.id, model: MODEL, usage: { input, output: 200, cacheRead: 0, cacheWrite: 0 }, debitMicros: usdToMicros((input * ledger.model.cost.input + 200 * ledger.model.cost.output) / 1e6), gatewayLogId: LOG_ID, partial: true }]);
  expect(ledger.spends.map(spend => spend.costUsd)).toEqual([ledger.settles[0]!.debitMicros / 1e6]);
});

it('an error after output settles the usage it reported, partial', async () => {
  const ledger = await credits(async function* (attempt) {
    const partial = reply(attempt.model, 'error', 'Half', 900, 40);
    yield { type: 'response', status: 200, headers: { 'cf-aig-log-id': LOG_ID } };
    yield { type: 'start', partial };
    yield textDelta(partial, 'Half');
    yield { type: 'error', reason: 'error', error: partial };
  });
  const answer = await ledger.catalog.completeSimple(ledger.model, prompt);
  await closed();
  expect(answer.stopReason).toBe('error');
  expect(ledger.settles).toEqual([expect.objectContaining({ usage: { input: 900, output: 40, cacheRead: 0, cacheWrite: 0 }, debitMicros: usdToMicros(answer.usage.cost.total), partial: true, gatewayLogId: LOG_ID })]);
});

it('an error before any output settles 0 and records no spend', async () => {
  const ledger = await credits(async function* (attempt) {
    yield { type: 'response', status: 400, headers: { 'cf-aig-log-id': LOG_ID } };
    yield { type: 'error', reason: 'error', error: { ...reply(attempt.model, 'error', '', 0, 0), errorMessage: 'invalid_request_error: bad request' } };
  });
  const answer = await ledger.catalog.completeSimple(ledger.model, prompt);
  await closed();
  expect(answer.stopReason).toBe('error');
  expect(ledger.settles).toEqual([{ id: ledger.reserves[0]!.id, model: MODEL, debitMicros: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, gatewayLogId: LOG_ID, partial: true }]);
  expect(ledger.spends).toEqual([]);
});

it('a refused hold stops the attempt with its sentence: nothing is sent or settled, no account is put out, and pi does not retry it', async () => {
  const sentence = creditRefusalSentence({ kind: 'insufficient', availableMicros: 420_000, neededMicros: 950_000 });
  const ledger = await credits(async function* () { throw new Error('A refused attempt was sent'); }, { refusal: sentence });
  const answer = await ledger.catalog.completeSimple(ledger.model, prompt);
  await closed();
  expect(answer.stopReason).toBe('error');
  expect(answer.errorMessage).toBe(sentence);
  expect(isRetryableAssistantError(answer)).toBe(false);
  expect(ledger.order).toEqual(['reserve']);
  expect(ledger.settles).toEqual([]);
  expect(ledger.failures).toEqual([]);
  expect(ledger.spends).toEqual([]);
});

it('another provider\'s attempt never reaches the meter', async () => {
  const chat: Model<Api> = { id: 'chat', name: 'Other chat', provider: 'other', api: 'other-chat', baseUrl: 'https://other.invalid', input: ['text'], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, reasoning: false, contextWindow: 16_384, maxTokens: 1_024 };
  const other: Provider = { id: 'other', name: 'Other', auth: { apiKey: { name: 'Key', async resolve({ credential }) { return credential?.key ? { auth: { apiKey: credential.key } } : undefined; } } },
    getModels: () => [chat], getAllModels: () => [chat], stream: notStreamed, streamSimple: notStreamed };
  const ledger = await credits(async function* (attempt) {
    const message = reply(attempt.model, 'stop', 'Fine.', 10, 2);
    yield { type: 'done', reason: 'stop', message };
  }, { other });
  expect((await ledger.catalog.completeSimple(ledger.catalog.getModel('other', 'chat')!, prompt)).stopReason).toBe('stop');
  await closed();
  expect(ledger.order).toEqual(['permit', 'request']);
  expect(ledger.attempts[0]!.gateway).toBeUndefined();
  expect(ledger.spends.map(spend => spend.credentialId)).toEqual(['own']);
});

it('a conversation\'s compaction on a GitSpace model reserves and settles its summary request', async () => {
  const ledger = await credits(async function* (attempt) {
    const message = reply(attempt.model, 'stop', 'Handoff: the plan is agreed.', 5_000, 60);
    yield { type: 'response', status: 200, headers: { 'cf-aig-log-id': LOG_ID } };
    yield { type: 'start', partial: message };
    yield textDelta(message, 'Handoff: the plan is agreed.');
    yield { type: 'done', reason: 'stop', message };
  });
  const { harness, root } = await createRuntimeHarness({
    identity: RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId: 'workspace' }), storage: new MemoryStorage(), models: ledger.catalog, model: { provider: 'gitspace', modelId: MODEL },
    tools: { images: { store: async image => image, load: async image => image }, invoke: unused, prepareBrowser: unused, takeoverTab: unused, lifecycleApproval: async () => null, instructions: async () => '', preflight: async () => {}, results: { put: unused, text: unused } },
    operations: { execute: unused, reconcile: async () => null, cancel: unused, jobScope: () => ({ projectId: 'project', workspaceId: 'workspace' }), controlJob: unused, observeProcess: unused, stopProcess: unused, wakeAt: async () => {} },
    retainedRules: { loadRules: async () => [] }, editTool: () => 'edit',
    onReport: error => { throw error; }, admitInference: unused, bindInferenceConversation: async () => {}, refuseRequest: () => { throw new Error('The compaction was refused'); },
    unfinished: { begin: () => 0, end: () => {} },
  });
  try {
    await root.commit(async tx => {
      for (let turn = 0; turn < 6; turn++) {
        await tx.appendEntry(UserEntry, root.id, { model: [{ role: 'user', content: `Request ${turn}: ${'z'.repeat(40_000)}`, timestamp: 1 + turn }] });
        await tx.appendEntry(AssistantEntry, root.id, { model: [reply(ledger.model, 'stop', `Answer ${turn}`, 10, 2)] });
      }
    }, context);
    await root.compact(undefined, context);
    await root.waitForIdle(context);
    expect(JSON.stringify((await root.entries({}, 100, undefined, context)).items)).toContain('Handoff: the plan is agreed.');
    expect(ledger.order).toEqual(['reserve', 'permit', 'request', 'settle']);
    expect(ledger.settles).toEqual([expect.objectContaining({ id: ledger.reserves[0]!.id, usage: { input: 5_000, output: 60, cacheRead: 0, cacheWrite: 0 }, gatewayLogId: LOG_ID, partial: false })]);
  } finally { await harness.close(context); }
}, 10_000);
