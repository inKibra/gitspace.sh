import { z } from 'zod';
import { hostedServicePointerSchema, hostedServiceRouteSchema, hostedServiceUrlKind, type HostedRouteLease, type HostedServicePointer, type HostedServiceRoute } from '@gitspace/protocol';
import { HostedIngressCredentialSchema, ServiceIngressRouteSchema, serviceIngressMatches, type HostedIngressCredential, type IssuedServiceToken, type ServiceIngressRoute } from '@gitspace/protocol-environment';
import { BudgetedDurableObject } from './storage-quarantine.js';
import type { MovePolicy } from './object-move.js';
import { ManagedKeySchema, verifyingKeys, type ManagedIngressCredential, type ManagedKey, type ManagedRefreshRecord, type ManagedTokenRecord } from './service-tokens.js';
import { ServiceShareModeSchema, type ServiceShareMode } from '@gitspace/protocol/service-access';

interface HostedRouteRow extends Record<string, SqlStorageValue> {
  tenant: string;
  route_json: string;
  lease_expires_at: string;
}

interface HostedPointerRow extends Record<string, SqlStorageValue> {
  tenant: string;
  project_id: string;
  pointer_json: string;
}

interface HostedIngressRow extends Record<string, SqlStorageValue> {
  tenant: string;
  workspace_id: string;
  routes_json: string;
  credentials_json: string;
}

interface ManagedRow extends Record<string, SqlStorageValue> {
  tenant: string;
  workspace_id: string;
  service: string;
  port: string;
  issuer: string;
  keys_json: string;
}

interface ManagedTokenRow extends Record<string, SqlStorageValue> {
  jti: string;
  subject: string;
  issued_at: string;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  family: string | null;
}

interface ManagedRefreshRow extends Record<string, SqlStorageValue> {
  family: string;
  subject: string;
  expires_at: string;
  spent_at: string | null;
}


interface ServiceShareRow extends Record<string, SqlStorageValue> {
  id: string;
  tenant: string;
  workspace_id: string;
  mode: string;
  token_hash: string | null;
  repositories_json: string;
  label: string | null;
  created_by: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  outside: number;
  path: string | null;
}

interface ServiceShareKeyRow extends Record<string, SqlStorageValue> {
  secret_hex: string;
}

interface ServiceShareTicketRow extends Record<string, SqlStorageValue> {
  ticket: string;
  share_id: string;
  tenant: string;
  workspace_id: string;
  mode: string;
  github_login: string | null;
  state: string;
  return_to: string;
  expires_at: string;
  used_at: string | null;
}

export interface StoredServiceShare {
  id: string;
  tenant: string;
  workspaceId: string;
  mode: ServiceShareMode;
  repositories: string[];
  label: string | null;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  /** The one path a `route` share opens; null for the others. */
  path: string | null;
  /** Whether it was made by someone who may share a service outside the team (`service-shares.ts`). */
  outside: boolean;
}

/** What lets everybody in where a request goes: an open lease, or its path open for a webhook, which has no end. */
export interface ActivePublicShare {
  id: string;
  tenant: string;
  workspaceId: string;
  mode: 'public' | 'route';
  expiresAt: string | null;
}

export interface ActiveGitHubShare {
  id: string;
  tenant: string;
  workspaceId: string;
  repositories: string[];
  expiresAt: string | null;
  /** Whether it was made by someone who may share a service outside the team: if not, it ends once every repository is
   * public. */
  outside: boolean;
}

export interface ValidatedShareCookie {
  shareId: string;
  tenant: string;
  workspaceId: string;
  mode: 'link' | 'github';
  githubLogin?: string;
  /** When the visit ends: the cookie's own expiry or the share's, whichever is sooner. */
  endsAt: number;
}
export interface ResolvedHostedRoute extends HostedServiceRoute {
  tenant: string;
}

/** A workspace URL whose target is not up: answered as offline on that machine. */
export interface HostedRouteOffline {
  tenant: string;
  workspaceId: string;
  machine: string;
}

const [OidcCredentialSchema, JwtCredentialSchema] = HostedIngressCredentialSchema.options;
/** A registered credential as kept: a bearer keeps its current hash and, through one rotation, the previous one. */
const StoredIngressCredentialSchema = z.discriminatedUnion('kind', [
  OidcCredentialSchema,
  JwtCredentialSchema,
  z.object({ kind: z.literal('bearer'), secret: z.string(), hashes: z.array(z.string().regex(/^[a-f0-9]{64}$/u)).min(1).max(2) }).strict(),
]);
/** A credential the edge tries: one a script registered, or the URL's service tokens on routes that set `tokens: true`. */
export type StoredIngressCredential = z.infer<typeof StoredIngressCredentialSchema> | ManagedIngressCredential;

/** The signed callers a workspace URL admits on a request's method and path. */
export interface HostedIngress {
  tenant: string;
  workspaceId: string;
  credentials: StoredIngressCredential[];
}

/** What a hostname answers: its live route, else the machine it is offline on. */
export interface HostedRouteTarget {
  route: ResolvedHostedRoute | null;
  offline: HostedRouteOffline | null;
}

export interface HostedRouteResolution extends HostedRouteTarget {
  ingress: HostedIngress | null;
  publicShare: ActivePublicShare | null;
  githubShare: ActiveGitHubShare | null;
  hasLinkShares: boolean;
}

export type HostedIngressAdmission = { admitted: true; at: string } | { admitted: false; at: string; reason: string };

/** A refresh token's binding, for signing the access token that replaces it. */
export interface ManagedRefreshGrant {
  tenant: string;
  workspaceId: string;
  service: string;
  port: string;
  subject: string;
  family: string;
}

/** A token's last use is written at most this often. */
const LAST_USE_RESOLUTION_MS = 60_000;
const ISSUED_TOKEN_LIST_LIMIT = 200;

function targets(pointer: HostedServicePointer, route: HostedServiceRoute): boolean {
  return pointer.workspaceId === route.workspaceId && pointer.machineId === route.machineId && pointer.serviceName === route.serviceName && pointer.source === route.source && pointer.portName === route.portName;
}

