import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, SELF, runInDurableObject } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  BROWSER_GRANT_CAPABILITIES, createDeviceBinding, credentialProtocolBase64, encodeStepUpProof, passkeyChallengePayload, signDeviceInvite, signRpcRequest, verifyDeviceGrantRecord,
  type DeviceInvite, type SignedDeviceInvite,
} from '@gitspace/protocol';
import { TEAM_INVITE_TTL_MS, type AccountRole } from '@gitspace/protocol/teams';
import type { CredentialVaultDO } from '../src/index.js';
import { HttpResponse, http } from 'msw';
import { network } from './network.js';
import { invalidateDeviceAuthority } from '../src/device-authority.js';
import { tenantRootPrivateKey as rootKey } from './setup.js';
import { answerSchema, auditOutbox, browser, passkeyChallenge, passkeyPost, vault, type TestBrowser } from './fixtures/passkeys.js';
import { actAs } from './principals.js';

afterEach(() => vi.restoreAllMocks());

interface TestAccount {
  userId: string;
  handle: string;
  deviceId: string;
  vault: DurableObjectStub<CredentialVaultDO>;
}
interface InvitationValue {
  inviteId: string;
  expiresAt: number;
  status: 'pending' | 'redeemed' | 'cancelled' | 'expired';
  deviceId: string | null;
}

const browserKey = new Uint8Array(32).fill(72);
const newBrowserKey = new Uint8Array(32).fill(73);
const capabilities: DeviceInvite['capabilities'] = ['rpc.read', 'rpc.write', 'session.prompt', 'fleet.control', 'devices.manage', 'deployment.control'];
const basePath = '/v1/devices/browser-invitations/';

async function account(rights: Partial<Pick<DeviceInvite, 'kind' | 'scope' | 'capabilities' | 'canDelegate' | 'grantTtlMs'>> = {}): Promise<TestAccount> {
  const userId = env.ACCOUNT_ID;
  const handle = env.TENANT_ID;
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(rootKey)), vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(74)) });
  const invite = signDeviceInvite({
    version: 1, userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' },
    capabilities, canDelegate: true, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null,
    enrollUrl: 'https://api.gitspace.sh/v1/devices/enroll', ...rights,
  }, rootKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(browserKey)), label: 'Existing browser', boundAt: Date.now(), signingPrivateKey: browserKey });
  expect(await vault.enrollDevice({ invite, binding })).toMatchObject({ status: 'ok' });
  return { userId, handle, vault, deviceId: binding.deviceId };
}

function delegated(owner: TestAccount, overrides: Partial<DeviceInvite> = {}): SignedDeviceInvite {
  const issuedAt = Date.now();
  return signDeviceInvite({
    version: 1, userId: owner.userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' },
    capabilities, canDelegate: true, issuedAt, expiresAt: issuedAt + 300_000, grantTtlMs: null,
    enrollUrl: `https://${owner.handle}.gitspace.sh/v1/devices/enroll`, ...overrides,
  }, browserKey, { kind: 'device', deviceId: owner.deviceId });
}

function signedRequest(owner: TestAccount, operation: string, payload: Record<string, unknown>, signingPrivateKey = browserKey): Request {
  const body = new TextEncoder().encode(JSON.stringify({ userId: owner.userId, ...payload }));
  const path = `${basePath}${operation}`;
  return new Request(`https://${owner.handle}.gitspace.sh${path}`, { method: 'POST', headers: {
    'content-type': 'application/json', 'x-gitspace-user': owner.userId,
    'x-gitspace-device': signRpcRequest({ deviceId: owner.deviceId, signingPrivateKey, method: 'POST', path, body }),
  }, body });
}

async function register(owner: TestAccount, invite = delegated(owner)): Promise<SignedDeviceInvite> {
  const response = await SELF.fetch(signedRequest(owner, 'create', { invite }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: 'ok', value: { inviteId: invite.invite.inviteId, expiresAt: invite.invite.expiresAt, status: 'pending', deviceId: null } });
  return invite;
}

async function redeem(invite: SignedDeviceInvite, origin = new URL(invite.invite.enrollUrl).origin): Promise<Response> {
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(newBrowserKey)), label: 'New browser', boundAt: Date.now(), signingPrivateKey: newBrowserKey });
  return SELF.fetch(`${origin}/v1/devices/enroll`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite, binding }) });
}

