// What the vault keeps of somebody leaving the team, or one project: when, who removed them or which organization they
// left, the steps still to do (`leaving.ts` does them) and what each ended. A leaving is written in the transaction that
// shuts the door, so what is left to end is ended even when the worker that began it stops. A failed step is tried again
// by the next read of the people, and by the vault's alarm, less and less often; after `RETRY_AFTER_MS` runs out only
// reads try it, and what people left behind lists it as unfinished.
import { isLeftStep, LEFT_STEPS, type LeftStep } from '@gitspace/protocol/people-contract';
import type { AuditChange } from '@gitspace/protocol/audit';
import { z } from 'zod';

const LEAVING_TABLES = `
  -- project_id: '' when they left the team. busy_until: a worker is at it until then. retry_at: when the alarm tries it
  -- again, null once it is finished or the alarm gave up.
  CREATE TABLE IF NOT EXISTS team_leavings (
    principal_id TEXT NOT NULL, project_id TEXT NOT NULL, left_at INTEGER NOT NULL, actor TEXT, organization TEXT,
    unfinished_json TEXT NOT NULL, attempts INTEGER NOT NULL, busy_until INTEGER NOT NULL, retry_at INTEGER,
    PRIMARY KEY(principal_id, project_id)
  );
  -- What a step ended, once each. in_project: the project it was in, null for what is in none.
  CREATE TABLE IF NOT EXISTS team_leaving_items (
    principal_id TEXT NOT NULL, project_id TEXT NOT NULL, what TEXT NOT NULL, item_key TEXT NOT NULL, name TEXT NOT NULL, in_project TEXT,
    PRIMARY KEY(principal_id, project_id, what, item_key)
  );
`;

/** Makes the tables of leavings. The first release of `team_leavings` had no `organization`, and an `actor` that must be
 * there, which nobody is when GitHub removes somebody: that one is made anew with what it holds. */
export function makeLeavingTables(sql: SqlStorage): void {
  const columns = sql.exec<{ name: string }>('PRAGMA table_info(team_leavings)').toArray().map((column) => column.name);
  const first = columns.length > 0 && !columns.includes('organization');
  if (first) sql.exec('ALTER TABLE team_leavings RENAME TO team_leavings_first');
  sql.exec(LEAVING_TABLES);
  if (first) sql.exec(`
    INSERT INTO team_leavings(principal_id, project_id, left_at, actor, organization, unfinished_json, attempts, busy_until, retry_at)
      SELECT principal_id, project_id, left_at, actor, NULL, unfinished_json, attempts, busy_until, retry_at FROM team_leavings_first;
    DROP TABLE team_leavings_first;
  `);
}

/** How long a worker has for a leaving before another takes it over. */
export const LEAVING_LEASE_MS = 2 * 60_000;
/** How long after each failure the alarm tries again. */
const RETRY_AFTER_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000];

/** Somebody leaving the team (`projectId` null) or one project. */
export interface LeavingKey { principalId: string; projectId: string | null }
/** `name`: theirs now. `actor`: who removed them, null when GitHub did. */
export interface Leaving extends LeavingKey { name: string; leftAt: number; actor: string | null; organization: string | null; unfinished: LeftStep[] }
/** One thing a step ended, by a key that names it again when the step is repeated; `audit` is recorded the first time. */
export interface LeftItem { key: string; name: string; projectId: string | null; audit?: AuditChange }
/** Somebody who left the team, with what ended. */
export interface TeamLeaving extends Leaving { email: string | null; by: { principalId: string; name: string } | null; items: { what: LeftStep; name: string; projectId: string | null }[] }

interface LeavingRow extends Record<string, SqlStorageValue> {
  principal_id: string; project_id: string; left_at: number; actor: string | null; organization: string | null; unfinished_json: string; name: string;
}

/** The steps this release knows: a later one may have stored others. */
const Steps = z.array(z.string()).transform((steps) => steps.filter(isLeftStep));
const LEAVING_COLUMNS = "l.principal_id, l.project_id, l.left_at, l.actor, l.organization, l.unfinished_json, COALESCE(p.display_name, p.email, p.principal_id) AS name";
/** Someone back on the team is not leaving it any more. */
const STILL_GONE = "(l.project_id <> '' OR COALESCE(p.status, 'active') <> 'active')";

