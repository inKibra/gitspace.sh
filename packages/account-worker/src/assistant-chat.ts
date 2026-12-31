// A chat with GitSpace that somebody has: what they asked, what GitSpace answered, the changes it made and the workspaces
// started from it. A person's own (Cmd+K) is endless, until they delete it, and lives in an object of its own, named by
// the person (`chatObject`), of the assistant threads' class (`assistant-thread.ts`); only calls signed by a browser of
// theirs reach it (`account-chat-rpc.ts`). A conversation an app has for them over MCP is one too, in its thread's object,
// and is forgotten with the thread (`account-assistant-rpc.ts`).
//
// Everything somebody wrote or read here is in one column of bytes (`body`), never text: an Admin may look into any
// object's storage (`inspectStorage`), which shows bytes only as their size, in the releases before this one too.
//
// A question is answered by the same path as in Slack (`answerQuestion`), here, one after another. It gets where the person
// stands, the last exchanges and a search of the rest. What it may read and link is decided by their rights at that moment
// (`chatPlaces`): the words of an earlier answer stay, a link to a workspace they lost does not.
import { z } from 'zod';
import { CHAT_PAGE, type ChatChange, type ChatEntry, type ChatPlace } from '@gitspace/protocol/assistant-chat';
import type { AccountDirectorySnapshot } from '@gitspace/protocol/account-directory';
import { accountObject } from './account-objects.js';
import type { AssistantBrowser } from './assistant-browser.js';
import { chatFormat } from './assistant-fixed.js';
import type { ChangedWorkspace } from './assistant-changes.js';
import { AssistantSubjectSchema, type AssistantSubject } from './assistant-subject.js';
import type { AssistantThreadDO } from './assistant-thread.js';
import type { AssistantMade } from './assistant-tools.js';
import type { ProjectViewer } from './project-authority.js';

/** What one person's chat holds; past it, the oldest exchanges go. An exchange is 1 to 10 KB. */
export const CHAT_BYTES_KEPT = 20 * 1024 * 1024;
/** Exchanges a search finds. */
export const CHAT_HITS = 20;
/** The last exchanges a question is given: at most this many, and at most this many words of them. */
export const CHAT_SAID_ENTRIES = 20;
export const CHAT_SAID_WORDS = 4_000;
/** How long the last answer's subject is what a question without one is about, asked from the same place. */
const SUBJECT_MS = 60 * 60_000;
/** Exchanges the agent's own search gives it, and the characters of each answer. */
const FOUND_FOR_AGENT = 8;
const FOUND_ANSWER_CHARACTERS = 1_500;
const EXCERPT_CHARACTERS = 160;
const REASON_CHARACTERS = 1_200;

const WorkspaceSchema = z.object({ projectId: z.string(), workspaceId: z.string() });
const SuggestionSchema = z.object({
  nonce: z.string(), tool: z.string(), argsJson: z.string(), title: z.string(), why: z.string(), expiresAt: z.number(),
  state: z.enum(['open', 'pressed', 'done', 'confirm', 'failed']), reason: z.string().nullable(), confirmUrl: z.string().nullable(), workspace: WorkspaceSchema.nullable(),
  // The request id a prompt to a workspace was sent under.
  requestId: z.string().optional(),
});
// `suggestions` are the changes the answer made. The name, `expiresAt` and the states are those of the releases that only
// suggested them, whose rows are here and which can still read these: `open` was never made, `pressed` has begun.
const BodySchema = z.object({
  at: z.number(), question: z.string(), answer: z.string().nullable(), failure: z.string().nullable(),
  place: z.object({ projectId: z.string(), workspaceId: z.string().nullable() }).nullable(), subject: AssistantSubjectSchema.nullable(),
  workspace: WorkspaceSchema.nullable(), suggestions: z.array(SuggestionSchema),
});
type Body = z.infer<typeof BodySchema>;
const StateSchema = z.enum(['answering', 'answered', 'failed']);
/** One exchange as it is kept. */
export interface ChatRow { id: string; state: z.infer<typeof StateSchema>; body: Body }
export interface ChatRows { rows: ChatRow[]; older: boolean; newer: boolean }
/** Which part of the chat to read: its end, or before, after or around an exchange. */
export interface ChatCursor { before?: string; after?: string; around?: string }
/** A question as its asker's browser sends it, or an app of theirs over MCP, with who they are now. `mcpThread`: the id of
 * the thread that conversation with an app is, whose prompts to workspaces are named by it, so that what became of them
 * can be read; absent in a person's own chat. */
