import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createAssistantMessageEventStream,
  InMemoryModelsStore,
  isModelType,
  type Api,
  type AssistantMessage,
  type ClassifierModel,
  type ImageModel,
  type Model,
  type ModelsImagesOptions,
  type Provider,
  type ProviderHeaders,
  type StreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { createVaultModels, type CredentialRotation, type VaultModelsOptions } from './index';
import { createRequestGate, type RequestGate } from './request-gate';
import type { AccountFailure, CredentialAccount, CredentialPin, CredentialPins, CredentialSpend, VaultAccess } from './selection';
import { describeCloudProviders } from './admission';
import { listCloudModels } from './account-models';

const providerId = 'vault-test-provider';
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const chat: Model<Api> = {
  id: 'chat', name: 'Vault test chat', provider: providerId, api: 'vault-test-chat',
  baseUrl: 'https://vault-provider.invalid', input: ['text'], cost,
  reasoning: false, contextWindow: 8192, maxTokens: 1024,
};
const image: ImageModel<string> = {
  id: 'image', name: 'Vault test image', provider: providerId, api: 'vault-test-images',
  baseUrl: 'https://vault-provider.invalid', input: ['text'], output: ['image'], cost, type: 'image',
};
const classifier: ClassifierModel<string> = {
  id: 'classifier', name: 'Vault test classifier', provider: providerId, api: 'vault-test-classifier',
  baseUrl: 'https://vault-provider.invalid', input: ['text'], cost, type: 'classifier', contextWindow: 8192,
};
const pool: readonly CredentialAccount[] = ['alpha', 'beta'].map(id => ({
  id, provider: providerId, type: 'oauth', revision: 1, expiresAt: 4_102_444_800_000, identity: id, label: `${id}@example.com`,
  // No usage observation: inference must not depend on a successful usage collector.
}));

type RequestEffect = { key: string; prompt: string };
/** `fetch`: answered like pi's Anthropic adapter, which reports a rejected request to the transport's fetch only. */
type ProviderReply = { status: number; error?: string; headers?: Record<string, string>; afterText?: string; transport?: 'fetch' };

function served(): CredentialPins {
  let value: CredentialPin | null = null;
  return {
    async read() { return value; },
    async write(_provider, next) { value = next; },
  };
}

afterEach(() => { vi.restoreAllMocks(); });

