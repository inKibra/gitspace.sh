// The vault's principal tables: the account owner is seeded as its first principal, an Owner, and published in the
// registry snapshot; the account never loses its last active Owner.
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { describe, expect, it, vi } from 'vitest';
import { CredentialVaultDO } from '../src/application.js';

async function bootstrapped() {
  const userId = crypto.randomUUID();
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(91)) });
  return { userId, vault };
}

/** Nothing in production creates a non-owner principal yet: tests insert the row. */
async function insertPrincipal(vault: DurableObjectStub<CredentialVaultDO>, accountRole: string, status: string | null = null): Promise<string> {
  const principalId = `principal-${crypto.randomUUID()}`;
  await runInDurableObject(vault, (_instance, state) => {
    state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status) VALUES (?, 'person', 'Robin Meadowlark', ?, ?, ?)", principalId, Date.now(), accountRole, status);
  });
  return principalId;
}

describe('vault principals', () => {
  it('holds exactly the owner, an Owner under the account id, after bootstrap', async () => {
    const { userId, vault } = await bootstrapped();
    const snapshot = await vault.deviceRegistrySnapshot();
    expect(snapshot?.principals).toEqual([{ principalId: userId, kind: 'person', displayName: null, createdAt: expect.any(Number), accountRole: 'owner' }]);
    expect(snapshot?.devicePrincipals).toEqual([]);
  });

  it('seeds the owner when a vault created before the principal tables next opens', async () => {
    const { userId, vault } = await bootstrapped();
    await runInDurableObject(vault, (_instance, state) => {
      state.storage.sql.exec('DELETE FROM principals');
      new CredentialVaultDO(state, env);
    });
    const principals = await runInDurableObject(vault, (_instance, state) => state.storage.sql.exec<{ principal_id: string; kind: string; account_role: string | null }>('SELECT principal_id, kind, account_role FROM principals').toArray());
    expect(principals).toEqual([{ principal_id: userId, kind: 'person', account_role: 'owner' }]);
  });

  it('gives the owner row of a vault created before account roles the Owner role when it next opens', async () => {
    const { userId, vault } = await bootstrapped();
    await runInDurableObject(vault, (_instance, state) => {
      state.storage.sql.exec('DROP TABLE principals');
      state.storage.sql.exec("CREATE TABLE principals (principal_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('person','bot','system')), display_name TEXT, created_at INTEGER NOT NULL)");
      state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at) VALUES (?, 'person', NULL, 1)", userId);
      new CredentialVaultDO(state, env);
    });
    expect((await vault.deviceRegistrySnapshot())?.principals).toEqual([{ principalId: userId, kind: 'person', displayName: null, createdAt: 1, accountRole: 'owner' }]);
  });

  it('publishes a principal\'s role and status in the snapshot', async () => {
    const { userId, vault } = await bootstrapped();
    const member = await insertPrincipal(vault, 'member', 'active');
    expect((await vault.deviceRegistrySnapshot())?.principals).toContainEqual({ principalId: member, kind: 'person', displayName: 'Robin Meadowlark', createdAt: expect.any(Number), accountRole: 'member', status: 'active' });
    expect(await vault.removePrincipal({ principalId: member, actor: { principalId: userId, deviceId: crypto.randomUUID(), stepUp: null } })).toEqual({ status: 'ok', value: { principalId: member, revokedDevices: 0, revokedPasskeys: 0 } });
    expect((await vault.deviceRegistrySnapshot())?.principals).toContainEqual(expect.objectContaining({ principalId: member, status: 'removed' }));
  });

  it('refuses to demote or remove the last active Owner before asking for a step-up, and asks for one once another Owner is active', async () => {
    const { userId, vault } = await bootstrapped();
    const actor = { principalId: userId, deviceId: crypto.randomUUID(), stepUp: null };
    const lastOwner = { status: 'error', error: { code: 'LAST_OWNER', message: expect.any(String) } };
    expect(await vault.setPrincipalAccountRole({ principalId: userId, accountRole: 'admin', actor })).toEqual(lastOwner);
    expect(await vault.removePrincipal({ principalId: userId, actor })).toEqual(lastOwner);
    // An invited or removed Owner is no active Owner.
    await insertPrincipal(vault, 'owner', 'invited');
    await insertPrincipal(vault, 'owner', 'removed');
    expect(await vault.setPrincipalAccountRole({ principalId: userId, accountRole: 'member', actor })).toEqual(lastOwner);
    await insertPrincipal(vault, 'owner', 'active');
    expect(await vault.setPrincipalAccountRole({ principalId: userId, accountRole: 'admin', actor })).toMatchObject({ status: 'error', error: { code: 'STEP_UP_ENROLL_REQUIRED' } });
    expect(await vault.removePrincipal({ principalId: userId, actor })).toMatchObject({ status: 'error', error: { code: 'STEP_UP_ENROLL_REQUIRED' } });
  });
});

describe('the vault as the audit log\'s outbox', () => {
  const logged = async (userId: string) => (await env.AUDIT_LOG.getByName(userId).list({ filter: {}, scope: { kind: 'all' }, cursor: null, limit: 100 })).rows
    .map((row) => [row.uid, row.action, row.actor, row.detail.domain]);
  const unforwarded = (vault: DurableObjectStub<CredentialVaultDO>) => runInDurableObject(vault, (_instance, state) => state.storage.sql
    .exec<{ id: number }>('SELECT id FROM account_audit WHERE forwarded_at IS NULL').toArray().length);

  it('forwards a team change to the audit log once its transaction commits, and a refused change not at all', async () => {
    const { userId, vault } = await bootstrapped();
    expect(await vault.addAllowedDomain({ domain: 'studio.crumbco.example', actor: userId })).toMatchObject({ status: 'ok' });
    expect(await vault.addAllowedDomain({ domain: 'gmail.com', actor: userId })).toMatchObject({ status: 'error' });
    await vi.waitFor(async () => expect(await logged(userId)).toEqual([['vault:1', 'domain.add', userId, 'studio.crumbco.example']]));
    expect(await unforwarded(vault)).toBe(0);
  });

  it('keeps a change it could not forward and sends it once from its alarm, never twice', async () => {
    const { userId, vault } = await bootstrapped();
    const log = env.AUDIT_LOG.getByName(userId);
    await log.quarantineStorage('audit log unavailable');
    expect(await vault.addAllowedDomain({ domain: 'studio.crumbco.example', actor: userId })).toMatchObject({ status: 'ok' });
    await vi.waitFor(async () => expect(await runInDurableObject(vault, (_instance, state) => state.storage.getAlarm())).not.toBeNull());
    expect(await unforwarded(vault)).toBe(1);
    await log.resumeStorage();
    expect(await runDurableObjectAlarm(vault)).toBe(true);
    expect(await unforwarded(vault)).toBe(0);
    // A forward whose reply was lost sends the row again; the log keeps one.
    await runInDurableObject(vault, (_instance, state) => { state.storage.sql.exec('UPDATE account_audit SET forwarded_at = NULL'); });
    await vault.forwardAudit();
    expect(await logged(userId)).toEqual([['vault:1', 'domain.add', userId, 'studio.crumbco.example']]);
  });
});
