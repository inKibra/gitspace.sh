import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CreditReserveRequest, CreditService, CreditSettleRequest } from '@gitspace/protocol/credits';
import { calculateCreditExposureBound, calculateUsageCharges, totalChargeMicros } from '../src/credits.js';
import { CreditLedgerDO, type CreditLedgerRecord } from '../src/credit-ledger.js';

function ledgerRecord(id: string, debitMicros: number): CreditLedgerRecord {
  return {
    id,
    resource: 'worker-request',
    quantity: '1',
    rateVersion: 'cloudflare-2026-08-27',
    debitMicros,
    windowStart: '2026-08-27T00:00:00.000Z',
    windowEnd: '2026-08-27T00:01:00.000Z',
    createdAt: '2026-08-27T00:01:01.000Z',
  };
}

describe('Cloudflare rate card', () => {
  it('uses published gross rates and leaves R2 egress free', () => {
    const result = calculateUsageCharges([
      { resource: 'worker-request', quantity: 1_000_000n },
      { resource: 'do-request', quantity: 1_000_000n },
      { resource: 'r2-class-a', quantity: 1_000_000n },
      { resource: 'r2-egress-byte', quantity: 10_000_000_000n },
    ]);
    expect(result.status).toBe('ok');
    if (result.status === 'error') throw result.error;
    expect(result.value.map((charge) => charge.debitMicros)).toEqual([300_000n, 150_000n, 4_500_000n, 0n]);
    expect(totalChargeMicros(result.value)).toBe(4_950_000n);
  });

  it('refuses to claim a finite exposure bound without an enforced tenant burn ceiling', () => {
    const unbounded = calculateCreditExposureBound({
      analyticsLagMs: 60_000,
      pollIntervalMs: 10_000,
      enforcementLatencyMs: 5_000,
      prepaidRiskReserveMicros: 1_000n,
      maxBurnMicrosPerSecond: null,
    });
    expect(unbounded).toMatchObject({ status: 'error', error: { _tag: 'UnboundedCreditExposure' } });

    const bounded = calculateCreditExposureBound({
      analyticsLagMs: 60_000,
      pollIntervalMs: 10_000,
      enforcementLatencyMs: 5_000,
      prepaidRiskReserveMicros: 1_000n,
      maxBurnMicrosPerSecond: 10n,
    });
    expect(bounded).toMatchObject({
      status: 'ok',
      value: {
        detectionWindowMs: 75_000,
        unreportedBurnMicros: 750n,
        totalExposureMicros: 1_750n,
      },
    });
  });
});

describe('CreditLedgerDO', () => {
  it('reserves and settles idempotently', async () => {
    const credits = env.CREDITS.getByName('alpha');
    const configured = await credits.configure({ balanceMicros: 1_000, riskReserveMicros: 100 });
    expect(configured).toMatchObject({ status: 'ok', value: { availableMicros: 900 } });

    const reservation = { id: 'request-1', amountMicros: 100, expiresAt: Date.now() + 30_000 };
    const firstReserve = await credits.reserveDispatch(reservation);
    const duplicateReserve = await credits.reserveDispatch(reservation);
    expect(firstReserve).toMatchObject({ status: 'ok', value: { account: { reservedMicros: 100, availableMicros: 800 } } });
    expect(duplicateReserve).toMatchObject({ status: 'ok', value: { account: { reservedMicros: 100, availableMicros: 800 } } });

    const firstSettle = await credits.settleDispatch({ reservationId: reservation.id, ledger: ledgerRecord('dispatch:request-1', 1) });
    const duplicateSettle = await credits.settleDispatch({ reservationId: reservation.id, ledger: ledgerRecord('dispatch:request-1', 1) });
    expect(firstSettle).toMatchObject({ status: 'ok', value: { applied: true, account: { balanceMicros: 999, reservedMicros: 0 } } });
    expect(duplicateSettle).toMatchObject({ status: 'ok', value: { applied: false, account: { balanceMicros: 999, reservedMicros: 0 } } });

    const firstUsage = await credits.applyUsage(ledgerRecord('usage:window-1', 50));
    const duplicateUsage = await credits.applyUsage(ledgerRecord('usage:window-1', 50));
    expect(firstUsage).toMatchObject({ status: 'ok', value: { applied: true, account: { balanceMicros: 949 } } });
    expect(duplicateUsage).toMatchObject({ status: 'ok', value: { applied: false, account: { balanceMicros: 949 } } });
    expect(await credits.listLedger()).toHaveLength(2);
    expect(await credits.usageSummary()).toEqual({ records: 2, debitedMicros: 51 });
  });


  it('keeps the risk reserve unavailable and blocks quarantined tenants', async () => {
    const credits = env.CREDITS.getByName('limited');
    await credits.configure({ balanceMicros: 100, riskReserveMicros: 90 });
    expect(await credits.reserveDispatch({ id: 'too-large', amountMicros: 11, expiresAt: Date.now() + 30_000 }))
      .toMatchObject({ status: 'error', error: { code: 'INSUFFICIENT_CREDITS' } });
    await credits.quarantine('hostile test');
    expect(await credits.reserveDispatch({ id: 'after-quarantine', amountMicros: 1, expiresAt: Date.now() + 30_000 }))
      .toMatchObject({ status: 'error', error: { code: 'ACCOUNT_QUARANTINED' } });
  });

  it('restores a quarantined balance without changing prepaid funds', async () => {
    const credits = env.CREDITS.getByName('restorable');
    await credits.configure({ balanceMicros: 100, riskReserveMicros: 20 });
    await credits.quarantine('operator review');
    expect(await credits.resume()).toMatchObject({ status: 'ok', value: { status: 'active', balanceMicros: 100, riskReserveMicros: 20 } });
  });
});


