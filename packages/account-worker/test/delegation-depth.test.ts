// A browser rests on the one that let it in, and that on the one before, at most `MAX_DELEGATION_DEPTH` in a line. What
// would only make a browser past the end is refused when it is made: a passkey, a browser invitation, a team invitation and
// a sign-in link.
import { ed25519 } from '@noble/curves/ed25519.js';
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import {
  BROWSER_GRANT_CAPABILITIES, createDeviceBinding, credentialProtocolBase64, decodeBase64Url, encodeDeviceInviteToken, MAX_DELEGATION_DEPTH, signDeviceInvite, signRpcRequest,
  type DeviceGrantRecord, type SignedDeviceInvite,
} from '@gitspace/protocol';
import { passkeySignInOptionsSchema } from '@gitspace/protocol/passkey-access';
import { expect, it } from 'vitest';
import { softwareAuthenticator } from '../../protocol/test/software-authenticator.js';
import { answerSchema, browser, enrollPasskey, passkeyPost, RP, vault, type TestBrowser } from './fixtures/passkeys.js';
import { call } from './fixtures/rpc-call.js';
import { actAs } from './principals.js';

/** A link of `from`'s browser, lasting five minutes. */
function signed(from: TestBrowser): SignedDeviceInvite {
  const issuedAt = Date.now();
  return signDeviceInvite({
    version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: [...BROWSER_GRANT_CAPABILITIES],
    canDelegate: true, issuedAt, expiresAt: issuedAt + 300_000, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL,
  }, from.key, { kind: 'device', deviceId: from.deviceId });
}
/** The Owner's browsers, each let in by the one before; `line[n - 1]` rests on a line of `n`, itself included. */
async function lineOf(length: number): Promise<TestBrowser[]> {
  let last = await browser();
  const line = [last];
  await env.USER_SETTINGS.getByName(env.ACCOUNT_ID).setHandle('bootstrap', 0, env.TENANT_ID);
  const records: DeviceGrantRecord[] = [];
  while (line.length < length) {
    const invite = signed(last), key = crypto.getRandomValues(new Uint8Array(32));
    const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: `Browser ${line.length + 1}`, boundAt: Date.now(), signingPrivateKey: key });
    records.push({ invite, binding, generation: 1, revokedAt: null });
    last = { deviceId: binding.deviceId, key };
    line.push(last);
  }
  await runInDurableObject(vault(), (_instance, state) => {
    for (const record of records) state.storage.sql.exec("INSERT INTO device_grants(device_id, invite_id, kind, record_json, generation, revoked_at, updated_at) VALUES (?, ?, 'browser', ?, 1, NULL, ?)", record.binding.deviceId, record.invite.invite.inviteId, JSON.stringify(record), new Date().toISOString());
  });
  return line;
}
const at = (line: readonly TestBrowser[], length: number): TestBrowser => {
  const found = line[length - 1];
  if (!found) throw new Error(`No browser rests on ${length}`);
  return found;
};

it('refuses to add a passkey where it could never sign in, before the authenticator makes one, and adds it one browser earlier', async () => {
  const line = await lineOf(MAX_DELEGATION_DEPTH);
  const last = at(line, MAX_DELEGATION_DEPTH);
  expect((await passkeyPost(last, 'list', {})).status).toBe(200);
  const refused = await passkeyPost(last, 'challenge', { purpose: 'passkey.register', targets: [] });
  expect(refused).toMatchObject({ status: 403, json: { error: { code: 'SIGN_IN_LINE_FULL' } } });
  expect(refused.json.error?.message).toContain('Add it in a browser you signed in earlier');

  const passkey = await softwareAuthenticator();
  expect((await enrollPasskey(at(line, MAX_DELEGATION_DEPTH - 1), passkey)).status).toBe(200);
  // The browser it signs in is the last one there can be.
  const key = crypto.getRandomValues(new Uint8Array(32));
  const send = async (operation: string, body: object) => answerSchema.parse(await (await SELF.fetch(new URL(`/v1/passkeys/sign-in/${operation}`, env.ACCOUNT_URL), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json());
  const options = passkeySignInOptionsSchema.parse((await send('options', { deviceSigningPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)) })).value);
  const assertion = await passkey.assert({ challenge: decodeBase64Url(options.challenge), ...RP });
  const binding = createDeviceBinding({ inviteId: options.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Phone', boundAt: Date.now(), signingPrivateKey: key });
  expect((await send('complete', { invite: options.invite, ticket: options.ticket, credentialId: passkey.credentialId, assertion, binding })).status).toBe('ok');
  expect(await passkeyPost({ deviceId: binding.deviceId, key }, 'challenge', { purpose: 'passkey.register', targets: [] })).toMatchObject({ json: { error: { code: 'SIGN_IN_LINE_FULL' } } });
});

it('refuses an invitation whose browser would be past the end, and one for a person whose passkey would be', async () => {
  const line = await lineOf(MAX_DELEGATION_DEPTH);
  const invite = async (from: TestBrowser) => {
    const path = '/v1/devices/browser-invitations/create';
    const body = new TextEncoder().encode(JSON.stringify({ userId: env.ACCOUNT_ID, invite: signed(from) }));
    const headers = { 'content-type': 'application/json', 'x-gitspace-user': env.ACCOUNT_ID, 'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path, body }) };
    return answerSchema.parse(await (await SELF.fetch(new URL(path, env.ACCOUNT_URL), { method: 'POST', headers, body })).json());
  };
  expect(await invite(at(line, MAX_DELEGATION_DEPTH))).toMatchObject({ error: { code: 'SIGN_IN_LINE_FULL' } });
  expect(await invite(at(line, MAX_DELEGATION_DEPTH - 1))).toMatchObject({ status: 'ok' });

  // Somebody else's first browser adds their passkey, whose browser comes one later.
  await actAs((await browser()).deviceId, 'p-theo', 'member');
  await vault().addAllowedDomain({ domain: 'crumbco.example', actor: env.ACCOUNT_ID });
  const link = (from: TestBrowser) => call(from, 'people.signInLink', { principalId: 'p-theo', invite: encodeDeviceInviteToken(signed(from)) });
  const team = (from: TestBrowser) => call(from, 'invites.create', { email: 'ines@crumbco.example', accountRole: 'member', projects: [], invite: encodeDeviceInviteToken(signed(from)) });
  for (const make of [link, team]) {
    expect((await make(at(line, MAX_DELEGATION_DEPTH - 1))).text).toContain('Make it in a browser you signed in earlier');
    expect((await make(at(line, MAX_DELEGATION_DEPTH - 2))).ok).toBe(true);
  }
});
