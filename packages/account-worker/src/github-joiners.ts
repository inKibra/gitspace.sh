import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  BROWSER_GRANT_CAPABILITIES, credentialProtocolBase64, deviceInvitePayload, encodeBase64Url, passkeyRegistrationPayload, passkeyRegistrationSchema,
  signedPasskeyRegistrationSchema, STEP_UP_TTL_MS, verifyPasskeyRegistration, type DeviceBinding, type DeviceGrantRecord, type DeviceInvite, type PasskeyRegistration, type SignedDeviceInvite,
  type SignedPasskeyRegistration,
} from '@gitspace/protocol';
import type { AuditChange } from '@gitspace/protocol/audit';
import type { TeamNews } from '@gitspace/protocol/people-contract';
import { whyAccount, type AccountRole } from '@gitspace/protocol/teams';
import { z } from 'zod';
import type { CredentialVaultResult, TeamActor } from './application.js';

/**
 * Joining with GitHub, the credential vault's half (docs/TEAMS-DESIGN.md, "Joining with GitHub"): which organizations'
 * members may join, who joined as whom, who may not come back this way, and the key the vault admits them with. What
 * GitHub says is read by the GitHub App's object (`github-app.ts`), never here; a person and an organization are known by
 * GitHub's numbers, since a name on GitHub can change hands.
 *
 * Every browser's grant is signed by someone who may let people in. For an invitation that is the inviter's browser. Nobody
 * is there when someone joins, so the Owner or Admin who turns joining on has their browser register one key of the
 * vault's, as it registers a passkey, and the vault signs each new browser's grant with it. The registration counts as of
 * when it was signed, so signing that browser out later signs nobody out. The key is no passkey of anyone's: it signs no one
 * in and confirms nothing. It is deleted when joining is off everywhere.
 */
export const GITHUB_JOIN_TABLES = `
  CREATE TABLE IF NOT EXISTS github_join_rules (
    organization_id INTEGER PRIMARY KEY, organization_login TEXT NOT NULL, is_on INTEGER NOT NULL, writers INTEGER NOT NULL,
    kept INTEGER NOT NULL DEFAULT 0, changed_by TEXT NOT NULL, changed_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS github_joiners (
    principal_id TEXT PRIMARY KEY, github_id INTEGER NOT NULL UNIQUE, login TEXT NOT NULL, organization_id INTEGER NOT NULL,
    organization_login TEXT NOT NULL, joined_at INTEGER NOT NULL, applied INTEGER NOT NULL DEFAULT 0
  );
  -- People removed by hand, who can't join with GitHub again: by GitHub's number, or by login while the number is not known.
  CREATE TABLE IF NOT EXISTS github_barred (
    principal_id TEXT NOT NULL, github_id INTEGER, login TEXT NOT NULL, barred_at INTEGER NOT NULL, PRIMARY KEY (principal_id, login)
  );
  -- registration_json is unsigned until joining is turned on with it (is_signed).
  CREATE TABLE IF NOT EXISTS github_join_key (
    id INTEGER PRIMARY KEY CHECK (id = 1), sealed_key TEXT NOT NULL, registration_json TEXT NOT NULL, is_signed INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS team_news (
    id INTEGER PRIMARY KEY AUTOINCREMENT, reader TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL,
    organization TEXT NOT NULL, projects_json TEXT NOT NULL, cleared_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS team_news_by_reader ON team_news(reader, id);
`;

const NEWS_KEPT_MS = 90 * 24 * 60 * 60_000;
const NEWS_PROJECTS = z.array(z.object({ projectId: z.string(), roleId: z.string() }));
/** Authenticator data flags: a person present and verified. Every verifier asks for both; here they stand for the Owner
 * or Admin who confirmed letting the organization's members join. */
const PRESENT_AND_VERIFIED = 0x05;

/** Somebody on GitHub, by GitHub's number, with their login and shown name now. */
export interface GitHubIdentity { id: number; login: string; name: string | null }
export interface JoinRule { organizationId: number; organization: string; on: boolean; writers: boolean; kept: boolean }
/** Somebody who joined with GitHub. `pending`: their projects are not applied yet. */
export interface Joiner { principalId: string; githubId: number; login: string; organizationId: number; organization: string; joinedAt: number; pending: boolean; accountRole: AccountRole }
/** Whether somebody signed in with GitHub may join: `member`, they are on the team; `removed`, somebody removed them;
 * `free` otherwise, with the person they were before when they left with their organization. */
