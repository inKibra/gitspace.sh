import { credentialProtocolBase64 } from '@gitspace/protocol';
import {
  approverSecretRefusal, inputRefusal, ScriptDeclarationSchema, scriptContentHash, scriptDeclarationRefusal, ScriptNameSchema, scriptOfView, scopeChangeRefusal, scopeRoleRefusal, SCRIPT_SCOPES,
  scriptVersionHash, SCRIPT_DESCRIPTION_MAX, undeclaredVariables, unlockRefusal, widerScope,
  type ApprovedScriptView, type OpenedScriptFile, type ScriptAsk, type ScriptDecider, type ScriptDeclaration, type ScriptResolution, type ScriptReview, type ScriptRunContext, type ScriptRunView,
  type ScriptPrompt, type ScriptScope, type ScriptScopeKind, type ScriptSecretView, type ScriptStanding,
} from '@gitspace/protocol/approved-scripts';
import { filesNamed, type ScriptFileContent } from '@gitspace/protocol/script-files';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import { sponsorApprovalRefusal, sponsorlessRefusal, type SponsorUse } from '@gitspace/protocol/bots';
import { credentialMaterial } from '@gitspace/protocol-environment';
import { RUNTIME_DISPATCH_SHELLS_MAX, RuntimeDispatchSecretsSchema } from '@gitspace/protocol-runtime';
import type { AccountSecretMetadata, AskedSecretState, BotSecret, EffectiveSecretMetadata, ListedAccountSecret, ListedProjectSecret, PersonalSecret, SecretAsk, SecretUses } from '@gitspace/protocol/rpc-contract';
import {
  askRule, botSecretRule, botSecretSubject, entryReaches, legacyRule, namesNoRole, narrowRule, ruleLine, ruleRefusal, ruleAdmits, secretRefusal, secretRuleSubject, SecretRuleSchema, SHELL_MAX_MINUTES, shellMinutes, turnedOn,
  type SecretActor, type SecretNames, type SecretRule, type SecretRuleTarget, type SecretSubject,
} from '@gitspace/protocol/secret-rules';
import { accountObject } from './account-objects.js';
import { ScriptLibrary, type ScriptConversation, type ScriptDecision, type ScriptFileRecord, type ScriptPromptRecord, type ScriptSecretRefusal, type ScriptSecretUse } from './approved-scripts.js';
import { ScriptAskList, type ScriptAskRecord } from './script-asks.js';
import { SecretAskReplies, type SecretAskAnswer, type SecretAskReply } from './secret-ask-replies.js';
import { secretUses, type NamedUse } from './secret-uses.js';
import { SponsorRequests, type SponsorRequestRecord } from './sponsor-requests.js';
import { BudgetedDurableObject } from './storage-quarantine.js';

// These scopes cannot be a valid project id, keeping AES-GCM team/project/personal data distinct. A team secret is
// sealed under `account:`; a person's value for a project's ask under `personal:<principal id>:<project id>` (a project
// id has no colon); a person's saved site login under `login:<principal id>`.
const ACCOUNT_SECRET_SCOPE = 'account:';
const PERSONAL_SECRET_SCOPE = 'personal:';
const LOGIN_SECRET_SCOPE = 'login:';
/** A `secrets` row as `SecretRow`, its `project_id` the scope its value is sealed under. */
const SECRET_COLUMNS = `CASE scope WHEN 'team' THEN '${ACCOUNT_SECRET_SCOPE}' WHEN 'project' THEN scope_id ELSE '${LOGIN_SECRET_SCOPE}' || scope_id END AS project_id,
  name, sealed_value, revision, updated_at, updated_by`;
/** At most this many saved logins are offered for one site and kind, newest first. */
const SITE_LOGINS_MAX = 20;
/** How long an unlock that ended keeps its row (`endedShells`): longer than any command runs. */
const ENDED_KEPT_MS = 86_400_000;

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
/** One delivery's channel: a script's env, an MCP connection's header or env binding (`team`: the connection is the
 * team's, which has no holder), the browser filling a form on `site` (a host, as an autofill rule names it), or a
 * cleared shell of `minutes`. */
export type DeliveryUse =
  | { readonly channel: 'script' }
  | { readonly channel: 'connection'; readonly team: boolean }
  | { readonly channel: 'autofill'; readonly site: string }
  | { readonly channel: 'shell'; readonly minutes: number };
/** One use of a bot's own `sponsor`-delivered secrets: its key (an approved script's run id; a command's or binding's
 * workspace and use), what it is, and the bot's sponsor (null while the bot is blocked). */
export interface SponsoredUse {
  readonly runKey: string;
  readonly use: SponsorUse;
  readonly sponsor: { readonly principalId: string; readonly name: string } | null;
}
/** A use that waits for the sponsor: the requests it waits on (`raised`: opened by this ask) and the sentence. */
export interface SponsorWait {
  readonly requests: readonly { readonly request: SponsorRequestRecord; readonly raised: boolean }[];
  readonly refusal: string;
}
/** One delivered value, with the scope it came from; `login`: the login whose variable `name` is, unlocked by a script. */
export interface DeliveredSecret {
  readonly name: string;
  readonly scope: 'team' | 'project' | 'personal' | 'script';
  readonly value: string;
  readonly login?: string;
}
/** A cleared shell: whose, the secret it holds and where it resolved from, the project, and when it opened and closes. */
export interface SecretShell {
  readonly id: string;
  readonly projectId: string;
  readonly principalId: string;
  readonly name: string;
  /** `script`: a login the approved script `script` unlocked, `name` the login's. */
  readonly scope: 'team' | 'project' | 'personal' | 'script';
  readonly script?: string;
  readonly openedAt: string;
  readonly expiresAt: string;
}

interface ShellRow extends Record<string, SqlStorageValue> {
  id: string;
  project_id: string;
  principal_id: string;
  secret_scope: 'team' | 'project' | 'personal';
  secret_name: string;
  minutes: number;
  opened_at: number;
  expires_at: number;
}