export interface ChatQuestion { id: string; question: string; place: ChatPlace | null; deviceId: string; viewer: ProjectViewer; mcpThread?: string }
/** What `follow` writes, a line of JSON each (`ChatEventCodec` says what they mean). */
export const ChatWrittenSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('status'), text: z.string() }),
  z.object({ type: z.literal('text'), round: z.number().int().nonnegative(), delta: z.string() }),
  z.object({ type: z.literal('page'), url: z.string(), title: z.string(), picture: z.string() }),
]);
type ChatWritten = z.infer<typeof ChatWrittenSchema>;

/** The object that is `principalId`'s chat. */
export function chatObject(env: Env, principalId: string): DurableObjectStub<AssistantThreadDO> {
  return accountObject(env.ASSISTANT_THREADS, `${env.ACCOUNT_ID}:assistant-chat:${principalId}`);
}

// ── What the person may see now ──

/** The projects and workspaces somebody sees now, by id; `active` projects take new workspaces. */
export interface ChatPlaces {
  projects: ReadonlyMap<string, { name: string; active: boolean }>;
  workspaces: ReadonlyMap<string, { projectId: string; name: string }>;
}
export function chatPlaces(directory: AccountDirectorySnapshot): ChatPlaces {
  return {
    projects: new Map(directory.projects.map((project) => [project.id, { name: project.name, active: project.archivedAt === null && project.lifecycle === 'active' }])),
    workspaces: new Map(directory.workspaces.map((workspace) => [workspace.id, { projectId: workspace.projectId, name: workspace.name }])),
  };
}

/** A Markdown link, an address in angle brackets, or a bare one. */
const LINKS = /\[((?:[^[\]\\]|\\.)*)\]\(\s*<?([^\s<>)]+)>?(?:\s+"[^"]*")?\s*\)|<(https?:\/\/[^\s<>]+)>|(https?:\/\/[^\s<>()"']+)/gu;

