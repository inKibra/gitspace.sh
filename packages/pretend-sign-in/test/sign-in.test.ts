// The built pretend Google in workerd (Miniflare), as the tenant loads it, used as an app uses the real one: found by its
// discovery document, a person chosen on its page, the code changed for tokens, and the token checked with its keys. A
// second copy, loaded later, goes on with what the first gave to keep.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify, type JSONWebKeySet, type JWK } from 'jose';
import { Miniflare } from 'miniflare';
import { buildPretendSignIn } from '../src/build.js';
import type { PretendAnswer, PretendRequest } from '../src/index.js';

const ISSUER = 'https://crumb.gitspace.test/pretend-google/oven', BACK = 'https://shop--oven.crumb.test/callback?from=google';
const client = { id: 'oven.pretend', secret: randomUUID() };
const people = [{ id: 'maya', name: 'Maya', role: 'Admin', email: 'oven.crumb+maya@gssh.test' }, { id: 'theo', name: 'Theo <b>', role: 'Customer', email: 'oven.crumb+theo@gssh.test' }];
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

/** An app at `BACK` talking to one pretend Google, which keeps what `kept` holds. */
function talk(loaded: Miniflare, state: { kept: string | null }, returnTo: string | null = BACK) {
  return async (path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<PretendAnswer> => {
    const request: PretendRequest = { method: init.method ?? 'GET', path, headers: init.headers ?? {}, body: init.body ?? null, issuer: ISSUER, workspace: 'oven', app: 'Crumb', client, returnTo, people, key, kept: state.kept };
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

it('signs a test person in as an app asks the real Google, and goes on in another copy', async () => {
  const state = { kept: null }, ask = talk(await copy(), state);
  const found: Record<string, string> = JSON.parse((await ask('/.well-known/openid-configuration')).body);
  expect(found).toMatchObject({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/o/oauth2/v2/auth`, token_endpoint: `${ISSUER}/oauth2/token` });

  const verifier = randomUUID() + randomUUID(), challenge = createHash('sha256').update(verifier).digest('base64url');
  const choice = await ask(`/o/oauth2/v2/auth?${query({ code_challenge: challenge, code_challenge_method: 'S256' })}`);
  expect(choice.status).toBe(200);
  expect(choice.body).toContain('Choose a test person');
  expect(choice.body).toContain('Theo &lt;b&gt;');
  expect(choice.body).not.toContain('Theo <b>');
  // What the button of the first person posts.
  const [first = ''] = choice.body.split('</form>');
  const fields = [...first.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/gu)].map(([, name = '', value = '']): [string, string] => [name, value.replaceAll('&amp;', '&')]);
  const chosen = await ask('/o/oauth2/v2/auth/callback', { method: 'POST', headers: form, body: new URLSearchParams(fields).toString() });
  const back = new URL(chosen.headers.location ?? '');
  expect(back.href.startsWith(BACK)).toBe(true);
  expect(back.searchParams.get('state')).toBe('s1');

  // The app's name for itself in the header, as many libraries send it, and in another copy of the worker.
  const later = talk(await copy(), state);
  const basic = (secret: string) => ({ ...form, authorization: `Basic ${btoa(`${encodeURIComponent(client.id)}:${encodeURIComponent(secret)}`)}` });
  const exchange = new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code') ?? '', redirect_uri: BACK, code_verifier: verifier }).toString();
  expect((await later('/oauth2/token', { method: 'POST', headers: basic('another'), body: exchange })).status).toBe(401);
  const given = await later('/oauth2/token', { method: 'POST', headers: basic(client.secret), body: exchange });
  const tokens: Record<string, string> = JSON.parse(given.body);
  const keys: JSONWebKeySet = JSON.parse((await later('/oauth2/v3/certs')).body);
  expect(Object.keys(keys.keys[0] ?? {})).not.toContain('d');
  const { payload } = await jwtVerify(tokens.id_token ?? '', createLocalJWKSet(keys), { issuer: ISSUER, audience: client.id });
  expect(payload).toMatchObject({ email: people[0]?.email, email_verified: true, name: 'Maya', groups: ['Admin'], nonce: 'n1', sub: expect.stringMatching(/^\d{21}$/u) });

  const third = talk(await copy(), state);
  const known = await third('/oauth2/v2/userinfo', { headers: { authorization: `Bearer ${tokens.access_token}` } });
  expect(JSON.parse(known.body)).toMatchObject({ sub: payload.sub, name: 'Maya', groups: ['Admin'] });
  // A code is good once.
  expect((await third('/oauth2/token', { method: 'POST', headers: basic(client.secret), body: exchange })).status).toBe(400);
}, 60_000);

it('asks whoever is named only to go on, and answers no address and no app but this workspace\'s', async () => {
  const loaded = await copy(), ask = talk(loaded, { kept: null });
  const named: Record<string, string>[] = [{ person: 'maya' }, { login_hint: 'Oven.Crumb+Maya@gssh.test' }];
  for (const more of named) {
    const { body } = await ask(`/o/oauth2/v2/auth?${query(more)}`);
    expect(body).toContain('Continue as Maya');
    expect(body).not.toContain('Theo');
    expect(body).toContain('error=access_denied&amp;state=s1');
  }
  expect((await ask(`/o/oauth2/v2/auth?${query({ client_id: 'another' })}`)).status).toBe(400);
  const elsewhere = talk(loaded, { kept: null }, null);
  const refused = await elsewhere(`/o/oauth2/v2/auth?${query({ redirect_uri: 'https://elsewhere.example/' })}`);
  expect(refused.status).toBe(400);
  expect(refused.body).not.toContain('<form');
  const posted = await elsewhere('/o/oauth2/v2/auth/callback', { method: 'POST', headers: form, body: new URLSearchParams({ client_id: client.id, redirect_uri: 'https://elsewhere.example/', email: people[0]?.email ?? '' }).toString() });
  expect([posted.status, posted.headers.location]).toEqual([400, undefined]);
  expect((await ask('/gmail/v1/users/me/messages')).status).toBe(404);
}, 60_000);
