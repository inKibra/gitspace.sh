// A project's test people and the pretend sign-ins of its workspaces (src/pretend-sign-ins.ts), through the account's public
// address and signed `/rpc` calls: a Lead makes them, everybody in the project sees them; the app in a workspace gets its
// client at the providers that are on; a person signs in and the code goes only to an address of that workspace's app.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SIGN_IN_PROVIDERS, type TestPeople } from '@gitspace/protocol/test-people';
import { hostedServiceSuffix, domainsFromSettings } from '@gitspace/protocol-environment/domains';
import { pretendVariables, testPeopleBlock } from '../src/pretend-sign-ins.js';
import { ProjectTestPeople } from '../src/project-test-people.js';
import { project, rpc, workspace, type TestClient } from './assistant-fixtures.js';
import { browser } from './fixtures/passkeys.js';
import { actAs } from './principals.js';

/** A signed-in browser of a new Member. */
async function person(): Promise<TestClient> {
  const from = await browser(), principalId = `p-member-${crypto.randomUUID()}`;
  await actAs(from.deviceId, principalId, 'member');
  return { ...from, principalId };
}
/** A refusal by the policy has no status of its own. */
const Answer = z.object({ status: z.string().default('refused'), value: z.custom<TestPeople>().optional(), error: z.unknown().optional() });
async function people(from: TestClient, path: 'get' | 'change', input: object) {
  return Answer.parse((await rpc(from, `projects.testPeople.${path}`, input)).body);
}
const authority = (projectId: string) => env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
/** The variables a command of `workspaceId` gets. */
const variables = async (projectId: string, workspaceId: string) => pretendVariables(env, workspaceId, await authority(projectId).testPeople());
const service = (workspaceId: string) => `https://shop--${workspaceId}${hostedServiceSuffix(domainsFromSettings(env), env.TENANT_ID)}/callback`;
/** The page an app at `returnTo` sends somebody to. */
const begin = (given: Record<string, string>, returnTo: string, more: Record<string, string> = {}) => SELF.fetch(`${given.GOOGLE_ISSUER}/o/oauth2/v2/auth?${new URLSearchParams({ client_id: given.GOOGLE_CLIENT_ID ?? '', redirect_uri: returnTo, response_type: 'code', scope: 'openid email', state: 's1', ...more })}`);
/** What the first form of a page posts, and where. */
function firstForm(page: string): { action: string; fields: URLSearchParams } {
  const plain = (text = '') => text.replaceAll('&quot;', '"').replaceAll('&amp;', '&'), [first = ''] = page.split('</form>');
  return {
    action: plain(/<form method="post" action="([^"]*)"/u.exec(first)?.[1]),
    fields: new URLSearchParams([...first.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/gu)].map(([, name, value]): [string, string] => [plain(name), plain(value)])),
  };
}

