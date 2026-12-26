import {
  credentialProtocolBase64, decodeBase64Url, deviceGrantDependency, signedJoinAdmissionSchema, signedJoinRuleSchema, verifyJoinAdmission, verifyJoinRule, verifyWebAuthnRegistration,
  type DeviceGrantRecord, type JoinRulesProof, type SignedJoinRule, type SignedPasskeyRegistration,
} from '@gitspace/protocol';
import type { AuditChange } from '@gitspace/protocol/audit';
import { JoinAnswerSchema, type JoinAnswer, type JoinAsk, type JoinRequest, type JoinState, type KeptOut, type TeamNews } from '@gitspace/protocol/people-contract';
import { whyAccount, type AccountRole } from '@gitspace/protocol/teams';
import { z } from 'zod';
import type { CredentialVaultResult, TeamActor } from './application.js';

/**
 * Joining with GitHub, the credential vault's half (docs/TEAMS-DESIGN.md, "Joining with GitHub"): which organizations'
 * members may join, who asked to, who joined as whom, and who was removed and may not come back this way. What GitHub says
 * is read by the GitHub App's object (`github-app.ts`), never here; a person and an organization are known by GitHub's
 * numbers, since a name on GitHub can change hands.
 *
 * Everybody's sign-in rests on a browser of somebody who may let people in: for an invitation, the inviter's. Nobody is
 * there when someone joins, so they make their passkey and ask, and the next open browser of an Owner or Admin signs its
 * registration, as a browser signs any passkey's, and beside it that a new Member has it (`JoinAdmission`). It does so only
 * for an organization whose rule an Owner or Admin signed as they let its members join, which it checks itself.
 */
export const GITHUB_JOIN_TABLES = `
  -- signed_rule: what the browser of whoever let people in signed (SignedJoinRule).
  CREATE TABLE IF NOT EXISTS github_join_rules (
    organization_id INTEGER PRIMARY KEY, organization_login TEXT NOT NULL, is_on INTEGER NOT NULL, writers INTEGER NOT NULL,
    kept INTEGER NOT NULL DEFAULT 0, changed_by TEXT NOT NULL, changed_at INTEGER NOT NULL, signed_rule TEXT
  );
  CREATE TABLE IF NOT EXISTS github_joiners (
    principal_id TEXT PRIMARY KEY, github_id INTEGER NOT NULL UNIQUE, login TEXT NOT NULL, organization_id INTEGER NOT NULL,
    organization_login TEXT NOT NULL, joined_at INTEGER NOT NULL, applied INTEGER NOT NULL DEFAULT 0
  );
  -- Who asked to join, once per account on GitHub. state: 'waiting', 'in' (as principal_id, signed for by signed_by) or
  -- 'refused' (refusal_json, for their page). told_at: when the Owners and Admins were told they wait.
  CREATE TABLE IF NOT EXISTS github_join_requests (
    request_id TEXT PRIMARY KEY, github_id INTEGER NOT NULL UNIQUE, login TEXT NOT NULL, name TEXT NOT NULL, organization_id INTEGER NOT NULL,
    organization_login TEXT NOT NULL, passkey_json TEXT NOT NULL, asked_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    state TEXT NOT NULL, refusal_json TEXT, principal_id TEXT, signed_by TEXT, told_at INTEGER
  );
  -- The accounts on GitHub people signed in with, by number: GitHub said so to GitSpace. A login somebody types is never here.
  CREATE TABLE IF NOT EXISTS github_proven_accounts (
    principal_id TEXT NOT NULL, github_id INTEGER NOT NULL, login TEXT NOT NULL, proven_at INTEGER NOT NULL, PRIMARY KEY (principal_id, github_id)
  );
  -- People removed by hand, who can't join with GitHub again. github_id: null while GitSpace has no number to keep them out
  -- by: GitHub has not said whose login it is, or (login_unfound) knows nobody by it.
  CREATE TABLE IF NOT EXISTS github_kept_out (
    principal_id TEXT NOT NULL, login TEXT NOT NULL, github_id INTEGER, kept_by TEXT NOT NULL, kept_at INTEGER NOT NULL, login_unfound INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (principal_id, login)
  );
  CREATE TABLE IF NOT EXISTS team_news (
    id INTEGER PRIMARY KEY AUTOINCREMENT, reader TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL,
    organization TEXT NOT NULL, projects_json TEXT NOT NULL, cleared_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS team_news_by_reader ON team_news(reader, id);
`;

const NEWS_KEPT_MS = 90 * 24 * 60 * 60_000;
const NEWS_PROJECTS = z.array(z.object({ projectId: z.string(), roleId: z.string() }));
/** Somebody who asked waits this long for a browser of an Owner or Admin, then asks again. */
export const JOIN_WAIT_MS = 7 * 24 * 60 * 60_000;
/** The Owners and Admins are told of somebody who waits longer than this. */
export const JOIN_TELL_MS = 10 * 60_000;
/** How far the clock of the browser that signs may be off. */
const SIGNED_CLOCK_SKEW_MS = 60_000;

