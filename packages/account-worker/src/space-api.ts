/**
 * Singleton Hosted Codemode API per workspace (`space_api`):
 * - Each workspace has at most ONE hosted Codemode API (`https://<account>/api/spaces/<workspaceId>/api/<route>`).
 * - Authored/proposed by workspace agents (or saved directly by people); agent proposals wait for human
 *   approval on `versionHash` (covering code + capability grants + limits).
 * - Authenticated by default via short-lived, audience-bound **ES256 OIDC JWTs** (reusing the P-256 keypair
 *   and JWKS rotation model from `service-tokens.ts` + `jose`), with `/.well-known/openid-configuration`,
 *   `/.well-known/jwks.json`, `jti` revocation, and key rotation.
 * - Shares `CodemodeStateStore` + `executeCodemodeUnit` (`WorkerLoader`, `globalOutbound: null`, leaf
 *   capabilities only — NO isolate nesting, NO repo/bash/web_browser).
 */
import { createLocalJWKSet, importJWK, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import {
  CODEMODE_CHANNEL_MAX,
  CodemodeApiStepResultSchema,
  CodemodeGitSpaceGrantSchema,
  SpaceApiDraftSchema,
  SpaceApiProposalSchema,
  analyzeCodemodeScript,
  codemodeActionPermitted,
  codemodeVersionHash,
  type CodemodeChannelView,
  type CodemodeJson,
  type CodemodeStepReceipt,
  type SpaceApiDraft,
  type SpaceApiDraftInput,
  type SpaceApiProposal,
  type SpaceApiSelfAction,
  type SpaceApiView,
  type CodemodeWorkspacesGrant,
} from '@gitspace/protocol/codemode-unit';
import type { DeviceScope } from '@gitspace/protocol';
import type { AccountRole } from '@gitspace/protocol/teams';
import { CodemodeStateStore, executeCodemodeUnit, type CodemodeHostServices } from './codemode-host.js';
import { olderAllow } from './older-grants.js';
import { createManagedKey, ManagedKeySchema, verifyingKeys, type ManagedJwks, type ManagedKey } from './service-tokens.js';

const SPACE_API_UNIT_ID = 'space-api';
export const SPACE_API_OIDC_DEFAULT_TTL_S = 15 * 60;
export const SPACE_API_OIDC_MAX_TTL_S = 60 * 60;
/** A timer whose run failed is tried again: after a minute at the soonest, an hour at the latest. */
const TIMER_RETRY_MIN_MS = 60_000;
const TIMER_RETRY_MAX_MS = 60 * 60_000;

type SpaceApiMetaRow = {
  id: number;
  project_id: string;
  workspace_id: string;
  revision: number;
  enabled: number;
  version_hash: string | null;
  active_json: string | null;
  proposal_json: string | null;
  active_whole_json: string | null;
  proposal_whole_json: string | null;
  approved_by: string | null;
  approved_at: number | null;
  updated_at: number;
};

type OidcKeyRow = {
  kid: string;
  public_key_json: string;
  private_jwk_json: string;
  created_at: number;
  signs_until: number;
  verifies_until: number;
};

export interface VerifiedOidcCaller {
  readonly kind: 'oidc';
  readonly jti: string;
  readonly sub: string;
  readonly iss: string;
  readonly aud: string;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly scopes: readonly string[];
  readonly exp: number;
}

export interface SpaceApiInvokeRequest {
  readonly route: string;
  readonly method: string;
  readonly channel?: string;
  readonly query?: Record<string, string>;
  readonly headers?: Record<string, string>;
  readonly body?: CodemodeJson;
  /** A script reads who calls: a person by their account id and name, `subject` being their device's id, and the app they
   * called from (null outside one); or a service by its token. */
  readonly caller?:
    | { readonly kind: 'person'; readonly subject: string; readonly principalId?: string; readonly name?: string | null; readonly app?: string | null }
    | VerifiedOidcCaller;
  /** The person behind a `person` caller: what a route does with the agent, they must be allowed to do themselves. */
  readonly asker?: SpaceApiAsker;
  /** The app of the workspace the call came from, by name. */
  readonly app?: string;
}

/** A person who calls a route. `prompts`, `administers`: what the device they call with may do; `scope`: what it reaches. */
export interface SpaceApiAsker {
  readonly principalId: string;
  readonly accountRole: AccountRole;
  readonly prompts: boolean;
  readonly administers: boolean;
  readonly scope: DeviceScope;
}

export interface SpaceApiInvokeResult {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: CodemodeJson;
  readonly summary: string;
  /** The workspace's values the answer was made from, by name. */
  readonly from: readonly string[];
  /** Of an answer that shows workspaces: of which projects, by id, and whether with the start of their last messages. */
  readonly workspaces?: { readonly projects: readonly string[]; readonly lastMessages: boolean };
  /** Null for a route that only shows values: no script ran. */
  readonly receipt: CodemodeStepReceipt | null;
  /** Populated only when the handler returned an allowed self-action that cleared the 4-layer host loop guard. */
  readonly action?: SpaceApiSelfAction;
  /** Populated when the handler requested a self-action that was blocked by capability grant, by what its caller may do, or by loop guard. */
  readonly actionBlockedReason?: string;
  readonly channel?: string;
}
export interface SpaceApiDryRunResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly status: number;
  readonly response: CodemodeJson;
  readonly state: CodemodeJson;
  readonly summary: string;
  readonly timerKey: string | null;
  readonly calls: CodemodeStepReceipt['calls'];
  readonly modelCalls: number;
  readonly durationMs: number;
}

