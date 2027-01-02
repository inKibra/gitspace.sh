// GitHub and Slack, written here. `emulate`'s GitHub is half a megabyte of repositories and issues around the four
// addresses a sign-in needs, and its Slack has no Sign in with Slack. GitHub is its OAuth app flow and REST API as a
// GitHub Enterprise Server serves them (docs.github.com/apps/oauth-apps); Slack is its OpenID Connect
// (docs.slack.dev/authentication/sign-in-with-slack).
import { createHash, randomBytes } from 'node:crypto';
import { Store } from '@emulators/core';
import { exportJWK, SignJWT } from 'jose';
import type { Kind, PretendRequest, TestPerson } from './index.js';
import { digestOf, keep, load, mapOf, nameParts, provesCode, type Pending, type Token } from './kept.js';

interface Code extends Pending { email: string; scope: string; nonce: string | null }
interface Asked { path: string; headers: Headers; form: URLSearchParams | null }
/** Neither gives a token an end by itself; a working day is enough to try an app. */
const TOKEN_MS = 8 * 3_600_000;
const SLACK_KEY = 'pretend-slack-1';
const SLACK_TEAM = 'T0PRETEND';

/** Who chose: a code for the app, at its own address. */
function giveCode(store: Store, request: PretendRequest, form: URLSearchParams): Response {
  const redirectUri = form.get('redirect_uri') ?? '', state = form.get('state'), code = Buffer.from(randomBytes(20)).toString('hex'), back = new URL(redirectUri);
  mapOf<Code>(store, request, 'pendingCodes').set(code, {
    email: form.get('email') ?? '', scope: form.get('scope') ?? '', redirectUri, nonce: form.get('nonce') || null,
    codeChallenge: form.get('code_challenge') || null, codeChallengeMethod: form.get('code_challenge_method') || null, created_at: Date.now(),
  });
  back.searchParams.set('code', code);
  if (state) back.searchParams.set('state', state);
  return new Response(null, { status: 302, headers: { location: back.href } });
}
/** Changes a code for a token, once; null for one that isn't good. */
function takeCode(store: Store, request: PretendRequest, form: URLSearchParams, prefix: string): { token: string; code: Code; person: TestPerson; scopes: string[] } | null {
  const codes = mapOf<Code>(store, request, 'pendingCodes'), given = form.get('code') ?? '', code = codes.get(given);
  const person = request.people.find(({ email }) => email === code?.email);
  if (!code || !person || !provesCode(code, form)) return null;
  codes.delete(given);
  const token = `${prefix}${Buffer.from(randomBytes(18)).toString('hex')}`, scopes = code.scope.split(/[\s,]+/u).filter((scope) => scope !== '');
  mapOf<Token>(store, request, 'tokens').set(token, { email: person.email, scopes, expiresAt: Date.now() + TOKEN_MS });
  return { token, code, person, scopes };
}
/** Whose token a request carries. */
function bearer(store: Store, request: PretendRequest, { headers, form }: Asked): { person: TestPerson; scopes: string[] } | null {
  const token = /^(?:bearer|token)\s+(\S+)$/iu.exec(headers.get('authorization') ?? '')?.[1] ?? form?.get('token') ?? '';
  const held = mapOf<Token>(store, request, 'tokens').get(token), person = request.people.find(({ email }) => email === held?.email);
  return held && person ? { person, scopes: held.scopes } : null;
}

