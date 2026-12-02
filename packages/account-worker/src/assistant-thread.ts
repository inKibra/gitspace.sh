// The GitSpace assistant's memory of one thread for one asker (map §3, Q1): one object per Slack thread and asker, or
// per MCP client thread string and person, so one asker's subject, tool results and suggestions never reach another
// asker in the same Slack thread. It keeps the thread's subject, a bounded ledger of the agent's tool calls (tool,
// arguments, outcome and result size, never a result body), the last answers GitSpace wrote, and suggestions with their
// expiry. The agent runs here (`answer`, `assistant-agent.ts`), one run at a time; the question it answers is never
// stored. Every row is dropped ASSISTANT_THREAD_TTL_MS after the thread's last activity, by the one alarm set at that
// deadline.
import { z } from 'zod';
import { accountObject } from './account-objects.js';
import type { AssistantAgentRequest, AssistantAgentResult } from './assistant-agent.js';
import { base64url } from './github-api.js';
import { BudgetedDurableObject } from './storage-quarantine.js';

/** A thread is forgotten this long after its last activity. */
export const ASSISTANT_THREAD_TTL_MS = 14 * 24 * 60 * 60_000;
/** A suggestion can be used for this long after it is made (Q15). */
export const ASSISTANT_SUGGESTION_TTL_MS = 15 * 60_000;
/** Tool calls, answers and suggestions one thread keeps; older ones are deleted as new ones arrive. */
export const ASSISTANT_CALLS_KEPT = 100;
export const ASSISTANT_ANSWERS_KEPT = 10;
export const ASSISTANT_SUGGESTIONS_KEPT = 20;
/** Characters of a call's or suggestion's arguments (as JSON) and of an answer that are kept. */
export const ASSISTANT_ARGS_CHARACTERS = 2_000;
const ANSWER_CHARACTERS = 4_000;

export const ASSISTANT_THREAD_TABLES = `
  -- The thread: where it is (a Slack team, channel and thread timestamp, or none for MCP), whose it is, its subject,
  -- and when it is forgotten.
  CREATE TABLE IF NOT EXISTS assistant_thread (
    id INTEGER PRIMARY KEY CHECK (id = 1), surface TEXT NOT NULL CHECK (surface IN ('slack','mcp')), team_id TEXT, channel_id TEXT,
    thread_ts TEXT, principal_id TEXT NOT NULL, subject_kind TEXT CHECK (subject_kind IN ('workspace','project')), subject_id TEXT,
    created_at INTEGER NOT NULL, last_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
  );
  -- The agent's tool calls: the tool, its arguments (cut at ARGS_CHARACTERS), the outcome and the result's size.
  CREATE TABLE IF NOT EXISTS assistant_calls (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, tool TEXT NOT NULL, args_json TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('ok','refused','failed')), result_bytes INTEGER NOT NULL, run_id TEXT
  );
  -- Answers GitSpace wrote in this thread, for Share and follow-ups.
  CREATE TABLE IF NOT EXISTS assistant_answers (answer_id TEXT PRIMARY KEY, at INTEGER NOT NULL, text TEXT NOT NULL, shared_at INTEGER);
  -- Changes the asker may make with one click, each usable once until expires_at.
  CREATE TABLE IF NOT EXISTS assistant_suggestions (
    nonce TEXT PRIMARY KEY, at INTEGER NOT NULL, expires_at INTEGER NOT NULL, tool TEXT NOT NULL, args_json TEXT NOT NULL, title TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open','used','expired','failed')), used_at INTEGER, confirmation_id TEXT
  );
`;

/** What a thread is about: one workspace or one project. */
export const AssistantSubjectSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('workspace'), id: z.string().min(1) }),
  z.object({ kind: z.literal('project'), id: z.string().min(1) }),
]);
export type AssistantSubject = z.infer<typeof AssistantSubjectSchema>;

/** Where a thread is and whose it is: a Slack thread (`threadTs` is the thread's first message), or an MCP client's. */
export type AssistantThreadKey =
  | { surface: 'slack'; teamId: string; channelId: string; threadTs: string; principalId: string }
  | { surface: 'mcp'; principalId: string; client: string };

/** A thread as a follow-up reads it: its subject and the last answer GitSpace wrote in it. */
export interface AssistantThreadView { subject: AssistantSubject | null; lastAnswer: string | null }

export interface AssistantCall { tool: string; args: unknown; outcome: 'ok' | 'refused' | 'failed'; resultBytes: number; runId: string | null }
/** A ledger row: the call with its arguments as kept (JSON cut at ARGS_CHARACTERS), and when it was made. */
export interface AssistantCallRecord extends Omit<AssistantCall, 'args'> { at: number; argsJson: string }
export interface AssistantSuggestion { nonce: string; tool: string; argsJson: string; title: string; expiresAt: number }

