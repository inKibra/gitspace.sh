// What people ask each other about a script waiting for approval (TEAMS-DESIGN §14): someone who may approve it asks a
// colleague to check it first, or says they don't have a value it asks for; someone whose agent waits for it and who
// can't approve it asks for help. A request is about the version as it was then: once the version is decided or
// replaced it is listed no longer, so nobody's "it looks right" carries over to other content. Kept beside the library
// (`ScriptLibrary`), whose versions it reads.
import { SCRIPT_ASK_KINDS, SCRIPT_ASK_STATES, type ScriptAsk } from '@gitspace/protocol/approved-scripts';
import { credentialMaterial } from '@gitspace/protocol-environment';
import { z } from 'zod';

interface AskRow extends Record<string, SqlStorageValue> {
  id: string; script_id: string; n: number; kind: string; about: string | null; from_principal: string; to_json: string; note: string | null;
  asked_at: number; state: string; answered_by: string | null; answer: string | null; name: string; project_id: string; workspace_id: string | null;
}
/** A request as stored, with its script's name and where its version came from. People are principal ids. */
export interface ScriptAskRecord {
  readonly id: string; readonly kind: ScriptAsk['kind']; readonly scriptId: string; readonly n: number; readonly script: string; readonly about: string | null;
  readonly projectId: string; readonly workspaceId: string | null; readonly from: string; readonly to: readonly string[]; readonly note: string | null; readonly at: string;
  readonly state: ScriptAsk['state']; readonly by: string | null; readonly answer: string | null;
}
const peopleSchema = z.array(z.string());

/** The requests about versions that still wait, as they were asked about. */
const LIVE = `SELECT a.id, a.script_id, a.n, a.kind, a.about, a.from_principal, a.to_json, a.note, a.asked_at, a.state, a.answered_by, a.answer, s.name, v.project_id, v.workspace_id
  FROM approved_script_asks a JOIN approved_scripts s ON s.id = a.script_id
  JOIN approved_script_versions v ON v.script_id = a.script_id AND v.n = a.n AND v.version_hash = a.version_hash AND v.state = 'pending'`;

function recordOf(row: AskRow): ScriptAskRecord {
  return {
    id: row.id, kind: z.enum(SCRIPT_ASK_KINDS).parse(row.kind), scriptId: row.script_id, n: row.n, script: row.name, about: row.about, projectId: row.project_id,
    workspaceId: row.workspace_id, from: row.from_principal, to: peopleSchema.parse(JSON.parse(row.to_json)), note: row.note, at: new Date(row.asked_at).toISOString(),
    state: z.enum(SCRIPT_ASK_STATES).parse(row.state), by: row.answered_by, answer: row.answer,
  };
}

/** Refuses a note or an answer that looks like the value itself. */
function refuseValue(text: string | null): void {
  if (text !== null && credentialMaterial.test(text)) throw new Error('That looks like a password or a key. Never write one here: everyone asked about the script reads it');
}

export class ScriptAskList {
  constructor(private readonly storage: Pick<DurableObjectStorage, 'sql' | 'transactionSync'>) {
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS approved_script_asks(
        id TEXT PRIMARY KEY, script_id TEXT NOT NULL, n INTEGER NOT NULL, version_hash TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('check', 'help', 'value')), about TEXT, from_principal TEXT NOT NULL, to_json TEXT NOT NULL, note TEXT,
        asked_at INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('open', 'yes', 'no')), answered_by TEXT, answered_at INTEGER, answer TEXT
      );
      CREATE INDEX IF NOT EXISTS approved_script_asks_by_script ON approved_script_asks(script_id, n);
    `);
  }

  /** Records a request; it takes the place of one of the same kind about the same thing by the same person. */
  ask(input: { readonly scriptId: string; readonly n: number; readonly versionHash: string; readonly kind: ScriptAsk['kind']; readonly about: string | null; readonly from: string; readonly to: readonly string[]; readonly note: string | null }, now = Date.now()): void {
    refuseValue(input.note);
    this.storage.transactionSync(() => {
      this.storage.sql.exec('DELETE FROM approved_script_asks WHERE script_id = ? AND n = ? AND kind = ? AND about IS ? AND from_principal = ?', input.scriptId, input.n, input.kind, input.about, input.from);
      this.storage.sql.exec(`INSERT INTO approved_script_asks(id, script_id, n, version_hash, kind, about, from_principal, to_json, note, asked_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
        crypto.randomUUID(), input.scriptId, input.n, input.versionHash, input.kind, input.about, input.from, JSON.stringify(input.to), input.note, now);
    });
  }

  /** Deletes every request about `scriptIds`, whose scripts are deleted, in the caller's transaction. */
  forget(scriptIds: readonly string[]): void {
    for (const id of scriptIds) this.storage.sql.exec('DELETE FROM approved_script_asks WHERE script_id = ?', id);
  }

  /** The live requests `principalId` sent or got, newest first. */
  of(principalId: string): ScriptAskRecord[] {
    return this.live().filter((ask) => ask.from === principalId || ask.to.includes(principalId));
  }

  /** The live requests about script `scriptId`, newest first. */
  about(scriptId: string): ScriptAskRecord[] {
    return this.live().filter((ask) => ask.scriptId === scriptId);
  }

  /** Answers request `askId` as `by`, one of the people it was sent to, while it is open. */
  answer(input: { readonly askId: string; readonly by: string; readonly answer: 'yes' | 'no'; readonly note: string | null }, now = Date.now()): ScriptAskRecord {
    refuseValue(input.note);
    return this.storage.transactionSync(() => {
      const ask = this.live().find((entry) => entry.id === input.askId && entry.to.includes(input.by));
      if (ask === undefined) throw new Error('No request to you waits under that id: the script may have been decided or changed since');
      if (ask.state !== 'open') throw new Error('Somebody answered it already');
      this.storage.sql.exec('UPDATE approved_script_asks SET state = ?, answered_by = ?, answered_at = ?, answer = ? WHERE id = ?', input.answer, input.by, now, input.note, ask.id);
      return { ...ask, state: input.answer, by: input.by, answer: input.note };
    });
  }

  private live(): ScriptAskRecord[] {
    return this.storage.sql.exec<AskRow>(`${LIVE} ORDER BY a.asked_at DESC, a.rowid DESC`).toArray().map(recordOf);
  }
}
