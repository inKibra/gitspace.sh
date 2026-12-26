// Joining with GitHub (src/github-joining.ts, github-joiners.ts, join-route.ts) against a stand-in for GitHub: who gets in
// and with what, who doesn't, how GitHub's changes follow, and that nothing is given or taken on an answer GitSpace
// can't be sure of.
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import type { JoinPreview, JoinState, TeamNews } from '@gitspace/protocol/people-contract';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import { http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { softwareAuthenticator, type SoftwareAuthenticator } from '../../protocol/test/software-authenticator.js';
import { CredentialVaultDO } from '../src/application.js';
import { GitHubAppDO } from '../src/github-app.js';
import { UserProjectIndexDO } from '../src/project-authority.js';
import { SlackApp } from '../src/slack-app.js';
import { askAs, GitHubStandIn, INSTALLATION, joinAs as joinWhileOpen, JoiningBrowser, joiningOn, openGitSpace, signAdmission, signInWith, signRule, waitingFor } from './fixtures/github-joining.js';
import { auditOutbox, browser, vault, type TestBrowser } from './fixtures/passkeys.js';
import { call, value } from './fixtures/rpc-call.js';
import { network } from './network.js';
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

async function letIn(writers = false): Promise<JoinState> {
  return z.custom<JoinState>().parse(await value(owner, 'team.join.set', joiningOn(owner, writers)));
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
/** What Needs you asks the Owner, by row. */
async function needs(): Promise<string[]> {
  return z.object({ settings: z.array(z.object({ id: z.string() })) }).parse(await value(owner, 'needsYou.list')).settings.map(({ id }) => id);
}
/** Somebody joins while the Owner has GitSpace open. */
const joinAs = (person: { id: number }) => joinWhileOpen(person, owner);
async function joined(id: number, login: string): Promise<{ principalId: string; browser: TestBrowser; key: SoftwareAuthenticator }> {
  const { answer, browser: theirs, key } = await joinAs({ id });
  expect(answer.status).toBe('in');
  const person = await joiner(login);
  if (!person) throw new Error(`${login} is not on the team`);
  return { principalId: person.principalId, browser: theirs, key };
}

describe('joining with GitHub', () => {
  it('is off until an Owner or Admin turns it on with a passkey', async () => {
    const member = await browser();
    await actAs(member.deviceId, 'p-ines', 'member');
    expect((await SELF.fetch(new URL('/v1/github-join', env.ACCOUNT_URL))).json()).resolves.toMatchObject({ value: { open: false } });
    expect((await new JoiningBrowser().start()).status).toBe(409);
    expect((await call(member, 'team.join.get')).ok).toBe(false);
    expect((await call(member, 'team.join.set', joiningOn(member, false, 'p-ines'))).ok).toBe(false);
    expect((await call(owner, 'team.join.set', joiningOn(owner), false)).ok).toBe(false);
    expect(await letIn()).toMatchObject({ organizations: [{ organizationId: ORGANIZATION, login: 'crumbco', state: 'ready', on: true, writers: false, joined: 0 }] });
    expect((await SELF.fetch(new URL('/v1/github-join', env.ACCOUNT_URL))).json()).resolves.toMatchObject({ value: { open: true } });
    expect(await auditOutbox()).toContainEqual(expect.objectContaining({ action: 'github-join.set', actor: env.ACCOUNT_ID, confirmedWith: expect.any(String) }));
  });

  it('stays off for an organization that has not approved the Members permission, and says so', async () => {
    hub.permissions = { metadata: 'read', contents: 'write' };
    await hub.tell('installation', { action: 'new_permissions_accepted' });
    expect(await value(owner, 'team.join.get')).toMatchObject({ organizations: [{ login: 'crumbco', state: 'approval', on: false }] });
    expect((await call(owner, 'team.join.set', joiningOn(owner))).text).toContain('has not approved');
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
    // Theo is on the team by invitation and connected his GitHub account in Settings.
    const theo = await browser();
    await actAs(theo.deviceId, 'p-theo', 'member');
    await vault().connectGitHubPerson('p-theo', 'Iv1.client', String(THEO), `${env.ACCOUNT_URL}/github/callback`);
    hub.person(THEO, 'theo-lind-2', 'Theo Lind');
    expect((await joinAs({ id: THEO })).answer).toMatchObject({ status: 'refused', reason: 'member' });
    expect(await waitingFor(owner)).toEqual([]);
  });

  it('ends the access of somebody out of the organization as they sign in', async () => {
    await letIn();
    const mina = await joined(MINA, 'minasato');
    hub.members.delete(MINA);
    expect((await signInWith(mina.key)).status).toBe(403);
    expect((await call(mina.browser, 'people.get', { principalId: mina.principalId })).ok).toBe(false);
  });

  it('lets nobody in from an organization with its own sign-in, and says so', async () => {
    await letIn();
    hub.singleSignOn = true;
    await vault().setPersonName(env.ACCOUNT_ID, 'Maya');
    expect((await joinAs({ id: THEO })).answer).toMatchObject({ status: 'refused', reason: 'single-sign-on', organization: 'crumbco', owners: ['Maya'] });
    expect(await value(owner, 'team.join.get')).toMatchObject({ organizations: [{ state: 'single-sign-on' }] });
    expect((await call(owner, 'team.join.set', joiningOn(owner, true))).text).toContain('has its own sign-in');
  });
});

describe('asking, and the browser that signs', () => {
  it('keeps somebody waiting until a browser of an Owner or Admin signs, then lets them in as a new Member with their passkey', async () => {
    await letIn();
    const { answer, page, key } = await askAs({ id: THEO });
    expect(answer).toMatchObject({ status: 'waiting', name: 'Theo Lind', login: 'theolind' });
    expect((await vault().teamPeople()).some((person) => person.displayName === 'Theo Lind')).toBe(false);
    expect((await signInWith(key)).status).not.toBe(200);
    expect(await value(owner, 'team.join.get')).toMatchObject({ waiting: [{ login: 'theolind', name: 'Theo Lind', organization: 'crumbco' }] });
    // A Member neither reads who waits nor signs for them.
    const member = await browser();
    await actAs(member.deviceId, 'p-ines', 'member');
    expect((await call(member, 'team.join.waiting')).ok).toBe(false);
    const [asked] = await waitingFor(owner);
    if (!asked) throw new Error('Theo waits');
    expect((await call(member, 'team.join.admit', { requestId: asked.requestId, admission: signAdmission(member, asked) })).ok).toBe(false);
    const admin = await browser();
    await actAs(admin.deviceId, 'p-sam', 'admin');
    expect(await openGitSpace(admin)).toEqual([{ requestId: asked.requestId, status: 'in' }]);
    expect(await page.became()).toMatchObject({ status: 'in', name: 'Theo Lind', projects: expect.arrayContaining([expect.objectContaining({ project: 'Storefront', role: 'Contributor' })]) });
    expect(await joiner('theolind')).toMatchObject({ accountRole: 'member', status: 'active', passkeys: 1 });
    const signedIn = await signInWith(key);
    expect(signedIn.status).toBe(200);
    expect((await call(signedIn.browser, 'people.get', { principalId: (await joiner('theolind'))?.principalId })).ok).toBe(true);
    expect((await auditOutbox()).filter((row) => row.action === 'github.join').map((row) => row.detail)).toEqual([expect.objectContaining({ login: 'theolind', signedBy: 'p-sam' })]);
    // Another open browser that signed as well finds them in, once.
    expect(await value(owner, 'team.join.admit', { requestId: asked.requestId, admission: signAdmission(owner, asked) })).toMatchObject({ status: 'in' });
    expect((await vault().teamPeople()).filter((person) => person.github)).toHaveLength(1);
  });

  it('lets in by nothing but that: this browser’s signature, for the passkey they made, as a person who is new', async () => {
    await letIn();
    await askAs({ id: THEO });
    const [asked] = await waitingFor(owner);
    if (!asked) throw new Error('Theo waits');
    const other = await browser();
    const stranger = await askAs({ id: MINA });
    expect(stranger.answer.status).toBe('waiting');
    const mina = (await waitingFor(owner)).find((entry) => entry.login === 'minasato');
    if (!mina) throw new Error('Mina waits');
    await vault().setPersonName(env.ACCOUNT_ID, 'Maya');
    const existing = await browser();
    const inPlace = `p-${crypto.randomUUID()}`;
    await actAs(existing.deviceId, inPlace, 'admin');
    const bent = [
      signAdmission(other, asked),
      signAdmission({ ...owner, key: other.key }, asked),
      signAdmission(owner, mina),
      signAdmission(owner, asked, { registration: { publicKey: mina.passkey.publicKey } }),
      signAdmission(owner, asked, { registration: { credentialId: mina.passkey.credentialId } }),
      signAdmission(owner, asked, { registration: { rpId: 'elsewhere.example', origin: 'https://elsewhere.example' } }),
      // Signed for another time: later than now, when the browser signs in as well as it does now.
      signAdmission(owner, asked, { registration: { createdAt: Date.now() + 10 * 60_000 } }),
      signAdmission(owner, asked, { admission: { issuedAt: Date.now() - 10 * 60_000 } }),
      signAdmission(owner, asked, { admission: { principalId: inPlace } }),
      signAdmission(owner, asked, { admission: { githubId: MINA } }),
      signAdmission(owner, asked, { admission: { requestId: mina.requestId } }),
      signAdmission(owner, asked).replace('"accountRole":"member"', '"accountRole":"owner"'),
      signAdmission(owner, asked).replace('"accountRole":"member",', ''),
      signAdmission(owner, asked, { admissionKey: other.key }),
      'nothing',
    ];
    for (const admission of bent) expect((await call(owner, 'team.join.admit', { requestId: asked.requestId, admission })).ok).toBe(false);
    expect((await vault().teamPeople()).filter((person) => person.github)).toEqual([]);
    expect(await value(owner, 'team.join.admit', { requestId: asked.requestId, admission: signAdmission(owner, asked) })).toMatchObject({ status: 'in' });
  });

  it('looks at GitHub and at the rule again before letting them in, and tells them why not', async () => {
    await letIn();
    const theo = await askAs({ id: THEO });
    hub.members.delete(THEO);
    expect(await openGitSpace(owner)).toEqual([expect.objectContaining({ status: 'refused' })]);
    expect(await theo.page.became()).toMatchObject({ status: 'refused', reason: 'none' });
    // Turned off while they wait: nobody reads them any more, and nothing signed for them counts.
    const mina = await askAs({ id: MINA });
    const [asked] = await waitingFor(owner);
    if (!asked) throw new Error('Mina waits');
    await value(owner, 'team.join.set', { organizationId: ORGANIZATION, on: false, writers: false });
    expect(await value(owner, 'team.join.waiting')).toMatchObject({ open: false, requests: [] });
    expect(await value(owner, 'team.join.admit', { requestId: asked.requestId, admission: signAdmission(owner, asked) })).toMatchObject({ status: 'refused' });
    expect(await mina.page.became()).toMatchObject({ status: 'refused', reason: 'off' });
    // Whoever waited when it was turned off asks again once it is on.
    await letIn();
    await askAs({ id: MINA });
    await value(owner, 'team.join.set', { organizationId: ORGANIZATION, on: false, writers: false });
    await letIn();
    expect(await waitingFor(owner)).toEqual([]);
    expect((await vault().teamPeople()).filter((person) => person.github)).toEqual([]);
  });

  it('decides in the vault itself who may sign for somebody who still waits, and who may let somebody join again', async () => {
    await letIn();
    const [member, admin] = [await browser(), await browser()];
    await actAs(member.deviceId, 'p-ines', 'member');
    await actAs(admin.deviceId, 'p-sam', 'admin');
    const theo = await askAs({ id: THEO });
    const [asked] = await waitingFor(owner);
    if (!asked) throw new Error('Theo waits');
    const admit = async (from: TestBrowser, principalId: string) => vault().admitGitHubJoiner({ requestId: asked.requestId, organizationId: ORGANIZATION, writers: false, signed: signAdmission(from, asked), actor: { principalId, deviceId: from.deviceId, stepUp: null } });
    expect(await admit(member, 'p-ines')).toMatchObject({ status: 'error', error: { code: 'ACCOUNT_ROLE_FORBIDDEN' } });
    // A request that ended stays ended, also once GitHub says otherwise.
    hub.members.delete(THEO);
    await openGitSpace(owner);
    expect(await admit(admin, 'p-sam')).toMatchObject({ status: 'error', error: { code: 'JOIN_REQUEST_GONE' } });
    expect(await theo.page.became()).toMatchObject({ status: 'refused' });
    const back = { principalId: 'p-theo', login: 'theolind', actor: { principalId: 'p-sam', deviceId: admin.deviceId, stepUp: null } };
    expect(await vault().letGitHubBack(back)).toMatchObject({ status: 'error', error: { code: 'ACCOUNT_ROLE_FORBIDDEN' } });
    expect(await vault().settleGitHubKeptOut({ ...back, correct: null, actor: { principalId: 'p-ines', deviceId: member.deviceId, stepUp: null } })).toMatchObject({ status: 'error', error: { code: 'ACCOUNT_ROLE_FORBIDDEN' } });
  });

  it('takes only a passkey made here for this visit, and the last of what one person asks', async () => {
    await letIn();
    const page = new JoiningBrowser();
    await page.start();
    await page.back({ id: THEO });
    const may = await page.became();
    if (may.status !== 'may') throw new Error(`Theo may not join: ${may.status}`);
    const key = await softwareAuthenticator();
    for (const wrong of [{ origin: 'https://elsewhere.example' }, { challenge: new Uint8Array(32) }, { userVerified: false }]) expect((await page.ask(key, may, wrong)).status).toBe(400);
    expect(await waitingFor(owner)).toEqual([]);
    expect((await page.ask(key, may)).status).toBe(200);
    const again = await askAs({ id: THEO });
    expect((await waitingFor(owner)).map((entry) => entry.login)).toEqual(['theolind']);
    expect(await page.became()).toMatchObject({ status: 'refused', reason: 'expired' });
    await openGitSpace(owner);
    expect(await again.page.became()).toMatchObject({ status: 'in' });
    expect((await signInWith(key)).status).not.toBe(200);
  });

  it('tells the Owners and Admins of somebody who waits long, once, until they are in', async () => {
    await letIn();
    hub.member(THEO, 'theolind', 'Theo Lind <ovens> & Co');
    await askAs({ id: THEO });
    const alarm = () => runInDurableObject(vault(), (instance) => instance.alarm());
    await alarm();
    expect(z.object({ settings: z.array(z.object({ id: z.string() })) }).parse(await value(owner, 'needsYou.list')).settings.filter(({ id }) => id.startsWith('asks:'))).toEqual([]);
    // Slack knows the Owner, and a Member, who is told nothing.
    const told = vi.spyOn(SlackApp.prototype, 'notify').mockResolvedValue(undefined);
    const ines = await browser();
    await actAs(ines.deviceId, 'p-ines', 'member');
    await runInDurableObject(vault(), (_instance, state) => {
      state.storage.sql.exec('UPDATE github_join_requests SET asked_at = asked_at - 11 * 60000');
      state.storage.sql.exec("INSERT INTO slack_app(id, client_id, sealed_json, revision, credentials_by, credentials_at, team_id) VALUES (1, 'client', 'sealed', 2, 'maya', 1, 'T0CRUMB')");
      for (const [user, principalId] of [['U0MAYA', env.ACCOUNT_ID], ['U0INES', 'p-ines']]) state.storage.sql.exec("INSERT INTO slack_links(slack_user_id, team_id, team_name, name, principal_id, linked_at) VALUES (?, 'T0CRUMB', 'Crumb & Co', ?, ?, 1)", user, user, principalId);
    });
    await alarm();
    await alarm();
    const asks = async (from: TestBrowser) => z.object({ settings: z.array(z.object({ id: z.string(), title: z.string() })) }).parse(await value(from, 'needsYou.list')).settings.filter(({ id }) => id.startsWith('asks:')).map(({ title }) => title);
    expect([await asks(owner), await asks(ines)]).toEqual([['Theo Lind <ovens> & Co (theolind) waits to join'], []]);
    // A name on GitHub is anything somebody writes: Slack shows it as written.
    expect(told.mock.calls).toEqual([['U0MAYA', expect.stringContaining('Theo Lind &lt;ovens&gt; &amp; Co (theolind on GitHub) waits to join from @crumbco')]]);
    await openGitSpace(owner);
    expect(await asks(owner)).toEqual([]);
    expect(await news()).toEqual([['joined', 'Theo Lind <ovens> & Co']]);
  });

  it('takes a rule only as the browser that asks signed it just now, for its own person and for what is asked', async () => {
    const admin = await browser();
    await actAs(admin.deviceId, 'p-sam', 'admin');
    const asked = { organizationId: ORGANIZATION, on: true, writers: false };
    const wrong = [
      undefined, 'nothing', signRule(owner, { organizationId: 502 }), signRule(owner, { writers: true }), signRule(owner, { principalId: 'p-sam' }), signRule(owner, { userId: 'u-another-team' }),
      signRule(owner, { issuedAt: Date.now() + 60 * 60_000 }), signRule(owner, {}, admin.key), signRule(admin),
    ];
    for (const signed of wrong) expect((await call(owner, 'team.join.set', { ...asked, signed })).text).toContain('did not sign who may join');
    expect(await value(owner, 'team.join.get')).toMatchObject({ organizations: [{ on: false }] });
    // Turning it off takes no signature.
    await letIn();
    expect(await value(owner, 'team.join.set', { ...asked, on: false })).toMatchObject({ organizations: [{ on: false }] });
  });

  it('has nobody let in once whoever let the organization in is no Owner or Admin any more, until another one confirms it', async () => {
    const admin = await browser();
    await actAs(admin.deviceId, 'p-sam', 'admin');
    await value(admin, 'team.join.set', joiningOn(admin, false, 'p-sam'));
    expect((await joinAs({ id: MINA })).answer.status).toBe('in');
    const { page } = await askAs({ id: THEO });
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec("UPDATE principals SET account_role = 'member' WHERE principal_id = 'p-sam'"); });
    expect(await openGitSpace(owner)).toEqual([]);
    const [asked] = await waitingFor(owner);
    if (!asked) throw new Error('Theo waits');
    expect((await call(owner, 'team.join.admit', { requestId: asked.requestId, admission: signAdmission(owner, asked) })).text).toContain('has to confirm joining from @crumbco first');
    expect(await page.became()).toMatchObject({ status: 'waiting' });
    expect(await needs()).toContain(`confirm-join:${ORGANIZATION}`);
    await letIn();
    expect(await needs()).not.toContain(`confirm-join:${ORGANIZATION}`);
    await openGitSpace(owner);
    expect(await page.became()).toMatchObject({ status: 'in' });
  });

  it('ends the second of two requests with one passkey, saying why', async () => {
    hub.repositories[0]?.people.set(SAM, 'read');
    await letIn();
    const key = await softwareAuthenticator();
    const pages: JoiningBrowser[] = [];
    for (const id of [MINA, SAM]) {
      const page = new JoiningBrowser();
      await page.start();
      await page.back({ id });
      const may = await page.became();
      if (may.status !== 'may') throw new Error(`${id} may join`);
      await page.ask(key, may);
      pages.push(page);
    }
    expect(await openGitSpace(owner)).toEqual([expect.objectContaining({ status: 'in' }), expect.objectContaining({ status: 'refused' })]);
    expect(await Promise.all(pages.map((page) => page.became()))).toMatchObject([{ status: 'in' }, { status: 'refused', reason: 'passkey' }]);
    expect(await waitingFor(owner)).toEqual([]);
  });

  it('asks GitHub once a minute at most for a page that reads its visit again and again', async () => {
    await letIn();
    let asked = 0;
    network.use(http.all('https://api.github.com/*', () => { asked += 1; return undefined; }));
    const page = new JoiningBrowser();
    await page.start();
    await page.back({ id: THEO });
    expect((await page.became()).status).toBe('may');
    const first = asked;
    expect(first).toBeGreaterThan(0);
    for (let read = 0; read < 10; read += 1) expect((await page.became()).status).toBe('may');
    expect(asked).toBe(first);
    // GitHub says something changed: it is asked again.
    hub.members.delete(THEO);
    await hub.tell('organization', { action: 'member_removed' });
    expect(await page.became()).toMatchObject({ status: 'refused', reason: 'none' });
  });
});

