// The account audit log (TEAMS-DESIGN §4, §9; Teams step 4): one object per account, named by the account id, holding
// every recorded change for a year. Writers append rows keyed by a `uid`, so a retried append (the vault's outbox,
// a prompt row's retry) adds nothing. Reads are filtered pages newest first, scoped to what the caller may see.
// The RPC layer writes its rows ahead of the call as `pending` and confirms them after (`audit-batch.ts`): a pending
// row is never read as done; one left unconfirmed past `AUDIT_PENDING_UNKNOWN_MS` reads with outcome `unknown`.
import type { AuditFilter } from '@gitspace/protocol/rpc-contract';
import { AUDIT_RETENTION_MS, AuditDetailSchema, isAuditAction, isAuditGroup, type AuditEntry } from '@gitspace/protocol/audit';
import { WorkspacePhaseSchema } from '@gitspace/protocol-workspace';
import { slackNotifyThreadMilestoneBestEffort, slackPostBestEffort } from './slack-app.js';
import { BudgetedDurableObject } from './storage-quarantine.js';

/** Rows one alarm deletes; a full batch brings the next alarm forward. */
const PRUNE_BATCH = 5_000;
const PRUNE_EVERY_MS = 24 * 60 * 60_000;
const PRUNE_AGAIN_MS = 60_000;
/** How long a pending row stays unread: longer than any RPC call runs. After it, the row reads as `unknown`. */
export const AUDIT_PENDING_UNKNOWN_MS = 5 * 60_000;
/** The refusals of one machine's key the log keeps for one operation in one day. */
export const MACHINE_REFUSALS_A_DAY = 20;

/** What a reader may see: every row, or (an Admin) account-wide rows and those of `projectIds`; other projects' rows
 * are redacted, and filters on who or what never match them. */
export type AuditScope = { readonly kind: 'all' } | { readonly kind: 'projects'; readonly projectIds: readonly string[] };
/** A row as read. A redacted row keeps its time, group, action's group and project; who and what are blank.
 * `outcome`: `unknown` for a pending row whose call never confirmed it. */
export interface AuditLogRow extends AuditEntry {
  readonly id: number;
  readonly redacted: boolean;
  readonly outcome: 'done' | 'unknown';
}

interface Row extends Record<string, SqlStorageValue> {
  id: number; uid: string; at: number; actor: string; via: string | null; via_device: string | null; group_kind: string; action: string;
  project_id: string | null; workspace_id: string | null; subject: string | null; confirmed_with: string | null; sponsor: string | null; detail_json: string; outcome: string;
}