export type JoinStanding = { status: 'member' | 'removed' } | { status: 'free'; returning: string | null };
export type NewsProject = z.infer<typeof NEWS_PROJECTS>[number];
/** What the Owners and Admins are told, and one reader's copy of it. */
export interface JoinNews { kind: TeamNews['kind']; principalId: string; organization: string; projects: readonly NewsProject[] }
export interface JoinNewsCopy extends JoinNews { id: number; at: string; name: string }
/** A project role that changed; null: not in the project. */
export interface RoleChange { projectId: string; from: string | null; to: string | null }
/** Somebody at the door: `principalIds`, whom GitSpace knows by their login; the rule they join by (`writers` as GitHub
 * was read for); and their browser, `deviceKey` the key it started with. */
export interface Admission { identity: GitHubIdentity; principalIds: readonly string[]; organizationId: number; writers: boolean; inviteId: string; deviceKey: string; binding: DeviceBinding }

/** What the vault lends this module. */
export interface GitHubJoinHost {
  storage: DurableObjectStorage;
  accountUrl: string;
  config(): { user_id: string; root_public_key: string } | undefined;
  deviceGrant(deviceId: string): DeviceGrantRecord | null;
  admitDevice(input: { invite: SignedDeviceInvite; binding: DeviceBinding; principalId: string | null }): CredentialVaultResult<{ deviceId: string; expiresAt: number | null }>;
  /** The account role of an active principal; null for anyone else. */
  activeRole(principalId: string): AccountRole | null;
  audit(change: AuditChange): void;
  seal(value: string, context: string): Promise<string>;
  open(sealed: string, context: string): Promise<string>;
}

function refuse(code: string, message: string): CredentialVaultResult<never> {
  return { status: 'error', error: { code, message } };
}

/** COSE_Key bytes of an Ed25519 public key: {1: 1 (OKP), 3: -8 (EdDSA), -1: 6 (Ed25519), -2: x}. */
function coseEd25519(publicKey: Uint8Array): Uint8Array {
  return Uint8Array.from([0xa4, 0x01, 0x01, 0x03, 0x27, 0x20, 0x06, 0x21, 0x58, 0x20, ...publicKey]);
}

/** `challenge` signed with the key `registration` names, in the form a passkey signs (WebAuthn §7.2). */
export function signAsPasskey(registration: Pick<PasskeyRegistration, 'rpId' | 'origin'>, privateKey: Uint8Array, challenge: Uint8Array): { authenticatorData: string; clientDataJSON: string; signature: string } {
  const authenticatorData = Uint8Array.from([...sha256(new TextEncoder().encode(registration.rpId)), PRESENT_AND_VERIFIED, 0, 0, 0, 0]);
  const clientData = new TextEncoder().encode(JSON.stringify({ type: 'webauthn.get', challenge: encodeBase64Url(challenge), origin: registration.origin, crossOrigin: false }));
  const signature = ed25519.sign(Uint8Array.from([...authenticatorData, ...sha256(clientData)]), privateKey);
  return { authenticatorData: encodeBase64Url(authenticatorData), clientDataJSON: encodeBase64Url(clientData), signature: encodeBase64Url(signature) };
}

export class GitHubJoinVault {
  constructor(private readonly host: GitHubJoinHost) {}

  private get sql(): SqlStorage {
    return this.host.storage.sql;
  }

  rules(): JoinRule[] {
    return this.sql.exec<{ organization_id: number; organization_login: string; is_on: number; writers: number; kept: number }>('SELECT organization_id, organization_login, is_on, writers, kept FROM github_join_rules ORDER BY organization_id').toArray()
      .map((row) => ({ organizationId: row.organization_id, organization: row.organization_login, on: row.is_on === 1, writers: row.writers === 1, kept: row.kept === 1 }));
  }