describe('a project\'s test people', () => {
  it('are made by a Lead, seen by everybody in the project with their address in a workspace, and by nobody else', async () => {
    const [mina, sam, theo] = [await person(), await person(), await person()];
    const { projectId } = await project(mina.principalId), oven = await workspace(projectId, 'oven');
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId, principalId: sam.principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    expect((await people(mina, 'get', { projectId, workspaceId: null })).value).toMatchObject({ people: [], providers: SIGN_IN_PROVIDERS.map(({ id, names }) => ({ id, on: id === 'google', names })), mayChange: true });
    // Nobody to sign in as: an app keeps the Google it has.
    expect(await variables(projectId, oven)).toEqual({});

    expect((await people(mina, 'change', { projectId, change: { kind: 'add', name: 'Zoë Lane', role: 'Admin' } })).value).toMatchObject({ people: [{ id: 'zoe-lane', name: 'Zoë Lane', role: 'Admin', email: null }] });
    expect((await people(mina, 'change', { projectId, change: { kind: 'add', name: 'zoe lane', role: '' } })).status).toBe('error');
    expect((await people(sam, 'change', { projectId, change: { kind: 'add', name: 'Ines', role: '' } })).status).not.toBe('ok');
    const seen = (await people(sam, 'get', { projectId, workspaceId: oven })).value;
    expect(seen).toMatchObject({ mayChange: false, people: [{ email: expect.stringContaining('zoe-lane') }] });
    expect((await people(theo, 'get', { projectId, workspaceId: null })).status).not.toBe('ok');
  });

  it('sign in through the providers that are on, whose variables the app gets under the names the project gives them', async () => {
    const mina = await person(), { projectId } = await project(mina.principalId), oven = await workspace(projectId, 'oven'), root = `${env.ACCOUNT_URL}/pretend/${oven}`;
    const change = (made: object) => people(mina, 'change', { projectId, change: made });
    await change({ kind: 'add', name: 'Maya', role: 'Admin' });
    const google = { GOOGLE_CLIENT_ID: `${oven}.pretend`, GOOGLE_CLIENT_SECRET: expect.any(String), GOOGLE_ISSUER: `${root}/google` };
    expect(await variables(projectId, oven)).toEqual(google);

    const okta = { id: 'AUTH_OKTA_ID', secret: 'AUTH_OKTA_SECRET', issuer: 'AUTH_OKTA_ISSUER' };
    const found = async (path: string) => (await SELF.fetch(`${root}${path}/.well-known/openid-configuration`)).status;
    expect(await found('/okta/oauth2/default')).toBe(404);
    for (const names of [{ ...okta, id: 'PATH' }, { ...okta, id: okta.secret }, { ...okta, id: 'GOOGLE_CLIENT_ID' }, { ...okta, issuer: 'SLACK_ISSUER' }]) expect((await change({ kind: 'provider', id: 'okta', on: true, names })).status).toBe('error');
    expect((await change({ kind: 'provider', id: 'okta', on: true, names: okta })).value?.providers.filter(({ on }) => on)).toMatchObject([{ id: 'google' }, { id: 'okta', names: okta }]);
    const both = await variables(projectId, oven);
    expect(both).toEqual({ ...google, AUTH_OKTA_ID: `${oven}.pretend`, AUTH_OKTA_SECRET: expect.any(String), AUTH_OKTA_ISSUER: `${root}/okta/oauth2/default` });
    expect(await (await SELF.fetch(`${both.AUTH_OKTA_ISSUER}/.well-known/openid-configuration`)).json()).toMatchObject({ issuer: both.AUTH_OKTA_ISSUER });
    const told = await testPeopleBlock(env, projectId, oven, await authority(projectId).testPeople());
    expect(told).toContain('- Okta: AUTH_OKTA_ID, AUTH_OKTA_SECRET, AUTH_OKTA_ISSUER');
    expect(told).not.toContain('Microsoft');

    await change({ kind: 'provider', id: 'google', on: false, names: SIGN_IN_PROVIDERS[0]?.names });
    expect(Object.keys(await variables(projectId, oven))).toEqual(Object.values(okta));
    expect([await found('/google'), await found('/okta/oauth2/default'), await found('/elsewhere')]).toEqual([404, 200, 404]);
  });

  it('keep the settings of the pretend Google a project had before there were others', async () => {
    const { projectId } = await project((await person()).principalId), names = { id: 'AUTH_GOOGLE_ID', secret: 'AUTH_GOOGLE_SECRET', issuer: 'AUTH_GOOGLE_ISSUER' };
    await runInDurableObject(authority(projectId), (_object, { storage }) => {
      storage.sql.exec('CREATE TABLE pretend_google(id INTEGER PRIMARY KEY CHECK(id=1), is_on INTEGER NOT NULL, names_json TEXT NOT NULL)');
      storage.sql.exec('INSERT INTO pretend_google(id,is_on,names_json) VALUES(1,0,?)', JSON.stringify(names));
      const carried = new ProjectTestPeople(storage, () => {});
      expect(carried.get().providers[0]).toEqual({ id: 'google', on: false, names });
      // What is changed from then on stays when the object starts again.
      carried.change({ kind: 'provider', id: 'google', on: true, names }, 'mina');
      expect(new ProjectTestPeople(storage, () => {}).get().providers[0]).toEqual({ id: 'google', on: true, names });
    });
  });
});

