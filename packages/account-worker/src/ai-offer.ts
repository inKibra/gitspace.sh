/**
 * What the worker's `AI` binding offers GitSpace, asked of the binding itself: its models (`AI.models()`, Workers AI's
 * model search, every page) and the document types it converts (`AI.toMarkdown().supported()`). On Cloudflare the
 * binding lists Workers AI's catalog; on an inkibra Cell install it lists the install's catalog rows and, with a
 * `cloudflare` provider, Cloudflare's catalog too.
 *
 * Each service is offered the models of its task that GitSpace can call (`AiService`, `AI_MODEL_FORMATS`); a model of
 * the task it cannot call is listed as refused, with why. Each answer is kept in this isolate's memory, per binding,
 * and asked again after `AI_OFFER_TTL_MS`. A read that fails is not kept: the last answer stands, and with none every
 * model and document type is offered, as before GitSpace asked, and the next use asks again. Nothing is stored.
 */
import { GITSPACE_PROVIDER } from '@gitspace/protocol/credits';
import { aiModelFormat, aiRefusal, unofferedServiceReason, AI_SERVICE_FEATURES, type AiService, type AiServiceModel, type AiServices } from '@gitspace/protocol/inference';

export const AI_OFFER_TTL_MS = 24 * 60 * 60 * 1000;
/** The most pages of `AI.models()` read: Workers AI answers its catalog on one; a binding that pages stops when a page
 * adds no model. */
const MAX_MODEL_PAGES = 20;
/** The property Cell sets on each model its own catalog adds: the kind of provider that runs it. Workers AI's rows
 * carry none. */
const CELL_PROVIDER_PROPERTY = 'provider';
/** The property Workers AI's catalog sets `'true'` on a model that also runs over a WebSocket. */
const REALTIME_PROPERTY = 'realtime';
/** The service each Workers AI task runs, by the task's name in `AI.models()` (`row.task.name`). Decisions are Text
 * Classification on a Cell catalog only: Cloudflare's rows of that task (`distilbert-sst-2-int8`, `bge-reranker-base`)
 * do not answer Clef's questions, and Cloudflare lists Clef as Text Generation. */
const TASK_SERVICES: Readonly<Record<string, AiService>> = { 'Automatic Speech Recognition': 'dictation', 'Text-to-Speech': 'speech', 'Text-to-Image': 'images', 'Text Classification': 'decisions' };

/** The binding as the offer reads it. */
export interface AiListing {
  models(params?: AiModelsSearchParams): Promise<AiModelsSearchObject[]>;
  toMarkdown(): { supported(): Promise<{ mimeType: string; extension: string }[]> };
}
/** The models the binding lists, by name (the first row of a name: a Cell row before the Cloudflare row it shadows),
 * and whether Cloudflare's own catalog is among them. */
export interface AiModelOffer { models: ReadonlyMap<string, AiModelsSearchObject>; cloudflareCatalog: boolean }

async function listModels(ai: AiListing): Promise<AiModelOffer> {
  const models = new Map<string, AiModelsSearchObject>();
  let cloudflareCatalog = false;
  for (let page = 1; page <= MAX_MODEL_PAGES; page++) {
    const before = models.size;
    for (const row of await ai.models({ page })) {
      if (!models.has(row.name)) models.set(row.name, row);
      if (!row.properties.some(property => property.property_id === CELL_PROVIDER_PROPERTY)) cloudflareCatalog = true;
    }
    if (models.size === before) break;
  }
  return { models, cloudflareCatalog };
}

/** `read`'s answer per binding, kept `AI_OFFER_TTL_MS`; null while no read has succeeded. A worker run without an `AI`
 * binding has nothing to ask: its answer is null. */
function kept<T>(read: (ai: AiListing) => Promise<T>, now: () => number): (ai: AiListing | undefined) => Promise<T | null> {
  const answers = new WeakMap<AiListing, { value: T; at: number }>();
  const reading = new WeakMap<AiListing, Promise<T | null>>();
  return ai => {
    if (!ai) return Promise.resolve(null);
    const last = answers.get(ai);
    if (last && now() - last.at < AI_OFFER_TTL_MS) return Promise.resolve(last.value);
    const pending = reading.get(ai);
    if (pending) return pending;
    const next = read(ai).then(
      value => { answers.set(ai, { value, at: now() }); return value; },
      () => answers.get(ai)?.value ?? null,
    ).finally(() => reading.delete(ai));
    reading.set(ai, next);
    return next;
  };
}

/** Workers AI's namespaces, left out of a model's label. */
const WORKERS_AI_NAMESPACE = /^@(cf|hf)\//u;