describe('TenantControlDO', () => {
  it('persists quarantine, suspension, and restoration reasons', async () => {
    const control = env.TENANT_CONTROL.getByName('controlled');
    expect(await control.get()).toEqual({ status: 'active', reason: null, updatedAt: null });
    expect(await control.set({ status: 'quarantined', reason: 'abuse review' })).toMatchObject({ status: 'quarantined', reason: 'abuse review' });
    expect(await control.set({ status: 'suspended', reason: 'manual hold' })).toMatchObject({ status: 'suspended', reason: 'manual hold' });
    expect(await control.set({ status: 'active', reason: null })).toMatchObject({ status: 'active', reason: null });
  });
});

function hold(id: string, amountMicros: number, service: CreditService = 'chat'): CreditReserveRequest {
  return { id, model: 'claude-opus-5-5', service, workspaceId: 'workspace-1', amountMicros };
}

function spent(id: string, debitMicros: number): CreditSettleRequest {
  return { id, model: 'claude-opus-5-5', debitMicros, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, gatewayLogId: `log-${id}`, partial: false };
}

/** Runs `body` inside a fresh ledger object, with Date faked from `at` so periods can be crossed. */
async function inLedger(at: string, body: (ledger: CreditLedgerDO) => void): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(at));
  await runInDurableObject(env.CREDITS.getByName(crypto.randomUUID()), (ledger) => { body(ledger); });
}

