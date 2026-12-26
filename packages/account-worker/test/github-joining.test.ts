// Joining with GitHub (src/github-joining.ts, github-joiners.ts, join-route.ts) against a stand-in for GitHub: who gets in
// and with what, who doesn't, how GitHub's changes follow, and that nothing is given or taken on an answer GitSpace
// can't be sure of.
import { ed25519 } from '@noble/curves/ed25519.js';
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import { createDeviceBinding, credentialProtocolBase64, decodeBase64Url, passkeyRegistrationPayload } from '@gitspace/protocol';
import { passkeyRegistrationSchema } from '@gitspace/protocol/device-grant';
import { passkeySignInOptionsSchema } from '@gitspace/protocol/passkey-access';
import type { JoinPreview, JoinState, TeamNews } from '@gitspace/protocol/people-contract';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { softwareAuthenticator } from '../../protocol/test/software-authenticator.js';
import { CredentialVaultDO } from '../src/application.js';
import { GitHubAppDO } from '../src/github-app.js';
import { UserProjectIndexDO } from '../src/project-authority.js';
import { GitHubStandIn, INSTALLATION, joinAs, JoiningBrowser } from './fixtures/github-joining.js';
import { answerSchema, auditOutbox, browser, enrollPasskey, RP, vault, type TestBrowser } from './fixtures/passkeys.js';
import { call, value } from './fixtures/rpc-call.js';
import { actAs } from './principals.js';

const github = () => env.GITHUB_APP.getByName(env.ACCOUNT_ID);
const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
const ORGANIZATION = 501;
const [MAYA, THEO, MINA, SAM, INES] = [11, 12, 13, 14, 15];

let hub: GitHubStandIn;
let owner: TestBrowser;
let bakery: string;
let storefront: string;

