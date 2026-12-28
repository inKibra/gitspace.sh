import { accountObject } from './account-objects.js';
import { z } from 'zod';
import type { AnyModel, Message, Models } from '@earendil-works/pi-ai';
import { DEFAULT_WEB_SEARCH_DESCRIPTION_CHARS, DEFAULT_WEB_SEARCH_LIMIT, createAIWebSearch, type WebSearchProvider } from 'agents/websearch';
import { DEFAULT_SEARCH_SELECTOR, SERVICE_OFF, applyInferenceSettings, defaultServiceSelector, inferenceProfileSchema, inferenceSettingsSchema, modelRoleThinkingSchema, parseServiceSelector, serviceSelectorsOf, type InferenceProfile } from '@gitspace/protocol/inference';
import { BUILT_IN_ROLE_NOTES, allowsModel, personalKinds, roleLabel, upgradedSettings } from '@gitspace/protocol/inference-profiles';
import { companyProvider, providersNamed, storedModel } from '@gitspace/protocol-runtime/model-providers';
import { connectedProviders, heldProfile, projectInference, vaultAccess, type RunProfile } from './vault-inference.js';
import { RuntimeGenerateImageArgumentsSchema, RuntimeJsonSchema, RuntimeWebSearchArgumentsSchema, type RuntimeSnapshot, type RuntimeToolResult, type RuntimeTurnStarter, type ServiceUsage } from '@gitspace/protocol-runtime';
import { ModelSelectionIntentSchema, type ModelSelectionIntent, type SessionControlView } from '@gitspace/protocol-runtime/session-controls';
import {
  createVaultModels, createRunModelsRouter, createRequestGate,
  resolveModelSelection, resolveProfileModel, resolveAvailableProfileModel, withinRoleLimit, chooseProfileSearchModel, StoredPiModelSchema, ProfileCatalogSchema, modelAvailability, modelEditTool, chooseProfileImageModel, generateProfileImage, runProfileCompletion, runProfileDecision, describeImagesForModel,
  companyModel, connectionAccount, harnessModels,
  type AttemptRunner, type CredentialPins, type CredentialRotation, type ProfileDecision, type ProfileModels, type VaultModels, type WebSearchAnswer, type WebSearchHit,
} from '@gitspace/runtime-core/inference';
import { InMemoryModelsStore } from '@earendil-works/pi-ai';
import { workersAiImage } from './workers-ai-images.js';
import { workersAiDecisionService } from './workers-ai-decisions.js';
import { aiOffers } from './ai-offer.js';
import { acrossRelease } from './release-worker.js';
import { AdmissionActorSchema, holdersOf, inferenceKey as key, workspaceHolders, type AdmissionActor } from './acting-person.js';
import type { TurnActors } from './turn-starters.js';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import { creditMeter, type CreditSettleOutbox } from './gitspace-credits.js';

export type RuntimeModelHelperInput = { operation: 'completion' | 'judge'; args: z.infer<typeof RuntimeJsonSchema>; conversationId: string; signal?: AbortSignal };
export type RuntimeModelHelper = (input: RuntimeModelHelperInput) => Promise<z.infer<typeof RuntimeJsonSchema>>;
export type RuntimeWebSearchInput = { args: z.infer<typeof RuntimeWebSearchArgumentsSchema>; conversationId: string; signal?: AbortSignal };
/** The web_search tool's result: `provider` is the profile's search selector that ran it. */
export type RuntimeWebSearchResult = { query: string; provider: string; answer: string | null; results: WebSearchHit[] };
/** `history_search`'s judge: each question about `state` asked as a yes/no of a profile's `judge` helper, answered as a
 * 0–1 score by question key. */
export async function historyJudgment(judge: (args: z.infer<typeof RuntimeJsonSchema>) => Promise<z.infer<typeof RuntimeJsonSchema>>, state: string, questions: Record<string, string>): Promise<Record<string, number>> {
  const answers = z.record(z.string(), z.object({ bool: z.number().min(0).max(1) })).parse(await judge({ state, questions: Object.fromEntries(Object.entries(questions).map(([id, instructions]) => [id, { type: 'bool', instructions }])) }));
  const scores: Record<string, number> = {};
  for (const id of Object.keys(questions)) {
    const answer = answers[id];
    if (!answer) throw new Error(`Judge omitted question ${id}`);
    scores[id] = answer.bool;
  }
  return scores;
}
/** Adds one decision's spending to the account's usage, under `decision` by the model that answered; a failed write is
 * logged, never the decision's failure. */
