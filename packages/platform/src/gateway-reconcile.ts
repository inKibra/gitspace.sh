import { z } from 'zod';
import { tenantIdSchema } from '@gitspace/protocol/deployment';
import type { CreditGatewayLog } from './credit-ledger.js';

export type ReconcileMode = 'report' | 'apply';

/**
 * Reconciliation against AI Gateway logs, run from the ten-minute cron. One pass reads the gateway's logs from a cursor
 * kept in RELEASES, oldest first, up to five minutes ago (a stream's log is written when it ends). A log whose
 * `cf-aig-metadata` names a `tenant` goes to that tenant's ledger `reconcile`, matched by its log id or its
 * `reservation` tag. A log with a model and no `tenant` is counted, and the run logs their number and cost.
 *
 * `GATEWAY_RECONCILE_MODE` is `report` (also when unset) or `apply`. Report records each difference in the ledger's
 * `credit_reconciliation` and changes no balance; apply also makes the adjustment. Report stays the mode until the
 * logs' `cost` is confirmed to be what Unified Billing charges (map question Q-R1).
 */
const CURSOR_KEY = 'gateway-reconcile/cursor.json';
export const RECONCILE_LAG_MS = 5 * 60_000;
const PER_PAGE = 50;
/** Pages read per run: the cron's subrequest budget is shared with the watchdog and the digest. */
const MAX_PAGES = 20;

const cursorSchema = z.object({ createdAt: z.string() });
const metadataSchema = z.object({ tenant: z.string().optional(), reservation: z.string().optional() });
const logSchema = z.object({
  id: z.string().min(1),
  created_at: z.string(),
  model: z.string(),
  cost: z.number().nullish(),
  metadata: z.string().nullish(),
});
const pageSchema = z.object({ success: z.literal(true), result: z.array(logSchema) });

export interface ReconcileRun {
  mode: ReconcileMode;
  logs: number;
  reconciled: number;
  untagged: { count: number; costUsd: number };
  cursor: string | null;
}

/** The tags of a log's metadata string, or none when it is absent or not a JSON object. */
function tags(metadata: string | null | undefined): z.infer<typeof metadataSchema> {
  if (!metadata) return {};
  try {
    const parsed = metadataSchema.safeParse(JSON.parse(metadata));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** One page of logs created at or after `from` and before `before`, oldest first. */
async function logsPage(env: Env, token: string, gateway: string, from: string | null, before: string, page: number) {
  const query = new URLSearchParams({ per_page: String(PER_PAGE), page: String(page), order_by: 'created_at', order_by_direction: 'asc' });
  const filters: Array<[string, string]> = [['lt', before]];
  // `gt` one millisecond earlier: logs in the cursor's millisecond are read again, and the ledger skips those it has.
  if (from) filters.push(['gt', new Date(Date.parse(from) - 1).toISOString()]);
  filters.forEach(([operator, value], index) => {
    query.set(`filters[${index}][key]`, 'created_at');
    query.set(`filters[${index}][operator]`, operator);
    query.set(`filters[${index}][value][0]`, value);
  });
  const url = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/ai-gateway/gateways/${gateway}/logs?${query}`;
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error(`Gateway logs answered ${response.status}`);
  return pageSchema.parse(await response.json()).result;
}

export async function reconcileGatewayLogs(env: Env, scheduledTime: number): Promise<ReconcileRun | null> {
  const token = env.CF_AI_GATEWAY_LOGS_TOKEN;
  const gateway = env.AI_GATEWAY_ID;
  if (!token || !gateway) {
    console.error(JSON.stringify({ event: 'gateway-reconcile-unconfigured', message: !gateway ? 'AI_GATEWAY_ID is not set' : 'CF_AI_GATEWAY_LOGS_TOKEN secret is not set' }));
    return null;
  }
  const mode: ReconcileMode = env.GATEWAY_RECONCILE_MODE === 'apply' ? 'apply' : 'report';
  const stored = await env.RELEASES.get(CURSOR_KEY).then(object => object?.json()).catch(() => null);
  const parsedCursor = cursorSchema.safeParse(stored);
  let cursor = parsedCursor.success ? parsedCursor.data.createdAt : null;
  const before = new Date(scheduledTime - RECONCILE_LAG_MS).toISOString();
  const run: ReconcileRun = { mode, logs: 0, reconciled: 0, untagged: { count: 0, costUsd: 0 }, cursor };
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const logs = await logsPage(env, token, gateway, run.cursor, before, page);
      for (const entry of logs) {
        // The filter already ends the window; a log the API returns past it waits for a later run.
        if (Date.parse(entry.created_at) >= Date.parse(before)) continue;
        run.logs++;
        const { tenant, reservation } = tags(entry.metadata);
        const costUsd = entry.cost ?? 0;
        if (tenant === undefined) {
          if (entry.model) { run.untagged.count++; run.untagged.costUsd += costUsd; }
        } else if (tenantIdSchema.safeParse(tenant).success) {
          const log: CreditGatewayLog = { logId: entry.id, reservationId: reservation ?? null, model: entry.model, costUsd };
          const result = await env.CREDITS.getByName(tenant).reconcile(log, mode === 'apply');
          if (result.status === 'error') throw new Error(`Ledger of ${tenant} refused log ${entry.id}: ${result.error.message}`);
          run.reconciled++;
        }
        if (!cursor || Date.parse(entry.created_at) > Date.parse(cursor)) cursor = entry.created_at;
      }
      if (logs.length < PER_PAGE) break;
    }
  } catch (error) {
    console.error(JSON.stringify({ event: 'gateway-reconcile-failed', message: error instanceof Error ? error.message : String(error) }));
  }
  // The cursor moves past what this run read, even after a failure partway: every log before it was reconciled.
  if (cursor && cursor !== run.cursor) {
    await env.RELEASES.put(CURSOR_KEY, JSON.stringify({ createdAt: cursor }), { httpMetadata: { contentType: 'application/json' } });
    run.cursor = cursor;
  }
  if (run.untagged.count > 0) console.log(JSON.stringify({ event: 'gateway_untagged_spend', count: run.untagged.count, costUsd: run.untagged.costUsd }));
  console.log(JSON.stringify({ event: 'gateway-reconcile', mode, logs: run.logs, reconciled: run.reconciled, cursor: run.cursor }));
  return run;
}
