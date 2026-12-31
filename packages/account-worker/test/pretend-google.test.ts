// A project's test people and the pretend Google of its workspaces (src/pretend-google.ts), through the account's public
// address and signed `/rpc` calls: a Lead makes them, everybody in the project sees them; the app in a workspace gets its
// client; a person signs in and the code goes only to an address of that workspace's app.
import { env, SELF } from 'cloudflare:test';
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { TestPeople } from '@gitspace/protocol/test-people';
import { hostedServiceSuffix, domainsFromSettings } from '@gitspace/protocol-environment/domains';
import { pretendVariables } from '../src/pretend-google.js';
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

describe('a project\'s test people', () => {
  it('are made by a Lead, seen by everybody in the project with their address in a workspace, and by nobody else', async () => {
    const [mina, sam, theo] = [await person(), await person(), await person()];
    const { projectId } = await project(mina.principalId), oven = await workspace(projectId, 'oven');
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId, principalId: sam.principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    expect((await people(mina, 'get', { projectId, workspaceId: null })).value).toMatchObject({ people: [], google: { on: true }, mayChange: true });
    // Nobody to sign in as: an app keeps the Google it has.
    expect(await variables(projectId, oven)).toEqual({});

    expect((await people(mina, 'change', { projectId, change: { kind: 'add', name: 'Zoë Lane', role: 'Admin' } })).value).toMatchObject({ people: [{ id: 'zoe-lane', name: 'Zoë Lane', role: 'Admin', email: null }] });
    expect((await people(mina, 'change', { projectId, change: { kind: 'add', name: 'zoe lane', role: '' } })).status).toBe('error');
    expect((await people(sam, 'change', { projectId, change: { kind: 'add', name: 'Ines', role: '' } })).status).not.toBe('ok');
    const seen = (await people(sam, 'get', { projectId, workspaceId: oven })).value;
    expect(seen).toMatchObject({ mayChange: false, people: [{ email: expect.stringContaining('zoe-lane') }] });
    expect((await people(theo, 'get', { projectId, workspaceId: null })).status).not.toBe('ok');

    expect(await variables(projectId, oven)).toEqual({ GOOGLE_CLIENT_ID: `${oven}.pretend`, GOOGLE_CLIENT_SECRET: expect.any(String), GOOGLE_ISSUER: `${env.ACCOUNT_URL}/pretend-google/${oven}` });
    const names = { id: 'AUTH_GOOGLE_ID', secret: 'AUTH_GOOGLE_SECRET', issuer: 'AUTH_GOOGLE_ISSUER' };
    expect((await people(mina, 'change', { projectId, change: { kind: 'google', on: true, names: { ...names, id: 'PATH' } } })).status).toBe('error');
    expect((await people(mina, 'change', { projectId, change: { kind: 'google', on: true, names } })).status).toBe('ok');
    expect(Object.keys(await variables(projectId, oven))).toEqual(Object.values(names));
    await people(mina, 'change', { projectId, change: { kind: 'google', on: false, names } });
    expect(await variables(projectId, oven)).toEqual({});
    expect((await SELF.fetch(`${env.ACCOUNT_URL}/pretend-google/${oven}/.well-known/openid-configuration`)).status).toBe(404);
  });
});

describe('the pretend Google of a workspace', () => {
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
    const others = /<a href="([^"]+)">Somebody else<\/a>/u.exec(hers)?.[1]?.replaceAll('&amp;', '&') ?? '';
    expect(await inHerWindow(others)).toContain('Choose a test person');
    const fields = [...page.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/gu)].map(([, field = '', value = '']): [string, string] => [field, value.replaceAll('&amp;', '&')]);
    const post = (path: string, body: URLSearchParams) => SELF.fetch(`${given.GOOGLE_ISSUER}${path}`, { method: 'POST', body, redirect: 'manual' });
    const chosen = await post('/o/oauth2/v2/auth/callback', new URLSearchParams(fields));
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
});
