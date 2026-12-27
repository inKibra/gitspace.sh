/**
 * Shared runtime for GitSpace Codemode Units (both Project Codemode Automations and Workspace Space APIs):
 * - `CodemodeStateStore`: durable per-channel SQLite state, debounce/alarm timers, and step receipts.
 * - `executeCodemodeUnit`: fresh Cloudflare `WorkerLoader` V8 isolate (`globalOutbound: null`, revocable
 *   `RpcTarget`, leaf capabilities only — no nesting, no raw network, no repo/shell access).
 * - `createProjectCodemodeServices`: project-profile `judge` (Decisions / Clef / Jev + fast fallback),
 *   `completion` (defaults to profile `fast` role), `webSearch`, and `generateImage`.
 */
import { RpcTarget, type WorkerEntrypoint } from 'cloudflare:workers';
import { z } from 'zod';
import {
  CODEMODE_CHANNEL_MAX,
  CODEMODE_MAX_SUMMARY_CHARS,
  CODEMODE_STATE_MAX_BYTES,
  analyzeCodemodeScript,
  type CodemodeCallTrace,
  type CodemodeChannelView,
  type CodemodeManifest,
  type CodemodeStepReceipt,
  type CodemodeTimerDirective,
  type CodemodeTimerView,
  type CodemodeWorkspacesGrant,
} from '@gitspace/protocol/codemode-unit';
import { accountObject } from './account-objects.js';
import type { ProfileModels } from '@gitspace/runtime-core/inference';
import type { InferenceProfile } from '@gitspace/protocol/inference';
import { WorkspaceActSchema, type WorkspaceAct } from '@gitspace/protocol/workspace-acts';
import { ValueChangeSchema, type ReadValue, type ValueChange, type WriteOutcome } from './workspace-data.js';
import type { WorkspacesAsData } from './workspaces-as-data.js';

const MAX_OUTPUT_BYTES = 65_536;
const MAX_ARGUMENT_BYTES = 256 * 1024;
const MAX_CAPABILITY_CALLS = 64;
const KEPT_RECEIPTS_PER_UNIT = 50;
const MAX_IDLE_CHANNELS_PER_UNIT = 30;
/** How often `ctx.data.update` asks its function again while others write the same value. */
const DATA_UPDATE_TRIES = 8;
type StateRow = {
  unit_id: string;
  channel: string;
  state_json: string;
  summary: string | null;
  updated_at: number;
};

type TimerRow = {
  unit_id: string;
  channel: string;
  timer_key: string;
  fire_at: number;
  payload_json: string | null;
  created_at: number;
};

type ReceiptRow = {
  id: string;
  unit_id: string;
  receipt_json: string;
  at: number;
};

export interface DueCodemodeTimer {
  readonly unitId: string;
  readonly channel: string;
  readonly key: string;
  readonly fireAt: number;
  /** When it was set. */
  readonly createdAt: number;
  readonly payload: unknown;
}
export type LoopGuardFailureCode =
  | 'LOOP_DEPTH_EXCEEDED'
  | 'CIRCUIT_BREAKER_TRIPPED'
  | 'COOLDOWN_ACTIVE'
  | 'HOURLY_CAP_EXCEEDED';

export type LoopGuardCheckResult =
  | { readonly allowed: true; readonly unattendedStreak: number; readonly hourWakes: number }
  | { readonly allowed: false; readonly code: LoopGuardFailureCode; readonly message: string; readonly retryAfterMs?: number };

export interface LoopGuardOptions {
  readonly hopDepth: number;
  readonly now: number;
  readonly maxHopDepth?: number;
  readonly cooldownMs?: number;
  readonly maxPerHour?: number;
  readonly maxUnattendedStreak?: number;
}

type LoopGuardRow = {
  unit_id: string;
  channel: string;
  last_wake_at: number;
  hour_window_start: number;
  hour_wakes: number;
  unattended_streak: number;
  paused_reason: string | null;
};


/**
 * Durable per-(unitId, channel) state, alarm-backed debounce timers, and bounded step receipts.
 * Shared identically by `ProjectAutomationsDO` (keyed by automationId + subjectKey) and `SpaceApiStore`.
 */
export class CodemodeStateStore {
  constructor(private readonly storage: DurableObjectStorage) {}

