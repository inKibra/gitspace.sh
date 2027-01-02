/**
 * The pretend sign-in of a project's test people: Google, Microsoft, Okta and Apple by `emulate` (`emulated.ts`), GitHub
 * and Slack by us (`written.ts`). The tenant's Worker Loader loads it, a copy for each workspace. It keeps nothing
 * between requests but the workspace's key: `answer` gets the people and what was kept, and gives back the response and
 * what to keep. Its page is GitSpace's own (`page.ts`). Only the sign-in is served; mail, calendars, repositories and the
 * rest of these services are not.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { SignInProviderId } from '@gitspace/protocol/test-people';
import { importJWK, type JWK } from 'jose';
import { ISSUER_PATHS } from './addresses.js';
import { emulated } from './emulated.js';
import { choicePage, PAGE_HEADERS, POSTING_HEADERS, postingPage, problemPage } from './page.js';
import { written } from './written.js';

/** A made-up user of the project's app. `role`: what the app is told as their group, where the provider tells one. */
export interface TestPerson { id: string; name: string; role: string; email: string }
export interface PretendRequest {
  provider: { id: SignInProviderId; name: string };
  method: string;
  /** Below the provider's own address, with its query: `/oauth2/token`. */
  path: string;
  headers: Readonly<Record<string, string>>;
  body: string | null;
  /** Where GitSpace serves the provider for this workspace. */
  address: string;
  /** The names of the workspace and of the project's app, for the page. */
  workspace: string;
  app: string;
  client: { id: string; secret: string };
  /** The address the request asks to be answered at if a code may go there; null where it may not. */
  returnTo: string | null;
  people: readonly TestPerson[];
  /** The private RS256 key its tokens are signed with. */
  key: JWK;
  /** What the last answer gave to keep; null at the first. */
  kept: string | null;
}
/** `posts`: the body is a page that posts the app's answer to `returnTo`. */
export interface PretendAnswer { status: number; headers: Record<string, string>; body: string; posts: boolean; kept: string }

declare global {
  /** The key `emulate` signs with, in place of one it would make itself (`build.ts`). */
  var pretendKey: { privateKey: CryptoKey; publicKey: CryptoKey } | undefined;
}

/** What a request is for. A `callback` is the choice made on our page, posted below the `authorize` address. */
export type Kind = 'authorize' | 'callback' | 'token' | 'discovery' | 'logout' | 'other';
const DISCOVERY = '/.well-known/openid-configuration', CALLBACK = '/callback';
/** All that is served, below each provider's address. */
const PATHS: Readonly<Record<SignInProviderId, Readonly<Record<string, Kind>>>> = {
  google: { [DISCOVERY]: 'discovery', '/o/oauth2/v2/auth': 'authorize', [`/o/oauth2/v2/auth${CALLBACK}`]: 'callback', '/oauth2/token': 'token', '/oauth2/v3/certs': 'other', '/oauth2/v2/userinfo': 'other', '/oauth2/revoke': 'other' },
  microsoft: {
    [`${ISSUER_PATHS.microsoft}${DISCOVERY}`]: 'discovery', '/oauth2/v2.0/authorize': 'authorize', [`/oauth2/v2.0/authorize${CALLBACK}`]: 'callback', '/oauth2/v2.0/token': 'token', '/oauth2/v2.0/logout': 'logout',
    '/discovery/v2.0/keys': 'other', '/oidc/userinfo': 'other', '/v1.0/me': 'other',
  },
  okta: {
    [`${ISSUER_PATHS.okta}${DISCOVERY}`]: 'discovery', '/oauth2/default/v1/authorize': 'authorize', [`/oauth2/default/v1/authorize${CALLBACK}`]: 'callback', '/oauth2/default/v1/token': 'token', '/oauth2/default/v1/logout': 'logout',
    '/oauth2/default/v1/keys': 'other', '/oauth2/default/v1/userinfo': 'other', '/oauth2/default/v1/revoke': 'other',
  },
  apple: { [DISCOVERY]: 'discovery', '/auth/authorize': 'authorize', [`/auth/authorize${CALLBACK}`]: 'callback', '/auth/token': 'token', '/auth/keys': 'other', '/auth/revoke': 'other' },
  github: { '/login/oauth/authorize': 'authorize', [`/login/oauth/authorize${CALLBACK}`]: 'callback', '/login/oauth/access_token': 'token', '/api/v3/user': 'other', '/api/v3/user/emails': 'other' },
  slack: { [DISCOVERY]: 'discovery', '/openid/connect/authorize': 'authorize', [`/openid/connect/authorize${CALLBACK}`]: 'callback', '/api/openid.connect.token': 'token', '/openid/connect/keys': 'other', '/api/openid.connect.userInfo': 'other' },
};
/** What the page carries of the app's request to the choice. */
const CARRIED = ['client_id', 'redirect_uri', 'scope', 'state', 'nonce', 'code_challenge', 'code_challenge_method', 'response_mode'];
type Answer = Omit<PretendAnswer, 'kept'>;
const pageAnswer = (status: number, body: string): Answer => ({ status, headers: { ...PAGE_HEADERS }, body, posts: false });

