import {
  CreditReserveRequestSchema,
  CreditServiceSchema,
  CreditSettleRequestSchema,
  markedUpMicros,
  periodBounds,
  usdToMicros,
  type CreditCapWindow,
  type CreditPeriod,
  type CreditRefusal,
  type CreditReserveAnswer,
  type CreditReserveRequest,
  type CreditService,
  type CreditSettleAnswer,
  type CreditSettleRequest,
  type CreditsView,
} from '@gitspace/protocol/credits';
import { BudgetedDurableObject } from './storage-quarantine.js';

export type CreditErrorCode =
  | 'ACCOUNT_UNCONFIGURED'
  | 'ACCOUNT_QUARANTINED'
  | 'INSUFFICIENT_CREDITS'
  | 'RESERVATION_NOT_FOUND'
  | 'INVALID_CREDIT_INPUT';

export type CreditResult<T> =
  | { status: 'ok'; value: T }
  | { status: 'error'; error: { code: CreditErrorCode; message: string } };

export interface CreditAccount {
  balanceMicros: number;
  reservedMicros: number;
  riskReserveMicros: number;
  availableMicros: number;
  status: 'active' | 'quarantined';
  reason?: string;
}

export interface CreditLedgerRecord {
  id: string;
  resource: string;
  quantity: string;
  rateVersion: string;
  debitMicros: number;
  windowStart: string;
  windowEnd: string;
  createdAt: string;
}


export function isCreditLedgerRecord(value: unknown): value is CreditLedgerRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string'
    && typeof record.resource === 'string'
    && typeof record.quantity === 'string'
    && typeof record.rateVersion === 'string'
    && typeof record.debitMicros === 'number'
    && typeof record.windowStart === 'string'
    && typeof record.windowEnd === 'string'
    && typeof record.createdAt === 'string';
}
interface AccountRow extends Record<string, SqlStorageValue> {
  balance_micros: number;
  reserved_micros: number;
  risk_reserve_micros: number;
  status: string;
  reason: string | null;
}

interface ReservationRow extends Record<string, SqlStorageValue> {
  id: string;
  amount_micros: number;
  status: string;
}

