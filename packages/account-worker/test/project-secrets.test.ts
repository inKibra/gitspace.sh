import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import type { DeliveredSecret, DeliveryChannel, ProjectSecretsDO, SecretUser } from '../src/project-secrets.js';

const ROLES = ['lead', 'engineer', 'viewer'];
/** Today's behaviour for a project-a secret: every role there, whoever holds, only to scripts. */
const PROJECT_A_DEFAULT = {
  rule: { accountRoles: [], projectRoles: [{ projectId: 'project-a', roles: ROLES }], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false },
  stored: false, revision: 0,
};
/** A person as the account resolves them in project-a; by default an Owner (Lead everywhere) who holds nothing. */
function person(change: Partial<SecretUser['actor']> = {}): SecretUser {
  return {
    actor: { principalId: 'p-owner', kind: 'person', accountRole: 'owner', projectRole: 'lead', holding: false, device: 'machine', ...change },
    name: 'Rina', roleIds: ROLES, projectName: 'Crumb', roleNames: { lead: 'Lead', engineer: 'Engineer', viewer: 'Viewer' },
  };
}
/** The values `materialize` delivers, by name. */
async function delivered(
  secrets: { materialize(input: { projectId: string; names: readonly string[]; workspaceId: string | null; user: SecretUser; channel: DeliveryChannel }): Promise<DeliveredSecret[]> },
  projectId: string, names: readonly string[], workspaceId: string | null, user: SecretUser = person(), channel: DeliveryChannel = 'script',
): Promise<Record<string, string>> {
  return Object.fromEntries((await secrets.materialize({ projectId, names, workspaceId, user, channel })).map((secret) => [secret.name, secret.value]));
}

