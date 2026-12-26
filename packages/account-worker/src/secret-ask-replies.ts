// What people say who have no value to give for something their project asks for, and what they are told: where to get
// one, or that they need none (`excused`), after which the project stops asking them. Held in `ProjectSecretsDO` beside
// the asks. One row a person and ask: telling again replaces it, and setting a value, or asking an excused person again,
// removes it. Never a value: a text that looks like one is refused.
import { credentialMaterial } from '@gitspace/protocol-environment';
import type { InputOf } from 'result-rpc';
import type { answerSecretAskContract } from '@gitspace/protocol/rpc-contract';

interface ReplyRow extends Record<string, SqlStorageValue> {
  project_id: string; name: string; principal_id: string; note: string; told_at: string;
  answer: 'where' | 'excused' | null; answer_text: string | null; answered_by: string | null;
}
export interface SecretAskReply {
  readonly projectId: string;
  readonly name: string;
  readonly principalId: string;
  readonly note: string;
  readonly toldAt: string;
  readonly answer: { readonly kind: 'where' | 'excused'; readonly text: string; readonly by: string } | null;
}
export type SecretAskAnswer = InputOf<typeof answerSecretAskContract['_def']['input']>['answer'];

const TEXT_MAX = 500;
/** `text` trimmed, once it is short enough and holds nothing that looks like a value. */
function plainText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length > TEXT_MAX) throw new Error(`Keep it under ${TEXT_MAX} characters`);
  if (credentialMaterial.test(trimmed)) throw new Error('That looks like a password or a key. Never send one here: everyone who manages these secrets can read it');
  return trimmed;
}

export class SecretAskReplies {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS secret_ask_replies(
        project_id TEXT NOT NULL, name TEXT NOT NULL, principal_id TEXT NOT NULL, note TEXT NOT NULL, told_at TEXT NOT NULL,
        answer TEXT CHECK (answer IN ('where', 'excused')), answer_text TEXT, answered_by TEXT,
        PRIMARY KEY(project_id, name, principal_id)
      );
    `);
  }

  /** The replies to `projectIds`' asks, oldest first. */
  list(projectIds: readonly string[]): SecretAskReply[] {
    return this.sql.exec<ReplyRow>('SELECT * FROM secret_ask_replies WHERE project_id IN (SELECT value FROM json_each(?)) ORDER BY told_at, principal_id', JSON.stringify(projectIds)).toArray().map((row) => ({
      projectId: row.project_id, name: row.name, principalId: row.principal_id, note: row.note, toldAt: row.told_at,
      answer: row.answer === null ? null : { kind: row.answer, text: row.answer_text ?? '', by: row.answered_by ?? '' },
    }));
  }

  /** Records that `principalId` has no value for an ask; an earlier answer no longer stands. */
  tell(input: { readonly projectId: string; readonly name: string; readonly principalId: string; readonly note: string }): void {
    this.sql.exec(`
      INSERT INTO secret_ask_replies(project_id, name, principal_id, note, told_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_id, name, principal_id) DO UPDATE SET note = excluded.note, told_at = excluded.told_at, answer = NULL, answer_text = NULL, answered_by = NULL
    `, input.projectId, input.name, input.principalId, plainText(input.note), new Date().toISOString());
  }

  /** Answers `principalId`, as `by`: only somebody waiting for an answer is told where or excused, and only somebody
   * excused is asked again. */
  answer(input: { readonly projectId: string; readonly name: string; readonly principalId: string; readonly answer: SecretAskAnswer; readonly by: string }): void {
    const { projectId, name, principalId, answer, by } = input;
    if (answer.kind === 'again') {
      const asked = this.sql.exec("DELETE FROM secret_ask_replies WHERE project_id = ? AND name = ? AND principal_id = ? AND answer = 'excused' RETURNING name", projectId, name, principalId).toArray();
      if (asked.length === 0) throw new Error(`They are asked for ${name} already`);
      return;
    }
    const text = answer.kind === 'where' ? plainText(answer.text) : '';
    if (answer.kind === 'where' && !text) throw new Error(`Say where to get ${name}`);
    const answered = this.sql.exec('UPDATE secret_ask_replies SET answer = ?, answer_text = ?, answered_by = ? WHERE project_id = ? AND name = ? AND principal_id = ? AND answer IS NULL RETURNING name',
      answer.kind, text, by, projectId, name, principalId).toArray();
    if (answered.length === 0) throw new Error(`Nobody waits for an answer about ${name} there any more: they added theirs, or someone else answered`);
  }

  /** Forgets what was said about an ask: `principalId`'s, or everyone's. */
  forget(projectId: string, name: string, principalId: string | null): void {
    this.sql.exec('DELETE FROM secret_ask_replies WHERE project_id = ? AND name = ? AND (? IS NULL OR principal_id = ?)', projectId, name, principalId, principalId);
  }
}