describe('CreditLedgerDO credits for models', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('adds a grant without expiring holds', async () => {
    await inLedger('2026-12-02T12:00:00.000Z', (ledger) => {
      expect(ledger.grant({ id: 'g1', amountMicros: 1_000, reason: 'trial', grantedBy: 'operator@example.test' })).toMatchObject({ status: 'ok', value: { applied: true } });
      expect(ledger.reserve(hold('h1', 300))).toMatchObject({ ok: true });
      expect(ledger.grant({ id: 'g2', amountMicros: 500, reason: 'top-up', grantedBy: 'operator@example.test' }))
        .toMatchObject({ status: 'ok', value: { applied: true, account: { balanceMicros: 1_500, reservedMicros: 300 } } });
      expect(ledger.settle(spent('h1', 200))).toMatchObject({ status: 'ok', value: { balanceMicros: 1_300, duplicate: false } });
      expect(ledger.listGrants().map(grant => grant.id).sort()).toEqual(['g1', 'g2']);
    });
  });

  it('treats a repeated grant id as a no-op', async () => {
    await inLedger('2026-12-02T12:00:00.000Z', (ledger) => {
      const grant = { id: 'invoice-7', amountMicros: 1_000, reason: 'paid', grantedBy: 'operator@example.test' };
      ledger.grant(grant);
      expect(ledger.grant(grant)).toMatchObject({ status: 'ok', value: { applied: false, account: { balanceMicros: 1_000 } } });
    });
  });

  it('spends the allowance first, makes its bucket once per period, and drops it at period end', async () => {
    await inLedger('2026-12-02T12:00:00.000Z', (ledger) => {
      ledger.grant({ id: 'g', amountMicros: 5_000, reason: 'trial', grantedBy: 'operator@example.test' });
      ledger.setAllowance({ amountMicros: 1_000, period: 'week', source: 'invite:abc' });
      ledger.reserve(hold('a', 400));
      expect(ledger.settle(spent('a', 400))).toMatchObject({ status: 'ok', value: { balanceMicros: 5_000 } });
      // A new rule waits for the next period: this week's bucket keeps 1_000.
      ledger.setAllowance({ amountMicros: 2_000, period: 'week', source: 'operator' });
      expect(ledger.view().allowance).toEqual({ amountMicros: 2_000, period: 'week', leftMicros: 600, endsAt: '2026-12-07T00:00:00.000Z' });
      ledger.reserve(hold('b', 1_000));
      expect(ledger.settle(spent('b', 1_000))).toMatchObject({ status: 'ok', value: { balanceMicros: 4_600 } });
      vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
      expect(ledger.view().allowance).toEqual({ amountMicros: 2_000, period: 'week', leftMicros: 2_000, endsAt: '2026-12-14T00:00:00.000Z' });
    });
  });

  it('lets an allowance alone open the account', async () => {
    await inLedger('2026-12-02T12:00:00.000Z', (ledger) => {
      expect(ledger.reserve(hold('none', 1))).toEqual({ ok: false, refusal: { kind: 'unconfigured' } });
      ledger.setAllowance({ amountMicros: 100, period: 'month', source: 'invite:abc' });
      expect(ledger.reserve(hold('x', 100))).toMatchObject({ ok: true });
      expect(ledger.reserve(hold('y', 1))).toEqual({ ok: false, refusal: { kind: 'insufficient', availableMicros: 0, neededMicros: 1 } });
    });
  });

  it('refuses chat at the daily cap edge and leaves search out of it', async () => {
    await inLedger('2026-12-02T12:00:00.000Z', (ledger) => {
      ledger.grant({ id: 'g', amountMicros: 10_000, reason: 'trial', grantedBy: 'operator@example.test' });
      ledger.setCaps({ monthMicros: null, weekMicros: null, chatDayMicros: 1_000, updatedBy: 'operator@example.test' });
      ledger.reserve(hold('c1', 600));
      ledger.settle(spent('c1', 600));
      expect(ledger.reserve(hold('c2', 400))).toMatchObject({ ok: true });
      expect(ledger.reserve(hold('c3', 1))).toEqual({ ok: false, refusal: { kind: 'cap', window: 'chat-day', capMicros: 1_000 } });
      expect(ledger.reserve(hold('s1', 500, 'search'))).toMatchObject({ ok: true });
      vi.setSystemTime(new Date('2026-12-03T00:00:00.000Z'));
      expect(ledger.reserve(hold('c4', 1))).toMatchObject({ ok: true });
    });
  });

  it('counts pending holds toward a cap', async () => {
    await inLedger('2026-12-02T12:00:00.000Z', (ledger) => {
      ledger.grant({ id: 'g', amountMicros: 10_000, reason: 'trial', grantedBy: 'operator@example.test' });
      ledger.setCaps({ monthMicros: null, weekMicros: 1_000, chatDayMicros: null, updatedBy: 'operator@example.test' });
      expect(ledger.reserve(hold('p1', 700, 'search'))).toMatchObject({ ok: true });
      expect(ledger.reserve(hold('p2', 400, 'search'))).toEqual({ ok: false, refusal: { kind: 'cap', window: 'week', capMicros: 1_000 } });
      expect(ledger.view().caps).toEqual([{ window: 'week', capMicros: 1_000, usedMicros: 700, resetsAt: '2026-12-07T00:00:00.000Z' }]);
    });
  });

  it('settles an expired hold once', async () => {
    await inLedger('2026-12-02T12:00:00.000Z', (ledger) => {
      ledger.grant({ id: 'g', amountMicros: 1_000, reason: 'trial', grantedBy: 'operator@example.test' });
      ledger.reserve(hold('slow', 300));
      vi.setSystemTime(new Date('2026-12-02T12:16:00.000Z'));
      ledger.reserve(hold('next', 100));
      expect(ledger.view().account).toMatchObject({ reservedMicros: 100 });
      expect(ledger.settle(spent('slow', 250))).toEqual({ status: 'ok', value: { ok: true, id: 'slow', balanceMicros: 750, duplicate: false } });
      expect(ledger.settle(spent('slow', 250))).toEqual({ status: 'ok', value: { ok: true, id: 'slow', balanceMicros: 750, duplicate: true } });
      expect(ledger.view().account).toMatchObject({ reservedMicros: 100 });
    });
  });

  it('lets a settle over its hold take the balance negative, then refuses the next reserve', async () => {
    await inLedger('2026-12-02T12:00:00.000Z', (ledger) => {
      ledger.grant({ id: 'g', amountMicros: 100, reason: 'trial', grantedBy: 'operator@example.test' });
      ledger.reserve(hold('big', 50));
      expect(ledger.settle(spent('big', 150))).toMatchObject({ status: 'ok', value: { balanceMicros: -50 } });
      expect(ledger.reserve(hold('after', 1))).toEqual({ ok: false, refusal: { kind: 'insufficient', availableMicros: -50, neededMicros: 1 } });
      expect(ledger.view().spend).toEqual([{ service: 'chat', model: 'claude-opus-5-5', micros: 150 }]);
    });
  });

  it('starts on an object that holds only the old tables and keeps its rows', async () => {
    await runInDurableObject(env.CREDITS.getByName(crypto.randomUUID()), async (_ledger, state) => {
      const sql = state.storage.sql;
      for (const table of ['credit_grants', 'credit_allowance', 'credit_allowance_periods', 'credit_caps', 'credit_reconciliation', 'credit_reservations', 'credit_ledger', 'credit_account']) {
        sql.exec(`DROP TABLE IF EXISTS ${table}`);
      }
      sql.exec(`
        CREATE TABLE credit_account (id INTEGER PRIMARY KEY CHECK (id = 1), balance_micros INTEGER NOT NULL, reserved_micros INTEGER NOT NULL,
          risk_reserve_micros INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('active', 'quarantined')), reason TEXT, updated_at TEXT NOT NULL);
        CREATE TABLE credit_reservations (id TEXT PRIMARY KEY, amount_micros INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'settled', 'expired')), expires_at INTEGER NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE credit_ledger (id TEXT PRIMARY KEY, resource TEXT NOT NULL, quantity TEXT NOT NULL, rate_version TEXT NOT NULL,
          debit_micros INTEGER NOT NULL, window_start TEXT NOT NULL, window_end TEXT NOT NULL, created_at TEXT NOT NULL);
        INSERT INTO credit_account VALUES (1, 900, 0, 10, 'active', NULL, '2026-09-01T00:00:00.000Z');
        INSERT INTO credit_ledger VALUES ('usage:old', 'worker-request', '1', 'cloudflare-2026-08-27', 100, '2026-08-27T00:00:00.000Z', '2026-08-27T00:01:00.000Z', '2026-08-27T00:01:01.000Z');
      `);
      const restarted = new CreditLedgerDO(state, env);
      // The constructor's schema work runs in blockConcurrencyWhile; the next block starts after it.
      await state.blockConcurrencyWhile(async () => {});
      expect(restarted.listLedger()).toEqual([ledgerRecord('usage:old', 100)]);
      expect(restarted.reserve(hold('new', 100))).toMatchObject({ ok: true });
      expect(restarted.settle(spent('new', 100))).toMatchObject({ status: 'ok', value: { balanceMicros: 800 } });
      // Platform meter rows from before carry no service and count toward no spend by service.
      expect(restarted.view().spend).toEqual([{ service: 'chat', model: 'claude-opus-5-5', micros: 100 }]);
    });
  });
});