describe('ProjectSecretsDO', () => {
  it('stores encrypted write-only project secrets and materializes requested names', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(9)) });
      const first = await instance.put({ projectId: 'project-a', name: 'api_token', value: 'first-value', updatedBy: 'machine-a' });
      expect(first).toMatchObject({ projectId: 'project-a', name: 'API_TOKEN', revision: 1, updatedBy: 'machine-a' });
      expect(instance.list('project-a', ROLES)).toEqual([{ ...first, rule: PROJECT_A_DEFAULT }]);
      expect(JSON.stringify(instance.list('project-a', ROLES))).not.toContain('first-value');
      expect(await delivered(instance, 'project-a', ['API_TOKEN', 'MISSING'], null)).toEqual({ API_TOKEN: 'first-value' });

      const replaced = await instance.put({ projectId: 'project-a', name: 'API_TOKEN', value: 'second-value', updatedBy: 'machine-b' });
      expect(replaced.revision).toBe(2);
      expect(await delivered(instance, 'project-a', [], null)).toEqual({ API_TOKEN: 'second-value' });
      expect(instance.delete('project-a', 'API_TOKEN')).toBe(true);
      expect(instance.delete('project-a', 'API_TOKEN')).toBe(false);
      expect(instance.list('project-a', ROLES)).toEqual([]);
    });
  });

  it('keeps encrypted account secrets write-only and revokes access without leaving stale grants', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO, state) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(9)) });
      const first = await instance.putAccount({ name: 'api_token', value: 'account-first-value', updatedBy: 'machine-a' });
      expect(first).toMatchObject({ name: 'API_TOKEN', revision: 1, updatedBy: 'machine-a', grants: [] });
      expect(instance.listAccount(ROLES)).toEqual([{ ...first, rule: { rule: { ...PROJECT_A_DEFAULT.rule, projectRoles: [] }, stored: false, revision: 0 } }]);
      expect(JSON.stringify(instance.listAccount(ROLES))).not.toContain('account-first-value');
      const stored = state.storage.sql.exec<{ sealed_value: string }>('SELECT sealed_value FROM account_secrets WHERE name = ?', 'API_TOKEN').one();
      expect(stored.sealed_value).not.toContain('account-first-value');
      expect(new TextDecoder().decode(credentialProtocolBase64.decode(stored.sealed_value))).not.toContain('account-first-value');
      expect(await delivered(instance, 'project-a', [], null)).toEqual({});

      const granted = instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a' });
      expect(granted.grants).toEqual([{ projectId: 'project-a', projectSpaceEnabled: true, workspacesEnabled: true }]);
      expect(await delivered(instance, 'project-a', ['API_TOKEN', 'MISSING'], null)).toEqual({ API_TOKEN: 'account-first-value' });
      expect(await delivered(instance, 'project-a', [], 'workspace-a')).toEqual({ API_TOKEN: 'account-first-value' });
      expect(await delivered(instance, 'project-b', [], null)).toEqual({});
      const replaced = await instance.putAccount({ name: 'API_TOKEN', value: 'account-second-value', updatedBy: 'machine-b' });
      expect(replaced.revision).toBe(2);
      expect(replaced.grants).toEqual(granted.grants);
      expect(await delivered(instance, 'project-a', [], null)).toEqual({ API_TOKEN: 'account-second-value' });

      expect(instance.revokeAccount('API_TOKEN', 'project-a')).toEqual({ ...replaced, grants: [] });
      expect(instance.revokeAccount('API_TOKEN', 'project-a')).toEqual({ ...replaced, grants: [] });
      expect(instance.listEffective('project-a', null, null)).toEqual([]);
      expect(await delivered(instance, 'project-a', ['API_TOKEN'], null)).toEqual({});
      expect(await delivered(instance, 'project-a', [], 'workspace-a')).toEqual({});
      instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a' });
      expect(instance.deleteAccount('API_TOKEN')).toBe(true);
      expect(instance.deleteAccount('API_TOKEN')).toBe(false);
      expect(instance.listAccount(ROLES)).toEqual([]);
      expect(() => instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a' })).toThrow();
      expect(() => instance.revokeAccount('API_TOKEN', 'project-a')).toThrow();
      await instance.putAccount({ name: 'API_TOKEN', value: 'recreated-value', updatedBy: 'machine-a' });
      expect(await delivered(instance, 'project-a', [], null)).toEqual({});
    });
  });

  it('applies account grants separately to project spaces and workspaces with project precedence', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      const shared = await instance.putAccount({ name: 'API_TOKEN', value: 'shared-value', updatedBy: 'machine-a' });
      instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a', projectSpaceEnabled: false });
      expect(await delivered(instance, 'project-a', [], null)).toEqual({});
      expect(await delivered(instance, 'project-a', [], 'workspace-a')).toEqual({ API_TOKEN: 'shared-value' });
      expect(instance.listEffective('project-a', 'workspace-a', null)).toEqual([{
        name: shared.name, revision: shared.revision, updatedAt: shared.updatedAt, updatedBy: shared.updatedBy,
        source: 'account', projectId: 'project-a',
      }]);
      instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a', workspacesEnabled: false });
      expect(await delivered(instance, 'project-a', [], null)).toEqual({ API_TOKEN: 'shared-value' });
      expect(await delivered(instance, 'project-a', [], 'workspace-a')).toEqual({});
      expect(instance.listEffective('project-a', 'workspace-a', null)).toEqual([]);

      const project = await instance.put({ projectId: 'project-a', name: 'API_TOKEN', value: 'project-value', updatedBy: 'machine-b' });
      expect(await delivered(instance, 'project-a', [], null)).toEqual({ API_TOKEN: 'project-value' });
      expect(await delivered(instance, 'project-a', [], 'workspace-a')).toEqual({ API_TOKEN: 'project-value' });
      expect(instance.listEffective('project-a', null, null)).toEqual([{ ...project, source: 'project' }]);
      instance.delete('project-a', 'API_TOKEN');
      expect(await delivered(instance, 'project-a', [], null)).toEqual({ API_TOKEN: 'shared-value' });
      expect(await delivered(instance, 'project-a', [], 'workspace-a')).toEqual({});
      instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a', projectSpaceEnabled: false, workspacesEnabled: false });
      expect(await delivered(instance, 'project-a', [], null)).toEqual({});
      expect(await delivered(instance, 'project-a', [], 'workspace-a')).toEqual({});
    });
  });

  it('rejects transplanted account ciphertext in a project secret row', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO, state) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      await instance.putAccount({ name: 'API_TOKEN', value: 'shared-value', updatedBy: 'machine-a' });
      await instance.put({ projectId: 'project-a', name: 'API_TOKEN', value: 'project-value', updatedBy: 'machine-a' });
      state.storage.sql.exec('UPDATE project_secrets SET sealed_value = (SELECT sealed_value FROM account_secrets WHERE name = ?) WHERE project_id = ? AND name = ?', 'API_TOKEN', 'project-a', 'API_TOKEN');
      await expect(delivered(instance, 'project-a', [], null)).rejects.toThrow();
    });
  });

  it('serializes concurrent encrypted writes without losing revisions', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await stub.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
    const values = ['first-value', 'second-value', 'third-value'];
    const accountWrites = await Promise.all(values.map((value) => stub.putAccount({ name: 'API_TOKEN', value, updatedBy: 'machine-a' })));
    expect(accountWrites.map((row) => row.revision).sort()).toEqual([1, 2, 3]);
    await stub.grantAccount({ name: 'API_TOKEN', projectId: 'project-a' });
    expect(await delivered(stub, 'project-a', [], null)).toEqual({ API_TOKEN: values[accountWrites.findIndex((row) => row.revision === 3)] });

    const projectWrites = await Promise.all(values.map((value) => stub.put({ projectId: 'project-a', name: 'API_TOKEN', value, updatedBy: 'machine-a' })));
    expect(projectWrites.map((row) => row.revision).sort()).toEqual([1, 2, 3]);
    expect(await delivered(stub, 'project-a', [], null)).toEqual({ API_TOKEN: values[projectWrites.findIndex((row) => row.revision === 3)] });
  });

  it('rejects invalid names and oversized values', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      await expect(instance.put({ projectId: 'project-a', name: 'bad-name', value: 'x', updatedBy: 'machine-a' })).rejects.toThrow('uppercase environment variable');
      await expect(instance.put({ projectId: 'project-a', name: 'BIG', value: 'x'.repeat(70_000), updatedBy: 'machine-a' })).rejects.toThrow('64 KiB');
    });
  });

  it('reads a secret with no rule as today: every role of each project it reaches, whoever holds, only to scripts', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      await instance.putAccount({ name: 'SHARED', value: 'shared-value', updatedBy: 'owner' });
      instance.grantAccount({ name: 'SHARED', projectId: 'project-a' });
      instance.grantAccount({ name: 'SHARED', projectId: 'project-b', projectSpaceEnabled: false });
      await instance.put({ projectId: 'project-a', name: 'LOCAL', value: 'local-value', updatedBy: 'owner' });
      expect(instance.resolveRule({ scope: 'team', name: 'shared' }, ROLES)).toEqual({ stored: false, revision: 0, rule: {
        accountRoles: [], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false,
        projectRoles: [{ projectId: 'project-a', roles: ROLES }, { projectId: 'project-b', roles: ROLES, applies: { base: false, workspaces: true } }],
      } });
      expect(instance.resolveRule({ scope: 'project', projectId: 'project-a', name: 'LOCAL' }, ROLES)).toEqual(PROJECT_A_DEFAULT);
      expect(() => instance.resolveRule({ scope: 'project', projectId: 'project-b', name: 'LOCAL' }, ROLES)).toThrow('No project secret LOCAL exists in that project');
      expect(() => instance.resolveRule({ scope: 'team', name: 'MISSING' }, ROLES)).toThrow('No team secret MISSING exists');
    });
  });

  it('stores a rule that passes its checks and drops it with its secret', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      await instance.put({ projectId: 'project-a', name: 'LOCAL', value: 'local-value', updatedBy: 'owner' });
      const target = { scope: 'project', projectId: 'project-a', name: 'LOCAL' } as const;
      const leads = { accountRoles: [], projectRoles: [{ projectId: 'project-a', roles: ['lead'] }], whileHolding: true, delivery: { kind: 'shell', minutes: 15 }, shellForbidden: false };
      const set = (rule: unknown) => instance.setRule({ target, rule, roleIds: ROLES, updatedBy: 'lead-1' });
      expect(set(leads)).toEqual({ rule: leads, stored: true, revision: 1 });
      expect(set({ ...leads, whileHolding: false })).toEqual({ rule: { ...leads, whileHolding: false }, stored: true, revision: 2 });
      expect(instance.list('project-a', ROLES).map((secret) => secret.rule)).toEqual([{ rule: { ...leads, whileHolding: false }, stored: true, revision: 2 }]);
      // An Owner counts as Lead, so the narrowed rule still reaches their scripts.
      expect(await delivered(instance, 'project-a', ['LOCAL'], 'workspace-a')).toEqual({ LOCAL: 'local-value' });

      expect(() => set({ ...leads, projectRoles: [] })).toThrow('Pick at least one role');
      expect(() => set({ ...leads, shellForbidden: true })).toThrow('Shell delivery is forbidden for LOCAL');
      expect(() => set({ ...leads, delivery: { kind: 'shell', minutes: 61 } })).toThrow('The rule for LOCAL is invalid');
      expect(() => set({ ...leads, delivery: { kind: 'sponsor' } })).toThrow('Only a bot’s own secret waits');
      expect(() => set({ ...leads, projectRoles: [{ projectId: 'project-b', roles: ['lead'] }] })).toThrow('its rule names only its own project’s roles');
      expect(() => set({ ...leads, projectRoles: [{ projectId: 'project-a', roles: ['auditor'] }] })).toThrow('No project role auditor exists');
      expect(instance.resolveRule(target, ROLES).revision).toBe(2);

      expect(instance.delete('project-a', 'LOCAL')).toBe(true);
      await instance.put({ projectId: 'project-a', name: 'LOCAL', value: 'again', updatedBy: 'owner' });
      expect(instance.resolveRule(target, ROLES)).toEqual(PROJECT_A_DEFAULT);
    });
  });

  it('delivers under the legacy default exactly as before rules: every member of the project, holding or not', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      await instance.putAccount({ name: 'SHARED', value: 'shared-value', updatedBy: 'owner' });
      instance.grantAccount({ name: 'SHARED', projectId: 'project-a' });
      await instance.put({ projectId: 'project-a', name: 'LOCAL', value: 'local-value', updatedBy: 'owner' });
      for (const projectRole of ROLES) {
        const member = person({ principalId: `p-${projectRole}`, accountRole: 'member', projectRole });
        expect(await delivered(instance, 'project-a', ['LOCAL', 'SHARED'], 'workspace-a', member)).toEqual({ LOCAL: 'local-value', SHARED: 'shared-value' });
        expect(await delivered(instance, 'project-a', ['LOCAL', 'SHARED'], null, member, 'connection')).toEqual({ LOCAL: 'local-value', SHARED: 'shared-value' });
        expect(instance.listEffective('project-a', 'workspace-a', member).map((secret) => secret.name)).toEqual(['LOCAL', 'SHARED']);
      }
      expect((await instance.materialize({ projectId: 'project-a', names: ['LOCAL', 'SHARED'], workspaceId: null, user: person(), channel: 'script' })).map((secret) => secret.scope)).toEqual(['project', 'team']);
      const outsider = person({ principalId: 'p-out', accountRole: 'member', projectRole: null });
      await expect(delivered(instance, 'project-a', ['LOCAL'], 'workspace-a', outsider)).rejects.toThrow('Rina isn’t a member of Crumb, so can’t use LOCAL');
      expect(instance.listEffective('project-a', 'workspace-a', outsider)).toEqual([]);
    });
  });

  it('refuses a role a narrowed rule excludes from the next resolve, for the whole delivery, and lists it only to those it allows', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      await instance.put({ projectId: 'project-a', name: 'LOCAL', value: 'local-value', updatedBy: 'owner' });
      await instance.put({ projectId: 'project-a', name: 'OPEN', value: 'open-value', updatedBy: 'owner' });
      const engineer = person({ principalId: 'p-eng', accountRole: 'member', projectRole: 'engineer' });
      const lead = person({ principalId: 'p-lead', accountRole: 'member', projectRole: 'lead' });
      expect(await delivered(instance, 'project-a', ['LOCAL'], 'workspace-a', engineer)).toEqual({ LOCAL: 'local-value' });
      instance.setRule({ target: { scope: 'project', projectId: 'project-a', name: 'LOCAL' }, rule: { accountRoles: [], projectRoles: [{ projectId: 'project-a', roles: ['lead'] }], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false }, roleIds: ROLES, updatedBy: 'p-lead' });
      await expect(delivered(instance, 'project-a', ['LOCAL', 'OPEN'], 'workspace-a', engineer)).rejects.toThrow('Rina’s project role in Crumb (Engineer) can’t use LOCAL: its rule allows Leads in Crumb');
      await expect(delivered(instance, 'project-a', ['LOCAL'], 'workspace-a', engineer, 'connection')).rejects.toThrow('can’t use LOCAL');
      expect(await delivered(instance, 'project-a', ['OPEN'], 'workspace-a', engineer)).toEqual({ OPEN: 'open-value' });
      expect(await delivered(instance, 'project-a', ['LOCAL', 'OPEN'], 'workspace-a', lead)).toEqual({ LOCAL: 'local-value', OPEN: 'open-value' });
      expect(instance.listEffective('project-a', 'workspace-a', engineer).map((secret) => secret.name)).toEqual(['OPEN']);
      expect(instance.listEffective('project-a', 'workspace-a', lead).map((secret) => secret.name)).toEqual(['LOCAL', 'OPEN']);
      expect(instance.listEffective('project-a', 'workspace-a', null).map((secret) => secret.name)).toEqual(['LOCAL', 'OPEN']);
    });
  });

  it('gives a while-holding secret to the holder’s scripts only, and to connections whoever holds', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      await instance.put({ projectId: 'project-a', name: 'LOCAL', value: 'local-value', updatedBy: 'owner' });
      instance.setRule({ target: { scope: 'project', projectId: 'project-a', name: 'LOCAL' }, rule: { accountRoles: [], projectRoles: [{ projectId: 'project-a', roles: ['lead', 'engineer'] }], whileHolding: true, delivery: { kind: 'scripts' }, shellForbidden: false }, roleIds: ROLES, updatedBy: 'p-lead' });
      const engineer = person({ principalId: 'p-eng', accountRole: 'member', projectRole: 'engineer' });
      await expect(delivered(instance, 'project-a', ['LOCAL'], 'workspace-a', engineer)).rejects.toThrow('LOCAL’s rule allows it only while holding the workspace, and Rina doesn’t hold it');
      expect(await delivered(instance, 'project-a', ['LOCAL'], 'workspace-a', { ...engineer, actor: { ...engineer.actor, holding: true } })).toEqual({ LOCAL: 'local-value' });
      expect(await delivered(instance, 'project-a', ['LOCAL'], 'workspace-a', engineer, 'connection')).toEqual({ LOCAL: 'local-value' });
      expect(instance.listEffective('project-a', 'workspace-a', engineer).map((secret) => secret.name)).toEqual(['LOCAL']);
    });
  });

  describe('personal values for a project’s asks', () => {
    /** A store where project-a asks holders for TOKEN and the team's TOKEN is granted to it. */
    async function asked(instance: ProjectSecretsDO): Promise<void> {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(6)) });
      instance.setAsk({ projectId: 'project-a', name: 'TOKEN', description: 'Your own deploy token', updatedBy: 'p-lead' });
      await instance.putAccount({ name: 'TOKEN', value: 'team-value', updatedBy: 'owner' });
      instance.grantAccount({ name: 'TOKEN', projectId: 'project-a' });
    }
    const engineer = (holding: boolean, principalId = 'p-eng') => person({ principalId, accountRole: 'member', projectRole: 'engineer', holding });

    it('delivers the holder’s own value first, then the project’s, then the team’s', async () => {
      const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
      await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
        await asked(instance);
        expect(await delivered(instance, 'project-a', ['TOKEN'], 'workspace-a', engineer(true))).toEqual({ TOKEN: 'team-value' });
        await instance.put({ projectId: 'project-a', name: 'TOKEN', value: 'project-value', updatedBy: 'owner' });
        expect(await delivered(instance, 'project-a', ['TOKEN'], 'workspace-a', engineer(true))).toEqual({ TOKEN: 'project-value' });
        await instance.putPersonal({ owner: 'p-eng', projectId: 'project-a', name: 'TOKEN', value: 'own-value' });
        expect(await instance.materialize({ projectId: 'project-a', names: ['TOKEN'], workspaceId: 'workspace-a', user: engineer(true), channel: 'script' })).toEqual([{ name: 'TOKEN', scope: 'personal', value: 'own-value' }]);
        expect(await delivered(instance, 'project-a', [], 'workspace-a', engineer(true), 'connection')).toEqual({ TOKEN: 'own-value' });
        expect(instance.listEffective('project-a', 'workspace-a', engineer(false))).toMatchObject([{ name: 'TOKEN', source: 'personal', updatedBy: 'p-eng' }]);
        expect(instance.deletePersonal('p-eng', 'project-a', 'TOKEN')).toBe(true);
        expect(await delivered(instance, 'project-a', ['TOKEN'], 'workspace-a', engineer(true))).toEqual({ TOKEN: 'project-value' });
      });
    });

    it('uses a holder’s own value only while they hold the workspace', async () => {
      const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
      await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
        await asked(instance);
        await instance.putPersonal({ owner: 'p-eng', projectId: 'project-a', name: 'TOKEN', value: 'own-value' });
        expect(await delivered(instance, 'project-a', ['TOKEN'], 'workspace-a', engineer(false))).toEqual({ TOKEN: 'team-value' });
        expect(await delivered(instance, 'project-a', ['TOKEN'], 'workspace-a', engineer(false), 'connection')).toEqual({ TOKEN: 'team-value' });
        expect(await delivered(instance, 'project-a', ['TOKEN'], 'workspace-a', engineer(true))).toEqual({ TOKEN: 'own-value' });
      });
    });

    it('never lists or delivers one person’s value to another, a co-holder included', async () => {
      const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
      await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
        await asked(instance);
        await instance.putPersonal({ owner: 'p-eng', projectId: 'project-a', name: 'TOKEN', value: 'own-value' });
        const other = engineer(true, 'p-other');
        expect(await delivered(instance, 'project-a', ['TOKEN'], 'workspace-a', other)).toEqual({ TOKEN: 'team-value' });
        expect(instance.listEffective('project-a', 'workspace-a', other)).toMatchObject([{ name: 'TOKEN', source: 'account' }]);
        expect(instance.listPersonal('p-other', ['project-a'])).toMatchObject([{ name: 'TOKEN', value: null }]);
        expect(instance.listPersonal('p-eng', ['project-a'])).toMatchObject([{ name: 'TOKEN', description: 'Your own deploy token', value: { revision: 1 } }]);
        expect(JSON.stringify(instance.listPersonal('p-eng', ['project-a']))).not.toContain('own-value');
        expect(instance.listPersonal('p-eng', [])).toEqual([]);
        expect(instance.askedStates('project-a', 'p-other')).toEqual([{ name: 'TOKEN', description: 'Your own deploy token', filled: false }]);
        expect(instance.listAsks('project-a')).toMatchObject([{ name: 'TOKEN', filled: 1 }]);
        expect(instance.deleteAsk('project-a', 'TOKEN')).toBe(true);
        await expect(instance.putPersonal({ owner: 'p-eng', projectId: 'project-a', name: 'TOKEN', value: 'own-value' })).rejects.toThrow('The project doesn’t ask holders for TOKEN');
        expect(await delivered(instance, 'project-a', ['TOKEN'], 'workspace-a', engineer(true))).toEqual({ TOKEN: 'team-value' });
      });
    });

    it('lets the owner narrow the project’s rule for their value, never widen it, and applies the narrowing', async () => {
      const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
      await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
        await asked(instance);
        const names = { projectName: 'Crumb', roleNames: { lead: 'Lead', engineer: 'Engineer', viewer: 'Viewer' } };
        const bound = { accountRoles: [], projectRoles: [{ projectId: 'project-a', roles: ['lead', 'engineer'] }], whileHolding: true, delivery: { kind: 'shell', minutes: 15 }, shellForbidden: false };
        expect(() => instance.setPersonalRule({ owner: 'p-eng', projectId: 'project-a', name: 'TOKEN', rule: bound, ...names })).toThrow('Set your TOKEN first');
        expect(await instance.putPersonal({ owner: 'p-eng', projectId: 'project-a', name: 'TOKEN', value: 'own-value' })).toMatchObject({ bound, narrowed: null });
        const set = (rule: unknown) => instance.setPersonalRule({ owner: 'p-eng', projectId: 'project-a', name: 'TOKEN', rule, ...names });
        expect(() => set({ ...bound, projectRoles: [{ projectId: 'project-a', roles: ['lead', 'engineer', 'viewer'] }] })).toThrow('Crumb’s rule doesn’t let Viewers in Crumb use it: you can narrow it, not widen it');
        expect(() => set({ ...bound, delivery: { kind: 'shell', minutes: 30 } })).toThrow('Crumb’s rule allows 15 min at most');
        expect(() => set({ ...bound, whileHolding: false })).toThrow('Crumb’s rule already requires holding the workspace');
        const workspacesOnly = { ...bound, projectRoles: [{ projectId: 'project-a', roles: ['engineer'], applies: { base: false, workspaces: true } }], delivery: { kind: 'scripts' } };
        expect(set(workspacesOnly)).toMatchObject({ bound, narrowed: workspacesOnly });
        expect(await delivered(instance, 'project-a', ['TOKEN'], 'workspace-a', engineer(true))).toEqual({ TOKEN: 'own-value' });
        await expect(delivered(instance, 'project-a', ['TOKEN'], null, engineer(true))).rejects.toThrow('TOKEN doesn’t reach Crumb’s project space');
        expect(set(null)).toMatchObject({ narrowed: null });
        expect(await delivered(instance, 'project-a', ['TOKEN'], null, engineer(true))).toEqual({ TOKEN: 'own-value' });
      });
    });
  });
});