async function project(name: string, remote: string, ...others: string[]): Promise<string> {
  const id = crypto.randomUUID();
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${id}`);
  const repositories = others.length === 0 ? {} : { repositories: [{ id: 'origin', url: remote, path: 'app', baseBranch: 'main' }, ...others.map((url, at) => ({ id: `other-${at}`, url, path: `other-${at}`, baseBranch: 'main' }))] };
  const created = await authority.bootstrap({ id, name, repositoryReference: remote, baseBranch: 'main', ...repositories, createdBy: 'user' });
  await index().put(await authority.setProjectLifecycle(created.revision, 'active'));
  return id;
}
/** Theo can write to both repositories, Mina only read the bakery's, Sam is in the organization and can use none. */
beforeEach(async () => {
  hub = new GitHubStandIn();
  hub.member(MAYA, 'mayapark', 'Maya Park');
  hub.member(THEO, 'theolind', 'Theo Lind');
  hub.member(MINA, 'minasato', 'Mina Sato');
  hub.member(SAM, 'samode');
  hub.person(INES, 'inesfaro', 'Ines Faro');
  hub.repository('crumbco/bakery', { [THEO]: 'write', [MINA]: 'read' });
  hub.repository('crumbco/storefront', { [THEO]: 'admin' });
  owner = await browser();
  await env.USER_SETTINGS.getByName(env.ACCOUNT_ID).setHandle('bootstrap', 0, env.TENANT_ID);
  bakery = await project('Riverbend Bakery', 'https://github.com/crumbco/bakery.git');
  storefront = await project('Storefront', 'https://github.com/crumbco/storefront.git');
  await hub.install();
});
afterEach(() => vi.restoreAllMocks());

/** The registration GitSpace prepared, signed as the page signs it with `from`'s key. */
async function signedKey(from: TestBrowser): Promise<string | undefined> {
  const { registration: prepared } = z.object({ registration: z.string().nullable() }).parse(await value(from, 'team.join.prepareKey'));
  if (prepared === null) return undefined;
  const registration = passkeyRegistrationSchema.parse(JSON.parse(prepared));
  return JSON.stringify({ registration, signer: { kind: 'device', deviceId: from.deviceId }, signature: credentialProtocolBase64.encode(ed25519.sign(passkeyRegistrationPayload(registration), from.key)) });
}
async function letIn(writers = false): Promise<JoinState> {
  const key = await signedKey(owner);
  return z.custom<JoinState>().parse(await value(owner, 'team.join.set', { organizationId: ORGANIZATION, on: true, writers, ...(key === undefined ? {} : { key }) }));
}
/** The person who joined as `login`, as the team sees them. */
async function joiner(login: string): Promise<PersonView | undefined> {
  return z.custom<PersonView[]>().parse(await value(owner, 'people.list')).find((person) => person.github?.login === login);
}
async function placesOf(principalId: string): Promise<Record<string, string>> {
  const { projects } = z.object({ projects: z.array(z.object({ project: z.string(), roleId: z.string() })) }).parse(await value(owner, 'people.get', { principalId }));
  return Object.fromEntries(projects.map((place) => [place.project, place.roleId]));
}
async function news(from = owner): Promise<[string, string][]> {
  return z.custom<TeamNews[]>().parse(await value(from, 'people.news')).map((row) => [row.kind, row.name]);
}
/** GitSpace's next look at everybody who joined, now. */
async function look(): Promise<void> {
  await runInDurableObject(github(), (_instance, state) => { state.storage.sql.exec('UPDATE github_join_checks SET due_at = 0'); });
  await runInDurableObject(github(), (instance) => instance.alarm());
}
async function joined(id: number, login: string): Promise<{ principalId: string; browser: TestBrowser }> {
  const { answer, browser: theirs } = await joinAs({ id });
  expect(answer.status).toBe('in');
  const person = await joiner(login);
  if (!person) throw new Error(`${login} is not on the team`);
  return { principalId: person.principalId, browser: theirs };
}

describe('joining with GitHub', () => {
  it('is off until an Owner or Admin turns it on with a passkey and a key their browser signed', async () => {
    const member = await browser();
    await actAs(member.deviceId, 'p-ines', 'member');
    expect((await SELF.fetch(new URL('/v1/github-join', env.ACCOUNT_URL))).json()).resolves.toMatchObject({ value: { open: false } });
    expect((await new JoiningBrowser().start()).status).toBe(409);
    expect((await call(member, 'team.join.get')).ok).toBe(false);
    expect((await call(member, 'team.join.set', { organizationId: ORGANIZATION, on: true, writers: false })).ok).toBe(false);
    const key = await signedKey(owner);
    expect((await call(owner, 'team.join.set', { organizationId: ORGANIZATION, on: true, writers: false, key }, false)).ok).toBe(false);
    // Not signed at all, or by a browser other than the one asking.
    expect((await call(owner, 'team.join.set', { organizationId: ORGANIZATION, on: true, writers: false })).text).toContain('has to sign the key');
    const other = await browser();
    expect((await call(other, 'team.join.set', { organizationId: ORGANIZATION, on: true, writers: false, key })).text).toContain('has to sign the key');
    expect(await letIn()).toMatchObject({ organizations: [{ organizationId: ORGANIZATION, login: 'crumbco', state: 'ready', on: true, writers: false, joined: 0 }] });
    expect((await SELF.fetch(new URL('/v1/github-join', env.ACCOUNT_URL))).json()).resolves.toMatchObject({ value: { open: true } });
    expect(await auditOutbox()).toContainEqual(expect.objectContaining({ action: 'github-join.set', actor: env.ACCOUNT_ID, confirmedWith: expect.any(String) }));
  });

  it('stays off for an organization that has not approved the Members permission, and says so', async () => {
    hub.permissions = { metadata: 'read', contents: 'write' };
    await hub.tell('installation', { action: 'new_permissions_accepted' });
    expect(await value(owner, 'team.join.get')).toMatchObject({ organizations: [{ login: 'crumbco', state: 'approval', on: false }] });
    const key = await signedKey(owner);
    expect((await call(owner, 'team.join.set', { organizationId: ORGANIZATION, on: true, writers: false, key })).text).toContain('has not approved');
  });

  it('shows who would get what before it is on, with who lacks a repository and who is on the team already', async () => {
    const other = await project('Oven Ops', 'https://github.com/ovenworks/controller.git');
    const preview = z.custom<JoinPreview>().parse(await value(owner, 'team.join.preview', { organizationId: ORGANIZATION, writers: false }));
    expect(preview).toMatchObject({ people: 2, everywhere: 1 });
    expect(preview.projects.find((entry) => entry.projectId === bakery)).toMatchObject({ project: 'Riverbend Bakery', repositories: ['crumbco/bakery'], people: [{ login: 'theolind', name: 'Theo Lind', roleId: 'contributor' }, { login: 'minasato', roleId: 'viewer' }] });
    expect(preview.projects.map((entry) => entry.projectId)).not.toContain(other);
    expect(z.custom<JoinPreview>().parse(await value(owner, 'team.join.preview', { organizationId: ORGANIZATION, writers: true })).projects.flatMap((entry) => entry.people.map((person) => person.login))).toEqual(['theolind', 'theolind']);
    // An Admin sees the projects they are in, like everywhere else.
    const admin = await browser();
    await actAs(admin.deviceId, 'p-sam', 'admin');
    await index().putProjectMember({ projectId: storefront, principalId: 'p-sam', roleId: 'viewer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    expect(await value(admin, 'team.join.preview', { organizationId: ORGANIZATION, writers: false })).toMatchObject({ projects: [{ project: 'Storefront' }], elsewhere: [{ project: 'Riverbend Bakery', people: 2 }] });
  });

  it('gives each their projects: Contributor who can write, Viewer who can read, never Lead, and tells the Owners', async () => {
    await letIn();
    const theo = await joined(THEO, 'theolind');
    expect(await joiner('theolind')).toMatchObject({ displayName: 'Theo Lind', accountRole: 'member', status: 'active', github: { organization: 'crumbco', login: 'theolind' } });
    // Administering a repository on GitHub makes nobody a Lead here.
    expect(await placesOf(theo.principalId)).toEqual({ 'Riverbend Bakery': 'contributor', Storefront: 'contributor' });
    const mina = await joined(MINA, 'minasato');
    expect(await placesOf(mina.principalId)).toEqual({ 'Riverbend Bakery': 'viewer' });
    // Their browser is signed in as them.
    expect(await value(mina.browser, 'people.get', { principalId: mina.principalId })).toMatchObject({ person: { displayName: 'Mina Sato' } });
    expect((await call(mina.browser, 'team.join.get')).ok).toBe(false);
    expect(await news()).toEqual([['joined', 'Mina Sato'], ['joined', 'Theo Lind']]);
    expect((await auditOutbox()).filter((row) => row.action === 'github.join').map((row) => row.detail)).toEqual([
      expect.objectContaining({ organization: 'crumbco', login: 'theolind' }), expect.objectContaining({ organization: 'crumbco', login: 'minasato' }),
    ]);
  });

  it('gives a project only with every repository of it, and a public one only to who is listed on it', async () => {
    hub.repository('crumbco/recipes', { [THEO]: 'read' }, true);
    const recipes = await project('Oven Ops', 'https://github.com/crumbco/recipes.git');
    // One project of two repositories, and one with a repository GitSpace can't see.
    await project('Menu press', 'https://github.com/crumbco/storefront.git', 'https://github.com/crumbco/recipes.git');
    const labels = await project('Labels', 'https://github.com/crumbco/storefront.git', 'https://github.com/ovenworks/labels.git');
    await hub.tell('installation_repositories', { action: 'added' });
    hub.repositories[1]?.people.set(MINA, 'write');
    await letIn();
    expect(z.custom<JoinPreview>().parse(await value(owner, 'team.join.preview', { organizationId: ORGANIZATION, writers: false })).projects.find((entry) => entry.projectId === labels)).toMatchObject({ people: [], outside: ['ovenworks/labels'] });
    const mina = await joined(MINA, 'minasato');
    expect(await placesOf(mina.principalId)).toEqual({ 'Riverbend Bakery': 'viewer', Storefront: 'contributor' });
    const theo = await joined(THEO, 'theolind');
    // The repository they can only read decides.
    expect(await placesOf(theo.principalId)).toEqual({ 'Riverbend Bakery': 'contributor', Storefront: 'contributor', 'Oven Ops': 'viewer', 'Menu press': 'viewer' });
    expect((await index().projectMembers(recipes)).map((member) => member.principalId)).toEqual([theo.principalId]);
    expect(await index().projectMembers(labels)).toEqual([]);
  });

  it('says why somebody gets nothing, and names this team’s Owners only to somebody in the organization', async () => {
    await letIn(true);
    await vault().setPersonName(env.ACCOUNT_ID, 'Maya');
    expect((await joinAs({ id: INES })).answer).toEqual({ status: 'refused', reason: 'none', login: 'inesfaro', organization: null, owners: [] });
    expect((await joinAs({ id: SAM })).answer).toMatchObject({ reason: 'no-project', organization: 'crumbco', owners: ['Maya'] });
    expect((await joinAs({ id: MINA })).answer).toMatchObject({ reason: 'read-only', organization: 'crumbco' });
    expect(await joiner('minasato')).toBeUndefined();
    await joined(THEO, 'theolind');
    expect((await joinAs({ id: THEO })).answer).toMatchObject({ reason: 'member' });
    await value(owner, 'team.join.set', { organizationId: ORGANIZATION, on: false, writers: true });
    expect((await new JoiningBrowser().start()).status).toBe(409);
    expect((await joiner('theolind'))?.status).toBe('active');
  });

  it('never signs anybody in as a person who is on the team, whatever they are called on GitHub', async () => {
    await letIn();
    // Theo is on the team by invitation and gave his GitHub name in Settings.
    const theo = await browser();
    await actAs(theo.deviceId, 'p-theo', 'member');
    await github().setPerson('p-theo', 'theolind');
    const before = (await vault().deviceRegistrySnapshot())?.devices.length;
    expect((await joinAs({ id: THEO })).answer).toMatchObject({ status: 'refused', reason: 'member' });
    expect((await vault().deviceRegistrySnapshot())?.devices.length).toBe(before);
  });

  it('makes them a passkey, which signs them in from then on without the browser they joined in', async () => {
    await letIn();
    const mina = await joined(MINA, 'minasato');
    const key = await softwareAuthenticator();
    expect((await enrollPasskey(mina.browser, key, { label: 'Passkey' })).status).toBe(200);
    const next = await signInWith(key);
    expect(next.status).toBe(200);
    expect(await value(next.browser, 'devices.revoke', { deviceId: mina.browser.deviceId })).toBeDefined();
    expect((await call(mina.browser, 'people.get', { principalId: mina.principalId })).ok).toBe(false);
    expect((await call(next.browser, 'people.get', { principalId: mina.principalId })).ok).toBe(true);
    // Out of the organization, the passkey signs nobody in.
    hub.members.delete(MINA);
    expect((await signInWith(key)).status).toBe(403);
    expect((await call(next.browser, 'people.get', { principalId: mina.principalId })).ok).toBe(false);
  });
});

async function signInWith(key: Awaited<ReturnType<typeof softwareAuthenticator>>): Promise<{ status: number; browser: TestBrowser }> {
  const deviceKey = crypto.getRandomValues(new Uint8Array(32));
  const post = (step: string, body: object) => SELF.fetch(new URL(`/v1/passkeys/sign-in/${step}`, env.ACCOUNT_URL), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const publicKey = credentialProtocolBase64.encode(ed25519.getPublicKey(deviceKey));
  const options = passkeySignInOptionsSchema.parse(answerSchema.parse(await (await post('options', { deviceSigningPublicKey: publicKey })).json()).value);
  const binding = createDeviceBinding({ inviteId: options.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: publicKey, label: 'Phone', boundAt: Date.now(), signingPrivateKey: deviceKey });
  const assertion = await key.assert({ challenge: decodeBase64Url(options.challenge), ...RP });
  const response = await post('complete', { invite: options.invite, ticket: options.ticket, credentialId: key.credentialId, assertion, binding });
  return { status: response.status, browser: { deviceId: binding.deviceId, key: deviceKey } };
}

describe('the visit to GitHub', () => {
  it('goes on only in the browser that started it', async () => {
    await letIn();
    // Somebody else's browser brings the answer back: it is exchanged for nobody.
    const started = new JoiningBrowser();
    await started.start();
    await started.back({ id: THEO }, '');
    expect(await started.finish()).toMatchObject({ status: 'refused', reason: 'unreachable', login: null });
    const mine = new JoiningBrowser();
    const theirs = new JoiningBrowser();
    await mine.start();
    await theirs.start();
    await mine.back({ id: THEO }, theirs.cookie);
    expect(await theirs.finish()).toMatchObject({ status: 'refused' });
    // The answer is there, but the browser finishing holds another key, or no cookie.
    const kept = new JoiningBrowser();
    await kept.start();
    await kept.back({ id: THEO });
    const cookie = kept.cookie;
    kept.cookie = '';
    expect(await kept.finish()).toMatchObject({ status: 'refused', reason: 'expired' });
    mine.cookie = cookie;
    expect(await mine.finish()).toMatchObject({ status: 'refused', reason: 'expired' });
    expect(await joiner('theolind')).toBeUndefined();
  });

  it('answers a finish asked again the same, takes no other page’s request, and keeps to its ten minutes', async () => {
    await letIn();
    const { answer, browser: theirs } = await joinAs({ id: THEO });
    expect(await theirs.finish()).toEqual(answer);
    // Even when GitSpace stopped right after letting them in.
    await runInDurableObject(github(), (_instance, state) => { state.storage.sql.exec('UPDATE github_join_visits SET admitted_json = NULL'); });
    expect(await theirs.finish()).toEqual(answer);
    expect(await theirs.finish(crypto.randomUUID())).toMatchObject({ status: 'refused' });
    expect((await vault().teamPeople()).filter((person) => person.github)).toHaveLength(1);
    expect((await new JoiningBrowser().start({ origin: 'https://elsewhere.example' })).status).toBe(403);
    const late = new JoiningBrowser();
    await late.start();
    await late.back({ id: MINA });
    await runInDurableObject(github(), (_instance, state) => { state.storage.sql.exec('UPDATE github_join_visits SET expires_at = 1'); });
    expect(await late.finish()).toMatchObject({ reason: 'expired' });
    const refused = new JoiningBrowser();
    await refused.start();
    await refused.back(null);
    expect(await refused.finish()).toMatchObject({ reason: 'cancelled' });
  });
});

describe('what GitHub changes later', () => {
  it('follows a role up and down, takes and gives projects, and tells the Owners', async () => {
    await letIn();
    const theo = await joined(THEO, 'theolind');
    hub.repositories.forEach((repository) => repository.people.set(THEO, 'read'));
    await look();
    expect(await placesOf(theo.principalId)).toEqual({ 'Riverbend Bakery': 'viewer', Storefront: 'viewer' });
    hub.repositories[1]?.people.delete(THEO);
    await look();
    expect(await placesOf(theo.principalId)).toEqual({ 'Riverbend Bakery': 'viewer' });
    hub.repositories[1]?.people.set(THEO, 'write');
    await look();
    expect(await placesOf(theo.principalId)).toEqual({ 'Riverbend Bakery': 'viewer', Storefront: 'contributor' });
    expect((await news()).map(([kind]) => kind)).toEqual(['gained', 'lost', 'joined']);
    expect((await auditOutbox()).filter((row) => row.action === 'github.role')).toHaveLength(4);
  });

  it('leaves a role a person set alone, up, down or out, until somebody gives it back to GitHub', async () => {
    await letIn();
    const theo = await joined(THEO, 'theolind');
    await value(owner, 'projects.members.setRole', { projectId: bakery, principalId: theo.principalId, roleId: 'lead' });
    await value(owner, 'projects.members.remove', { projectId: storefront, principalId: theo.principalId });
    await look();
    expect(await placesOf(theo.principalId)).toEqual({ 'Riverbend Bakery': 'lead' });
    expect(await value(owner, 'people.get', { principalId: theo.principalId })).toMatchObject({ projects: [{ source: { follows: false, by: env.ACCOUNT_ID } }], keptOut: [{ projectId: storefront }] });
    hub.repositories[0]?.people.delete(THEO);
    await look();
    expect(await placesOf(theo.principalId)).toEqual({ 'Riverbend Bakery': 'lead' });
    // Somebody who may not change the project's people may not give it back either.
    expect((await call(theo.browser, 'projects.members.followGitHub', { projectId: storefront, principalId: theo.principalId })).ok).toBe(false);
    expect(await value(owner, 'projects.members.followGitHub', { projectId: storefront, principalId: theo.principalId })).toMatchObject({ roleId: 'contributor' });
    expect(await value(owner, 'projects.members.followGitHub', { projectId: bakery, principalId: theo.principalId })).toMatchObject({ roleId: null });
    expect(await placesOf(theo.principalId)).toEqual({ Storefront: 'contributor' });
  });

  it('takes somebody who left the organization off the team, and lets them come back the same person', async () => {
    await letIn();
    const theo = await joined(THEO, 'theolind');
    const mina = await joined(MINA, 'minasato');
    hub.members.delete(THEO);
    expect(await hub.tell('organization', { action: 'member_removed' })).toBe(202);
    await look();
    expect((await call(theo.browser, 'people.get', { principalId: theo.principalId })).ok).toBe(false);
    expect((await joiner('theolind'))?.status).toBe('removed');
    expect(z.array(z.object({ principalId: z.string() })).parse(await value(owner, 'projects.members.list', { projectId: bakery })).map((member) => member.principalId)).toEqual([env.ACCOUNT_ID, mina.principalId]);
    expect((await news())[0]).toEqual(['left', 'Theo Lind']);
    expect(await auditOutbox()).toContainEqual(expect.objectContaining({ action: 'github.leave', subject: theo.principalId }));
    hub.members.add(THEO);
    expect((await joined(THEO, 'theolind')).principalId).toBe(theo.principalId);
  });

  it('keeps an Owner who left the organization, and tells the Owners', async () => {
    await letIn();
    const theo = await joined(THEO, 'theolind');
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec("UPDATE principals SET account_role = 'owner' WHERE principal_id = ?", theo.principalId); });
    hub.members.delete(THEO);
    await look();
    await look();
    expect((await joiner('theolind'))?.status).toBe('active');
    expect((await news()).filter(([kind]) => kind === 'stays')).toEqual([['stays', 'Theo Lind']]);
  });

  it('keeps out somebody a person removed, under any name they have on GitHub', async () => {
    await letIn();
    const theo = await joined(THEO, 'theolind');
    await value(owner, 'people.remove', { principalId: theo.principalId });
    expect((await joinAs({ id: THEO })).answer).toMatchObject({ status: 'refused', reason: 'removed' });
    hub.person(THEO, 'theo-lind-2', 'Theo Lind');
    expect((await joinAs({ id: THEO })).answer).toMatchObject({ status: 'refused', reason: 'removed' });
    // Somebody invited by hand, whose GitHub name the Owner gives when removing them.
    const sam = await browser();
    await actAs(sam.deviceId, 'p-mina', 'member');
    await value(owner, 'people.remove', { principalId: 'p-mina', githubLogin: 'minasato' });
    expect((await joinAs({ id: MINA })).answer).toMatchObject({ status: 'refused', reason: 'removed' });
  });

  it('changes nothing for people who were invited', async () => {
    const invited = await browser();
    await actAs(invited.deviceId, 'p-mina', 'member');
    await index().putProjectMember({ projectId: storefront, principalId: 'p-mina', roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    await github().setPerson('p-mina', 'minasato');
    await letIn();
    await joined(THEO, 'theolind');
    hub.members.delete(MINA);
    await look();
    expect((await index().projectMembers(storefront)).find((member) => member.principalId === 'p-mina')?.roleId).toBe('lead');
  });
});

describe('answers GitSpace can’t be sure of', () => {
  it('lets nobody in and takes nobody out while GitHub does not answer, and looks again', async () => {
    await letIn();
    const theo = await joined(THEO, 'theolind');
    const waiting = new JoiningBrowser();
    await waiting.start();
    await waiting.back({ id: MINA });
    hub.members.delete(THEO);
    hub.down = true;
    expect(await waiting.finish()).toMatchObject({ status: 'refused', reason: 'unreachable', login: 'minasato' });
    const before = Date.now();
    await look();
    expect((await joiner('theolind'))?.status).toBe('active');
    expect(await placesOf(theo.principalId)).toEqual({ 'Riverbend Bakery': 'contributor', Storefront: 'contributor' });
    const due = await runInDurableObject(github(), (_instance, state) => state.storage.getAlarm());
    expect(due).toBeGreaterThan(before);
    expect(due).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
    hub.down = false;
    // The same visit goes on once GitHub answers, and who left is out.
    expect(await waiting.finish()).toMatchObject({ status: 'in' });
    await look();
    expect((await joiner('theolind'))?.status).toBe('removed');
  });

  it('looks at everybody at least daily, with no event from GitHub', async () => {
    await letIn();
    await joined(THEO, 'theolind');
    expect(await runInDurableObject(github(), (_instance, state) => state.storage.getAlarm())).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60_000);
    hub.members.delete(THEO);
    await runInDurableObject(github(), (_instance, state) => { state.storage.sql.exec('UPDATE github_join_checks SET due_at = 0'); });
    expect(await runDurableObjectAlarm(github())).toBe(true);
    expect((await joiner('theolind'))?.status).toBe('removed');
  });

  it('believes no event: an unsigned one is refused, and a signed one only makes it look', async () => {
    await letIn();
    const theo = await joined(THEO, 'theolind');
    const due = () => runInDurableObject(github(), (_instance, state) => state.storage.sql.exec<{ due_at: number }>('SELECT due_at FROM github_join_checks').one().due_at);
    const before = await due();
    expect(await hub.tell('organization', { action: 'member_removed', membership: { user: { id: THEO, login: 'theolind' } } }, false)).toBe(401);
    expect(await due()).toBe(before);
    expect(await hub.tell('organization', { action: 'member_removed', membership: { user: { id: THEO, login: 'theolind' } } })).toBe(202);
    expect(await due()).toBeLessThan(before);
    await look();
    expect((await joiner('theolind'))?.status).toBe('active');
    expect(Object.keys(await placesOf(theo.principalId))).toHaveLength(2);
  });

  it('knows people and organizations by number: renaming either changes nothing but the name', async () => {
    await letIn();
    const theo = await joined(THEO, 'theolind');
    // Theo renames himself, and somebody else in the organization takes his former name.
    hub.person(THEO, 'theo-lind-2', 'Theo Lind');
    hub.person(SAM, 'theolind');
    hub.organization = { id: ORGANIZATION, login: 'crumb-and-co' };
    for (const repository of hub.repositories) repository.name = repository.name.replace('crumbco/', 'crumb-and-co/');
    await hub.tell('installation_target', { action: 'renamed' });
    await look();
    expect((await joiner('theo-lind-2'))).toMatchObject({ principalId: theo.principalId, status: 'active', github: { organization: 'crumb-and-co' } });
    expect((await joinAs({ id: SAM })).answer.status).toBe('refused');
    // Another organization takes the former name: it is not the one people were let in from.
    hub.organization = { id: 777, login: 'crumbco' };
    hub.members.delete(THEO);
    await look();
    expect((await joinAs({ id: MINA })).answer).toMatchObject({ status: 'refused' });
    expect((await joiner('theo-lind-2'))?.status).toBe('active');
  });

  it('keeps everybody when the App is gone from the organization, says so, and lets nobody new in', async () => {
    await letIn();
    await joined(THEO, 'theolind');
    hub.installed = false;
    hub.members.delete(THEO);
    await hub.tell('installation', { action: 'deleted' });
    await look();
    expect((await joiner('theolind'))?.status).toBe('active');
    expect(await value(owner, 'team.join.get')).toMatchObject({ organizations: [{ organizationId: ORGANIZATION, state: 'uninstalled', kept: false, joined: 1 }] });
    expect((await joinAs({ id: MINA })).answer.status).toBe('refused');
    expect(await value(owner, 'team.join.keepPeople', { organizationId: ORGANIZATION })).toMatchObject({ organizations: [{ state: 'uninstalled', kept: true }] });
  });
});

describe('connecting one’s own GitHub in Settings', () => {
  it('finishes only with what the browser GitHub sent back was given', async () => {
    const state = new URL((await github().startPersonSignIn(env.ACCOUNT_ID)).url).searchParams.get('state') ?? '';
    const back = await SELF.fetch(`${env.ACCOUNT_URL}/github/callback?state=${state}&code=${MAYA}`, { redirect: 'manual' });
    const given = new URL(back.headers.get('location') ?? '').searchParams.get('github-sign-in') ?? '';
    // Whoever started the sign-in knows its state, but not who came back from GitHub with it.
    await runInDurableObject(github(), async (instance) => { await expect(instance.connectPerson(env.ACCOUNT_ID, state)).rejects.toThrow('expired or is someone else'); });
    expect(given).not.toBe(state);
    expect(await github().connectPerson(env.ACCOUNT_ID, given)).toMatchObject({ login: 'mayapark' });
  });
});

describe('objects from the release before', () => {
  it('gets the joining tables, everybody’s places stay, and an installation learns its organization’s number', async () => {
    await index().putProjectMember({ projectId: bakery, principalId: 'p-ines', roleId: 'viewer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    await runInDurableObject(vault(), (_instance, state) => {
      for (const table of ['github_join_rules', 'github_joiners', 'github_barred', 'github_join_key', 'team_news']) state.storage.sql.exec(`DROP TABLE ${table}`);
      new CredentialVaultDO(state, env);
    });
    await runInDurableObject(index(), (_instance, state) => {
      state.storage.sql.exec('DROP TABLE hand_set_roles');
      state.storage.sql.exec('ALTER TABLE project_members DROP COLUMN follows_github');
      new UserProjectIndexDO(state, env);
    });
    await runInDurableObject(github(), async (_instance, state) => {
      for (const table of ['github_join_visits', 'github_join_checks']) state.storage.sql.exec(`DROP TABLE ${table}`);
      state.storage.sql.exec('ALTER TABLE installations DROP COLUMN account_number');
      expect(await new GitHubAppDO(state, env).joinState()).toMatchObject({ organizations: [{ organizationId: ORGANIZATION, installationId: INSTALLATION, state: 'ready' }] });
    });
    await letIn();
    await joined(THEO, 'theolind');
    expect(await index().projectMembers(bakery)).toEqual(expect.arrayContaining([expect.objectContaining({ principalId: 'p-ines', roleId: 'viewer' })]));
  });
});
