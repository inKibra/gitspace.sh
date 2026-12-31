// The GitSpace assistant's memory of one thread for one asker (map §3, Q1): one object per Slack thread and asker, or
// per MCP client thread string and person, so one asker's subject and tool results never reach another asker in the same
// Slack thread. A Slack thread keeps its subject, a bounded ledger of the agent's tool calls (tool, arguments, outcome
// and result size, never a result body) and the last answers GitSpace wrote. The agent runs here (`answer`,
// `assistant-agent.ts`), one run at a time; the question it answers is never stored. It also keeps the prompts sent to
// workspaces from it and posts how they end (`assistant_tasks`, `assistant-tasks.ts`). A thread of Slack's Agents
// & AI Apps surface keeps the channel it is about and the subject its title names (`assistant_slack_view`), no message
// text. An MCP thread is a chat (`assistant-chat.ts`): the app that asks has no other record of what was said. Every row
// is dropped ASSISTANT_THREAD_TTL_MS after the thread's last activity, by the one alarm set at that deadline.
// The same class also holds each person's own chat with GitSpace, in an object of its own (`assistant-chat.ts`), with none
// of the thread's rows and no deadline. It is no class of its own because Cloudflare refuses a Worker that lacks a class
// an install has objects of, which is what going back a release would be.
import { z } from 'zod';
import { accountObject } from './account-objects.js';
import type { AssistantAgentRequest, AssistantAgentResult } from './assistant-agent.js';
import { AssistantBrowser, BROWSE_MS, browserHost, type Browse, type BrowseView } from './assistant-browser.js';
import type { ProjectViewer } from './project-authority.js';
import type { AssistantTask } from './assistant-tasks.js';
import { ASSISTANT_REQUEST_PREFIX } from './automation-turns.js';
import { base64url } from './github-api.js';
import { AssistantChat, CHAT_HITS, type ChatCursor, type ChatQuestion, type ChatRow, type ChatRows } from './assistant-chat.js';
import type { ChangedWorkspace } from './assistant-changes.js';
import { AssistantSubjectSchema, type AssistantSubject } from './assistant-subject.js';
import type { AutomationTurnReport } from './project-automations.js';
import { BudgetedDurableObject } from './storage-quarantine.js';
import type { RuntimeRun } from '@gitspace/protocol-runtime/session-controls';

