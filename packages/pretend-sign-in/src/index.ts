/**
 * The pretend Google that a project's test people sign in with: `emulate`'s (vercel-labs, Apache 2.0), loaded by the
 * tenant's Worker Loader, a copy for each workspace. It keeps nothing between requests but the workspace's key: `answer`
 * gets the people and what was kept, and gives back the response and what to keep. Its page is GitSpace's own
 * (`page.ts`). Only the sign-in is served; the rest of `emulate`'s Google (Gmail, Calendar, Drive) is not.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import { createHash } from 'node:crypto';
import { createServer, deserializeValue, serializeValue } from '@emulators/core';
import { getGoogleStore, googlePlugin, seedFromConfig, type GoogleUser } from '@emulators/google';
import { importJWK, type JWK } from 'jose';
import { choicePage, problemPage } from './page.js';

/** A made-up user of the project's app. `role`: what the app is told as their group. */
export interface TestPerson { id: string; name: string; role: string; email: string }
export interface PretendRequest {
  method: string;
  /** Below the pretend Google's own address, with its query: `/oauth2/token`. */
  path: string;
  headers: Readonly<Record<string, string>>;
  body: string | null;
  /** The pretend Google's address, its issuer. */
  issuer: string;
  /** The names of the workspace and of the project's app, for the page. */
  workspace: string;
  app: string;
  client: { id: string; secret: string };
  /** The address of the request's `redirect_uri` if a code may go there; null where it may not. */
  returnTo: string | null;
  people: readonly TestPerson[];
  /** The private RS256 key its tokens are signed with. */
  key: JWK;
  /** What the last answer gave to keep; null at the first. */
  kept: string | null;
}
export interface PretendAnswer { status: number; headers: Record<string, string>; body: string; kept: string }

declare global {
  /** The key `emulate` signs with, in place of one it would make itself (`build.ts`). */
  var pretendKey: { privateKey: CryptoKey; publicKey: CryptoKey } | undefined;
}

const AUTHORIZE = '/o/oauth2/v2/auth';
const CHOSEN = `${AUTHORIZE}/callback`;
const TOKEN = '/oauth2/token';
/** What is served: the paths of the discovery document. */
const PATHS: Readonly<Record<string, true>> = {
  '/.well-known/openid-configuration': true, '/oauth2/v3/certs': true, [AUTHORIZE]: true, [CHOSEN]: true, [TOKEN]: true, '/oauth2/v2/userinfo': true, '/oauth2/revoke': true,
};
/** What it keeps: `emulate`'s own names for its codes and tokens, and how each says that it is over. */
const CODES = 'google.oauth.pendingCodes', ACCESS = 'google.oauth.accessTokens', REFRESH = 'google.oauth.refreshTokens';
const CODE_MS = 10 * 60_000;
/** Refresh tokens don't end; the oldest go. */
const REFRESH_KEPT = 200;
const PAGE = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'" };

/** The number Google would know a person by: always the same for the same test person. */
const subjectOf = (id: string) => `1${BigInt(`0x${createHash('sha256').update(id).digest('hex')}`).toString().slice(0, 20)}`;

/** A request to begin a sign-in: the page to choose on, or why there is none. */
function beginning(request: PretendRequest, url: URL): { status: number; body: string } {
  const { workspace, app, people, client, returnTo, issuer } = request;
  const asked = (name: string) => url.searchParams.get(name) ?? '';
  if (asked('client_id') !== client.id) return { status: 400, body: problemPage(workspace, 'Another app’s client ID', `The app asks as “${asked('client_id')}”. In this workspace its client ID is “${client.id}”: start the app again so that it gets it.`) };
  if (returnTo === null) return { status: 400, body: problemPage(workspace, 'Not an address of this app', `The app wants to be answered at “${asked('redirect_uri')}”. The pretend Google answers only the workspace’s own addresses, this computer’s, and sites marked “Our app” in the project’s settings.`) };
  if (asked('response_type') !== 'code') return { status: 400, body: problemPage(workspace, 'Not supported', 'The pretend Google gives the app a code (response_type=code) and nothing else.') };
  const refuse = new URL(returnTo);
  refuse.searchParams.set('error', 'access_denied');
  if (asked('state')) refuse.searchParams.set('state', asked('state'));
  const others = new URL(issuer + AUTHORIZE);
  for (const [name, value] of url.searchParams) if (name !== 'person' && name !== 'login_hint') others.searchParams.append(name, value);
  // Empty: whoever's window this is, everybody is to choose from.
  others.searchParams.set('person', '');
  const wanted = asked('person') || asked('login_hint');
  return {
    status: 200,
    body: choicePage({
      workspace, app, people, me: people.find(({ id, email }) => id === wanted || email === wanted.toLowerCase()) ?? null, action: issuer + CHOSEN, refuse: refuse.href, others: others.href,
      fields: Object.fromEntries(['client_id', 'redirect_uri', 'scope', 'state', 'nonce', 'code_challenge', 'code_challenge_method'].map((name) => [name, asked(name)])),
    }),
  };
}

