/**
 * The Decisions service's `cloudflare/<model>` models on the worker's AI binding, billed to the binding's account: the
 * models the binding offers decisions (`offeredServices`): Cloudflare's Clef and TypeSafe's Jev on Workers AI, and a
 * Cell catalog's Text Classification rows, which answer Clef's System One questions. pi-ai's Workers AI System One
 * transport builds each request and reads its answer and usage; its `fetch` is the worker's AI binding: the REST call
 * (`POST …/ai/run` with `{ model, input }`) runs as `ai.run(model, input)` and is answered in the REST envelope,
 * `{ success: true, result }`. A model pi-ai's catalog knows is sent as that row (its price, its image input); another
 * as Clef-flash's row under its own id, text only (Cell's decisions read no images) and priced at nothing, since its
 * price is not known. The transport and pi-ai's catalog rows load on the first decision, not at the worker's startup.
 *
 * A model the binding does not offer is refused before it is called; `runProfileDecision` then answers with the
 * profile's fast role and gives the refusal as its `fallback`.
 */
import type { ClassifierApi, ClassifierModel } from '@earendil-works/pi-ai';
import { SERVICE_OFF, defaultServiceSelector, type InferenceProfile } from '@gitspace/protocol/inference';
import type { CloudflareDecisions } from '@gitspace/runtime-core/inference';
import { z } from 'zod';
import { aiOffers } from './ai-offer.js';

const RunRequest = z.object({ input: z.record(z.string(), z.unknown()) });

/** `runProfileDecision`'s Decisions service on the worker's AI binding: `cloudflare` runs a `cloudflare/<model>`, and
 * `settings` are the profile's, an unset Decisions service set to the first decision model the binding offers when it
 * does not offer the default. With none offered it stays unset, so the default's refusal is the fallback's reason. */
export async function workersAiDecisionService(ai: Ai, settings: InferenceProfile['settings']): Promise<{ settings: InferenceProfile['settings']; cloudflare: CloudflareDecisions }> {
  const chosen = settings.decisions === undefined ? defaultServiceSelector('decisions', await aiOffers.services(ai)) : SERVICE_OFF;
  return { settings: chosen === SERVICE_OFF ? settings : { ...settings, decisions: chosen }, cloudflare: workersAiDecisions(ai) };
}

/** Runs a `cloudflare/<model>` decision on the worker's AI binding. The binding's model types name only the ids they
 * were written with: a listed id runs as an unknown model. */
function workersAiDecisions(ai: Ai): CloudflareDecisions {
  return async (model, context, signal) => {
    await aiOffers.require(ai, 'decisions', model);
    const [{ CLOUDFLARE_WORKERS_AI_CLASSIFIER_MODELS }, { classify }] = await Promise.all([
      import('@earendil-works/pi-ai/providers/cloudflare-workers-ai.models'),
      import('@earendil-works/pi-ai/api/cloudflare-workers-ai-system-one'),
    ]);
    const known: Readonly<Record<string, ClassifierModel<ClassifierApi>>> = CLOUDFLARE_WORKERS_AI_CLASSIFIER_MODELS;
    const row: ClassifierModel<ClassifierApi> = Object.hasOwn(known, model) ? known[model]! : { ...CLOUDFLARE_WORKERS_AI_CLASSIFIER_MODELS['@cf/cloudflare/clef-flash'], id: model, name: model, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    // The binding needs no key; the transport refuses to send without one.
    return classify(row, context, {
      apiKey: 'workers-ai-binding', ...(signal ? { signal } : {}),
      fetch: async (_url: RequestInfo | URL, init?: RequestInit) => {
        const request = RunRequest.parse(JSON.parse(typeof init?.body === 'string' ? init.body : 'null'));
        return Response.json({ success: true, result: await ai.run(model, request.input, init?.signal ? { signal: init.signal } : {}) });
      },
    });
  };
}