export class AccountAuditDO extends BudgetedDurableObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS audit(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          uid TEXT NOT NULL UNIQUE,
          at INTEGER NOT NULL,
          actor TEXT NOT NULL,
          via TEXT,
          via_device TEXT,
          group_kind TEXT NOT NULL,
          action TEXT NOT NULL,
          project_id TEXT,
          workspace_id TEXT,
          subject TEXT,
          confirmed_with TEXT,
          detail_json TEXT NOT NULL,
          outcome TEXT NOT NULL DEFAULT 'done'
        );
        CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
        CREATE INDEX IF NOT EXISTS audit_actor ON audit(actor, at);
        CREATE INDEX IF NOT EXISTS audit_project ON audit(project_id, at);
        CREATE INDEX IF NOT EXISTS audit_group ON audit(group_kind, at);
        CREATE INDEX IF NOT EXISTS audit_subject ON audit(subject, at);
      `);
      // A bot actor's sponsor at the time of the row; rows written before bots hold none.
      const columns = this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(audit)').toArray();
      if (!columns.some((column) => column.name === 'sponsor')) this.ctx.storage.sql.exec('ALTER TABLE audit ADD COLUMN sponsor TEXT');
      if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + PRUNE_EVERY_MS);
    });
  }

  /** Appends `entries` as `outcome`, keeping the first row of each `uid`. Returns how many were new. A new phase move
   * is posted to its project's Slack channels after the write, which a Slack failure never undoes. */
  append(entries: readonly AuditEntry[], outcome: 'done' | 'pending' = 'done'): number {
    let added = 0;
    const moves: AuditEntry[] = [];
    this.ctx.storage.transactionSync(() => {
      for (const entry of entries) {
        const inserted = this.ctx.storage.sql.exec(
          'INSERT OR IGNORE INTO audit(uid, at, actor, via, via_device, group_kind, action, project_id, workspace_id, subject, confirmed_with, sponsor, detail_json, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
          entry.uid, entry.at, entry.actor, entry.via, entry.viaDevice, entry.group, entry.action, entry.projectId, entry.workspaceId, entry.subject, entry.confirmedWith, entry.sponsor, JSON.stringify(entry.detail), outcome,
        ).toArray().length;
        added += inserted;
        if (inserted > 0 && outcome === 'done' && entry.action === 'phase.move') moves.push(entry);
      }
    });
    for (const move of moves) {
      const to = WorkspacePhaseSchema.safeParse(move.detail.to);
      const workspace = move.detail.workspace;
      if (move.projectId === null || !to.success || typeof workspace !== 'string') continue;
      this.ctx.waitUntil(slackPostBestEffort(this.env, { kind: 'phase', projectId: move.projectId, workspace, ...(move.workspaceId ? { workspaceId: move.workspaceId } : {}), to: to.data }));
      if (move.workspaceId && (to.data === 'review' || to.data === 'ship')) {
        this.ctx.waitUntil(slackNotifyThreadMilestoneBestEffort(this.env, { kind: 'phase', projectId: move.projectId, workspaceId: move.workspaceId, workspaceName: workspace, to: to.data }));
      }
    }
    return added;
  }

  /** Settles pending rows: those of `done` become done, those of `failed` are deleted. */
  confirm(input: { done: readonly string[]; failed: readonly string[] }): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("UPDATE audit SET outcome = 'done' WHERE outcome = 'pending' AND uid IN (SELECT value FROM json_each(?))", JSON.stringify(input.done));
      this.ctx.storage.sql.exec("DELETE FROM audit WHERE outcome = 'pending' AND uid IN (SELECT value FROM json_each(?))", JSON.stringify(input.failed));
    });
  }

  /** Appends a refusal of a machine's key unless `series`, the start of the `uid` of every such refusal of one operation
   * in one day, holds `MACHINE_REFUSALS_A_DAY`. The row that fills it says so (`detail.last`). False once it is full. */
  appendMachineRefusal(entry: AuditEntry, series: string): boolean {
    const { count, known } = this.ctx.storage.sql.exec<{ count: number; known: number }>('SELECT COUNT(*) AS count, COALESCE(MAX(uid=?1),0) AS known FROM audit WHERE uid>=?2 AND uid<?3', entry.uid, series, `${series}~`).one();
    if (known === 1) return true;
    if (count >= MACHINE_REFUSALS_A_DAY) return false;
    this.append([count === MACHINE_REFUSALS_A_DAY - 1 ? { ...entry, detail: { ...entry.detail, last: 'true' } } : entry]);
    return true;
  }

  /** Which of `actions` `actor` ever did, in the year the log keeps. */
  acted(actor: string, actions: readonly string[]): string[] {
    return this.ctx.storage.sql.exec<{ action: string }>("SELECT DISTINCT action FROM audit WHERE actor = ? AND outcome = 'done' AND action IN (SELECT value FROM json_each(?))", actor, JSON.stringify(actions)).toArray().map(({ action }) => action);
  }

  /** The rows matching `filter` in `scope`, newest first, after row `cursor`; `cursor` continues when the page is full. */
  list(input: { filter: AuditFilter; scope: AuditScope; cursor: number | null; limit: number }): { rows: AuditLogRow[]; cursor: number | null } {
    const { filter, scope } = input;
    const where: string[] = [];
    const bindings: SqlStorageValue[] = [];
    const visible = scope.kind === 'all' ? null : JSON.stringify(scope.projectIds);
    if (input.cursor !== null) { where.push('id < ?'); bindings.push(input.cursor); }
    // A pending row's call may still be running; past that, whether it changed anything is unknown.
    where.push("(outcome = 'done' OR at < ?)");
    bindings.push(Date.now() - AUDIT_PENDING_UNKNOWN_MS);
    if (filter.group !== undefined) { where.push('group_kind = ?'); bindings.push(filter.group); }
    if (filter.projectId === null) where.push('project_id IS NULL');
    else if (filter.projectId !== undefined) { where.push('project_id = ?'); bindings.push(filter.projectId); }
    if (filter.from !== undefined) { where.push('at >= ?'); bindings.push(Date.parse(filter.from)); }
    if (filter.to !== undefined) { where.push('at < ?'); bindings.push(Date.parse(filter.to)); }
    const needle = filter.text?.trim().toLowerCase() ?? '';
    const aboutContent = filter.actor !== undefined || filter.anyPerson === true || needle !== '';
    if (filter.actor !== undefined) { where.push('actor = ?'); bindings.push(filter.actor); }
    if (filter.anyPerson === true) where.push("actor != 'system'");
    if (needle !== '') { where.push("instr(lower(action || ' ' || detail_json || ' ' || coalesce(via, '')), ?) > 0"); bindings.push(needle); }
    // Who and what of a redacted row never match a filter, or its matching would tell them.
    if (visible !== null && aboutContent) { where.push('(project_id IS NULL OR project_id IN (SELECT value FROM json_each(?)))'); bindings.push(visible); }
    const rows = this.ctx.storage.sql.exec<Row>(`SELECT * FROM audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`, ...bindings, input.limit).toArray();
    const seen = scope.kind === 'all' ? null : new Set(scope.projectIds);
    return {
      rows: rows.flatMap((row): AuditLogRow[] => {
        if (!isAuditAction(row.action) || !isAuditGroup(row.group_kind)) return [];
        const redacted = seen !== null && row.project_id !== null && !seen.has(row.project_id);
        const outcome = row.outcome === 'done' ? 'done' : 'unknown';
        return [redacted
          ? { id: row.id, uid: row.uid, at: row.at, actor: '', via: null, viaDevice: null, group: row.group_kind, action: row.action, projectId: row.project_id, workspaceId: null, subject: null, confirmedWith: null, sponsor: null, detail: {}, redacted, outcome }
          : { id: row.id, uid: row.uid, at: row.at, actor: row.actor, via: row.via, viaDevice: row.via_device, group: row.group_kind, action: row.action, projectId: row.project_id, workspaceId: row.workspace_id, subject: row.subject, confirmedWith: row.confirmed_with, sponsor: row.sponsor, detail: AuditDetailSchema.parse(JSON.parse(row.detail_json)), redacted, outcome }];
      }),
      cursor: rows.length === input.limit ? rows[rows.length - 1]?.id ?? null : null,
    };
  }

  /** Deletes rows older than a year, a batch at a time. */
  async alarm(): Promise<void> {
    const pruned = this.ctx.storage.sql.exec('DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE at < ? ORDER BY at LIMIT ?) RETURNING id', Date.now() - AUDIT_RETENTION_MS, PRUNE_BATCH).toArray().length;
    await this.ctx.storage.setAlarm(Date.now() + (pruned >= PRUNE_BATCH ? PRUNE_AGAIN_MS : PRUNE_EVERY_MS));
  }
}
