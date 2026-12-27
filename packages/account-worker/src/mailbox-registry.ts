// Account-scoped Durable Object holding:
//   1. Default-deny Contacts allowlists (account-wide & per-project)
//   2. Active & tombstoned workspace email addresses (<localPart>@<domain>)
// One O(1) lookup resolves every inbound recipient and checks allowlists before touching any WorkspaceMailboxDO.
import {
  bareEmailAddress, matchesContactRule, MAX_ADDRESSES_PER_WORKSPACE, normalizeContactPattern,
  parseSubaddressedEmail, type MailAddress, type MailContactRule, type MailDirection, type MailScope,
} from '@gitspace/protocol/mail-contract';
import { BudgetedDurableObject } from './storage-quarantine.js';

interface ContactRow extends Record<string, SqlStorageValue> {
  id: string;
  scope: string;
  project_id: string;
  pattern: string;
  label: string;
  direction: string;
  require_auth: number;
  created_at: string;
  created_by: string | null;
}

interface AddressRow extends Record<string, SqlStorageValue> {
  id: string;
  project_id: string;
  workspace_id: string;
  local_part: string;
  address: string;
  label: string;
  state: string;
  created_at: string;
  closed_at: string | null;
}

const toContact = (row: ContactRow): MailContactRule => ({
  id: row.id,
  scope: row.scope as MailScope,
  projectId: row.project_id || null,
  pattern: row.pattern,
  label: row.label,
  direction: row.direction as MailDirection,
  requireAuth: row.require_auth !== 0,
  createdAt: row.created_at,
  createdBy: row.created_by,
});

const toAddress = (row: AddressRow): MailAddress => ({
  id: row.id,
  projectId: row.project_id,
  workspaceId: row.workspace_id,
  localPart: row.local_part,
  address: row.address,
  label: row.label,
  state: row.state === 'closed' ? 'closed' : 'active',
  createdAt: row.created_at,
  closedAt: row.closed_at,
});

const slug = (input: string, maxLen: number) =>
  input.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, maxLen) || 'ws';

export type InboundResolution =
  | { status: 'unknown' }
  | { status: 'closed'; address: MailAddress }
  | { status: 'blocked'; address: MailAddress; tag: string | null; reason: string }
  | { status: 'deliver'; address: MailAddress; tag: string | null; matchedContact: MailContactRule };

export type OutboundCheckResult =
  | { ok: true; from: MailAddress }
  | { ok: false; code: 'no_from_address' | 'recipient_blocked'; message: string; blocked: string[] };

export class MailboxRegistryDO extends BudgetedDurableObject {
  private ready = false;

