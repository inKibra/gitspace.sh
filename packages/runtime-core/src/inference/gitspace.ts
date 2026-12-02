/**
 * GitSpace credits for chat models: the `gitspace` provider, whose models the platform pays for through its AI Gateway
 * (Unified Billing) and Workers AI. Its rows are pi's Cloudflare AI Gateway rows at cost × `GITSPACE_MARKUP`, sent to the
 * gateway through the tenant's AI binding (`workers-binding.ai`), never over HTTPS with a key. The account's credential
 * holds no secret: it resolves to the gateway the platform offers (`CreditsOffer`), and to none when nothing is offered.
 */
import { createProvider, type Api, type AuthResult, type Model, type ModelCost, type Provider } from '@earendil-works/pi-ai';
import { CLOUDFLARE_GATEWAY_BINDING_AUTH_SENTINEL } from '@earendil-works/pi-ai/api/cloudflare-ai-binding';
import { CreditsOfferSchema, GITSPACE_PROVIDER, creditRefusalSentence, markedUp } from '@gitspace/protocol/credits';
import { z } from 'zod';

/** The pi provider whose rows and request implementations GitSpace's rows take. */
const GATEWAY_SOURCE = 'cloudflare-ai-gateway';
/** The models GitSpace credits pay for, by pi's gateway row id: a release changes the list. */
export const GITSPACE_MODELS = [
  'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5',
  'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna',
  'workers-ai/@cf/moonshotai/kimi-k2.7-code', 'workers-ai/@cf/zai-org/glm-5.3', 'workers-ai/@cf/zai-org/glm-5.3-flash',
  'workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1017', 'workers-ai/@cf/openai/gpt-oss-120b',
] as const;
/** The host the AI binding's `fetch` serves; a request to it goes through the gateway fetch, never the network. */
export const GITSPACE_GATEWAY_HOST = 'workers-binding.ai';
/** AI Gateway's custom metadata header: a JSON object of at most 10 string, number or boolean values. */
export const GATEWAY_METADATA_HEADER = 'cf-aig-metadata';
const HTTPS_GATEWAY = /^https:\/\/gateway\.ai\.cloudflare\.com\/v1\/\{CLOUDFLARE_ACCOUNT_ID\}\/\{CLOUDFLARE_GATEWAY_ID\}\/([a-z0-9-]+)$/u;

/** What a GitSpace attempt tells the gateway it is: `reservation` is the attempt's ledger id. The gateway fetch adds the
 * tenant, account and workspace. */
export type GatewayTags = { reservation: string };
/** The tags a GitSpace request carries, as `GATEWAY_METADATA_HEADER`'s value. */
export function gatewayMetadata(tags: GatewayTags): string {
  return JSON.stringify({ reservation: tags.reservation, service: 'chat' });
}

function markedUpCost(cost: ModelCost): ModelCost {
  const rates = <T extends { input: number; output: number; cacheRead: number; cacheWrite: number }>(rate: T): T => ({ ...rate, input: markedUp(rate.input), output: markedUp(rate.output), cacheRead: markedUp(rate.cacheRead), cacheWrite: markedUp(rate.cacheWrite) });
  return { ...rates(cost), ...(cost.tiers ? { tiers: cost.tiers.map(rates) } : {}) };
}

/** A gateway row as GitSpace sends it: its own provider, the binding's route to the same upstream, and marked-up prices. */
function gitspaceRow(row: Model<Api>): Model<Api> {
  const upstream = HTTPS_GATEWAY.exec(row.baseUrl)?.[1];
  if (!upstream) throw new Error(`pi's gateway row ${row.id} has an endpoint GitSpace does not route: ${row.baseUrl}`);
  return { ...row, provider: GITSPACE_PROVIDER, baseUrl: `https://${GITSPACE_GATEWAY_HOST}/ai-gateway/gateways/{CLOUDFLARE_GATEWAY_ID}/${upstream}`, cost: markedUpCost(row.cost) };
}

/** The auth a GitSpace request sends: no key, the binding's sentinel for the gateway, and the offered gateway's id for
 * the rows' `{CLOUDFLARE_GATEWAY_ID}`. A credential naming no gateway (nothing is offered) is refused. */
export function gitspaceAuth(credential: { type: 'api_key'; key: string } | { type: 'oauth' }): AuthResult {
  const offer = credential.type === 'api_key' ? CreditsOfferSchema.safeParse(parsedJson(credential.key)).data : undefined;
  if (!offer) throw new Error(creditRefusalSentence({ kind: 'not-offered' }));
  return {
    auth: { headers: { 'cf-aig-authorization': `Bearer ${CLOUDFLARE_GATEWAY_BINDING_AUTH_SENTINEL}`, Authorization: null, 'x-api-key': null } },
    env: { CLOUDFLARE_GATEWAY_ID: offer.gateway },
  };
}
function parsedJson(text: string): unknown {
  try { return z.json().parse(JSON.parse(text)); } catch { return null; }
}

/** The `gitspace` provider over `source`'s Cloudflare AI Gateway provider: its request implementations (which fill in
 * `{CLOUDFLARE_GATEWAY_ID}` from the auth's env) and the `GITSPACE_MODELS` rows of it. */
export function gitspaceProvider(source: readonly Provider[]): Provider {
  const gateway = source.find(provider => provider.id === GATEWAY_SOURCE);
  if (!gateway) throw new Error(`pi has no ${GATEWAY_SOURCE} provider`);
  const rows = gateway.getModels();
  const models = GITSPACE_MODELS.map(id => {
    const row = rows.find(candidate => candidate.id === id);
    if (!row) throw new Error(`pi's gateway catalog has no ${id}`);
    return gitspaceRow(row);
  });
  const streams = { stream: gateway.stream.bind(gateway), streamSimple: gateway.streamSimple.bind(gateway) };
  return createProvider({
    id: GITSPACE_PROVIDER, name: 'GitSpace', models,
    api: Object.fromEntries([...new Set(models.map(model => model.api))].map(api => [api, streams])),
    auth: { apiKey: { name: 'GitSpace credits', resolve: async ({ credential }) => credential?.key === undefined ? undefined : { ...gitspaceAuth({ type: 'api_key', key: credential.key }), source: 'GitSpace credits' } } },
  });
}
