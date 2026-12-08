import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { creditRefusalSentence, GITSPACE_PROVIDER } from '@gitspace/protocol/credits';
import { personalCredentialsId } from '@gitspace/protocol/inference';
import { network } from './network.js';

const NOT_OFFERED = creditRefusalSentence({ kind: 'not-offered' });
const accountState = () => env.ACCOUNT_STATE.get(env.ACCOUNT_STATE.idFromName('account'));

/** The platform's `/state`, with `credits` only when `gateway` is given. */
function platformState(gateway: string | null) {
  network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({
    control: { status: 'active' }, deployment: { active: 'test-inference-worker' }, ...(gateway === null ? {} : { credits: { gateway } }),
  })));
}

/** Drops the account's cached `/state`, as its 15-second refresh would. */
async function forgetPlatformState() {
  await runInDurableObject(accountState(), async (_instance, state) => { await state.storage.delete('platform-authority'); });
}

async function vault() {
  const stub = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
  await stub.bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(3)) });
  await stub.ensureInference();
  return stub;
}

describe('GitSpace credits in the vault', () => {
  it('offers nothing when /state carries no credits: no GitSpace provider is listed and enabling is refused', async () => {
    const credentials = await vault();
    expect(await accountState().creditsOffer()).toBeNull();
    expect((await credentials.cloudProviders('default')).map(provider => provider.id)).not.toContain(GITSPACE_PROVIDER);
    await runInDurableObject(credentials, async instance => { await expect(instance.cloudEnableCredits('default')).rejects.toThrow(NOT_OFFERED); });
  });

  it('lists the offer, resolves an enabled row to the current gateway, and refuses it once the offer is gone', async () => {
    platformState('test-gateway');
    const credentials = await vault();
    expect((await credentials.cloudProviders('default')).find(provider => provider.id === GITSPACE_PROVIDER))
      .toMatchObject({ name: 'GitSpace', available: true, hasAuth: false, supportsApiKey: false, credits: { offered: true, reason: null } });
    await credentials.cloudEnableCredits('default');
    await credentials.cloudEnableCredits('default');
    const [account] = await credentials.cloudCredentialAccounts('default', GITSPACE_PROVIDER);
    expect(await credentials.cloudCredentialAccounts('default', GITSPACE_PROVIDER)).toHaveLength(1);
    expect(await credentials.cloudResolveCredential({ profileId: 'default', credentialId: account!.id }))
      .toMatchObject({ provider: GITSPACE_PROVIDER, credential: { type: 'api_key', key: JSON.stringify({ gateway: 'test-gateway' }) } });

    platformState('test-gateway-next');
    await forgetPlatformState();
    expect(await credentials.cloudResolveCredential({ profileId: 'default', credentialId: account!.id }))
      .toMatchObject({ credential: { key: JSON.stringify({ gateway: 'test-gateway-next' }) } });

    platformState(null);
    await forgetPlatformState();
    await runInDurableObject(credentials, async instance => { await expect(instance.cloudResolveCredential({ profileId: 'default', credentialId: account!.id })).rejects.toThrow(NOT_OFFERED); });
    // The enabled row stays listed, saying why it cannot pay.
    expect((await credentials.cloudProviders('default')).find(provider => provider.id === GITSPACE_PROVIDER))
      .toMatchObject({ hasAuth: true, credits: { offered: false, reason: NOT_OFFERED } });
  });

  it('refuses a personal credential store even while offered', async () => {
    platformState('test-gateway');
    const credentials = await vault();
    await runInDurableObject(credentials, async instance => {
      await expect(instance.cloudEnableCredits(personalCredentialsId(env.ACCOUNT_ID))).rejects.toThrow('GitSpace credits pay for the team, so they go in a team profile, not among your own accounts (Inference, Yours).');
    });
    expect((await credentials.cloudProviders(personalCredentialsId(env.ACCOUNT_ID))).map(provider => provider.id)).not.toContain(GITSPACE_PROVIDER);
  });

  it('starts from a cached /state stored before the offer was recorded: still authorized, nothing offered, no platform call', async () => {
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => new HttpResponse(null, { status: 503 })));
    const now = Date.now();
    await runInDurableObject(accountState(), async (_instance, state) => {
      await state.storage.put('platform-authority', { accountId: env.ACCOUNT_ID, tenantId: env.TENANT_ID, platformUrl: env.PLATFORM_URL, checkedAt: now, retryAt: now + 10_000, status: 'active' });
    });
    expect(await accountState().authorization(env.ACCOUNT_ID)).toMatchObject({ status: 'active', checkedAt: now });
    expect(await accountState().creditsOffer()).toBeNull();
  });
});