export class LeavingRecords {
  /** `audit` writes a row in the caller's transaction. */
  constructor(private readonly host: { storage: DurableObjectStorage; audit(change: AuditChange): void }) {}

  /** In the caller's transaction: somebody leaves, with the steps to do and what already ended. A leaving of the team
   * takes the place of theirs of single projects. */
  begin(leaving: LeavingKey & { actor: string | null; organization: string | null; unfinished: readonly LeftStep[]; ended: Partial<Record<LeftStep, readonly LeftItem[]>> }, now: number): void {
    const { sql } = this.host.storage;
    const { principalId } = leaving, projectId = leaving.projectId ?? '';
    const before = sql.exec<{ left_at: number }>('SELECT left_at FROM team_leavings WHERE principal_id = ? AND project_id = ?', principalId, projectId).toArray()[0]?.left_at ?? 0;
    for (const table of ['team_leavings', 'team_leaving_items']) sql.exec(`DELETE FROM ${table} WHERE principal_id = ? AND (? = '' OR project_id = ?)`, principalId, projectId, projectId);
    sql.exec('INSERT INTO team_leavings(principal_id, project_id, left_at, actor, organization, unfinished_json, attempts, busy_until, retry_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)',
      principalId, projectId, Math.max(now, before + 1), leaving.actor, leaving.organization, JSON.stringify(leaving.unfinished), now + LEAVING_LEASE_MS, now + LEAVING_LEASE_MS);
    for (const what of LEFT_STEPS) this.addItems(leaving, what, leaving.ended[what] ?? []);
  }

  find(key: LeavingKey): Leaving | null {
    const row = this.host.storage.sql.exec<LeavingRow>(`SELECT ${LEAVING_COLUMNS} FROM team_leavings l JOIN principals p ON p.principal_id = l.principal_id WHERE l.principal_id = ? AND l.project_id = ?`, key.principalId, key.projectId ?? '').toArray()[0];
    return row === undefined ? null : this.leavingOf(row);
  }

  /** Takes the leavings with steps still to do that no worker is at: those whose retry is `due`, or any. */
  claim(now: number, which: 'due' | 'any'): Leaving[] {
    const { sql } = this.host.storage;
    return this.host.storage.transactionSync(() => {
      const rows = sql.exec<LeavingRow>(`SELECT ${LEAVING_COLUMNS} FROM team_leavings l JOIN principals p ON p.principal_id = l.principal_id
        WHERE l.unfinished_json <> '[]' AND ${STILL_GONE} AND ${which === 'due' ? 'l.retry_at' : 'l.busy_until'} <= ? ORDER BY l.left_at`, now).toArray();
      for (const row of rows) sql.exec('UPDATE team_leavings SET busy_until = ?, retry_at = CASE WHEN retry_at IS NULL THEN NULL ELSE ? END WHERE principal_id = ? AND project_id = ?', now + LEAVING_LEASE_MS, now + LEAVING_LEASE_MS, row.principal_id, row.project_id);
      return rows.map((row) => this.leavingOf(row));
    });
  }

  /** Keeps what a step of `leaving` ended, and that the step is `done`. An item kept before is neither kept nor audited
   * again. Nothing is written for a leaving that a later one of the same person replaced. */
  record(leaving: LeavingKey & { leftAt: number }, what: LeftStep, items: readonly LeftItem[], done: boolean): void {
    this.host.storage.transactionSync(() => {
      const current = this.find(leaving);
      if (current?.leftAt !== leaving.leftAt) return;
      this.addItems(leaving, what, items);
      if (done) this.host.storage.sql.exec('UPDATE team_leavings SET unfinished_json = ? WHERE principal_id = ? AND project_id = ?', JSON.stringify(current.unfinished.filter((step) => step !== what)), leaving.principalId, leaving.projectId ?? '');
    });
  }

