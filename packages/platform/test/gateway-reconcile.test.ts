import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { CreditLedgerDO } from '../src/credit-ledger.js';
import { reconcileGatewayLogs } from '../src/gateway-reconcile.js';

const originalFetch = globalThis.fetch;
beforeEach(() => env.RELEASES.delete('gateway-reconcile/cursor.json'));
afterEach(() => { globalThis.fetch = originalFetch; });

const NOW = Date.parse('2026-12-02T12:00:00.000Z');
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

interface Log { id: string; created_at: string; model: string; cost: number; metadata?: string }

/** The Logs API over `logs`: honours the `created_at` gt/lt filters, ascending order and `page`/`per_page`. Records
 * every request URL. */
function serveLogs(logs: Log[]) {
  const requests: URL[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(new Request(input, init).url);
    requests.push(url);
    let matching = [...logs].sort((a, b) => a.created_at.localeCompare(b.created_at));
    for (let index = 0; url.searchParams.has(`filters[${index}][key]`); index++) {
      const operator = url.searchParams.get(`filters[${index}][operator]`);
      const value = Date.parse(url.searchParams.get(`filters[${index}][value][0]`) ?? '');
      matching = matching.filter(log => operator === 'gt' ? Date.parse(log.created_at) > value : Date.parse(log.created_at) < value);
    }
    const perPage = Number(url.searchParams.get('per_page'));
    const page = Number(url.searchParams.get('page'));
    return Response.json({ success: true, result: matching.slice((page - 1) * perPage, page * perPage) });
  };
  return requests;
}

function tags(tenant: string | null, reservation: string | null) {
  return JSON.stringify({ ...(tenant ? { tenant } : {}), ...(reservation ? { reservation } : {}), service: 'chat' });
}

/** A ledger holding $10 and one settled attempt `<id>` that debited `debitMicros` for Gateway log `<logId>`. */
async function ledgerWithSettle(tenant: string, attempts: Array<{ id: string; logId: string | null; debitMicros: number }>) {
  const ledger = env.CREDITS.getByName(tenant);
  await ledger.grant({ id: 'start', amountMicros: 10_000_000, reason: 'Test credits', grantedBy: 'test' });
  for (const attempt of attempts) {
    const reserved = await ledger.reserve({ id: attempt.id, model: 'claude-opus-5-5', service: 'chat', workspaceId: null, amountMicros: attempt.debitMicros });
    expect(reserved.ok).toBe(true);
    const settled = await ledger.settle({ id: attempt.id, model: 'claude-opus-5-5', debitMicros: attempt.debitMicros, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, gatewayLogId: attempt.logId, partial: false });
    expect(settled.status).toBe('ok');
  }
  return ledger;
}

async function balance(tenant: string): Promise<number> {
  return (await env.CREDITS.getByName(tenant).view()).account?.balanceMicros ?? 0;
}

function run(mode: 'report' | 'apply') {
  return reconcileGatewayLogs({ ...env, AI_GATEWAY_ID: 'test-gateway', CF_AI_GATEWAY_LOGS_TOKEN: 'test-logs-token', GATEWAY_RECONCILE_MODE: mode }, NOW);
}

async function reconciliation(tenant: string) {
  return runInDurableObject(env.CREDITS.getByName(tenant), async (_instance, state) =>
    state.storage.sql.exec<{ log_id: string; ledger_id: string | null; adjustment_micros: number; applied: number }>(
      'SELECT log_id, ledger_id, adjustment_micros, applied FROM credit_reconciliation ORDER BY log_id',
    ).toArray());
}

/** Five logs, all older than five minutes:
 * - over: cost $0.50 (target 550,000 µ$), charged 600,000 (an overcharge of 50,000);
 * - under: cost $1.00 (target 1,100,000), charged 1,000,000, matched by its `reservation` tag;
 * - close: cost $1.00, charged 1,095,000 (5,000 off, inside the 1% tolerance of 11,000);
 * - orphan: tagged with the tenant, cost $0.20, no ledger row (billed 220,000);
 * - untagged: no tenant, cost $3.00. */
