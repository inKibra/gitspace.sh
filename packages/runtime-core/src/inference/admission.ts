import { createProvider, isModelType, type Api, type AnyModel, type Model, type Models, type Provider, type ProviderStreams } from '@earendil-works/pi-ai';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { BUILT_IN_MODEL_ROLES, applyInferenceSettings, inferenceSettingsSchema, serviceSelectorsOf, type InferenceProfile } from '@gitspace/protocol/inference';
import { contextLimitsOf, limitTokens, patternAllows } from '@gitspace/protocol/inference-profiles';
import { z } from 'zod';
import { applyProviderCatalog } from './catalog.js';
import type { ModelSelectionIntent } from '@gitspace/protocol-runtime/session-controls';
import { companyProvider, storedModelProviders } from '@gitspace/protocol-runtime/model-providers';
import { namedModels, sameModel, type ReadyModel, type RunnableModel } from './named-models.js';

const credentialHeaders = /^(?:authorization|proxy-authorization|x-api-key|api-key|x-goog-api-key|x-amz-security-token|cookie|host|chatgpt-account-id)$/iu;
const literal = z.string().refine(value => !value.startsWith('!') && !/^[A-Z][A-Z0-9_]+$/u.test(value), 'Commands and environment references are not profile configuration');
const headers = z.record(z.string(), literal).refine(value => !Object.keys(value).some(name => credentialHeaders.test(name)), 'Credentials belong in the profile vault');
const endpoint = z.url().refine(value => {
  const url = new URL(value);
  return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
}, 'Provider endpoints must be literal HTTP(S) URLs without credentials');
const cost = z.object({ input: z.number().nonnegative().optional(), output: z.number().nonnegative().optional(), cacheRead: z.number().nonnegative().optional(), cacheWrite: z.number().nonnegative().optional() });
const compat = z.object({
  supportsStore: z.boolean().optional(), supportsDeveloperRole: z.boolean().optional(), supportsReasoningEffort: z.boolean().optional(),
  supportsUsageInStreaming: z.boolean().optional(), supportsFinishReason: z.boolean().optional(),
  maxTokensField: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
  requiresToolResultName: z.boolean().optional(), requiresAssistantAfterToolResult: z.boolean().optional(), requiresThinkingAsText: z.boolean().optional(),
  supportsStrictMode: z.boolean().optional(), supportsOpenAIGrammarTools: z.boolean().optional(), supportsLongCacheRetention: z.boolean().optional(),
  supportsMidConvoSystemMessages: z.boolean().optional(), supportsAdditionalTools: z.boolean().optional(), supportsToolSearch: z.boolean().optional(),
  supportsExplicitPromptCacheMode: z.boolean().optional(), supportsMaxOutputTokens: z.boolean().optional(),
  thinkingFormat: z.enum(['openai', 'openrouter', 'deepseek', 'together', 'baseten', 'zai', 'qwen', 'chat-template', 'qwen-chat-template', 'string-thinking', 'ant-ling']).optional(),
}).strict();
const modelPatch = z.object({
  name: z.string().min(1).optional(), api: z.string().min(1).optional(), baseUrl: endpoint.optional(), headers: headers.optional(),
  reasoning: z.boolean().optional(), input: z.array(z.enum(['text', 'image'])).optional(),
  contextWindow: z.number().positive().optional(), maxTokens: z.number().positive().optional(),
  cost: cost.optional(), compat: compat.optional(), hidden: z.boolean().optional(),
}).strict();
const modelDefinition = modelPatch.extend({ id: z.string().min(1) });
const providerConfig = z.object({
  name: z.string().min(1).optional(), api: z.string().min(1).optional(), baseUrl: endpoint.optional(), headers: headers.optional(), compat: compat.optional(),
  models: z.array(modelDefinition).optional(), modelOverrides: z.record(z.string(), modelPatch).optional(),
}).strict();
const configsSchema = z.object({ providers: z.object({ models: z.record(z.string(), providerConfig).optional() }).passthrough().optional() }).passthrough();
type ModelPatch = z.infer<typeof modelPatch>;

function validateRouting(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (['env', 'profile', 'credentials', 'bearerToken', 'fetch', 'oauth', 'streamSimple', 'fetchDynamicModels', 'apiKeyHelper', 'authCommand'].includes(key) && child !== undefined) throw new Error(`Profile inference forbids ${key}`);
    if (key === 'transport' && child !== undefined && child !== 'direct') throw new Error('Delegated inference transports are unsupported');
    if (key === 'headers') headers.parse(child);
    validateRouting(child);
  }
}