/** `text` with each link to a project or workspace of this account that `places` lacks as plain words. */
export function withoutLostLinks(text: string, accountUrl: string, places: ChatPlaces): string {
  const lost = (href: string): boolean => {
    if (!URL.canParse(href, accountUrl)) return false;
    const url = new URL(href, accountUrl);
    const project = url.searchParams.get('project');
    if (url.origin !== new URL(accountUrl).origin || project === null) return false;
    const workspace = url.searchParams.get('workspace');
    return !places.projects.has(project) || (workspace !== null && workspace !== project && places.workspaces.get(workspace)?.projectId !== project);
  };
  return text.replace(LINKS, (whole: string, label: string | undefined, href: string | undefined, bracketed: string | undefined, bare: string | undefined) => {
    if (href !== undefined) return lost(href) ? label ?? '' : whole;
    if (bracketed !== undefined) return lost(bracketed) ? 'a workspace you can’t open' : whole;
    // A sentence's own punctuation after an address is not part of it.
    const address = (bare ?? '').replace(/[.,;:!?*_`]+$/u, '');
    return lost(address) ? `a workspace you can’t open${whole.slice(address.length)}` : whole;
  });
}

/** An answer's words, without its Markdown and addresses: what a search reads and an excerpt shows. */
function plainWords(text: string): string {
  return text.replace(LINKS, (_whole: string, label: string | undefined) => label ?? '').replace(/\\([\\`*_[\]<>#|~])|[`*#]+/gu, '$1').replace(/\s+/gu, ' ').trim();
}

/** The words of `body`'s answer around the first of `query`'s, or how the answer starts. */
export function chatExcerpt(body: Body, query: string): string {
  const words = plainWords(body.answer ?? '');
  const found = query.toLowerCase().split(/\s+/u).filter(Boolean).map((word) => words.toLowerCase().indexOf(word)).filter((index) => index >= 0);
  const start = Math.max(0, Math.min(...found, words.length) === words.length ? 0 : Math.min(...found) - EXCERPT_CHARACTERS / 4);
  const cut = words.slice(start, start + EXCERPT_CHARACTERS);
  return `${start > 0 ? '…' : ''}${cut}${start + EXCERPT_CHARACTERS < words.length ? '…' : ''}`;
}

/** A message to an agent, as the calls that send one carry it. */
const MessageSchema = z.object({ workspaceId: z.string().optional(), text: z.string().optional(), command: z.object({ text: z.string().optional() }).optional().catch(undefined) });

/** `row` as its person may see it now. */
export function chatEntry(row: ChatRow, places: ChatPlaces, accountUrl: string): ChatEntry {
  const { body } = row;
  const workspace = (ref: ChangedWorkspace | null) => {
    const seen = ref === null ? undefined : places.workspaces.get(ref.workspaceId);
    return ref === null || seen === undefined ? null : { projectId: seen.projectId, workspaceId: ref.workspaceId, name: seen.name };
  };
  const about = (subject: AssistantSubject | null): ChatEntry['about'] => {
    if (subject === null) return null;
    const projectId = subject.kind === 'project' ? subject.id : places.workspaces.get(subject.id)?.projectId;
    const name = subject.kind === 'project' ? places.projects.get(subject.id)?.name : places.workspaces.get(subject.id)?.name;
    return projectId === undefined || name === undefined ? null : { ...subject, projectId, name };
  };
  const subject = about(body.subject);
  const project = [subject?.projectId, body.place?.projectId].find((id) => id !== undefined && places.projects.get(id)?.active === true);
  return {
    id: row.id, askedAt: new Date(body.at).toISOString(), question: body.question, state: row.state, failure: body.failure,
    answer: body.answer === null ? null : withoutLostLinks(body.answer, accountUrl, places),
    about: subject, projectId: project ?? null, workspace: workspace(body.workspace),
    changes: body.suggestions.map((change): ChatChange => {
      const message = MessageSchema.safeParse(JSON.parse(change.argsJson)).data;
      const text = message?.text ?? message?.command?.text;
      const to = places.workspaces.get(message?.workspaceId ?? '')?.name;
      return {
        nonce: change.nonce, title: change.title, why: change.why, detail: text === undefined ? null : `${to === undefined ? '' : `To ${to}: `}${text}`,
        state: change.state === 'open' ? 'expired' : change.state === 'pressed' ? 'making' : change.state,
        reason: change.reason, confirmUrl: change.confirmUrl, workspace: workspace(change.workspace),
      };
    }),
  };
}

/** What the agent is told of a change it made, or in an older release only suggested. */
function toldChange({ state, title, reason }: ChatChange): string {
  if (state === 'done') return `You made the change "${title}".`;
  if (state === 'failed') return `The change "${title}" was not made (${reason ?? ''}).`;
  if (state === 'confirm') return `The change "${title}" waited for their passkey.`;
  return state === 'expired' ? `You suggested "${title}", and it was not made.` : `You began the change "${title}", and it is not known whether it went through: check before you make it again.`;
}

/** One exchange as the agent reads it. */
function told(row: ChatRow, places: ChatPlaces, accountUrl: string, characters: number): string {
  const entry = chatEntry(row, places, accountUrl);
  const lines = [`[${entry.askedAt.slice(0, 16).replace('T', ' ')} UTC] They asked: ${entry.question}`, entry.answer === null ? 'You gave no answer.' : `You answered: ${entry.answer.slice(0, characters)}`, ...entry.changes.map(toldChange)];
  if (entry.workspace !== null) lines.push(`They started workspace "${entry.workspace.name}" (workspaceId ${entry.workspace.workspaceId}, projectId ${entry.workspace.projectId}) from it.`);
  return lines.join('\n');
}

// ── The chat ──

/** An answer being written: what whoever comes to it later has missed (`page`: the last one its browser read), and who is
 * told of more. */
interface Writing { stop: AbortController; status: string | null; page: Extract<ChatWritten, { type: 'page' }> | null; round: number; text: string; tell: Set<(written: ChatWritten | null) => void> }

interface EntryRow extends Record<string, SqlStorageValue> { seq: number; entry_id: string; state: string; body: ArrayBuffer }
const COLUMNS = 'seq, entry_id, state, body';

function read(row: EntryRow): ChatRow {
  return { id: row.entry_id, state: StateSchema.parse(row.state), body: BodySchema.parse(JSON.parse(new TextDecoder().decode(row.body))) };
}
function bytes(body: Body): Uint8Array<ArrayBuffer> { return new TextEncoder().encode(JSON.stringify(body)); }

export class AssistantChat {
  readonly #writing = new Map<string, Writing>();
  /** The answer in progress, which the next question waits for. */
  #last: Promise<void> = Promise.resolve();
  readonly #sql: SqlStorage;

  constructor(storage: DurableObjectStorage, private readonly env: Env, private readonly browser: AssistantBrowser) {
    this.#sql = storage.sql;
    this.#sql.exec(`
      -- Whose chat this is.
      CREATE TABLE IF NOT EXISTS assistant_chat (id INTEGER PRIMARY KEY CHECK (id = 1), principal_id TEXT NOT NULL);
      -- The exchanges, in the order they were asked; body is the JSON of a BodySchema as UTF-8 bytes, never as text.
      CREATE TABLE IF NOT EXISTS assistant_chat_entries (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, entry_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL CHECK (state IN ('answering','answered','failed')), body BLOB NOT NULL
      );
    `);
    // An answer lives in the memory of the object that writes it: one left from an earlier life never comes.
    this.#sql.exec("UPDATE assistant_chat_entries SET state = 'failed' WHERE state = 'answering'");
  }

  /** Refuses anyone but the person whose chat this is; the first one to open it is. */
  own(principalId: string): void {
    const owner = this.#sql.exec<{ principal_id: string }>('SELECT principal_id FROM assistant_chat WHERE id = 1').toArray()[0]?.principal_id;
    if (owner === undefined) this.#sql.exec('INSERT INTO assistant_chat(id, principal_id) VALUES (1, ?)', principalId);
    else if (owner !== principalId) throw new Error('This chat is someone else’s');
  }

  held(): boolean { return this.#sql.exec('SELECT 1 FROM assistant_chat_entries LIMIT 1').toArray().length > 0; }

  entry(id: string): ChatRow { return read(this.#row(id)); }

  #row(id: string): EntryRow {
    const row = this.#sql.exec<EntryRow>(`SELECT ${COLUMNS} FROM assistant_chat_entries WHERE entry_id = ?`, id).toArray()[0];
    if (row === undefined) throw new Error('This is no longer in your chat');
    return row;
  }

  page(at: ChatCursor): ChatRows {
    const before = (seq: number, limit: number) => this.#sql.exec<EntryRow>(`SELECT ${COLUMNS} FROM assistant_chat_entries WHERE seq < ? ORDER BY seq DESC LIMIT ?`, seq, limit).toArray().reverse();
    const after = (seq: number, limit: number) => this.#sql.exec<EntryRow>(`SELECT ${COLUMNS} FROM assistant_chat_entries WHERE seq > ? ORDER BY seq LIMIT ?`, seq, limit).toArray();
    let rows: EntryRow[];
    if (at.around !== undefined) {
      const middle = this.#row(at.around);
      rows = [...before(middle.seq, CHAT_PAGE / 2), middle, ...after(middle.seq, CHAT_PAGE / 2)];
    } else if (at.after !== undefined) rows = after(this.#row(at.after).seq, CHAT_PAGE);
    else rows = before(at.before === undefined ? Number.MAX_SAFE_INTEGER : this.#row(at.before).seq, CHAT_PAGE);
    const [first, last] = [rows[0], rows.at(-1)];
    return { rows: rows.map(read), older: first !== undefined && before(first.seq, 1).length > 0, newer: last !== undefined && after(last.seq, 1).length > 0 };
  }

  /** The newest `limit` exchanges whose question or answer has every word of `query`. */
  search(query: string, limit: number): ChatRow[] {
    const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
    const found: ChatRow[] = [];
    if (words.length === 0) return found;
    for (const kept of this.#sql.exec<EntryRow>(`SELECT ${COLUMNS} FROM assistant_chat_entries ORDER BY seq DESC`)) {
      const row = read(kept);
      const text = `${row.body.question} ${plainWords(row.body.answer ?? '')}`.toLowerCase();
      if (words.every((word) => text.includes(word))) found.push(row);
      if (found.length === limit) break;
    }
    return found;
  }

  /** Keeps `asked` and starts answering it; the answer goes on whoever is watching. Asked again with the same id, it is
   * the exchange there already is. */
  ask(asked: ChatQuestion): ChatRow {
    const there = this.#sql.exec<EntryRow>(`SELECT ${COLUMNS} FROM assistant_chat_entries WHERE entry_id = ?`, asked.id).toArray()[0];
    if (there !== undefined) return read(there);
    const body: Body = { at: Date.now(), question: asked.question, answer: null, failure: null, place: asked.place, subject: null, workspace: null, suggestions: [] };
    this.#sql.exec("INSERT INTO assistant_chat_entries(entry_id, state, body) VALUES (?, 'answering', ?)", asked.id, bytes(body));
    const writing: Writing = { stop: new AbortController(), status: null, page: null, round: 0, text: '', tell: new Set() };
    this.#writing.set(asked.id, writing);
    this.#last = this.#last.then(() => this.#answer(asked, writing));
    return { id: asked.id, state: 'answering', body };
  }

  /** What the last exchange was about, for a question from the same place soon after; else the workspace open there. */
  #subject(earlier: ChatRow | undefined, place: ChatPlace | null): AssistantSubject | null {
    const last = earlier?.body;
    if (last !== undefined && last.subject !== null && Date.now() - last.at < SUBJECT_MS && last.place?.projectId === place?.projectId && last.place?.workspaceId === place?.workspaceId) return last.subject;
    return place === null || place.workspaceId === null ? null : { kind: 'workspace', id: place.workspaceId };
  }

  /** The exchanges before `id` as a question is given them, oldest first; null when it is the first. */
  #said(id: string, places: ChatPlaces): string | null {
    const { rows } = this.page({ before: id });
    const kept: string[] = [];
    let words = 0;
    for (const row of rows.slice(-CHAT_SAID_ENTRIES).reverse()) {
      const text = told(row, places, this.env.ACCOUNT_URL, Infinity);
      words += text.split(/\s+/u).length;
      if (words > CHAT_SAID_WORDS) break;
      kept.unshift(text);
    }
    return kept.length === 0 ? null : `The last of this person's chat with you, oldest first:\n${kept.join('\n\n')}`;
  }

  async #answer(asked: ChatQuestion, writing: Writing): Promise<void> {
    const { env } = this;
    const { id, place, viewer } = asked;
    try {
      if (writing.stop.signal.aborted) return;
      // Loaded on the first question, not at startup: the account worker's startup is near Cloudflare's limit (`GhostDO`).
      const [{ answerQuestion }, { runAssistant }, { assistantTaskRequestId }] = await Promise.all([import('./assistant.js'), import('./assistant-agent.js'), import('./assistant-tasks.js')]);
      let places: ChatPlaces = { projects: new Map(), workspaces: new Map() };
      const answered = await answerQuestion(env, {
        actor: { surface: asked.mcpThread === undefined ? 'web' : 'mcp', deviceId: asked.deviceId }, viewer, question: asked.question, channelProject: place?.projectId ?? null, context: null, agent: true,
        onProgress: async (status) => { writing.status = status; this.#tell(writing, { type: 'status', text: status }); },
      }, {
        format: chatFormat(env.ACCOUNT_URL), subject: this.#subject(this.page({ before: id }).rows.at(-1), place), lastAnswer: null, open: place,
        said: (directory) => { places = chatPlaces(directory); return this.#said(id, places); },
        answer: (request) => runAssistant(env, {
          // What the agent looked up holds the question's words, and nobody reads it back: the chat keeps none of it.
          async recordCall() {},
          keep: async (made) => { this.#made(id, made); },
          ...(asked.mcpThread === undefined ? {} : { taskId: (nonce: string) => assistantTaskRequestId(asked.mcpThread ?? '', nonce) }),
        }, this.browser, request, {
          signal: writing.stop.signal,
          onText: (round, delta) => {
            writing.text = round === writing.round ? writing.text + delta : delta;
            writing.round = round;
            this.#tell(writing, { type: 'text', round, delta });
          },
          onPage: ({ url, title, picture }) => {
            writing.page = { type: 'page', url, title, picture };
            this.#tell(writing, writing.page);
          },
          searchChat: (query) => {
            const found = this.search(query, FOUND_FOR_AGENT).filter((row) => row.id !== id);
            return found.length === 0 ? 'Nothing in this chat has all of these words.' : found.map((row) => told(row, places, env.ACCOUNT_URL, FOUND_ANSWER_CHARACTERS)).join('\n\n');
          },
        }),
      });
      this.#change(id, answered.failed ? 'failed' : 'answered', (body) => ({ ...body, subject: answered.subject, ...(answered.failed ? { failure: answered.text } : { answer: answered.text }) }));
    } catch (error) {
      if (writing.stop.signal.aborted) return;
      const reason = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ event: 'assistant_chat_unanswered', message: reason }));
      this.#change(id, 'failed', (body) => ({ ...body, failure: `I could not finish: ${reason}.` }));
    } finally {
      this.#writing.delete(id);
      this.#tell(writing, null);
      this.#keepWithin();
    }
  }

  #tell(writing: Writing, written: ChatWritten | null): void { for (const tell of [...writing.tell]) tell(written); }

  /** Whether the answer to `id` is there, after waiting for it for at most `ms`. */
  async written(id: string, ms: number): Promise<boolean> {
    const writing = this.#writing.get(id);
    if (writing === undefined) return true;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const tell = (written: ChatWritten | null): void => { if (written === null) resolve(true); };
    const timer = setTimeout(() => resolve(false), ms);
    writing.tell.add(tell);
    try { return await promise; } finally { clearTimeout(timer); writing.tell.delete(tell); }
  }

  /** The answer to `id` as it is written, from its start. It ends at once when nothing is being written. */
  follow(id: string): ReadableStream<Uint8Array> {
    this.#row(id);
    const writing = this.#writing.get(id);
    let tell: ((written: ChatWritten | null) => void) | undefined;
    return new ReadableStream({
      type: 'bytes',
      start(controller) {
        if (writing === undefined) { controller.close(); return; }
        tell = (written) => {
          if (written !== null) { controller.enqueue(new TextEncoder().encode(`${JSON.stringify(written)}\n`)); return; }
          if (tell) writing.tell.delete(tell);
          controller.close();
        };
        // The words so far go out at once, even none: whoever follows knows then that the answer is on its way.
        if (writing.status !== null) tell({ type: 'status', text: writing.status });
        if (writing.page !== null) tell(writing.page);
        tell({ type: 'text', round: writing.round, delta: writing.text });
        writing.tell.add(tell);
      },
      cancel() { if (tell) writing?.tell.delete(tell); },
    });
  }

  /** Writes `change` of an exchange; one deleted meanwhile stays deleted. */
  #change(id: string, state: ChatRow['state'], change: (body: Body) => Body): void {
    const kept = this.#sql.exec<EntryRow>(`SELECT ${COLUMNS} FROM assistant_chat_entries WHERE entry_id = ?`, id).toArray()[0];
    if (kept !== undefined) this.#sql.exec('UPDATE assistant_chat_entries SET state = ?, body = ? WHERE seq = ?', state, bytes(change(read(kept).body)), kept.seq);
  }

  /** Drops the oldest exchanges past CHAT_BYTES_KEPT. */
  #keepWithin(): void {
    this.#sql.exec(`DELETE FROM assistant_chat_entries WHERE state <> 'answering' AND seq IN (
      SELECT seq FROM (SELECT seq, SUM(LENGTH(body)) OVER (ORDER BY seq DESC) AS kept FROM assistant_chat_entries) WHERE kept > ?)`, CHAT_BYTES_KEPT);
  }

  /** Writes a change that the answer to `id` makes: that it began, then how it went. */
  #made(id: string, { nonce, tool, argsJson, title, why, outcome, task }: AssistantMade): void {
    const made: Body['suggestions'][number] = {
      nonce, tool, argsJson, title, why, expiresAt: 0, state: outcome === null ? 'pressed' : outcome.status === 'refused' ? 'failed' : outcome.status,
      reason: outcome?.status === 'refused' || outcome?.status === 'failed' ? outcome.reason.slice(0, REASON_CHARACTERS) : null,
      confirmUrl: outcome?.status === 'confirm' ? outcome.confirmation.url : null, workspace: outcome?.status === 'done' ? outcome.workspace : null, ...(task === null ? {} : { requestId: task.requestId }),
    };
    this.#change(id, 'answering', (body) => ({ ...body, suggestions: [...body.suggestions.filter((kept) => kept.nonce !== nonce), made] }));
  }

  started(id: string, workspace: ChangedWorkspace): ChatRow {
    this.#change(id, this.entry(id).state, (body) => ({ ...body, workspace }));
    return this.entry(id);
  }

  delete(id: string): void {
    this.#writing.get(id)?.stop.abort();
    this.#sql.exec('DELETE FROM assistant_chat_entries WHERE entry_id = ?', id);
  }

  clear(): void {
    for (const writing of this.#writing.values()) writing.stop.abort();
    this.#sql.exec('DELETE FROM assistant_chat_entries');
  }
}
