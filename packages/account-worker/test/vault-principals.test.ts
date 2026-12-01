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

describe('a bot whose sponsor goes', () => {
  const DAY = 86_400_000;
  /** A bot sponsored by `sponsorId`, created by the account's Owner. */
  async function bot(vault: DurableObjectStub<CredentialVaultDO>, owner: string, sponsorId: string, name: string): Promise<string> {
    const principalId = `bot-${crypto.randomUUID()}`;
    const created = await vault.createBot({ principalId, name, handle: `${name.toLowerCase().replace(/\W+/gu, '-')}-${crypto.randomUUID().slice(0, 6)}-bot`, description: '', sponsorId, projects: [], actor: owner, confirmation: null });
    if (created.status !== 'ok') throw new Error(created.error.message);
    return principalId;
  }
  const botOf = async (vault: DurableObjectStub<CredentialVaultDO>, principalId: string) => (await vault.teamPeople()).find((entry) => entry.principalId === principalId)?.bot;
  const outbox = (vault: DurableObjectStub<CredentialVaultDO>) => runInDurableObject(vault, (_instance, state) => state.storage.sql
    .exec<{ kind: string; subject_principal: string | null; detail_json: string }>("SELECT kind, subject_principal, detail_json FROM account_audit WHERE kind LIKE 'bot.%' AND kind != 'bot.create' ORDER BY id").toArray()
    .map((row) => [row.kind, row.subject_principal, JSON.parse(row.detail_json)]));

  it('blocks a demoted sponsor’s bot unless it is handed over, keeps who and why, tells the Owners and Admins, and sets the alarm for the warning', async () => {
    const { userId, vault } = await bootstrapped();
    const actor = { principalId: userId, deviceId: crypto.randomUUID(), stepUp: null };
    const [admin, member] = [await insertPrincipal(vault, 'admin', 'active'), await insertPrincipal(vault, 'member', 'active')];
    const [release, deps] = [await bot(vault, userId, admin, 'Release bot'), await bot(vault, userId, admin, 'Deps bot')];
    // An heir who can't sponsor refuses the whole change before anything is written.
    expect(await vault.setPrincipalAccountRole({ principalId: admin, accountRole: 'member', actor, handBotsTo: { [release]: member } }))
      .toMatchObject({ status: 'error', error: { code: 'BOT_REFUSED', message: expect.stringContaining('is a Member') } });
    expect((await vault.teamPeople()).find((entry) => entry.principalId === admin)?.accountRole).toBe('admin');

    const before = Date.now();
    expect(await vault.setPrincipalAccountRole({ principalId: admin, accountRole: 'member', actor, handBotsTo: { [release]: userId } })).toMatchObject({ status: 'ok', value: { accountRole: 'member' } });
    expect(await botOf(vault, release)).toMatchObject({ sponsor: { principalId: userId }, blocked: null });
    const blocked = await botOf(vault, deps);
    expect(blocked).toMatchObject({ sponsor: null, blocked: { formerSponsor: { principalId: admin, name: 'Robin Meadowlark' }, reason: 'lost Admin' } });
    expect(Date.parse(blocked?.blocked?.expiresAt ?? '') - Date.parse(blocked?.blocked?.at ?? '')).toBe(30 * DAY);
    // The registry snapshot the verifier reads has no sponsor for it, so its sign-ins are refused and kept.
    expect((await vault.deviceRegistrySnapshot())?.principals).toContainEqual(expect.objectContaining({ principalId: deps, sponsor: null }));
    expect(await outbox(vault)).toEqual([['bot.reassign', release, { from: admin, to: userId }], ['bot.block', deps, { from: admin, reason: 'lost Admin' }]]);
    expect(await vault.openAttention()).toEqual([expect.objectContaining({
      kind: 'bot', subjectKey: `bot:${deps}`, count: 1, audience: { staff: true, leadsOf: null, principals: [] },
      bot: { principalId: deps, name: 'Deps bot', formerSponsor: admin, reason: 'lost Admin', blockedAt: expect.any(Number), stage: 'blocked' },
    })]);
    await vi.waitFor(async () => expect(await runInDurableObject(vault, (_instance, state) => state.storage.getAlarm())).toBeGreaterThanOrEqual(before + 23 * DAY));
  });

  it('blocks a removed sponsor’s bots as having left, and an Owner or Admin taking one over unblocks it and resolves its row', async () => {
    const { userId, vault } = await bootstrapped();
    const admin = await insertPrincipal(vault, 'admin', 'active');
    const release = await bot(vault, userId, admin, 'Release bot');
    expect(await vault.removePrincipal({ principalId: admin, actor: { principalId: userId, deviceId: crypto.randomUUID(), stepUp: null } })).toMatchObject({ status: 'ok' });
    expect(await botOf(vault, release)).toMatchObject({ sponsor: null, blocked: { reason: 'left' } });
    expect(await vault.reassignBot({ principalId: release, sponsorId: userId, actor: userId })).toMatchObject({ status: 'ok', value: { bot: { sponsor: { principalId: userId }, blocked: null } } });
    expect(await vault.openAttention()).toEqual([]);
    expect((await outbox(vault)).at(-1)).toEqual(['bot.reassign', release, { from: null, to: userId }]);
  });

  it('warns the Owners and Admins from 23 days, revokes the sign-ins at 30, and takes the alarm no further', async () => {
    const { userId, vault } = await bootstrapped();
    const admin = await insertPrincipal(vault, 'admin', 'active');
    const release = await bot(vault, userId, admin, 'Release bot');
    expect(await vault.setPrincipalAccountRole({ principalId: admin, accountRole: 'member', actor: { principalId: userId, deviceId: crypto.randomUUID(), stepUp: null } })).toMatchObject({ status: 'ok' });
    const blockedAt = (at: number) => runInDurableObject(vault, (_instance, state) => {
      state.storage.sql.exec('UPDATE principals SET blocked_at = ? WHERE principal_id = ?', at, release);
      state.storage.sql.exec("INSERT OR IGNORE INTO mcp_connections(id, label, device_id, sealed_key, token_hash, created_at, updated_at, principal_id, kind) VALUES ('c-release', 'release-ci', 'd-release', '', NULL, '', '', ?, 'client-secret')", release);
    });
    const stage = async () => (await vault.openAttention()).flatMap((row) => row.kind === 'bot' ? [[row.bot.stage, row.count]] : []);

    await blockedAt(Date.now() - 23 * DAY + 60_000);
    await vi.waitFor(async () => expect(await runInDurableObject(vault, (_instance, state) => state.storage.getAlarm())).not.toBeNull());
    expect(await runDurableObjectAlarm(vault)).toBe(true);
    expect(await stage()).toEqual([['blocked', 1]]);
    // The alarm comes back for the warning, a minute from now.
    expect(await runInDurableObject(vault, (_instance, state) => state.storage.getAlarm())).toBeLessThanOrEqual(Date.now() + 120_000);

    await blockedAt(Date.now() - 23 * DAY);
    expect(await runDurableObjectAlarm(vault)).toBe(true);
    expect(await stage()).toEqual([['expiring', 2]]);
    expect(await runInDurableObject(vault, (_instance, state) => state.storage.sql.exec('SELECT id FROM mcp_connections WHERE principal_id = ?', release).toArray())).toHaveLength(1);
    expect(await runInDurableObject(vault, (_instance, state) => state.storage.getAlarm())).toBeGreaterThanOrEqual(Date.now() + 7 * DAY - 60_000);

    await blockedAt(Date.now() - 30 * DAY);
    expect(await runDurableObjectAlarm(vault)).toBe(true);
    expect(await stage()).toEqual([['expired', 3]]);
    expect(await runInDurableObject(vault, (_instance, state) => state.storage.sql.exec('SELECT id FROM mcp_connections WHERE principal_id = ?', release).toArray())).toEqual([]);
    expect(await botOf(vault, release)).toMatchObject({ sponsor: null, blocked: { reason: 'lost Admin' } });
    await vi.waitFor(async () => expect(await runInDurableObject(vault, (_instance, state) => state.storage.getAlarm())).toBeNull());
    // Taken over after its sign-ins expired, the audit row says so.
    expect(await vault.reassignBot({ principalId: release, sponsorId: userId, actor: userId })).toMatchObject({ status: 'ok' });
    expect((await outbox(vault)).at(-1)).toEqual(['bot.reassign', release, { from: null, to: userId, signIns: 'expired' }]);
  });

  it('opens a vault whose principals predate blocked bots, adding the columns, and blocks its bots', async () => {
    const { userId, vault } = await bootstrapped();
    const admin = await insertPrincipal(vault, 'admin', 'active');
    const release = await bot(vault, userId, admin, 'Release bot');
    await runInDurableObject(vault, (_instance, state) => {
      for (const column of ['former_sponsor', 'blocked_at', 'blocked_reason']) state.storage.sql.exec(`ALTER TABLE principals DROP COLUMN ${column}`);
      new CredentialVaultDO(state, env);
    });
    expect(await vault.removePrincipal({ principalId: admin, actor: { principalId: userId, deviceId: crypto.randomUUID(), stepUp: null } })).toMatchObject({ status: 'ok' });
    expect(await botOf(vault, release)).toMatchObject({ sponsor: null, blocked: { formerSponsor: { principalId: admin }, reason: 'left' } });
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