async function status(owner: TestAccount, invite: SignedDeviceInvite): Promise<InvitationValue> {
  const response = await SELF.fetch(signedRequest(owner, 'status', { inviteId: invite.invite.inviteId }));
  expect(response.status).toBe(200);
  return (await response.json() as { value: InvitationValue }).value;
}

describe('registered browser invitations', () => {
  it('authenticates signed bytes, rejects replay and prevents unsigned account or target substitution', async () => {
    const owner = await account();
    const invite = delegated(owner);
    const request = signedRequest(owner, 'create', { invite });
    const replay = new Request(request.url, { method: request.method, headers: request.headers, body: request.clone().body });
    const unsigned = new Request(request.url, { method: request.method, headers: request.headers, body: request.clone().body });
    unsigned.headers.delete('x-gitspace-device');
    expect((await SELF.fetch(unsigned)).status).toBe(403);
    const wrongKey = signedRequest(owner, 'create', { invite }, newBrowserKey);
    expect((await SELF.fetch(wrongKey)).status).toBe(403);
    const substituted = signDeviceInvite({ ...invite.invite, label: 'Substituted' }, browserKey, invite.issuer);
    expect((await SELF.fetch(new Request(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify({ userId: owner.userId, invite: substituted }) }))).status).toBe(403);
    expect((await SELF.fetch(request)).status).toBe(200);
    // A replayed create cannot register the invitation twice.
    expect(await (await SELF.fetch(replay)).json()).toMatchObject({ error: { code: 'DEVICE_INVITE_EXISTS' } });
    const changedTarget = signedRequest(owner, 'status', { inviteId: invite.invite.inviteId });
    expect((await SELF.fetch(new Request(changedTarget.url.replace('/status', '/cancel'), changedTarget))).status).toBe(403);
    const changedAccount = signedRequest(owner, 'status', { inviteId: invite.invite.inviteId });
    changedAccount.headers.set('x-gitspace-user', `u-${'0'.repeat(32)}`);
    expect((await SELF.fetch(changedAccount)).status).toBe(400);
    expect((await status(owner, invite)).status).toBe('pending');
  });

  it.each([
    { kind: 'client' as const },
    { canDelegate: false },
    { capabilities: ['rpc.read'] as DeviceInvite['capabilities'] },
    { scope: { kind: 'project' as const, projectId: 'project-a' } },
  ])('requires an account-wide delegating browser with devices.manage: %j', async (rights) => {
    const owner = await account(rights);
    const response = await SELF.fetch(signedRequest(owner, 'create', { invite: delegated(owner) }));
    expect(await response.json()).toMatchObject({ error: { code: 'RPC_FORBIDDEN' } });
  });

  it('bounds account, issuer, scope, capabilities and both invitation and grant lifetimes', async () => {
    const owner = await account({ capabilities: ['rpc.read', 'devices.manage'], grantTtlMs: 3_600_000 });
    const valid = delegated(owner, { capabilities: ['rpc.read', 'devices.manage'], grantTtlMs: 60_000 });
    const invalid = [
      signDeviceInvite(valid.invite, rootKey),
      signDeviceInvite(valid.invite, browserKey, { kind: 'device', deviceId: crypto.randomUUID() }),
      signDeviceInvite(valid.invite, newBrowserKey, valid.issuer),
      delegated(owner, { ...valid.invite, userId: `u-${'1'.repeat(32)}` }),
      delegated(owner, { ...valid.invite, kind: 'client' }),
      delegated(owner, { ...valid.invite, scope: { kind: 'workspace', workspaceId: 'workspace-a' } }),
      delegated(owner, { ...valid.invite, capabilities: ['rpc.read', 'fleet.control'] }),
      delegated(owner, { ...valid.invite, expiresAt: valid.invite.issuedAt + 300_001 }),
      delegated(owner, { ...valid.invite, issuedAt: Date.now() + 120_000, expiresAt: Date.now() + 180_000 }),
      delegated(owner, { ...valid.invite, grantTtlMs: null }),
      delegated(owner, { ...valid.invite, grantTtlMs: 3_600_000 }),
    ];
    for (const invite of invalid) {
      expect(await (await SELF.fetch(signedRequest(owner, 'create', { invite }))).json()).toMatchObject({ error: { code: 'INVALID_DEVICE_INVITE' } });
    }
    const expired = delegated(owner, { ...valid.invite, issuedAt: Date.now() - 300_000, expiresAt: Date.now() - 1 });
    expect(await (await SELF.fetch(signedRequest(owner, 'create', { invite: expired }))).json()).toMatchObject({ error: { code: 'DEVICE_INVITE_EXPIRED' } });
    await register(owner, valid);
    expect((await redeem(valid)).status).toBe(200);
  });

  it('rejects unregistered browser links and replacement grants under a registered invite id', async () => {
    const owner = await account();
    const invite = delegated(owner);
    expect(await (await redeem(invite)).json()).toMatchObject({ error: { code: 'BROWSER_INVITATION_UNREGISTERED' } });
    await register(owner, invite);
    const replacement = signDeviceInvite({ ...invite.invite, label: 'Different signed grant' }, browserKey, invite.issuer);
    expect(await (await redeem(replacement)).json()).toMatchObject({ error: { code: 'INVALID_DEVICE_INVITE' } });
    expect((await redeem(invite)).status).toBe(200);
  });

  it('redeems only once under contention and cancellation after redemption does not revoke access', async () => {
    const owner = await account();
    const invite = await register(owner);
    const attempts = await Promise.all([redeem(invite), redeem(invite)]);
    expect(attempts.map((response) => response.status).sort()).toEqual([200, 400]);
    const redeemed = (await attempts.find((response) => response.status === 200)!.json() as { value: { deviceId: string } }).value;
    expect(await status(owner, invite)).toMatchObject({ status: 'redeemed', deviceId: redeemed.deviceId });
    const cancelled = await SELF.fetch(signedRequest(owner, 'cancel', { inviteId: invite.invite.inviteId }));
    expect(await cancelled.json()).toMatchObject({ value: { status: 'redeemed', deviceId: redeemed.deviceId } });
    const records = await owner.vault.listDeviceGrants();
    const record = records.find((candidate) => candidate.binding.deviceId === redeemed.deviceId)!;
    expect(verifyDeviceGrantRecord(record, ed25519.getPublicKey(rootKey), Date.now(), (id) => records.find((candidate) => candidate.binding.deviceId === id) ?? null)?.deviceId).toBe(redeemed.deviceId);
  });

  it('cancels copied links permanently and resolves cancel versus redeem to one terminal outcome', async () => {
    const owner = await account();
    const invite = await register(owner);
    expect(await (await SELF.fetch(signedRequest(owner, 'cancel', { inviteId: invite.invite.inviteId }))).json()).toMatchObject({ value: { status: 'cancelled', deviceId: null } });
    expect(await (await redeem(invite)).json()).toMatchObject({ error: { code: 'DEVICE_INVITE_CANCELLED' } });
    expect(await (await SELF.fetch(signedRequest(owner, 'create', { invite }))).json()).toMatchObject({ error: { code: 'DEVICE_INVITE_EXISTS' } });
    expect((await status(owner, invite)).status).toBe('cancelled');
    const raced = await register(owner);
    const [cancel, enrollment] = await Promise.all([
      SELF.fetch(signedRequest(owner, 'cancel', { inviteId: raced.invite.inviteId })), redeem(raced),
    ]);
    const terminal = await status(owner, raced);
    expect(await cancel.json()).toMatchObject({ value: terminal });
    if (terminal.status === 'cancelled') {
      expect(enrollment.status).toBe(400);
      expect((await owner.vault.listDeviceGrants()).some((record) => record.invite.invite.inviteId === raced.invite.inviteId)).toBe(false);
    } else {
      expect(terminal.status).toBe('redeemed');
      expect(enrollment.status).toBe(200);
      expect(await enrollment.json()).toMatchObject({ value: { deviceId: terminal.deviceId } });
    }
  });

  it('expires persisted pending registrations without cancelling or revoking redeemed devices', async () => {
    const owner = await account();
    const invite = await register(owner);
    const used = await register(owner);
    const enrollment = await redeem(used);
    expect(enrollment.status).toBe(200);
    const { value: enrolled } = await enrollment.json() as { value: { deviceId: string } };
    await runInDurableObject(owner.vault, async (_instance, state) => {
      state.storage.sql.exec('UPDATE browser_invitations SET expires_at = ? WHERE invite_id IN (?, ?)', Date.now() - 1, invite.invite.inviteId, used.invite.inviteId);
    });
    expect((await status(owner, invite)).status).toBe('expired');
    expect(await (await redeem(invite)).json()).toMatchObject({ error: { code: 'DEVICE_INVITE_EXPIRED' } });
    expect(await (await SELF.fetch(signedRequest(owner, 'cancel', { inviteId: invite.invite.inviteId }))).json()).toMatchObject({ value: { status: 'expired', deviceId: null } });
    expect(await status(owner, used)).toMatchObject({ status: 'redeemed', deviceId: enrolled.deviceId });
  });

  it('denies foreign browsers, account host substitution and revoked issuers, not other browsers of the same account', async () => {
    const owner = await account();
    const other = { ...owner, userId: `u-${'0'.repeat(32)}`, handle: 'foreign-tenant', deviceId: crypto.randomUUID() };
    const invite = await register(owner);
    const foreign = await SELF.fetch(signedRequest({ ...other, handle: owner.handle }, 'status', { inviteId: invite.invite.inviteId }));
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toMatchObject({ error: { code: 'ACCOUNT_UNAVAILABLE' } });
    const foreignBrowser = { ...owner, deviceId: other.deviceId };
    expect((await SELF.fetch(signedRequest(foreignBrowser, 'cancel', { inviteId: invite.invite.inviteId }))).status).toBe(403);
    const secondBrowser = signDeviceInvite(delegated(owner).invite, rootKey);
    const secondEnrollment = await redeem(secondBrowser);
    expect(secondEnrollment.status).toBe(200);
    const secondDevice = (await secondEnrollment.json() as { value: { deviceId: string } }).value;
    const sameAccountBrowser = { ...owner, deviceId: secondDevice.deviceId };
    expect(await (await SELF.fetch(signedRequest(sameAccountBrowser, 'status', { inviteId: invite.invite.inviteId }, newBrowserKey))).json()).toMatchObject({ value: { status: 'pending' } });
    const mismatchedHost = signedRequest(owner, 'status', { inviteId: invite.invite.inviteId });
    expect(await (await SELF.fetch(new Request(mismatchedHost.url.replace(owner.handle, other.handle), mismatchedHost))).json()).toMatchObject({ error: { code: 'ACCOUNT_HOST_MISMATCH' } });
    expect(await (await redeem(invite, `https://${other.handle}.gitspace.sh`)).json()).toMatchObject({ error: { code: 'ACCOUNT_HOST_MISMATCH' } });
    await owner.vault.revokeDeviceGrant(owner.deviceId);
    expect((await SELF.fetch(signedRequest(owner, 'status', { inviteId: invite.invite.inviteId }))).status).toBe(403);
    expect((await SELF.fetch(signedRequest(owner, 'create', { invite: delegated(owner) }))).status).toBe(403);
    expect(await (await redeem(invite)).json()).toMatchObject({ error: { code: 'INVALID_DEVICE_INVITE' } });
  });

  it('blocks invitation cancellation and redemption when the platform suspends the tenant', async () => {
    const owner = await account();
    const suspended = await register(owner);
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => HttpResponse.json({ control: { status: 'suspended' } })));
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 15_001);
    invalidateDeviceAuthority();
    expect(await (await SELF.fetch(signedRequest(owner, 'cancel', { inviteId: suspended.invite.inviteId }))).json()).toMatchObject({ error: { code: 'ACCOUNT_UNAVAILABLE' } });
    expect(await (await redeem(suspended)).json()).toMatchObject({ error: { code: 'ACCOUNT_UNAVAILABLE' } });
  });

  it('logs the invitation with the bootstrap step-up it took, and the browser that joined on it', async () => {
    const owner = await account();
    const invite = await register(owner);
    expect((await redeem(invite)).status).toBe(200);
    expect(await auditOutbox(owner.vault)).toEqual([
      { action: 'browser-invite.create', actor: owner.userId, subject: owner.userId, detail: { inviteId: invite.invite.inviteId }, confirmedWith: 'bootstrap' },
      { action: 'device.join', actor: owner.userId, subject: owner.userId, detail: { inviteId: invite.invite.inviteId, deviceId: expect.any(String), label: 'New browser' }, confirmedWith: null },
    ]);
  });
});

