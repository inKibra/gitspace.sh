// Google, Microsoft, Okta and Apple, as `emulate` (vercel-labs, Apache 2.0) plays them. `build.ts` has what is changed in
// its code.
import { createHash } from 'node:crypto';
import { createServer, type ServicePlugin, type Store } from '@emulators/core';
import { applePlugin, getAppleStore, seedFromConfig as seedApple } from '@emulators/apple';
import { getGoogleStore, googlePlugin, seedFromConfig as seedGoogle, type GoogleUser } from '@emulators/google';
import { getMicrosoftStore, microsoftPlugin, seedFromConfig as seedMicrosoft, type MicrosoftUser } from '@emulators/microsoft';
import { oktaPlugin, seedFromConfig as seedOkta } from '@emulators/okta';
import type { SignInProviderId } from '@gitspace/protocol/test-people';
import { MICROSOFT_TENANT } from './addresses.js';
import type { Kind, PretendRequest } from './index.js';
import { digestOf, keep, load, mapOf, nameParts, provesCode, type Pending, type Token } from './kept.js';

/** `seed`: puts the project's people and its app there. `discovery`: what its discovery document says otherwise, since not
 * all of `emulate` is served. */
interface Emulated { plugin: ServicePlugin; seed(store: Store, request: PretendRequest): void; discovery: Readonly<Record<string, unknown>> }
const TOKEN_MS = 3_600_000;
const SERVED = { response_modes_supported: ['query', 'form_post'], grant_types_supported: ['authorization_code', 'refresh_token'] };
const uuidOf = (hex: string) => [hex.slice(0, 8), hex.slice(8, 12), `4${hex.slice(13, 16)}`, `8${hex.slice(17, 20)}`, hex.slice(20, 32)].join('-');
const clientOf = ({ client, app, returnTo }: PretendRequest) => ({ client_id: client.id, client_secret: client.secret, name: app, redirect_uris: returnTo === null ? [] : [returnTo] });