/** An app may name itself in the `Authorization` header, as the discovery document says; `emulate` reads only the body. */
function withClient(headers: Headers, body: string): string {
  const basic = /^basic\s+(\S+)$/iu.exec(headers.get('authorization') ?? '')?.[1];
  if (basic === undefined) return body;
  headers.delete('authorization');
  const [id = '', ...secret] = atob(basic).split(':').map((part) => decodeURIComponent(part));
  const form = new URLSearchParams(body);
  form.set('client_id', id);
  form.set('client_secret', secret.join(':'));
  return form.toString();
}

export class PretendSignIn extends WorkerEntrypoint {
  async answer(request: PretendRequest): Promise<PretendAnswer> {
    const { issuer, client, people, returnTo, key, method } = request;
    const kept = request.kept ?? '{}';
    const url = new URL(issuer + request.path), path = url.pathname.slice(new URL(issuer).pathname.length);
    if (!Object.hasOwn(PATHS, path)) return { status: 404, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: 'not_found', error_description: 'The pretend Google only signs people in.' }), kept };
    if (path === AUTHORIZE) return { ...beginning(request, url), headers: { ...PAGE }, kept };

    // A copy of this worker serves one workspace, whose key stays.
    if (globalThis.pretendKey === undefined) {
      const [privateKey, publicKey] = await Promise.all([importJWK(key, 'RS256'), importJWK({ kty: key.kty, n: key.n, e: key.e }, 'RS256', { extractable: true })]);
      if (!(privateKey instanceof CryptoKey) || !(publicKey instanceof CryptoKey)) throw new Error('The pretend sign-in needs an RSA key');
      globalThis.pretendKey = { privateKey, publicKey };
    }

    const { app, store, tokenMap } = createServer(googlePlugin, { baseUrl: issuer });
    seedFromConfig(store, issuer, {
      users: people.map(({ name, email }) => ({ name, email })),
      oauth_clients: [{ client_id: client.id, client_secret: client.secret, name: request.app, redirect_uris: returnTo === null ? [] : [returnTo] }],
    });
    const { users } = getGoogleStore(store);
    for (const { id, email, role } of people) {
      const user = users.findOneBy('email', email);
      const more: Partial<GoogleUser> & { groups: string[] } = { uid: subjectOf(id), groups: [role] };
      if (user) users.update(user.id, more);
    }
    const before: Record<string, unknown> = JSON.parse(kept);
    for (const [name, value] of Object.entries(before)) store.setData(name, deserializeValue(value));
    const access = store.getData<Map<string, { email: string; scopes: string[]; expiresAt: number }>>(ACCESS);
    for (const [token, { email, scopes, expiresAt }] of access ?? []) {
      const user = users.findOneBy('email', email);
      if (user && expiresAt > Date.now()) tokenMap.set(token, { login: email, id: user.id, scopes });
      else access?.delete(token);
    }

    const headers = new Headers(request.headers);
    const body = request.body === null || path !== TOKEN ? request.body : withClient(headers, request.body);
    const response = await app.fetch(new Request(new URL(path + url.search, url.origin), { method, headers, body }));

    const codes = store.getData<Map<string, { created_at: number }>>(CODES);
    for (const [code, { created_at }] of codes ?? []) if (created_at < Date.now() - CODE_MS) codes?.delete(code);
    const refresh = store.getData<Map<string, unknown>>(REFRESH);
    for (const token of [...refresh?.keys() ?? []].slice(0, -REFRESH_KEPT)) refresh?.delete(token);
    return {
      status: response.status, headers: Object.fromEntries(response.headers), body: await response.text(),
      kept: JSON.stringify(Object.fromEntries([CODES, ACCESS, REFRESH].flatMap((name) => { const value = store.getData(name); return value === undefined ? [] : [[name, serializeValue(value)]]; }))),
    };
  }
}

export default { fetch: () => new Response('Not found', { status: 404 }) } satisfies ExportedHandler;
