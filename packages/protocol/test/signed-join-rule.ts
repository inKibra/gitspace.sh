import { ed25519 } from '@noble/curves/ed25519.js';
import {
  accountIdOfRootKey, BROWSER_GRANT_CAPABILITIES, createDeviceBinding, deviceProtocolBase64, joinRulePayload, signDeviceInvite,
  type DeviceGrantRecord, type JoinRulesProof, type JoinRuleStatement,
} from '../src/device-grant.js';

const ROOT = new Uint8Array(32).fill(7);
const BROWSER = new Uint8Array(32).fill(9);
const SIGNED_AT = 1_800_000_000_000;

/** The team whose root key signs the grants here. */
export const JOIN_TEAM = accountIdOfRootKey(ed25519.getPublicKey(ROOT));

/**
 * A rule for letting organization 501's members join as a browser of `maya` signed it, with what another browser checks it
 * by. `rule` changes what is signed, `grant` the browser that signs, `key` whose key signs the rule, and `root` the root key
 * the grants rest on.
 */
export function signedJoinRules({ rule = {}, grant = {}, key = BROWSER, root = ROOT }: {
  rule?: Partial<JoinRuleStatement>; grant?: Partial<DeviceGrantRecord['invite']['invite']> & { revokedAt?: number }; key?: Uint8Array; root?: Uint8Array;
} = {}): JoinRulesProof {
  const { revokedAt = null, ...invited } = grant;
  const invite = signDeviceInvite({
    version: 1, userId: JOIN_TEAM, inviteId: '11111111-1111-4111-8111-111111111111', kind: 'browser', label: 'Laptop', scope: { kind: 'user' }, capabilities: [...BROWSER_GRANT_CAPABILITIES], canDelegate: true,
    issuedAt: SIGNED_AT - 60_000, expiresAt: SIGNED_AT + 600_000, grantTtlMs: null, enrollUrl: 'https://crumb.example', ...invited,
  }, root);
  const deviceId = '22222222-2222-4222-8222-222222222222';
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId, signingPublicKey: deviceProtocolBase64.encode(ed25519.getPublicKey(BROWSER)), label: 'Laptop', boundAt: SIGNED_AT - 30_000, signingPrivateKey: BROWSER });
  const statement: JoinRuleStatement = { version: 1, statement: 'github-join-rule', userId: JOIN_TEAM, organizationId: 501, writers: false, principalId: 'maya', issuedAt: SIGNED_AT, ...rule };
  return {
    rootPublicKey: deviceProtocolBase64.encode(ed25519.getPublicKey(root)),
    rules: [{ rule: statement, signer: { kind: 'device', deviceId }, signature: deviceProtocolBase64.encode(ed25519.sign(joinRulePayload(statement), key)) }],
    grants: [{ invite, binding, generation: 1, revokedAt }],
  };
}
