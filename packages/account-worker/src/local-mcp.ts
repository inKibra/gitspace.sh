import {
  DEFAULT_COMPOSIO_TOOL_GROUPS,
  composioToolPolicySchema,
  mcpAuditEventSchema,
  mcpComposioTransportSchema,
  mcpConnectionStatusSchema,
  mcpConnectionDraftSchema,
  type ComposioPluginTool,
  type ComposioToolPolicy,
  type McpAuditEvent,
  type McpComposioTransport,
  type McpConnection,
  type McpConnectionDraft,
  type McpConnectionScope,
  type McpConnectionStatus,
} from '@gitspace/protocol';
import { RuntimeMcpTestCallSchema, type RuntimeMcpTestCall } from '@gitspace/protocol-runtime/machine-controls';
import { z } from 'zod';
import { needsYouChanged } from './needs-you/reader.js';
import { BudgetedDurableObject } from './storage-quarantine.js';

/** `scope`: `team` only in the account's store, under the account id; existing rows there read as the team's. */
interface ConnectionRow extends Record<string, SqlStorageValue> {
  connection_id: string;
  principal_id: string;
  scope: McpConnectionScope;
  label: string;
  enabled: number;
  target_json: string;
  transport_json: string;
  timeout_ms: number;
  status: McpConnectionStatus;
  status_message: string | null;
  status_checked_at: string | null;
  server_fingerprint: string | null;
  server_version: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
}

interface AuditRow extends Record<string, SqlStorageValue> {
  event_id: string;
  principal_id: string;
  project_id: string | null;
  connection_id: string;
  machine_id: string | null;
  event_type: McpAuditEvent['type'];
  tool_name: string | null;
  outcome: McpAuditEvent['outcome'];
  message: string | null;
  created_at: string;
}

/** `connected_account_id` is the account a reconnect authorizes; NULL when the authorization creates the connection. */
interface ComposioAuthorizationRow extends Record<string, SqlStorageValue> {
  state: string;
  principal_id: string;
  connection_id: string;
  expires_at: string;
  consumed_at: string | null;
  connected_account_id: string | null;
}

/** The columns a new connection is written with: its tools are listed only once its server answers (`recordTools`). */
const CONNECTION_COLUMNS = 'connection_id,principal_id,label,enabled,target_json,transport_json,timeout_ms,status,status_message,status_checked_at,server_fingerprint,server_version,revision,created_at,updated_at,scope';

/** A consumed Composio authorization: `replaces` is the account a reconnect replaces, null when the authorization is for
 * the connection's current account (a first connect, or Composio reauthorizing the same account). */
export interface ComposioAuthorizationGrant {
  connectionId: string;
  connectedAccountId: string;
  replaces: string | null;
}

export class McpConnectionNotFoundError extends Error {
  constructor(readonly connectionId: string) {
    super(`MCP connection ${connectionId} does not exist`);
    this.name = 'McpConnectionNotFoundError';
  }
}

export class McpConnectionRevisionConflictError extends Error {
  constructor(readonly connectionId: string, readonly expected: number, readonly actual: number) {
    super(`MCP connection ${connectionId} revision conflict: expected ${expected}, actual ${actual}`);
    this.name = 'McpConnectionRevisionConflictError';
  }
}

export class McpConnectionValidationError extends Error {
  constructor(readonly field: string, message: string) {
    super(message);
    this.name = 'McpConnectionValidationError';
  }
}

/** Stored before tool policies: an explicit allow-list where an empty list meant "nothing allowed yet". */
const legacyComposioTransportSchema = mcpComposioTransportSchema.omit({ toolPolicy: true }).extend({ allowedTools: z.array(z.string()) });

/** An untouched connection had every tool, and keeps them; a curated list keeps exactly its access, with new tools denied. */
function migratedToolPolicy(allowedTools: readonly string[]): ComposioToolPolicy {
  const all = allowedTools.length === 0;
  return { groups: { readOnly: all, write: all, destructive: all }, allow: [...allowedTools], deny: [] };
}

