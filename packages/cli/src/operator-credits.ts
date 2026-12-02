import { tenantIdSchema } from '@gitspace/protocol/deployment';
import { usdToMicros } from '@gitspace/protocol/credits';
import { createRelayAuthorization } from '@gitspace/protocol/relay';
import { credentialProtocolBase64 } from '@gitspace/protocol/credential-vault';

/** A dollar amount typed by the operator: digits with at most six decimals, above zero. */
const USD_PATTERN = /^\d+(?:\.\d{1,6})?$/u;

export interface OperatorGrantInput {
  platformUrl: string;
  tenant: string;
  usd: string;
  reason: string;
  grantedBy: string;
  /** The platform admin key's ed25519 private key, base64. */
  adminPrivateKey: string;
}

/**
 * Adds credits to a tenant's platform ledger with a signed admin request (`POST /__platform/credits/<tenant>`,
 * `action: 'grant'`). The amount travels in micros; the request id makes a retried call a no-op on the ledger.
 */
export async function grantOperatorCredits(input: OperatorGrantInput): Promise<unknown> {
  if (!tenantIdSchema.safeParse(input.tenant).success) throw new Error(`Tenant ${input.tenant} is not a valid account handle`);
  const amount = input.usd.trim().replace(/^\$/u, '');
  if (!USD_PATTERN.test(amount)) throw new Error(`Amount must be dollars like 5 or 12.50; got ${input.usd}`);
  const amountMicros = usdToMicros(Number(amount));
  if (amountMicros <= 0) throw new Error('Amount must be more than $0');
  const reason = input.reason.trim();
  if (!reason || reason.length > 500) throw new Error('--reason must be 1 to 500 characters');
  const key = credentialProtocolBase64.decode(input.adminPrivateKey.trim());
  if (key.byteLength !== 32) throw new Error('GITSPACE_ADMIN_PRIVATE_KEY must be a base64 ed25519 private key (32 bytes)');
  const path = `/__platform/credits/${input.tenant}`;
  const response = await fetch(new URL(path, input.platformUrl), {
    method: 'POST',
    headers: { authorization: createRelayAuthorization(key, path), 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'grant', id: `cli:${crypto.randomUUID()}`, amountMicros, reason, grantedBy: input.grantedBy }),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message = typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'object' && body.error !== null && 'message' in body.error && typeof body.error.message === 'string'
      ? body.error.message
      : `HTTP ${response.status}`;
    throw new Error(`The platform refused the grant: ${message}`);
  }
  return body;
}