export function recordDecisionUsage(env: Env, profileId: string, decision: ProfileDecision): void {
  const usage: ServiceUsage = { service: 'decision', profileId, model: decision.model, requests: 1, input: decision.usage?.input ?? 0, output: decision.usage?.output ?? 0, costUsd: decision.usage?.costUsd ?? 0 };
  // The vault method is new in this release.
  void acrossRelease(() => accountObject(env.CREDENTIALS, env.ACCOUNT_ID).recordServiceUsage(usage))
    .catch((error: unknown) => console.error(JSON.stringify({ event: 'decision_usage_unrecorded', model: decision.model, message: error instanceof Error ? error.message : String(error) })));
}
/** Cloudflare's Web Search API providers, by the selector's option. */
const CLOUDFLARE_SEARCH: Readonly<Record<string, WebSearchProvider>> = { ceramic: 'ceramic', linkup: 'linkup', exa: 'exa' };
/** A Cloudflare search answers in seconds; a model's searches and its answer take longer. */
const CLOUDFLARE_SEARCH_TIMEOUT_MS = 30_000;
const MODEL_SEARCH_TIMEOUT_MS = 120_000;
/** The agent tool each Service runs, by its setting: `SERVICE_OFF` there and the profile's conversations are not offered it. */
const SERVICE_TOOLS: Readonly<Record<string, string>> = { search: 'web_search', images: 'generate_image' };
/** An admission as it is kept: in the form a former release reads, so a turn a rollback interrupts goes on there, with
 * what this release holds beside it (`held`: `at` when the request may use its model at several providers). `actor`: who
 * the request runs as (`acting-person.ts`); an admission with none runs as the system. `steered`: a message that joined
 * the turn running when it was sent. `spokenBy`: whose answer starts this turn, when it is not theirs. */
const admissionSchema = z.object({ requestId: z.string(), conversationId: z.string(), profile: inferenceProfileSchema, assignmentRevision: z.number().int().nonnegative().nullable(), selection: ModelSelectionIntentSchema, model: StoredPiModelSchema, thinking: modelRoleThinkingSchema.optional(), role: z.string().optional(), actor: AdmissionActorSchema.optional(), steered: z.literal(true).optional(), spokenBy: z.string().optional(), held: z.object({ settings: inferenceSettingsSchema, roleNotes: z.record(z.string(), z.string()), provider: z.string(), at: z.array(StoredPiModelSchema).optional() }).optional() });
/** `model` is at the provider it starts at, `at` that model at each provider the request may use (`RunnableModel`);
 * `former` is the profile as a former release reads it. */
type Admission = Omit<z.infer<typeof admissionSchema>, 'profile' | 'held' | 'model'> & { profile: RunProfile; former: InferenceProfile; model: AnyModel; at: readonly AnyModel[] };
function keptAdmission({ profile, former, model, at, ...admission }: Admission): z.infer<typeof admissionSchema> {
  return admissionSchema.parse({ ...admission, profile: former, model: companyModel(model), held: { settings: profile.settings, roleNotes: profile.roleNotes, provider: model.provider, ...(at.length > 1 ? { at } : {}) } });
}
const pinSchema = z.object({ credentialId: z.string(), owner: z.string().optional() });
/** The person's own account that last paid for this workspace's requests of a model role (TEAMS-DESIGN §7, Q-P1). */
const rotationSchema = z.object({ credentialId: z.string(), owner: z.string(), since: z.number() });
/** Who paid a conversation's latest model request: a person's own account (`principalId`), else the profile's (null). */
const PayerSchema = z.object({ provider: z.string(), principalId: z.string().nullable() });

/** Only the Workspace DO calls this factory; no bearer or refresh token enters runtime state. `retrying` names the
 * conversations whose generation or compaction a reset interrupted and pi retries when the runtime opens.
 * `turns`: who each request runs as (`TurnActors`). `creditSettles`
 * keeps this workspace's GitSpace settles the platform has not taken; they are sent again as it opens, at each
 * admission and by its alarm. */