/** Exceptions must name tools Composio currently offers for the connection's toolkit. */
export function validateComposioToolPolicy(candidate: unknown, available: readonly ComposioPluginTool[]): ComposioToolPolicy {
  const parsed = composioToolPolicySchema.safeParse(candidate);
  if (!parsed.success) throw new McpConnectionValidationError('toolPolicy', parsed.error.issues[0]?.message ?? 'Composio tool policy is invalid');
  const offered = new Set(available.map((tool) => tool.slug));
  const unavailable = [...parsed.data.allow, ...parsed.data.deny].find((slug) => !offered.has(slug));
  if (unavailable) throw new McpConnectionValidationError('toolPolicy', `Composio tool ${unavailable} is unavailable`);
  return parsed.data;
}

function connection(row: ConnectionRow): McpConnection {
  return {
    id: row.connection_id,
    principalId: row.principal_id,
    scope: row.scope,
    label: row.label,
    enabled: row.enabled === 1,
    target: JSON.parse(row.target_json) as McpConnection['target'],
    transport: JSON.parse(row.transport_json) as McpConnection['transport'],
    timeoutMs: row.timeout_ms,
    status: row.status,
    statusMessage: row.status_message,
    statusCheckedAt: row.status_checked_at,
    serverFingerprint: row.server_fingerprint,
    serverVersion: row.server_version,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function auditEvent(row: AuditRow): McpAuditEvent {
  return {
    id: row.event_id,
    principalId: row.principal_id,
    projectId: row.project_id,
    connectionId: row.connection_id,
    machineId: row.machine_id,
    type: row.event_type,
    toolName: row.tool_name,
    outcome: row.outcome,
    message: row.message,
    createdAt: row.created_at,
  };
}

function validateDraft(input: unknown): McpConnectionDraft {
  const parsed = mcpConnectionDraftSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new McpConnectionValidationError(issue?.path.join('.') || 'connection', issue?.message ?? 'MCP connection is invalid');
}

function safeAuditMessage(value: string | null | undefined): string | null {
  if (!value) return null;
  return value
    .replace(/\b(?:authorization|proxy-authorization|x-api-key|api[_-]?key|token|secret)\s*[:=]\s*[^\s,;]+/giu, '$1=[redacted]')
    .replace(/\bBearer\s+[^\s,;]+/giu, 'Bearer [redacted]')
    .replace(/([?&](?:access_token|api_key|token|secret)=)[^&#\s]*/giu, '$1[redacted]')
    .replace(/\b(?:authorization|proxy-authorization|x-api-key|api[_-]?key|token|secret)\s*[:=]\s*[^\s,;]+/giu, '[credential]=[redacted]')
}

/** Whether a connection does nothing until somebody signs in to it, for the first time or again. */
export const waitsForSignIn = ({ enabled, status }: McpConnection): boolean => enabled && (status === 'sign-in-required' || status === 'expired');

export class UserMcpConnectionsDO extends BudgetedDurableObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS mcp_connections(
          connection_id TEXT PRIMARY KEY,
          principal_id TEXT NOT NULL,
          label TEXT NOT NULL,
          enabled INTEGER NOT NULL,
          target_json TEXT NOT NULL,
          transport_json TEXT NOT NULL,
          timeout_ms INTEGER NOT NULL,
          status TEXT NOT NULL,
          status_message TEXT,
          status_checked_at TEXT,
          server_fingerprint TEXT,
          server_version TEXT,
          revision INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          scope TEXT NOT NULL DEFAULT 'team' CHECK (scope IN ('team','personal'))
        );
        CREATE TABLE IF NOT EXISTS mcp_audit_events(
          event_id TEXT PRIMARY KEY,
          principal_id TEXT NOT NULL,
          project_id TEXT,
          connection_id TEXT NOT NULL,
          machine_id TEXT,
          event_type TEXT NOT NULL,
          tool_name TEXT,
          outcome TEXT,
          message TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS mcp_audit_created ON mcp_audit_events(created_at, event_id);
        CREATE TABLE IF NOT EXISTS composio_authorizations(
          state TEXT PRIMARY KEY,
          principal_id TEXT NOT NULL,
          connection_id TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          consumed_at TEXT,
          connected_account_id TEXT
        );
        CREATE TABLE IF NOT EXISTS mcp_connection_tests(
          call_id TEXT PRIMARY KEY,
          machine_id TEXT NOT NULL,
          call_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS kept_from_assistant(connection_id TEXT PRIMARY KEY);
      `);
      if (!this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(composio_authorizations)').toArray().some((column) => column.name === 'connected_account_id')) {
        this.ctx.storage.sql.exec('ALTER TABLE composio_authorizations ADD COLUMN connected_account_id TEXT');
      }
      this.migrateScope(env.ACCOUNT_ID);
      if (!this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(mcp_connections)').toArray().some((column) => column.name === 'tools_json')) {
        this.ctx.storage.sql.exec('ALTER TABLE mcp_connections ADD COLUMN tools_json TEXT');
        this.ctx.storage.sql.exec('ALTER TABLE mcp_connections ADD COLUMN tools_checked_at TEXT');
      }
      this.migrateLegacyComposioTransports();
    });
  }

  /** Adds `scope` to a store made before it: the account's existing connections stay the team's, and anyone else's
   * are their own. Runs at construction and is idempotent. */
  migrateScope(accountId: string): void {
    if (this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(mcp_connections)').toArray().some((column) => column.name === 'scope')) return;
    this.ctx.storage.sql.exec("ALTER TABLE mcp_connections ADD COLUMN scope TEXT NOT NULL DEFAULT 'team' CHECK (scope IN ('team','personal'))");
    this.ctx.storage.sql.exec("UPDATE mcp_connections SET scope='personal' WHERE principal_id<>?", accountId);
  }

  /** Rewrites allow-list transports stored before tool policies; runs at construction and is idempotent. */
  migrateLegacyComposioTransports(): void {
    for (const row of this.ctx.storage.sql.exec<{ connection_id: string; transport_json: string }>(
      `SELECT connection_id,transport_json FROM mcp_connections
       WHERE json_extract(transport_json,'$.type')='composio' AND json_extract(transport_json,'$.toolPolicy') IS NULL`,
    ).toArray()) {
      const { allowedTools, ...transport } = legacyComposioTransportSchema.parse(JSON.parse(row.transport_json));
      const migrated: McpComposioTransport = mcpComposioTransportSchema.parse({ ...transport, toolPolicy: migratedToolPolicy(allowedTools) });
      this.ctx.storage.sql.exec('UPDATE mcp_connections SET transport_json=? WHERE connection_id=?', JSON.stringify(migrated), row.connection_id);
    }
  }

  /** `principalId`'s connections of `scope`. */
  list(principalId: string, scope: McpConnectionScope): McpConnection[] {
    return this.ctx.storage.sql.exec<ConnectionRow>(
      'SELECT * FROM mcp_connections WHERE principal_id=? AND scope=? ORDER BY label,connection_id',
      principalId,
      scope,
    ).toArray().map(connection);
  }

  get(principalId: string, connectionId: string): McpConnection | null {
    const row = this.ctx.storage.sql.exec<ConnectionRow>(
      'SELECT * FROM mcp_connections WHERE principal_id=? AND connection_id=?',
      principalId,
      connectionId,
    ).toArray()[0];
    return row ? connection(row) : null;
  }

  create(principalId: string, scope: McpConnectionScope, candidate: McpConnectionDraft): McpConnection {
    const draft = validateDraft(candidate);
    if (this.get(principalId, draft.id)) throw new McpConnectionRevisionConflictError(draft.id, 0, 1);
    const now = new Date().toISOString();
    const status: McpConnectionStatus = draft.enabled ? 'offline' : 'disabled';
    this.ctx.storage.sql.exec(
      `INSERT INTO mcp_connections(${CONNECTION_COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      draft.id,
      principalId,
      draft.label,
      draft.enabled ? 1 : 0,
      JSON.stringify(draft.target),
      JSON.stringify(draft.transport),
      draft.timeoutMs,
      status,
      draft.enabled ? 'Not yet connected' : null,
      draft.enabled ? now : null,
      null,
      null,
      1,
      now,
      now,
      scope,
    );
    return this.get(principalId, draft.id)!;
  }

  /** `groups`: the kinds of its tools agents may use, as whoever connects it chose. */
  createComposio(
    principalId: string,
    scope: McpConnectionScope,
    input: { id: string; label: string; toolkit: string; connectedAccountId: string; state: string; expiresAt: string; groups?: ComposioToolPolicy['groups'] },
  ): McpConnection {
    const transport: McpComposioTransport = mcpComposioTransportSchema.parse({
      type: 'composio',
      toolkit: input.toolkit,
      connectedAccountId: input.connectedAccountId,
      toolPolicy: { groups: input.groups ?? DEFAULT_COMPOSIO_TOOL_GROUPS, allow: [], deny: [] },
    });
    if (!input.id || !input.label.trim()) throw new McpConnectionValidationError('connection', 'Composio plugin id and label are required');
    if (this.get(principalId, input.id)) throw new McpConnectionRevisionConflictError(input.id, 0, 1);
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `INSERT INTO mcp_connections(${CONNECTION_COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      input.id,
      principalId,
      input.label.trim(),
      1,
      JSON.stringify({ kind: 'cloud' }),
      JSON.stringify(transport),
      30_000,
      'connecting',
      'Finish authentication in the browser',
      now,
      null,
      null,
      1,
      now,
      now,
      scope,
    );
    this.ctx.storage.sql.exec(
      'INSERT INTO composio_authorizations(state,principal_id,connection_id,expires_at) VALUES(?,?,?,?)',
      input.state,
      principalId,
      input.id,
      input.expiresAt,
    );
    return this.get(principalId, input.id)!;
  }

  /** Records a reconnect's pending account; the connection keeps its current account until the callback completes it. */
  startComposioReconnect(
    principalId: string,
    input: { connectionId: string; connectedAccountId: string; state: string; expiresAt: string },
  ): McpConnection {
    const current = this.get(principalId, input.connectionId);
    if (!current) throw new McpConnectionNotFoundError(input.connectionId);
    if (current.transport.type !== 'composio') throw new McpConnectionValidationError('connectionId', 'Connection is not a Composio plugin');
    this.ctx.storage.sql.exec(
      'INSERT INTO composio_authorizations(state,principal_id,connection_id,expires_at,connected_account_id) VALUES(?,?,?,?,?)',
      input.state,
      principalId,
      input.connectionId,
      input.expiresAt,
      input.connectedAccountId,
    );
    return current;
  }

  consumeComposioAuthorization(principalId: string, state: string): ComposioAuthorizationGrant {
    const row = this.ctx.storage.sql.exec<ComposioAuthorizationRow>(
      'SELECT * FROM composio_authorizations WHERE state=? AND principal_id=?',
      state,
      principalId,
    ).toArray()[0];
    if (!row || row.consumed_at || Date.parse(row.expires_at) <= Date.now()) {
      throw new McpConnectionValidationError('state', 'Composio authorization is invalid, expired, or already used');
    }
    this.ctx.storage.sql.exec(
      'UPDATE composio_authorizations SET consumed_at=? WHERE state=? AND principal_id=? AND consumed_at IS NULL',
      new Date().toISOString(),
      state,
      principalId,
    );
    const current = this.get(principalId, row.connection_id);
    if (!current) throw new McpConnectionNotFoundError(row.connection_id);
    if (current.transport.type !== 'composio') throw new McpConnectionValidationError('connectionId', 'Connection is not a Composio plugin');
    if (row.connected_account_id === null || row.connected_account_id === current.transport.connectedAccountId) {
      return { connectionId: current.id, connectedAccountId: current.transport.connectedAccountId, replaces: null };
    }
    return { connectionId: current.id, connectedAccountId: row.connected_account_id, replaces: current.transport.connectedAccountId };
  }

  /** Completes a reconnect: the connection uses the newly active account from here on. */
  replaceComposioAccount(principalId: string, connectionId: string, connectedAccountId: string): McpConnection {
    const current = this.get(principalId, connectionId);
    if (!current) throw new McpConnectionNotFoundError(connectionId);
    if (current.transport.type !== 'composio') throw new McpConnectionValidationError('connectionId', 'Connection is not a Composio plugin');
    const transport = mcpComposioTransportSchema.parse({ ...current.transport, connectedAccountId });
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `UPDATE mcp_connections SET transport_json=?,status='ready',status_message=NULL,status_checked_at=?,revision=revision+1,updated_at=?
       WHERE principal_id=? AND connection_id=?`,
      JSON.stringify(transport),
      now,
      now,
      principalId,
      connectionId,
    );
    return this.savedOver(current);
  }

  updateComposioStatus(
    principalId: string,
    connectionId: string,
    status: Extract<McpConnectionStatus, 'connecting' | 'ready' | 'failed' | 'expired'>,
    message: string | null,
  ): McpConnection {
    const current = this.get(principalId, connectionId);
    if (!current) throw new McpConnectionNotFoundError(connectionId);
    if (current.transport.type !== 'composio') throw new McpConnectionValidationError('connectionId', 'Connection is not a Composio plugin');
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `UPDATE mcp_connections SET status=?,status_message=?,status_checked_at=?,revision=revision+1,updated_at=?
       WHERE principal_id=? AND connection_id=?`,
      status,
      safeAuditMessage(message),
      now,
      now,
      principalId,
      connectionId,
    );
    return this.savedOver(current);
  }

  updateComposioTools(principalId: string, connectionId: string, expectedRevision: number, toolPolicy: ComposioToolPolicy): McpConnection {
    const current = this.get(principalId, connectionId);
    if (!current) throw new McpConnectionNotFoundError(connectionId);
    if (current.revision !== expectedRevision) {
      throw new McpConnectionRevisionConflictError(connectionId, expectedRevision, current.revision);
    }
    if (current.transport.type !== 'composio') throw new McpConnectionValidationError('connectionId', 'Connection is not a Composio plugin');
    const transport = mcpComposioTransportSchema.parse({ ...current.transport, toolPolicy });
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      'UPDATE mcp_connections SET transport_json=?,revision=revision+1,updated_at=? WHERE principal_id=? AND connection_id=? AND revision=?',
      JSON.stringify(transport),
      now,
      principalId,
      connectionId,
      expectedRevision,
    );
    return this.get(principalId, connectionId)!;
  }

  /** Turns a connection of any kind off for every project, or on again where it was. What it signs in with is kept. */
  setEnabled(principalId: string, connectionId: string, expectedRevision: number, enabled: boolean): McpConnection {
    const current = this.get(principalId, connectionId);
    if (!current) throw new McpConnectionNotFoundError(connectionId);
    if (current.revision !== expectedRevision) throw new McpConnectionRevisionConflictError(connectionId, expectedRevision, current.revision);
    // One turned off by `update` lost its status; it is not known again until it is used.
    const [status, message] = enabled && current.status === 'disabled' ? ['offline', 'Not yet connected'] : [current.status, current.statusMessage];
    this.ctx.storage.sql.exec('UPDATE mcp_connections SET enabled=?,status=?,status_message=?,revision=revision+1,updated_at=? WHERE principal_id=? AND connection_id=?', enabled ? 1 : 0, status, message, new Date().toISOString(), principalId, connectionId);
    return this.savedOver(current);
  }

  update(principalId: string, connectionId: string, expectedRevision: number, candidate: McpConnectionDraft): McpConnection {
    const draft = validateDraft(candidate);
    if (draft.id !== connectionId) throw new McpConnectionValidationError('id', 'MCP connection id cannot be changed');
    const current = this.get(principalId, connectionId);
    if (!current) throw new McpConnectionNotFoundError(connectionId);
    if (current.revision !== expectedRevision) {
      throw new McpConnectionRevisionConflictError(connectionId, expectedRevision, current.revision);
    }
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `UPDATE mcp_connections SET label=?,enabled=?,target_json=?,transport_json=?,timeout_ms=?,
       status=?,status_message=?,status_checked_at=?,server_fingerprint=NULL,server_version=NULL,
       revision=revision+1,updated_at=? WHERE principal_id=? AND connection_id=? AND revision=?`,
      draft.label,
      draft.enabled ? 1 : 0,
      JSON.stringify(draft.target),
      JSON.stringify(draft.transport),
      draft.timeoutMs,
      draft.enabled ? 'offline' : 'disabled',
      draft.enabled ? 'Configuration changed; reconnect required' : null,
      draft.enabled ? now : null,
      now,
      principalId,
      connectionId,
      expectedRevision,
    );
    return this.savedOver(current);
  }

  /** The person's own connections their assistant does not use (`assistant-plugins.ts`). */
  keptFromAssistant(): string[] {
    return this.ctx.storage.sql.exec<{ connection_id: string }>('SELECT connection_id FROM kept_from_assistant ORDER BY connection_id').toArray().map(({ connection_id }) => connection_id);
  }
  letAssistantUse(principalId: string, connectionId: string, on: boolean): string[] {
    if (this.get(principalId, connectionId)?.scope !== 'personal') throw new McpConnectionNotFoundError(connectionId);
    if (on) this.ctx.storage.sql.exec('DELETE FROM kept_from_assistant WHERE connection_id=?', connectionId);
    else this.ctx.storage.sql.exec('INSERT OR IGNORE INTO kept_from_assistant(connection_id) VALUES(?)', connectionId);
    return this.keptFromAssistant();
  }

  delete(principalId: string, connectionId: string, expectedRevision: number): boolean {
    const current = this.get(principalId, connectionId);
    if (!current) throw new McpConnectionNotFoundError(connectionId);
    if (current.revision !== expectedRevision) {
      throw new McpConnectionRevisionConflictError(connectionId, expectedRevision, current.revision);
    }
    this.ctx.storage.sql.exec(
      'DELETE FROM mcp_connections WHERE principal_id=? AND connection_id=? AND revision=?',
      principalId,
      connectionId,
      expectedRevision,
    );
    this.ctx.storage.sql.exec('DELETE FROM kept_from_assistant WHERE connection_id=?', connectionId);
    if (waitsForSignIn(current)) this.ctx.waitUntil(needsYouChanged(this.env));
    return true;
  }

  recordStatus(input: {
    principalId: string;
    connectionId: string;
    observedRevision: number;
    status: McpConnectionStatus;
    message?: string | null;
    serverFingerprint?: string | null;
    serverVersion?: string | null;
  }): McpConnection {
    const current = this.get(input.principalId, input.connectionId);
    if (!current) throw new McpConnectionNotFoundError(input.connectionId);
    if (current.revision !== input.observedRevision) {
      throw new McpConnectionRevisionConflictError(input.connectionId, input.observedRevision, current.revision);
    }
    const now = new Date().toISOString();
    const status = mcpConnectionStatusSchema.parse(input.status);
    this.ctx.storage.sql.exec(
      `UPDATE mcp_connections SET status=?,status_message=?,status_checked_at=?,server_fingerprint=?,server_version=?,
       revision=revision+1,updated_at=? WHERE principal_id=? AND connection_id=? AND revision=?`,
      current.enabled ? status : 'disabled',
      safeAuditMessage(input.message),
      now,
      input.serverFingerprint?.slice(0, 512) ?? null,
      input.serverVersion?.slice(0, 256) ?? null,
      now,
      input.principalId,
      input.connectionId,
      input.observedRevision,
    );
    return this.savedOver(current);
  }

  /** The connection as it is saved now. Open pages hear when it starts or stops waiting for a sign-in since `before`. */
  private savedOver(before: McpConnection): McpConnection {
    const saved = this.get(before.principalId, before.id);
    if (!saved) throw new McpConnectionNotFoundError(before.id);
    if (waitsForSignIn(before) !== waitsForSignIn(saved)) this.ctx.waitUntil(needsYouChanged(this.env));
    return saved;
  }

  /** What a connection signed in with was taken back: it waits for a new sign-in, and one in progress comes to nothing. Or
   * it is turned `off`, where there is no sign-in to ask for. Written over any revision: a status an agent's call saves
   * meanwhile changes nothing about it. */
  takeBack(principalId: string, connectionId: string, how: 'sign-in' | 'off'): void {
    const current = this.get(principalId, connectionId);
    if (!current) return;
    const [enabled, status, message] = how === 'off' ? [0, current.status, current.statusMessage] : [current.enabled ? 1 : 0, 'sign-in-required', 'Sign in to connect'];
    this.ctx.storage.sql.exec('UPDATE mcp_connections SET enabled=?,status=?,status_message=?,revision=revision+1,updated_at=? WHERE principal_id=? AND connection_id=?', enabled, status, message, new Date().toISOString(), principalId, connectionId);
    this.ctx.storage.sql.exec('DELETE FROM composio_authorizations WHERE principal_id=? AND connection_id=? AND consumed_at IS NULL', principalId, connectionId);
    this.savedOver(current);
  }

  /** Keeps the tools a connection's server last listed (`mcp_discover`'s listing), so they stay listed while the
   * machine hosting it is offline. Changes no revision: it is an observation, as a status is. */
  recordTools(principalId: string, connectionId: string, tools: unknown): void {
    this.ctx.storage.sql.exec('UPDATE mcp_connections SET tools_json=?,tools_checked_at=? WHERE principal_id=? AND connection_id=?',
      JSON.stringify(tools), new Date().toISOString(), principalId, connectionId);
  }

  /** The tools a connection's server last listed (`recordTools`); null before any listing. */
  listedTools(principalId: string, connectionId: string): unknown {
    const row = this.ctx.storage.sql.exec<{ tools_json: string | null }>('SELECT tools_json FROM mcp_connections WHERE principal_id=? AND connection_id=?', principalId, connectionId).toArray()[0];
    return row?.tools_json ? JSON.parse(row.tools_json) : null;
  }

  appendAudit(candidate: Omit<McpAuditEvent, 'id' | 'createdAt'>): McpAuditEvent {
    const parsed = mcpAuditEventSchema.omit({ id: true, createdAt: true }).parse(candidate);
    const event: McpAuditEvent = {
      ...parsed,
      id: crypto.randomUUID(),
      message: safeAuditMessage(parsed.message),
      createdAt: new Date().toISOString(),
    };
    this.ctx.storage.sql.exec(
      'INSERT INTO mcp_audit_events VALUES(?,?,?,?,?,?,?,?,?,?)',
      event.id,
      event.principalId,
      event.projectId,
      event.connectionId,
      event.machineId,
      event.type,
      event.toolName,
      event.outcome,
      event.message,
      event.createdAt,
    );
    return event;
  }

  listAudit(principalId: string, after: string | null, limit = 200): McpAuditEvent[] {
    const boundedLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    // Every created_at is a non-empty timestamp, so '' pages from the start while keeping one seekable range.
    return this.ctx.storage.sql.exec<AuditRow>(
      `SELECT * FROM mcp_audit_events WHERE principal_id=? AND created_at>?
       ORDER BY created_at,event_id LIMIT ?`,
      principalId,
      after ?? '',
      boundedLimit,
    ).toArray().map(auditEvent);
  }

  /** Holds a test of a server not yet saved (`mcp.connections.test`) for machine `machineId` to claim by `callId`. */
  queueTest(callId: string, machineId: string, call: RuntimeMcpTestCall): void {
    this.ctx.storage.sql.exec('INSERT INTO mcp_connection_tests(call_id,machine_id,call_json) VALUES(?,?,?)', callId, machineId, JSON.stringify(RuntimeMcpTestCallSchema.parse(call)));
  }

  /** The test `callId`, once, to the machine it was queued for (`runtime.mcp.test`); null when it isn't that machine's,
   * was claimed already, or is over. */
  claimTest(callId: string, machineId: string): RuntimeMcpTestCall | null {
    const row = this.ctx.storage.sql.exec<{ call_json: string }>('DELETE FROM mcp_connection_tests WHERE call_id=? AND machine_id=? RETURNING call_json', callId, machineId).toArray()[0];
    return row ? RuntimeMcpTestCallSchema.parse(JSON.parse(row.call_json)) : null;
  }

  /** Ends test `callId`, claimed or not. */
  dropTest(callId: string): void {
    this.ctx.storage.sql.exec('DELETE FROM mcp_connection_tests WHERE call_id=?', callId);
  }
}
