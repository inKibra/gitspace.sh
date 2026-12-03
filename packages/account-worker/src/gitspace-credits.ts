/**
 * GitSpace credits on the platform's ledger (map slice A2): each GitSpace attempt reserves a hold before it is sent and
 * settles it as it ends (`CreditMeter`). A settle the platform did not take is kept in the object that ran the attempt
 * (`CreditSettleOutbox`) and sent again until it does: the workspace object for a workspace's requests, the account's
 * state object for the assistant, ghosts and decisions. Settles are idempotent by ledger id, so sending one again after
 * an answer that was lost charges it once.
 */
import { CreditReserveAnswerSchema, CreditSettleAnswerSchema, CreditSettleRequestSchema, creditRefusalSentence, type CreditSettleRequest } from '@gitspace/protocol/credits';
import type { CreditMeter } from '@gitspace/runtime-core/inference';
import { accountObject } from './account-objects.js';
import { acrossRelease } from './release-worker.js';
import { accountHost } from './host.js';

/** How long a reserve or settle waits for the platform. */
const PLATFORM_TIMEOUT_MS = 10_000;
/** The first retry of a held settle, doubling each time up to `RETRY_MAX_MS`. */
const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;
/** A held settle is sent again until this long after its hold expired on the ledger; it is then given up, kept and
 * logged, so the Gateway log reconciliation (map slice P4) still bills it. */
const GIVE_UP_AFTER_EXPIRY_MS = 60 * 60_000;
/** The hold's expiry when the platform named none the meter still knows (one reserved before a restart). */
const DEFAULT_HOLD_MS = 24 * 60 * 60_000;

/** The outbox's table: a name no other table of the workspace or account state object uses. */
export function createCreditSettleTable(sql: SqlStorage): void {
  sql.exec('CREATE TABLE IF NOT EXISTS credit_settle_outbox(id TEXT PRIMARY KEY, request TEXT NOT NULL, attempts INTEGER NOT NULL, next_at INTEGER NOT NULL, give_up_at INTEGER NOT NULL, given_up_at INTEGER)');
}

/** Sends one settle; throws unless the platform took it (a repeated id is taken as a duplicate), or when the host keeps
 * no credits ledger. */
async function sendSettle(env: Env, request: CreditSettleRequest): Promise<void> {
  const credits = accountHost(env).credits;
  if (!credits) throw new Error(creditRefusalSentence({ kind: 'not-offered' }));
  const response = await credits.settle(request, AbortSignal.timeout(PLATFORM_TIMEOUT_MS));
  if (!response.ok) throw new Error(`The platform did not take the settle (HTTP ${response.status})`);
  CreditSettleAnswerSchema.parse(await response.json());
}

/**
 * Settles the platform has not taken yet, in `credit_settle_outbox`. Each is sent again with backoff (`wake` sets this
 * owner's alarm, or clears it with null) until the platform takes it, or given up past its hold's expiry plus a margin:
 * a given-up row stays, marked and logged.
 */
export class CreditSettleOutbox {
  #flushing: Promise<void> | null = null;
  constructor(private readonly sql: SqlStorage, private readonly env: Env, private readonly wake: (at: number | null) => Promise<void>) {
    createCreditSettleTable(sql);
  }

  /** Keeps `raw`, a settle whose send failed once, to send again; `holdExpiresAt` is when the ledger expires its hold. */
  async hold(raw: CreditSettleRequest, holdExpiresAt: number): Promise<void> {
    const request = CreditSettleRequestSchema.parse(raw);
    const now = Date.now();
    this.sql.exec('INSERT INTO credit_settle_outbox(id,request,attempts,next_at,give_up_at,given_up_at) VALUES(?,?,1,?,?,NULL) ON CONFLICT(id) DO NOTHING',
      request.id, JSON.stringify(request), now + RETRY_FIRST_MS, Math.max(holdExpiresAt, now) + GIVE_UP_AFTER_EXPIRY_MS);
    await this.#schedule();
  }

  /** Sends every held settle that is due; one flush runs at a time. */
  flush(): Promise<void> {
    this.#flushing ??= this.#send().finally(() => { this.#flushing = null; });
    return this.#flushing;
  }

  /** Hands every settle still held to `keep`, another object's outbox: this object is erasing its storage. One it cannot
   * hand over is logged as given up. */
  async handOver(keep: (request: CreditSettleRequest, holdExpiresAt: number) => Promise<void>): Promise<void> {
    for (const row of this.sql.exec<{ id: string; request: string; attempts: number; give_up_at: number }>('SELECT id, request, attempts, give_up_at FROM credit_settle_outbox WHERE given_up_at IS NULL').toArray()) {
      try { await keep(CreditSettleRequestSchema.parse(JSON.parse(row.request)), row.give_up_at - GIVE_UP_AFTER_EXPIRY_MS); }
      catch (error) { console.error(JSON.stringify({ event: 'credit_settle_given_up', id: row.id, attempts: row.attempts, reason: `not handed over as its object was erased: ${error instanceof Error ? error.message : String(error)}` })); }
    }
  }

