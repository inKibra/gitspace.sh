import { WorkerEntrypoint } from 'cloudflare:workers';
import { createAiBindingFetch, type AiBinding } from '@earendil-works/pi-ai/api/cloudflare-ai-binding';
import { creditRefusalSentence } from '@gitspace/protocol/credits';
import { GATEWAY_METADATA_HEADER, GITSPACE_GATEWAY_HOST } from '@gitspace/runtime-core/inference';
import { z } from 'zod';
import { accountObject } from './account-objects.js';
import { acrossRelease } from './release-worker.js';

export interface GatewayFetchProps { workspaceId: string }

/**
 * GitSpace models' requests for a workspace's inference worker: sent to the platform's AI Gateway through this account's
 * AI binding (`env.AI.fetch`), which pays from the platform's Unified Billing. Made per workspace
 * (`ctx.exports.GatewayFetch({ props })`); the worker it is handed to cannot change its props.
 */
export class GatewayFetch extends WorkerEntrypoint<Env, GatewayFetchProps> {
  fetch(request: Request): Promise<Response> {
    return gatewayFetch(this.env, this.ctx.props.workspaceId)(request);
  }
}

/** AI Gateway's custom metadata: at most 10 keys, each a string, number or boolean. */
const MetadataSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).refine(tags => Object.keys(tags).length <= 10, 'AI Gateway takes at most 10 metadata keys');
const TagsSchema = z.looseObject({ reservation: z.string().min(1) });

/**
 * A `fetch` that sends GitSpace requests of `workspaceId` through the AI binding, for the inference worker
 * (`GatewayFetch`) and the runners in this isolate. It sends only to the gateway the platform offers now, under
 * `workers-binding.ai`, and only a request tagged with its reservation; it tags each with this tenant, account and
 * workspace, and refuses a request tagged as another's. A refusal answers as a provider's 400 does, so the request
 * fails with its reason instead of being retried as a lost connection.
 */
export function gatewayFetch(env: Pick<Env, 'ACCOUNT_STATE' | 'ACCOUNT_ID' | 'TENANT_ID'> & { AI: AiBinding }, workspaceId: string): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const offer = await acrossRelease(() => accountObject(env.ACCOUNT_STATE, 'account').creditsOffer());
    if (!offer) return refused(creditRefusalSentence({ kind: 'not-offered' }));
    if (url.hostname !== GITSPACE_GATEWAY_HOST || !url.pathname.startsWith(`/ai-gateway/gateways/${offer.gateway}/`)) return refused(`GitSpace models are sent only to this account's gateway, not ${url.origin}${url.pathname}`);
    let tags: z.infer<typeof MetadataSchema>;
    try { tags = MetadataSchema.parse(JSON.parse(request.headers.get(GATEWAY_METADATA_HEADER) ?? 'null')); } catch { return refused('A GitSpace request must carry its gateway tags'); }
    if (!TagsSchema.safeParse(tags).success) return refused('A GitSpace request must name its reservation');
    const own: Record<string, string> = { tenant: env.TENANT_ID, account: env.ACCOUNT_ID, workspace: workspaceId };
    const foreign = Object.keys(own).find(key => tags[key] !== undefined && tags[key] !== own[key]);
    if (foreign) return refused(`A GitSpace request tagged with another ${foreign} is not this one's to send`);
    const tagged = MetadataSchema.safeParse({ ...tags, ...own });
    if (!tagged.success) return refused('A GitSpace request carries too many gateway tags');
    request.headers.set(GATEWAY_METADATA_HEADER, JSON.stringify(tagged.data));
    return createAiBindingFetch(env.AI)(request);
  };
}

function refused(message: string): Response {
  return Response.json({ type: 'error', error: { type: 'invalid_request_error', message } }, { status: 400 });
}
