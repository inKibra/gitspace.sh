import { env, runInDurableObject } from 'cloudflare:test';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { inferenceStateSchema, personalCredentialsId } from '@gitspace/protocol/inference';
import { allowsModel } from '@gitspace/protocol/inference-profiles';
import { beforeEach, describe, expect, it } from 'vitest';
import { CredentialVaultDO } from '../src/application.js';

const stamp = '2026-11-01T08:00:00.000Z';
const vault = () => env.CREDENTIALS.getByName(env.ACCOUNT_ID);
/** The vault opened again on `state`, as a release's restart does. */
async function reopened(state: DurableObjectState): Promise<CredentialVaultDO> {
  const opened = new CredentialVaultDO(state, env);
  await state.blockConcurrencyWhile(async () => {});
  return opened;
}

async function bootstrapped(): Promise<void> {
  await vault().bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(2)) });
  await vault().ensureInference();
}
/** Takes away what this release added, leaving the tables as the release before it made them. */
function former(sql: SqlStorage): void {
  sql.exec('ALTER TABLE inference_profiles DROP COLUMN four_provider_json');
  sql.exec('ALTER TABLE inference_profiles DROP COLUMN hidden_since');
  sql.exec('ALTER TABLE inference_assignments DROP COLUMN follows_default');
  sql.exec('DROP TABLE inference_team_choices');
  sql.exec('DROP TABLE person_role_models');
}
const stored = (id: string, name: string, revision: number, settings: Record<string, unknown>) => JSON.stringify({ version: 1, id, name, revision, settings, createdAt: stamp, updatedAt: stamp });
const signIn = { type: 'oauth' as const, access: 'access', refresh: 'refresh', expires: Date.now() + 3_600_000 };

/** A team as the release before this one stored it: Default on a Claude sign-in with an API key it turned off, a profile
 * of its own for the shop on an OpenAI key, and Maya's own Anthropic key, which no profile let pay. */
async function formerTeam(): Promise<void> {
  await bootstrapped();
  await runInDurableObject(vault(), async (instance, state) => {
    const { sql } = state.storage;
    await instance.putBrowserApiKey('default', 'anthropic', 'team-anthropic-key');
    await instance['uploadCredential']('default', { provider: 'anthropic', credential: { ...signIn, accountId: 'crumb', email: 'ovens@crumbco.example' } });
    sql.exec("UPDATE inference_credentials SET state = 'disabled' WHERE expires_at = 0");
    sql.exec("INSERT INTO inference_profiles(profile_id, profile_json, credential_generation, four_provider_json) VALUES ('shop', '{}', 0, NULL)");
    former(sql);
    sql.exec('UPDATE inference_profiles SET profile_json = ? WHERE profile_id = ?', stored('default', 'Default', 7, { 'modelRoles.default': 'anthropic/claude-opus-5-5:high', modelRoles: { fast: 'anthropic/claude-haiku-4-5', writer: 'anthropic/claude-sonnet-5' }, enabledModels: [], search: 'cloudflare/exa' }), 'default');
    sql.exec('UPDATE inference_profiles SET profile_json = ? WHERE profile_id = ?', stored('shop', 'Shop', 3, { modelRoles: { default: 'openai/gpt-5' }, enabledModels: ['openai/gpt-5*'] }), 'shop');
    for (const [project, profile, revision] of [['oven-ops', 'default', 0], ['storefront', 'shop', 4], ['menu', 'default', 2]] as const) sql.exec('INSERT INTO inference_assignments(project_id, profile_id, revision) VALUES (?, ?, ?)', project, profile, revision);
  });
}