/** Where the app is answered; or the page that says why it gets no answer at all, for a client, an address or a way that
 * isn't good. */
function answeredAt(request: PretendRequest, asked: URLSearchParams): string | Answer {
  const { client, returnTo, provider: { name } } = request, id = asked.get('client_id') ?? '';
  if (id !== client.id) return pageAnswer(400, problemPage(request, 'Another app’s client ID', `The app asks as “${id}”. In this workspace its client ID is “${client.id}”: start the app again so that it gets it.`));
  if (returnTo === null) return pageAnswer(400, problemPage(request, 'Not an address of this app', `The app wants to be answered at “${asked.get('redirect_uri') ?? ''}”. The pretend ${name} answers only the workspace’s own addresses, this computer’s, and sites marked “Our app” in the project’s settings.`));
  const mode = asked.get('response_mode') || 'query';
  return mode === 'query' || mode === 'form_post' ? returnTo : pageAnswer(400, problemPage(request, 'Not supported', `The pretend ${name} answers in the address or by a form (response_mode=query or form_post), not by “${mode}”.`));
}
/** An app's address with a refusal. */
function refusalAt(returnTo: string, error: string, state: string | null): string {
  const url = new URL(returnTo);
  url.searchParams.set('error', error);
  if (state) url.searchParams.set('state', state);
  return url.href;
}

/** A request to begin a sign-in: the page to choose on, or why there is none. */
function beginning(request: PretendRequest, url: URL): Answer {
  const { app, people, provider: { id: provider, name } } = request, asked = (field: string) => url.searchParams.get(field) ?? '';
  const returnTo = answeredAt(request, url.searchParams);
  if (typeof returnTo !== 'string') return returnTo;
  // GitHub's own flow has only codes, and its apps needn't say so.
  if (asked('response_type') !== 'code' && !(provider === 'github' && asked('response_type') === '')) return pageAnswer(400, problemPage(request, 'Not supported', `The pretend ${name} gives the app a code (response_type=code) and nothing else.`));
  const fields = Object.fromEntries(CARRIED.map((field) => [field, asked(field)])), error = provider === 'apple' ? 'user_cancelled_authorize' : 'access_denied';
  const others = new URL(request.address + request.path);
  for (const field of ['person', 'login_hint', 'login']) others.searchParams.delete(field);
  // Empty: whoever's window this is, everybody is to choose from.
  others.searchParams.set('person', '');
  const wanted = asked('person') || asked('login_hint') || asked('login');
  return pageAnswer(200, choicePage(request, {
    app, people, me: people.find(({ id, email }) => id === wanted || email === wanted.toLowerCase()) ?? null, action: `${url.origin}${url.pathname}${CALLBACK}`, fields,
    refuse: asked('response_mode') === 'form_post' ? { ...fields, error } : refusalAt(returnTo, error, asked('state')), others: others.href,
  }));
}

/** The answer on its way to the app: in the address, or as a form for an app that asked for one. */
function back(request: PretendRequest, form: URLSearchParams, returnTo: string, location: string): Answer {
  if (form.get('response_mode') !== 'form_post') return { status: 302, headers: { location, 'cache-control': 'no-store' }, body: '', posts: false };
  const { searchParams } = new URL(location);
  const fields = Object.fromEntries(['code', 'error', 'state', 'user'].flatMap((name) => { const value = searchParams.get(name); return value === null ? [] : [[name, value]]; }));
  return { status: 200, headers: { ...POSTING_HEADERS }, body: postingPage(request, request.app, returnTo, fields), posts: true };
}