/** A thread is forgotten this long after its last activity. */
export const ASSISTANT_THREAD_TTL_MS = 14 * 24 * 60 * 60_000;
/** Tool calls and answers one thread keeps; older ones are deleted as new ones arrive. */
export const ASSISTANT_CALLS_KEPT = 100;
export const ASSISTANT_ANSWERS_KEPT = 10;
/** Characters of a call's arguments (as JSON) and of an answer that are kept. */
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
  -- Changes a release until 2026-12 only suggested; the assistant makes them itself now.
  DROP TABLE IF EXISTS assistant_suggestions;
  -- Prompts the assistant sent a workspace for the asker (assistant-tasks.ts), watched by that workspace: who asked for
  -- it (actor_json, set once they were told it was sent), how its turn ended (outcome, from the workspace's report), and
  -- whether that was posted to the Slack thread (posted; slack_ts is of a release that also posted the start).
  CREATE TABLE IF NOT EXISTS assistant_tasks (
    request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, workspace_id TEXT NOT NULL, actor_json TEXT, at INTEGER NOT NULL,
    outcome TEXT CHECK (outcome IN ('finished','failed','withdrawn','asked')), ended_at INTEGER,
    posted TEXT NOT NULL DEFAULT 'none' CHECK (posted IN ('none','started','ended')), slack_ts TEXT
  );
  -- A thread of Slack's Agents & AI Apps surface (one row, present once Slack said it opened): the channel it is about
  -- (context_channel_id, null for none) and the subject its title was set to ('<kind>:<id>', null until set).
  CREATE TABLE IF NOT EXISTS assistant_slack_view (
    id INTEGER PRIMARY KEY CHECK (id = 1), context_channel_id TEXT, titled TEXT
  );
`;

/** Task rows a thread keeps; older ones are deleted as new ones arrive. */
export const ASSISTANT_TASKS_KEPT = 20;
/** Who sent a task's prompt: the Slack user, acting as the thread's asker. */
export const AssistantTaskActorSchema = z.object({ surface: z.literal('slack'), teamId: z.string(), slackUserId: z.string() });
export type AssistantTaskActor = z.infer<typeof AssistantTaskActorSchema>;
const TaskOutcomeSchema = z.enum(['finished', 'failed', 'withdrawn', 'asked']);
interface TaskRow extends Record<string, SqlStorageValue> {
  request_id: string; project_id: string; workspace_id: string; actor_json: string | null; outcome: string | null; posted: string;
}

/** Delivers a workspace's report on an assistant task's turn to the thread its request id names
 * (`assistant:<threadId>:<nonce>`). */
export function assistantTurnChanged(env: Env, report: AutomationTurnReport): Promise<void> {
  const threadId = report.requestId.slice(ASSISTANT_REQUEST_PREFIX.length).split(':')[0] ?? '';
  return accountObject(env.ASSISTANT_THREADS, assistantThreadName(env.ACCOUNT_ID, threadId)).runTurnChanged(report);
}

/** Where a thread is and whose it is: a Slack thread (`threadTs` is the thread's first message), or an MCP client's. */
export type AssistantThreadKey =
  | { surface: 'slack'; teamId: string; channelId: string; threadTs: string; principalId: string }
  | { surface: 'mcp'; principalId: string; client: string };

/** A thread as a follow-up reads it: its subject and the last answer GitSpace wrote in it. */
export interface AssistantThreadView { subject: AssistantSubject | null; lastAnswer: string | null }
/** A thread of Slack's Agents & AI Apps surface: the channel it is about, and the subject its title was set to. */
export interface AssistantSlackView { contextChannel: string | null; titled: string | null }

export interface AssistantCall { tool: string; args: unknown; outcome: 'ok' | 'refused' | 'failed'; resultBytes: number; runId: string | null }
/** A ledger row: the call with its arguments as kept (JSON cut at ARGS_CHARACTERS), and when it was made. */
export interface AssistantCallRecord extends Omit<AssistantCall, 'args'> { at: number; argsJson: string }

async function sha256(text: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/** A thread's id: for Slack, base64url of the first 16 bytes of SHA-256 over `team|channel|thread_ts|principal`; for
 * MCP, base64url of SHA-256 over `mcp|principal|client`. The asker is in both, so two askers never share a thread. */
export async function assistantThreadId(key: AssistantThreadKey): Promise<string> {
  if (key.surface === 'slack') return base64url((await sha256(`${key.teamId}|${key.channelId}|${key.threadTs}|${key.principalId}`)).slice(0, 16));
  return base64url(await sha256(`mcp|${key.principalId}|${key.client}`));
}

/** The name of thread `threadId`'s object in account `accountId`. */
export function assistantThreadName(accountId: string, threadId: string): string {
  return `${accountId}:assistant:${threadId}`;
}

/** The object of the thread `key` names. */
export async function assistantThread(env: Env, key: AssistantThreadKey): Promise<DurableObjectStub<AssistantThreadDO>> {
  return accountObject(env.ASSISTANT_THREADS, assistantThreadName(env.ACCOUNT_ID, await assistantThreadId(key)));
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
  /** The browser of the answers given here. */
  readonly #browser = new AssistantBrowser();
  /** The run in progress, which the next one waits for: one run per thread at a time. */
  #running: Promise<unknown> = Promise.resolve();
  /** The task post in progress, which the next one waits for, so a report and a start never post the same end twice. */
  #posting: Promise<unknown> = Promise.resolve();
  /** How a task's run is read when its turn ends; replaced only by tests, which have no workspace runtime. */
  // Loaded on the first read, not at startup: the account worker's startup is near Cloudflare's limit (`GhostDO`).
  readTaskRun: (actor: AssistantTaskActor, task: AssistantTask) => Promise<RuntimeRun | null> = async (actor, task) => (await import('./assistant-tasks.js')).readAssistantTaskRun(this.env, actor, task);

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

  /** Marks the thread as one of Slack's Agents & AI Apps surface, about `contextChannel` (null: about no channel). */
  async setSlackContext(principalId: string, contextChannel: string | null): Promise<void> {
    this.owned(principalId);
    this.ctx.storage.sql.exec('INSERT INTO assistant_slack_view(id, context_channel_id) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET context_channel_id = excluded.context_channel_id', contextChannel);
    await this.touch(Date.now());
  }

  /** The thread as Slack's Agents & AI Apps surface opened it; null for any other thread, and one not opened yet. */
  slackView(principalId: string): AssistantSlackView | null {
    if (this.row() === undefined) return null;
    this.owned(principalId);
    const row = this.ctx.storage.sql.exec<{ context_channel_id: string | null; titled: string | null }>('SELECT context_channel_id, titled FROM assistant_slack_view WHERE id = 1').toArray()[0];
    return row === undefined ? null : { contextChannel: row.context_channel_id, titled: row.titled };
  }

  /** Records the subject (`<kind>:<id>`) the thread's Slack title was set to. */
  async setSlackTitled(principalId: string, titled: string): Promise<void> {
    this.owned(principalId);
    this.ctx.storage.sql.exec('UPDATE assistant_slack_view SET titled = ? WHERE id = 1', titled);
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

  /** The text of answer `answerId` for its asker to share, once: it is marked shared, and a second share is refused. */
  async shareAnswer(principalId: string, answerId: string): Promise<string> {
    this.owned(principalId);
    const now = Date.now();
    const shared = this.ctx.storage.sql.exec<{ text: string }>('UPDATE assistant_answers SET shared_at = ? WHERE answer_id = ? AND shared_at IS NULL RETURNING text', now, answerId).toArray()[0];
    if (shared === undefined) throw new Error('This answer was already shared or is no longer kept');
    await this.touch(now);
    return shared.text;
  }

  // ── A chat (`assistant-chat.ts`): a person's own, in an object of its own beside the threads ──

  #chat: AssistantChat | null = null;
  /** The chat of `principalId`, which this object then is. */
  private chat(principalId: string): AssistantChat {
    this.#chat ??= new AssistantChat(this.ctx.storage, this.env, this.#browser);
    this.#chat.own(principalId);
    return this.#chat;
  }
  chatPage(principalId: string, at: ChatCursor): ChatRows { return this.chat(principalId).page(at); }
  chatSearch(principalId: string, query: string): ChatRow[] { return this.chat(principalId).search(query, CHAT_HITS); }
  chatEntry(principalId: string, id: string): ChatRow { return this.chat(principalId).entry(id); }
  chatAsk(principalId: string, asked: ChatQuestion): ChatRow { return this.chat(principalId).ask(asked); }
  /** The answer to `id` as it is written, a line of JSON for each `ChatWritten`; it ends when the answer is there. */
  chatFollow(principalId: string, id: string): ReadableStream<Uint8Array> { return this.chat(principalId).follow(id); }
  chatStarted(principalId: string, id: string, workspace: ChangedWorkspace): ChatRow { return this.chat(principalId).started(id, workspace); }
  chatDelete(principalId: string, id: string): void { this.chat(principalId).delete(id); }
  chatClear(principalId: string): void { this.chat(principalId).clear(); }
  /** Whether anything is in the chat; nothing of it is read. */
  chatHeld(principalId: string): boolean { return this.chat(principalId).held(); }

  // ── A conversation an app has for its person over MCP: a chat too, forgotten with the thread ──

  /** Keeps the question and starts answering it. */
  async threadAsk(key: AssistantThreadKey, asked: ChatQuestion): Promise<void> {
    await this.open(key);
    this.chat(key.principalId).ask(asked);
  }
  /** The thread's last exchange, after waiting at most `ms` for its answer. */
  async threadWait(principalId: string, ms: number): Promise<ChatRow> {
    this.owned(principalId);
    const chat = this.chat(principalId), last = chat.page({}).rows.at(-1);
    if (last === undefined) throw new Error('Nothing was asked in this thread');
    await chat.written(last.id, ms);
    return chat.entry(last.id);
  }
  /** Uses this thread's browser for an app that browses itself (`assistant.browse`). */
  async threadBrowse(key: AssistantThreadKey, asked: Browse, caller: ProjectViewer): Promise<BrowseView> {
    await this.open(key);
    return this.#browser.browse(browserHost(this.env, caller), asked, AbortSignal.timeout(BROWSE_MS));
  }

  /** Answers `request` with the assistant's agent, as the thread's asker, after any run already in progress. Its tool
   * calls are kept here; the question is not. */
  async answer(request: AssistantAgentRequest): Promise<AssistantAgentResult> {
    this.owned(request.principalId);
    const thread = this.row();
    const run = this.#running.then(async () => {
      // Loaded on the first run, not at startup: the account worker's startup is near Cloudflare's limit (`GhostDO`).
      const [{ runAssistant }, { assistantTaskRequestId }] = await Promise.all([import('./assistant-agent.js'), import('./assistant-tasks.js')]);
      const slackId = thread === undefined || thread.team_id === null || thread.channel_id === null || thread.thread_ts === null ? null
        : await assistantThreadId({ surface: 'slack', teamId: thread.team_id, channelId: thread.channel_id, threadTs: thread.thread_ts, principalId: thread.principal_id });
      return runAssistant(this.env, {
        recordCall: (principalId, call) => this.recordCall(principalId, call),
        ...slackId === null ? {} : { taskId: (nonce: string) => assistantTaskRequestId(slackId, nonce) },
      }, this.#browser, request);
    });
    this.#running = run.catch(() => undefined);
    return run;
  }

  /** The asker was told that prompt `task.requestId` was sent: kept, and followed by its end if the workspace already
   * reported it. */
  async taskStarted(principalId: string, actor: AssistantTaskActor, task: AssistantTask): Promise<void> {
    this.owned(principalId);
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    sql.exec('INSERT INTO assistant_tasks(request_id, project_id, workspace_id, actor_json, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(request_id) DO UPDATE SET actor_json = excluded.actor_json WHERE actor_json IS NULL',
      task.requestId, task.projectId, task.workspaceId, JSON.stringify(AssistantTaskActorSchema.parse(actor)), now);
    sql.exec('DELETE FROM assistant_tasks WHERE rowid NOT IN (SELECT rowid FROM assistant_tasks ORDER BY at DESC, rowid DESC LIMIT ?)', ASSISTANT_TASKS_KEPT);
    await this.touch(now);
    await this.post(task.requestId);
  }

  /** A watched turn's report from its workspace (`automation-turns.ts`). Its end is kept and posted once; a report
   * for a thread that is not a Slack thread, or that arrives again, posts nothing. A report that arrives before the
   * answer that sent the prompt is posted waits for it (`taskStarted`). */
  async runTurnChanged(report: AutomationTurnReport): Promise<void> {
    if (this.row()?.surface !== 'slack') return;
    const sql = this.ctx.storage.sql;
    sql.exec('INSERT OR IGNORE INTO assistant_tasks(request_id, project_id, workspace_id, at) VALUES (?, ?, ?, ?)', report.requestId, report.projectId, report.workspaceId, Date.now());
    if (report.state === 'ended') sql.exec('UPDATE assistant_tasks SET outcome = ?, ended_at = ? WHERE request_id = ? AND workspace_id = ? AND outcome IS NULL', report.outcome, Date.now(), report.requestId, report.workspaceId);
    await this.post(report.requestId);
  }

  /** Posts to the Slack thread how task `requestId` ended, once it did and its start is recorded. Recorded once it is sent;
   * a failed post throws and is sent by the next report or start. */
  private post(requestId: string): Promise<void> {
    const next = this.#posting.then(async () => {
      const sql = this.ctx.storage.sql;
      const row = sql.exec<TaskRow>('SELECT request_id, project_id, workspace_id, actor_json, outcome, posted FROM assistant_tasks WHERE request_id = ?', requestId).toArray()[0];
      const thread = this.row();
      if (row === undefined || row.actor_json === null || row.outcome === null || row.posted === 'ended') return;
      if (thread === undefined || thread.team_id === null || thread.channel_id === null || thread.thread_ts === null) return;
      const actor = AssistantTaskActorSchema.parse(JSON.parse(row.actor_json));
      const task: AssistantTask = { requestId, projectId: row.project_id, workspaceId: row.workspace_id };
      const place = { teamId: thread.team_id, channelId: thread.channel_id, threadTs: thread.thread_ts, principalId: thread.principal_id, slackUserId: actor.slackUserId };
      const outcome = TaskOutcomeSchema.parse(row.outcome);
      const run = outcome === 'withdrawn' ? null : await this.readTaskRun(actor, task).catch(() => null);
      // Loaded on the first post, as the agent is (`answer`).
      const { postAssistantTask } = await import('./assistant-tasks.js');
      await postAssistantTask(this.env, place, task, { outcome, run }, (text) => this.recordAnswer(thread.principal_id, text));
      sql.exec("UPDATE assistant_tasks SET posted = 'ended' WHERE request_id = ?", requestId);
    });
    this.#posting = next.catch(() => undefined);
    return next;
  }

  /** The thread's deadline: past it, every row is deleted; before it (activity moved it), the alarm is set again. */
  override async alarm(): Promise<void> {
    const row = this.row();
    if (row === undefined) return;
    if (row.expires_at > Date.now()) {
      await this.ctx.storage.setAlarm(row.expires_at);
      return;
    }
    for (const table of ['assistant_calls', 'assistant_answers', 'assistant_tasks', 'assistant_slack_view', 'assistant_thread']) this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
    this.#chat = null;
    this.ctx.storage.sql.exec('DROP TABLE IF EXISTS assistant_chat_entries; DROP TABLE IF EXISTS assistant_chat');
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