/** `workspace-b` starts on alpha, `workspace-a` on beta. */
async function fixture(options: {
  reply?: (request: RequestEffect) => Promise<ProviderReply>;
  workspaceId?: string;
  settings?: VaultModelsOptions['settings'];
  chats?: readonly Model<Api>[];
  gate?: RequestGate;
  /** The provider narrows its models by the kind of credential, as OpenAI's does. */
  filterAllModels?: Provider['filterAllModels'];
  /** The kind of the profile's accounts (OAuth sign-ins unless said). */
  accountType?: CredentialAccount['type'];
  /** Accounts whose token refresh the provider refuses: resolving them records the refusal and throws, as the vault does. */
  refusedRefresh?: readonly string[];
  /** People's own accounts, kept under `personal:<owner>`; the vault lists and resolves one only for its owner's people. */
  owned?: readonly CredentialAccount[];
} = {}) {
  const accounts = [...pool.map(account => ({ ...account, type: options.accountType ?? account.type })), ...options.owned ?? []];
  const effects: RequestEffect[] = [];
  const resolutions: { accountId: string; refresh: boolean }[] = [];
  const imageEffects: string[] = [];
  const classifierEffects: string[] = [];
  const failures: AccountFailure[] = [];
  const spends: CredentialSpend[] = [];
  /** Waiters for the spends a request records after its result settles, by how many there must be. */
  const spendWaiters: Array<{ count: number; resolve(): void }> = [];
  /** Settles once `count` spends are recorded: the last thing a successful request does. */
  const spent = (count: number): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    if (spends.length >= count) resolve();
    else spendWaiters.push({ count, resolve });
    return promise;
  };
  const out = new Map<string, number>();
  const signIns = new Map<string, string>();
  const pins = served();
  const vault: VaultAccess = {
    async list(profileId, provider, people) {
      if (profileId !== 'profile') throw new Error('Unexpected profile');
      return provider === undefined || provider === providerId ? accounts.filter(account => account.owner === undefined || people?.includes(account.owner)).map(account => {
        const signIn = signIns.get(account.id);
        return { ...account, cooldownUntil: out.get(account.id) ?? 0, ...(signIn ? { signIn } : {}) };
      }) : [];
    },
    async recordFailure(input) {
      failures.push(input);
      if (input.kind === 'signIn') { signIns.set(input.credentialId, input.reason); return { label: input.credentialId, until: Number.POSITIVE_INFINITY }; }
      const until = input.until ?? Date.now() + 60_000;
      out.set(input.credentialId, until);
      return { label: input.credentialId, until };
    },
    async recordSpend(input) {
      spends.push(input);
      for (const waiter of spendWaiters.filter(entry => spends.length >= entry.count)) waiter.resolve();
    },
    async catalog() { return {}; },
    async resolve(input) {
      const account = accounts.find(candidate => candidate.id === input.credentialId);
      if (!account || input.profileId !== (account.owner === undefined ? 'profile' : `personal:${account.owner}`) || (account.owner !== undefined && !input.people?.includes(account.owner))) {
        throw new Error('Credential escaped the admitted profile');
      }
      resolutions.push({ accountId: input.credentialId, refresh: input.forceRefresh === true });
      if (options.refusedRefresh?.includes(input.credentialId)) {
        signIns.set(input.credentialId, 'HTTP 400, invalid_grant');
        throw new Error('Provider rejected request');
      }
      return {
        id: input.credentialId, provider: providerId, revision: input.forceRefresh ? 2 : 1,
        credential: {
          type: 'oauth', access: `${input.credentialId}:${input.forceRefresh ? 'refreshed' : 'original'}`,
          expires: 4_102_444_800_000,
        },
      };
    },
  };
  const transport = (model: Model<Api>, context: TranscriptContext, request?: StreamOptions) => {
    const stream = createAssistantMessageEventStream();
    const output: AssistantMessage = {
      role: 'assistant', api: model.api, provider: model.provider, model: model.id,
      content: [], stopReason: 'stop', timestamp: 0,
      usage: { input: 3, output: 2, cacheRead: 1, cacheWrite: 0, totalTokens: 6, cost: { ...cost, total: 0.25 } },
    };
    void (async () => {
      try {
        if (!request?.apiKey) throw new Error('Transport received no selected credential');
        const user = context.messages.find(message => message.role === 'user');
        if (!user || typeof user.content !== 'string') throw new Error('Expected a text test request');
        const effect = { key: request.apiKey, prompt: user.content };
        effects.push(effect);
        const reply: ProviderReply = options.reply ? await options.reply(effect) : { status: 200 };
        if (reply.transport === 'fetch') {
          const response = await request.fetch?.('https://vault-provider.invalid/v1/messages', { method: 'POST', body: effect.prompt });
          if (!response?.ok) throw new Error(`${response?.status} ${await response?.text()}`);
        } else await request.onResponse?.({ status: reply.status, headers: reply.headers ?? {} }, model);
        stream.push({ type: 'start', partial: output });
        if (reply.status >= 400) throw new Error(reply.error ?? `HTTP ${reply.status}`);
        const block = { type: 'text' as const, text: '' };
        output.content.push(block);
        stream.push({ type: 'text_start', contentIndex: 0, partial: output });
        block.text = effect.key;
        stream.push({ type: 'text_delta', contentIndex: 0, delta: effect.key, partial: output });
        stream.push({ type: 'text_end', contentIndex: 0, content: effect.key, partial: output });
        if (reply.afterText) throw new Error(reply.afterText);
        stream.push({ type: 'done', reason: 'stop', message: output });
      } catch (error) {
        output.stopReason = 'error';
        output.errorMessage = error instanceof Error ? error.message : String(error);
        stream.push({ type: 'error', reason: 'error', error: output });
      } finally {
        stream.end();
      }
    })();
    return stream;
  };
  const provider: Provider = {
    id: providerId, name: 'Vault test provider',
    auth: { apiKey: { name: 'Explicit test credential', async resolve({ credential }) {
      return credential?.key ? { auth: { apiKey: credential.key } } : undefined;
    } } },
    getModels: () => [...options.chats ?? [chat]],
    getAllModels: () => [...options.chats ?? [chat], image, classifier],
    ...(options.filterAllModels ? { filterAllModels: options.filterAllModels } : {}),
    stream: transport,
    streamSimple: transport,
    async generateImages(model, _context, request) {
      if (!request?.apiKey) throw new Error('Image transport received no credential');
      imageEffects.push(request.apiKey);
      return {
        api: model.api, provider: model.provider, model: model.id,
        output: [{ type: 'text', text: request.apiKey }], stopReason: 'stop', timestamp: 0,
      };
    },
    async classify(model, _context, request) {
      if (!request?.apiKey) throw new Error('Classifier transport received no credential');
      classifierEffects.push(request.apiKey);
      return {
        api: model.api, provider: model.provider, model: model.id,
        answers: { account: { type: 'choice', choice: request.apiKey, probabilities: { [request.apiKey]: 1 }, confidence: 1 } },
        stopReason: 'stop', timestamp: 0,
      };
    },
  };
  const models = await createVaultModels({
    profileId: 'profile', workspaceId: options.workspaceId ?? 'workspace-b', vault, pins,
    modelsStore: new InMemoryModelsStore(), providers: [provider], gate: options.gate ?? createRequestGate(),
    ...(options.settings ? { settings: options.settings } : {}),
  });
  const chatModel = models.getModel(providerId, chat.id);
  const imageModel = models.getModelOfType('image', providerId, image.id);
  const classifierModel = models.getModelOfType('classifier', providerId, classifier.id);
  if (!chatModel || !imageModel || !classifierModel) throw new Error('Test provider was not admitted');
  // Initialization may resolve auth to restore the catalog; assertions below observe dispatch only.
  resolutions.length = 0;
  return { models, chatModel, imageModel, classifierModel, effects, resolutions, imageEffects, classifierEffects, pins, failures, spends, spent };
}