const EMULATED: Readonly<Partial<Record<SignInProviderId, Emulated>>> = {
  google: {
    plugin: googlePlugin, discovery: {},
    seed(store, request) {
      seedGoogle(store, request.address, { users: request.people.map(({ name, email }) => ({ name, email })), oauth_clients: [clientOf(request)] });
      const { users } = getGoogleStore(store);
      for (const { id, email, role } of request.people) {
        const user = users.findOneBy('email', email);
        const more: Partial<GoogleUser> & { groups?: string[] } = { uid: `1${BigInt(`0x${createHash('sha256').update(id).digest('hex')}`).toString().slice(0, 20)}`, ...(role === '' ? {} : { groups: [role] }) };
        if (user) users.update(user.id, more);
      }
    },
  },
  microsoft: {
    plugin: microsoftPlugin, discovery: SERVED,
    seed(store, request) {
      seedMicrosoft(store, request.address, { users: request.people.map(({ name, email }) => ({ name, email, tenant_id: MICROSOFT_TENANT })), oauth_clients: [{ ...clientOf(request), tenant_id: MICROSOFT_TENANT }] });
      const { users } = getMicrosoftStore(store);
      for (const { id, email, role } of request.people) {
        const user = users.findOneBy('email', email), digest = digestOf('microsoft', id);
        const more: Partial<MicrosoftUser> & { sub: string; roles?: string[] } = { oid: uuidOf(digest), sub: Buffer.from(digest, 'hex').toString('base64url'), ...(role === '' ? {} : { roles: [role] }) };
        if (user) users.update(user.id, more);
      }
    },
  },
  okta: {
    plugin: oktaPlugin,
    discovery: { ...SERVED, token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'], introspection_endpoint: undefined, introspection_endpoint_auth_methods_supported: undefined, registration_endpoint: undefined },
    seed(store, request) {
      const userOf = (id: string) => `00u${digestOf('okta', id).slice(0, 17)}`, groupOf = (role: string) => `00g${digestOf('okta-group', role).slice(0, 17)}`;
      const inGroups = request.people.filter(({ role }) => role !== '');
      seedOkta(store, request.address, {
        authorization_servers: [{ id: 'default', name: 'default' }],
        users: request.people.map(({ id, name, email }) => { const [first_name, last_name] = nameParts(name); return { okta_id: userOf(id), login: email, email, first_name, last_name, display_name: name }; }),
        groups: inGroups.map(({ role }) => ({ okta_id: groupOf(role), name: role })),
        group_memberships: inGroups.map(({ id, role }) => ({ group_okta_id: groupOf(role), user_okta_id: userOf(id) })),
        oauth_clients: [clientOf(request)],
      });
    },
  },
  apple: {
    plugin: applePlugin, discovery: { response_modes_supported: SERVED.response_modes_supported },
    seed(store, request) {
      seedApple(store, request.address, { users: request.people.map(({ name, email }) => ({ name, email })), oauth_clients: [{ ...clientOf(request), team_id: 'PRETEND' }] });
      const { users } = getAppleStore(store);
      for (const { id, email } of request.people) {
        const user = users.findOneBy('email', email);
        if (user) users.update(user.id, { uid: `000000.${digestOf('apple', id).slice(0, 32)}.0000` });
      }
    },
  },
};

const refused = (status: number, error: string, error_description: string) => Response.json({ error, error_description }, { status });

/** Why an app gets no token, where `emulate` would not say so itself; null to ask it. */
function tokenRefusal(store: Store, request: PretendRequest, form: URLSearchParams): Response | null {
  const grant = form.get('grant_type');
  if (grant !== 'authorization_code' && grant !== 'refresh_token') return refused(400, 'unsupported_grant_type', 'Only authorization_code and refresh_token are supported.');
  // An app signs its own secret for the real Apple, with a key that only Apple could check: any secret is good.
  if (request.provider.id === 'apple' && (form.get('client_id') !== request.client.id || (form.get('client_secret') ?? '') === '')) return refused(400, 'invalid_client', 'The client_id is another app’s, or the client_secret is missing.');
  const pending = mapOf<Pending>(store, request, 'pendingCodes').get(form.get('code') ?? '');
  return pending && !provesCode(pending, form) ? refused(400, 'invalid_grant', 'The code was given for another address, or to somebody with another code_verifier.') : null;
}

/** Answers `asked`, a request below the provider's address; null for a provider that is `written.ts`'s. */
export async function emulated(request: PretendRequest, asked: { path: string; search: string; headers: Headers; form: URLSearchParams | null; kind: Kind }): Promise<{ response: Response; kept: string } | null> {
  const provider = EMULATED[request.provider.id];
  if (!provider) return null;
  const { app, store, tokenMap } = createServer(provider.plugin, { baseUrl: request.address });
  provider.seed(store, request);
  load(store, request);
  const tokens = mapOf<Token>(store, request, 'tokens');
  for (const [token, { email, scopes }] of tokens) tokenMap.set(token, { login: email, id: 1 + request.people.findIndex((person) => person.email === email), scopes });

  const sent = asked.form && new URLSearchParams(asked.form);
  // Who chose is asked for by our page's one name, and the answer goes to the app in our own way (`index.ts`).
  if (asked.kind === 'callback') { sent?.set('user_ref', sent.get('email') ?? ''); sent?.set('response_mode', 'query'); }
  const refusal = asked.kind === 'token' && asked.form ? tokenRefusal(store, request, asked.form) : null;
  const answered = refusal ?? await app.fetch(new Request(new URL(asked.path + asked.search, request.address), { method: request.method, headers: asked.headers, body: sent?.toString() ?? null }));
  const response = asked.kind === 'discovery' && answered.ok ? Response.json({ ...await answered.json<Record<string, unknown>>(), ...provider.discovery }, { headers: answered.headers }) : answered;

  for (const [token, { login, scopes }] of tokenMap) if (!tokens.has(token)) tokens.set(token, { email: login, scopes, expiresAt: Date.now() + TOKEN_MS });
  for (const token of tokens.keys()) if (!tokenMap.has(token)) tokens.delete(token);
  return { response, kept: keep(store, request) };
}