  /** Everyone on the team who joined with GitHub. */
  joiners(): Joiner[] {
    return this.sql.exec<{ principal_id: string; github_id: number; login: string; organization_id: number; organization_login: string; joined_at: number; applied: number }>(
      'SELECT principal_id, github_id, login, organization_id, organization_login, joined_at, applied FROM github_joiners ORDER BY joined_at, principal_id',
    ).toArray().flatMap((row) => {
      const accountRole = this.host.activeRole(row.principal_id);
      return accountRole === null ? [] : [{ principalId: row.principal_id, githubId: row.github_id, login: row.login, organizationId: row.organization_id, organization: row.organization_login, joinedAt: row.joined_at, pending: row.applied === 0, accountRole }];
    });
  }

  /** `principalIds`: whom GitSpace knows by this login, from the logins people gave in Settings. A person on the team is
   * never signed in this way, only told they are on it. */
  standing(identity: Pick<GitHubIdentity, 'id' | 'login'>, principalIds: readonly string[]): JoinStanding {
    const joiner = this.sql.exec<{ principal_id: string }>('SELECT principal_id FROM github_joiners WHERE github_id = ?', identity.id).toArray()[0]?.principal_id ?? null;
    const connected = this.sql.exec<{ principal_id: string }>('SELECT principal_id FROM github_person_tokens WHERE lower(login) = lower(?)', identity.login).toArray().map((row) => row.principal_id);
    if ([...(joiner === null ? [] : [joiner]), ...connected, ...principalIds].some((principalId) => this.host.activeRole(principalId) !== null)) return { status: 'member' };
    // A login GitSpace has no number for is refused to whoever holds it now.
    const barred = this.sql.exec('SELECT 1 FROM github_barred WHERE github_id = ? OR (github_id IS NULL AND lower(login) = lower(?))', identity.id, identity.login).toArray().length > 0;
    return barred ? { status: 'removed' } : { status: 'free', returning: joiner };
  }

  /** Which of `people`, members of an organization, can't join, and why: `standing` for many at once. */
  standings(people: readonly (Pick<GitHubIdentity, 'id' | 'login'> & { principalIds: readonly string[] })[]): JoinStanding['status'][] {
    return people.map((person) => this.standing(person, person.principalIds).status);
  }

  /** The key's registration for the caller's browser to sign; null when the key is signed. An unsigned one is replaced. */
  async prepareKey(): Promise<string | null> {
    const config = this.host.config();
    if (!config) throw new Error('This team has no credential vault');
    if (this.key()?.is_signed === 1) return null;
    const privateKey = ed25519.utils.randomSecretKey();
    const url = new URL(this.host.accountUrl);
    const registration = passkeyRegistrationSchema.parse({
      version: 1, userId: config.user_id, credentialId: encodeBase64Url(crypto.getRandomValues(new Uint8Array(32))), publicKey: encodeBase64Url(coseEd25519(ed25519.getPublicKey(privateKey))), algorithm: -8,
      label: 'Joining with GitHub', rpId: url.hostname, origin: url.origin, backupEligible: false, transports: [], createdAt: Date.now(),
    } satisfies PasskeyRegistration);
    const sealed = await this.host.seal(credentialProtocolBase64.encode(privateKey), `github-join-key:${registration.credentialId}`);
    // Another browser may have had its key signed while this one was sealed.
    if (this.key()?.is_signed === 1) return null;
    this.sql.exec('INSERT OR REPLACE INTO github_join_key(id, sealed_key, registration_json, is_signed) VALUES (1, ?, ?, 0)', sealed, JSON.stringify(registration));
    return JSON.stringify(registration);
  }

  private key(): { sealed_key: string; registration_json: string; is_signed: number } | undefined {
    return this.sql.exec<{ sealed_key: string; registration_json: string; is_signed: number }>('SELECT sealed_key, registration_json, is_signed FROM github_join_key WHERE id = 1').toArray()[0];
  }