  private addItems(key: LeavingKey, what: LeftStep, items: readonly LeftItem[]): void {
    for (const item of items) {
      const added = this.host.storage.sql.exec('INSERT OR IGNORE INTO team_leaving_items(principal_id, project_id, what, item_key, name, in_project) VALUES (?, ?, ?, ?, ?, ?)', key.principalId, key.projectId ?? '', what, item.key, item.name, item.projectId).rowsWritten > 0;
      if (added && item.audit) this.host.audit(item.audit);
    }
  }

  /** A worker is through with `leaving`: with steps left, the alarm tries again later or, after its last try, no more.
   * A finished leaving of a project is dropped: nothing lists it. */
  settle(leaving: LeavingKey & { leftAt: number }, now: number): void {
    const { sql } = this.host.storage;
    const current = this.find(leaving);
    if (current?.leftAt !== leaving.leftAt) return;
    if (current.unfinished.length === 0) {
      if (leaving.projectId !== null) return this.drop(leaving);
      sql.exec('UPDATE team_leavings SET busy_until = 0, retry_at = NULL WHERE principal_id = ? AND project_id = ?', leaving.principalId, '');
      return;
    }
    const attempts = sql.exec<{ attempts: number }>('UPDATE team_leavings SET attempts = attempts + 1, busy_until = 0 WHERE principal_id = ? AND project_id = ? RETURNING attempts', leaving.principalId, leaving.projectId ?? '').one().attempts;
    const wait = RETRY_AFTER_MS[attempts - 1];
    sql.exec('UPDATE team_leavings SET retry_at = ? WHERE principal_id = ? AND project_id = ?', wait === undefined ? null : now + wait, leaving.principalId, leaving.projectId ?? '');
    if (wait === undefined) console.error(JSON.stringify({ event: 'leaving_unfinished', principalId: leaving.principalId, projectId: leaving.projectId, unfinished: current.unfinished }));
  }

  drop(leaving: LeavingKey & { leftAt: number }): void {
    if (this.find(leaving)?.leftAt !== leaving.leftAt) return;
    for (const table of ['team_leavings', 'team_leaving_items']) this.host.storage.sql.exec(`DELETE FROM ${table} WHERE principal_id = ? AND project_id = ?`, leaving.principalId, leaving.projectId ?? '');
  }

  /** When the alarm next tries a leaving again; Infinity when none waits. */
  nextAt(): number {
    return this.host.storage.sql.exec<{ at: number | null }>(`SELECT MIN(l.retry_at) AS at FROM team_leavings l JOIN principals p ON p.principal_id = l.principal_id WHERE l.unfinished_json <> '[]' AND ${STILL_GONE}`).one().at ?? Infinity;
  }

  /** Everyone who left the team and is not back on it, the latest first. */
  team(): TeamLeaving[] {
    const { sql } = this.host.storage;
    return sql.exec<LeavingRow & { email: string | null; by_name: string | null }>(`SELECT ${LEAVING_COLUMNS}, p.email, COALESCE(a.display_name, a.email, a.principal_id) AS by_name
      FROM team_leavings l JOIN principals p ON p.principal_id = l.principal_id LEFT JOIN principals a ON a.principal_id = l.actor
      WHERE l.project_id = '' AND ${STILL_GONE} ORDER BY l.left_at DESC, l.principal_id`).toArray().map((row) => ({
      ...this.leavingOf(row), email: row.email, by: row.actor === null ? null : { principalId: row.actor, name: row.by_name ?? row.actor },
      items: sql.exec<{ what: string; name: string; in_project: string | null }>("SELECT what, name, in_project FROM team_leaving_items WHERE principal_id = ? AND project_id = '' ORDER BY rowid", row.principal_id).toArray()
        .flatMap((item) => isLeftStep(item.what) ? [{ what: item.what, name: item.name, projectId: item.in_project }] : []),
    }));
  }

  private leavingOf(row: LeavingRow): Leaving {
    return {
      principalId: row.principal_id, projectId: row.project_id === '' ? null : row.project_id, name: row.name, leftAt: row.left_at,
      actor: row.actor, organization: row.organization, unfinished: Steps.parse(JSON.parse(row.unfinished_json)),
    };
  }
}
