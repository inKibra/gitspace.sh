import { describe, expect, it } from 'bun:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  createDeviceBinding,
  decodeDeviceInviteToken,
  decodeSignedRpcHeader,
  delegationDepth,
  deviceGrantDependency,
  deviceProtocolBase64,
  encodeDeviceInviteToken,
  inputWithinScope,
  MAX_DELEGATION_DEPTH,
  requiredCapability,
  signDeviceInvite,
  signRpcRequest,
  verifyDeviceGrantRecord,
  verifyRpcSignature,
  verifyRpcDigestSignature,
  decodeApiKey,
  scopeContains,
  scopeAllowsWorkspace,
  deviceScopeSchema,
  deviceCanAdminister,
  passkeyCeremonyPurposeSchema,
  requiresOperatorDecision,
  stepUpActionSchema,
  type DeviceCapability,
  type DeviceGrantRecord,
  type DeviceScope,
  confirmedJoinOrganizations,
  type JoinRulesProof,
} from '../src/device-grant.js';
import { JOIN_TEAM, signedJoinRules } from './signed-join-rule.js';

const rootPrivate = new Uint8Array(32).fill(7);
const rootPublic = ed25519.getPublicKey(rootPrivate);
const devicePrivate = new Uint8Array(32).fill(9);
const devicePublic = ed25519.getPublicKey(devicePrivate);
const NOW = 1_800_000_000_000;

function record(overrides: Partial<{ grantTtlMs: number | null; revokedAt: number | null; boundAt: number }> = {}): DeviceGrantRecord {
  const invite = signDeviceInvite({
    version: 1, userId: 'user-a', inviteId: '11111111-1111-4111-8111-111111111111', kind: 'browser', label: 'Laptop', scope: { kind: 'user' },
    capabilities: ['rpc.read', 'rpc.write'], canDelegate: true, issuedAt: NOW - 1_000, expiresAt: NOW + 600_000, grantTtlMs: overrides.grantTtlMs ?? null, enrollUrl: 'https://control.example',
  }, rootPrivate);
  const binding = createDeviceBinding({
    inviteId: invite.invite.inviteId, deviceId: '22222222-2222-4222-8222-222222222222', signingPublicKey: deviceProtocolBase64.encode(devicePublic),
    label: 'Chrome on laptop', boundAt: overrides.boundAt ?? NOW, signingPrivateKey: devicePrivate,
  });
  return { invite, binding, generation: 1, revokedAt: overrides.revokedAt ?? null };
}