describe('a team of the release before the four providers', () => {
  beforeEach(formerTeam);

  it('keeps every profile, connection and project, each role at the provider it ran on, and the list written out', async () => {
    await runInDurableObject(vault(), async (_instance, state) => {
      const before = state.storage.sql.exec('SELECT rowid, * FROM inference_credentials ORDER BY rowid').toArray();
      const opened = await reopened(state), team = await opened.teamInference();
      expect(team).toMatchObject({ defaultProfileId: 'default', assistant: { profileId: null, model: null } });
      const [main, shop] = team.profiles;
      expect(main).toMatchObject({ id: 'default', name: 'Default', revision: 7, ownModels: true });
      // The key the sign-in turned off still counts as connected: turning it on again is one click.
      expect(main?.settings).toMatchObject({ enabledModels: ['claude-subscription/*', 'anthropic/*'], search: 'cloudflare/exa' });
      expect(main?.settings.modelRoles).toMatchObject({ default: ['claude-subscription/claude-opus-5-5:high', 'anthropic/claude-opus-5-5:high'] });
      expect(main && allowsModel(main.settings, 'openai', 'gpt-5')).toBe(false);
      // Nothing was connected in Shop, so either of the company's two will do, as before.
      expect(shop?.settings).toMatchObject({ enabledModels: ['chatgpt-subscription/gpt-5*', 'openai/gpt-5*'], modelRoles: { default: ['chatgpt-subscription/gpt-5', 'openai/gpt-5'] } });
      expect(team.assignments).toEqual([
        { projectId: 'menu', profileId: 'default', revision: 2, followsDefault: true }, { projectId: 'oven-ops', profileId: 'default', revision: 0, followsDefault: true },
        { projectId: 'storefront', profileId: 'shop', revision: 4, followsDefault: false },
      ]);
      expect(state.storage.sql.exec('SELECT rowid, * FROM inference_credentials ORDER BY rowid').toArray()).toEqual(before);
      // Opened again, nothing is rewritten.
      const once = state.storage.sql.exec('SELECT * FROM inference_profiles').toArray();
      await reopened(state);
      expect(state.storage.sql.exec('SELECT * FROM inference_profiles').toArray()).toEqual(once);
    });
  });

  it('opens although one profile cannot be read, and says so only of that one', async () => {
    await runInDurableObject(vault(), async (_instance, state) => {
      state.storage.sql.exec("UPDATE inference_profiles SET profile_json = json_set(profile_json, '$.name', '') WHERE profile_id = 'shop'");
      const team = await (await reopened(state)).teamInference();
      expect(team.profiles.map(({ id }) => id)).toEqual(['default']);
    });
  });

  it('goes back to that release as it was: the same settings, and nobody’s own accounts paying where none did', async () => {
    await runInDurableObject(vault(), async (_instance, state) => {
      const { sql } = state.storage;
      await reopened(state);
      const read = (id: string) => JSON.parse(sql.exec<{ profile_json: string }>('SELECT profile_json FROM inference_profiles WHERE profile_id = ?', id).one().profile_json);
      expect(read('shop')).toMatchObject({ revision: 3, settings: { modelRoles: { default: 'openai/gpt-5' }, enabledModels: ['openai/gpt-5*'] } });
      expect(read('shop').settings.providers).toBeUndefined();
      expect(read('default')).toMatchObject({ revision: 7, settings: { modelRoles: { default: 'anthropic/claude-opus-5-5:high', fast: 'anthropic/claude-haiku-4-5', writer: 'anthropic/claude-sonnet-5' }, enabledModels: [], search: 'cloudflare/exa' } });
    });
  });

  it('reads there what was changed here, and here again what was changed there', async () => {
    await runInDurableObject(vault(), async (_instance, state) => {
      const { sql } = state.storage;
      const opened = await reopened(state);
      const main = (await opened.teamInference()).profiles[0]!;
      const saved = await opened.saveProfile({ profileId: 'default', expectedRevision: 7, name: 'Bakery', form: {
        ownModels: false, roleNotes: { writer: 'When writing something customers read.' },
        settings: { ...main.settings, enabledModels: ['claude-subscription/*', 'anthropic/claude-haiku-4-5'], modelRoles: { default: ['claude-subscription/claude-opus-5-5', 'pi/fast'], fast: 'anthropic/claude-haiku-4-5', writer: 'claude-subscription/claude-sonnet-5' } },
      } });
      expect(saved.status).toBe('ok');
      await opened.setDefaultProfile({ profileId: 'shop' });
      // The first profile is deleted here; there it is the one every new project gets, so it must still be found.
      const deleted = await opened.deleteInferenceProfile({ profileId: 'default', expectedRevision: 8 });
      expect(deleted).toMatchObject({ status: 'ok', value: { profiles: [{ id: 'shop' }] } });

      // What that release reads: its own strict form, every project on a profile that is there.
      const profiles = sql.exec<{ profile_id: string; profile_json: string }>('SELECT profile_id, profile_json FROM inference_profiles WHERE deleted_at IS NULL ORDER BY rowid').toArray();
      const assignments = sql.exec<{ project_id: string; profile_id: string; revision: number }>('SELECT project_id, profile_id, revision FROM inference_assignments').toArray();
      const read = inferenceStateSchema.parse({ version: 1, revision: 1, profiles: profiles.map(row => JSON.parse(row.profile_json)), assignments: assignments.map(row => ({ projectId: row.project_id, profileId: row.profile_id, revision: row.revision })) });
      expect(read.assignments.every(({ profileId }) => read.profiles.some(({ id }) => id === profileId))).toBe(true);
      expect(read.assignments.map(({ projectId, profileId }) => [projectId, profileId])).toEqual(expect.arrayContaining([['oven-ops', 'shop'], ['menu', 'shop'], ['storefront', 'shop']]));
      expect(read.profiles[0]).toMatchObject({ id: 'default', name: 'Bakery', settings: { enabledModels: ['anthropic/*', 'anthropic/claude-haiku-4-5'], modelRoles: { default: 'anthropic/claude-opus-5-5', fast: 'anthropic/claude-haiku-4-5' } } });

      // It gives a new project the first profile, moves one there, and edits a role.
      sql.exec("INSERT INTO inference_assignments(project_id, profile_id, revision) VALUES ('window-display', 'default', 0)");
      sql.exec("UPDATE inference_assignments SET profile_id = 'default', revision = revision + 1 WHERE project_id = 'menu'");
      const edited = { ...read.profiles[0]!, revision: read.profiles[0]!.revision + 1, settings: { ...read.profiles[0]!.settings, modelRoles: { default: 'anthropic/claude-opus-5-5', fast: 'anthropic/claude-haiku-4-6' } } };
      sql.exec('UPDATE inference_profiles SET profile_json = ? WHERE profile_id = ?', JSON.stringify(edited), 'default');

      const again = await (await reopened(state)).teamInference();
      const back = again.profiles.find(({ id }) => id === 'default');
      expect(back).toMatchObject({ name: 'Bakery', ownModels: false, roleNotes: { writer: 'When writing something customers read.' } });
      expect(back?.settings).toMatchObject({ enabledModels: ['claude-subscription/*', 'anthropic/claude-haiku-4-5'], modelRoles: { default: ['claude-subscription/claude-opus-5-5', 'pi/fast'] } });
      expect(back?.settings.modelRoles).not.toHaveProperty('writer');
      expect(again.assignments).toEqual(expect.arrayContaining([
        expect.objectContaining({ projectId: 'window-display', profileId: 'shop', followsDefault: true }), expect.objectContaining({ projectId: 'menu', profileId: 'default', followsDefault: false }),
      ]));
    });
  });

  it('serves a workspace still running that release as before', async () => {
    await runInDurableObject(vault(), async (_instance, state) => {
      const opened = await reopened(state);
      const { profile } = await opened.resolveCloudInference('oven-ops');
      expect(profile.settings).toMatchObject({ modelRoles: { default: 'anthropic/claude-opus-5-5:high' } });
      expect((await opened.cloudCredentialAccounts('default', 'anthropic')).map(({ provider, type }) => [provider, type])).toEqual([['anthropic', 'oauth']]);
    });
  });
});

