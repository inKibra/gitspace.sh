/**
 * One model request on one account, as plain data. The workspace object chooses the account (`createVaultModels`) and
 * hands the attempt to a runner; in a workspace that is the inference worker, which builds and sends the request with
 * pi-ai and streams pi's events back (`docs/INFERENCE-WORKER-DESIGN.md`). Images in an attempt's context are stored
 * references; only a runner given `images` can send them, writing each image in as the request streams out.
 */
import { createModels, InMemoryModelsStore, type Api, type AssistantMessage, type AssistantMessageEvent, type AuthResult, type Context, type ImageContent, type Message, type Model, type Provider, type TextContent } from '@earendil-works/pi-ai';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { resolveCloudflareModel } from '@earendil-works/pi-ai/providers/cloudflare-stream';
import { z } from 'zod';
import type { InferenceProfile } from '@gitspace/protocol/inference';
import { admitProfileProviders } from './admission.js';
import { applyProviderCatalog } from './catalog.js';
import { companyModel, companyProviderOf, connectionProviders } from './connections.js';
import { claudeCode, type ClaudeCodeTransport } from './claude-code-request.js';
import { fastServingProvider } from './fast.js';
import { resolveVertexAuth, withGoogleToolSchemaFix } from './google-vertex-auth.js';
import { parseImageReference } from '@gitspace/protocol-runtime/image-reference';
import { expandedLength, requestImages, type ImageRequestTransport } from './image-requests.js';
import { GATEWAY_METADATA_HEADER, GITSPACE_GATEWAY_HOST, gatewayMetadata, gitspaceAuth, gitspaceProvider, type GatewayTags } from './gitspace.js';
import { withPublishedCatalog } from './published-catalog.js';
import { GITSPACE_PROVIDER } from '@gitspace/protocol/credits';
import type { ResolvedCredential } from './selection.js';
import { searchWithModel, type WebSearchEvent, type WebSearchRequest } from './web-search.js';

/** The Claude Code session a request is shaped as: the device is the profile's, the session the requesting view's. */
export interface ClaudeIdentity { profileId: string; sessionId: string }
/** A model request: pi-ai builds and streams it. */
export interface ModelAttempt {
  method: 'stream' | 'streamSimple';
  model: Model<Api>;
  /** Images are stored references (`gs-image:v1:…`), never bytes. */
  context: Context;
  /** The request's stream options, without functions or signals (`attemptOptions`). */
  options: Record<string, unknown>;
  credential: ResolvedCredential;
  settings: InferenceProfile['settings'];
  fastMode: boolean;
  claude: ClaudeIdentity;
  /** A GitSpace attempt's gateway tags; absent for every other provider's. */
  gateway?: GatewayTags;
}
/** A web search with the model's built-in search tool: one non-streaming request (`searchWithModel`). */
export interface WebSearchAttempt {
  method: 'webSearch';
  model: Model<Api>;
  search: WebSearchRequest;
  credential: ResolvedCredential;
  settings: InferenceProfile['settings'];
  claude: ClaudeIdentity;
  /** A GitSpace attempt's gateway tags; absent for every other provider's. */
  gateway?: GatewayTags;
}
export type InferenceAttempt = ModelAttempt | WebSearchAttempt;
/** What an attempt streams back: pi's events, and the provider's status and headers once they arrive (a failure's
 * account policy and the provider's reset are read from them). */
export type AttemptResponse = { type: 'response'; status: number; headers: Record<string, string> };
/** What the request an attempt sent carried, measured as it went out: its body's bytes with each stored image written
 * in, those images and their stored bytes, and the context's messages. A failed attempt names them. */
export type AttemptRequest = { type: 'request'; bytes: number; images: number; imageBytes: number; messages: number };
export type AttemptEvent = AssistantMessageEvent | AttemptResponse | AttemptRequest | WebSearchEvent;
export type AttemptRunner = (attempt: InferenceAttempt, signal?: AbortSignal) => AsyncIterable<AttemptEvent>;