const context = { messages: [{ role: 'user' as const, content: 'request', timestamp: 0 }] };
const imageContext = { input: [{ type: 'text' as const, text: 'draw a square' }] };
const classifierContext = {
  state: { request: 'identify selected account' },
  questions: { account: { type: 'choice' as const, instructions: 'Identify the account.', criteria: { alpha: 'First account', beta: 'Second account' } } },
};

describe('vault-bound provider dispatch', () => {
  it('offers only models one of the profile\'s accounts can use: a classifier a sign-in cannot reach is not available, and is with an API key', async () => {
    // As OpenAI's provider: a ChatGPT sign-in reaches its chat models but none of its classifiers.
    const filterAllModels: Provider['filterAllModels'] = (models, credential) => credential?.type === 'oauth' ? models.filter(model => !isModelType(model, 'classifier')) : models;
    const signedIn = await fixture({ filterAllModels });
    expect((await signedIn.models.getAvailableOfType('classifier')).map(model => model.id)).toEqual([]);
    expect((await signedIn.models.getAvailable()).map(model => model.id)).toEqual([chat.id]);
    const keyed = await fixture({ filterAllModels, accountType: 'api_key' });
    expect((await keyed.models.getAvailableOfType('classifier')).map(model => model.id)).toEqual([classifier.id]);
  });

  it('disables legacy Codex even with profile overrides while retaining supported OpenAI', () => {
    const settings = { 'providers.models': { 'openai-codex': { name: 'Re-enabled legacy Codex' } } };
    const providers = describeCloudProviders(settings);
    expect(providers.find(provider => provider.id === 'openai-codex')).toBeUndefined();
    expect(providers.find(provider => provider.id === 'openai')).toMatchObject({ supportsOAuth: true, supportsApiKey: true });
    expect(listCloudModels(settings, {}, [{ id: 'codex', provider: 'openai-codex', type: 'oauth', revision: 1, expiresAt: null, identity: null }], Date.now())).toEqual([]);
  });

  it('uses each chat model with its roles\' lowest context limit, keeps unlimited models at their own window, and requests still pass', async () => {
    const large = { ...chat, contextWindow: 1_000_000 };
    const test = await fixture({
      chats: [chat, { ...large, id: 'deep' }, { ...large, id: 'wide' }],
      settings: { modelRoles: { default: `${providerId}/wide`, deep: `${providerId}/deep`, taste: `${providerId}/deep` }, contextLimits: { deep: 200_000, taste: 120_000 } },
    });
    // Two roles on one model share the lower limit; a model no role limits keeps its own window.
    expect([chat.id, 'deep', 'wide'].map(id => test.models.getModel(providerId, id)?.contextWindow)).toEqual([8192, 120_000, 1_000_000]);
    const deep = test.models.getModel(providerId, 'deep');
    if (!deep) throw new Error('Limited model missing');
    expect((await test.models.completeSimple(deep, context)).stopReason).toBe('stop');
  });

  it('serves a pinned model the catalog no longer lists, with its role\'s context limit, on the view\'s own pins only', async () => {
    const retired = { ...chat, id: 'retired', name: 'Retired chat', contextWindow: 1_000_000 };
    const test = await fixture({ settings: { modelRoles: { default: `${providerId}/retired` }, contextLimits: { default: 120_000 } } });
    const pins = served();
    const view = await test.models.scope({ pins, pinnedModels: [retired] });
    expect(test.models.getModel(providerId, 'retired')).toBeUndefined();
    const pinned = view.getModel(providerId, 'retired');
    expect(pinned).toEqual({ ...retired, contextWindow: 120_000 });
    expect(view.getModel(providerId, chat.id)).toEqual(chat);
    if (!pinned) throw new Error('Pinned model missing');
    expect((await view.completeSimple(pinned, context)).content).toEqual([{ type: 'text', text: 'alpha:original' }]);
    expect(await pins.read(providerId)).toEqual({ credentialId: 'alpha' });
    expect(await test.pins.read(providerId)).toBeNull();
  });

  it('takes a percentage of whatever the role\'s model reads, once, also of a pinned model the catalog no longer lists', async () => {
    const percents = (role: string, percent: number, tokens: number) => ({ contextLimits: { [role]: tokens }, providers: { contextPercents: [{ role, percent, tokens }] } });
    const large = { ...chat, id: 'large', contextWindow: 200_000 };
    // Saved while the role had a model of a million tokens.
    const test = await fixture({ chats: [chat, large], settings: { modelRoles: { default: `${providerId}/large` }, ...percents('default', 80, 800_000) } });
    const limited = test.models.getModel(providerId, 'large');
    if (!limited) throw new Error('Limited model missing');
    expect([limited.contextWindow, test.models.ownWindow(limited)]).toEqual([160_000, 200_000]);
    const retired = { ...chat, id: 'retired', contextWindow: 160_000 };
    const gone = await fixture({ settings: { modelRoles: { default: `${providerId}/retired` }, ...percents('default', 80, 160_000) } });
    const view = await gone.models.scope({ pins: served(), pinnedModels: [retired] });
    expect(view.getModel(providerId, 'retired')?.contextWindow).toBe(160_000);
  });

  it('starts every conversation of a workspace on one account and another workspace on the other', async () => {
    // Each catalog here stands for one conversation's view.
    const conversations = await Promise.all([fixture({ workspaceId: 'workspace-b' }), fixture({ workspaceId: 'workspace-b' }), fixture({ workspaceId: 'workspace-a' })]);
    const answers = await Promise.all(conversations.map(test => test.models.completeSimple(test.chatModel, context)));
    expect(answers.map(answer => answer.content)).toEqual([
      [{ type: 'text', text: 'alpha:original' }], [{ type: 'text', text: 'alpha:original' }], [{ type: 'text', text: 'beta:original' }],
    ]);
  });

  it('keeps an account its Claude subscription limit rejected out until the reset, then uses it again', async () => {
    let now = 1_000_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const reset = 1_000_000_000 + 5 * 3600;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(
      { type: 'error', error: { type: 'rate_limit_error', message: 'This request would exceed your account\'s rate limit.' } },
      { status: 429, headers: { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-reset': String(reset) } },
    ));
    let limited = true;
    const test = await fixture({ async reply(request) {
      return limited && request.key.startsWith('alpha:') ? { status: 429, transport: 'fetch' } : { status: 200 };
    } });
    expect((await test.models.completeSimple(test.chatModel, context)).content).toEqual([{ type: 'text', text: 'beta:original' }]);
    expect(test.failures).toMatchObject([{ credentialId: 'alpha', kind: 'rotate', until: reset * 1000 }]);
    now = reset * 1000 - 1;
    expect((await test.models.completeSimple(test.chatModel, context)).content).toEqual([{ type: 'text', text: 'beta:original' }]);
    limited = false;
    now = reset * 1000;
    expect((await test.models.completeSimple(test.chatModel, context)).content).toEqual([{ type: 'text', text: 'alpha:original' }]);
    expect(test.effects.map(effect => effect.key)).toEqual(['alpha:original', 'beta:original', 'beta:original', 'alpha:original']);
  });

  it('ends a turn whose account runs out mid-answer without replaying it, and starts the next request on the other account', async () => {
    const test = await fixture({ async reply(request) {
      return request.key.startsWith('alpha:') ? { status: 200, afterText: 'You have reached your usage limit.' } : { status: 200 };
    } });
    const interrupted = await test.models.completeSimple(test.chatModel, context);
    expect(interrupted).toMatchObject({ stopReason: 'error', content: [{ type: 'text', text: 'alpha:original' }] });
    expect(interrupted.errorMessage).toMatch(/^You have reached your usage limit\.\n\nalpha ran out until .+; the next turn uses another account\.$/u);
    expect(test.effects.map(effect => effect.key)).toEqual(['alpha:original']);
    expect((await test.models.completeSimple(test.chatModel, context)).content).toEqual([{ type: 'text', text: 'beta:original' }]);
  });

  it('refreshes a rejected OAuth token on the same account before considering a sibling', async () => {
    const test = await fixture({ async reply(request) {
      return request.key === 'alpha:original' ? { status: 401, error: 'Unauthorized' } : { status: 200 };
    } });
    const result = await test.models.completeSimple(test.chatModel, context);
    expect(result.content).toEqual([{ type: 'text', text: 'alpha:refreshed' }]);
    expect(test.effects.map(effect => effect.key)).toEqual(['alpha:original', 'alpha:refreshed']);
    expect((await test.pins.read(providerId))?.credentialId).toBe('alpha');
  });

  it('rotates after a failed forced refresh and returns the successful sibling response', async () => {
    const test = await fixture({ async reply(request) {
      return request.key.startsWith('alpha:') ? { status: 401, error: 'Unauthorized' } : { status: 200 };
    } });
    const result = await test.models.completeSimple(test.chatModel, context);
    expect(result.content).toEqual([{ type: 'text', text: 'beta:original' }]);
    expect(test.effects.map(effect => effect.key)).toEqual(['alpha:original', 'alpha:refreshed', 'beta:original']);
    expect((await test.pins.read(providerId))?.credentialId).toBe('beta');
  });

  it('terminates after each account and its forced refresh have been rejected', async () => {
    const test = await fixture({ async reply() { return { status: 401, error: 'Unauthorized' }; } });
    const result = await test.models.completeSimple(test.chatModel, context);
    expect(result.stopReason).toBe('error');
    expect(test.effects.map(effect => effect.key)).toEqual([
      'alpha:original', 'alpha:refreshed', 'beta:original', 'beta:refreshed',
    ]);
  });

  it('moves a request off an account whose token refresh the provider refused, and skips that account after', async () => {
    const test = await fixture({ refusedRefresh: ['alpha'] });
    expect((await test.models.completeSimple(test.chatModel, context)).content).toEqual([{ type: 'text', text: 'beta:original' }]);
    expect(test.resolutions).toEqual([{ accountId: 'alpha', refresh: false }, { accountId: 'beta', refresh: false }]);
    test.resolutions.length = 0;
    expect((await test.models.completeSimple(test.chatModel, context)).content).toEqual([{ type: 'text', text: 'beta:original' }]);
    expect(test.resolutions).toEqual([{ accountId: 'beta', refresh: false }]);
  });

  it('names every account whose sign-in was refused in one message when none is left', async () => {
    const test = await fixture({ refusedRefresh: ['alpha', 'beta'] });
    const message = 'No Vault test provider account could be used: alpha@example.com was refused (HTTP 400, invalid_grant); beta@example.com was refused (HTTP 400, invalid_grant). Sign them in again in Inference → Connections.';
    expect((await test.models.completeSimple(test.chatModel, context)).errorMessage).toBe(message);
    expect(test.effects).toEqual([]);
    // The next request finds no account left before it resolves any.
    test.resolutions.length = 0;
    expect((await test.models.completeSimple(test.chatModel, context)).errorMessage).toBe(message);
    expect(test.resolutions).toEqual([]);
  });

  it('takes an account out for sign-in when the provider refuses its refreshed token, and names the move when the next account fails', async () => {
    const test = await fixture({ async reply(request) {
      return request.key.startsWith('alpha:')
        ? { status: 401, error: '401 {"type":"error","error":{"type":"authentication_error","message":"Invalid bearer token sk-ant-secret"}}' }
        : { status: 400, error: 'Prompt is too long' };
    } });
    const result = await test.models.completeSimple(test.chatModel, context);
    expect(test.failures).toEqual([{ profileId: 'profile', credentialId: 'alpha', kind: 'signIn', reason: 'HTTP 401, authentication_error' }]);
    expect(result.errorMessage).toBe('Vault test provider account alpha@example.com was refused (HTTP 401, authentication_error): sign it in again in Inference → Connections. GitSpace moved to beta@example.com.\n\nPrompt is too long');
  });

  it.each([403, 429])('rotates HTTP %i account failures without refreshing the rejected account', async status => {
    const test = await fixture({ async reply(request) {
      return request.key.startsWith('alpha:') ? { status, error: 'Account request rejected' } : { status: 200 };
    } });
    const result = await test.models.completeSimple(test.chatModel, context);
    expect(result.content).toEqual([{ type: 'text', text: 'beta:original' }]);
    expect(test.effects.map(effect => effect.key)).toEqual(['alpha:original', 'beta:original']);
    expect(test.resolutions).toEqual([{ accountId: 'alpha', refresh: false }, { accountId: 'beta', refresh: false }]);
  });

  it.each([403, 429])('does not rotate or refresh a concurrency rejection with HTTP %i', async status => {
    const test = await fixture({ async reply() { return { status, error: 'Too many concurrent requests' }; } });
    const result = await test.models.completeSimple(test.chatModel, context);
    expect(result.stopReason).toBe('error');
    expect(test.effects.map(effect => effect.key)).toEqual(['alpha:original']);
    expect(test.resolutions).toEqual([{ accountId: 'alpha', refresh: false }]);
  });

  it('rejects image and classifier credential overrides before any provider or transform effect', async () => {
    const test = await fixture();
    const initialImage = await test.models.generateImages(test.imageModel, imageContext);
    const initialClassification = await test.models.classify(test.classifierModel, classifierContext);
    expect(initialImage.output).toEqual([{ type: 'text', text: 'alpha:original' }]);
    expect(initialClassification.answers.account).toEqual({
      type: 'choice', choice: 'alpha:original', probabilities: { 'alpha:original': 1 }, confidence: 1,
    });
    test.imageEffects.length = 0;
    test.classifierEffects.length = 0;
    test.resolutions.length = 0;
    let transformed = false;
    const overrides: (Pick<ModelsImagesOptions, 'apiKey' | 'env' | 'transformHeaders'> & { client?: object })[] = [
      { apiKey: 'unadmitted-account' },
      { env: { PROVIDER_API_KEY: 'unadmitted-account' } },
      { transformHeaders(headers: ProviderHeaders) { transformed = true; return headers; } },
      { client: { apiKey: 'unadmitted-account' } },
    ];
    for (const override of overrides) {
      await expect(test.models.generateImages(test.imageModel, imageContext, override)).rejects.toBeInstanceOf(Error);
      await expect(test.models.classify(test.classifierModel, classifierContext, override)).rejects.toBeInstanceOf(Error);
    }
    expect(test.imageEffects).toEqual([]);
    expect(test.classifierEffects).toEqual([]);
    expect(test.resolutions).toEqual([]);
    expect(transformed).toBe(false);
  });
});

const ask = (prompt: string) => ({ messages: [{ role: 'user' as const, content: prompt, timestamp: 0 }] });

/** A provider whose uploads are answered only when the test says, and a gate that counts the requests asking it. */
function heldUploads() {
  const uploads: { prompt: string; respond(): void }[] = [];
  let asked = 0;
  const watchers: { ready(): boolean; resolve(): void }[] = [];
  const changed = () => {
    for (const watcher of [...watchers]) if (watcher.ready()) { watchers.splice(watchers.indexOf(watcher), 1); watcher.resolve(); }
  };
  /** Settles once `ready` holds. */
  const until = (ready: () => boolean) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    watchers.push({ ready, resolve });
    changed();
    return promise;
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    uploads.push({ prompt: typeof init?.body === 'string' ? init.body : '', respond: () => resolve(Response.json({})) });
    changed();
    return promise;
  });
  const inner = createRequestGate();
  const gate: RequestGate = { acquire(signal) { asked++; changed(); return inner.acquire(signal); } };
  return { uploads, gate, asked: () => asked, until };
}

