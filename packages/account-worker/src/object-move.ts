import { createHash } from 'node:crypto';
import { z } from 'zod';
import { atNewAddress, type AddressChange, type MovePage, type ObjectMoveStatus, type ObjectMoveStep, type ObjectOutline, type TableOutline } from '@gitspace/protocol/account-move';
import { isAsleep } from './asleep.js';
import { decodeMoved, encodeMoved } from './moved-value.js';

/**
 * The move of one Durable Object's storage to the same object of another install (`BudgetedDurableObject.accountMove`):
 * out as its outline, pages of rows and pages of key-value entries, and in again in the same parts. It reads and writes
 * past the storage breaker, so a paused object moves too and a large one does not trip it.
 *
 * `_account_move` keeps where the object stands, and the alarm it may not have: that of a stopped object (for its way
 * back), of one that arrived, and any set while the install is asleep. The alarm is set once the object opens on an
 * install that is awake.
 */

/** What a class says of its own storage for a move. */
export interface MovePolicy {
  /** Beginnings of the names of tables (and their triggers) that are not carried: their owner fills them again when it
   * finds none. Every full-text table has to be among them. */
  readonly rebuilt?: readonly string[];
  /** Tables and beginnings of keys that mean nothing at another install. */
  readonly left?: { readonly tables?: readonly string[]; readonly keys?: readonly string[] };
  /** Text columns that can name the install's address, by table: rewritten as they arrive. */
  readonly addresses?: Readonly<Record<string, readonly string[]>>;
  /** Methods a stopped object still answers: they only read. */
  readonly answers?: readonly string[];
}

/** A table as its rows are read and written. */
type TableColumns = Pick<TableOutline, 'name' | 'columns' | 'key'>;

const RECORD = '_account_move';
/** The runtimes' own tables: SQLite's, Cloudflare's and Cell's. */
function isOwnTable(name: string): boolean {
  return name !== RECORD && !/^(?:_cf_|sqlite_|_litestream_)/iu.test(name) && name !== 'cloudflare_kv' && name !== 'cloudflare_sockets';
}
const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
/** A rowid is no column of its own, so it is never quoted into one. */
const columnSql = (name: string) => name === 'rowid' ? 'rowid' : quoted(name);

/** A page ends after this many rows, or once its text passes this many characters: a call carries at most 32 MiB. */
const PAGE_ROWS = 1000;
const PAGE_CHARACTERS = 4 * 1024 * 1024;
/** Entries read at once; a value can be 2 MB. */
const PAGE_ENTRIES = 64;
const DELETE_KEYS = 128;

const digestOf = (text: string) => createHash('sha256').update(text).digest('hex');
const RowsSchema = z.array(z.array(z.unknown()));
const EntriesSchema = z.array(z.tuple([z.string(), z.unknown()]));
const KeySchema = z.array(z.unknown());
const RecordSchema = z.object({
  state: z.enum(['none', 'moved', 'arriving', 'broken', 'arrived']), kind: z.enum(['rehearsal', 'move']).nullable(), copy: z.string().nullable(),
  moved_at: z.string().nullable(), destination: z.string().nullable(), alarm: z.number().nullable(),
});
type MoveRecord = z.infer<typeof RecordSchema>;
const NO_RECORD: MoveRecord = { state: 'none', kind: null, copy: null, moved_at: null, destination: null, alarm: null };

/** Text of the move's own part that was not made by it: nothing of it is said, since it may hold anything stored. */
function parsedText<T>(schema: z.ZodType<T>, text: string): T {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error('A page of the move is not readable'); }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('A page of the move is malformed');
  return parsed.data;
}

function sqlValue(value: unknown): SqlStorageValue {
  if (value === null || typeof value === 'string' || typeof value === 'number' || value instanceof ArrayBuffer) return value;
  throw new Error('A row of the move holds a value no column can');
}

