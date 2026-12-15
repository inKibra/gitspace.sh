import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { creditRefusalSentence } from '@gitspace/protocol/credits';
import { profileProviders, type AttemptEvent, type InferenceAttempt } from '@gitspace/runtime-core/inference';
import { gatewayFetch } from '../src/gateway-fetch.js';
import { inferenceWorkerRunner } from '../src/inference-runner.js';
import { network } from './network.js';

/** The platform's `/state`, offering GitSpace credits on `gateway` when one is given. */
function platformState(gateway: string | null) {
  network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({
    control: { status: 'active' }, deployment: { active: 'test-inference-worker' }, ...(gateway === null ? {} : { credits: { gateway } }),
  })));
}

const route = 'https://workers-binding.ai/ai-gateway/gateways/test-gateway/anthropic/v1/messages';
const tags = (extra: Record<string, string> = {}) => JSON.stringify({ reservation: 'gitspace:ws-1:hold', service: 'chat', ...extra });

/** The gateway fetch of workspace `ws-1` over an AI binding double that records what reaches it. */
function binding() {
  const reached: Request[] = [];
  const send = gatewayFetch({ ACCOUNT_STATE: env.ACCOUNT_STATE, ACCOUNT_ID: env.ACCOUNT_ID, TENANT_ID: env.TENANT_ID, AI: { aiGatewayLogId: null, fetch: async (input, init) => { reached.push(new Request(input, init)); return new Response('{}', { status: 200 }); } } }, 'ws-1');
  return { reached, send };
}
async function refusal(response: Response): Promise<string> {
  expect(response.status).toBe(400);
  const body: { error: { message: string } } = await response.json();
  return body.error.message;
}

describe('the gateway fetch', () => {
  it('sends a tagged request to the offered gateway through the AI binding, adding this tenant, account and workspace', async () => {
    platformState('test-gateway');
    const { reached, send } = binding();
    const response = await send(route, { method: 'POST', headers: { 'cf-aig-metadata': tags(), 'cf-aig-authorization': 'Bearer cloudflare-gateway-binding' }, body: '{}' });
    expect(response.status).toBe(200);
    expect(reached.map(request => request.url)).toEqual([route]);
    expect(JSON.parse(reached[0]!.headers.get('cf-aig-metadata')!)).toEqual({ reservation: 'gitspace:ws-1:hold', service: 'chat', tenant: env.TENANT_ID, account: env.ACCOUNT_ID, workspace: 'ws-1' });
    expect(await reached[0]!.text()).toBe('{}');
  });

  it('refuses another host or gateway, a request tagged as another tenant\'s, account\'s or workspace\'s, and one naming no reservation', async () => {
    platformState('test-gateway');
    const { reached, send } = binding();
    const cases: Array<[string, Record<string, string>, string]> = [
      ['https://gateway.ai.cloudflare.com/v1/account/test-gateway/anthropic/v1/messages', { 'cf-aig-metadata': tags() }, 'only to this team\'s gateway'],
      ['https://workers-binding.ai/ai-gateway/gateways/other-gateway/anthropic/v1/messages', { 'cf-aig-metadata': tags() }, 'only to this team\'s gateway'],
      [route, { 'cf-aig-metadata': tags({ tenant: 'other' }) }, 'another tenant'],
      [route, { 'cf-aig-metadata': tags({ account: 'u-other' }) }, 'another account'],
      [route, { 'cf-aig-metadata': tags({ workspace: 'ws-other' }) }, 'another workspace'],
      [route, { 'cf-aig-metadata': JSON.stringify({ service: 'chat' }) }, 'name its reservation'],
      [route, {}, 'carry its gateway tags'],
    ];
    for (const [url, headers, reason] of cases) expect(await refusal(await send(url, { method: 'POST', headers, body: '{}' }))).toContain(reason);
    expect(reached).toEqual([]);
  });

  it('refuses every request while the platform offers no GitSpace credits', async () => {
    platformState(null);
    const { reached, send } = binding();
    expect(await refusal(await send(route, { method: 'POST', headers: { 'cf-aig-metadata': tags() }, body: '{}' }))).toBe(creditRefusalSentence({ kind: 'not-offered' }));
    expect(reached).toEqual([]);
  });

  it('is all the inference worker is handed besides its image reader, and the worker\'s GitSpace requests reach it', async () => {
    platformState('test-gateway');
    const handed: string[][] = [];
    const loader: WorkerLoader = {
      get: (name, getCode) => env.CODEMODE_LOADER.get(name, async () => { const code = await getCode(); handed.push(Object.keys(code.env ?? {}).sort()); return code; }),
      load: code => env.CODEMODE_LOADER.load(code),
    };
    const model = profileProviders({}).find(provider => provider.id === 'gitspace')!.getModels().find(row => row.id === 'claude-haiku-5-5')!;
    // A gateway other than the offered one: the workspace's GatewayFetch refuses it before the AI binding.
    const attempt: InferenceAttempt = {
      method: 'streamSimple', model, settings: {}, fastMode: false, options: { maxTokens: 64 },
      credential: { id: 'credits', provider: 'gitspace', revision: 1, credential: { type: 'api_key', key: JSON.stringify({ gateway: 'other-gateway' }) } },
      claude: { profileId: 'default', sessionId: 'session' }, gateway: { reservation: 'gitspace:ws-1:hold' },
      context: { messages: [{ role: 'user', content: 'Hi', timestamp: 1 }] },
    };
    const events: AttemptEvent[] = [];
    await runInDurableObject(env.ACCOUNT_STATE.get(env.ACCOUNT_STATE.idFromName('account')), async (_instance, state) => {
      for await (const event of inferenceWorkerRunner(state, { ...env, CODEMODE_LOADER: loader }, { projectId: 'project-1', workspaceId: 'ws-1' })(attempt)) events.push(event);
    });
    expect(handed).toEqual([['GATEWAY', 'READER']]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'response', status: 400 }));
    expect(JSON.stringify(events.at(-1))).toContain('only to this team\'s gateway');
  });
});