  private ensureSchema(): void {
    if (this.ready) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS mail_contacts (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        project_id TEXT NOT NULL DEFAULT '',
        pattern TEXT NOT NULL,
        label TEXT NOT NULL,
        direction TEXT NOT NULL,
        require_auth INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        created_by TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS mail_contacts_unique ON mail_contacts(scope, project_id, pattern);
      CREATE TABLE IF NOT EXISTS mail_addresses (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        local_part TEXT NOT NULL UNIQUE,
        address TEXT NOT NULL,
        label TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        closed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS mail_addresses_ws ON mail_addresses(project_id, workspace_id, state);
    `);
    this.ready = true;
  }

  private rows<T extends Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]): T[] {
    this.ensureSchema();
    return this.ctx.storage.sql.exec<T>(query, ...args).toArray();
  }

  async listContacts(projectId?: string | null): Promise<{ account: MailContactRule[]; project: MailContactRule[] }> {
    const account = this.rows<ContactRow>(
      "SELECT * FROM mail_contacts WHERE scope='account' ORDER BY pattern ASC",
    ).map(toContact);
    const project = projectId
      ? this.rows<ContactRow>(
          "SELECT * FROM mail_contacts WHERE scope='project' AND project_id=? ORDER BY pattern ASC",
          projectId,
        ).map(toContact)
      : [];
    return { account, project };
  }

  async upsertContact(input: {
    id?: string;
    scope: MailScope;
    projectId?: string | null;
    pattern: string;
    label: string;
    direction: MailDirection;
    requireAuth?: boolean;
    createdBy?: string | null;
  }): Promise<MailContactRule> {
    this.ensureSchema();
    const scope = input.scope;
    const projectKey = scope === 'project' ? (input.projectId ?? '') : '';
    if (scope === 'project' && !projectKey) throw new Error('Project contacts require projectId');
    const pattern = normalizeContactPattern(input.pattern);
    const label = input.label.trim().slice(0, 120) || pattern;
    const requireAuth = input.requireAuth === false ? 0 : 1;
    const now = new Date().toISOString();

    const existing = input.id
      ? this.rows<ContactRow>('SELECT * FROM mail_contacts WHERE id=? AND scope=? AND project_id=?', input.id, scope, projectKey)[0]
      : this.rows<ContactRow>('SELECT * FROM mail_contacts WHERE scope=? AND project_id=? AND pattern=?', scope, projectKey, pattern)[0];

    if (existing) {
      this.ctx.storage.sql.exec(
        'UPDATE mail_contacts SET pattern=?, label=?, direction=?, require_auth=? WHERE id=?',
        pattern, label, input.direction, requireAuth, existing.id,
      );
      return toContact(this.rows<ContactRow>('SELECT * FROM mail_contacts WHERE id=?', existing.id)[0]!);
    }

    const id = input.id ?? `mc_${crypto.randomUUID().slice(0, 12)}`;
    this.ctx.storage.sql.exec(
      'INSERT INTO mail_contacts (id, scope, project_id, pattern, label, direction, require_auth, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, scope, projectKey, pattern, label, input.direction, requireAuth, now, input.createdBy ?? null,
    );
    return toContact(this.rows<ContactRow>('SELECT * FROM mail_contacts WHERE id=?', id)[0]!);
  }

  async removeContact(scope: MailScope, projectId: string | null | undefined, id: string): Promise<boolean> {
    this.ensureSchema();
    const projectKey = scope === 'project' ? (projectId ?? '') : '';
    const before = this.rows<ContactRow>('SELECT id FROM mail_contacts WHERE id=? AND scope=? AND project_id=?', id, scope, projectKey);
    if (!before.length) return false;
    this.ctx.storage.sql.exec('DELETE FROM mail_contacts WHERE id=? AND scope=? AND project_id=?', id, scope, projectKey);
    return true;
  }

  async listAddresses(projectId: string, workspaceId: string): Promise<MailAddress[]> {
    return this.rows<AddressRow>(
      'SELECT * FROM mail_addresses WHERE project_id=? AND workspace_id=? ORDER BY created_at ASC',
      projectId, workspaceId,
    ).map(toAddress);
  }

  async createAddress(input: {
    projectId: string;
    workspaceId: string;
    domain: string;
    /** Ends the part before the `@` where teams share a mail domain (`mailTeamOf`). */
    team?: string | null;
    label?: string;
  }): Promise<MailAddress> {
    this.ensureSchema();
    const existing = await this.listAddresses(input.projectId, input.workspaceId);
    const active = existing.filter((a) => a.state === 'active');
    if (active.length >= MAX_ADDRESSES_PER_WORKSPACE) {
      throw new Error(`Workspace already has the maximum of ${MAX_ADDRESSES_PER_WORKSPACE} active email addresses`);
    }

    const domain = input.domain.trim().toLowerCase();
    const cleanLabel = input.label?.trim() ? slug(input.label.trim(), 24) : (active.length === 0 ? 'primary' : `alt${active.length + 1}`);
    const wsPrefix = slug(input.workspaceId, 20);
    const suffix = crypto.randomUUID().slice(0, 4);
    const teamPart = input.team ? `.${input.team}` : '';
    // At most 64 characters stand before the `@`, five of them for a second suffix.
    const localBase = (cleanLabel === 'primary' ? `${wsPrefix}-${suffix}` : `${wsPrefix}-${suffix}-${cleanLabel}`).slice(0, 59 - teamPart.length).replace(/-$/u, '');

    let localPart = `${localBase}${teamPart}`;
    for (let attempt = 0; attempt < 5; attempt++) {
      const taken = this.rows<AddressRow>('SELECT id FROM mail_addresses WHERE local_part=?', localPart);
      if (taken.length === 0) break;
      localPart = `${localBase}-${crypto.randomUUID().slice(0, 4)}${teamPart}`;
    }

    const id = `ma_${crypto.randomUUID().slice(0, 12)}`;
    const address = `${localPart}@${domain}`;
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      "INSERT INTO mail_addresses (id, project_id, workspace_id, local_part, address, label, state, created_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, NULL)",
      id, input.projectId, input.workspaceId, localPart, address, cleanLabel, now,
    );
    return toAddress(this.rows<AddressRow>('SELECT * FROM mail_addresses WHERE id=?', id)[0]!);
  }

  async closeAddress(projectId: string, workspaceId: string, addressId: string): Promise<boolean> {
    this.ensureSchema();
    const rows = this.rows<AddressRow>(
      "SELECT id FROM mail_addresses WHERE id=? AND project_id=? AND workspace_id=? AND state='active'",
      addressId, projectId, workspaceId,
    );
    if (!rows.length) return false;
    this.ctx.storage.sql.exec(
      "UPDATE mail_addresses SET state='closed', closed_at=? WHERE id=?",
      new Date().toISOString(), addressId,
    );
    return true;
  }

  /** Immediately close every active address for an archived or deleted workspace (local_part remains tombstoned). */
  async closeWorkspace(projectId: string, workspaceId: string): Promise<number> {
    this.ensureSchema();
    const active = this.rows<AddressRow>(
      "SELECT id FROM mail_addresses WHERE project_id=? AND workspace_id=? AND state='active'",
      projectId, workspaceId,
    );
    if (!active.length) return 0;
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      "UPDATE mail_addresses SET state='closed', closed_at=? WHERE project_id=? AND workspace_id=? AND state='active'",
      now, projectId, workspaceId,
    );
    return active.length;
  }

  /** Resolve an inbound email recipient and enforce the team's and the project's contacts and the sender's proof. */
  async resolveInbound(input: {
    to: string;
    from: string;
    authenticated: boolean;
    authSummary: string;
  }): Promise<InboundResolution> {
    const parsed = parseSubaddressedEmail(input.to);
    if (!parsed) return { status: 'unknown' };
    const addrRow = this.rows<AddressRow>('SELECT * FROM mail_addresses WHERE local_part=?', parsed.baseLocal)[0];
    if (!addrRow) return { status: 'unknown' };
    const address = toAddress(addrRow);
    if (address.state !== 'active') return { status: 'closed', address };

    const { account, project } = await this.listContacts(address.projectId);
    const merged = [...account, ...project];
    const sender = bareEmailAddress(input.from);
    const matched = merged.find((rule) => matchesContactRule(sender, rule, 'receive'));
    if (!matched) {
      return {
        status: 'blocked',
        address,
        tag: parsed.tag ? parsed.tag.toLowerCase() : null,
        reason: 'The sender is not in the team’s or the project’s contacts',
      };
    }
    if (matched.requireAuth && !input.authenticated) {
      return {
        status: 'blocked',
        address,
        tag: parsed.tag ? parsed.tag.toLowerCase() : null,
        reason: `Inbound SPF/DKIM verification required by ${matched.pattern} (${input.authSummary})`,
      };
    }
    return {
      status: 'deliver',
      address,
      tag: parsed.tag ? `+${parsed.tag}` : null,
      matchedContact: matched,
    };
  }

  /** Verify `from` belongs to the workspace and EVERY recipient matches an allowlisted send/both Contact. */
  async checkOutbound(input: {
    projectId: string;
    workspaceId: string;
    from?: string;
    recipients: readonly string[];
  }): Promise<OutboundCheckResult> {
    const addresses = (await this.listAddresses(input.projectId, input.workspaceId)).filter((a) => a.state === 'active');
    const requestedFrom = input.from ? bareEmailAddress(input.from) : null;
    const from = requestedFrom
      ? addresses.find((a) => a.address === requestedFrom)
      : addresses[0];
    if (!from) {
      return {
        ok: false,
        code: 'no_from_address',
        message: requestedFrom
          ? `Address ${requestedFrom} is not an active mailbox of this workspace`
          : 'This workspace has no active mailbox address; create one first',
        blocked: [],
      };
    }
    const { account, project } = await this.listContacts(input.projectId);
    const merged = [...account, ...project];
    const blocked: string[] = [];
    for (const rcpt of input.recipients) {
      const bare = bareEmailAddress(rcpt);
      if (!merged.some((rule) => matchesContactRule(bare, rule, 'send'))) blocked.push(bare);
    }
    if (blocked.length > 0) {
      return {
        ok: false,
        code: 'recipient_blocked',
        message: `Not in the team’s or the project’s contacts for sending: ${blocked.join(', ')}`,
        blocked,
      };
    }
    return { ok: true, from };
  }
}
