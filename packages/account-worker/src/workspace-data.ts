// The rows of a workspace's data (`@gitspace/protocol/workspace-data`), in the workspace's own object. A writer names the
// revision it worked from: a value somebody wrote since is not written over, and the writer gets what it is now.
import { CodemodeJsonSchema, WorkspaceDataNameSchema, type CodemodeJson } from '@gitspace/protocol/codemode-unit';
import {
  WORKSPACE_DATA_TOTAL_MAX_BYTES, WORKSPACE_DATA_VALUE_MAX_BYTES, WORKSPACE_DATA_VALUES_MAX, WORKSPACE_DATA_WRITES_KEPT, WorkspaceDataWriterSchema, describeDataWriter,
  type WorkspaceDataValue, type WorkspaceDataView, type WorkspaceDataWrite, type WorkspaceDataWriter,
} from '@gitspace/protocol/workspace-data';
import { z } from 'zod';

interface ValueRow extends Record<string, SqlStorageValue> {
  name: string;
  value_json: string;
  revision: number;
  written_at: number;
  written_by_json: string;
  changed_at: number;
  changed_by_json: string;
  before_json: string | null;
}
interface WriteRow extends Record<string, SqlStorageValue> { id: number; name: string; at: number; by_json: string; did: WorkspaceDataWrite['did'] }

/** A value as a script reads it. A name without a value has revision 0. */
export interface ReadValue { value: CodemodeJson; revision: number }
/** A write. `value` null takes the value away. `revision`: the one it was worked out from (0: there was none), or null to
 * write whatever is there. */
export const ValueChangeSchema = z.object({ name: WorkspaceDataNameSchema, value: CodemodeJsonSchema, revision: z.number().int().nonnegative().nullable() }).strict();
export type ValueChange = z.infer<typeof ValueChangeSchema>;
/** `moved`: nothing was written, since one of the values had changed; `now` is what each is. */
export type WriteOutcome = { status: 'written' } | { status: 'moved'; now: Record<string, ReadValue> };

const bytesOf = (text: string): number => new TextEncoder().encode(text).byteLength;
const kib = (bytes: number): string => `${bytes / 1024} KiB`;