export class ObjectMove {
  private record: MoveRecord;
  private readonly asleep: boolean;
  /** The storage as the runtime made it, before the breaker or this class changed a call of it. */
  private readonly raw;
  private entriesLoaded = 0;

  constructor(private readonly ctx: DurableObjectState, private readonly env: Env, private readonly policy: () => MovePolicy) {
    const { storage } = ctx, { sql } = storage;
    this.raw = {
      exec: sql.exec.bind(sql), transactionSync: storage.transactionSync.bind(storage), blockConcurrencyWhile: ctx.blockConcurrencyWhile.bind(ctx),
      list: storage.list.bind(storage), get: storage.get.bind(storage), put: storage.put.bind(storage), delete: storage.delete.bind(storage), deleteAll: storage.deleteAll.bind(storage),
      getAlarm: storage.getAlarm.bind(storage), setAlarm: storage.setAlarm.bind(storage), deleteAlarm: storage.deleteAlarm.bind(storage), sync: storage.sync.bind(storage),
    };
    this.asleep = isAsleep(env);
    this.record = this.stored();
    // A copy that broke off with the object: the part that is here goes before the class's own code reads it.
    if (this.record.state === 'arriving') this.emptyBroken();
    this.holdAlarms();
    const { alarm } = this.record;
    if (alarm !== null && this.refusal() === null && !this.asleep) void this.raw.blockConcurrencyWhile(async () => {
      await this.raw.setAlarm(Math.max(alarm, Date.now()));
      this.keep({ alarm: null });
    });
  }

  /** Why every call to this object is refused; null while it works. */
  refusal(): Error | null {
    switch (this.record.state) {
      case 'moved': return new Error(`This GitSpace account moved to ${this.record.destination ?? 'another address'}. Open it there.`);
      case 'arriving':
      case 'broken': return new Error('This part of the GitSpace account is still arriving here. Try again when the move is done.');
      case 'arrived': return this.record.kind === 'rehearsal' && !this.asleep ? new Error('This is a rehearsal copy of a GitSpace account, and it never works. Move the account to use it here.') : null;
      case 'none': return null;
    }
  }

  async run(input: ObjectMoveStep): Promise<unknown> {
    switch (input.step) {
      case 'status': return { state: this.record.state, kind: this.record.kind, movedAt: this.record.moved_at } satisfies ObjectMoveStatus;
      case 'outline': return input.stop === null ? this.outline() : this.stop(input.stop);
      case 'rows': return this.rows(input);
      case 'entries': return this.entries(input.after, input.digestOnly);
      case 'list': return this.list(input.table, input.columns);
      case 'begin': return this.begin(input);
      case 'loadRows': return this.loadRows(input);
      case 'loadEntries': return this.loadEntries(input);
      case 'end': return this.end(input);
      case 'return': return this.returned();
      case 'wake': return { alarm: await this.raw.getAlarm() };
    }
  }

  // --- Out ---

  private async outline(): Promise<ObjectOutline> {
    const { rebuilt = [], left } = this.policy();
    const stays = (name: string) => rebuilt.some(beginning => name.startsWith(beginning)) || left?.tables?.includes(name) === true;
    const kinds = new Map(this.raw.exec('PRAGMA table_list').toArray().map(row => [String(row.name), { type: String(row.type), rowid: row.wr === 0 }]));
    const tables: TableOutline[] = [], schema: string[] = [];
    for (const row of this.raw.exec('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY rowid').toArray()) {
      const name = String(row.name), table = String(row.tbl_name);
      // An index SQLite made for a constraint has no statement: its table makes it again.
      if (typeof row.sql !== 'string' || !isOwnTable(table) || !isOwnTable(name) || stays(name) || stays(table)) continue;
      if (row.type !== 'table') { schema.push(row.sql); continue; }
      const kind = kinds.get(name);
      if (kind === undefined || kind.type === 'shadow') continue;
      if (kind.type !== 'table') throw new Error(`${name} is a ${kind.type} table that no class says it makes again`);
      tables.push(this.table(name, row.sql, kind.rowid));
    }
    return { tables: this.parentsFirst(tables), schema, alarm: this.record.state === 'moved' ? this.record.alarm : await this.raw.getAlarm() ?? this.record.alarm, movedAt: this.record.state === 'moved' ? this.record.moved_at : null };
  }