function patchModel(model: Model<Api>, patch: ModelPatch): Model<Api> {
  return {
    ...model,
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.api !== undefined ? { api: patch.api } : {}),
    ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl } : {}),
    ...(patch.headers !== undefined ? { headers: { ...model.headers, ...patch.headers } } : {}),
    ...(patch.reasoning !== undefined ? { reasoning: patch.reasoning } : {}),
    ...(patch.input !== undefined ? { input: patch.input } : {}),
    ...(patch.contextWindow !== undefined ? { contextWindow: patch.contextWindow } : {}),
    ...(patch.maxTokens !== undefined ? { maxTokens: patch.maxTokens } : {}),
    ...(patch.cost !== undefined ? { cost: { ...model.cost, ...patch.cost } } : {}),
    ...(patch.compat !== undefined ? { compat: { ...model.compat, ...patch.compat } } : {}),
  };
}

// Legacy Codex uses ChatGPT web egress that rejects cloud requests. Keep its
// implementation and saved credentials for now, but do not admit it for use.
// Pi's separate `openai` provider remains enabled for Sign in with ChatGPT.
const disabledProviders: Readonly<Record<string, true>> = { 'openai-codex': true };

/** Profile settings are the only custom endpoint/model authority, never local files or environment. */
export function admitProfileProviders(settings: InferenceProfile['settings'], providers: readonly Provider[]): readonly Provider[] {
  providers = providers.filter(provider => disabledProviders[provider.id] !== true);
  const effective = applyInferenceSettings({}, inferenceSettingsSchema.parse(settings));
  validateRouting(effective);
  // A profile's list allows what it names, and nothing when it names nothing; settings with no list are no profile's.
  const allowed = z.object({ enabledModels: z.array(z.string()).optional() }).parse(effective).enabledModels;
  const enabled = (model: Pick<AnyModel, 'provider' | 'id'>): boolean => allowed?.some(pattern => patternAllows(pattern, model.provider, model.id)) ?? true;
  const configured = configsSchema.parse(effective).providers?.models ?? {};
  const result = new Map(providers.map(provider => [provider.id, provider]));
  const allModels = providers.flatMap(provider => [...provider.getModels()]);
  const transports = new Map<string, ProviderStreams>();
  for (const provider of providers) for (const model of provider.getModels()) {
    if (!transports.has(model.api)) transports.set(model.api, {
      stream: (input, context, options) => provider.stream(input, context, options),
      streamSimple: (input, context, options) => provider.streamSimple(input, context, options),
    });
  }
  for (const [id, config] of Object.entries(configured)) {
    if (disabledProviders[id] === true) continue;
    const original = result.get(id);
    const materialize = (): Model<Api>[] => {
      const models = new Map((original?.getModels() ?? []).map(model => [model.id, patchModel(model, config)]));
      for (const definition of config.models ?? []) {
        const baseline = models.get(definition.id) ?? allModels.find(model => model.id === definition.id && (!definition.api || model.api === definition.api));
        if (baseline) models.set(definition.id, patchModel({ ...baseline, provider: id }, { ...config, ...definition }));
        else {
          const complete = z.object({ id: z.string(), name: z.string(), api: z.string(), baseUrl: endpoint, reasoning: z.boolean(), input: z.array(z.enum(['text', 'image'])), contextWindow: z.number().positive(), maxTokens: z.number().positive(), cost: cost.required(), headers: headers.optional(), compat: compat.optional() }).parse({ ...config, ...definition });
          models.set(complete.id, { ...complete, provider: id });
        }
      }
      for (const [modelId, patch] of Object.entries(config.modelOverrides ?? {})) {
        const existing = models.get(modelId);
        if (existing) models.set(modelId, patchModel(existing, patch));
      }
      for (const model of models.values()) if (!transports.has(model.api)) throw new Error(`Unsupported managed inference API: ${model.api}`);
      return [...models.values()];
    };
    const initial = materialize();
    const api: Record<string, ProviderStreams> = {};
    for (const model of initial) {
      const transport = transports.get(model.api);
      if (transport) api[model.api] = transport;
    }
    const dispatch = createProvider({ id, name: config.name ?? original?.name ?? id, models: initial, api,
      auth: original?.auth ?? { apiKey: { name: `${id} API key`, resolve: async ({ credential }) => credential ? { auth: { apiKey: credential.key }, source: 'credential' } : undefined } },
    });
    const hidden = new Set([...(config.models ?? []).filter(model => model.hidden).map(model => model.id), ...Object.entries(config.modelOverrides ?? {}).filter(([, patch]) => patch.hidden).map(([modelId]) => modelId)]);
    result.set(id, {
      ...dispatch,
      ...(original?.refreshModels ? { refreshModels: original.refreshModels.bind(original) } : {}),
      getModels: materialize,
      getAllModels: () => {
        const others: AnyModel[] = (original?.getAllModels?.() ?? []).filter(model => !isModelType(model, 'chat')).map(model => ({ ...model, ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}), ...(config.headers ? { headers: { ...model.headers, ...config.headers } } : {}) }));
        return [...materialize(), ...others];
      },
      ...(original?.generateImages ? { generateImages: original.generateImages.bind(original) } : {}),
      ...(original?.classify ? { classify: original.classify.bind(original) } : {}),
      filterModels: (models, credential) => (original?.filterModels?.(models, credential) ?? models).filter(model => !hidden.has(model.id)),
      filterAllModels: (models, credential) => (original?.filterAllModels?.(models, credential) ?? models).filter(model => !hidden.has(model.id)),
    });
  }
  return [...result.values()].map(provider => ({
    ...provider,
    filterModels: (models, credential) => (provider.filterModels?.(models, credential) ?? models).filter(enabled),
    filterAllModels: (models, credential) => {
      const available = provider.filterAllModels?.(models, credential) ?? models.filter(model => !isModelType(model, 'chat') || (provider.filterModels?.([model], credential).length ?? 1) > 0);
      return available.filter(enabled);
    },
  }));
}

