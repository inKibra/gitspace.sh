import { credentialProtocolBase64 } from '@gitspace/protocol';
import type { AccountSecretMetadata, EffectiveSecretMetadata, ListedAccountSecret, ListedProjectSecret } from '@gitspace/protocol/rpc-contract';
import { legacyRule, ruleRefusal, secretRefusal, secretRuleSubject, SecretRuleSchema, type SecretActor, type SecretRule, type SecretRuleTarget } from '@gitspace/protocol/secret-rules';
import { BudgetedDurableObject } from './storage-quarantine.js';

// This scope cannot be a valid project id, keeping AES-GCM account/project data distinct.
const ACCOUNT_SECRET_SCOPE = 'account:';

export interface ProjectSecretMetadata {
  projectId: string;
  name: string;
  revision: number;
  updatedAt: string;
  updatedBy: string;
}

interface SecretRow extends Record<string, SqlStorageValue> {
  project_id: string;
  name: string;
  sealed_value: string;
  revision: number;
  updated_at: string;
  updated_by: string;
}

interface AccountSecretGrantRow extends Record<string, SqlStorageValue> {
  name: string;
  project_id: string;
  project_space_enabled: number;
  workspaces_enabled: number;
}

/** A secret's rule as stored, or today's behaviour while none is (`stored` false, `revision` 0). */
export interface ResolvedRule {
  rule: SecretRule;
  stored: boolean;
  revision: number;
}

/** Who a delivery or a listing is for, as the cloud resolved them in one project (`secretUser`): the person and their
 * roles, every project role id (today's behaviour reaches them all, `legacyRule`), and names for refusals. */
export interface SecretUser {
  readonly actor: SecretActor;
  readonly name: string;
  readonly roleIds: readonly string[];
  readonly projectName: string;
  readonly roleNames: Readonly<Record<string, string>>;
}
/** The channels a value leaves the cloud by: a script's env, or an MCP connection's header or env binding. */
export type DeliveryChannel = 'script' | 'connection';
/** One delivered value, with the scope it came from. */
export interface DeliveredSecret {
  readonly name: string;
  readonly scope: 'team' | 'project';
  readonly value: string;
}

interface SecretRuleRow extends Record<string, SqlStorageValue> {
  rule_json: string;
  revision: number;
}

function ownedBuffer(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer;
}

function validateProjectId(value: string): string {
  if (!/^[A-Za-z0-9._-]{1,128}$/u.test(value)) throw new Error('Project id is invalid');
  return value;
}

function validateSecretName(value: string): string {
  const name = value.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]{0,127}$/u.test(name)) throw new Error('Secret name must be an uppercase environment variable name');
  return name;
}

function validateSecretValue(value: string): string {
  if (!value || new TextEncoder().encode(value).byteLength > 64 * 1_024) throw new Error('Secret value must be between 1 byte and 64 KiB');
  return value;
}

async function cryptoKey(key: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', ownedBuffer(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function additionalData(projectId: string, name: string, revision: number): ArrayBuffer {
  return ownedBuffer(new TextEncoder().encode(`${projectId}\n${name}\n${revision}`));
}

async function seal(value: string, key: Uint8Array, projectId: string, name: string, revision: number): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: ownedBuffer(nonce), additionalData: additionalData(projectId, name, revision) }, await cryptoKey(key), ownedBuffer(new TextEncoder().encode(value)));
  const sealed = new Uint8Array(nonce.byteLength + ciphertext.byteLength);
  sealed.set(nonce);
  sealed.set(new Uint8Array(ciphertext), nonce.byteLength);
  return credentialProtocolBase64.encode(sealed);
}

async function open(row: SecretRow, key: Uint8Array): Promise<string> {
  const sealed = credentialProtocolBase64.decode(row.sealed_value);
  if (sealed.byteLength <= 12) throw new Error('Stored secret is malformed');
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ownedBuffer(sealed.subarray(0, 12)), additionalData: additionalData(row.project_id, row.name, row.revision) }, await cryptoKey(key), ownedBuffer(sealed.subarray(12)));
  return new TextDecoder().decode(plaintext);
}


