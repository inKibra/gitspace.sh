import { describe, expect, it } from 'vitest';
import { env, SELF, runInDurableObject } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  BROWSER_GRANT_CAPABILITIES, createDeviceBinding, credentialProtocolBase64, decodeBase64Url, deviceInvitePayload, encodeBase64Url, encodeStepUpProof,
  passkeyChallengePayload, signDeviceInvite, signRpcRequest, STEP_UP_HEADER, verifyDeviceGrantRecord,
  type DeviceInvite, type SignedDeviceInvite, type StepUpAction,
} from '@gitspace/protocol';
import { passkeySignInOptionsSchema, type PasskeySignInOptions } from '@gitspace/protocol/passkey-access';
import { z } from 'zod';
import type { CredentialVaultDO } from '../src/index.js';
import { softwareAuthenticator, type CeremonyOptions, type SoftwareAuthenticator } from '../../protocol/test/software-authenticator.js';
import { answerSchema, auditOutbox, browser, enrollPasskey as enroll, passkeyChallenge as challenge, passkeyPost as post, passkeyProof, RP, vault } from './fixtures/passkeys.js';
import { tenantRootPrivateKey as rootKey } from './setup.js';
import { actAs } from './principals.js';
import { invalidateDeviceAuthority } from '../src/device-authority.js';
import { TEAM_INVITE_TTL_MS } from '@gitspace/protocol/teams';

describe('passkey enrollment', () => {
  it('enrolls the first passkey from a full-access browser, lists it, and needs a step-up from it for the next', async () => {
    const laptop = await browser();
    const yubikey = await softwareAuthenticator(-7);
    const first = await enroll(laptop, yubikey);
    expect(first).toMatchObject({ status: 200, json: { value: { credentialId: yubikey.credentialId, label: 'YubiKey', enrolledBy: laptop.deviceId, revokedAt: null } } });
    const phone = await softwareAuthenticator(-8);
    expect(await enroll(laptop, phone)).toMatchObject({ status: 403, json: { error: { code: 'STEP_UP_REQUIRED' } } });
    const second = await enroll(laptop, phone, { label: 'Phone', stepUp: (challengeId) => passkeyProof(laptop, yubikey, { purpose: 'passkey.enroll', targets: [challengeId] }) });
    expect(second).toMatchObject({ status: 200, json: { value: { credentialId: phone.credentialId, label: 'Phone' } } });
    const listed = await post(laptop, 'list', {});
    expect(listed.json.value).toMatchObject({ rpId: RP.rpId, passkeys: [{ credentialId: yubikey.credentialId }, { credentialId: phone.credentialId }] });
    // The step-up names the registration it was given for.
    const third = await softwareAuthenticator(-257);
    const misdirected = await enroll(laptop, third, { stepUp: async () => passkeyProof(laptop, yubikey, { purpose: 'passkey.enroll', targets: [crypto.randomUUID()] }) });
    expect(misdirected).toMatchObject({ status: 403, json: { error: { code: 'STEP_UP_INVALID' } } });
  });

  it('refuses a registration not signed by a trusted full-access browser, or not matching what the authenticator made', async () => {
    const laptop = await browser();
    expect(await enroll(laptop, await softwareAuthenticator(), { signingKey: crypto.getRandomValues(new Uint8Array(32)) })).toMatchObject({ status: 403, json: { error: { code: 'INVALID_PASSKEY' } } });
    expect(await enroll(laptop, await softwareAuthenticator(), { ceremony: { origin: 'https://evil.example' } })).toMatchObject({ status: 403, json: { error: { code: 'INVALID_PASSKEY' } } });
    expect(await enroll(laptop, await softwareAuthenticator(), { ceremony: { rpId: 'evil.example' } })).toMatchObject({ status: 403, json: { error: { code: 'INVALID_PASSKEY' } } });
    expect(await enroll(laptop, await softwareAuthenticator(), { ceremony: { userVerified: false } })).toMatchObject({ status: 403, json: { error: { code: 'INVALID_PASSKEY' } } });
    const limited = await browser({ canDelegate: false });
    expect(await post(limited, 'challenge', { purpose: 'passkey.register', targets: [] })).toMatchObject({ status: 403, json: { error: { code: 'RPC_FORBIDDEN' } } });
    expect((await post(laptop, 'list', {})).json.value).toMatchObject({ passkeys: [] });
  });
});

/** A step-up as `deviceId` presents it: the refusal's code, or how it was satisfied. */
async function consumeStepUp(deviceId: string, action: StepUpAction, proof: string | null) {
  const result = await vault().consumeStepUp({ deviceId, action, proof });
  return result.status === 'error' ? result.error.code : result.value;
}

