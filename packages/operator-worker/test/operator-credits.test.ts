import { env, SELF } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createRelayAuthorization, credentialProtocolBase64 } from '@gitspace/protocol';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { HttpResponse, http } from 'msw';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { network } from './network.js';

let operatorPrivateKey: CryptoKey;
let operatorPublicKey: JsonWebKey;

async function operatorHeaders(): Promise<Record<string, string>> {
  const token = await new SignJWT({ email: 'operator@example.com' })
    .setProtectedHeader({ alg: 'RS256', kid: 'operator-test-key' })
    .setIssuer('https://gitspace-test.cloudflareaccess.com')
    .setAudience('test-access-audience')
    .setSubject('operator-subject')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(operatorPrivateKey);
  return { 'cf-access-jwt-assertion': token, 'content-type': 'application/json' };
}

beforeAll(async () => {
  const keys = await generateKeyPair('RS256');
  operatorPrivateKey = keys.privateKey;
  operatorPublicKey = await exportJWK(keys.publicKey);
});

beforeEach(() => {
  network.use(http.get('https://gitspace-test.cloudflareaccess.com/cdn-cgi/access/certs', () => HttpResponse.json({
    keys: [{ ...operatorPublicKey, kid: 'operator-test-key', alg: 'RS256', use: 'sig' }],
  })));
});

/** The platform's operator tenant GET for a tenant with no ledger account, flagged as `allowanceMissing` when asked. */
function platformState(allowanceMissing: boolean) {
  return {
    control: { status: 'active', reason: null, updatedAt: null },
    credits: null,
    creditsView: { account: null, allowance: null, caps: [], spend: [], since: '2026-11-02T00:00:00.000Z' },
    grants: [],
    ledger: [],
    allowanceMissing,
    defaultAllowance: { amountMicros: 5_000_000, period: 'month' },
    usage: { records: 0, debitedMicros: 0 },
    deployment: { active: 'stable', uploadedAt: null, appliedMigrationTag: null },
  };
}

async function activeAccount(prefix: string): Promise<{ userId: string; handle: string }> {
  const userId = `u-${crypto.randomUUID().replaceAll('-', '')}`;
  const handle = `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  const registry = env.ACCOUNTS.getByName('global');
  await registry.upsertProvisioning({ userId, handle });
  await registry.markActive({ userId, release: 'stable' });
  return { userId, handle };
}

describe('operator credits', () => {
  it('forwards a grant in micros with its reason and the operator identity as grantedBy', async () => {
    const { userId, handle } = await activeAccount('grant');
    const posted: unknown[] = [];
    network.use(
      http.post(`https://platform.test/__platform/operator/tenants/${handle}`, async ({ request }) => {
        posted.push(await request.json());
        return HttpResponse.json({ status: 'ok', value: {} });
      }),
      http.get(`https://platform.test/__platform/operator/tenants/${handle}`, () => HttpResponse.json(platformState(false))),
    );
    const response = await SELF.fetch(`https://platform.gitspace.sh/v1/operator/accounts/${userId}/credits`, {
      method: 'POST',
      headers: await operatorHeaders(),
      body: JSON.stringify({ action: 'grant', amountMicros: 12_500_000, reason: 'Trial top-up', grantedBy: 'someone-else@example.com' }),
    });
    expect(response.status).toBe(200);
    expect(posted).toEqual([{ action: 'grant', id: expect.stringMatching(/^operator:/u), amountMicros: 12_500_000, reason: 'Trial top-up', grantedBy: 'operator@example.com' }]);
  });

  it('refuses an allowance over $100 a period without calling the platform', async () => {
    const { userId, handle } = await activeAccount('bound');
    const posted: unknown[] = [];
    network.use(http.post(`https://platform.test/__platform/operator/tenants/${handle}`, async ({ request }) => {
      posted.push(await request.json());
      return HttpResponse.json({ status: 'ok', value: {} });
    }));
    const over = await SELF.fetch(`https://platform.gitspace.sh/v1/operator/accounts/${userId}/credits`, {
      method: 'POST', headers: await operatorHeaders(), body: JSON.stringify({ action: 'allowance', amountMicros: 100_000_001, period: 'month' }),
    });
    expect(over.status).toBe(400);
    expect(await over.json()).toMatchObject({ status: 'error', error: { code: 'INVALID_CREDITS_ACTION' } });
    expect(posted).toEqual([]);
  });

  it('opens an account whose default allowance failed and flags it in the operator view', async () => {
    const created = await SELF.fetch('https://platform.gitspace.sh/v1/operator/invites', { method: 'POST', headers: await operatorHeaders(), body: JSON.stringify({ note: 'allowance', expiresInDays: 7 }) });
    const { value: { token } } = await created.json() as { value: { token: string } };
    const rootPrivateKey = ed25519.utils.randomSecretKey();
    const rootPublicKey = credentialProtocolBase64.encode(ed25519.getPublicKey(rootPrivateKey));
    const handle = `flag-${crypto.randomUUID().slice(0, 8)}`;
    network.use(
      http.post(`https://platform.test/__platform/bootstrap/${handle}`, () => HttpResponse.json({ tenant: handle, deployment: { sha: 'stable' }, allowance: 'failed' })),
      http.get(`https://platform.test/__platform/operator/tenants/${handle}`, () => HttpResponse.json(platformState(true))),
    );
    const path = '/v1/accounts/bootstrap';
    const bootstrap = await SELF.fetch(`https://platform.gitspace.sh${path}`, {
      method: 'POST',
      headers: { authorization: createRelayAuthorization(rootPrivateKey, path), 'content-type': 'application/json' },
      body: JSON.stringify({ rootPublicKey, handle, invite: token }),
    });
    expect(bootstrap.status).toBe(200);
    const { value: { userId } } = await bootstrap.json() as { value: { userId: string } };
    const view = await SELF.fetch(`https://platform.gitspace.sh/v1/operator/accounts/${userId}`, { headers: await operatorHeaders() });
    expect(await view.json()).toMatchObject({ status: 'ok', value: { account: { status: 'active', allowanceMissing: true, defaultAllowance: { amountMicros: 5_000_000, period: 'month' } } } });
  });
});
