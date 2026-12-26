// Who may make a sign-in link after somebody's last passkey ended, who is told of one, and whose act the audit log says the
// browser it signs in is. How a link is made, opened and ended is in leaving.test.ts.
import { ed25519 } from '@noble/curves/ed25519.js';
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { BROWSER_GRANT_CAPABILITIES, createDeviceBinding, credentialProtocolBase64, encodeDeviceInviteToken, signDeviceInvite, type SignedDeviceInvite } from '@gitspace/protocol';
import { SIGN_IN_LINK_TTL_MS, SIGN_IN_LINK_WAIT_MS } from '@gitspace/protocol/people-contract';
import type { AccountRole } from '@gitspace/protocol/teams';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { softwareAuthenticator, type SoftwareAuthenticator } from '../../protocol/test/software-authenticator.js';
import { CredentialVaultDO } from '../src/application.js';
import { answerSchema, auditOutbox, browser, enrollPasskey, passkeyPost, passkeyProof, vault, type TestBrowser } from './fixtures/passkeys.js';
import { call, value } from './fixtures/rpc-call.js';
import { actAs } from './principals.js';

afterEach(() => vi.restoreAllMocks());

/** Somebody signed in on a browser, with a passkey of their own. */
type Person = TestBrowser & { principalId: string; passkey: SoftwareAuthenticator };

/** The team's first Owner (no `name`), or a new person `name` with `accountRole`, whose role is as old as the team. */
async function person(accountRole: AccountRole, name?: string): Promise<Person> {
  const from = await browser();
  await env.USER_SETTINGS.getByName(env.ACCOUNT_ID).setHandle('bootstrap', 0, env.TENANT_ID);
  const principalId = name === undefined ? env.ACCOUNT_ID : `p-${name.toLowerCase()}`;
  if (name !== undefined) {
    await actAs(from.deviceId, principalId, 'member');
    await vault().setPersonName(principalId, name);
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec('UPDATE principals SET account_role = ? WHERE principal_id = ?', accountRole, principalId); });
  }
  const passkey = await softwareAuthenticator(-8);
  expect((await enrollPasskey(from, passkey)).status).toBe(200);
  return { ...from, principalId, passkey };
}

/** A link of `from`'s browser, lasting a day. */
function signed(from: TestBrowser): SignedDeviceInvite {
  const issuedAt = Date.now();
  return signDeviceInvite({
    version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: [...BROWSER_GRANT_CAPABILITIES],
    canDelegate: true, issuedAt, expiresAt: issuedAt + SIGN_IN_LINK_TTL_MS, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL,
  }, from.key, { kind: 'device', deviceId: from.deviceId });
}
/** A sign-in link for `principalId`, confirmed with the maker's own passkey, or with the recovery key. */
async function make(from: Person, principalId: string, confirmedWith: 'passkey' | 'recovery key' = 'passkey') {
  const invite = signed(from);
  const answered = await call(from, 'people.signInLink', { principalId, invite: encodeDeviceInviteToken(invite) }, confirmedWith === 'passkey' ? from.passkey : true);
  return { ...answered, invite };
}
/** A new browser opening the link. */
async function open(invite: SignedDeviceInvite): Promise<TestBrowser> {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'New laptop', boundAt: Date.now(), signingPrivateKey: key });
  const response = await SELF.fetch(new URL('/v1/devices/enroll', env.ACCOUNT_URL), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite, binding }) });
  expect(answerSchema.parse(await response.json()).status).toBe('ok');
  return { deviceId: binding.deviceId, key };
}

const nothing: Record<'devices' | 'passkeys' | 'mcpClients' | 'machines' | 'chromes', string[]> = { devices: [], passkeys: [], mcpClients: [], machines: [], chromes: [] };
/** `by` says that `whose` lost the device their passkey was on. */
const cutOff = async (by: Person, whose: Person) => expect(await call(by, 'people.cutOff', { principalId: whose.principalId, ...nothing, passkeys: [whose.passkey.credentialId] }, by.passkey)).toMatchObject({ ok: true, value: { passkeysLeft: 0 } });
const revoke = async (by: Person, whose: Person) => expect((await call(by, 'people.revoke', { principalId: whose.principalId, kind: 'passkey', id: whose.passkey.credentialId }, by.passkey)).ok).toBe(true);
const Wait = z.object({ signInLinkWait: z.object({ until: z.string(), endedBy: z.object({ name: z.string() }).nullable(), owners: z.array(z.object({ name: z.string() })) }).nullable() });
/** Who ended the last passkey of `whose`, and which Owners may make them a link now; null when nothing waits. */
const waits = async (from: TestBrowser, whose: Person) => {
  const { signInLinkWait } = Wait.parse(await value(from, 'people.connections', { principalId: whose.principalId, signInLink: true }));
  return signInLinkWait && { endedBy: signInLinkWait.endedBy?.name ?? null, owners: signInLinkWait.owners.map((owner) => owner.name) };
};