  private table(name: string, sql: string, hasRowid: boolean): TableOutline {
    const sequenced = this.raw.exec("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").toArray().length > 0;
    const sequence = sequenced ? this.raw.exec('SELECT seq FROM sqlite_sequence WHERE name = ?', name).toArray()[0]?.seq : undefined;
    return { ...this.columnsOf(name, hasRowid), sql, rows: this.countRows(name), sequence: typeof sequence === 'number' ? sequence : null };
  }

  /** The columns a table's rows are carried in, and those they are read in the order of. */
  private columnsOf(name: string, hasRowid: boolean): TableColumns {
    const info = this.raw.exec(`PRAGMA table_info(${quoted(name)})`).toArray().map(row => ({ name: String(row.name), type: String(row.type), key: Number(row.pk) }));
    const names = info.map(column => column.name);
    const primary = info.filter(column => column.key > 0).sort((left, right) => left.key - right.key).map(column => column.name);
    // An INTEGER PRIMARY KEY is the rowid; any other table's rowid is carried beside its columns, since rows are named by it.
    if (!hasRowid || (primary.length === 1 && info.some(column => column.key > 0 && column.type.toUpperCase() === 'INTEGER'))) return { name, columns: names, key: primary };
    if (names.some(column => column.toLowerCase() === 'rowid')) throw new Error(`${name} has a column named rowid`);
    return { name, columns: ['rowid', ...names], key: ['rowid'] };
  }

  /** The tables in an order that fills one a foreign key names before the one that names it. */
  private parentsFirst(tables: readonly TableOutline[]): TableOutline[] {
    const ordered: TableOutline[] = [], placed = new Set<string>();
    const place = (table: TableOutline) => {
      if (placed.has(table.name)) return;
      placed.add(table.name);
      for (const key of this.raw.exec(`PRAGMA foreign_key_list(${quoted(table.name)})`).toArray()) {
        const parent = tables.find(({ name }) => name === key.table);
        if (parent) place(parent);
      }
      ordered.push(table);
    };
    for (const table of tables) place(table);
    return ordered;
  }

  /** The object stops as its outline is taken, in one step: its alarm is kept in the record, its sockets close, and
   * nothing it was doing can store anything more. */
  private stop(destination: string): Promise<ObjectOutline> {
    return this.raw.blockConcurrencyWhile(async () => {
      if (this.record.state === 'moved') return this.outline();
      if (this.refusal()) throw new Error('A copy that is arriving, or that was only rehearsed, cannot be moved on');
      // Taken before the mark: an object whose outline cannot be taken goes on working.
      const taken = await this.outline(), movedAt = new Date().toISOString();
      this.keep({ state: 'moved', moved_at: movedAt, destination, alarm: taken.alarm });
      await this.raw.deleteAlarm();
      for (const socket of this.ctx.getWebSockets()) try { socket.close(1012, 'This GitSpace account moved'); } catch { /* It closed by itself. */ }
      return { ...taken, movedAt };
    });
  }

  private rows(input: Extract<ObjectMoveStep, { step: 'rows' }>): MovePage {
    const table = this.known(input.table);
    const { rows, next } = this.readRows(table, input.after, PAGE_ROWS, input.change);
    const text = `[${rows.join(',')}]`;
    return { text: input.digestOnly ? null : text, digest: digestOf(text), count: rows.length, next };
  }

  private known(name: string): TableColumns {
    const kind = this.raw.exec('PRAGMA table_list').toArray().find(entry => entry.name === name);
    if (!isOwnTable(name) || kind?.type !== 'table') throw new Error(`This object has no table ${name}`);
    return this.columnsOf(name, kind.wr === 0);
  }

