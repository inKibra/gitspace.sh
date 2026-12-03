import { describe, expect, it, vi } from 'vitest';
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { CreditSettleRequestSchema, creditRefusalSentence, type CreditRefusal, type CreditSettleRequest } from '@gitspace/protocol/credits';
import { accountCreditMeter, creditMeter } from '../src/gitspace-credits.js';
import type { SpaceAuthorityDO } from '../src/space-authority.js';
import type { AccountStateDO } from '../src/account-state.js';
import { network } from './network.js';

const platform = `${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}`;
const hold = { model: 'claude-haiku-5-5', amountMicros: 950_000 };
const charge = (id: string): CreditSettleRequest => ({ id, model: 'claude-haiku-5-5', debitMicros: 1_320, usage: { input: 1_200, output: 300, cacheRead: 0, cacheWrite: 0 }, gatewayLogId: 'test-gateway-log', partial: false });

/**
 * The platform's credit ledger behind `/credits/reserve` and `/credits/settle`, idempotent by id. `settles` is `'down'`
 * (answers 503, takes nothing), `'lost'` (takes the settle, then its answer is lost: 502), or `'up'`.
 */
function ledger(answer: { reserve?: CreditRefusal | 'missing' | 'down' } = {}) {
  const state = { settles: 'up' as 'down' | 'lost' | 'up', debits: new Map<string, number>(), sent: 0, reserves: [] as unknown[] };
  network.use(
    http.post(`${platform}/credits/reserve`, async ({ request }) => {
      state.reserves.push(await request.json());
      if (answer.reserve === 'missing') return new HttpResponse('Not found', { status: 404 });
      if (answer.reserve === 'down') return new HttpResponse(null, { status: 503 });
      if (answer.reserve) return HttpResponse.json({ ok: false, refusal: answer.reserve });
      return HttpResponse.json({ ok: true, id: 'reserved', expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() });
    }),
    http.post(`${platform}/credits/settle`, async ({ request }) => {
      state.sent++;
      const settle = CreditSettleRequestSchema.parse(await request.json());
      if (state.settles === 'down') return new HttpResponse(null, { status: 503 });
      const duplicate = state.debits.has(settle.id);
      if (!duplicate) state.debits.set(settle.id, settle.debitMicros);
      if (state.settles === 'lost') return new HttpResponse(null, { status: 502 });
      return HttpResponse.json({ ok: true, id: settle.id, balanceMicros: 5_000_000 - [...state.debits.values()].reduce((sum, debit) => sum + debit, 0), duplicate });
    }),
  );
  return state;
}

/** Restarts `stub`'s object; the stub returned constructs it again from its stored state. */
async function restart<T extends Rpc.DurableObjectBranded>(namespace: DurableObjectNamespace<T>, stub: DurableObjectStub<T>): Promise<DurableObjectStub<T>> {
  await runInDurableObject(stub, (_instance, state) => { state.abort('restart'); }).catch(() => undefined);
  return namespace.get(stub.id);
}

