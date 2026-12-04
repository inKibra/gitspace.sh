/**
 * The Decisions service's `cloudflare/<option>` models on Cloudflare Workers AI, billed to the platform's Cloudflare
 * account: Cloudflare's Clef (`@cf/cloudflare/clef-flash`, `@cf/cloudflare/clef`) and TypeSafe's Jev hosted there
 * (`typesafe/jev`). pi-ai's Workers AI System One transport builds each request and reads its answer and usage; its
 * `fetch` is the worker's AI binding: the REST call (`POST …/ai/run` with `{ model, input }`) runs as
 * `ai.run(model, input)` and is answered in the REST envelope, `{ success: true, result }`. The transport and pi-ai's
 * catalog rows load on the first decision, not at the worker's startup.
 *
 * A model the binding does not offer is refused before it is called; `runProfileDecision` then answers with the
 * profile's fast role and gives the refusal as its `fallback`.
 */
import { SERVICE_OFF, defaultServiceSelector, type InferenceProfile } from '@gitspace/protocol/inference';
import type { CloudflareDecisions } from '@gitspace/runtime-core/inference';
import { z } from 'zod';
import { aiOffers } from './ai-offer.js';

type DecisionModel = '@cf/cloudflare/clef-flash' | '@cf/cloudflare/clef' | 'typesafe/jev';
type DecisionRun = { inputs: Record<string, unknown>; postProcessedOutputs: unknown };
declare global {
  /** The binding's models, with the decision models its types do not list yet. */
  interface AiModels { '@cf/cloudflare/clef-flash': DecisionRun; '@cf/cloudflare/clef': DecisionRun; 'typesafe/jev': DecisionRun }
}
/** Workers AI's model, by the selector's option (`CLOUDFLARE_DECISION_MODELS`). */
const DECISION_MODELS: Readonly<Record<string, DecisionModel>> = { 'clef-flash': '@cf/cloudflare/clef-flash', clef: '@cf/cloudflare/clef', jev: 'typesafe/jev' };
const RunRequest = z.object({ input: z.record(z.string(), z.unknown()) });

/** `runProfileDecision`'s Decisions service on the worker's AI binding: `cloudflare` runs a `cloudflare/<option>`, and
 * `settings` are the profile's, an unset Decisions service set to the first of `CLOUDFLARE_DECISION_MODELS` the binding
 * offers when it does not offer the default. With none offered it stays unset, so the default's refusal is the
 * fallback's reason. */
export async function workersAiDecisionService(ai: Ai, settings: InferenceProfile['settings']): Promise<{ settings: InferenceProfile['settings']; cloudflare: CloudflareDecisions }> {
  const chosen = settings.decisions === undefined ? defaultServiceSelector('decisions', await aiOffers.services(ai)) : SERVICE_OFF;
  return { settings: chosen === SERVICE_OFF ? settings : { ...settings, decisions: chosen }, cloudflare: workersAiDecisions(ai) };
}

/** Runs a `cloudflare/<option>` decision on the worker's AI binding. */
function workersAiDecisions(ai: Ai): CloudflareDecisions {
  return async (option, context, signal) => {
    await aiOffers.require(ai, 'decisions', option);
    const id = Object.hasOwn(DECISION_MODELS, option) ? DECISION_MODELS[option] : undefined;
    if (!id) throw new Error('Workers AI has no such decision model here');
    const [{ CLOUDFLARE_WORKERS_AI_CLASSIFIER_MODELS }, { classify }] = await Promise.all([
      import('@earendil-works/pi-ai/providers/cloudflare-workers-ai.models'),
      import('@earendil-works/pi-ai/api/cloudflare-workers-ai-system-one'),
    ]);
    // The binding needs no key; the transport refuses to send without one.
    return classify(CLOUDFLARE_WORKERS_AI_CLASSIFIER_MODELS[id], context, {
      apiKey: 'workers-ai-binding', ...(signal ? { signal } : {}),
      fetch: async (_url: RequestInfo | URL, init?: RequestInit) => {
        const request = RunRequest.parse(JSON.parse(typeof init?.body === 'string' ? init.body : 'null'));
        return Response.json({ success: true, result: await ai.run(id, request.input, init?.signal ? { signal: init.signal } : {}) });
      },
    });
  };
}