/** Providers the account Worker can sign in to: GitSpace's own flows plus Pi's subscription flows. */
const signInProviders: Readonly<Record<string, true>> = {
  anthropic: true, 'openai-codex': true, cursor: true,
  openai: true, 'github-copilot': true, openrouter: true, xai: true, 'kimi-coding': true, meta: true,
};
/** Subscription-only providers whose API-key path would bypass the sign-in they require. */
const signInOnlyProviders: Readonly<Record<string, true>> = { 'openai-codex': true, cursor: true };
/** Pi labels Codex "(legacy)"; here it is the ChatGPT subscription's device-code sign-in. */
const displayNames: Readonly<Record<string, string>> = { 'openai-codex': 'OpenAI Codex (ChatGPT)' };
export function describeCloudProviders(settings: InferenceProfile['settings'] = {}) {
  return admitProfileProviders(settings, builtinProviders().map(applyProviderCatalog)).map(provider => ({
    id: provider.id, name: displayNames[provider.id] ?? provider.name, credentialProvider: provider.id,
    supportsApiKey: provider.auth.apiKey !== undefined && signInOnlyProviders[provider.id] !== true, supportsOAuth: signInProviders[provider.id] === true,
  }));
}

/** Models that may say which of them an account serves now, and that go on from one provider of a model to its next. */
export type RunModels = Models & { ready?: () => Promise<ReadyModel>; among?: (at: readonly AnyModel[]) => Models };
/** `models` where a request for `at`'s model uses the accounts of each provider in `at`. */
export function runningAt(models: RunModels, at: readonly AnyModel[]): Models {
  return models.among?.(at) ?? models;
}

/** Resolve profile roles and model patterns against the admitted registry only (`namedModels`). */
export function resolveProfileModel(settings: InferenceProfile['settings'], models: Pick<Models, 'getModels'>, role = 'default', ready?: ReadyModel): RunnableModel {
  const { roles, allowed, first } = namedModels(settings, models.getModels());
  const configured = roles[role] ?? roles.default, any = allowed[0];
  const selected = configured ? first(configured, ready) : any && first(allowed.filter(model => sameModel(model, any)).map(model => `${model.provider}/${model.id}`), ready);
  if (!selected) throw new Error(`Inference profile has no admitted model for role ${role}`);
  return selected;
}

/**
 * The window each chat model of a profile is used with: its own, lowered to the lowest context limit set on a role whose
 * own model it is (an unset role resolves through Default, as admission does). Every conversation on a model shares its
 * window, at whichever of its company's providers it runs, so two roles on one model share the lower limit. `admitted`:
 * models listed as a request was admitted with them, whose window a limit has lowered already: a percentage of that
 * would lower it twice.
 */