/** A posted body's fields. An app may name itself in the `Authorization` header, as discovery documents say. */
function formOf(headers: Headers, body: string): URLSearchParams {
  let form = new URLSearchParams(body);
  if ((headers.get('content-type') ?? '').includes('application/json')) {
    let json: unknown = null;
    try { json = JSON.parse(body); } catch { /* No fields: the provider says what is missing. */ }
    form = new URLSearchParams(Object.entries(json ?? {}).flatMap(([name, value]) => typeof value === 'string' ? [[name, value]] : []));
  }
  const basic = /^basic\s+(\S+)$/iu.exec(headers.get('authorization') ?? '')?.[1];
  headers.set('content-type', 'application/x-www-form-urlencoded');
  if (basic === undefined) return form;
  headers.delete('authorization');
  const [id = '', ...secret] = atob(basic).split(':').map((part) => decodeURIComponent(part));
  form.set('client_id', id);
  form.set('client_secret', secret.join(':'));
  return form;
}

export class PretendSignIn extends WorkerEntrypoint {
  async answer(request: PretendRequest): Promise<PretendAnswer> {
    const { provider, address, key, method, returnTo, people } = request, kept = request.kept ?? '{}';
    const url = new URL(address + request.path), path = url.pathname.slice(new URL(address).pathname.length), paths = PATHS[provider.id];
    const kind = Object.hasOwn(paths, path) ? paths[path] : undefined;
    const posted = kind === 'callback' || kind === 'token';
    if (kind === undefined || posted && method === 'GET') return { status: 404, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: 'not_found', error_description: `The pretend ${provider.name} only signs people in.` }), posts: false, kept };
    if (kind === 'authorize') return { ...beginning(request, url), kept };
    if (kind === 'logout' && returnTo === null && url.searchParams.has('post_logout_redirect_uri')) return { ...pageAnswer(400, problemPage(request, 'Not an address of this app', `The app wants people to go to “${url.searchParams.get('post_logout_redirect_uri')}” once they are signed out. The pretend ${provider.name} leads only to the app’s own addresses.`)), kept };

    const headers = new Headers(request.headers), form = request.body === null ? null : formOf(headers, request.body);
    let chosenFor: string | null = null;
    if (kind === 'callback' && form) {
      const at = answeredAt(request, form), error = form.get('error');
      if (typeof at !== 'string') return { ...at, kept };
      if (error !== null) return { ...back(request, form, at, refusalAt(at, error, form.get('state'))), kept };
      if (!people.some(({ email }) => email === form.get('email'))) return { ...pageAnswer(400, problemPage(request, 'Nobody of that name', 'The project has no such test person any more. Start the sign-in again in the app.')), kept };
      form.set('redirect_uri', at);
      chosenFor = at;
    }

    // A copy of this worker serves one workspace, whose key stays.
    if (globalThis.pretendKey === undefined) {
      const [privateKey, publicKey] = await Promise.all([importJWK(key, 'RS256'), importJWK({ kty: key.kty, n: key.n, e: key.e }, 'RS256', { extractable: true })]);
      if (!(privateKey instanceof CryptoKey) || !(publicKey instanceof CryptoKey)) throw new Error('The pretend sign-in needs an RSA key');
      globalThis.pretendKey = { privateKey, publicKey };
    }
    const asked = { path, search: url.search, headers, form, kind };
    const answered = await emulated(request, asked) ?? await written(request, asked, globalThis.pretendKey);
    const location = answered.response.headers.get('location');
    if (chosenFor !== null && form && location !== null) return { ...back(request, form, chosenFor, location), kept: answered.kept };
    return { status: answered.response.status, headers: Object.fromEntries(answered.response.headers), body: await answered.response.text(), posts: false, kept: answered.kept };
  }
}

export default { fetch: () => new Response('Not found', { status: 404 }) } satisfies ExportedHandler;
