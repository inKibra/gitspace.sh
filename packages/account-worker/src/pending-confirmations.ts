import { CONFIRMATION_TTL_MS, confirmationUrl, type ConfirmationRequired, type ConfirmationView } from '@gitspace/protocol/confirmations';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import { encodeBase64Url } from '@gitspace/protocol';
import type { CredentialVaultResult } from './application.js';
import { stepUpConfirmation, type StepUpGrant } from './passkeys.js';

/**
 * Pending confirmations in the credential vault (TEAMS-DESIGN §8, `@gitspace/protocol/confirmations`): a step-up call an
 * MCP or API client made, or the assistant made for a Slack user (`via_device` their `slackDeviceId`), kept for the
 * client's person until they confirm it with their passkey on `/confirm/<id>`.
 * A row keeps the call as the client signed it (`body`, `content_type`), the digest its same call sent again is found
 * by, and, once it ran, the account's answer (`response_*`), handed once to that call (`delivered_at`). Rows older than
 * a day are dropped.
 */
export const PENDING_CONFIRMATION_TABLES = `
  CREATE TABLE IF NOT EXISTS pending_confirmations (
    id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, via_device TEXT NOT NULL, client TEXT NOT NULL,
    procedure TEXT NOT NULL, input_digest TEXT NOT NULL, input_json TEXT NOT NULL, change TEXT NOT NULL,
    body TEXT NOT NULL, content_type TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open','running','done','failed','cancelled')),
    confirmed_with TEXT, confirmed_at INTEGER, outcome TEXT,
    response_status INTEGER, response_body TEXT, response_type TEXT, delivered_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS pending_confirmations_call ON pending_confirmations(via_device, procedure, input_digest);
`;

const KEPT_MS = 86_400_000;

interface ConfirmationRow extends Record<string, SqlStorageValue> {
  id: string;
  principal_id: string;
  via_device: string;
  client: string;
  procedure: string;
  input_digest: string;
  input_json: string;
  change: string;
  body: string;
  content_type: string;
  created_at: number;
  expires_at: number;
  state: 'open' | 'running' | 'done' | 'failed' | 'cancelled';
  confirmed_with: string | null;
  confirmed_at: number | null;
  outcome: string | null;
  response_status: number | null;
  response_body: string | null;
  response_type: string | null;
  delivered_at: number | null;
}

/** A client's step-up call, as the account keeps it. */
export interface ConfirmationCall {
  principalId: string;
  deviceId: string;
  client: string;
  procedure: string;
  digest: string;
  input: string;
  change: string;
  body: string;
  contentType: string;
}
/** The account's answer to a confirmed call, as it was sent. */
export interface ConfirmationAnswer {
  status: number;
  body: string;
  contentType: string;
}
/** A confirmed call, taken to run once as `deviceId`'s person, `principalId`. */
export interface ConfirmedCall {
  principalId: string;
  procedure: string;
  deviceId: string;
  body: string;
  contentType: string;
  confirmedWith: string;
}

/** What the vault lends this module. */
export interface ConfirmationVaultHost {
  storage: DurableObjectStorage;
  accountUrl: string;
  consumeStepUp(input: { deviceId: string; action: StepUpAction; proof: string | null }): CredentialVaultResult<StepUpGrant>;
}

function refuse(code: string, message: string): CredentialVaultResult<never> {
  return { status: 'error', error: { code, message } };
}
const NOT_FOUND = refuse('CONFIRMATION_NOT_FOUND', 'No confirmation with this link is waiting for you');

export class ConfirmationVault {
  constructor(private readonly host: ConfirmationVaultHost) {}

  private row(id: string): ConfirmationRow | undefined {
    return this.host.storage.sql.exec<ConfirmationRow>('SELECT * FROM pending_confirmations WHERE id = ?', id).toArray()[0];
  }

