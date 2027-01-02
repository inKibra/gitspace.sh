import { describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { personalCredentialsId } from '@gitspace/protocol/inference';
import type { TeamKey } from '@gitspace/protocol/rpc-contract';
import { orderedAccounts, type VaultAccess } from '@gitspace/runtime-core/inference';
import { network } from './network.js';
import { CredentialVaultDO } from '../src/application.js';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

async function seedVault(credentials: Array<{ id: string; provider: 'anthropic' | 'openai-codex'; access: string; accountId?: string; email?: string; expires?: number }>): Promise<string> {
  const userId = env.ACCOUNT_ID;
  const vault = env.CREDENTIALS.get(env.CREDENTIALS.idFromName(userId));
  expect((await vault.bootstrap({
    userId,
    rootPublicKey: env.AUTH_PUBLIC_KEY,
    vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(2)),
  })).status).toBe('ok');
  for (const { id, expires = Date.now() + 60 * 60_000, ...credential } of credentials) {
    expect((await vault.putCredential({
      id,
      credential: { ...credential, refresh: `${id}-refresh`, expires },
    })).status).toBe('ok');
  }
  await vault.ensureInference();
  return userId;
}

/** Selection as a workspace's runtime sees this vault. */
function selection(vault: { cloudCredentialAccounts: VaultAccess['list'] }): VaultAccess {
  return {
    list: (profileId, provider, people) => vault.cloudCredentialAccounts(profileId, provider, people),
    async resolve() { throw new Error('Selection never resolves credentials'); },
    async recordFailure() { throw new Error('Selection never records failures'); },
    async recordSpend() { throw new Error('Selection never records spending'); },
    async catalog() { throw new Error('Selection never reads the catalog'); },
  };
}

