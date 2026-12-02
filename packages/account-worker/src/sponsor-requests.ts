// A bot's requests that its sponsor approve one use of its own `sponsor`-delivered secret (TEAMS-DESIGN §10, approvals
// map §4j), held in `ProjectSecretsDO` beside the secrets, so a delivery's check and the consumption of its approval
// are one call into one object. A use is keyed `run_key`: an approved script's run id, or for a command or an MCP
// binding the workspace and the use. An approval covers the one use that next reads it and is then consumed; a later
// use asks again. A denial, or an hour without an answer (`sponsorRequestState`, read lazily), fails the use that
// asked and is told to it once; the next use asks again. Never a value.
import { SponsorUseSchema, sponsorRequestState, type SponsorRequest, type SponsorRequestState, type SponsorUse } from '@gitspace/protocol/bots';

interface RequestRow extends Record<string, SqlStorageValue> {
  id: string; owner_principal: string; name: string; project_id: string; workspace_id: string | null; run_key: string;
  use_json: string; requested_at: number; state: string; decided_by: string | null; decided_at: number | null;
  confirmed_with: string | null; reason: string | null; consumed_at: number | null;
}

/** A request as the account keeps it, with its state now (an open one past the hour reads `expired`). `consumedAt`: when
 * the use it was for read its approval, or was told its denial or expiry. */
export interface SponsorRequestRecord extends SponsorRequest {
  readonly id: string;
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly use: SponsorUse;
  readonly decidedBy: string | null;
  readonly decidedAt: number | null;
  readonly confirmedWith: string | null;
  readonly consumedAt: number | null;
}

/** One use of bot `ownerPrincipal`'s secret `name` in `projectId`'s `workspaceId` (null: its project space). */
export interface SponsorAsk {
  readonly ownerPrincipal: string;
  readonly name: string;
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly runKey: string;
  readonly use: SponsorUse;
}

export class SponsorRequests {
  constructor(private readonly storage: Pick<DurableObjectStorage, 'sql' | 'transactionSync'>) {
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS sponsor_requests(
        id TEXT PRIMARY KEY, owner_principal TEXT NOT NULL, name TEXT NOT NULL, project_id TEXT NOT NULL, workspace_id TEXT,
        run_key TEXT NOT NULL, use_json TEXT NOT NULL, requested_at INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('open', 'approved', 'denied')),
        decided_by TEXT, decided_at INTEGER, confirmed_with TEXT, reason TEXT, consumed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS sponsor_requests_by_use ON sponsor_requests(owner_principal, name, run_key, requested_at);
    `);
  }

  /** The request by that id, or null. */
  get(id: string, now = Date.now()): SponsorRequestRecord | null {
    const row = this.storage.sql.exec<RequestRow>('SELECT * FROM sponsor_requests WHERE id = ?', id).toArray()[0];
    return row === undefined ? null : recordOf(row, now);
  }

  /** The newest request for the use, not yet consumed, or null: what the use reads. */
  current(owner: string, name: string, runKey: string, now = Date.now()): SponsorRequestRecord | null {
    const row = this.storage.sql.exec<RequestRow>(
      'SELECT * FROM sponsor_requests WHERE owner_principal = ? AND name = ? AND run_key = ? AND consumed_at IS NULL ORDER BY requested_at DESC, rowid DESC LIMIT 1',
      owner, name, runKey,
    ).toArray()[0];
    return row === undefined ? null : recordOf(row, now);
  }

  /** Asks for `ask`: an approved request still unconsumed answers it; an open one within the hour is the one it waits
   * for; a denied or expired one is told to this use once (consumed) and answered; otherwise a new open request.
   * `raised`: whether this call opened it. */
  ask(ask: SponsorAsk, now = Date.now()): { readonly request: SponsorRequestRecord; readonly raised: boolean } {
    return this.storage.transactionSync(() => {
      const current = this.current(ask.ownerPrincipal, ask.name, ask.runKey, now);
      if (current !== null && (current.state === 'approved' || current.state === 'open')) return { request: current, raised: false };
      if (current !== null) {
        this.storage.sql.exec('UPDATE sponsor_requests SET consumed_at = ? WHERE id = ?', now, current.id);
        return { request: { ...current, consumedAt: now }, raised: false };
      }
      const id = crypto.randomUUID();
      this.storage.sql.exec(`
        INSERT INTO sponsor_requests(id, owner_principal, name, project_id, workspace_id, run_key, use_json, requested_at, state)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open')
      `, id, ask.ownerPrincipal, ask.name, ask.projectId, ask.workspaceId, ask.runKey, JSON.stringify(SponsorUseSchema.parse(ask.use)), now);
      const request = this.get(id, now);
      if (request === null) throw new Error('The sponsor request was not saved');
      return { request, raised: true };
    });
  }

  /** Marks the use's approved request consumed: the one use it covered has read it. */
  consume(id: string, now = Date.now()): void {
    this.storage.sql.exec("UPDATE sponsor_requests SET consumed_at = ? WHERE id = ? AND state = 'approved' AND consumed_at IS NULL", now, id);
  }

  /** Decides open request `id` within its hour, as `by`: approved (with the passkey `confirmedWith`) or denied with
   * `reason`. Throws naming why when it is no longer open. */
  decide(input: { readonly id: string; readonly decision: 'approved' | 'denied'; readonly by: string; readonly confirmedWith: string | null; readonly reason: string | null }, now = Date.now()): SponsorRequestRecord {
    return this.storage.transactionSync(() => {
      const request = this.get(input.id, now);
      if (request === null) throw new Error('No such request to use a bot’s secret');
      if (request.state !== 'open') throw new Error(`That request to use ${request.name} is ${request.state}`);
      this.storage.sql.exec('UPDATE sponsor_requests SET state = ?, decided_by = ?, decided_at = ?, confirmed_with = ?, reason = ? WHERE id = ?',
        input.decision, input.by, now, input.confirmedWith, input.reason, input.id);
      const decided = this.get(input.id, now);
      if (decided === null) throw new Error('No such request to use a bot’s secret');
      return decided;
    });
  }

  /** The requests of `owners` open now, oldest first. */
  open(owners: readonly string[], now = Date.now()): SponsorRequestRecord[] {
    return this.storage.sql.exec<RequestRow>("SELECT * FROM sponsor_requests WHERE state = 'open' AND owner_principal IN (SELECT value FROM json_each(?)) ORDER BY requested_at, rowid", JSON.stringify(owners))
      .toArray().map((row) => recordOf(row, now)).filter((request) => request.state === 'open');
  }
}

const STORED_STATES: Readonly<Record<string, Exclude<SponsorRequestState, 'expired'>>> = { open: 'open', approved: 'approved', denied: 'denied' };

function recordOf(row: RequestRow, now: number): SponsorRequestRecord {
  const stored = STORED_STATES[row.state];
  if (stored === undefined) throw new Error(`Unknown sponsor request state ${row.state}`);
  const request: SponsorRequest = { ownerPrincipal: row.owner_principal, name: row.name, runKey: row.run_key, state: stored, requestedAt: row.requested_at, reason: row.reason };
  return {
    ...request, state: sponsorRequestState(request, now), id: row.id, projectId: row.project_id, workspaceId: row.workspace_id,
    use: SponsorUseSchema.parse(JSON.parse(row.use_json)), decidedBy: row.decided_by, decidedAt: row.decided_at, confirmedWith: row.confirmed_with, consumedAt: row.consumed_at,
  };
}
