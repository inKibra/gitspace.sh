import { createModels, lazyStream, type Api, type Model, type Context, type TranscriptContext, type ApiStreamOptions, type ModelsApiStreamOptions, type AnyModel, type Models, type ModelsStore, type Provider, type AuthResult, type AssistantMessage, type AssistantMessageEvent, type AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { z } from 'zod';
import { isModelType } from '@earendil-works/pi-ai';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
import type { Credential, ProviderResponse } from '@earendil-works/pi-ai';
import { limitContextWindows } from './catalog.js';
import { companyModel, companyProviderOf } from './connections.js';
import { companyProvider } from '@gitspace/protocol-runtime/model-providers';
import { accountOut, classifyAuthFailure, noAccountLeft, notUsedNote, orderedAccounts, providerResetAt, refusedSignInNote, type VaultAccess, type CredentialAccount, type CredentialPins, type Payers, type ResolvedCredential, type SpendAttribution, type CreditMeter } from './selection.js';
import { withCatalogRows, type ProfileCatalog } from './account-models.js';
import { sameModel, type ReadyModel } from './named-models.js';
import { contextWindowLimits } from './admission.js';
import { attemptOptions, createAttemptRunner, inferenceProviderSource, noAmbientAuth, profileProviders, resolveRequestAuth, type AttemptRequest, type AttemptRunner, type ModelAttempt, type WebSearchAttempt } from './attempts.js';
import { GITSPACE_PROVIDER } from '@gitspace/protocol/credits';
import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { estimatedInputTokens, holdMicros, settlement, type ReportedUsage } from './metering.js';
import type { GatewayTags } from './gitspace.js';
import type { WebSearchAnswer, WebSearchRequest } from './web-search.js';
import { fitRequestImages, imageLimits } from './image-limits.js';
import { personalCredentialsId, type InferenceProfile } from '@gitspace/protocol/inference';
import { fastServingProvider } from './fast.js';
import { claudeCode } from './claude-code-request.js';
import type { RequestGate, RequestPermit } from './request-gate.js';
export * from './selection.js';
export * from './catalog.js';
export * from './admission.js';
export * from './models-store.js';
export * from './run-models.js';
export * from './helpers.js';
export * from './published-catalog.js';
export * from './vision.js';
export * from './request-gate.js';
export * from './image-requests.js';
export * from './attempts.js';
export * from './gitspace.js';
export * from './web-search.js';
export * from './metering.js';
export * from './account-models.js';
export * from './connections.js';
export * from './named-models.js';
export { claudeCode, XxHash64, type ClaudeCodeTransport } from './claude-code-request.js';
export { imageDimensions, omitLostImages } from './image-limits.js';
export type { AttachmentRendition } from './attachments.js';

/** A connection that broke, was refused or timed out, as the system names it. */
const CONNECTION_CODE = /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH)\b/u;
/** `message` in words pi tries a request again for (`isRetryableAssistantError`): it knows a lost connection by its
 * sentences, and stops at the bare code a client on Node's `http` passes on ("read ECONNRESET"). */
function connectionWords(message: string): string {
  return CONNECTION_CODE.test(message) ? `Connection error: ${message}` : message;
}

export type VaultModelsOptions = {
  profileId: string;
  /** Every conversation of a workspace starts on the same account; see `orderedAccounts`. */
  workspaceId: string;
  vault: VaultAccess;
  pins: CredentialPins;
  modelsStore: ModelsStore;
  providers?: readonly Provider[];
  settings?: InferenceProfile['settings'];
  /** The workspace object's gate, shared by all of its catalogs: every attempt holds a permit while it builds and
   * uploads its body. */
  gate: RequestGate;
  /** Where each request attempt is built and sent: in a workspace, the inference worker, so the object holds neither
   * request bodies nor images; in this isolate by default (`createAttemptRunner`). */
  run?: AttemptRunner;
  /** The default runner's gateway fetch, for GitSpace models (`AttemptRunnerOptions.gatewayFetch`). */
  gatewayFetch?: typeof fetch;
};
/** Who may pay a request's model calls with their own accounts, read at each call (TEAMS-DESIGN §7: a holder who let go
 * stops paying at the next call), and what each call that succeeded was paid with. */
export type CredentialRotation = {
  payers(provider: string): Promise<Payers>;
  /** `account` served a call: an owned one becomes the sticky one for its provider. */
  paid(provider: string, account: CredentialAccount): Promise<void>;
};
/** What one admitted request adds to its profile's catalog. `pinnedModels`: the model it was admitted with, at each
 * provider it may use it at (`RunnableModel.at`); each resolves as it was admitted even after the catalog changes or
 * drops it. Without `rotation` only the profile's accounts pay; `attribution` goes on each spend. */
export type VaultModelsScope = { pins: CredentialPins; fastMode?: boolean; pinnedModels?: readonly AnyModel[]; rotation?: CredentialRotation; attribution?: SpendAttribution };
/** A request's spending, as pi reports it on a result: what is missing counts as none. */
const SpendingSchema = z.object({ usage: z.object({ input: z.number(), output: z.number(), cacheRead: z.number().default(0), cacheWrite: z.number().default(0), cost: z.object({ total: z.number() }) }) });
/** A profile's models as one request uses them, with web search by a model's built-in search tool on the profile's
 * accounts (chosen, refreshed and rotated as for its requests), which throws naming the provider's refusal. `ready`
 * says which of them an account serves now, so a role goes on to what it falls back to while its first model is out.
 * `among(at)`: the same models, where a request for the model of `at` uses the accounts of each provider there.
 * `ownWindow`: what a model reads at its provider, before the roles' context limits lower it. */