  /** `signed`, the registration `prepareKey` answered, when the browser asking signed exactly that one. */
  private signedKey(signed: string, deviceId: string): SignedPasskeyRegistration | null {
    const config = this.host.config();
    const row = this.key();
    if (!config || !row || row.is_signed === 1) return null;
    let raw: unknown;
    try { raw = JSON.parse(signed); } catch { return null; }
    const parsed = signedPasskeyRegistrationSchema.safeParse(raw);
    if (!parsed.success || parsed.data.signer.deviceId !== deviceId) return null;
    const prepared = passkeyRegistrationSchema.parse(JSON.parse(row.registration_json));
    if (encodeBase64Url(passkeyRegistrationPayload(parsed.data.registration)) !== encodeBase64Url(passkeyRegistrationPayload(prepared))) return null;
    return verifyPasskeyRegistration(parsed.data, credentialProtocolBase64.decode(config.root_public_key), (id) => this.host.deviceGrant(id)) ? parsed.data : null;
  }

  /**
   * Lets the members of `organization` join, changes who may, or stops it, as `actor`, whose role (read here) manages the
   * team. Letting people in needs the passkey the request was confirmed with, and a signed key. Stopping it everywhere
   * deletes the key.
   */
  set(input: { organizationId: number; organization: string; on: boolean; writers: boolean; key: string | null; actor: TeamActor }): CredentialVaultResult<JoinRule[]> {
    return this.host.storage.transactionSync((): CredentialVaultResult<JoinRule[]> => {
      const forbidden = whyAccount(this.host.activeRole(input.actor.principalId), 'account.team');
      if (forbidden) return refuse('ACCOUNT_ROLE_FORBIDDEN', forbidden);
      if (input.on) {
        if (!input.actor.confirmedWith) return refuse('STEP_UP_REQUIRED', 'Confirm this with your passkey');
        if (this.key()?.is_signed !== 1) {
          const signed = input.key === null ? null : this.signedKey(input.key, input.actor.deviceId);
          if (signed === null) return refuse('JOIN_KEY_REQUIRED', 'This browser has to sign the key people join with. Close this and open it again.');
          this.sql.exec('UPDATE github_join_key SET registration_json = ?, is_signed = 1 WHERE id = 1', JSON.stringify(signed));
        }
      }
      this.sql.exec(`INSERT INTO github_join_rules(organization_id, organization_login, is_on, writers, kept, changed_by, changed_at) VALUES (?, ?, ?, ?, 0, ?, ?)
        ON CONFLICT(organization_id) DO UPDATE SET organization_login = excluded.organization_login, is_on = excluded.is_on, writers = excluded.writers, kept = 0, changed_by = excluded.changed_by, changed_at = excluded.changed_at`,
      input.organizationId, input.organization, input.on ? 1 : 0, input.writers ? 1 : 0, input.actor.principalId, Date.now());
      if (!this.rules().some((rule) => rule.on)) this.sql.exec('DELETE FROM github_join_key');
      this.host.audit({ actor: input.actor.principalId, action: 'github-join.set', subject: null, detail: { organization: input.organization, organizationId: String(input.organizationId), who: !input.on ? 'nobody' : input.writers ? 'writers' : 'everyone' }, confirmedWith: input.on ? input.actor.confirmedWith ?? null : null, via: input.actor.via ?? null, viaDevice: input.actor.viaDevice ?? null });
      return { status: 'ok', value: this.rules() };
    });
  }

  /** The people who joined from an organization the App is gone from stay, and nobody is asked about it again. */
  keep(organizationId: number, organization: string, by: string): void {
    this.sql.exec('INSERT INTO github_join_rules(organization_id, organization_login, is_on, writers, kept, changed_by, changed_at) VALUES (?, ?, 0, 0, 1, ?, ?) ON CONFLICT(organization_id) DO UPDATE SET kept = 1',
      organizationId, organization, by, Date.now());
  }

  /** An organization's name now, wherever the vault shows it. */
  renamed(organizationId: number, organization: string): void {
    this.sql.exec('UPDATE github_join_rules SET organization_login = ? WHERE organization_id = ? AND organization_login <> ?', organization, organizationId, organization);
    this.sql.exec('UPDATE github_joiners SET organization_login = ? WHERE organization_id = ? AND organization_login <> ?', organization, organizationId, organization);
  }