describe('device grants', () => {
  it('verifies the root -> invite -> binding chain and rejects tampering', () => {
    const verified = verifyDeviceGrantRecord(record(), rootPublic, NOW);
    expect(verified).toMatchObject({ deviceId: '22222222-2222-4222-8222-222222222222', kind: 'browser', capabilities: ['rpc.read', 'rpc.write'], expiresAt: null });
    const otherRoot = ed25519.getPublicKey(new Uint8Array(32).fill(8));
    expect(verifyDeviceGrantRecord(record(), otherRoot, NOW)).toBeNull();
    const widened = record();
    widened.invite.invite.capabilities = ['rpc.read', 'rpc.write', 'fleet.control'];
    expect(verifyDeviceGrantRecord(widened, rootPublic, NOW)).toBeNull();
    const swappedKey = record();
    swappedKey.binding.signingPublicKey = deviceProtocolBase64.encode(ed25519.getPublicKey(new Uint8Array(32).fill(3)));
    expect(verifyDeviceGrantRecord(swappedKey, rootPublic, NOW)).toBeNull();
  });

  it('honours revocation, grant TTL, and invite expiry at bind time', () => {
    expect(verifyDeviceGrantRecord(record({ revokedAt: NOW - 1 }), rootPublic, NOW)).toBeNull();
    expect(verifyDeviceGrantRecord(record({ revokedAt: NOW + 1 }), rootPublic, NOW)).not.toBeNull();
    expect(verifyDeviceGrantRecord(record({ grantTtlMs: 1_000 }), rootPublic, NOW + 999)?.expiresAt).toBe(NOW + 1_000);
    expect(verifyDeviceGrantRecord(record({ grantTtlMs: 1_000 }), rootPublic, NOW + 1_000)).toBeNull();
    expect(verifyDeviceGrantRecord(record({ boundAt: NOW + 700_000 }), rootPublic, NOW + 700_001)).toBeNull();
  });

  it('counts a line of browsers as verification does', () => {
    const line = [record()];
    const resolve = (deviceId: string) => line.find((entry) => entry.binding.deviceId === deviceId) ?? null;
    for (let last = record(); line.length < MAX_DELEGATION_DEPTH + 2; last = line.at(-1) ?? last) {
      const invite = signDeviceInvite({ ...last.invite.invite, inviteId: crypto.randomUUID() }, devicePrivate, { kind: 'device', deviceId: last.binding.deviceId });
      const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: last.binding.signingPublicKey, label: 'Next', boundAt: NOW, signingPrivateKey: devicePrivate });
      line.push({ invite, binding, generation: 1, revokedAt: null });
    }
    expect(line.map((entry) => delegationDepth(entry, resolve))).toEqual(line.map((_entry, index) => Math.min(index, MAX_DELEGATION_DEPTH) + 1));
    for (const entry of line) expect(verifyDeviceGrantRecord(entry, rootPublic, NOW, resolve) !== null).toBe(delegationDepth(entry, resolve) <= MAX_DELEGATION_DEPTH);
  });

  it('round-trips invite tokens', () => {
    const invite = record().invite;
    expect(decodeDeviceInviteToken(encodeDeviceInviteToken(invite))).toEqual(invite);
    expect(decodeDeviceInviteToken('not-a-token')).toBeNull();
  });

  it('signs and verifies requests over method, path, and body', () => {
    const body = new TextEncoder().encode('{"v":1,"batch":[]}');
    const header = decodeSignedRpcHeader(signRpcRequest({ deviceId: '22222222-2222-4222-8222-222222222222', method: 'post', path: '/rpc', body, signingPrivateKey: devicePrivate }))!;
    expect(header.deviceId).toBe('22222222-2222-4222-8222-222222222222');
    expect(verifyRpcSignature(header, { method: 'POST', path: '/rpc', body }, devicePublic)).toBe(true);
    expect(verifyRpcDigestSignature(header, { method: 'POST', path: '/rpc' }, devicePublic)).toBe(true);
    const forgedDigest = { ...header, bodySha256: deviceProtocolBase64.encode(new Uint8Array(32)) };
    expect(verifyRpcDigestSignature(forgedDigest, { method: 'POST', path: '/rpc' }, devicePublic)).toBe(false);
    expect(verifyRpcSignature(forgedDigest, { method: 'POST', path: '/rpc', body }, devicePublic)).toBe(false);
    expect(verifyRpcSignature(header, { method: 'POST', path: '/rpc', body: new TextEncoder().encode('{"v":1,"batch":[1]}') }, devicePublic)).toBe(false);
    expect(verifyRpcSignature(header, { method: 'POST', path: '/rpc?x=1', body }, devicePublic)).toBe(false);
    expect(verifyRpcSignature({ ...header, timestamp: header.timestamp + 1 }, { method: 'POST', path: '/rpc', body }, devicePublic)).toBe(false);
  });

  it('derives capabilities from procedure kind with agent and fleet exceptions', () => {
    expect(requiredCapability('space.view', 'query')).toBe('rpc.read');
    expect(requiredCapability('runtime.watch', 'query')).toBe('rpc.read');
    expect(requiredCapability('workspace.create', 'mutation')).toBe('rpc.write');
    expect(requiredCapability('runtime.submit', 'mutation')).toBe('session.prompt');
    expect(requiredCapability('runtime.cancel', 'mutation')).toBe('session.prompt');
    expect(requiredCapability('runtime.answer', 'mutation')).toBe('session.prompt');
    expect(requiredCapability('ghost.ask', 'query')).toBe('session.prompt');
    expect(requiredCapability('runtime.session', 'mutation')).toBe('rpc.read');
    expect(requiredCapability('machine.destroy', 'mutation')).toBe('fleet.control');
    expect(requiredCapability('terminals.events', 'subscription')).toBe('rpc.read');
    expect(requiredCapability('devices.revoke', 'mutation')).toBe('devices.manage');
  });

  it('spends a script approval’s or revoke’s own passkey purpose, and makes every script decision the person’s', () => {
    expect(stepUpActionSchema.parse({ purpose: 'script.approve', targets: ['s-1', '2', 'sha256:ab', 'project'] })).toEqual({ purpose: 'script.approve', targets: ['s-1', '2', 'sha256:ab', 'project'] });
    expect(passkeyCeremonyPurposeSchema.safeParse('script.revoke').success).toBe(true);
    for (const path of ['scripts.approve', 'scripts.decline', 'scripts.requestChanges', 'scripts.forward', 'scripts.revoke', 'scripts.openFile', 'scripts.ask', 'scripts.answer']) expect(requiresOperatorDecision(path)).toBe(true);
    for (const path of ['scripts.list', 'scripts.get', 'scripts.approvers', 'scripts.edit']) expect(requiresOperatorDecision(path)).toBe(false);
    expect(requiredCapability('scripts.approve', 'mutation')).toBe('rpc.write');
  });

  it('confines scoped grants to their project or workspace', () => {
    const projectOf = (workspaceId: string) => (workspaceId === 'ws-a' ? 'project-a' : null);
    expect(inputWithinScope({ kind: 'user' }, { projectId: 'anything' })).toBe(true);
    expect(inputWithinScope({ kind: 'project', projectId: 'project-a' }, { projectId: 'project-a' })).toBe(true);
    expect(inputWithinScope({ kind: 'project', projectId: 'project-a' }, { projectId: 'project-b' })).toBe(false);
    expect(inputWithinScope({ kind: 'project', projectId: 'project-a' }, { workspaceId: 'ws-a' }, projectOf)).toBe(true);
    expect(inputWithinScope({ kind: 'project', projectId: 'project-a' }, {})).toBe(false);
    expect(inputWithinScope({ kind: 'workspace', workspaceId: 'ws-a' }, { spaceId: 'ws-a' }, projectOf)).toBe(true);
    expect(inputWithinScope({ kind: 'workspace', workspaceId: 'ws-a' }, { spaceId: 'ws-a' })).toBe(false);
    expect(inputWithinScope({ kind: 'project', projectId: 'project-a' }, { projectId: 'project-a', target: { workspaceId: 'foreign' } }, projectOf)).toBe(false);
    expect(inputWithinScope({ kind: 'project', projectId: 'project-a' }, { projectId: 'project-a', sessionId: 'unknown' }, projectOf)).toBe(false);
    expect(inputWithinScope({ kind: 'workspace', workspaceId: 'ws-a' }, { sessionId: 'session-a' }, projectOf, () => ({ projectId: 'project-a', workspaceId: 'ws-a' }))).toBe(true);
    expect(inputWithinScope({ kind: 'workspace', workspaceId: 'ws-a' }, { workspaceId: 'ws-b' })).toBe(false);
  });

  it('confines a several-project grant to exactly its projects', () => {
    const scope: DeviceScope = { kind: 'projects', projectIds: ['project-a', 'project-b'] };
    const projects: Readonly<Record<string, string>> = { 'ws-a': 'project-a', 'ws-b': 'project-b', 'ws-c': 'project-c' };
    const projectOf = (workspaceId: string) => projects[workspaceId] ?? null;
    expect(inputWithinScope(scope, { projectId: 'project-a' })).toBe(true);
    expect(inputWithinScope(scope, { projectId: 'project-b', workspaceId: 'ws-b' }, projectOf)).toBe(true);
    expect(inputWithinScope(scope, { projectId: 'project-c' })).toBe(false);
    expect(inputWithinScope(scope, { workspaceId: 'ws-c' }, projectOf)).toBe(false);
    expect(inputWithinScope(scope, { projectId: 'project-a', target: { workspaceId: 'ws-c' } }, projectOf)).toBe(false);
    expect(inputWithinScope(scope, { sessionId: 'session-c' }, projectOf, () => ({ projectId: 'project-c', workspaceId: 'ws-c' }))).toBe(false);
    expect(inputWithinScope(scope, {})).toBe(false);
    expect(scopeAllowsWorkspace(scope, 'project-a', 'ws-a')).toBe(true);
    expect(scopeAllowsWorkspace(scope, 'project-b', 'anything')).toBe(true);
    expect(scopeAllowsWorkspace(scope, 'project-c', 'ws-c')).toBe(false);
    expect(scopeAllowsWorkspace({ kind: 'project', projectId: 'project-a' }, 'project-b', 'ws-b')).toBe(false);
    expect(scopeAllowsWorkspace({ kind: 'workspace', workspaceId: 'ws-a' }, 'project-a', 'ws-b')).toBe(false);
    expect(scopeAllowsWorkspace({ kind: 'user' }, 'project-c', 'ws-c')).toBe(true);
    // One project is `project`; repeats are refused.
    expect(deviceScopeSchema.safeParse({ kind: 'projects', projectIds: ['project-a'] }).success).toBe(false);
    expect(deviceScopeSchema.safeParse({ kind: 'projects', projectIds: ['project-a', 'project-a'] }).success).toBe(false);
  });

  it('verifies delegated grants through their issuer and caps them by the issuer', () => {
    const browser = record();
    const clientPrivate = new Uint8Array(32).fill(11);
    const mint = (capabilities: DeviceCapability[], scope: DeviceScope = { kind: 'project', projectId: 'p1' }): DeviceGrantRecord => {
      const invite = signDeviceInvite({
        version: 1, userId: 'user-a', inviteId: '33333333-3333-4333-8333-333333333333', kind: 'client', label: 'CI', scope, capabilities, canDelegate: false,
        issuedAt: NOW, expiresAt: NOW + 60_000, grantTtlMs: 86_400_000, enrollUrl: 'https://control.example',
      }, devicePrivate, { kind: 'device', deviceId: browser.binding.deviceId });
      const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: '44444444-4444-4444-8444-444444444444', signingPublicKey: deviceProtocolBase64.encode(ed25519.getPublicKey(clientPrivate)), label: 'CI', boundAt: NOW + 1, signingPrivateKey: clientPrivate });
      return { invite, binding, generation: 1, revokedAt: null };
    };
    const resolve = (issuer: DeviceGrantRecord) => (deviceId: string) => (deviceId === issuer.binding.deviceId ? issuer : null);
    expect(verifyDeviceGrantRecord(mint(['rpc.read']), rootPublic, NOW + 2, resolve(browser))).toMatchObject({ kind: 'client', capabilities: ['rpc.read'], expiresAt: NOW + 1 + 86_400_000 });
    const oldClient = verifyDeviceGrantRecord(mint(['rpc.write'], { kind: 'user' }), rootPublic, NOW + 2, resolve(browser));
    expect(deviceCanAdminister(oldClient, 'account.admin')).toBe(false);
    expect(deviceCanAdminister(oldClient, 'lifecycle.control')).toBe(false);
    const controller = verifyDeviceGrantRecord(mint(['rpc.write', 'account.admin', 'lifecycle.control'], { kind: 'user' }), rootPublic, NOW + 2, resolve(browser));
    expect(controller?.kind).toBe('client');
    expect(deviceCanAdminister(controller, 'account.admin')).toBe(true);
    expect(deviceCanAdminister(controller, 'lifecycle.control')).toBe(true);
    const scoped = verifyDeviceGrantRecord(mint(['rpc.write', 'lifecycle.control']), rootPublic, NOW + 2, resolve(browser));
    expect(deviceCanAdminister(scoped, 'lifecycle.control')).toBe(false);
    expect(deviceCanAdminister(verifyDeviceGrantRecord(browser, rootPublic, NOW + 2), 'lifecycle.control')).toBe(true);
    // No resolver, unknown issuer, revoked issuer, capability escalation, and non-delegating issuer all fail.
    expect(verifyDeviceGrantRecord(mint(['rpc.read']), rootPublic, NOW + 2)).toBeNull();
    expect(verifyDeviceGrantRecord(mint(['rpc.read']), rootPublic, NOW + 2, () => null)).toBeNull();
    expect(verifyDeviceGrantRecord(mint(['rpc.read']), rootPublic, NOW + 2, resolve({ ...browser, revokedAt: NOW }))).toBeNull();
    expect(verifyDeviceGrantRecord(mint(['rpc.read', 'fleet.control']), rootPublic, NOW + 2, resolve(browser))).toBeNull();
    const nonDelegating = { ...browser, invite: signDeviceInvite({ ...browser.invite.invite, canDelegate: false }, rootPrivate) };
    expect(verifyDeviceGrantRecord(mint(['rpc.read']), rootPublic, NOW + 2, resolve(nonDelegating))).toBeNull();
    // A browser hands a client several projects.
    expect(verifyDeviceGrantRecord(mint(['rpc.read'], { kind: 'projects', projectIds: ['p1', 'p2'] }), rootPublic, NOW + 2, resolve(browser))).toMatchObject({ scope: { kind: 'projects', projectIds: ['p1', 'p2'] } });
  });

  it('verifies a principal-anchored client through its signer as of issue, so the signer’s later revocation leaves it', () => {
    const browser = record();
    const clientPrivate = new Uint8Array(32).fill(12);
    const mint = (overrides: Partial<{ canDelegate: boolean; capabilities: DeviceCapability[]; issuedAt: number }> = {}): DeviceGrantRecord => {
      const invite = signDeviceInvite({
        version: 1, userId: 'user-a', inviteId: '55555555-5555-4555-8555-555555555555', kind: 'client', label: 'Claude Code', scope: { kind: 'user' },
        capabilities: overrides.capabilities ?? ['rpc.read'], canDelegate: overrides.canDelegate ?? false, issuedAt: overrides.issuedAt ?? NOW + 10,
        expiresAt: NOW + 60_000, grantTtlMs: null, enrollUrl: 'https://control.example',
      }, devicePrivate, { kind: 'principal', principalId: 'release-bot', signer: { kind: 'device', deviceId: browser.binding.deviceId } });
      const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: '66666666-6666-4666-8666-666666666666', signingPublicKey: deviceProtocolBase64.encode(ed25519.getPublicKey(clientPrivate)), label: 'Claude Code', boundAt: NOW + 20, signingPrivateKey: clientPrivate });
      return { invite, binding, generation: 1, revokedAt: null };
    };
    const resolve = (issuer: DeviceGrantRecord) => (deviceId: string) => (deviceId === issuer.binding.deviceId ? issuer : null);
    expect(verifyDeviceGrantRecord(mint(), rootPublic, NOW + 1_000, resolve(browser))).toMatchObject({ kind: 'client', capabilities: ['rpc.read'], canDelegate: false });
    expect(deviceGrantDependency(mint())).toBe(browser.binding.deviceId);
    // Revoked after the client was issued: the client stands. Revoked by then: it never did.
    expect(verifyDeviceGrantRecord(mint(), rootPublic, NOW + 1_000, resolve({ ...browser, revokedAt: NOW + 500 }))).not.toBeNull();
    expect(verifyDeviceGrantRecord(mint(), rootPublic, NOW + 1_000, resolve({ ...browser, revokedAt: NOW + 5 }))).toBeNull();
    // No signer, a signer bound after issue, a delegating client, and a capability the signer lacks all fail.
    expect(verifyDeviceGrantRecord(mint(), rootPublic, NOW + 1_000, () => null)).toBeNull();
    expect(verifyDeviceGrantRecord(mint({ issuedAt: NOW - 1 }), rootPublic, NOW + 1_000, resolve(browser))).toBeNull();
    expect(verifyDeviceGrantRecord(mint({ canDelegate: true }), rootPublic, NOW + 1_000, resolve(browser))).toBeNull();
    expect(verifyDeviceGrantRecord(mint({ capabilities: ['rpc.read', 'fleet.control'] }), rootPublic, NOW + 1_000, resolve(browser))).toBeNull();
  });

  it('contains delegated scopes', () => {
    expect(scopeContains({ kind: 'user' }, { kind: 'workspace', workspaceId: 'w' })).toBe(true);
    expect(scopeContains({ kind: 'project', projectId: 'p' }, { kind: 'project', projectId: 'p' })).toBe(true);
    expect(scopeContains({ kind: 'project', projectId: 'p' }, { kind: 'workspace', workspaceId: 'w' })).toBe(false);
    expect(scopeContains({ kind: 'project', projectId: 'p' }, { kind: 'user' })).toBe(false);
    expect(scopeContains({ kind: 'workspace', workspaceId: 'w' }, { kind: 'workspace', workspaceId: 'w' })).toBe(true);
    const several: DeviceScope = { kind: 'projects', projectIds: ['p', 'q'] };
    expect(scopeContains({ kind: 'user' }, several)).toBe(true);
    expect(scopeContains(several, { kind: 'project', projectId: 'q' })).toBe(true);
    expect(scopeContains(several, { kind: 'projects', projectIds: ['q', 'p'] })).toBe(true);
    expect(scopeContains(several, { kind: 'project', projectId: 'r' })).toBe(false);
    expect(scopeContains(several, { kind: 'projects', projectIds: ['p', 'r'] })).toBe(false);
    expect(scopeContains(several, { kind: 'user' })).toBe(false);
    expect(scopeContains({ kind: 'project', projectId: 'p' }, several)).toBe(false);
  });

  it('rejects malformed keys and keys without account routing identity', () => {
    const obsolete = { version: 1, deviceId: '44444444-4444-4444-8444-444444444444', signingPrivateKey: deviceProtocolBase64.encode(new Uint8Array(32).fill(11)), rpcUrl: 'http://127.0.0.1:4510/rpc', enrollUrl: 'https://control.example' };
    expect(decodeApiKey(`gsk_${Buffer.from(JSON.stringify(obsolete)).toString('base64url')}`)).toBeNull();
    expect(decodeApiKey('sk_nope')).toBeNull();
  });
});