describe('step-up', () => {
  it('is single use, bound to its action, browser and challenge, and refuses wrong origins, relying parties, expiry and revoked passkeys', async () => {
    const laptop = await browser();
    const other = await browser();
    const yubikey = await softwareAuthenticator();
    const open: StepUpAction = { purpose: 'secure-input.open', targets: ['a'] };
    expect(await consumeStepUp(laptop.deviceId, open, null)).toBe('STEP_UP_ENROLL_REQUIRED');
    expect((await enroll(laptop, yubikey)).status).toBe(200);
    expect(await consumeStepUp(laptop.deviceId, open, null)).toBe('STEP_UP_REQUIRED');
    const proof = await passkeyProof(laptop, yubikey, open);
    expect(await consumeStepUp(laptop.deviceId, { purpose: 'secure-input.open', targets: ['b'] }, proof)).toBe('STEP_UP_INVALID');
    expect(await consumeStepUp(laptop.deviceId, { purpose: 'secure-input.answer', targets: ['a'] }, proof)).toBe('STEP_UP_INVALID');
    expect(await consumeStepUp(other.deviceId, open, proof)).toBe('STEP_UP_INVALID');
    expect(await consumeStepUp(laptop.deviceId, open, proof)).toEqual({ method: 'passkey', credentialId: yubikey.credentialId });
    expect(await consumeStepUp(laptop.deviceId, open, proof)).toBe('STEP_UP_USED');
    // An assertion over another challenge, origin or relying party, or without user verification.
    const elsewhere = await challenge(laptop, open.purpose, open.targets);
    if (!elsewhere.required) throw new Error('Step-up expected');
    const signedOther = await yubikey.assert({ challenge: new Uint8Array(32), ...RP });
    expect(await consumeStepUp(laptop.deviceId, open, encodeStepUpProof({ challengeId: elsewhere.challengeId, proof: { kind: 'passkey', credentialId: yubikey.credentialId, ...signedOther } }))).toBe('STEP_UP_INVALID');
    for (const ceremony of [{ origin: 'https://evil.example' }, { rpId: 'evil.example' }, { userVerified: false }]) {
      expect(await consumeStepUp(laptop.deviceId, open, await passkeyProof(laptop, yubikey, open, ceremony))).toBe('STEP_UP_INVALID');
    }
    // A passkey of no account here.
    expect(await consumeStepUp(laptop.deviceId, open, await passkeyProof(laptop, await softwareAuthenticator(), open))).toBe('STEP_UP_INVALID');
    // Past its two minutes.
    const late = await passkeyProof(laptop, yubikey, open);
    await runInDurableObject(vault(), async (_instance: CredentialVaultDO, state) => { state.storage.sql.exec('UPDATE passkey_challenges SET expires_at = ? WHERE used_at IS NULL', Date.now() - 1); });
    expect(await consumeStepUp(laptop.deviceId, open, late)).toBe('STEP_UP_EXPIRED');
    // Revoked with its own step-up, it confirms nothing more.
    const revoke: StepUpAction = { purpose: 'passkey.revoke', targets: [yubikey.credentialId] };
    expect(await post(laptop, 'revoke', { credentialId: yubikey.credentialId })).toMatchObject({ status: 403, json: { error: { code: 'STEP_UP_REQUIRED' } } });
    expect(await post(laptop, 'revoke', { credentialId: yubikey.credentialId }, await passkeyProof(laptop, yubikey, revoke))).toMatchObject({ status: 200, json: { value: { credentialId: yubikey.credentialId, revokedAt: expect.any(Number) } } });
    const afterRevoke = await challenge(laptop, open.purpose, open.targets);
    if (!afterRevoke.required) throw new Error('Step-up expected');
    expect(afterRevoke.allowCredentials).toEqual([]);
    const assertion = await yubikey.assert({ challenge: decodeBase64Url(afterRevoke.challenge), ...RP });
    expect(await consumeStepUp(laptop.deviceId, open, encodeStepUpProof({ challengeId: afterRevoke.challengeId, proof: { kind: 'passkey', credentialId: yubikey.credentialId, ...assertion } }))).toBe('STEP_UP_INVALID');
  });

  it('takes the recovery key instead of a passkey, and only the account\'s own', async () => {
    const laptop = await browser();
    expect((await enroll(laptop, await softwareAuthenticator())).status).toBe(200);
    const action: StepUpAction = { purpose: 'secure-input.answer', targets: ['request'] };
    const rootProof = async (key: Uint8Array) => {
      const view = await challenge(laptop, action.purpose, action.targets);
      if (!view.required) throw new Error('Step-up expected');
      return encodeStepUpProof({ challengeId: view.challengeId, proof: { kind: 'root', signature: credentialProtocolBase64.encode(ed25519.sign(passkeyChallengePayload(view.payload), key)) } });
    };
    expect(await consumeStepUp(laptop.deviceId, action, await rootProof(crypto.getRandomValues(new Uint8Array(32))))).toBe('STEP_UP_INVALID');
    expect(await consumeStepUp(laptop.deviceId, action, await rootProof(rootKey))).toEqual({ method: 'root', credentialId: null });
  });

  it('asks for a step-up to register a browser invitation once the account has a passkey', async () => {
    const laptop = await browser();
    const invitation = (inviteId = crypto.randomUUID()) => signDeviceInvite({
      version: 1, userId: env.ACCOUNT_ID, inviteId, kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: [...BROWSER_GRANT_CAPABILITIES], canDelegate: true,
      issuedAt: Date.now(), expiresAt: Date.now() + 300_000, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL,
    }, laptop.key, { kind: 'device', deviceId: laptop.deviceId });
    const create = async (invite: SignedDeviceInvite, stepUp: string | null) => {
      const path = '/v1/devices/browser-invitations/create';
      const body = new TextEncoder().encode(JSON.stringify({ userId: env.ACCOUNT_ID, invite }));
      const headers: Record<string, string> = { 'content-type': 'application/json', 'x-gitspace-user': env.ACCOUNT_ID, 'x-gitspace-device': signRpcRequest({ deviceId: laptop.deviceId, signingPrivateKey: laptop.key, method: 'POST', path, body }) };
      if (stepUp) headers[STEP_UP_HEADER] = stepUp;
      return answerSchema.parse(await (await SELF.fetch(new URL(path, env.ACCOUNT_URL), { method: 'POST', headers, body })).json());
    };
    // No passkey yet: links work as before.
    expect(await create(invitation(), null)).toMatchObject({ status: 'ok' });
    const yubikey = await softwareAuthenticator();
    expect((await enroll(laptop, yubikey)).status).toBe(200);
    const invite = invitation();
    expect(await create(invite, null)).toMatchObject({ error: { code: 'STEP_UP_REQUIRED' } });
    expect(await create(invite, await passkeyProof(laptop, yubikey, { purpose: 'browser-invitation.create', targets: [crypto.randomUUID()] }))).toMatchObject({ error: { code: 'STEP_UP_INVALID' } });
    expect(await create(invite, await passkeyProof(laptop, yubikey, { purpose: 'browser-invitation.create', targets: [invite.invite.inviteId] }))).toMatchObject({ status: 'ok' });
  });

  it('takes a passkey for a project base branch, archive or delete and for a pending confirmation, even before one is enrolled, each proof naming its project or confirmation', async () => {
    const laptop = await browser();
    const actions: StepUpAction[] = [
      { purpose: 'project.base-branch.set', targets: ['crumb', 'develop'] }, { purpose: 'project.archive', targets: ['crumb'] },
      { purpose: 'project.delete', targets: ['crumb'] }, { purpose: 'confirm.action', targets: ['confirmation'] },
    ];
    for (const action of actions) {
      expect(await challenge(laptop, action.purpose, action.targets)).toMatchObject({ required: true });
      expect(await consumeStepUp(laptop.deviceId, action, null)).toBe('STEP_UP_ENROLL_REQUIRED');
    }
    const yubikey = await softwareAuthenticator();
    expect((await enroll(laptop, yubikey)).status).toBe(200);
    const archive = await passkeyProof(laptop, yubikey, { purpose: 'project.archive', targets: ['crumb'] });
    expect(await consumeStepUp(laptop.deviceId, { purpose: 'project.delete', targets: ['crumb'] }, archive)).toBe('STEP_UP_INVALID');
    expect(await consumeStepUp(laptop.deviceId, { purpose: 'project.archive', targets: ['pantry'] }, archive)).toBe('STEP_UP_INVALID');
    const branch = await passkeyProof(laptop, yubikey, { purpose: 'project.base-branch.set', targets: ['crumb', 'develop'] });
    expect(await consumeStepUp(laptop.deviceId, { purpose: 'project.base-branch.set', targets: ['crumb', 'main'] }, branch)).toBe('STEP_UP_INVALID');
    const confirm = await passkeyProof(laptop, yubikey, { purpose: 'confirm.action', targets: ['confirmation'] });
    expect(await consumeStepUp(laptop.deviceId, { purpose: 'confirm.action', targets: ['another'] }, confirm)).toBe('STEP_UP_INVALID');
    expect(await consumeStepUp(laptop.deviceId, { purpose: 'confirm.action', targets: ['confirmation'] }, confirm)).toEqual({ method: 'passkey', credentialId: yubikey.credentialId });
  });
});