/** A request's options as an attempt carries them: functions, signals and pi's tracing context (`telemetry`, whose span
 * methods a copy loses, so pi-ai's request span would fail on the first chunk) cannot cross to the inference worker. */
export function attemptOptions(options: object | undefined): Record<string, unknown> {
  return Object.fromEntries(Object.entries(options ?? {}).filter(([key, value]) => key !== 'telemetry' && value !== undefined && typeof value !== 'function' && !(value instanceof AbortSignal)));
}

/** pi-ai's providers and GitSpace's, before a profile admits them. Their models are pinned rows; a workspace's catalog
 * replaces them with the vault's (`withCatalogRows`). */
export function inferenceProviderSource(): readonly Provider[] {
  const builtin = builtinProviders();
  return [...builtin, gitspaceProvider(builtin)];
}
/** The source the vault builds profile catalogs from: pi-ai's providers with pi.dev's published rows over their own, and
 * GitSpace's, whose rows stay this release's. */
export function publishedProviderSource(): readonly Provider[] {
  const builtin = builtinProviders();
  return [...builtin.map(provider => withPublishedCatalog(provider)), gitspaceProvider(builtin)];
}
/** The providers a profile admits, with GitSpace's catalog patches: a company's subscription and its API apart. */
export function profileProviders(settings: InferenceProfile['settings'], source: readonly Provider[] = inferenceProviderSource()): readonly Provider[] {
  return admitProfileProviders(settings, connectionProviders(source.map(applyProviderCatalog)));
}

const cloudflareKeySchema = z.object({ token: z.string().min(1), accountId: z.string().min(1) });
/** The auth a resolved account sends with. */
export function requestAuth(resolved: ResolvedCredential): AuthResult {
  const credential = resolved.credential;
  if (resolved.provider === GITSPACE_PROVIDER) return gitspaceAuth(credential);
  if (credential.type === 'api_key') {
    // Workers AI needs the account id in its URL; the key is stored as {"token","accountId"}.
    if (resolved.provider !== 'cloudflare-workers-ai') return { auth: { apiKey: credential.key } };
    let parsed: unknown;
    try { parsed = JSON.parse(credential.key); } catch { throw new Error('Cloudflare Workers AI key must be {"token":"…","accountId":"…"}'); }
    const key = cloudflareKeySchema.parse(parsed);
    return { auth: { apiKey: key.token }, env: { CLOUDFLARE_ACCOUNT_ID: key.accountId } };
  }
  switch (resolved.provider) {
    case 'openai-codex':
      if (!credential.accountId) throw new Error('Codex OAuth account has no account identity');
      return { auth: { apiKey: credential.access, headers: { 'ChatGPT-Account-ID': credential.accountId } } };
    default: return { auth: { apiKey: credential.access, ...(credential.baseUrl ? { baseUrl: credential.baseUrl } : {}), ...(credential.headers ? { headers: credential.headers } : {}) } };
  }
}

/** Async auth resolution: mints/caches OAuth tokens for vaulted Google Vertex service-account JSONs. */
export async function resolveRequestAuth(resolved: ResolvedCredential, signal?: AbortSignal): Promise<AuthResult> {
  if (resolved.provider === 'google-vertex' && resolved.credential.type === 'api_key') {
    return resolveVertexAuth(resolved.credential.key, signal ? { signal } : {});
  }
  return requestAuth(resolved);
}

export const noAmbientAuth = { env: async () => undefined, fileExists: async () => false };

/**
 * Bedrock's provider decodes each image's base64 to bytes for the AWS SDK, which writes them back as base64 into its
 * JSON body and sends it with the global `fetch`. A reference cannot survive the decoding, so a Bedrock attempt sends a
 * stand-in instead: valid base64 that decodes and encodes back to itself, mapped to its reference while the attempt
 * runs. `restoreStandIns` turns a body's stand-ins back into references for the image transport to write in.
 */