/**
 * What `offer` gives each service. `systemOne` are the models pi-ai's Workers AI System One transport knows (its
 * classifier catalog): Cloudflare's Clef models, which Cloudflare lists as Text Generation, and TypeSafe's Jev, which
 * Workers AI runs without listing; those outside Workers AI's `@cf/` namespace are offered when the binding lists
 * Cloudflare's catalog. A Cell catalog's Text Classification rows answer Clef's questions (its `aws` and `typesafe`
 * providers). Null, every model, when the offer is not known.
 */
export function offeredServices(offer: AiModelOffer | null, systemOne: readonly string[]): AiServices | null {
  if (!offer) return null;
  const services: AiServices = { dictation: { models: [], refused: [] }, speech: { models: [], refused: [] }, images: { models: [], refused: [] }, decisions: { models: [], refused: [] } };
  for (const row of offer.models.values()) {
    const cell = row.properties.some(property => property.property_id === CELL_PROVIDER_PROPERTY);
    const task = Object.hasOwn(TASK_SERVICES, row.task.name) ? TASK_SERVICES[row.task.name] : undefined;
    const service = task !== undefined && (task !== 'decisions' || cell) ? task : !cell && systemOne.includes(row.name) ? 'decisions' : undefined;
    if (service === undefined) continue;
    const refused = aiModelFormat(row.name).refused;
    if (refused !== undefined) { services[service].refused.push({ model: row.name, reason: `GitSpace can't use ${row.name} for ${AI_SERVICE_FEATURES[service]}: ${refused}.` }); continue; }
    const model: AiServiceModel = { model: row.name, label: row.name.replace(WORKERS_AI_NAMESPACE, ''), ...(row.description ? { description: row.description } : {}) };
    // A Cell catalog's speech recognition streams Nova-3's protocol (Transcribe and Deepgram alike); Workers AI's
    // catalog says which of its models stream.
    if (service === 'dictation') model.live = cell || row.properties.some(property => property.property_id === REALTIME_PROPERTY && String(property.value) === 'true');
    services[service].models.push(model);
  }
  if (offer.cloudflareCatalog) {
    for (const name of systemOne) if (!name.startsWith('@cf/') && !offer.models.has(name)) services.decisions.models.push({ model: name, label: name });
  }
  return services;
}

/** How a `gitspace` chat row on Workers AI is named: `workers-ai/` and the binding's model name. */
const GITSPACE_WORKERS_AI_ROW = 'workers-ai/';
/** `models` without GitSpace's Workers AI chat rows (`gitspace` provider, `workers-ai/<model>`) whose model `offer` does
 * not list; every row while the offer is not known. */
export function offeredChatModels<T extends { provider: string; id: string }>(models: readonly T[], offer: AiModelOffer | null): T[] {
  return models.filter(model => !offer || model.provider !== GITSPACE_PROVIDER || !model.id.startsWith(GITSPACE_WORKERS_AI_ROW) || offer.models.has(model.id.slice(GITSPACE_WORKERS_AI_ROW.length)));
}

export interface AiOffers {
  /** The models the binding lists; null while it has answered no listing. */
  models(ai: AiListing): Promise<AiModelOffer | null>;
  /** The media types, lower case, the binding converts to Markdown; null while it has answered no list. */
  documentTypes(ai: AiListing): Promise<ReadonlySet<string> | null>;
  /** The models of each service the binding offers; null, every model, while it is not known. */
  services(ai: AiListing): Promise<AiServices | null>;
  /** `service`'s offered `model`, refused before the binding is called when the binding does not offer it; null while
   * the offer is not known. */
  require(ai: AiListing, service: AiService, model: string): Promise<AiServiceModel | null>;
}

export function createAiOffers(now: () => number = Date.now): AiOffers {
  const models = kept(listModels, now);
  const documentTypes = kept(async ai => new Set((await ai.toMarkdown().supported()).map(format => format.mimeType.toLowerCase())), now);
  const services = async (ai: AiListing) => {
    const offer = await models(ai);
    if (!offer) return null;
    // pi-ai's catalog loads with the first offer, not at the worker's startup.
    const { CLOUDFLARE_WORKERS_AI_CLASSIFIER_MODELS } = await import('@earendil-works/pi-ai/providers/cloudflare-workers-ai.models');
    return offeredServices(offer, Object.keys(CLOUDFLARE_WORKERS_AI_CLASSIFIER_MODELS));
  };
  return {
    models, documentTypes, services,
    async require(ai, service, model) {
      const offered = await services(ai);
      if (!offered) return null;
      const entry = offered[service].models.find(candidate => candidate.model === model);
      if (!entry) throw new Error(unofferedServiceReason(service, `cloudflare/${model}`, offered) ?? aiRefusal(service, model));
      return entry;
    },
  };
}

/** This isolate's answers. */
export const aiOffers = createAiOffers();