describe('letting an organization’s members join', () => {
  const confirmed = (proof: JoinRulesProof, managers = ['maya'], team = JOIN_TEAM) => [...confirmedJoinOrganizations(proof, team, new Set(managers))];

  it('stands by the signature of a browser of somebody who manages the team now', () => {
    expect(confirmed(signedJoinRules())).toEqual([501]);
    expect(confirmed({ ...signedJoinRules(), rules: [] })).toEqual([]);
    expect(confirmed(signedJoinRules(), ['theo'])).toEqual([]);
    // The browser that signed it is signed out later: what it signed before stands.
    expect(confirmed(signedJoinRules({ grant: { revokedAt: NOW + 1 } }))).toEqual([501]);
  });

  it('takes no other signature, team or root key, and nothing changed after it was signed', () => {
    const { rules: [rule], ...rest } = signedJoinRules();
    if (!rule) throw new Error('No rule');
    expect(confirmed({ ...rest, rules: [{ ...rule, rule: { ...rule.rule, organizationId: 502 } }] })).toEqual([]);
    expect(confirmed({ ...rest, rules: [{ ...rule, rule: { ...rule.rule, principalId: 'theo' } }] }, ['maya', 'theo'])).toEqual([]);
    expect(confirmed({ ...rest, rules: [rule], grants: [] })).toEqual([]);
    expect(confirmed(signedJoinRules({ key: new Uint8Array(32).fill(8) }))).toEqual([]);
    expect(confirmed(signedJoinRules({ rule: { userId: 'u-another-team' } }))).toEqual([]);
    // Another root key vouches for its own team only.
    expect(confirmed(signedJoinRules({ root: new Uint8Array(32).fill(8) }))).toEqual([]);
    expect(confirmed(signedJoinRules(), ['maya'], 'u-another-team')).toEqual([]);
  });

  it('takes only a browser with full access to the team that was signed in then', () => {
    expect(confirmed(signedJoinRules({ grant: { revokedAt: NOW - 1 } }))).toEqual([]);
    expect(confirmed(signedJoinRules({ rule: { issuedAt: NOW - 40_000 } }))).toEqual([]);
    expect(confirmed(signedJoinRules({ grant: { kind: 'client' } }))).toEqual([]);
    expect(confirmed(signedJoinRules({ grant: { canDelegate: false } }))).toEqual([]);
    expect(confirmed(signedJoinRules({ grant: { scope: { kind: 'project', projectId: 'storefront' } } }))).toEqual([]);
    expect(confirmed(signedJoinRules({ grant: { capabilities: ['rpc.read', 'rpc.write'] } }))).toEqual([]);
  });
});