  /** Rows as JSON texts, after the row whose key `after` holds, in the key's order. */
  private readRows(table: TableColumns, after: string | null, limit: number, change: AddressChange = []): { rows: string[]; next: string | null } {
    const key = table.key.map(columnSql), from = after === null ? [] : parsedText(KeySchema, after).map(value => sqlValue(decodeMoved(value)));
    const where = after === null ? '' : ` WHERE (${key.join(', ')}) > (${key.map(() => '?').join(', ')})`;
    const at = table.key.map(name => table.columns.indexOf(name));
    const changed = change.length === 0 ? [] : (this.policy().addresses?.[table.name] ?? []).map(name => table.columns.indexOf(name));
    const rows: string[] = [];
    let characters = 0, last: SqlStorageValue[] = [], read = 0;
    for (const row of this.raw.exec(`SELECT ${table.columns.map(columnSql).join(', ')} FROM ${quoted(table.name)}${where} ORDER BY ${key.join(', ')} LIMIT ${limit}`, ...from).raw()) {
      read++;
      last = at.map(index => row[index] ?? null);
      for (const index of changed) { const value = row[index]; if (typeof value === 'string') row[index] = atNewAddress(value, change); }
      const text = JSON.stringify(row.map(encodeMoved));
      rows.push(text);
      characters += text.length;
      if (characters >= PAGE_CHARACTERS) return { rows, next: JSON.stringify(last.map(encodeMoved)) };
    }
    return { rows, next: read === limit ? JSON.stringify(last.map(encodeMoved)) : null };
  }

  private async entries(after: string | null, digestOnly: boolean): Promise<MovePage> {
    const left = this.policy().left?.keys ?? [];
    const entries: string[] = [];
    let characters = 0, last = after;
    for (;;) {
      const listed = await this.raw.list({ limit: PAGE_ENTRIES, ...(last === null ? {} : { startAfter: last }) });
      for (const [key, value] of listed) {
        last = key;
        if (left.some(beginning => key.startsWith(beginning))) continue;
        const text = JSON.stringify([key, encodeMoved(value)]);
        entries.push(text);
        characters += text.length;
      }
      const ended = listed.size < PAGE_ENTRIES;
      if (!ended && characters < PAGE_CHARACTERS && entries.length < PAGE_ROWS) continue;
      const text = `[${entries.join(',')}]`;
      return { text: digestOnly ? null : text, digest: digestOf(text), count: entries.length, next: ended ? null : last };
    }
  }

  private list(table: string, columns: readonly string[]): unknown[][] {
    if (this.raw.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray().length === 0) return [];
    return [...this.raw.exec(`SELECT ${columns.map(quoted).join(', ')} FROM ${quoted(table)}`).raw()].map(row => row.map(encodeMoved));
  }

  // --- In ---

  private async begin(input: Extract<ObjectMoveStep, { step: 'begin' }>): Promise<null> {
    if (!this.asleep) throw new Error('An account arrives only at an install that is asleep (ACCOUNT_ASLEEP)');
    if (this.record.state === 'moved') throw new Error('This account moved away from here');
    const movedAt = input.outline.movedAt;
    if (this.record.state === 'arrived' && this.record.kind === 'move' && this.record.moved_at === movedAt) throw new Error('This object has arrived already');
    if (input.kind === 'move' && movedAt === null) throw new Error('Only a stopped object can be moved');
    await this.raw.blockConcurrencyWhile(async () => {
      // Refused from here on, so nothing the object still does lands in the copy.
      this.record = { ...NO_RECORD, state: 'arriving', kind: input.kind, copy: input.copy, moved_at: movedAt };
      this.entriesLoaded = 0;
      await this.raw.deleteAlarm();
      await this.raw.deleteAll();
      this.raw.transactionSync(() => {
        for (const table of input.outline.tables) this.raw.exec(table.sql);
        this.keep({});
      });
    });
    return null;
  }

