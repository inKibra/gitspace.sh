import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import type { ProjectSecretsDO } from '../src/project-secrets.js';

const ROLES = ['lead', 'engineer', 'viewer'];
/** Today's behaviour for a project-a secret: every role there, whoever holds, only to scripts. */
const PROJECT_A_DEFAULT = {
  rule: { accountRoles: [], projectRoles: [{ projectId: 'project-a', roles: ROLES }], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false },
  stored: false, revision: 0,
};

describe('ProjectSecretsDO', () => {
  it('stores encrypted write-only project secrets and materializes requested names', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(9)) });
      const first = await instance.put({ projectId: 'project-a', name: 'api_token', value: 'first-value', updatedBy: 'machine-a' });
      expect(first).toMatchObject({ projectId: 'project-a', name: 'API_TOKEN', revision: 1, updatedBy: 'machine-a' });
      expect(instance.list('project-a', ROLES)).toEqual([{ ...first, rule: PROJECT_A_DEFAULT }]);
      expect(JSON.stringify(instance.list('project-a', ROLES))).not.toContain('first-value');
      expect(await instance.materialize('project-a', ['API_TOKEN', 'MISSING'], null)).toEqual({ API_TOKEN: 'first-value' });

      const replaced = await instance.put({ projectId: 'project-a', name: 'API_TOKEN', value: 'second-value', updatedBy: 'machine-b' });
      expect(replaced.revision).toBe(2);
      expect(await instance.materialize('project-a', [], null)).toEqual({ API_TOKEN: 'second-value' });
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
      expect(await instance.materialize('project-a', [], null)).toEqual({});

      const granted = instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a' });
      expect(granted.grants).toEqual([{ projectId: 'project-a', projectSpaceEnabled: true, workspacesEnabled: true }]);
      expect(await instance.materialize('project-a', ['API_TOKEN', 'MISSING'], null)).toEqual({ API_TOKEN: 'account-first-value' });
      expect(await instance.materialize('project-a', [], 'workspace-a')).toEqual({ API_TOKEN: 'account-first-value' });
      expect(await instance.materialize('project-b', [], null)).toEqual({});
      const replaced = await instance.putAccount({ name: 'API_TOKEN', value: 'account-second-value', updatedBy: 'machine-b' });
      expect(replaced.revision).toBe(2);
      expect(replaced.grants).toEqual(granted.grants);
      expect(await instance.materialize('project-a', [], null)).toEqual({ API_TOKEN: 'account-second-value' });

      expect(instance.revokeAccount('API_TOKEN', 'project-a')).toEqual({ ...replaced, grants: [] });
      expect(instance.revokeAccount('API_TOKEN', 'project-a')).toEqual({ ...replaced, grants: [] });
      expect(instance.listEffective('project-a', null)).toEqual([]);
      expect(await instance.materialize('project-a', ['API_TOKEN'], null)).toEqual({});
      expect(await instance.materialize('project-a', [], 'workspace-a')).toEqual({});
      instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a' });
      expect(instance.deleteAccount('API_TOKEN')).toBe(true);
      expect(instance.deleteAccount('API_TOKEN')).toBe(false);
      expect(instance.listAccount(ROLES)).toEqual([]);
      expect(() => instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a' })).toThrow();
      expect(() => instance.revokeAccount('API_TOKEN', 'project-a')).toThrow();
      await instance.putAccount({ name: 'API_TOKEN', value: 'recreated-value', updatedBy: 'machine-a' });
      expect(await instance.materialize('project-a', [], null)).toEqual({});
    });
  });

  it('applies account grants separately to project spaces and workspaces with project precedence', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      const shared = await instance.putAccount({ name: 'API_TOKEN', value: 'shared-value', updatedBy: 'machine-a' });
      instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a', projectSpaceEnabled: false });
      expect(await instance.materialize('project-a', [], null)).toEqual({});
      expect(await instance.materialize('project-a', [], 'workspace-a')).toEqual({ API_TOKEN: 'shared-value' });
      expect(instance.listEffective('project-a', 'workspace-a')).toEqual([{
        name: shared.name, revision: shared.revision, updatedAt: shared.updatedAt, updatedBy: shared.updatedBy,
        source: 'account', projectId: 'project-a',
      }]);
      instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a', workspacesEnabled: false });
      expect(await instance.materialize('project-a', [], null)).toEqual({ API_TOKEN: 'shared-value' });
      expect(await instance.materialize('project-a', [], 'workspace-a')).toEqual({});
      expect(instance.listEffective('project-a', 'workspace-a')).toEqual([]);

      const project = await instance.put({ projectId: 'project-a', name: 'API_TOKEN', value: 'project-value', updatedBy: 'machine-b' });
      expect(await instance.materialize('project-a', [], null)).toEqual({ API_TOKEN: 'project-value' });
      expect(await instance.materialize('project-a', [], 'workspace-a')).toEqual({ API_TOKEN: 'project-value' });
      expect(instance.listEffective('project-a', null)).toEqual([{ ...project, source: 'project' }]);
      instance.delete('project-a', 'API_TOKEN');
      expect(await instance.materialize('project-a', [], null)).toEqual({ API_TOKEN: 'shared-value' });
      expect(await instance.materialize('project-a', [], 'workspace-a')).toEqual({});
      instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a', projectSpaceEnabled: false, workspacesEnabled: false });
      expect(await instance.materialize('project-a', [], null)).toEqual({});
      expect(await instance.materialize('project-a', [], 'workspace-a')).toEqual({});
    });
  });

  it('rejects transplanted account ciphertext in a project secret row', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO, state) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      await instance.putAccount({ name: 'API_TOKEN', value: 'shared-value', updatedBy: 'machine-a' });
      await instance.put({ projectId: 'project-a', name: 'API_TOKEN', value: 'project-value', updatedBy: 'machine-a' });
      state.storage.sql.exec('UPDATE project_secrets SET sealed_value = (SELECT sealed_value FROM account_secrets WHERE name = ?) WHERE project_id = ? AND name = ?', 'API_TOKEN', 'project-a', 'API_TOKEN');
      await expect(instance.materialize('project-a', [], null)).rejects.toThrow();
    });
  });

  it('serializes concurrent encrypted writes without losing revisions', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await stub.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
    const values = ['first-value', 'second-value', 'third-value'];
    const accountWrites = await Promise.all(values.map((value) => stub.putAccount({ name: 'API_TOKEN', value, updatedBy: 'machine-a' })));
    expect(accountWrites.map((row) => row.revision).sort()).toEqual([1, 2, 3]);
    await stub.grantAccount({ name: 'API_TOKEN', projectId: 'project-a' });
    expect(await stub.materialize('project-a', [], null)).toEqual({ API_TOKEN: values[accountWrites.findIndex((row) => row.revision === 3)] });

    const projectWrites = await Promise.all(values.map((value) => stub.put({ projectId: 'project-a', name: 'API_TOKEN', value, updatedBy: 'machine-a' })));
    expect(projectWrites.map((row) => row.revision).sort()).toEqual([1, 2, 3]);
    expect(await stub.materialize('project-a', [], null)).toEqual({ API_TOKEN: values[projectWrites.findIndex((row) => row.revision === 3)] });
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

  it('stores a rule that passes its checks, drops it with its secret, and changes no delivery yet', async () => {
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
      // Nothing applies rules yet: the secret reaches its scripts as before.
      expect(await instance.materialize('project-a', ['LOCAL'], 'workspace-a')).toEqual({ LOCAL: 'local-value' });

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
});