const PasskeySchema = z.object({ credentialId: z.string(), publicKey: z.string(), algorithm: z.number(), backupEligible: z.boolean(), transports: z.array(z.string()), signCount: z.number() });
type HeldPasskey = z.infer<typeof PasskeySchema>;
type Refused = Extract<JoinAnswer, { status: 'refused' }>;

/** Somebody on GitHub, by GitHub's number, with their login and shown name now. */
export interface GitHubIdentity { id: number; login: string; name: string | null }
/** `signed`: the rule as the browser of whoever turned it on signed it (`signedJoinRuleSchema`), while they are an Owner or
 * Admin; else null, and nobody gets in by it (`confirmed` false). */
export interface JoinRule { organizationId: number; organization: string; on: boolean; writers: boolean; kept: boolean; changedBy: string; changedAt: number; signed: SignedJoinRule | null; confirmed: boolean }
/** Somebody who joined with GitHub. `pending`: their projects are not applied yet. */
export interface Joiner { principalId: string; githubId: number; login: string; organizationId: number; organization: string; joinedAt: number; pending: boolean; accountRole: AccountRole }
/** Whether somebody signed in with GitHub may join: `member`, they are on the team; `removed`, somebody removed them. */
export type JoinStanding = 'member' | 'removed' | 'free';
export type NewsProject = z.infer<typeof NEWS_PROJECTS>[number];
/** What the Owners and Admins are told of a person, and one reader's copy of it. */
export interface JoinNews { kind: TeamNews['kind']; principalId: string; organization: string; projects: readonly NewsProject[] }
export interface JoinNewsCopy extends Omit<TeamNews, 'projects'> { projects: NewsProject[] }
/** A project role that changed; null: not in the project. */
export interface RoleChange { projectId: string; from: string | null; to: string | null }
/** What became of somebody who asked. */
export type AskedState = { state: 'waiting'; identity: GitHubIdentity; since: number } | { state: 'in'; principalId: string; name: string } | { state: 'refused'; answer: Refused };
/** The browser of an Owner or Admin lets in somebody who asked: the rule they join by (`writers` as GitHub was read for),
 * and what it signed. */
export interface Admission { requestId: string; organizationId: number; writers: boolean; signed: string; actor: TeamActor }

interface RequestRow extends Record<string, SqlStorageValue> {
  request_id: string; github_id: number; login: string; name: string; organization_id: number; organization_login: string; passkey_json: string; asked_at: number;
  state: string; refusal_json: string | null; principal_id: string | null;
}

/** What the vault lends this module. */
export interface GitHubJoinHost {
  storage: DurableObjectStorage;
  accountUrl: string;
  config(): { user_id: string; root_public_key: string } | undefined;
  deviceGrant(deviceId: string): DeviceGrantRecord | null;
  /** Records a passkey, signed for by another person's browser, as `principalId`'s, in the caller's transaction. */
  addPasskey(input: { registration: SignedPasskeyRegistration; signCount: number; principalId: string }): CredentialVaultResult<null>;
  /** The account role of an active principal; null for anyone else. */
  activeRole(principalId: string): AccountRole | null;
  audit(change: AuditChange): void;
}

function refuse(code: string, message: string): CredentialVaultResult<never> {
  return { status: 'error', error: { code, message } };
}

export class GitHubJoinVault {
  constructor(private readonly host: GitHubJoinHost) {}

  private get sql(): SqlStorage {
    return this.host.storage.sql;
  }