describe('people paying with their own accounts', () => {
  // Rina has spent less today than Maya; Ada starts the turns and has no account of her own.
  const maya: CredentialAccount = { ...pool[0]!, id: 'maya', label: 'Maya’s account', owner: 'maya', spentToday: 5 };
  const rina: CredentialAccount = { ...pool[0]!, id: 'rina', label: 'Rina’s account', owner: 'rina', spentToday: 1 };
  /** The workspace's rotation: `people` hold the handle; an owned account that paid becomes the sticky one. */
  function holding(people: readonly string[]) {
    const state = { people, sticky: null as string | null, paid: [] as string[] };
    const rotation: CredentialRotation = {
      async payers() { return { actor: 'ada', people: state.people, sticky: state.sticky }; },
      async paid(_provider, account) { state.paid.push(account.id); if (account.owner !== undefined) state.sticky = account.id; },
    };
    return { state, rotation };
  }
  const text = (result: AssistantMessage) => result.content;

  it('pays with the holder who spent least today, records the spending, and stays on the account that paid until it is out', async () => {
    let now = 1_000_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let limited = true;
    const test = await fixture({ owned: [maya, rina], async reply(request) { return limited && request.key.startsWith('rina:') ? { status: 429, error: 'usage limit reached' } : { status: 200 }; } });
    const { state, rotation } = holding(['ada', 'maya', 'rina']);
    const view = await test.models.scope({ pins: test.pins, rotation });
    expect(text(await view.completeSimple(test.chatModel, context))).toEqual([{ type: 'text', text: 'maya:original' }]);
    expect(test.effects.map(effect => effect.key)).toEqual(['rina:original', 'maya:original']);
    expect(test.failures).toMatchObject([{ profileId: 'personal:rina', credentialId: 'rina', kind: 'rotate' }]);
    // The spending is the last thing a request records, once the stream ends and after its result settles.
    await test.spent(1);
    expect(test.spends).toEqual([{ profileId: 'profile', credentialId: 'maya', model: `${providerId}/chat`, input: 4, output: 2, costUsd: 0.25 }]);
    expect(await test.pins.read(providerId)).toEqual({ credentialId: 'maya', owner: 'maya' });
    // Rina's account is back and she still spent less, but Maya's stays sticky.
    limited = false;
    now += 3_600_000;
    expect(text(await view.completeSimple(test.chatModel, context))).toEqual([{ type: 'text', text: 'maya:original' }]);
    await test.spent(2);
    expect(state.paid).toEqual(['maya', 'maya']);
  });

  it('puts each spend on the turn its view was scoped to, whoever paid', async () => {
    const test = await fixture({ owned: [maya, rina] });
    const attribution = { principalId: 'ada', projectId: 'bakery', workspaceId: 'menu' };
    const view = await test.models.scope({ pins: test.pins, rotation: holding(['ada', 'maya', 'rina']).rotation, attribution });
    await view.completeSimple(test.chatModel, context);
    await test.spent(1);
    expect(test.spends.map(spend => spend.attribution)).toEqual([attribution]);
  });

  it('falls back to the team when every holder\'s account is out', async () => {
    const test = await fixture({ owned: [maya, rina], async reply(request) { return request.key.startsWith('alpha:') || request.key.startsWith('beta:') ? { status: 200 } : { status: 429, error: 'usage limit reached' }; } });
    const view = await test.models.scope({ pins: test.pins, rotation: holding(['ada', 'maya', 'rina']).rotation });
    expect(text(await view.completeSimple(test.chatModel, context))).toEqual([{ type: 'text', text: 'alpha:original' }]);
    expect(test.failures.map(failure => failure.profileId)).toEqual(['personal:rina', 'personal:maya']);
    await test.spent(1);
    expect(test.spends.map(spend => spend.credentialId)).toEqual(['alpha']);
  });

  it('moves off a holder\'s account whose sign-in the provider refused, and skips it after', async () => {
    const test = await fixture({ owned: [maya, rina], refusedRefresh: ['rina'] });
    const view = await test.models.scope({ pins: test.pins, rotation: holding(['ada', 'maya', 'rina']).rotation });
    expect(text(await view.completeSimple(test.chatModel, context))).toEqual([{ type: 'text', text: 'maya:original' }]);
    test.resolutions.length = 0;
    expect(text(await view.completeSimple(test.chatModel, context))).toEqual([{ type: 'text', text: 'maya:original' }]);
    expect(test.resolutions).toEqual([{ accountId: 'maya', refresh: false }]);
  });

  it('stops paying with a holder\'s account at the next request once they let go', async () => {
    const test = await fixture({ owned: [maya, rina] });
    const { state, rotation } = holding(['ada', 'maya', 'rina']);
    const view = await test.models.scope({ pins: test.pins, rotation });
    expect(text(await view.completeSimple(test.chatModel, context))).toEqual([{ type: 'text', text: 'rina:original' }]);
    state.people = ['ada', 'maya'];
    expect(text(await view.completeSimple(test.chatModel, context))).toEqual([{ type: 'text', text: 'maya:original' }]);
    state.people = ['ada'];
    expect(text(await view.completeSimple(test.chatModel, context))).toEqual([{ type: 'text', text: 'alpha:original' }]);
  });

  it('serves exactly as before when no holder has an account of their own', async () => {
    const plain = await fixture();
    const rotating = await fixture();
    const { state, rotation } = holding(['ada', 'maya', 'rina']);
    const view = await rotating.models.scope({ pins: rotating.pins, rotation });
    for (let request = 0; request < 3; request++) {
      expect(text(await view.completeSimple(rotating.chatModel, context))).toEqual(text(await plain.models.completeSimple(plain.chatModel, context)));
    }
    expect(rotating.effects).toEqual(plain.effects);
    expect(state.sticky).toBeNull();
  });
});