describe('the visit to GitHub', () => {
  it('goes on only in the browser that started it', async () => {
    await letIn();
    // Somebody else's browser brings the answer back: it is exchanged for nobody.
    const started = new JoiningBrowser();
    await started.start();
    await started.back({ id: THEO }, '');
    expect(await started.became()).toMatchObject({ status: 'refused', reason: 'unreachable', login: null });
    const mine = new JoiningBrowser();
    const theirs = new JoiningBrowser();
    await mine.start();
    await theirs.start();
    await mine.back({ id: THEO }, theirs.cookie);
    expect(await theirs.became()).toMatchObject({ status: 'refused' });
    // The answer is there, but the browser asking has no cookie.
    const kept = new JoiningBrowser();
    await kept.start();
    await kept.back({ id: THEO });
    kept.cookie = '';
    expect(await kept.became()).toMatchObject({ status: 'refused', reason: 'expired' });
    expect(await waitingFor(owner)).toEqual([]);
  });

  it('goes on where they were when they come back, takes no other page’s request, and keeps to its ten minutes until they ask', async () => {
    await letIn();
    const { page } = await askAs({ id: THEO });
    const open = async (cookie: string) => (await SELF.fetch(new URL('/v1/github-join', env.ACCOUNT_URL), { headers: { cookie } })).json();
    expect(await open(page.cookie)).toMatchObject({ value: { open: true, going: true } });
    expect(await open('')).toMatchObject({ value: { open: true, going: false } });
    expect(await page.became()).toMatchObject({ status: 'waiting' });
    expect((await new JoiningBrowser().start({ origin: 'https://elsewhere.example' })).status).toBe(403);
    const late = new JoiningBrowser();
    await late.start();
    await late.back({ id: MINA });
    const minutes = await runInDurableObject(github(), (_instance, state) => state.storage.sql.exec<{ at: number }>('SELECT MIN(expires_at) AS at FROM github_join_sign_ins').one().at);
    expect(minutes).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
    await runInDurableObject(github(), (_instance, state) => { state.storage.sql.exec('UPDATE github_join_sign_ins SET expires_at = 1'); });
    expect(await late.became()).toMatchObject({ reason: 'expired' });
    const refused = new JoiningBrowser();
    await refused.start();
    await refused.back(null);
    expect(await refused.became()).toMatchObject({ reason: 'cancelled' });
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

  it('takes somebody who left the organization off the team, and lets them come back as somebody new', async () => {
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
    expect((await joined(THEO, 'theolind')).principalId).not.toBe(theo.principalId);
    expect((await vault().teamPeople()).find((person) => person.principalId === theo.principalId)?.status).toBe('removed');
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
    expect(await waiting.became()).toMatchObject({ status: 'refused', reason: 'unreachable', login: 'minasato' });
    const before = Date.now();
    await look();
    expect((await joiner('theolind'))?.status).toBe('active');
    expect(await placesOf(theo.principalId)).toEqual({ 'Riverbend Bakery': 'contributor', Storefront: 'contributor' });
    const due = await runInDurableObject(github(), (_instance, state) => state.storage.getAlarm());
    expect(due).toBeGreaterThan(before);
    expect(due).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
    hub.down = false;
    // The same visit goes on once GitHub answers, and who left is out.
    const may = await waiting.became();
    if (may.status !== 'may') throw new Error(`Mina may not join: ${may.status}`);
    await waiting.ask(await softwareAuthenticator(), may);
    // Nor does the browser that signs let anybody in while GitHub is silent: they go on waiting.
    hub.down = true;
    const [asked] = await waitingFor(owner);
    if (!asked) throw new Error('Mina waits');
    expect((await call(owner, 'team.join.admit', { requestId: asked.requestId, admission: signAdmission(owner, asked) })).ok).toBe(false);
    hub.down = false;
    expect(await waiting.became()).toMatchObject({ status: 'waiting' });
    await openGitSpace(owner);
    expect(await waiting.became()).toMatchObject({ status: 'in' });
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

describe('whose account on GitHub is whose', () => {
  it('lets a login somebody typed as theirs stand for nobody: neither its holder nor they are known by it', async () => {
    await letIn();
    // Mina is on the team by invitation and gave Theo's login as hers in Settings.
    const mina = await browser();
    await actAs(mina.deviceId, 'p-mina', 'member');
    await github().setPerson('p-mina', 'theolind');
    await value(owner, 'people.remove', { principalId: 'p-mina' });
    expect((await joinAs({ id: THEO })).answer.status).toBe('in');
    expect(await value(owner, 'team.join.get')).toMatchObject({ keptOut: [] });
  });

  it('asks GitHub whose a sign-in is that was kept before its number was', async () => {
    await letIn();
    const theo = await browser();
    await actAs(theo.deviceId, 'p-theo', 'member');
    await vault().connectGitHubPerson('p-theo', 'Iv1.client', String(THEO), `${env.ACCOUNT_URL}/github/callback`);
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec('DELETE FROM github_proven_accounts'); });
    // He has another login by now, and somebody else his former one.
    hub.person(THEO, 'theo-lind-2', 'Theo Lind');
    hub.person(SAM, 'theolind');
    hub.repositories[0]?.people.set(SAM, 'read');
    expect((await joinAs({ id: THEO })).answer).toMatchObject({ status: 'refused', reason: 'member' });
    expect((await joinAs({ id: SAM })).answer.status).toBe('in');
  });

  it('refuses a removal naming a login nobody has, and asks again for one GitHub did not answer for', async () => {
    await letIn();
    const mina = await browser();
    await actAs(mina.deviceId, 'p-mina', 'member');
    expect((await call(owner, 'people.remove', { principalId: 'p-mina', githubLogin: 'mina-nobody' })).text).toContain('Nobody on GitHub is called mina-nobody');
    expect((await vault().teamPeople()).find((person) => person.principalId === 'p-mina')?.status).toBe('active');
    hub.down = true;
    await value(owner, 'people.remove', { principalId: 'p-mina', githubLogin: 'minasato' });
    expect(await value(owner, 'team.join.get')).toMatchObject({ keptOut: [{ principalId: 'p-mina', login: 'minasato', githubId: null }] });
    expect(z.array(z.object({ unfinished: z.array(z.string()) })).parse(await value(owner, 'people.left.list'))).toEqual([{ unfinished: ['kept-out'] }]);
    hub.down = false;
    // While GitSpace does not know whose the login is, nobody comes in by it.
    expect((await joinAs({ id: MINA })).answer).toMatchObject({ status: 'refused', reason: 'removed' });
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec('UPDATE team_leavings SET busy_until = 0'); });
    await value(owner, 'people.left.list');
    expect(await value(owner, 'team.join.get')).toMatchObject({ keptOut: [{ login: 'minasato', githubId: MINA }] });
    hub.person(MINA, 'mina-elsewhere', 'Mina Sato');
    expect((await joinAs({ id: MINA })).answer).toMatchObject({ status: 'refused', reason: 'removed' });
  });

  it.each([['renames before GitSpace asks GitHub', false], ['renames, and GitHub knows nobody by the former name', true]])('lets nobody new in while it can’t tell whom a removal keeps out, when somebody %s', async (_what, asksFirst) => {
    await letIn();
    const mina = await browser();
    await actAs(mina.deviceId, 'p-mina', 'member');
    hub.down = true;
    await value(owner, 'people.remove', { principalId: 'p-mina', githubLogin: 'minasato' });
    hub.down = false;
    hub.person(MINA, 'mina-sato-2', 'Mina Sato');
    if (asksFirst) {
      await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec('UPDATE team_leavings SET busy_until = 0'); });
      await value(owner, 'people.left.list');
    }
    expect(await value(owner, 'team.join.get')).toMatchObject({ keptOut: [{ login: 'minasato', githubId: null, notFound: asksFirst }] });
    expect((await joinAs({ id: MINA })).answer).toMatchObject({ status: 'waiting' });
    const { page } = await askAs({ id: THEO });
    expect(await openGitSpace(owner)).toEqual([]);
    // Nor does anything a browser signs all the same.
    for (const asked of await waitingFor(owner)) expect((await call(owner, 'team.join.admit', { requestId: asked.requestId, admission: signAdmission(owner, asked) })).ok).toBe(false);
    expect(await needs()).toContain('kept-out:p-mina:minasato');
    // An Admin says who she is there now: she stays out, and the others get in.
    const admin = await browser();
    await actAs(admin.deviceId, 'p-sam', 'admin');
    expect((await call(admin, 'team.join.settle', { principalId: 'p-mina', login: 'minasato', correct: 'nobody-has-this' })).text).toContain('Nobody on GitHub is called nobody-has-this');
    await value(admin, 'team.join.settle', { principalId: 'p-mina', login: 'minasato', correct: 'mina-sato-2' });
    await openGitSpace(owner);
    expect(await page.became()).toMatchObject({ status: 'in' });
    expect(await joiner('mina-sato-2')).toBeUndefined();
    expect(await value(owner, 'team.join.get')).toMatchObject({ keptOut: [{ login: 'mina-sato-2', githubId: MINA }] });
    expect((await joinAs({ id: MINA })).answer).toMatchObject({ status: 'refused', reason: 'removed' });
    expect(await auditOutbox()).toContainEqual(expect.objectContaining({ action: 'github.kept-out', actor: 'p-sam', subject: 'p-mina', detail: { login: 'minasato', correct: 'mina-sato-2' } }));
  });

  it('lets people in again once an Owner or Admin says nobody can tell whose the login was', async () => {
    await letIn();
    const ines = await browser();
    await actAs(ines.deviceId, 'p-ines', 'member');
    hub.down = true;
    await value(owner, 'people.remove', { principalId: 'p-ines', githubLogin: 'ines-crumb' });
    hub.down = false;
    const settle = { principalId: 'p-ines', login: 'ines-crumb', correct: null };
    const member = await browser();
    await actAs(member.deviceId, 'p-sam', 'member');
    expect((await call(member, 'team.join.settle', settle)).ok).toBe(false);
    expect((await joinAs({ id: THEO })).answer.status).toBe('waiting');
    await value(owner, 'team.join.settle', settle);
    expect((await joinAs({ id: THEO })).answer.status).toBe('in');
  });

  it('lets only an Owner let somebody who was removed join again', async () => {
    await letIn();
    const theo = await joined(THEO, 'theolind');
    await value(owner, 'people.remove', { principalId: theo.principalId });
    const admin = await browser();
    await actAs(admin.deviceId, 'p-sam', 'admin');
    const kept = { principalId: theo.principalId, login: 'theolind' };
    expect((await call(admin, 'team.join.letBack', kept)).ok).toBe(false);
    expect(await value(admin, 'team.join.get')).toMatchObject({ keptOut: [{ ...kept, name: 'Theo Lind', githubId: THEO }] });
    expect((await joinAs({ id: THEO })).answer).toMatchObject({ reason: 'removed' });
    expect(await value(owner, 'team.join.letBack', kept)).toMatchObject({ keptOut: [] });
    expect((await joinAs({ id: THEO })).answer.status).toBe('in');
    expect(await auditOutbox()).toContainEqual(expect.objectContaining({ action: 'github.let-back', actor: env.ACCOUNT_ID, subject: theo.principalId, detail: { login: 'theolind' } }));
  });

  it('tells whom somebody signed in as only to the Owners and Admins, and themself', async () => {
    const theo = await browser();
    await actAs(theo.deviceId, 'p-theo', 'member');
    await vault().connectGitHubPerson('p-theo', 'Iv1.client', String(THEO), `${env.ACCOUNT_URL}/github/callback`);
    const mina = await browser();
    await actAs(mina.deviceId, 'p-mina', 'member');
    const seen = async (from: TestBrowser) => z.custom<PersonView[]>().parse(await value(from, 'people.list')).find((person) => person.principalId === 'p-theo')?.provenGithub;
    expect([await seen(owner), await seen(theo), await seen(mina)]).toEqual(['theolind', 'theolind', undefined]);
  });
});