async function scenario(tenant: string) {
  await ledgerWithSettle(tenant, [
    { id: 'attempt-over', logId: 'log-over', debitMicros: 600_000 },
    { id: 'attempt-under', logId: null, debitMicros: 1_000_000 },
    { id: 'attempt-close', logId: 'log-close', debitMicros: 1_095_000 },
  ]);
  return serveLogs([
    { id: 'log-over', created_at: minutesAgo(30), model: 'claude-opus-5-5', cost: 0.5, metadata: tags(tenant, 'attempt-over') },
    { id: 'log-under', created_at: minutesAgo(29), model: 'claude-opus-5-5', cost: 1, metadata: tags(tenant, 'attempt-under') },
    { id: 'log-close', created_at: minutesAgo(28), model: 'claude-opus-5-5', cost: 1, metadata: tags(tenant, 'attempt-close') },
    { id: 'log-orphan', created_at: minutesAgo(27), model: 'claude-opus-5-5', cost: 0.2, metadata: tags(tenant, 'attempt-lost') },
    { id: 'log-untagged', created_at: minutesAgo(26), model: 'gpt-6', cost: 3 },
  ]);
}

test('apply mode refunds an overcharge, debits an undercharge, bills an orphan, leaves the close one, and only counts the untagged log', async () => {
  const tenant = 'reconcile-apply';
  await scenario(tenant);
  const before = await balance(tenant);
  const result = await run('apply');
  expect(result).toMatchObject({ mode: 'apply', logs: 5, reconciled: 4, untagged: { count: 1, costUsd: 3 } });
  // +50,000 refund − 100,000 debit − 220,000 orphan.
  expect(await balance(tenant)).toBe(before + 50_000 - 100_000 - 220_000);
  expect(await reconciliation(tenant)).toEqual([
    { log_id: 'log-close', ledger_id: 'attempt-close', adjustment_micros: 0, applied: 0 },
    { log_id: 'log-orphan', ledger_id: null, adjustment_micros: 220_000, applied: 1 },
    { log_id: 'log-over', ledger_id: 'attempt-over', adjustment_micros: -50_000, applied: 1 },
    { log_id: 'log-under', ledger_id: 'attempt-under', adjustment_micros: 100_000, applied: 1 },
  ]);
  const ledger = await env.CREDITS.getByName(tenant).listLedger();
  expect(ledger.filter(row => row.id.startsWith('reconcile:')).map(row => [row.id, row.debitMicros]).sort()).toEqual([['reconcile:log-orphan', 220_000], ['reconcile:log-under', 100_000]]);
  const grants = await runInDurableObject(env.CREDITS.getByName(tenant), async (_instance, state) =>
    state.storage.sql.exec<{ id: string; amount_micros: number; reason: string; granted_by: string }>("SELECT id, amount_micros, reason, granted_by FROM credit_grants WHERE id <> 'start'").toArray());
  expect(grants).toEqual([{ id: 'reconcile:log-over', amount_micros: 50_000, reason: 'Reconciled with Cloudflare', granted_by: 'reconciliation' }]);

  // A second run, from a cursor that rereads the last log's millisecond, changes nothing.
  const afterFirst = await balance(tenant);
  await env.RELEASES.delete('gateway-reconcile/cursor.json');
  await run('apply');
  expect(await balance(tenant)).toBe(afterFirst);
  expect(await reconciliation(tenant)).toHaveLength(4);
});

test('report mode records every difference and changes no balance', async () => {
  const tenant = 'reconcile-report';
  await scenario(tenant);
  const before = await balance(tenant);
  const ledgerBefore = await env.CREDITS.getByName(tenant).listLedger();
  expect(await run('report')).toMatchObject({ mode: 'report', reconciled: 4 });
  expect(await balance(tenant)).toBe(before);
  expect(await env.CREDITS.getByName(tenant).listLedger()).toEqual(ledgerBefore);
  expect(await reconciliation(tenant)).toEqual([
    { log_id: 'log-close', ledger_id: 'attempt-close', adjustment_micros: 0, applied: 0 },
    { log_id: 'log-orphan', ledger_id: null, adjustment_micros: 220_000, applied: 0 },
    { log_id: 'log-over', ledger_id: 'attempt-over', adjustment_micros: -50_000, applied: 0 },
    { log_id: 'log-under', ledger_id: 'attempt-under', adjustment_micros: 100_000, applied: 0 },
  ]);
});