describe('a sign-in link after an Owner ended somebody’s last passkey', () => {
  it.each(['member', 'admin', 'owner'] as const)('of a person who is %s: takes another Owner, the recovery key, or three days', async (accountRole) => {
    const [owner, ines, theo] = [await person('owner'), await person('owner', 'Ines'), await person(accountRole, 'Theo')];
    const endedAt = Date.now();
    await cutOff(owner, theo);
    const refused = await make(owner, theo.principalId);
    expect(refused.ok).toBe(false);
    expect(refused.text).toContain('You ended Theo’s last passkey');
    expect(refused.text).toContain('Ines, another Owner, can make it');
    expect((await auditOutbox()).filter((row) => row.action === 'sign-in-link.create')).toEqual([]);

    const theirs = await make(ines, theo.principalId);
    expect(theirs.ok).toBe(true);
    expect(z.object({ person: z.object({ principalId: z.string() }) }).parse(await value(await open(theirs.invite), 'people.get', { principalId: theo.principalId })).person.principalId).toBe(theo.principalId);
    expect((await make(owner, theo.principalId, 'recovery key')).ok).toBe(true);
    expect((await make(owner, theo.principalId)).ok).toBe(false);

    const clock = vi.spyOn(Date, 'now').mockReturnValue(endedAt + SIGN_IN_LINK_WAIT_MS - 60_000);
    expect((await make(owner, theo.principalId)).ok).toBe(false);
    clock.mockReturnValue(endedAt + SIGN_IN_LINK_WAIT_MS + 60_000);
    expect((await make(owner, theo.principalId)).ok).toBe(true);
    expect(await waits(owner, theo)).toBeNull();
  });

  it('waits however it ended and whatever changes about the person meanwhile', async () => {
    const [owner, theo, sam] = [await person('owner'), await person('member', 'Theo'), await person('member', 'Sam')];
    await revoke(owner, theo);
    for (const accountRole of ['admin', 'member']) expect((await call(owner, 'people.setAccountRole', { principalId: theo.principalId, accountRole }, owner.passkey)).ok).toBe(true);
    expect((await call(owner, 'people.revoke', { principalId: theo.principalId, kind: 'device', id: theo.deviceId }, owner.passkey)).ok).toBe(true);
    expect((await make(owner, theo.principalId)).text).toContain('You ended Theo’s last passkey');

    // Taken off the team, and back on it.
    await value(owner, 'people.remove', { principalId: sam.principalId });
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec("UPDATE principals SET status = 'active' WHERE principal_id = ?", sam.principalId); });
    expect((await make(owner, sam.principalId)).text).toContain('You ended Sam’s last passkey');
  });

  it('waits for nobody when the person ended it themself, or never had one', async () => {
    const [owner, theo, sam, mina] = [await person('owner'), await person('member', 'Theo'), await person('member', 'Sam'), await browser()];
    await cutOff(theo, theo);
    const credentialId = sam.passkey.credentialId;
    expect((await passkeyPost(sam, 'revoke', { credentialId }, await passkeyProof(sam, sam.passkey, { purpose: 'passkey.revoke', targets: [credentialId] }))).status).toBe(200);
    await actAs(mina.deviceId, 'p-mina', 'member');
    for (const whose of [theo, sam]) expect(await waits(owner, whose)).toBeNull();
    for (const principalId of [theo.principalId, sam.principalId, 'p-mina']) expect((await make(owner, principalId)).ok, principalId).toBe(true);
  });

  it('counts as another Owner only somebody who has been one for three days, after somebody whose role is as old', async () => {
    const [owner, mina, maya, theo, sam] = [await person('owner'), await person('member', 'Mina'), await person('member', 'Maya'), await person('member', 'Theo'), await person('member', 'Sam')];
    await cutOff(owner, theo);
    expect((await call(owner, 'people.setAccountRole', { principalId: mina.principalId, accountRole: 'owner' }, owner.passkey)).ok).toBe(true);
    // Ines joins as an Owner a moment later.
    await value(owner, 'team.domains.add', { domain: 'crumbco.example' });
    const invite = signed(owner);
    const sent = z.object({ invite: z.object({ principalId: z.string() }) }).parse(await value(owner, 'invites.create', { email: 'ines@crumbco.example', accountRole: 'owner', projects: [], invite: encodeDeviceInviteToken(invite) }));
    const ines: Person = { ...await open(invite), principalId: sent.invite.principalId, passkey: await softwareAuthenticator(-8) };
    expect((await enrollPasskey(ines, ines.passkey)).status).toBe(200);
    for (const newOwner of [mina, ines]) expect((await make(newOwner, theo.principalId)).text).toContain('ended Theo’s last passkey');
    expect((await waits(mina, theo))?.owners).toEqual([]);
    // Maya was made an Admin a moment ago, and ends Sam's.
    expect((await call(owner, 'people.setAccountRole', { principalId: maya.principalId, accountRole: 'admin' }, owner.passkey)).ok).toBe(true);
    await cutOff(maya, sam);
    expect((await make(owner, sam.principalId)).text).toContain('Maya ended Sam’s last passkey');
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec('UPDATE principals SET role_since = role_since - ?', SIGN_IN_LINK_WAIT_MS); });
    expect((await waits(owner, sam))?.owners).toHaveLength(3);
    expect((await make(owner, sam.principalId)).ok).toBe(true);
    expect((await make(mina, theo.principalId)).ok).toBe(true);
  });

  it('is read with the person’s connections, only by a page that asks', async () => {
    const [owner, theo] = [await person('owner'), await person('member', 'Theo')];
    await vault().setPersonName(owner.principalId, 'Maya');
    expect(await waits(owner, theo)).toBeNull();
    await person('owner', 'Ines');
    await cutOff(owner, theo);
    expect(await waits(owner, theo)).toEqual({ endedBy: 'Maya', owners: ['Ines'] });
    expect(await value(owner, 'people.connections', { principalId: theo.principalId })).not.toHaveProperty('signInLinkWait');
  });
});