  private view(row: ConfirmationRow, now: number): ConfirmationView {
    return {
      id: row.id, procedure: row.procedure, change: row.change, input: row.input_json, client: row.client,
      createdAt: new Date(row.created_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString(),
      state: row.state === 'open' && row.expires_at <= now ? 'expired' : row.state, outcome: row.outcome,
    };
  }

  /**
   * A client's step-up call: the answer its confirmed run gave, the first time the same call (same device, procedure
   * and input) is sent again within `CONFIRMATION_TTL_MS` of the confirm; else the confirmation still waiting for it;
   * else a new one, for `CONFIRMATION_TTL_MS`.
   */
  ask(call: ConfirmationCall, now: number): { answered: ConfirmationAnswer } | { pending: ConfirmationRequired } {
    const sql = this.host.storage.sql;
    sql.exec('DELETE FROM pending_confirmations WHERE created_at < ?', now - KEPT_MS);
    const rows = sql.exec<ConfirmationRow>(
      `SELECT * FROM pending_confirmations WHERE via_device = ? AND procedure = ? AND input_digest = ? AND delivered_at IS NULL
         AND ((state = 'open' AND expires_at > ?) OR (state <> 'open' AND state <> 'cancelled' AND confirmed_at > ?)) ORDER BY created_at DESC LIMIT 1`,
      call.deviceId, call.procedure, call.digest, now, now - CONFIRMATION_TTL_MS,
    ).toArray();
    const found = rows[0];
    if (found?.response_status != null && found.response_body !== null && found.response_type !== null) {
      sql.exec('UPDATE pending_confirmations SET delivered_at = ? WHERE id = ?', now, found.id);
      return { answered: { status: found.response_status, body: found.response_body, contentType: found.response_type } };
    }
    const id = found?.id ?? encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const expiresAt = found?.expires_at ?? now + CONFIRMATION_TTL_MS;
    if (!found) {
      sql.exec(
        `INSERT INTO pending_confirmations(id, principal_id, via_device, client, procedure, input_digest, input_json, change, body, content_type, created_at, expires_at, state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
        id, call.principalId, call.deviceId, call.client, call.procedure, call.digest, call.input, call.change, call.body, call.contentType, now, expiresAt,
      );
    }
    return { pending: { id, url: confirmationUrl(this.host.accountUrl, id), change: found?.change ?? call.change, expiresAt: new Date(expiresAt).toISOString() } };
  }

  /** Confirmation `id` as `principalId` sees it: only its own person does. */
  read(id: string, principalId: string, now: number): CredentialVaultResult<ConfirmationView> {
    const row = this.row(id);
    if (!row || row.principal_id !== principalId) return NOT_FOUND;
    return { status: 'ok', value: this.view(row, now) };
  }

  /**
   * Takes confirmation `id` to run once: its person, on browser `deviceId`, spends a `confirm.action` step-up naming it
   * while it is open and unexpired. It is then `running` until `settle`; a second confirm is refused.
   */
  confirm(input: { id: string; deviceId: string; principalId: string; proof: string | null; hasInvite?: boolean }, now: number): CredentialVaultResult<ConfirmedCall> {
    const row = this.row(input.id);
    if (!row || row.principal_id !== input.principalId) return NOT_FOUND;
    const view = this.view(row, now);
    if (view.state !== 'open') return refuse('CONFIRMATION_NOT_OPEN', view.state === 'expired' ? 'This confirmation expired; ask again from the client' : view.state === 'cancelled' ? 'This confirmation was cancelled' : 'This confirmation was already confirmed');
    if ((row.procedure === 'invites.create' || row.procedure === 'invites.resend') && !input.hasInvite) {
      let storedInvite: unknown = null;
      try { storedInvite = (JSON.parse(row.input_json) as { invite?: unknown }).invite ?? null; } catch { storedInvite = null; }
      if (typeof storedInvite !== 'string' || !storedInvite) {
        return refuse('INVITE_SIGNATURE_REQUIRED', 'Reload this page and confirm from a connected browser so it can sign the invitation link');
      }
    }
    const stepped = this.host.consumeStepUp({ deviceId: input.deviceId, action: { purpose: 'confirm.action', targets: [row.id] }, proof: input.proof });
    if (stepped.status === 'error') return stepped;
    const confirmedWith = stepUpConfirmation(stepped.value);
    this.host.storage.sql.exec("UPDATE pending_confirmations SET state = 'running', confirmed_with = ?, confirmed_at = ? WHERE id = ? AND state = 'open'", confirmedWith, now, row.id);
    return { status: 'ok', value: { principalId: row.principal_id, procedure: row.procedure, deviceId: row.via_device, body: row.body, contentType: row.content_type, confirmedWith } };
  }

  /** Records what the confirmed run of `id` answered: `done` for an `ok` answer, else `failed` with why. */
  settle(id: string, result: { ok: boolean; outcome: string | null; answer: ConfirmationAnswer }, now: number): CredentialVaultResult<ConfirmationView> {
    this.host.storage.sql.exec(
      "UPDATE pending_confirmations SET state = ?, outcome = ?, response_status = ?, response_body = ?, response_type = ? WHERE id = ? AND state = 'running'",
      result.ok ? 'done' : 'failed', result.outcome, result.answer.status, result.answer.body, result.answer.contentType, id,
    );
    const row = this.row(id);
    return row ? { status: 'ok', value: this.view(row, now) } : NOT_FOUND;
  }

  /** The device confirmation `id` was asked through, and how it ended, as `view` words it; null when there is none. */
  settled(id: string, now: number): { viaDevice: string; view: ConfirmationView } | null {
    const row = this.row(id);
    return row ? { viaDevice: row.via_device, view: this.view(row, now) } : null;
  }

  /** Drops open confirmation `id` for its person; one that ran or ended stays as it is. */
  cancel(id: string, principalId: string, now: number): CredentialVaultResult<ConfirmationView> {
    const row = this.row(id);
    if (!row || row.principal_id !== principalId) return NOT_FOUND;
    this.host.storage.sql.exec("UPDATE pending_confirmations SET state = 'cancelled' WHERE id = ? AND state = 'open' AND expires_at > ?", id, now);
    return this.read(id, principalId, now);
  }
}