describe('Cloud inference credential authority', () => {
  it('reads only initialized profile and masked credential metadata without migrations, decryption, or health writes', async () => {
    const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
    await vault.bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(2)) });
    await runInDurableObject(vault, (instance, state) => {
      const before = state.storage.sql.exec('SELECT * FROM inference_migration').toArray();
      expect(instance.cloudInferenceCatalog('project')).toBeNull();
      expect(state.storage.sql.exec('SELECT * FROM inference_migration').toArray()).toEqual(before);
      expect(state.storage.sql.exec('SELECT * FROM inference_assignments').toArray()).toEqual([]);
    });
    await vault.ensureInference();
    await vault.putBrowserApiKey('default', 'openai', 'catalog-test-key');
    await runInDurableObject(vault, (instance, state) => {
      state.storage.sql.exec("INSERT INTO inference_assignments(project_id, profile_id, revision) VALUES ('project', 'default', 2)");
      // Catalog availability needs no decrypted key, even when key material is unavailable.
      state.storage.sql.exec("UPDATE inference_credentials SET sealed_json = 'unavailable-for-passive-read'");
      const before = {
        profiles: state.storage.sql.exec('SELECT * FROM inference_profiles').toArray(),
        migration: state.storage.sql.exec('SELECT * FROM inference_migration').toArray(),
        credentials: state.storage.sql.exec('SELECT * FROM inference_credentials').toArray(),
        health: state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'cloud_account_health'").toArray(),
      };
      expect(instance.cloudInferenceCatalog('missing')).toBeNull();
      const catalog = instance.cloudInferenceCatalog('project');
      expect(catalog).toMatchObject({ profile: { id: 'default' }, assignmentRevision: 2, accounts: [{ provider: 'openai', type: 'api_key', expiresAt: null, identity: null }] });
      expect(catalog?.accounts[0]).not.toHaveProperty('credential');
      expect({
        profiles: state.storage.sql.exec('SELECT * FROM inference_profiles').toArray(),
        migration: state.storage.sql.exec('SELECT * FROM inference_migration').toArray(),
        credentials: state.storage.sql.exec('SELECT * FROM inference_credentials').toArray(),
        health: state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'cloud_account_health'").toArray(),
      }).toEqual(before);
    });
  });

  it('lists independently selectable accounts without exposing grant secrets', async () => {
    const userId = await seedVault([
      { id: 'first', provider: 'openai-codex', access: 'access-first', accountId: 'account-first' },
      { id: 'second', provider: 'openai-codex', access: 'access-second', accountId: 'account-second' },
    ]);
    const vault = env.CREDENTIALS.getByName(userId);
    const accounts = await vault.cloudCredentialAccounts('default');
    expect(accounts.map(account => account.identity)).toEqual(['account:account-first', 'account:account-second']);
    expect(JSON.stringify(accounts)).not.toContain('access-first');
    const resolved = await Promise.all(accounts.map(account => vault.cloudResolveCredential({ profileId: 'default', credentialId: account.id })));
    expect(resolved.map(value => value.credential)).toMatchObject([{ access: 'access-first', accountId: 'account-first' }, { access: 'access-second', accountId: 'account-second' }]);
    expect(JSON.stringify(resolved)).not.toContain('refresh');
  });

  it('stores static keys encrypted and isolates resolution and logout by profile', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([]));
    const profile = (await vault.createInferenceProfile({ name: 'Client', sourceProfileId: null })).profiles.find(value => value.id !== 'default')!;
    await vault.putBrowserApiKey('default', 'openai', 'default-secret');
    await vault.putBrowserApiKey(profile.id, 'openai', 'client-secret');
    const original = (await vault.cloudCredentialAccounts('default'))[0]!;
    const client = (await vault.cloudCredentialAccounts(profile.id))[0]!;
    await runInDurableObject(vault, async instance => {
      await expect(instance.cloudResolveCredential({ profileId: 'default', credentialId: client.id })).rejects.toThrow();
      await expect(instance.disableProviderAccount('default', 'openai', client.id)).rejects.toThrow('Account is unavailable');
    });
    expect((await vault.cloudResolveCredential({ profileId: profile.id, credentialId: client.id })).credential).toEqual({ type: 'api_key', key: 'client-secret' });
    const encrypted = await runInDurableObject(vault, (_instance, state) => state.storage.sql.exec('SELECT sealed_json FROM inference_credentials').toArray());
    expect(JSON.stringify(encrypted)).not.toContain('client-secret');
    await vault.disableProviderAccount('default', 'openai', original.id);
    await vault.putBrowserApiKey('default', 'openai', 'replacement');
    const replacement = (await vault.cloudCredentialAccounts('default'))[0]!;
    expect(replacement.id).not.toBe(original.id);
    await vault.removeProviderAccount('default', 'openai', original.id);
    expect((await vault.cloudResolveCredential({ profileId: 'default', credentialId: replacement.id, forceRefresh: true })).credential).toEqual({ type: 'api_key', key: 'replacement' });
    // Connecting put OpenAI on the profile's list, a revision further.
    expect(await vault.deleteInferenceProfile({ profileId: profile.id, expectedRevision: 1 })).toMatchObject({ status: 'ok' });
    await runInDurableObject(vault, async instance => {
      await expect(instance.cloudResolveCredential({ profileId: profile.id, credentialId: client.id })).rejects.toThrow();
    });
  });

  it('lists a key once for every profile that keeps it, a deleted one too, and replaces and deletes it everywhere', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([{ id: 'codex', provider: 'openai-codex', access: 'access', accountId: 'crumb', email: 'ovens@crumb.example' }]));
    const leaked = 'sk-leaked-0123456789-4f2a', fresh = 'sk-fresh-0123456789-9b1c', own = personalCredentialsId('p-maya');
    const made = async (name: string) => {
      const { profiles } = await vault.createInferenceProfile({ name, sourceProfileId: null }), profileId = profiles.find((profile) => profile.name === name)?.id ?? '';
      await vault.putBrowserApiKey(profileId, 'openai', leaked);
      return profileId;
    };
    const kitchen = await made('Kitchen'), closed = await made('Closed');
    await vault.putBrowserApiKey('default', 'openai', leaked);
    await vault.putBrowserApiKey(own, 'openai', leaked);
    const [kitchens] = await vault.cloudCredentialAccounts(kitchen);
    await vault.disableProviderAccount(kitchen, 'openai', kitchens?.id ?? '');
    expect(await vault.deleteInferenceProfile({ profileId: closed, expectedRevision: 1 })).toMatchObject({ status: 'ok' });

    const places = (keys: TeamKey[], ending: string) => keys.find((key) => key.ending === ending)?.places.map(({ profileId, profileName, on }) => [profileId, profileName, on]).toSorted();
    const before = await vault.teamKeys();
    expect(before.map(({ providerId, type, ending, account }) => [providerId, type, ending, account]).toSorted()).toEqual([['openai', 'api_key', '4f2a', null], ['openai-codex', 'oauth', null, 'ovens@crumb.example']]);
    expect(places(before, '4f2a')).toEqual([[closed, null, false], ['default', expect.any(String), true], [kitchen, 'Kitchen', false]].toSorted());
    expect(JSON.stringify(before)).not.toContain(leaked);

    const replaced = await vault.replaceTeamKey(before.find(({ ending }) => ending === '4f2a')?.id ?? '', ` ${fresh}\n`);
    expect(places(replaced, '4f2a')).toBeUndefined();
    expect(places(replaced, '9b1c')).toEqual([['default', expect.any(String), true], [kitchen, 'Kitchen', false]].toSorted());
    const [used] = (await vault.cloudCredentialAccounts('default')).filter(({ provider }) => provider === 'openai');
    expect((await vault.cloudResolveCredential({ profileId: 'default', credentialId: used?.id ?? '' })).credential).toEqual({ type: 'api_key', key: fresh });

    const id = replaced.find(({ ending }) => ending === '9b1c')?.id ?? '', signIn = replaced.find(({ type }) => type === 'oauth')?.id ?? '';
    await runInDurableObject(vault, async (instance) => { await expect(instance.replaceTeamKey(signIn, fresh)).rejects.toThrow('sign in again'); });
    expect((await vault.removeTeamKey(id)).map(({ providerId }) => providerId)).toEqual(['openai-codex']);
    await runInDurableObject(vault, async (instance, state) => {
      await expect(instance.removeTeamKey(id)).rejects.toThrow('no longer stored');
      // Only what somebody keeps for themselves is left of it.
      expect(state.storage.sql.exec("SELECT profile_id FROM inference_credentials WHERE provider = 'openai'").toArray()).toEqual([{ profile_id: own }]);
    });
  });

  it('keeps a disabled account until its owner removes it, and removes it only then', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([
      { id: 'kept', provider: 'openai-codex', access: 'access-kept', accountId: 'account-kept' },
      { id: 'removed', provider: 'openai-codex', access: 'access-removed', accountId: 'account-removed' },
    ]));
    const [kept, removed] = await vault.cloudCredentialAccounts('default');
    await vault.cloudCredentialFailure({ profileId: 'default', credentialId: removed!.id, kind: 'refresh', reason: 'Unauthorized' });
    const codexAccounts = async () => (await vault.cloudProviders('default')).find(provider => provider.id === 'openai-codex')!.accounts.map(account => ({ id: account.id, disabled: account.disabled }));

    await vault.disableProviderAccount('default', 'openai-codex', removed!.id);
    await vault.disableProviderAccount('default', 'openai-codex', removed!.id);
    expect(await codexAccounts()).toEqual([{ id: kept!.id, disabled: false }, { id: removed!.id, disabled: true }]);
    await runInDurableObject(vault, async (instance, state) => {
      await expect(instance.cloudResolveCredential({ profileId: 'default', credentialId: removed!.id })).rejects.toThrow();
      expect(state.storage.sql.exec("SELECT state FROM inference_credentials WHERE id = 'removed'").toArray()).toEqual([{ state: 'disabled' }]);
    });

    await vault.removeProviderAccount('default', 'openai-codex', removed!.id);
    expect(await codexAccounts()).toEqual([{ id: kept!.id, disabled: false }]);
    expect((await vault.cloudCredentialAccounts('default')).map(account => account.id)).toEqual([kept!.id]);
    await runInDurableObject(vault, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT id FROM inference_credentials WHERE id = 'removed'").toArray()).toEqual([]);
      expect(state.storage.sql.exec('SELECT credential_id FROM cloud_account_health WHERE credential_id = ?', removed!.id).toArray()).toEqual([]);
    });
    // The removed account held the highest id; a later upload must not inherit it.
    await vault.putBrowserApiKey('default', 'openai', 'later-key');
    expect((await vault.cloudCredentialAccounts('default', 'openai')).map(account => account.id)).not.toContain(removed!.id);
  });

  it('deletes stored Google Antigravity and Gemini CLI accounts on start and keeps every other provider\'s', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([
      { id: 'anthropic-kept', provider: 'anthropic', access: 'access-anthropic', accountId: 'account-anthropic' },
      { id: 'codex-kept', provider: 'openai-codex', access: 'access-codex', accountId: 'account-codex' },
    ]));
    const removed = await runInDurableObject(vault, (_instance, state) => {
      for (const [id, provider] of [['antigravity', 'google-antigravity'], ['gemini-cli', 'google-gemini-cli']]) {
        state.storage.sql.exec("INSERT INTO inference_credentials(id, provider, sealed_json, revision, expires_at, state, updated_at, profile_id) SELECT ?, ?, sealed_json, revision, expires_at, state, updated_at, profile_id FROM inference_credentials WHERE id = 'anthropic-kept'", id, provider);
      }
      return state.storage.sql.exec<{ row_id: number }>("SELECT rowid AS row_id FROM inference_credentials WHERE provider LIKE 'google-%'").toArray().map(row => String(row.row_id));
    });
    await vault.cloudCredentialFailure({ profileId: 'default', credentialId: removed[0]!, kind: 'rotate', reason: 'Quota' });
    await runInDurableObject(vault, async (_instance, state) => {
      new CredentialVaultDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      expect(state.storage.sql.exec('SELECT id, provider FROM inference_credentials ORDER BY rowid').toArray()).toEqual([
        { id: 'anthropic-kept', provider: 'anthropic' }, { id: 'codex-kept', provider: 'openai-codex' },
      ]);
      expect(state.storage.sql.exec('SELECT credential_id FROM cloud_account_health WHERE credential_id IN (?, ?)', ...removed).toArray()).toEqual([]);
    });
    expect((await vault.cloudCredentialAccounts('default')).map(account => account.provider)).toEqual(['anthropic', 'openai-codex']);
    expect((await vault.cloudProviders('default')).map(provider => provider.id)).not.toContain('google-antigravity');
  });

  it('enables a disabled account under its id, ends its cooldown, and selects it again', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([
      { id: 'first', provider: 'anthropic', access: 'access-first', email: 'first@example.com' },
      { id: 'second', provider: 'anthropic', access: 'access-second', email: 'second@example.com' },
    ]));
    const chosen = async () => (await orderedAccounts({ profileId: 'default', provider: 'anthropic', workspaceId: 'workspace', vault: selection(vault) }))[0]?.id;
    const own = await chosen();
    if (!own) throw new Error('Expected a selected account');
    await vault.cloudCredentialFailure({ profileId: 'default', credentialId: own, kind: 'rotate', until: Date.now() + 3_600_000, reason: 'rate_limit_error' });
    await vault.disableProviderAccount('default', 'anthropic', own);
    expect((await vault.cloudCredentialAccounts('default')).map(account => account.id)).not.toContain(own);
    await vault.enableProviderAccount('default', 'anthropic', own);
    expect((await vault.cloudProviders('default')).find(provider => provider.id === 'anthropic')!.accounts.find(account => account.id === own)).toMatchObject({ disabled: false, outUntil: null });
    expect(await chosen()).toBe(own);

    // An API key enabled again replaces the key stored meanwhile: one key per provider, as an upload leaves it.
    await vault.putBrowserApiKey('default', 'openai', 'old-key');
    const [old] = await vault.cloudCredentialAccounts('default', 'openai');
    await vault.disableProviderAccount('default', 'openai', old!.id);
    await vault.putBrowserApiKey('default', 'openai', 'new-key');
    await vault.enableProviderAccount('default', 'openai', old!.id);
    expect((await vault.cloudCredentialAccounts('default', 'openai')).map(account => account.id)).toEqual([old!.id]);
  });

  it('keeps an account out until the provider reset it named, capped at a week, and selects it again after', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([
      { id: 'first', provider: 'anthropic', access: 'access-first', email: 'first@example.com' },
      { id: 'second', provider: 'anthropic', access: 'access-second', email: 'second@example.com' },
    ]));
    const [first, second] = await vault.cloudCredentialAccounts('default');
    const reset = Date.now() + 5 * 3_600_000;
    expect(await vault.cloudCredentialFailure({ profileId: 'default', credentialId: first!.id, kind: 'rotate', until: reset, reason: 'rate_limit_error' })).toEqual({ label: 'first@example.com', until: reset });
    expect((await vault.cloudCredentialAccounts('default')).find(account => account.id === first!.id)?.cooldownUntil).toBe(reset);
    expect((await vault.cloudProviders('default')).find(provider => provider.id === 'anthropic')!.accounts.find(account => account.id === first!.id))
      .toMatchObject({ outUntil: new Date(reset).toISOString(), outReason: 'rate_limit_error' });
    const usable = async (now: number) => (await orderedAccounts({ profileId: 'default', provider: 'anthropic', workspaceId: 'workspace', vault: selection(vault), now })).map(account => account.id);
    expect(await usable(reset - 1)).toEqual([second!.id]);
    expect(await usable(reset)).toContain(first!.id);
    const week = Date.now() + 7 * 24 * 3_600_000;
    const capped = await vault.cloudCredentialFailure({ profileId: 'default', credentialId: second!.id, kind: 'rotate', until: Date.now() + 30 * 24 * 3_600_000, reason: 'weekly limit' });
    expect(capped.until).toBeGreaterThanOrEqual(week);
    expect(capped.until).toBeLessThanOrEqual(Date.now() + 7 * 24 * 3_600_000);
  });

  it('skips an account whose usage window is used up until that window resets, before any request fails', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([
      { id: 'first', provider: 'anthropic', access: 'access-first', email: 'first@example.com' },
      { id: 'second', provider: 'anthropic', access: 'access-second', email: 'second@example.com' },
    ]));
    const [first, second] = await vault.cloudCredentialAccounts('default');
    const reset = new Date(Math.ceil((Date.now() + 2 * 3_600_000) / 1000) * 1000).toISOString();
    network.use(http.get('https://api.anthropic.com/api/oauth/usage', ({ request }) => HttpResponse.json(request.headers.get('authorization') === 'Bearer access-first'
      ? { five_hour: { utilization: 100, resets_at: reset }, seven_day: { utilization: 40, resets_at: reset } }
      : { five_hour: { utilization: 10, resets_at: reset } })));
    await vault.cloudUsage('default', 'anthropic', true);
    expect((await vault.cloudCredentialAccounts('default')).find(account => account.id === first!.id)?.cooldownUntil).toBe(Date.parse(reset));
    expect((await vault.cloudProviders('default')).find(provider => provider.id === 'anthropic')!.accounts.map(account => ({ id: account.id, outUntil: account.outUntil, outReason: account.outReason })))
      .toEqual([{ id: first!.id, outUntil: reset, outReason: '5 hours usage limit reached' }, { id: second!.id, outUntil: null, outReason: null }]);
    for (const workspaceId of ['workspace-0', 'workspace-1', 'workspace-2', 'workspace-3']) {
      expect((await orderedAccounts({ profileId: 'default', provider: 'anthropic', workspaceId, vault: selection(vault) })).map(account => account.id)).toEqual([second!.id]);
    }
    expect((await orderedAccounts({ profileId: 'default', provider: 'anthropic', workspaceId: 'workspace-0', vault: selection(vault), now: Date.parse(reset) })).map(account => account.id)).toContain(first!.id);
  });

  it('ends a paused account\'s pause when a usage read shows room again, and keeps it while the window is still used up', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([
      { id: 'first', provider: 'anthropic', access: 'access-first', email: 'first@example.com' },
      { id: 'second', provider: 'anthropic', access: 'access-second', email: 'second@example.com' },
    ]));
    const [first, second] = await vault.cloudCredentialAccounts('default');
    // A refused request paused both until the reset the provider named, days away; the window reset early.
    const named = Date.now() + 3 * 24 * 3_600_000;
    for (const account of [first!, second!]) await vault.cloudCredentialFailure({ profileId: 'default', credentialId: account.id, kind: 'rotate', until: named, reason: 'rate_limit_error' });
    const reset = new Date(Math.ceil((Date.now() + 3_600_000) / 1000) * 1000).toISOString();
    network.use(http.get('https://api.anthropic.com/api/oauth/usage', ({ request }) => HttpResponse.json(request.headers.get('authorization') === 'Bearer access-first'
      ? { five_hour: { utilization: 12, resets_at: reset } }
      : { five_hour: { utilization: 100, resets_at: reset } })));
    await vault.cloudUsage('default', 'anthropic', true);
    expect((await vault.cloudProviders('default')).find(provider => provider.id === 'anthropic')!.accounts.map(account => ({ id: account.id, outUntil: account.outUntil })))
      .toEqual([{ id: first!.id, outUntil: null }, { id: second!.id, outUntil: new Date(named).toISOString() }]);
    expect((await orderedAccounts({ profileId: 'default', provider: 'anthropic', workspaceId: 'workspace', vault: selection(vault) })).map(account => account.id)).toEqual([first!.id]);
  });

  it("gives each account its own usage report or the reason its read was refused", async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([
      { id: 'reads', provider: 'anthropic', access: 'access-reads', email: 'reads@example.com' },
      { id: 'refused', provider: 'anthropic', access: 'access-refused', email: 'refused@example.com' },
    ]));
    const [reads, refused] = await vault.cloudCredentialAccounts('default');
    network.use(http.get('https://api.anthropic.com/api/oauth/usage', ({ request }) => request.headers.get('authorization') === 'Bearer access-reads'
      ? HttpResponse.json({ five_hour: { utilization: 20, resets_at: null } })
      : HttpResponse.json({ type: 'error', error: { type: 'permission_error', message: 'OAuth token does not meet scope requirement user:profile' } }, { status: 403 })));
    const usage = await vault.cloudUsage('default', 'anthropic', true);
    expect(usage.reports.map(report => ({ credentialId: report.credentialId, used: report.limits[0]?.used }))).toEqual([{ credentialId: reads!.id, used: 20 }]);
    expect(usage.errors).toEqual([{ credentialId: refused!.id, provider: 'anthropic', account: expect.stringContaining('refused@example.com'), message: 'The provider refused the usage read (HTTP 403, permission_error: needs scope user:profile). Sign in again to grant it.' }]);
    // Once the refused account is fixed, a read within the minute still answers from what was recorded, attributed the
    // same way; only an explicit refresh reads again.
    network.use(http.get('https://api.anthropic.com/api/oauth/usage', () => HttpResponse.json({ five_hour: { utilization: 30, resets_at: null } })));
    const cached = await vault.cloudUsage('default', 'anthropic');
    expect(cached.reports.map(report => report.credentialId)).toEqual([reads!.id]);
    expect(cached.errors.map(error => error.credentialId)).toEqual([refused!.id]);
    const refreshed = await vault.cloudUsage('default', 'anthropic', true);
    expect(refreshed.reports.map(report => report.credentialId).sort()).toEqual([reads!.id, refused!.id].sort());
    expect(refreshed.errors).toEqual([]);
  });

  it('offers the models each account lists, from pi.dev and the accounts\' own lists, and says when no account can use one now', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([
      { id: 'cyber', provider: 'anthropic', access: 'access-cyber', email: 'cyber@example.com' },
      { id: 'plain', provider: 'anthropic', access: 'access-plain', email: 'plain@example.com' },
    ]));
    const reset = new Date(Math.ceil((Date.now() + 3 * 3_600_000) / 1000) * 1000).toISOString();
    const model = (id: string, line: string) => ({ type: 'model', id, display_name: id, line, max_input_tokens: 1_000_000, max_tokens: 128_000, capabilities: { image_input: { supported: true }, thinking: { supported: true, types: { adaptive: { supported: true }, disabled: { supported: false } } }, effort: { supported: true, high: { supported: true } } } });
    const listed = { cyber: [model('claude-mythos-5-2', 'mythos'), model('claude-fable-5-2', 'fable'), model('claude-fable-5-1', 'fable'), model('claude-opus-5-5', 'opus')], plain: [model('claude-fable-5-2', 'fable'), model('claude-fable-5-1', 'fable'), model('claude-opus-5-5', 'opus')] };
    let reads = 0;
    network.use(
      http.get('https://pi.dev/api/models/providers/:provider', () => HttpResponse.json([])),
      http.get('https://api.anthropic.com/v1/models', ({ request }) => { reads += 1; return HttpResponse.json({ data: request.headers.get('authorization') === 'Bearer access-cyber' ? listed.cyber : listed.plain, has_more: false, last_id: null }); }),
      // The subscription that lists Mythos has used up its Fable allowance, which Mythos draws on.
      http.get('https://api.anthropic.com/api/oauth/usage', ({ request }) => HttpResponse.json(request.headers.get('authorization') === 'Bearer access-cyber'
        ? { five_hour: { utilization: 10, resets_at: reset }, limits: [{ kind: 'weekly_scoped', percent: 100, resets_at: reset, scope: { model: { display_name: 'Fable' } } }] }
        : { five_hour: { utilization: 10, resets_at: reset } })),
    );
    await vault.cloudUsage('default', 'anthropic', true);
    const { models } = await vault.cloudModels('default');
    expect(models.find(entry => entry.id === 'claude-mythos-5-2')).toMatchObject({ provider: 'claude-subscription', contextWindow: 1_000_000, unavailable: { until: reset, reason: 'Fable limit used up' } });
    expect(models.find(entry => entry.id === 'claude-fable-5-2')).toMatchObject({ unavailable: null });
    expect(models.find(entry => entry.id === 'claude-opus-5-5')).toMatchObject({ unavailable: null });
    // In pi-ai's catalog, but neither account lists it.
    expect(models.some(entry => entry.id === 'claude-sonnet-5-5')).toBe(false);
    // A workspace's runtime reads the same rows: Mythos built from its account's list over Fable's request settings.
    const rows = JSON.parse(await vault.cloudProfileCatalog('default'));
    expect(rows.anthropic.find((row: { id: string }) => row.id === 'claude-mythos-5-2')).toMatchObject({ api: 'anthropic-messages', maxTokens: 128_000, compat: { forceAdaptiveThinking: true } });
    expect((await vault.cloudCredentialAccounts('default')).map(account => account.models?.includes('claude-mythos-5-2'))).toEqual([true, false]);
    // Each account's list is read once in six hours; a refresh reads them again.
    expect(reads).toBe(2);
    await vault.cloudModels('default');
    expect(reads).toBe(2);
    await vault.cloudProfileCatalog('default', true);
    expect(reads).toBe(4);
  });

  it('reads the models of people\'s own accounts too, where the team has none of that provider', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([]));
    await runInDurableObject(vault, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status) VALUES ('p-ines', 'person', 'Ines', 1, 'member', 'active'), ('p-left', 'person', 'Left', 1, 'member', 'removed')");
      const row = state.storage.sql.exec<{ profile_json: string }>("SELECT profile_json FROM inference_profiles WHERE profile_id = 'default'").one();
      const profile = z.looseObject({ settings: z.record(z.string(), z.unknown()) }).parse(JSON.parse(row.profile_json));
      state.storage.sql.exec("UPDATE inference_profiles SET profile_json = ? WHERE profile_id = 'default'", JSON.stringify({ ...profile, settings: { ...profile.settings, 'providers.personal': ['anthropic:api_key'] } }));
    });
    for (const owner of ['p-ines', 'p-left']) await vault.cloudSetApiKey({ profileId: personalCredentialsId(owner), providerId: 'anthropic', key: `${owner}-key` });
    const asked: Array<string | null> = [];
    network.use(
      // Newer than the catalog of this release.
      http.get('https://pi.dev/api/models/providers/:provider', ({ params }) => HttpResponse.json(params.provider === 'anthropic' ? [{
        id: 'claude-opus-9', name: 'Claude Opus 9', api: 'anthropic-messages', provider: 'anthropic', baseUrl: 'https://api.anthropic.com', reasoning: true, input: ['text', 'image'],
        cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, contextWindow: 1_000_000, maxTokens: 128_000,
      }] : [])),
      http.get('https://api.anthropic.com/v1/models', ({ request }) => {
        asked.push(request.headers.get('x-api-key'));
        return HttpResponse.json({ data: ['claude-opus-9', 'claude-opus-8-lab', 'claude-opus-5-5'].map(id => ({ id, display_name: id, line: 'opus' })), has_more: false, last_id: null });
      }),
    );
    const rows = z.object({ anthropic: z.array(z.object({ id: z.string() })) }).parse(JSON.parse(await vault.cloudProfileCatalog('default')));
    // One from pi.dev, and one only her own account lists.
    expect(rows.anthropic.map(row => row.id)).toEqual(expect.arrayContaining(['claude-opus-9', 'claude-opus-8-lab']));
    expect(asked).toEqual(['p-ines-key']);
    expect((await vault.cloudCredentialAccounts('default', 'anthropic', ['p-ines']))[0]?.models).toContain('claude-opus-9');
  });

  it('signing out a whole provider only disables its accounts', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([{ id: 'only', provider: 'openai-codex', access: 'access-only', accountId: 'account-only' }]));
    const [account] = await vault.cloudCredentialAccounts('default');
    await vault.logoutBrowserCredentials('default', 'openai-codex');
    await vault.logoutBrowserCredentials('default', 'openai-codex');
    expect((await vault.cloudProviders('default')).find(provider => provider.id === 'openai-codex')).toMatchObject({ hasAuth: false, accounts: [{ id: account!.id, disabled: true }] });
    expect(await vault.cloudCredentialAccounts('default')).toEqual([]);
  });

  it('completes machine-free copy-code login and upserts distinct organizations independently', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([]));
    let organization = 'org-a';
    let access = 'first-access';
    network.use(http.post('https://platform.claude.com/v1/oauth/token', () => HttpResponse.json({
      access_token: access, refresh_token: `${organization}-refresh`, expires_in: 3600,
      account: { uuid: 'same-account', email_address: 'person@example.com' }, organization: { uuid: organization },
    })));
    async function login() {
      const { flowId } = await vault.cloudLoginStart({ profileId: 'default', providerId: 'anthropic' });
      const pending = await vault.cloudLoginEvents({ profileId: 'default', flowId });
      const auth = pending.events.find(event => event.type === 'auth');
      const prompt = pending.events.find(event => event.type === 'prompt');
      if (!auth || !prompt) throw new Error('Login must expose consent and code entry');
      const csrf = new URL(auth.url).searchParams.get('state');
      await vault.cloudLoginRespond({ profileId: 'default', flowId, promptId: prompt.promptId, value: `code#${csrf}` });
      expect((await vault.cloudLoginEvents({ profileId: 'default', flowId })).events).toContainEqual(expect.objectContaining({ type: 'done', ok: true }));
    }
    await login();
    const first = (await vault.cloudCredentialAccounts('default'))[0]!;
    organization = 'org-b'; access = 'second-access';
    await login();
    expect((await vault.cloudCredentialAccounts('default')).map(value => value.identity)).toEqual(['email:person@example.com|org:org-a', 'email:person@example.com|org:org-b']);
    organization = 'org-a'; access = 'updated-access';
    await login();
    const accounts = await vault.cloudCredentialAccounts('default');
    expect(accounts.map(value => value.id)).toContain(first.id);
    expect(accounts).toHaveLength(2);
    expect((await vault.cloudResolveCredential({ profileId: 'default', credentialId: first.id })).credential).toMatchObject({ access: 'updated-access', orgId: 'org-a' });
  });

  it('takes an account whose token refresh the provider refuses out until it is signed in again or a refresh succeeds', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([]));
    let refused = true;
    network.use(
      http.post('https://platform.claude.com/v1/oauth/token', () => HttpResponse.json({
        access_token: 'signed-in-access', refresh_token: 'signed-in-refresh', expires_in: 3600,
        account: { uuid: 'person', email_address: 'person@example.com' }, organization: { uuid: 'org' },
      })),
      http.post('https://api.anthropic.com/v1/oauth/token', () => refused
        ? HttpResponse.json({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, { status: 400 })
        : HttpResponse.json({ access_token: 'refreshed-access', refresh_token: 'rotated-refresh', expires_in: 3600 })),
    );
    async function login() {
      const { flowId } = await vault.cloudLoginStart({ profileId: 'default', providerId: 'anthropic' });
      const pending = await vault.cloudLoginEvents({ profileId: 'default', flowId });
      const auth = pending.events.find(event => event.type === 'auth');
      const prompt = pending.events.find(event => event.type === 'prompt');
      if (!auth || !prompt) throw new Error('Login must expose consent and code entry');
      await vault.cloudLoginRespond({ profileId: 'default', flowId, promptId: prompt.promptId, value: `code#${new URL(auth.url).searchParams.get('state')}` });
      expect((await vault.cloudLoginEvents({ profileId: 'default', flowId })).events).toContainEqual(expect.objectContaining({ type: 'done', ok: true }));
    }
    await login();
    const id = (await vault.cloudCredentialAccounts('default'))[0]!.id;
    const state = async () => ({
      signIn: (await vault.cloudCredentialAccounts('default'))[0]?.signIn ?? null,
      row: (await vault.cloudProviders('default')).find(provider => provider.id === 'anthropic')!.accounts.find(account => account.id === id),
    });
    const refusedRefresh = () => runInDurableObject(vault, instance => expect(instance.cloudResolveCredential({ profileId: 'default', credentialId: id, forceRefresh: true })).rejects.toThrow());
    await refusedRefresh();
    expect(await state()).toMatchObject({ signIn: 'HTTP 400, invalid_grant', row: { outUntil: null, outReason: 'The provider refused its sign-in (HTTP 400, invalid_grant)' } });
    expect(await orderedAccounts({ profileId: 'default', provider: 'anthropic', providerName: 'Anthropic', workspaceId: 'workspace', vault: selection(vault) }).catch((error: Error) => error.message))
      .toBe('No Anthropic account could be used: person@example.com was refused (HTTP 400, invalid_grant). Sign it in again in Inference → Connections.');
    // Signing the account in again ends the refusal.
    await login();
    expect(await state()).toMatchObject({ signIn: null, row: { outUntil: null, outReason: null } });
    // So does a later refresh the provider accepts.
    await refusedRefresh();
    expect((await state()).signIn).toBe('HTTP 400, invalid_grant');
    refused = false;
    expect((await vault.cloudResolveCredential({ profileId: 'default', credentialId: id, forceRefresh: true })).credential).toMatchObject({ access: 'refreshed-access' });
    expect(await state()).toMatchObject({ signIn: null, row: { outReason: null } });
  });

  describe('Sign in again on an account row', () => {
    /** A vault whose Anthropic copy-code sign-in ends as whoever `signIn` names, holding Maya's account, which Anthropic
     * refuses to refresh: a row that needs Sign in again. `codex` adds a signed-in account of another provider. */
    async function refusedMaya(codex = false) {
      const vault = env.CREDENTIALS.getByName(await seedVault(codex ? [{ id: 'codex', provider: 'openai-codex', access: 'codex-access', accountId: 'codex-account' }] : []));
      const next = { who: 'maya', access: 'maya-access-1' };
      network.use(
        http.post('https://platform.claude.com/v1/oauth/token', () => HttpResponse.json({
          access_token: next.access, refresh_token: `refresh-of-${next.access}`, expires_in: 3600,
          account: { uuid: next.who, email_address: `${next.who}@crumbco.example` }, organization: { uuid: 'crumbco' },
        })),
        http.post('https://api.anthropic.com/v1/oauth/token', () => HttpResponse.json({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, { status: 400 })),
      );
      /** Signs in as `who`, naming `accountId`'s row when given: the flow and its events once the code is pasted.
       * `meanwhile` runs between the start and the code. */
      const signIn = async (who: string, access: string, accountId?: string, meanwhile?: () => Promise<void>) => {
        next.who = who;
        next.access = access;
        const { flowId } = await vault.cloudLoginStart({ profileId: 'default', providerId: 'anthropic', ...(accountId === undefined ? {} : { accountId }) });
        const pending = await vault.cloudLoginEvents({ profileId: 'default', flowId });
        const auth = pending.events.find(event => event.type === 'auth');
        const prompt = pending.events.find(event => event.type === 'prompt');
        if (!auth || !prompt) throw new Error('Login must expose consent and code entry');
        await meanwhile?.();
        await vault.cloudLoginRespond({ profileId: 'default', flowId, promptId: prompt.promptId, value: `code#${new URL(auth.url).searchParams.get('state')}` });
        const after = await vault.cloudLoginEvents({ profileId: 'default', flowId });
        const confirm = after.events.find(event => event.type === 'confirm');
        return { flowId, events: after.events, done: after.done, confirm: confirm?.type === 'confirm' ? confirm : null };
      };
      const answer = async (flowId: string, promptId: string, value: string) => {
        await vault.cloudLoginRespond({ profileId: 'default', flowId, promptId, value });
        return vault.cloudLoginEvents({ profileId: 'default', flowId });
      };
      const accounts = async () => (await vault.cloudCredentialAccounts('default', 'anthropic')).map(({ id, identity, revision, signIn: refusal }) => ({ id, identity, revision, refused: refusal !== undefined }));
      const credential = async (credentialId: string) => (await vault.cloudResolveCredential({ profileId: 'default', credentialId })).credential;
      const stored = (flowId: string) => runInDurableObject(vault, (_instance, state) => state.storage.sql.exec<{ events_json: string; sealed_state: string; status: string }>('SELECT events_json, sealed_state, status FROM cloud_provider_logins WHERE flow_id = ?', flowId).one());
      await signIn('maya', 'maya-access-1');
      const maya = (await accounts())[0]!.id;
      await runInDurableObject(vault, instance => expect(instance.cloudResolveCredential({ profileId: 'default', credentialId: maya, forceRefresh: true })).rejects.toThrow());
      return { vault, signIn, answer, accounts, credential, stored, maya };
    }

    it('replaces the named row and ends its refusal when that account signs in', async () => {
      const { signIn, accounts, maya } = await refusedMaya();
      const [before] = await accounts();
      expect(before).toEqual({ id: maya, identity: 'email:maya@crumbco.example|org:crumbco', revision: 1, refused: true });
      const again = await signIn('maya', 'maya-access-2', maya);
      expect(again.confirm).toBeNull();
      expect(again.events.at(-1)).toMatchObject({ type: 'done', ok: true });
      expect(again.events.at(-1)).not.toHaveProperty('message');
      expect(await accounts()).toEqual([{ ...before, revision: 2, refused: false }]);
    });

    it('stores nothing and asks when another account signed in, then adds that account on confirm and leaves the named row refused', async () => {
      const { signIn, answer, accounts, credential, stored, maya } = await refusedMaya();
      const before = await accounts();
      const asked = await signIn('mina', 'mina-access-1', maya);
      if (!asked.confirm) throw new Error(`The sign-in must ask, got ${JSON.stringify(asked.events)}`);
      expect(asked.confirm).toEqual({ type: 'confirm', promptId: asked.confirm.promptId, signedInAs: 'mina@crumbco.example', account: 'maya@crumbco.example', connected: false });
      expect(asked.done).toBe(false);
      expect(asked.events.some(event => event.type === 'done')).toBe(false);
      expect(await accounts()).toEqual(before);
      // The held credential is sealed with the flow's state: neither its events nor any stored column show it.
      const waiting = await stored(asked.flowId);
      expect(waiting.status).toBe('pending');
      expect(waiting.sealed_state).not.toBe('');
      expect(JSON.stringify([waiting, asked.events])).not.toContain('mina-access-1');

      const done = await answer(asked.flowId, asked.confirm.promptId, 'confirm');
      expect(done.done).toBe(true);
      expect(done.events.at(-1)).toMatchObject({ type: 'done', ok: true, message: 'Added mina@crumbco.example as a new account. maya@crumbco.example was not signed in again.' });
      const after = await accounts();
      expect(after).toEqual([...before, { id: expect.any(String), identity: 'email:mina@crumbco.example|org:crumbco', revision: 1, refused: false }]);
      expect(await credential(after[1]!.id)).toMatchObject({ access: 'mina-access-1' });
      const finished = await stored(asked.flowId);
      expect(finished).toMatchObject({ status: 'done', sealed_state: '' });
      expect(JSON.stringify([finished, done.events])).not.toContain('mina-access-1');
    });

    it('says the account that signed in is already connected, and refreshes its row on confirm', async () => {
      const { signIn, answer, accounts, credential, maya } = await refusedMaya();
      await signIn('mina', 'mina-access-1');
      const before = await accounts();
      const mina = before[1]!;
      expect(before.map(account => account.identity)).toEqual(['email:maya@crumbco.example|org:crumbco', 'email:mina@crumbco.example|org:crumbco']);
      const asked = await signIn('mina', 'mina-access-2', maya);
      if (!asked.confirm) throw new Error(`The sign-in must ask, got ${JSON.stringify(asked.events)}`);
      expect(asked.confirm).toMatchObject({ signedInAs: 'mina@crumbco.example', account: 'maya@crumbco.example', connected: true });
      expect(await accounts()).toEqual(before);
      expect(await credential(mina.id)).toMatchObject({ access: 'mina-access-1' });

      const done = await answer(asked.flowId, asked.confirm.promptId, 'confirm');
      expect(done.events.at(-1)).toMatchObject({ type: 'done', ok: true, message: 'Refreshed mina@crumbco.example. maya@crumbco.example was not signed in again.' });
      expect(await accounts()).toEqual([before[0], { ...mina, revision: mina.revision + 1 }]);
      expect(await credential(mina.id)).toMatchObject({ access: 'mina-access-2' });
    });

    it('drops the held credential when the person cancels, and when the flow expires unanswered', async () => {
      const { vault, signIn, answer, accounts, stored, maya } = await refusedMaya();
      const before = await accounts();
      const asked = await signIn('mina', 'mina-access-1', maya);
      if (!asked.confirm) throw new Error(`The sign-in must ask, got ${JSON.stringify(asked.events)}`);
      const { promptId } = asked.confirm;
      await runInDurableObject(vault, instance => expect(instance.cloudLoginRespond({ profileId: 'default', flowId: asked.flowId, promptId, value: 'yes' })).rejects.toThrow('Answer confirm or cancel'));
      const cancelled = await answer(asked.flowId, promptId, 'cancel');
      expect(cancelled.done).toBe(true);
      expect(cancelled.events.at(-1)).toEqual({ type: 'done', ok: false, error: 'Login cancelled' });
      expect(await stored(asked.flowId)).toMatchObject({ status: 'done', sealed_state: '' });
      expect(await accounts()).toEqual(before);

      const unanswered = await signIn('mina', 'mina-access-2', maya);
      expect(unanswered.confirm).not.toBeNull();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
      try {
        const expired = await vault.cloudLoginEvents({ profileId: 'default', flowId: unanswered.flowId });
        expect(expired.events.at(-1)).toEqual({ type: 'done', ok: false, error: 'Login expired; start again' });
        expect(await stored(unanswered.flowId)).toMatchObject({ status: 'done', sealed_state: '' });
      } finally { clock.mockRestore(); }
      expect(await accounts()).toEqual(before);
    });

    it('refuses a row that is not a connected sign-in of that profile and provider, and asks nothing of a sign-in that names no row', async () => {
      const { vault, signIn, accounts, maya } = await refusedMaya(true);
      const refused = (profileId: string, accountId: string) => runInDurableObject(vault, instance => expect(instance.cloudLoginStart({ profileId, providerId: 'anthropic', accountId })).rejects.toThrow('That account is no longer connected. Use Add account to sign in.'));
      const elsewhere = (await vault.cloudCredentialAccounts('default', 'openai-codex'))[0]!.id;
      for (const accountId of ['999', 'not-a-row', elsewhere]) await refused('default', accountId);
      // Maya's row is the profile's, not one of a person's own accounts.
      await refused(personalCredentialsId('p-maya'), maya);

      const before = await accounts();
      const plain = await signIn('sam', 'sam-access-1');
      expect(plain.confirm).toBeNull();
      expect(plain.events.at(-1)).toMatchObject({ type: 'done', ok: true });
      expect(await accounts()).toEqual([...before, { id: expect.any(String), identity: 'email:sam@crumbco.example|org:crumbco', revision: 1, refused: false }]);

      // The named row removed while its sign-in is open: the flow ends refused and stores nothing.
      const removed = await signIn('maya', 'maya-access-2', maya, () => vault.removeProviderAccount('default', 'anthropic', maya));
      expect(removed.events.at(-1)).toEqual({ type: 'done', ok: false, error: 'That account is no longer connected. Use Add account to sign in.' });
      expect((await accounts()).map(account => account.identity)).toEqual(['email:sam@crumbco.example|org:crumbco']);

      // An API key's row is no sign-in.
      await vault.putBrowserApiKey('default', 'anthropic', 'sk-crumbco-anthropic');
      const key = (await vault.cloudProviders('default')).find(provider => provider.id === 'anthropic')!.accounts.find(account => account.type === 'api_key')!.id;
      await refused('default', key);
    });

    it('asks the same of a ChatGPT sign-in, whose held credential stays in memory', async () => {
      const vault = env.CREDENTIALS.getByName(await seedVault([]));
      let who = 'maya';
      network.use(http.post('https://auth.openai.com/api/accounts/oauth/token', async ({ request }) => HttpResponse.json({
        access_token: `header.${btoa(JSON.stringify({ sub: 'user' }))}.signature`, refresh_token: `secret-of-${new URLSearchParams(await request.text()).get('code')}`, expires_in: 3600,
        id_token: `header.${btoa(JSON.stringify({ email: `${who}@crumbco.example` }))}.signature`, scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
      })));
      const until = async (flowId: string, type: 'prompt' | 'confirm') => {
        let page = await vault.cloudLoginEvents({ profileId: 'default', flowId });
        for (let attempt = 0; attempt < 20 && !page.done && !page.events.some(event => event.type === type); attempt += 1) page = await vault.cloudLoginEvents({ profileId: 'default', flowId });
        return page;
      };
      const signIn = async (name: string, code: string, accountId?: string) => {
        who = name;
        const { flowId } = await vault.cloudLoginStart({ profileId: 'default', providerId: 'openai', ...(accountId === undefined ? {} : { accountId }) });
        const pending = await until(flowId, 'prompt');
        const auth = pending.events.find(event => event.type === 'auth');
        const prompt = pending.events.find(event => event.type === 'prompt');
        if (!auth || !prompt) throw new Error(`ChatGPT sign-in must reach its prompt, got ${JSON.stringify(pending.events)}`);
        await vault.cloudLoginRespond({ profileId: 'default', flowId, promptId: prompt.promptId, value: `http://127.0.0.1:1455/auth/callback?code=${code}&state=${new URL(auth.url).searchParams.get('state')}&client_id=issued-${code}` });
        const after = await until(flowId, 'confirm');
        const confirm = after.events.find(event => event.type === 'confirm');
        return { flowId, events: after.events, done: after.done, confirm: confirm?.type === 'confirm' ? confirm : null };
      };
      const answer = async (flowId: string, promptId: string, value: string) => {
        await vault.cloudLoginRespond({ profileId: 'default', flowId, promptId, value });
        return vault.cloudLoginEvents({ profileId: 'default', flowId });
      };
      const accounts = async () => (await vault.cloudCredentialAccounts('default', 'openai')).map(({ id, identity, revision }) => ({ id, identity, revision }));
      await signIn('maya', 'maya-code-1');
      const before = await accounts();
      const maya = before[0]!;
      expect(before).toEqual([{ id: maya.id, identity: 'email:maya@crumbco.example', revision: 1 }]);

      const asked = await signIn('mina', 'mina-code-1', maya.id);
      if (!asked.confirm) throw new Error(`The sign-in must ask, got ${JSON.stringify(asked.events)}`);
      expect(asked.confirm).toMatchObject({ signedInAs: 'mina@crumbco.example', account: 'maya@crumbco.example', connected: false });
      expect(asked.done).toBe(false);
      expect(await accounts()).toEqual(before);
      const waiting = await runInDurableObject(vault, (_instance, state) => state.storage.sql.exec<{ events_json: string; sealed_state: string }>('SELECT events_json, sealed_state FROM cloud_provider_logins WHERE flow_id = ?', asked.flowId).one());
      expect(waiting.sealed_state).toBe('');
      expect(waiting.events_json).not.toContain('secret-of-');
      const cancelled = await answer(asked.flowId, asked.confirm.promptId, 'cancel');
      expect(cancelled.done).toBe(true);
      expect(cancelled.events.at(-1)).toEqual({ type: 'done', ok: false, error: 'Login cancelled' });
      expect(await accounts()).toEqual(before);

      const again = await signIn('mina', 'mina-code-2', maya.id);
      if (!again.confirm) throw new Error(`The sign-in must ask, got ${JSON.stringify(again.events)}`);
      const added = await answer(again.flowId, again.confirm.promptId, 'confirm');
      expect(added.done).toBe(true);
      expect(added.events.at(-1)).toMatchObject({ type: 'done', ok: true, message: 'Added mina@crumbco.example as a new account. maya@crumbco.example was not signed in again.' });
      expect(await accounts()).toEqual([maya, { id: expect.any(String), identity: 'email:mina@crumbco.example', revision: 1 }]);

      const same = await signIn('maya', 'maya-code-2', maya.id);
      expect(same.confirm).toBeNull();
      expect(same.events.at(-1)).toMatchObject({ type: 'done', ok: true });
      expect((await accounts())[0]).toEqual({ ...maya, revision: 2 });
    });
  });

  it('keeps a person\'s own subscription under their principal, out of every profile query', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([]));
    const own = personalCredentialsId('p-rina');
    network.use(http.post('https://platform.claude.com/v1/oauth/token', () => HttpResponse.json({
      access_token: 'rina-access', refresh_token: 'rina-refresh', expires_in: 3600,
      account: { uuid: 'rina', email_address: 'rina@example.com' }, organization: { uuid: 'org' },
    })));
    const { flowId } = await vault.cloudLoginStart({ profileId: own, providerId: 'anthropic' });
    const pending = await vault.cloudLoginEvents({ profileId: own, flowId });
    const auth = pending.events.find(event => event.type === 'auth');
    const prompt = pending.events.find(event => event.type === 'prompt');
    if (!auth || !prompt) throw new Error('Login must expose consent and code entry');
    // A flow is read only under the credential store that started it.
    await runInDurableObject(vault, instance => expect(instance.cloudLoginEvents({ profileId: 'default', flowId })).rejects.toThrow('Login flow is unavailable'));
    await vault.cloudLoginRespond({ profileId: own, flowId, promptId: prompt.promptId, value: `code#${new URL(auth.url).searchParams.get('state')}` });
    expect((await vault.cloudLoginEvents({ profileId: own, flowId })).events).toContainEqual(expect.objectContaining({ type: 'done', ok: true }));

    const [account] = await vault.cloudCredentialAccounts(own);
    expect(account).toMatchObject({ provider: 'anthropic', identity: 'email:rina@example.com|org:org' });
    expect(await runInDurableObject(vault, (_instance, state) => state.storage.sql.exec<{ owner_principal: string | null }>('SELECT owner_principal FROM inference_credentials WHERE rowid = ?', Number(account!.id)).one().owner_principal)).toBe('p-rina');
    expect(await vault.cloudCredentialAccounts('default')).toEqual([]);
    expect((await vault.cloudProviders('default')).find(provider => provider.id === 'anthropic')).toMatchObject({ hasAuth: false, accounts: [] });
    expect(await vault.cloudCredentialAccounts(personalCredentialsId('p-maya'))).toEqual([]);
  });

  it('lists the holders\' own accounts the profile lets pay, with what each person spent today, and resolves one only for its holders', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([]));
    await runInDurableObject(vault, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status) VALUES ('p-maya', 'person', 'Maya', 1, 'member', 'active'), ('p-rina', 'person', 'Rina', 1, 'member', 'active'), ('p-gone', 'person', 'Gone', 1, 'member', 'removed')");
    });
    await vault.cloudSetApiKey({ profileId: 'default', providerId: 'anthropic', key: 'team-key' });
    for (const owner of ['p-maya', 'p-rina', 'p-gone']) await vault.cloudSetApiKey({ profileId: personalCredentialsId(owner), providerId: 'anthropic', key: `${owner}-key` });
    const [team] = await vault.cloudCredentialAccounts('default');
    const people = ['p-maya', 'p-rina', 'p-gone'];
    const pays = (kinds: string[]) => runInDurableObject(vault, (_instance, state) => {
      const row = state.storage.sql.exec<{ profile_json: string }>("SELECT profile_json FROM inference_profiles WHERE profile_id = 'default'").one();
      const profile = z.looseObject({ settings: z.record(z.string(), z.unknown()) }).parse(JSON.parse(row.profile_json));
      state.storage.sql.exec("UPDATE inference_profiles SET profile_json = ? WHERE profile_id = 'default'", JSON.stringify({ ...profile, settings: { ...profile.settings, 'providers.personal': kinds } }));
    });
    // Everybody's own account of a provider on the profile's list pays; one of a provider off it does not.
    const listed = await vault.cloudCredentialAccounts('default', 'anthropic', people);
    expect(listed.map(account => [account.owner ?? null, account.label, account.spentToday ?? null])).toEqual([
      [null, team!.label, null], ['p-maya', 'Maya’s Anthropic API account', 0], ['p-rina', 'Rina’s Anthropic API account', 0],
    ]);
    await pays(['anthropic:subscription']);
    expect((await vault.cloudCredentialAccounts('default', 'anthropic', people)).map(account => account.owner ?? null)).toEqual([null]);
    // The UI's extractInferenceSettings stores the Providers subtree nested under `providers: { personal }`:
    // both cloudCredentialAccounts and cloudInferenceCatalog must read that shape too.
    await runInDurableObject(vault, (_instance, state) => {
      const row = state.storage.sql.exec<{ profile_json: string }>("SELECT profile_json FROM inference_profiles WHERE profile_id = 'default'").one();
      const profile = z.looseObject({ settings: z.record(z.string(), z.unknown()) }).parse(JSON.parse(row.profile_json));
      const { 'providers.personal': _flat, ...rest } = profile.settings;
      state.storage.sql.exec("UPDATE inference_profiles SET profile_json = ? WHERE profile_id = 'default'", JSON.stringify({ ...profile, settings: { ...rest, providers: { personal: ['anthropic:api_key'] } } }));
      state.storage.sql.exec("INSERT OR REPLACE INTO inference_assignments(project_id, profile_id, revision) VALUES ('bakery', 'default', 1)");
    });
    expect((await vault.cloudCredentialAccounts('default', 'anthropic', people)).map(account => account.owner ?? null)).toEqual([null, 'p-maya', 'p-rina']);
    const nestedCatalog = await runInDurableObject(vault, instance => instance.cloudInferenceCatalog('bakery', ['p-maya']));
    expect(nestedCatalog?.accounts.some(account => account.provider === 'anthropic' && account.owner === 'p-maya')).toBe(true);
    const maya = listed[1]!, rina = listed[2]!;
    const mayaTurn = { principalId: 'p-maya', projectId: 'bakery', workspaceId: 'menu' };
    await vault.recordSpend({ profileId: 'default', credentialId: maya.id, model: 'anthropic/claude-test', input: 6, output: 3, costUsd: 1.5, attribution: mayaTurn });
    await vault.recordSpend({ profileId: 'default', credentialId: maya.id, model: 'anthropic/claude-test', input: 4, output: 2, costUsd: 0.5, attribution: mayaTurn });
    await vault.recordSpend({ profileId: 'default', credentialId: team!.id, model: 'anthropic/claude-test', input: 1, output: 1, costUsd: 0.5, attribution: { principalId: 'system', projectId: 'bakery', workspaceId: 'menu' } });
    // A request outside a workspace turn (a ghost's, a digest's) has no starter.
    await vault.recordSpend({ profileId: 'default', credentialId: team!.id, model: 'anthropic/claude-test', input: 2, output: 2, costUsd: 0.25 });
    // A row the release before attribution wrote: it counts toward Maya's day and reads with no starter.
    await runInDurableObject(vault, (_instance, state) => state.storage.sql.exec("INSERT INTO credential_spend(day, credential_id, owner_principal, profile_id, model, requests, input, output, cost_usd) VALUES(?, ?, 'p-maya', 'default', 'anthropic/claude-test', 1, 1, 1, 0.75)", new Date().toISOString().slice(0, 10), maya.id));
    expect((await vault.cloudCredentialAccounts('default', 'anthropic', people)).map(account => account.spentToday ?? null)).toEqual([null, 2.75, 0]);
    const order = async (payers: { actor: string | null; people: string[]; sticky: string | null }) =>
      (await orderedAccounts({ profileId: 'default', provider: 'anthropic', workspaceId: 'workspace', vault: selection(vault), payers })).map(account => account.owner ?? 'team');
    expect(await order({ actor: null, people, sticky: null })).toEqual(['p-rina', 'p-maya', 'team']);
    expect(await order({ actor: 'p-maya', people, sticky: null })).toEqual(['p-maya', 'p-rina', 'team']);
    // Rina let go of the handle.
    expect(await order({ actor: 'p-maya', people: ['p-maya'], sticky: rina.id })).toEqual(['p-maya', 'team']);
    await runInDurableObject(vault, instance => expect(instance.cloudResolveCredential({ profileId: personalCredentialsId('p-rina'), credentialId: rina.id, people: ['p-maya'] })).rejects.toThrow('Credential is unavailable'));
    expect((await vault.cloudResolveCredential({ profileId: personalCredentialsId('p-rina'), credentialId: rina.id, people: ['p-rina'] })).credential).toEqual({ type: 'api_key', key: 'p-rina-key' });
    expect(await vault.credentialSpend('default', 1)).toEqual([
      { day: expect.any(String), principalId: 'p-maya', model: 'anthropic/claude-test', actorId: 'p-maya', projectId: 'bakery', workspaceId: 'menu', requests: 2, input: 10, output: 5, costUsd: 2 },
      { day: expect.any(String), principalId: 'p-maya', model: 'anthropic/claude-test', actorId: null, projectId: null, workspaceId: null, requests: 1, input: 1, output: 1, costUsd: 0.75 },
      { day: expect.any(String), principalId: null, model: 'anthropic/claude-test', actorId: 'system', projectId: 'bakery', workspaceId: 'menu', requests: 1, input: 1, output: 1, costUsd: 0.5 },
      { day: expect.any(String), principalId: null, model: 'anthropic/claude-test', actorId: null, projectId: null, workspaceId: null, requests: 1, input: 2, output: 2, costUsd: 0.25 },
    ]);
  });

  it('tells only its owner when a provider refuses the sign-in of a person\'s own account, once', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([]));
    await vault.cloudSetApiKey({ profileId: 'default', providerId: 'anthropic', key: 'team-key' });
    await vault.cloudSetApiKey({ profileId: personalCredentialsId('p-maya'), providerId: 'anthropic', key: 'maya-key' });
    const [own] = await vault.cloudCredentialAccounts(personalCredentialsId('p-maya'));
    const [team] = await vault.cloudCredentialAccounts('default');
    for (let refusal = 0; refusal < 2; refusal++) await vault.cloudCredentialFailure({ profileId: personalCredentialsId('p-maya'), credentialId: own!.id, kind: 'signIn', reason: 'HTTP 401, authentication_error' });
    await vault.cloudCredentialFailure({ profileId: 'default', credentialId: team!.id, kind: 'signIn', reason: 'HTTP 401, authentication_error' });
    expect((await vault.principalNotices('p-maya')).map(notice => notice.kind === 'provider.signin-refused' ? notice.account.provider : notice.kind)).toEqual(['anthropic']);
    expect(await vault.principalNotices(env.ACCOUNT_ID)).toEqual([]);
  });

  it('signs a subscription in to a team profile whoever is on the team, and to a person\'s own', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([]));
    await expect(vault.cloudLoginStart({ profileId: 'default', providerId: 'anthropic' })).resolves.toMatchObject({ flowId: expect.any(String) });
    await runInDurableObject(vault, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status) VALUES ('p-maya', 'person', 'Maya', 1, 'member', 'active')");
    });
    // A team may pool subscriptions: a second active person changes nothing.
    await expect(vault.cloudLoginStart({ profileId: 'default', providerId: 'anthropic' })).resolves.toMatchObject({ flowId: expect.any(String) });
    await expect(vault.cloudLoginStart({ profileId: personalCredentialsId('p-maya'), providerId: 'anthropic' })).resolves.toMatchObject({ flowId: expect.any(String) });
    // API keys stay the team's to add.
    await vault.cloudSetApiKey({ profileId: 'default', providerId: 'openai', key: 'team-key' });
    expect((await vault.cloudCredentialAccounts('default')).map(entry => entry.provider)).toEqual(['openai']);
  });

  it('blocks new legacy Codex sign-ins without changing stored credentials', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([{ id: 'kept', provider: 'openai-codex', access: 'kept-access', accountId: 'kept-account' }]));
    const before = await vault.cloudCredentialAccounts('default');
    const providers = await vault.cloudProviders('default');
    expect(providers.find(provider => provider.id === 'openai-codex')).toMatchObject({ available: false, supportsOAuth: false, loginable: false, hasAuth: true });
    let requests = 0;
    network.use(http.post('https://auth.openai.com/api/accounts/deviceauth/usercode', () => {
      requests += 1;
      return HttpResponse.json({ device_auth_id: 'unexpected', user_code: 'UNEXPECTED', interval: 5 });
    }));
    await runInDurableObject(vault, async instance => {
      await expect(instance.cloudLoginStart({ profileId: 'default', providerId: 'openai-codex' })).rejects.toThrow();
    });
    expect(requests).toBe(0);
    expect(await vault.cloudCredentialAccounts('default')).toEqual(before);
    expect((await vault.cloudResolveCredential({ profileId: 'default', credentialId: before[0]!.id })).credential).toMatchObject({ access: 'kept-access' });
  });

  it('finishes an existing device login from a durable alarm after the browser disconnects', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([]));
    const access = `header.${btoa(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'alarm-account' } }))}.signature`;
    let tokenPolls = 0;
    let exchanges = 0;
    network.use(
      http.post('https://auth.openai.com/api/accounts/deviceauth/token', () => {
        tokenPolls += 1;
        return HttpResponse.json({ authorization_code: 'authorized-code', code_verifier: 'provider-verifier' });
      }),
      http.post('https://auth.openai.com/oauth/token', () => {
        exchanges += 1;
        return HttpResponse.json({ access_token: access, refresh_token: 'alarm-refresh', expires_in: 3600 });
      }),
    );
    // Seed a flow persisted before the provider was disabled; new starts are blocked.
    const flowId = crypto.randomUUID();
    await runInDurableObject(vault, async (instance, state) => {
      await instance.alarm();
      const expiresAt = Date.now() + 15 * 60_000;
      const pending = { kind: 'device', provider: 'openai-codex', expiresAt: new Date(expiresAt).toISOString(),
        deviceAuthId: 'device-auth', userCode: 'USER-CODE', intervalMs: 8000,
        nextPollAt: new Date(Date.now() + 5000).toISOString(), authorizationUrl: 'https://auth.openai.com/codex/device' };
      const key = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(2), 'AES-GCM', false, ['encrypt']);
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce,
        additionalData: new TextEncoder().encode(JSON.stringify(['provider-login/v1', 'default', flowId, 0])) }, key, new TextEncoder().encode(JSON.stringify(pending)));
      const sealed = new Uint8Array(nonce.length + ciphertext.byteLength);
      sealed.set(nonce); sealed.set(new Uint8Array(ciphertext), nonce.length);
      state.storage.sql.exec("INSERT INTO cloud_provider_logins VALUES (?, 'default', 'openai-codex', 0, ?, '[]', 'pending', ?)", flowId, credentialProtocolBase64.encode(sealed), expiresAt);
      await state.storage.setAlarm(Date.now() + 5000);
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    try {
      // No loginEvents/respond/poll call drives the exchange: only the durable alarm does.
      expect(await runDurableObjectAlarm(vault)).toBe(true);
      const accounts = await vault.cloudCredentialAccounts('default');
      expect(accounts).toMatchObject([{ provider: 'openai-codex', identity: 'account:alarm-account|org:alarm-account' }]);
      expect(tokenPolls).toBe(1);
      expect(exchanges).toBe(1);
      const replay = await vault.cloudLoginEvents({ profileId: 'default', flowId });
      expect(replay.done).toBe(true);
      expect(replay.events).toContainEqual(expect.objectContaining({ type: 'done', ok: true }));
      expect(exchanges).toBe(1);
      expect(JSON.stringify(replay)).not.toContain('alarm-refresh');
    } finally { clock.mockRestore(); }
  });

  it('signs in with ChatGPT through Pi\'s OpenAI flow and keeps several accounts side by side', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([]));
    const providers = await vault.cloudProviders('default');
    expect(providers.find(provider => provider.id === 'openai')).toMatchObject({ supportsOAuth: true, supportsApiKey: true });
    let email = 'first@example.com';
    const exchanged: Array<{ clientId: string | null; code: string | null }> = [];
    network.use(http.post('https://auth.openai.com/api/accounts/oauth/token', async ({ request }) => {
      const body = new URLSearchParams(await request.text());
      exchanged.push({ clientId: body.get('client_id'), code: body.get('code') });
      // As OpenAI answers: the access token names no one; the ID token carries the email.
      const access = `header.${btoa(JSON.stringify({ sub: 'user' }))}.signature`;
      const idToken = `header.${btoa(JSON.stringify({ email }))}.signature`;
      return HttpResponse.json({ access_token: access, refresh_token: `${email}-refresh`, id_token: idToken, expires_in: 3600, scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct' });
    }));
    // Chrome's HTTPS-First mode shows the loopback callback as https://; the paste must still work.
    async function signIn(code: string, scheme: 'http' | 'https'): Promise<void> {
      const { flowId } = await vault.cloudLoginStart({ profileId: 'default', providerId: 'openai' });
      let pending = await vault.cloudLoginEvents({ profileId: 'default', flowId });
      for (let attempt = 0; attempt < 20 && !pending.events.some(event => event.type === 'prompt'); attempt += 1) {
        pending = await vault.cloudLoginEvents({ profileId: 'default', flowId });
      }
      const auth = pending.events.find(event => event.type === 'auth');
      const prompt = pending.events.find(event => event.type === 'prompt');
      if (!auth || !prompt) throw new Error('ChatGPT sign-in must expose the authorization link and the redirect-URL prompt');
      const authorization = new URL(auth.url);
      expect(authorization.origin).toBe('https://auth.openai.com');
      expect(authorization.searchParams.get('agent_name_hint')).toBe('GitSpace');
      const state = authorization.searchParams.get('state');
      await vault.cloudLoginRespond({ profileId: 'default', flowId, promptId: prompt.promptId, value: `${scheme}://127.0.0.1:1455/auth/callback?code=${code}&state=${state}&client_id=issued-${code}` });
      let done = await vault.cloudLoginEvents({ profileId: 'default', flowId });
      for (let attempt = 0; attempt < 20 && !done.done; attempt += 1) done = await vault.cloudLoginEvents({ profileId: 'default', flowId });
      expect(done.events).toContainEqual(expect.objectContaining({ type: 'done', ok: true }));
    }
    await signIn('first-code', 'https');
    email = 'second@example.com';
    await signIn('second-code', 'http');
    expect(exchanged).toEqual([{ clientId: 'issued-first-code', code: 'first-code' }, { clientId: 'issued-second-code', code: 'second-code' }]);
    const accounts = await vault.cloudCredentialAccounts('default', 'openai');
    expect(accounts.map(account => account.identity)).toEqual(['email:first@example.com', 'email:second@example.com']);
    const resolved = await vault.cloudResolveCredential({ profileId: 'default', credentialId: accounts[1]!.id });
    expect(resolved.credential).toMatchObject({ type: 'oauth', email: 'second@example.com' });
    expect(JSON.stringify(resolved)).not.toContain('refresh');
    const refreshes: Array<{ grant: string | null; clientId: string | null; refresh: string | null }> = [];
    network.use(http.post('https://auth.openai.com/api/accounts/oauth/token', async ({ request }) => {
      const body = new URLSearchParams(await request.text());
      refreshes.push({ grant: body.get('grant_type'), clientId: body.get('client_id'), refresh: body.get('refresh_token') });
      return HttpResponse.json({ access_token: 'refreshed-access', refresh_token: 'rotated', expires_in: 3600, scope: 'openid chatgpt.tokens.use.direct' });
    }));
    const refreshed = await vault.cloudResolveCredential({ profileId: 'default', credentialId: accounts[0]!.id, forceRefresh: true });
    expect(refreshes).toEqual([{ grant: 'refresh_token', clientId: 'issued-first-code', refresh: 'first@example.com-refresh' }]);
    expect(refreshed.credential).toMatchObject({ type: 'oauth', access: 'refreshed-access', email: 'first@example.com' });
  });

  it('starts a ChatGPT sign-in while an earlier one was left unfinished, which ends as replaced', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([]));
    network.use(http.post('https://auth.openai.com/api/accounts/oauth/token', () => HttpResponse.json({
      access_token: `header.${btoa(JSON.stringify({ sub: 'user' }))}.signature`, refresh_token: 'refresh', expires_in: 3600,
      id_token: `header.${btoa(JSON.stringify({ email: 'person@example.com' }))}.signature`, scope: 'openid chatgpt.tokens.use.direct',
    })));
    async function untilPrompt(flowId: string) {
      let pending = await vault.cloudLoginEvents({ profileId: 'default', flowId });
      for (let attempt = 0; attempt < 20 && !pending.done && !pending.events.some(event => event.type === 'prompt'); attempt += 1) pending = await vault.cloudLoginEvents({ profileId: 'default', flowId });
      return pending;
    }
    // The first dialog was closed without Cancel: its login still waits for the redirect.
    const abandoned = await vault.cloudLoginStart({ profileId: 'default', providerId: 'openai' });
    expect((await untilPrompt(abandoned.flowId)).events.some(event => event.type === 'prompt')).toBe(true);

    const { flowId } = await vault.cloudLoginStart({ profileId: 'default', providerId: 'openai' });
    const pending = await untilPrompt(flowId);
    const auth = pending.events.find(event => event.type === 'auth');
    const prompt = pending.events.find(event => event.type === 'prompt');
    if (!auth || !prompt) throw new Error(`The second sign-in must reach its prompt, got ${JSON.stringify(pending.events)}`);
    const state = new URL(auth.url).searchParams.get('state');
    await vault.cloudLoginRespond({ profileId: 'default', flowId, promptId: prompt.promptId, value: `http://127.0.0.1:1455/auth/callback?code=code&state=${state}&client_id=issued` });
    let done = await vault.cloudLoginEvents({ profileId: 'default', flowId });
    for (let attempt = 0; attempt < 20 && !done.done; attempt += 1) done = await vault.cloudLoginEvents({ profileId: 'default', flowId });
    expect(done.events).toContainEqual(expect.objectContaining({ type: 'done', ok: true }));
    const replaced = await vault.cloudLoginEvents({ profileId: 'default', flowId: abandoned.flowId });
    expect(replaced.done).toBe(true);
    expect(replaced.events).toContainEqual({ type: 'done', ok: false, error: 'A newer sign-in replaced this one' });
  });

  it('commits rotated grants once and retains refresh tokens only in the vault', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([{ id: 'rotating', provider: 'openai-codex', access: 'old' }]));
    const account = (await vault.cloudCredentialAccounts('default'))[0]!;
    const seen: Array<string | null> = [];
    network.use(http.post('https://auth.openai.com/oauth/token', async ({ request }) => {
      seen.push(new URLSearchParams(await request.text()).get('refresh_token'));
      return HttpResponse.json({ access_token: 'new', refresh_token: 'rotated-refresh', expires_in: 3600 });
    }));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const resolved = await vault.cloudResolveCredential({ profileId: 'default', credentialId: account.id, forceRefresh: true });
      expect(resolved.credential).toMatchObject({ access: 'new' });
      expect(JSON.stringify(resolved)).not.toContain('rotated-refresh');
    }
    expect(seen).toEqual(['rotating-refresh', 'rotated-refresh']);
  });

  it('shares one rotating exchange between concurrent refreshes of the same account', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([{ id: 'shared', provider: 'openai-codex', access: 'old' }]));
    const account = (await vault.cloudCredentialAccounts('default'))[0]!;
    const seen: Array<string | null> = [];
    network.use(http.post('https://auth.openai.com/oauth/token', async ({ request }) => {
      seen.push(new URLSearchParams(await request.text()).get('refresh_token'));
      return HttpResponse.json({ access_token: 'new', refresh_token: 'rotated-refresh', expires_in: 3600 });
    }));
    await runInDurableObject(vault, async instance => {
      const resolved = await Promise.all([0, 1].map(() => instance.cloudResolveCredential({ profileId: 'default', credentialId: account.id, forceRefresh: true })));
      for (const result of resolved) expect(result.credential).toMatchObject({ access: 'new' });
    });
    expect(seen).toHaveLength(1);
  });

  it('reports a failed refresh, keeps the account and refreshes again on the next attempt', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([{ id: 'unreachable', provider: 'openai-codex', access: 'old' }]));
    const account = (await vault.cloudCredentialAccounts('default'))[0]!;
    let requests = 0;
    network.use(http.post('https://auth.openai.com/oauth/token', () => { requests += 1; return HttpResponse.error(); }));
    await runInDurableObject(vault, async instance => {
      await expect(instance.cloudResolveCredential({ profileId: 'default', credentialId: account.id, forceRefresh: true })).rejects.toThrow();
      await expect(instance.cloudResolveCredential({ profileId: 'default', credentialId: account.id, forceRefresh: true })).rejects.toThrow();
    });
    expect(requests).toBe(2);
    expect((await vault.cloudCredentialAccounts('default')).map(entry => entry.id)).toEqual([account.id]);
  });

  it('does not disclose or resurrect a credential revoked during a rotating exchange', async () => {
    const vault = env.CREDENTIALS.getByName(await seedVault([{ id: 'revoked', provider: 'openai-codex', access: 'old' }]));
    const account = (await vault.cloudCredentialAccounts('default'))[0]!;
    let started = false;
    let released = false;
    network.use(http.post('https://auth.openai.com/oauth/token', async () => {
      started = true;
      while (!released) await scheduler.wait(5);
      return HttpResponse.json({ access_token: 'late-access', refresh_token: 'late-refresh', expires_in: 3600 });
    }));
    let settled = false;
    const refresh = runInDurableObject(vault, async instance => {
      try {
        await instance.cloudResolveCredential({ profileId: 'default', credentialId: account.id, forceRefresh: true });
        return { rejected: false };
      } catch {
        return { rejected: true };
      } finally { settled = true; }
    });
    try {
      const deadline = Date.now() + 2000;
      while (!started && !settled && Date.now() < deadline) await scheduler.wait(5);
      expect(started).toBe(true);
      await vault.disableProviderAccount('default', 'openai-codex', account.id);
    } finally {
      released = true;
      expect(await refresh).toEqual({ rejected: true });
    }
    expect(await vault.cloudCredentialAccounts('default')).toEqual([]);
  });

  it('retries Default migration without rewriting encrypted identities or leases and duplicates configuration only', async () => {
    const userId = env.ACCOUNT_ID;
    const vault = env.CREDENTIALS.getByName(userId);
    await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(2)) });
    await vault.putCredential({ id: 'preserved-oauth', credential: { provider: 'openai-codex', access: 'preserved-access', refresh: 'preserved-refresh', accountId: 'existing-account', expires: Date.now() + 3_600_000 } });
    const settings = env.USER_SETTINGS.getByName(userId);
    const content = JSON.stringify({ modelRoles: { default: 'openai/gpt-4.1', custom: 'anthropic/claude' }, terminal: { theme: 'dark' } });
    const checksum = `sha256:${[...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content)))].map(byte => byte.toString(16).padStart(2, '0')).join('')}`;
    await runInDurableObject(settings, (_instance, state) => {
      state.storage.sql.exec('INSERT INTO omp_config(id, generation, content, checksum, updated_at, updated_by) VALUES (1, 1, ?, ?, ?, ?)', content, checksum, new Date().toISOString(), 'legacy');
    });
    const before = await runInDurableObject(vault, (_instance, state) => {
      return { credentials: state.storage.sql.exec('SELECT rowid, id, sealed_json, revision FROM oauth_credentials').toArray() };
    });
    // Interrupted between authorities: settings preparation has committed, vault has not.
    await settings.prepareInferenceMigration();
    const first = await vault.ensureInference();
    const second = await vault.ensureInference();
    expect(second).toEqual(first);
    expect(first.profiles[0]!.settings).toMatchObject({ modelRoles: { default: 'openai/gpt-4.1', custom: 'anthropic/claude' } });
    const legacySettings = await runInDurableObject(settings, (_instance, state) => state.storage.sql.exec<{ content: string }>('SELECT content FROM omp_config WHERE id = 1').one().content);
    expect(parseYaml(legacySettings)).toEqual({ terminal: { theme: 'dark' } });
    const after = await runInDurableObject(vault, (_instance, state) => ({
      credentials: state.storage.sql.exec('SELECT rowid, id, sealed_json, revision FROM inference_credentials').toArray(),
    }));
    expect(after).toEqual(before);
    const preserved = (await vault.cloudCredentialAccounts('default'))[0]!;
    expect((await vault.cloudResolveCredential({ profileId: 'default', credentialId: preserved.id })).credential).toMatchObject({ access: 'preserved-access' });
    const duplicate = (await vault.createInferenceProfile({ name: 'Independent', sourceProfileId: 'default' })).profiles.find(profile => profile.id !== 'default')!;
    expect(duplicate.settings).toEqual(first.profiles[0]!.settings);
    expect(await vault.cloudCredentialAccounts(duplicate.id)).toEqual([]);
    await vault.updateInferenceProfile({ profileId: duplicate.id, expectedRevision: 0, name: duplicate.name, settings: {} });
    expect((await vault.ensureInference()).profiles.find(profile => profile.id === 'default')!.settings).toEqual(first.profiles[0]!.settings);
  });

  it('serializes profile CAS and assignment/delete races without assigning a tombstone', async () => {
    const userId = await seedVault([]);
    const vault = env.CREDENTIALS.getByName(userId);
    const profileId = (await vault.createInferenceProfile({ name: 'Race', sourceProfileId: null })).profiles.find(profile => profile.id !== 'default')!.id;
    const edits = await Promise.all([
      vault.updateInferenceProfile({ profileId, expectedRevision: 0, name: 'One', settings: {} }),
      vault.updateInferenceProfile({ profileId, expectedRevision: 0, name: 'Two', settings: {} }),
    ]);
    expect(edits.map(result => result.status).sort()).toEqual(['conflict', 'ok']);
    expect(edits.find(result => result.status === 'conflict')).toMatchObject({ expected: 0, actual: 1 });
    const projectId = 'assignment-race';
    const authority = env.PROJECT_AUTHORITY.getByName(`${userId}:${projectId}`);
    const project = await authority.bootstrap({ id: projectId, name: 'Race', repositoryReference: null, baseBranch: 'main', createdBy: 'test' });
    await env.USER_PROJECTS.getByName(userId).put(project);
    const race = await runInDurableObject(vault, instance => Promise.allSettled([
      instance.assignInferenceProfile({ projectId, profileId, expectedRevision: 0 }),
      instance.deleteInferenceProfile({ profileId, expectedRevision: 1 }),
    ]));
    expect(race.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const state = await vault.ensureInference();
    const assigned = state.assignments.find(assignment => assignment.projectId === projectId)!;
    expect(state.profiles.some(profile => profile.id === assigned.profileId)).toBe(true);
    expect(await runInDurableObject(vault, instance => instance.assignInferenceProfile({ projectId: 'foreign-project', profileId: 'default', expectedRevision: 0 }).then(() => 'allowed', () => 'denied'))).toBe('denied');
  });

  it('migrates legacy credential ciphertext once, out of reach of an older binary', async () => {
    const userId = env.ACCOUNT_ID;
    const vault = env.CREDENTIALS.getByName(userId);
    await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(2)) });
    await vault.putCredential({ id: 'legacy', credential: { provider: 'openai-codex', access: 'legacy-access', refresh: 'legacy-refresh', expires: Date.now() + 3_600_000 } });
    await vault.ensureInference();
    const oldReader = await runInDurableObject(vault, (_instance, state) => {
      // A rolled-back binary recreates its old table. Its unfiltered query is empty.
      state.storage.sql.exec('CREATE TABLE IF NOT EXISTS oauth_credentials (id TEXT PRIMARY KEY, provider TEXT, sealed_json TEXT, revision INTEGER, expires_at INTEGER, state TEXT, updated_at TEXT)');
      return state.storage.sql.exec("SELECT * FROM oauth_credentials WHERE state = 'active'").toArray();
    });
    expect(oldReader).toEqual([]);
    const legacy = (await vault.cloudCredentialAccounts('default'))[0]!;
    expect((await vault.cloudResolveCredential({ profileId: 'default', credentialId: legacy.id })).credential).toMatchObject({ access: 'legacy-access' });
    await runInDurableObject(vault, (_instance, state) => state.storage.sql.exec("INSERT INTO oauth_credentials(id, provider, sealed_json, revision, expires_at, state, updated_at) VALUES ('old-write', 'openai', 'untrusted-legacy-ciphertext', 1, 0, 'active', '')").toArray());
    await runInDurableObject(vault, async instance => {
      await expect(instance.ensureInference()).rejects.toThrow();
      await expect(instance.cloudCredentialAccounts('default')).rejects.toThrow();
    });
  });

});