  rules(): JoinRule[] {
    return this.sql.exec<{ organization_id: number; organization_login: string; is_on: number; writers: number; kept: number; changed_by: string; changed_at: number; signed_rule: string | null }>('SELECT organization_id, organization_login, is_on, writers, kept, changed_by, changed_at, signed_rule FROM github_join_rules ORDER BY organization_id').toArray()
      .map((row) => {
        const signed = row.signed_rule === null ? null : signedJoinRuleSchema.parse(JSON.parse(row.signed_rule));
        const confirmed = signed !== null && whyAccount(this.host.activeRole(signed.rule.principalId), 'account.team') === null;
        return { organizationId: row.organization_id, organization: row.organization_login, on: row.is_on === 1, writers: row.writers === 1, kept: row.kept === 1, changedBy: row.changed_by, changedAt: row.changed_at, signed: confirmed ? signed : null, confirmed };
      });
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

  // ── Whose account is whose ──

  /** GitHub told GitSpace that `principalId` signed in as `account`. */
  prove(principalId: string, account: Pick<GitHubIdentity, 'id' | 'login'>): void {
    this.sql.exec('INSERT INTO github_proven_accounts(principal_id, github_id, login, proven_at) VALUES (?, ?, ?, ?) ON CONFLICT(principal_id, github_id) DO UPDATE SET login = excluded.login, proven_at = excluded.proven_at', principalId, account.id, account.login, Date.now());
  }

  /** The people whose kept GitHub sign-in GitSpace has no number for: they connected before it kept one. */
  unproven(principalId: string | null): { principalId: string; login: string }[] {
    return this.sql.exec<{ principal_id: string; login: string }>(`SELECT DISTINCT t.principal_id, t.login FROM github_person_tokens t
      WHERE (? IS NULL OR t.principal_id = ?) AND NOT EXISTS (SELECT 1 FROM github_proven_accounts p WHERE p.principal_id = t.principal_id AND lower(p.login) = lower(t.login))`, principalId, principalId).toArray()
      .map((row) => ({ principalId: row.principal_id, login: row.login }));
  }

  /** Whether `account` is on the team, was removed, or may join. Somebody on the team is never signed in this way, only told
   * they are on it. What GitSpace has no number for goes by login, and lets nobody in. */
  standing(account: Pick<GitHubIdentity, 'id' | 'login'>): JoinStanding {
    const theirs = this.sql.exec<{ principal_id: string }>('SELECT principal_id FROM github_joiners WHERE github_id = ? UNION SELECT principal_id FROM github_proven_accounts WHERE github_id = ?', account.id, account.id).toArray().map((row) => row.principal_id);
    const unproven = this.unproven(null).filter((entry) => entry.login.toLowerCase() === account.login.toLowerCase()).map((entry) => entry.principalId);
    if ([...theirs, ...unproven].some((principalId) => this.host.activeRole(principalId) !== null)) return 'member';
    return this.sql.exec('SELECT 1 FROM github_kept_out WHERE github_id = ? OR (github_id IS NULL AND lower(login) = lower(?))', account.id, account.login).toArray().length > 0 ? 'removed' : 'free';
  }

  // ── People removed by hand ──

  /** Somebody `by` removes can't join with GitHub again, with any account they signed in with there, and with `named`, whom
   * `by` says they are there. In the caller's transaction. Answers whether GitHub still has to say whose a login is. */
  keepOut(principalId: string, by: string, named: { login: string; id: number | null } | null): boolean {
    const proven = this.sql.exec<{ login: string; github_id: number }>('SELECT login, github_id FROM github_proven_accounts WHERE principal_id = ? UNION SELECT login, github_id FROM github_joiners WHERE principal_id = ?', principalId, principalId).toArray().map((row) => ({ login: row.login, id: row.github_id }));
    const accounts = [...proven, ...this.unproven(principalId).map((entry) => ({ login: entry.login, id: null })), ...(named === null ? [] : [named])];
    for (const account of accounts) {
      this.sql.exec('INSERT INTO github_kept_out(principal_id, login, github_id, kept_by, kept_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(principal_id, login) DO UPDATE SET github_id = COALESCE(excluded.github_id, github_id), login_unfound = 0, kept_by = excluded.kept_by, kept_at = excluded.kept_at',
        principalId, account.login.toLowerCase(), account.id, by, Date.now());
    }
    return this.toIdentify(principalId).length > 0;
  }

  /** The logins GitHub still has to say the number of; not those it knows nobody by. */
  toIdentify(principalId: string): string[] {
    return this.sql.exec<{ login: string }>('SELECT login FROM github_kept_out WHERE principal_id = ? AND github_id IS NULL AND login_unfound = 0', principalId).toArray().map((row) => row.login);
  }

  /** GitHub said whose `login` is. null: nobody's, by now or ever; they may have another one, so somebody has to say who they
   * are there (`settle`). */
  identified(principalId: string, login: string, id: number | null): void {
    this.sql.exec('UPDATE github_kept_out SET github_id = ?, login_unfound = ? WHERE principal_id = ? AND login = ? AND github_id IS NULL', id, id === null ? 1 : 0, principalId, login);
  }

  /** An Owner lets somebody who was removed join again, with every login their account is kept out by. */
  letBack(input: { principalId: string; login: string; actor: TeamActor }): CredentialVaultResult<null> {
    return this.host.storage.transactionSync((): CredentialVaultResult<null> => {
      const forbidden = whyAccount(this.host.activeRole(input.actor.principalId), 'account.owners');
      if (forbidden) return refuse('ACCOUNT_ROLE_FORBIDDEN', forbidden);
      const row = this.sql.exec<{ github_id: number | null }>('SELECT github_id FROM github_kept_out WHERE principal_id = ? AND login = ?', input.principalId, input.login).toArray()[0];
      if (!row) return { status: 'ok', value: null };
      this.sql.exec('DELETE FROM github_kept_out WHERE (principal_id = ? AND login = ?) OR github_id = ?', input.principalId, input.login, row.github_id);
      this.host.audit({ actor: input.actor.principalId, action: 'github.let-back', subject: input.principalId, detail: { login: input.login }, via: input.actor.via ?? null, viaDevice: input.actor.viaDevice ?? null });
      return { status: 'ok', value: null };
    });
  }

  /** An Owner or Admin settles whom a removal keeps out where GitHub has no number for the login: by `correct`, their account
   * there, or by nothing when nobody can say. */
  settle(input: { principalId: string; login: string; correct: Pick<GitHubIdentity, 'id' | 'login'> | null; actor: TeamActor }): CredentialVaultResult<null> {
    return this.host.storage.transactionSync((): CredentialVaultResult<null> => {
      const forbidden = whyAccount(this.host.activeRole(input.actor.principalId), 'account.team');
      if (forbidden) return refuse('ACCOUNT_ROLE_FORBIDDEN', forbidden);
      const row = this.sql.exec<{ kept_by: string; kept_at: number }>('DELETE FROM github_kept_out WHERE principal_id = ? AND login = ? AND github_id IS NULL RETURNING kept_by, kept_at', input.principalId, input.login).toArray()[0];
      if (!row) return refuse('KEPT_OUT_SETTLED', 'This is settled already. Look again at who can’t join.');
      if (input.correct) this.sql.exec('INSERT INTO github_kept_out(principal_id, login, github_id, kept_by, kept_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(principal_id, login) DO UPDATE SET github_id = excluded.github_id, login_unfound = 0', input.principalId, input.correct.login.toLowerCase(), input.correct.id, row.kept_by, row.kept_at);
      this.host.audit({ actor: input.actor.principalId, action: 'github.kept-out', subject: input.principalId, detail: { login: input.login, correct: input.correct?.login ?? '' }, via: input.actor.via ?? null, viaDevice: input.actor.viaDevice ?? null });
      return { status: 'ok', value: null };
    });
  }

  private keptOut(): KeptOut[] {
    return this.sql.exec<{ principal_id: string; name: string; login: string; github_id: number | null; login_unfound: number; by_name: string; kept_at: number }>(`
      SELECT k.principal_id, COALESCE(p.display_name, p.email, k.principal_id) AS name, k.login, k.github_id, k.login_unfound, COALESCE(b.display_name, b.email, k.kept_by) AS by_name, k.kept_at
      FROM github_kept_out k LEFT JOIN principals p ON p.principal_id = k.principal_id LEFT JOIN principals b ON b.principal_id = k.kept_by ORDER BY k.kept_at DESC, k.login
    `).toArray().map((row) => ({ principalId: row.principal_id, name: row.name, login: row.login, githubId: row.github_id, notFound: row.login_unfound === 1, by: row.by_name, at: new Date(row.kept_at).toISOString() }));
  }

  // ── Who may join ──

  /**
   * Lets the members of `organization` join, changes who may, or stops it, as `actor`, whose role (read here) manages the
   * team. Letting people in needs the passkey the request was confirmed with, and what `actor`'s browser signed then: the
   * other browsers let nobody in without it. Stopping it ends every request to join from there.
   */
  set(input: { organizationId: number; organization: string; on: boolean; writers: boolean; signed: string | null; actor: TeamActor }): CredentialVaultResult<JoinRule[]> {
    return this.host.storage.transactionSync((): CredentialVaultResult<JoinRule[]> => {
      const forbidden = whyAccount(this.host.activeRole(input.actor.principalId), 'account.team');
      if (forbidden) return refuse('ACCOUNT_ROLE_FORBIDDEN', forbidden);
      if (input.on && !input.actor.confirmedWith) return refuse('STEP_UP_REQUIRED', 'Confirm this with your passkey');
      const signed = input.on ? this.signedRule(input) : null;
      if (input.on && signed === null) return refuse('INVALID_JOIN_RULE', 'This browser did not sign who may join. Reload the page and try again.');
      this.sql.exec(`INSERT INTO github_join_rules(organization_id, organization_login, is_on, writers, kept, changed_by, changed_at, signed_rule) VALUES (?, ?, ?, ?, 0, ?, ?, ?)
        ON CONFLICT(organization_id) DO UPDATE SET organization_login = excluded.organization_login, is_on = excluded.is_on, writers = excluded.writers, kept = 0, changed_by = excluded.changed_by, changed_at = excluded.changed_at, signed_rule = excluded.signed_rule`,
      input.organizationId, input.organization, input.on ? 1 : 0, input.writers ? 1 : 0, input.actor.principalId, Date.now(), signed && JSON.stringify(signed));
      if (!input.on) for (const row of this.waiting()) if (row.organization_id === input.organizationId) this.end(row.request_id, { status: 'refused', reason: 'off', login: row.login, organization: null, owners: [] });
      this.host.audit({ actor: input.actor.principalId, action: 'github-join.set', subject: null, detail: { organization: input.organization, organizationId: String(input.organizationId), who: !input.on ? 'nobody' : input.writers ? 'writers' : 'everyone' }, confirmedWith: input.on ? input.actor.confirmedWith ?? null : null, via: input.actor.via ?? null, viaDevice: input.actor.viaDevice ?? null });
      return { status: 'ok', value: this.rules() };
    });
  }

  /** The rule `input` asks for as the browser that asks signed it just now, for its own person; null when it did not. */
  private signedRule(input: { organizationId: number; writers: boolean; signed: string | null; actor: TeamActor }): SignedJoinRule | null {
    const config = this.host.config();
    if (!config || input.signed === null) return null;
    let raw: unknown;
    try { raw = JSON.parse(input.signed); } catch { return null; }
    const signed = signedJoinRuleSchema.safeParse(raw);
    if (!signed.success || signed.data.signer.deviceId !== input.actor.deviceId) return null;
    const rule = verifyJoinRule(signed.data, credentialProtocolBase64.decode(config.root_public_key), (id) => this.host.deviceGrant(id));
    return rule?.userId === config.user_id && rule.organizationId === input.organizationId && rule.writers === input.writers && rule.principalId === input.actor.principalId
      && Math.abs(rule.issuedAt - Date.now()) <= SIGNED_CLOCK_SKEW_MS ? signed.data : null;
  }

  /** The people who joined from an organization the App is gone from stay, and nobody is asked about it again. */
  keep(organizationId: number, organization: string, by: string): void {
    this.sql.exec('INSERT INTO github_join_rules(organization_id, organization_login, is_on, writers, kept, changed_by, changed_at) VALUES (?, ?, 0, 0, 1, ?, ?) ON CONFLICT(organization_id) DO UPDATE SET kept = 1',
      organizationId, organization, by, Date.now());
  }

  /** An organization's name now, wherever the vault shows it. */
  renamed(organizationId: number, organization: string): void {
    for (const table of ['github_join_rules', 'github_joiners', 'github_join_requests']) this.sql.exec(`UPDATE ${table} SET organization_login = ? WHERE organization_id = ? AND organization_login <> ?`, organization, organizationId, organization);
  }

  // ── Asking to join ──

  /** Keeps that `identity` asks to join from an organization that lets people join, with the passkey their browser made for
   * `challenge`. Asking again takes the place of what they asked before. Answers the request's id. */
  ask(input: { identity: GitHubIdentity; organizationId: number; challenge: string; ask: JoinAsk }): CredentialVaultResult<{ requestId: string }> {
    const url = new URL(this.host.accountUrl);
    const key = verifyWebAuthnRegistration(input.ask.attestation, { challenge: decodeBase64Url(input.challenge), rpId: url.hostname, origin: url.origin });
    if (!key) return refuse('INVALID_PASSKEY', 'Your authenticator’s answer did not verify. Create the passkey again.');
    const passkey: HeldPasskey = { credentialId: key.credentialId, publicKey: key.publicKey, algorithm: key.algorithm, backupEligible: key.backupEligible, transports: input.ask.transports, signCount: key.signCount };
    return this.host.storage.transactionSync((): CredentialVaultResult<{ requestId: string }> => {
      const rule = this.rules().find((candidate) => candidate.organizationId === input.organizationId);
      if (!rule?.on) return refuse('JOIN_OFF', 'Nobody can join with GitHub now');
      const standing = this.standing(input.identity);
      if (standing !== 'free') return refuse(standing === 'member' ? 'JOIN_MEMBER' : 'JOIN_REMOVED', standing === 'member' ? 'You’re on the team already' : 'You were removed from this team');
      const now = Date.now();
      const requestId = crypto.randomUUID();
      this.sql.exec('DELETE FROM github_join_requests WHERE github_id = ? OR expires_at <= ?', input.identity.id, now);
      this.sql.exec("INSERT INTO github_join_requests(request_id, github_id, login, name, organization_id, organization_login, passkey_json, asked_at, expires_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting')",
        requestId, input.identity.id, input.identity.login, input.identity.name?.trim() || input.identity.login, rule.organizationId, rule.organization, JSON.stringify(passkey), now, now + JOIN_WAIT_MS);
      return { status: 'ok', value: { requestId } };
    });
  }

  private request(requestId: string): RequestRow | undefined {
    return this.sql.exec<RequestRow>('SELECT request_id, github_id, login, name, organization_id, organization_login, passkey_json, asked_at, state, refusal_json, principal_id FROM github_join_requests WHERE request_id = ? AND expires_at > ?', requestId, Date.now()).toArray()[0];
  }

  private waiting(): RequestRow[] {
    return this.sql.exec<RequestRow>("SELECT request_id, github_id, login, name, organization_id, organization_login, passkey_json, asked_at, state, refusal_json, principal_id FROM github_join_requests WHERE state = 'waiting' AND expires_at > ? ORDER BY asked_at", Date.now()).toArray();
  }

  /** What became of a request; null once it expired or another took its place. */
  asked(requestId: string): AskedState | null {
    const row = this.request(requestId);
    if (!row) return null;
    if (row.state === 'refused' && row.refusal_json !== null) {
      const answer = JoinAnswerSchema.parse(JSON.parse(row.refusal_json));
      if (answer.status === 'refused') return { state: 'refused', answer };
    }
    // Off the team since: their visit is over.
    if (row.state === 'in' && row.principal_id !== null) return this.host.activeRole(row.principal_id) === null ? null : { state: 'in', principalId: row.principal_id, name: row.name };
    return { state: 'waiting', identity: { id: row.github_id, login: row.login, name: row.name }, since: row.asked_at };
  }

  /** Whether somebody who was removed is not kept out by number yet. Whoever asks to join then may be them, under another
   * login. */
  private held(): boolean {
    return this.sql.exec('SELECT 1 FROM github_kept_out WHERE github_id IS NULL LIMIT 1').toArray().length > 0;
  }

  /** Who waits for a browser of an Owner or Admin, for that browser; `open`: whether joining is on anywhere. `proof`: the
   * rules as they were signed, with what that browser checks them by (`confirmedJoinOrganizations`). */
  requests(): { open: boolean; held: boolean; requests: JoinRequest[]; proof: string } {
    const rules = this.rules().filter((rule) => rule.on);
    const open = new Set(rules.map((rule) => rule.organizationId));
    return {
      open: open.size > 0, held: this.held(),
      requests: this.waiting().filter((row) => open.has(row.organization_id)).map((row) => {
        const { signCount: _, ...passkey } = PasskeySchema.parse(JSON.parse(row.passkey_json));
        return { requestId: row.request_id, githubId: row.github_id, login: row.login, name: row.name, organizationId: row.organization_id, organization: row.organization_login, since: new Date(row.asked_at).toISOString(), passkey };
      }),
      proof: JSON.stringify(this.proof(rules)),
    };
  }

  private proof(rules: readonly JoinRule[]): JoinRulesProof {
    const signed = rules.flatMap((rule) => rule.signed ?? []);
    const grants = new Map<string, DeviceGrantRecord>();
    for (const { signer } of signed) {
      for (let deviceId: string | null = signer.deviceId; deviceId !== null && !grants.has(deviceId);) {
        const grant = this.host.deviceGrant(deviceId);
        if (grant) grants.set(deviceId, grant);
        deviceId = grant && deviceGrantDependency(grant);
      }
    }
    return { rootPublicKey: this.host.config()?.root_public_key ?? '', rules: signed, grants: [...grants.values()] };
  }

  /** What keeps everybody new out while joining is on, for the Owners and Admins: the organizations whose rule nobody who
   * may has signed (`by`: who turned it on last), and who was removed without a number to keep them out by. */
  blocked(): { unconfirmed: { organizationId: number; organization: string; by: string; since: string }[]; unnumbered: KeptOut[] } {
    const rules = this.rules().filter((rule) => rule.on);
    return {
      unconfirmed: rules.filter((rule) => !rule.confirmed).map((rule) => ({ organizationId: rule.organizationId, organization: rule.organization, by: rule.changedBy, since: new Date(rule.changedAt).toISOString() })),
      unnumbered: rules.length === 0 ? [] : this.keptOut().filter((row) => row.githubId === null),
    };
  }

  /** What People & roles shows of the vault's side: who waits, and who is kept out. */
  shown(): Pick<JoinState, 'waiting' | 'keptOut'> {
    return { waiting: this.requests().requests.map(({ requestId, login, name, organization, since }) => ({ requestId, login, name, organization, since })), keptOut: this.keptOut() };
  }

  /** Ends a request with why, for the page of whoever asked. */
  end(requestId: string, answer: Refused): void {
    this.sql.exec("UPDATE github_join_requests SET state = 'refused', refusal_json = ? WHERE request_id = ? AND state = 'waiting'", JSON.stringify(answer), requestId);
  }

  /** Everybody who waited `JOIN_TELL_MS` and was not told of yet, who is with this. */
  tellWaiting(now: number): { name: string; login: string; organization: string }[] {
    return this.sql.exec<{ name: string; login: string; organization_login: string }>(
      "UPDATE github_join_requests SET told_at = ? WHERE state = 'waiting' AND told_at IS NULL AND asked_at <= ? AND expires_at > ? RETURNING name, login, organization_login", now, now - JOIN_TELL_MS, now,
    ).toArray().map((row) => ({ name: row.name, login: row.login, organization: row.organization_login }));
  }

  /** When somebody will have waited long enough to tell of; Infinity while nobody waits untold. */
  nextTell(): number {
    const first = this.sql.exec<{ at: number | null }>("SELECT MIN(asked_at) AS at FROM github_join_requests WHERE state = 'waiting' AND told_at IS NULL").one().at;
    return first === null ? Infinity : first + JOIN_TELL_MS;
  }

  /**
   * Lets in somebody who asked, who may join from `organizationId` as GitHub answered just now, with what the browser of an
   * Owner or Admin signed: a person new to the team with team role Member, under the id that browser picked, with the
   * passkey they made and nothing else. The rule GitHub was read for has to stand still, confirmed by who signed it, and
   * they have to be free to join; and nobody gets in while somebody who was removed is not kept out by number, since it
   * may be them. All of it commits together. Their projects are applied next (`applied`).
   */
  admit(input: Admission): CredentialVaultResult<{ principalId: string }> {
    const config = this.host.config();
    if (!config) return refuse('VAULT_UNCONFIGURED', 'This team has no credential vault');
    let raw: unknown;
    try { raw = JSON.parse(input.signed); } catch { return refuse('INVALID_ADMISSION', 'What this browser signed can’t be read'); }
    const signed = signedJoinAdmissionSchema.safeParse(raw);
    if (!signed.success) return refuse('INVALID_ADMISSION', 'What this browser signed is not for somebody who asked to join');
    const { registration, admission } = signed.data;
    return this.host.storage.transactionSync((): CredentialVaultResult<{ principalId: string }> => {
      const forbidden = whyAccount(this.host.activeRole(input.actor.principalId), 'account.team');
      if (forbidden) return refuse('ACCOUNT_ROLE_FORBIDDEN', forbidden);
      const now = Date.now();
      const row = this.request(input.requestId);
      if (row?.state === 'in' && row.principal_id !== null) return { status: 'ok', value: { principalId: row.principal_id } };
      if (row?.state !== 'waiting') return refuse('JOIN_REQUEST_GONE', 'They don’t wait to join any more');
      const rule = this.rules().find((candidate) => candidate.organizationId === input.organizationId);
      if (!rule?.on || rule.writers !== input.writers) return refuse('JOIN_OFF', 'Who can join changed just now. Try again.');
      const standing = this.standing({ id: row.github_id, login: row.login });
      if (standing !== 'free') return refuse(standing === 'member' ? 'JOIN_MEMBER' : 'JOIN_REMOVED', standing === 'member' ? 'They’re on the team already' : 'They were removed from this team');
      if (!rule.confirmed) return refuse('JOIN_UNCONFIRMED', `An Owner or Admin has to confirm joining from @${rule.organization} first, in Settings › People & roles`);
      if (this.held()) return refuse('JOIN_HELD', 'Nobody new gets in until an Owner or Admin says who somebody they removed is on GitHub, in Settings › People & roles');
      const { signCount, ...held } = PasskeySchema.parse(JSON.parse(row.passkey_json));
      const url = new URL(this.host.accountUrl);
      const { credentialId, publicKey, algorithm, backupEligible, transports, rpId, origin, createdAt } = registration.registration;
      if (JSON.stringify({ credentialId, publicKey, algorithm, backupEligible, transports }) !== JSON.stringify(held) || rpId !== url.hostname || origin !== url.origin
        || registration.signer.deviceId !== input.actor.deviceId || Math.abs(createdAt - now) > SIGNED_CLOCK_SKEW_MS || Math.abs(admission.issuedAt - now) > SIGNED_CLOCK_SKEW_MS
        || admission.userId !== config.user_id || admission.requestId !== row.request_id || admission.githubId !== row.github_id
        || verifyJoinAdmission(signed.data, credentialProtocolBase64.decode(config.root_public_key), (id) => this.host.deviceGrant(id)) === null) {
        return refuse('INVALID_ADMISSION', 'This browser did not sign for the passkey they made');
      }
      const { principalId } = admission;
      if (this.sql.exec('SELECT 1 FROM principals WHERE principal_id = ?', principalId).toArray().length > 0) return refuse('INVALID_ADMISSION', 'Somebody has this id already');
      this.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status, email) VALUES (?, 'person', ?, ?, 'member', 'active', NULL)", principalId, row.name, now);
      const added = this.host.addPasskey({ registration, signCount, principalId });
      if (added.status === 'error') { this.sql.exec('DELETE FROM principals WHERE principal_id = ?', principalId); return added; }
      // Whoever left with their organization and joins again is a new person here: the former one stays as they left.
      this.sql.exec('DELETE FROM github_joiners WHERE github_id = ?', row.github_id);
      this.sql.exec('INSERT INTO github_joiners(principal_id, github_id, login, organization_id, organization_login, joined_at, applied) VALUES (?, ?, ?, ?, ?, ?, 0)', principalId, row.github_id, row.login, rule.organizationId, rule.organization, now);
      this.prove(principalId, { id: row.github_id, login: row.login });
      this.sql.exec("UPDATE github_join_requests SET state = 'in', principal_id = ?, signed_by = ? WHERE request_id = ?", principalId, input.actor.principalId, row.request_id);
      return { status: 'ok', value: { principalId } };
    });
  }