describe('what a profile allows', () => {
  beforeEach(bootstrapped);

  it('is nothing until something is ticked or connected; a sign-in leaves the API key on', async () => {
    await runInDurableObject(vault(), async (instance) => {
      const listed = async () => (await instance.teamInference()).profiles[0]?.settings.enabledModels;
      expect(await listed()).toEqual([]);
      expect((await instance.cloudModels('default')).models).toEqual([]);
      await instance.putBrowserApiKey('default', 'anthropic', 'team-anthropic-key');
      expect(await listed()).toEqual(['anthropic/*']);
      await instance['uploadCredential']('default', { provider: 'anthropic', credential: { ...signIn, accountId: 'crumb' } });
      expect(await listed()).toEqual(['anthropic/*', 'claude-subscription/*']);
      expect((await instance.cloudCredentialAccounts('default', 'anthropic')).map(({ type }) => type)).toEqual(['api_key', 'oauth']);
      const providers = new Set((await instance.cloudModels('default')).models.map(({ provider }) => provider));
      expect([...providers].sort()).toEqual(['anthropic', 'claude-subscription']);
      // An emptied list allows nothing, whatever is connected.
      const { revision, settings, roleNotes, ownModels } = (await instance.teamInference()).profiles[0]!;
      await instance.saveProfile({ profileId: 'default', expectedRevision: revision, name: 'Default', form: { settings: { ...settings, enabledModels: [] }, roleNotes, ownModels } });
      expect((await instance.cloudModels('default')).models).toEqual([]);
    });
  });

  it('lets a person pay with their own account of any provider on it, and of no other', async () => {
    await runInDurableObject(vault(), async (instance, state) => {
      state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status) VALUES ('maya', 'person', 'Maya', ?, 'member', 'active')", stamp);
      await instance.putBrowserApiKey('default', 'openrouter', 'team-openrouter-key');
      await instance.putBrowserApiKey(personalCredentialsId('maya'), 'openrouter', 'maya-openrouter-key');
      await instance.putBrowserApiKey(personalCredentialsId('maya'), 'groq', 'maya-groq-key');
      const accounts = await instance.cloudCredentialAccounts('default', undefined, ['maya']);
      expect(accounts.filter(({ owner }) => owner === 'maya').map(({ provider }) => provider)).toEqual(['openrouter']);
      // Her own list is not the team's: connecting there allows nothing here.
      expect((await instance.teamInference()).profiles[0]?.settings.enabledModels).toEqual(['openrouter/*']);
    });
  });
});