describe('objects from the release before', () => {
  it('gets the joining tables, everybody’s places stay, and an installation learns its organization’s number', async () => {
    await index().putProjectMember({ projectId: bakery, principalId: 'p-ines', roleId: 'viewer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    await runInDurableObject(vault(), (_instance, state) => {
      for (const table of ['github_join_rules', 'github_joiners', 'github_join_requests', 'github_proven_accounts', 'github_kept_out', 'team_news']) state.storage.sql.exec(`DROP TABLE ${table}`);
      new CredentialVaultDO(state, env);
    });
    await runInDurableObject(index(), (_instance, state) => {
      state.storage.sql.exec('DROP TABLE hand_set_roles');
      state.storage.sql.exec('ALTER TABLE project_members DROP COLUMN follows_github');
      new UserProjectIndexDO(state, env);
    });
    await runInDurableObject(github(), async (_instance, state) => {
      for (const table of ['github_join_sign_ins', 'github_join_checks']) state.storage.sql.exec(`DROP TABLE ${table}`);
      state.storage.sql.exec('ALTER TABLE installations DROP COLUMN account_number');
      expect(await new GitHubAppDO(state, env).joinState()).toMatchObject({ organizations: [{ organizationId: ORGANIZATION, installationId: INSTALLATION, state: 'ready' }] });
    });
    await letIn();
    await joined(THEO, 'theolind');
    expect(await index().projectMembers(bakery)).toEqual(expect.arrayContaining([expect.objectContaining({ principalId: 'p-ines', roleId: 'viewer' })]));
  });

  it('keeps an organization let in before rules were signed, and lets nobody new in from it until somebody confirms it', async () => {
    await letIn();
    await runInDurableObject(vault(), (_instance, state) => {
      state.storage.sql.exec('ALTER TABLE github_join_rules DROP COLUMN signed_rule');
      state.storage.sql.exec('ALTER TABLE github_kept_out DROP COLUMN login_unfound');
      new CredentialVaultDO(state, env);
    });
    const { page } = await askAs({ id: THEO });
    expect(await openGitSpace(owner)).toEqual([]);
    expect(await value(owner, 'team.join.get')).toMatchObject({ organizations: [{ on: true, confirmed: false }], keptOut: [] });
    expect(await needs()).toContain(`confirm-join:${ORGANIZATION}`);
    await letIn();
    await openGitSpace(owner);
    expect(await page.became()).toMatchObject({ status: 'in' });
  });
});