  /**
   * Admits the browser `binding` names as `identity`, who may join from `organization` as GitHub answered just now: a person
   * of the team with team role Member, new or, when they had left with their organization, the same person again. The rule
   * GitHub was read for has to stand still, they have to be free to join, and the binding has to carry `deviceKey`, the
   * key of the browser that started. All of it commits together. Their projects are applied next (`applied`).
   */
  async admit(input: Admission): Promise<CredentialVaultResult<{ principalId: string; returning: boolean }>> {
    const config = this.host.config();
    const row = this.key();
    if (!config || row?.is_signed !== 1) return refuse('JOIN_OFF', 'Nobody can join with GitHub now');
    const signed = signedPasskeyRegistrationSchema.parse(JSON.parse(row.registration_json));
    const { registration } = signed;
    const privateKey = credentialProtocolBase64.decode(await this.host.open(row.sealed_key, `github-join-key:${registration.credentialId}`));
    const now = Date.now();
    const invite: DeviceInvite = {
      version: 1, userId: config.user_id, inviteId: input.inviteId, kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: [...BROWSER_GRANT_CAPABILITIES], canDelegate: true,
      issuedAt: now, expiresAt: now + STEP_UP_TTL_MS, grantTtlMs: null, enrollUrl: new URL('/v1/devices/enroll', this.host.accountUrl).href, deviceSigningPublicKey: input.deviceKey,
    };
    const { signature, ...assertion } = signAsPasskey(registration, privateKey, sha256(deviceInvitePayload(invite)));
    const issued: SignedDeviceInvite = { invite, signature, issuer: { kind: 'passkey', credentialId: registration.credentialId, registration: signed, ...assertion } };
    return this.host.storage.transactionSync((): CredentialVaultResult<{ principalId: string; returning: boolean }> => {
      const rule = this.rules().find((candidate) => candidate.organizationId === input.organizationId);
      if (!rule?.on || rule.writers !== input.writers || this.key()?.registration_json !== row.registration_json) return refuse('JOIN_OFF', 'Who can join changed just now. Try again.');
      const standing = this.standing(input.identity, input.principalIds);
      if (standing.status !== 'free') return refuse(standing.status === 'member' ? 'JOIN_MEMBER' : 'JOIN_REMOVED', standing.status === 'member' ? 'You’re on the team already' : 'You were removed from this team');
      const principalId = standing.returning ?? `p-${crypto.randomUUID()}`;
      const admitted = this.host.admitDevice({ invite: issued, binding: input.binding, principalId });
      if (admitted.status === 'error') return admitted;
      const name = input.identity.name?.trim() || input.identity.login;
      if (standing.returning === null) this.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status, email) VALUES (?, 'person', ?, ?, 'member', 'active', NULL)", principalId, name, now);
      else this.sql.exec("UPDATE principals SET status = 'active', account_role = 'member' WHERE principal_id = ?", principalId);
      this.sql.exec(`INSERT INTO github_joiners(principal_id, github_id, login, organization_id, organization_login, joined_at, applied) VALUES (?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(principal_id) DO UPDATE SET login = excluded.login, organization_id = excluded.organization_id, organization_login = excluded.organization_login, joined_at = excluded.joined_at, applied = 0`,
      principalId, input.identity.id, input.identity.login, rule.organizationId, rule.organization, now);
      return { status: 'ok', value: { principalId, returning: standing.returning !== null } };
    });
  }

  /** Records that somebody's projects are applied, once: audited, and told to the Owners and Admins. */
  applied(principalId: string, projects: readonly NewsProject[]): boolean {
    return this.host.storage.transactionSync(() => {
      const row = this.sql.exec<{ login: string; organization_login: string }>('UPDATE github_joiners SET applied = 1 WHERE principal_id = ? AND applied = 0 RETURNING login, organization_login', principalId).toArray()[0];
      if (!row) return false;
      this.host.audit({ actor: principalId, action: 'github.join', subject: principalId, detail: { organization: row.organization_login, login: row.login, projects: projects.map((project) => `${project.projectId}:${project.roleId}`) } });
      this.tell({ kind: 'joined', principalId, organization: row.organization_login, projects });
      return true;
    });
  }

  /** What GitHub calls somebody now, and the organization they are in this team by. */
  followed(principalId: string, now: { login: string; organizationId: number; organization: string }): void {
    this.sql.exec('UPDATE github_joiners SET login = ?, organization_id = ?, organization_login = ? WHERE principal_id = ?', now.login, now.organizationId, now.organization, principalId);
  }

  /** Audits a project role GitHub gave, changed or took; `actor`: who gave the role back to GitHub, else the system. */
  recordRole(principalId: string, change: RoleChange, actor: string): void {
    this.host.audit({ actor, action: 'github.role', subject: principalId, projectId: change.projectId, detail: { projectId: change.projectId, from: change.from ?? '', to: change.to ?? '' } });
  }

  /** Somebody removed by hand can't join with GitHub again. `accounts`: whom GitSpace knows them as there, each with its
   * number when GitHub gave it. */
  bar(principalId: string, accounts: readonly { login: string; id: number | null }[]): void {
    for (const account of accounts) {
      this.sql.exec('INSERT INTO github_barred(principal_id, github_id, login, barred_at) VALUES (?, ?, ?, ?) ON CONFLICT(principal_id, login) DO UPDATE SET github_id = COALESCE(excluded.github_id, github_id)',
        principalId, account.id, account.login.toLowerCase(), Date.now());
    }
  }

  /** The accounts on GitHub the vault knows `principalId` by: the one they joined as, and those they connected. */
  accountsOf(principalId: string): { login: string; id: number | null }[] {
    const joined = this.sql.exec<{ login: string; github_id: number }>('SELECT login, github_id FROM github_joiners WHERE principal_id = ?', principalId).toArray().map((row) => ({ login: row.login, id: row.github_id }));
    const connected = this.sql.exec<{ login: string }>('SELECT login FROM github_person_tokens WHERE principal_id = ?', principalId).toArray().map((row) => ({ login: row.login, id: null }));
    return [...joined, ...connected.filter((account) => !joined.some((known) => known.login.toLowerCase() === account.login.toLowerCase()))];
  }

  /** Leaves each Owner and Admin the news. That an Owner left their organization is told once. */
  tell(news: JoinNews): void {
    const now = Date.now();
    this.sql.exec('DELETE FROM team_news WHERE at < ?', now - NEWS_KEPT_MS);
    if (news.kind === 'stays' && this.sql.exec("SELECT 1 FROM team_news WHERE kind = 'stays' AND subject = ? AND organization = ?", news.principalId, news.organization).toArray().length > 0) return;
    for (const { principal_id: reader } of this.sql.exec<{ principal_id: string }>("SELECT principal_id FROM principals WHERE kind = 'person'").toArray()) {
      const role = this.host.activeRole(reader);
      if (role === null || role === 'member') continue;
      this.sql.exec('INSERT INTO team_news(reader, at, kind, subject, organization, projects_json) VALUES (?, ?, ?, ?, ?, ?)', reader, now, news.kind, news.principalId, news.organization, JSON.stringify(news.projects));
    }
  }

  /** `reader`'s own copies of the news not cleared yet, newest first. */
  news(reader: string): JoinNewsCopy[] {
    return this.sql.exec<{ id: number; at: number; kind: string; subject: string; name: string | null; organization: string; projects_json: string }>(`
      SELECT n.id, n.at, n.kind, n.subject, COALESCE(p.display_name, p.email) AS name, n.organization, n.projects_json FROM team_news n LEFT JOIN principals p ON p.principal_id = n.subject
      WHERE n.reader = ? AND n.cleared_at IS NULL ORDER BY n.id DESC LIMIT 50
    `, reader).toArray().map((row) => ({
      id: row.id, at: new Date(row.at).toISOString(), kind: z.enum(['joined', 'left', 'stays', 'lost', 'gained']).parse(row.kind), principalId: row.subject, name: row.name ?? row.subject,
      organization: row.organization, projects: NEWS_PROJECTS.parse(JSON.parse(row.projects_json)),
    }));
  }

  clearNews(reader: string, ids: readonly number[]): number {
    return this.sql.exec('UPDATE team_news SET cleared_at = ? WHERE reader = ? AND cleared_at IS NULL AND id IN (SELECT value FROM json_each(?))', Date.now(), reader, JSON.stringify(ids)).rowsWritten;
  }
}