  /** Records that somebody's projects are applied, once: audited, and told to the Owners and Admins. */
  applied(principalId: string, projects: readonly NewsProject[]): boolean {
    return this.host.storage.transactionSync(() => {
      const row = this.sql.exec<{ login: string; organization_login: string }>('UPDATE github_joiners SET applied = 1 WHERE principal_id = ? AND applied = 0 RETURNING login, organization_login', principalId).toArray()[0];
      if (!row) return false;
      const signedBy = this.sql.exec<{ signed_by: string | null }>('SELECT signed_by FROM github_join_requests WHERE principal_id = ?', principalId).toArray()[0]?.signed_by ?? '';
      this.host.audit({ actor: principalId, action: 'github.join', subject: principalId, detail: { organization: row.organization_login, login: row.login, projects: projects.map((project) => `${project.projectId}:${project.roleId}`), signedBy } });
      this.tell({ kind: 'joined', principalId, organization: row.organization_login, projects });
      return true;
    });
  }

  // ── Keeping up, and the news ──

  /** What GitHub calls somebody now, and the organization they are in this team by. */
  followed(principalId: string, now: { login: string; organizationId: number; organization: string }): void {
    this.sql.exec('UPDATE github_joiners SET login = ?, organization_id = ?, organization_login = ? WHERE principal_id = ?', now.login, now.organizationId, now.organization, principalId);
  }