describe('who hears of a sign-in link', () => {
  const Notices = z.array(z.object({ id: z.number(), kind: z.string(), actor: z.string(), yours: z.boolean().optional(), browser: z.string().optional() }).loose());
  const linkNotices = async (from: TestBrowser, path: 'people.notices' | 'needsYou.list', input: object = { signInLinks: true }) => {
    const answered = await value(from, path, input);
    return Notices.parse(path === 'people.notices' ? answered : z.object({ notices: z.unknown() }).parse(answered).notices).filter(({ kind }) => kind.startsWith('sign-in-link.'));
  };

  it('tells every Owner and the person when one is made and used, and records the browser it signs in as its maker’s act', async () => {
    const [owner, ines, maya, theo] = [await person('owner'), await person('owner', 'Ines'), await person('admin', 'Maya'), await person('member', 'Theo')];
    await cutOff(owner, theo);
    const { invite } = await make(ines, theo.principalId);
    expect((await linkNotices(owner, 'needsYou.list')).map(({ kind, actor }) => [kind, actor])).toEqual([['sign-in-link.made', 'Ines']]);
    const opened = await open(invite);
    for (const [reader, yours] of [[owner, false], [ines, false], [opened, true]] as const) {
      expect((await linkNotices(reader, 'people.notices')).map((notice) => [notice.kind, notice.actor, notice.yours, notice.browser])).toEqual([['sign-in-link.used', 'Ines', yours, 'New laptop'], ['sign-in-link.made', 'Ines', yours, undefined]]);
    }
    expect(await linkNotices(maya, 'people.notices')).toEqual([]);
    // A page of an earlier release doesn't ask, and gets the kinds it can read.
    for (const path of ['people.notices', 'needsYou.list'] as const) expect(await linkNotices(opened, path, {})).toEqual([]);
    const [used] = await linkNotices(owner, 'needsYou.list');
    expect(await value(owner, 'needsYou.clear', { noticeIds: [used?.id] })).toEqual({ cleared: 1 });
    expect((await linkNotices(owner, 'needsYou.list')).map(({ kind }) => kind)).toEqual(['sign-in-link.made']);

    expect((await auditOutbox()).filter((row) => row.action === 'device.join')).toMatchObject([
      { actor: ines.principalId, subject: theo.principalId, detail: { deviceId: opened.deviceId, label: 'New laptop', signInLink: invite.invite.inviteId } },
    ]);
  });
});

it('opens a vault of the release before, and waits after a passkey ended without a record of by whom', async () => {
  const [owner, theo] = [await person('owner'), await person('member', 'Theo')];
  await cutOff(owner, theo);
  await runInDurableObject(vault(), async (_instance, state) => {
    state.storage.sql.exec('ALTER TABLE passkeys DROP COLUMN ended_by_principal');
    state.storage.sql.exec('ALTER TABLE principals DROP COLUMN role_since');
    new CredentialVaultDO(state, env);
    await state.blockConcurrencyWhile(async () => {});
  });
  expect(await waits(owner, theo)).toEqual({ endedBy: null, owners: [] });
  expect((await make(owner, theo.principalId)).text).toContain('Theo’s last passkey was ended');
  expect((await make(owner, theo.principalId, 'recovery key')).ok).toBe(true);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + SIGN_IN_LINK_WAIT_MS);
  expect((await make(owner, theo.principalId)).ok).toBe(true);
});