  private assertArriving(copy: string): void {
    if (this.record.state !== 'arriving' || this.record.copy !== copy) throw new Error('This copy broke off: the object starts again');
  }

  /** Writes a page and reads it back: what is stored has the hash of what was read at the source. */
  private loadRows(input: Extract<ObjectMoveStep, { step: 'loadRows' }>): null {
    this.assertArriving(input.copy);
    if (digestOf(input.text) !== input.digest) throw new Error(`A page of ${input.table} arrived damaged`);
    const rows = parsedText(RowsSchema, input.text), table = this.known(input.table);
    // A page whose answer was lost comes again, so a row that is there already is written over.
    const insert = `INSERT OR REPLACE INTO ${quoted(table.name)} (${table.columns.map(columnSql).join(', ')}) VALUES (${table.columns.map(() => '?').join(', ')})`;
    this.raw.transactionSync(() => {
      this.raw.exec('PRAGMA defer_foreign_keys = ON');
      for (const row of rows) this.raw.exec(insert, ...row.map(value => sqlValue(decodeMoved(value))));
    });
    if (rows.length > 0 && digestOf(`[${this.readRows(table, input.after, rows.length).rows.join(',')}]`) !== input.digest) throw new Error(`A page of ${input.table} is not stored as it was read`);
    return null;
  }

  private async loadEntries(input: Extract<ObjectMoveStep, { step: 'loadEntries' }>): Promise<null> {
    this.assertArriving(input.copy);
    if (digestOf(input.text) !== input.digest) throw new Error('A page of entries arrived damaged');
    const entries = parsedText(EntriesSchema, input.text);
    for (let start = 0; start < entries.length; start += PAGE_ENTRIES) {
      const part = entries.slice(start, start + PAGE_ENTRIES);
      await this.raw.put(Object.fromEntries(part.map(([key, value]) => [key, decodeMoved(value)])));
      const stored = await this.raw.get(part.map(([key]) => key));
      for (const [key, value] of part) if (!stored.has(key) || JSON.stringify(encodeMoved(stored.get(key))) !== JSON.stringify(value)) throw new Error('A page of entries is not stored as it was read');
    }
    return null;
  }

  private async end(input: Extract<ObjectMoveStep, { step: 'end' }>): Promise<null> {
    // The answer to it was lost: it is there.
    if (this.record.state === 'arrived' && this.record.copy === input.copy) return null;
    this.assertArriving(input.copy);
    let entries = 0;
    for (let after: string | null = null, more = true; more;) {
      const listed: Map<string, unknown> = await this.raw.list({ limit: PAGE_ENTRIES, ...(after === null ? {} : { startAfter: after }) });
      entries += listed.size;
      after = [...listed.keys()].at(-1) ?? after;
      more = listed.size === PAGE_ENTRIES;
    }
    if (entries !== input.entries) throw new Error(`${entries} of ${input.entries} entries arrived`);
    this.raw.transactionSync(() => {
      for (const table of input.outline.tables) {
        const rows = this.countRows(table.name);
        if (rows !== table.rows) throw new Error(`${rows} of ${table.rows} rows of ${table.name} arrived`);
        if (table.sequence !== null) {
          this.raw.exec('DELETE FROM sqlite_sequence WHERE name = ?', table.name);
          this.raw.exec('INSERT INTO sqlite_sequence(name, seq) VALUES (?, ?)', table.name, table.sequence);
        }
      }
      for (const statement of input.outline.schema) this.raw.exec(statement);
      for (const [table, columns] of Object.entries(this.policy().addresses ?? {})) {
        if (!input.outline.tables.some(({ name }) => name === table)) continue;
        for (const column of columns) for (const [old, now] of input.change) {
          this.raw.exec(`UPDATE ${quoted(table)} SET ${quoted(column)} = replace(${quoted(column)}, ?, ?) WHERE instr(${quoted(column)}, ?) > 0`, old, now, old);
        }
      }
      this.keep({ state: 'arrived', alarm: input.outline.movedAt === null ? null : input.outline.alarm });
    });
    this.restart();
    return null;
  }