describe('team invitations', () => {
  const DOMAIN = 'studio.crumbco.example';
  /** A seven-day invitation link signed by `from`'s browser, as the People page signs one. */
  const link = (from: TestBrowser, overrides: Partial<DeviceInvite> = {}): SignedDeviceInvite => {
    const issuedAt = Date.now();
    return signDeviceInvite({
      version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: [...BROWSER_GRANT_CAPABILITIES],
      canDelegate: true, issuedAt, expiresAt: issuedAt + TEAM_INVITE_TTL_MS, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL, ...overrides,
    }, from.key, { kind: 'device', deviceId: from.deviceId });
  };
  /** The recovery key's `team.invite.create` step-up for `inviteId`, issued to `from`'s browser. */
  const stepUp = async (from: TestBrowser, inviteId: string): Promise<string> => {
    const view = await passkeyChallenge(from, 'team.invite.create', [inviteId]);
    if (!view.required) throw new Error('Step-up expected');
    return encodeStepUpProof({ challengeId: view.challengeId, proof: { kind: 'root', signature: credentialProtocolBase64.encode(ed25519.sign(passkeyChallengePayload(view.payload), rootKey)) } });
  };
  /** Registers an invitation as `from`'s browser acting as `principalId`, with the step-up its link needs. */
  const create = async (from: TestBrowser, principalId: string, input: { email: string; accountRole?: AccountRole; invite?: SignedDeviceInvite }) => {
    const invite = input.invite ?? link(from);
    return vault().createTeamInvite({ invite, email: input.email, accountRole: input.accountRole ?? 'member', projects: [], actor: { principalId, deviceId: from.deviceId, stepUp: await stepUp(from, invite.invite.inviteId) } });
  };
  const created = async (from: TestBrowser, principalId: string, input: { email: string; accountRole?: AccountRole; invite?: SignedDeviceInvite }) => {
    const result = await create(from, principalId, input);
    if (result.status !== 'ok') throw new Error(result.error.message);
    return result.value;
  };
  /** A new browser redeeming the link, as the join page does. */
  const join = async (invite: SignedDeviceInvite) => {
    const key = crypto.getRandomValues(new Uint8Array(32));
    const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Laptop', boundAt: Date.now(), signingPrivateKey: key });
    const response = await SELF.fetch(new URL('/v1/devices/enroll', env.ACCOUNT_URL), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite, binding }) });
    return { status: response.status, json: answerSchema.parse(await response.json()), browser: { deviceId: binding.deviceId, key } };
  };
  /** The join page's read of an invitation, from client address `client`. */
  const preview = async (inviteId: string, client: string = crypto.randomUUID()) => {
    const response = await SELF.fetch(new URL(`/v1/team-invites/${inviteId}`, env.ACCOUNT_URL), { headers: { 'cf-connecting-ip': client } });
    return { status: response.status, retryAfter: response.headers.get('retry-after'), json: answerSchema.parse(await response.json()) };
  };
  const principalOf = (deviceId: string) => runInDurableObject(vault(), (_instance: CredentialVaultDO, state) => state.storage.sql
    .exec<{ principal_id: string }>('SELECT principal_id FROM device_principal WHERE device_id = ?', deviceId).toArray()[0]?.principal_id ?? null);
  const owner = (from: TestBrowser) => ({ principalId: env.ACCOUNT_ID, deviceId: from.deviceId, stepUp: null });

  it('registers a seven-day link for a new person, admits one browser as that person, and shows the join page whom it is for', async () => {
    await browser();
    const admin = await browser();
    await actAs(admin.deviceId, 'p-admin-ledger', 'admin');
    await vault().addAllowedDomain({ domain: DOMAIN, actor: env.ACCOUNT_ID });
    const email = `ada@${DOMAIN}`;
    expect(await create(admin, 'p-admin-ledger', { email, invite: link(admin, { expiresAt: Date.now() + TEAM_INVITE_TTL_MS + 60_000 }) })).toMatchObject({ error: { message: 'Browser invitation lifetime must not exceed seven days' } });
    expect(await create(admin, 'p-admin-ledger', { email, invite: link(admin, { canDelegate: false }) })).toMatchObject({ error: { message: expect.stringContaining('must let its browser enroll a passkey') } });
    expect(await create(admin, 'p-admin-ledger', { email, invite: link(await browser()) })).toMatchObject({ error: { code: 'INVALID_DEVICE_INVITE' } });

    const invite = link(admin);
    const { inviteId } = invite.invite;
    const value = await created(admin, 'p-admin-ledger', { email: `Ada@${DOMAIN.toUpperCase()}`, invite });
    expect(value).toEqual({
      inviteId, principalId: expect.stringMatching(/^p-/u), email, accountRole: 'member', projects: [], status: 'pending', createdBy: 'p-admin-ledger',
      createdAt: expect.any(String), expiresAt: new Date(invite.invite.expiresAt).toISOString(),
    });
    expect(await runInDurableObject(vault(), (_instance: CredentialVaultDO, state) => state.storage.sql
      .exec<{ principal_id: string }>('SELECT principal_id FROM browser_invitations WHERE invite_id = ?', inviteId).one().principal_id)).toBe(value.principalId);
    expect(await vault().teamPeople()).toContainEqual(expect.objectContaining({ principalId: value.principalId, email, accountRole: 'member', status: 'invited' }));
    expect(await preview(inviteId)).toMatchObject({ status: 200, json: { status: 'ok', value: { team: env.TENANT_ID, teamName: null, email, accountRole: 'member', inviter: 'p-admin-ledger', status: 'pending', expiresAt: value.expiresAt } } });
    const settings = env.USER_SETTINGS.getByName(env.ACCOUNT_ID);
    await settings.setTeamName('Crumb & Co');
    expect(await preview(inviteId)).toMatchObject({ json: { value: { team: env.TENANT_ID, teamName: 'Crumb & Co' } } });
    await settings.setTeamName(null);

    const joined = await join(invite);
    expect(joined).toMatchObject({ status: 200, json: { status: 'ok' } });
    expect(await principalOf(joined.browser.deviceId)).toBe(value.principalId);
    expect(await vault().teamPeople()).toContainEqual(expect.objectContaining({ principalId: value.principalId, status: 'active' }));
    expect((await passkeyPost(joined.browser, 'list', {})).status).toBe(200);
    expect(await join(invite)).toMatchObject({ status: 400, json: { error: { code: 'DEVICE_INVITE_USED' } } });
    expect((await preview(inviteId)).json).toMatchObject({ value: { status: 'accepted' } });
    expect(await preview(crypto.randomUUID())).toMatchObject({ status: 404, json: { error: { code: 'TEAM_INVITE_NOT_FOUND' } } });
  });

  it('refuses a revoked or expired link; an expired invitation holds no address', async () => {
    const laptop = await browser();
    await vault().addAllowedDomain({ domain: DOMAIN, actor: env.ACCOUNT_ID });
    const revoked = link(laptop);
    const ada = await created(laptop, env.ACCOUNT_ID, { email: `ada@${DOMAIN}`, invite: revoked });
    expect(await vault().revokeTeamInvite({ inviteId: ada.inviteId, actor: owner(laptop) })).toMatchObject({ status: 'ok', value: { status: 'revoked' } });
    expect(await join(revoked)).toMatchObject({ status: 400, json: { error: { code: 'DEVICE_INVITE_CANCELLED' } } });
    expect(await vault().teamPeople()).toContainEqual(expect.objectContaining({ principalId: ada.principalId, status: 'removed' }));

    const lapsed = link(laptop);
    const grace = await created(laptop, env.ACCOUNT_ID, { email: `grace@${DOMAIN}`, invite: lapsed });
    await runInDurableObject(vault(), (_instance: CredentialVaultDO, state) => {
      state.storage.sql.exec('UPDATE browser_invitations SET expires_at = ? WHERE invite_id = ?', Date.now() - 1, grace.inviteId);
    });
    expect(await join(lapsed)).toMatchObject({ status: 400, json: { error: { code: 'DEVICE_INVITE_EXPIRED' } } });
    expect((await preview(grace.inviteId)).json).toMatchObject({ value: { status: 'expired' } });
    const again = await created(laptop, env.ACCOUNT_ID, { email: `grace@${DOMAIN}` });
    expect(again.principalId).toBe(grace.principalId);
    expect((await vault().teamInvites()).filter((entry) => entry.principalId === grace.principalId).map((entry) => [entry.inviteId, entry.status])).toEqual([[again.inviteId, 'pending']]);
  });

  it('refuses an address outside the allowed domains or already on the team, an Owner invitation from an Admin, and a link without its step-up', async () => {
    const laptop = await browser();
    const admin = await browser();
    await actAs(admin.deviceId, 'p-admin-ledger', 'admin');
    const email = `ada@${DOMAIN}`;
    expect(await create(laptop, env.ACCOUNT_ID, { email })).toMatchObject({ error: { code: 'INVITE_EMAIL_REFUSED', message: 'Add an allowed email domain or address first: invitations go only to addresses allowed there' } });
    await vault().addAllowedDomain({ domain: DOMAIN, actor: env.ACCOUNT_ID });
    expect(await create(laptop, env.ACCOUNT_ID, { email: 'ada@gmail.com' })).toMatchObject({ error: { code: 'INVITE_EMAIL_REFUSED', message: '@gmail.com is a public email provider: an Owner or Admin allows the one address ada@gmail.com first, under Who can join' } });
    expect(await vault().addAllowedDomain({ domain: 'gmail.com', actor: env.ACCOUNT_ID })).toMatchObject({ error: { code: 'DOMAIN_REFUSED' } });
    expect(await create(laptop, env.ACCOUNT_ID, { email: 'ada' })).toMatchObject({ error: { code: 'INVITE_EMAIL_REFUSED', message: '“ada” isn’t an email address' } });
    expect(await create(admin, 'p-admin-ledger', { email, accountRole: 'owner' })).toMatchObject({ error: { code: 'ACCOUNT_ROLE_FORBIDDEN', message: 'Your team role (Admin) can\'t change Owners' } });
    const invite = link(laptop);
    expect(await vault().createTeamInvite({ invite, email, accountRole: 'owner', projects: [], actor: owner(laptop) })).toMatchObject({ error: { code: 'STEP_UP_ENROLL_REQUIRED' } });
    expect(await vault().teamInvites()).toEqual([]);
    const ada = await created(laptop, env.ACCOUNT_ID, { email, accountRole: 'owner', invite });
    expect(ada).toMatchObject({ accountRole: 'owner', status: 'pending' });
    expect(await create(admin, 'p-admin-ledger', { email: email.toUpperCase() })).toMatchObject({ error: { code: 'INVITE_EMAIL_TAKEN', message: `${email} already has a pending invitation: resend it instead` } });
    expect((await join(invite)).status).toBe(200);
    expect(await create(admin, 'p-admin-ledger', { email })).toMatchObject({ error: { code: 'INVITE_EMAIL_TAKEN', message: `${email} is already on the team` } });
  });

  it('admits one allowed address at a public provider and no other address there; removing it revokes its invitation', async () => {
    const laptop = await browser();
    await vault().addAllowedDomain({ domain: DOMAIN, actor: env.ACCOUNT_ID });
    expect(await vault().addAllowedDomain({ domain: 'Ben@Gmail.com', actor: env.ACCOUNT_ID })).toMatchObject({ status: 'ok', value: { domain: 'ben@gmail.com' } });
    expect(await create(laptop, env.ACCOUNT_ID, { email: 'cal@gmail.com' })).toMatchObject({ error: { code: 'INVITE_EMAIL_REFUSED' } });
    const ben = await created(laptop, env.ACCOUNT_ID, { email: 'ben@gmail.com' });
    expect(ben).toMatchObject({ email: 'ben@gmail.com', status: 'pending' });
    expect(await vault().removeAllowedDomain({ domain: 'ben@gmail.com', actor: env.ACCOUNT_ID })).toMatchObject({ status: 'ok', value: { revokedInvites: 1 } });
    expect((await vault().teamInvites()).find((invite) => invite.inviteId === ben.inviteId)?.status).not.toBe('pending');
  });

  it('replaces the link on a resend, cancels a removed person\'s invitation, and invites a returning address back as the same person', async () => {
    const laptop = await browser();
    await vault().addAllowedDomain({ domain: DOMAIN, actor: env.ACCOUNT_ID });
    const email = `ada@${DOMAIN}`;
    const first = link(laptop);
    const ada = await created(laptop, env.ACCOUNT_ID, { email, invite: first });
    const second = link(laptop);
    expect(await vault().resendTeamInvite({ inviteId: ada.inviteId, invite: second, actor: { ...owner(laptop), stepUp: await stepUp(laptop, second.invite.inviteId) } }))
      .toMatchObject({ status: 'ok', value: { inviteId: second.invite.inviteId, principalId: ada.principalId, status: 'pending' } });
    expect(await join(first)).toMatchObject({ status: 400, json: { error: { code: 'DEVICE_INVITE_CANCELLED' } } });
    expect((await preview(ada.inviteId)).status).toBe(404);

    // Removing the invited person cancels their invitation.
    expect(await vault().removePrincipal({ principalId: ada.principalId, actor: owner(laptop) })).toMatchObject({ status: 'ok' });
    expect((await vault().teamInvites()).map((entry) => [entry.inviteId, entry.status])).toEqual([[second.invite.inviteId, 'revoked']]);
    expect(await join(second)).toMatchObject({ status: 400, json: { error: { code: 'DEVICE_INVITE_CANCELLED' } } });

    // Invited again, the address is the same person; once more after they joined and were removed.
    const third = link(laptop);
    expect(await created(laptop, env.ACCOUNT_ID, { email, invite: third })).toMatchObject({ principalId: ada.principalId, status: 'pending' });
    expect((await vault().teamInvites()).map((entry) => entry.inviteId)).toEqual([third.invite.inviteId]);
    const joined = await join(third);
    expect(await principalOf(joined.browser.deviceId)).toBe(ada.principalId);
    expect(await vault().removePrincipal({ principalId: ada.principalId, actor: owner(laptop) })).toMatchObject({ status: 'ok', value: { revokedDevices: 1 } });
    const fourth = link(laptop);
    expect(await created(laptop, env.ACCOUNT_ID, { email, invite: fourth })).toMatchObject({ principalId: ada.principalId });
    const rejoined = await join(fourth);
    expect(await principalOf(rejoined.browser.deviceId)).toBe(ada.principalId);
    expect(await vault().teamPeople()).toContainEqual(expect.objectContaining({ principalId: ada.principalId, status: 'active' }));
  });

  it('answers each client at most twenty invitation reads a minute', async () => {
    const laptop = await browser();
    await vault().addAllowedDomain({ domain: DOMAIN, actor: env.ACCOUNT_ID });
    const { inviteId } = await created(laptop, env.ACCOUNT_ID, { email: `ada@${DOMAIN}` });
    const client = `client-${crypto.randomUUID()}`;
    for (let read = 0; read < 20; read += 1) expect((await preview(inviteId, client)).status).toBe(200);
    expect(await preview(inviteId, client)).toMatchObject({ status: 429, retryAfter: expect.stringMatching(/^\d+$/u), json: { error: { code: 'RATE_LIMITED' } } });
    expect((await preview(inviteId)).status).toBe(200);
  });

  it('logs the invitation with the recovery-key step-up it took, and the invited person joining as themselves', async () => {
    const laptop = await browser();
    await vault().addAllowedDomain({ domain: DOMAIN, actor: env.ACCOUNT_ID });
    const invite = link(laptop);
    const { principalId } = await created(laptop, env.ACCOUNT_ID, { email: `ada@${DOMAIN}`, invite });
    const joined = await join(invite);
    expect(joined.status).toBe(200);
    expect((await auditOutbox()).filter((row) => row.action !== 'domain.add')).toEqual([
      { action: 'invite.create', actor: env.ACCOUNT_ID, subject: principalId, detail: expect.objectContaining({ inviteId: invite.invite.inviteId }), confirmedWith: 'root' },
      { action: 'device.join', actor: principalId, subject: principalId, detail: { inviteId: invite.invite.inviteId, deviceId: joined.browser.deviceId, label: 'Laptop' }, confirmedWith: null },
    ]);
  });
});