const STAND_IN = /AEdTSU1H[A-Za-z0-9+/]{16}/gu;
const standIns = new Map<string, string>();
function standIn(reference: string): string {
  const bytes = new Uint8Array(18);
  bytes.set([0, 71, 83, 73, 77, 71]);
  crypto.getRandomValues(bytes.subarray(6));
  const token = btoa(String.fromCharCode(...bytes));
  standIns.set(token, reference);
  return token;
}
/** `body` with each stand-in of a running Bedrock attempt replaced by its reference; the same string when it has none. */
export function restoreStandIns(body: string): string {
  return body.includes('AEdTSU1H') ? body.replace(STAND_IN, token => standIns.get(token) ?? token) : body;
}

/** `context` with each stored image's data replaced by `replace(part)`. */
async function replaceImages(context: Context, replace: (part: ImageContent) => Promise<string>): Promise<Context> {
  const replaced = (content: Array<TextContent | ImageContent>) => Promise.all(content.map(async part => part.type === 'image' && parseImageReference(part.data) ? { ...part, data: await replace(part) } : part));
  const messages = await Promise.all(context.messages.map(async (message): Promise<Message> => {
    if (message.role === 'toolResult') return { ...message, content: await replaced(message.content) };
    if (message.role === 'user' && typeof message.content !== 'string') return { ...message, content: await replaced(message.content) };
    return message;
  }));
  return { ...context, messages };
}

/** pi-ai adapters that refuse a custom `fetch` and send through their SDK with the global one (Google's). */
const GLOBAL_FETCH_APIS: Readonly<Record<string, true>> = { 'google-generative-ai': true, 'google-vertex': true };

export interface AttemptRunnerOptions {
  /** The providers an attempt's model may name; the profile's admitted ones by default. */
  providers?(settings: InferenceProfile['settings']): readonly Provider[];
  /** Sends a request carrying the workspace's stored images, writing each in as the request streams out. Without it an
   * attempt with stored images is refused. */
  imageTransport?: ImageRequestTransport;
  /** Sends a GitSpace request (`workers-binding.ai`) through the account's AI binding: the gateway fetch. A request
   * carrying stored images still goes through `imageTransport`, which sends it on the same way. Without it a GitSpace
   * attempt is refused. */
  gatewayFetch?: typeof fetch;
}

/** Claude on Bedrock holds a tool call's input until it is complete, so a large call (a whole file) is a stream silent
 * for minutes, which a Cloudflare Worker's connection does not outlast; fine-grained tool streaming streams the input as
 * it is written. The body is pi-ai's ConverseStream input; its own `anthropic_beta` entries are kept. GovCloud model ids
 * are skipped, as pi-ai skips its own betas there. */
const BedrockRequestSchema = z.looseObject({ additionalModelRequestFields: z.record(z.string(), z.unknown()).optional() });
export function withBedrockToolStreaming(model: Model<Api>, payload: unknown): unknown {
  const id = model.id.toLowerCase();
  const claude = id.includes('anthropic.claude') || id.includes('anthropic/claude') || (model.name ?? '').toLowerCase().includes('claude');
  if (model.api !== 'bedrock-converse-stream' || !claude || id.startsWith('us-gov.') || id.startsWith('arn:aws-us-gov:')) return payload;
  const body = BedrockRequestSchema.parse(payload);
  const fields = body.additionalModelRequestFields ?? {};
  const betas = Array.isArray(fields.anthropic_beta) ? fields.anthropic_beta : [];
  return { ...body, additionalModelRequestFields: { ...fields, anthropic_beta: [...betas, 'fine-grained-tool-streaming-2025-05-14'] } };
}
/** Runs attempts in this isolate: pi-ai builds and sends each model request, `searchWithModel` each web search, with
 * Claude Code's shape for a subscription. */