export class ProjectSecretsDO extends BudgetedDurableObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS project_secret_config (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          user_id TEXT NOT NULL,
          vault_key TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS project_secrets (
          project_id TEXT NOT NULL,
          name TEXT NOT NULL,
          sealed_value TEXT NOT NULL,
          revision INTEGER NOT NULL,
          updated_at TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          PRIMARY KEY(project_id, name)
        );
        CREATE TABLE IF NOT EXISTS account_secrets (
          name TEXT PRIMARY KEY,
          sealed_value TEXT NOT NULL,
          revision INTEGER NOT NULL,
          updated_at TEXT NOT NULL,
          updated_by TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS account_secret_grants (
          name TEXT NOT NULL REFERENCES account_secrets(name) ON DELETE CASCADE,
          project_id TEXT NOT NULL,
          project_space_enabled INTEGER NOT NULL CHECK (project_space_enabled IN (0, 1)),
          workspaces_enabled INTEGER NOT NULL CHECK (workspaces_enabled IN (0, 1)),
          PRIMARY KEY(name, project_id)
        );
        -- A team or project secret's rule (TEAMS-DESIGN §7, step 7); a secret with none reads as today's behaviour
        -- (\`legacyRule\`). \`scope_id\`: '' for the team's, the project id for a project's.
        CREATE TABLE IF NOT EXISTS secret_rules (
          scope TEXT NOT NULL CHECK (scope IN ('team', 'project', 'personal')),
          scope_id TEXT NOT NULL,
          name TEXT NOT NULL,
          rule_json TEXT NOT NULL,
          revision INTEGER NOT NULL,
          updated_at TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          PRIMARY KEY(scope, scope_id, name)
        );
      `);
    });
  }

  bootstrap(input: { userId: string; vaultKey: string }): void {
    const key = credentialProtocolBase64.decode(input.vaultKey);
    if (!input.userId || key.byteLength !== 32) throw new Error('Project secrets bootstrap is invalid');
    const current = this.ctx.storage.sql.exec<{ user_id: string }>('SELECT user_id FROM project_secret_config WHERE id = 1').toArray()[0];
    if (current) {
      if (current.user_id !== input.userId) throw new Error('Project secrets belong to another user');
      return;
    }
    this.ctx.storage.sql.exec('INSERT INTO project_secret_config(id, user_id, vault_key, created_at) VALUES (1, ?, ?, ?)', input.userId, input.vaultKey, new Date().toISOString());
  }

  /** A project's secrets, each with its rule; `roleIds`: every project role, for the rule of a secret with none. */
  list(projectIdInput: string, roleIds: readonly string[]): ListedProjectSecret[] {
    const projectId = validateProjectId(projectIdInput);
    return this.rows(projectId).map((row) => ({
      projectId: row.project_id,
      name: row.name,
      revision: row.revision,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      rule: this.ruleView({ scope: 'project', projectId, name: row.name }, roleIds),
    }));
  }

  /** A team or project secret's rule: the stored one, else today's behaviour (`legacyRule`) over every project role in
   * `roleIds`: in its own project for a project secret, in each project granted it for a team secret. */
  resolveRule(target: SecretRuleTarget, roleIds: readonly string[]): ResolvedRule {
    return this.ruleView(this.requireSecret(target), roleIds);
  }

  /** Stores `rule` for a team or project secret once it parses (`SecretRuleSchema`) and passes the checks every rule
   * passes (`ruleRefusal`), naming only known project roles, and only its own project's for a project secret. */
  setRule(input: { target: SecretRuleTarget; rule: unknown; roleIds: readonly string[]; updatedBy: string }): ResolvedRule {
    const target = this.requireSecret(input.target);
    const parsed = SecretRuleSchema.safeParse(input.rule);
    if (!parsed.success) throw new Error(`The rule for ${target.name} is invalid: ${parsed.error.issues[0]?.message ?? 'unknown field'}`);
    const rule = parsed.data;
    const subject = secretRuleSubject(target);
    const refused = ruleRefusal(subject, rule);
    if (refused) throw new Error(refused);
    if (target.scope === 'project' && rule.projectRoles.some((entry) => entry.projectId !== target.projectId)) throw new Error(`${target.name} is a project secret: its rule names only its own project’s roles`);
    const unknown = rule.projectRoles.flatMap((entry) => entry.roles).find((role) => !input.roleIds.includes(role));
    if (unknown !== undefined) throw new Error(`No project role ${unknown} exists`);
    this.ctx.storage.sql.exec(`
      INSERT INTO secret_rules(scope, scope_id, name, rule_json, revision, updated_at, updated_by) VALUES (?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(scope, scope_id, name) DO UPDATE SET rule_json = excluded.rule_json, revision = secret_rules.revision + 1,
        updated_at = excluded.updated_at, updated_by = excluded.updated_by
    `, subject.scope, subject.scopeId, subject.name, JSON.stringify(rule), new Date().toISOString(), input.updatedBy);
    return this.ruleView(target, input.roleIds);
  }

  async put(input: { projectId: string; name: string; value: string; updatedBy: string }): Promise<ProjectSecretMetadata> {
    const projectId = validateProjectId(input.projectId);
    const name = validateSecretName(input.name);
    const value = validateSecretValue(input.value);
    const config = this.config();
    if (!config) throw new Error('Project secrets are not configured');
    return this.ctx.blockConcurrencyWhile(async () => {
      const current = this.row(projectId, name);
      const revision = (current?.revision ?? 0) + 1;
      const updatedAt = new Date().toISOString();
      const sealedValue = await seal(value, credentialProtocolBase64.decode(config.vault_key), projectId, name, revision);
      this.ctx.storage.sql.exec(`
        INSERT INTO project_secrets(project_id, name, sealed_value, revision, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, name) DO UPDATE SET sealed_value = excluded.sealed_value,
          revision = excluded.revision, updated_at = excluded.updated_at, updated_by = excluded.updated_by
      `, projectId, name, sealedValue, revision, updatedAt, input.updatedBy);
      const saved = this.row(projectId, name)!;
      return { projectId: saved.project_id, name: saved.name, revision: saved.revision, updatedAt: saved.updated_at, updatedBy: saved.updated_by };
    });
  }

  /** Deletes a project secret and its rule. */
  delete(projectIdInput: string, nameInput: string): boolean {
    const projectId = validateProjectId(projectIdInput);
    const name = validateSecretName(nameInput);
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM secret_rules WHERE scope = 'project' AND scope_id = ? AND name = ?", projectId, name);
      return this.ctx.storage.sql.exec('DELETE FROM project_secrets WHERE project_id = ? AND name = ? RETURNING name', projectId, name).toArray().length > 0;
    });
  }

  /** The team's secrets with their grants and rules; `roleIds`: every project role, for the rule of a secret with none. */
  listAccount(roleIds: readonly string[]): ListedAccountSecret[] {
    // Metadata only: the sealed value is never read for a listing.
    return this.ctx.storage.sql.exec<SecretRow>("SELECT ? AS project_id, name, '' AS sealed_value, revision, updated_at, updated_by FROM account_secrets ORDER BY name", ACCOUNT_SECRET_SCOPE).toArray()
      .map((row) => ({ ...this.accountMetadata(row), rule: this.ruleView({ scope: 'team', name: row.name }, roleIds) }));
  }

  async putAccount(input: { name: string; value: string; updatedBy: string }): Promise<AccountSecretMetadata> {
    const name = validateSecretName(input.name);
    const value = validateSecretValue(input.value);
    const config = this.config();
    if (!config) throw new Error('Project secrets are not configured');
    return this.ctx.blockConcurrencyWhile(async () => {
      const current = this.accountRow(name);
      const revision = (current?.revision ?? 0) + 1;
      const updatedAt = new Date().toISOString();
      const sealedValue = await seal(value, credentialProtocolBase64.decode(config.vault_key), ACCOUNT_SECRET_SCOPE, name, revision);
      this.ctx.storage.sql.exec(`
        INSERT INTO account_secrets(name, sealed_value, revision, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET sealed_value = excluded.sealed_value,
          revision = excluded.revision, updated_at = excluded.updated_at, updated_by = excluded.updated_by
      `, name, sealedValue, revision, updatedAt, input.updatedBy);
      return this.accountMetadata(this.accountRow(name)!);
    });
  }

  deleteAccount(nameInput: string): boolean {
    const name = validateSecretName(nameInput);
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM account_secret_grants WHERE name = ?', name);
      this.ctx.storage.sql.exec("DELETE FROM secret_rules WHERE scope = 'team' AND scope_id = '' AND name = ?", name);
      return this.ctx.storage.sql.exec('DELETE FROM account_secrets WHERE name = ? RETURNING name', name).toArray().length > 0;
    });
  }

  grantAccount(input: { name: string; projectId: string; projectSpaceEnabled?: boolean; workspacesEnabled?: boolean }): AccountSecretMetadata {
    const name = validateSecretName(input.name);
    const projectId = validateProjectId(input.projectId);
    const row = this.accountRow(name);
    if (!row) throw new Error('Account secret does not exist');
    const projectSpaceEnabled = input.projectSpaceEnabled === undefined ? true : input.projectSpaceEnabled;
    const workspacesEnabled = input.workspacesEnabled === undefined ? true : input.workspacesEnabled;
    if (typeof projectSpaceEnabled !== 'boolean' || typeof workspacesEnabled !== 'boolean') throw new Error('Secret grant applicability must be boolean');
    this.ctx.storage.sql.exec(`
      INSERT INTO account_secret_grants(name, project_id, project_space_enabled, workspaces_enabled)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(name, project_id) DO UPDATE SET project_space_enabled = excluded.project_space_enabled,
        workspaces_enabled = excluded.workspaces_enabled
    `, name, projectId, projectSpaceEnabled ? 1 : 0, workspacesEnabled ? 1 : 0);
    return this.accountMetadata(row);
  }

  revokeAccount(nameInput: string, projectIdInput: string): AccountSecretMetadata {
    const name = validateSecretName(nameInput);
    const projectId = validateProjectId(projectIdInput);
    const row = this.accountRow(name);
    if (!row) throw new Error('Account secret does not exist');
    this.ctx.storage.sql.exec('DELETE FROM account_secret_grants WHERE name = ? AND project_id = ?', name, projectId);
    return this.accountMetadata(row);
  }

  /** The secrets that reach `projectId`'s `workspaceId` (null: its project space). With `user`, only those whose rule
   * lets that person's scripts use them there while holding it: what they would see delivered. */
  listEffective(projectIdInput: string, workspaceId: string | null, user: SecretUser | null): EffectiveSecretMetadata[] {
    const projectId = validateProjectId(projectIdInput);
    const rows = this.effectiveRows(projectId, workspaceId);
    const listed = user === null ? rows : rows.filter((row) => this.refusal(row, projectId, workspaceId, { ...user, actor: { ...user.actor, holding: true } }, 'script') === null);
    return listed.map((row) => ({
      projectId,
      name: row.name,
      revision: row.revision,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      source: row.project_id === ACCOUNT_SECRET_SCOPE ? 'account' : 'project',
    }));
  }

  /** The values of `names` (every effective secret when empty) that reach `projectId`'s `workspaceId` (null: its project
   * space), delivered to `user` through `channel`. Each is checked against its rule as it reads now (`secretRefusal`);
   * one refusal refuses the delivery, naming why. A name with no secret is left out. */
  async materialize(input: { projectId: string; names: readonly string[]; workspaceId: string | null; user: SecretUser; channel: DeliveryChannel }): Promise<DeliveredSecret[]> {
    const projectId = validateProjectId(input.projectId);
    const names = [...new Set(input.names.map(validateSecretName))];
    const config = this.config();
    if (!config) throw new Error('Project secrets are not configured');
    const rows = this.effectiveRows(projectId, input.workspaceId, names);
    for (const row of rows) {
      const refused = this.refusal(row, projectId, input.workspaceId, input.user, input.channel);
      if (refused !== null) throw new Error(refused);
    }
    const key = credentialProtocolBase64.decode(config.vault_key);
    return Promise.all(rows.map(async (row) => ({ name: row.name, scope: row.project_id === ACCOUNT_SECRET_SCOPE ? 'team' : 'project', value: await open(row, key) })));
  }

  /** Why `user` may not have effective secret `row` through `channel`, under its rule as it reads now, or null. */
  private refusal(row: SecretRow, projectId: string, workspaceId: string | null, user: SecretUser, channel: DeliveryChannel): string | null {
    const target: SecretRuleTarget = row.project_id === ACCOUNT_SECRET_SCOPE ? { scope: 'team', name: row.name } : { scope: 'project', projectId, name: row.name };
    const place = workspaceId === null ? 'base' : 'workspace';
    return secretRefusal({
      secret: secretRuleSubject(target),
      rule: this.ruleView(target, user.roleIds).rule,
      actor: user.actor,
      use: channel === 'script' ? { channel, projectId, place, sponsorApproved: false } : { channel, projectId, place },
      names: { person: (principalId) => principalId, project: (id) => id === projectId ? user.projectName : id, projectRole: (roleId) => user.roleNames[roleId] ?? roleId },
      subject: user.name,
    });
  }

  /** `target` with its project id and name checked, once the secret it names exists. */
  private requireSecret(target: SecretRuleTarget): SecretRuleTarget {
    const name = validateSecretName(target.name);
    if (target.scope === 'team') {
      if (!this.accountRow(name)) throw new Error(`No team secret ${name} exists`);
      return { scope: 'team', name };
    }
    const projectId = validateProjectId(target.projectId);
    if (!this.row(projectId, name)) throw new Error(`No project secret ${name} exists in that project`);
    return { scope: 'project', projectId, name };
  }

  private ruleView(target: SecretRuleTarget, roleIds: readonly string[]): ResolvedRule {
    const subject = secretRuleSubject(target);
    const stored = this.ctx.storage.sql.exec<SecretRuleRow>('SELECT rule_json, revision FROM secret_rules WHERE scope = ? AND scope_id = ? AND name = ?', subject.scope, subject.scopeId, subject.name).toArray()[0];
    if (stored) return { rule: SecretRuleSchema.parse(JSON.parse(stored.rule_json)), stored: true, revision: stored.revision };
    const grants = target.scope === 'team'
      ? this.ctx.storage.sql.exec<AccountSecretGrantRow>('SELECT name, project_id, project_space_enabled, workspaces_enabled FROM account_secret_grants WHERE name = ? ORDER BY project_id', target.name).toArray()
        .map((grant) => ({ projectId: grant.project_id, base: grant.project_space_enabled === 1, workspaces: grant.workspaces_enabled === 1 }))
      : [];
    return { rule: legacyRule(subject, { roleIds, grants }), stored: false, revision: 0 };
  }

  private config(): { user_id: string; vault_key: string } | undefined {
    return this.ctx.storage.sql.exec<{ user_id: string; vault_key: string }>('SELECT user_id, vault_key FROM project_secret_config WHERE id = 1').toArray()[0];
  }

  private accountRow(name: string): SecretRow | undefined {
    return this.ctx.storage.sql.exec<SecretRow>('SELECT ? AS project_id, name, sealed_value, revision, updated_at, updated_by FROM account_secrets WHERE name = ?', ACCOUNT_SECRET_SCOPE, name).toArray()[0];
  }

  private accountMetadata(row: SecretRow): AccountSecretMetadata {
    const grants = this.ctx.storage.sql.exec<AccountSecretGrantRow>('SELECT project_id, project_space_enabled, workspaces_enabled FROM account_secret_grants WHERE name = ? ORDER BY project_id', row.name).toArray();
    return {
      name: row.name,
      revision: row.revision,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      grants: grants.map((grant) => ({ projectId: grant.project_id, projectSpaceEnabled: grant.project_space_enabled === 1, workspacesEnabled: grant.workspaces_enabled === 1 })),
    };
  }

  private effectiveRows(projectId: string, workspaceId: string | null, names: string[] = []): SecretRow[] {
    if (workspaceId !== null && (typeof workspaceId !== 'string' || workspaceId.length === 0)) throw new Error('Secret resolution requires a workspace id or null');
    const applicability = workspaceId === null ? 'project_space_enabled' : 'workspaces_enabled';
    const selection = names.length > 0 ? `WHERE name IN (${names.map(() => '?').join(', ')})` : '';
    return this.ctx.storage.sql.exec<SecretRow>(`
      SELECT * FROM (
        SELECT project_id, name, sealed_value, revision, updated_at, updated_by
        FROM project_secrets WHERE project_id = ?
        UNION ALL
        SELECT ?, account.name, account.sealed_value, account.revision, account.updated_at, account.updated_by
        FROM account_secrets AS account
        JOIN account_secret_grants AS grants ON grants.name = account.name
        WHERE grants.project_id = ? AND grants.${applicability} = 1
          AND NOT EXISTS (SELECT 1 FROM project_secrets AS project WHERE project.project_id = ? AND project.name = account.name)
      ) ${selection} ORDER BY name
    `, projectId, ACCOUNT_SECRET_SCOPE, projectId, projectId, ...names).toArray();
  }

  private row(projectId: string, name: string): SecretRow | undefined {
    return this.ctx.storage.sql.exec<SecretRow>('SELECT project_id, name, sealed_value, revision, updated_at, updated_by FROM project_secrets WHERE project_id = ? AND name = ?', projectId, name).toArray()[0];
  }

  private rows(projectId: string): SecretRow[] {
    return this.ctx.storage.sql.exec<SecretRow>('SELECT project_id, name, sealed_value, revision, updated_at, updated_by FROM project_secrets WHERE project_id = ? ORDER BY name', projectId).toArray();
  }
}