const GITHUB_DOCS = 'https://docs.github.com/rest';
/** As GitHub answers, an error at the token address has status 200. */
function githubToken(store: Store, request: PretendRequest, { headers, form }: Asked): Response {
  const asked = form ?? new URLSearchParams();
  const answered = (fields: Record<string, string>) => (headers.get('accept') ?? '').includes('json') ? Response.json(fields) : new Response(new URLSearchParams(fields));
  if (asked.get('client_id') !== request.client.id || asked.get('client_secret') !== request.client.secret) return answered({ error: 'incorrect_client_credentials', error_description: 'The client_id and/or client_secret passed are incorrect.' });
  const taken = takeCode(store, request, asked, 'gho_');
  return answered(taken ? { access_token: taken.token, token_type: 'bearer', scope: taken.scopes.join(',') } : { error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' });
}
function githubApi(store: Store, request: PretendRequest, asked: Asked): Response {
  const who = bearer(store, request, asked);
  if (!who) return Response.json({ message: 'Bad credentials', documentation_url: GITHUB_DOCS, status: '401' }, { status: 401 });
  const { person: { id: login, name, email }, scopes } = who, headers = { 'x-oauth-scopes': scopes.join(', ') };
  if (asked.path === '/api/v3/user/emails') {
    return scopes.includes('user') || scopes.includes('user:email') ? Response.json([{ email, primary: true, verified: true, visibility: 'public' }], { headers })
      : Response.json({ message: 'Not Found', documentation_url: GITHUB_DOCS, status: '404' }, { status: 404, headers });
  }
  const url = `${request.address}/api/v3/users/${login}`, id = 100_000_000 + Number.parseInt(digestOf('github', login).slice(0, 12), 16) % 100_000_000;
  return Response.json({
    login, id, node_id: Buffer.from(`04:User${id}`).toString('base64'), avatar_url: '', gravatar_id: '', url, html_url: `${request.address}/${login}`,
    followers_url: `${url}/followers`, following_url: `${url}/following{/other_user}`, gists_url: `${url}/gists{/gist_id}`, starred_url: `${url}/starred{/owner}{/repo}`, subscriptions_url: `${url}/subscriptions`,
    organizations_url: `${url}/orgs`, repos_url: `${url}/repos`, events_url: `${url}/events{/privacy}`, received_events_url: `${url}/received_events`,
    type: 'User', site_admin: false, name, company: null, blog: '', location: null, email, hireable: null, bio: null, twitter_username: null,
    public_repos: 0, public_gists: 0, followers: 0, following: 0, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  }, { headers });
}

/** What Slack tells of a person, by what the app asked for. */
function slackClaims({ app }: PretendRequest, { id, name, email }: TestPerson, scopes: readonly string[]): Record<string, unknown> {
  const user = `U${digestOf('slack', id).slice(0, 10).toUpperCase()}`, [given_name, family_name] = nameParts(name);
  return {
    sub: user, 'https://slack.com/user_id': user, 'https://slack.com/team_id': SLACK_TEAM,
    ...scopes.includes('email') ? { email, email_verified: true, date_email_verified: 1_767_225_600 } : {},
    ...scopes.includes('profile') ? { name, given_name, family_name, locale: 'en-US', 'https://slack.com/team_name': app, 'https://slack.com/team_domain': 'pretend' } : {},
  };
}
/** As with all of Slack's API, an error has status 200 and `ok: false`. */
async function slackToken(store: Store, request: PretendRequest, { form }: Asked, privateKey: CryptoKey): Promise<Response> {
  const asked = form ?? new URLSearchParams(), refused = (error: string) => Response.json({ ok: false, error });
  if (asked.get('client_id') !== request.client.id) return refused('invalid_client_id');
  if (asked.get('client_secret') !== request.client.secret) return refused('bad_client_secret');
  if ((asked.get('grant_type') ?? 'authorization_code') !== 'authorization_code') return refused('invalid_grant_type');
  const taken = takeCode(store, request, asked, 'xoxp-');
  if (!taken) return refused('invalid_code');
  const now = Math.floor(Date.now() / 1000);
  const id_token = await new SignJWT({
    ...slackClaims(request, taken.person, taken.scopes), auth_time: now, ...taken.code.nonce === null ? {} : { nonce: taken.code.nonce },
    at_hash: Buffer.from(createHash('sha256').update(taken.token).digest('hex').slice(0, 32), 'hex').toString('base64url'),
  }).setProtectedHeader({ alg: 'RS256', kid: SLACK_KEY, typ: 'JWT' }).setIssuer(request.address).setAudience(request.client.id).setIssuedAt(now).setExpirationTime('1h').sign(privateKey);
  return Response.json({ ok: true, access_token: taken.token, token_type: 'Bearer', id_token });
}
const slackDiscovery = (address: string) => ({
  issuer: address, authorization_endpoint: `${address}/openid/connect/authorize`, token_endpoint: `${address}/api/openid.connect.token`, userinfo_endpoint: `${address}/api/openid.connect.userInfo`, jwks_uri: `${address}/openid/connect/keys`,
  scopes_supported: ['openid', 'profile', 'email'], response_types_supported: ['code'], response_modes_supported: ['query'], grant_types_supported: ['authorization_code'], subject_types_supported: ['public'],
  id_token_signing_alg_values_supported: ['RS256'], claims_supported: ['sub', 'auth_time', 'iss'], claims_parameter_supported: false, request_parameter_supported: false, request_uri_parameter_supported: false,
  token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
});

/** Answers `asked`, a request below GitHub's or Slack's address that `index.ts` lets through. */
export async function written(request: PretendRequest, asked: Asked & { kind: Kind }, keys: { privateKey: CryptoKey; publicKey: CryptoKey }): Promise<{ response: Response; kept: string }> {
  const store = new Store(), slack = request.provider.id === 'slack';
  load(store, request);
  let response: Response;
  if (request.method === 'OPTIONS') response = new Response(null, { status: 204 });
  else if (asked.kind === 'callback') response = giveCode(store, request, asked.form ?? new URLSearchParams());
  else if (asked.kind === 'token') response = slack ? await slackToken(store, request, asked, keys.privateKey) : githubToken(store, request, asked);
  else if (asked.kind === 'discovery') response = Response.json(slackDiscovery(request.address));
  else if (!slack) response = githubApi(store, request, asked);
  else if (asked.path === '/openid/connect/keys') response = Response.json({ keys: [{ ...await exportJWK(keys.publicKey), kid: SLACK_KEY, use: 'sig', alg: 'RS256' }] });
  else {
    const who = bearer(store, request, asked);
    response = Response.json(who ? { ok: true, ...slackClaims(request, who.person, who.scopes) } : { ok: false, error: 'invalid_auth' });
  }
  return { response, kept: keep(store, request) };
}
