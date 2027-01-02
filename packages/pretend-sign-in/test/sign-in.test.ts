// The built pretend sign-in in workerd (Miniflare), as the tenant loads it, used as an app uses the real providers: found
// by the discovery document where there is one, a person chosen on the page, the code changed for tokens, and the token
// checked with the published keys. A second copy, loaded later, goes on with what the first gave to keep.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify, type JSONWebKeySet, type JWK, type JWTPayload } from 'jose';
import { Miniflare } from 'miniflare';
import { SIGN_IN_PROVIDERS, type SignInProviderId } from '@gitspace/protocol/test-people';
import { ISSUER_PATHS, MICROSOFT_TENANT } from '../src/addresses.js';
import { buildPretendSignIn } from '../src/build.js';
import type { PretendAnswer, PretendRequest } from '../src/index.js';

const ROOT = 'https://crumb.gitspace.test/pretend/oven', BACK = 'https://shop--oven.crumb.test/callback?from=sign-in';
const client: { id: string; secret: string } = { id: 'oven.pretend', secret: randomUUID() };
const people = [{ id: 'maya', name: 'Maya Lane', role: 'Admin', email: 'oven.crumb+maya@gssh.test' }, { id: 'theo', name: 'Theo <b>', role: 'Customer', email: 'oven.crumb+theo@gssh.test' }];
let source = '', key: JWK, copies: Miniflare[] = [];

/** Another copy of the worker, as after a release or an idle time. */
async function copy(): Promise<Miniflare> {
  const loaded = new Miniflare({ workers: [
    { name: 'host', modules: true, compatibilityDate: '2026-02-01', compatibilityFlags: ['nodejs_compat'], serviceBindings: { PRETEND: { name: 'pretend', entrypoint: 'PretendSignIn' } },
      script: 'export default { async fetch(request, env) { return Response.json(await env.PRETEND.answer(await request.json())); } };' },
    { name: 'pretend', modules: true, compatibilityDate: '2026-02-01', compatibilityFlags: ['nodejs_compat'], script: source },
  ] });
  copies.push(loaded);
  return loaded;
}
beforeAll(async () => {
  source = await buildPretendSignIn();
  key = await exportJWK((await generateKeyPair('RS256', { extractable: true })).privateKey);
}, 60_000);
afterAll(async () => { await Promise.all(copies.map((loaded) => loaded.dispose())); });

