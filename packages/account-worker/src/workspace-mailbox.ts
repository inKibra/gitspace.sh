// Per-workspace Durable Object for Workspace Mailboxes (completely isolated from SpaceAuthorityDO so inbound mail
// never bloats or resets the agent's hot conversation DO).
// Holds bounded SQLite rows (500 messages rolling FIFO, 100 blocked-sender metadata entries), in-memory waiters for
// instant `space_mail(op: "wait")` wakeups, and R2 pointers for raw .eml & binary attachments with immediate archive GC.
import {
  extractVerificationHints, MAX_BLOCKED_PER_WORKSPACE, MAX_INLINE_BODY_CHARS, MAX_MESSAGES_PER_WORKSPACE,
  MAX_SEND_PER_HOUR, type MailAttachment, type MailBlockedEntry, type MailFolder, type MailMessageDetail,
  type MailMessageSummary,
} from '@gitspace/protocol/mail-contract';
import { BudgetedDurableObject } from './storage-quarantine.js';

interface StoredAttachment extends MailAttachment {
  r2Key: string;
}

interface MessageRow extends Record<string, SqlStorageValue> {
  id: string;
  provider_message_id: string;
  folder: string;
  address_id: string;
  tag: string | null;
  from_addr: string;
  from_name: string;
  to_addr: string;
  cc_json: string;
  subject: string;
  snippet: string;
  auth_summary: string;
  auth_detail: string | null;
  text_body: string | null;
  html_body: string | null;
  headers_json: string;
  raw_r2_key: string | null;
  extracted_codes_json: string;
  extracted_links_json: string;
  attachments_json: string;
  unread: number;
  received_at: string;
}

interface BlockedRow extends Record<string, SqlStorageValue> {
  id: string;
  address_id: string | null;
  from_addr: string;
  to_addr: string;
  auth_summary: string;
  reason: string;
  received_at: string;
}

export interface WaitFilter {
  addressId?: string;
  address?: string;
  tag?: string;
  from?: string;
  subject?: string;
  since?: string;
}

interface ActiveWaiter {
  filter: WaitFilter;
  resolve: (result: { matched: MailMessageSummary | null; blocked: MailBlockedEntry[] }) => void;
  blockedSeen: MailBlockedEntry[];
}

const stripSaved = (a: StoredAttachment): MailAttachment => ({
  id: a.id,
  filename: a.filename,
  mimeType: a.mimeType,
  size: a.size,
  contentId: a.contentId,
  savedDriveUrl: a.savedDriveUrl,
});

const parseJson = <T>(raw: string | null, fallback: T): T => {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
};

const toSummary = (row: MessageRow): MailMessageSummary => ({
  id: row.id,
  folder: (row.folder === 'sent' ? 'sent' : 'inbox') as MailFolder,
  addressId: row.address_id,
  tag: row.tag,
  from: row.from_addr,
  fromName: row.from_name,
  to: row.to_addr,
  subject: row.subject,
  snippet: row.snippet,
  authSummary: row.auth_summary,
  receivedAt: row.received_at,
  unread: row.unread !== 0,
  attachments: parseJson<StoredAttachment[]>(row.attachments_json, []).map(stripSaved),
});

const toBlocked = (row: BlockedRow): MailBlockedEntry => ({
  id: row.id,
  addressId: row.address_id,
  from: row.from_addr,
  to: row.to_addr,
  authSummary: row.auth_summary,
  reason: row.reason,
  receivedAt: row.received_at,
});

const normalizeTag = (tag: string | null | undefined): string | null => {
  if (!tag) return null;
  const clean = tag.trim().toLowerCase().replace(/^\++/u, '');
  return clean || null;
};

function matchesWaitFilter(summary: MailMessageSummary, filter: WaitFilter): boolean {
  if (summary.folder !== 'inbox') return false;
  if (filter.addressId && summary.addressId !== filter.addressId) return false;
  if (filter.address && summary.to.toLowerCase() !== filter.address.trim().toLowerCase()) return false;
  const wantTag = normalizeTag(filter.tag);
  if (wantTag && (summary.tag?.toLowerCase() ?? null) !== wantTag) return false;
  if (filter.from && !summary.from.toLowerCase().includes(filter.from.trim().toLowerCase())) return false;
  if (filter.subject && !summary.subject.toLowerCase().includes(filter.subject.trim().toLowerCase())) return false;
  if (filter.since && Date.parse(summary.receivedAt) < Date.parse(filter.since)) return false;
  return true;
}