/** Standard OpenID Connect Discovery document (`/.well-known/openid-configuration`) for GitSpace workload identity. */
export function buildOpenIdConfiguration(issuer: string): Record<string, unknown> {
  const cleanIssuer = issuer.replace(/\/+$/u, '');
  return {
    issuer: cleanIssuer,
    jwks_uri: `${cleanIssuer}/.well-known/jwks.json`,
    id_token_signing_alg_values_supported: ['ES256'],
    response_types_supported: ['id_token'],
    subject_types_supported: ['public'],
    claims_supported: ['iss', 'sub', 'aud', 'exp', 'iat', 'jti', 'project_id', 'workspace_id', 'scopes'],
  };
}

/** Canonical OIDC audience for a workspace's singleton Space API (or project-scoped when visibility='project'). */
export function spaceApiAudience(workspaceId: string): string {
  return `space-api:${workspaceId}`;
}

export function projectSpaceApiAudience(projectId: string): string {
  return `space-api:project:${projectId}`;
}

/** Matches a declared route pattern (exact segment or `:param` segment) against an incoming route path. */
export function matchSpaceApiRoute(patterns: readonly string[], route: string): { matched: string; params: Record<string, string> } | null {
  const clean = route.startsWith('/') ? route : `/${route}`;
  const reqParts = clean.split('/').filter(Boolean);
  for (const pattern of patterns) {
    const patParts = pattern.split('/').filter(Boolean);
    if (patParts.length !== reqParts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < patParts.length; i += 1) {
      const p = patParts[i]!;
      const r = reqParts[i]!;
      if (p.startsWith(':')) params[p.slice(1)] = decodeURIComponent(r);
      else if (p !== r) { ok = false; break; }
    }
    if (ok) return { matched: pattern, params };
  }
  return null;
}

function validateSpaceApiDraft(raw: SpaceApiDraftInput): SpaceApiDraft {
  const draft = SpaceApiDraftSchema.parse(raw);
  const analysis = analyzeCodemodeScript(draft.code, draft.allow);
  if (!analysis.ok) {
    throw new Error(analysis.violations.map(v => v.message).join(' '));
  }
  const { board, gitspace } = draft.allow;
  if (board === 'read' || gitspace?.machines !== undefined) throw new Error('allow.board and allow.gitspace.machines are an automation\'s: a Space API answers whoever may call it, and neither is theirs');
  if (gitspace?.workspaces !== undefined && (gitspace.show === undefined || analysis.usedCapabilities.includes('ctx.gitspace.workspaces'))) throw new Error('A Space API shows workspaces to each reader on a route in allow.gitspace.show; its script doesn\'t read them');
  if (draft.allow.data?.workspaceId !== undefined) throw new Error('Leave allow.data.workspaceId out: a Space API uses its own workspace\'s values');
  const values = Object.keys(draft.allow.data?.show ?? {}), workspaces = Object.keys(gitspace?.show ?? {}), shown = [...values, ...workspaces];
  if (draft.routes.length === 0 && shown.length === 0 && gitspace?.act === undefined && gitspace?.scripts === undefined && !draft.allow.data?.write.length) throw new Error('Name a route: in routes one the script answers, in allow.data.show one that shows values, in allow.gitspace.show one that shows workspaces');
  if (draft.routes.length > 0 && draft.code.trim() === '') throw new Error(`${draft.routes.join(', ')} need code that answers them; a route that only shows values goes in allow.data.show`);
  const twice = shown.filter((route, at) => draft.routes.includes(route) || shown.indexOf(route) !== at);
  if (twice.length > 0) throw new Error(`${twice.join(', ')} shows values, shows workspaces or runs the script: name it once`);
  return draft;
}

/** `draft` as rc.161 and older read it (`olderAllow`), or null when they read it as it is. They want a script and a route
 * of its own, so where every route only shows values, those routes answer that they don't know them. */
function olderDraft(draft: SpaceApiDraft): SpaceApiDraft | null {
  const allow = olderAllow(draft.allow);
  if (allow === null) return null;
  if (draft.routes.length > 0) return { ...draft, allow };
  const routes = [...Object.keys(draft.allow.data?.show ?? {}), ...Object.keys(draft.allow.gitspace?.show ?? {})];
  return { ...draft, allow, routes, code: 'export async function onRequest() {\n  throw new Error(\'This route shows values, which this release of GitSpace doesn’t know\');\n}' };
}
/** `draft` as it is kept whole. rc.164 refuses `gitspace` in a draft, and with it the page, so it stands beside it. */
function wholeDraft({ allow: { gitspace, ...allow }, ...draft }: SpaceApiDraft): z.infer<typeof KeptDraftSchema> {
  return { draft: { ...draft, allow }, ...(gitspace ? { gitspace } : {}) };
}
const KeptDraftSchema = z.object({ draft: SpaceApiDraftSchema, gitspace: CodemodeGitSpaceGrantSchema.optional() });
function keptDraft({ draft, gitspace }: z.infer<typeof KeptDraftSchema>): SpaceApiDraft {
  return gitspace ? { ...draft, allow: { ...draft.allow, gitspace } } : draft;
}
/** What is served, whole, with the revision it was approved at; and what waits, whole, by when it was proposed. The
 * release before knows neither, so what it approves or saves isn't taken for these. */
const WholeActiveSchema = KeptDraftSchema.extend({ revision: z.number() });
const WholeProposalSchema = KeptDraftSchema.extend({ proposedAt: z.number() });