describe('passkey sign-in', () => {
  async function signInOptions(deviceKey: Uint8Array) {
    const response = await SELF.fetch(new URL('/v1/passkeys/sign-in/options', env.ACCOUNT_URL), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceSigningPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(deviceKey)) }) });
    expect(response.status).toBe(200);
    return passkeySignInOptionsSchema.parse(answerSchema.parse(await response.json()).value);
  }
  async function complete(body: object) {
    const response = await SELF.fetch(new URL('/v1/passkeys/sign-in/complete', env.ACCOUNT_URL), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, json: answerSchema.parse(await response.json()) };
  }
  /** What a new browser sends: an assertion by `signer` over the options' challenge, and its binding by `bindingKey`. */
  async function signIn(signer: SoftwareAuthenticator, options: PasskeySignInOptions, bindingKey: Uint8Array, overrides: { credentialId?: string; invite?: DeviceInvite; ceremony?: Partial<CeremonyOptions> } = {}) {
    const assertion = await signer.assert({ challenge: decodeBase64Url(options.challenge), ...RP, ...overrides.ceremony });
    const binding = createDeviceBinding({ inviteId: options.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(bindingKey)), label: 'Phone', boundAt: Date.now(), signingPrivateKey: bindingKey });
    return complete({ invite: overrides.invite ?? options.invite, ticket: options.ticket, credentialId: overrides.credentialId ?? signer.credentialId, assertion, binding });
  }

  it('certifies a new browser with a registered passkey, verifiable from the records alone, once', async () => {
    const laptop = await browser();
    const yubikey = await softwareAuthenticator();
    expect((await enroll(laptop, yubikey)).status).toBe(200);
    const phoneKey = crypto.getRandomValues(new Uint8Array(32));
    const options = await signInOptions(phoneKey);
    expect(options).toMatchObject({ rpId: RP.rpId, invite: { kind: 'browser', scope: { kind: 'user' }, canDelegate: true, deviceSigningPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(phoneKey)) } });
    expect(options.challenge).toBe(encodeBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(deviceInvitePayload(options.invite))))));
    // A synced passkey keeps no signature counter, so only the invite's single use stops a replay.
    const assertion = await yubikey.assert({ challenge: decodeBase64Url(options.challenge), ...RP, signCount: 0 });
    const binding = createDeviceBinding({ inviteId: options.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(phoneKey)), label: 'Phone', boundAt: Date.now(), signingPrivateKey: phoneKey });
    const body = { invite: options.invite, ticket: options.ticket, credentialId: yubikey.credentialId, assertion, binding };
    expect(await complete(body)).toMatchObject({ status: 200, json: { value: { deviceId: binding.deviceId, expiresAt: null } } });
    // Any verifier holding the records checks the passkey's signature itself: machines, other isolates.
    const records = await vault().listDeviceGrants();
    const record = records.find((candidate) => candidate.binding.deviceId === binding.deviceId)!;
    expect(record.invite.issuer).toMatchObject({ kind: 'passkey', credentialId: yubikey.credentialId, registration: { signer: { deviceId: laptop.deviceId } } });
    expect(verifyDeviceGrantRecord(record, ed25519.getPublicKey(rootKey), Date.now(), (id) => records.find((candidate) => candidate.binding.deviceId === id) ?? null)?.deviceId).toBe(binding.deviceId);
    // The new browser signs its own requests.
    expect((await post({ deviceId: binding.deviceId, key: phoneKey }, 'list', {})).status).toBe(200);
    // A replayed assertion cannot enroll again.
    expect(await complete(body)).toMatchObject({ status: 400, json: { error: { code: 'DEVICE_INVITE_USED' } } });
    // The general enrollment route takes no passkey invite: only sign-in checks the passkey is still enrolled.
    expect(await (await SELF.fetch(new URL('/v1/devices/enroll', env.ACCOUNT_URL), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite: record.invite, binding }) })).json()).toMatchObject({ error: { code: 'PASSKEY_SIGN_IN_REQUIRED' } });
  });

  it('refuses an unregistered or forged passkey, another device key, a changed invite and a wrong origin', async () => {
    const laptop = await browser();
    const yubikey = await softwareAuthenticator();
    expect((await enroll(laptop, yubikey)).status).toBe(200);
    const phoneKey = crypto.getRandomValues(new Uint8Array(32));
    const stranger = await softwareAuthenticator();
    expect(await signIn(stranger, await signInOptions(phoneKey), phoneKey)).toMatchObject({ status: 400, json: { error: { code: 'PASSKEY_UNKNOWN' } } });
    expect(await signIn(stranger, await signInOptions(phoneKey), phoneKey, { credentialId: yubikey.credentialId })).toMatchObject({ status: 400, json: { error: { code: 'INVALID_DEVICE_INVITE' } } });
    expect(await signIn(yubikey, await signInOptions(phoneKey), crypto.getRandomValues(new Uint8Array(32)))).toMatchObject({ status: 400, json: { error: { code: 'INVALID_DEVICE_INVITE' } } });
    expect(await signIn(yubikey, await signInOptions(phoneKey), phoneKey, { ceremony: { origin: 'https://evil.example' } })).toMatchObject({ status: 400, json: { error: { code: 'INVALID_DEVICE_INVITE' } } });
    const options = await signInOptions(phoneKey);
    expect(await signIn(yubikey, options, phoneKey, { invite: { ...options.invite, capabilities: ['rpc.read'] } })).toMatchObject({ status: 400, json: { error: { code: 'INVALID_PASSKEY_SIGN_IN' } } });
    expect(await signIn(yubikey, await signInOptions(phoneKey), phoneKey)).toMatchObject({ status: 200 });
  });

  it('stops a revoked passkey from signing in, while browsers it already certified keep working', async () => {
    const laptop = await browser();
    const yubikey = await softwareAuthenticator();
    expect((await enroll(laptop, yubikey)).status).toBe(200);
    const phoneKey = crypto.getRandomValues(new Uint8Array(32));
    const phone = await signIn(yubikey, await signInOptions(phoneKey), phoneKey);
    const phoneId = z.object({ deviceId: z.string() }).parse(phone.json.value).deviceId;
    expect((await post(laptop, 'revoke', { credentialId: yubikey.credentialId }, await passkeyProof(laptop, yubikey, { purpose: 'passkey.revoke', targets: [yubikey.credentialId] }))).status).toBe(200);
    const tabletKey = crypto.getRandomValues(new Uint8Array(32));
    expect(await signIn(yubikey, await signInOptions(tabletKey), tabletKey)).toMatchObject({ status: 400, json: { error: { code: 'PASSKEY_UNKNOWN' } } });
    expect((await post({ deviceId: phoneId, key: phoneKey }, 'list', {})).status).toBe(200);
  });

  it('records the principal a passkey was registered for, and admits the browsers it signs in for that principal, a passkey from before principals for the owner', async () => {
    const laptop = await browser();
    const yubikey = await softwareAuthenticator();
    expect((await enroll(laptop, yubikey)).status).toBe(200);
    const member = `principal-${crypto.randomUUID()}`;
    const rows = () => runInDurableObject(vault(), (_instance: CredentialVaultDO, state) => ({
      passkey: state.storage.sql.exec<{ principal_id: string | null }>('SELECT principal_id FROM passkeys WHERE credential_id = ?', yubikey.credentialId).one().principal_id,
      devices: state.storage.sql.exec<{ device_id: string; principal_id: string }>('SELECT device_id, principal_id FROM device_principal').toArray(),
    }));
    const setPrincipal = (principalId: string | null) => runInDurableObject(vault(), (_instance: CredentialVaultDO, state) => {
      state.storage.sql.exec("INSERT OR IGNORE INTO principals(principal_id, kind, display_name, created_at) VALUES (?, 'person', 'Member', ?)", member, Date.now());
      state.storage.sql.exec('UPDATE passkeys SET principal_id = ?', principalId);
    });
    const signedIn = async () => {
      const key = crypto.getRandomValues(new Uint8Array(32));
      return z.object({ deviceId: z.string() }).parse((await signIn(yubikey, await signInOptions(key), key)).json.value).deviceId;
    };
    expect((await rows()).passkey).toBe(env.ACCOUNT_ID);
    await signedIn();
    await setPrincipal(null);
    await signedIn();
    expect((await rows()).devices).toEqual([]);
    await setPrincipal(member);
    const memberDevice = await signedIn();
    expect((await rows()).devices).toEqual([{ device_id: memberDevice, principal_id: member }]);
  });

  it('lets a person who joined by invitation enroll their first passkey and sign in with it, so revoking the inviter\'s browser leaves them signed in', async () => {
    const laptop = await browser();
    expect((await enroll(laptop, await softwareAuthenticator())).status).toBe(200);
    const admin = await browser();
    await actAs(admin.deviceId, 'p-admin-ledger', 'admin');
    await vault().addAllowedDomain({ domain: 'studio.crumbco.example', actor: env.ACCOUNT_ID });
    const issuedAt = Date.now();
    const invite = signDeviceInvite({
      version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: [...BROWSER_GRANT_CAPABILITIES], canDelegate: true,
      issuedAt, expiresAt: issuedAt + TEAM_INVITE_TTL_MS, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL,
    }, admin.key, { kind: 'device', deviceId: admin.deviceId });
    const view = await challenge(admin, 'team.invite.create', [invite.invite.inviteId]);
    if (!view.required) throw new Error('Step-up expected');
    const stepUp = encodeStepUpProof({ challengeId: view.challengeId, proof: { kind: 'root', signature: credentialProtocolBase64.encode(ed25519.sign(passkeyChallengePayload(view.payload), rootKey)) } });
    const created = await vault().createTeamInvite({ invite, email: 'ada@studio.crumbco.example', accountRole: 'member', projects: [], actor: { principalId: 'p-admin-ledger', deviceId: admin.deviceId, stepUp } });
    if (created.status !== 'ok') throw new Error(created.error.message);
    const { principalId } = created.value;
    // The link admits a first browser, whose grant rests on the inviter's.
    const firstKey = crypto.getRandomValues(new Uint8Array(32));
    const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(firstKey)), label: 'Laptop', boundAt: Date.now(), signingPrivateKey: firstKey });
    expect((await SELF.fetch(new URL('/v1/devices/enroll', env.ACCOUNT_URL), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite, binding }) })).status).toBe(200);
    const first = { deviceId: binding.deviceId, key: firstKey };
    // Their first passkey needs no step-up, though the account has the Owner's.
    const adaKey = await softwareAuthenticator();
    expect(await enroll(first, adaKey)).toMatchObject({ status: 200, json: { value: { credentialId: adaKey.credentialId } } });
    // Signing in with it admits a browser on the passkey alone.
    const phoneKey = crypto.getRandomValues(new Uint8Array(32));
    const signedIn = await signIn(adaKey, await signInOptions(phoneKey), phoneKey);
    expect(signedIn.status).toBe(200);
    const phone = { deviceId: z.object({ deviceId: z.string() }).parse(signedIn.json.value).deviceId, key: phoneKey };
    expect((await vault().listDeviceGrants()).find((record) => record.binding.deviceId === phone.deviceId)?.invite.issuer).toMatchObject({ kind: 'passkey', credentialId: adaKey.credentialId });
    expect(await runInDurableObject(vault(), (_instance: CredentialVaultDO, state) => state.storage.sql
      .exec<{ principal_id: string }>('SELECT principal_id FROM device_principal WHERE device_id = ?', phone.deviceId).one().principal_id)).toBe(principalId);
    // The inviter's browser is revoked: the first browser goes with it, the passkey's stays signed in as the person.
    expect(await vault().revokeDeviceGrant(admin.deviceId)).toMatchObject({ status: 'ok' });
    invalidateDeviceAuthority();
    expect(await post(first, 'list', {})).toMatchObject({ status: 403, json: { error: { code: 'RPC_DEVICE_UNKNOWN' } } });
    expect(await post(phone, 'list', {})).toMatchObject({ status: 200, json: { value: { passkeys: [{ credentialId: adaKey.credentialId }] } } });
  });
});