export function contextWindowLimits(settings: InferenceProfile['settings'], models: Models, admitted: readonly AnyModel[] = []): (model: Model<Api>) => number {
  const byModel = new Map<string, number>(), key = (model: Model<Api>) => `${companyProvider(model.provider)}/${model.id}`;
  for (const [role, set] of Object.entries(contextLimitsOf(inferenceSettingsSchema.parse(settings)))) {
    let model: Model<Api>;
    try { model = resolveProfileModel(settings, models, role).model; }
    catch (error) {
      // A role with no model limits nothing; any other resolution error is a profile error and surfaces.
      if (error instanceof Error && error.message === `Inference profile has no admitted model for role ${role}`) continue;
      throw error;
    }
    const lowered = set.percent !== null && admitted.some(({ provider, id }) => provider === model.provider && id === model.id);
    const limit = lowered ? model.contextWindow : limitTokens(set, model.contextWindow);
    byModel.set(key(model), Math.min(byModel.get(key(model)) ?? limit, limit));
  }
  return model => Math.min(model.contextWindow, byModel.get(key(model)) ?? model.contextWindow);
}
/** `selected` as a conversation in `role` uses it: under the role's own limit, whichever model of its list it ended up on.
 * `ownWindow`: what a model reads before any limit, which a percentage is of (`ProfileModels.ownWindow`). */
export function withinRoleLimit<T extends RunnableModel & { role?: string }>(settings: InferenceProfile['settings'], selected: T, ownWindow: (model: Model<Api>) => number): T {
  const set = selected.role === undefined ? undefined : contextLimitsOf(inferenceSettingsSchema.parse(settings))[selected.role];
  if (set === undefined) return selected;
  const under = (model: Model<Api>): Model<Api> => { const limit = limitTokens(set, ownWindow(model)); return model.contextWindow <= limit ? model : { ...model, contextWindow: limit }; };
  return { ...selected, model: under(selected.model), at: selected.at.map(under) };
}

/** The profile's Vision fallback, used only to describe images for a model that cannot read them; never a role. */
export async function resolveVisionFallback(settings: InferenceProfile['settings'], models: RunModels): Promise<RunnableModel | null> {
  const named = serviceSelectorsOf(applyInferenceSettings({}, inferenceSettingsSchema.parse(settings)).visionFallback);
  if (!named.length) return null;
  const resolved = namedModels(settings, await models.getAvailable()).first(named, await models.ready?.());
  if (!resolved) throw new Error(`Vision fallback ${named[0]} is not available in this inference profile`);
  if (!resolved.model.input.includes('image')) throw new Error(`Vision fallback ${resolved.model.provider}/${resolved.model.id} cannot read images`);
  return resolved;
}

/** Availability is resolved before defaults so unauthenticated providers never win. */
export async function resolveAvailableProfileModel(settings: InferenceProfile['settings'], models: RunModels, role = 'default'): Promise<RunnableModel> {
  const available = await models.getAvailable();
  return resolveProfileModel(settings, { getModels: () => available }, role, await models.ready?.());
}

/** Selection is intent; only an admission turns it into an immutable model identity. A role chain takes its first
 * role the profile sets (an unset chain ends at Default); a set role whose model is unavailable fails, never substitutes. */
/** `role` is the role the model came from (none for an explicit model). */
export async function resolveModelSelection(settings: InferenceProfile['settings'], models: RunModels, selection: ModelSelectionIntent): Promise<RunnableModel & { role?: string }> {
  const available = await models.getAvailable(), ready = await models.ready?.();
  if (selection.kind === 'explicit') {
    const at = storedModelProviders(selection).flatMap(provider => available.find(model => model.provider === provider && model.id === selection.modelId) ?? []);
    const model = at.find(row => ready?.(row) ?? true) ?? at[0];
    if (!model) throw new Error(`Model ${selection.connection ?? selection.provider}/${selection.modelId} is not available in this inference profile; choose another model.`);
    return { model, at, thinking: null };
  }
  const configured = profileModelRoles(settings);
  const chain = selection.kind === 'role' ? [selection.role, ...(selection.fallback ?? [])] : ['default'];
  const unknown = chain.find(role => !configured.includes(role) && !BUILT_IN_MODEL_ROLES.some(builtIn => builtIn === role));
  if (unknown) throw new Error(`Inference role ${unknown} is not defined in this profile; its roles are ${[...new Set([...BUILT_IN_MODEL_ROLES, ...configured])].join(', ')}`);
  const role = chain.find(candidate => configured.includes(candidate)) ?? 'default';
  return { ...resolveProfileModel(settings, { getModels: () => available }, role, ready), role };
}

export function profileModelRoles(settings: InferenceProfile['settings']): string[] {
  const effective = applyInferenceSettings({}, inferenceSettingsSchema.parse(settings));
  const roles = z.object({ modelRoles: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional() }).parse(effective).modelRoles;
  return [...new Set(['default', ...Object.keys(roles ?? {})])];
}
