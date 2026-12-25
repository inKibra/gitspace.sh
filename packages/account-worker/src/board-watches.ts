// Watching the board in the object that receives its changes (`UserProjectIndexDO`): the waits people's agents asked for
// (`waitFor`, `gitspace_wait_for` over MCP) and the automations that start on it (their `board` trigger). `changed` runs
// as a row changes, so a state that lasts a second is seen. No alarm and no timer runs between changes: a wait's time is
// up as of its deadline, whenever it is next looked at, because it keeps what had changed by the last change before it.
import { z } from 'zod';
import type { DeviceScope } from '@gitspace/protocol';
import { AutomationTriggerSchema, type AutomationTrigger } from '@gitspace/protocol/automations-contract';
import {
  boardAfter, BoardChangeSchema, boardChanges, boardConditionMet, BoardRowSchema, changedRow, OPEN_WAITS_MAX, visibleChange, WAIT_CALL_SECONDS, WAIT_DEFAULT_SECONDS, WAIT_MESSAGE_MAX,
  waitMet, WaitUntilSchema, type BoardChange, type BoardRow, type WaitUntil,
} from '@gitspace/protocol/board-watch';
import { deviceScopeSchema } from '@gitspace/protocol/device-grant';
import type { WaitAnswer } from '@gitspace/protocol/rpc-contract';
import { ACCOUNT_ROLES } from '@gitspace/protocol/teams';
import { accountObject } from './account-objects.js';
import { boardEntries, boardProjects, boardRow, workspaceUrl, type ShownDirectory } from './board-rows.js';
import { executeCodemodeUnit } from './codemode-host.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';

/** The board a wait starts from, as stored JSON: a SQLite value holds 2 MB. */
const BEFORE_BYTES_MAX = 1_000_000;
/** An answer is kept this long, read or not: the reader's computer may have gone to sleep as it was sent. */
export const UNREAD_MS = 24 * 60 * 60_000;
/** The answers kept a person, newest first. */
export const ANSWERS_MAX = 100;
/** Boards queued for a wait's script; past it the newest replaces the last one queued. */
const STEPS_MAX = 50;
const SCRIPT_MS = 2_000;
const SCRIPT_CPU_MS = 200;
const ANSWERED_WORKSPACES = 30;
/** Requests that hold for one wait's answer through its link; another is told at once to ask again. */
const LINK_HOLDS_MAX = 2;

/** Who asks, as their request was admitted: the person, what their device may see, and each bot's sponsor. */
export interface WaitCaller { viewer: ProjectViewer; scope: DeviceScope; sponsors: [string, string | null][] }
export interface WaitRequest { projectId?: string; workspaceIds?: readonly string[]; until?: WaitUntil; all?: boolean; timeoutSeconds?: number; callSeconds?: number }
export type WaitReply =
  | { status: 'answer'; answer: WaitAnswer }
  | { status: 'project-not-found'; projectId: string }
  | { status: 'workspace-not-found'; workspaceId: string }
  | { status: 'wait-not-found' }
  | { status: 'refused'; message: string };

const StoredWaitSchema = z.object({
  viewer: z.object({ principalId: z.string(), accountRole: z.enum(ACCOUNT_ROLES) }), scope: deviceScopeSchema, sponsors: z.array(z.tuple([z.string(), z.string().nullable()])),
  projectId: z.string().nullable(), workspaceIds: z.array(z.string()).nullable(), until: WaitUntilSchema.nullable(), all: z.boolean(),
});
type StoredWait = z.infer<typeof StoredWaitSchema>;
/** One board a wait's script has yet to read, as its changes since the call; `asked`: the board of the call itself. */
const StepsSchema = z.array(z.object({ at: z.number(), asked: z.boolean(), changes: z.array(BoardChangeSchema) }));
/** `read`: the projects a script read rows of. Its answer may carry anything of them, so it goes only to someone who
 * still sees every one. */