/** What the draft shows at `route` without its script: values by name, or workspaces; null when it shows nothing there. */
function shownRoute({ allow }: SpaceApiDraft, route: string): { values: readonly string[] } | { workspaces: CodemodeWorkspacesGrant } | null {
  const show = allow.data?.show ?? {}, values = matchSpaceApiRoute(Object.keys(show), route);
  if (values !== null) return { values: show[values.matched] ?? [] };
  return allow.gitspace?.workspaces && matchSpaceApiRoute(Object.keys(allow.gitspace.show ?? {}), route) ? { workspaces: allow.gitspace.workspaces } : null;
}
async function shownValues(names: readonly string[], { data }: CodemodeHostServices): Promise<CodemodeJson> {
  if (!data) throw new Error('This Space API has no values to show');
  const read = await data.read(names);
  return Object.fromEntries(names.map((name) => [name, read[name]?.value ?? null]));
}

const PrivateJwkSchema = z.object({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: z.string().min(1),
  y: z.string().min(1),
  d: z.string().min(1),
});

/**
 * Storage-backed singleton `space_api` engine for one workspace (hosted inside `SpaceAuthorityDO`).
 * Manages code approval, ES256 OIDC signing/verification keys, `jti` revocations, channel state, and alarm timers.
 */
export class SpaceApiController {
  private readonly store: CodemodeStateStore;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly loader: WorkerLoader,
    private readonly identity: { readonly projectId: string; readonly workspaceId: string },
  ) {
    this.store = new CodemodeStateStore(storage);
  }

  initTables(): void {
    this.store.initTables();
    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS space_api_config(
        id INTEGER PRIMARY KEY CHECK (id = 1),
        project_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 0,
        version_hash TEXT,
        active_json TEXT,
        proposal_json TEXT,
        approved_by TEXT,
        approved_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS space_api_oidc_keys(
        kid TEXT PRIMARY KEY,
        public_key_json TEXT NOT NULL,
        private_jwk_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        signs_until INTEGER NOT NULL,
        verifies_until INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS space_api_revoked_jti(
        jti TEXT PRIMARY KEY,
        revoked_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS space_api_revoked_jti_exp ON space_api_revoked_jti(expires_at);
    `);
    // An API stored before drafts were kept whole beside what the release before reads (`olderDraft`) lacks both columns.
    if (this.storage.sql.exec("SELECT 1 FROM pragma_table_info('space_api_config') WHERE name='active_whole_json'").toArray().length === 0) {
      this.storage.sql.exec('ALTER TABLE space_api_config ADD COLUMN active_whole_json TEXT; ALTER TABLE space_api_config ADD COLUMN proposal_whole_json TEXT');
    }
  }

  private metaRow(): SpaceApiMetaRow | null {
    return this.storage.sql.exec<SpaceApiMetaRow>('SELECT * FROM space_api_config WHERE id=1').toArray()[0] ?? null;
  }

  private ensureMeta(now: number): SpaceApiMetaRow {
    const existing = this.metaRow();
    if (existing) return existing;
    this.storage.sql.exec(
      'INSERT INTO space_api_config(id, project_id, workspace_id, revision, enabled, updated_at) VALUES(1, ?, ?, 0, 0, ?)',
      this.identity.projectId,
      this.identity.workspaceId,
      now,
    );
    return this.metaRow()!;
  }

  view(): SpaceApiView {
    const row = this.metaRow();
    const channels = this.store.listChannels(SPACE_API_UNIT_ID);
    if (!row) {
      return {
        workspaceId: this.identity.workspaceId,
        projectId: this.identity.projectId,
        revision: 0,
        enabled: false,
        versionHash: null,
        active: null,
        proposal: null,
        approvedBy: null,
        approvedAt: null,
        channels,
        updatedAt: 0,
      };
    }
    // One a later release wrote may hold what this one doesn't know: then the lesser one beside it counts.
    const active = row.active_whole_json === null ? null : WholeActiveSchema.safeParse(JSON.parse(row.active_whole_json)).data ?? null;
    const waiting = row.proposal_whole_json === null ? null : WholeProposalSchema.safeParse(JSON.parse(row.proposal_whole_json)).data ?? null;
    const proposal = row.proposal_json === null ? null : SpaceApiProposalSchema.parse(JSON.parse(row.proposal_json));
    return {
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      revision: row.revision,
      enabled: row.enabled === 1,
      versionHash: row.version_hash,
      active: row.active_json === null ? null : active?.revision === row.revision ? keptDraft(active) : SpaceApiDraftSchema.parse(JSON.parse(row.active_json)),
      proposal: proposal !== null && waiting?.proposedAt === proposal.proposedAt ? { ...proposal, draft: keptDraft(waiting) } : proposal,
      approvedBy: row.approved_by,
      approvedAt: row.approved_at,
      channels,
      updatedAt: row.updated_at,
    };
  }

  /** Agent (or person) proposes a new/updated singleton API for this workspace; waits for approval on `versionHash`. */
  async propose(input: { draft: SpaceApiDraftInput; proposedBy: string; reason: string }): Promise<SpaceApiView> {
    const now = Date.now();
    this.ensureMeta(now);
    const draft = validateSpaceApiDraft(input.draft);
    const versionHash = await codemodeVersionHash(draft);
    const proposal: SpaceApiProposal = {
      draft,
      versionHash,
      proposedBy: input.proposedBy,
      reason: input.reason.slice(0, 1_000),
      proposedAt: now,
    };
    const older = olderDraft(draft);
    this.storage.sql.exec(
      'UPDATE space_api_config SET proposal_json=?, proposal_whole_json=?, updated_at=? WHERE id=1',
      JSON.stringify({ ...proposal, draft: older ?? draft }),
      older === null ? null : JSON.stringify({ proposedAt: now, ...wholeDraft(draft) }),
      now,
    );
    return this.view();
  }

  /** Person approves the pending proposal (matching `versionHash` so approval covers exact reviewed code + grants). */
  async approve(input: { versionHash: string; approvedBy: string }): Promise<SpaceApiView> {
    const now = Date.now();
    const { proposal } = this.view();
    if (proposal === null) throw new Error('No pending space_api proposal to approve');
    if (proposal.versionHash !== input.versionHash) {
      throw new Error(`Proposal versionHash mismatch: expected ${proposal.versionHash}, received ${input.versionHash}`);
    }
    this.activate(proposal.draft, proposal.versionHash, input.approvedBy, now);
    return this.view();
  }

  /** Person saves & activates a space API directly without an intermediate proposal step. */
  async saveDirect(input: { draft: SpaceApiDraftInput; approvedBy: string }): Promise<SpaceApiView> {
    const now = Date.now();
    this.ensureMeta(now);
    const draft = validateSpaceApiDraft(input.draft);
    this.activate(draft, await codemodeVersionHash(draft), input.approvedBy, now);
    return this.view();
  }

  /** Serves `draft` from now on, as `approvedBy` approved it under `versionHash`; what waited is over. */
  private activate(draft: SpaceApiDraft, versionHash: string, approvedBy: string, now: number): void {
    const older = olderDraft(draft);
    this.storage.sql.exec(
      `UPDATE space_api_config
         SET revision = revision + 1, enabled = ?1, version_hash = ?2, active_json = ?3, proposal_json = NULL, proposal_whole_json = NULL,
             active_whole_json = CASE WHEN ?4 IS NULL THEN NULL ELSE json_insert(json(?4), '$.revision', revision + 1) END,
             approved_by = ?5, approved_at = ?6, updated_at = ?6
       WHERE id = 1`,
      draft.enabled ? 1 : 0,
      versionHash,
      JSON.stringify(older ?? draft),
      older === null ? null : JSON.stringify(wholeDraft(draft)),
      approvedBy,
      now,
    );
  }

  declineProposal(): SpaceApiView {
    const now = Date.now();
    this.ensureMeta(now);
    this.storage.sql.exec('UPDATE space_api_config SET proposal_json=NULL, updated_at=? WHERE id=1', now);
    return this.view();
  }

  disable(): SpaceApiView {
    const now = Date.now();
    this.ensureMeta(now);
    this.storage.sql.exec('UPDATE space_api_config SET enabled=0, updated_at=? WHERE id=1', now);
    return this.view();
  }

  // ── ES256 OIDC workload identity: JWKS, short-lived audience-bound JWTs, jti revocation, key rotation ──

  private async ensureSigningKey(now: number): Promise<OidcKeyRow> {
    // Prune expired keys and expired revocations
    this.storage.sql.exec('DELETE FROM space_api_oidc_keys WHERE verifies_until <= ?', now);
    this.storage.sql.exec('DELETE FROM space_api_revoked_jti WHERE expires_at <= ?', now);
    const active = this.storage.sql.exec<OidcKeyRow>(
      'SELECT * FROM space_api_oidc_keys WHERE signs_until > ? ORDER BY created_at DESC LIMIT 1',
      now,
    ).toArray()[0];
    if (active) return active;
    const { privateJwk, key } = await createManagedKey(now);
    this.storage.sql.exec(
      'INSERT INTO space_api_oidc_keys(kid, public_key_json, private_jwk_json, created_at, signs_until, verifies_until) VALUES(?, ?, ?, ?, ?, ?)',
      key.kid,
      JSON.stringify(key),
      privateJwk,
      Date.parse(key.createdAt),
      Date.parse(key.signsUntil),
      Date.parse(key.verifiesUntil),
    );
    return this.storage.sql.exec<OidcKeyRow>('SELECT * FROM space_api_oidc_keys WHERE kid=?', key.kid).one();
  }

  /** Returns active verifying P-256 public keys as a standard JWKS (`/.well-known/jwks.json`). */
  async jwks(now = Date.now()): Promise<ManagedJwks> {
    await this.ensureSigningKey(now);
    const keys: ManagedKey[] = this.storage.sql.exec<OidcKeyRow>(
      'SELECT * FROM space_api_oidc_keys WHERE verifies_until > ? ORDER BY created_at DESC',
      now,
    ).toArray().map(row => ManagedKeySchema.parse(JSON.parse(row.public_key_json)));
    return verifyingKeys(keys, new Date(now).toISOString());
  }

  /** Rotates the OIDC signing key immediately and retires all prior verifying keys (invalidates all existing tokens). */
  async rotateOidcKeys(now = Date.now()): Promise<ManagedJwks> {
    this.storage.sql.exec('DELETE FROM space_api_oidc_keys');
    await this.ensureSigningKey(now);
    return this.jwks(now);
  }

  /**
   * Mints a short-lived, audience-bound ES256 OIDC JWT for a workspace service or process.
   * Default TTL: 15 minutes (`SPACE_API_OIDC_DEFAULT_TTL_S`), max 60 minutes.
   */
  async mintOidcToken(input: {
    issuer: string;
    subject: string;
    audience?: string;
    ttlSeconds?: number;
    scopes?: readonly string[];
    now?: number;
  }): Promise<{
    token: string;
    jti: string;
    issuer: string;
    audience: string;
    subject: string;
    issuedAt: number;
    expiresAt: number;
  }> {
    const now = input.now ?? Date.now();
    const keyRow = await this.ensureSigningKey(now);
    const ttl = Math.max(60, Math.min(input.ttlSeconds ?? SPACE_API_OIDC_DEFAULT_TTL_S, SPACE_API_OIDC_MAX_TTL_S));
    const issuer = input.issuer.replace(/\/+$/u, '');
    const audience = input.audience ?? spaceApiAudience(this.identity.workspaceId);
    const jti = crypto.randomUUID();
    const iatSec = Math.floor(now / 1000);
    const expSec = iatSec + ttl;
    const scopes = [...(input.scopes ?? ['space-api:invoke'])];
    const signingKey = await importJWK(PrivateJwkSchema.parse(JSON.parse(keyRow.private_jwk_json)), 'ES256');
    const token = await new SignJWT({
      project_id: this.identity.projectId,
      workspace_id: this.identity.workspaceId,
      scopes,
    })
      .setProtectedHeader({ alg: 'ES256', kid: keyRow.kid, typ: 'JWT' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject(input.subject)
      .setJti(jti)
      .setIssuedAt(iatSec)
      .setExpirationTime(expSec)
      .sign(signingKey);
    return {
      token,
      jti,
      issuer,
      audience,
      subject: input.subject,
      issuedAt: iatSec * 1000,
      expiresAt: expSec * 1000,
    };
  }

  /**
   * Verifies an `Authorization: Bearer <jwt>` OIDC token against this space's ES256 JWKS, checking:
   * - cryptographic ES256 signature & active `kid`
   * - `iss` matches the account origin
   * - `aud` matches this workspace (`space-api:<workspaceId>`) or, when `visibility === 'project'`, the project audience
   * - `exp` not expired & `jti` not revoked
   */
  async verifyOidcBearer(
    authorizationHeader: string | null | undefined,
    options: { issuer: string; allowedAudiences?: readonly string[]; now?: number },
  ): Promise<VerifiedOidcCaller | null> {
    if (!authorizationHeader) return null;
    const match = /^Bearer\s+(\S+)$/iu.exec(authorizationHeader.trim());
    if (!match?.[1]) return null;
    const now = options.now ?? Date.now();
    const issuer = options.issuer.replace(/\/+$/u, '');
    const current = this.view();
    const defaultAudiences = current.active?.visibility === 'project'
      ? [spaceApiAudience(this.identity.workspaceId), projectSpaceApiAudience(this.identity.projectId)]
      : [spaceApiAudience(this.identity.workspaceId)];
    const audiences = [...(options.allowedAudiences ?? defaultAudiences)];
    const keySet = await this.jwks(now);
    if (keySet.keys.length === 0) return null;
    try {
      const { payload } = await jwtVerify(match[1], createLocalJWKSet(keySet), {
        algorithms: ['ES256'],
        issuer,
        audience: audiences,
        currentDate: new Date(now),
      });
      const jti = typeof payload.jti === 'string' ? payload.jti : null;
      const sub = typeof payload.sub === 'string' ? payload.sub : null;
      const aud = typeof payload.aud === 'string' ? payload.aud : Array.isArray(payload.aud) ? payload.aud[0] ?? null : null;
      const projectId = typeof payload['project_id'] === 'string' ? payload['project_id'] : null;
      const workspaceId = typeof payload['workspace_id'] === 'string' ? payload['workspace_id'] : null;
      const exp = typeof payload.exp === 'number' ? payload.exp * 1000 : null;
      if (!jti || !sub || !aud || !projectId || !workspaceId || exp === null) return null;
      if (projectId !== this.identity.projectId) return null;
      const revoked = this.storage.sql.exec<{ jti: string }>('SELECT jti FROM space_api_revoked_jti WHERE jti=?', jti).toArray().length > 0;
      if (revoked) return null;
      const scopes = Array.isArray(payload['scopes']) ? payload['scopes'].filter((s): s is string => typeof s === 'string') : [];
      return { kind: 'oidc', jti, sub, iss: issuer, aud, projectId, workspaceId, scopes, exp };
    } catch {
      return null;
    }
  }

  /** Emergency revocation of one OIDC token by its `jti` until its natural expiry. */
  revokeOidcJti(jti: string, expiresAt = Date.now() + SPACE_API_OIDC_MAX_TTL_S * 1000): void {
    this.storage.sql.exec(
      'INSERT OR REPLACE INTO space_api_revoked_jti(jti, revoked_at, expires_at) VALUES(?, ?, ?)',
      jti,
      Date.now(),
      expiresAt,
    );
  }

  // ── Dry-run test (shadow state, zero SQLite mutations) ──

  async testDraft(input: {
    draft: SpaceApiDraftInput;
    request: SpaceApiInvokeRequest;
    shadowState?: CodemodeJson;
    services: CodemodeHostServices;
  }): Promise<SpaceApiDryRunResult> {
    const draft = validateSpaceApiDraft(input.draft);
    const shown = shownRoute(draft, input.request.route);
    if (shown) {
      return {
        ok: true, status: 200, state: input.shadowState ?? {},
        // Whoever opens it gets their own, and a trial is nobody's.
        ...('values' in shown ? { response: await shownValues(shown.values, input.services), summary: `Shows ${shown.values.join(', ')}` } : { response: null, summary: 'Shows each reader the workspaces they may see' }),
        timerKey: null, calls: [], modelCalls: 0, durationMs: 0,
      };
    }
    const routeMatch = matchSpaceApiRoute(draft.routes, input.request.route);
    if (!routeMatch) {
      return {
        ok: false,
        error: `Route "${input.request.route}" is not declared: the draft has ${[...draft.routes, ...Object.keys(draft.allow.data?.show ?? {})].join(', ')}`,
        status: 404,
        response: null,
        state: (input.shadowState ?? {}) as CodemodeJson,
        summary: 'Route not declared',
        timerKey: null,
        calls: [],
        modelCalls: 0,
        durationMs: 0,
      };
    }
    const channel = (input.request.channel ?? 'default').slice(0, CODEMODE_CHANNEL_MAX);
    const priorState = input.shadowState ?? this.store.getState(SPACE_API_UNIT_ID, channel);
    const run = await executeCodemodeUnit({
      loader: this.loader,
      manifest: draft,
      entry: 'onRequest',
      input: {
        route: input.request.route,
        matchedRoute: routeMatch.matched,
        params: routeMatch.params,
        method: input.request.method.toUpperCase(),
        channel,
        query: input.request.query ?? {},
        body: input.request.body ?? null,
        caller: input.request.caller ?? { kind: 'person', subject: 'dry-run' },
      },
      state: priorState,
      meta: {
        projectId: this.identity.projectId,
        workspaceId: this.identity.workspaceId,
        unitId: SPACE_API_UNIT_ID,
        channel,
        dryRun: true,
      },
      services: input.services,
    });
    if (!run.ok) {
      return {
        ok: false,
        error: run.error,
        status: 500,
        response: null,
        state: (priorState ?? null) as CodemodeJson,
        summary: `Failed: ${run.error}`,
        timerKey: null,
        calls: [...run.calls],
        modelCalls: run.modelCalls,
        durationMs: run.durationMs,
      };
    }
    const parsed = CodemodeApiStepResultSchema.safeParse(run.value ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        error: `Invalid onRequest return value: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        status: 500,
        response: null,
        state: (priorState ?? null) as CodemodeJson,
        summary: 'Invalid handler return shape',
        timerKey: null,
        calls: [...run.calls],
        modelCalls: run.modelCalls,
        durationMs: run.durationMs,
      };
    }
    const directives = [...(parsed.data.timer ? [parsed.data.timer] : []), ...(parsed.data.timers ?? [])];
    const armed = directives.find((d): d is Extract<typeof d, { delayMs: number }> => 'delayMs' in d);
    return {
      ok: true,
      status: parsed.data.status,
      response: (parsed.data.response ?? null) as CodemodeJson,
      state: (parsed.data.state !== undefined ? parsed.data.state : (priorState ?? null)) as CodemodeJson,
      summary: parsed.data.summary ?? `HTTP ${parsed.data.status} ${input.request.route}`,
      timerKey: armed?.key ?? null,
      calls: [...run.calls],
      modelCalls: run.modelCalls,
      durationMs: run.durationMs,
    };
  }

  // ── Live authenticated HTTP invocation (`onRequest`) ──

  /** `runs`: why whoever calls may not run a script here, or null; a route that only shows values asks nothing more than
   * seeing the workspace. `refuses`: why they may not have the workspace do what the route returned, or null. */
  async handleRequest(input: { request: SpaceApiInvokeRequest; services: CodemodeHostServices; runs?: () => Promise<string | null>; refuses?: (action: SpaceApiSelfAction) => Promise<string | null> }): Promise<SpaceApiInvokeResult> {
    const now = Date.now();
    const current = this.view();
    const channel = (input.request.channel ?? 'default').slice(0, CODEMODE_CHANNEL_MAX);
    const makeError = (status: number, error: string): SpaceApiInvokeResult => {
      const receipt: CodemodeStepReceipt = {
        id: crypto.randomUUID(),
        unitId: SPACE_API_UNIT_ID,
        channel,
        trigger: `${input.request.method.toUpperCase()} ${input.request.route}`,
        outcome: 'failed',
        summary: error.slice(0, 400),
        durationMs: 0,
        modelCalls: 0,
        stateChanged: false,
        timerKey: null,
        actionKind: null,
        branchNodeId: null,
        calls: [],
        at: now,
      };
      return { status, headers: {}, body: { error }, from: [], summary: error, receipt };
    };

    if (!current.enabled || !current.active) return makeError(404, 'Space API is not enabled for this workspace');
    const shown = shownRoute(current.active, input.request.route);
    if (shown) {
      const { method } = input.request;
      if (!['GET', 'HEAD'].includes(method.toUpperCase())) return makeError(405, `${input.request.route} only shows what is there: read it with GET`);
      // No script runs and no receipt is kept: every open page asks at every change.
      if ('values' in shown) return { status: 200, headers: {}, body: await shownValues(shown.values, input.services), from: shown.values, summary: `Showed ${shown.values.join(', ')}`, receipt: null };
      if (!input.services.workspaces) return makeError(403, `${input.request.route} shows people the workspaces they may see: open it signed in, not with a service's token`);
      const { workspaces, more, projects } = await input.services.workspaces(shown.workspaces);
      return { status: 200, headers: {}, body: { workspaces, more } as unknown as CodemodeJson, from: [], workspaces: { projects, lastMessages: shown.workspaces.lastMessages === true }, summary: `Showed ${workspaces.length} workspaces`, receipt: null };
    }
    const routeMatch = matchSpaceApiRoute(current.active.routes, input.request.route);
    if (!routeMatch) return makeError(404, `Route "${input.request.route}" is not declared on this Space API`);
    const refused = await input.runs?.() ?? null;
    if (refused !== null) return makeError(403, refused);

    const priorState = this.store.getState(SPACE_API_UNIT_ID, channel);
    const run = await executeCodemodeUnit({
      loader: this.loader,
      manifest: current.active,
      entry: 'onRequest',
      input: {
        route: input.request.route,
        matchedRoute: routeMatch.matched,
        params: routeMatch.params,
        method: input.request.method.toUpperCase(),
        channel,
        query: input.request.query ?? {},
        body: input.request.body ?? null,
        caller: input.request.caller ?? { kind: 'person', subject: 'authenticated' },
      },
      state: priorState,
      meta: {
        projectId: this.identity.projectId,
        workspaceId: this.identity.workspaceId,
        unitId: SPACE_API_UNIT_ID,
        channel,
      },
      services: input.services,
    });

    const finishedAt = Date.now();
    if (!run.ok) {
      const receipt: CodemodeStepReceipt = {
        id: crypto.randomUUID(),
        unitId: SPACE_API_UNIT_ID,
        channel,
        trigger: `${input.request.method.toUpperCase()} ${input.request.route}`,
        outcome: 'failed',
        summary: `Failed: ${run.error}`.slice(0, 400),
        durationMs: run.durationMs,
        modelCalls: run.modelCalls,
        stateChanged: false,
        timerKey: null,
        actionKind: null,
        branchNodeId: null,
        calls: [...run.calls],
        at: finishedAt,
      };
      this.store.recordReceipt(receipt);
      return { status: 500, headers: {}, body: { error: run.error }, from: run.data, summary: receipt.summary, receipt };
    }

    const parsed = CodemodeApiStepResultSchema.safeParse(run.value ?? {});
    if (!parsed.success) {
      const msg = `Invalid onRequest return value: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`;
      const receipt: CodemodeStepReceipt = {
        id: crypto.randomUUID(),
        unitId: SPACE_API_UNIT_ID,
        channel,
        trigger: `${input.request.method.toUpperCase()} ${input.request.route}`,
        outcome: 'failed',
        summary: msg.slice(0, 400),
        durationMs: run.durationMs,
        modelCalls: run.modelCalls,
        stateChanged: false,
        timerKey: null,
        actionKind: null,
        branchNodeId: null,
        calls: [...run.calls],
        at: finishedAt,
      };
      this.store.recordReceipt(receipt);
      return { status: 500, headers: {}, body: { error: msg }, from: run.data, summary: msg, receipt };
    }

    const targetChannel = (parsed.data.channel ?? channel).slice(0, CODEMODE_CHANNEL_MAX);
    const directives = [...(parsed.data.timer ? [parsed.data.timer] : []), ...(parsed.data.timers ?? [])];
    let summary = parsed.data.summary ?? `HTTP ${parsed.data.status} ${input.request.route}`;

    let stateChanged = false;
    let timerKey: string | null = null;
    this.storage.transactionSync(() => {
      if (parsed.data.state !== undefined) {
        stateChanged = this.store.setState(SPACE_API_UNIT_ID, targetChannel, parsed.data.state, summary, finishedAt);
      }
      if (directives.length > 0) {
        timerKey = this.store.applyTimers(SPACE_API_UNIT_ID, targetChannel, directives, finishedAt);
      }
    });

    // Evaluate optional opt-in self-wake action under capability grant + 4-layer deterministic host loop guard.
    let permittedAction: SpaceApiSelfAction | undefined;
    let actionBlockedReason: string | undefined;
    if (parsed.data.action) {
      const permError = codemodeActionPermitted(parsed.data.action, current.active.allow) ?? await input.refuses?.(parsed.data.action) ?? null;
      if (permError !== null) {
        actionBlockedReason = permError;
        summary = `${summary} · self-wake denied: ${permError}`.slice(0, 400);
      } else {
        const rawHop = input.request.headers?.['x-gitspace-hop-depth'] ?? input.request.headers?.['X-GitSpace-Hop-Depth'];
        const hopDepth = rawHop !== undefined && Number.isFinite(Number(rawHop)) ? Math.max(0, Math.floor(Number(rawHop))) : 0;
        const guard = this.store.checkAndRecordWake(SPACE_API_UNIT_ID, targetChannel, {
          hopDepth,
          now: finishedAt,
          maxHopDepth: 1,
          cooldownMs: 30_000,
          maxPerHour: 10,
          maxUnattendedStreak: 3,
        });
        if (!guard.allowed) {
          actionBlockedReason = `${guard.code}: ${guard.message}`;
          summary = `${summary} · loop guard: ${guard.message}`.slice(0, 400);
        } else {
          permittedAction = parsed.data.action;
        }
      }
    }

    const receipt: CodemodeStepReceipt = {
      id: crypto.randomUUID(),
      unitId: SPACE_API_UNIT_ID,
      channel: targetChannel,
      trigger: `${input.request.method.toUpperCase()} ${input.request.route}`,
      outcome: permittedAction ? 'acted' : actionBlockedReason ? 'skipped' : 'responded',
      summary,
      durationMs: run.durationMs,
      modelCalls: run.modelCalls,
      stateChanged,
      timerKey,
      actionKind: permittedAction?.kind ?? null,
      branchNodeId: parsed.data.branchNodeId ?? null,
      calls: [...run.calls],
      at: finishedAt,
    };
    this.store.recordReceipt(receipt);
    return {
      status: parsed.data.status,
      headers: {
        ...(parsed.data.headers ?? {}),
        // A header holds plain letters only; a refusal names people and workspaces.
        ...(actionBlockedReason ? { 'x-gitspace-loop-guard': actionBlockedReason.slice(0, 200).replace(/[^\x20-\x7e]/gu, '?') } : {}),
      },
      body: (parsed.data.response ?? null) as CodemodeJson,
      from: run.data,
      summary,
      receipt,
      ...(permittedAction ? { action: permittedAction } : {}),
      ...(actionBlockedReason ? { actionBlockedReason } : {}),
      channel: targetChannel,
    };
  }

  /** Resets the loop-guard unattended-wake streak & clears any breaker pause after a human interacts with this workspace. */
  recordHumanInteraction(channel?: string): void {
    this.store.recordHumanInteraction(SPACE_API_UNIT_ID, channel);
  }

  /** Fires any due timers armed by `onRequest` / `onTimer` on this workspace's Space API. `servicesOf`: what the run of the
   * timer with that key may use. */
  async fireDueTimers(servicesOf: (key: string) => CodemodeHostServices, now = Date.now()): Promise<CodemodeStepReceipt[]> {
    const current = this.view();
    if (!current.enabled || !current.active) return [];
    const due = this.store.dueTimers(now, SPACE_API_UNIT_ID);
    const receipts: CodemodeStepReceipt[] = [];
    for (const timer of due) {
      // Kept for another try before it runs, twice as far off as this one was: a run that fails, or is cut off, is not its last.
      const again = Math.min(Math.max(2 * (now - timer.createdAt), TIMER_RETRY_MIN_MS), TIMER_RETRY_MAX_MS);
      this.store.applyTimers(SPACE_API_UNIT_ID, timer.channel, [{ key: timer.key, delayMs: again, payload: timer.payload ?? undefined }], now);
      const priorState = this.store.getState(SPACE_API_UNIT_ID, timer.channel);
      const run = await executeCodemodeUnit({
        loader: this.loader,
        manifest: current.active,
        entry: 'onTimer',
        input: { kind: 'timer', key: timer.key, channel: timer.channel, firedAt: now, payload: timer.payload },
        state: priorState,
        meta: {
          projectId: this.identity.projectId,
          workspaceId: this.identity.workspaceId,
          unitId: SPACE_API_UNIT_ID,
          channel: timer.channel,
        },
        services: servicesOf(timer.key),
      });
      const finishedAt = Date.now();
      const parsed = run.ok ? CodemodeApiStepResultSchema.safeParse(run.value ?? {}) : null;
      if (!parsed?.success) {
        const receipt: CodemodeStepReceipt = {
          id: crypto.randomUUID(),
          unitId: SPACE_API_UNIT_ID,
          channel: timer.channel,
          trigger: `timer:${timer.key}`,
          outcome: 'failed',
          summary: `Timer failed: ${run.ok ? `invalid onTimer return value: ${parsed?.error?.issues[0]?.message ?? 'schema mismatch'}` : run.error}`.slice(0, 400),
          durationMs: run.durationMs,
          modelCalls: run.modelCalls,
          stateChanged: false,
          timerKey: null,
          actionKind: null,
          branchNodeId: null,
          calls: [...run.calls],
          at: finishedAt,
        };
        this.store.recordReceipt(receipt);
        receipts.push(receipt);
        continue;
      }
      const { data } = parsed;
      const targetChannel = (data.channel ?? timer.channel).slice(0, CODEMODE_CHANNEL_MAX);
      const directives = [...(data.timer ? [data.timer] : []), ...(data.timers ?? [])];
      const summary = data.summary ?? `Timer ${timer.key} completed`;
      let stateChanged = false;
      let nextTimerKey: string | null = null;
      this.storage.transactionSync(() => {
        // Set again meanwhile, by a call: that one stays.
        if (this.store.getTimer(SPACE_API_UNIT_ID, timer.channel, timer.key)?.createdAt === now) this.store.deleteTimer(SPACE_API_UNIT_ID, timer.channel, timer.key);
        if (data.state !== undefined) {
          stateChanged = this.store.setState(SPACE_API_UNIT_ID, targetChannel, data.state, summary, finishedAt);
        }
        if (directives.length > 0) {
          nextTimerKey = this.store.applyTimers(SPACE_API_UNIT_ID, targetChannel, directives, finishedAt);
        }
      });
      const receipt: CodemodeStepReceipt = {
        id: crypto.randomUUID(),
        unitId: SPACE_API_UNIT_ID,
        channel: targetChannel,
        trigger: `timer:${timer.key}`,
        outcome: nextTimerKey ? 'debounced' : 'acted',
        summary,
        durationMs: run.durationMs,
        modelCalls: run.modelCalls,
        stateChanged,
        timerKey: nextTimerKey,
        actionKind: null,
        branchNodeId: data.branchNodeId ?? null,
        calls: [...run.calls],
        at: finishedAt,
      };
      this.store.recordReceipt(receipt);
      receipts.push(receipt);
    }
    return receipts;
  }

  nextTimerAt(): number | null {
    return this.store.nextTimerAt(SPACE_API_UNIT_ID);
  }

  channels(): CodemodeChannelView[] {
    return this.store.listChannels(SPACE_API_UNIT_ID);
  }

  resetChannel(channel: string): boolean {
    return this.store.resetChannel(SPACE_API_UNIT_ID, channel);
  }

  receipts(limit = 25): CodemodeStepReceipt[] {
    return this.store.listReceipts(SPACE_API_UNIT_ID, limit);
  }
}

export const SpaceApiInvokeRequestSchema = z.object({
  route: z.string().min(1).max(200),
  method: z.string().min(1).max(16).default('POST'),
  channel: z.string().min(1).max(CODEMODE_CHANNEL_MAX).optional(),
  query: z.record(z.string(), z.string()).optional(),
  body: z.unknown().optional(),
}).strict();