describe('browser invitation principals', () => {
  it('records the principal an invitation is created for, and admits its browser for that principal, an invitation from before principals for the owner', async () => {
    const laptop = await browser();
    const member = `principal-${crypto.randomUUID()}`;
    const redeem = async (principalId: string | null | 'stored') => {
      const key = crypto.getRandomValues(new Uint8Array(32));
      const invite = signDeviceInvite({
        version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: [...BROWSER_GRANT_CAPABILITIES], canDelegate: true,
        issuedAt: Date.now(), expiresAt: Date.now() + 300_000, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL,
      }, laptop.key, { kind: 'device', deviceId: laptop.deviceId });
      const path = '/v1/devices/browser-invitations/create';
      const body = new TextEncoder().encode(JSON.stringify({ userId: env.ACCOUNT_ID, invite }));
      const headers = { 'content-type': 'application/json', 'x-gitspace-user': env.ACCOUNT_ID, 'x-gitspace-device': signRpcRequest({ deviceId: laptop.deviceId, signingPrivateKey: laptop.key, method: 'POST', path, body }) };
      expect(answerSchema.parse(await (await SELF.fetch(new URL(path, env.ACCOUNT_URL), { method: 'POST', headers, body })).json())).toMatchObject({ status: 'ok' });
      const stored = await runInDurableObject(vault(), (_instance: CredentialVaultDO, state) => {
        const row = state.storage.sql.exec<{ principal_id: string | null }>('SELECT principal_id FROM browser_invitations WHERE invite_id = ?', invite.invite.inviteId).one();
        state.storage.sql.exec("INSERT OR IGNORE INTO principals(principal_id, kind, display_name, created_at) VALUES (?, 'person', 'Member', ?)", member, Date.now());
        if (principalId !== 'stored') state.storage.sql.exec('UPDATE browser_invitations SET principal_id = ? WHERE invite_id = ?', principalId, invite.invite.inviteId);
        return row.principal_id;
      });
      const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Phone', boundAt: Date.now(), signingPrivateKey: key });
      expect(await vault().enrollDevice({ invite, binding })).toMatchObject({ status: 'ok' });
      return { stored, deviceId: binding.deviceId };
    };
    const devices = () => runInDurableObject(vault(), (_instance: CredentialVaultDO, state) => state.storage.sql.exec<{ device_id: string; principal_id: string }>('SELECT device_id, principal_id FROM device_principal').toArray());
    expect((await redeem('stored')).stored).toBe(env.ACCOUNT_ID);
    await redeem(null);
    expect(await devices()).toEqual([]);
    const { deviceId } = await redeem(member);
    expect(await devices()).toEqual([{ device_id: deviceId, principal_id: member }]);
  });
});