export class WorkspaceMailboxDO extends BudgetedDurableObject {
  private ready = false;
  private waiters = new Set<ActiveWaiter>();

  private ensureSchema(): void {
    if (this.ready) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS mail_messages (
        id TEXT PRIMARY KEY,
        provider_message_id TEXT NOT NULL DEFAULT '',
        folder TEXT NOT NULL,
        address_id TEXT NOT NULL,
        tag TEXT,
        from_addr TEXT NOT NULL,
        from_name TEXT NOT NULL,
        to_addr TEXT NOT NULL,
        cc_json TEXT NOT NULL DEFAULT '[]',
        subject TEXT NOT NULL,
        snippet TEXT NOT NULL,
        auth_summary TEXT NOT NULL,
        auth_detail TEXT,
        text_body TEXT,
        html_body TEXT,
        headers_json TEXT NOT NULL DEFAULT '{}',
        raw_r2_key TEXT,
        extracted_codes_json TEXT NOT NULL DEFAULT '[]',
        extracted_links_json TEXT NOT NULL DEFAULT '[]',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        unread INTEGER NOT NULL DEFAULT 1,
        received_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mail_messages_folder_at ON mail_messages(folder, received_at DESC);
      CREATE INDEX IF NOT EXISTS mail_messages_dedup ON mail_messages(address_id, provider_message_id);
      CREATE TABLE IF NOT EXISTS mail_blocked (
        id TEXT PRIMARY KEY,
        address_id TEXT,
        from_addr TEXT NOT NULL,
        to_addr TEXT NOT NULL,
        auth_summary TEXT NOT NULL,
        reason TEXT NOT NULL,
        received_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mail_blocked_at ON mail_blocked(received_at DESC);
      CREATE TABLE IF NOT EXISTS mail_send_log (
        id TEXT PRIMARY KEY,
        sent_at INTEGER NOT NULL
      );
    `);
    this.ready = true;
  }

  private rows<T extends Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]): T[] {
    this.ensureSchema();
    return this.ctx.storage.sql.exec<T>(query, ...args).toArray();
  }

  private async deleteR2Keys(keys: readonly string[]): Promise<void> {
    const valid = keys.filter(Boolean);
    if (!valid.length || !this.env.BLOBS) return;
    await Promise.allSettled(valid.map((key) => this.env.BLOBS.delete(key)));
  }

  private async enforceRetention(): Promise<void> {
    const overflow = this.rows<MessageRow>(
      'SELECT * FROM mail_messages ORDER BY received_at DESC LIMIT -1 OFFSET ?',
      MAX_MESSAGES_PER_WORKSPACE,
    );
    if (overflow.length) {
      const keys: string[] = [];
      for (const row of overflow) {
        if (row.raw_r2_key) keys.push(row.raw_r2_key);
        for (const att of parseJson<StoredAttachment[]>(row.attachments_json, [])) keys.push(att.r2Key);
        this.ctx.storage.sql.exec('DELETE FROM mail_messages WHERE id=?', row.id);
      }
      await this.deleteR2Keys(keys);
    }
    const blockedOverflow = this.rows<BlockedRow>(
      'SELECT id FROM mail_blocked ORDER BY received_at DESC LIMIT -1 OFFSET ?',
      MAX_BLOCKED_PER_WORKSPACE,
    );
    for (const row of blockedOverflow) {
      this.ctx.storage.sql.exec('DELETE FROM mail_blocked WHERE id=?', row.id);
    }
  }

  /** Store a verified inbound or sent email (idempotent on `providerMessageId`) and wake matching `wait` callers. */
  async storeMessage(input: {
    id?: string;
    providerMessageId?: string | null;
    folder: MailFolder;
    addressId: string;
    tag: string | null;
    from: string;
    fromName: string;
    to: string;
    cc?: string[];
    subject: string;
    authSummary: string;
    authDetail?: string | null;
    text: string | null;
    html: string | null;
    headers?: Record<string, string>;
    rawR2Key?: string | null;
    attachments?: StoredAttachment[];
    receivedAt?: string;
  }): Promise<MailMessageSummary> {
    this.ensureSchema();
    const providerId = (input.providerMessageId ?? '').trim();
    if (providerId) {
      const dup = this.rows<MessageRow>(
        'SELECT * FROM mail_messages WHERE address_id=? AND provider_message_id=? LIMIT 1',
        input.addressId, providerId,
      )[0];
      if (dup) return toSummary(dup);
    }

    const id = input.id ?? `msg_${crypto.randomUUID().slice(0, 12)}`;
    const receivedAt = input.receivedAt ?? new Date().toISOString();
    const textBody = input.text ? input.text.slice(0, MAX_INLINE_BODY_CHARS) : null;
    const htmlBody = input.html ? input.html.slice(0, MAX_INLINE_BODY_CHARS) : null;
    const plainForHints = textBody ?? (htmlBody ? htmlBody.replace(/<[^>]+>/gu, ' ') : '');
    const snippet = plainForHints.replace(/\s+/gu, ' ').trim().slice(0, 180);
    const hints = extractVerificationHints(plainForHints);
    const tag = normalizeTag(input.tag);

    this.ctx.storage.sql.exec(
      `INSERT INTO mail_messages (
        id, provider_message_id, folder, address_id, tag, from_addr, from_name, to_addr, cc_json,
        subject, snippet, auth_summary, auth_detail, text_body, html_body, headers_json, raw_r2_key,
        extracted_codes_json, extracted_links_json, attachments_json, unread, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, providerId, input.folder, input.addressId, tag,
      input.from, input.fromName || input.from, input.to, JSON.stringify(input.cc ?? []),
      input.subject || '(no subject)', snippet, input.authSummary, input.authDetail ?? null,
      textBody, htmlBody, JSON.stringify(input.headers ?? {}), input.rawR2Key ?? null,
      JSON.stringify(hints.codes), JSON.stringify(hints.links),
      JSON.stringify(input.attachments ?? []), input.folder === 'inbox' ? 1 : 0, receivedAt,
    );

    const summary = toSummary(this.rows<MessageRow>('SELECT * FROM mail_messages WHERE id=?', id)[0]!);
    await this.enforceRetention();

    // Wake any live `wait` callers matching this message.
    for (const waiter of [...this.waiters]) {
      if (matchesWaitFilter(summary, waiter.filter)) {
        this.waiters.delete(waiter);
        waiter.resolve({ matched: summary, blocked: waiter.blockedSeen });
      }
    }
    return summary;
  }

  /** Record metadata ONLY for a blocked inbound email (body already dropped before calling). */
  async recordBlocked(input: {
    addressId: string | null;
    from: string;
    to: string;
    authSummary: string;
    reason: string;
    receivedAt?: string;
  }): Promise<MailBlockedEntry> {
    this.ensureSchema();
    const id = `blk_${crypto.randomUUID().slice(0, 12)}`;
    const receivedAt = input.receivedAt ?? new Date().toISOString();
    this.ctx.storage.sql.exec(
      'INSERT INTO mail_blocked (id, address_id, from_addr, to_addr, auth_summary, reason, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, input.addressId, input.from, input.to, input.authSummary, input.reason, receivedAt,
    );
    const entry = toBlocked(this.rows<BlockedRow>('SELECT * FROM mail_blocked WHERE id=?', id)[0]!);
    await this.enforceRetention();
    for (const waiter of this.waiters) {
      if (!waiter.filter.addressId || waiter.filter.addressId === entry.addressId) {
        waiter.blockedSeen.push(entry);
      }
    }
    return entry;
  }

  /** The newest messages every given filter matches. */
  async listMessages(input: {
    folder?: MailFolder;
    addressId?: string;
    /** Whom it was sent to, the whole address. */
    address?: string;
    tag?: string;
    from?: string;
    subject?: string;
    /** In the subject, sender, recipient, tag or snippet. */
    query?: string;
    since?: string;
    limit?: number;
  }): Promise<MailMessageSummary[]> {
    const where: string[] = [];
    const values: string[] = [];
    const match = (sql: string, ...bound: string[]): void => { where.push(sql); values.push(...bound); };
    if (input.folder) match('folder=?', input.folder);
    if (input.addressId) match('address_id=?', input.addressId);
    if (input.address) match('lower(to_addr)=?', input.address.trim().toLowerCase());
    const tag = normalizeTag(input.tag);
    if (tag) match('lower(tag)=?', tag);
    if (input.from?.trim()) match('instr(lower(from_addr),?)>0', input.from.trim().toLowerCase());
    if (input.subject?.trim()) match('instr(lower(subject),?)>0', input.subject.trim().toLowerCase());
    const query = input.query?.trim().toLowerCase();
    if (query) {
      const columns = ['subject', 'from_addr', 'from_name', 'to_addr', "coalesce(tag,'')", 'snippet'];
      match(`(${columns.map((column) => `instr(lower(${column}),?)>0`).join(' OR ')})`, ...columns.map(() => query));
    }
    if (input.since) match('julianday(received_at)>=julianday(?)', input.since);
    return this.rows<MessageRow>(`SELECT * FROM mail_messages ${where.length ? `WHERE ${where.join(' AND ')} ` : ''}ORDER BY received_at DESC LIMIT ?`, ...values, Math.min(Math.max(input.limit ?? 50, 1), 100)).map(toSummary);
  }

  async readMessage(messageId: string, includeRaw = false): Promise<MailMessageDetail | null> {
    const row = this.rows<MessageRow>('SELECT * FROM mail_messages WHERE id=?', messageId)[0];
    if (!row) return null;
    if (row.unread !== 0) {
      this.ctx.storage.sql.exec('UPDATE mail_messages SET unread=0 WHERE id=?', messageId);
    }
    let raw: string | null = null;
    if (includeRaw && row.raw_r2_key && this.env.BLOBS) {
      const obj = await this.env.BLOBS.get(row.raw_r2_key);
      if (obj) raw = (await obj.text()).slice(0, MAX_INLINE_BODY_CHARS);
    }
    return {
      id: row.id,
      folder: (row.folder === 'sent' ? 'sent' : 'inbox') as MailFolder,
      addressId: row.address_id,
      tag: row.tag,
      from: row.from_addr,
      fromName: row.from_name,
      to: row.to_addr,
      cc: parseJson<string[]>(row.cc_json, []),
      subject: row.subject,
      authSummary: row.auth_summary,
      authDetail: row.auth_detail,
      receivedAt: row.received_at,
      unread: false,
      text: row.text_body,
      html: row.html_body,
      raw,
      headers: parseJson<Record<string, string>>(row.headers_json, {}),
      extractedCodes: parseJson<string[]>(row.extracted_codes_json, []),
      extractedLinks: parseJson<string[]>(row.extracted_links_json, []),
      attachments: parseJson<StoredAttachment[]>(row.attachments_json, []).map(stripSaved),
    };
  }

  async getAttachmentMeta(messageId: string, attachmentId: string): Promise<StoredAttachment | null> {
    const row = this.rows<MessageRow>('SELECT attachments_json FROM mail_messages WHERE id=?', messageId)[0];
    if (!row) return null;
    return parseJson<StoredAttachment[]>(row.attachments_json, []).find((a) => a.id === attachmentId) ?? null;
  }

  async markAttachmentSaved(messageId: string, attachmentId: string, driveUrl: string): Promise<void> {
    const row = this.rows<MessageRow>('SELECT attachments_json FROM mail_messages WHERE id=?', messageId)[0];
    if (!row) return;
    const list = parseJson<StoredAttachment[]>(row.attachments_json, []).map((a) =>
      a.id === attachmentId ? { ...a, savedDriveUrl: driveUrl } : a,
    );
    this.ctx.storage.sql.exec('UPDATE mail_messages SET attachments_json=? WHERE id=?', JSON.stringify(list), messageId);
  }

  async listBlocked(addressId?: string, limit = 50): Promise<MailBlockedEntry[]> {
    const cap = Math.min(Math.max(limit, 1), MAX_BLOCKED_PER_WORKSPACE);
    const rows = addressId
      ? this.rows<BlockedRow>('SELECT * FROM mail_blocked WHERE address_id=? ORDER BY received_at DESC LIMIT ?', addressId, cap)
      : this.rows<BlockedRow>('SELECT * FROM mail_blocked ORDER BY received_at DESC LIMIT ?', cap);
    return rows.map(toBlocked);
  }

  async dismissBlocked(id: string): Promise<boolean> {
    const rows = this.rows<BlockedRow>('SELECT id FROM mail_blocked WHERE id=?', id);
    if (!rows.length) return false;
    this.ctx.storage.sql.exec('DELETE FROM mail_blocked WHERE id=?', id);
    return true;
  }

  /** Enforce rolling 1-hour outbound send cap (`MAX_SEND_PER_HOUR`). */
  async consumeSendQuota(): Promise<{ allowed: boolean; remaining: number }> {
    this.ensureSchema();
    const cutoff = Date.now() - 60 * 60 * 1000;
    this.ctx.storage.sql.exec('DELETE FROM mail_send_log WHERE sent_at < ?', cutoff);
    const count = this.rows<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM mail_send_log')[0]?.cnt ?? 0;
    if (count >= MAX_SEND_PER_HOUR) return { allowed: false, remaining: 0 };
    this.ctx.storage.sql.exec('INSERT INTO mail_send_log (id, sent_at) VALUES (?, ?)', crypto.randomUUID(), Date.now());
    return { allowed: true, remaining: MAX_SEND_PER_HOUR - count - 1 };
  }

  /** Wait up to `timeoutMs` for an inbound email matching `filter` (first checks already-arrived messages matching `since`). */
  async waitForMessage(
    filter: WaitFilter,
    timeoutMs = 30_000,
  ): Promise<{ matched: MailMessageSummary | null; blocked: MailBlockedEntry[] }> {
    const [immediate] = await this.listMessages({ ...filter, folder: 'inbox', limit: 1 });
    if (immediate) return { matched: immediate, blocked: [] };

    const bounded = Math.min(Math.max(timeoutMs, 500), 60_000);
    return new Promise((resolve) => {
      const waiter: ActiveWaiter = { filter, resolve, blockedSeen: [] };
      this.waiters.add(waiter);
      setTimeout(() => {
        if (!this.waiters.has(waiter)) return;
        this.waiters.delete(waiter);
        resolve({ matched: null, blocked: waiter.blockedSeen });
      }, bounded);
    });
  }

  /** Immediate GC on workspace archive/delete: delete all R2 raw/attachment objects, then their SQLite rows, which name
   * what a failed try has left to delete. */
  async purgeWorkspace(): Promise<{ messagesRemoved: number; blobsRemoved: number }> {
    this.ensureSchema();
    const all = this.rows<MessageRow>('SELECT id, raw_r2_key, attachments_json FROM mail_messages');
    const keys: string[] = [];
    for (const row of all) {
      if (row.raw_r2_key) keys.push(row.raw_r2_key);
      for (const att of parseJson<StoredAttachment[]>(row.attachments_json, [])) keys.push(att.r2Key);
    }
    for (const waiter of [...this.waiters]) {
      this.waiters.delete(waiter);
      waiter.resolve({ matched: null, blocked: waiter.blockedSeen });
    }
    if (this.env.BLOBS && keys.length) for (let start = 0; start < keys.length; start += 1_000) await this.env.BLOBS.delete(keys.slice(start, start + 1_000));
    for (const { id } of all) this.ctx.storage.sql.exec('DELETE FROM mail_messages WHERE id=?', id);
    this.ctx.storage.sql.exec('DELETE FROM mail_blocked');
    this.ctx.storage.sql.exec('DELETE FROM mail_send_log');
    return { messagesRemoved: all.length, blobsRemoved: keys.length };
  }
}