export class WorkspaceDataStore {
  constructor(private readonly storage: DurableObjectStorage) {
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS workspace_data(
        name TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        revision INTEGER NOT NULL,
        written_at INTEGER NOT NULL,
        written_by_json TEXT NOT NULL,
        changed_at INTEGER NOT NULL,
        changed_by_json TEXT NOT NULL,
        before_json TEXT
      );
      CREATE TABLE IF NOT EXISTS workspace_data_writes(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, at INTEGER NOT NULL, by_json TEXT NOT NULL, did TEXT NOT NULL);
    `);
  }

  read(names: readonly string[]): Record<string, ReadValue> {
    return Object.fromEntries(names.map((name) => {
      const row = this.row(name);
      return [name, row === null ? { value: null, revision: 0 } : { value: JSON.parse(row.value_json), revision: row.revision }];
    }));
  }

  /** Writes `changes` together, or none of them. */
  write(changes: readonly ValueChange[], by: WorkspaceDataWriter, now = Date.now()): WriteOutcome {
    return this.storage.transactionSync(() => {
      const names = changes.map(({ name }) => name);
      const current = this.read(names);
      if (changes.some(({ name, revision }) => revision !== null && current[name]?.revision !== revision)) return { status: 'moved', now: current };
      for (const change of changes) this.put(change, by, now);
      this.requireRoom();
      this.storage.sql.exec('DELETE FROM workspace_data_writes WHERE id NOT IN (SELECT id FROM workspace_data_writes ORDER BY id DESC LIMIT ?)', WORKSPACE_DATA_WRITES_KEPT);
      return { status: 'written' };
    });
  }

  /** Puts back what a value was before it last changed. Refused when it changed since `revision`, which the person saw. */
  putBack(name: string, revision: number, by: WorkspaceDataWriter): void {
    const row = this.row(name);
    if (row === null || row.revision !== revision) throw new Error(`${name} changed since you opened it: look again`);
    if (row.before_json === null) throw new Error(`${name} has never been anything else`);
    const before: NonNullable<WorkspaceDataValue['before']> = JSON.parse(row.before_json);
    this.write([{ name, value: before.value, revision }], by);
  }

  view(): WorkspaceDataView {
    const rows = this.storage.sql.exec<ValueRow>('SELECT * FROM workspace_data ORDER BY name').toArray();
    return {
      values: rows.map((row) => ({
        name: row.name, value: JSON.parse(row.value_json), revision: row.revision,
        writtenAt: row.written_at, writtenBy: writer(row.written_by_json), changedAt: row.changed_at, changedBy: writer(row.changed_by_json),
        before: row.before_json === null ? null : JSON.parse(row.before_json),
      })),
      writes: this.storage.sql.exec<WriteRow>('SELECT * FROM workspace_data_writes ORDER BY id DESC').toArray().map(({ id, name, at, by_json, did }) => ({ id, name, at, by: writer(by_json), did })),
      bytes: rows.reduce((sum, row) => sum + bytesOf(row.value_json), 0),
    };
  }

  private row(name: string): ValueRow | null {
    return this.storage.sql.exec<ValueRow>('SELECT * FROM workspace_data WHERE name=?', name).toArray()[0] ?? null;
  }

  private put({ name, value }: ValueChange, by: WorkspaceDataWriter, now: number): void {
    const { sql } = this.storage, row = this.row(name), text = JSON.stringify(value), who = JSON.stringify(by);
    let did: WorkspaceDataWrite['did'] = 'changed';
    if (value === null) {
      if (row === null) return;
      sql.exec('DELETE FROM workspace_data WHERE name=?', name);
      did = 'removed';
    } else if (row?.value_json === text) {
      sql.exec('UPDATE workspace_data SET revision=revision+1, written_at=?, written_by_json=? WHERE name=?', now, who, name);
      did = 'same';
    } else {
      const size = bytesOf(text);
      if (size > WORKSPACE_DATA_VALUE_MAX_BYTES) throw new Error(`${name} would take ${kib(Math.ceil(size / 1024) * 1024)}: a value takes ${kib(WORKSPACE_DATA_VALUE_MAX_BYTES)} at most`);
      const before = row === null ? null : JSON.stringify({ value: JSON.parse(row.value_json), at: row.changed_at, by: JSON.parse(row.changed_by_json) } satisfies WorkspaceDataValue['before']);
      sql.exec(`
        INSERT INTO workspace_data(name, value_json, revision, written_at, written_by_json, changed_at, changed_by_json, before_json) VALUES(?, ?, 1, ?, ?, ?, ?, NULL)
        ON CONFLICT(name) DO UPDATE SET value_json=excluded.value_json, revision=workspace_data.revision+1, written_at=excluded.written_at, written_by_json=excluded.written_by_json,
          changed_at=excluded.changed_at, changed_by_json=excluded.changed_by_json, before_json=?
      `, name, text, now, who, now, who, before);
    }
    sql.exec('INSERT INTO workspace_data_writes(name, at, by_json, did) VALUES(?, ?, ?, ?)', name, now, who, did);
  }

  private requireRoom(): void {
    const { count, bytes } = this.storage.sql.exec<{ count: number; bytes: number }>('SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(CAST(value_json AS BLOB))), 0) AS bytes FROM workspace_data').one();
    if (count > WORKSPACE_DATA_VALUES_MAX) throw new Error(`A workspace holds ${WORKSPACE_DATA_VALUES_MAX} values at most`);
    if (bytes > WORKSPACE_DATA_TOTAL_MAX_BYTES) throw new Error(`A workspace's values take ${kib(WORKSPACE_DATA_TOTAL_MAX_BYTES)} together at most`);
  }
}

function writer(text: string): WorkspaceDataWriter {
  return WorkspaceDataWriterSchema.parse(JSON.parse(text));
}

/** A workspace's data as `space_data` answers it: which values there are and the newest writes, or the `names` asked for
 * with their values. A name without a value is listed as `missing`. */
export function dataForAgent(view: WorkspaceDataView, names: readonly string[] | null) {
  const time = (at: number): string => new Date(at).toISOString();
  const values = view.values.filter(({ name }) => names?.includes(name) ?? true).map(({ name, value, revision, writtenAt, writtenBy, changedAt, changedBy, before }) => ({
    name, revision, bytes: bytesOf(JSON.stringify(value)), writtenAt: time(writtenAt), writtenBy: describeDataWriter(writtenBy), changedAt: time(changedAt), changedBy: describeDataWriter(changedBy),
    ...(names === null ? {} : { value, before: before === null ? null : { value: before.value, at: time(before.at), by: describeDataWriter(before.by) } }),
  }));
  return names === null ? { values, writes: view.writes.map(({ name, at, by, did }) => ({ name, at: time(at), by: describeDataWriter(by), did })) }
    : { values, missing: names.filter((name) => !values.some((value) => value.name === name)) };
}