  private async returned(): Promise<null> {
    if (this.record.state !== 'moved') return null;
    // The alarm goes back as the object starts again.
    this.keep({ state: 'none', moved_at: null, destination: null });
    this.restart();
    return null;
  }

  // --- The record ---

  /** The object starts again on what it now stores, once this call has answered. */
  private restart(): void {
    setTimeout(() => { void this.raw.sync().catch(() => {}).then(() => this.ctx.abort('Restarting after a move')); }, 0);
  }

  private countRows(table: string): number {
    return Number(this.raw.exec(`SELECT COUNT(*) AS n FROM ${quoted(table)}`).one().n);
  }

  private stored(): MoveRecord {
    if (this.raw.exec('SELECT 1 FROM sqlite_master WHERE name = ?', RECORD).toArray().length === 0) return NO_RECORD;
    const row = this.raw.exec(`SELECT state, kind, copy, moved_at, destination, alarm FROM ${RECORD}`).toArray()[0];
    return row === undefined ? NO_RECORD : RecordSchema.parse(row);
  }

  private keep(change: Partial<MoveRecord>): void {
    const next = { ...this.record, ...change };
    this.raw.exec(`CREATE TABLE IF NOT EXISTS ${RECORD}(id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL, kind TEXT, copy TEXT, moved_at TEXT, destination TEXT, alarm INTEGER)`);
    this.raw.exec(`INSERT OR REPLACE INTO ${RECORD}(id, state, kind, copy, moved_at, destination, alarm) VALUES (1, ?, ?, ?, ?, ?, ?)`, next.state, next.kind, next.copy, next.moved_at, next.destination, next.alarm);
    this.record = next;
  }

  private emptyBroken(): void {
    this.raw.transactionSync(() => {
      const virtual = this.raw.exec('PRAGMA table_list').toArray().filter(row => row.type === 'virtual').map(row => String(row.name));
      const names = this.raw.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map(row => String(row.name)).filter(isOwnTable);
      // A virtual table takes its own with it.
      this.raw.exec('PRAGMA defer_foreign_keys = ON');
      for (const name of [...virtual, ...names]) this.raw.exec(`DROP TABLE IF EXISTS ${quoted(name)}`);
      this.keep({ state: 'broken' });
    });
    void this.raw.blockConcurrencyWhile(async () => {
      for (let keys = [...(await this.raw.list({ limit: DELETE_KEYS })).keys()]; keys.length > 0; keys = [...(await this.raw.list({ limit: DELETE_KEYS })).keys()]) await this.raw.delete(keys);
    });
  }

  /** An object that is stopped or arriving has no alarm; on an install that is asleep one is only kept in the record. */
  private holdAlarms(): void {
    const { storage } = this.ctx;
    const held = () => this.record.state === 'moved' || this.record.state === 'arriving' || this.record.state === 'broken';
    const change = (alarm: number | null) => { if (this.record.alarm !== alarm) this.keep({ alarm }); };
    Object.defineProperties(storage, {
      getAlarm: { configurable: true, writable: true, value: async () => held() ? null : this.asleep ? this.record.alarm : this.raw.getAlarm() },
      setAlarm: { configurable: true, writable: true, value: async (at: number | Date) => { if (held()) return; if (this.asleep) change(Number(at)); else await this.raw.setAlarm(at); } },
      deleteAlarm: { configurable: true, writable: true, value: async () => { if (held()) return; if (this.asleep) change(null); else await this.raw.deleteAlarm(); } },
    });
  }

  /** Whether an alarm that fires now does nothing: the install is asleep, and the time is kept for when it wakes. */
  keepsAlarm(): boolean {
    if (this.refusal()) return true;
    if (!this.asleep) return false;
    if (this.record.alarm === null) this.keep({ alarm: Date.now() });
    return true;
  }
}