function validMicros(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** How long a hold counts against the balance. A settle after it still lands (§3a); only the hold is released. */
export const CREDIT_HOLD_TTL_MS = 15 * 60_000;
/** A settle debits at most this many times its hold (Q-P1): the tenant prices, the platform bounds it. */
export const CREDIT_SETTLE_HOLD_MULTIPLE = 4;
/** Reconciliation leaves a difference alone up to the larger of this and 1% of the target. */
export const CREDIT_RECONCILE_TOLERANCE_MICROS = 1_000;
const SPEND_WINDOW_MS = 30 * 24 * 60 * 60_000;

export interface CreditGrantInput { id: string; amountMicros: number; reason: string; grantedBy: string }
export interface CreditAllowanceRule { amountMicros: number; period: 'week' | 'month'; source: string; updatedAt: string }
export interface CreditCapsRule { monthMicros: number | null; weekMicros: number | null; chatDayMicros: number | null; updatedBy: string; updatedAt: string }
export interface CreditCapUse { window: CreditCapWindow; capMicros: number; usedMicros: number; resetsAt: string }
/** One AI Gateway log, as the reconciliation cron reads it. `reservationId` is the log's `reservation` metadata. */
export interface CreditGatewayLog { logId: string; reservationId: string | null; model: string | null; costUsd: number }
export interface CreditReconciliation {
  logId: string;
  ledgerId: string | null;
  costMicros: number;
  chargedMicros: number;
  adjustmentMicros: number;
  applied: boolean;
  duplicate: boolean;
}
export interface CreditGrantRecord { id: string; amountMicros: number; reason: string; grantedBy: string; createdAt: string }
/** The credits columns of a ledger row; platform meter rows leave them unset. */
export interface CreditLedgerCredits { service: string | null; model: string | null; gatewayLogId: string | null; allowanceMicros: number }

interface HoldRow extends Record<string, SqlStorageValue> {
  id: string;
  amount_micros: number;
  status: string;
  expires_at: number;
  created_at: string;
  service: string | null;
  allowance_micros: number;
}

interface AllowanceRuleRow extends Record<string, SqlStorageValue> {
  amount_micros: number;
  period: string;
  source: string;
  updated_at: string;
}

interface CapsRow extends Record<string, SqlStorageValue> {
  month_micros: number | null;
  week_micros: number | null;
  chat_day_micros: number | null;
}

interface ReconciliationRow extends Record<string, SqlStorageValue> {
  log_id: string;
  ledger_id: string | null;
  cost_micros: number;
  charged_micros: number;
  adjustment_micros: number;
}

interface AllowanceBucket { leftMicros: number; start: string; end: string }

function invalid(message: string): { status: 'error'; error: { code: CreditErrorCode; message: string } } {
  return { status: 'error', error: { code: 'INVALID_CREDIT_INPUT', message } };
}

function validText(value: string, max: number): boolean {
  return value.trim().length > 0 && value.length <= max;
}

function nullableMicros(value: number | null): boolean {
  return value === null || validMicros(value);
}

/** A cap default from a var: unset or empty means no default cap. */
function defaultCap(value: string | number | undefined): number | null {
  if (value === undefined || value === '') return null;
  const micros = Number(value);
  return validMicros(micros) ? micros : null;
}

function addMissingColumns(sql: SqlStorage, table: string, columns: readonly (readonly [string, string])[]): void {
  const present = new Set(sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map(column => column.name));
  for (const [name, type] of columns) {
    if (!present.has(name)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
}

export class CreditLedgerDO extends BudgetedDurableObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS credit_account (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          balance_micros INTEGER NOT NULL,
          reserved_micros INTEGER NOT NULL,
          risk_reserve_micros INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('active', 'quarantined')),
          reason TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS credit_reservations (
          id TEXT PRIMARY KEY,
          amount_micros INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'settled', 'expired')),
          expires_at INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS credit_ledger (
          id TEXT PRIMARY KEY,
          resource TEXT NOT NULL,
          quantity TEXT NOT NULL,
          rate_version TEXT NOT NULL,
          debit_micros INTEGER NOT NULL,
          window_start TEXT NOT NULL,
          window_end TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS admin_nonces (
          nonce TEXT PRIMARY KEY,
          used_at INTEGER NOT NULL
        );
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS credit_grants (
          id TEXT PRIMARY KEY,
          amount_micros INTEGER NOT NULL CHECK (amount_micros > 0),
          reason TEXT NOT NULL,
          granted_by TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS credit_allowance (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          amount_micros INTEGER NOT NULL CHECK (amount_micros >= 0),
          period TEXT NOT NULL CHECK (period IN ('week', 'month')),
          source TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS credit_allowance_periods (
          period_start TEXT PRIMARY KEY,
          period_end TEXT NOT NULL,
          granted_micros INTEGER NOT NULL,
          spent_micros INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS credit_caps (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          month_micros INTEGER,
          week_micros INTEGER,
          chat_day_micros INTEGER,
          updated_by TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS credit_reconciliation (
          log_id TEXT PRIMARY KEY,
          ledger_id TEXT,
          cost_micros INTEGER NOT NULL,
          charged_micros INTEGER NOT NULL,
          adjustment_micros INTEGER NOT NULL,
          applied INTEGER NOT NULL CHECK (applied IN (0, 1)),
          checked_at TEXT NOT NULL
        );
      `);
      // Reservation and ledger tables created before credits paid for models.
      addMissingColumns(ctx.storage.sql, 'credit_reservations', [
        ['service', 'TEXT'],
        ['model', 'TEXT'],
        ['workspace_id', 'TEXT'],
        ['allowance_micros', 'INTEGER NOT NULL DEFAULT 0'],
      ]);
      addMissingColumns(ctx.storage.sql, 'credit_ledger', [
        ['service', 'TEXT'],
        ['model', 'TEXT'],
        ['gateway_log_id', 'TEXT'],
        ['allowance_micros', 'INTEGER NOT NULL DEFAULT 0'],
      ]);
      ctx.storage.sql.exec(`
        CREATE INDEX IF NOT EXISTS credit_ledger_created_at ON credit_ledger(created_at);
        CREATE INDEX IF NOT EXISTS credit_ledger_gateway_log_id ON credit_ledger(gateway_log_id);
        CREATE INDEX IF NOT EXISTS credit_reservations_status_created ON credit_reservations(status, created_at);
      `);
    });
  }

  configure(input: { balanceMicros: number; riskReserveMicros: number }): CreditResult<CreditAccount> {
    if (!validMicros(input.balanceMicros) || !validMicros(input.riskReserveMicros)) {
      return { status: 'error', error: { code: 'INVALID_CREDIT_INPUT', message: 'Credit values must be non-negative safe integers' } };
    }
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(`
      INSERT INTO credit_account(id, balance_micros, reserved_micros, risk_reserve_micros, status, reason, updated_at)
      VALUES (1, ?, 0, ?, 'active', NULL, ?)
      ON CONFLICT(id) DO UPDATE SET
        balance_micros = excluded.balance_micros,
        reserved_micros = 0,
        risk_reserve_micros = excluded.risk_reserve_micros,
        status = 'active',
        reason = NULL,
        updated_at = excluded.updated_at
    `, input.balanceMicros, input.riskReserveMicros, now);
    this.ctx.storage.sql.exec("UPDATE credit_reservations SET status = 'expired' WHERE status = 'pending'");
    return { status: 'ok', value: this.requireAccount() };
  }

  getAccount(): CreditResult<CreditAccount> {
    const account = this.accountRow();
    return account
      ? { status: 'ok', value: this.toAccount(account) }
      : { status: 'error', error: { code: 'ACCOUNT_UNCONFIGURED', message: 'Tenant credit account is not configured' } };
  }

  reserveDispatch(input: { id: string; amountMicros: number; expiresAt: number }): CreditResult<{ reservationId: string; account: CreditAccount }> {
    if (!input.id || !validMicros(input.amountMicros) || !Number.isSafeInteger(input.expiresAt)) {
      return { status: 'error', error: { code: 'INVALID_CREDIT_INPUT', message: 'Reservation input is invalid' } };
    }
    return this.ctx.storage.transactionSync(() => {
      this.expireReservations(Date.now());
      const existing = this.ctx.storage.sql.exec<ReservationRow>(
        'SELECT id, amount_micros, status FROM credit_reservations WHERE id = ?',
        input.id,
      ).toArray()[0];
      if (existing) return { status: 'ok', value: { reservationId: existing.id, account: this.requireAccount() } };

      const account = this.accountRow();
      if (!account) return { status: 'error', error: { code: 'ACCOUNT_UNCONFIGURED', message: 'Tenant credit account is not configured' } };
      if (account.status !== 'active') return { status: 'error', error: { code: 'ACCOUNT_QUARANTINED', message: account.reason ?? 'Tenant is quarantined' } };
      const available = account.balance_micros - account.reserved_micros - account.risk_reserve_micros;
      if (available < input.amountMicros) {
        return { status: 'error', error: { code: 'INSUFFICIENT_CREDITS', message: 'Insufficient credits after risk reserve' } };
      }
      const now = new Date().toISOString();
      this.ctx.storage.sql.exec(
        "INSERT INTO credit_reservations(id, amount_micros, status, expires_at, created_at) VALUES (?, ?, 'pending', ?, ?)",
        input.id,
        input.amountMicros,
        input.expiresAt,
        now,
      );
      this.ctx.storage.sql.exec(
        'UPDATE credit_account SET reserved_micros = reserved_micros + ?, updated_at = ? WHERE id = 1',
        input.amountMicros,
        now,
      );
      return { status: 'ok', value: { reservationId: input.id, account: this.requireAccount() } };
    });
  }

  settleDispatch(input: {
    reservationId: string;
    ledger: CreditLedgerRecord;
  }): CreditResult<{ applied: boolean; account: CreditAccount }> {
    if (!validMicros(input.ledger.debitMicros)) {
      return { status: 'error', error: { code: 'INVALID_CREDIT_INPUT', message: 'Ledger debit must be a non-negative safe integer' } };
    }
    return this.ctx.storage.transactionSync(() => {
      if (this.ledgerExists(input.ledger.id)) return { status: 'ok', value: { applied: false, account: this.requireAccount() } };
      const reservation = this.ctx.storage.sql.exec<ReservationRow>(
        'SELECT id, amount_micros, status FROM credit_reservations WHERE id = ?',
        input.reservationId,
      ).toArray()[0];
      if (!reservation || reservation.status !== 'pending') {
        return { status: 'error', error: { code: 'RESERVATION_NOT_FOUND', message: 'Pending reservation not found' } };
      }
      this.insertLedger(input.ledger);
      this.ctx.storage.sql.exec(
        "UPDATE credit_reservations SET status = 'settled' WHERE id = ?",
        input.reservationId,
      );
      this.ctx.storage.sql.exec(
        'UPDATE credit_account SET balance_micros = balance_micros - ?, reserved_micros = MAX(0, reserved_micros - ?), updated_at = ? WHERE id = 1',
        input.ledger.debitMicros,
        reservation.amount_micros,
        new Date().toISOString(),
      );
      return { status: 'ok', value: { applied: true, account: this.requireAccount() } };
    });
  }

  applyUsage(record: CreditLedgerRecord): CreditResult<{ applied: boolean; account: CreditAccount }> {
    if (!validMicros(record.debitMicros)) {
      return { status: 'error', error: { code: 'INVALID_CREDIT_INPUT', message: 'Ledger debit must be a non-negative safe integer' } };
    }
    return this.ctx.storage.transactionSync(() => {
      if (this.ledgerExists(record.id)) return { status: 'ok', value: { applied: false, account: this.requireAccount() } };
      this.insertLedger(record);
      this.ctx.storage.sql.exec(
        'UPDATE credit_account SET balance_micros = balance_micros - ?, updated_at = ? WHERE id = 1',
        record.debitMicros,
        new Date().toISOString(),
      );
      return { status: 'ok', value: { applied: true, account: this.requireAccount() } };
    });
  }

  /** Every ledger row, oldest first; with `limit`, the newest `limit` rows, newest first. */
  listLedger(limit?: number): CreditLedgerRecord[] {
    return this.ctx.storage.sql.exec<{
      id: string;
      resource: string;
      quantity: string;
      rate_version: string;
      debit_micros: number;
      window_start: string;
      window_end: string;
      created_at: string;
    }>(
      limit === undefined ? 'SELECT * FROM credit_ledger ORDER BY created_at, id' : 'SELECT * FROM credit_ledger ORDER BY created_at DESC, id DESC LIMIT ?',
      ...(limit === undefined ? [] : [limit]),
    ).toArray().map((row) => ({
      id: row.id,
      resource: row.resource,
      quantity: row.quantity,
      rateVersion: row.rate_version,
      debitMicros: row.debit_micros,
      windowStart: row.window_start,
      windowEnd: row.window_end,
      createdAt: row.created_at,
    }));
  }

  usageSummary(): { records: number; debitedMicros: number } {
    const row = this.ctx.storage.sql.exec<{ records: number; debited_micros: number }>(
      'SELECT COUNT(*) AS records, COALESCE(SUM(debit_micros), 0) AS debited_micros FROM credit_ledger',
    ).one();
    return { records: row.records, debitedMicros: row.debited_micros };
  }

  quarantine(reason: string): CreditResult<CreditAccount> {
    const account = this.accountRow();
    if (!account) return { status: 'error', error: { code: 'ACCOUNT_UNCONFIGURED', message: 'Tenant credit account is not configured' } };
    this.ctx.storage.sql.exec(
      "UPDATE credit_account SET status = 'quarantined', reason = ?, updated_at = ? WHERE id = 1",
      reason.slice(0, 500),
      new Date().toISOString(),
    );
    return { status: 'ok', value: this.requireAccount() };
  }

  resume(): CreditResult<CreditAccount> {
    const account = this.accountRow();
    if (!account) return { status: 'error', error: { code: 'ACCOUNT_UNCONFIGURED', message: 'Tenant credit account is not configured' } };
    this.ctx.storage.sql.exec(
      "UPDATE credit_account SET status = 'active', reason = NULL, updated_at = ? WHERE id = 1",
      new Date().toISOString(),
    );
    return { status: 'ok', value: this.requireAccount() };
  }

  /** Adds credits. Idempotent by `id`; creates the account if absent and never touches holds. */
  grant(input: CreditGrantInput): CreditResult<{ applied: boolean; account: CreditAccount }> {
    if (!validText(input.id, 200) || !validText(input.reason, 500) || !validText(input.grantedBy, 200)) return invalid('Grant id, reason and grantor are required');
    if (!validMicros(input.amountMicros) || input.amountMicros === 0) return invalid('A grant must be a positive safe integer');
    return this.ctx.storage.transactionSync(() => {
      if (this.ctx.storage.sql.exec('SELECT id FROM credit_grants WHERE id = ?', input.id).toArray().length > 0) {
        return { status: 'ok', value: { applied: false, account: this.requireAccount() } };
      }
      this.applyGrant(input, new Date().toISOString());
      return { status: 'ok', value: { applied: true, account: this.requireAccount() } };
    });
  }

  /** The allowance rule. A period's bucket keeps the amount it was made with. */
  setAllowance(input: { amountMicros: number; period: 'week' | 'month'; source: string }): CreditResult<CreditAllowanceRule> {
    if (!validMicros(input.amountMicros) || !validText(input.source, 200)) return invalid('Allowance amount and source are invalid');
    if (input.period !== 'week' && input.period !== 'month') return invalid('Allowance period must be week or month');
    const updatedAt = new Date().toISOString();
    this.ctx.storage.sql.exec(`
      INSERT INTO credit_allowance(id, amount_micros, period, source, updated_at) VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET amount_micros = excluded.amount_micros, period = excluded.period, source = excluded.source, updated_at = excluded.updated_at
    `, input.amountMicros, input.period, input.source, updatedAt);
    return { status: 'ok', value: { amountMicros: input.amountMicros, period: input.period, source: input.source, updatedAt } };
  }

  /** Per-account caps. `null` falls back to the platform default; 0 closes the window. */
  setCaps(input: { monthMicros: number | null; weekMicros: number | null; chatDayMicros: number | null; updatedBy: string }): CreditResult<CreditCapsRule> {
    if (!nullableMicros(input.monthMicros) || !nullableMicros(input.weekMicros) || !nullableMicros(input.chatDayMicros) || !validText(input.updatedBy, 200)) {
      return invalid('Caps must be null or non-negative safe integers');
    }
    const updatedAt = new Date().toISOString();
    this.ctx.storage.sql.exec(`
      INSERT INTO credit_caps(id, month_micros, week_micros, chat_day_micros, updated_by, updated_at) VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET month_micros = excluded.month_micros, week_micros = excluded.week_micros,
        chat_day_micros = excluded.chat_day_micros, updated_by = excluded.updated_by, updated_at = excluded.updated_at
    `, input.monthMicros, input.weekMicros, input.chatDayMicros, input.updatedBy, updatedAt);
    return { status: 'ok', value: { ...input, updatedAt } };
  }

  /** Holds `amountMicros` for one request, allowance first. Idempotent by `id`. */
  reserve(request: CreditReserveRequest): CreditReserveAnswer {
    const input = CreditReserveRequestSchema.parse(request);
    return this.ctx.storage.transactionSync((): CreditReserveAnswer => {
      const now = Date.now();
      this.expireReservations(now);
      const existing = this.hold(input.id);
      if (existing) return { ok: true, id: existing.id, expiresAt: new Date(existing.expires_at).toISOString() };
      const nowIso = new Date(now).toISOString();
      if (!this.accountRow() && !this.allowanceRule()) return { ok: false, refusal: { kind: 'unconfigured' } };
      const account = this.ensureAccount(nowIso);
      if (account.status !== 'active') return { ok: false, refusal: { kind: 'quarantined', reason: account.reason ?? 'held by the GitSpace operator' } };
      const allowance = this.allowanceBucket(now, true);
      const available = account.balance_micros - account.reserved_micros - account.risk_reserve_micros + allowance.leftMicros;
      if (available < input.amountMicros) return { ok: false, refusal: { kind: 'insufficient', availableMicros: available, neededMicros: input.amountMicros } };
      const cap = this.capRefusal(input.service, input.amountMicros, now);
      if (cap) return { ok: false, refusal: cap };
      const allowancePart = Math.min(input.amountMicros, allowance.leftMicros);
      const expiresAt = now + CREDIT_HOLD_TTL_MS;
      this.ctx.storage.sql.exec(
        `INSERT INTO credit_reservations(id, amount_micros, status, expires_at, created_at, service, model, workspace_id, allowance_micros)
         VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
        input.id, input.amountMicros, expiresAt, nowIso, input.service, input.model, input.workspaceId, allowancePart,
      );
      this.ctx.storage.sql.exec(
        'UPDATE credit_account SET reserved_micros = reserved_micros + ?, updated_at = ? WHERE id = 1',
        input.amountMicros - allowancePart,
        nowIso,
      );
      return { ok: true, id: input.id, expiresAt: new Date(expiresAt).toISOString() };
    });
  }

  /**
   * Debits a held request, allowance first, then the balance, which may go negative. Idempotent by `id`. A hold that
   * expired still settles; its hold was already released.
   */
  settle(request: CreditSettleRequest): CreditResult<CreditSettleAnswer> {
    const input = CreditSettleRequestSchema.parse(request);
    return this.ctx.storage.transactionSync((): CreditResult<CreditSettleAnswer> => {
      if (this.ledgerExists(input.id)) return { status: 'ok', value: { ok: true, id: input.id, balanceMicros: this.requireAccount().balanceMicros, duplicate: true } };
      const hold = this.hold(input.id);
      if (!hold || hold.status === 'settled') return { status: 'error', error: { code: 'RESERVATION_NOT_FOUND', message: 'No hold for this settle' } };
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const debit = Math.min(input.debitMicros, hold.amount_micros * CREDIT_SETTLE_HOLD_MULTIPLE);
      this.ctx.storage.sql.exec("UPDATE credit_reservations SET status = 'settled' WHERE id = ?", hold.id);
      if (hold.status === 'pending') {
        this.ctx.storage.sql.exec(
          'UPDATE credit_account SET reserved_micros = MAX(0, reserved_micros - ?) WHERE id = 1',
          hold.amount_micros - hold.allowance_micros,
        );
      }
      const allowance = this.allowanceBucket(now, true);
      const allowancePaid = Math.min(debit, allowance.leftMicros);
      if (allowancePaid > 0) {
        this.ctx.storage.sql.exec('UPDATE credit_allowance_periods SET spent_micros = spent_micros + ? WHERE period_start = ?', allowancePaid, allowance.start);
      }
      this.ensureAccount(nowIso);
      this.ctx.storage.sql.exec(
        'UPDATE credit_account SET balance_micros = balance_micros - ?, updated_at = ? WHERE id = 1',
        debit - allowancePaid,
        nowIso,
      );
      this.insertLedger({
        id: input.id,
        resource: `credits:${hold.service ?? 'unknown'}`,
        quantity: JSON.stringify({ usage: input.usage, partial: input.partial }),
        rateVersion: 'gitspace-tenant-priced',
        debitMicros: debit,
        windowStart: hold.created_at,
        windowEnd: nowIso,
        createdAt: nowIso,
      }, { service: hold.service, model: input.model, gatewayLogId: input.gatewayLogId, allowanceMicros: allowancePaid });
      return { status: 'ok', value: { ok: true, id: input.id, balanceMicros: this.requireAccount().balanceMicros, duplicate: false } };
    });
  }

  /** The account, its allowance, its caps with what they have used, and 30 days of spend by service and model. */
  view(): CreditsView {
    const now = Date.now();
    const since = new Date(now - SPEND_WINDOW_MS).toISOString();
    const account = this.accountRow();
    const rule = this.allowanceRule();
    const spend: CreditsView['spend'] = [];
    for (const row of this.ctx.storage.sql.exec<{ service: string; model: string | null; micros: number }>(
      `SELECT service, model, SUM(debit_micros) AS micros FROM credit_ledger
       WHERE service IS NOT NULL AND created_at >= ? GROUP BY service, model ORDER BY micros DESC`,
      since,
    )) {
      const service = CreditServiceSchema.safeParse(row.service);
      if (service.success) spend.push({ service: service.data, model: row.model, micros: Math.max(0, row.micros) });
    }
    const bucket = this.allowanceBucket(now, false);
    return {
      account: account
        ? { status: account.status === 'quarantined' ? 'quarantined' : 'active', balanceMicros: account.balance_micros, reservedMicros: account.reserved_micros, quarantineReason: account.reason }
        : null,
      allowance: rule ? { amountMicros: rule.amountMicros, period: rule.period, leftMicros: bucket.leftMicros, endsAt: bucket.end } : null,
      caps: this.caps(now),
      spend,
      since,
    };
  }

  /** The newest 200 grants, newest first. */
  listGrants(): CreditGrantRecord[] {
    return this.ctx.storage.sql.exec<{ id: string; amount_micros: number; reason: string; granted_by: string; created_at: string }>(
      'SELECT id, amount_micros, reason, granted_by, created_at FROM credit_grants ORDER BY created_at DESC, id DESC LIMIT 200',
    ).toArray().map(row => ({ id: row.id, amountMicros: row.amount_micros, reason: row.reason, grantedBy: row.granted_by, createdAt: row.created_at }));
  }

  /**
   * Checks one Gateway log against the ledger, once per log id. The charge target is the log's cost × 1.10. A matched
   * row off by more than the tolerance gets one adjustment: a `reconcile:<logId>` debit or a refund grant. A log with no
   * row is billed at the target. With `apply` false the difference is recorded with `applied = 0` and nothing is
   * charged; that log is not checked again, so a later run in apply mode leaves it as reported.
   */
  reconcile(log: CreditGatewayLog, apply: boolean): CreditResult<CreditReconciliation> {
    if (!validText(log.logId, 200) || !Number.isFinite(log.costUsd) || log.costUsd < 0) return invalid('Gateway log is invalid');
    return this.ctx.storage.transactionSync((): CreditResult<CreditReconciliation> => {
      const seen = this.ctx.storage.sql.exec<ReconciliationRow>(
        'SELECT log_id, ledger_id, cost_micros, charged_micros, adjustment_micros FROM credit_reconciliation WHERE log_id = ?',
        log.logId,
      ).toArray()[0];
      if (seen) {
        return { status: 'ok', value: { logId: seen.log_id, ledgerId: seen.ledger_id, costMicros: seen.cost_micros, chargedMicros: seen.charged_micros, adjustmentMicros: seen.adjustment_micros, applied: false, duplicate: true } };
      }
      const adjustmentId = `reconcile:${log.logId}`;
      const row = this.ctx.storage.sql.exec<{ id: string; debit_micros: number; service: string | null; model: string | null }>(
        `SELECT id, debit_micros, service, model FROM credit_ledger
         WHERE (gateway_log_id = ? OR id = ?) AND id <> ? ORDER BY gateway_log_id = ? DESC LIMIT 1`,
        log.logId, log.reservationId ?? '', adjustmentId, log.logId,
      ).toArray()[0];
      const costMicros = usdToMicros(log.costUsd);
      const target = markedUpMicros(log.costUsd);
      const charged = row?.debit_micros ?? 0;
      const tolerance = row ? Math.max(CREDIT_RECONCILE_TOLERANCE_MICROS, Math.ceil(target / 100)) : 0;
      const adjustment = Math.abs(target - charged) > tolerance ? target - charged : 0;
      const nowIso = new Date().toISOString();
      if (apply && adjustment > 0) {
        this.ensureAccount(nowIso);
        this.insertLedger({
          id: adjustmentId,
          resource: `credits:${row?.service ?? 'chat'}`,
          quantity: JSON.stringify({ costMicros }),
          rateVersion: 'gateway-cost-x1.10',
          debitMicros: adjustment,
          windowStart: nowIso,
          windowEnd: nowIso,
          createdAt: nowIso,
        }, { service: row?.service ?? 'chat', model: row?.model ?? log.model, gatewayLogId: log.logId, allowanceMicros: 0 });
        this.ctx.storage.sql.exec('UPDATE credit_account SET balance_micros = balance_micros - ?, updated_at = ? WHERE id = 1', adjustment, nowIso);
      }
      if (apply && adjustment < 0) {
        this.applyGrant({ id: adjustmentId, amountMicros: -adjustment, reason: 'Reconciled with Cloudflare', grantedBy: 'reconciliation' }, nowIso);
      }
      this.ctx.storage.sql.exec(
        'INSERT INTO credit_reconciliation(log_id, ledger_id, cost_micros, charged_micros, adjustment_micros, applied, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        log.logId, row?.id ?? null, costMicros, charged, adjustment, apply && adjustment !== 0 ? 1 : 0, nowIso,
      );
      return { status: 'ok', value: { logId: log.logId, ledgerId: row?.id ?? null, costMicros, chargedMicros: charged, adjustmentMicros: adjustment, applied: apply && adjustment !== 0, duplicate: false } };
    });
  }

  consumeAdminNonce(nonce: string, timestamp: number, maxSkewMs: number): boolean {
    if (!nonce || !Number.isSafeInteger(timestamp) || Math.abs(Date.now() - timestamp) > maxSkewMs) return false;
    this.ctx.storage.sql.exec('DELETE FROM admin_nonces WHERE used_at < ?', timestamp - maxSkewMs * 2);
    try {
      this.ctx.storage.sql.exec('INSERT INTO admin_nonces(nonce, used_at) VALUES (?, ?)', nonce, timestamp);
      return true;
    } catch {
      return false;
    }
  }

  private expireReservations(now: number): void {
    const released = this.ctx.storage.sql.exec<{ released: number }>(
      "SELECT COALESCE(SUM(amount_micros - allowance_micros), 0) AS released FROM credit_reservations WHERE status = 'pending' AND expires_at <= ?",
      now,
    ).one().released;
    this.ctx.storage.sql.exec("UPDATE credit_reservations SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?", now);
    if (released > 0) this.ctx.storage.sql.exec('UPDATE credit_account SET reserved_micros = MAX(0, reserved_micros - ?) WHERE id = 1', released);
  }

  private hold(id: string): HoldRow | undefined {
    return this.ctx.storage.sql.exec<HoldRow>(
      'SELECT id, amount_micros, status, expires_at, created_at, service, allowance_micros FROM credit_reservations WHERE id = ?',
      id,
    ).toArray()[0];
  }

  private ensureAccount(nowIso: string): AccountRow {
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO credit_account(id, balance_micros, reserved_micros, risk_reserve_micros, status, reason, updated_at) VALUES (1, 0, 0, 0, 'active', NULL, ?)",
      nowIso,
    );
    const row = this.accountRow();
    if (!row) throw new Error('Credit account invariant violated');
    return row;
  }

  private applyGrant(input: CreditGrantInput, nowIso: string): void {
    this.ensureAccount(nowIso);
    this.ctx.storage.sql.exec(
      'INSERT INTO credit_grants(id, amount_micros, reason, granted_by, created_at) VALUES (?, ?, ?, ?, ?)',
      input.id, input.amountMicros, input.reason, input.grantedBy, nowIso,
    );
    this.ctx.storage.sql.exec('UPDATE credit_account SET balance_micros = balance_micros + ?, updated_at = ? WHERE id = 1', input.amountMicros, nowIso);
  }

  private allowanceRule(): CreditAllowanceRule | null {
    const row = this.ctx.storage.sql.exec<AllowanceRuleRow>('SELECT amount_micros, period, source, updated_at FROM credit_allowance WHERE id = 1').toArray()[0];
    return row ? { amountMicros: row.amount_micros, period: row.period === 'week' ? 'week' : 'month', source: row.source, updatedAt: row.updated_at } : null;
  }

  /** What is left of the current period's allowance after spends and pending holds. `create` makes the period's bucket. */
  private allowanceBucket(now: number, create: boolean): AllowanceBucket {
    const rule = this.allowanceRule();
    if (!rule) return { leftMicros: 0, start: '', end: '' };
    const bounds = periodBounds(now, rule.period);
    if (create) {
      this.ctx.storage.sql.exec(
        'INSERT OR IGNORE INTO credit_allowance_periods(period_start, period_end, granted_micros, spent_micros) VALUES (?, ?, ?, 0)',
        bounds.start, bounds.end, rule.amountMicros,
      );
    }
    const bucket = this.ctx.storage.sql.exec<{ granted_micros: number; spent_micros: number }>(
      'SELECT granted_micros, spent_micros FROM credit_allowance_periods WHERE period_start = ?',
      bounds.start,
    ).toArray()[0];
    const held = this.ctx.storage.sql.exec<{ held: number }>(
      "SELECT COALESCE(SUM(allowance_micros), 0) AS held FROM credit_reservations WHERE status = 'pending' AND created_at >= ?",
      bounds.start,
    ).one().held;
    const granted = bucket?.granted_micros ?? rule.amountMicros;
    const spent = bucket?.spent_micros ?? 0;
    return { leftMicros: Math.max(0, granted - spent - held), start: bounds.start, end: bounds.end };
  }

  /** Each cap in force, with ledger debits plus pending holds in its window. The daily cap counts chat only. */
  private caps(now: number): CreditCapUse[] {
    const row = this.ctx.storage.sql.exec<CapsRow>('SELECT month_micros, week_micros, chat_day_micros FROM credit_caps WHERE id = 1').toArray()[0];
    const windows: readonly { window: CreditCapWindow; period: CreditPeriod; cap: number | null }[] = [
      { window: 'month', period: 'month', cap: row?.month_micros ?? defaultCap(this.env.CREDIT_CAP_MONTH_MICROS) },
      { window: 'week', period: 'week', cap: row?.week_micros ?? defaultCap(this.env.CREDIT_CAP_WEEK_MICROS) },
      { window: 'chat-day', period: 'day', cap: row?.chat_day_micros ?? defaultCap(this.env.CREDIT_CAP_CHAT_DAY_MICROS) },
    ];
    const uses: CreditCapUse[] = [];
    for (const { window, period, cap } of windows) {
      if (cap === null) continue;
      const bounds = periodBounds(now, period);
      uses.push({ window, capMicros: cap, usedMicros: this.capUsed(bounds.start, window === 'chat-day'), resetsAt: bounds.end });
    }
    return uses;
  }

  private capUsed(since: string, chatOnly: boolean): number {
    const services = chatOnly ? "service = 'chat'" : 'service IS NOT NULL';
    const debited = this.ctx.storage.sql.exec<{ micros: number }>(
      `SELECT COALESCE(SUM(debit_micros), 0) AS micros FROM credit_ledger WHERE ${services} AND created_at >= ?`,
      since,
    ).one().micros;
    const held = this.ctx.storage.sql.exec<{ micros: number }>(
      `SELECT COALESCE(SUM(amount_micros), 0) AS micros FROM credit_reservations WHERE status = 'pending' AND ${services} AND created_at >= ?`,
      since,
    ).one().micros;
    return Math.max(0, debited + held);
  }

  private capRefusal(service: CreditService, amountMicros: number, now: number): CreditRefusal | null {
    for (const cap of this.caps(now)) {
      if (cap.window === 'chat-day' && service !== 'chat') continue;
      if (cap.usedMicros + amountMicros > cap.capMicros) return { kind: 'cap', window: cap.window, capMicros: cap.capMicros };
    }
    return null;
  }

  private accountRow(): AccountRow | undefined {
    return this.ctx.storage.sql.exec<AccountRow>(
      'SELECT balance_micros, reserved_micros, risk_reserve_micros, status, reason FROM credit_account WHERE id = 1',
    ).toArray()[0];
  }

  private requireAccount(): CreditAccount {
    const row = this.accountRow();
    if (!row) throw new Error('Credit account invariant violated');
    return this.toAccount(row);
  }

  private toAccount(row: AccountRow): CreditAccount {
    return {
      balanceMicros: row.balance_micros,
      reservedMicros: row.reserved_micros,
      riskReserveMicros: row.risk_reserve_micros,
      availableMicros: row.balance_micros - row.reserved_micros - row.risk_reserve_micros,
      status: row.status === 'quarantined' ? 'quarantined' : 'active',
      ...(row.reason ? { reason: row.reason } : {}),
    };
  }

  private ledgerExists(id: string): boolean {
    return this.ctx.storage.sql.exec<{ id: string }>('SELECT id FROM credit_ledger WHERE id = ?', id).toArray().length > 0;
  }

  private insertLedger(record: CreditLedgerRecord, credits: CreditLedgerCredits = { service: null, model: null, gatewayLogId: null, allowanceMicros: 0 }): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO credit_ledger(id, resource, quantity, rate_version, debit_micros, window_start, window_end, created_at, service, model, gateway_log_id, allowance_micros)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.id,
      record.resource,
      record.quantity,
      record.rateVersion,
      record.debitMicros,
      record.windowStart,
      record.windowEnd,
      record.createdAt,
      credits.service,
      credits.model,
      credits.gatewayLogId,
      credits.allowanceMicros,
    );
  }
}