  async #send(): Promise<void> {
    const now = Date.now();
    const due = this.sql.exec<{ id: string; request: string; attempts: number; give_up_at: number }>('SELECT id, request, attempts, give_up_at FROM credit_settle_outbox WHERE given_up_at IS NULL AND next_at <= ?', now).toArray();
    for (const row of due) {
      try {
        await sendSettle(this.env, CreditSettleRequestSchema.parse(JSON.parse(row.request)));
        this.sql.exec('DELETE FROM credit_settle_outbox WHERE id=?', row.id);
      } catch (error) {
        const attempts = row.attempts + 1;
        const message = error instanceof Error ? error.message : String(error);
        if (Date.now() >= row.give_up_at) {
          this.sql.exec('UPDATE credit_settle_outbox SET attempts=?, given_up_at=? WHERE id=?', attempts, Date.now(), row.id);
          console.error(JSON.stringify({ event: 'credit_settle_given_up', id: row.id, attempts, reason: message }));
        } else {
          this.sql.exec('UPDATE credit_settle_outbox SET attempts=?, next_at=? WHERE id=?', attempts, Date.now() + Math.min(RETRY_FIRST_MS * 2 ** row.attempts, RETRY_MAX_MS), row.id);
          console.warn(JSON.stringify({ event: 'credit_settle_failed', id: row.id, attempts, message }));
        }
      }
    }
    await this.#schedule();
  }

  async #schedule(): Promise<void> {
    const next = this.sql.exec<{ next: number | null }>('SELECT MIN(next_at) AS next FROM credit_settle_outbox WHERE given_up_at IS NULL').one().next;
    await this.wake(next);
  }
}

/**
 * The meter of one site's GitSpace attempts: reserves and settles through the platform's `/credits` routes, under
 * `workspaceId` (null: no workspace started them). A platform without the routes (404) offers no credits; one that
 * cannot be reached refuses the hold. A settle it did not take goes to `hold` with its hold's expiry.
 */
export function creditMeter(env: Env, workspaceId: string | null, hold: (request: CreditSettleRequest, holdExpiresAt: number) => Promise<void>): CreditMeter {
  /** When the ledger expires each hold this meter reserved and has not settled yet. */
  const expiries = new Map<string, number>();
  return {
    async reserve({ id, model, amountMicros }) {
      // A host with no credits ledger (a direct install) offers no GitSpace models; an attempt is refused unsent.
      const credits = accountHost(env).credits;
      if (!credits) throw new Error(creditRefusalSentence({ kind: 'not-offered' }));
      let response: Response;
      try { response = await credits.reserve({ id, model, service: 'chat', workspaceId, amountMicros }, AbortSignal.timeout(PLATFORM_TIMEOUT_MS)); }
      catch { throw new Error(creditRefusalSentence({ kind: 'unreachable' })); }
      if (response.status === 404) throw new Error(creditRefusalSentence({ kind: 'not-offered' }));
      if (!response.ok) throw new Error(creditRefusalSentence({ kind: 'unreachable' }));
      const answer = CreditReserveAnswerSchema.safeParse(await response.json().catch(() => null));
      if (!answer.success) throw new Error(creditRefusalSentence({ kind: 'unreachable' }));
      if (!answer.data.ok) throw new Error(creditRefusalSentence(answer.data.refusal));
      expiries.set(id, Date.parse(answer.data.expiresAt));
    },
    async settle(charge) {
      const holdExpiresAt = expiries.get(charge.id) ?? Date.now() + DEFAULT_HOLD_MS;
      expiries.delete(charge.id);
      try { await sendSettle(env, charge); }
      catch (error) {
        console.warn(JSON.stringify({ event: 'credit_settle_failed', id: charge.id, attempts: 1, message: error instanceof Error ? error.message : String(error) }));
        await hold(charge, holdExpiresAt);
      }
    },
  };
}

/** The meter of attempts no workspace object runs (the assistant, ghosts, decisions): their held settles are kept by
 * the account's state object. `workspaceId` is the workspace they read, or null. */
export function accountCreditMeter(env: Env, workspaceId: string | null): CreditMeter {
  // The account state method is new in this release.
  return creditMeter(env, workspaceId, (request, holdExpiresAt) => acrossRelease(() => accountObject(env.ACCOUNT_STATE, 'account').holdCreditSettle(request, holdExpiresAt)));
}