describe('passkeys per principal', () => {
  /** A browser acting as a new principal with `accountRole`. Nothing in production creates one yet: the test inserts the rows. */
  async function person(accountRole: 'admin' | 'member') {
    const signedIn = await browser();
    const principalId = `principal-${crypto.randomUUID()}`;
    await runInDurableObject(vault(), (_instance: CredentialVaultDO, state) => {
      state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status) VALUES (?, 'person', 'Ledger Northwind', ?, ?, 'active')", principalId, Date.now(), accountRole);
      state.storage.sql.exec('INSERT INTO device_principal(device_id, principal_id) VALUES (?, ?)', signedIn.deviceId, principalId);
    });
    return { ...signedIn, principalId };
  }
  const ids = (credentials: { id: string }[]) => credentials.map((credential) => credential.id);
  const open: StepUpAction = { purpose: 'secure-input.open', targets: ['a'] };

  it('lets the owner step up with a passkey registered before principals', async () => {
    const laptop = await browser();
    const yubikey = await softwareAuthenticator();
    expect((await enroll(laptop, yubikey)).status).toBe(200);
    await runInDurableObject(vault(), (_instance: CredentialVaultDO, state) => { state.storage.sql.exec('UPDATE passkeys SET principal_id = NULL'); });
    const view = await challenge(laptop, open.purpose, open.targets);
    if (!view.required) throw new Error('Step-up expected');
    expect(ids(view.allowCredentials)).toEqual([yubikey.credentialId]);
    expect(await consumeStepUp(laptop.deviceId, open, await passkeyProof(laptop, yubikey, open))).toEqual({ method: 'passkey', credentialId: yubikey.credentialId });
    expect(await consumeStepUp(laptop.deviceId, { purpose: 'passkey.enroll', targets: ['x'] }, null)).toBe('STEP_UP_REQUIRED');
  });

  it('enrolls a principal\'s first passkey without a step-up while the account has others, and answers only that principal\'s challenges', async () => {
    const laptop = await browser();
    const ownerKey = await softwareAuthenticator();
    expect((await enroll(laptop, ownerKey)).status).toBe(200);
    const admin = await person('admin');
    const member = await person('member');
    const adminKey = await softwareAuthenticator();
    const memberKey = await softwareAuthenticator();
    expect(await enroll(admin, adminKey)).toMatchObject({ status: 200, json: { value: { credentialId: adminKey.credentialId } } });
    expect(await enroll(member, memberKey)).toMatchObject({ status: 200 });
    // The second passkey of a principal needs that principal's step-up; another principal's passkey cannot give it.
    const spare = await softwareAuthenticator();
    expect(await enroll(member, spare)).toMatchObject({ status: 403, json: { error: { code: 'STEP_UP_REQUIRED' } } });
    expect(await enroll(member, spare, { stepUp: (challengeId) => passkeyProof(member, ownerKey, { purpose: 'passkey.enroll', targets: [challengeId] }) })).toMatchObject({ status: 403, json: { error: { code: 'STEP_UP_INVALID' } } });
    expect(await enroll(member, spare, { stepUp: (challengeId) => passkeyProof(member, memberKey, { purpose: 'passkey.enroll', targets: [challengeId] }) })).toMatchObject({ status: 200 });
    // A Member's passkey cannot answer an Admin's challenge, nor the owner's.
    expect(await consumeStepUp(admin.deviceId, open, await passkeyProof(admin, memberKey, open))).toBe('STEP_UP_INVALID');
    expect(await consumeStepUp(laptop.deviceId, open, await passkeyProof(laptop, memberKey, open))).toBe('STEP_UP_INVALID');
    expect(await consumeStepUp(admin.deviceId, open, await passkeyProof(admin, adminKey, open))).toEqual({ method: 'passkey', credentialId: adminKey.credentialId });
    // Each principal is offered, lists and may revoke only its own passkeys.
    const adminStepUp = await challenge(admin, open.purpose, open.targets);
    if (!adminStepUp.required) throw new Error('Step-up expected');
    expect(ids(adminStepUp.allowCredentials)).toEqual([adminKey.credentialId]);
    const ownerStepUp = await challenge(laptop, open.purpose, open.targets);
    if (!ownerStepUp.required) throw new Error('Step-up expected');
    expect(ids(ownerStepUp.allowCredentials)).toEqual([ownerKey.credentialId]);
    expect((await post(member, 'list', {})).json.value).toMatchObject({ passkeys: [{ credentialId: memberKey.credentialId }, { credentialId: spare.credentialId }] });
    expect(await post(member, 'revoke', { credentialId: ownerKey.credentialId }, await passkeyProof(member, memberKey, { purpose: 'passkey.revoke', targets: [ownerKey.credentialId] }))).toMatchObject({ json: { error: { code: 'PASSKEY_NOT_FOUND' } } });
  });

  it('excludes only the principal\'s own passkeys from a registration, under the principal\'s user handle', async () => {
    const laptop = await browser();
    const ownerKey = await softwareAuthenticator();
    expect((await enroll(laptop, ownerKey)).status).toBe(200);
    const member = await person('member');
    const memberKey = await softwareAuthenticator();
    const first = await challenge(member, 'passkey.register', []);
    expect(first).toMatchObject({ required: true, allowCredentials: [], registration: { user: { id: encodeBase64Url(new TextEncoder().encode(member.principalId)) }, excludeCredentials: [] } });
    expect((await enroll(member, memberKey)).status).toBe(200);
    const memberRegistration = await challenge(member, 'passkey.register', []);
    if (!memberRegistration.required || !memberRegistration.registration) throw new Error('Registration expected');
    expect(ids(memberRegistration.registration.excludeCredentials)).toEqual([memberKey.credentialId]);
    const ownerRegistration = await challenge(laptop, 'passkey.register', []);
    if (!ownerRegistration.required || !ownerRegistration.registration) throw new Error('Registration expected');
    expect(ownerRegistration.registration.user.id).toBe(encodeBase64Url(new TextEncoder().encode(env.ACCOUNT_ID)));
    expect(ids(ownerRegistration.registration.excludeCredentials)).toEqual([ownerKey.credentialId]);
  });

  it('refuses every request from a removed principal\'s browser, even one whose grant was not revoked', async () => {
    await browser();
    const member = await person('member');
    expect((await post(member, 'list', {})).status).toBe(200);
    // `people.remove` also revokes the person's devices; a browser it missed is refused by its principal alone.
    await runInDurableObject(vault(), (_instance: CredentialVaultDO, state) => {
      state.storage.sql.exec("UPDATE principals SET status = 'removed' WHERE principal_id = ?", member.principalId);
    });
    expect(await post(member, 'list', {})).toMatchObject({ json: { error: { code: 'PRINCIPAL_REMOVED' } } });
  });
});