  /** Audits a project role GitHub gave, changed or took; `actor`: who gave the role back to GitHub, else the system. */
  recordRole(principalId: string, change: RoleChange, actor: string): void {
    this.host.audit({ actor, action: 'github.role', subject: principalId, projectId: change.projectId, detail: { projectId: change.projectId, from: change.from ?? '', to: change.to ?? '' } });
  }

  /** Leaves each Owner and Admin the news. That an Owner left their organization is told once. */
  tell(news: JoinNews): void {
    if (news.kind === 'stays' && this.sql.exec("SELECT 1 FROM team_news WHERE kind = 'stays' AND subject = ? AND organization = ?", news.principalId, news.organization).toArray().length > 0) return;
    this.write(news.kind, news.principalId, news.organization, news.projects);
  }

  private write(kind: TeamNews['kind'], subject: string, organization: string, projects: readonly NewsProject[]): void {
    const now = Date.now();
    this.sql.exec('DELETE FROM team_news WHERE at < ?', now - NEWS_KEPT_MS);
    for (const { principal_id: reader } of this.sql.exec<{ principal_id: string }>("SELECT principal_id FROM principals WHERE kind = 'person'").toArray()) {
      const role = this.host.activeRole(reader);
      if (role === null || role === 'member') continue;
      this.sql.exec('INSERT INTO team_news(reader, at, kind, subject, organization, projects_json) VALUES (?, ?, ?, ?, ?, ?)', reader, now, kind, subject, organization, JSON.stringify(projects));
    }
  }

