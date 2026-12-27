import { accountObject, isObjectCall, spaceContextName, spaceContextNames } from './account-objects.js';
import { acrossRelease, ReleaseUpdatingError } from './release-worker.js';
import { WORKER_VERSION } from './storage-quarantine.js';

// A workspace whose ids are long has two names for its context object (`spaceContextNames`): the old one, past Cell's
// key limit, and the compact one. What the old-named object holds moves to the compact one once, when the compact one
// is first called. The old object then takes no more writes and sends its callers on, so code that still calls it by
// the old name (an object not yet on a new release, or the release before it) reads and writes the same record. It
// keeps its rows. This release moves nothing by itself: its callers still use the old name on Cloudflare.

/** How the refusal of an object whose rows moved starts; its caller goes on to the compact name. */
export const CONTEXT_MOVED = 'This workspace’s record moved to its compact name';
/** How the refusal of a compact-named object starts that has not yet taken over; its caller has it do so, then repeats. */
export const CONTEXT_UNSETTLED = 'This workspace’s record has not been taken over from its old name yet';
/** How Cell refuses a name past its key limit, before any object opens: nothing can be stored under such a name. */
const NO_CELL_KEY = /\ba Durable Object name this long \(\d+ characters\) has no cell key\b/u;

/** Characters of rows one page carries; a page always holds at least one row. A Workers RPC message is at most 32 MiB. */
const PAGE_CHARACTERS = 4 * 1024 * 1024;
const ROW_ID = '_move_rowid';

type Row = Record<string, SqlStorageValue>;
interface ContextIdentity { projectId: string; spaceId: string }
export interface HandOverRequest extends ContextIdentity {
  /** The schema version of the object that asks: rows move only between objects of one schema. */
  schema: number;
  /** The asker holds rows of its own, so it can take over from an empty object only. */
  onlyEmpty: boolean;
}
export type HandOver =
  /** The object is marked moved; these are its tables with rows, and how many. */
  | { status: 'moved'; tables: { name: string; rows: number }[] }
  /** Nothing was marked: it holds rows and the asker does too. */
  | { status: 'holds' }
  /** Nothing was marked: its code is of another release than the asker's. */
  | { status: 'other-release' };
export interface HandOverPage { rows: Row[]; next: number | null }

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The move as one context object keeps it: `moved` in an old-named object, `taking` then `settled` in a compact-named
 * one. An object with one name for its workspace has none of them. */
export class ContextMove {
  #state: 'moved' | 'taking' | 'settled' | null;
  #compact: boolean | null = null;
  #takingOver: Promise<void> | null = null;

  constructor(private readonly ctx: DurableObjectState, private readonly env: Env) {
    const kept = ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_context_move'").toArray().length > 0;
    this.#state = kept ? ctx.storage.sql.exec<{ state: 'moved' | 'taking' | 'settled' }>('SELECT state FROM _context_move WHERE id = 1').toArray()[0]?.state ?? null : null;
  }