/** One hostname. A machine URL is leased by its one machine; a workspace URL by the machine its stored pointer names. */
export class HostedRouteRegistryDO extends BudgetedDurableObject {
  protected override movePolicy(): MovePolicy {
    return { addresses: { active_route: ['route_json'], pointer: ['pointer_json'], ingress: ['routes_json', 'credentials_json'], managed: ['issuer'] } };
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS active_route (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          tenant TEXT NOT NULL,
          route_json TEXT NOT NULL,
          lease_expires_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pointer (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          tenant TEXT NOT NULL,
          project_id TEXT NOT NULL,
          pointer_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ingress (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          tenant TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          routes_json TEXT NOT NULL,
          credentials_json TEXT NOT NULL,
          registered_at TEXT NOT NULL,
          admitted INTEGER NOT NULL DEFAULT 0,
          rejected INTEGER NOT NULL DEFAULT 0,
          last_admitted_at TEXT,
          last_failure_json TEXT
        );
        CREATE TABLE IF NOT EXISTS managed (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          tenant TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          service TEXT NOT NULL,
          port TEXT NOT NULL,
          issuer TEXT NOT NULL,
          keys_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS managed_tokens (
          jti TEXT PRIMARY KEY,
          subject TEXT NOT NULL,
          issued_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          last_used_at TEXT,
          revoked_at TEXT,
          family TEXT
        );
        CREATE INDEX IF NOT EXISTS managed_tokens_expiry ON managed_tokens(expires_at);
        CREATE INDEX IF NOT EXISTS managed_tokens_family ON managed_tokens(family);
        CREATE TABLE IF NOT EXISTS managed_refresh (
          hash TEXT PRIMARY KEY,
          family TEXT NOT NULL,
          subject TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          spent_at TEXT
        );
        CREATE INDEX IF NOT EXISTS managed_refresh_expiry ON managed_refresh(expires_at);
        CREATE INDEX IF NOT EXISTS managed_refresh_family ON managed_refresh(family);
        CREATE TABLE IF NOT EXISTS service_shares (
          id TEXT PRIMARY KEY,
          tenant TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          token_hash TEXT,
          repositories_json TEXT NOT NULL DEFAULT '[]',
          label TEXT,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT,
          revoked_at TEXT,
          outside INTEGER NOT NULL DEFAULT 0,
          path TEXT
        );
        CREATE INDEX IF NOT EXISTS service_shares_active ON service_shares(tenant, workspace_id, mode, revoked_at);
        CREATE INDEX IF NOT EXISTS service_shares_token ON service_shares(token_hash);
        CREATE TABLE IF NOT EXISTS service_share_keys (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          secret_hex TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS service_share_tickets (
          ticket TEXT PRIMARY KEY,
          share_id TEXT NOT NULL,
          tenant TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          github_login TEXT,
          state TEXT NOT NULL,
          return_to TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          used_at TEXT
        )
      `);
      // Installs from before lack these columns: what they hold counts as made without the permission, and opens the whole service.
      const columns = this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(service_shares)').toArray().map(column => column.name);
      if (!columns.includes('outside')) this.ctx.storage.sql.exec('ALTER TABLE service_shares ADD COLUMN outside INTEGER NOT NULL DEFAULT 0');
      if (!columns.includes('path')) this.ctx.storage.sql.exec('ALTER TABLE service_shares ADD COLUMN path TEXT');
    });
  }

  /** A workspace URL without a pointer is claimed by the first declared service to lease it; an ad hoc process needs a pin. */
  lease(tenant: string, projectId: string, route: HostedServiceRoute, machineLabel: string): HostedRouteLease {
    const now = new Date().toISOString();
    if (route.leaseExpiresAt <= now) throw new Error('Hosted route lease must expire in the future');
    if (hostedServiceUrlKind(route.hostname) === 'machine') {
      this.writeRoute(tenant, route, true);
      return { route, pointer: null };
    }
    const stored = this.storedPointer();
    if (stored && stored.tenant !== tenant) throw new Error('Hosted route lease owner or generation conflict');
    if (stored && !targets(stored.pointer, route)) return { route: null, pointer: stored.pointer };
    if (!stored && route.source !== 'declared') return { route: null, pointer: null };
    const pointer = stored?.pointer ?? this.writePointer(tenant, projectId, {
      hostname: route.hostname, workspaceId: route.workspaceId, machineId: route.machineId, machineLabel,
      serviceName: route.serviceName, source: route.source, portName: route.portName, setAt: now, setBy: 'start',
    });
    this.writeRoute(tenant, route, false);
    return { route, pointer };
  }

  /** Points a workspace URL at this route's machine, service and port, and leases it, in one step. */
  pin(tenant: string, projectId: string, route: HostedServiceRoute, pointer: HostedServicePointer): HostedRouteLease {
    if (hostedServiceUrlKind(route.hostname) !== 'workspace' || pointer.hostname !== route.hostname || !targets(pointer, route)) throw new Error('A pin names one workspace URL and the route it points at');
    if (route.leaseExpiresAt <= new Date().toISOString()) throw new Error('Hosted route lease must expire in the future');
    const stored = this.storedPointer();
    if (stored && stored.tenant !== tenant) throw new Error('Hosted route lease owner or generation conflict');
    this.writePointer(tenant, projectId, pointer);
    this.writeRoute(tenant, route, false);
    return { route, pointer };
  }

  get(now = new Date().toISOString()): ResolvedHostedRoute | null {
    const row = this.ctx.storage.sql.exec<HostedRouteRow>(
      'SELECT tenant, route_json, lease_expires_at FROM active_route WHERE id=1 AND lease_expires_at>?',
      now,
    ).toArray()[0];
    return row ? { tenant: row.tenant, ...hostedServiceRouteSchema.parse(JSON.parse(row.route_json)) } : null;
  }

  /** The machine a workspace URL points at when its route is not up; null when it is up or points nowhere. */
  offline(now = new Date().toISOString()): HostedRouteOffline | null {
    const stored = this.storedPointer();
    if (!stored) return null;
    const live = this.get(now);
    return live && targets(stored.pointer, live) ? null : { tenant: stored.tenant, workspaceId: stored.pointer.workspaceId, machine: stored.pointer.machineLabel };
  }

  /**
   * One read per request: the target, and the signed callers when the request falls under a declared route of the
   * workspace the URL serves. On a route that sets `tokens: true` they include the URL's service tokens (`managed`).
   */
  resolve(method: string, pathname: string, now = new Date().toISOString()): HostedRouteResolution {
    const route = this.get(now);
    const offline = this.offline(now);
    const shares = this.activeShareSummary(route, pathname, now);
    const row = this.ctx.storage.sql.exec<HostedIngressRow>('SELECT tenant, workspace_id, routes_json, credentials_json FROM ingress WHERE id=1').toArray()[0];
    const routes = row ? z.array(ServiceIngressRouteSchema).parse(JSON.parse(row.routes_json)) : [];
    if (!row || !serviceIngressMatches(routes, method, pathname)) return { route, offline, ingress: null, ...shares };
    const stored = this.storedPointer();
    if (stored && (stored.tenant !== row.tenant || stored.pointer.workspaceId !== row.workspace_id)) return { route, offline, ingress: null, ...shares };
    const credentials: StoredIngressCredential[] = z.array(StoredIngressCredentialSchema).parse(JSON.parse(row.credentials_json));
    const managed = serviceIngressMatches(routes.filter(entry => entry.tokens), method, pathname) ? this.managedRow(row.tenant, row.workspace_id) : null;
    if (managed) credentials.push({ kind: 'managed', issuer: managed.issuer, keys: verifyingKeys(z.array(ManagedKeySchema).parse(JSON.parse(managed.keys_json)), now) });
    return { route, offline, ingress: { tenant: row.tenant, workspaceId: row.workspace_id, credentials }, ...shares };
  }

  /**
   * Replaces a workspace URL's declared routes and credentials, keeping its counts and its service tokens. A bearer
   * registered again under its secret with a new hash keeps the old one for rotation. `credentials` null keeps the
   * URL's registered credentials (a run that wrote no `ingress.json`).
   */
  registerIngress(tenant: string, workspaceId: string, routes: ServiceIngressRoute[], credentials: HostedIngressCredential[] | null, registeredAt: string): void {
    const stored = this.storedPointer();
    const row = this.ctx.storage.sql.exec<HostedIngressRow>('SELECT tenant, workspace_id, routes_json, credentials_json FROM ingress WHERE id=1').toArray()[0];
    if ((stored && (stored.tenant !== tenant || stored.pointer.workspaceId !== workspaceId)) || (row && (row.tenant !== tenant || row.workspace_id !== workspaceId))) throw new Error('Signed callers belong to the workspace this URL serves');
    const previous = row ? z.array(StoredIngressCredentialSchema).parse(JSON.parse(row.credentials_json)) : [];
    const kept = credentials === null ? previous : credentials.map((credential): z.infer<typeof StoredIngressCredentialSchema> => {
      if (credential.kind !== 'bearer') return credential;
      const before = previous.find((entry): entry is Extract<z.infer<typeof StoredIngressCredentialSchema>, { kind: 'bearer' }> => entry.kind === 'bearer' && entry.secret === credential.secret);
      const hashes = !before ? [credential.sha256] : before.hashes[0] === credential.sha256 ? before.hashes : [credential.sha256, before.hashes[0]];
      return { kind: 'bearer', secret: credential.secret, hashes };
    });
    this.ctx.storage.sql.exec(
      `INSERT INTO ingress(id, tenant, workspace_id, routes_json, credentials_json, registered_at) VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET routes_json=excluded.routes_json, credentials_json=excluded.credentials_json, registered_at=excluded.registered_at`,
      tenant,
      workspaceId,
      JSON.stringify(routes),
      JSON.stringify(kept),
      registeredAt,
    );
  }

  /** Ends the URL's signed callers, its service tokens with them. */
  clearIngress(tenant: string, workspaceId: string): void {
    this.ctx.storage.sql.exec('DELETE FROM ingress WHERE id=1 AND tenant=? AND workspace_id=?', tenant, workspaceId);
    this.clearManaged(tenant, workspaceId);
  }

  /**
   * The URL admits the tokens of a workspace service's managed key, kept apart from script credentials so a script's
   * registration never replaces it. A URL that now serves another service or port starts with no issued tokens.
   */
  registerManaged(tenant: string, workspaceId: string, service: string, port: string, issuer: string, keys: ManagedKey[]): void {
    const stored = this.storedPointer();
    if (stored && (stored.tenant !== tenant || stored.pointer.workspaceId !== workspaceId)) throw new Error('Service tokens belong to the workspace this URL serves');
    const row = this.ctx.storage.sql.exec<ManagedRow>('SELECT tenant, workspace_id, service, port, issuer, keys_json FROM managed WHERE id=1').toArray()[0];
    if (row && row.tenant === tenant && row.workspace_id === workspaceId && row.service === service && row.port === port && row.issuer === issuer) {
      this.writeManagedKeys(row, keys);
      return;
    }
    this.ctx.storage.transactionSync(() => {
      this.clearManagedTables();
      this.ctx.storage.sql.exec('INSERT INTO managed(id, tenant, workspace_id, service, port, issuer, keys_json) VALUES (1, ?, ?, ?, ?, ?, ?)', tenant, workspaceId, service, port, issuer, JSON.stringify(keys));
    });
  }

  /** The URL no longer admits service tokens; its issued and refresh tokens go. */
  clearManaged(tenant: string, workspaceId: string): void {
    if (this.managedRow(tenant, workspaceId)) this.ctx.storage.transactionSync(() => this.clearManagedTables());
  }

  /** The service's keys after a rotation in the vault. */
  updateManagedKeys(tenant: string, workspaceId: string, keys: ManagedKey[]): void {
    const row = this.managedRow(tenant, workspaceId);
    if (!row) throw new Error('This workspace URL does not admit service tokens');
    this.writeManagedKeys(row, keys);
  }

  /** Lists a newly signed token (and the refresh token issued with it), with the keys it was signed under. */
  issueManaged(tenant: string, workspaceId: string, keys: ManagedKey[], token: ManagedTokenRecord, refresh: ManagedRefreshRecord | null): void {
    const row = this.managedRow(tenant, workspaceId);
    if (!row) throw new Error('This workspace URL does not admit service tokens; run workspace/materialize after approving its token routes');
    const now = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      this.writeManagedKeys(row, keys);
      this.ctx.storage.sql.exec('DELETE FROM managed_tokens WHERE expires_at <= ?', now);
      this.ctx.storage.sql.exec('DELETE FROM managed_refresh WHERE expires_at <= ?', now);
      this.ctx.storage.sql.exec('INSERT INTO managed_tokens(jti, subject, issued_at, expires_at, family) VALUES (?, ?, ?, ?, ?)', token.jti, token.subject, token.issuedAt, token.expiresAt, token.family);
      if (refresh) this.ctx.storage.sql.exec('INSERT INTO managed_refresh(hash, family, subject, expires_at) VALUES (?, ?, ?, ?)', refresh.hash, refresh.family, refresh.subject, refresh.expiresAt);
    });
  }

  /**
   * Whether a token whose signature the edge verified is still good: listed for this URL, unrevoked and unexpired.
   * Records its use.
   */
  useManagedToken(jti: string, at: string): boolean {
    const token = this.ctx.storage.sql.exec<ManagedTokenRow>('SELECT jti, subject, issued_at, expires_at, last_used_at, revoked_at, family FROM managed_tokens WHERE jti=?', jti).toArray()[0];
    if (!token || token.revoked_at !== null || token.expires_at <= at) return false;
    if (token.last_used_at === null || Date.parse(at) - Date.parse(token.last_used_at) >= LAST_USE_RESOLUTION_MS) this.ctx.storage.sql.exec('UPDATE managed_tokens SET last_used_at=? WHERE jti=?', at, jti);
    return true;
  }

  /**
   * What a refresh token is bound to, when it is unspent and unexpired. Presenting a spent one revokes its chain: every
   * access and refresh token issued in it.
   */
  redeemRefresh(hash: string): ManagedRefreshGrant | null {
    const managed = this.ctx.storage.sql.exec<ManagedRow>('SELECT tenant, workspace_id, service, port, issuer, keys_json FROM managed WHERE id=1').toArray()[0];
    const refresh = this.ctx.storage.sql.exec<ManagedRefreshRow>('SELECT family, subject, expires_at, spent_at FROM managed_refresh WHERE hash=?', hash).toArray()[0];
    if (!managed || !refresh) return null;
    if (refresh.spent_at !== null) {
      this.revokeFamily(refresh.family, new Date().toISOString());
      return null;
    }
    if (refresh.expires_at <= new Date().toISOString()) return null;
    return { tenant: managed.tenant, workspaceId: managed.workspace_id, service: managed.service, port: managed.port, subject: refresh.subject, family: refresh.family };
  }

  /**
   * Spends a refresh token and lists its replacements, at once. False when it was spent meanwhile (its chain is then
   * revoked) or is no longer good; the replacements are then not listed, so the edge refuses them.
   */
  exchangeRefresh(hash: string, keys: ManagedKey[], token: ManagedTokenRecord, refresh: ManagedRefreshRecord): boolean {
    const row = this.ctx.storage.sql.exec<ManagedRow>('SELECT tenant, workspace_id, service, port, issuer, keys_json FROM managed WHERE id=1').toArray()[0];
    if (!row) return false;
    const now = new Date().toISOString();
    return this.ctx.storage.transactionSync(() => {
      const spent = this.ctx.storage.sql.exec<{ family: string }>('UPDATE managed_refresh SET spent_at=? WHERE hash=? AND spent_at IS NULL AND expires_at>? RETURNING family', now, hash, now).toArray()[0];
      if (!spent) {
        const known = this.ctx.storage.sql.exec<{ family: string }>('SELECT family FROM managed_refresh WHERE hash=? AND spent_at IS NOT NULL', hash).toArray()[0];
        if (known) this.revokeFamily(known.family, now);
        return false;
      }
      this.writeManagedKeys(row, keys);
      this.ctx.storage.sql.exec('INSERT INTO managed_tokens(jti, subject, issued_at, expires_at, family) VALUES (?, ?, ?, ?, ?)', token.jti, token.subject, token.issuedAt, token.expiresAt, token.family);
      this.ctx.storage.sql.exec('INSERT INTO managed_refresh(hash, family, subject, expires_at) VALUES (?, ?, ?, ?)', refresh.hash, refresh.family, refresh.subject, refresh.expiresAt);
      return true;
    });
  }

  /** The URL's unexpired issued tokens, newest first. */
  managedTokens(tenant: string, workspaceId: string): Array<Omit<IssuedServiceToken, 'url'>> {
    if (!this.managedRow(tenant, workspaceId)) return [];
    return this.ctx.storage.sql.exec<ManagedTokenRow>(
      'SELECT jti, subject, issued_at, expires_at, last_used_at, revoked_at, family FROM managed_tokens WHERE expires_at>? ORDER BY issued_at DESC LIMIT ?',
      new Date().toISOString(), ISSUED_TOKEN_LIST_LIMIT,
    ).toArray().map(row => ({ id: row.jti, subject: row.subject, issuedAt: row.issued_at, expiresAt: row.expires_at, lastUsedAt: row.last_used_at, revokedAt: row.revoked_at, refreshable: row.family !== null }));
  }

  /** Revokes one issued token and, when it belongs to a refresh chain, the whole chain. */
  revokeManaged(tenant: string, workspaceId: string, jti: string): boolean {
    if (!this.managedRow(tenant, workspaceId)) return false;
    const token = this.ctx.storage.sql.exec<{ family: string | null }>('SELECT family FROM managed_tokens WHERE jti=?', jti).toArray()[0];
    if (!token) return false;
    const now = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('UPDATE managed_tokens SET revoked_at=? WHERE jti=? AND revoked_at IS NULL', now, jti);
      if (token.family !== null) this.revokeFamily(token.family, now);
    });
    return true;
  }

  recordIngressAdmission(admission: HostedIngressAdmission): void {
    if (admission.admitted) this.ctx.storage.sql.exec('UPDATE ingress SET admitted=admitted+1, last_admitted_at=? WHERE id=1', admission.at);
    else this.ctx.storage.sql.exec('UPDATE ingress SET rejected=rejected+1, last_failure_json=? WHERE id=1', JSON.stringify({ at: admission.at, reason: admission.reason }));
  }

  release(tenant: string, machineId: string, generation: number): boolean {
    return this.ctx.storage.sql.exec(
      `UPDATE active_route SET lease_expires_at='1970-01-01T00:00:00.000Z'
       WHERE id=1 AND tenant=? AND json_extract(route_json, '$.machineId')=? AND json_extract(route_json, '$.generation')=? AND lease_expires_at>?
       RETURNING id`,
      tenant,
      machineId,
      generation,
      new Date().toISOString(),
    ).toArray().length > 0;
  }

  /** Ends a deleted or archived workspace's URL: its pointer, signed callers and shares go and its route stops answering. */
  async clear(tenant: string, workspaceId: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM pointer WHERE id=1 AND tenant=? AND json_extract(pointer_json, '$.workspaceId')=?", tenant, workspaceId);
    this.ctx.storage.sql.exec(
      "UPDATE active_route SET lease_expires_at='1970-01-01T00:00:00.000Z' WHERE id=1 AND tenant=? AND json_extract(route_json, '$.workspaceId')=?",
      tenant,
      workspaceId,
    );
    this.clearIngress(tenant, workspaceId);
    await this.clearShares(tenant, workspaceId, new Date().toISOString());
  }

  /**
   * A machine is detached from the workspace: a route to it stops answering, and a URL that points at it points nowhere,
   * so the next declared service to lease it takes it, and its shares end. A URL pointed at another machine since keeps
   * its pointer and shares. Signed callers stay: they are the workspace's, whichever machine serves it.
   */
  async endMachine(tenant: string, workspaceId: string, machineId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "UPDATE active_route SET lease_expires_at='1970-01-01T00:00:00.000Z' WHERE id=1 AND tenant=? AND json_extract(route_json, '$.workspaceId')=? AND json_extract(route_json, '$.machineId')=?",
      tenant, workspaceId, machineId,
    );
    this.ctx.storage.sql.exec("DELETE FROM pointer WHERE id=1 AND tenant=? AND json_extract(pointer_json, '$.workspaceId')=? AND json_extract(pointer_json, '$.machineId')=?", tenant, workspaceId, machineId);
    if (this.storedPointer() === null) await this.clearShares(tenant, workspaceId);
  }

  /** Returns the owning workspace for this hostname (from its pointer or active route), or null if unassigned. */
  owner(now = new Date().toISOString()): { tenant: string; workspaceId: string } | null {
    const stored = this.storedPointer();
    if (stored) return { tenant: stored.tenant, workspaceId: stored.pointer.workspaceId };
    const route = this.get(now);
    return route ? { tenant: route.tenant, workspaceId: route.workspaceId } : null;
  }

  async createShare(input: {
    id: string;
    tenant: string;
    workspaceId: string;
    mode: ServiceShareMode;
    tokenHash: string | null;
    repositories: string[];
    label: string | null;
    createdBy: string;
    createdAt: string;
    expiresAt: string | null;
    /** The one path a `route` share opens; null for the others. */
    path: string | null;
    outside: boolean;
  }): Promise<StoredServiceShare> {
    const current = this.owner(input.createdAt);
    if (!current || current.tenant !== input.tenant || current.workspaceId !== input.workspaceId) {
      throw new Error('This service URL does not belong to this workspace');
    }
    if (input.expiresAt !== null && input.expiresAt <= input.createdAt) {
      throw new Error('Share expiry must be in the future');
    }
    const superseded = this.ctx.storage.transactionSync(() => {
      // Public and GitHub modes are single-active-policy per hostname, and a path is open once: a new one supersedes any earlier one.
      const earlier = input.mode === 'link' ? [] : this.ctx.storage.sql.exec<{ id: string }>(
        'UPDATE service_shares SET revoked_at=? WHERE tenant=? AND workspace_id=? AND mode=? AND path IS ? AND revoked_at IS NULL RETURNING id',
        input.createdAt, input.tenant, input.workspaceId, input.mode, input.path,
      ).toArray();
      this.ctx.storage.sql.exec(
        `INSERT INTO service_shares(id, tenant, workspace_id, mode, token_hash, repositories_json, label, created_by, created_at, expires_at, revoked_at, outside, path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        input.id, input.tenant, input.workspaceId, input.mode, input.tokenHash,
        JSON.stringify(input.repositories), input.label, input.createdBy, input.createdAt, input.expiresAt, input.outside ? 1 : 0, input.path,
      );
      return earlier.map(row => row.id);
    });
    await this.endVisits(superseded);
    return {
      id: input.id, tenant: input.tenant, workspaceId: input.workspaceId, mode: input.mode,
      repositories: input.repositories, label: input.label, createdBy: input.createdBy,
      createdAt: input.createdAt, expiresAt: input.expiresAt, revokedAt: null, path: input.path, outside: input.outside,
    };
  }

  listShares(tenant: string, workspaceId: string, now = new Date().toISOString()): StoredServiceShare[] {
    const current = this.owner(now);
    if (!current || current.tenant !== tenant || current.workspaceId !== workspaceId) return [];
    return this.ctx.storage.sql.exec<ServiceShareRow>(
      `SELECT id, tenant, workspace_id, mode, token_hash, repositories_json, label, created_by, created_at, expires_at, revoked_at, outside, path
       FROM service_shares
       WHERE tenant=? AND workspace_id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)
       ORDER BY created_at DESC`,
      tenant, workspaceId, now,
    ).toArray().map(row => this.parseShareRow(row));
  }

  /** Ends a share and what its visitors have open. Ending an ended one again closes what a failed try left open. */
  async revokeShare(tenant: string, workspaceId: string, shareId: string, revokedAt = new Date().toISOString()): Promise<boolean> {
    const revoked = this.ctx.storage.sql.exec(
      'UPDATE service_shares SET revoked_at=? WHERE id=? AND tenant=? AND workspace_id=? AND revoked_at IS NULL RETURNING id',
      revokedAt, shareId, tenant, workspaceId,
    ).toArray().length > 0;
    if (this.ctx.storage.sql.exec('SELECT 1 FROM service_shares WHERE id=? AND tenant=? AND workspace_id=?', shareId, tenant, workspaceId).toArray().length) await this.endVisits([shareId]);
    return revoked;
  }

  async clearShares(tenant: string, workspaceId: string, revokedAt = new Date().toISOString()): Promise<void> {
    this.ctx.storage.sql.exec(
      'UPDATE service_shares SET revoked_at=? WHERE tenant=? AND workspace_id=? AND revoked_at IS NULL',
      revokedAt, tenant, workspaceId,
    );
    this.ctx.storage.sql.exec('DELETE FROM service_share_tickets WHERE tenant=? AND workspace_id=?', tenant, workspaceId);
    await this.endVisits(this.ctx.storage.sql.exec<{ id: string }>('SELECT id FROM service_shares WHERE tenant=? AND workspace_id=?', tenant, workspaceId).toArray().map(row => row.id));
  }

  /** Ends the shares `createdBy` made here, and what their visitors have open. Asked again, it closes what a failed try
   * left open. */
  async endSharesOf(tenant: string, workspaceId: string, createdBy: string): Promise<void> {
    this.ctx.storage.sql.exec('UPDATE service_shares SET revoked_at=? WHERE tenant=? AND workspace_id=? AND created_by=? AND revoked_at IS NULL', new Date().toISOString(), tenant, workspaceId, createdBy);
    const ids = this.ctx.storage.sql.exec<{ id: string }>('SELECT id FROM service_shares WHERE tenant=? AND workspace_id=? AND created_by=?', tenant, workspaceId, createdBy).toArray().map(row => row.id);
    for (const id of ids) this.ctx.storage.sql.exec('DELETE FROM service_share_tickets WHERE share_id=?', id);
    await this.endVisits(ids);
  }

  /** Ends the public and private links `createdBy` made here, who may no longer share outside the team, and what their
   * visitors have open. Their GitHub access needs no permission while a repository is private: it stays on that footing
   * (`outside`) and is answered. */
  async endOutsideSharesOf(tenant: string, workspaceId: string, createdBy: string): Promise<{ id: string; repositories: string[] } | null> {
    const { sql } = this.ctx.storage;
    sql.exec("UPDATE service_shares SET revoked_at=? WHERE tenant=? AND workspace_id=? AND created_by=? AND mode<>'github' AND revoked_at IS NULL", new Date().toISOString(), tenant, workspaceId, createdBy);
    sql.exec("UPDATE service_shares SET outside=0 WHERE tenant=? AND workspace_id=? AND created_by=? AND mode='github'", tenant, workspaceId, createdBy);
    await this.endVisits(sql.exec<{ id: string }>("SELECT id FROM service_shares WHERE tenant=? AND workspace_id=? AND created_by=? AND mode<>'github'", tenant, workspaceId, createdBy).toArray().map(row => row.id));
    return this.listShares(tenant, workspaceId).find(share => share.mode === 'github' && share.createdBy === createdBy) ?? null;
  }

  /** The relay closes the requests and WebSockets visitors opened with these shares: a cookie is checked on each request,
   * but an open WebSocket makes no more of them. */
  private async endVisits(shareIds: string[]): Promise<void> {
    if (shareIds.length) await this.env.RELAY.getByName(this.env.RELAY_NAME).endServiceShares(shareIds);
  }

  /** Returns the active GitHub share for this hostname regardless of caller auth (used by the public sign-in gate). */
  activeGitHubShare(tenant: string, now = new Date().toISOString()): ActiveGitHubShare | null {
    const current = this.owner(now);
    if (!current || current.tenant !== tenant) return null;
    const row = this.ctx.storage.sql.exec<ServiceShareRow>(
      `SELECT id, tenant, workspace_id, mode, token_hash, repositories_json, label, created_by, created_at, expires_at, revoked_at, outside, path
       FROM service_shares
       WHERE tenant=? AND workspace_id=? AND mode='github' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)
       ORDER BY created_at DESC LIMIT 1`,
      tenant, current.workspaceId, now,
    ).toArray()[0];
    if (!row) return null;
    const parsed = this.parseShareRow(row);
    return { id: parsed.id, tenant: parsed.tenant, workspaceId: parsed.workspaceId, repositories: parsed.repositories, expiresAt: parsed.expiresAt, outside: parsed.outside };
  }

  /** Redeems a link-share token hash into a signed HttpOnly cookie value scoped to this hostname. */
  async redeemLinkShare(tenant: string, tokenHash: string, now = new Date().toISOString()): Promise<{ cookie: string; maxAgeSeconds: number; shareId: string; workspaceId: string } | null> {
    const current = this.owner(now);
    if (!current || current.tenant !== tenant) return null;
    const row = this.ctx.storage.sql.exec<ServiceShareRow>(
      `SELECT id, tenant, workspace_id, mode, token_hash, repositories_json, label, created_by, created_at, expires_at, revoked_at, outside, path
       FROM service_shares
       WHERE tenant=? AND workspace_id=? AND mode='link' AND token_hash=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)
       LIMIT 1`,
      tenant, current.workspaceId, tokenHash, now,
    ).toArray()[0];
    if (!row) return null;
    const nowMs = Date.parse(now);
    const expMs = row.expires_at ? Date.parse(row.expires_at) : nowMs + 7 * 24 * 60 * 60_000;
    const maxAgeSeconds = Math.max(1, Math.floor((expMs - nowMs) / 1000));
    const cookie = await this.signShareCookie({ shareId: row.id, mode: 'link', workspaceId: row.workspace_id, exp: expMs });
    return { cookie, maxAgeSeconds, shareId: row.id, workspaceId: row.workspace_id };
  }

  /** Mints a 60s one-time ticket after GitHub repo read verification on the account origin. */
  issueGitHubShareTicket(input: { tenant: string; shareId: string; workspaceId: string; githubLogin: string; state: string; returnTo: string; now?: string }): string {
    const now = input.now ?? new Date().toISOString();
    const active = this.activeGitHubShare(input.tenant, now);
    if (!active || active.id !== input.shareId || active.workspaceId !== input.workspaceId) {
      throw new Error('GitHub sharing is no longer active for this service');
    }
    const ticket = crypto.randomUUID();
    const expiresAt = new Date(Date.parse(now) + 60_000).toISOString();
    this.ctx.storage.sql.exec('DELETE FROM service_share_tickets WHERE expires_at<=? OR used_at IS NOT NULL', now);
    this.ctx.storage.sql.exec(
      `INSERT INTO service_share_tickets(ticket, share_id, tenant, workspace_id, mode, github_login, state, return_to, expires_at, used_at)
       VALUES (?, ?, ?, ?, 'github', ?, ?, ?, ?, NULL)`,
      ticket, input.shareId, input.tenant, input.workspaceId, input.githubLogin, input.state, input.returnTo, expiresAt,
    );
    return ticket;
  }

  /** Redeems a one-time GitHub share ticket on the service hostname into a signed cookie. */
  async redeemGitHubShareTicket(tenant: string, ticket: string, state: string | null, now = new Date().toISOString()): Promise<{ cookie: string; maxAgeSeconds: number; returnTo: string } | null> {
    if (!ticket || !state) return null;
    const row = this.ctx.storage.sql.exec<ServiceShareTicketRow>(
      `UPDATE service_share_tickets SET used_at=?
       WHERE ticket=? AND tenant=? AND state=? AND used_at IS NULL AND expires_at>?
       RETURNING ticket, share_id, tenant, workspace_id, mode, github_login, state, return_to, expires_at, used_at`,
      now, ticket, tenant, state, now,
    ).toArray()[0];
    if (!row) return null;
    const active = this.activeGitHubShare(tenant, now);
    if (!active || active.id !== row.share_id || active.workspaceId !== row.workspace_id) return null;
    const nowMs = Date.parse(now);
    const shareExpMs = active.expiresAt ? Date.parse(active.expiresAt) : Infinity;
    // GitHub-verified cookies cap at 8 hours (same as member service sessions) or the share's expiry, whichever is sooner.
    const expMs = Math.min(nowMs + 8 * 60 * 60_000, shareExpMs);
    const maxAgeSeconds = Math.max(1, Math.floor((expMs - nowMs) / 1000));
    const cookie = await this.signShareCookie({ shareId: row.share_id, mode: 'github', workspaceId: row.workspace_id, ...(row.github_login ? { githubLogin: row.github_login } : {}), exp: expMs });
    return { cookie, maxAgeSeconds, returnTo: row.return_to };
  }

  /** Verifies a signed share cookie and checks live in SQLite that the underlying share has not been revoked or expired. */
  async validateShareCookie(tenant: string, cookieValue: string | null, now = new Date().toISOString()): Promise<ValidatedShareCookie | null> {
    if (!cookieValue) return null;
    const dot = cookieValue.indexOf('.');
    if (dot <= 0) return null;
    const payloadB64 = cookieValue.slice(0, dot);
    const sigHex = cookieValue.slice(dot + 1);
    if (!/^[a-f0-9]{64}$/u.test(sigHex)) return null;
    const expected = await this.hmacHex(payloadB64);
    if (!timingSafeEqualHex(sigHex, expected)) return null;
    let parsed: { shareId: string; mode: 'link' | 'github'; workspaceId: string; githubLogin?: string; exp: number };
    try {
      const decoded = atob(payloadB64.replaceAll('-', '+').replaceAll('_', '/'));
      parsed = z.object({
        shareId: z.string().min(1),
        mode: z.enum(['link', 'github']),
        workspaceId: z.string().min(1),
        githubLogin: z.string().min(1).optional(),
        exp: z.number().int(),
      }).parse(JSON.parse(decoded));
    } catch { return null; }
    if (parsed.exp <= Date.parse(now)) return null;
    const current = this.owner(now);
    if (!current || current.tenant !== tenant || current.workspaceId !== parsed.workspaceId) return null;
    const row = this.ctx.storage.sql.exec<ServiceShareRow>(
      `SELECT id, tenant, workspace_id, mode, token_hash, repositories_json, label, created_by, created_at, expires_at, revoked_at, outside
       FROM service_shares
       WHERE id=? AND tenant=? AND workspace_id=? AND mode=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)
       LIMIT 1`,
      parsed.shareId, tenant, parsed.workspaceId, parsed.mode, now,
    ).toArray()[0];
    if (!row) return null;
    return {
      shareId: row.id, tenant: row.tenant, workspaceId: row.workspace_id, mode: parsed.mode,
      ...(parsed.githubLogin ? { githubLogin: parsed.githubLogin } : {}),
      endsAt: Math.min(parsed.exp, row.expires_at === null ? Infinity : Date.parse(row.expires_at)),
    };
  }

  private activeShareSummary(route: ResolvedHostedRoute | null, pathname: string, now: string): Pick<HostedRouteResolution, 'publicShare' | 'githubShare' | 'hasLinkShares'> {
    const stored = this.storedPointer();
    const tenant = stored?.tenant ?? route?.tenant ?? null;
    const workspaceId = stored?.pointer.workspaceId ?? route?.workspaceId ?? null;
    if (!tenant || !workspaceId) return { publicShare: null, githubShare: null, hasLinkShares: false };
    const rows = this.ctx.storage.sql.exec<ServiceShareRow>(
      `SELECT id, tenant, workspace_id, mode, token_hash, repositories_json, label, created_by, created_at, expires_at, revoked_at, outside, path
       FROM service_shares
       WHERE tenant=? AND workspace_id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)
       ORDER BY created_at DESC`,
      tenant, workspaceId, now,
    ).toArray();
    let publicShare: ActivePublicShare | null = null;
    let githubShare: ActiveGitHubShare | null = null;
    let hasLinkShares = false;
    for (const row of rows) {
      const parsed = this.parseShareRow(row);
      // An open lease opens the whole service, a `route` share its path.
      if (!publicShare && ((parsed.mode === 'public' && parsed.expiresAt !== null) || (parsed.mode === 'route' && parsed.path !== null && serviceIngressMatches([{ method: '*', path: parsed.path }], '*', pathname)))) publicShare = { id: parsed.id, tenant: parsed.tenant, workspaceId: parsed.workspaceId, mode: parsed.mode, expiresAt: parsed.expiresAt };
      else if (parsed.mode === 'github' && !githubShare) githubShare = { id: parsed.id, tenant: parsed.tenant, workspaceId: parsed.workspaceId, repositories: parsed.repositories, expiresAt: parsed.expiresAt, outside: parsed.outside };
      else if (parsed.mode === 'link') hasLinkShares = true;
    }
    return { publicShare, githubShare, hasLinkShares };
  }

  private parseShareRow(row: ServiceShareRow): StoredServiceShare {
    return {
      id: row.id,
      tenant: row.tenant,
      workspaceId: row.workspace_id,
      mode: ServiceShareModeSchema.parse(row.mode),
      repositories: z.array(z.string()).parse(JSON.parse(row.repositories_json)),
      label: row.label,
      createdBy: row.created_by,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at,
      path: row.path,
      outside: row.outside === 1,
    };
  }

  private shareSecretHex(): string {
    const existing = this.ctx.storage.sql.exec<ServiceShareKeyRow>('SELECT secret_hex FROM service_share_keys WHERE id=1').toArray()[0];
    if (existing) return existing.secret_hex;
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO service_share_keys(id, secret_hex) VALUES (1, ?)', hex);
    return this.ctx.storage.sql.exec<ServiceShareKeyRow>('SELECT secret_hex FROM service_share_keys WHERE id=1').toArray()[0]!.secret_hex;
  }

  private async hmacHex(data: string): Promise<string> {
    const keyBytes = new Uint8Array(this.shareSecretHex().match(/../gu)!.map(pair => Number.parseInt(pair, 16)));
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
    return [...sig].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  private async signShareCookie(payload: { shareId: string; mode: 'link' | 'github'; workspaceId: string; githubLogin?: string; exp: number }): Promise<string> {
    const encoded = btoa(JSON.stringify(payload)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
    const sig = await this.hmacHex(encoded);
    return `${encoded}.${sig}`;
  }

  private managedRow(tenant: string, workspaceId: string): ManagedRow | undefined {
    return this.ctx.storage.sql.exec<ManagedRow>('SELECT tenant, workspace_id, service, port, issuer, keys_json FROM managed WHERE id=1 AND tenant=? AND workspace_id=?', tenant, workspaceId).toArray()[0];
  }

  private writeManagedKeys(row: ManagedRow, keys: ManagedKey[]): void {
    const json = JSON.stringify(keys);
    if (json !== row.keys_json) this.ctx.storage.sql.exec('UPDATE managed SET keys_json=? WHERE id=1', json);
  }

  private revokeFamily(family: string, at: string): void {
    this.ctx.storage.sql.exec('UPDATE managed_tokens SET revoked_at=? WHERE family=? AND revoked_at IS NULL', at, family);
    this.ctx.storage.sql.exec('UPDATE managed_refresh SET spent_at=? WHERE family=? AND spent_at IS NULL', at, family);
  }

  private clearManagedTables(): void {
    this.ctx.storage.sql.exec('DELETE FROM managed');
    this.ctx.storage.sql.exec('DELETE FROM managed_tokens');
    this.ctx.storage.sql.exec('DELETE FROM managed_refresh');
  }

  private storedPointer(): { tenant: string; pointer: HostedServicePointer } | null {
    const row = this.ctx.storage.sql.exec<HostedPointerRow>('SELECT tenant, project_id, pointer_json FROM pointer WHERE id=1').toArray()[0];
    return row ? { tenant: row.tenant, pointer: hostedServicePointerSchema.parse(JSON.parse(row.pointer_json)) } : null;
  }

  private writePointer(tenant: string, projectId: string, pointer: HostedServicePointer): HostedServicePointer {
    this.ctx.storage.sql.exec(
      `INSERT INTO pointer(id, tenant, project_id, pointer_json) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET tenant=excluded.tenant, project_id=excluded.project_id, pointer_json=excluded.pointer_json`,
      tenant,
      projectId,
      JSON.stringify(pointer),
    );
    return pointer;
  }

  /** A machine URL keeps its first live owner; a workspace URL's owner is its pointer's. Either way a same-owner lease cannot go back a generation. */
  private writeRoute(tenant: string, route: HostedServiceRoute, ownerFenced: boolean): void {
    const row = this.ctx.storage.sql.exec<HostedRouteRow>('SELECT tenant, route_json, lease_expires_at FROM active_route WHERE id=1').toArray()[0];
    if (row) {
      const current = hostedServiceRouteSchema.parse(JSON.parse(row.route_json));
      const sameOwner = row.tenant === tenant && current.machineId === route.machineId && current.workspaceId === route.workspaceId && current.serviceName === route.serviceName && current.source === route.source;
      if ((ownerFenced && !sameOwner && row.lease_expires_at > new Date().toISOString()) || (sameOwner && route.generation < current.generation)) throw new Error('Hosted route lease owner or generation conflict');
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO active_route(id, tenant, route_json, lease_expires_at) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET tenant=excluded.tenant, route_json=excluded.route_json, lease_expires_at=excluded.lease_expires_at`,
      tenant,
      JSON.stringify(route),
      route.leaseExpiresAt,
    );
  }
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