test('the cursor advances only past logs older than five minutes, and a recent log is reconciled by a later run', async () => {
  const tenant = 'reconcile-lag';
  await ledgerWithSettle(tenant, []);
  const requests = serveLogs([
    { id: 'log-old', created_at: minutesAgo(6), model: 'claude-opus-5-5', cost: 0.1, metadata: tags(tenant, 'attempt-a') },
    { id: 'log-recent', created_at: minutesAgo(2), model: 'claude-opus-5-5', cost: 0.1, metadata: tags(tenant, 'attempt-b') },
  ]);
  const first = await run('report');
  expect(first?.cursor).toBe(minutesAgo(6));
  expect((await reconciliation(tenant)).map(row => row.log_id)).toEqual(['log-old']);
  expect(requests[0]?.searchParams.get('filters[0][operator]')).toBe('lt');
  expect(requests[0]?.searchParams.get('filters[0][value][0]')).toBe(minutesAgo(5));
  expect(requests[0]?.pathname).toBe(`/client/v4/accounts/${env.CF_ACCOUNT_ID}/ai-gateway/gateways/test-gateway/logs`);

  const later = await reconcileGatewayLogs({ ...env, AI_GATEWAY_ID: 'test-gateway', CF_AI_GATEWAY_LOGS_TOKEN: 'test-logs-token' }, NOW + 10 * 60_000);
  expect(later?.cursor).toBe(minutesAgo(2));
  expect((await reconciliation(tenant)).map(row => row.log_id)).toEqual(['log-old', 'log-recent']);
});

test('without the logs secret a run logs once and reads nothing', async () => {
  const requests = serveLogs([]);
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (message: string) => { errors.push(message); };
  try {
    expect(await reconcileGatewayLogs({ ...env, AI_GATEWAY_ID: 'test-gateway', CF_AI_GATEWAY_LOGS_TOKEN: undefined }, NOW)).toBeNull();
  } finally {
    console.error = originalError;
  }
  expect(requests).toEqual([]);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain('CF_AI_GATEWAY_LOGS_TOKEN');
});

test('a ledger holding only the tables from before credits starts and reconciles', async () => {
  const stub = env.CREDITS.getByName('reconcile-old-tables');
  const result = await runInDurableObject(stub, async (_instance, state) => {
    // Back to the four tables and columns of the ledger before credits paid for models.
    for (const table of ['credit_grants', 'credit_allowance', 'credit_allowance_periods', 'credit_caps', 'credit_reconciliation', 'credit_ledger', 'credit_reservations']) state.storage.sql.exec(`DROP TABLE ${table}`);
    state.storage.sql.exec(`
      CREATE TABLE credit_reservations (id TEXT PRIMARY KEY, amount_micros INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending', 'settled', 'expired')), expires_at INTEGER NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE credit_ledger (id TEXT PRIMARY KEY, resource TEXT NOT NULL, quantity TEXT NOT NULL, rate_version TEXT NOT NULL, debit_micros INTEGER NOT NULL, window_start TEXT NOT NULL, window_end TEXT NOT NULL, created_at TEXT NOT NULL);
    `);
    state.storage.sql.exec("INSERT INTO credit_ledger VALUES ('worker-request:1', 'worker-request', '1', 'cloudflare-2026-08-27', 1, '2026-08-27T00:00:00.000Z', '2026-08-27T00:01:00.000Z', '2026-08-27T00:01:01.000Z')");
    state.storage.sql.exec("INSERT INTO credit_account(id, balance_micros, reserved_micros, risk_reserve_micros, status, reason, updated_at) VALUES (1, 1000000, 0, 0, 'active', NULL, '2026-08-27T00:00:00.000Z')");
    const restarted = new CreditLedgerDO(state, env);
    // The constructor's schema setup runs in `blockConcurrencyWhile`; this waits for it.
    await state.blockConcurrencyWhile(async () => {});
    return restarted.reconcile({ logId: 'log-old-object', reservationId: null, model: 'claude-opus-5-5', costUsd: 0.1 }, true);
  });
  expect(result).toMatchObject({ status: 'ok', value: { adjustmentMicros: 110_000, applied: true } });
  expect(await balance('reconcile-old-tables')).toBe(890_000);
});
