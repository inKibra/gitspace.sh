import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import type { DeliveredSecret, DeliveryUse, ProjectSecretsDO, SecretUser } from '../src/project-secrets.js';

const ROLES = ['lead', 'engineer', 'viewer'];
/** Who turns a team secret on in a project, and the roles there are. */
const GRANTED_BY = { roleIds: ROLES, updatedBy: 'p-owner' };
/** What a project-a secret nobody has limited reads as: every role there, whoever holds, only to scripts. */
const PROJECT_A_DEFAULT = {
  rule: { accountRoles: [], projectRoles: [{ projectId: 'project-a', roles: ROLES }], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false },
  stored: false, revision: 0,
};
/** What a new team secret reads as, on in no project yet; and a rule somebody limited to Owners and Admins. */
const TEAM_DEFAULT = { rule: { ...PROJECT_A_DEFAULT.rule, projectRoles: [] }, stored: false, revision: 0 };
const STAFF_ONLY = { ...TEAM_DEFAULT.rule, accountRoles: ['owner', 'admin'] };
type Reach = { projectId: string; applies?: { base: boolean; workspaces: boolean } };
/** Leaves the secrets as rc.132 kept them: a project's had no rule, and a team's named every role in each project it was
 * on in (`teams`, by name). */
function asBefore(state: DurableObjectState, teams: Record<string, readonly Reach[]> = {}): void {
  state.storage.sql.exec("DELETE FROM secret_rules WHERE scope IN ('team', 'project')");
  for (const [name, reach] of Object.entries(teams)) {
    state.storage.sql.exec("INSERT INTO secret_rules(scope, scope_id, name, rule_json, revision, updated_at, updated_by) VALUES ('team', '', ?, ?, 1, '2026-12-01T00:00:00.000Z', 'p-owner')",
      name, JSON.stringify({ ...PROJECT_A_DEFAULT.rule, projectRoles: reach.map((entry) => ({ ...entry, roles: ROLES })) }));
  }
}
/** A person as the account resolves them in project-a; by default an Owner (Lead everywhere) who holds nothing. */
function person(change: Partial<SecretUser['actor']> = {}): SecretUser {
  return {
    actor: { principalId: 'p-owner', kind: 'person', accountRole: 'owner', projectRole: 'lead', holding: false, device: 'machine', ...change },
    name: 'Rina', roleIds: ROLES, projectName: 'Crumb', roleNames: { lead: 'Lead', engineer: 'Engineer', viewer: 'Viewer' },
  };
}
/** A binding of a personal server, whose maker is the user, and of a team server. */
const PERSONAL_SERVER: DeliveryUse = { channel: 'connection', team: false };
const TEAM_SERVER: DeliveryUse = { channel: 'connection', team: true };
/** The values `materialize` delivers, by name. */
async function delivered(
  secrets: { materialize(input: { projectId: string; names: readonly string[]; workspaceId: string | null; user: SecretUser } & DeliveryUse): Promise<DeliveredSecret[]> },
  projectId: string, names: readonly string[], workspaceId: string | null, user: SecretUser = person(), use: DeliveryUse = { channel: 'script' },
): Promise<Record<string, string>> {
  return Object.fromEntries((await secrets.materialize({ projectId, names, workspaceId, user, ...use })).map((secret) => [secret.name, secret.value]));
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
      expect(instance.listAccount(ROLES)).toEqual([{ ...first, rule: TEAM_DEFAULT }]);
      expect(JSON.stringify(instance.listAccount(ROLES))).not.toContain('account-first-value');
      const stored = state.storage.sql.exec<{ sealed_value: string }>("SELECT sealed_value FROM secrets WHERE scope = 'team' AND name = ?", 'API_TOKEN').one();
      expect(stored.sealed_value).not.toContain('account-first-value');
      expect(new TextDecoder().decode(credentialProtocolBase64.decode(stored.sealed_value))).not.toContain('account-first-value');
      expect(await delivered(instance, 'project-a', [], null)).toEqual({});

      const granted = instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a', ...GRANTED_BY });
      expect(granted.grants).toEqual([{ projectId: 'project-a', projectSpaceEnabled: true, workspacesEnabled: true }]);
      expect(await delivered(instance, 'project-a', ['API_TOKEN', 'MISSING'], null)).toEqual({ API_TOKEN: 'account-first-value' });
      expect(await delivered(instance, 'project-a', [], 'workspace-a')).toEqual({ API_TOKEN: 'account-first-value' });
      expect(await delivered(instance, 'project-b', [], null)).toEqual({});
      const replaced = await instance.putAccount({ name: 'API_TOKEN', value: 'account-second-value', updatedBy: 'machine-b' });
      expect(replaced.revision).toBe(2);
      expect(replaced.grants).toEqual(granted.grants);
      expect(await delivered(instance, 'project-a', [], null)).toEqual({ API_TOKEN: 'account-second-value' });

      expect(instance.revokeAccount({ name: 'API_TOKEN', projectId: 'project-a', updatedBy: 'p-owner' })).toEqual({ ...replaced, grants: [] });
      expect(instance.revokeAccount({ name: 'API_TOKEN', projectId: 'project-a', updatedBy: 'p-owner' })).toEqual({ ...replaced, grants: [] });
      expect(instance.listEffective('project-a', null, null)).toEqual([]);
      expect(await delivered(instance, 'project-a', ['API_TOKEN'], null)).toEqual({});
      expect(await delivered(instance, 'project-a', [], 'workspace-a')).toEqual({});
      instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a', ...GRANTED_BY });
      expect(instance.deleteAccount('API_TOKEN')).toBe(true);
      expect(instance.deleteAccount('API_TOKEN')).toBe(false);
      expect(instance.listAccount(ROLES)).toEqual([]);
      expect(() => instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a', ...GRANTED_BY })).toThrow();
      expect(() => instance.revokeAccount({ name: 'API_TOKEN', projectId: 'project-a', updatedBy: 'p-owner' })).toThrow();
      await instance.putAccount({ name: 'API_TOKEN', value: 'recreated-value', updatedBy: 'machine-a' });
      expect(await delivered(instance, 'project-a', [], null)).toEqual({});
    });
  });

  it('applies account grants separately to project spaces and workspaces with project precedence', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      const shared = await instance.putAccount({ name: 'API_TOKEN', value: 'shared-value', updatedBy: 'machine-a' });
      instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a', projectSpaceEnabled: false, ...GRANTED_BY });
      expect(await delivered(instance, 'project-a', [], null)).toEqual({});
      expect(await delivered(instance, 'project-a', [], 'workspace-a')).toEqual({ API_TOKEN: 'shared-value' });
      expect(instance.listEffective('project-a', 'workspace-a', null)).toEqual([{
        name: shared.name, revision: shared.revision, updatedAt: shared.updatedAt, updatedBy: shared.updatedBy,
        source: 'account', projectId: 'project-a',
      }]);
      instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a', workspacesEnabled: false, ...GRANTED_BY });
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
      instance.grantAccount({ name: 'API_TOKEN', projectId: 'project-a', projectSpaceEnabled: false, workspacesEnabled: false, ...GRANTED_BY });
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
      state.storage.sql.exec("UPDATE secrets SET sealed_value = (SELECT sealed_value FROM secrets WHERE scope = 'team' AND name = ?) WHERE scope = 'project' AND scope_id = ? AND name = ?", 'API_TOKEN', 'project-a', 'API_TOKEN');
      await expect(delivered(instance, 'project-a', [], null)).rejects.toThrow();
    });
  });

  it('serializes concurrent encrypted writes without losing revisions', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await stub.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
    const values = ['first-value', 'second-value', 'third-value'];
    const accountWrites = await Promise.all(values.map((value) => stub.putAccount({ name: 'API_TOKEN', value, updatedBy: 'machine-a' })));
    expect(accountWrites.map((row) => row.revision).sort()).toEqual([1, 2, 3]);
    await stub.grantAccount({ name: 'API_TOKEN', projectId: 'project-a', ...GRANTED_BY });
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

  it('keeps a secret rc.132 saved exactly as it was, through a new value and another project', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO, state) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      await instance.putAccount({ name: 'SHARED', value: 'shared-value', updatedBy: 'owner' });
      await instance.put({ projectId: 'project-a', name: 'LOCAL', value: 'local-value', updatedBy: 'owner' });
      const workspacesOnly = { base: false, workspaces: true };
      asBefore(state, { SHARED: [{ projectId: 'project-a' }, { projectId: 'project-b', applies: workspacesOnly }] });
      const before = instance.resolveRule({ scope: 'team', name: 'shared' }, ROLES);
      expect(before.rule).toEqual({ ...PROJECT_A_DEFAULT.rule, projectRoles: [{ projectId: 'project-a', roles: ROLES }, { projectId: 'project-b', roles: ROLES, applies: workspacesOnly }] });
      await instance.putAccount({ name: 'SHARED', value: 'next', updatedBy: 'owner' });
      await instance.put({ projectId: 'project-a', name: 'LOCAL', value: 'next', updatedBy: 'owner' });
      expect(instance.resolveRule({ scope: 'team', name: 'SHARED' }, ROLES)).toEqual(before);
      expect(instance.resolveRule({ scope: 'project', projectId: 'project-a', name: 'LOCAL' }, ROLES)).toEqual(PROJECT_A_DEFAULT);
      const viewer = person({ principalId: 'p-viewer', accountRole: 'member', projectRole: 'viewer' });
      expect(await delivered(instance, 'project-a', ['LOCAL', 'SHARED'], 'workspace-a', viewer)).toEqual({ LOCAL: 'next', SHARED: 'next' });
      // Whoever could use it everywhere it was on can use it in the next project too.
      instance.grantAccount({ name: 'SHARED', projectId: 'project-c', ...GRANTED_BY });
      expect(instance.resolveRule({ scope: 'team', name: 'SHARED' }, ROLES).rule.projectRoles.at(-1)).toEqual({ projectId: 'project-c', roles: ROLES });
      expect(() => instance.resolveRule({ scope: 'project', projectId: 'project-b', name: 'LOCAL' }, ROLES)).toThrow('No project secret LOCAL exists in that project');
      expect(() => instance.resolveRule({ scope: 'team', name: 'MISSING' }, ROLES)).toThrow('No team secret MISSING exists');
    });
  });

  it('gives a new secret to everyone in its project, and a team one to everyone in each project it is turned on in', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      await instance.putAccount({ name: 'SHARED', value: 'shared-value', updatedBy: 'owner' });
      await instance.put({ projectId: 'project-a', name: 'LOCAL', value: 'local-value', updatedBy: 'owner' });
      const viewer = person({ principalId: 'p-viewer', accountRole: 'member', projectRole: 'viewer' });
      const team = { scope: 'team', name: 'SHARED' } as const;
      expect(await delivered(instance, 'project-a', ['LOCAL', 'SHARED'], 'workspace-a', viewer)).toEqual({ LOCAL: 'local-value' });
      expect(instance.grantAccount({ name: 'SHARED', projectId: 'project-a', ...GRANTED_BY }).grants).toHaveLength(1);
      expect(await delivered(instance, 'project-a', ['LOCAL', 'SHARED'], 'workspace-a', viewer)).toEqual({ LOCAL: 'local-value', SHARED: 'shared-value' });
      expect(await delivered(instance, 'project-b', ['SHARED'], 'workspace-b', viewer)).toEqual({});
      instance.revokeAccount({ name: 'SHARED', projectId: 'project-a', updatedBy: 'p-owner' });
      instance.grantAccount({ name: 'SHARED', projectId: 'project-b', ...GRANTED_BY });
      expect(await delivered(instance, 'project-b', ['SHARED'], 'workspace-b', viewer)).toEqual({ SHARED: 'shared-value' });
      expect(instance.resolveRule(team, ROLES).rule.projectRoles.map(({ projectId, roles }) => [projectId, roles])).toEqual([['project-a', ROLES], ['project-b', ROLES]]);
    });
  });

  it('never widens a team secret somebody has limited: turned on elsewhere, or off and on again, it stays limited', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      const member = (projectRole: string) => person({ principalId: `p-${projectRole}`, accountRole: 'member', projectRole });
      const admin = person({ principalId: 'p-admin', accountRole: 'admin', projectRole: 'viewer' });
      const limited = async (name: string, rule: unknown) => {
        await instance.putAccount({ name, value: `${name}-value`, updatedBy: 'owner' });
        instance.grantAccount({ name, projectId: 'project-a', ...GRANTED_BY });
        instance.setRule({ target: { scope: 'team', name }, rule, roleIds: ROLES, updatedBy: 'p-owner' });
        instance.grantAccount({ name, projectId: 'project-b', ...GRANTED_BY });
      };
      await limited('LEADS', { ...STAFF_ONLY, accountRoles: [], projectRoles: [{ projectId: 'project-a', roles: ['lead'] }] });
      await limited('STAFF', { ...STAFF_ONLY, projectRoles: [{ projectId: 'project-a', roles: [] }] });
      for (const project of ['project-a', 'project-b']) {
        expect(await delivered(instance, project, ['LEADS'], 'workspace', member('lead'))).toEqual({ LEADS: 'LEADS-value' });
        await expect(delivered(instance, project, ['LEADS'], 'workspace', member('engineer'))).rejects.toThrow('can’t use LEADS: its rule allows Leads in');
        await expect(delivered(instance, project, ['STAFF'], 'workspace', member('lead'))).rejects.toThrow('can’t use STAFF: its rule allows Owners and Admins');
      }
      for (const project of ['project-a', 'project-b']) for (const name of ['LEADS', 'STAFF']) instance.revokeAccount({ name, projectId: project, updatedBy: 'p-owner' });
      expect(await delivered(instance, 'project-a', ['LEADS', 'STAFF'], 'workspace', admin)).toEqual({});
      expect(instance.listAccount(ROLES).map(({ grants }) => grants)).toEqual([[], []]);
      for (const name of ['LEADS', 'STAFF']) instance.grantAccount({ name, projectId: 'project-c', projectSpaceEnabled: false, ...GRANTED_BY });
      expect(await delivered(instance, 'project-c', ['LEADS'], 'workspace', member('lead'))).toEqual({ LEADS: 'LEADS-value' });
      await expect(delivered(instance, 'project-c', ['LEADS'], 'workspace', member('engineer'))).rejects.toThrow('can’t use LEADS');
      expect(await delivered(instance, 'project-c', ['STAFF'], 'workspace', admin)).toEqual({ STAFF: 'STAFF-value' });
      expect(await delivered(instance, 'project-c', ['STAFF'], null, admin)).toEqual({});
    });
  });

  it('keeps the few roles rc.133 saved a new secret with, and turns one rc.132 had off everywhere on for everyone', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO, state) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      for (const name of ['FROM_133', 'TURNED_OFF', 'NEVER_ON']) await instance.putAccount({ name, value: 'shared-value', updatedBy: 'owner' });
      await instance.put({ projectId: 'project-a', name: 'LOCAL', value: 'local-value', updatedBy: 'owner' });
      asBefore(state, { TURNED_OFF: [] });
      const few = { ...PROJECT_A_DEFAULT.rule, projectRoles: [{ projectId: 'project-a', roles: ['lead', 'engineer'] }] };
      const save = (scope: string, scopeId: string, name: string, rule: unknown) => state.storage.sql.exec("INSERT INTO secret_rules(scope, scope_id, name, rule_json, revision, updated_at, updated_by) VALUES (?, ?, ?, ?, 1, '2026-12-27T00:00:00.000Z', 'p-owner')", scope, scopeId, name, JSON.stringify(rule));
      save('team', '', 'FROM_133', STAFF_ONLY);
      save('project', 'project-a', 'LOCAL', few);
      for (const name of ['FROM_133', 'TURNED_OFF', 'NEVER_ON']) {
        instance.grantAccount({ name, projectId: 'project-a', ...GRANTED_BY });
        expect([name, instance.resolveRule({ scope: 'team', name }, ROLES).rule]).toEqual([name, name === 'FROM_133' ? { ...STAFF_ONLY, projectRoles: [{ projectId: 'project-a', roles: [] }] } : PROJECT_A_DEFAULT.rule]);
      }
      await instance.put({ projectId: 'project-a', name: 'LOCAL', value: 'next', updatedBy: 'owner' });
      expect(instance.resolveRule({ scope: 'project', projectId: 'project-a', name: 'LOCAL' }, ROLES)).toEqual({ rule: few, stored: true, revision: 1 });
      // A rule from an older page leaves out a project with no role of its own: it stays on there.
      instance.setRule({ target: { scope: 'team', name: 'FROM_133' }, rule: { ...STAFF_ONLY, accountRoles: ['admin'] }, roleIds: ROLES, updatedBy: 'p-owner' });
      expect(instance.listAccount(ROLES).find((secret) => secret.name === 'FROM_133')?.grants).toHaveLength(1);
    });
  });

  it('forbids the shell of a team secret that is on nowhere yet, which then turns on for everyone', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      await instance.putAccount({ name: 'SHARED', value: 'shared-value', updatedBy: 'owner' });
      const target = { scope: 'team', name: 'SHARED' } as const;
      const set = (rule: unknown) => instance.setRule({ target, rule, roleIds: ROLES, updatedBy: 'p-owner' });
      expect(set({ ...TEAM_DEFAULT.rule, shellForbidden: true })).toMatchObject({ stored: true, rule: { shellForbidden: true } });
      expect(() => set({ ...TEAM_DEFAULT.rule, shellForbidden: true, delivery: { kind: 'shell', minutes: 5 } })).toThrow('Shell delivery is forbidden');
      instance.grantAccount({ name: 'SHARED', projectId: 'project-a', ...GRANTED_BY });
      expect(instance.resolveRule(target, ROLES).rule).toEqual({ ...PROJECT_A_DEFAULT.rule, shellForbidden: true });
      expect(() => set({ ...TEAM_DEFAULT.rule, shellForbidden: true })).toThrow('Pick at least one role');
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
      expect(() => set({ ...leads, delivery: { kind: 'shell', minutes: 721 } })).toThrow('The rule for LOCAL is invalid');
      expect(() => set({ ...leads, delivery: { kind: 'sponsor' } })).toThrow('Only a bot’s own secret waits');
      expect(() => set({ ...leads, projectRoles: [{ projectId: 'project-b', roles: ['lead'] }] })).toThrow('its rule names only its own project’s roles');
      expect(() => set({ ...leads, projectRoles: [{ projectId: 'project-a', roles: ['auditor'] }] })).toThrow('No project role auditor exists');
      expect(instance.resolveRule(target, ROLES).revision).toBe(2);

      expect(instance.delete('project-a', 'LOCAL')).toBe(true);
      await instance.put({ projectId: 'project-a', name: 'LOCAL', value: 'again', updatedBy: 'owner' });
      expect(instance.resolveRule(target, ROLES)).toEqual(PROJECT_A_DEFAULT);
    });
  });

  it('delivers a secret from before rules exactly as then: to every member of the project, holding or not', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO, state) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      await instance.putAccount({ name: 'SHARED', value: 'shared-value', updatedBy: 'owner' });
      await instance.put({ projectId: 'project-a', name: 'LOCAL', value: 'local-value', updatedBy: 'owner' });
      asBefore(state, { SHARED: [{ projectId: 'project-a' }] });
      for (const projectRole of ROLES) {
        const member = person({ principalId: `p-${projectRole}`, accountRole: 'member', projectRole });
        expect(await delivered(instance, 'project-a', ['LOCAL', 'SHARED'], 'workspace-a', member)).toEqual({ LOCAL: 'local-value', SHARED: 'shared-value' });
        expect(await delivered(instance, 'project-a', ['LOCAL', 'SHARED'], null, member, PERSONAL_SERVER)).toEqual({ LOCAL: 'local-value', SHARED: 'shared-value' });
        expect(await delivered(instance, 'project-a', ['LOCAL', 'SHARED'], null, member, TEAM_SERVER)).toEqual({ LOCAL: 'local-value', SHARED: 'shared-value' });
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
      await expect(delivered(instance, 'project-a', ['LOCAL'], 'workspace-a', engineer, PERSONAL_SERVER)).rejects.toThrow('can’t use LOCAL');
      expect(await delivered(instance, 'project-a', ['OPEN'], 'workspace-a', engineer)).toEqual({ OPEN: 'open-value' });
      expect(await delivered(instance, 'project-a', ['LOCAL', 'OPEN'], 'workspace-a', lead)).toEqual({ LOCAL: 'local-value', OPEN: 'open-value' });
      expect(instance.listEffective('project-a', 'workspace-a', engineer).map((secret) => secret.name)).toEqual(['OPEN']);
      expect(instance.listEffective('project-a', 'workspace-a', lead).map((secret) => secret.name)).toEqual(['LOCAL', 'OPEN']);
      expect(instance.listEffective('project-a', 'workspace-a', null).map((secret) => secret.name)).toEqual(['LOCAL', 'OPEN']);
    });
  });

  it('gives a while-holding secret to the holder’s scripts and personal servers only, and never to a team server', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      await instance.put({ projectId: 'project-a', name: 'LOCAL', value: 'local-value', updatedBy: 'owner' });
      await instance.put({ projectId: 'project-a', name: 'OPEN', value: 'open-value', updatedBy: 'owner' });
      instance.setRule({ target: { scope: 'project', projectId: 'project-a', name: 'LOCAL' }, rule: { accountRoles: [], projectRoles: [{ projectId: 'project-a', roles: ['lead', 'engineer'] }], whileHolding: true, delivery: { kind: 'scripts' }, shellForbidden: false }, roleIds: ROLES, updatedBy: 'p-lead' });
      const engineer = person({ principalId: 'p-eng', accountRole: 'member', projectRole: 'engineer' });
      const holder = { ...engineer, actor: { ...engineer.actor, holding: true } };
      await expect(delivered(instance, 'project-a', ['LOCAL'], 'workspace-a', engineer)).rejects.toThrow('LOCAL’s rule allows it only while holding the workspace, and Rina doesn’t hold it');
      expect(await delivered(instance, 'project-a', ['LOCAL'], 'workspace-a', holder)).toEqual({ LOCAL: 'local-value' });
      await expect(delivered(instance, 'project-a', ['LOCAL'], 'workspace-a', engineer, PERSONAL_SERVER)).rejects.toThrow('LOCAL’s rule allows it only while holding the workspace, and Rina doesn’t hold it');
      expect(await delivered(instance, 'project-a', ['LOCAL'], 'workspace-a', holder, PERSONAL_SERVER)).toEqual({ LOCAL: 'local-value' });
      await expect(delivered(instance, 'project-a', ['LOCAL', 'OPEN'], 'workspace-a', holder, TEAM_SERVER)).rejects.toThrow('LOCAL’s rule allows it only while holding the workspace, and a team server has no holder: it runs for every project that turns it on');
      expect(await delivered(instance, 'project-a', ['OPEN'], 'workspace-a', engineer, TEAM_SERVER)).toEqual({ OPEN: 'open-value' });
      expect(instance.listEffective('project-a', 'workspace-a', engineer).map((secret) => secret.name)).toEqual(['LOCAL', 'OPEN']);
    });
  });

  it('names the secrets a team or project rule gives only while holding', async () => {
    const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(4)) });
      const holding = { accountRoles: ['owner', 'admin'], projectRoles: [], whileHolding: true, delivery: { kind: 'scripts' }, shellForbidden: false };
      await instance.putAccount({ name: 'TEAM_HELD', value: 'a', updatedBy: 'owner' });
      await instance.putAccount({ name: 'TEAM_FREE', value: 'b', updatedBy: 'owner' });
      await instance.put({ projectId: 'project-a', name: 'PROJECT_HELD', value: 'c', updatedBy: 'owner' });
      await instance.put({ projectId: 'project-a', name: 'LEGACY', value: 'd', updatedBy: 'owner' });
      instance.setRule({ target: { scope: 'team', name: 'TEAM_HELD' }, rule: holding, roleIds: ROLES, updatedBy: 'p-owner' });
      instance.setRule({ target: { scope: 'team', name: 'TEAM_FREE' }, rule: { ...holding, whileHolding: false }, roleIds: ROLES, updatedBy: 'p-owner' });
      instance.setRule({ target: { scope: 'project', projectId: 'project-a', name: 'PROJECT_HELD' }, rule: holding, roleIds: ROLES, updatedBy: 'p-owner' });
      expect(instance.holdingOnly(['TEAM_FREE', 'PROJECT_HELD', 'LEGACY', 'TEAM_HELD', 'MISSING'])).toEqual(['PROJECT_HELD', 'TEAM_HELD']);
      expect(instance.delete('project-a', 'PROJECT_HELD')).toBe(true);
      expect(instance.holdingOnly(['PROJECT_HELD', 'TEAM_FREE'])).toEqual([]);
    });
  });

  describe('personal values for a project’s asks', () => {
    /** A store where project-a asks holders for TOKEN and the team's TOKEN is granted to it. */
    async function asked(instance: ProjectSecretsDO): Promise<void> {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(6)) });
      instance.setAsk({ projectId: 'project-a', name: 'TOKEN', description: 'Your own deploy token', holderRoles: ['lead', 'engineer'], updatedBy: 'p-lead' });
      await instance.putAccount({ name: 'TOKEN', value: 'team-value', updatedBy: 'owner' });
      instance.grantAccount({ name: 'TOKEN', projectId: 'project-a', ...GRANTED_BY });
      instance.setRule({ target: { scope: 'team', name: 'TOKEN' }, rule: { ...STAFF_ONLY, projectRoles: [{ projectId: 'project-a', roles: ROLES }] }, roleIds: ROLES, updatedBy: 'p-owner' });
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
        expect(await delivered(instance, 'project-a', [], 'workspace-a', engineer(true), PERSONAL_SERVER)).toEqual({ TOKEN: 'own-value' });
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
        expect(await delivered(instance, 'project-a', ['TOKEN'], 'workspace-a', engineer(false), PERSONAL_SERVER)).toEqual({ TOKEN: 'team-value' });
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

    it('asks the roles that may hold a workspace, keeps the rule of an ask that is there, and lists it to nobody else', async () => {
      const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
      await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
        const holderRoles = ['lead', 'engineer', 'designer', 'contributor'];
        const ask = { projectId: 'project-a', name: 'TOKEN', updatedBy: 'p-lead' };
        const starts = (roles: string[]) => ({ accountRoles: [], projectRoles: [{ projectId: 'project-a', roles }], whileHolding: true, delivery: { kind: 'shell', minutes: 15 }, shellForbidden: false });
        // One asked before, of Leads and Engineers: a new description, sent with today's roles, leaves its rule alone.
        instance.setAsk({ ...ask, description: 'Your token', holderRoles: ['lead', 'engineer'] });
        expect(instance.setAsk({ ...ask, description: 'Your own token', holderRoles })).toMatchObject({ description: 'Your own token', rule: starts(['lead', 'engineer']) });
        expect(instance.setAsk({ ...ask, name: 'OWN_LOGIN', description: 'Your login', holderRoles }).rule).toEqual(starts(holderRoles));
        const askedOf = (projectRole: string) => instance.askedStates('project-a', `p-${projectRole}`, { accountRole: 'member', projectRole }).map(({ name }) => name);
        expect(['engineer', 'contributor', 'viewer'].map(askedOf)).toEqual([['OWN_LOGIN', 'TOKEN'], ['OWN_LOGIN'], []]);
      });
    });

    it('keeps the asks and values of the release before, whose last editor counts as who asked, through a new edit', async () => {
      const seeded = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
      await runInDurableObject(seeded, async (instance: ProjectSecretsDO, state) => {
        await asked(instance);
        await instance.putPersonal({ owner: 'p-eng', projectId: 'project-a', name: 'TOKEN', value: 'own-value' });
        state.storage.sql.exec('ALTER TABLE secret_asks DROP COLUMN asked_by');
        state.storage.sql.exec('DROP TABLE secret_ask_replies');
      });
      await runInDurableObject(seeded, (_instance, state) => { state.abort('restart'); }).catch(() => undefined);
      const stub = env.PROJECT_SECRETS.get(seeded.id);
      expect(await stub.askRecords(['project-a'])).toMatchObject([{ name: 'TOKEN', askedBy: 'p-lead', set: ['p-eng'], replies: [] }]);
      await stub.setAsk({ projectId: 'project-a', name: 'TOKEN', description: 'Your token', holderRoles: ['lead', 'engineer'], updatedBy: 'p-owner' });
      await stub.declineAsk({ owner: 'p-other', projectId: 'project-a', name: 'TOKEN', note: '' });
      expect(await stub.askRecords(['project-a'])).toMatchObject([{ description: 'Your token', askedBy: 'p-lead', set: ['p-eng'], replies: [{ principalId: 'p-other', answer: null }] }]);
      expect(await delivered(stub, 'project-a', ['TOKEN'], 'workspace-a', engineer(true))).toEqual({ TOKEN: 'own-value' });
      // The ask gone, what people said about it is gone too.
      await stub.deleteAsk('project-a', 'TOKEN');
      await stub.setAsk({ projectId: 'project-a', name: 'TOKEN', description: 'Your token', holderRoles: ['lead', 'engineer'], updatedBy: 'p-owner' });
      expect(await stub.askRecords(['project-a'])).toMatchObject([{ askedBy: 'p-owner', set: [], replies: [] }]);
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

  describe('a bot’s own secrets', () => {
    const BOT = 'b-release';
    const NAME = 'NPM_PUBLISH_TOKEN';
    const bot = (holding: boolean) => person({ principalId: BOT, kind: 'bot', accountRole: 'member', projectRole: 'engineer', holding });
    /** Its rule with no holding needed and delivery `kind`. */
    const always = (delivery: { kind: 'scripts' } | { kind: 'sponsor' } | { kind: 'shell'; minutes: number } = { kind: 'scripts' }) =>
      ({ accountRoles: [], projectRoles: [], whileHolding: false, delivery, shellForbidden: false });
    async function withBotSecret(instance: ProjectSecretsDO): Promise<void> {
      instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(7)) });
      await instance.putBotSecret({ bot: BOT, name: 'npm_publish_token', description: 'npm publish for @crumbco packages', value: 'bot-own-value', updatedBy: BOT });
    }

    it('starts on approved scripts while holding, may wait for its sponsor, and never takes a shell or roles', async () => {
      const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
      await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
        await withBotSecret(instance);
        expect(instance.listBotSecrets(BOT)).toEqual([{
          name: NAME, description: 'npm publish for @crumbco packages', revision: 1, updatedAt: expect.any(String), updatedBy: BOT,
          rule: { ...always(), whileHolding: true },
        }]);
        expect(JSON.stringify(instance.listBotSecrets(BOT))).not.toContain('bot-own-value');
        expect(instance.setBotSecretRule({ bot: BOT, name: NAME, rule: always({ kind: 'sponsor' }), updatedBy: BOT }).rule.delivery).toEqual({ kind: 'sponsor' });
        expect(() => instance.setBotSecretRule({ bot: BOT, name: NAME, rule: always({ kind: 'shell', minutes: 5 }), updatedBy: BOT })).toThrow(`A bot has no passkey, so ${NAME} never opens in a cleared shell`);
        expect(() => instance.setBotSecretRule({ bot: BOT, name: NAME, rule: { ...always(), accountRoles: ['member'] }, updatedBy: BOT })).toThrow('its rule names no roles');
        const replaced = await instance.putBotSecret({ bot: BOT, name: NAME, description: 'npm publish', value: 'bot-next-value', updatedBy: BOT });
        expect(replaced).toMatchObject({ revision: 2, description: 'npm publish', rule: { delivery: { kind: 'sponsor' } } });
        expect(instance.listBotSecrets('p-sponsor')).toEqual([]);
        expect(instance.deleteBotSecret(BOT, NAME)).toBe(true);
        expect(instance.listBotSecrets(BOT)).toEqual([]);
      });
    });

    it('gives a bot turn’s command its own secret under an “always” rule, before the project’s of that name', async () => {
      const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
      await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
        await withBotSecret(instance);
        await instance.put({ projectId: 'project-a', name: NAME, value: 'project-value', updatedBy: 'p-lead' });
        await expect(delivered(instance, 'project-a', [NAME], 'workspace-a', bot(false))).rejects.toThrow('only while holding the workspace');
        instance.setBotSecretRule({ bot: BOT, name: NAME, rule: always(), updatedBy: BOT });
        expect(await instance.materialize({ projectId: 'project-a', names: [NAME], workspaceId: 'workspace-a', user: bot(false), channel: 'script' }))
          .toEqual([{ name: NAME, scope: 'personal', value: 'bot-own-value' }]);
        expect(instance.listEffective('project-a', 'workspace-a', bot(false))).toMatchObject([{ name: NAME, source: 'personal', updatedBy: BOT }]);
      });
    });

    it('refuses a secret waiting for its sponsor when the use has no approval, saying so, and still delivers the rest', async () => {
      const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
      await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
        await withBotSecret(instance);
        await instance.put({ projectId: 'project-a', name: 'REGISTRY', value: 'registry-value', updatedBy: 'p-lead' });
        instance.setBotSecretRule({ bot: BOT, name: NAME, rule: always({ kind: 'sponsor' }), updatedBy: BOT });
        await expect(delivered(instance, 'project-a', [NAME, 'REGISTRY'], 'workspace-a', bot(true))).rejects.toThrow(`${NAME} reaches this use only once its sponsor approves it with a passkey`);
        expect(await delivered(instance, 'project-a', [], 'workspace-a', bot(true))).toEqual({ REGISTRY: 'registry-value' });
        expect(instance.listEffective('project-a', 'workspace-a', bot(true)).map((secret) => secret.name)).toEqual(['REGISTRY']);
      });
    });

    it('never reaches its sponsor’s own turns', async () => {
      const stub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
      await runInDurableObject(stub, async (instance: ProjectSecretsDO) => {
        await withBotSecret(instance);
        instance.setBotSecretRule({ bot: BOT, name: NAME, rule: always(), updatedBy: BOT });
        const sponsor = person({ principalId: 'p-sponsor', accountRole: 'admin', holding: true });
        expect(await delivered(instance, 'project-a', [NAME], 'workspace-a', sponsor)).toEqual({});
        expect(instance.listEffective('project-a', 'workspace-a', sponsor)).toEqual([]);
        await instance.put({ projectId: 'project-a', name: NAME, value: 'project-value', updatedBy: 'p-lead' });
        expect(await delivered(instance, 'project-a', [NAME], 'workspace-a', sponsor)).toEqual({ [NAME]: 'project-value' });
      });
    });

    it('starts an object whose secrets table has no column for what a bot’s secret unlocks', async () => {
      const seeded = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
      await runInDurableObject(seeded, async (instance: ProjectSecretsDO, state) => {
        instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(7)) });
        await instance.put({ projectId: 'project-a', name: 'LOCAL', value: 'local-value', updatedBy: 'p-lead' });
        state.storage.sql.exec('ALTER TABLE secrets DROP COLUMN description');
      });
      await runInDurableObject(seeded, (_instance, state) => { state.abort('restart'); }).catch(() => undefined);
      const stub = env.PROJECT_SECRETS.get(seeded.id);
      expect(await delivered(stub, 'project-a', [], null)).toEqual({ LOCAL: 'local-value' });
      await stub.putBotSecret({ bot: BOT, name: NAME, description: 'npm publish', value: 'bot-own-value', updatedBy: BOT });
      expect((await stub.listBotSecrets(BOT)).map((secret) => [secret.name, secret.description])).toEqual([[NAME, 'npm publish']]);
    });
  });

  describe('the one-time move into one secrets table', () => {
    const KEY = new Uint8Array(32).fill(5);
    const AT = '2026-10-01T09:00:00.000Z';
    /** Seals `value` as the release before the move did: AES-GCM, the nonce then the ciphertext, bound to `context`. */
    async function sealedAs(value: string, key: Uint8Array<ArrayBuffer>, context: string): Promise<string> {
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const cryptoKey = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
      const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: new TextEncoder().encode(context) }, cryptoKey, new TextEncoder().encode(value)));
      const sealed = new Uint8Array(nonce.byteLength + ciphertext.byteLength);
      sealed.set(nonce);
      sealed.set(ciphertext, nonce.byteLength);
      return credentialProtocolBase64.encode(sealed);
    }
    /** Starts the object again, as a deploy does; the stub to reach it from then on. */
    async function restarted(stub: DurableObjectStub<ProjectSecretsDO>): Promise<DurableObjectStub<ProjectSecretsDO>> {
      await runInDurableObject(stub, (_instance, state) => { state.abort('restart'); }).catch(() => undefined);
      return env.PROJECT_SECRETS.get(stub.id);
    }
    /** An account as the release before the move left it: Crumb's API_TOKEN (revision 3) granted to project-a and
     * project-c, which project-a also has as its own; SHARED granted only to project-b's workspaces, with a rule set
     * before the move that names project-b and project-z; UNGRANTED granted nowhere; project-a's LOCAL. Then a deploy. */
    async function movedAccount() {
      const userId = `user-${crypto.randomUUID()}`;
      const seeded = env.PROJECT_SECRETS.getByName(userId);
      await runInDurableObject(seeded, async (instance: ProjectSecretsDO, state) => {
        instance.bootstrap({ userId, vaultKey: credentialProtocolBase64.encode(KEY) });
        const sql = state.storage.sql;
        // The release before the move had no marker.
        sql.exec('UPDATE project_secret_config SET secrets_moved_at = NULL');
        for (const [name, value, revision] of [['API_TOKEN', 'team-token', 3], ['SHARED', 'team-shared', 1], ['UNGRANTED', 'nowhere', 1]] as const) {
          sql.exec('INSERT INTO account_secrets(name, sealed_value, revision, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)', name, await sealedAs(value, KEY, `account:\n${name}\n${revision}`), revision, AT, 'p-owner');
        }
        for (const [name, projectId, base, workspaces] of [['API_TOKEN', 'project-a', 1, 1], ['API_TOKEN', 'project-c', 1, 1], ['SHARED', 'project-b', 0, 1]] as const) {
          sql.exec('INSERT INTO account_secret_grants(name, project_id, project_space_enabled, workspaces_enabled) VALUES (?, ?, ?, ?)', name, projectId, base, workspaces);
        }
        for (const [name, value, revision] of [['API_TOKEN', 'project-token', 2], ['LOCAL', 'local-value', 1]] as const) {
          sql.exec('INSERT INTO project_secrets(project_id, name, sealed_value, revision, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)', 'project-a', name, await sealedAs(value, KEY, `project-a\n${name}\n${revision}`), revision, AT, 'p-lead');
        }
        const earlier = { accountRoles: ['owner', 'admin'], projectRoles: [{ projectId: 'project-b', roles: ['lead'] }, { projectId: 'project-z', roles: ['lead'] }], whileHolding: true, delivery: { kind: 'scripts' }, shellForbidden: false };
        sql.exec("INSERT INTO secret_rules(scope, scope_id, name, rule_json, revision, updated_at, updated_by) VALUES ('team', '', 'SHARED', ?, 1, ?, 'p-owner')", JSON.stringify(earlier), AT);
      });
      const stub = await restarted(seeded);
      const roleIds = (await env.USER_PROJECTS.getByName(userId).projectRoles()).map((role) => role.roleId);
      return { userId, stub, roleIds };
    }

    it('keeps every team and project secret’s name, value and revision, and leaves the old tables as they were', async () => {
      const { stub, roleIds } = await movedAccount();
      expect((await stub.listAccount(roleIds)).map((secret) => [secret.name, secret.revision, secret.updatedAt, secret.updatedBy]))
        .toEqual([['API_TOKEN', 3, AT, 'p-owner'], ['SHARED', 1, AT, 'p-owner'], ['UNGRANTED', 1, AT, 'p-owner']]);
      expect((await stub.list('project-a', roleIds)).map((secret) => [secret.name, secret.revision, secret.updatedBy])).toEqual([['API_TOKEN', 2, 'p-lead'], ['LOCAL', 1, 'p-lead']]);
      expect(await delivered(stub, 'project-a', [], null)).toEqual({ API_TOKEN: 'project-token', LOCAL: 'local-value' });
      expect(await delivered(stub, 'project-c', [], null)).toEqual({ API_TOKEN: 'team-token' });
      expect(await delivered(stub, 'project-b', [], 'workspace-b', person({ holding: true }))).toEqual({ SHARED: 'team-shared' });
      await runInDurableObject(stub, (_instance, state) => {
        expect(state.storage.sql.exec<{ rows: number }>('SELECT (SELECT COUNT(*) FROM account_secrets) + (SELECT COUNT(*) FROM account_secret_grants) + (SELECT COUNT(*) FROM project_secrets) AS rows').one().rows).toBe(8);
      });
    });

    it('turns each grant into its team secret’s rule for that project, keeping a rule set earlier to the granted projects', async () => {
      const { stub, roleIds } = await movedAccount();
      expect(await stub.resolveRule({ scope: 'team', name: 'API_TOKEN' }, roleIds)).toEqual({ stored: true, revision: 1, rule: {
        accountRoles: [], projectRoles: [{ projectId: 'project-a', roles: roleIds }, { projectId: 'project-c', roles: roleIds }], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false,
      } });
      expect(await stub.resolveRule({ scope: 'team', name: 'SHARED' }, roleIds)).toEqual({ stored: true, revision: 2, rule: {
        accountRoles: ['owner', 'admin'], projectRoles: [{ projectId: 'project-b', roles: ['lead'], applies: { base: false, workspaces: true } }], whileHolding: true, delivery: { kind: 'scripts' }, shellForbidden: false,
      } });
      expect(await stub.resolveRule({ scope: 'team', name: 'UNGRANTED' }, roleIds)).toMatchObject({ stored: false, rule: { projectRoles: [] } });
      expect((await stub.listAccount(roleIds)).map((secret) => [secret.name, secret.grants])).toEqual([
        ['API_TOKEN', [{ projectId: 'project-a', projectSpaceEnabled: true, workspacesEnabled: true }, { projectId: 'project-c', projectSpaceEnabled: true, workspacesEnabled: true }]],
        ['SHARED', [{ projectId: 'project-b', projectSpaceEnabled: false, workspacesEnabled: true }]],
        ['UNGRANTED', []],
      ]);
      const holder = person({ holding: true });
      expect(await delivered(stub, 'project-b', [], null, holder)).toEqual({});
      expect(await delivered(stub, 'project-z', [], 'workspace-z', holder)).toEqual({});
      expect(await delivered(stub, 'project-d', ['UNGRANTED'], null, holder)).toEqual({});
    });

    it('keeps the project’s own secret first where a team secret has its name', async () => {
      const { stub } = await movedAccount();
      expect((await stub.materialize({ projectId: 'project-a', names: ['API_TOKEN'], workspaceId: null, user: person(), channel: 'script' })))
        .toEqual([{ name: 'API_TOKEN', scope: 'project', value: 'project-token' }]);
      expect((await stub.listEffective('project-a', null, null)).map((secret) => [secret.name, secret.source])).toEqual([['API_TOKEN', 'project'], ['LOCAL', 'project']]);
      expect((await stub.materialize({ projectId: 'project-c', names: ['API_TOKEN'], workspaceId: null, user: person(), channel: 'script' })))
        .toEqual([{ name: 'API_TOKEN', scope: 'team', value: 'team-token' }]);
      expect(await stub.delete('project-a', 'API_TOKEN')).toBe(true);
      expect(await delivered(stub, 'project-a', ['API_TOKEN'], null)).toEqual({ API_TOKEN: 'team-token' });
    });

    it('runs once: a re-run changes nothing, and what changed after the move stays changed', async () => {
      const moved = await movedAccount();
      let { stub } = moved;
      const snapshot = () => runInDurableObject(stub, (_instance, state) => [
        state.storage.sql.exec('SELECT * FROM secrets ORDER BY scope, scope_id, name').toArray(),
        state.storage.sql.exec('SELECT * FROM secret_rules ORDER BY scope, scope_id, name').toArray(),
      ]);
      const once = await snapshot();
      await runInDurableObject(stub, (_instance, state) => { state.storage.sql.exec('UPDATE project_secret_config SET secrets_moved_at = NULL'); });
      stub = await restarted(stub);
      expect(await snapshot()).toEqual(once);

      await stub.putAccount({ name: 'API_TOKEN', value: 'rotated-token', updatedBy: 'p-owner' });
      expect(await stub.deleteAccount('SHARED')).toBe(true);
      stub = await restarted(stub);
      expect(await delivered(stub, 'project-c', [], null)).toEqual({ API_TOKEN: 'rotated-token' });
      expect((await stub.listAccount(moved.roleIds)).map((secret) => secret.name)).toEqual(['API_TOKEN', 'UNGRANTED']);
    });

    it('moves the vault’s saved site logins into the owner’s own secrets, still offered and filled on their site only', async () => {
      const userId = `user-${crypto.randomUUID()}`;
      const seeded = env.PROJECT_SECRETS.getByName(userId);
      await runInDurableObject(seeded, (instance: ProjectSecretsDO, state) => {
        instance.bootstrap({ userId, vaultKey: credentialProtocolBase64.encode(KEY) });
        state.storage.sql.exec('UPDATE project_secret_config SET secrets_moved_at = NULL');
      });
      const vaultKey = new Uint8Array(32).fill(8);
      const vault = env.CREDENTIALS.getByName(userId);
      await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(vaultKey) });
      const origin = 'https://accounts.example.com';
      const id = crypto.randomUUID();
      await runInDurableObject(vault, async (_instance, state) => {
        const owner = `operator/${userId}`;
        state.storage.sql.exec('INSERT INTO site_credentials(id, owner, origin, kind, sealed_value, created_at, created_by, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          id, owner, origin, 'password', await sealedAs('saved-password', vaultKey, JSON.stringify(['site-credential/v1', id, owner, origin, 'password'])), AT, 'browser-1', 'request-1');
      });
      const stub = await restarted(seeded);
      expect(await stub.siteLogins(userId, origin, 'password')).toEqual([{ credentialId: id, savedAt: AT }]);
      expect(await vault.siteCredentials(origin, 'password')).toEqual([{ credentialId: id, savedAt: AT }]);
      expect(await vault.openSiteCredential(id, origin, 'password')).toBe('saved-password');
      expect(await stub.openSiteLogin({ owner: userId, credentialId: id, origin, kind: 'password' })).toBe('saved-password');
      expect(await stub.openSiteLogin({ owner: userId, credentialId: id, origin: 'https://other.example', kind: 'password' })).toBeNull();
      expect(await stub.openSiteLogin({ owner: 'p-someone-else', credentialId: id, origin, kind: 'password' })).toBeNull();
      await runInDurableObject(stub, (_instance, state) => {
        const rule = state.storage.sql.exec<{ rule_json: string }>("SELECT rule_json FROM secret_rules WHERE scope = 'personal' AND scope_id = ?", userId).one();
        expect(JSON.parse(rule.rule_json)).toMatchObject({ delivery: { kind: 'autofill', origins: ['accounts.example.com'] } });
      });
    });
  });
});