  initTables(): void {
    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS codemode_state(
        unit_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        state_json TEXT NOT NULL,
        summary TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (unit_id, channel)
      );
      CREATE TABLE IF NOT EXISTS codemode_timers(
        unit_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        timer_key TEXT NOT NULL,
        fire_at INTEGER NOT NULL,
        payload_json TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (unit_id, channel, timer_key)
      );
      CREATE INDEX IF NOT EXISTS codemode_timers_fire ON codemode_timers(fire_at);
      CREATE TABLE IF NOT EXISTS codemode_receipts(
        id TEXT PRIMARY KEY,
        unit_id TEXT NOT NULL,
        receipt_json TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS codemode_receipts_unit ON codemode_receipts(unit_id, at DESC);
      CREATE TABLE IF NOT EXISTS codemode_loop_guard(
        unit_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        last_wake_at INTEGER NOT NULL DEFAULT 0,
        hour_window_start INTEGER NOT NULL DEFAULT 0,
        hour_wakes INTEGER NOT NULL DEFAULT 0,
        unattended_streak INTEGER NOT NULL DEFAULT 0,
        paused_reason TEXT,
        PRIMARY KEY (unit_id, channel)
      );
      CREATE TABLE IF NOT EXISTS codemode_webhook_dedupe(
        unit_id TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        seen_at INTEGER NOT NULL,
        PRIMARY KEY (unit_id, dedupe_key)
      );
      CREATE INDEX IF NOT EXISTS codemode_webhook_dedupe_seen ON codemode_webhook_dedupe(seen_at);
    `);
  }

  getState(unitId: string, channel: string): unknown {
    const row = this.storage.sql.exec<StateRow>(
      'SELECT * FROM codemode_state WHERE unit_id=? AND channel=?',
      unitId,
      channel,
    ).toArray()[0];
    if (!row) return undefined;
    try { return JSON.parse(row.state_json); } catch { return undefined; }
  }

  setState(unitId: string, channel: string, state: unknown, summary: string | null, now: number): boolean {
    const safeChannel = channel.slice(0, CODEMODE_CHANNEL_MAX);
    const encoded = JSON.stringify(state ?? {});
    if (new TextEncoder().encode(encoded).length > CODEMODE_STATE_MAX_BYTES) {
      throw new Error(`Codemode state for channel "${safeChannel}" exceeds ${CODEMODE_STATE_MAX_BYTES} bytes`);
    }
    const prev = this.storage.sql.exec<{ state_json: string }>(
      'SELECT state_json FROM codemode_state WHERE unit_id=? AND channel=?',
      unitId,
      safeChannel,
    ).toArray()[0];
    const changed = prev?.state_json !== encoded;
    const clippedSummary = summary === null ? null : summary.slice(0, CODEMODE_MAX_SUMMARY_CHARS);
    this.storage.sql.exec(`
      INSERT INTO codemode_state(unit_id, channel, state_json, summary, updated_at) VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(unit_id, channel) DO UPDATE SET state_json=excluded.state_json, summary=COALESCE(excluded.summary, codemode_state.summary), updated_at=excluded.updated_at
    `, unitId, safeChannel, encoded, clippedSummary, now);
    // Prune oldest timer-less channels once a unit exceeds MAX_IDLE_CHANNELS_PER_UNIT (prevents ephemeral channel sprawl).
    this.storage.sql.exec(`
      DELETE FROM codemode_state
      WHERE unit_id=?
        AND NOT EXISTS (SELECT 1 FROM codemode_timers t WHERE t.unit_id=codemode_state.unit_id AND t.channel=codemode_state.channel)
        AND channel NOT IN (
          SELECT channel FROM codemode_state WHERE unit_id=? ORDER BY updated_at DESC LIMIT ?
        )
    `, unitId, unitId, MAX_IDLE_CHANNELS_PER_UNIT);
    return changed;
  }

  /** Applies timer directives (arming/resetting debounce timers or cancelling them). Returns first armed key if any. */
  applyTimers(unitId: string, defaultChannel: string, directives: readonly CodemodeTimerDirective[], now: number): string | null {
    let armedKey: string | null = null;
    for (const directive of directives) {
      const channel = (directive.channel ?? defaultChannel).slice(0, CODEMODE_CHANNEL_MAX);
      if ('cancel' in directive && directive.cancel) {
        this.storage.sql.exec('DELETE FROM codemode_timers WHERE unit_id=? AND channel=? AND timer_key=?', unitId, channel, directive.key);
        continue;
      }
      if ('delayMs' in directive) {
        const fireAt = now + directive.delayMs;
        const payload = directive.payload === undefined ? null : JSON.stringify(directive.payload);
        if (payload !== null && new TextEncoder().encode(payload).length > CODEMODE_STATE_MAX_BYTES) {
          throw new Error(`Codemode timer payload for "${directive.key}" exceeds ${CODEMODE_STATE_MAX_BYTES} bytes`);
        }
        this.storage.sql.exec(`
          INSERT INTO codemode_timers(unit_id, channel, timer_key, fire_at, payload_json, created_at) VALUES(?, ?, ?, ?, ?, ?)
          ON CONFLICT(unit_id, channel, timer_key) DO UPDATE SET fire_at=excluded.fire_at, payload_json=excluded.payload_json, created_at=excluded.created_at
        `, unitId, channel, directive.key, fireAt, payload, now);
        if (armedKey === null) armedKey = directive.key;
      }
    }
    return armedKey;
  }

  dueTimers(now: number, unitId?: string): DueCodemodeTimer[] {
    const rows = unitId === undefined
      ? this.storage.sql.exec<TimerRow>('SELECT * FROM codemode_timers WHERE fire_at <= ? ORDER BY fire_at, created_at', now).toArray()
      : this.storage.sql.exec<TimerRow>('SELECT * FROM codemode_timers WHERE unit_id=? AND fire_at <= ? ORDER BY fire_at, created_at', unitId, now).toArray();
    return rows.map(row => ({
      unitId: row.unit_id,
      channel: row.channel,
      key: row.timer_key,
      fireAt: row.fire_at,
      createdAt: row.created_at,
      payload: row.payload_json === null ? null : JSON.parse(row.payload_json),
    }));
  }

  getTimer(unitId: string, channel: string, key: string): DueCodemodeTimer | null {
    const row = this.storage.sql.exec<TimerRow>(
      'SELECT * FROM codemode_timers WHERE unit_id=? AND channel=? AND timer_key=?',
      unitId,
      channel,
      key,
    ).toArray()[0];
    if (!row) return null;
    return {
      unitId: row.unit_id,
      channel: row.channel,
      key: row.timer_key,
      fireAt: row.fire_at,
      createdAt: row.created_at,
      payload: row.payload_json === null ? null : JSON.parse(row.payload_json),
    };
  }

  deleteTimer(unitId: string, channel: string, key: string): boolean {
    return this.storage.sql.exec(
      'DELETE FROM codemode_timers WHERE unit_id=? AND channel=? AND timer_key=?',
      unitId,
      channel,
      key,
    ).rowsWritten > 0;
  }

  nextTimerAt(unitId?: string): number | null {
    const row = unitId === undefined
      ? this.storage.sql.exec<{ at: number | null }>('SELECT MIN(fire_at) AS at FROM codemode_timers').toArray()[0]
      : this.storage.sql.exec<{ at: number | null }>('SELECT MIN(fire_at) AS at FROM codemode_timers WHERE unit_id=?', unitId).toArray()[0];
    return row?.at ?? null;
  }

  listChannels(unitId: string): CodemodeChannelView[] {
    const states = this.storage.sql.exec<StateRow>(
      'SELECT * FROM codemode_state WHERE unit_id=? ORDER BY updated_at DESC LIMIT 100',
      unitId,
    ).toArray();
    const timers = this.storage.sql.exec<TimerRow>(
      'SELECT * FROM codemode_timers WHERE unit_id=? ORDER BY fire_at ASC',
      unitId,
    ).toArray();
    const timersByChannel = new Map<string, CodemodeTimerView[]>();
    for (const row of timers) {
      const list = timersByChannel.get(row.channel) ?? [];
      list.push({
        key: row.timer_key,
        channel: row.channel,
        fireAt: row.fire_at,
        payload: row.payload_json === null ? null : JSON.parse(row.payload_json),
      });
      timersByChannel.set(row.channel, list);
    }
    const views: CodemodeChannelView[] = states.map(row => ({
      channel: row.channel,
      summary: row.summary,
      state: (() => { try { return JSON.parse(row.state_json); } catch { return {}; } })(),
      updatedAt: row.updated_at,
      timers: timersByChannel.get(row.channel) ?? [],
    }));
    // Include channels that currently have an armed timer even if state was never written yet.
    const seen = new Set(views.map(v => v.channel));
    for (const [channel, channelTimers] of timersByChannel) {
      if (seen.has(channel)) continue;
      views.push({ channel, summary: null, state: {}, updatedAt: channelTimers[0]?.fireAt ?? 0, timers: channelTimers });
    }
    return views;
  }

  resetChannel(unitId: string, channel: string): boolean {
    if (channel === '*') {
      const s = this.storage.sql.exec('DELETE FROM codemode_state WHERE unit_id=?', unitId).rowsWritten;
      const t = this.storage.sql.exec('DELETE FROM codemode_timers WHERE unit_id=?', unitId).rowsWritten;
      const g = this.storage.sql.exec('DELETE FROM codemode_loop_guard WHERE unit_id=?', unitId).rowsWritten;
      return s > 0 || t > 0 || g > 0;
    }
    const s = this.storage.sql.exec('DELETE FROM codemode_state WHERE unit_id=? AND channel=?', unitId, channel).rowsWritten;
    const t = this.storage.sql.exec('DELETE FROM codemode_timers WHERE unit_id=? AND channel=?', unitId, channel).rowsWritten;
    const g = this.storage.sql.exec('DELETE FROM codemode_loop_guard WHERE unit_id=? AND channel=?', unitId, channel).rowsWritten;
    return s > 0 || t > 0 || g > 0;
  }

  deleteUnit(unitId: string): void {
    this.storage.sql.exec('DELETE FROM codemode_state WHERE unit_id=?', unitId);
    this.storage.sql.exec('DELETE FROM codemode_timers WHERE unit_id=?', unitId);
    this.storage.sql.exec('DELETE FROM codemode_receipts WHERE unit_id=?', unitId);
    this.storage.sql.exec('DELETE FROM codemode_loop_guard WHERE unit_id=?', unitId);
    this.storage.sql.exec('DELETE FROM codemode_webhook_dedupe WHERE unit_id=?', unitId);
  }

  recordReceipt(receipt: CodemodeStepReceipt): void {
    this.storage.sql.exec(
      'INSERT INTO codemode_receipts(id, unit_id, receipt_json, at) VALUES(?, ?, ?, ?)',
      receipt.id,
      receipt.unitId,
      JSON.stringify(receipt),
      receipt.at,
    );
    this.storage.sql.exec(`
      DELETE FROM codemode_receipts WHERE unit_id=? AND id NOT IN (
        SELECT id FROM codemode_receipts WHERE unit_id=? ORDER BY at DESC, rowid DESC LIMIT ?
      )
    `, receipt.unitId, receipt.unitId, KEPT_RECEIPTS_PER_UNIT);
  }

  listReceipts(unitId: string, limit = 25): CodemodeStepReceipt[] {
    const safeLimit = Math.max(1, Math.min(limit, KEPT_RECEIPTS_PER_UNIT));
    return this.storage.sql.exec<ReceiptRow>(
      'SELECT * FROM codemode_receipts WHERE unit_id=? ORDER BY at DESC, rowid DESC LIMIT ?',
      unitId,
      safeLimit,
    ).toArray().map(row => JSON.parse(row.receipt_json) as CodemodeStepReceipt);
  }

  /**
   * Deterministic 4-layer host-side loop guard enforced in DO SQLite (never trusted to prompts):
   * 1. Causal hop-depth cap (`hopDepth > maxHopDepth`, default 1) stops A -> B -> A ping-pong on bounce 1.
   * 2. Unattended-wake circuit breaker (default 3 consecutive automated wakes with zero human interaction)
   *    pauses the channel until a person interacts or resets it.
   * 3. Per-channel cooldown (default 30s) stops tight trigger storms.
   * 4. Hard hourly wake cap (default 10 wakes/hr per channel).
   */
  checkAndRecordWake(unitId: string, channel: string, opts: LoopGuardOptions): LoopGuardCheckResult {
    const maxHopDepth = opts.maxHopDepth ?? 1;
    const cooldownMs = opts.cooldownMs ?? 30_000;
    const maxPerHour = opts.maxPerHour ?? 10;
    const maxUnattendedStreak = opts.maxUnattendedStreak ?? 3;
    const safeChannel = channel.slice(0, CODEMODE_CHANNEL_MAX);
    const now = opts.now;

    if (opts.hopDepth > maxHopDepth) {
      return {
        allowed: false,
        code: 'LOOP_DEPTH_EXCEEDED',
        message: `Blocked automated wake: causal hop depth ${opts.hopDepth} exceeds max ${maxHopDepth}`,
      };
    }

    const existing = this.storage.sql.exec<LoopGuardRow>(
      'SELECT * FROM codemode_loop_guard WHERE unit_id=? AND channel=?',
      unitId,
      safeChannel,
    ).toArray()[0];

    if (existing?.paused_reason) {
      return {
        allowed: false,
        code: 'CIRCUIT_BREAKER_TRIPPED',
        message: `Channel "${safeChannel}" is paused by loop guard (${existing.paused_reason}); a human message or channel reset clears it`,
      };
    }

    if (existing && cooldownMs > 0 && now - existing.last_wake_at < cooldownMs) {
      const retryAfterMs = cooldownMs - (now - existing.last_wake_at);
      return {
        allowed: false,
        code: 'COOLDOWN_ACTIVE',
        message: `Channel "${safeChannel}" is in ${Math.round(cooldownMs / 1000)}s wake cooldown (${Math.ceil(retryAfterMs / 1000)}s remaining)`,
        retryAfterMs,
      };
    }

    const HOUR_MS = 60 * 60 * 1000;
    const sameWindow = existing && now - existing.hour_window_start < HOUR_MS;
    const hourWindowStart = sameWindow ? existing.hour_window_start : now;
    const prevHourWakes = sameWindow ? existing.hour_wakes : 0;
    if (prevHourWakes >= maxPerHour) {
      return {
        allowed: false,
        code: 'HOURLY_CAP_EXCEEDED',
        message: `Channel "${safeChannel}" reached hard cap of ${maxPerHour} automated wakes/hour`,
        retryAfterMs: HOUR_MS - (now - hourWindowStart),
      };
    }

    const prevStreak = existing?.unattended_streak ?? 0;
    if (prevStreak >= maxUnattendedStreak) {
      const pausedReason = `${maxUnattendedStreak} consecutive unattended wakes without human interaction`;
      this.storage.sql.exec(
        'UPDATE codemode_loop_guard SET paused_reason=? WHERE unit_id=? AND channel=?',
        pausedReason,
        unitId,
        safeChannel,
      );
      return {
        allowed: false,
        code: 'CIRCUIT_BREAKER_TRIPPED',
        message: `Loop-guard circuit breaker tripped on "${safeChannel}": ${pausedReason}`,
      };
    }

    const nextHourWakes = prevHourWakes + 1;
    const nextStreak = prevStreak + 1;
    this.storage.sql.exec(`
      INSERT INTO codemode_loop_guard(unit_id, channel, last_wake_at, hour_window_start, hour_wakes, unattended_streak, paused_reason)
      VALUES(?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(unit_id, channel) DO UPDATE SET
        last_wake_at=excluded.last_wake_at,
        hour_window_start=excluded.hour_window_start,
        hour_wakes=excluded.hour_wakes,
        unattended_streak=excluded.unattended_streak,
        paused_reason=NULL
    `, unitId, safeChannel, now, hourWindowStart, nextHourWakes, nextStreak);

    return { allowed: true, unattendedStreak: nextStreak, hourWakes: nextHourWakes };
  }

  /** Resets the unattended-wake streak & clears any loop-guard pause whenever a human interacts with the workspace. */
  recordHumanInteraction(unitId: string, channel?: string): void {
    if (channel) {
      this.storage.sql.exec('UPDATE codemode_loop_guard SET unattended_streak=0, paused_reason=NULL WHERE unit_id=? AND channel=?', unitId, channel);
    } else {
      this.storage.sql.exec('UPDATE codemode_loop_guard SET unattended_streak=0, paused_reason=NULL WHERE unit_id=?', unitId);
    }
  }

  /** When a channel last woke anything, in epoch milliseconds; 0 when it never did. */
  lastWakeAt(unitId: string, channel: string): number {
    return this.storage.sql.exec<{ last_wake_at: number }>('SELECT last_wake_at FROM codemode_loop_guard WHERE unit_id=? AND channel=?', unitId, channel.slice(0, CODEMODE_CHANNEL_MAX)).toArray()[0]?.last_wake_at ?? 0;
  }

  /** Records a webhook delivery key over a sliding window (default 5 minutes); returns true if already seen (duplicate). */
  checkAndRecordWebhookDedupe(unitId: string, dedupeKey: string, now: number, windowMs = 5 * 60 * 1000): boolean {
    this.storage.sql.exec('DELETE FROM codemode_webhook_dedupe WHERE seen_at < ?', now - windowMs);
    const inserted = this.storage.sql.exec(
      'INSERT OR IGNORE INTO codemode_webhook_dedupe(unit_id, dedupe_key, seen_at) VALUES(?, ?, ?)',
      unitId,
      dedupeKey.slice(0, 200),
      now,
    ).rowsWritten;
    return inserted === 0;
  }
}

// ── Host capability interface injected into isolated V8 execution ──

export interface CodemodeHostServices {
  judge?(args: unknown, signal?: AbortSignal): Promise<unknown>;
  completion?(args: unknown, signal?: AbortSignal): Promise<unknown>;
  webSearch?(args: unknown, signal?: AbortSignal): Promise<unknown>;
  /** `hosts`: the only ones it may reach; absent, any public one. */
  webFetch?(args: unknown, signal?: AbortSignal, hosts?: readonly string[]): Promise<unknown>;
  generateImage?(args: unknown, signal?: AbortSignal): Promise<unknown>;
  artifacts?: {
    read(path: string): Promise<unknown>;
    write(path: string, content: string, contentType?: string): Promise<unknown>;
  };
  github?: {
    prSnapshot(number?: number): Promise<unknown>;
    listCommits(number?: number): Promise<unknown>;
    listCheckRuns(ref?: string): Promise<unknown>;
  };
  /** The project's own board rows (`BoardRow`), as `ctx.board()` reads them. */
  board?(): Promise<unknown>;
  /** GitSpace's own computers with their load, as `ctx.gitspace.machines()` reads them. */
  machines?(): Promise<unknown>;
  /** The open workspaces of `grant`, as an automation's `ctx.gitspace.workspaces()` or a route that shows them reads them. */
  workspaces?(grant: CodemodeWorkspacesGrant): Promise<WorkspacesAsData>;
  /** Does something to a workspace, as an automation's `ctx.gitspace.act()`. */
  act?(act: WorkspaceAct): Promise<{ workspaceId?: string }>;
  /** The values of the workspace the grant is for (`WorkspaceDataStore`), written in the name of who runs the script. */
  data?: {
    read(names: readonly string[]): Promise<Record<string, ReadValue>>;
    write(changes: readonly ValueChange[]): Promise<WriteOutcome>;
  };
}

export interface ExecuteCodemodeUnitInput {
  readonly loader: WorkerLoader;
  readonly manifest: CodemodeManifest;
  readonly entry: 'onEvent' | 'onRequest' | 'onTimer';
  readonly input: unknown;
  readonly state: unknown;
  readonly meta: {
    readonly projectId: string;
    readonly workspaceId?: string | null;
    readonly unitId: string;
    readonly channel: string;
    readonly linked?: unknown;
    readonly dryRun?: boolean;
  };
  readonly services: CodemodeHostServices;
  readonly signal?: AbortSignal;
  /** The isolate's processor time; ten seconds unless given. */
  readonly cpuMs?: number;
}

/** `data`: the workspace's values it read or wrote, by name. */
export type ExecuteCodemodeUnitResult = { readonly calls: readonly CodemodeCallTrace[]; readonly modelCalls: number; readonly durationMs: number; readonly data: readonly string[] } & (
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string });

const SandboxEnvelopeSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

/**
 * Runs one step of a Codemode Unit inside a fresh Cloudflare `WorkerLoader` V8 isolate.
 * - `globalOutbound: null` (zero ambient network).
 * - Static capability & no-nesting check enforced before loading.
 * - Every host capability is revocable and bounded by `maxModelCalls` & `timeoutMs`.
 */
export async function executeCodemodeUnit(params: ExecuteCodemodeUnitInput): Promise<ExecuteCodemodeUnitResult> {
  const startedAt = Date.now();
  const calls: CodemodeCallTrace[] = [];
  let modelCalls = 0;

  // 1. Defense-in-depth static check before compiling/loading any user code
  const analysis = analyzeCodemodeScript(params.manifest.code, params.manifest.allow);
  if (!analysis.ok) {
    return {
      ok: false,
      error: analysis.violations.map(v => v.message).join(' '),
      calls,
      modelCalls,
      durationMs: Date.now() - startedAt,
      data: [],
    };
  }

  const controller = new AbortController();
  const onParentAbort = () => controller.abort(params.signal?.reason ?? new Error('Codemode step cancelled'));
  params.signal?.addEventListener('abort', onParentAbort, { once: true });
  if (params.signal?.aborted) onParentAbort();
  const timer = setTimeout(() => controller.abort(new Error(`Codemode step exceeded ${params.manifest.timeoutMs} ms timeout`)), params.manifest.timeoutMs);

  const cancelled = Promise.withResolvers<never>();
  const stopped = Promise.withResolvers<string>();
  const rejectCancel = () => {
    const msg = controller.signal.reason instanceof Error ? controller.signal.reason.message : 'Codemode step cancelled';
    stopped.resolve(msg);
    cancelled.reject(new Error(msg));
  };
  controller.signal.addEventListener('abort', rejectCancel, { once: true });
  if (controller.signal.aborted) rejectCancel();
  void cancelled.promise.catch(() => {});

  let totalCalls = 0;
  let revoked = false;
  const { allow, maxModelCalls } = params.manifest;

  const guardCall = (isModel: boolean) => {
    controller.signal.throwIfAborted();
    if (revoked) throw new Error('Codemode capability revoked');
    if (++totalCalls > MAX_CAPABILITY_CALLS) throw new Error(`Codemode call limit (${MAX_CAPABILITY_CALLS}) exceeded`);
    if (isModel && ++modelCalls > maxModelCalls) throw new Error(`Codemode model call limit (${maxModelCalls}) exceeded`);
  };

  const runCap = async (capability: string, detail: string, isModel: boolean, fn: () => Promise<unknown>) => {
    const t0 = Date.now();
    try {
      guardCall(isModel);
      const value = await fn();
      const encoded = new TextEncoder().encode(JSON.stringify(value ?? null));
      if (encoded.byteLength > MAX_ARGUMENT_BYTES * 8) throw new Error(`Result of ${capability} exceeded size limit`);
      calls.push({ capability, detail: detail.slice(0, 240), durationMs: Date.now() - t0, ok: true });
      return { ok: true as const, value: encoded };
    } catch (error) {
      const msg = (error instanceof Error ? error.message : String(error)).slice(0, 2048);
      calls.push({ capability, detail: `${detail}: ${msg}`.slice(0, 240), durationMs: Date.now() - t0, ok: false });
      return { ok: false as const, error: msg };
    }
  };

  class HostCapabilities extends RpcTarget {
    cancelled() { return stopped.promise; }

    judge(args: unknown) {
      return runCap('ctx.judge', 'decision model', true, async () => {
        if (allow.models !== 'judge' && allow.models !== 'completion-and-judge') {
          throw new Error('ctx.judge is not granted by allow.models');
        }
        if (!params.services.judge) throw new Error('Decision model service is not configured');
        return params.services.judge(args, controller.signal);
      });
    }

    judgeBatch(items: unknown) {
      return runCap('ctx.judgeBatch', 'batch decision model', true, async () => {
        if (allow.models !== 'judge' && allow.models !== 'completion-and-judge') {
          throw new Error('ctx.judgeBatch is not granted by allow.models');
        }
        if (!params.services.judge) throw new Error('Decision model service is not configured');
        if (!Array.isArray(items) || items.length > 25) {
          throw new Error('ctx.judgeBatch expects an array of at most 25 items');
        }
        return Promise.all(items.map(item => params.services.judge!(item, controller.signal)));
      });
    }

    completion(args: unknown) {
      return runCap('ctx.completion', 'fast/completion model', true, async () => {
        if (allow.models !== 'completion-and-judge') {
          throw new Error('ctx.completion is not granted by allow.models (requires "completion-and-judge")');
        }
        if (!params.services.completion) throw new Error('Completion model service is not configured');
        // Default to the profile's `fast` model role unless the script explicitly chose another role.
        const payload = args !== null && typeof args === 'object' && !Array.isArray(args)
          ? { model: 'fast', ...(args as Record<string, unknown>) }
          : args;
        return params.services.completion(payload, controller.signal);
      });
    }

    webSearch(args: unknown) {
      return runCap('ctx.webSearch', 'web search', true, async () => {
        if (!allow.webSearch) throw new Error('ctx.webSearch is not granted by allow.webSearch');
        if (!params.services.webSearch) throw new Error('Web search service is not configured');
        return params.services.webSearch(args, controller.signal);
      });
    }

    webFetch(args: unknown) {
      return runCap('ctx.webFetch', 'web fetch', false, async () => {
        if (!allow.webFetch) throw new Error('ctx.webFetch is not granted by allow.webFetch');
        if (!params.services.webFetch) throw new Error('Web fetch service is not configured');
        return params.services.webFetch(args, controller.signal, allow.webFetchHosts);
      });
    }

    generateImage(args: unknown) {
      return runCap('ctx.generateImage', 'image generation', true, async () => {
        if (!allow.generateImage) throw new Error('ctx.generateImage is not granted by allow.generateImage');
        if (!params.services.generateImage) throw new Error('Image generation service is not configured');
        return params.services.generateImage(args, controller.signal);
      });
    }

    artifactsRead(path: unknown) {
      const target = z.string().min(1).max(500).parse(path);
      return runCap('ctx.artifacts.read', target, false, async () => {
        if (allow.artifacts === 'none') throw new Error('ctx.artifacts.read is not granted by allow.artifacts');
        if (!params.services.artifacts) throw new Error('Drive artifacts service is not configured');
        return params.services.artifacts.read(target);
      });
    }

    artifactsWrite(path: unknown, content: unknown, contentType?: unknown) {
      const target = z.string().min(1).max(500).parse(path);
      const body = z.string().max(MAX_ARGUMENT_BYTES).parse(content);
      const mime = contentType === undefined ? undefined : z.string().max(120).parse(contentType);
      return runCap('ctx.artifacts.write', target, false, async () => {
        if (allow.artifacts !== 'read-write') throw new Error('ctx.artifacts.write requires allow.artifacts = "read-write"');
        if (!params.services.artifacts) throw new Error('Drive artifacts service is not configured');
        if (params.meta.dryRun) return { dryRun: true, path: target, bytes: body.length };
        return params.services.artifacts.write(target, body, mime);
      });
    }

    github(method: unknown, arg?: unknown) {
      const op = z.enum(['prSnapshot', 'listCommits', 'listCheckRuns']).parse(method);
      return runCap(`ctx.github.${op}`, op, false, async () => {
        if (allow.github !== 'read') throw new Error('ctx.github is not granted by allow.github');
        if (!params.services.github) throw new Error('GitHub read service is not configured');
        if (op === 'prSnapshot') return params.services.github.prSnapshot(typeof arg === 'number' ? arg : undefined);
        if (op === 'listCommits') return params.services.github.listCommits(typeof arg === 'number' ? arg : undefined);
        return params.services.github.listCheckRuns(typeof arg === 'string' ? arg : undefined);
      });
    }

    act(asked: unknown) {
      return runCap('ctx.gitspace.act', 'act', false, async () => {
        const act = WorkspaceActSchema.parse(asked);
        if (!allow.gitspace?.act?.includes(act.act)) throw new Error(`"${act.act}" is not granted by allow.gitspace.act`);
        if (!params.services.act) throw new Error('This script does nothing to workspaces: an app\'s button or an automation does');
        return params.meta.dryRun ? {} : params.services.act(act);
      });
    }

    workspaces() {
      return runCap('ctx.gitspace.workspaces', 'workspaces', false, async () => {
        const grant = allow.gitspace?.workspaces;
        if (!grant) throw new Error('ctx.gitspace.workspaces is not granted by allow.gitspace.workspaces');
        if (!params.services.workspaces) throw new Error('This script has no workspaces to read');
        return (await params.services.workspaces(grant)).workspaces;
      });
    }

    machines() {
      return runCap('ctx.gitspace.machines', 'machines', false, async () => {
        if (allow.gitspace?.machines !== 'read') throw new Error('ctx.gitspace.machines is not granted by allow.gitspace.machines');
        if (!params.services.machines) throw new Error('This script has no machines to read');
        return params.services.machines();
      });
    }

    board() {
      return runCap('ctx.board', 'project board', false, async () => {
        if (allow.board !== 'read') throw new Error('ctx.board is not granted by allow.board');
        if (!params.services.board) throw new Error('This script has no board to read');
        return params.services.board();
      });
    }

    dataRead(names: unknown) {
      const list = z.array(z.string()).min(1).max(32).parse(names);
      return runCap('ctx.data.get', list.join(', '), false, async () => {
        const read = await dataService(list, false).read(list);
        return Object.fromEntries(list.map((name) => [name, tried.get(name) ?? read[name]]));
      });
    }

    dataWrite(changes: unknown) {
      const list = z.array(ValueChangeSchema).min(1).max(32).parse(changes);
      const names = list.map(({ name }) => name);
      return runCap('ctx.data.update', names.join(', '), false, async () => {
        const service = dataService(names, true);
        if (!params.meta.dryRun) return service.write(list);
        for (const { name, value, revision } of list) tried.set(name, { value, revision: (revision ?? 0) + 1 });
        return { status: 'written' } satisfies WriteOutcome;
      });
    }
  }

  /** What a trial run would have written, which it reads back. */
  const tried = new Map<string, ReadValue>();
  const dataUsed = new Set<string>();
  /** The workspace's values, once the grant names each of `names`. */
  const dataService = (names: readonly string[], write: boolean): NonNullable<CodemodeHostServices['data']> => {
    const granted = write ? allow.data?.write ?? [] : [...allow.data?.read ?? [], ...allow.data?.write ?? []];
    const missing = names.filter((name) => !granted.includes(name));
    if (missing.length > 0) throw new Error(`${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not in allow.data.${write ? 'write' : 'read'}`);
    if (!params.services.data) throw new Error('This script has no workspace whose values it could use');
    for (const name of names) dataUsed.add(name);
    return params.services.data;
  };

  const hostCaps = new HostCapabilities();

  try {
    const payloadJson = JSON.stringify({
      entry: params.entry,
      input: params.input ?? null,
      hasState: params.state !== undefined,
      state: params.state ?? null,
      meta: params.meta,
    });
    const worker = params.loader.load({
      compatibilityDate: '2026-08-27',
      compatibilityFlags: ['no_nodejs_compat', 'no_nodejs_compat_v2'],
      mainModule: 'sandbox.js',
      modules: {
        'user.js': params.manifest.code,
        'sandbox.js': `import * as mod from './user.js';
import { WorkerEntrypoint } from 'cloudflare:workers';
export default class Sandbox extends WorkerEntrypoint {
  async execute(cap, payloadText) {
    const { entry, input, hasState, state, meta } = JSON.parse(payloadText);
    const unwrap = async pending => {
      const res = await pending;
      if (!res.ok) throw new Error(res.error);
      return JSON.parse(new TextDecoder().decode(res.value));
    };
    const ctx = Object.freeze({
      meta: Object.freeze(meta),
      linked: meta.linked ?? null,
      judge: args => unwrap(cap.judge(args)),
      judgeBatch: items => unwrap(cap.judgeBatch(items)),
      completion: args => unwrap(cap.completion(args)),
      webSearch: args => unwrap(cap.webSearch(args)),
      webFetch: args => unwrap(cap.webFetch(args)),
      generateImage: args => unwrap(cap.generateImage(args)),
      artifacts: Object.freeze({
        read: path => unwrap(cap.artifactsRead(path)),
        write: (path, content, contentType) => unwrap(cap.artifactsWrite(path, content, contentType)),
      }),
      github: Object.freeze({
        prSnapshot: num => unwrap(cap.github('prSnapshot', num)),
        listCommits: num => unwrap(cap.github('listCommits', num)),
        listCheckRuns: ref => unwrap(cap.github('listCheckRuns', ref)),
      }),
      board: () => unwrap(cap.board()),
      gitspace: Object.freeze({ machines: () => unwrap(cap.machines()), workspaces: () => unwrap(cap.workspaces()), act: (act, input) => unwrap(cap.act({ ...input, act })) }),
      data: Object.freeze({
        get: async name => (await unwrap(cap.dataRead([name])))[name].value,
        set: async (name, value) => { await unwrap(cap.dataWrite([{ name, value: value ?? null, revision: null }])); return value; },
        update: async (which, change) => {
          const several = Array.isArray(which), names = several ? which : [which];
          let now = await unwrap(cap.dataRead(names));
          for (let tries = 0; tries < ${DATA_UPDATE_TRIES}; tries++) {
            const given = names.map(name => now[name].value);
            // A function that changes what it was given and returns nothing means that.
            const returned = await change(several ? given : given[0]);
            const next = returned === undefined ? given : several ? returned : [returned];
            if (!Array.isArray(next) || next.length !== names.length) throw new Error('ctx.data.update: return one value for each name, in their order');
            const outcome = await unwrap(cap.dataWrite(names.map((name, at) => ({ name, value: next[at] ?? null, revision: now[name].revision }))));
            if (outcome.status === 'written') return several ? next : next[0];
            now = outcome.now;
          }
          throw new Error('ctx.data.update: ' + names.join(', ') + ' kept changing meanwhile');
        },
      }),
    });
    const fn = typeof mod[entry] === 'function' ? mod[entry] : typeof mod.default === 'function' ? mod.default : null;
    if (!fn) {
      return JSON.stringify({ ok: false, error: 'Script must export async function ' + entry + '(input, state, ctx) or export default async function(input, state, ctx).' });
    }
    const cancelled = cap.cancelled().then(reason => { throw new Error(reason); });
    try {
      const value = await Promise.race([Promise.resolve(fn(input, hasState ? state : undefined, ctx)), cancelled]);
      const encoded = JSON.stringify({ ok: true, value: value ?? null });
      if (new TextEncoder().encode(encoded).length > ${MAX_OUTPUT_BYTES}) {
        throw new Error('Codemode return payload exceeded ${MAX_OUTPUT_BYTES} bytes');
      }
      return encoded;
    } catch (error) {
      const text = String(error instanceof Error ? error.message : error).slice(0, 4096);
      return JSON.stringify({ ok: false, error: text });
    }
  }
}`,
      },
      globalOutbound: null,
      limits: { cpuMs: params.cpuMs ?? 10_000, subRequests: MAX_CAPABILITY_CALLS },
    });

    type SandboxEntrypoint = WorkerEntrypoint & {
      execute(cap: HostCapabilities, payloadText: string): Promise<string>;
    };
    const body = await Promise.race([
      worker.getEntrypoint<SandboxEntrypoint>().execute(hostCaps, payloadJson),
      cancelled.promise,
    ]);
    revoked = true;
    const envelope = SandboxEnvelopeSchema.parse(JSON.parse(body));
    if (!envelope.ok) {
      return { ok: false, error: envelope.error, calls, modelCalls, durationMs: Date.now() - startedAt, data: [...dataUsed] };
    }
    return { ok: true, value: envelope.value, calls, modelCalls, durationMs: Date.now() - startedAt, data: [...dataUsed] };
  } catch (error) {
    return {
      ok: false,
      error: (error instanceof Error ? error.message : String(error)).slice(0, 4096),
      calls,
      modelCalls,
      durationMs: Date.now() - startedAt,
      data: [...dataUsed],
    };
  } finally {
    revoked = true;
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', rejectCancel);
    params.signal?.removeEventListener('abort', onParentAbort);
  }
}

/**
 * Builds leaf model & cloud services backed by the project's inference profile:
 * - `judge`: profile Decisions service (Clef / Jev / Cell classifier), falling back to profile `fast` role.
 * - `completion`: profile `fast` role by default (structured JSON schema supported).
 * Lazily initialized on first call so pure-TS/debounce runs pay $0 and 0ms overhead.
 */
export function createProjectCodemodeServices(env: Env, projectId: string, workspaceId: string | null): CodemodeHostServices {
  let loaded: Promise<{
    profileId: string;
    settings: InferenceProfile['settings'];
    models: ProfileModels;
  }> | null = null;

  const ensureModels = () => {
    if (loaded !== null) return loaded;
    loaded = (async () => {
      const [{ createRequestGate, createVaultModels }, { InMemoryModelsStore }, { gatewayFetch }, { accountCreditMeter }, { projectInference, vaultAccess }] = await Promise.all([
        import('@gitspace/runtime-core/inference'),
        import('@earendil-works/pi-ai'),
        import('./gateway-fetch.js'),
        import('./gitspace-credits.js'),
        import('./vault-inference.js'),
      ]);
      const vault = () => accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
      const { profile } = await projectInference(vault(), projectId);
      const gateId = workspaceId ?? projectId;
      const held = new Map<string, { credentialId: string }>();
      const pins = {
        read: async (provider: string) => held.get(provider) ?? null,
        write: async (provider: string, pin: { credentialId: string }) => { held.set(provider, pin); },
      };
      const catalog = await createVaultModels({
        profileId: profile.id,
        workspaceId: gateId,
        settings: profile.settings,
        modelsStore: new InMemoryModelsStore(),
        gate: createRequestGate(),
        pins,
        gatewayFetch: gatewayFetch(env, gateId),
        vault: vaultAccess(vault, accountCreditMeter(env, workspaceId)),
      });
      await catalog.refresh({ allowNetwork: true });
      const models = await catalog.scope({ pins });
      return { profileId: profile.id, settings: profile.settings, models };
    })();
    return loaded;
  };

  return {
    async judge(args, signal) {
      const [{ runProfileDecision }, { workersAiDecisionService }, { recordDecisionUsage }, runtime] = await Promise.all([
        import('@gitspace/runtime-core/inference'),
        import('./workers-ai-decisions.js'),
        import('./runtime-inference.js'),
        ensureModels(),
      ]);
      const decision = await runProfileDecision(
        runtime.models,
        args,
        { ...await workersAiDecisionService(env.AI, runtime.settings), ...(signal ? { signal } : {}) },
      );
      recordDecisionUsage(env, runtime.profileId, decision);
      return decision.answers;
    },
    async completion(args, signal) {
      const [{ runProfileCompletion }, runtime] = await Promise.all([
        import('@gitspace/runtime-core/inference'),
        ensureModels(),
      ]);
      return runProfileCompletion(runtime.models, args, signal, runtime.settings);
    },
    async webSearch(rawArgs, signal) {
      const parsed = z.object({
        query: z.string().min(1).max(1_000),
        limit: z.number().int().min(1).max(20).optional(),
      }).parse(rawArgs);
      const [{ DEFAULT_WEB_SEARCH_DESCRIPTION_CHARS, DEFAULT_WEB_SEARCH_LIMIT, createAIWebSearch }, { DEFAULT_SEARCH_SELECTOR, SERVICE_OFF, parseServiceSelector, serviceSelectorsOf }, { chooseProfileSearchModel }, runtime] = await Promise.all([
        import('agents/websearch'),
        import('@gitspace/protocol/inference'),
        import('@gitspace/runtime-core/inference'),
        ensureModels(),
      ]);
      if (runtime.settings.search === SERVICE_OFF) throw new Error('Web search is off in this inference profile. Turn it on in Inference → Other models.');
      const [selector = DEFAULT_SEARCH_SELECTOR] = serviceSelectorsOf(runtime.settings.search);
      const target = parseServiceSelector(selector);
      if (!target) throw new Error(`Invalid search selector: ${selector}`);
      const limit = parsed.limit ?? DEFAULT_WEB_SEARCH_LIMIT;
      if (target.provider === 'cloudflare') {
        const providers: Readonly<Record<string, 'ceramic' | 'linkup' | 'exa'>> = { ceramic: 'ceramic', linkup: 'linkup', exa: 'exa' };
        const provider = Object.hasOwn(providers, target.id) ? providers[target.id] : undefined;
        if (!provider) throw new Error(`Unknown websearch provider: ${target.id}`);
        const response = await createAIWebSearch({ binding: env.AI, provider }).search({ query: parsed.query, limit }, { ...(signal ? { signal } : {}) });
        return {
          query: parsed.query,
          provider: selector,
          answer: null,
          results: response.items.slice(0, limit).map(item => ({
            title: item.title,
            url: item.url,
            ...(item.description ? { description: item.description.slice(0, DEFAULT_WEB_SEARCH_DESCRIPTION_CHARS) } : {}),
            ...(item.lastModifiedDate ? { lastModified: item.lastModifiedDate } : {}),
          })),
        };
      }
      const chosen = await chooseProfileSearchModel(runtime.models, runtime.settings);
      if (!chosen) throw new Error(`Web search uses ${selector}: no credential of this profile can use that model`);
      const found = await runtime.models.among(chosen.at).webSearch(chosen.model, { query: parsed.query, limit }, signal);
      return {
        query: parsed.query,
        provider: `${chosen.model.provider}/${chosen.model.id}`,
        answer: found.answer,
        results: found.results.slice(0, limit).map(r => r.description ? { ...r, description: r.description.slice(0, DEFAULT_WEB_SEARCH_DESCRIPTION_CHARS) } : r),
      };
    },
    async webFetch(rawArgs, signal, hosts) {
      const [{ RuntimeWebFetchArgumentsSchema }, { publicFetch, publicFetchFrom }, { fetchWeb, windowWebFetchPage }] = await Promise.all([
        import('@gitspace/protocol-runtime'),
        import('./public-fetch.js'),
        import('agents/webfetch'),
      ]);
      const parsed = RuntimeWebFetchArgumentsSchema.parse(rawArgs);
      const page = await fetchWeb(
        { url: parsed.url, ...(parsed.format ? { format: parsed.format } : {}) },
        { binding: env.AI, fetch: hosts ? publicFetchFrom(hosts) : publicFetch, ...(signal ? { signal } : {}) },
      );
      const windowed = windowWebFetchPage(page, parsed.offset === undefined ? {} : { offset: parsed.offset });
      return { ...windowed, url: page.url, status: page.status, contentType: page.contentType };
    },
    async generateImage(rawArgs, signal) {
      const parsed = z.object({
        prompt: z.string().min(1).max(4_000),
        model: z.string().min(1).max(200).optional(),
        aspectRatio: z.string().max(32).optional(),
        size: z.string().max(32).optional(),
      }).parse(rawArgs);
      const [{ SERVICE_OFF, defaultServiceSelector, parseServiceSelector, serviceSelectorsOf }, { chooseProfileImageModel, generateProfileImage }, { workersAiImage }, { aiOffers }, runtime] = await Promise.all([
        import('@gitspace/protocol/inference'),
        import('@gitspace/runtime-core/inference'),
        import('./workers-ai-images.js'),
        import('./ai-offer.js'),
        ensureModels(),
      ]);
      if (runtime.settings.images === SERVICE_OFF) throw new Error('Image generation is off in this inference profile. Turn it on in Inference → Other models.');
      const selected = parsed.model ?? serviceSelectorsOf(runtime.settings.images)[0];
      const target = selected === undefined ? null : parseServiceSelector(selected);
      const selector = selected ?? defaultServiceSelector('images', await aiOffers.services(env.AI));
      if (target?.provider !== 'cloudflare') {
        const chosen = await chooseProfileImageModel(runtime.models, runtime.settings, parsed.model, signal);
        if (chosen) return generateProfileImage(runtime.models, chosen, parsed as never, signal);
        if (selected !== undefined) throw new Error(`Image generation uses ${selector}: no credential of this profile can use that model`);
      }
      if (selector === SERVICE_OFF) throw new Error("This install's AI offers no image model and this profile has none");
      return [await workersAiImage(env.AI, selector.slice('cloudflare/'.length), parsed as never, signal)];
    },
  };
}
