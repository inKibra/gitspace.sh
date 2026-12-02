import { createExecutionContext, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createRelayAuthorization } from '@gitspace/protocol/relay';
import { CreditReserveAnswerSchema, CreditSettleAnswerSchema, CreditsViewSchema, type CreditReserveRequest, type CreditSettleRequest } from '@gitspace/protocol/credits';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';

const { secretKey, publicKey } = ed25519.keygen();
const adminEnv: Env = { ...env, ADMIN_PUBLIC_KEY: btoa(String.fromCharCode(...publicKey)) };
const offeringEnv: Env = { ...env, AI_GATEWAY_ID: 'test-gateway' };
const OPERATOR = { authorization: 'Bearer test-bootstrap-token', 'content-type': 'application/json' };

/** A provisioned tenant and its resource token. */
async function tenantWithToken(tenant: string): Promise<string> {
  const root = btoa(String.fromCharCode(...ed25519.keygen().publicKey));
  const deployments = env.DEPLOYMENTS.getByName(tenant);
  await deployments.configure(root, `gsp-relay-${tenant}`);
  return deployments.rotateToken();
}

function tenantFetch(tenant: string, path: string, token: string, init: { method?: string; body?: unknown } = {}, workerEnv: Env = env): Promise<Response> {
  return worker.fetch(new Request(`https://platform.test/__platform/tenants/${tenant}${path}`, {
    method: init.method ?? 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  }), workerEnv, createExecutionContext());
}

function operatorPost(tenant: string, body: Record<string, unknown>): Promise<Response> {
  return worker.fetch(new Request(`https://platform.test/__platform/operator/tenants/${tenant}`, { method: 'POST', headers: OPERATOR, body: JSON.stringify(body) }), env, createExecutionContext());
}

function grant(id: string, amountMicros: number): Record<string, unknown> {
  return { action: 'grant', id, amountMicros, reason: 'Trial credits', grantedBy: 'operator@example.test' };
}

function reserveRequest(id: string, amountMicros: number): CreditReserveRequest {
  return { id, model: 'claude-opus-5-5', service: 'chat', workspaceId: null, amountMicros };
}

function settleRequest(id: string, debitMicros: number): CreditSettleRequest {
  return { id, model: 'claude-opus-5-5', debitMicros, usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 }, gatewayLogId: null, partial: false };
}

describe('tenant credit routes', () => {
  it('refuses a wrong tenant token and another tenant\'s token with 401 TENANT_UNAUTHORIZED', async () => {
    await tenantWithToken('credits-alpha');
    const betaToken = await tenantWithToken('credits-beta');
    await operatorPost('credits-alpha', grant('alpha-grant', 1_000_000));

    const calls: Array<[string, { method?: string; body?: unknown }]> = [
      ['/credits', {}],
      ['/credits/reserve', { method: 'POST', body: reserveRequest('alpha:theft', 100) }],
      ['/credits/settle', { method: 'POST', body: settleRequest('alpha:theft', 100) }],
    ];
    for (const [path, init] of calls) {
      for (const token of ['gsd_not-a-real-token', betaToken]) {
        const response = await tenantFetch('credits-alpha', path, token, init);
        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({ error: { code: 'TENANT_UNAUTHORIZED' } });
      }
    }
    const view = await env.CREDITS.getByName('credits-alpha').view();
    expect(view.account?.reservedMicros).toBe(0);
    expect(view.account?.balanceMicros).toBe(1_000_000);
  });

  it('reserves, settles and shows the spend in the view', async () => {
    const token = await tenantWithToken('credits-flow');
    expect((await operatorPost('credits-flow', grant('flow-grant', 1_000_000))).status).toBe(200);

    const reserved = CreditReserveAnswerSchema.parse(await (await tenantFetch('credits-flow', '/credits/reserve', token, { method: 'POST', body: reserveRequest('gitspace:flow:1', 200_000) })).json());
    expect(reserved).toMatchObject({ ok: true, id: 'gitspace:flow:1' });
    const held = CreditsViewSchema.parse(await (await tenantFetch('credits-flow', '/credits', token)).json());
    expect(held.account?.reservedMicros).toBe(200_000);

    const settled = CreditSettleAnswerSchema.parse(await (await tenantFetch('credits-flow', '/credits/settle', token, { method: 'POST', body: settleRequest('gitspace:flow:1', 150_000) })).json());
    expect(settled).toEqual({ ok: true, id: 'gitspace:flow:1', balanceMicros: 850_000, duplicate: false });

    const view = CreditsViewSchema.parse(await (await tenantFetch('credits-flow', '/credits', token)).json());
    expect(view.account).toMatchObject({ balanceMicros: 850_000, reservedMicros: 0 });
    expect(view.spend).toContainEqual({ service: 'chat', model: 'claude-opus-5-5', micros: 150_000 });
  });

  it('rejects a malformed reserve before it reaches the ledger', async () => {
    const token = await tenantWithToken('credits-malformed');
    const response = await tenantFetch('credits-malformed', '/credits/reserve', token, { method: 'POST', body: { ...reserveRequest('x', 1), amountMicros: -1 } });
    expect(response.status).toBe(400);
  });
});