describe('passkey audit rows', () => {
  it('logs each enroll and revoke with its actor and the step-up it took, and a presented step-up that failed', async () => {
    const laptop = await browser();
    const yubikey = await softwareAuthenticator();
    const phone = await softwareAuthenticator();
    expect((await enroll(laptop, yubikey)).status).toBe(200);
    expect((await enroll(laptop, phone, { stepUp: (challengeId) => passkeyProof(laptop, yubikey, { purpose: 'passkey.enroll', targets: [challengeId] }) })).status).toBe(200);
    const revoke: StepUpAction = { purpose: 'passkey.revoke', targets: [yubikey.credentialId] };
    // Asking without a proof is the ceremony's first step, not an attempt; a proof for another action is.
    expect(await post(laptop, 'revoke', { credentialId: yubikey.credentialId })).toMatchObject({ status: 403 });
    expect(await post(laptop, 'revoke', { credentialId: yubikey.credentialId }, await passkeyProof(laptop, phone, { purpose: 'passkey.revoke', targets: [phone.credentialId] }))).toMatchObject({ status: 403 });
    expect(await post(laptop, 'revoke', { credentialId: yubikey.credentialId }, await passkeyProof(laptop, phone, revoke))).toMatchObject({ status: 200 });
    const owner = env.ACCOUNT_ID;
    expect(await auditOutbox()).toEqual([
      { action: 'passkey.enroll', actor: owner, subject: owner, detail: { credentialId: yubikey.credentialId, label: 'YubiKey' }, confirmedWith: 'bootstrap' },
      { action: 'passkey.enroll', actor: owner, subject: owner, detail: { credentialId: phone.credentialId, label: 'YubiKey' }, confirmedWith: yubikey.credentialId },
      { action: 'step-up.failed', actor: owner, subject: owner, detail: { purpose: 'passkey.revoke', targets: [yubikey.credentialId], code: 'STEP_UP_INVALID' }, confirmedWith: null },
      { action: 'passkey.revoke', actor: owner, subject: owner, detail: { credentialId: yubikey.credentialId, label: 'YubiKey' }, confirmedWith: phone.credentialId },
    ]);
  });
});