describe('workspace request gate', () => {
  it('lets two of the object\'s requests upload at once, across its views, and starts the next when one is answered', async () => {
    const held = heldUploads();
    const test = await fixture({ gate: held.gate, async reply() { return { status: 200, transport: 'fetch' }; } });
    const views = [test.models, test.models, await test.models.scope({ pins: served() }), await test.models.scope({ pins: served() })];
    const answers = views.map((view, index) => view.completeSimple(test.chatModel, ask(`request ${index}`)));
    await held.until(() => (held.asked() === 4 && held.uploads.length === 2) || held.uploads.length > 2);
    expect(held.uploads).toHaveLength(2);
    expect(test.effects).toHaveLength(2);
    held.uploads[0]!.respond();
    await held.until(() => held.uploads.length === 3);
    held.uploads[1]!.respond();
    held.uploads[2]!.respond();
    await held.until(() => held.uploads.length === 4);
    held.uploads[3]!.respond();
    expect((await Promise.all(answers)).map(answer => answer.stopReason)).toEqual(['stop', 'stop', 'stop', 'stop']);
    expect(held.uploads.map(upload => upload.prompt).sort()).toEqual(['request 0', 'request 1', 'request 2', 'request 3']);
  });

  it('frees the place of a request that fails before it uploads', async () => {
    const held = heldUploads();
    const test = await fixture({ gate: held.gate, async reply(request) {
      return request.prompt === 'unbuildable' ? { status: 400, error: 'Request could not be built' } : { status: 200, transport: 'fetch' };
    } });
    expect(await test.models.completeSimple(test.chatModel, ask('unbuildable'))).toMatchObject({ stopReason: 'error', errorMessage: 'Request could not be built' });
    const answers = ['first', 'second', 'third'].map(prompt => test.models.completeSimple(test.chatModel, ask(prompt)));
    await held.until(() => (held.asked() === 4 && held.uploads.length === 2) || held.uploads.length > 2);
    expect(held.uploads).toHaveLength(2);
    held.uploads[0]!.respond();
    held.uploads[1]!.respond();
    await held.until(() => held.uploads.length === 3);
    held.uploads[2]!.respond();
    expect((await Promise.all(answers)).map(answer => answer.stopReason)).toEqual(['stop', 'stop', 'stop']);
  });

  it('drops a waiting request whose signal aborts, with its reason, without taking a place', async () => {
    const held = heldUploads();
    const test = await fixture({ gate: held.gate, async reply() { return { status: 200, transport: 'fetch' }; } });
    const running = ['first', 'second'].map(prompt => test.models.completeSimple(test.chatModel, ask(prompt)));
    await held.until(() => held.uploads.length === 2);
    const stop = new AbortController();
    const stopped = test.models.completeSimple(test.chatModel, ask('stopped'), { signal: stop.signal });
    await held.until(() => held.asked() === 3 || held.uploads.length > 2);
    expect(held.uploads).toHaveLength(2);
    stop.abort(new Error('Conversation stopped'));
    expect(await stopped).toMatchObject({ stopReason: 'error', errorMessage: 'Conversation stopped' });
    const next = test.models.completeSimple(test.chatModel, ask('next'));
    await held.until(() => held.asked() === 4);
    held.uploads[0]!.respond();
    await held.until(() => held.uploads.length === 3);
    expect(held.uploads[2]!.prompt).toBe('next');
    held.uploads[1]!.respond();
    held.uploads[2]!.respond();
    expect((await Promise.all([...running, next])).map(answer => answer.stopReason)).toEqual(['stop', 'stop', 'stop']);
    expect(test.effects.map(effect => effect.prompt)).not.toContain('stopped');
  });
});