interface LoginRow extends Record<string, SqlStorageValue> {
  id: string;
  project_id: string;
  principal_id: string;
  name: string;
  script_id: string;
  script: string;
  n: number;
  sealed_values: string;
  opened_at: number;
  expires_at: number;
}
/** What a login's values are sealed under, with its id. */
const loginScope = ({ project_id, principal_id }: Pick<LoginRow, 'project_id' | 'principal_id'>): string => `login-of:${principal_id}:${project_id}`;
function loginOf(row: LoginRow): SecretShell {
  return {
    id: row.id, projectId: row.project_id, principalId: row.principal_id, name: row.name, scope: 'script', script: row.script,
    openedAt: new Date(row.opened_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString(),
  };
}

function shellOf(row: ShellRow): SecretShell {
  return {
    id: row.id, projectId: row.project_id, principalId: row.principal_id, name: row.secret_name, scope: row.secret_scope,
    openedAt: new Date(row.opened_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString(),
  };
}

/** One effective secret: a team or project secret, or a principal's own: a person's value for a project's ask (`bound`:
 * the project's rule for it, `narrowed`: theirs) or a bot's own secret (`bound`: its rule). `subject`: the secret its
 * rules are read for. A personal row's `project_id` is its sealing scope. */
type EffectiveRow =
  | { readonly scope: 'team' | 'project'; readonly row: SecretRow }
  | { readonly scope: 'personal'; readonly row: SecretRow; readonly bound: SecretRule; readonly narrowed: SecretRule | null; readonly subject: SecretSubject };

/** A bot's own secret as stored: a `secrets` row with what it unlocks. */
interface BotSecretRow extends SecretRow {
  description: string | null;
}

/** The bot whose own secrets reach `user`'s work, first by name: the user, when they are a bot. */
function ownBot(user: SecretUser | null): string | null {
  return user?.actor.kind === 'bot' ? user.actor.principalId : null;
}

interface AskRow extends Record<string, SqlStorageValue> {
  project_id: string;
  name: string;
  description: string;
  rule_json: string;
  updated_at: string;
  updated_by: string;
  filled: number;
}

/** An ask joined with one person's value for it, null fields while they have not set it. */
interface PersonalAskRow extends Record<string, SqlStorageValue> {
  project_id: string;
  name: string;
  description: string;
  bound_json: string;
  revision: number | null;
  updated_at: string | null;
  rule_json: string | null;
}

interface PersonalValueRow extends Record<string, SqlStorageValue> {
  name: string;
  sealed_value: string;
  revision: number;
  updated_at: string;
  rule_json: string | null;
  bound_json: string;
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

function validateOwner(value: string): string {
  if (!value || value.length > 256) throw new Error('A personal secret names its owner');
  return value;
}

/** The secret name a saved site login with id `credentialId` (a uuid, as the secure-input page names it) is stored
 * under: `SITE_` and the id's hex. */
function siteLoginName(credentialId: string): string {
  return `SITE_${credentialId.replaceAll('-', '').toUpperCase()}`;
}

/** `rule` reaching `grant.projectId` as a grant to it did: with the roles it already names there, else every role in
 * `roleIds`, and with `applies` when the grant turned off its project space or its workspaces. */
function grantedRule(rule: SecretRule, grant: { readonly projectId: string; readonly base: boolean; readonly workspaces: boolean }, roleIds: readonly string[]): SecretRule {
  const current = rule.projectRoles.find((entry) => entry.projectId === grant.projectId);
  const roles = current?.roles ?? [...roleIds];
  const entry = grant.base && grant.workspaces ? { projectId: grant.projectId, roles } : { projectId: grant.projectId, roles, applies: { base: grant.base, workspaces: grant.workspaces } };
  return { ...rule, projectRoles: current ? rule.projectRoles.map((candidate) => candidate === current ? entry : candidate) : [...rule.projectRoles, entry] };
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

async function open(row: Pick<SecretRow, 'project_id' | 'name' | 'sealed_value' | 'revision'>, key: Uint8Array): Promise<string> {
  const sealed = credentialProtocolBase64.decode(row.sealed_value);
  if (sealed.byteLength <= 12) throw new Error('Stored secret is malformed');
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ownedBuffer(sealed.subarray(0, 12)), additionalData: additionalData(row.project_id, row.name, row.revision) }, await cryptoKey(key), ownedBuffer(sealed.subarray(12)));
  return new TextDecoder().decode(plaintext);
}


/** Someone deciding an approved script, as the cloud resolved them in the version's project: their roles there
 * (`decider`), themselves as its secrets' rules read them (`user`), and each bot's sponsor (`sponsors`, by bot; a
 * blocked bot has none), who alone approves a script using that bot's own secret. */
export interface ScriptDeciderContext {
  readonly decider: ScriptDecider;
  readonly user: SecretUser;
  readonly sponsors: Readonly<Record<string, string>>;
}
/** A decision on version `n` for `scope`, by `by`; `people`: names for refusals. */
export interface ScriptDecisionInput {
  readonly scriptId: string;
  readonly n: number;
  readonly scope: ScriptScopeKind;
  readonly projectId?: string;
  readonly projectName: string;
  readonly by: ScriptDeciderContext;
  readonly people: Readonly<Record<string, string>>;
}
/** A project's ask with who asked, who set a value for it (never one) and what others said about having none. */
export interface SecretAskRecord {
  readonly projectId: string;
  readonly name: string;
  readonly description: string;
  readonly rule: SecretRule;
  readonly askedBy: string;
  readonly set: readonly string[];
  readonly replies: readonly SecretAskReply[];
}

export class ProjectSecretsDO extends BudgetedDurableObject {
  private readonly scripts: ScriptLibrary;
  private readonly scriptAsks: ScriptAskList;
  private readonly sponsorRequests: SponsorRequests;
  private readonly askReplies: SecretAskReplies;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.scripts = new ScriptLibrary(ctx.storage);
    this.scriptAsks = new ScriptAskList(ctx.storage);
    this.sponsorRequests = new SponsorRequests(ctx.storage);
    this.askReplies = new SecretAskReplies(ctx.storage.sql);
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
        -- Release 1 of the move to \`secrets\` keeps \`project_secrets\` above and these two as a read-only rollback copy.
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
        -- Team, project and personal secrets (TEAMS-DESIGN §12). \`scope_id\`: '' for the team's, the project id for a
        -- project's, the principal id for a person's or a bot's. A person's saved site login names its \`site\` (an
        -- origin) and the \`site_kind\` of field it fills; other rows have neither. A personal row with no site is a
        -- bot's own secret (TEAMS-DESIGN §10), with what it unlocks in \`description\`, a column added below.
        CREATE TABLE IF NOT EXISTS secrets (
          scope TEXT NOT NULL CHECK (scope IN ('team', 'project', 'personal')),
          scope_id TEXT NOT NULL,
          name TEXT NOT NULL,
          sealed_value TEXT NOT NULL,
          revision INTEGER NOT NULL,
          site TEXT,
          site_kind TEXT,
          updated_at TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          PRIMARY KEY(scope, scope_id, name)
        );
        CREATE INDEX IF NOT EXISTS secrets_site ON secrets(scope_id, site, site_kind) WHERE site IS NOT NULL;
        -- A team or project secret's rule (TEAMS-DESIGN §7, step 7), or a saved site login's. A project secret with none
        -- reads as today's behaviour (\`legacyRule\`); a team secret reaches only the projects its rule names.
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
        -- A value a project asks each holder for (TEAMS-DESIGN §12): what it is, and the project's rule, which bounds
        -- every person's value for it.
        CREATE TABLE IF NOT EXISTS secret_asks (
          project_id TEXT NOT NULL,
          name TEXT NOT NULL,
          description TEXT NOT NULL,
          rule_json TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          PRIMARY KEY(project_id, name)
        );
        -- A person's own value for a project's ask, and their narrowing of the ask's rule (\`rule_json\`; null: the ask's).
        CREATE TABLE IF NOT EXISTS personal_secrets (
          owner_principal TEXT NOT NULL,
          project_id TEXT NOT NULL,
          name TEXT NOT NULL,
          sealed_value TEXT NOT NULL,
          revision INTEGER NOT NULL,
          rule_json TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(owner_principal, project_id, name)
        );
        -- A cleared shell (TEAMS-DESIGN §12): one secret a person unlocked in a project with a passkey, for \`minutes\`
        -- until \`expires_at\`; End now, or their leaving the project, deletes it sooner. \`secret_scope\`: where the
        -- secret resolved from when it opened; each command reads its value again under its rule then.
        CREATE TABLE IF NOT EXISTS secret_unlocks (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          secret_scope TEXT NOT NULL CHECK (secret_scope IN ('team', 'project', 'personal')),
          secret_name TEXT NOT NULL,
          minutes INTEGER NOT NULL,
          opened_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          confirmed_with TEXT
        );
        CREATE INDEX IF NOT EXISTS secret_unlocks_open ON secret_unlocks(project_id, principal_id, expires_at);
        -- Shells of a release that opened them in one workspace, for an hour at most.
        DROP TABLE IF EXISTS secret_shells;
        -- A login an approved script unlocked (\`gitspace unlock\`) for the person it ran as, until \`expires_at\`: its
        -- variables' values, sealed together. Ended as a cleared shell is.
        CREATE TABLE IF NOT EXISTS script_unlocks (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          name TEXT NOT NULL,
          script_id TEXT NOT NULL,
          script TEXT NOT NULL,
          n INTEGER NOT NULL,
          sealed_values TEXT NOT NULL,
          opened_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
      `);
      if (!this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(project_secret_config)').toArray().some((column) => column.name === 'secrets_moved_at')) {
        this.ctx.storage.sql.exec('ALTER TABLE project_secret_config ADD COLUMN secrets_moved_at TEXT');
      }
      if (!this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(secrets)').toArray().some((column) => column.name === 'description')) {
        this.ctx.storage.sql.exec('ALTER TABLE secrets ADD COLUMN description TEXT');
      }
      // Who made an ask, whom an answer goes back to. One made before this column was its last editor's, `updated_by`.
      if (!this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(secret_asks)').toArray().some((column) => column.name === 'asked_by')) {
        this.ctx.storage.sql.exec('ALTER TABLE secret_asks ADD COLUMN asked_by TEXT');
      }
      await this.moveToSecrets();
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
    // An account created in this release has nothing in the old tables to move.
    const at = new Date().toISOString();
    this.ctx.storage.sql.exec('INSERT INTO project_secret_config(id, user_id, vault_key, created_at, secrets_moved_at) VALUES (1, ?, ?, ?, ?)', input.userId, input.vaultKey, at, at);
  }

  /** A project's secrets, each with its rule; `roleIds`: every project role, for the rule of a secret with none. */
  list(projectIdInput: string, roleIds: readonly string[]): ListedProjectSecret[] {
    const projectId = validateProjectId(projectIdInput);
    return this.scopeRows('project', projectId, []).map((row) => ({
      projectId: row.project_id,
      name: row.name,
      revision: row.revision,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      rule: this.ruleView({ scope: 'project', projectId, name: row.name }, roleIds),
    }));
  }

  /** A team or project secret's rule: the stored one, else today's behaviour (`legacyRule`): every project role in
   * `roleIds` in its own project for a project secret, and no project for a team secret. */
  resolveRule(target: SecretRuleTarget, roleIds: readonly string[]): ResolvedRule {
    return this.ruleView(this.requireSecret(target), roleIds);
  }

  /** Stores `rule` for a team or project secret once it parses (`SecretRuleSchema`) and passes the checks every rule
   * passes (`ruleRefusal`), naming only known project roles, and only its own project's for a project secret. A project a
   * team secret is on in with no project role of its own stays on: a page from before such projects leaves them out. */
  setRule(input: { target: SecretRuleTarget; rule: unknown; roleIds: readonly string[]; updatedBy: string }): ResolvedRule {
    const target = this.requireSecret(input.target);
    const parsed = SecretRuleSchema.safeParse(input.rule);
    if (!parsed.success) throw new Error(`The rule for ${target.name} is invalid: ${parsed.error.issues[0]?.message ?? 'unknown field'}`);
    const rule = parsed.data;
    const subject = secretRuleSubject(target);
    // A team secret nobody has limited names no role until it is on somewhere; the rest of its rule can still change.
    const unlimited = target.scope === 'team' && namesNoRole(rule) && namesNoRole(this.ruleView(target, input.roleIds).rule);
    const refused = ruleRefusal(subject, unlimited ? { ...rule, accountRoles: ['owner'] } : rule);
    if (refused) throw new Error(refused);
    if (target.scope === 'project' && rule.projectRoles.some((entry) => entry.projectId !== target.projectId)) throw new Error(`${target.name} is a project secret: its rule names only its own project’s roles`);
    const unknown = rule.projectRoles.flatMap((entry) => entry.roles).find((role) => !input.roleIds.includes(role));
    if (unknown !== undefined) throw new Error(`No project role ${unknown} exists`);
    const left = target.scope === 'team' ? (this.storedRule(subject)?.projectRoles ?? []).filter((entry) => entry.roles.length === 0 && !rule.projectRoles.some((kept) => kept.projectId === entry.projectId)) : [];
    this.writeRule(subject, { ...rule, projectRoles: [...rule.projectRoles, ...left] }, input.updatedBy);
    return this.ruleView(target, input.roleIds);
  }

  /** Of `names`, those a team or project secret's rule gives only while holding the workspace (`whileHolding`), each
   * once, sorted: a team server, which has no holder, can't bind them. A secret with no stored rule never requires it. */
  holdingOnly(names: readonly string[]): string[] {
    const wanted = new Set(names.map(validateSecretName));
    const held = new Set<string>();
    for (const row of this.ctx.storage.sql.exec<{ name: string; rule_json: string }>("SELECT name, rule_json FROM secret_rules WHERE scope IN ('team', 'project')").toArray()) {
      if (wanted.has(row.name) && SecretRuleSchema.parse(JSON.parse(row.rule_json)).whileHolding) held.add(row.name);
    }
    return [...held].sort();
  }

  async put(input: { projectId: string; name: string; value: string; updatedBy: string }): Promise<ProjectSecretMetadata> {
    const projectId = validateProjectId(input.projectId);
    const saved = await this.putSecret({ scope: 'project', scopeId: projectId, name: validateSecretName(input.name), value: input.value, updatedBy: input.updatedBy, site: null });
    return { projectId, name: saved.name, revision: saved.revision, updatedAt: saved.updated_at, updatedBy: saved.updated_by };
  }

  /** Deletes a project secret and its rule. */
  delete(projectIdInput: string, nameInput: string): boolean {
    const projectId = validateProjectId(projectIdInput);
    const name = validateSecretName(nameInput);
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM secret_rules WHERE scope = 'project' AND scope_id = ? AND name = ?", projectId, name);
      return this.ctx.storage.sql.exec("DELETE FROM secrets WHERE scope = 'project' AND scope_id = ? AND name = ? RETURNING name", projectId, name).toArray().length > 0;
    });
  }

  /** The team's secrets with the projects their rules reach and their rules. */
  listAccount(roleIds: readonly string[]): ListedAccountSecret[] {
    // Metadata only: the sealed value is never read for a listing.
    return this.ctx.storage.sql.exec<SecretRow>(`SELECT ${SECRET_COLUMNS} FROM secrets WHERE scope = 'team' ORDER BY name`).toArray()
      .map((row) => ({ ...this.accountMetadata(row), rule: this.ruleView({ scope: 'team', name: row.name }, roleIds) }));
  }

  async putAccount(input: { name: string; value: string; updatedBy: string }): Promise<AccountSecretMetadata> {
    return this.accountMetadata(await this.putSecret({ scope: 'team', scopeId: '', name: validateSecretName(input.name), value: input.value, updatedBy: input.updatedBy, site: null }));
  }

  deleteAccount(nameInput: string): boolean {
    const name = validateSecretName(nameInput);
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM secret_rules WHERE scope = 'team' AND scope_id = '' AND name = ?", name);
      return this.ctx.storage.sql.exec("DELETE FROM secrets WHERE scope = 'team' AND scope_id = '' AND name = ? RETURNING name", name).toArray().length > 0;
    });
  }

  /** Turns a team secret on in `projectId` for its project agent, its workspaces or both, or off there with neither. One
   * nobody has limited is for every role there (`roleIds`: all there are); a limited one stays as limited (`turnedOn`). */
  grantAccount(input: { name: string; projectId: string; projectSpaceEnabled?: boolean; workspacesEnabled?: boolean; roleIds: readonly string[]; updatedBy: string }): AccountSecretMetadata {
    const name = validateSecretName(input.name);
    const projectId = validateProjectId(input.projectId);
    const row = this.accountRow(name);
    if (!row) throw new Error('Team secret does not exist');
    const base = input.projectSpaceEnabled === undefined ? true : input.projectSpaceEnabled;
    const workspaces = input.workspacesEnabled === undefined ? true : input.workspacesEnabled;
    if (typeof base !== 'boolean' || typeof workspaces !== 'boolean') throw new Error('Secret grant applicability must be boolean');
    const subject = secretRuleSubject({ scope: 'team', name });
    const rule = this.storedRule(subject) ?? legacyRule(subject, { roleIds: input.roleIds, grants: [] });
    this.writeRule(subject, turnedOn(rule, projectId, { base, workspaces }, input.roleIds), input.updatedBy);
    return this.accountMetadata(row);
  }

  /** Turns a team secret off in `projectId`. Its rule keeps who may use it there, for when it is turned on again. */
  revokeAccount(input: { name: string; projectId: string; updatedBy: string }): AccountSecretMetadata {
    const name = validateSecretName(input.name);
    const projectId = validateProjectId(input.projectId);
    const row = this.accountRow(name);
    if (!row) throw new Error('Team secret does not exist');
    const subject = secretRuleSubject({ scope: 'team', name });
    const stored = this.storedRule(subject);
    if (stored?.projectRoles.some((entry) => entry.projectId === projectId && entryReaches(entry))) {
      this.writeRule(subject, turnedOn(stored, projectId, { base: false, workspaces: false }, []), input.updatedBy);
    }
    return this.accountMetadata(row);
  }

  /** `owner`'s saved logins for fields of `kind` on `origin`, newest first, for the secure-input page. */
  siteLogins(ownerInput: string, origin: string, kind: string): { credentialId: string; savedAt: string }[] {
    return this.ctx.storage.sql.exec<{ name: string; updated_at: string }>(
      "SELECT name, updated_at FROM secrets WHERE scope = 'personal' AND scope_id = ? AND site = ? AND site_kind = ? ORDER BY updated_at DESC, name LIMIT ?",
      validateOwner(ownerInput), origin, kind, SITE_LOGINS_MAX,
    ).toArray().map((row) => {
      const hex = row.name.slice('SITE_'.length).toLowerCase();
      return { credentialId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`, savedAt: row.updated_at };
    });
  }

  /** Saves a value `owner` typed on the secure-input page as their own secret, used only for fields of `kind` on
   * `origin`, its rule the browser filling it there. Returns its id. */
  async saveSiteLogin(input: { owner: string; origin: string; kind: string; value: string }): Promise<string> {
    const owner = validateOwner(input.owner);
    const credentialId = crypto.randomUUID();
    const name = siteLoginName(credentialId);
    await this.putSecret({ scope: 'personal', scopeId: owner, name, value: input.value, updatedBy: owner, site: { origin: input.origin, kind: input.kind } });
    this.writeRule({ scope: 'personal', scopeId: owner, name, kind: 'secret' },
      { accountRoles: [], projectRoles: [], whileHolding: false, delivery: { kind: 'autofill', origins: [new URL(input.origin).host] }, shellForbidden: false }, owner);
    return credentialId;
  }

  /** `owner`'s saved login `credentialId`, only for the `origin` and `kind` it was saved for; null otherwise. */
  async openSiteLogin(input: { owner: string; credentialId: string; origin: string; kind: string }): Promise<string | null> {
    const config = this.config();
    if (!config) return null;
    const row = this.ctx.storage.sql.exec<SecretRow>(`SELECT ${SECRET_COLUMNS} FROM secrets WHERE scope = 'personal' AND scope_id = ? AND name = ? AND site = ? AND site_kind = ?`,
      validateOwner(input.owner), siteLoginName(input.credentialId), input.origin, input.kind).toArray()[0];
    return row ? open(row, credentialProtocolBase64.decode(config.vault_key)) : null;
  }

  /** What `projectId` asks each holder for, each with how many people set their value. */
  listAsks(projectIdInput: string): SecretAsk[] {
    const projectId = validateProjectId(projectIdInput);
    return this.ctx.storage.sql.exec<AskRow>(`
      SELECT ask.project_id, ask.name, ask.description, ask.rule_json, ask.updated_at, ask.updated_by,
        (SELECT COUNT(*) FROM personal_secrets AS value WHERE value.project_id = ask.project_id AND value.name = ask.name) AS filled
      FROM secret_asks AS ask WHERE ask.project_id = ? ORDER BY ask.name
    `, projectId).toArray().map((row) => ({
      projectId: row.project_id, name: row.name, description: row.description, updatedAt: row.updated_at, updatedBy: row.updated_by, filled: row.filled,
      rule: SecretRuleSchema.parse(JSON.parse(row.rule_json)),
    }));
  }

  /** Adds an ask by `updatedBy` for `holderRoles`, the project roles that may hold a workspace (`askRule`), or changes an
   * ask's description, keeping its rule and who asked. */
  setAsk(input: { projectId: string; name: string; description: string; holderRoles: readonly string[]; updatedBy: string }): SecretAsk {
    const projectId = validateProjectId(input.projectId);
    const name = validateSecretName(input.name);
    const description = input.description.trim();
    if (!description || description.length > 500) throw new Error(`Say what each holder sets as ${name}, in up to 500 characters`);
    const rule = SecretRuleSchema.parse(askRule(projectId, input.holderRoles));
    this.ctx.storage.sql.exec(`
      INSERT INTO secret_asks(project_id, name, description, rule_json, updated_at, updated_by, asked_by) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, name) DO UPDATE SET description = excluded.description, updated_at = excluded.updated_at, updated_by = excluded.updated_by,
        asked_by = COALESCE(secret_asks.asked_by, secret_asks.updated_by)
    `, projectId, name, description, JSON.stringify(rule), new Date().toISOString(), input.updatedBy, input.updatedBy);
    const saved = this.listAsks(projectId).find((ask) => ask.name === name);
    if (!saved) throw new Error(`The ask for ${name} was not saved`);
    return saved;
  }

  /** What `projectIds` ask for, each with who asked, who set theirs and what others said, by principal id. */
  askRecords(projectIds: readonly string[]): SecretAskRecord[] {
    const wanted = JSON.stringify(projectIds);
    const set = this.ctx.storage.sql.exec<{ project_id: string; name: string; owner_principal: string }>('SELECT project_id, name, owner_principal FROM personal_secrets WHERE project_id IN (SELECT value FROM json_each(?))', wanted).toArray();
    const replies = this.askReplies.list(projectIds);
    return this.ctx.storage.sql.exec<{ project_id: string; name: string; description: string; rule_json: string; asked_by: string }>(`
      SELECT project_id, name, description, rule_json, COALESCE(asked_by, updated_by) AS asked_by FROM secret_asks
      WHERE project_id IN (SELECT value FROM json_each(?)) ORDER BY project_id, name
    `, wanted).toArray().map((row) => ({
      projectId: row.project_id, name: row.name, description: row.description, rule: SecretRuleSchema.parse(JSON.parse(row.rule_json)), askedBy: row.asked_by,
      set: set.filter((value) => value.project_id === row.project_id && value.name === row.name).map((value) => value.owner_principal),
      replies: replies.filter((reply) => reply.projectId === row.project_id && reply.name === row.name),
    }));
  }

  /** Records that `owner` has no value for what `projectId` asks as `name` (`SecretAskReplies.tell`). */
  declineAsk(input: { owner: string; projectId: string; name: string; note: string }): void {
    const owner = validateOwner(input.owner);
    const projectId = validateProjectId(input.projectId);
    const name = validateSecretName(input.name);
    const ask = this.personalRows(owner).find((row) => row.project_id === projectId && row.name === name);
    if (ask === undefined) throw new Error(`The project doesn’t ask holders for ${name}`);
    if (ask.revision !== null) throw new Error(`You already added your ${name}`);
    this.askReplies.tell({ projectId, name, principalId: owner, note: input.note });
  }

  /** Answers `principalId` about `projectId`'s ask `name`, as `by` (`SecretAskReplies.answer`). */
  answerAsk(input: { projectId: string; name: string; principalId: string; answer: SecretAskAnswer; by: string }): void {
    this.askReplies.answer({ ...input, projectId: validateProjectId(input.projectId), name: validateSecretName(input.name) });
  }

  /** What uses the team's secrets and those of `projects`: the approved scripts `principals` and `projects` see that a
   * version waits for or stands approved in, and `others`. A bot's script gets the bot's own secret of a name first, so
   * it uses none here by that name. */
  secretUses(input: { projects: readonly string[]; principals: Readonly<Record<string, string>>; others: readonly NamedUse[] }): SecretUses[] {
    const { projects, principals } = input;
    const scripts = this.scripts.list({ projects, principals: Object.keys(principals) }).flatMap((script): NamedUse[] => {
      const live = script.revokedAt === null ? script.versions.filter((version) => version.state === 'approved' || version.state === 'pending') : [];
      const names = [...new Set(live.flatMap((version) => version.manifest.secrets))];
      if (names.length === 0) return [];
      const personal = script.scope === 'personal';
      const own = new Set(personal ? this.botSecretRows(script.scopeId, names).map((row) => row.name) : []);
      return [{
        view: {
          kind: 'script', id: script.id, name: script.name, projectId: script.scope === 'project' ? script.scopeId : null,
          owner: personal ? { principalId: script.scopeId, name: principals[script.scopeId] ?? script.scopeId } : null,
          ranAt: this.scripts.runs(script.id, 1, projects)[0]?.startedAt ?? null,
        },
        names: names.filter((name) => !own.has(name)), projects: script.scope === 'project' ? [script.scopeId] : projects,
      }];
    });
    const byProject = (rows: readonly { project_id: string; name: string }[]) => new Map(projects.map((projectId) => [projectId, new Set(rows.filter((row) => row.project_id === projectId).map((row) => row.name))]));
    const team = this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM secrets WHERE scope = 'team'").toArray().map(({ name }): [string, Set<string>] =>
      [name, new Set((this.storedRule(secretRuleSubject({ scope: 'team', name }))?.projectRoles ?? []).filter(entryReaches).map((entry) => entry.projectId))]);
    return secretUses([...scripts, ...input.others], {
      project: byProject(this.ctx.storage.sql.exec<{ project_id: string; name: string }>("SELECT scope_id AS project_id, name FROM secrets WHERE scope = 'project'").toArray()),
      team: new Map(team),
      asks: byProject(this.ctx.storage.sql.exec<{ project_id: string; name: string }>('SELECT project_id, name FROM secret_asks').toArray()),
    });
  }

  /** Sets the project's rule for what it asks as `name`, once it parses and passes the checks every project secret's
   * rule passes (`ruleRefusal`, its own project's known roles only). It bounds every holder's value from then on: a
   * holder's narrowing that would widen the new rule (`narrowRule`) is dropped in the same transaction, so their value
   * reads the new rule; `cleared` counts those. A narrower one stays. */
  setAskRule(input: { projectId: string; name: string; rule: unknown; roleIds: readonly string[]; updatedBy: string }): { ask: SecretAsk; cleared: number } {
    const projectId = validateProjectId(input.projectId);
    const name = validateSecretName(input.name);
    const parsed = SecretRuleSchema.safeParse(input.rule);
    if (!parsed.success) throw new Error(`The rule for ${name} is invalid: ${parsed.error.issues[0]?.message ?? 'unknown field'}`);
    const rule = parsed.data;
    const refused = ruleRefusal(secretRuleSubject({ scope: 'project', projectId, name }), rule);
    if (refused) throw new Error(refused);
    if (rule.projectRoles.some((entry) => entry.projectId !== projectId)) throw new Error(`${name} is asked by one project: its rule names only that project’s roles`);
    const unknown = rule.projectRoles.flatMap((entry) => entry.roles).find((role) => !input.roleIds.includes(role));
    if (unknown !== undefined) throw new Error(`No project role ${unknown} exists`);
    const names: SecretNames = { person: (id) => id, project: (id) => id, projectRole: (id) => id };
    const cleared = this.ctx.storage.transactionSync(() => {
      const updated = this.ctx.storage.sql.exec('UPDATE secret_asks SET rule_json = ?, updated_at = ?, asked_by = COALESCE(asked_by, updated_by), updated_by = ? WHERE project_id = ? AND name = ? RETURNING name',
        JSON.stringify(rule), new Date().toISOString(), input.updatedBy, projectId, name).toArray();
      if (updated.length === 0) throw new Error(`The project doesn’t ask holders for ${name}`);
      const narrowings = this.ctx.storage.sql.exec<{ owner_principal: string; rule_json: string }>(
        'SELECT owner_principal, rule_json FROM personal_secrets WHERE project_id = ? AND name = ? AND rule_json IS NOT NULL', projectId, name,
      ).toArray().filter((row) => narrowRule(rule, SecretRuleSchema.parse(JSON.parse(row.rule_json)), projectId, names) !== null);
      for (const row of narrowings) this.ctx.storage.sql.exec('UPDATE personal_secrets SET rule_json = NULL WHERE owner_principal = ? AND project_id = ? AND name = ?', row.owner_principal, projectId, name);
      return narrowings.length;
    });
    const ask = this.listAsks(projectId).find((entry) => entry.name === name);
    if (!ask) throw new Error(`The ask for ${name} was not saved`);
    return { ask, cleared };
  }

  /** Removes an ask, every person's value for it and what they said about it. */
  deleteAsk(projectIdInput: string, nameInput: string): boolean {
    const projectId = validateProjectId(projectIdInput);
    const name = validateSecretName(nameInput);
    return this.ctx.storage.transactionSync(() => {
      this.askReplies.forget(projectId, name, null);
      this.ctx.storage.sql.exec('DELETE FROM personal_secrets WHERE project_id = ? AND name = ?', projectId, name);
      return this.ctx.storage.sql.exec('DELETE FROM secret_asks WHERE project_id = ? AND name = ? RETURNING name', projectId, name).toArray().length > 0;
    });
  }

  /** What `projectIds` ask `owner` for, with their own value's metadata (never the value) and rule. */
  listPersonal(ownerInput: string, projectIds: readonly string[]): PersonalSecret[] {
    const visible = new Set(projectIds);
    return this.personalRows(validateOwner(ownerInput)).filter((row) => visible.has(row.project_id)).map((row) => ({
      projectId: row.project_id, name: row.name, description: row.description,
      value: row.revision === null || row.updated_at === null ? null : { revision: row.revision, updatedAt: row.updated_at },
      bound: SecretRuleSchema.parse(JSON.parse(row.bound_json)),
      narrowed: row.rule_json === null ? null : SecretRuleSchema.parse(JSON.parse(row.rule_json)),
    }));
  }

  /** Sets or replaces `owner`'s own value for what `projectId` asks as `name`. Nothing runs between the ask's check and
   * the write, which `blockConcurrencyWhile` keeps alone; a throw inside it would reset the object. */
  async putPersonal(input: { owner: string; projectId: string; name: string; value: string }): Promise<PersonalSecret> {
    const owner = validateOwner(input.owner);
    const projectId = validateProjectId(input.projectId);
    const name = validateSecretName(input.name);
    const value = validateSecretValue(input.value);
    const config = this.config();
    if (!config) throw new Error('Project secrets are not configured');
    if (!this.personalRows(owner).some((row) => row.project_id === projectId && row.name === name)) throw new Error(`The project doesn’t ask holders for ${name}`);
    return this.ctx.blockConcurrencyWhile(async () => {
      const current = this.personalRows(owner).find((row) => row.project_id === projectId && row.name === name);
      const revision = (current?.revision ?? 0) + 1;
      const sealedValue = await seal(value, credentialProtocolBase64.decode(config.vault_key), `${PERSONAL_SECRET_SCOPE}${owner}:${projectId}`, name, revision);
      this.ctx.storage.sql.exec(`
        INSERT INTO personal_secrets(owner_principal, project_id, name, sealed_value, revision, rule_json, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?)
        ON CONFLICT(owner_principal, project_id, name) DO UPDATE SET sealed_value = excluded.sealed_value, revision = excluded.revision, updated_at = excluded.updated_at
      `, owner, projectId, name, sealedValue, revision, new Date().toISOString());
      this.askReplies.forget(projectId, name, owner);
      return this.personalEntry(owner, projectId, name);
    });
  }

  /** Deletes `owner`'s own value for what `projectId` asks as `name`, with their narrowing of its rule. */
  deletePersonal(ownerInput: string, projectIdInput: string, nameInput: string): boolean {
    return this.ctx.storage.sql.exec('DELETE FROM personal_secrets WHERE owner_principal = ? AND project_id = ? AND name = ? RETURNING name',
      validateOwner(ownerInput), validateProjectId(projectIdInput), validateSecretName(nameInput)).toArray().length > 0;
  }

  /** The names of what `owner` stored for themself: their scripts, the values they set for what projects ask, their saved
   * site logins (by site) and, a bot's, its own secrets. Never a value. */
  personalStored(ownerInput: string): { scripts: string[]; secrets: string[] } {
    const owner = validateOwner(ownerInput);
    const { sql } = this.ctx.storage;
    const values = sql.exec<{ name: string }>('SELECT name FROM personal_secrets WHERE owner_principal = ? ORDER BY name, project_id', owner).toArray().map((row) => row.name);
    const own = sql.exec<{ name: string; site: string | null }>("SELECT name, site FROM secrets WHERE scope = 'personal' AND scope_id = ? ORDER BY site, name", owner).toArray()
      .map((row) => row.site === null ? row.name : new URL(row.site).host);
    return { scripts: this.scripts.ownedBy(owner).map((script) => script.name), secrets: [...values, ...own] };
  }

  /** Deletes everything `personalStored` names, for good. Answers how many there were and the scripts' ids, whose open
   * approvals the caller closes. */
  deletePersonalStored(ownerInput: string): { deleted: number; scriptIds: string[] } {
    const owner = validateOwner(ownerInput);
    const { sql } = this.ctx.storage;
    return this.ctx.storage.transactionSync(() => {
      const values = sql.exec('DELETE FROM personal_secrets WHERE owner_principal = ? RETURNING name', owner).toArray().length;
      const own = sql.exec("DELETE FROM secrets WHERE scope = 'personal' AND scope_id = ? RETURNING name", owner).toArray().length;
      sql.exec("DELETE FROM secret_rules WHERE scope = 'personal' AND scope_id = ?", owner);
      const scriptIds = this.scripts.deleteOwnedBy(owner);
      this.scriptAsks.forget(scriptIds);
      return { deleted: values + own + scriptIds.length, scriptIds };
    });
  }

  /** Narrows the ask's rule for `owner`'s own value (`narrowRule`: never wider than the project's), or returns it to
   * the project's rule (`rule` null). `projectName` and `roleNames` name the project and its roles in a refusal. */
  setPersonalRule(input: { owner: string; projectId: string; name: string; rule: unknown; projectName: string; roleNames: Readonly<Record<string, string>> }): PersonalSecret {
    const owner = validateOwner(input.owner);
    const projectId = validateProjectId(input.projectId);
    const name = validateSecretName(input.name);
    const current = this.personalRows(owner).find((row) => row.project_id === projectId && row.name === name);
    if (!current) throw new Error(`The project doesn’t ask holders for ${name}`);
    if (current.revision === null) throw new Error(`Set your ${name} first: its rule narrows your own value`);
    let narrowed: string | null = null;
    if (input.rule !== null) {
      const parsed = SecretRuleSchema.safeParse(input.rule);
      if (!parsed.success) throw new Error(`The rule for ${name} is invalid: ${parsed.error.issues[0]?.message ?? 'unknown field'}`);
      const names: SecretNames = { person: (id) => id, project: (id) => id === projectId ? input.projectName : id, projectRole: (roleId) => input.roleNames[roleId] ?? roleId };
      const refused = ruleRefusal({ scope: 'personal', scopeId: owner, name, kind: 'secret', ownerKind: 'person' }, parsed.data)
        ?? narrowRule(SecretRuleSchema.parse(JSON.parse(current.bound_json)), parsed.data, projectId, names);
      if (refused !== null) throw new Error(refused);
      narrowed = JSON.stringify(parsed.data);
    }
    this.ctx.storage.sql.exec('UPDATE personal_secrets SET rule_json = ? WHERE owner_principal = ? AND project_id = ? AND name = ?', narrowed, owner, projectId, name);
    return this.personalEntry(owner, projectId, name);
  }

  /** What `projectId` asks `owner` for, and whether they set it: not what they were told they don't need, nor what its
   * rule doesn't let their roles (`who`) use. A Worker from before asks followed `who` here sends none. */
  askedStates(projectIdInput: string, ownerInput: string, who?: Pick<SecretActor, 'accountRole' | 'projectRole'>): AskedSecretState[] {
    const projectId = validateProjectId(projectIdInput);
    const owner = validateOwner(ownerInput);
    const excused = new Set(this.askReplies.list([projectId]).filter((reply) => reply.principalId === owner && reply.answer?.kind === 'excused').map((reply) => reply.name));
    return this.personalRows(owner).filter((row) => row.project_id === projectId && !excused.has(row.name) && (who === undefined || ruleAdmits(SecretRuleSchema.parse(JSON.parse(row.bound_json)), projectId, who)))
      .map((row) => ({ name: row.name, description: row.description, filled: row.revision !== null }));
  }

  /** `bot`'s own secrets (TEAMS-DESIGN §10), each with what it unlocks and its rule (stored, else a bot's starting
   * rule: only while holding, only to approved scripts); never a value. */
  listBotSecrets(botInput: string): BotSecret[] {
    const bot = validateOwner(botInput);
    return this.botSecretRows(bot, []).map((row) => this.botSecretOf(bot, row));
  }

  /** Adds `bot`'s own secret `name` with what it unlocks, or replaces its value and what it unlocks, keeping its rule. */
  async putBotSecret(input: { bot: string; name: string; description: string; value: string; updatedBy: string }): Promise<BotSecret> {
    const bot = validateOwner(input.bot);
    const name = validateSecretName(input.name);
    const description = input.description.trim();
    if (!description || description.length > 500) throw new Error(`Say what ${name} unlocks, in up to 500 characters`);
    if (this.secretRow('personal', bot, name) !== undefined && this.botSecretRows(bot, [name]).length === 0) throw new Error(`${name} is a saved site login, not a secret`);
    await this.putSecret({ scope: 'personal', scopeId: bot, name, value: input.value, updatedBy: input.updatedBy, site: null, description });
    return this.botSecret(bot, name);
  }

  /** Deletes `bot`'s own secret `name` and its rule. */
  deleteBotSecret(botInput: string, nameInput: string): boolean {
    const bot = validateOwner(botInput);
    const name = validateSecretName(nameInput);
    return this.ctx.storage.transactionSync(() => {
      const deleted = this.ctx.storage.sql.exec("DELETE FROM secrets WHERE scope = 'personal' AND scope_id = ? AND name = ? AND site IS NULL RETURNING name", bot, name).toArray().length > 0;
      if (deleted) this.ctx.storage.sql.exec("DELETE FROM secret_rules WHERE scope = 'personal' AND scope_id = ? AND name = ?", bot, name);
      return deleted;
    });
  }

  /** Sets the rule of `bot`'s own secret `name` once it parses and a bot's secret may have it (`ruleRefusal`: never a
   * cleared shell). It names no roles: only the bot uses it. */
  setBotSecretRule(input: { bot: string; name: string; rule: unknown; updatedBy: string }): BotSecret {
    const bot = validateOwner(input.bot);
    const name = validateSecretName(input.name);
    if (this.botSecretRows(bot, [name]).length === 0) throw new Error(`No secret ${name} is the bot’s own`);
    const parsed = SecretRuleSchema.safeParse(input.rule);
    if (!parsed.success) throw new Error(`The rule for ${name} is invalid: ${parsed.error.issues[0]?.message ?? 'unknown field'}`);
    if (parsed.data.accountRoles.length > 0 || parsed.data.projectRoles.length > 0) throw new Error(`${name} is the bot’s own: only the bot uses it, so its rule names no roles`);
    const subject = botSecretSubject(bot, name);
    const refused = ruleRefusal(subject, parsed.data);
    if (refused !== null) throw new Error(refused);
    this.writeRule(subject, parsed.data, input.updatedBy);
    return this.botSecret(bot, name);
  }

  /** The secrets that reach `projectId`'s `workspaceId` (null: its project space). With `user`, only those whose rule
   * lets that person's scripts use them there while holding it, their own values for its asks first: what they would
   * see delivered. A bot's own secret that waits for its sponsor's approval of each use is not listed. */
  listEffective(projectIdInput: string, workspaceId: string | null, user: SecretUser | null): EffectiveSecretMetadata[] {
    const projectId = validateProjectId(projectIdInput);
    const rows = this.effectiveRows(projectId, workspaceId, [], user?.actor.principalId ?? null, ownBot(user));
    const listed = user === null ? rows : rows.filter((entry) => !this.sponsored(entry) && this.refusal(entry, projectId, workspaceId, { ...user, actor: { ...user.actor, holding: true } }, { channel: 'script' }) === null);
    return listed.map(({ scope, row }) => ({
      projectId,
      name: row.name,
      revision: row.revision,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      source: scope === 'team' ? 'account' : scope,
    }));
  }

  /** The values of `names` (every effective secret when empty) that reach `projectId`'s `workspaceId` (null: its project
   * space), delivered to `user` through `input.channel`: a bot's own secret of that name when `user` is the bot and
   * names it, else their own value for a project's ask while they hold the workspace, else the project's, else the
   * team's. Each is checked against its rule as it reads now (`secretRefusal`); one refusal refuses the delivery,
   * naming why. `keeper` owns the computer the values go to and isn't `user`: they must pass each rule as well, and a
   * value that is someone's own never goes there. A bot's own `sponsor`-delivered secret also needs its sponsor's
   * approval of this use (`input.sponsored`, asked with `askSponsor`), which this delivery consumes. A name with no
   * secret is left out. */
  async materialize(input: { projectId: string; names: readonly string[]; workspaceId: string | null; user: SecretUser; keeper?: SecretUser; sponsored?: SponsoredUse } & DeliveryUse): Promise<DeliveredSecret[]> {
    const projectId = validateProjectId(input.projectId);
    const names = [...new Set(input.names.map(validateSecretName))];
    const config = this.config();
    if (!config) throw new Error('Project secrets are not configured');
    const rows = this.checkedRows(projectId, input.workspaceId, names, input.user, input);
    if (input.keeper !== undefined) for (const entry of rows) this.checkKeeper(entry, projectId, input.workspaceId, input.user, input.keeper, input);
    const approvals = rows.filter((entry) => this.sponsored(entry)).map(({ row }) => {
      const { sponsored } = input;
      if (sponsored === undefined) throw new Error(`${row.name} reaches this use only once its sponsor approves it with a passkey`);
      if (sponsored.sponsor === null) throw new Error(sponsorlessRefusal(input.user.name, row.name));
      const request = this.sponsorRequests.current(input.user.actor.principalId, row.name, sponsored.runKey);
      const refused = sponsorApprovalRefusal({ request, use: { ownerPrincipal: input.user.actor.principalId, name: row.name, runKey: sponsored.runKey }, sponsor: sponsored.sponsor.name, now: Date.now() });
      if (refused !== null || request === null) throw new Error(refused ?? `${row.name} has no approval for this use`);
      return request.id;
    });
    // The approvals are consumed before any value is opened: the one use each covers is this one.
    for (const id of approvals) this.sponsorRequests.consume(id);
    const key = credentialProtocolBase64.decode(config.vault_key);
    return Promise.all(rows.map(async ({ scope, row }) => ({ name: row.name, scope, value: await open(row, key) })));
  }

  /** Refuses a value on its way to someone else's own computer (`keeperRefusal`). */
  private checkKeeper(entry: EffectiveRow, projectId: string, workspaceId: string | null, user: SecretUser, keeper: SecretUser, use: DeliveryUse): void {
    const refused = this.keeperRefusal(entry, projectId, workspaceId, user, keeper, use);
    if (refused !== null) throw new Error(refused);
  }

  /** Why a value doesn't go to `keeper`'s own computer, or null: its keeper must pass the secret's rule too, and a value
   * that is `user`'s own never goes there. */
  private keeperRefusal(entry: EffectiveRow, projectId: string, workspaceId: string | null, user: SecretUser, keeper: SecretUser, use: DeliveryUse): string | null {
    if (entry.scope === 'personal') return `${entry.row.name} is ${user.name}’s own, so it never goes to ${keeper.name}’s computer`;
    const refused = this.refusal(entry, projectId, workspaceId, keeper, use);
    return refused === null ? null : `${keeper.name}’s computer gets only secrets ${keeper.name} may use. ${refused}`;
  }

  /** Verifies an inbound webhook HMAC-SHA256 signature directly against a project/team secret without ever returning
   * the plaintext secret across DO boundaries. Supports `sha256=<hex>`, Slack `v0=<hex>` (signing `v0:<ts>:<body>`),
   * or raw hex, plus an optional ±5 minute timestamp replay window. */
  async verifyWebhookHmac(input: {
    projectId: string;
    secretName: string;
    payloadBytes: Uint8Array;
    signatureHeader: string | null;
    timestampHeader: string | null;
    now?: number;
  }): Promise<{ ok: true } | { ok: false; reason: string }> {
    const projectId = validateProjectId(input.projectId);
    const name = validateSecretName(input.secretName);
    if (!input.signatureHeader || !input.signatureHeader.trim()) {
      return { ok: false, reason: 'Missing webhook signature header' };
    }
    const config = this.config();
    if (!config) return { ok: false, reason: 'Project secrets are not configured' };
    const row = this.secretRow('project', projectId, name) ?? this.accountRow(name);
    if (!row) return { ok: false, reason: `Webhook signing secret "${name}" not found in project or team secrets` };

    const now = input.now ?? Date.now();
    const REPLAY_WINDOW_MS = 5 * 60 * 1000;
    let signedBytes: Uint8Array = input.payloadBytes;
    const rawSig = input.signatureHeader.trim();
    let hexSig = rawSig;

    if (input.timestampHeader && input.timestampHeader.trim()) {
      const tsRaw = Number(input.timestampHeader.trim());
      if (!Number.isFinite(tsRaw)) return { ok: false, reason: 'Invalid webhook timestamp header' };
      const tsMs = tsRaw > 1e12 ? tsRaw : tsRaw * 1000;
      if (Math.abs(now - tsMs) > REPLAY_WINDOW_MS) {
        return { ok: false, reason: 'Webhook timestamp outside ±5 minute replay window' };
      }
      if (rawSig.startsWith('v0=')) {
        hexSig = rawSig.slice(3);
        const prefix = new TextEncoder().encode(`v0:${input.timestampHeader.trim()}:`);
        const combined = new Uint8Array(prefix.byteLength + input.payloadBytes.byteLength);
        combined.set(prefix, 0);
        combined.set(input.payloadBytes, prefix.byteLength);
        signedBytes = combined;
      } else if (rawSig.startsWith('sha256=')) {
        hexSig = rawSig.slice(7);
      }
    } else if (rawSig.startsWith('sha256=')) {
      hexSig = rawSig.slice(7);
    } else if (rawSig.startsWith('v0=')) {
      hexSig = rawSig.slice(3);
    }

    if (!/^[0-9a-f]{64}$/iu.test(hexSig)) {
      return { ok: false, reason: 'Malformed HMAC-SHA256 hex signature' };
    }
    const sigBytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) sigBytes[i] = Number.parseInt(hexSig.slice(i * 2, i * 2 + 2), 16);

    const vaultKey = credentialProtocolBase64.decode(config.vault_key);
    const secretValue = await open(row, vaultKey);
    const hmacKey = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secretValue),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const valid = await crypto.subtle.verify('HMAC', hmacKey, sigBytes, new Uint8Array(signedBytes));
    return valid ? { ok: true } : { ok: false, reason: 'Invalid HMAC-SHA256 webhook signature' };
  }


  /** Asks the sponsor of bot `user` to approve this use of each of its own `sponsor`-delivered secrets among `names`
   * (`SponsorRequests.ask`), once every rule passes: null when each is approved (or none needs it), else the requests
   * it waits on and why. Throws when the bot is blocked, or a request was denied or expired (told to this use once). */
  askSponsor(input: { projectId: string; names: readonly string[]; workspaceId: string | null; user: SecretUser; sponsored: SponsoredUse } & DeliveryUse): SponsorWait | null {
    const projectId = validateProjectId(input.projectId);
    const names = [...new Set(input.names.map(validateSecretName))];
    const { sponsored, user } = input;
    const asked = this.checkedRows(projectId, input.workspaceId, names, user, input).filter((entry) => this.sponsored(entry)).map(({ row }) => {
      if (sponsored.sponsor === null) throw new Error(sponsorlessRefusal(user.name, row.name));
      const ask = this.sponsorRequests.ask({ ownerPrincipal: user.actor.principalId, name: row.name, projectId, workspaceId: input.workspaceId, runKey: sponsored.runKey, use: sponsored.use });
      const refused = sponsorApprovalRefusal({ request: ask.request, use: { ownerPrincipal: user.actor.principalId, name: row.name, runKey: sponsored.runKey }, sponsor: sponsored.sponsor.name, now: Date.now() });
      if (refused !== null && ask.request.state !== 'open') throw new Error(refused);
      return { ...ask, refused };
    });
    const waiting = asked.filter((entry) => entry.refused !== null);
    const first = waiting[0]?.refused;
    return first ? { requests: waiting.map(({ request, raised }) => ({ request, raised })), refusal: first } : null;
  }

  /** Sponsor request `id`, or null (`SponsorRequests.get`). */
  sponsorRequest(id: string): SponsorRequestRecord | null {
    return this.sponsorRequests.get(id);
  }

  /** The open requests of bots `owners` (`SponsorRequests.open`). */
  openSponsorRequests(owners: readonly string[]): SponsorRequestRecord[] {
    return this.sponsorRequests.open(owners);
  }

  /** Decides sponsor request `id` (`SponsorRequests.decide`). A denial for an approved script's run refuses the run,
   * which then never starts. */
  decideSponsorRequest(input: { id: string; decision: 'approved' | 'denied'; by: string; confirmedWith: string | null; reason: string | null }): SponsorRequestRecord {
    const decided = this.sponsorRequests.decide(input);
    if (decided.state === 'denied' && decided.use.kind === 'script') this.scripts.refuseRun(decided.runKey);
    return decided;
  }

  /** The effective rows of `names` for `user`, each checked against its rule (`refusal`); one refusal throws. */
  private checkedRows(projectId: string, workspaceId: string | null, names: string[], user: SecretUser, use: DeliveryUse): EffectiveRow[] {
    const { actor } = user;
    // A bot's own secret reaches only work that names it, so one waiting for its sponsor never refuses the rest.
    const rows = this.effectiveRows(projectId, workspaceId, names, actor.holding ? actor.principalId : null, names.length > 0 ? ownBot(user) : null);
    for (const entry of rows) {
      const refused = this.refusal(entry, projectId, workspaceId, user, use);
      if (refused !== null) throw new Error(refused);
    }
    return rows;
  }

  /** Whether `entry` is a bot's own secret its sponsor approves each use of. */
  private sponsored(entry: EffectiveRow): boolean {
    return entry.scope === 'personal' && entry.subject.ownerKind === 'bot'
      && [entry.bound, ...(entry.narrowed === null ? [] : [entry.narrowed])].some((rule) => rule.delivery.kind === 'sponsor');
  }

  /** Opens a cleared shell in `projectId` for each of `names` for `user`, who asks in its workspace `workspaceId` (the
   * project's id: its project space), for `minutes`, confirmed with `confirmedWith`: they must hold that workspace, and
   * each secret must reach it and its rule must give them a shell that long (`secretRefusal`). One refusal opens none,
   * naming why. One of theirs already open in the project is renewed: the new one takes its place. */
  unlock(input: { projectId: string; workspaceId: string; names: readonly string[]; minutes: number; user: SecretUser; confirmedWith: string | null }): SecretShell[] {
    const projectId = validateProjectId(input.projectId);
    const names = [...new Set(input.names.map(validateSecretName))];
    const { actor } = input.user;
    if (!actor.holding) throw new Error('You unlock a secret from a workspace you hold: claim this one first');
    const place = input.workspaceId === projectId ? null : input.workspaceId;
    const rows = this.effectiveRows(projectId, place, names, actor.principalId, null);
    for (const name of names) {
      const entry = rows.find((candidate) => candidate.row.name === name);
      if (!entry) throw new Error(`No secret ${name} reaches this workspace`);
      const refused = this.refusal(entry, projectId, place, input.user, { channel: 'shell', minutes: input.minutes });
      if (refused !== null) throw new Error(refused);
    }
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM secret_unlocks WHERE expires_at <= ? OR (project_id = ? AND principal_id = ? AND expires_at > ? AND secret_name IN (SELECT value FROM json_each(?)))',
        now - ENDED_KEPT_MS, projectId, actor.principalId, now, JSON.stringify(names));
      if (this.liveShells(projectId, actor.principalId).length + names.length > RUNTIME_DISPATCH_SHELLS_MAX) throw new Error(`You can keep ${RUNTIME_DISPATCH_SHELLS_MAX} secrets unlocked in a project: end one first`);
      return names.map((name) => {
        const scope = rows.find((candidate) => candidate.row.name === name)?.scope ?? 'project';
        return shellOf(this.ctx.storage.sql.exec<ShellRow>(`
          INSERT INTO secret_unlocks(id, project_id, principal_id, secret_scope, secret_name, minutes, opened_at, expires_at, confirmed_with)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
        `, crypto.randomUUID(), projectId, actor.principalId, scope, name, input.minutes, now, now + input.minutes * 60_000, input.confirmedWith).one());
      });
    });
  }

  /** The secrets `user` may open in a cleared shell in the workspace now, each with the longest shell its rule allows
   * them (the shorter of a project's rule and their narrowing of it, for their own value); none while they don't hold
   * it. */
  shellOffers(projectIdInput: string, workspaceId: string, user: SecretUser): { name: string; scope: 'team' | 'project' | 'personal'; minutes: number }[] {
    const projectId = validateProjectId(projectIdInput);
    if (!user.actor.holding) return [];
    const place = workspaceId === projectId ? null : workspaceId;
    return this.effectiveRows(projectId, place, [], user.actor.principalId, null).flatMap((entry) => {
      if (this.refusal(entry, projectId, place, user, { channel: 'shell', minutes: 1 }) !== null) return [];
      const minutes = Math.min(...this.rulesOf(entry, projectId, user).map((rule) => rule.delivery.kind === 'shell' ? shellMinutes(rule.delivery) : 0));
      return [{ name: entry.row.name, scope: entry.scope, minutes }];
    });
  }

  /** The ids of the cleared shells `principalId` has open in `projectId` now. The values of logins that ended go here, which
   * every command asks. */
  liveShells(projectId: string, principalId: string): string[] {
    this.ctx.storage.sql.exec("UPDATE script_unlocks SET sealed_values = '' WHERE expires_at <= ? AND sealed_values <> ''", Date.now());
    return this.ctx.storage.sql.exec<{ id: string }>('SELECT id FROM secret_unlocks WHERE project_id = ? AND principal_id = ? AND expires_at > ? ORDER BY opened_at, id', projectId, principalId, Date.now())
      .toArray().map((row) => row.id).concat(this.logins(projectId, principalId).map(({ id }) => id));
  }

  /** The cleared shells open in `projectId` now, oldest first. */
  listShells(projectId: string): SecretShell[] {
    return this.ctx.storage.sql.exec<ShellRow>('SELECT * FROM secret_unlocks WHERE project_id = ? AND expires_at > ? ORDER BY opened_at, id', projectId, Date.now()).toArray().map(shellOf)
      .concat(this.logins(projectId).map(loginOf));
  }

  /** Ends `principalId`'s open shell `id` in `projectId`; null when they have no such shell open. Only its person drops
   * a shell. */
  dropShell(input: { projectId: string; principalId: string; id: string }): SecretShell | null {
    // Its row stays for a while, without a login's values: a command that ran with it learns that it ended (`endedShells`).
    const now = Date.now(), given = [now, input.id, input.projectId, input.principalId, now] as const;
    const row = this.ctx.storage.sql.exec<ShellRow>('UPDATE secret_unlocks SET expires_at = ? WHERE id = ? AND project_id = ? AND principal_id = ? AND expires_at > ? RETURNING *', ...given).toArray()[0];
    if (row) return shellOf(row);
    const login = this.ctx.storage.sql.exec<LoginRow>("UPDATE script_unlocks SET expires_at = ?, sealed_values = '' WHERE id = ? AND project_id = ? AND principal_id = ? AND expires_at > ? RETURNING *", ...given).toArray()[0];
    return login ? loginOf(login) : null;
  }

  /** Of `principalId`'s unlocks `ids` in `projectId`: those open now (`live`), and those that ended by time or by their End
   * now, each with when and the script that unlocked a login (null: a passkey did). One they unlocked again before its end,
   * or that ended with their leaving, is in neither. */
  endedShells(input: { projectId: string; principalId: string; ids: readonly string[] }): { live: string[]; ended: { id: string; name: string; endedAt: string; script: string | null }[] } {
    const ids = JSON.stringify(input.ids), now = Date.now();
    const rows = this.ctx.storage.sql.exec<{ id: string; name: string; script: string | null; expires_at: number }>(`
      SELECT id, secret_name AS name, NULL AS script, expires_at FROM secret_unlocks WHERE project_id = ?1 AND principal_id = ?2 AND id IN (SELECT value FROM json_each(?3))
      UNION ALL SELECT id, name, script, expires_at FROM script_unlocks WHERE project_id = ?1 AND principal_id = ?2 AND id IN (SELECT value FROM json_each(?3)) ORDER BY expires_at
    `, input.projectId, input.principalId, ids).toArray();
    return {
      live: rows.filter((row) => row.expires_at > now).map((row) => row.id),
      ended: rows.filter((row) => row.expires_at <= now).map((row) => ({ id: row.id, name: row.name, endedAt: new Date(row.expires_at).toISOString(), script: row.script })),
    };
  }

  /** Ends every shell `principalId` has open in `projectId` (null: in any project), as when they leave it. Answers the
   * shells it ended. */
  closeShells(input: { principalId: string; projectId: string | null }): SecretShell[] {
    const given = [input.principalId, input.projectId, input.projectId, Date.now()] as const;
    return this.ctx.storage.sql.exec<ShellRow>('DELETE FROM secret_unlocks WHERE principal_id = ? AND (? IS NULL OR project_id = ?) AND expires_at > ? RETURNING *', ...given).toArray().map(shellOf)
      .concat(this.ctx.storage.sql.exec<LoginRow>('DELETE FROM script_unlocks WHERE principal_id = ? AND (? IS NULL OR project_id = ?) AND expires_at > ? RETURNING *', ...given).toArray().map(loginOf));
  }

  /** Whether each of `user`'s cleared shells open in `projectId` reaches their commands in its workspace `workspaceId`
   * now: `refused` says why one doesn't, null when it does. `keeper` is as in `materialize`: whose computer the values
   * go to, when that is not `user`. */
  shellsReach(input: { projectId: string; workspaceId: string; user: SecretUser; keeper?: SecretUser }): { id: string; name: string; refused: string | null }[] {
    const projectId = validateProjectId(input.projectId);
    return this.ctx.storage.sql.exec<ShellRow>('SELECT * FROM secret_unlocks WHERE project_id = ? AND principal_id = ? AND expires_at > ? ORDER BY opened_at, id', projectId, input.user.actor.principalId, Date.now())
      .toArray().map((shell) => {
        const found = this.shellEntry(shell, input);
        return { id: shell.id, name: shell.secret_name, refused: typeof found === 'string' ? found : null };
      }).concat(this.logins(projectId, input.user.actor.principalId).map((login) => ({ id: login.id, name: login.name, refused: this.loginRefusal(login, input) })));
  }

  /** The stored secret of `shell` as it reaches a command of its person, `user`, or why it doesn't: they must hold the
   * workspace, and the secret must resolve from where it opened and pass its rule for a shell of its minutes as the rule
   * reads now (opened from a browser with a passkey), for `keeper` too. */
  private shellEntry(shell: ShellRow, input: { projectId: string; workspaceId: string; user: SecretUser; keeper?: SecretUser }): EffectiveRow | string {
    const name = shell.secret_name, place = input.workspaceId === input.projectId ? null : input.workspaceId;
    const user: SecretUser = { ...input.user, actor: { ...input.user.actor, device: 'browser' } };
    if (!user.actor.holding) return `${user.name} doesn’t hold this workspace`;
    const entry = this.effectiveRows(input.projectId, place, [name], user.actor.principalId, null).find((candidate) => candidate.scope === shell.secret_scope);
    if (!entry) return `${name} no longer reaches this workspace as the ${shell.secret_scope} secret that was unlocked`;
    const use: DeliveryUse = { channel: 'shell', minutes: shell.minutes };
    const refused = this.refusal(entry, input.projectId, place, user, use)
      ?? (input.keeper === undefined ? null : this.keeperRefusal(entry, input.projectId, place, user, { ...input.keeper, actor: { ...input.keeper.actor, device: 'browser' } }, use));
    return refused ?? entry;
  }

  /** The values of a command's cleared shells `ids` in `projectId`'s workspace `workspaceId`, for `user`, the person
   * whose shells they are. One that ended since the command was sent, is another person's or project's, or doesn't reach
   * the workspace now (`shellsReach`), is left out. */
  async shellValues(input: { projectId: string; workspaceId: string; ids: readonly string[]; user: SecretUser; keeper?: SecretUser }): Promise<DeliveredSecret[]> {
    const projectId = validateProjectId(input.projectId);
    const config = this.config();
    if (!config) throw new Error('Project secrets are not configured');
    const key = credentialProtocolBase64.decode(config.vault_key);
    const delivered: DeliveredSecret[] = [];
    for (const id of input.ids) {
      const shell = this.ctx.storage.sql.exec<ShellRow>('SELECT * FROM secret_unlocks WHERE id = ? AND project_id = ? AND principal_id = ? AND expires_at > ?', id, projectId, input.user.actor.principalId, Date.now()).toArray()[0];
      const entry = shell === undefined ? null : this.shellEntry(shell, input);
      if (entry !== null && typeof entry !== 'string') delivered.push({ name: entry.row.name, scope: entry.scope, value: await open(entry.row, key) });
    }
    for (const login of this.logins(projectId, input.user.actor.principalId)) {
      if (!input.ids.includes(login.id) || this.loginRefusal(login, input) !== null) continue;
      const values = RuntimeDispatchSecretsSchema.parse(JSON.parse(await open({ project_id: loginScope(login), name: login.id, sealed_value: login.sealed_values, revision: 1 }, key)));
      for (const [name, value] of Object.entries(values)) delivered.push({ name, scope: 'script', value, login: login.name });
    }
    return delivered;
  }

  // ── Logins an approved script unlocked (TEAMS-DESIGN §12): kept, listed, reached and ended as the unlocks above ──

  /** The logins open in `projectId` now, oldest first; `principalId`'s alone when given. */
  private logins(projectId: string, principalId: string | null = null): LoginRow[] {
    return this.ctx.storage.sql.exec<LoginRow>('SELECT * FROM script_unlocks WHERE project_id = ? AND (? IS NULL OR principal_id = ?) AND expires_at > ? ORDER BY opened_at, id', projectId, principalId, principalId, Date.now()).toArray();
  }

  /** Why `login` doesn't reach a command of its person, `user`, or null: they must hold the workspace, its script's version
   * must still be approved, and it is their own, so it never goes to somebody else's computer (`keeper`). */
  private loginRefusal(login: LoginRow, { user, keeper }: { user: SecretUser; keeper?: SecretUser }): string | null {
    if (!user.actor.holding) return `${user.name} doesn’t hold this workspace`;
    const script = this.scripts.get(login.script_id);
    if (script === null || script.revokedAt !== null || script.versions.find((version) => version.n === login.n)?.state !== 'approved') return `${login.script} v${login.n}, which unlocked it, was stopped`;
    return keeper === undefined ? null : `${login.name} is ${user.name}’s own, so it never goes to ${keeper.name}’s computer`;
  }

  /** Keeps login `name` for `user`, the person run `runId` runs as, in place of the one of that name they had: until
   * `expiresAt`, 12 hours at most (`SHELL_MAX_MINUTES`). The run was sent as `attemptId` to this project's workspace and
   * runs a version still approved (`runVersion`) that declares `name` with exactly the variables of `values`; `user`
   * holds the workspace, and answered something in that very run (`answeredIn`), or signed in on a page it opened
   * (`signedIn`). Throws naming the first that fails, never a value. */
  async unlockFromRun(input: { runId: string; attemptId: string; projectId: string; workspaceId: string; name: string; values: Readonly<Record<string, string>>; expiresAt: string; user: SecretUser; signedIn: boolean }): Promise<{ script: string; expiresAt: string; minutes: number }> {
    const projectId = validateProjectId(input.projectId), { user, name } = input, { principalId } = user.actor;
    const config = this.config();
    if (!config) throw new Error('Project secrets are not configured');
    const id = crypto.randomUUID();
    const sealed = await seal(JSON.stringify(input.values), credentialProtocolBase64.decode(config.vault_key), loginScope({ project_id: projectId, principal_id: principalId }), id, 1);
    return this.ctx.storage.transactionSync(() => {
      if (user.actor.kind !== 'person' || user.actor.accountRole === null) throw new Error(`${user.name} is no person of this team, so ${name} isn’t unlocked`);
      if (!user.actor.holding) throw new Error(`${user.name} doesn’t hold this workspace, so ${name} isn’t unlocked`);
      const version = this.scripts.runVersion({ runId: input.runId, attemptId: input.attemptId, projectId, workspaceId: input.workspaceId, principalId, holding: true });
      const run = this.scripts.run(input.runId), unlock = version.unlocks.find((entry) => entry.name === name);
      if (run === null || run.principalId !== principalId) throw new Error(`${version.name} doesn’t run as ${user.name}`);
      if (unlock === undefined) throw new Error(`${version.name} v${version.n} doesn’t say it unlocks ${name}`);
      const given = Object.keys(input.values);
      if (given.length !== unlock.variables.length || !unlock.variables.every((variable) => given.includes(variable))) throw new Error(`${version.name} v${version.n} unlocks ${name} with ${unlock.variables.join(', ')}, no more and no less`);
      if (!input.signedIn && !this.scripts.answeredIn(run.runId, principalId)) throw new Error(`${name} isn’t unlocked: ${user.name} answered nothing in this run, and only their own answer unlocks it`);
      const now = Date.now(), ends = Math.min(Date.parse(input.expiresAt), now + SHELL_MAX_MINUTES * 60_000);
      if (ends <= now) throw new Error(`${name} has ended already`);
      this.ctx.storage.sql.exec('DELETE FROM script_unlocks WHERE expires_at <= ? OR (project_id = ? AND principal_id = ? AND name = ? AND expires_at > ?)', now - ENDED_KEPT_MS, projectId, principalId, name, now);
      if (this.liveShells(projectId, principalId).length >= RUNTIME_DISPATCH_SHELLS_MAX) throw new Error(`You can keep ${RUNTIME_DISPATCH_SHELLS_MAX} secrets unlocked in a project: end one first`);
      this.ctx.storage.sql.exec('INSERT INTO script_unlocks(id, project_id, principal_id, name, script_id, script, n, sealed_values, opened_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id, projectId, principalId, name, run.scriptId, version.name, version.n, sealed, now, ends);
      return { script: version.name, expiresAt: new Date(ends).toISOString(), minutes: Math.ceil((ends - now) / 60_000) };
    });
  }

  // ── The approved-script library (TEAMS-DESIGN §14): its decisions check secrets here, as delivery does ──

  /** Saves a submitted version as pending (`ScriptLibrary.submit`) once it parses, reads no variable it doesn't
   * declare, holds no credential, and each secret it names is set for `projectId` (by the project, the team or as an
   * ask). `projectName` names the project in a refusal. `files`: the files of the working copy it runs, which its hash
   * covers; absent from an object still on the former release. */
  async submitScript(input: {
    name: string; description: string; declaration: unknown; scope: ScriptScopeKind; submittedBy: string; submittedVia: string | null;
    projectId: string; projectName: string; workspaceId: string | null; conversationId: string | null; files?: readonly ScriptFileContent[];
  }): Promise<{ scriptId: string; n: number; state: 'pending' | 'approved' }> {
    const projectId = validateProjectId(input.projectId);
    const name = ScriptNameSchema.safeParse(input.name);
    if (!name.success) throw new Error(name.error.issues[0]?.message ?? 'The script’s name is invalid');
    const description = input.description.trim();
    if (description.length === 0 || description.length > SCRIPT_DESCRIPTION_MAX) throw new Error(`Describe the script in 1–${SCRIPT_DESCRIPTION_MAX} characters`);
    const declaration = this.scriptDeclaration(input.declaration);
    const asksNobody = unlockRefusal(name.data, declaration.manifest);
    if (asksNobody !== null) throw new Error(asksNobody);
    // A bot submitting may name its own secrets; a person has none of that kind.
    const missing = declaration.manifest.secrets.find((secret) => this.effectiveRows(projectId, input.workspaceId, [secret], null, input.submittedBy).length === 0 && this.askRule(projectId, secret) === null);
    if (missing !== undefined) throw new Error(`No secret ${missing} is set for ${input.projectName}`);
    const secretFile = input.files?.find((file) => credentialMaterial.test(file.text));
    if (secretFile !== undefined) throw new Error(`${secretFile.path}, which the script runs, holds what looks like a credential: name it as a secret instead`);
    const [contentHash, versionHash] = await Promise.all([scriptContentHash(declaration.body), scriptVersionHash(declaration, input.files)]);
    return this.scripts.submit({
      name: name.data, description, body: declaration.body, manifest: declaration.manifest, contentHash, versionHash, scope: input.scope, files: input.files ?? null,
      submittedBy: input.submittedBy, submittedVia: input.submittedVia, projectId, workspaceId: input.workspaceId, conversationId: input.conversationId,
    });
  }

  script(scriptId: string): ApprovedScriptView | null {
    return this.scripts.get(scriptId);
  }

  /** The files version `n` runs (`ScriptLibrary.files`), which its machine checks before a run. */
  scriptFiles(scriptId: string, n: number): ScriptFileRecord[] | null {
    return this.scripts.files(scriptId, n);
  }

  /** The files version `n` runs as `principalId` sees them (`ScriptStandingSchema`). */
  scriptFilesFor(input: { scriptId: string; n: number; principalId: string }): Pick<ScriptStanding, 'files' | 'unkept'> {
    const script = this.requireScript(input.scriptId);
    const version = script.versions.find((entry) => entry.n === input.n);
    const files = this.scripts.files(input.scriptId, input.n);
    if (files === null) return { files: null, unkept: version === undefined ? [] : filesNamed(version.body, version.manifest.inputs) };
    const opened = new Set(this.scripts.opened(input.scriptId, input.n, input.principalId));
    const inUse = script.versions.find((entry) => entry.state === 'approved' && entry.n < input.n);
    const before = inUse === undefined ? null : this.scripts.files(input.scriptId, inUse.n);
    return { unkept: [], files: files.map((file) => {
      const was = before?.find((entry) => entry.path === file.path);
      return { ...file, opened: opened.has(file.path), change: before === null ? null : was === undefined ? 'new' : was.hash === file.hash ? 'same' : 'changed' };
    }) };
  }

  /** What file `path` of version `n` holds, once it is recorded that `principalId` opened it (`ScriptLibrary.openFile`). */
  openScriptFile(input: { scriptId: string; n: number; path: string; principalId: string }): OpenedScriptFile {
    return this.scripts.openFile(input);
  }

  /** The live requests `principalId` sent or got (`ScriptAskList`). */
  scriptAsksOf(principalId: string): ScriptAskRecord[] {
    return this.scriptAsks.of(principalId);
  }

  /** The live requests about script `scriptId`. */
  scriptAsksAbout(scriptId: string): ScriptAskRecord[] {
    return this.scriptAsks.about(scriptId);
  }

  /** Records what `by` asks `to` about waiting version `n`. Someone who could approve it for a scope asks for a check or
   * for a value it names; someone who can't get on with it (`scriptStuck`) asks for a value, or for help from those who
   * could approve it (`candidates`). `colleagues`: who is in the version's project. */
  askAboutScript(input: { scriptId: string; n: number; kind: ScriptAsk['kind']; about: string | null; to: readonly string[]; note: string | null; by: ScriptDeciderContext; candidates: readonly ScriptDeciderContext[]; colleagues: readonly string[]; people: Readonly<Record<string, string>> }): ScriptAskRecord {
    const { by, people } = input;
    const script = this.requireScript(input.scriptId);
    const version = script.versions.find((entry) => entry.n === input.n);
    if (version === undefined || version.state !== 'pending') throw new Error(`${script.name} v${input.n} isn’t waiting for approval`);
    const from = by.decider.principalId;
    const could = this.scriptReview({ scriptId: script.id, n: version.n, by, people }).scopes.some((scope) => scope.refusal === null);
    const stuck = this.scriptStuck({ scriptId: script.id, n: version.n, by, candidates: input.candidates, people });
    if (input.kind === 'check' && !could) throw new Error('Only someone who could approve the script asks a colleague to check it');
    if (input.kind === 'help' && stuck === null) throw new Error(could ? 'You can approve this script yourself' : 'Only someone whose agent waits for the script, or whom only a secret keeps from approving it, asks for help with it');
    if (input.kind === 'value') {
      if (!could && stuck === null) throw new Error('Only someone who could approve the script, or whose agent waits for it, asks for a value it needs');
      if (input.about === null || ![...version.manifest.secrets, ...version.manifest.prompts.map((prompt) => prompt.name)].includes(input.about)) throw new Error(`${script.name} v${version.n} asks for no value ${input.about ?? ''}`.trimEnd());
    }
    const allowed = input.kind === 'help' ? stuck?.helpers ?? [] : input.colleagues;
    const outside = input.to.find((principalId) => principalId === from || !allowed.includes(principalId));
    if (outside !== undefined) throw new Error(outside === from ? 'Ask somebody else' : `${people[outside] ?? outside} ${input.kind === 'help' ? `can’t approve ${script.name}` : `isn’t in ${by.user.projectName}`}`);
    this.scriptAsks.ask({ scriptId: script.id, n: version.n, versionHash: version.versionHash, kind: input.kind, about: input.kind === 'value' ? input.about : null, from, to: [...new Set(input.to)], note: input.note });
    const asked = this.scriptAsks.about(script.id).find((ask) => ask.from === from && ask.kind === input.kind);
    if (asked === undefined) throw new Error('The request was not kept');
    return asked;
  }

  /** Answers a request (`ScriptAskList.answer`); a no says why, and a value where it is. */
  answerScriptAsk(input: { askId: string; by: string; answer: 'yes' | 'no'; note: string | null }): ScriptAskRecord {
    const ask = this.scriptAsks.of(input.by).find((entry) => entry.id === input.askId);
    if (input.note === null && (input.answer === 'no' || ask?.kind === 'value')) throw new Error('Say why, or where to get it: whoever asked reads this');
    if (ask?.kind === 'help' && input.answer === 'yes') throw new Error('Approve the script to help with it, or say no');
    return this.scriptAsks.answer(input);
  }

  /** Why `by` can't get on with waiting version `n`, and who of `candidates` could approve it: their own agent waits for
   * it (`personalFor`), or their role decides it and only a secret refuses them. Null when neither is so, it waits no
   * longer, or they could approve it for some scope. With nobody
   * able to use every secret it needs, the helpers are those whose role decides it. */
  scriptStuck(input: { scriptId: string; n: number; by: ScriptDeciderContext; candidates: readonly ScriptDeciderContext[]; people: Readonly<Record<string, string>> }): { why: string; helpers: string[] } | null {
    const { by, people } = input;
    const script = this.scripts.get(input.scriptId);
    const version = script?.versions.find((entry) => entry.n === input.n);
    if (script === null || version === undefined || version.state !== 'pending') return null;
    const { scopes, secrets } = this.scriptReview({ scriptId: input.scriptId, n: input.n, by, people });
    if (scopes.some((scope) => scope.refusal === null) || (by.decider.personalFor === null && !scopes.some((scope) => scope.secretBlock))) return null;
    const scope = version.requestedScope === 'team' ? 'team' : 'project';
    const { projectName, roleNames, actor } = by.user;
    const others = input.candidates.filter((candidate) => candidate.decider.principalId !== by.decider.principalId);
    const able = this.scriptApprovers({ scriptId: input.scriptId, n: input.n, scope, projectName, candidates: others, people });
    const refused = secrets.find((secret) => secret.refusal !== null);
    const role = actor.projectRole === null ? null : roleNames[actor.projectRole] ?? actor.projectRole;
    return {
      why: refused === undefined ? `needs ${scope === 'team' ? 'an Owner or Admin' : 'a Lead, an Owner or an Admin'} to approve this script`
        : refused.rule === null ? `needs ${refused.name}, which isn’t set in ${projectName}` : `needs ${refused.name}, which ${role === null ? 'you' : `${role}s`} can’t use`,
      helpers: able.length > 0 ? able : others.filter((candidate) => scopeRoleRefusal(candidate.decider, scope, projectName) === null).map((candidate) => candidate.decider.principalId),
    };
  }

  /** Of `entries`, approved scripts, those `by` (resolved in each one's project) couldn't run there: a secret it needs
   * refuses them. */
  scriptsBlocked(input: { entries: readonly { scriptId: string; by: ScriptDeciderContext }[]; people: Readonly<Record<string, string>> }): string[] {
    return input.entries.flatMap(({ scriptId, by }) => {
      const version = this.scripts.get(scriptId)?.versions.find((entry) => entry.state === 'approved');
      if (version === undefined || version.manifest.secrets.length === 0) return [];
      const { projectId, workspaceId, submittedBy } = version;
      return this.approverRefusal(by, input.people)({ secrets: version.manifest.secrets, projectId, workspaceId, submittedBy }) === null ? [] : [scriptId];
    });
  }

  /** The scripts `visible` reaches (`ScriptLibrary.list`). */
  scriptList(visible: { projects: readonly string[] | null; principals: readonly string[] }): ApprovedScriptView[] {
    return this.scripts.list(visible);
  }

  /** The script and version `name` resolves to for a run in `context` (`ScriptLibrary.resolve`). */
  resolveScript(context: ScriptRunContext, request: { name: string; scope?: ScriptScopeKind; version?: number }): ScriptResolution {
    return this.scripts.resolve(context, request);
  }

  /** Records a run of the version `resolveScript` picked, sent as `attemptId` to `machineId` (`ScriptLibrary.startRun`),
   * once it is still approved and its script not revoked, `inputs` fit what it declares (`inputRefusal`), and a version
   * that uses secrets has a person to use them as (`principalId`; null for a turn no person started and no automation
   * enabler, Q-V16). Answers the run with the body to send and the prompts it declares (whose machine must relay them,
   * `SCRIPT_PROMPTS_FEATURE`, which the caller checks). */
  startScriptRun(input: {
    scriptId: string; n: number; inputs: Readonly<Record<string, string>>; attemptId: string; projectId: string; workspaceId: string;
    principalId: string | null; machineId: string;
  }): { run: ScriptRunView; name: string; body: string; prompts: ScriptPrompt[] } {
    const script = this.requireScript(input.scriptId);
    const version = script.versions.find((entry) => entry.n === input.n);
    if (script.revokedAt !== null) throw new Error(`${script.name} was revoked`);
    if (version === undefined || version.state !== 'approved') throw new Error(`${script.name} v${input.n} isn’t approved`);
    const refused = inputRefusal(version.manifest.inputs, input.inputs);
    if (refused !== null) throw new Error(`${script.name} v${version.n} did not run: ${refused}`);
    if (input.principalId === null && version.manifest.secrets.length > 0) {
      throw new Error(`${script.name} uses ${version.manifest.secrets.join(', ')}, and no person started this turn: a script with secrets runs only as a person (an automation’s, the one who enabled it)`);
    }
    const run = this.scripts.startRun({
      scriptId: script.id, n: version.n, contentHash: version.contentHash, projectId: validateProjectId(input.projectId), workspaceId: input.workspaceId,
      attemptId: input.attemptId, principalId: input.principalId ?? SYSTEM_ACTOR, machineId: input.machineId, inputs: input.inputs,
    });
    return { run, name: script.name, body: version.body, prompts: version.manifest.prompts };
  }

  /** Holds a run not yet sent while its bot's sponsor decides (`ScriptLibrary.holdRun`). */
  holdScriptRun(runId: string): void {
    this.scripts.holdRun(runId);
  }

  /** Refuses a run before it started (`ScriptLibrary.refuseRun`). */
  refuseScriptRun(runId: string): void {
    this.scripts.refuseRun(runId);
  }

  /** Run `runId` waiting for its sponsor, run again by name (`ScriptLibrary.waitingRun`), with the secrets its version
   * needs. */
  waitingScriptRun(input: { runId: string; name: string; projectId: string; workspaceId: string; principalId: string | null }): { run: ScriptRunView; secrets: readonly string[] } {
    const run = this.scripts.waitingRun(input);
    const version = this.requireScript(run.scriptId).versions.find((entry) => entry.n === run.n);
    return { run, secrets: version?.manifest.secrets ?? [] };
  }

  /** Starts waiting run `runId`, sent as `attemptId` to `machineId`, once its version is still approved and its script
   * not revoked (`ScriptLibrary.resumeRun`). Answers as `startScriptRun` does. */
  resumeScriptRun(input: { runId: string; attemptId: string; machineId: string }): { run: ScriptRunView; name: string; body: string; prompts: ScriptPrompt[] } {
    const waiting = this.scripts.run(input.runId);
    if (waiting === null) throw new Error(`No run ${input.runId}`);
    const script = this.requireScript(waiting.scriptId);
    const version = script.versions.find((entry) => entry.n === waiting.n);
    if (script.revokedAt !== null) throw new Error(`${script.name} was revoked`);
    if (version === undefined || version.state !== 'approved' || version.contentHash !== waiting.contentHash) throw new Error(`${script.name} v${waiting.n} isn’t approved`);
    const run = this.scripts.resumeRun(input);
    return { run, name: script.name, body: version.body, prompts: version.manifest.prompts };
  }

  /** Ends run `runId` with its machine's exit code, or as failed (`ScriptLibrary.endRun`). */
  endScriptRun(runId: string, exitCode: number | null): ScriptRunView | null {
    return this.scripts.endRun(runId, exitCode);
  }

  /** Step `step` of run `runId` asks a declared prompt, pausing the run (`ScriptLibrary.askPrompt`). */
  askScriptPrompt(input: { runId: string; attemptId: string; projectId: string; workspaceId: string; step: number; name: string; requestId: string; token: string }): ScriptPromptRecord {
    return this.scripts.askPrompt(input);
  }

  /** Step `step` of run `runId`, or null (`ScriptLibrary.prompt`). */
  scriptPrompt(runId: string, step: number): ScriptPromptRecord | null {
    return this.scripts.prompt(runId, step);
  }

  /** `principalId` opened the page of an open step (`ScriptLibrary.promptOpened`). */
  scriptPromptOpened(runId: string, step: number, principalId: string): void {
    this.scripts.promptOpened(runId, step, principalId);
  }

  /** Settles an open step of a run's prompts (`ScriptLibrary.settlePrompt`); null when it was not open. */
  settleScriptPrompt(input: { runId: string; step: number; state: 'answered' | 'done' | 'declined' | 'expired'; by: string | null; reason: string | null }): ScriptPromptRecord | null {
    return this.scripts.settlePrompt(input);
  }

  /** Closes an ended run's open prompt steps (`ScriptLibrary.closePrompts`). */
  closeScriptPrompts(runId: string): ScriptPromptRecord[] {
    return this.scripts.closePrompts(runId);
  }

  /** A script's runs in `projects` (every project's when null), newest first, at most `limit`: its usage history. */
  scriptRuns(scriptId: string, limit: number, projects: readonly string[] | null): ScriptRunView[] {
    return this.scripts.runs(scriptId, limit, projects);
  }

  /** The values of run `runId`'s secrets for its machine's pull, by the attempt it was sent as (approvals map §4f.3):
   * the run's version must still be approved and its script visible to the run's person (`ScriptLibrary.runVersion`),
   * then each secret its manifest names is delivered to `user` through the `script` channel (`materialize`, each
   * checked against its rule as it reads now in the run's own project, Q-V11; a workspace id equal to the project's is
   * its project space). `user`: null for a run no person's; such a run's version uses no secret. `keeper`: as in
   * `materialize`. */
  async scriptRunValues(input: { runId: string; attemptId: string; projectId: string; workspaceId: string; user: SecretUser | null; keeper?: SecretUser; sponsor: SponsoredUse['sponsor'] }): Promise<{ name: string; n: number; delivered: DeliveredSecret[] }> {
    const version = this.scripts.runVersion({
      runId: input.runId, attemptId: input.attemptId, projectId: input.projectId, workspaceId: input.workspaceId,
      principalId: input.user?.actor.principalId ?? null, holding: input.user?.actor.holding ?? false,
    });
    if (version.secrets.length === 0) return { name: version.name, n: version.n, delivered: [] };
    if (input.user === null) throw new Error(`${version.name} uses secrets, and its run is no person’s`);
    const place = input.workspaceId === input.projectId ? null : input.workspaceId;
    const sponsored: SponsoredUse = { runKey: input.runId, use: { kind: 'script', label: `${version.name} v${version.n}` }, sponsor: input.sponsor };
    const delivered = await this.materialize({ projectId: input.projectId, names: version.secrets, workspaceId: place, user: input.user, ...(input.keeper === undefined ? {} : { keeper: input.keeper }), sponsored, channel: 'script' });
    return { name: version.name, n: version.n, delivered };
  }

  /** Of run `runId`'s secrets, the first that `user` may not use in a script there, and whose rule refuses them (the
   * team's or the project's); null when none does, or a person's own does. Read to say whom to ask. */
  scriptRunRefusal(input: { runId: string; projectId: string; workspaceId: string; user: SecretUser }): { name: string; scope: 'team' | 'project' } | null {
    const run = this.scripts.run(input.runId);
    const version = run === null ? undefined : this.requireScript(run.scriptId).versions.find((entry) => entry.n === run.n);
    const place = input.workspaceId === input.projectId ? null : input.workspaceId;
    for (const name of version?.manifest.secrets ?? []) {
      const entry = this.effectiveRows(input.projectId, place, [name], input.user.actor.principalId, null)[0];
      if (entry === undefined || this.refusal(entry, input.projectId, place, input.user, { channel: 'script' }) === null) continue;
      return entry.scope === 'personal' ? null : { name, scope: entry.scope };
    }
    return null;
  }

  /** The scripts holding a version submitted from `conversation` (`ScriptLibrary.submittedFrom`). */
  scriptsSubmittedIn(conversation: ScriptConversation): ApprovedScriptView[] {
    return this.scripts.submittedFrom(conversation);
  }

  /** Approves a version (`ScriptLibrary.approve`), each secret it needs checked against `by` under its rule as it reads
   * now in the version's project (`approverSecretRefusal`). */
  approveScript(input: ScriptDecisionInput & { versionHash: string; revokeOld: boolean; confirmedWith: string | null }): { script: ApprovedScriptView; n: number; revokedOld: readonly number[] } {
    return this.scripts.approve({ ...this.decision(input), versionHash: input.versionHash, revokeOld: input.revokeOld, confirmedWith: input.confirmedWith, secretRefusal: this.approverRefusal(input.by, input.people) });
  }

  /** Declines a version, or sends it back for changes (`ScriptLibrary.close`). */
  closeScript(input: ScriptDecisionInput & { state: 'declined' | 'changes'; note: string }): ApprovedScriptView {
    return this.scripts.close({ ...this.decision(input), state: input.state, note: input.note });
  }

  /** Of `candidates`, who could approve version `n` for `scope`: their role decides it and every secret it needs
   * passes them. */
  scriptApprovers(input: { scriptId: string; n: number; scope: ScriptScopeKind; projectName: string; candidates: readonly ScriptDeciderContext[]; people: Readonly<Record<string, string>> }): string[] {
    return this.scripts.approvers({
      scriptId: input.scriptId, n: input.n, scope: input.scope, projectName: input.projectName,
      candidates: input.candidates.map((candidate) => ({ decider: candidate.decider, secretRefusal: this.approverRefusal(candidate, input.people) })),
    });
  }

  /** For each pending version in `entries`, why its decider (`by`, resolved in the version's project as `projectName`)
   * can't approve it for the scope it is requested for, or null: their role (`scopeRoleRefusal`), then the first secret
   * they couldn't use. A version no longer pending, or gone, is refused with its state. One call per Needs-you list. */
  scriptDecisionRefusals(input: { entries: readonly { scriptId: string; n: number; by: ScriptDeciderContext; projectName: string }[]; people: Readonly<Record<string, string>> }): (string | null)[] {
    return input.entries.map(({ scriptId, n, by, projectName }) => {
      const script = this.scripts.get(scriptId);
      const version = script?.versions.find((entry) => entry.n === n);
      if (script === null || version === undefined) return 'That script version no longer exists';
      if (version.state !== 'pending') return `${script.name} v${n} is ${version.state}, not waiting for a decision`;
      return scopeRoleRefusal(by.decider, version.requestedScope, projectName)
        ?? this.approverRefusal(by, input.people)({ secrets: version.manifest.secrets, projectId: version.projectId, workspaceId: version.workspaceId, submittedBy: version.submittedBy });
    });
  }

  /** Forwards a pending version to some of `candidates` who could approve it (`ScriptLibrary.forward`). `holds`: `by`
   * holds the submitting workspace. */
  forwardScript(input: ScriptDecisionInput & { holds: boolean; to: readonly string[]; candidates: readonly ScriptDeciderContext[] }): ApprovedScriptView {
    const approvers = this.scriptApprovers({ ...input, candidates: input.candidates });
    return this.scripts.forward({
      ...this.decision(input), holds: input.holds, to: input.to, approvers, secretRefusal: this.approverRefusal(input.by, input.people),
      name: (principalId) => input.people[principalId] ?? principalId,
    });
  }

  /** Revokes a version, or the whole script (`ScriptLibrary.revoke`). `sponsor`: a bot owner's sponsor, for a bot's own
   * script. */
  revokeScript(input: Omit<ScriptDecisionInput, 'n'> & { n?: number; sponsor: string | null; reason: string | null }): { script: ApprovedScriptView; revoked: readonly number[] } {
    const script = this.requireScript(input.scriptId);
    return this.scripts.revoke({
      scriptId: input.scriptId, scope: input.scope, decider: input.by.decider, projectName: input.projectName, sponsor: input.sponsor, reason: input.reason,
      owner: input.people[script.scopeId] ?? script.scopeId,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }), ...(input.n === undefined ? {} : { n: input.n }),
    });
  }

  /** A person's edit of the newest version's body (`ScriptLibrary.edit`), checked as a submission is. */
  async editScript(input: Omit<ScriptDecisionInput, 'n'> & { body: string; sponsor: string | null }): Promise<{ script: ApprovedScriptView; n: number }> {
    const script = this.requireScript(input.scriptId);
    const newest = script.versions[0];
    if (newest === undefined) throw new Error(`${script.name} has no version to edit`);
    const declaration = this.scriptDeclaration({ body: input.body, manifest: newest.manifest });
    const files = this.scripts.files(script.id, newest.n);
    // An edit is made away from the working copy, so it runs only files its version has.
    const other = files === null ? undefined : filesNamed(declaration.body, declaration.manifest.inputs).find((path) => !files.some((file) => file.path === path));
    if (other !== undefined) throw new Error(`It runs ${other}, which v${newest.n} doesn’t, so nobody could read it here: an agent has to submit that`);
    const [contentHash, versionHash] = await Promise.all([scriptContentHash(declaration.body), scriptVersionHash(declaration, files ?? [])]);
    return this.scripts.edit({
      scriptId: input.scriptId, scope: input.scope, decider: input.by.decider, projectName: input.projectName, sponsor: input.sponsor,
      owner: input.people[script.scopeId] ?? script.scopeId, base: newest.n, body: declaration.body, contentHash, versionHash,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    });
  }

  /** Version `n` as the approval card shows it to `by`: each scope with the refusal approving it there would meet (their
   * role's, a scope fixed by an earlier approval, or the first secret they couldn't use, `secretBlock`), and each secret
   * with their own refusal and its rule in one line, as the rules read now in the version's project. */
  scriptReview(input: { scriptId: string; n: number; by: ScriptDeciderContext; people: Readonly<Record<string, string>> }): Pick<ScriptReview, 'scopes' | 'secrets'> {
    const script = this.requireScript(input.scriptId);
    const version = script.versions.find((entry) => entry.n === input.n);
    if (version === undefined) throw new Error(`${script.name} has no version ${input.n}`);
    const { user, decider } = input.by;
    const { projectId, workspaceId, submittedBy } = version;
    const refusal = this.approverRefusal(input.by, input.people);
    const names = this.scriptSecretNames(user, input.people, projectId);
    const secrets = version.manifest.secrets.map((name) => {
      const view = this.scriptSecretView(input.by, { projectId, workspaceId, submittedBy }, name);
      return { name, refusal: refusal({ secrets: [name], projectId, workspaceId, submittedBy }), rule: view === null ? null : ruleLine(view.secret, view.rule, names), ...(view?.whose === undefined ? {} : { whose: view.whose }) };
    });
    const secretBlock = refusal({ secrets: version.manifest.secrets, projectId, workspaceId, submittedBy });
    const model = scriptOfView(script);
    const scopes = SCRIPT_SCOPES.map((scope) => {
      const next: ScriptScope = scope === 'team' ? { kind: 'team' } : scope === 'project' ? { kind: 'project', projectId } : { kind: 'personal', principalId: decider.personalFor ?? '' };
      const fixed = scope === script.scope || widerScope(scope, script.scope) ? null : scopeChangeRefusal(model, next);
      const role = scopeRoleRefusal(decider, scope, user.projectName) ?? fixed;
      return { scope, refusal: role ?? secretBlock, secretBlock: role === null && secretBlock !== null };
    });
    return { scopes, secrets };
  }

  private requireScript(scriptId: string): ApprovedScriptView {
    const script = this.scripts.get(scriptId);
    if (script === null) throw new Error('No approved script has that id');
    return script;
  }

  /** A declaration once it parses, reads only what it declares and holds no credential. */
  private scriptDeclaration(raw: unknown): ScriptDeclaration {
    const parsed = ScriptDeclarationSchema.safeParse(raw);
    if (!parsed.success) throw new Error(scriptDeclarationRefusal(parsed.error));
    const undeclared = undeclaredVariables(parsed.data);
    if (undeclared.length > 0) throw new Error(`The script reads ${undeclared.join(', ')}, which it declares as no secret, input or prompt`);
    if (credentialMaterial.test(parsed.data.body)) throw new Error('The script holds what looks like a credential: name it as a secret instead');
    return parsed.data;
  }

  private decision(input: ScriptDecisionInput): ScriptDecision {
    return {
      scriptId: input.scriptId, n: input.n, scope: input.scope, decider: input.by.decider, projectName: input.projectName,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    };
  }

  /** Names for refusals and rule lines in `projectId`, as `user` reads them. */
  private scriptSecretNames(user: SecretUser, people: Readonly<Record<string, string>>, projectId: string): SecretNames {
    return { person: (principalId) => people[principalId] ?? principalId, project: (id) => id === projectId ? user.projectName : id, projectRole: (roleId) => user.roleNames[roleId] ?? roleId };
  }

  /** Secret `name` as a version submitted by `submittedBy` in `projectId`'s `workspaceId` resolves it for `by`: a bot
   * submitter's own secret (its runs get that first) with the bot's sponsor, a team or project secret's own rule, or the
   * project's ask's rule, whoever's value a run would use; null when nothing has that name. */
  private scriptSecretView(by: ScriptDeciderContext, version: Omit<ScriptSecretUse, 'secrets'>, name: string): ScriptSecretView | null {
    const { projectId, workspaceId, submittedBy } = version;
    const botOwn = this.botSecretRows(submittedBy, [name])[0];
    if (botOwn !== undefined) {
      const subject = botSecretSubject(submittedBy, name);
      const sponsor = by.sponsors[submittedBy];
      return { secret: subject, rule: this.storedRule(subject) ?? botSecretRule(), ...(sponsor === undefined ? {} : { sponsor }) };
    }
    const entry = this.effectiveRows(projectId, workspaceId, [name], by.user.actor.principalId, null)[0], ask = this.askRule(projectId, name);
    if (entry !== undefined && entry.scope !== 'personal') {
      const target: SecretRuleTarget = entry.scope === 'team' ? { scope: 'team', name } : { scope: 'project', projectId, name };
      return { secret: secretRuleSubject(target), rule: this.ruleView(target, by.user.roleIds).rule, whose: ask === null ? target.scope : 'each' };
    }
    return ask === null ? null : { secret: secretRuleSubject({ scope: 'project', projectId, name }), rule: ask, whose: 'each' };
  }

  /** Why the secrets a version needs refuse `by`, as its rules read now in the version's project: the first one they
   * couldn't use themselves, named (`approverSecretRefusal`). */
  private approverRefusal(by: ScriptDeciderContext, people: Readonly<Record<string, string>>): ScriptSecretRefusal {
    return ({ secrets, projectId, workspaceId, submittedBy }) => approverSecretRefusal({
      secrets, decider: by.user.actor, projectId, names: this.scriptSecretNames(by.user, people, projectId),
      view: (name) => this.scriptSecretView(by, { projectId, workspaceId, submittedBy }, name),
    });
  }

  /** The rule of `projectId`'s ask `name`, or null when it asks for none by that name. */
  private askRule(projectId: string, name: string): SecretRule | null {
    const row = this.ctx.storage.sql.exec<{ rule_json: string }>('SELECT rule_json FROM secret_asks WHERE project_id = ? AND name = ?', projectId, name).toArray()[0];
    return row === undefined ? null : SecretRuleSchema.parse(JSON.parse(row.rule_json));
  }

  /** The rules effective secret `entry` answers to: a person's own value, to the project's rule for the ask and their
   * narrowing of it; a team or project secret, to its own. */
  private rulesOf(entry: EffectiveRow, projectId: string, user: SecretUser): SecretRule[] {
    if (entry.scope === 'personal') return [entry.bound, ...(entry.narrowed === null ? [] : [entry.narrowed])];
    const { name } = entry.row;
    return [this.ruleView(entry.scope === 'team' ? { scope: 'team', name } : { scope: 'project', projectId, name }, user.roleIds).rule];
  }

  /** Why `user` may not have effective secret `entry` through `use`'s channel, under its rule as it reads now, or null.
   * A person's own value answers to the project's rule for the ask and to their narrowing of it; a bot's own secret to
   * its own rule, which only the bot passes. */
  private refusal(entry: EffectiveRow, projectId: string, workspaceId: string | null, user: SecretUser, use: DeliveryUse): string | null {
    const { name } = entry.row;
    const subject = entry.scope === 'personal' ? entry.subject : secretRuleSubject(entry.scope === 'team' ? { scope: 'team', name } : { scope: 'project', projectId, name });
    const place = workspaceId === null ? 'base' : 'workspace';
    for (const rule of this.rulesOf(entry, projectId, user)) {
      const refused = secretRefusal({
        secret: subject,
        rule,
        actor: user.actor,
        use: use.channel === 'script' ? { channel: 'script', projectId, place }
          : use.channel === 'autofill' ? { channel: 'autofill', projectId, place, origin: use.site }
          : use.channel === 'shell' ? { channel: 'shell', projectId, place, minutes: use.minutes }
          : { channel: 'connection', projectId, place, team: use.team },
        names: { person: (principalId) => principalId, project: (id) => id === projectId ? user.projectName : id, projectRole: (roleId) => user.roleNames[roleId] ?? roleId },
        subject: user.name,
      });
      if (refused !== null) return refused;
    }
    return null;
  }

  /** Every ask, joined with `owner`'s value for it. */
  private personalRows(owner: string): PersonalAskRow[] {
    return this.ctx.storage.sql.exec<PersonalAskRow>(`
      SELECT ask.project_id, ask.name, ask.description, ask.rule_json AS bound_json, value.revision, value.updated_at, value.rule_json
      FROM secret_asks AS ask
      LEFT JOIN personal_secrets AS value ON value.owner_principal = ? AND value.project_id = ask.project_id AND value.name = ask.name
      ORDER BY ask.project_id, ask.name
    `, owner).toArray();
  }

  private personalEntry(owner: string, projectId: string, name: string): PersonalSecret {
    const entry = this.listPersonal(owner, [projectId]).find((candidate) => candidate.name === name);
    if (!entry) throw new Error(`The project doesn’t ask holders for ${name}`);
    return entry;
  }

  /** `target` with its project id and name checked, once the secret it names exists. */
  private requireSecret(target: SecretRuleTarget): SecretRuleTarget {
    const name = validateSecretName(target.name);
    if (target.scope === 'team') {
      if (!this.accountRow(name)) throw new Error(`No team secret ${name} exists`);
      return { scope: 'team', name };
    }
    const projectId = validateProjectId(target.projectId);
    if (!this.secretRow('project', projectId, name)) throw new Error(`No project secret ${name} exists in that project`);
    return { scope: 'project', projectId, name };
  }

  private ruleView(target: SecretRuleTarget, roleIds: readonly string[]): ResolvedRule {
    const subject = secretRuleSubject(target);
    const stored = this.ctx.storage.sql.exec<SecretRuleRow>('SELECT rule_json, revision FROM secret_rules WHERE scope = ? AND scope_id = ? AND name = ?', subject.scope, subject.scopeId, subject.name).toArray()[0];
    if (stored) return { rule: SecretRuleSchema.parse(JSON.parse(stored.rule_json)), stored: true, revision: stored.revision };
    return { rule: legacyRule(subject, { roleIds, grants: [] }), stored: false, revision: 0 };
  }

  private storedRule(subject: SecretSubject): SecretRule | null {
    const stored = this.ctx.storage.sql.exec<SecretRuleRow>('SELECT rule_json, revision FROM secret_rules WHERE scope = ? AND scope_id = ? AND name = ?', subject.scope, subject.scopeId, subject.name).toArray()[0];
    return stored ? SecretRuleSchema.parse(JSON.parse(stored.rule_json)) : null;
  }

  private writeRule(subject: SecretSubject, rule: SecretRule, updatedBy: string): void {
    this.ctx.storage.sql.exec(`
      INSERT INTO secret_rules(scope, scope_id, name, rule_json, revision, updated_at, updated_by) VALUES (?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(scope, scope_id, name) DO UPDATE SET rule_json = excluded.rule_json, revision = secret_rules.revision + 1,
        updated_at = excluded.updated_at, updated_by = excluded.updated_by
    `, subject.scope, subject.scopeId, subject.name, JSON.stringify(rule), new Date().toISOString(), updatedBy);
  }

  /** Sets or replaces a secret's value, sealed under its scope at its next revision. A new one has no rule, so everyone
   * in its project may use it (`legacyRule`); replacing one leaves its rule, or that it has none, as it is. Nothing runs
   * between reading the revision and the write, which `blockConcurrencyWhile` keeps alone. */
  private async putSecret(input: { scope: 'team' | 'project' | 'personal'; scopeId: string; name: string; value: string; updatedBy: string; site: { origin: string; kind: string } | null; description?: string }): Promise<SecretRow> {
    const value = validateSecretValue(input.value);
    const config = this.config();
    if (!config) throw new Error('Project secrets are not configured');
    const sealedUnder = input.scope === 'team' ? ACCOUNT_SECRET_SCOPE : input.scope === 'project' ? input.scopeId : `${LOGIN_SECRET_SCOPE}${input.scopeId}`;
    return this.ctx.blockConcurrencyWhile(async () => {
      const revision = (this.secretRow(input.scope, input.scopeId, input.name)?.revision ?? 0) + 1;
      const sealedValue = await seal(value, credentialProtocolBase64.decode(config.vault_key), sealedUnder, input.name, revision);
      return this.ctx.storage.sql.exec<SecretRow>(`
        INSERT INTO secrets(scope, scope_id, name, sealed_value, revision, site, site_kind, updated_at, updated_by, description) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope, scope_id, name) DO UPDATE SET sealed_value = excluded.sealed_value,
          revision = excluded.revision, updated_at = excluded.updated_at, updated_by = excluded.updated_by, description = excluded.description
        RETURNING ${SECRET_COLUMNS}
      `, input.scope, input.scopeId, input.name, sealedValue, revision, input.site?.origin ?? null, input.site?.kind ?? null, new Date().toISOString(), input.updatedBy, input.description ?? null).one();
    });
  }

  /** The one-time move into `secrets` (TEAMS-DESIGN §17 Q17), on the first start of the release that adds it. Each team
   * and project secret keeps its name, value and revision; a project secret still wins over a team secret of its name
   * in its project. Each grant becomes its team secret's rule for that project: today's behaviour (`legacyRule`) when
   * it has no rule, else its rule kept to the granted projects. The vault's saved site logins become the account
   * owner's own secrets, filled by the browser on their site. Marked done in `project_secret_config`, it never runs
   * again; each copy keeps a row already in `secrets`. */
  private async moveToSecrets(): Promise<void> {
    const config = this.ctx.storage.sql.exec<{ user_id: string; vault_key: string; secrets_moved_at: string | null }>('SELECT user_id, vault_key, secrets_moved_at FROM project_secret_config WHERE id = 1').toArray()[0];
    if (!config || config.secrets_moved_at !== null) return;
    const grants = this.ctx.storage.sql.exec<AccountSecretGrantRow>('SELECT name, project_id, project_space_enabled, workspaces_enabled FROM account_secret_grants ORDER BY name, project_id').toArray();
    const roleIds = grants.length === 0 ? [] : (await accountObject(this.env.USER_PROJECTS, config.user_id).projectRoles()).map((role) => role.roleId);
    const owner = config.user_id;
    const key = credentialProtocolBase64.decode(config.vault_key);
    const logins = await Promise.all((await accountObject(this.env.CREDENTIALS, config.user_id).siteCredentialsToMove()).map(async (login) => {
      const name = siteLoginName(login.id);
      return { ...login, name, sealed: await seal(login.value, key, `${LOGIN_SECRET_SCOPE}${owner}`, name, 1) };
    }));
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`
        INSERT OR IGNORE INTO secrets(scope, scope_id, name, sealed_value, revision, site, site_kind, updated_at, updated_by)
        SELECT 'team', '', name, sealed_value, revision, NULL, NULL, updated_at, updated_by FROM account_secrets
      `);
      this.ctx.storage.sql.exec(`
        INSERT OR IGNORE INTO secrets(scope, scope_id, name, sealed_value, revision, site, site_kind, updated_at, updated_by)
        SELECT 'project', project_id, name, sealed_value, revision, NULL, NULL, updated_at, updated_by FROM project_secrets
      `);
      for (const { name } of this.ctx.storage.sql.exec<{ name: string }>('SELECT name FROM account_secrets').toArray()) {
        const subject = secretRuleSubject({ scope: 'team', name });
        const reach = grants.filter((grant) => grant.name === name)
          .map((grant) => ({ projectId: grant.project_id, base: grant.project_space_enabled === 1, workspaces: grant.workspaces_enabled === 1 }));
        const stored = this.storedRule(subject);
        if (stored === null && reach.length === 0) continue;
        const rule = stored === null ? legacyRule(subject, { roleIds, grants: reach })
          : reach.reduce((kept, grant) => grantedRule(kept, grant, roleIds), { ...stored, projectRoles: stored.projectRoles.filter((entry) => reach.some((grant) => grant.projectId === entry.projectId)) });
        if (JSON.stringify(rule) !== JSON.stringify(stored)) this.writeRule(subject, rule, owner);
      }
      for (const login of logins) {
        const kept = this.ctx.storage.sql.exec(`
          INSERT OR IGNORE INTO secrets(scope, scope_id, name, sealed_value, revision, site, site_kind, updated_at, updated_by) VALUES ('personal', ?, ?, ?, 1, ?, ?, ?, ?)
        `, owner, login.name, login.sealed, login.origin, login.kind, login.createdAt, owner).rowsWritten > 0;
        if (kept) {
          this.writeRule({ scope: 'personal', scopeId: owner, name: login.name, kind: 'secret' },
            { accountRoles: [], projectRoles: [], whileHolding: false, delivery: { kind: 'autofill', origins: [new URL(login.origin).host] }, shellForbidden: false }, owner);
        }
      }
      this.ctx.storage.sql.exec('UPDATE project_secret_config SET secrets_moved_at = ? WHERE id = 1', new Date().toISOString());
    });
  }

  private config(): { user_id: string; vault_key: string } | undefined {
    return this.ctx.storage.sql.exec<{ user_id: string; vault_key: string }>('SELECT user_id, vault_key FROM project_secret_config WHERE id = 1').toArray()[0];
  }

  private secretRow(scope: 'team' | 'project' | 'personal', scopeId: string, name: string): SecretRow | undefined {
    return this.ctx.storage.sql.exec<SecretRow>(`SELECT ${SECRET_COLUMNS} FROM secrets WHERE scope = ? AND scope_id = ? AND name = ?`, scope, scopeId, name).toArray()[0];
  }

  private accountRow(name: string): SecretRow | undefined {
    return this.secretRow('team', '', name);
  }

  /** A team secret's metadata, its `grants` the projects it is on in. */
  private accountMetadata(row: SecretRow): AccountSecretMetadata {
    const reach = (this.storedRule(secretRuleSubject({ scope: 'team', name: row.name }))?.projectRoles ?? []).filter(entryReaches);
    return {
      name: row.name,
      revision: row.revision,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      grants: reach.map((entry) => ({ projectId: entry.projectId, projectSpaceEnabled: entry.applies?.base ?? true, workspacesEnabled: entry.applies?.workspaces ?? true }))
        .sort((left, right) => left.projectId < right.projectId ? -1 : left.projectId > right.projectId ? 1 : 0),
    };
  }

  /** The secrets reaching the place by name, in precedence: `bot`'s own secret (null: no bot's), then `owner`'s own
   * value for the project's ask (null: no person's), then the project's secret, then a team secret whose rule names the
   * project for that place. */
  private effectiveRows(projectId: string, workspaceId: string | null, names: string[], owner: string | null, bot: string | null): EffectiveRow[] {
    if (workspaceId !== null && (typeof workspaceId !== 'string' || workspaceId.length === 0)) throw new Error('Secret resolution requires a workspace id or null');
    const place = workspaceId === null ? 'base' : 'workspaces';
    const project = this.scopeRows('project', projectId, names);
    const shadowed = new Set(project.map((row) => row.name));
    const team = this.scopeRows('team', '', names).filter((row) => {
      if (shadowed.has(row.name)) return false;
      const entry = this.storedRule(secretRuleSubject({ scope: 'team', name: row.name }))?.projectRoles.find((candidate) => candidate.projectId === projectId);
      return entry !== undefined && (entry.applies?.[place] ?? true);
    });
    const shared = [...project.map((row): EffectiveRow => ({ scope: 'project', row })), ...team.map((row): EffectiveRow => ({ scope: 'team', row }))];
    const byName = (left: EffectiveRow, right: EffectiveRow) => left.row.name < right.row.name ? -1 : left.row.name > right.row.name ? 1 : 0;
    if (owner === null && bot === null) return shared.sort(byName);
    const botOwn = bot === null ? [] : this.botSecretRows(bot, names).map((row): EffectiveRow => {
      const subject = botSecretSubject(bot, row.name);
      return { scope: 'personal', row, bound: this.storedRule(subject) ?? botSecretRule(), narrowed: null, subject };
    });
    const wanted = new Set(names);
    const sealedUnder = `${PERSONAL_SECRET_SCOPE}${owner}:${projectId}`;
    const asked = owner === null ? [] : this.ctx.storage.sql.exec<PersonalValueRow>(`
      SELECT value.name, value.sealed_value, value.revision, value.updated_at, value.rule_json, ask.rule_json AS bound_json
      FROM personal_secrets AS value JOIN secret_asks AS ask ON ask.project_id = value.project_id AND ask.name = value.name
      WHERE value.project_id = ? AND value.owner_principal = ?
    `, projectId, owner).toArray().filter((row) => names.length === 0 || wanted.has(row.name)).map((row): EffectiveRow => ({
      scope: 'personal',
      row: { project_id: sealedUnder, name: row.name, sealed_value: row.sealed_value, revision: row.revision, updated_at: row.updated_at, updated_by: owner },
      bound: SecretRuleSchema.parse(JSON.parse(row.bound_json)),
      narrowed: row.rule_json === null ? null : SecretRuleSchema.parse(JSON.parse(row.rule_json)),
      subject: secretRuleSubject({ scope: 'project', projectId, name: row.name }),
    }));
    const botNames = new Set(botOwn.map((entry) => entry.row.name));
    const personal = [...botOwn, ...asked.filter((entry) => !botNames.has(entry.row.name))];
    const own = new Set(personal.map((entry) => entry.row.name));
    return [...personal, ...shared.filter((entry) => !own.has(entry.row.name))].sort(byName);
  }

  /** `bot`'s own secrets by name, all of them when `names` is empty: its personal rows with no site. */
  private botSecretRows(bot: string, names: readonly string[]): BotSecretRow[] {
    const selection = names.length > 0 ? ` AND name IN (${names.map(() => '?').join(', ')})` : '';
    return this.ctx.storage.sql.exec<BotSecretRow>(`SELECT ${SECRET_COLUMNS}, description FROM secrets WHERE scope = 'personal' AND scope_id = ? AND site IS NULL${selection} ORDER BY name`, bot, ...names).toArray();
  }

  private botSecretOf(bot: string, row: BotSecretRow): BotSecret {
    const subject = botSecretSubject(bot, row.name);
    return {
      name: row.name, description: row.description ?? '', revision: row.revision, updatedAt: row.updated_at, updatedBy: row.updated_by,
      rule: this.storedRule(subject) ?? botSecretRule(),
    };
  }

  private botSecret(bot: string, name: string): BotSecret {
    const row = this.botSecretRows(bot, [name])[0];
    if (!row) throw new Error(`No secret ${name} is the bot’s own`);
    return this.botSecretOf(bot, row);
  }

  /** A scope's secrets by name, all of them when `names` is empty. */
  private scopeRows(scope: 'team' | 'project', scopeId: string, names: readonly string[]): SecretRow[] {
    const selection = names.length > 0 ? ` AND name IN (${names.map(() => '?').join(', ')})` : '';
    return this.ctx.storage.sql.exec<SecretRow>(`SELECT ${SECRET_COLUMNS} FROM secrets WHERE scope = ? AND scope_id = ?${selection} ORDER BY name`, scope, scopeId, ...names).toArray();
  }
}
