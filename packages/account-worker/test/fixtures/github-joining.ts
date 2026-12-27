// A stand-in for GitHub, as joining with GitHub asks it: an App, one organization it is installed on, the people there and
// what each can do in its repositories. A test changes what it holds and GitSpace reads that. And a browser that joins.
import { ed25519 } from '@noble/curves/ed25519.js';
import { env, SELF } from 'cloudflare:test';
import {
  confirmedJoinOrganizations, createDeviceBinding, credentialProtocolBase64, decodeBase64Url, joinAdmissionPayload, joinRulePayload, joinRulesProofSchema, passkeyRegistrationPayload, passkeyRegistrationSchema,
  type JoinAdmission, type JoinRuleStatement, type PasskeyRegistration,
} from '@gitspace/protocol';
import { passkeySignInOptionsSchema } from '@gitspace/protocol/passkey-access';
import { JOIN_API_PATH, JoinAnswerSchema, JoinStartSchema, type JoinAnswer, type JoinPreview, type JoinRequest, type JoinState } from '@gitspace/protocol/people-contract';
import { http, HttpResponse, type HttpResponseResolver } from 'msw';
import { expect } from 'vitest';
import { z } from 'zod';
import { softwareAuthenticator, type CeremonyOptions, type SoftwareAuthenticator } from '../../../protocol/test/software-authenticator.js';
import { network } from '../network.js';
import { answerSchema, RP, type TestBrowser } from './passkeys.js';
import { value } from './rpc-call.js';

const API = 'https://api.github.com';
const WEBHOOK_SECRET = 'webhook-secret-from-github';
type Use = 'read' | 'write' | 'admin';
export interface Person { id: number; login: string; name: string | null }
/** `id`: GitHub's number for it, which stays when it is renamed (`former`: the names it had). */
interface Repository { id: number; name: string; former: string[]; public: boolean; people: Map<number, Use> }

const github = () => env.GITHUB_APP.getByName(env.ACCOUNT_ID);
export const INSTALLATION = 91;

export class GitHubStandIn {
  readonly people = new Map<number, Person>();
  /** The organization's number stays while its login changes. */
  organization = { id: 501, login: 'crumbco' };
  readonly members = new Set<number>();
  readonly repositories: Repository[] = [];
  permissions: Record<string, string> = { metadata: 'read', contents: 'write', members: 'read' };
  /** GitHub answers nothing. */
  down = false;
  installed = true;
  /** The organization has its own sign-in. */
  singleSignOn = false;
  /** What each installation token GitSpace asked for was narrowed to. */
  readonly minted: { repositories?: string[]; repository_ids?: number[] }[] = [];
  /** How often GitSpace listed the installation's repositories. */
  lists = 0;
  private lastNumber = 7000;

  person(id: number, login: string, name: string | null = null): Person {
    const person = { id, login, name };
    this.people.set(id, person);
    return person;
  }
  member(id: number, login: string, name: string | null = null): Person {
    this.members.add(id);
    return this.person(id, login, name);
  }
  repository(name: string, people: Record<number, Use>, open = false): Repository {
    this.lastNumber += 1;
    const repository = { id: this.lastNumber, name, former: [], public: open, people: new Map(Object.entries(people).map(([id, use]) => [Number(id), use])) };
    this.repositories.push(repository);
    return repository;
  }
  /** GitHub answers its former name with it, until another repository has that name. */
  rename(repository: Repository, name: string): void {
    repository.former.push(repository.name);
    repository.name = name;
  }
  private at(name: string): Repository | undefined {
    const named = name.toLowerCase();
    return this.repositories.find((repository) => repository.name.toLowerCase() === named) ?? this.repositories.find((repository) => repository.former.some((former) => former.toLowerCase() === named));
  }

  private called(login: unknown): Person | undefined { return [...this.people.values()].find((person) => person.login.toLowerCase() === String(login).toLowerCase()); }