export type ProfileModels = Models & { webSearch(model: Model<Api>, search: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchAnswer>; ready(): Promise<ReadyModel>; among(at: readonly AnyModel[]): ProfileModels; ownWindow(model: Model<Api>): number };
/** A profile's catalog (served with `pins`, never in fast mode) and the views its requests share it through. */
export type VaultModels = ProfileModels & {
  /** A view of this catalog for one request: its own credential pins, serving mode, Claude Code session and pinned
   * models. Provider data, the published-catalog overlay and refreshes stay this catalog's. */
  scope(request: VaultModelsScope): Promise<ProfileModels>;
};
/** One request on one account. It reports the provider's answer, error statuses included (pi's `onResponse` misses a
 * rejected Anthropic request), so a failure knows the provider's reset. It holds a gate permit from before its body is
 * built until the provider answers (`fetch` settles, or the runner reports the response); `release` frees it sooner.
 * A GitSpace attempt carries the ledger id of its hold (`gateway`). */
type Attempt = { fetch: typeof fetch; observe(response: ProviderResponse): void; release(): void; status?: number; headers: Readonly<Record<string, string>>; gateway?: GatewayTags };
/** What a request is estimated to send and may receive, for a GitSpace hold. */
type RequestSize = () => { inputTokens: number; maxTokens: number };
/** A chat request's size: its estimated input, and output up to its `maxTokens`, else the model's. */
function sized(model: Model<Api>, context: Context, maxTokens: number | undefined): RequestSize {
  return () => ({ inputTokens: estimatedInputTokens(context), maxTokens: maxTokens ?? model.maxTokens });
}
/** A GitSpace attempt's hold: its ledger id, the input it was estimated at, and the meter that settles it. */
type Hold = { id: string; inputTokens: number; meter: CreditMeter };
/** The header naming AI Gateway's log of a request. */
const GATEWAY_LOG_HEADER = 'cf-aig-log-id';
const credentialHeader = /^(?:authorization|proxy-authorization|x-api-key|api-key|x-goog-api-key|x-amz-security-token|cookie|host|chatgpt-account-id)$/iu;

function rejectOverrides(options: unknown): void {
  if (!options || typeof options !== 'object') return;
  for (const [key, value] of Object.entries(options)) {
    if (value === undefined) continue;
    // pi passes `onPayload` on every request (its `beforeProviderRequest` hooks); it never reaches the request sent:
    // functions do not cross to the inference worker (`attemptOptions`), whose attempt shapes the body itself.
    if (['apiKey', 'env', 'fetch', 'transformHeaders', 'credentials', 'profile', 'bearerToken', 'baseUrl', 'client', 'region', 'project', 'location', 'endpoint'].includes(key)) throw new Error(`Profile-managed inference forbids request override ${key}`);
    if (key === 'headers' && value && typeof value === 'object' && Object.keys(value).some(name => credentialHeader.test(name))) throw new Error('Profile-managed inference forbids credential headers');
    if (key === 'providerOptions') rejectOverrides(value);
  }
}

/**
 * A subscription's request, as sent: its plan pays for it, so its usage records tokens and no cost (cost is what a
 * per-token account is billed). A Claude subscription request also declares its whole current tool set up front
 * instead of announcing mid-conversation changes (`tool_addition`/`tool_removal` blocks, which pi-ai sends for models
 * that support them). Every request Anthropic refused as a third-party app's (billed to extra usage) carried 40 or more
 * of those blocks, whatever its size; Claude Code's own requests are not known to send them. A tool-set change then
 * restarts the prompt cache. Nor does it use message threads, which pi-ai turns on for every model on Anthropic's API:
 * a thread's `continue` request carries no system prompt (so no billing block, and it is refused before sending), and
 * every threaded request adds a `thread` field and a beta Claude Code does not send.
 */
function subscriptionModel(model: Model<Api>): Model<Api> {
  const unpriced = { ...model, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  if (model.api !== 'anthropic-messages') return unpriced;
  return { ...unpriced, compat: { ...model.compat, supportsMidConvoToolChanges: false, supportsMessageThreads: false } };
}
/** Sign-ins whose credential is billed per token (OpenRouter's sign-in issues a credit-funded API key): their requests
 * keep their cost. */
const PER_TOKEN_SIGN_INS: Readonly<Record<string, true>> = { openrouter: true };

export async function createVaultModels(options: VaultModelsOptions): Promise<VaultModels> {
  const settings = options.settings ?? {};
  // The vault's catalog for this profile, by provider; until the first refresh, pi-ai's pinned rows.
  let catalogRows: ProfileCatalog = {};
  const listed = profileProviders(settings, (options.providers ?? inferenceProviderSource()).map(provider => withCatalogRows(provider, () => catalogRows[provider.id])));
  const run = options.run ?? createAttemptRunner({ providers: () => listed, ...(options.gatewayFetch ? { gatewayFetch: options.gatewayFetch } : {}) });
  const catalog = (list: readonly Provider[]) => {
    const models = createModels({ authContext: noAmbientAuth, modelsStore: options.modelsStore });
    for (const provider of list) models.setProvider({ ...provider, auth: { apiKey: { name: 'Public catalog', resolve: async () => ({ auth: { apiKey: 'catalog-only' }, source: 'Public catalog' }) } } });
    return models;
  };
  // Every chat model carries the window its roles' context limits allow, published and pinned models too: roles are
  // resolved again over the catalog each refresh publishes.
  const limits = (list: readonly Provider[], admitted: readonly AnyModel[] = []) => contextWindowLimits(settings, catalog(list), admitted);
  let limit = limits(listed);
  const limited = (model: Model<Api>) => limit(model);
  const providers = listed.map(provider => limitContextWindows(provider, limited));
  const registry = catalog(providers);
  const refresh: Models['refresh'] = async request => {
    try { catalogRows = await options.vault.catalog(options.profileId, request?.force === true); }
    catch (error) { return { aborted: false, errors: new Map([['vault', error instanceof Error ? error : new Error(String(error))]]) }; }
    limit = limits(listed);
    return { aborted: false, errors: new Map() };
  };
  const rowKey = (model: AnyModel) => `${model.type ?? 'chat'}:${model.id}`;
  const rows = (provider: Provider): readonly AnyModel[] => provider.getAllModels?.() ?? provider.getModels();
  /** The providers a request lists: this catalog's, with each pinned model in place of the row it was admitted as. */
  function scopedProviders(pinnedModels: readonly AnyModel[]): readonly Provider[] {
    if (!pinnedModels.length) return providers;
    const pinned = listed.map(provider => {
      const own = pinnedModels.filter(model => model.provider === provider.id);
      if (!own.length) return provider;
      const all = () => {
        const merged = new Map(rows(provider).map(model => [rowKey(model), model]));
        for (const model of own) merged.set(rowKey(model), model);
        return [...merged.values()];
      };
      return { ...provider, getAllModels: all, getModels: () => all().filter(model => isModelType(model, 'chat')) };
    });
    // Roles resolve as they do over the catalog unless a pinned model has left it, when a limited role may resolve to it.
    const listedModel = (model: AnyModel) => { const provider = listed.find(candidate => candidate.id === model.provider); return !provider || rows(provider).some(row => rowKey(row) === rowKey(model)); };
    if (pinnedModels.every(listedModel)) return pinned.map((provider, index) => provider === listed[index] ? providers[index]! : limitContextWindows(provider, limited));
    const ownLimit = limits(pinned, pinnedModels);
    return pinned.map(provider => limitContextWindows(provider, ownLimit));
  }
  /** The catalog as one request uses it: `list`'s models, dispatched with `pins` and Claude Code's request shape; with
   * `rotation`, people's own accounts may pay; `attribution` goes on each spend it records. */
  async function view(list: readonly Provider[], pins: CredentialPins, fastMode: boolean, admitted: readonly AnyModel[], rotation?: CredentialRotation, attribution?: SpendAttribution): Promise<ProfileModels> {
    // One Claude Code session per view, for every attempt it makes wherever it runs.
    const session = { profileId: options.profileId, sessionId: crypto.randomUUID() };
    const claude = await claudeCode(session);
    const cloudFetch = claude.fetch;
    const providerById = new Map(list.map(provider => [provider.id, provider]));
    /** Best-effort, as pi's registry: a provider whose listing throws lists nothing. */
    function listing<T>(provider: string | undefined, read: (entry: Provider) => readonly T[]): T[] {
      const entry = provider === undefined ? undefined : providerById.get(provider);
      if (provider !== undefined && !entry) return [];
      return (entry ? [entry] : list).flatMap(candidate => { try { return [...read(candidate)]; } catch { return []; } });
    }
    function canonical(model: AnyModel): void {
      const known = listing(model.provider, rows).find(candidate => candidate.id === model.id && (candidate.type ?? 'chat') === (model.type ?? 'chat'));
      if (!known || JSON.stringify(known) !== JSON.stringify(model)) throw new Error(`Model ${model.provider}/${model.id} is not the canonical profile catalog model`);
      const provider = providerById.get(model.provider);
      if (!provider) throw new Error('Model provider is not admitted');
      const allowed = provider.filterAllModels
        ? provider.filterAllModels([known], undefined).length > 0
        : !isModelType(known, 'chat') || !provider.filterModels || provider.filterModels([known], undefined).length > 0;
      if (!allowed) throw new Error(`Model ${model.provider}/${model.id} is disabled in the inference profile`);
      if (model.headers && Object.keys(model.headers).some(name => credentialHeader.test(name))) throw new Error('Profile catalog contains credential headers');
    }
    /** Where an account is kept: a person's own under `personal:<owner>`, the profile's under the profile. */
    const storeOf = (owner: string | undefined) => owner === undefined ? options.profileId : personalCredentialsId(owner);
    async function resolveCredential(providerId: string, account: { credentialId: string; owner?: string }, people: readonly string[] | undefined, forceRefresh = false, signal?: AbortSignal): Promise<ResolvedCredential> {
      signal?.throwIfAborted();
      const resolved = await options.vault.resolve({ profileId: storeOf(account.owner), credentialId: account.credentialId, forceRefresh, ...(signal ? { signal } : {}), ...(people ? { people } : {}) });
      if (resolved.id !== account.credentialId || companyProvider(resolved.provider) !== companyProvider(providerId)) throw new Error('Vault returned a different account scope');
      return resolved;
    }
    /** Each dispatch gets its own Models/auth object; concurrent accounts never share a credential slot. */
    function bind(resolved: ResolvedCredential) {
      const admitted = providerById.get(resolved.provider);
      if (!admitted) throw new Error(`Unknown provider ${resolved.provider}`);
      const provider = companyProviderOf(admitted);
      const models = createModels({ authContext: noAmbientAuth, modelsStore: options.modelsStore });
      models.setProvider({ ...(fastMode ? fastServingProvider(provider) : provider), auth: { apiKey: { name: 'Profile vault', resolve: async ({ signal }) => { signal.throwIfAborted(); return { ...(await resolveRequestAuth(resolved, signal)), source: 'Profile vault' }; } } } });
      return models;
    }
    /** Models bound to `account`; a person's own account binds only while its owner may still pay. */
    async function bound(providerId: string, account: { credentialId: string; owner?: string }, signal?: AbortSignal) {
      const people = account.owner === undefined ? undefined : (await rotation?.payers(providerId))?.people ?? [];
      return bind(await resolveCredential(providerId, account, people, false, signal));
    }
    async function startAttempt(signal?: AbortSignal, hold?: Hold): Promise<Attempt> {
      let permit: RequestPermit | undefined = await options.gate.acquire(signal);
      const attempt: Attempt = {
        ...(hold ? { gateway: { reservation: hold.id } } : {}),
        headers: {},
        observe(response) { attempt.status = response.status; attempt.headers = response.headers; },
        release() { permit?.release(); permit = undefined; },
        async fetch(input, init) {
          // A later fetch of the attempt (the SDK retrying) encodes its body again: it waits for a permit too.
          const held = permit ?? await options.gate.acquire(init?.signal ?? signal);
          permit = undefined;
          try {
            const response = await cloudFetch(input, init);
            attempt.observe({ status: response.status, headers: Object.fromEntries(response.headers.entries()) });
            return response;
          } finally { held.release(); }
        },
      };
      return attempt;
    }
    /** The account is out until the provider's reset when its answer named one; the vault falls back to a used-up usage window or a short backoff. */
    function failed(candidate: CredentialAccount, kind: 'refresh' | 'rotate', attempt: Attempt, reason: string) {
      const until = kind === 'rotate' ? providerResetAt(attempt.headers, Date.now()) : undefined;
      return options.vault.recordFailure({ profileId: storeOf(candidate.owner), credentialId: candidate.id, kind, reason, ...(until === undefined ? {} : { until }) });
    }
    /** How the provider refused `candidate`'s sign-in, as the vault recorded it when its token refresh was refused;
     * undefined when it was not, or when the vault cannot say (the resolve's own error stands). */
    async function refusedSignIn(candidate: CredentialAccount, payers: Payers | undefined): Promise<string | undefined> {
      try { return (await options.vault.list(options.profileId, candidate.provider, payers?.people)).find(account => account.id === candidate.id)?.signIn; }
      catch { return undefined; }
    }
    /** The provider refused a request (HTTP 401) on a freshly refreshed token: the account is out until it is signed in
     * again. Only the error type of its answer is kept. */
    async function refusedRequest(candidate: CredentialAccount, message: string): Promise<CredentialAccount> {
      const type = /\b([a-z]+(?:_[a-z]+)*_error)\b/u.exec(message)?.[1];
      const signIn = `HTTP 401${type ? `, ${type}` : ''}`;
      await options.vault.recordFailure({ profileId: storeOf(candidate.owner), credentialId: candidate.id, kind: 'signIn', reason: signIn });
      return { ...candidate, signIn };
    }
    /** Adds a call's spending to `candidate`'s day. A failed spend write is logged, never the call's failure. */
    function spent(model: AnyModel, candidate: CredentialAccount, input: number, output: number, costUsd: number): void {
      void options.vault.recordSpend({ profileId: options.profileId, credentialId: candidate.id, model: `${model.provider}/${model.id}`, input, output, costUsd, ...(attribution ? { attribution } : {}) })
        .catch((error: unknown) => console.warn(JSON.stringify({ event: 'credential_spend_unrecorded', provider: model.provider, model: model.id, message: error instanceof Error ? error.message : String(error) })));
    }
    /** `candidate` served `model`'s call: the rotation learns it, and its spending joins the account's day. A GitSpace
     * call's spending is its charge, recorded as it was settled (`charge`). */
    async function settled(model: AnyModel, candidate: CredentialAccount, result: unknown): Promise<void> {
      await rotation?.paid(model.provider, candidate);
      if (model.provider === GITSPACE_PROVIDER) return;
      const usage = SpendingSchema.safeParse(result).data?.usage;
      spent(model, candidate, usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0, usage?.output ?? 0, usage?.cost.total ?? 0);
    }
    /**
     * An attempt on `candidate`, holding a gate permit: a GitSpace one first reserves its hold on the platform's credit
     * ledger, under a ledger id of its own (`gitspace:<workspace>:<uuid>`) that its request carries. A refused hold throws
     * its sentence before anything is sent, so no account is rotated or put out, and pi does not retry it.
     */
    async function begin(model: AnyModel, candidate: CredentialAccount, size: RequestSize, signal?: AbortSignal): Promise<{ attempt: Attempt; hold: Hold | undefined }> {
      let hold: Hold | undefined;
      if (model.provider === GITSPACE_PROVIDER) {
        const meter = options.vault.meter;
        if (!meter) throw new Error('GitSpace models are not metered in this catalog, so it does not run them');
        const { inputTokens, maxTokens } = size();
        hold = { id: `gitspace:${options.workspaceId}:${crypto.randomUUID()}`, inputTokens, meter };
        await meter.reserve({ id: hold.id, model: model.id, amountMicros: holdMicros(model, inputTokens, maxTokens) });
      }
      try { return { attempt: await startAttempt(signal, hold), hold }; }
      catch (error) {
        if (hold) await charge(model, candidate, hold, { done: false, usage: undefined, outputCharacters: 0 }, {});
        throw error;
      }
    }
    /** Settles a GitSpace attempt's hold as it ended (`settlement`), naming the Gateway's log of it, and records the charge
     * as `candidate`'s spending. A settle the meter could not keep is logged, never the call's failure. */
    async function charge(model: AnyModel, candidate: CredentialAccount, hold: Hold, ending: { done: boolean; usage: ReportedUsage | undefined; outputCharacters: number }, headers: Readonly<Record<string, string>>): Promise<void> {
      const settle = settlement({ id: hold.id, model, ...ending, inputTokens: hold.inputTokens, gatewayLogId: headers[GATEWAY_LOG_HEADER] ?? null });
      try { await hold.meter.settle(settle); }
      catch (error) { console.error(JSON.stringify({ event: 'credit_settle_failed', id: hold.id, model: model.id, debitMicros: settle.debitMicros, message: error instanceof Error ? error.message : String(error) })); }
      if (settle.debitMicros > 0) spent(model, candidate, settle.usage.input + settle.usage.cacheRead + settle.usage.cacheWrite, settle.usage.output, settle.debitMicros / 1_000_000);
    }
    /** The accounts a request may use, in order, each with the model as its provider has it: `at` when that is `model`'s,
     * else `model`'s own provider's. */
    async function paying<T extends AnyModel>(model: T, at: readonly AnyModel[]) {
      canonical(model);
      const isRow = (row: AnyModel | undefined): row is T => row !== undefined && sameModel(row, model);
      // As this view lists them: under the limits of the profile's roles.
      const others = at.some(row => sameModel(row, model)) ? at : [model];
      const rowsAt = others.map(({ provider }) => provider === model.provider ? model : listing(provider, rows).find(isRow)).filter(isRow);
      const providerName = providerById.get(model.provider)?.name ?? model.provider;
      const payers = await rotation?.payers(model.provider);
      const accounts = await orderedAccounts({ ...options, provider: model.provider, at: rowsAt.map(({ provider }) => provider), providerName, model: model.id, ...(payers ? { payers } : {}) });
      const candidates = accounts.flatMap(account => { const row = rowsAt.find(({ provider }) => provider === account.provider); return row ? [{ account, row }] : []; });
      for (const row of rowsAt) if (row !== model) canonical(row);
      return { providerName, payers, candidates, notUsed: () => notUsedNote({ ...options, at: rowsAt.map(({ provider }) => provider), model: model.id, ...(payers ? { payers } : {}) }) };
    }
    async function* streamAttempts<T extends AnyModel>(model: T, at: readonly AnyModel[], size: RequestSize, invoke: (credential: ResolvedCredential, attempt: Attempt, model: T, subscription: boolean) => AsyncIterable<AssistantMessageEvent>, signal?: AbortSignal): AsyncGenerator<AssistantMessageEvent> {
      const { providerName, payers, candidates, notUsed } = await paying(model, at);
      // Accounts whose sign-in the provider refused during this request; the request moved on from each.
      const refused: CredentialAccount[] = [];
      for (let index = 0; index < candidates.length; index++) {
        const { account: candidate, row } = candidates[index]!;
        const more = index < candidates.length - 1;
        const pin = { credentialId: candidate.id, ...(candidate.owner === undefined ? {} : { owner: candidate.owner }) };
        for (let refresh = 0; refresh < 2; refresh++) {
          let credential: ResolvedCredential;
          try { credential = await resolveCredential(row.provider, pin, payers?.people, refresh === 1, signal); }
          catch (error) {
            const signIn = signal?.aborted ? undefined : await refusedSignIn(candidate, payers);
            if (signIn !== undefined) {
              refused.push({ ...candidate, signIn });
              if (more) break;
              throw new Error(noAccountLeft(providerName, refused));
            }
            if (refresh === 1 && more && !signal?.aborted) break;
            throw error;
          }
          await pins.write(companyProvider(row.provider), pin);
          const { attempt, hold } = await begin(row, candidate, size, signal);
          let published = false;
          let failure: Extract<AssistantMessageEvent, { type: 'error' }> | undefined;
          let done: AssistantMessage | undefined;
          // The output received, for a GitSpace charge when the attempt reports no usage.
          let characters = 0;
          const deferred: AssistantMessageEvent[] = [];
          try {
            for await (const event of invoke(credential, attempt, row, candidate.type === 'oauth' && PER_TOKEN_SIGN_INS[candidate.provider] !== true)) {
              if (event.type === 'error') { failure = event; break; }
              if (event.type === 'done') done = event.message;
              if (event.type === 'text_delta' || event.type === 'thinking_delta' || event.type === 'toolcall_delta') characters += event.delta.length;
              if (event.type === 'start') { deferred.push(event); continue; }
              if (!published) { for (const start of deferred) yield start; deferred.length = 0; published = true; }
              yield event;
            }
          } finally {
            attempt.release();
            // Every ending is settled: finished, failed, aborted, or the stream given up by its reader.
            if (hold) await charge(row, candidate, hold, { done: done !== undefined, usage: (done ?? failure?.error)?.usage, outputCharacters: characters }, attempt.headers);
          }
          if (!failure) { await settled(row, candidate, done); return; }
          const message = failure.error.errorMessage ?? '';
          const policy = classifyAuthFailure(message, attempt.status);
          if (!signal?.aborted && !published && policy === 'refresh' && refresh === 0 && candidate.type === 'oauth') continue;
          if (!signal?.aborted && !published && policy === 'refresh' && attempt.status === 401 && candidate.type === 'oauth') {
            refused.push(await refusedRequest(candidate, message));
            if (more) break;
            for (const start of deferred) yield start;
            yield { ...failure, error: { ...failure.error, errorMessage: noAccountLeft(providerName, refused) } };
            return;
          }
          if (!signal?.aborted && !published && policy !== 'none' && more) { await failed(candidate, policy, attempt, message); break; }
          for (const start of deferred) yield start;
          const moved = refused.length ? `${refusedSignInNote(providerName, refused, candidate)}\n\n` : '';
          if (signal?.aborted || policy !== 'rotate') { yield moved ? { ...failure, error: { ...failure.error, errorMessage: `${moved}${message}` } } : failure; return; }
          // Published output is never replayed on another account: the turn ends here, and the account stays out so
          // the next request (pi's own retry of this turn, or the next turn) starts on another one.
          const out = await failed(candidate, policy, attempt, message);
          const note = `${out.label} ran out until ${new Date(out.until).toUTCString()}${published && more ? '; the next turn uses another account' : ''}.${more ? '' : await notUsed()}`;
          yield { ...failure, error: { ...failure.error, errorMessage: `${moved}${message ? `${message}\n\n${note}` : note}` } };
          return;
        }
      }
    }
    async function resultAttempts<M extends AnyModel, T extends { stopReason: string; errorMessage?: string }>(model: M, at: readonly AnyModel[], size: RequestSize, invoke: (credential: ResolvedCredential, attempt: Attempt, model: M) => Promise<T>, signal?: AbortSignal): Promise<T> {
      const { providerName, payers, candidates, notUsed } = await paying(model, at);
      // Accounts whose sign-in the provider refused during this request; the request moved on from each.
      const refused: CredentialAccount[] = [];
      for (let index = 0; index < candidates.length; index++) {
        const { account: candidate, row } = candidates[index]!;
        const more = index < candidates.length - 1;
        const pin = { credentialId: candidate.id, ...(candidate.owner === undefined ? {} : { owner: candidate.owner }) };
        for (let refresh = 0; refresh < 2; refresh++) {
          let credential: ResolvedCredential;
          try { credential = await resolveCredential(row.provider, pin, payers?.people, refresh === 1, signal); }
          catch (error) {
            const signIn = signal?.aborted ? undefined : await refusedSignIn(candidate, payers);
            if (signIn !== undefined) {
              refused.push({ ...candidate, signIn });
              if (more) break;
              throw new Error(noAccountLeft(providerName, refused));
            }
            if (refresh === 1 && more && !signal?.aborted) break;
            throw error;
          }
          await pins.write(companyProvider(row.provider), pin);
          const { attempt, hold } = await begin(row, candidate, size, signal);
          let result: T;
          let answered: T | undefined;
          try { result = await invoke(credential, attempt, row); answered = result; }
          finally {
            attempt.release();
            // A result reports usage or none; without it, what it answered is the output estimated.
            if (hold) await charge(row, candidate, hold, { done: answered !== undefined && answered.stopReason !== 'error', usage: SpendingSchema.safeParse(answered).data?.usage, outputCharacters: answered === undefined || answered.stopReason === 'error' ? 0 : JSON.stringify(answered).length }, attempt.headers);
          }
          if (result.stopReason !== 'error') { await settled(row, candidate, result); return result; }
          const message = result.errorMessage ?? '';
          const policy = classifyAuthFailure(message, attempt.status);
          const moved = refused.length ? `${refusedSignInNote(providerName, refused, candidate)}\n\n` : '';
          if (signal?.aborted || policy === 'none') return moved ? { ...result, errorMessage: `${moved}${message}` } : result;
          if (policy === 'refresh' && refresh === 0 && candidate.type === 'oauth') continue;
          if (policy === 'refresh' && attempt.status === 401 && candidate.type === 'oauth') {
            refused.push(await refusedRequest(candidate, message));
            if (more) break;
            return { ...result, errorMessage: noAccountLeft(providerName, refused) };
          }
          await failed(candidate, policy, attempt, message);
          if (!more) { const why = await notUsed(); return moved || why ? { ...result, errorMessage: `${moved}${message}${why}` } : result; }
          break;
        }
      }
      throw new Error(`No account of this profile can use ${model.provider}/${model.id} now`);
    }
    /** One web search attempt on the account `resultAttempts` chose, sent by the runner. */
    async function searched(model: Model<Api>, search: WebSearchRequest, credential: ResolvedCredential, attempt: Attempt, signal?: AbortSignal): Promise<{ stopReason: 'stop'; found: WebSearchAnswer } | { stopReason: 'error'; errorMessage: string }> {
      const sent: WebSearchAttempt = { method: 'webSearch', model, search, credential, settings, claude: session, ...(attempt.gateway ? { gateway: attempt.gateway } : {}) };
      try {
        for await (const event of run(sent, signal)) {
          attempt.release();
          if (event.type === 'response') attempt.observe({ status: event.status, headers: event.headers });
          else if (event.type === 'webSearch') return { stopReason: 'stop', found: event.found };
          else if (event.type === 'webSearchError') return { stopReason: 'error', errorMessage: event.errorMessage };
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        return { stopReason: 'error', errorMessage: error instanceof Error ? error.message : String(error) };
      }
      return { stopReason: 'error', errorMessage: 'The inference worker ended the web search without an answer' };
    }
    async function available(providerId?: string): Promise<AnyModel[]> {
      const payers = await rotation?.payers(providerId ?? '*');
      const accounts = await options.vault.list(options.profileId, providerId, payers?.people);
      const kinds = new Map<string, Set<CredentialAccount['type']>>();
      for (const account of accounts) kinds.set(account.provider, (kinds.get(account.provider) ?? new Set()).add(account.type));
      // A model is available when one of the profile's accounts offers it: an account whose provider lists its models
      // offers those only.
      const offered = (model: AnyModel) => accounts.some(account => account.provider === model.provider && (!account.models || account.models.includes(model.id)));
      return list.filter(provider => kinds.has(provider.id) && (providerId === undefined || provider.id === providerId)).flatMap(provider => {
        const models = (provider.getAllModels?.() ?? provider.getModels()).filter(offered);
        // A provider narrows its models by the kind of credential (a ChatGPT sign-in reaches no OpenAI classifier): a
        // model is available when one of the profile's accounts for it can use it. The stand-in carries the kind only.
        const usable = [...kinds.get(provider.id) ?? []].map((kind): Credential => kind === 'oauth' ? { type: 'oauth', access: '', refresh: '', expires: 0 } : { type: 'api_key' });
        if (provider.filterAllModels) { const kept = new Set(usable.flatMap(credential => provider.filterAllModels?.(models, credential) ?? [])); return models.filter(model => kept.has(model)); }
        const chat = models.filter(model => isModelType(model, 'chat'));
        const keptChat = new Set(usable.flatMap(credential => provider.filterModels?.(chat, credential) ?? chat));
        return [...chat.filter(model => keptChat.has(model)), ...models.filter(model => !isModelType(model, 'chat'))];
      });
    }
    /** One attempt of a streamed request, on the account `streamAttempts` chose: its images fitted to the model's limits
     * by reference, built and sent by the runner. The gate permit is held until the provider answers. An attempt that
     * fails transiently (its stream breaks or ends unanswered, or the provider's error is one pi retries, as a connection
     * to the provider lost before or during its answer) names how long it ran, what it received and what its request
     * carried: such an ending has no reason of its own ("Network connection lost"), and these tell the request's size
     * from the reply's. A provider's final error (a usage limit, a refused request) states its reason and stays as it is. */
    function attempted(method: ModelAttempt['method'], asked: Model<Api>, context: Context, request?: { signal?: AbortSignal; onResponse?: (response: ProviderResponse, model: Model<Api>) => unknown }) {
      const fitted = fitRequestImages(context, imageLimits(asked));
      return async function* (credential: ResolvedCredential, attempt: Attempt, model: Model<Api>, subscription: boolean): AsyncGenerator<AssistantMessageEvent> {
        const sent: ModelAttempt = { method, model: subscription ? subscriptionModel(model) : model, context: fitted, options: attemptOptions(request), credential, settings, fastMode, claude: session, ...(attempt.gateway ? { gateway: attempt.gateway } : {}) };
        const startedAt = Date.now();
        let events = 0;
        let characters = 0;
        let outgoing: AttemptRequest | undefined;
        /** `reason` with the attempt's measures, logged once. */
        const measured = (reason: string): string => {
          const seconds = (Date.now() - startedAt) / 1000;
          const megabytes = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)} MB`;
          const carried = outgoing ? `request ${megabytes(outgoing.bytes)}, ${outgoing.messages} messages, ${outgoing.images} images (${megabytes(outgoing.imageBytes)})` : 'request size unknown';
          console.warn(JSON.stringify({ event: 'model_attempt_failed', provider: model.provider, model: model.id, reason, seconds, events, characters, request: outgoing ?? null }));
          return `${reason} (after ${seconds.toFixed(1)} s: ${events.toLocaleString('en-US')} events, ${characters.toLocaleString('en-US')} characters received; ${carried})`;
        };
        const ending = (reason: 'aborted' | 'error', errorMessage: string): AssistantMessageEvent => {
          const message: AssistantMessage = { role: 'assistant', content: [], api: model.api, provider: companyProvider(model.provider), model: model.id, stopReason: reason, timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, errorMessage };
          return { type: 'error', reason, error: message };
        };
        let ended = false;
        try {
          for await (const event of run(sent, request?.signal)) {
            attempt.release();
            if (event.type === 'request') { outgoing = event; continue; }
            if (event.type === 'response') {
              const response = { status: event.status, headers: event.headers };
              attempt.observe(response);
              await request?.onResponse?.(response, model);
              continue;
            }
            if (event.type === 'webSearch' || event.type === 'webSearchError') throw new Error('The inference worker answered a model request as a web search');
            events += 1;
            if (event.type === 'text_delta' || event.type === 'thinking_delta' || event.type === 'toolcall_delta') characters += event.delta.length;
            ended = event.type === 'done' || event.type === 'error';
            if (event.type !== 'error') { yield event; continue; }
            const error = { ...event.error, errorMessage: connectionWords(event.error.errorMessage ?? 'The model request failed') };
            yield isRetryableAssistantError(error) ? { ...event, error: { ...error, errorMessage: measured(error.errorMessage) } } : event;
          }
        } catch (error) {
          if (request?.signal?.aborted) throw error;
          // The runner's stream broke (its isolate ended): the attempt ends as a provider's error would.
          yield ending('error', measured(connectionWords(error instanceof Error ? error.message : String(error))));
          return;
        }
        // A stream cancelled by an abort, or cut off with its worker, ends as a provider's would: with an error event, so
        // the request settles instead of waiting for an answer that cannot come.
        if (ended) return;
        yield request?.signal?.aborted === true ? ending('aborted', 'Request was aborted') : ending('error', measured('The inference worker ended without an answer'));
      };
    }
    const facadeAt = (at: readonly AnyModel[]): ProfileModels => { const facade: ProfileModels = {
      getProviders: () => list.map(provider => ({ ...provider, auth: { apiKey: { name: 'Profile vault', resolve: async () => facade.getAuth(provider.id) } }, stream<T extends Api>(model: Model<T>, context: TranscriptContext, request?: ApiStreamOptions<T>) { rejectOverrides(request); return facade.stream<T>(model, context, request === undefined ? undefined : Object.assign({}, request, { transformHeaders: undefined })); }, streamSimple: (model, context, request) => facade.streamSimple(model, context, request), generateImages: (model, context, request) => facade.generateImages(model, context, request), classify: (model, context, request) => facade.classify(model, context, request), fetchDeferred: (model, handle, request) => facade.streamDeferred(model, handle, request), cancelDeferred: (model, handle, request) => facade.cancelDeferred(model, handle, request) })),
      getProvider: id => facade.getProviders().find(provider => provider.id === id),
      getModels: provider => listing(provider, entry => entry.getModels()),
      getModel: (provider, id) => facade.getModels(provider).find(model => model.id === id),
      getModelsOfType: (type, provider) => facade.getAllModels(provider).flatMap(model => isModelType(model, type) ? [model] : []),
      getModelOfType: (type, provider, id) => facade.getModelsOfType(type, provider).find(model => model.id === id),
      getAllModels: provider => listing(provider, rows),
      checkAuth: async provider => { const account = (await options.vault.list(options.profileId, provider))[0]; return account ? { type: account.type, source: 'Profile vault' } : undefined; },
      getAvailable: async provider => (await available(provider)).filter(model => isModelType(model, 'chat')),
      getAvailableOfType: async (type, provider) => (await available(provider)).filter(model => isModelType(model, type)),
      async ready() {
        const payers = await rotation?.payers('*'), accounts = await options.vault.list(options.profileId, undefined, payers?.people), now = Date.now();
        return model => accounts.some(account => account.provider === model.provider && !account.signIn && accountOut(account, model.id, now) === null);
      },
      among: facadeAt,
      ownWindow: model => listed.find(provider => provider.id === model.provider)?.getModels().find(row => row.id === model.id)?.contextWindow ?? model.contextWindow,
      getAllAvailable: available,
      getAuth: async (provider, overrides) => { rejectOverrides(overrides); const id = typeof provider === 'string' ? provider : provider.provider; if (typeof provider !== 'string') canonical(provider); const candidate = (await orderedAccounts({ ...options, provider: id }))[0]!; const models = await bound(id, { credentialId: candidate.id }); return typeof provider === 'string' ? models.getAuth(companyProvider(provider)) : models.getAuth(companyModel(provider)); },
      login: async () => { throw new Error('Login requires the signed profile management endpoint'); },
      logout: async () => { throw new Error('Logout requires the signed profile management endpoint'); },
      refresh,
      stream<T extends Api>(model: Model<T>, context: Context, request?: ModelsApiStreamOptions<T>) {
        return lazyStream(companyModel(model), async () => { rejectOverrides(request); return streamAttempts(model, at, sized(model, context, request?.maxTokens), attempted('stream', model, context, request), request?.signal); });
      },
      complete: (model, context, request) => facade.stream(model, context, request).result(),
      streamSimple: (model, context, request) => lazyStream(companyModel(model), async () => { rejectOverrides(request); return streamAttempts(model, at, sized(model, context, request?.maxTokens), attempted('streamSimple', model, context, request), request?.signal); }),
      completeSimple: (model, context, request) => facade.streamSimple(model, context, request).result(),
      streamDeferred: (model, handle, request) => lazyStream(companyModel(model), async () => { rejectOverrides(request); canonical(model); const pin = await pins.read(companyProvider(model.provider)); if (!pin) throw new Error('Deferred response has no admitted account'); return (await bound(model.provider, pin, request?.signal)).streamDeferred(companyModel(model), handle, { ...request, fetch: cloudFetch }); }),
      fetchDeferred: (model, handle, request) => facade.streamDeferred(model, handle, request).result(),
      cancelDeferred: async (model, handle, request) => { rejectOverrides(request); canonical(model); const pin = await pins.read(companyProvider(model.provider)); if (!pin) throw new Error('Deferred response has no admitted account'); await (await bound(model.provider, pin, request?.signal)).cancelDeferred(companyModel(model), handle, { ...request, fetch: cloudFetch }); },
      generateImages: async (model, context, request) => { rejectOverrides(request); return resultAttempts(model, at, () => ({ inputTokens: estimateTextTokens(JSON.stringify(context)), maxTokens: 0 }), (credential, attempt, row) => bind(credential).generateImages(companyModel(row), context, { ...request, fetch: attempt.fetch, onResponse: async (response, selected) => { attempt.observe(response); await request?.onResponse?.(response, selected); } }), request?.signal); },
      classify: async (model, context, request) => { rejectOverrides(request); return resultAttempts(model, at, () => ({ inputTokens: estimateTextTokens(JSON.stringify(context)), maxTokens: 0 }), (credential, attempt, row) => bind(credential).classify(companyModel(row), context, { ...request, fetch: attempt.fetch, onResponse: async (response, selected) => { attempt.observe(response); await request?.onResponse?.(response, selected); } }), request?.signal); },
      async webSearch(model, search, signal) {
        const outcome = await resultAttempts(model, at, () => ({ inputTokens: estimateTextTokens(search.query), maxTokens: model.maxTokens }), (credential, attempt, row) => searched(row, search, credential, attempt, signal), signal);
        if (outcome.stopReason === 'error') throw new Error(outcome.errorMessage);
        return outcome.found;
      },
    }; return facade; };
    return facadeAt(admitted);
  }
  await refresh({ allowNetwork: false });
  const base = await view(providers, options.pins, false, []);
  return { ...base, scope: async request => view(scopedProviders(request.pinnedModels ?? []), request.pins, request.fastMode ?? false, request.pinnedModels ?? [], request.rotation, request.attribution) };
}