  /** `reader`'s own copies of the news not cleared yet, newest first. */
  news(reader: string): JoinNewsCopy[] {
    return this.sql.exec<{ id: number; at: number; kind: string; subject: string; name: string | null; login: string | null; organization: string; projects_json: string }>(`
      SELECT n.id, n.at, n.kind, n.subject, COALESCE(p.display_name, p.email) AS name, j.login, n.organization, n.projects_json
      FROM team_news n LEFT JOIN principals p ON p.principal_id = n.subject LEFT JOIN github_joiners j ON j.principal_id = n.subject
      WHERE n.reader = ? AND n.cleared_at IS NULL ORDER BY n.id DESC LIMIT 50
    `, reader).toArray().map((row) => {
      const kind = z.enum(['joined', 'left', 'stays', 'lost', 'gained']).parse(row.kind);
      return { id: row.id, at: new Date(row.at).toISOString(), kind, principalId: row.subject, name: row.name ?? row.subject, login: row.login, organization: row.organization, projects: NEWS_PROJECTS.parse(JSON.parse(row.projects_json)) };
    });
  }

  clearNews(reader: string, ids: readonly number[]): number {
    return this.sql.exec('UPDATE team_news SET cleared_at = ? WHERE reader = ? AND cleared_at IS NULL AND id IN (SELECT value FROM json_each(?))', Date.now(), reader, JSON.stringify(ids)).rowsWritten;
  }
}