describe('roles and people’s own models', () => {
  beforeEach(bootstrapped);

  it('renames and deletes a role with everything that names it, and counts a choice only where it may', async () => {
    await runInDurableObject(vault(), async (instance, state) => {
      state.storage.sql.exec("INSERT INTO inference_assignments(project_id, profile_id, revision, follows_default) VALUES ('oven-ops', 'default', 0, 1)");
      const settings = { enabledModels: ['anthropic/*'], modelRoles: { default: ['anthropic/claude-opus-5-5', 'pi/writer:low'], writer: 'anthropic/claude-sonnet-5' }, contextLimits: { writer: 800_000 }, providers: { contextPercents: [{ role: 'writer', percent: 80, tokens: 800_000 }] } };
      const saved = await instance.saveProfile({ profileId: 'default', expectedRevision: (await instance.teamInference()).profiles[0]!.revision, name: 'Default', form: { settings, roleNotes: { writer: 'When writing.' }, ownModels: true } });
      if (saved.status !== 'ok') throw new Error('not saved');
      instance.setPersonModel('maya', { projectId: null, role: 'writer', model: 'anthropic/claude-haiku-4-5' });
      instance.setPersonModel('maya', { projectId: 'oven-ops', role: 'default', model: 'anthropic/claude-haiku-4-5' });
      const renamed = await instance.changeProfileRole({ profileId: 'default', expectedRevision: saved.value.profiles[0]!.revision, role: 'writer', to: 'menu-writer' });
      if (renamed.status !== 'ok') throw new Error('not renamed');
      expect(renamed.value.projects).toEqual(['oven-ops']);
      expect(renamed.value.team.profiles[0]).toMatchObject({ roleNotes: { 'menu-writer': 'When writing.' }, settings: { modelRoles: { default: ['anthropic/claude-opus-5-5', 'pi/menu-writer:low'], 'menu-writer': 'anthropic/claude-sonnet-5' }, contextLimits: { 'menu-writer': 800_000 }, providers: { contextPercents: [{ role: 'menu-writer', percent: 80, tokens: 800_000 }] } } });
      expect((await instance.resolveCloudInference('oven-ops', undefined, 'maya')).choices).toEqual({ 'menu-writer': 'anthropic/claude-haiku-4-5', default: 'anthropic/claude-haiku-4-5' });
      expect((await instance.resolveCloudInference('oven-ops', undefined, 'theo')).choices).toEqual({});
      instance.setPersonModel('maya', { projectId: 'oven-ops', role: 'menu-writer', model: 'project' });
      expect((await instance.resolveCloudInference('oven-ops', undefined, 'maya')).choices).toEqual({ default: 'anthropic/claude-haiku-4-5' });
      const { revision, ...rest } = renamed.value.team.profiles[0]!;
      const closed = await instance.saveProfile({ profileId: 'default', expectedRevision: revision, name: rest.name, form: { settings: rest.settings, roleNotes: rest.roleNotes, ownModels: false } });
      expect((await instance.resolveCloudInference('oven-ops', undefined, 'maya')).choices).toEqual({});
      if (closed.status !== 'ok') throw new Error('not saved');
      const dropped = await instance.changeProfileRole({ profileId: 'default', expectedRevision: closed.value.profiles[0]!.revision, role: 'menu-writer', to: null });
      expect(dropped).toMatchObject({ status: 'ok', value: { team: { profiles: [{ roleNotes: {}, settings: { modelRoles: { default: ['anthropic/claude-opus-5-5'] } } }] } } });
      await expect(instance.changeProfileRole({ profileId: 'default', expectedRevision: closed.value.profiles[0]!.revision + 1, role: 'fast', to: null })).rejects.toThrow('Every profile has this role');
    });
  });
});