export function createAttemptRunner(runner: AttemptRunnerOptions = {}): AttemptRunner {
  // Finished shapes only: a promise made by one request never settles in another once its request ends.
  const shapes = new Map<string, ClaudeCodeTransport>();
  return async function* run(attempt, signal) {
    signal?.throwIfAborted();
    const providers = runner.providers ? runner.providers(attempt.settings) : profileProviders(attempt.settings);
    const admitted = providers.find(candidate => candidate.id === attempt.model.provider);
    if (!admitted) throw new Error(`Provider ${attempt.model.provider} is not admitted by the inference profile`);
    // pi-ai shapes the request, and names the messages it answers, by the company.
    const provider = companyProviderOf(admitted), model = companyModel(attempt.model);
    const key = `${attempt.claude.profileId}\n${attempt.claude.sessionId}`;
    let shape = shapes.get(key);
    if (!shape) {
      shape = await claudeCode(attempt.claude, runner.imageTransport);
      // One shape per requesting view; a view lives as long as an admission, so a few are held at a time.
      if (shapes.size >= 64) shapes.delete(shapes.keys().next().value!);
      shapes.set(key, shape);
    }
    const reports: Array<AttemptResponse | AttemptRequest> = [];
    let observed = false;
    const messages = attempt.method === 'webSearch' ? 1 : attempt.context.messages.length;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const gateway = url.hostname === GITSPACE_GATEWAY_HOST;
      if (gateway) {
        if (!attempt.gateway) throw new Error(`Only a GitSpace attempt sends to ${GITSPACE_GATEWAY_HOST}`);
        if (!runner.gatewayFetch) throw new Error('GitSpace models have no gateway here: this runner was made without one');
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        headers.set(GATEWAY_METADATA_HEADER, gatewayMetadata(attempt.gateway));
        init = { ...init, headers };
      }
      const images = typeof init?.body === 'string' ? requestImages(init.body) : [];
      if (typeof init?.body === 'string') reports.push({ type: 'request', bytes: expandedLength(init.body, images), images: images.length, imageBytes: images.reduce((sum, image) => sum + image.size, 0), messages });
      const response = gateway && images.length === 0 && runner.gatewayFetch ? await runner.gatewayFetch(input, { ...init, redirect: 'manual' }) : await shape.fetch(input, init);
      observed = true;
      reports.push({ type: 'response', status: response.status, headers: Object.fromEntries(response.headers.entries()) });
      return response;
    };
    if (attempt.method === 'webSearch') {
      // A GitSpace row's endpoint names `{CLOUDFLARE_GATEWAY_ID}`, which the auth's env fills in.
      const auth = await resolveRequestAuth(attempt.credential, signal);
      const outcome = await searchWithModel(resolveCloudflareModel(model, auth.env), auth.auth, attempt.credential.credential.type === 'oauth', attempt.search, { fetch, onPayload: shape.onPayload }, signal);
      yield* reports.splice(0);
      yield outcome;
      return;
    }
    let context = attempt.context;
    const tokens: string[] = [];
    if (attempt.model.api === 'bedrock-converse-stream') context = await replaceImages(context, async part => { const token = standIn(part.data); tokens.push(token); return token; });
    try {
      const models = createModels({ authContext: noAmbientAuth, modelsStore: new InMemoryModelsStore() });
      const auth = await resolveRequestAuth(attempt.credential, signal);
      models.setProvider({ ...(attempt.fastMode ? fastServingProvider(provider) : provider), auth: { apiKey: { name: 'Profile vault', resolve: async ({ signal: resolving }) => { resolving.throwIfAborted(); return { ...auth, source: 'Profile vault' }; } } } });
      const request = {
        ...attempt.options, ...(signal ? { signal } : {}), ...(GLOBAL_FETCH_APIS[attempt.model.api] ? {} : { fetch }),
        // A Claude subscription body is shaped last; any other comes back undefined and is sent as the Bedrock step left it.
        onPayload: async (payload: unknown, selected: Model<Api>) => { const streamed = withGoogleToolSchemaFix(selected, withBedrockToolStreaming(selected, payload)); return await shape.onPayload(streamed, selected) ?? streamed; },
        // A provider that sends without our fetch (Bedrock's and Google's SDKs) reports its answer here.
        onResponse: async (response: { status: number; headers: Record<string, string> }) => { if (!observed) reports.push({ type: 'response', status: response.status, headers: response.headers }); },
      };
      const events = attempt.method === 'stream' ? models.stream(model, context, request) : models.streamSimple(model, context, request);
      for await (const event of events) {
        yield* reports.splice(0);
        yield event;
      }
      yield* reports.splice(0);
    } finally {
      for (const token of tokens) standIns.delete(token);
    }
  };
}