export async function createCloudRuntimeInference(ctx: DurableObjectState, env: Env, identity: Pick<RuntimeSnapshot, 'projectId' | 'workspaceId'>, retrying: readonly string[], run: AttemptRunner, turns: TurnActors, creditSettles: Pick<CreditSettleOutbox, 'hold' | 'flush'>) {
  // A stub per call: this outlives any one, and one that saw an error stays broken.
  const vault = () => accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const meter = creditMeter(env, identity.workspaceId, (request, holdExpiresAt) => creditSettles.hold(request, holdExpiresAt));
  /** Sends the held settles that are due, in the background. */
  const resend = () => { void creditSettles.flush().catch((error: unknown) => console.error(JSON.stringify({ event: 'credit_settles_unsent', message: error instanceof Error ? error.message : String(error) }))); };
  resend();
  const scopes = new WeakMap<AbortSignal, { admission: Admission; models: Models }>();
  /** Requests a hook stopped, by signal, and why: the request fails with that reason instead of running. */
  const refusals = new WeakMap<AbortSignal, string>();
  /** One catalog per profile revision; every admission on that revision shares it through a scoped view. */
  const catalogs = new Map<string, Promise<VaultModels>>();
  /** This object's model requests, every catalog's, wait here to build and upload their bodies. */
  const gate = createRequestGate();
  // Published catalog rows this object fetched and stored before the vault built every profile's catalog.
  const stale = await ctx.storage.list({ prefix: 'runtime-inference:["catalog",' });
  if (stale.size) await ctx.storage.delete([...stale.keys()]);
  const pinsFor = (profileId: string, conversationId: string): CredentialPins => ({
    async read(provider) { const stored = await ctx.storage.get<unknown>(key('pin', profileId, conversationId, provider)); return stored === undefined ? null : pinSchema.parse(stored); },
    async write(provider, pin) { await ctx.storage.put(key('pin', profileId, conversationId, provider), pinSchema.parse(pin)); },
  });
  const holders = holdersOf(env, identity.workspaceId);
  /** Who paid each conversation's latest request, as last written, so an unchanged payer is not written again. */
  const payers = new Map<string, string>();
  /**
   * Who may pay `admission`'s model calls with their own accounts, read at each call: its actor and the workspace's
   * handle holders, none for the system (TEAMS-DESIGN §7). The owned account that paid last stays the workspace's for
   * the admission's model role until it is out, kept by its company's name, as before the four providers.
   */
  function rotationFor(conversationId: string, admission: Admission): CredentialRotation {
    const role = admission.role ?? 'default';
    const actor = admission.actor === undefined || admission.actor.principalId === SYSTEM_ACTOR ? null : admission.actor.principalId;
    return {
      async payers(provider) {
        const stored = await ctx.storage.get<unknown>(key('rotation', role, companyProvider(provider)));
        return { actor, people: actor === null ? [] : [...new Set([actor, ...await holders()])], sticky: stored === undefined ? null : rotationSchema.parse(stored).credentialId };
      },
      async paid(provider, account) {
        const payer = PayerSchema.parse({ provider, principalId: account.owner ?? null });
        const written = JSON.stringify(payer);
        if (payers.get(conversationId) !== written) {
          await ctx.storage.put(key('payer', conversationId), payer);
          payers.set(conversationId, written);
        }
        if (account.owner !== undefined) await ctx.storage.put(key('rotation', role, companyProvider(provider)), rotationSchema.parse({ credentialId: account.id, owner: account.owner, since: Date.now() }));
      },
    };
  }
  /** An admission read back; one a former release kept may use every provider its profile is connected to that its
   * model's company has. */
  async function readAdmission(value: unknown): Promise<Admission> {
    const { profile: former, held, model, ...admission } = admissionSchema.parse(value), { id, name, revision } = former;
    if (held) {
      const own = { ...model, provider: held.provider };
      return { ...admission, former, profile: { id, name, revision, settings: held.settings, roleNotes: held.roleNotes }, model: own, at: held.at ?? [own] };
    }
    const connected = await connectedProviders(vault(), id, admission.actor ? [admission.actor.principalId] : []).catch((): string[] => []);
    const settings = upgradedSettings(former.settings, connected), named = providersNamed(model.provider).filter(provider => allowsModel(settings, provider, model.id)), there = named.filter(provider => connected.includes(provider));
    const at = (there.length ? there : named.length ? named : [model.provider]).map(provider => ({ ...model, provider }));
    return { ...admission, former, profile: { id, name, revision, settings, roleNotes: {} }, model: at[0] ?? model, at };
  }
  function catalog(profile: RunProfile): Promise<VaultModels> {
    // People's own models are in the settings, so two people's turns on one revision may need two catalogs.
    const id = JSON.stringify([profile.id, profile.revision, profile.settings.modelRoles ?? null]);
    let pending = catalogs.get(id);
    if (!pending) {
      pending = createVaultModels({ profileId: profile.id, workspaceId: identity.workspaceId, settings: profile.settings, modelsStore: new InMemoryModelsStore(), pins: pinsFor(profile.id, 'catalog'), gate, run, vault: vaultAccess(vault, meter) });
      catalogs.set(id, pending);
      void pending.catch(() => { if (catalogs.get(id) === pending) catalogs.delete(id); });
    }
    return pending;
  }
  /**
   * The admitted views the router lists, by router key: each conversation's latest admission, whose model pi looks up
   * before a hook binds its request, and every admission a running request is bound to until that request's signal
   * ends. A view neither needs is dropped.
   */
  const admitted = new Map<string, { conversationId: string; models: Promise<ProfileModels>; requests: number }>();
  const latest = new Map<string, string>();
  /** The view a request of `admission` runs with, and its router key: bound to exactly the model it admitted, with the
   * conversation's credential pins, the workspace's rotation of who pays, and its spending put on the admission's actor
   * (the system's when it has none) in this workspace. */
  function admittedView(conversationId: string, admission: Admission, fastMode: boolean): { id: string; models: Promise<ProfileModels> } {
    const principalId = admission.actor?.principalId ?? SYSTEM_ACTOR;
    const id = JSON.stringify(['admitted', conversationId, admission.profile.id, admission.profile.revision, admission.requestId, principalId, fastMode]);
    const attribution = { principalId, projectId: identity.projectId, workspaceId: identity.workspaceId };
    return { id, models: admitted.get(id)?.models ?? catalog(admission.profile).then(models => models.scope({ pins: pinsFor(admission.profile.id, conversationId), pinnedModels: admission.at, fastMode, rotation: rotationFor(conversationId, admission), attribution })) };
  }
  function retain(conversationId: string, admission: Admission, fastMode: boolean) {
    const { id, models } = admittedView(conversationId, admission, fastMode);
    const existing = admitted.get(id);
    if (existing) return { id, entry: existing };
    const entry = { conversationId, models, requests: 0 };
    admitted.set(id, entry);
    void models.catch(() => { if (admitted.get(id) === entry) admitted.delete(id); });
    return { id, entry };
  }
  function release(id: string): void {
    const entry = admitted.get(id);
    if (!entry || entry.requests > 0 || latest.get(entry.conversationId) === id) return;
    admitted.delete(id);
    router.unregister(id);
  }
  /** Makes `admission` the conversation's latest, superseding the one before it. */
  async function admit(conversationId: string, admission: Admission): Promise<void> {
    const { id, entry } = retain(conversationId, admission, false);
    const models = await entry.models;
    const previous = latest.get(conversationId);
    latest.set(conversationId, id);
    router.register(harnessModels(models, admission.model), id);
    if (previous !== undefined && previous !== id) release(previous);
  }
  // Opening history must neither migrate vault state nor choose a replacement provider.
  // Catalogs and admitted views are registered only by explicit admission or catalog interaction.
  const router = createRunModelsRouter(null, async signal => {
    const refusal = signal ? refusals.get(signal) : undefined;
    if (refusal !== undefined) throw new Error(refusal);
    const scope = signal ? scopes.get(signal) : undefined;
    if (!scope) throw new Error('Model request has no durable inference admission');
    signal?.throwIfAborted();
    // AgentDoc can change while another request is queued. The running signal
    // remains bound to the exact chat model captured by its admission.
    const models = harnessModels(scope.models, scope.admission.model);
    return { ...models, getModel: () => models.getModel(companyProvider(scope.admission.model.provider), scope.admission.model.id) };
  });
  // pi checks a retried request's model before any hook binds it, and the router knows only registered views: after a
  // reset every retried turn failed "Model … is not available". Those conversations get their admitted view back now,
  // before the runtime opens.
  for (const conversationId of retrying) {
    const stored = await ctx.storage.get<unknown>(key('active', conversationId));
    if (stored === undefined) continue;
    await admit(conversationId, await readAdmission(stored));
  }
  async function active(conversationId: string): Promise<Admission> {
    const value = await ctx.storage.get<unknown>(key('active', conversationId));
    if (value === undefined) throw new Error('Conversation has no admitted inference run');
    return readAdmission(value);
  }
  /** Answers `args` with the profile's Decisions service (`runProfileDecision`) and records what it spent. */
  async function decide(input: { args: z.infer<typeof RuntimeJsonSchema>; conversationId: string; signal?: AbortSignal }): Promise<ProfileDecision> {
    const admission = input.signal ? scopes.get(input.signal)?.admission ?? await active(input.conversationId) : await active(input.conversationId);
    const models = await admittedView(input.conversationId, admission, false).models;
    const decision = await runProfileDecision(models, input.args, { ...await workersAiDecisionService(env.AI, admission.profile.settings), ...(input.signal ? { signal: input.signal } : {}) });
    recordDecisionUsage(env, admission.profile.id, decision);
    return decision;
  }
  /** What a request of `conversationId` runs with as `actor`: the project's profile with their choices, and the model
   * `intent` names there. A child's (`inherited`: its parent's admission) runs with its parent's, but for a model of its
   * own. */
  async function resolveFor(conversationId: string, actor: AdmissionActor | undefined, intent: ModelSelectionIntent | undefined, inherited: Admission | null) {
    const starter = actor === undefined || actor.principalId === SYSTEM_ACTOR ? null : actor.principalId;
    const resolved = inherited ?? await projectInference(vault(), identity.projectId, { principalId: starter });
    const selection = intent ?? inherited?.selection ?? { kind: 'default' };
    const models = await catalog(resolved.profile);
    // Published catalog refresh is credential-free data, not a provider request.
    if (!inherited) await models.refresh({ allowNetwork: true });
    // The turn starter's and handle holders' own accounts count: a provider only they connected still works.
    const safeHolders = async () => env.USER_PROJECTS ? await holders() : [];
    const admissionModels = starter !== null
      ? await models.scope({
        pins: pinsFor(resolved.profile.id, conversationId),
        rotation: {
          async payers() { return { actor: starter, people: [...new Set([starter, ...await safeHolders()])], sticky: null }; },
          async paid() {},
        },
      })
      : models;
    // A role runs its first model an account serves now, in the order the profile gives; never one it does not name.
    const chosen = inherited && !intent ? { model: inherited.model, at: inherited.at, thinking: inherited.thinking, role: inherited.role }
      : withinRoleLimit(resolved.profile.settings, selection.kind === 'default' || (selection.kind === 'role' && selection.role === 'default') ? { ...await resolveAvailableProfileModel(resolved.profile.settings, admissionModels), role: 'default' }
        : await resolveModelSelection(resolved.profile.settings, admissionModels, selection), models.ownWindow);
    return { profile: resolved.profile, former: resolved.former, assignmentRevision: resolved.assignmentRevision, selection, ...chosen };
  }
  /** `admission` as its turn starts (`TurnActors.started`): admitted again when it runs as somebody else by now. */
  async function starting(conversationId: string, admission: Admission): Promise<Admission> {
    const actor = await turns.started(conversationId, admission.requestId, admission.actor);
    if (actor?.principalId === admission.actor?.principalId) return admission;
    const { thinking: _thinking, role: _role, ...kept } = admission;
    const started: Admission = { ...kept, ...await resolveFor(conversationId, actor, admission.selection, null), ...(actor === undefined ? {} : { actor }) };
    await ctx.storage.put(key('admission', conversationId, admission.requestId), keptAdmission(started));
    await admit(conversationId, started);
    return started;
  }
  async function bindInferenceConversation(conversationId: string, signal: AbortSignal, _submissionIds: readonly string[], requestIds: readonly string[], serving: { fastMode: boolean }): Promise<void> {
    signal.throwIfAborted();
    const requests: Admission[] = [];
    for (const requestId of requestIds) {
      const stored = await ctx.storage.get<unknown>(key('admission', conversationId, requestId));
      requests.push(await readAdmission(stored));
    }
    // The run is its first request's. A message steered into a turn that ended before taking it can come first in the
    // next one: that turn is whose own message or answer it holds, never the ended turn's.
    const own = requests[0]?.steered ? requests.filter(request => !request.steered) : [];
    const admittedRequests = own.length > 0 ? own : requests;
    const first = admittedRequests[0];
    const running = first && await ctx.storage.get<unknown>(key('active', conversationId));
    const starts = first !== undefined && (running === undefined || admissionSchema.parse(running).requestId !== first.requestId);
    if (first && admittedRequests.some(candidate => candidate.profile.id !== first.profile.id || candidate.profile.revision !== first.profile.revision || candidate.model.id !== first.model.id || !candidate.at.some(({ provider }) => first.at.some(own => own.provider === provider)))) throw new Error('Queued messages span different inference admissions; submit them as separate runs');
    const admission = first === undefined ? await active(conversationId) : starts ? await starting(conversationId, first) : first;
    const { id, entry } = retain(conversationId, admission, serving.fastMode);
    entry.requests++;
    const settle = () => { entry.requests--; release(id); };
    let models: ProfileModels;
    try {
      models = await entry.models;
      signal.throwIfAborted();
    } catch (error) {
      settle();
      throw error;
    }
    // The invocation's signal aborts when it ends, the request with it.
    signal.addEventListener('abort', settle, { once: true });
    if (!latest.has(conversationId)) latest.set(conversationId, id);
    scopes.set(signal, { admission, models });
    router.register(harnessModels(models, admission.model), id);
    await ctx.storage.put(key('active', conversationId), keptAdmission(admission));
    turns.entered(admission.actor, requestIds);
  }
  return {
    models: router.models,
    editTool(model: { provider: string; modelId: string }) { const selected = router.models.getModel(model.provider, model.modelId); return modelEditTool(selected ?? { provider: model.provider, id: model.modelId }); },
    /** The model lists of the catalogs this object holds, one per profile revision, for the memory estimate line. */
    async memoryHolders(): Promise<Record<string, unknown>> {
      const settled = await Promise.allSettled(catalogs.values());
      return { inferenceCatalogs: settled.flatMap(result => result.status === 'fulfilled' ? [result.value.getAllModels()] : []) };
    },
    async admitInference(input: { conversationId: string; requestId: string; parentConversationId?: string; selection?: ModelSelectionIntent; starter?: RuntimeTurnStarter | null }) {
      resend();
      const admissionKey = key('admission', input.conversationId, input.requestId);
      const existing = await ctx.storage.get<unknown>(admissionKey);
      let admission: Admission;
      if (existing !== undefined) admission = await readAdmission(existing);
      else {
        const inherited = input.parentConversationId ? await active(input.parentConversationId) : null;
        // A prompt runs as its turn's starter, an answer as `TurnActors.admitted` says, a child as its parent; any other
        // request (a compaction, a continue) belongs to the turn its conversation is running.
        const current = inherited === null ? await ctx.storage.get<unknown>(key('active', input.conversationId)) : undefined;
        const prompted = await turns.admitted({ conversationId: input.conversationId, requestId: input.requestId, ...(input.starter === undefined ? {} : { starter: input.starter }) });
        const actor = prompted?.actor ?? inherited?.actor ?? (current === undefined ? undefined : admissionSchema.parse(current).actor);
        admission = { requestId: input.requestId, conversationId: input.conversationId, ...await resolveFor(input.conversationId, actor, input.selection, inherited), ...(actor === undefined ? {} : { actor }), ...(prompted !== null && prompted.actor.turnId !== input.requestId ? { steered: true as const } : {}), ...(prompted?.spokenBy === undefined ? {} : { spokenBy: prompted.spokenBy }) };
        await ctx.storage.put(admissionKey, keptAdmission(admission));
      }
      await admit(input.conversationId, admission);
      const settings = admission.profile.settings;
      const withoutTools = Object.entries(SERVICE_TOOLS).flatMap(([service, tool]) => settings[service] === SERVICE_OFF ? [tool] : []);
      // Named by its company alone, it may go on at each of its providers when it is asked for again.
      return { ...(admission.at.length > 1 ? { provider: companyProvider(admission.model.provider), modelId: admission.model.id } : storedModel(admission.model.provider, admission.model.id)), ...(admission.thinking === undefined ? {} : { thinking: admission.thinking }), ...(admission.role === undefined ? {} : { role: admission.role }), withoutTools, ...(admission.spokenBy === undefined ? {} : { spokenBy: admission.spokenBy }) };
    },
    bindInferenceConversation,
    refuseRequest(signal: AbortSignal, reason: string) { refusals.set(signal, reason); },
    async describeImages(signal: AbortSignal, messages: readonly Message[]) {
      const scope = scopes.get(signal);
      const model = scope?.models.getModel(scope.admission.model.provider, scope.admission.model.id);
      if (!scope || !model) return undefined;
      return describeImagesForModel({ model, settings: scope.admission.profile.settings, models: scope.models, messages, signal, cache: {
        read: hash => ctx.storage.get<string>(key('image-description', hash)),
        write: (hash, description) => ctx.storage.put(key('image-description', hash), description),
      } });
    },
    /** Runs generate_image with the profile's Images service: `cloudflare/<model>` an image model of the AI binding,
     * `<provider>/<model>` an image model of the profile; unset, the profile's first image model, else the binding's
     * default image model. A `model` argument takes the service's place. A failure names the selector and where to
     * change it. */
    async generateImage(input: { args: z.infer<typeof RuntimeGenerateImageArgumentsSchema>; conversationId: string; signal?: AbortSignal }): Promise<RuntimeToolResult['content']> {
      const admission = input.signal ? scopes.get(input.signal)?.admission ?? await active(input.conversationId) : await active(input.conversationId);
      const { settings } = admission.profile;
      if (settings.images === SERVICE_OFF) throw new Error('Image generation is off in this inference profile. Turn it on in Inference → Other models.');
      const selected = input.args.model ?? serviceSelectorsOf(settings.images)[0];
      const target = selected === undefined ? null : parseServiceSelector(selected);
      let selector = selected ?? defaultServiceSelector('images', await aiOffers.services(env.AI));
      try {
        if (target?.provider !== 'cloudflare') {
          const models = await admittedView(input.conversationId, admission, false).models;
          const chosen = await chooseProfileImageModel(models, settings, input.args.model, input.signal);
          if (chosen) {
            selector = `${chosen.model.provider}/${chosen.model.id}`;
            return await generateProfileImage(models, chosen, input.args, input.signal);
          }
          if (selected !== undefined) throw new Error('no credential of this profile can use that model');
        }
        if (selector === SERVICE_OFF) throw new Error("this install's AI offers no image model and this profile has none");
        // `selector` is `cloudflare/<model>` here, billed to the AI binding's account.
        return [await workersAiImage(env.AI, selector.slice('cloudflare/'.length), input.args, input.signal)];
      } catch (error) {
        if (input.signal?.aborted) throw error;
        const where = input.args.model === undefined ? 'Change it in Inference → Other models.' : 'Name another model, or leave model out to use the one in Inference → Other models.';
        throw new Error(`Image generation uses ${selector}: ${error instanceof Error ? error.message : String(error)}. ${where}`);
      }
    },
    /** The `decide` tool: a decision's answers, the model that gave them, what they cost, and why the fast model
     * answered when it did. */
    decide,
    /** The inference profile `conversationId`'s admitted run uses: an agent's ghost answers on it (`ghost_ask`). */
    async profileId(conversationId: string, signal?: AbortSignal): Promise<string> {
      return (signal ? scopes.get(signal)?.admission ?? await active(conversationId) : await active(conversationId)).profile.id;
    },
    /** Codemode's `completion` and `judge`: `judge` is a decision's answers alone. */
    async modelHelper(input: RuntimeModelHelperInput) {
      if (input.operation === 'judge') return (await decide(input)).answers;
      const admission = input.signal ? scopes.get(input.signal)?.admission ?? await active(input.conversationId) : await active(input.conversationId);
      const models = await admittedView(input.conversationId, admission, false).models;
      return runProfileCompletion(models, input.args, input.signal, admission.profile.settings);
    },
    /** Runs the web_search tool with the profile's search selector: Cloudflare's Web Search API, or a model's built-in
     * search on the profile's own credentials. A failure names the selector and where to change it. */
    async webSearch(input: RuntimeWebSearchInput): Promise<RuntimeWebSearchResult> {
      const admission = input.signal ? scopes.get(input.signal)?.admission ?? await active(input.conversationId) : await active(input.conversationId);
      const { settings } = admission.profile;
      if (settings.search === SERVICE_OFF) throw new Error('Web search is off in this inference profile. Turn it on in Inference → Other models.');
      let [selector = DEFAULT_SEARCH_SELECTOR] = serviceSelectorsOf(settings.search);
      const target = parseServiceSelector(selector);
      const limit = input.args.limit ?? DEFAULT_WEB_SEARCH_LIMIT;
      const deadline = AbortSignal.timeout(target?.provider === 'cloudflare' ? CLOUDFLARE_SEARCH_TIMEOUT_MS : MODEL_SEARCH_TIMEOUT_MS);
      const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
      let found: WebSearchAnswer;
      try {
        if (!target) throw new Error('that is not a search selector');
        if (target.provider === 'cloudflare') {
          const provider = Object.hasOwn(CLOUDFLARE_SEARCH, target.id) ? CLOUDFLARE_SEARCH[target.id] : undefined;
          if (!provider) throw new Error('Cloudflare has no such search provider');
          // Billed to the platform account's AI Gateway credits.
          const response = await createAIWebSearch({ binding: env.AI, provider }).search({ query: input.args.query, limit }, { signal });
          found = { answer: null, results: response.items.map(item => ({ title: item.title, url: item.url, ...(item.description ? { description: item.description } : {}), ...(item.lastModifiedDate ? { lastModified: item.lastModifiedDate } : {}) })) };
        } else {
          const models = await admittedView(input.conversationId, admission, false).models;
          const chosen = await chooseProfileSearchModel(models, settings);
          if (!chosen) throw new Error('no credential of this profile can use that model');
          selector = `${chosen.model.provider}/${chosen.model.id}`;
          found = await models.among(chosen.at).webSearch(chosen.model, { query: input.args.query, limit }, signal);
        }
      } catch (error) {
        if (input.signal?.aborted) throw error;
        throw new Error(`Web search uses ${selector}: ${error instanceof Error ? error.message : String(error)}. Change it in Inference → Other models.`);
      }
      return { query: input.args.query, provider: selector, answer: found.answer, results: found.results.slice(0, limit).map(result => result.description ? { ...result, description: result.description.slice(0, DEFAULT_WEB_SEARCH_DESCRIPTION_CHARS) } : result) };
    },
    session: {
      async catalog(viewer?: string) {
        const currentHolders = env.USER_PROJECTS ? await workspaceHolders(env, identity.workspaceId) : [];
        const people = viewer && viewer !== SYSTEM_ACTOR ? [...new Set([viewer, ...currentHolders])] : currentHolders;
        const resolved = await vault().cloudInferenceCatalog(identity.projectId, people, viewer && viewer !== SYSTEM_ACTOR ? viewer : null);
        if (!resolved) { router.unregister('catalog'); return { models: [], roles: [] }; }
        const accounts = resolved.accounts.map(connectionAccount);
        const currentProfile = await heldProfile(resolved, async () => [...new Set(accounts.map(account => account.provider))]);
        const { settings, roleNotes } = currentProfile;
        const currentAssignment = resolved.assignmentRevision;
        const readonly = async (): Promise<never> => { throw new Error('Passive inference catalogs cannot mutate state or resolve credentials'); };
        const currentModels = await createVaultModels({
          profileId: currentProfile.id, workspaceId: identity.workspaceId, settings, gate,
          modelsStore: new InMemoryModelsStore(),
          pins: { read: async () => null, write: readonly },
          vault: {
            list: async (_profileId, provider) => accounts.filter(account => provider === undefined || [provider].flat().includes(account.provider)),
            resolve: readonly, recordFailure: readonly, recordSpend: readonly,
            catalog: async () => resolved.catalogJson === null ? {} : ProfileCatalogSchema.parse(JSON.parse(resolved.catalogJson)),
          },
        });
        router.register(harnessModels(currentModels), 'catalog');
        const models = await currentModels.getAvailable();
        const roles: SessionControlView['roles'] = [];
        const configured = z.object({ modelRoles: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional() }).parse(applyInferenceSettings({}, settings)).modelRoles;
        const ready = await currentModels.ready();
        const availableModels: Models = { ...currentModels, getModels: provider => models.filter(model => provider === undefined || model.provider === provider) };
        for (const role of Object.keys(configured ?? {})) {
          try {
            const selected = resolveProfileModel(settings, availableModels, role, ready);
            const when = roleNotes[role] || BUILT_IN_ROLE_NOTES[role];
            roles.push({ id: role, label: roleLabel(role), provider: selected.model.provider, model: selected.model.id, thinking: selected.thinking, current: role === 'default', ...(when ? { when } : {}) });
          } catch (error) {
            // A historical role may name a retired transport/model. It is not a
            // request to pick a replacement or a reason to block history.
            if (!(error instanceof Error) || error.message !== `Inference profile has no admitted model for role ${role}`) throw error;
          }
        }
        const now = Date.now();
        return { models: models.map(model => {
          const { out } = modelAvailability(accounts, model.provider, model.id, now);
          return { provider: model.provider, id: model.id, name: model.name, contextWindow: model.contextWindow, unavailable: out && { until: new Date(out.until).toISOString(), reason: out.reason } };
        }), roles,
          ...(currentAssignment === null ? {} : { inference: { profileId: currentProfile.id, profileName: currentProfile.name, profileRevision: currentProfile.revision, assignmentRevision: currentAssignment } }) };
      },
      /** Who paid `conversationId`'s latest model request; null before any. */
      async payer(conversationId: string) {
        const stored = await ctx.storage.get<unknown>(key('payer', conversationId));
        return stored === undefined ? null : PayerSchema.parse(stored);
      },
      async reload(_kind: 'settings' | 'instructions' | 'inference') {
        const { profile } = await projectInference(vault(), identity.projectId);
        const models = await catalog(profile);
        const result = await models.refresh({ allowNetwork: true, force: true });
        if (result.errors.size) throw new AggregateError([...result.errors.values()], 'Provider catalog refresh failed');
        router.register(harnessModels(models));
      },
    },
  };
}