  /** Answers GitSpace's requests to GitHub until the test ends. */
  listen(): void {
    const missing = () => HttpResponse.json({ message: 'Not Found' }, { status: 404 });
    const token = (request: { headers: Headers }) => request.headers.get('authorization')?.replace(/^Bearer /u, '') ?? '';
    /** An answer to an installation token; `members`: only to one that may read who is in the organization. */
    const answer = (members: boolean, make: (params: Record<string, unknown>, url: URL) => Response): HttpResponseResolver => ({ request, params }) => {
      if (this.down) return HttpResponse.json({ message: 'Unavailable' }, { status: 503 });
      if (!token(request).startsWith('installation:')) return HttpResponse.json({ message: 'Bad credentials' }, { status: 401 });
      if (members && !token(request).includes('members')) return HttpResponse.json({ message: 'Resource not accessible by integration' }, { status: 403 });
      return make(params, new URL(request.url));
    };
    const page = (rows: readonly object[], url: URL) => {
      const [size, number] = [Number(url.searchParams.get('per_page')), Number(url.searchParams.get('page'))];
      return HttpResponse.json(rows.slice(size * (number - 1), size * number));
    };
    const organization = (params: Record<string, unknown>) => String(params.organization).toLowerCase() === this.organization.login.toLowerCase();
    const numbered = (params: Record<string, unknown>) => this.repositories.find((repository) => repository.id === Number(params.number));
    network.use(
      http.get(`${API}/app`, () => HttpResponse.json({ permissions: { metadata: 'read', members: 'read' } })),
      http.get(`${API}/app/installations/${INSTALLATION}`, () => {
        if (this.down) return HttpResponse.json({ message: 'Unavailable' }, { status: 503 });
        if (!this.installed) return missing();
        return HttpResponse.json({ id: INSTALLATION, account: { ...this.organization, type: 'Organization' }, repository_selection: 'all', permissions: this.permissions, created_at: '2026-10-17T12:00:00Z' });
      }),
      http.post(`${API}/app/installations/${INSTALLATION}/access_tokens`, async ({ request }) => {
        if (this.down) return HttpResponse.json({ message: 'Unavailable' }, { status: 503 });
        const { permissions = {}, ...narrowed } = z.object({ permissions: z.record(z.string(), z.string()).optional(), repositories: z.array(z.string()).optional(), repository_ids: z.array(z.number()).optional() }).parse(await request.json().catch(() => ({})));
        if (permissions.members && !this.permissions.members) return HttpResponse.json({ message: 'The permissions requested are not granted to this installation.' }, { status: 422 });
        this.minted.push(narrowed);
        return HttpResponse.json({ token: `installation:${Object.keys(permissions).join('+')}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
      }),
      http.get(`${API}/installation/repositories`, answer(false, () => {
        this.lists += 1;
        // `ovenworks` is another organization, without the App.
        const covered = this.repositories.filter(({ name }) => !name.startsWith('ovenworks/'));
        return HttpResponse.json({ total_count: covered.length, repositories: covered.map(({ id, name }) => ({ id, full_name: name })) });
      })),
      http.get(`${API}/orgs/:organization/members`, answer(true, (params, url) => organization(params) ? page([...this.members].flatMap((id) => this.people.get(id) ?? []).map(({ id, login }) => ({ id, login })), url) : missing())),
      http.get(`${API}/orgs/:organization/memberships/:login`, answer(true, (params) => {
        const person = this.called(params.login);
        if (!organization(params) || !person || !this.members.has(person.id)) return missing();
        return HttpResponse.json({ state: 'active', organization: { id: this.organization.id }, user: { id: person.id } });
      })),
      http.get(`${API}/user/:id`, answer(false, (params) => {
        const person = this.people.get(Number(params.id));
        return person ? HttpResponse.json({ id: person.id, login: person.login }) : missing();
      })),
      http.get(`${API}/users/:login`, answer(false, (params) => {
        const person = this.called(params.login);
        return person ? HttpResponse.json({ id: person.id }) : missing();
      })),
      // By name, to the App and to anybody who can read it (`person:<id>`).
      http.get(`${API}/repos/:owner/:repository`, ({ request, params }) => {
        if (this.down) return HttpResponse.json({ message: 'Unavailable' }, { status: 503 });
        const repository = this.at(`${String(params.owner)}/${String(params.repository)}`);
        const reads = token(request).startsWith('installation:') || repository?.public || repository?.people.has(Number(token(request).replace('person:', '')));
        return repository && reads ? HttpResponse.json({ id: repository.id, full_name: repository.name }) : missing();
      }),
      http.get(`${API}/repositories/:number`, answer(false, (params) => {
        const repository = numbered(params);
        return repository ? HttpResponse.json({ id: repository.id, full_name: repository.name }) : missing();
      })),
      http.get(`${API}/repositories/:number/collaborators`, answer(false, (params, url) => {
        const repository = numbered(params);
        return repository ? page([...repository.people].map(([id, use]) => ({ id, permissions: { pull: true, push: use !== 'read', admin: use === 'admin' } })), url) : missing();
      })),
      http.get(`${API}/repositories/:number/collaborators/:login/permission`, answer(false, (params) => {
        const repository = numbered(params);
        const person = this.called(params.login);
        if (!repository || !person) return missing();
        return HttpResponse.json({ permission: repository.people.get(person.id) ?? (repository.public ? 'read' : 'none'), user: { id: person.id } });
      })),
      http.get(`${API}/repositories/:number/collaborators/:login`, answer(false, (params) => {
        const person = this.called(params.login);
        return person && numbered(params)?.people.has(person.id) ? new HttpResponse(null, { status: 204 }) : missing();
      })),
      http.post(`${API}/graphql`, answer(true, () => HttpResponse.json({ data: { organization: {
        samlIdentityProvider: this.singleSignOn ? { id: 'provider' } : null,
        membersWithRole: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [...this.members].flatMap((id) => this.people.get(id) ?? []).map(({ id, name }) => ({ databaseId: id, name })) },
      } } }))),
      // Signing in with GitHub: the code names the person.
      http.post('https://github.com/login/oauth/access_token', async ({ request }) => {
        if (this.down) return new HttpResponse(null, { status: 503 });
        const body = await request.text();
        const code = body.startsWith('{') ? z.object({ code: z.string() }).parse(JSON.parse(body)).code : new URLSearchParams(body).get('code');
        return HttpResponse.json({ access_token: `person:${code}`, token_type: 'bearer', scope: '' });
      }),
      http.get(`${API}/user`, ({ request }) => {
        const person = this.people.get(Number(token(request).replace('person:', '')));
        return person ? HttpResponse.json(person) : HttpResponse.json({ message: 'Bad credentials' }, { status: 401 });
      }),
    );
  }

  /** The team's App, installed on the organization from GitSpace. The vault exists already. */
  async install(): Promise<void> {
    this.listen();
    const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
    if (!('privateKey' in pair)) throw new Error('RSA generation returned no key pair');
    const pem = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey)))).replace(/(.{64})/gu, '$1\n');
    network.use(http.post(`${API}/app-manifests/:code/conversions`, () => HttpResponse.json({
      id: 4242, slug: 'crumb-gitspace', name: 'Crumb GitSpace', html_url: 'https://github.com/apps/crumb-gitspace', owner: { login: this.organization.login, type: 'Organization' },
      client_id: 'Iv1.client', client_secret: 'client-secret', webhook_secret: WEBHOOK_SECRET, pem: `-----BEGIN PRIVATE KEY-----\n${pem}\n-----END PRIVATE KEY-----\n`,
    }, { status: 201 })));
    const form = await github().startApp({ kind: 'organization', login: this.organization.login });
    await SELF.fetch(`${env.ACCOUNT_URL}/github/app/created?code=manifest&state=${new URL(form.action).searchParams.get('state')}`, { redirect: 'manual' });
    const state = new URL((await github().startInstall()).url).searchParams.get('state');
    await SELF.fetch(`${env.ACCOUNT_URL}/github/installed?installation_id=${INSTALLATION}&setup_action=install&state=${state}`, { redirect: 'manual' });
    expect((await github().state()).installations).toHaveLength(1);
  }

  /** A delivery of `event`, signed as GitHub signs it unless `signed` is false. */
  async tell(event: string, payload: object, signed = true): Promise<number> {
    const body = JSON.stringify({ ...payload, installation: { id: INSTALLATION } });
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(signed ? WEBHOOK_SECRET : 'another-secret'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
    const response = await SELF.fetch(`${env.ACCOUNT_URL}/github/webhook`, { method: 'POST', body, headers: {
      'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': crypto.randomUUID(), 'x-hub-signature-256': `sha256=${[...mac].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`,
    } });
    return response.status;
  }
}

/** `asked` signed by `from`, the browser of an Owner or Admin, as its page signs it (`joinAdmission` in the browser app);
 * `bend` changes what it signs, and `admissionKey` who signed the admission. */
export function signAdmission(from: TestBrowser, asked: JoinRequest, bend: { registration?: Partial<PasskeyRegistration>; admission?: Partial<JoinAdmission>; admissionKey?: Uint8Array } = {}): string {
  const registration: PasskeyRegistration = {
    version: 1, userId: env.ACCOUNT_ID, ...asked.passkey, transports: [...asked.passkey.transports], algorithm: passkeyRegistrationSchema.shape.algorithm.parse(asked.passkey.algorithm), label: 'Passkey', ...RP, createdAt: Date.now(), ...bend.registration,
  };
  const admission: JoinAdmission = {
    version: 1, statement: 'github-join', userId: env.ACCOUNT_ID, requestId: asked.requestId, githubId: asked.githubId, principalId: `p-${crypto.randomUUID()}`, accountRole: 'member',
    credentialId: registration.credentialId, issuedAt: Date.now(), ...bend.admission,
  };
  const sign = (bytes: Uint8Array, key = from.key) => credentialProtocolBase64.encode(ed25519.sign(bytes, key));
  return JSON.stringify({ admission, registration: { registration, signer: { kind: 'device', deviceId: from.deviceId }, signature: sign(passkeyRegistrationPayload(registration)) }, signature: sign(joinAdmissionPayload(admission), bend.admissionKey) });
}
/** Who waits, as an Owner's or Admin's browser reads them. */
export async function waitingFor(from: TestBrowser): Promise<JoinRequest[]> {
  return z.object({ requests: z.array(z.custom<JoinRequest>()) }).parse(await value(from, 'team.join.waiting')).requests;
}
/** The rule for letting the organization's members join, signed by `from` as its page signs it once a passkey confirmed it.
 * `rule` changes what it signs, and `key` who signed it. */
export function signRule(from: TestBrowser, rule: Partial<JoinRuleStatement> = {}, key = from.key): string {
  const statement: JoinRuleStatement = { version: 1, statement: 'github-join-rule', userId: env.ACCOUNT_ID, organizationId: 501, writers: false, principalId: env.ACCOUNT_ID, issuedAt: Date.now(), ...rule };
  return JSON.stringify({ rule: statement, signer: { kind: 'device', deviceId: from.deviceId }, signature: credentialProtocolBase64.encode(ed25519.sign(joinRulePayload(statement), key)) });
}
/** What `from`'s page sends to let the organization's members join; `principalId`: whose browser it is. */
export function joiningOn(from: TestBrowser, writers = false, principalId = env.ACCOUNT_ID): { organizationId: number; on: true; writers: boolean; signed: string } {
  return { organizationId: 501, on: true, writers, signed: signRule(from, { writers, principalId }) };
}
/** `from`, an Owner or Admin, lets the organization's members join after reading who could, as their page does. */
export async function turnJoiningOn(from: TestBrowser, writers = false, principalId = env.ACCOUNT_ID): Promise<JoinState> {
  const { shown } = z.custom<JoinPreview>().parse(await value(from, 'team.join.preview', { organizationId: 501, writers }));
  return z.custom<JoinState>().parse(await value(from, 'team.join.set', { ...joiningOn(from, writers, principalId), shown }));
}

/** `from`'s open page: it signs for everybody who waits from an organization whose rule an Owner or Admin signed, which it
 * checks as the browser app does (`signJoinAdmission` there). */
export async function openGitSpace(from: TestBrowser): Promise<unknown[]> {
  const { held, requests, proof } = z.object({ held: z.boolean(), requests: z.array(z.custom<JoinRequest>()), proof: z.string() }).parse(await value(from, 'team.join.waiting'));
  if (held) return [];
  const people = z.array(z.object({ principalId: z.string(), status: z.string(), accountRole: z.string() })).parse(await value(from, 'people.list'));
  const managers = new Set(people.filter((person) => person.status === 'active' && person.accountRole !== 'member').map((person) => person.principalId));
  const confirmed = confirmedJoinOrganizations(joinRulesProofSchema.parse(JSON.parse(proof)), env.ACCOUNT_ID, managers);
  const answers: unknown[] = [];
  for (const asked of requests) if (confirmed.has(asked.organizationId)) answers.push(await value(from, 'team.join.admit', { requestId: asked.requestId, admission: signAdmission(from, asked) }));
  return answers;
}

/** Signs a new browser in with `key`, as the sign-in page does. */
export async function signInWith(key: SoftwareAuthenticator): Promise<{ status: number; browser: TestBrowser }> {
  const deviceKey = crypto.getRandomValues(new Uint8Array(32));
  const post = (step: string, body: object) => SELF.fetch(new URL(`/v1/passkeys/sign-in/${step}`, env.ACCOUNT_URL), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const publicKey = credentialProtocolBase64.encode(ed25519.getPublicKey(deviceKey));
  const options = passkeySignInOptionsSchema.parse(answerSchema.parse(await (await post('options', { deviceSigningPublicKey: publicKey })).json()).value);
  const binding = createDeviceBinding({ inviteId: options.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: publicKey, label: 'Phone', boundAt: Date.now(), signingPrivateKey: deviceKey });
  const assertion = await key.assert({ challenge: decodeBase64Url(options.challenge), ...RP });
  const response = await post('complete', { invite: options.invite, ticket: options.ticket, credentialId: key.credentialId, assertion, binding });
  return { status: response.status, browser: { deviceId: binding.deviceId, key: deviceKey } };
}

/** Somebody's browser on the joining page. */
export class JoiningBrowser {
  cookie = '';
  state = '';

  private post(step: string, body: object, headers: Record<string, string> = {}): Promise<Response> {
    return SELF.fetch(new URL(`${JOIN_API_PATH}/${step}`, env.ACCOUNT_URL), { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', origin: new URL(env.ACCOUNT_URL).origin, cookie: this.cookie, ...headers } });
  }
  async start(headers: Record<string, string> = {}): Promise<Response> {
    const response = await this.post('start', {}, headers);
    const answered = answerSchema.parse(await response.clone().json());
    if (answered.status === 'ok') {
      this.state = new URL(JoinStartSchema.parse(answered.value).url).searchParams.get('state') ?? '';
      this.cookie = response.headers.get('set-cookie')?.split(';')[0] ?? '';
    }
    return response;
  }
  /** GitHub sends a browser back with `person`'s sign-in; `cookie`: this one's, unless it is another browser. */
  back(person: Pick<Person, 'id'> | null, cookie = this.cookie): Promise<Response> {
    const url = new URL('/github/callback', env.ACCOUNT_URL);
    url.searchParams.set('state', this.state);
    if (person) url.searchParams.set('code', String(person.id));
    return SELF.fetch(url, { redirect: 'manual', headers: { cookie } });
  }
  async became(): Promise<JoinAnswer> {
    return JoinAnswerSchema.parse(answerSchema.parse(await (await this.post('state', {})).json()).value);
  }
  /** Makes a passkey with `key` for what the page answered, and asks to join with it. */
  async ask(key: SoftwareAuthenticator, may: Extract<JoinAnswer, { status: 'may' }>, ceremony: Partial<CeremonyOptions> = {}): Promise<Response> {
    return this.post('ask', { attestation: await key.register({ challenge: decodeBase64Url(may.passkey.challenge), ...RP, ...ceremony }), transports: ['internal'] });
  }
}

/** `person` asks to join from a new browser: what became of it. */
export async function askAs(person: Pick<Person, 'id'>): Promise<{ answer: JoinAnswer; page: JoiningBrowser; key: SoftwareAuthenticator }> {
  const page = new JoiningBrowser();
  await page.start();
  await page.back(person);
  const key = await softwareAuthenticator();
  const may = await page.became();
  if (may.status !== 'may') return { answer: may, page, key };
  await page.ask(key, may);
  return { answer: await page.became(), page, key };
}
/** `person` joins while `open` has GitSpace open, and signs in with their passkey: what became of it, and their browser. */
export async function joinAs(person: Pick<Person, 'id'>, open: TestBrowser): Promise<{ answer: JoinAnswer; browser: TestBrowser; key: SoftwareAuthenticator }> {
  const asked = await askAs(person);
  if (asked.answer.status !== 'waiting') return { answer: asked.answer, browser: { deviceId: '', key: new Uint8Array(32) }, key: asked.key };
  await openGitSpace(open);
  const answer = await asked.page.became();
  return { answer, browser: answer.status === 'in' ? (await signInWith(asked.key)).browser : { deviceId: '', key: new Uint8Array(32) }, key: asked.key };
}