type Ask = (path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<PretendAnswer>;
/** An app at `BACK` talking to one of the workspace's providers, all of which keep what `state` holds. */
function talk(loaded: Miniflare, state: { kept: string | null }, id: SignInProviderId, returnTo: string | null = BACK): Ask {
  return async (path, init = {}) => {
    const request: PretendRequest = {
      provider: { id, name: SIGN_IN_PROVIDERS.find((provider) => provider.id === id)?.name ?? id }, method: init.method ?? 'GET', path, headers: init.headers ?? {}, body: init.body ?? null,
      address: `${ROOT}/${id}`, workspace: 'oven', app: 'Crumb', client, returnTo, people, key, kept: state.kept,
    };
    const response = await loaded.dispatchFetch('http://host/', { method: 'POST', body: JSON.stringify(request) });
    const text = await response.text();
    if (!response.ok) throw new Error(text);
    const answer: PretendAnswer = JSON.parse(text);
    state.kept = answer.kept;
    return answer;
  };
}
const form = { 'content-type': 'application/x-www-form-urlencoded' };
const query = (more: Record<string, string> = {}) => new URLSearchParams({ client_id: client.id, redirect_uri: BACK, response_type: 'code', scope: 'openid email profile', state: 's1', nonce: 'n1', ...more }).toString();
/** What the first form of a page posts, and where. */
function firstForm(page: string): { action: string; fields: URLSearchParams } {
  const plain = (text = '') => text.replaceAll('&quot;', '"').replaceAll('&#39;', '\'').replaceAll('&amp;', '&'), [first = ''] = page.split('</form>');
  return {
    action: plain(/<form method="post" action="([^"]*)"/u.exec(first)?.[1]),
    fields: new URLSearchParams([...first.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/gu)].map(([, name, value]): [string, string] => [plain(name), plain(value)])),
  };
}
const basic = (secret: string) => ({ ...form, authorization: `Basic ${btoa(`${encodeURIComponent(client.id)}:${encodeURIComponent(secret)}`)}` });
/** An address of the provider `id`, as its documents name it, below where it is served. */
const below = (id: SignInProviderId, address = '') => { expect(address.startsWith(`${ROOT}/${id}/`)).toBe(true); return address.slice(`${ROOT}/${id}`.length); };
const discover = async (ask: Ask, id: SignInProviderId): Promise<Record<string, string>> => JSON.parse((await ask(`${ISSUER_PATHS[id]}/.well-known/openid-configuration`)).body);
/** Chooses the first person (Maya) on the page at `authorize`; gives the answer that leads back to the app. */
async function choose(ask: Ask, id: SignInProviderId, authorize: string, more: Record<string, string> = {}): Promise<PretendAnswer> {
  const page = await ask(`${authorize}?${query(more)}`);
  expect(page.status).toBe(200);
  const { action, fields } = firstForm(page.body);
  return ask(below(id, action), { method: 'POST', headers: form, body: fields.toString() });
}
const codeIn = ({ headers }: PretendAnswer) => new URL(headers.location ?? '').searchParams.get('code') ?? '';
const exchangeOf = (code: string, more: Record<string, string> = {}) => new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: BACK, ...more }).toString();
const verify = async (ask: Ask, id: SignInProviderId, idToken: string, jwks: string): Promise<JWTPayload> => {
  const keys: JSONWebKeySet = JSON.parse((await ask(jwks)).body);
  expect(Object.keys(keys.keys[0] ?? {})).not.toContain('d');
  return (await jwtVerify(idToken, createLocalJWKSet(keys), { issuer: `${ROOT}/${id}${ISSUER_PATHS[id]}`, audience: client.id })).payload;
};

it('signs a test person in as an app asks the real Google, and goes on in another copy', async () => {
  const state = { kept: null }, ask = talk(await copy(), state, 'google');
  const found = await discover(ask, 'google');
  expect(found).toMatchObject({ issuer: `${ROOT}/google`, authorization_endpoint: `${ROOT}/google/o/oauth2/v2/auth`, token_endpoint: `${ROOT}/google/oauth2/token` });

  const verifier = randomUUID() + randomUUID(), challenge = createHash('sha256').update(verifier).digest('base64url');
  const choice = await ask(`/o/oauth2/v2/auth?${query({ code_challenge: challenge, code_challenge_method: 'S256' })}`);
  expect(choice.body).toContain('Choose a test person');
  expect(choice.body).toContain('Theo &lt;b&gt;');
  expect(choice.body).not.toContain('Theo <b>');
  const chosen = await choose(ask, 'google', '/o/oauth2/v2/auth', { code_challenge: challenge, code_challenge_method: 'S256' });
  expect(chosen.headers.location?.startsWith(BACK)).toBe(true);
  expect(new URL(chosen.headers.location ?? '').searchParams.get('state')).toBe('s1');

  // The app's name for itself in the header, as many libraries send it, and in another copy of the worker.
  const later = talk(await copy(), state, 'google'), exchange = exchangeOf(codeIn(chosen), { code_verifier: verifier });
  expect((await later('/oauth2/token', { method: 'POST', headers: basic('another'), body: exchange })).status).toBe(401);
  const tokens: Record<string, string> = JSON.parse((await later('/oauth2/token', { method: 'POST', headers: basic(client.secret), body: exchange })).body);
  const payload = await verify(later, 'google', tokens.id_token ?? '', '/oauth2/v3/certs');
  expect(payload).toMatchObject({ email: people[0]?.email, email_verified: true, name: 'Maya Lane', groups: ['Admin'], nonce: 'n1', sub: expect.stringMatching(/^\d{21}$/u) });

  const third = talk(await copy(), state, 'google');
  const known = await third('/oauth2/v2/userinfo', { headers: { authorization: `Bearer ${tokens.access_token}` } });
  expect(JSON.parse(known.body)).toMatchObject({ sub: payload.sub, name: 'Maya Lane', groups: ['Admin'] });
  // A code is good once.
  expect((await third('/oauth2/token', { method: 'POST', headers: basic(client.secret), body: exchange })).status).toBe(400);
}, 60_000);

