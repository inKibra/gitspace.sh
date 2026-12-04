/**
 * What the worker's `AI` binding offers GitSpace, asked of the binding itself: its models (`AI.models()`, Workers AI's
 * model search, every page) and the document types it converts (`AI.toMarkdown().supported()`). On Cloudflare the
 * binding lists Workers AI's catalog; on an inkibra Cell install it lists the install's catalog rows and, with a
 * `cloudflare` provider, Cloudflare's catalog too.
 *
 * Each answer is kept in this isolate's memory, per binding, and asked again after `AI_OFFER_TTL_MS`. A read that fails
 * is not kept: the last answer stands, and with none every model and document type is offered, as before GitSpace
 * asked, and the next use asks again. Nothing is stored.
 */
import { GITSPACE_PROVIDER } from '@gitspace/protocol/credits';
import { CLOUDFLARE_SERVICE_MODELS, aiRefusal, type AiService, type AiServices, type CloudflareServiceModel } from '@gitspace/protocol/inference';

export const AI_OFFER_TTL_MS = 24 * 60 * 60 * 1000;
/** The most pages of `AI.models()` read: Workers AI answers its catalog on one; a binding that pages stops when a page
 * adds no model. */
const MAX_MODEL_PAGES = 20;
/** The property Cell sets on each model its own catalog adds: the provider that runs it. Workers AI's rows carry none. */
const CELL_PROVIDER_PROPERTY = 'provider';

/** The binding as the offer reads it. */
export interface AiListing {
  models(params?: AiModelsSearchParams): Promise<AiModelsSearchObject[]>;
  toMarkdown(): { supported(): Promise<{ mimeType: string; extension: string }[]> };
}
/** The models the binding lists, by name, and whether Cloudflare's own catalog is among them. */
export interface AiModelOffer { models: ReadonlySet<string>; cloudflareCatalog: boolean }

async function listModels(ai: AiListing): Promise<AiModelOffer> {
  const models = new Set<string>();
  let cloudflareCatalog = false;
  for (let page = 1; page <= MAX_MODEL_PAGES; page++) {
    const before = models.size;
    for (const row of await ai.models({ page })) {
      models.add(row.name);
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

/** Whether `offer` has `entry`'s model: listed, or, for one Workers AI runs without listing it, with Cloudflare's
 * catalog listed. */
function offers(offer: AiModelOffer, entry: CloudflareServiceModel): boolean {
  return offer.models.has(entry.model) || (entry.unlisted === true && offer.cloudflareCatalog);
}

/** The `cloudflare/<option>`s of each service `offer` has; null, every option, when it is not known. */
export function offeredServices(offer: AiModelOffer | null): AiServices | null {
  if (!offer) return null;
  const offered = (service: AiService) => Object.entries(CLOUDFLARE_SERVICE_MODELS[service]).flatMap(([option, entry]) => offers(offer, entry) ? [option] : []);
  return { dictation: offered('dictation'), speech: offered('speech'), images: offered('images'), decisions: offered('decisions') };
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
  /** The `cloudflare/<option>`s of each service the binding offers; null, every option, while it is not known. */
  services(ai: AiListing): Promise<AiServices | null>;
  /** Refuses `service`'s `cloudflare/<option>` before the binding is called when the binding does not offer its model. */
  require(ai: AiListing, service: AiService, option: string): Promise<void>;
}

export function createAiOffers(now: () => number = Date.now): AiOffers {
  const models = kept(listModels, now);
  const documentTypes = kept(async ai => new Set((await ai.toMarkdown().supported()).map(format => format.mimeType.toLowerCase())), now);
  return {
    models, documentTypes,
    async services(ai) { return offeredServices(await models(ai)); },
    async require(ai, service, option) {
      const entry = Object.hasOwn(CLOUDFLARE_SERVICE_MODELS[service], option) ? CLOUDFLARE_SERVICE_MODELS[service][option]! : null;
      if (!entry) throw new Error(`Workers AI has no ${service} option ${option}`);
      const offer = await models(ai);
      if (offer && !offers(offer, entry)) throw new Error(aiRefusal(entry));
    },
  };
}

/** This isolate's answers. */
export const aiOffers = createAiOffers();