const StoredAnswerSchema = z.object({
  outcome: z.enum(['happened', 'time is up', 'script failed']), already: z.boolean(), at: z.number(), met: z.array(z.string()), changes: z.array(BoardChangeSchema),
  message: z.string().nullable(), error: z.string().nullable(), read: z.array(z.string()),
});
type StoredAnswer = z.infer<typeof StoredAnswerSchema>;
const RowsSchema = z.array(BoardRowSchema);
const ChangesSchema = z.array(BoardChangeSchema);

/** `before_json` null: the answer was read, and only it is kept. */
interface WaitRow extends Record<string, SqlStorageValue> {
  id: string; principal_id: string; wait_json: string; before_json: string | null; changes_json: string; steps_json: string; answer_json: string | null;
  created_at: number; expires_at: number; drop_at: number;
}
interface TriggerRow extends Record<string, SqlStorageValue> { automation_id: string; project_id: string; trigger_json: string; met_json: string }

/** An enabled automation that starts on the board. */
export interface BoardAutomation { automationId: string; trigger: Extract<AutomationTrigger, { kind: 'board' }> }
/** A workspace that came to meet an automation's trigger, as it was then (`at`). */
export interface BoardFiring { automationId: string; workspace: BoardRow; at: number }

const ScriptResultSchema = z.union([z.boolean(), z.null(), z.object({ happened: z.boolean(), message: z.string().optional() })]);

/** What the board shows whom, read once for one look at the watches. */
type BoardReader = (viewer: ProjectViewer) => ShownDirectory;

export class BoardWatches {
  /** Scripts running now, by wait; one at a time each, over its queued boards in order. */
  private readonly scripts = new Map<string, Promise<void>>();
  /** Calls holding for a wait's answer. */
  private readonly held = new Map<string, Set<() => void>>();
  /** Requests holding through a wait's link, by wait. */
  private readonly linkHolds = new Map<string, number>();

  constructor(private readonly ctx: DurableObjectState, private readonly env: Env, private readonly reader: () => BoardReader) {}