describe('a pretend sign-in of a workspace', () => {
  it('signs a test person in to the workspace\'s app, and gives a code to no other address', async () => {
    const mina = await person();
    const { projectId, name } = await project(mina.principalId), oven = await workspace(projectId, 'oven'), till = await workspace(projectId, 'till');
    // It has taken over what its Environment declares: there is no repository to read here.
    await authority(projectId).adoptSites([]);
    await people(mina, 'change', { projectId, change: { kind: 'add', name: 'Maya', role: 'Admin' } });
    const given = await variables(projectId, oven);

    for (const elsewhere of ['https://elsewhere.example/callback', service(till), `http://${new URL(service(oven)).host}/callback`, 'https://staging.crumb.example/callback', 'javascript:alert(1)']) {
      const refused = await begin(given, elsewhere);
      expect([refused.status, (await refused.text()).includes('<form')], elsewhere).toEqual([400, false]);
    }
    await authority(projectId).putSite({ pattern: 'staging.crumb.example', level: 'read', app: true, by: mina.principalId, allowed: true });
    for (const own of ['http://localhost:3000/callback', 'https://staging.crumb.example/callback', service(oven)]) expect((await begin(given, own)).status, own).toBe(200);

    const page = await (await begin(given, service(oven), { person: 'maya' })).text();
    expect(page).toContain('Continue as Maya');
    expect(page).toContain(name);
    // Her window of the cloud browser says who she is, unless somebody else was asked for there.
    const inHerWindow = (address: string) => SELF.fetch(address, { headers: { cookie: 'gitspace-pretend-person=maya' } }).then((response) => response.text());
    const address = `${given.GOOGLE_ISSUER}/o/oauth2/v2/auth?${new URLSearchParams({ client_id: given.GOOGLE_CLIENT_ID ?? '', redirect_uri: service(oven), response_type: 'code' })}`;
    const hers = await inHerWindow(address);
    expect(hers).toContain('Continue as Maya');
    const others = /<a class="link" href="([^"]+)">Somebody else<\/a>/u.exec(hers)?.[1]?.replaceAll('&amp;', '&') ?? '';
    expect(await inHerWindow(others)).toContain('Choose a test person');
    const post = (path: string, body: URLSearchParams) => SELF.fetch(`${given.GOOGLE_ISSUER}${path}`, { method: 'POST', body, redirect: 'manual' });
    const chosen = await post('/o/oauth2/v2/auth/callback', firstForm(page).fields);
    const back = new URL(chosen.headers.get('location') ?? '');
    expect([back.origin + back.pathname, back.searchParams.get('state')]).toEqual([service(oven), 's1']);

    const client = { client_id: given.GOOGLE_CLIENT_ID ?? '', client_secret: given.GOOGLE_CLIENT_SECRET ?? '' };
    const exchange = await post('/oauth2/token', new URLSearchParams({ ...client, grant_type: 'authorization_code', code: back.searchParams.get('code') ?? '', redirect_uri: service(oven) }));
    const tokens = z.object({ id_token: z.string(), access_token: z.string() }).parse(await exchange.json());
    const keys = z.custom<JSONWebKeySet>().parse(await (await SELF.fetch(`${given.GOOGLE_ISSUER}/oauth2/v3/certs`)).json());
    const { payload } = await jwtVerify(tokens.id_token, createLocalJWKSet(keys), { issuer: given.GOOGLE_ISSUER ?? '', audience: client.client_id });
    expect(payload).toMatchObject({ name: 'Maya', groups: ['Admin'] });
    // Nothing of it passes for the workspace itself, whose keys are others.
    const own = z.custom<JSONWebKeySet>().parse(await (await SELF.fetch(`${env.ACCOUNT_URL}/api/spaces/${oven}/.well-known/jwks.json`)).json());
    await expect(jwtVerify(tokens.id_token, createLocalJWKSet({ keys: own.keys ?? [] }))).rejects.toThrow();
    // Once removed, a person is signed in nowhere.
    await people(mina, 'change', { projectId, change: { kind: 'remove', id: 'maya' } });
    expect((await SELF.fetch(`${given.GOOGLE_ISSUER}/oauth2/v2/userinfo`, { headers: { authorization: `Bearer ${tokens.access_token}` } })).status).toBe(401);
  });

  it('posts an answer that the app wants as a form: to a service from the service\'s own address, once, elsewhere from here', async () => {
    const mina = await person(), { projectId } = await project(mina.principalId), oven = await workspace(projectId, 'oven'), till = await workspace(projectId, 'till');
    await people(mina, 'change', { projectId, change: { kind: 'add', name: 'Maya', role: 'Admin' } });
    await people(mina, 'change', { projectId, change: { kind: 'provider', id: 'apple', on: true, names: SIGN_IN_PROVIDERS.find(({ id }) => id === 'apple')?.names } });
    const given = await variables(projectId, oven);
    const choose = async (returnTo: string) => {
      const page = await SELF.fetch(`${given.APPLE_ISSUER}/auth/authorize?${new URLSearchParams({ client_id: given.APPLE_CLIENT_ID ?? '', redirect_uri: returnTo, response_type: 'code', response_mode: 'form_post', scope: 'name email', state: 's1' })}`);
      const { action, fields } = firstForm(await page.text());
      return SELF.fetch(action, { method: 'POST', body: fields, redirect: 'manual' });
    };
    const led = await choose(service(oven)), shownAt = new URL(led.headers.get('location') ?? '');
    expect([led.status, shownAt.origin]).toEqual([303, new URL(service(oven)).origin]);
    // Another workspace's address shows nothing of it.
    expect((await SELF.fetch(new URL(shownAt.pathname, service(till)).href)).status).toBe(404);
    const posted = firstForm(await (await SELF.fetch(shownAt.href)).text());
    expect([posted.action, posted.fields.get('state')]).toEqual([service(oven), 's1']);
    expect((await SELF.fetch(shownAt.href)).status).toBe(404);
    const exchange = await SELF.fetch(`${given.APPLE_ISSUER}/auth/token`, { method: 'POST', body: new URLSearchParams({ client_id: given.APPLE_CLIENT_ID ?? '', client_secret: 'signed-by-the-app', grant_type: 'authorization_code', code: posted.fields.get('code') ?? '', redirect_uri: service(oven) }) });
    expect(await exchange.json()).toMatchObject({ id_token: expect.any(String) });

    const here = await choose('http://localhost:3000/callback');
    expect([here.status, firstForm(await here.text()).action]).toEqual([200, 'http://localhost:3000/callback']);
  });
});