/** Makes every held settle due now, as if its retry wait had passed, with its object's alarm. */
function due(state: DurableObjectState): void {
  const past = Date.now() - 1;
  state.storage.sql.exec('UPDATE credit_settle_outbox SET next_at=?', past);
  if (state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_alarms'").toArray().length) state.storage.sql.exec("UPDATE runtime_alarms SET timestamp=? WHERE owner='credit-settles'", past);
}
const held = (state: DurableObjectState) => state.storage.sql.exec<{ id: string; attempts: number; given_up_at: number | null }>('SELECT id, attempts, given_up_at FROM credit_settle_outbox').toArray();

describe('the GitSpace credit meter', () => {
  it('reserves on the platform for the attempt\'s workspace, and refuses with C0\'s sentence when the ledger or the platform does', async () => {
    const accepted = ledger();
    await creditMeter(env, 'workspace', async () => {}).reserve({ id: 'gitspace:workspace:one', ...hold });
    expect(accepted.reserves).toEqual([{ id: 'gitspace:workspace:one', model: 'claude-haiku-5-5', service: 'chat', workspaceId: 'workspace', amountMicros: 950_000 }]);
    const refusals: Array<[CreditRefusal | 'missing' | 'down', CreditRefusal]> = [
      [{ kind: 'insufficient', availableMicros: 420_000, neededMicros: 950_000 }, { kind: 'insufficient', availableMicros: 420_000, neededMicros: 950_000 }],
      [{ kind: 'cap', window: 'chat-day', capMicros: 20_000_000 }, { kind: 'cap', window: 'chat-day', capMicros: 20_000_000 }],
      [{ kind: 'quarantined', reason: 'Paused by the operator' }, { kind: 'quarantined', reason: 'Paused by the operator' }],
      [{ kind: 'unconfigured' }, { kind: 'unconfigured' }],
      // A platform without the credit routes keeps no credits; one that does not answer cannot check them.
      ['missing', { kind: 'not-offered' }],
      ['down', { kind: 'unreachable' }],
    ];
    for (const [answer, refusal] of refusals) {
      ledger({ reserve: answer });
      await expect(creditMeter(env, null, async () => {}).reserve({ id: 'gitspace:account:refused', ...hold })).rejects.toThrow(creditRefusalSentence(refusal));
    }
  });

  it('holds a settle the platform did not take in the workspace object, sends it after a restart from the object\'s alarm, and charges it once', async () => {
    const platformLedger = ledger();
    let stub = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:credits-workspace`);
    platformLedger.settles = 'down';
    await runInDurableObject(stub, async (instance: SpaceAuthorityDO, state) => {
      // The workspace runtime's meter keeps a settle the platform refused in this object (`runtime-inference.ts`).
      const meter = creditMeter(env, 'credits-workspace', (request, expiresAt) => instance['creditSettles'].hold(request, expiresAt));
      await meter.reserve({ id: 'gitspace:credits-workspace:one', ...hold });
      await meter.settle(charge('gitspace:credits-workspace:one'));
      expect(held(state)).toEqual([{ id: 'gitspace:credits-workspace:one', attempts: 1, given_up_at: null }]);
      expect(state.storage.sql.exec<{ owner: string }>('SELECT owner FROM runtime_alarms').toArray()).toContainEqual({ owner: 'credit-settles' });
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    stub = await restart(env.SPACE_AUTHORITY, stub);
    platformLedger.settles = 'up';
    await runInDurableObject(stub, (_instance, state) => due(state));
    await runDurableObjectAlarm(stub);
    expect([...platformLedger.debits]).toEqual([['gitspace:credits-workspace:one', 1_320]]);
    await runInDurableObject(stub, (_instance, state) => {
      expect(held(state)).toEqual([]);
      expect(state.storage.sql.exec("SELECT owner FROM runtime_alarms WHERE owner='credit-settles'").toArray()).toEqual([]);
    });
    const sent = platformLedger.sent;
    await runDurableObjectAlarm(stub);
    expect(platformLedger.sent).toBe(sent);
  });

  it('sends a settle again whose answer was lost after the platform took it, from the account state object, and the ledger charges it once', async () => {
    const platformLedger = ledger();
    platformLedger.settles = 'lost';
    const meter = accountCreditMeter(env, null);
    await meter.reserve({ id: 'gitspace:account:lost', ...hold });
    await meter.settle(charge('gitspace:account:lost'));
    let stub = env.ACCOUNT_STATE.getByName('account');
    expect(await runInDurableObject(stub, (_instance, state) => held(state))).toEqual([{ id: 'gitspace:account:lost', attempts: 1, given_up_at: null }]);
    stub = await restart(env.ACCOUNT_STATE, stub);
    platformLedger.settles = 'up';
    await runInDurableObject(stub, (_instance, state) => due(state));
    await runDurableObjectAlarm(stub);
    expect(platformLedger.sent).toBe(2);
    expect([...platformLedger.debits]).toEqual([['gitspace:account:lost', 1_320]]);
    expect(await runInDurableObject(stub, (_instance, state) => held(state))).toEqual([]);
  });

  it('retries with backoff, then past the hold\'s expiry and margin gives the settle up: kept, marked and logged, with no alarm left', async () => {
    const platformLedger = ledger();
    platformLedger.settles = 'down';
    const stub = env.ACCOUNT_STATE.getByName('account');
    const logged = vi.spyOn(console, 'error');
    await runInDurableObject(stub, async (instance: AccountStateDO, state) => {
      await instance.holdCreditSettle(charge('gitspace:account:late'), Date.now() + 15 * 60_000);
      due(state);
      await instance.alarm();
      const [retried] = state.storage.sql.exec<{ attempts: number; next_at: number }>('SELECT attempts, next_at FROM credit_settle_outbox').toArray();
      expect(retried?.attempts).toBe(2);
      // The second retry waits twice the first's 30 seconds.
      expect(retried!.next_at - Date.now()).toBeGreaterThan(55_000);
      expect(await state.storage.getAlarm()).toBe(retried!.next_at);
      // Past its hold's expiry and the margin.
      state.storage.sql.exec('UPDATE credit_settle_outbox SET next_at=0, give_up_at=?', Date.now() - 1);
      await instance.alarm();
      expect(held(state)).toEqual([{ id: 'gitspace:account:late', attempts: 3, given_up_at: expect.any(Number) }]);
      expect(await state.storage.getAlarm()).toBeNull();
    });
    expect(logged.mock.calls.flat().some(line => typeof line === 'string' && line.includes('"event":"credit_settle_given_up"') && line.includes('gitspace:account:late'))).toBe(true);
    expect(platformLedger.debits.size).toBe(0);
  });

  it('starts an object holding the tables of the release before the outbox, in the workspace and in the account state object', async () => {
    const workspace = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:older-workspace`);
    const account = env.ACCOUNT_STATE.getByName('account');
    // As the previous release left them: no outbox table, their own rows in place.
    await runInDurableObject(workspace, (_instance, state) => {
      state.storage.sql.exec('DROP TABLE credit_settle_outbox');
      state.storage.sql.exec("INSERT INTO portable_lfs_outbox(snapshot_id,inventory) VALUES('older','{}')");
    });
    await runInDurableObject(account, (_instance, state) => {
      state.storage.sql.exec('DROP TABLE credit_settle_outbox');
      state.storage.sql.exec("INSERT INTO filed_issues(id,project_id,workspace_id,state,filed_at,row) VALUES('older','project','workspace','open','2026-11-30T00:00:00.000Z','{}')");
    });
    const restartedWorkspace = await restart(env.SPACE_AUTHORITY, workspace);
    const restartedAccount = await restart(env.ACCOUNT_STATE, account);
    await runInDurableObject(restartedWorkspace, (_instance, state) => {
      expect(state.storage.sql.exec('SELECT snapshot_id FROM portable_lfs_outbox').toArray()).toEqual([{ snapshot_id: 'older' }]);
      expect(held(state)).toEqual([]);
    });
    await expect(restartedAccount.get(env.ACCOUNT_ID)).resolves.toMatchObject({ userId: env.ACCOUNT_ID });
    await runInDurableObject(restartedAccount, (_instance, state) => {
      expect(state.storage.sql.exec('SELECT id FROM filed_issues').toArray()).toEqual([{ id: 'older' }]);
      expect(held(state)).toEqual([]);
    });
  });
});