  /** Called before every read and write of the record. Throws where this object is not the one that answers: it moved,
   * or it has yet to take over. Nothing was done, so the caller may repeat the call. */
  assertHome(identity: ContextIdentity): void {
    if (this.#state === 'settled') return;
    if (this.#state === 'moved') throw new Error(`${CONTEXT_MOVED}.`);
    // On a Cell install the compact-named object is the only one there ever was.
    if (this.#state === null && (this.env.CELL_OBJECT_KEYS === 'true' || !this.#isCompact(identity))) return;
    throw new Error(`${CONTEXT_UNSETTLED}.`);
  }

  /** Takes over what the old-named object of this workspace holds. A second call waits for the first; one after a
   * failure starts again, the old object still holding every row. */
  takeOver(identity: ContextIdentity): Promise<void> {
    this.#takingOver ??= this.#takeOver(identity).finally(() => { this.#takingOver = null; });
    return this.#takingOver;
  }

  async #takeOver(identity: ContextIdentity): Promise<void> {
    if (this.#state === 'settled') return;
    if (!this.#isCompact(identity)) throw new Error('This context object takes over from no other');
    const onlyEmpty = this.#state === null && this.#tables().some(table => table.name !== 'inspector_meta' && table.rows > 0);
    // Kept before the old object is asked: from its mark on, this object is the one to finish.
    if (!onlyEmpty) this.#keep('taking');
    await this.ctx.storage.sync();
    // A new stub for each call: the one an object failed on stays broken.
    const old = () => accountObject(this.env.SPACE_CONTEXT, spaceContextNames(this.env.ACCOUNT_ID, identity.projectId, identity.spaceId).old);
    let answer: HandOver;
    try {
      answer = await acrossRelease(async () => await old().handOver({ projectId: identity.projectId, spaceId: identity.spaceId, schema: this.#schema(), onlyEmpty }));
    } catch (error) {
      if (!(error instanceof Error && NO_CELL_KEY.test(error.message))) throw error;
      this.#keep('settled');
      return;
    }
    if (answer.status === 'holds') throw new Error(`Workspace ${identity.spaceId} has a goal, journal or guide under both its old and its compact name; neither was changed. Report this to GitSpace.`);
    if (answer.status === 'other-release') {
      if (WORKER_VERSION !== undefined) await old().restartForRelease(WORKER_VERSION);
      throw new ReleaseUpdatingError();
    }
    if (answer.tables.length > 0) await this.#copy(answer.tables, async (table, after) => await old().handOverRows(table, after));
    else this.#keep('settled');
  }

  async #copy(tables: { name: string; rows: number }[], page: (table: string, after: number) => Promise<HandOverPage>): Promise<void> {
    const sql = this.ctx.storage.sql, own = this.#tables().map(table => table.name);
    const unknown = tables.find(table => !own.includes(table.name));
    if (unknown) throw new Error(`The old-named context object holds a table this release does not know: ${unknown.name}`);
    // What an interrupted copy left.
    this.ctx.storage.transactionSync(() => { for (const name of own) sql.exec(`DELETE FROM ${quoted(name)}`); });
    for (const { name } of tables) {
      for (let after: number | null = 0; after !== null;) {
        const { rows, next }: HandOverPage = await page(name, after);
        this.ctx.storage.transactionSync(() => {
          for (const row of rows) {
            const columns = Object.keys(row);
            sql.exec(`INSERT INTO ${quoted(name)} (${columns.map(quoted).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, ...Object.values(row));
          }
        });
        after = next;
      }
    }
    const copied = new Map(this.#tables().map(table => [table.name, table.rows]));
    const short = tables.find(table => copied.get(table.name) !== table.rows);
    if (short) throw new Error(`Copied ${copied.get(short.name) ?? 0} of ${short.rows} rows of ${short.name}; the workspace’s record stays where it was and the copy starts again`);
    this.#keep('settled');
  }

  /** The old-named object's half: marks it moved and says what it holds. Asked again, it answers the same. */
  handOver(input: HandOverRequest): HandOver {
    const { old, compact } = spaceContextNames(this.env.ACCOUNT_ID, input.projectId, input.spaceId);
    if (old === compact || !this.env.SPACE_CONTEXT.idFromName(old).equals(this.ctx.id)) throw new Error('This context object hands over to no other');
    if (input.schema !== this.#schema()) return { status: 'other-release' };
    const tables = this.#tables().filter(table => table.rows > 0);
    // A workspace that was only read holds its identity and nothing else.
    const holds = tables.some(table => table.name !== 'inspector_meta');
    if (holds && input.onlyEmpty) return { status: 'holds' };
    if (this.#state !== 'moved') this.#keep('moved');
    return { status: 'moved', tables: holds ? tables : [] };
  }

  /** The rows of `table` after rowid `after`, in rowid order, of an object that moved. */
  handOverRows(table: string, after: number): HandOverPage {
    if (this.#state !== 'moved') throw new Error('This context object has not handed over');
    if (!this.#tables().some(({ name }) => name === table)) throw new Error(`This context object has no table ${table}`);
    const rows: Row[] = [];
    let characters = 0, last = after;
    for (const { [ROW_ID]: rowId, ...row } of this.ctx.storage.sql.exec<Row>(`SELECT rowid AS ${ROW_ID}, * FROM ${quoted(table)} WHERE rowid > ? ORDER BY rowid`, after)) {
      if (characters >= PAGE_CHARACTERS) return { rows, next: last };
      rows.push(row);
      last = Number(rowId);
      for (const value of Object.values(row)) characters += typeof value === 'string' ? value.length : value instanceof ArrayBuffer ? value.byteLength : 8;
    }
    return { rows, next: null };
  }

  #isCompact(identity: ContextIdentity): boolean {
    if (this.#compact === null) {
      const { old, compact } = spaceContextNames(this.env.ACCOUNT_ID, identity.projectId, identity.spaceId);
      this.#compact = old !== compact && this.env.SPACE_CONTEXT.idFromName(compact).equals(this.ctx.id);
    }
    return this.#compact;
  }

  #keep(state: 'moved' | 'taking' | 'settled'): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS _context_move (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL, at TEXT NOT NULL)');
      this.ctx.storage.sql.exec('INSERT OR REPLACE INTO _context_move (id, state, at) VALUES (1, ?, ?)', state, new Date().toISOString());
    });
    this.#state = state;
  }

  #schema(): number {
    return this.ctx.storage.sql.exec<{ version: number }>('SELECT COALESCE(MAX(version), 0) AS version FROM _inspector_schema_migrations').one().version;
  }

  /** The record's tables, and how many rows each holds. */
  #tables(): { name: string; rows: number }[] {
    const sql = this.ctx.storage.sql;
    return sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'inspector\\_%' ESCAPE '\\'").toArray()
      .map(({ name }) => ({ name, rows: sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM ${quoted(name)}`).one().count }));
  }
}

/** A workspace's context: its goal, workflow, rubric, journal, Review Guide and review threads. Every caller reaches it
 * through here. A call to an object that moved goes on to the compact name, and one to a compact-named object that has
 * yet to take over waits until it has; both refuse before doing anything, so the call is repeated safely. */
export function spaceContext(env: Env, accountId: string, projectId: string, spaceId: string) {
  const names = spaceContextNames(accountId, projectId, spaceId);
  let home = accountObject(env.SPACE_CONTEXT, spaceContextName(env, accountId, projectId, spaceId));
  if (names.old === names.compact) return home;
  return new Proxy(home, {
    get(target, property) {
      if (!isObjectCall(property)) return Reflect.get(target, property, target);
      return async (...args: unknown[]): Promise<unknown> => {
        // At most one refusal of each kind: the old name's, then the compact name's.
        for (let refusals = 0; ; refusals++) {
          const called = home;
          const member: unknown = Reflect.get(called, property, called);
          if (typeof member !== 'function') return member;
          try { return await Reflect.apply(member, called, args); }
          catch (error) {
            const refusal = refusals < 2 && error instanceof Error ? error.message : '';
            if (refusal.includes(CONTEXT_MOVED)) home = accountObject(env.SPACE_CONTEXT, names.compact);
            else if (refusal.includes(CONTEXT_UNSETTLED)) await called.takeOver({ projectId, spaceId });
            else throw error;
          }
        }
      };
    },
  });
}