const encoder = new TextEncoder();
/** How often a delta event carries `partial` across an attempt's stream: a live reply still updates four times a second. */
const PARTIAL_EVERY_MS = 250;
/** Delta events, whose `partial` (the whole message so far) only a live view reads. */
const DELTAS: Readonly<Record<string, true>> = { text_delta: true, thinking_delta: true, toolcall_delta: true };
/**
 * An attempt's events as newline-delimited JSON, for an RPC answer. Cancelling the stream aborts the attempt. A delta
 * event carries `partial` at most every `PARTIAL_EVERY_MS`, every other event always: sent with every delta, a long
 * tool call's arguments crossed the stream once per delta, quadratic in their length (a 40 KB file written in 4,000
 * deltas was 163 MB, and a larger one broke the stream: "Network connection lost"). `attemptEvents` gives a delta
 * without one the last it received.
 */
export function attemptEventStream(run: (signal: AbortSignal) => AsyncIterable<AttemptEvent>): ReadableStream<Uint8Array> {
  const abort = new AbortController();
  const events = run(abort.signal)[Symbol.asyncIterator]();
  let partialSentAt = Number.NEGATIVE_INFINITY;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await events.next();
      if (next.done) return controller.close();
      const event = next.value;
      const now = Date.now();
      const thin = DELTAS[event.type] === true && now - partialSentAt < PARTIAL_EVERY_MS;
      if (!thin && 'partial' in event) partialSentAt = now;
      controller.enqueue(encoder.encode(`${JSON.stringify(thin ? { ...event, partial: undefined } : event)}\n`));
    },
    async cancel(reason) {
      abort.abort(reason instanceof Error ? reason : new Error('The attempt was cancelled'));
      await events.return?.(undefined);
    },
  });
}

/** Maximum silence between stream chunks before treating a remote inference stream as dead (5 minutes). */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 5 * 60_000;

/** The events of `attemptEventStream`'s stream; aborting `signal` cancels it, and with it the attempt.
 * Guards against dead/half-open remote streams with an idle timeout and never blocks teardown on a hung `reader.cancel()`. */
export async function* attemptEvents(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  options?: { idleTimeoutMs?: number },
): AsyncGenerator<AttemptEvent> {
  const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const aborted = Promise.withResolvers<{ kind: 'aborted' }>();
  const cancel = () => {
    void reader.cancel(signal?.reason).catch(() => undefined);
    aborted.resolve({ kind: 'aborted' });
  };
  if (signal?.aborted) {
    cancel();
    return;
  }
  signal?.addEventListener('abort', cancel, { once: true });
  let finished = false;
  let partial: AssistantMessage | undefined;
  try {
    let buffer = '';
    for (;;) {
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<never>((_, reject) => {
        if (idleTimeoutMs > 0 && Number.isFinite(idleTimeoutMs)) {
          idleTimer = setTimeout(() => {
            void reader.cancel(new Error('stream idle timeout')).catch(() => undefined);
            reject(new Error(`Model stream idle for ${Math.max(1, Math.round(idleTimeoutMs / 1000))} s without an event`));
          }, idleTimeoutMs);
        }
      });
      let outcome: { kind: 'read'; result: ReadableStreamReadResult<Uint8Array> } | { kind: 'aborted' };
      try {
        outcome = await Promise.race([
          reader.read().then(result => ({ kind: 'read' as const, result })),
          aborted.promise,
          timedOut,
        ]);
      } finally {
        clearTimeout(idleTimer);
      }
      if (outcome.kind === 'aborted') break;
      const { done, value } = outcome.result;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
        const event: AttemptEvent = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        // A delta the sender sent without `partial` (`attemptEventStream`) gets the last one received.
        if ((event.type === 'text_delta' || event.type === 'thinking_delta' || event.type === 'toolcall_delta') && partial) event.partial ??= partial;
        if ('partial' in event) partial = event.partial;
        yield event;
      }
    }
    finished = true;
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (!finished) void reader.cancel(signal?.reason).catch(() => undefined);
  }
}