describe('the /state credits offer', () => {
  it('offers credits only with a gateway id and a configured ledger', async () => {
    const token = await tenantWithToken('credits-offer');
    const state = async (workerEnv: Env) => (await tenantFetch('credits-offer', '/state', token, {}, workerEnv)).json<Record<string, unknown>>();

    expect(await state(offeringEnv)).not.toHaveProperty('credits');
    await operatorPost('credits-offer', grant('offer-grant', 500_000));
    expect(await state(env)).not.toHaveProperty('credits');
    expect(await state({ ...offeringEnv, AI_GATEWAY_ID: '' })).not.toHaveProperty('credits');
    expect((await state(offeringEnv)).credits).toEqual({ gateway: 'test-gateway' });
  });

  it('offers credits to a ledger that has only an allowance', async () => {
    const token = await tenantWithToken('credits-allowance');
    expect((await operatorPost('credits-allowance', { action: 'allowance', amountMicros: 5_000_000, period: 'month' })).status).toBe(200);
    const body = await (await tenantFetch('credits-allowance', '/state', token, {}, offeringEnv)).json<Record<string, unknown>>();
    expect(body.credits).toEqual({ gateway: 'test-gateway' });
  });
});

describe('credit admin and operator actions', () => {
  it('needs a fresh admin nonce for every grant', async () => {
    const path = '/__platform/credits/credits-admin';
    const authorization = createRelayAuthorization(secretKey, path);
    const post = (id: string) => worker.fetch(new Request(`https://platform.test${path}`, {
      method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(grant(id, 300_000)),
    }), adminEnv, createExecutionContext());

    expect((await post('admin-1')).status).toBe(200);
    const replay = await post('admin-2');
    expect(replay.status).toBe(401);
    expect(await replay.json()).toMatchObject({ error: { code: 'ADMIN_REPLAY' } });
    expect((await env.CREDITS.getByName('credits-admin').view()).account?.balanceMicros).toBe(300_000);
  });

  it('grants with the operator token and records grantedBy', async () => {
    expect((await operatorPost('credits-operator', { ...grant('operator-1', 400_000), grantedBy: 'ops@example.test' })).status).toBe(200);
    const rows = await runInDurableObject(env.CREDITS.getByName('credits-operator'), (_instance, state) =>
      state.storage.sql.exec<{ id: string; granted_by: string; amount_micros: number }>('SELECT id, granted_by, amount_micros FROM credit_grants').toArray());
    expect(rows).toEqual([{ id: 'operator-1', granted_by: 'ops@example.test', amount_micros: 400_000 }]);

    const denied = await worker.fetch(new Request('https://platform.test/__platform/operator/tenants/credits-operator', {
      method: 'POST', headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' }, body: JSON.stringify(grant('operator-2', 1)),
    }), env, createExecutionContext());
    expect(denied.status).toBe(401);
  });

  it('refuses a grant without grantedBy', async () => {
    const { grantedBy: _dropped, ...anonymous } = grant('operator-anon', 1);
    expect((await operatorPost('credits-anon', anonymous)).status).toBe(400);
  });
});