describe('another provider', () => {
  const cases: { id: SignInProviderId; claims: Record<string, unknown>; known: Record<string, unknown> }[] = [
    {
      id: 'microsoft', claims: { name: 'Maya Lane', preferred_username: people[0]?.email, tid: MICROSOFT_TENANT, oid: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/u), ver: '2.0', roles: ['Admin'] },
      known: { email: people[0]?.email, given_name: 'Maya', family_name: 'Lane' },
    },
    { id: 'okta', claims: { name: 'Maya Lane', email_verified: true, groups: ['Admin'], sub: expect.stringMatching(/^00u[0-9a-z]{17}$/u) }, known: { email: people[0]?.email, groups: ['Admin'] } },
    {
      id: 'slack', claims: { name: 'Maya Lane', 'https://slack.com/user_id': expect.stringMatching(/^U[0-9A-Z]{10}$/u), 'https://slack.com/team_id': expect.stringMatching(/^T[0-9A-Z]+$/u), at_hash: expect.any(String) },
      known: { ok: true, email: people[0]?.email, 'https://slack.com/team_name': 'Crumb' },
    },
  ];
  it.each(cases)('$id signs a test person in by its discovery document, with PKCE, and its code works once', async ({ id, claims, known }) => {
    const state = { kept: null }, ask = talk(await copy(), state, id), found = await discover(ask, id);
    expect(found.issuer).toBe(`${ROOT}/${id}${ISSUER_PATHS[id]}`);
    for (const [name, address] of Object.entries(found)) if (name.endsWith('_endpoint')) expect((await ask(below(id, address), { method: 'OPTIONS' })).status, name).not.toBe(404);
    const verifier = randomUUID() + randomUUID(), challenge = createHash('sha256').update(verifier).digest('base64url'), token = below(id, found.token_endpoint);
    const code = codeIn(await choose(ask, id, below(id, found.authorization_endpoint), { code_challenge: challenge, code_challenge_method: 'S256' }));
    const change = async (secret: string, more: Record<string, string>): Promise<Record<string, string>> => JSON.parse((await ask(token, { method: 'POST', headers: basic(secret), body: exchangeOf(code, more) })).body);
    for (const wrong of [await change('another', { code_verifier: verifier }), await change(client.secret, { code_verifier: 'guessed' }), await change(client.secret, {})]) expect(wrong).toMatchObject({ error: expect.any(String) });
    const tokens = await change(client.secret, { code_verifier: verifier });
    const payload = await verify(ask, id, tokens.id_token ?? '', below(id, found.jwks_uri));
    expect(payload).toMatchObject({ nonce: 'n1', email: people[0]?.email, ...claims });
    const headers = { authorization: `Bearer ${tokens.access_token}` };
    expect(JSON.parse((await ask(below(id, found.userinfo_endpoint), { headers })).body)).toMatchObject({ sub: payload.sub, ...known });
    if (id === 'microsoft') expect(JSON.parse((await ask('/v1.0/me', { headers })).body)).toMatchObject({ id: payload.oid, mail: people[0]?.email, displayName: 'Maya Lane' });
    expect(await change(client.secret, { code_verifier: verifier })).toMatchObject({ error: expect.any(String) });
  }, 60_000);

  it('apple posts its answer to the app, tells the name once, and takes the secret an app signs itself', async () => {
    const state = { kept: null }, ask = talk(await copy(), state, 'apple'), found = await discover(ask, 'apple'), more = { scope: 'name email', response_mode: 'form_post' };
    const authorize = below('apple', found.authorization_endpoint);
    const first = await choose(ask, 'apple', authorize, more), posted = firstForm(first.body);
    expect([first.status, first.posts, posted.action, posted.fields.get('state')]).toEqual([200, true, BACK, 's1']);
    expect(JSON.parse(posted.fields.get('user') ?? '')).toEqual({ name: { firstName: 'Maya', lastName: 'Lane' }, email: people[0]?.email });
    // The one script of that page is the one its policy names.
    const script = /<script>(.*)<\/script>/u.exec(first.body)?.[1] ?? '';
    expect(first.headers['content-security-policy']).toContain(`'sha256-${createHash('sha256').update(script).digest('base64')}'`);
    const change = (code: string, fields: Record<string, string>) => ask('/auth/token', { method: 'POST', headers: form, body: exchangeOf(code, { client_id: client.id, client_secret: 'eyJhbGciOiJFUzI1NiJ9.signed.by-the-app', ...fields }) });
    const code = posted.fields.get('code') ?? '';
    expect((await change(code, { client_id: 'another' })).status).toBe(400);
    const tokens: Record<string, string> = JSON.parse((await change(code, {})).body);
    expect(await verify(ask, 'apple', tokens.id_token ?? '', below('apple', found.jwks_uri))).toMatchObject({ email: people[0]?.email, nonce: 'n1', sub: expect.stringMatching(/^000000\.[0-9a-f]{32}\.0000$/u) });
    expect((await change(code, {})).status).toBe(400);
    const again = firstForm((await choose(ask, 'apple', authorize, { ...more, code_challenge: 'a-challenge', code_challenge_method: 'S256' })).body).fields;
    expect(again.has('user')).toBe(false);
    expect((await change(again.get('code') ?? '', { code_verifier: 'guessed' })).status).toBe(400);
    // Who refuses posts that too.
    const page = (await ask(`${authorize}?${query({ ...more, person: 'maya' })}`)).body, refuse = firstForm(page.slice(page.indexOf('</form>') + 7));
    expect(firstForm((await ask(below('apple', refuse.action), { method: 'POST', headers: form, body: refuse.fields.toString() })).body).fields.toString()).toBe('error=user_cancelled_authorize&state=s1');
  }, 60_000);

  it('github signs a test person in as a GitHub Enterprise Server does', async () => {
    const state = { kept: null }, ask = talk(await copy(), state, 'github'), json = { ...form, accept: 'application/json' };
    const change = async (code: string, secret = client.secret): Promise<Record<string, string>> => JSON.parse((await ask('/login/oauth/access_token', { method: 'POST', headers: json, body: exchangeOf(code, { client_id: client.id, client_secret: secret }) })).body);
    const code = codeIn(await choose(ask, 'github', '/login/oauth/authorize', { response_type: '', scope: 'read:user user:email' }));
    expect(await change(code, 'another')).toMatchObject({ error: 'incorrect_client_credentials' });
    const given = await change(code);
    expect(given).toMatchObject({ token_type: 'bearer', scope: 'read:user,user:email' });
    expect(await change(code)).toMatchObject({ error: 'bad_verification_code' });
    const headers = { authorization: `token ${given.access_token}` };
    expect(JSON.parse((await ask('/api/v3/user', { headers })).body)).toMatchObject({ login: 'maya', id: expect.any(Number), name: 'Maya Lane', email: people[0]?.email, type: 'User' });
    expect(JSON.parse((await ask('/api/v3/user/emails', { headers })).body)).toEqual([{ email: people[0]?.email, primary: true, verified: true, visibility: 'public' }]);
    // Without `Accept` GitHub answers as a form, and without the scope it keeps the addresses to itself.
    const plain = await ask('/login/oauth/access_token', { method: 'POST', headers: form, body: exchangeOf(codeIn(await choose(ask, 'github', '/login/oauth/authorize', { scope: 'read:user' })), { client_id: client.id, client_secret: client.secret }) });
    expect((await ask('/api/v3/user/emails', { headers: { authorization: `Bearer ${new URLSearchParams(plain.body).get('access_token')}` } })).status).toBe(404);
  }, 60_000);

  it('knows nothing of a code or a token that another gave out, and only signs people in', async () => {
    const state = { kept: null }, loaded = await copy(), google = talk(loaded, state, 'google');
    const code = codeIn(await choose(google, 'google', '/o/oauth2/v2/auth'));
    const at: { id: SignInProviderId; token: string; known: string; beyond: string }[] = [
      { id: 'microsoft', token: '/oauth2/v2.0/token', known: '/oidc/userinfo', beyond: '/v1.0/users/maya' }, { id: 'okta', token: '/oauth2/default/v1/token', known: '/oauth2/default/v1/userinfo', beyond: '/api/v1/users' },
      { id: 'apple', token: '/auth/token', known: '', beyond: '/auth/userinfo' }, { id: 'github', token: '/login/oauth/access_token', known: '/api/v3/user', beyond: '/api/v3/user/repos' },
      { id: 'slack', token: '/api/openid.connect.token', known: '/api/openid.connect.userInfo', beyond: '/api/chat.postMessage' },
    ];
    const body = exchangeOf(code, { client_id: client.id, client_secret: client.secret }), headers = { ...form, accept: 'application/json' };
    for (const { id, token } of at) expect(JSON.parse((await talk(loaded, state, id)(token, { method: 'POST', headers, body })).body), id).toMatchObject({ error: expect.any(String) });
    const { access_token }: Record<string, string> = JSON.parse((await google('/oauth2/token', { method: 'POST', headers, body })).body);
    expect(access_token).toEqual(expect.any(String));
    for (const { id, known, beyond } of at) {
      const ask = talk(loaded, state, id), refused = known === '' ? null : await ask(known, { headers: { authorization: `Bearer ${access_token}` } });
      if (refused) expect(refused.status === 401 || JSON.parse(refused.body).ok === false, id).toBe(true);
      const missing = await ask(beyond);
      expect([missing.status, missing.body.includes('only signs people in')], id).toEqual([404, true]);
    }
    // And Google still knows its own.
    expect((await google('/oauth2/v2/userinfo', { headers: { authorization: `Bearer ${access_token}` } })).status).toBe(200);
  }, 60_000);

  const pages: [SignInProviderId, string, string][] = [['google', 'Google', '/o/oauth2/v2/auth'], ['microsoft', 'Microsoft', '/oauth2/v2.0/authorize'], ['okta', 'Okta', '/oauth2/default/v1/authorize'], ['apple', 'Apple', '/auth/authorize'], ['github', 'GitHub', '/login/oauth/authorize'], ['slack', 'Slack', '/openid/connect/authorize']];
  it.each(pages)('%s asks on our page, and answers no address and no app but this workspace\'s', async (id, name, authorize) => {
    const loaded = await copy(), ask = talk(loaded, { kept: null }, id), { body } = await ask(`${authorize}?${query()}`);
    expect(body).toContain(`Pretend ${name}, for test people of the workspace “oven”. Nothing here reaches ${name}.`);
    expect((await ask(`${authorize}?${query({ client_id: 'another' })}`)).status).toBe(400);
    expect((await ask(`${authorize}?${query({ response_type: 'token' })}`)).status).toBe(400);
    const elsewhere = talk(loaded, { kept: null }, id, null), refused = await elsewhere(`${authorize}?${query({ redirect_uri: 'https://elsewhere.example/' })}`);
    expect([refused.status, refused.body.includes('Not an address of this app'), refused.body.includes('<form')]).toEqual([400, true, false]);
    const posted = await elsewhere(`${authorize}/callback`, { method: 'POST', headers: form, body: query({ redirect_uri: 'https://elsewhere.example/', email: people[0]?.email ?? '' }) });
    expect([posted.status, posted.headers.location]).toEqual([400, undefined]);
  }, 60_000);
});

it('asks whoever is named only to go on', async () => {
  const ask = talk(await copy(), { kept: null }, 'google');
  const named: Record<string, string>[] = [{ person: 'maya' }, { login_hint: 'Oven.Crumb+Maya@gssh.test' }];
  for (const more of named) {
    const { body } = await ask(`/o/oauth2/v2/auth?${query(more)}`);
    expect(body).toContain('Continue as Maya');
    expect(body).not.toContain('Theo');
    expect(body).toContain('error=access_denied&amp;state=s1');
  }
  expect((await ask('/gmail/v1/users/me/messages')).status).toBe(404);
}, 60_000);
