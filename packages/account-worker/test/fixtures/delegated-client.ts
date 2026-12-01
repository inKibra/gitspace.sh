import { env, runInDurableObject } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, type DeviceCapability, type DeviceGrantRecord } from '@gitspace/protocol';
import type { CredentialVaultDO } from '../../src/application.js';
import { invalidateDeviceAuthority } from '../../src/device-authority.js';

export interface DelegatedClient { deviceId: string; key: Uint8Array }

/**
 * A client grant `issuer`'s browser delegated, written into `vault` as enrollment wrote it before bots replaced API
 * clients (TEAMS-DESIGN §10): a legacy API client, or, with an `mcp_connections` row the test adds, an MCP client's
 * device. Enrollment now refuses a browser's client invitation outside MCP sign-in, so a test writes the grant; the
 * vault checks its chain when it is used, as it checks any grant. `boundAt`: the binding time the client claims.
 */
export async function delegatedClient(vault: DurableObjectStub<CredentialVaultDO>, issuer: { userId: string; deviceId: string; key: Uint8Array }, options: { label?: string; capabilities?: DeviceCapability[]; boundAt?: number } = {}): Promise<DelegatedClient> {
  const label = options.label ?? 'release-ci';
  const key = crypto.getRandomValues(new Uint8Array(32));
  const invite = signDeviceInvite({
    version: 1, userId: issuer.userId, inviteId: crypto.randomUUID(), kind: 'client', label, scope: { kind: 'user' }, capabilities: options.capabilities ?? ['rpc.read'],
    canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL,
  }, issuer.key, { kind: 'device', deviceId: issuer.deviceId });
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label, boundAt: options.boundAt ?? Date.now(), signingPrivateKey: key });
  const record: DeviceGrantRecord = { invite, binding, generation: 1, revokedAt: null };
  await runInDurableObject(vault, (_instance, state) => {
    state.storage.sql.exec("INSERT INTO device_grants(device_id, invite_id, kind, record_json, generation, revoked_at, updated_at) VALUES (?, ?, 'client', ?, 1, NULL, ?)",
      binding.deviceId, invite.invite.inviteId, JSON.stringify(record), new Date().toISOString());
  });
  invalidateDeviceAuthority();
  return { deviceId: binding.deviceId, key };
}