async function sha256(text: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/** A thread's id: for Slack, base64url of the first 16 bytes of SHA-256 over `team|channel|thread_ts|principal`; for
 * MCP, base64url of SHA-256 over `mcp|principal|client`. The asker is in both, so two askers never share a thread. */
export async function assistantThreadId(key: AssistantThreadKey): Promise<string> {
  if (key.surface === 'slack') return base64url((await sha256(`${key.teamId}|${key.channelId}|${key.threadTs}|${key.principalId}`)).slice(0, 16));
  return base64url(await sha256(`mcp|${key.principalId}|${key.client}`));
}

/** The object of the thread `key` names. */
export async function assistantThread(env: Env, key: AssistantThreadKey): Promise<DurableObjectStub<AssistantThreadDO>> {
  return accountObject(env.ASSISTANT_THREADS, `${env.ACCOUNT_ID}:assistant:${await assistantThreadId(key)}`);
}

interface ThreadRow extends Record<string, SqlStorageValue> {
  surface: string; team_id: string | null; channel_id: string | null; thread_ts: string | null; principal_id: string;
  subject_kind: string | null; subject_id: string | null; expires_at: number;
}
const CallOutcomeSchema = z.enum(['ok', 'refused', 'failed']);

/** JSON of `value`, cut at ASSISTANT_ARGS_CHARACTERS. */
function argsJson(value: unknown): string {
  return (JSON.stringify(value) ?? 'null').slice(0, ASSISTANT_ARGS_CHARACTERS);
}

export class AssistantThreadDO extends BudgetedDurableObject {
  /** The run in progress, which the next one waits for: one run per thread at a time. */
  #running: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(ASSISTANT_THREAD_TABLES);
  }

  /** Opens the thread for `key`'s asker, starting it on first use, and moves its deadline. Refused when the stored
   * thread is another asker's or another place's. */
  async open(key: AssistantThreadKey): Promise<AssistantThreadView> {
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    const row = this.row();
    const place = key.surface === 'slack' ? [key.teamId, key.channelId, key.threadTs] : [null, null, null];
    if (row === undefined) {
      sql.exec('INSERT INTO assistant_thread(id, surface, team_id, channel_id, thread_ts, principal_id, created_at, last_at, expires_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)',
        key.surface, ...place, key.principalId, now, now, now + ASSISTANT_THREAD_TTL_MS);
    } else if (row.principal_id !== key.principalId || row.surface !== key.surface || row.team_id !== place[0] || row.channel_id !== place[1] || row.thread_ts !== place[2]) {
      throw new Error('This assistant thread is someone else’s');
    }
    await this.touch(now);
    const answer = sql.exec<{ text: string }>('SELECT text FROM assistant_answers ORDER BY at DESC, rowid DESC LIMIT 1').toArray()[0];
    return { subject: this.subject(), lastAnswer: answer?.text ?? null };
  }

  /** Sets what the thread is about. */
  async setSubject(principalId: string, subject: AssistantSubject | null): Promise<void> {
    this.owned(principalId);
    const parsed = subject === null ? null : AssistantSubjectSchema.parse(subject);
    this.ctx.storage.sql.exec('UPDATE assistant_thread SET subject_kind = ?, subject_id = ? WHERE id = 1', parsed?.kind ?? null, parsed?.id ?? null);
    await this.touch(Date.now());
  }

  /** Adds one tool call to the ledger, keeping the newest ASSISTANT_CALLS_KEPT. */
  async recordCall(principalId: string, call: AssistantCall): Promise<void> {
    this.owned(principalId);
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    sql.exec('INSERT INTO assistant_calls(at, tool, args_json, outcome, result_bytes, run_id) VALUES (?, ?, ?, ?, ?, ?)',
      now, call.tool, argsJson(call.args), CallOutcomeSchema.parse(call.outcome), call.resultBytes, call.runId);
    sql.exec('DELETE FROM assistant_calls WHERE seq <= (SELECT MAX(seq) FROM assistant_calls) - ?', ASSISTANT_CALLS_KEPT);
    await this.touch(now);
  }

  /** The ledger, oldest first. */
  calls(principalId: string): AssistantCallRecord[] {
    this.owned(principalId);
    return this.ctx.storage.sql.exec<{ at: number; tool: string; args_json: string; outcome: string; result_bytes: number; run_id: string | null }>(
      'SELECT at, tool, args_json, outcome, result_bytes, run_id FROM assistant_calls ORDER BY seq').toArray()
      .map((row) => ({ at: row.at, tool: row.tool, argsJson: row.args_json, outcome: CallOutcomeSchema.parse(row.outcome), resultBytes: row.result_bytes, runId: row.run_id }));
  }

  /** Keeps an answer GitSpace wrote (cut at ANSWER_CHARACTERS), and the newest ASSISTANT_ANSWERS_KEPT; returns its id. */
  async recordAnswer(principalId: string, text: string): Promise<string> {
    this.owned(principalId);
    const now = Date.now();
    const answerId = crypto.randomUUID();
    const sql = this.ctx.storage.sql;
    sql.exec('INSERT INTO assistant_answers(answer_id, at, text) VALUES (?, ?, ?)', answerId, now, text.slice(0, ANSWER_CHARACTERS));
    sql.exec('DELETE FROM assistant_answers WHERE rowid NOT IN (SELECT rowid FROM assistant_answers ORDER BY at DESC, rowid DESC LIMIT ?)', ASSISTANT_ANSWERS_KEPT);
    await this.touch(now);
    return answerId;
  }

  /** Records a suggestion, usable once for ASSISTANT_SUGGESTION_TTL_MS; the newest ASSISTANT_SUGGESTIONS_KEPT are kept. */
  async suggest(principalId: string, input: { tool: string; args: unknown; title: string }): Promise<AssistantSuggestion> {
    this.owned(principalId);
    const now = Date.now();
    const suggestion: AssistantSuggestion = {
      nonce: base64url(crypto.getRandomValues(new Uint8Array(16))), tool: input.tool, argsJson: argsJson(input.args), title: input.title, expiresAt: now + ASSISTANT_SUGGESTION_TTL_MS,
    };
    const sql = this.ctx.storage.sql;
    sql.exec("INSERT INTO assistant_suggestions(nonce, at, expires_at, tool, args_json, title, state) VALUES (?, ?, ?, ?, ?, ?, 'open')",
      suggestion.nonce, now, suggestion.expiresAt, suggestion.tool, suggestion.argsJson, suggestion.title);
    sql.exec("UPDATE assistant_suggestions SET state = 'expired' WHERE state = 'open' AND expires_at <= ?", now);
    sql.exec('DELETE FROM assistant_suggestions WHERE rowid NOT IN (SELECT rowid FROM assistant_suggestions ORDER BY at DESC, rowid DESC LIMIT ?)', ASSISTANT_SUGGESTIONS_KEPT);
    await this.touch(now);
    return suggestion;
  }

  /** Spends an open, unexpired suggestion: it is marked used before the caller runs it, so it runs once. */
  async useSuggestion(principalId: string, nonce: string): Promise<AssistantSuggestion> {
    this.owned(principalId);
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    sql.exec("UPDATE assistant_suggestions SET state = 'expired' WHERE state = 'open' AND expires_at <= ?", now);
    const used = sql.exec<{ tool: string; args_json: string; title: string; expires_at: number }>(
      "UPDATE assistant_suggestions SET state = 'used', used_at = ? WHERE nonce = ? AND state = 'open' RETURNING tool, args_json, title, expires_at", now, nonce).toArray()[0];
    if (used === undefined) throw new Error('This suggestion expired or was already used');
    await this.touch(now);
    return { nonce, tool: used.tool, argsJson: used.args_json, title: used.title, expiresAt: used.expires_at };
  }

  /** Answers `request` with the assistant's agent, as the thread's asker, after any run already in progress. Its tool
   * calls and suggestions are kept here; the question is not. */
  async answer(request: AssistantAgentRequest): Promise<AssistantAgentResult> {
    this.owned(request.principalId);
    const run = this.#running.then(async () => {
      // Loaded on the first run, not at startup: the account worker's startup is near Cloudflare's limit (`GhostDO`).
      const { runAssistant } = await import('./assistant-agent.js');
      return runAssistant(this.env, { recordCall: (principalId, call) => this.recordCall(principalId, call), suggest: (principalId, input) => this.suggest(principalId, input) }, request);
    });
    this.#running = run.catch(() => undefined);
    return run;
  }

  /** The thread's deadline: past it, every row is deleted; before it (activity moved it), the alarm is set again. */
  override async alarm(): Promise<void> {
    const row = this.row();
    if (row === undefined) return;
    if (row.expires_at > Date.now()) {
      await this.ctx.storage.setAlarm(row.expires_at);
      return;
    }
    for (const table of ['assistant_calls', 'assistant_answers', 'assistant_suggestions', 'assistant_thread']) this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
  }

  private row(): ThreadRow | undefined {
    return this.ctx.storage.sql.exec<ThreadRow>('SELECT * FROM assistant_thread WHERE id = 1').toArray()[0];
  }

  private subject(): AssistantSubject | null {
    const row = this.row();
    return row?.subject_kind == null || row.subject_id === null ? null : AssistantSubjectSchema.parse({ kind: row.subject_kind, id: row.subject_id });
  }

  /** Refuses anyone but the thread's asker, and a thread not opened yet or forgotten. */
  private owned(principalId: string): void {
    const row = this.row();
    if (row === undefined) throw new Error('This assistant thread is not open');
    if (row.principal_id !== principalId) throw new Error('This assistant thread is someone else’s');
  }

  /** Moves the deadline to ASSISTANT_THREAD_TTL_MS after `now`, and the alarm with it. */
  private async touch(now: number): Promise<void> {
    const expiresAt = now + ASSISTANT_THREAD_TTL_MS;
    this.ctx.storage.sql.exec('UPDATE assistant_thread SET last_at = ?, expires_at = ? WHERE id = 1', now, expiresAt);
    await this.ctx.storage.setAlarm(expiresAt);
  }
}