  init(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS board_waits(
        id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, wait_json TEXT NOT NULL, before_json TEXT, changes_json TEXT NOT NULL, steps_json TEXT NOT NULL, answer_json TEXT,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, drop_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS board_triggers(automation_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, trigger_json TEXT NOT NULL, met_json TEXT NOT NULL);
    `);
  }

  /** A row of the board changed: every open wait and every trigger is looked at. A failure is logged; it never fails the
   * change. */
  changed(): void {
    try {
      const waits = this.ctx.storage.sql.exec<WaitRow>('SELECT * FROM board_waits WHERE answer_json IS NULL').toArray();
      const triggers = this.ctx.storage.sql.exec<TriggerRow>('SELECT * FROM board_triggers').toArray();
      if (waits.length === 0 && triggers.length === 0) return;
      const now = Date.now();
      this.sweep(now);
      const read = this.reader();
      for (const wait of waits) if (wait.drop_at > now) this.look(wait, StoredWaitSchema.parse(JSON.parse(wait.wait_json)), read, now);
      this.fire(triggers, read, now);
    } catch (error) { console.error(JSON.stringify({ event: 'board_watch_failed', message: error instanceof Error ? error.message : String(error) })); }
  }

  /** Starts a wait and holds for it. One whose condition holds already is answered, and only a script's is stored first. */
  async open(caller: WaitCaller, request: WaitRequest): Promise<WaitReply> {
    const now = Date.now();
    this.sweep(now);
    this.ctx.storage.sql.exec('DELETE FROM board_waits WHERE principal_id=?1 AND answer_json IS NOT NULL AND id NOT IN (SELECT id FROM board_waits WHERE principal_id=?1 AND answer_json IS NOT NULL ORDER BY drop_at DESC LIMIT ?2)', caller.viewer.principalId, ANSWERS_MAX);
    const wait: StoredWait = { ...caller, projectId: request.projectId ?? null, workspaceIds: request.workspaceIds ? [...new Set(request.workspaceIds)] : null, until: request.until ?? null, all: request.all ?? false };
    const { rows, projects } = this.board(wait, this.reader(), now);
    if (wait.projectId !== null && !projects.has(wait.projectId)) return { status: 'project-not-found', projectId: wait.projectId };
    const missing = wait.workspaceIds?.find((id) => !rows.some((row) => row.workspaceId === id));
    if (missing !== undefined) return { status: 'workspace-not-found', workspaceId: missing };
    const expires = now + (request.timeoutSeconds ?? WAIT_DEFAULT_SECONDS) * 1000;
    const times = { created_at: now, expires_at: expires };
    const met = wait.until === null || wait.until.kind === 'script' ? null : waitMet(wait.until, rows, [], wait.all, wait.workspaceIds);
    if (met !== null) return { status: 'answer', answer: this.answered(times, happened(met, rows, [], now, true), projects) };
    if (this.ctx.storage.sql.exec('SELECT id FROM board_waits WHERE principal_id=? AND answer_json IS NULL AND expires_at>?', caller.viewer.principalId, now).toArray().length >= OPEN_WAITS_MAX) {
      return { status: 'refused', message: `You have ${OPEN_WAITS_MAX} waits open, the most one person may have. Cancel one with its handle, or let one end.` };
    }
    const before = JSON.stringify(rows);
    if (new TextEncoder().encode(before).byteLength > BEFORE_BYTES_MAX) return { status: 'refused', message: 'Your board is too large to wait on whole: name a projectId or workspaceIds.' };
    const id = crypto.randomUUID();
    const steps: z.infer<typeof StepsSchema> = wait.until?.kind === 'script' ? [{ at: now, asked: true, changes: [] }] : [];
    this.ctx.storage.sql.exec('INSERT INTO board_waits(id,principal_id,wait_json,before_json,changes_json,steps_json,answer_json,created_at,expires_at,drop_at) VALUES(?,?,?,?,?,?,NULL,?,?,?)',
      id, caller.viewer.principalId, JSON.stringify(wait), before, '[]', JSON.stringify(steps), now, expires, expires + UNREAD_MS);
    return this.hold(id, caller, request.callSeconds ?? WAIT_CALL_SECONDS);
  }

  /** `hold` for a request through the wait's link; `busy` while `LINK_HOLDS_MAX` others hold for it. */
  async holdLink(id: string, caller: WaitCaller): Promise<WaitReply | { status: 'busy' }> {
    const holding = this.linkHolds.get(id) ?? 0;
    if (holding >= LINK_HOLDS_MAX) return { status: 'busy' };
    this.linkHolds.set(id, holding + 1);
    try { return await this.hold(id, caller, WAIT_CALL_SECONDS); } finally {
      const left = (this.linkHolds.get(id) ?? 1) - 1;
      if (left > 0) this.linkHolds.set(id, left);
      else this.linkHolds.delete(id);
    }
  }

  /** Holds for a wait's answer up to `callSeconds`, as `caller` may see the board now. Its answer can be read again for
   * as long as it is kept. */
  async hold(id: string, caller: WaitCaller, callSeconds: number): Promise<WaitReply> {
    const until = Date.now() + callSeconds * 1000;
    for (;;) {
      const now = Date.now();
      let row = this.row(id, caller.viewer.principalId);
      if (!row || row.drop_at <= now) return { status: 'wait-not-found' };
      const wait: StoredWait = { ...StoredWaitSchema.parse(JSON.parse(row.wait_json)), ...caller };
      const read = this.reader();
      const { projects } = this.board(wait, read, now);
      if (wait.projectId !== null && !projects.has(wait.projectId)) {
        this.cancel(id, caller.viewer.principalId);
        return { status: 'project-not-found', projectId: wait.projectId };
      }
      const stored = JSON.stringify(wait);
      if (stored !== row.wait_json) this.ctx.storage.sql.exec('UPDATE board_waits SET wait_json=? WHERE id=?', stored, id);
      if (row.answer_json !== null && !readable(StoredAnswerSchema.parse(JSON.parse(row.answer_json)), projects)) {
        if (row.before_json === null) return { status: 'wait-not-found' };
        // The answer tells of a project its reader left: it is dropped, and the wait goes on with what they still see.
        this.ctx.storage.sql.exec('UPDATE board_waits SET answer_json=NULL,steps_json=?,drop_at=? WHERE id=?',
          JSON.stringify(wait.until?.kind === 'script' ? [{ at: now, asked: false, changes: ChangesSchema.parse(JSON.parse(row.changes_json)) }] : []), row.expires_at + UNREAD_MS, id);
        row = this.row(id, caller.viewer.principalId);
        if (!row) return { status: 'wait-not-found' };
      }
      if (row.answer_json === null) {
        this.look(row, wait, read, now);
        // A call that does not hold still gives the script its one run.
        await within(this.scripts.get(id), Math.max(until - now, SCRIPT_MS + 1_000));
      }
      const current = this.row(id, caller.viewer.principalId);
      if (!current) return { status: 'wait-not-found' };
      if (current.answer_json !== null) {
        const answer = StoredAnswerSchema.parse(JSON.parse(current.answer_json));
        const seen = this.board(wait, this.reader(), Date.now()).projects;
        // Its reader's projects changed meanwhile: look again.
        if (!readable(answer, seen)) continue;
        if (current.before_json !== null) this.ctx.storage.sql.exec("UPDATE board_waits SET before_json=NULL,steps_json='[]' WHERE id=?", id);
        return { status: 'answer', answer: this.answered(current, answer, seen) };
      }
      const left = Math.min(until, current.expires_at) - Date.now();
      if (Date.now() >= until) return { status: 'answer', answer: { ...this.times(current, Date.now()), outcome: 'still waiting', handle: id, workspaces: [], moreWorkspaces: 0 } };
      await this.notified(id, left);
    }
  }

  /** Ends a wait and forgets it; its caller's held calls answer that it is gone. */
  cancel(id: string, principalId: string): WaitReply {
    const row = this.row(id, principalId);
    if (!row) return { status: 'wait-not-found' };
    this.ctx.storage.sql.exec('DELETE FROM board_waits WHERE id=?', id);
    this.wake(id);
    return { status: 'answer', answer: { ...this.times(row, Date.now()), outcome: 'cancelled', workspaces: [], moreWorkspaces: 0 } };
  }

  /** The enabled automations of `projectId` that start on the board. A new one, or one whose trigger changed, starts on
   * what comes after: the workspaces that meet it now do not start it. */
  setAutomations(projectId: string, automations: readonly BoardAutomation[]): void {
    const kept = new Map(this.ctx.storage.sql.exec<TriggerRow>('SELECT * FROM board_triggers WHERE project_id=?', projectId).toArray().map((row) => [row.automation_id, row.trigger_json]));
    if (automations.length === 0 && kept.size === 0) return;
    const rows = automations.some(({ automationId, trigger }) => kept.get(automationId) !== JSON.stringify(trigger)) ? this.projectRows(projectId) : [];
    for (const { automationId, trigger } of automations) {
      const stored = JSON.stringify(trigger);
      if (kept.get(automationId) !== stored) {
        this.ctx.storage.sql.exec('INSERT INTO board_triggers(automation_id,project_id,trigger_json,met_json) VALUES(?,?,?,?) ON CONFLICT(automation_id) DO UPDATE SET trigger_json=excluded.trigger_json,met_json=excluded.met_json',
          automationId, projectId, stored, JSON.stringify(startedBy(trigger, rows).map((row) => row.workspaceId)));
      }
      kept.delete(automationId);
    }
    for (const automationId of kept.keys()) this.ctx.storage.sql.exec('DELETE FROM board_triggers WHERE automation_id=?', automationId);
  }

  /** A project's board as no one in particular: its rows without `needsYou`. */
  projectRows(projectId: string, read: BoardReader = this.reader()): BoardRow[] {
    const shown = read({ principalId: this.env.ACCOUNT_ID, accountRole: 'owner' });
    return boardEntries(shown, boardProjects(shown.directory, { kind: 'user' }, projectId), this.env.ACCOUNT_ID, new Map(), Date.now())
      .map((entry) => { const { needsYou: _needsYou, ...row } = boardRow(entry); return row; });
  }

  /** Tells each project's automations which workspaces came to meet their trigger. Kept before it is sent, so one change
   * starts an automation once. */
  private fire(triggers: readonly TriggerRow[], read: BoardReader, at: number): void {
    for (const [projectId, watched] of Map.groupBy(triggers, (trigger) => trigger.project_id)) {
      const rows = this.projectRows(projectId, read);
      const firings = watched.flatMap((row): BoardFiring[] => {
        const trigger = AutomationTriggerSchema.parse(JSON.parse(row.trigger_json));
        if (trigger.kind !== 'board') return [];
        const met = startedBy(trigger, rows);
        const ids = JSON.stringify(met.map((workspace) => workspace.workspaceId));
        if (ids === row.met_json) return [];
        this.ctx.storage.sql.exec('UPDATE board_triggers SET met_json=? WHERE automation_id=?', ids, row.automation_id);
        const already = new Set(z.array(z.string()).parse(JSON.parse(row.met_json)));
        return met.filter((workspace) => !already.has(workspace.workspaceId)).map((workspace) => ({ automationId: row.automation_id, workspace, at }));
      });
      if (firings.length === 0) continue;
      this.ctx.waitUntil(acrossRelease(async () => { await accountObject(this.env.PROJECT_AUTOMATIONS, `${this.env.ACCOUNT_ID}:${projectId}`).boardChanged({ projectId, firings }); })
        .catch((error: unknown) => console.error(JSON.stringify({ event: 'board_automations_unsent', projectId, message: error instanceof Error ? error.message : String(error) }))));
    }
  }

  /** One look at an open wait: past its deadline its time is up with what had changed by then; else what changed since
   * the call is kept, and its condition answered or its script given the board. */
  private look(row: WaitRow, wait: StoredWait, read: BoardReader, now: number): void {
    const { rows, projects } = this.board(wait, read, now);
    const stored = ChangesSchema.parse(JSON.parse(row.changes_json));
    const scripted = wait.until?.kind === 'script';
    if (now >= row.expires_at) {
      if (scripted && row.steps_json !== '[]') this.run(row.id);
      else this.answer(row.id, timeUp(row, stored), now);
      return;
    }
    const sees = (change: BoardChange) => projects.has(changedRow(change)?.projectId ?? '');
    const before = RowsSchema.parse(JSON.parse(row.before_json ?? '[]')).filter((entry) => projects.has(entry.projectId));
    const changes = boardChanges(before, stored.filter(sees), rows);
    const json = JSON.stringify(changes);
    if (json !== row.changes_json) this.ctx.storage.sql.exec('UPDATE board_waits SET changes_json=? WHERE id=?', json, row.id);
    if (wait.until === null) return;
    if (wait.until.kind === 'script') {
      if (json !== row.changes_json) {
        const steps = StepsSchema.parse(JSON.parse(row.steps_json));
        this.ctx.storage.sql.exec('UPDATE board_waits SET steps_json=? WHERE id=?', JSON.stringify([...steps.slice(0, STEPS_MAX - 1), { at: now, asked: false, changes }]), row.id);
      }
      this.run(row.id);
      return;
    }
    const met = waitMet(wait.until, rows, changes, wait.all, wait.workspaceIds);
    if (met !== null) this.answer(row.id, happened(met, rows, changes, now, false), now);
  }

  private run(id: string): void {
    if (this.scripts.has(id)) return;
    const run = Promise.resolve().then(() => this.runScript(id));
    this.scripts.set(id, run);
    this.ctx.waitUntil(run);
  }

  /** Runs a wait's script over its queued boards, each once and in order, until one answers. The queue is stored, so an
   * object that restarts goes on from the board it was at. */
  private async runScript(id: string): Promise<void> {
    try {
      for (;;) {
        const row = this.row(id);
        if (!row || row.answer_json !== null) return;
        const wait = StoredWaitSchema.parse(JSON.parse(row.wait_json));
        const [step] = StepsSchema.parse(JSON.parse(row.steps_json));
        if (wait.until?.kind !== 'script' || !step) {
          if (Date.now() >= row.expires_at) this.answer(id, timeUp(row, ChangesSchema.parse(JSON.parse(row.changes_json))), Date.now());
          return;
        }
        const { projects } = this.board(wait, this.reader(), Date.now());
        const before = RowsSchema.parse(JSON.parse(row.before_json ?? '[]')).filter((entry) => projects.has(entry.projectId));
        const changes = step.changes.filter((change) => projects.has(changedRow(change)?.projectId ?? ''));
        const now = boardAfter(before, changes);
        const result = await this.script(id, wait.until.script, before, now);
        const current = this.row(id);
        if (!current || current.answer_json !== null) return;
        if (result !== null) {
          const read = [...new Set([...before, ...now].map((entry) => entry.projectId))];
          this.answer(id, { outcome: 'error' in result ? 'script failed' : 'happened', already: step.asked, at: step.at, met: [], changes, message: 'error' in result ? null : result.message, error: 'error' in result ? result.error : null, read }, Date.now());
          return;
        }
        this.ctx.storage.sql.exec('UPDATE board_waits SET steps_json=? WHERE id=?', JSON.stringify(StepsSchema.parse(JSON.parse(current.steps_json)).slice(1)), id);
      }
    } catch (error) { console.error(JSON.stringify({ event: 'board_wait_script_unrun', message: error instanceof Error ? error.message : String(error) })); }
    finally { this.scripts.delete(id); }
  }

  /** The script's word on one board: null for not yet, its message, or why it failed. It gets the two boards and nothing
   * else: no capability is granted, and the isolate has no network. */
  private async script(id: string, script: string, before: readonly BoardRow[], now: readonly BoardRow[]): Promise<{ message: string | null } | { error: string } | null> {
    const code = `const when = (${script.trim().replace(/;+$/u, '')}\n);\nexport default async ({ before, now }) => when(before, now);\n`;
    const result = await executeCodemodeUnit({
      loader: this.env.CODEMODE_LOADER, entry: 'onEvent', input: { before, now }, state: undefined, services: {}, cpuMs: SCRIPT_CPU_MS,
      manifest: { code, allow: { models: 'none', webSearch: false, webFetch: false, generateImage: false, artifacts: 'none', github: 'none', workspaces: 'none' }, maxModelCalls: 0, timeoutMs: SCRIPT_MS },
      meta: { projectId: '', unitId: id, channel: 'wait' },
    });
    if (!result.ok) return { error: result.error.slice(0, WAIT_MESSAGE_MAX) };
    const said = ScriptResultSchema.safeParse(result.value);
    if (!said.success) return { error: 'The script must return false, true or { happened: true, message }' };
    if (said.data === null || said.data === false || (typeof said.data === 'object' && !said.data.happened)) return null;
    return { message: typeof said.data === 'object' ? said.data.message?.slice(0, WAIT_MESSAGE_MAX) ?? null : null };
  }

  /** The rows a wait watches as its caller sees the board now, and every project they may hear of. */
  private board(wait: StoredWait, read: BoardReader, now: number): { rows: BoardRow[]; projects: Set<string> } {
    const shown = read(wait.viewer);
    const projects = boardProjects(shown.directory, wait.scope, wait.projectId ?? undefined);
    const rows = boardEntries(shown, projects, wait.viewer.principalId, new Map(wait.sponsors), now).filter((entry) => wait.workspaceIds === null || wait.workspaceIds.includes(entry.workspace.id)).map(boardRow);
    return { rows, projects: new Set(projects.map((project) => project.id)) };
  }

  private row(id: string, principalId?: string): WaitRow | undefined {
    const row = this.ctx.storage.sql.exec<WaitRow>('SELECT * FROM board_waits WHERE id=?', id).toArray()[0];
    return principalId === undefined || row?.principal_id === principalId ? row : undefined;
  }

  private answer(id: string, answer: StoredAnswer, now: number): void {
    this.ctx.storage.sql.exec("UPDATE board_waits SET answer_json=?,steps_json='[]',drop_at=? WHERE id=?", JSON.stringify(answer), now + UNREAD_MS, id);
    this.wake(id);
  }

  private wake(id: string): void {
    for (const resolve of this.held.get(id) ?? []) resolve();
  }

  /** Resolves when the wait is answered or cancelled, or after `ms`. */
  private async notified(id: string, ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const held = this.held.get(id) ?? new Set();
    this.held.set(id, held.add(resolve));
    await within(promise, ms);
    held.delete(resolve);
    if (held.size === 0) this.held.delete(id);
  }

  private sweep(now: number): void {
    this.ctx.storage.sql.exec('DELETE FROM board_waits WHERE drop_at<=?', now);
  }

  private times(row: Pick<WaitRow, 'created_at' | 'expires_at'>, at: number): Pick<WaitAnswer, 'asked' | 'until' | 'asOf'> {
    return { asked: new Date(row.created_at).toISOString(), until: new Date(row.expires_at).toISOString(), asOf: new Date(at).toISOString() };
  }

  /** An answer as its reader gets it: only the workspaces of `projects`. */
  private answered(row: Pick<WaitRow, 'created_at' | 'expires_at'>, answer: StoredAnswer, projects: ReadonlySet<string>): WaitAnswer {
    const met = new Set(answer.met);
    const workspaces = answer.changes.flatMap((change) => {
      const shown = changedRow(change);
      if (!shown || !projects.has(shown.projectId) || (!met.has(shown.workspaceId) && !visibleChange(change))) return [];
      return [{
        projectId: shown.projectId, workspaceId: shown.workspaceId, name: shown.name, met: met.has(shown.workspaceId), before: side(change.before), now: side(change.now),
        ...(change.between.length > 0 ? { between: change.between } : {}), url: workspaceUrl(this.env, shown.projectId, shown.workspaceId),
      }];
    }).sort((left, right) => Number(right.met) - Number(left.met));
    return {
      outcome: answer.outcome, ...(answer.already && answer.outcome === 'happened' ? { already: true } : {}), ...(answer.message ? { message: answer.message } : {}), ...(answer.error ? { error: answer.error } : {}),
      ...this.times(row, answer.at), workspaces: workspaces.slice(0, ANSWERED_WORKSPACES), moreWorkspaces: Math.max(0, workspaces.length - ANSWERED_WORKSPACES),
    };
  }
}

function side(row: BoardRow | null): WaitAnswer['workspaces'][number]['now'] {
  return row === null ? null : { state: row.state, stateText: row.stateText, phase: row.phase, needsYou: row.needsYou === true, ...(row.waitingOn ? { waitingOn: row.waitingOn } : {}) };
}

/** Whether someone who now sees `projects` may read `answer`: every project a script read rows of, or a workspace that
 * met the condition. */
function readable(answer: StoredAnswer, projects: ReadonlySet<string>): boolean {
  if (answer.read.some((projectId) => !projects.has(projectId))) return false;
  return answer.met.length === 0 || answer.changes.some((change) => { const row = changedRow(change); return row !== null && answer.met.includes(row.workspaceId) && projects.has(row.projectId); });
}

/** The condition held at `at` for the workspaces `met`; one that had not changed is told as it is. */
function happened(met: string[], rows: readonly BoardRow[], changes: readonly BoardChange[], at: number, already: boolean): StoredAnswer {
  const changed = new Set(changes.map((change) => changedRow(change)?.workspaceId));
  const same = rows.filter((row) => met.includes(row.workspaceId) && !changed.has(row.workspaceId)).map((row): BoardChange => ({ before: row, now: row, between: [] }));
  return { outcome: 'happened', already, at, met, changes: [...changes, ...same], message: null, error: null, read: [] };
}

function timeUp(row: WaitRow, changes: BoardChange[]): StoredAnswer {
  return { outcome: 'time is up', already: false, at: row.expires_at, met: [], changes, message: null, error: null, read: [] };
}

function startedBy(trigger: BoardAutomation['trigger'], rows: readonly BoardRow[]): BoardRow[] {
  return rows.filter((row) => (trigger.workspaceIds === null || trigger.workspaceIds.includes(row.workspaceId)) && boardConditionMet(trigger.on, row));
}

/** Waits for `work`, at most `ms`; leaves no timer behind. */
async function within(work: Promise<void> | undefined, ms: number): Promise<void> {
  if (!work) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms);
  try { await Promise.race([work, promise]); } finally { clearTimeout(timer); }
}
