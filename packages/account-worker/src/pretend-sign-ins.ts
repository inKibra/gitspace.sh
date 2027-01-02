// The pretend sign-ins of a workspace (`<account>/pretend/<workspace>/<provider>`), where its project's test people sign in
// to the app it runs, as they would with Google, Microsoft, Okta, Apple, GitHub or Slack (`packages/pretend-sign-in`, loaded
// for the workspace). The workspace's object holds their key and what they gave out. They are open to everybody, as the
// real ones are, and give a code only to the workspace's own addresses, a person's own computer, and the sites the project
// marked as its app.
import { ISSUER_PATHS } from '@gitspace/pretend-sign-in/addresses';
import type { PretendAnswer, PretendRequest, PretendSignIn, TestPerson } from '@gitspace/pretend-sign-in/worker';
import { SIGN_IN_PROVIDERS } from '@gitspace/protocol/test-people';
import { browserOriginMatches } from '@gitspace/protocol-environment';
import { exportJWK, generateKeyPair, type JWK } from 'jose';
import type { RuntimeBrowserGroupPeople } from '@gitspace/protocol-runtime';
import { inboundDomainsOf, mailChanged, mailTeamOf, workspaceMailboxName } from './account-mail-inbound.js';
import { accountObject } from './account-objects.js';
import { projectSites } from './chrome-sites.js';
import { PRETEND_SIGN_IN_SOURCE } from './generated/pretend-sign-in.js';
import type { StoredTestPeople } from './project-test-people.js';
import { acrossRelease } from './release-worker.js';
import { hostnameServesWorkspace } from './service-access.js';
import { WORKER_VERSION } from './storage-quarantine.js';

/** The tenant's own compatibility date (`wrangler.jsonc`): the pretend sign-in ships in the same release. */
const COMPATIBILITY_DATE = '2026-08-27';
const PATH = /^\/pretend\/([^/]+)\/([^/]+)(\/.*)$/u;
const MOST_BYTES = 64 * 1024;
/** Request headers the providers read. */
const HEADERS = ['authorization', 'content-type', 'accept'] as const;
/** Where a service of a workspace takes over an answer that is posted to it (`PretendSignIns.answer`). */
export const PRETEND_POST_PATH = '/__gitspace/sign-in/';
const POST_PATH = /^\/__gitspace\/sign-in\/([^/]+)\/([0-9a-f-]{36})$/u;
const POST_MS = 60_000;

/** Whose window of the cloud browser a request comes from. */
export const PRETEND_PERSON_COOKIE = 'gitspace-pretend-person';
/** What all pretend sign-ins of a workspace are below. */
export const pretendRoot = (env: Pick<Env, 'ACCOUNT_URL'>, workspaceId: string): string => new URL(`/pretend/${encodeURIComponent(workspaceId)}`, env.ACCOUNT_URL).href;
/** The client an app is in this workspace. The secret keeps nothing: it is the same as what a page may show. */
const clientOf = (workspaceId: string) => ({ id: `${workspaceId}.pretend`, secret: `pretend-${workspaceId}` });
const gone = (name: string) => new Response(`There is no pretend ${name} here: the workspace is gone, or its project has turned it off.`, { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });

/** The variables commands of workspace `workspaceId` get, so that its app asks the pretend providers that are on. None while
 * the project has nobody to sign in as. */
export function pretendVariables(env: Env, workspaceId: string, { people, providers }: StoredTestPeople): Record<string, string> {
  if (people.length === 0) return {};
  const client = clientOf(workspaceId), root = pretendRoot(env, workspaceId);
  return Object.fromEntries(providers.filter(({ on }) => on).flatMap(({ id, names }) => [[names.id, client.id], [names.secret, client.secret], [names.issuer, `${root}/${id}${ISSUER_PATHS[id]}`]]));
}

/** Test people with their addresses in a workspace: its own address with their name after a `+`, made now if it has none.
 * An install that receives no mail gives them addresses that never exist. */
export async function peopleIn(env: Env, projectId: string, workspaceId: string, people: StoredTestPeople['people']): Promise<TestPerson[]> {
  if (people.length === 0) return [];
  const [mailDomain] = inboundDomainsOf(env);
  let base = `@${workspaceId.toLowerCase()}.example`;
  if (mailDomain !== undefined) {
    const registry = accountObject(env.MAILBOX_REGISTRY, env.ACCOUNT_ID);
    let own = (await acrossRelease(() => registry.listAddresses(projectId, workspaceId))).find(({ state }) => state === 'active');
    if (!own) {
      own = await acrossRelease(() => registry.createAddress({ projectId, workspaceId, domain: mailDomain, team: mailTeamOf(env) }));
      await mailChanged(env, projectId, workspaceId);
    }
    base = own.address;
  }
  const at = base.indexOf('@'), local = base.slice(0, at), domain = base.slice(at);
  return people.map(({ id, name, role }) => ({ id, name, role, email: `${local === '' ? id : `${local}+${id}`}${domain}` }));
}
/** What agents are told of the project's test people, or null when it can't be read now; '' with none. */
export async function testPeopleBlock(env: Env, projectId: string, workspaceId: string, { people, providers }: StoredTestPeople): Promise<string | null> {
  if (people.length === 0) return '';
  try {
    const here = await peopleIn(env, projectId, workspaceId, people);
    const on = SIGN_IN_PROVIDERS.flatMap(({ id, name }) => providers.filter((provider) => provider.on && provider.id === id).map(({ names }) => `- ${name}: ${names.id}, ${names.secret}, ${names.issuer}`));
    return [
      'Test people of this project\'s app, made up to try it as different users. In the cloud browser open or run with as:"<id>" works in a window of that person\'s own. Mail to their addresses arrives in this workspace\'s mailbox (space_mail with tag:"<id>").',
      ...here.map(({ id, name, role, email }) => `- ${id}: ${name}${role ? `, ${role}` : ''}, ${email}`),
      ...on.length === 0 ? [] : ['They sign in to the app through pretend providers, which in their window ask only to continue as them. The app reads its client ID, client secret and the provider\'s address from its environment:', ...on],
    ].join('\n');
  } catch (error) {
    console.warn(JSON.stringify({ event: 'test_people_unread', workspaceId, message: error instanceof Error ? error.message : String(error) }));
    return null;
  }
}

/** A request as the workspace's object gets it, and its answer. `toService`: the app is answered at a service of the
 * workspace. */
export type PretendAsked = Omit<PretendRequest, 'key' | 'kept'> & { toService: boolean };
export type PretendAnswered = Omit<PretendAnswer, 'kept' | 'posts'>;
/** A page that posts an answer to the app, while it waits to be shown. */
export type WaitingPost = Pick<PretendAnswer, 'headers' | 'body'>;
/** What the workspace's object keeps of its pretend sign-ins, and who answers with it. */
export class PretendSignIns {
  private last: Promise<unknown> = Promise.resolve();
  constructor(private readonly storage: DurableObjectStorage, private readonly loader: WorkerLoader, private readonly workspaceId: string) {
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS pretend_sign_in(id INTEGER PRIMARY KEY CHECK(id=1), key_json TEXT NOT NULL, kept TEXT);
      CREATE TABLE IF NOT EXISTS pretend_posts(ticket TEXT PRIMARY KEY, page_json TEXT NOT NULL, at INTEGER NOT NULL);
    `);
  }

  /** Requests are answered one after the other: each goes on with what the one before gave to keep. */
  answer({ toService, ...request }: PretendAsked): Promise<PretendAnswered> {
    const answered = this.last.then(async () => {
      let row = this.storage.sql.exec<{ key_json: string; kept: string | null }>('SELECT key_json,kept FROM pretend_sign_in').toArray()[0];
      if (!row) {
        const { privateKey } = await generateKeyPair('RS256', { extractable: true });
        row = { key_json: JSON.stringify(await exportJWK(privateKey)), kept: null };
        this.storage.sql.exec('INSERT INTO pretend_sign_in(id,key_json) VALUES(1,?)', row.key_json);
      }
      const key: JWK = JSON.parse(row.key_json);
      const worker = this.loader.get(`pretend:${this.workspaceId}:${WORKER_VERSION ?? 'development'}`, () => ({
        compatibilityDate: COMPATIBILITY_DATE, compatibilityFlags: ['nodejs_compat'], mainModule: 'pretend.js', modules: { 'pretend.js': PRETEND_SIGN_IN_SOURCE }, globalOutbound: null,
      }));
      const { kept, posts, status, headers, body } = await worker.getEntrypoint<PretendSignIn>('PretendSignIn').answer({ ...request, key, kept: row.kept });
      if (kept !== row.kept) this.storage.sql.exec('UPDATE pretend_sign_in SET kept=?', kept);
      if (!posts || !toService || request.returnTo === null) return { status, headers: { ...headers }, body };
      // A service takes a form only from its own pages, with the login it gave. So the page that posts the answer is shown
      // at the service's address, once.
      const ticket = crypto.randomUUID(), now = Date.now();
      this.storage.sql.exec('DELETE FROM pretend_posts WHERE at<?', now - POST_MS);
      this.storage.sql.exec('INSERT INTO pretend_posts(ticket,page_json,at) VALUES(?,?,?)', ticket, JSON.stringify({ headers, body }), now);
      return { status: 303, headers: { location: `${new URL(request.returnTo).origin}${PRETEND_POST_PATH}${encodeURIComponent(this.workspaceId)}/${ticket}`, 'cache-control': 'no-store' }, body: '' };
    });
    this.last = answered.catch(() => undefined);
    return answered;
  }

  /** The page that waits under `ticket`, which is then gone; null for none. */
  takePost(ticket: string): WaitingPost | null {
    const row = this.storage.sql.exec<{ page_json: string; at: number }>('DELETE FROM pretend_posts WHERE ticket=? RETURNING page_json,at', ticket).toArray()[0];
    return row && row.at >= Date.now() - POST_MS ? JSON.parse(row.page_json) : null;
  }
}

/** Whom a Chrome can use the app of a workspace as, for the workspace's group there. */
export async function groupPeople(env: Env, { projectId, workspaceId }: { projectId: string; workspaceId: string }): Promise<RuntimeBrowserGroupPeople> {
  const authority = accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`);
  const { people, providers } = await acrossRelease(() => authority.testPeople());
  if (people.length === 0) return { people: [], hosts: [], google: null };
  const mailbox = accountObject(env.WORKSPACE_MAILBOX, workspaceMailboxName(env.ACCOUNT_ID, projectId, workspaceId));
  const [here, services, sites, inbox] = await Promise.all([
    peopleIn(env, projectId, workspaceId, people), acrossRelease(() => authority.workspaceServices(workspaceId)), projectSites(env, env.ACCOUNT_ID, projectId), acrossRelease(() => mailbox.listMessages({ folder: 'inbox', limit: 200 })),
  ]);
  return {
    people: here.map((person) => ({ ...person, unread: inbox.filter(({ unread, tag }) => unread && tag === person.id).length })),
    hosts: [...services.map(({ url }) => new URL(url).hostname), ...sites.filter(({ app, proposed }) => app && !proposed).map(({ pattern }) => pattern)],
    google: providers.some(({ on }) => on) ? pretendRoot(env, workspaceId) : null,
  };
}

/** `uri` if a code for workspace `workspaceId` may go there, else null. */
async function returnTo(env: Env, projectId: string, workspaceId: string, uri: string | null): Promise<string | null> {
  if (uri === null || !URL.canParse(uri)) return null;
  const { protocol, hostname, username, password } = new URL(uri);
  if (username !== '' || password !== '') return null;
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1' || hostname === '[::1]') return protocol === 'http:' || protocol === 'https:' ? uri : null;
  if (protocol !== 'https:') return null;
  if (hostnameServesWorkspace(env, hostname, workspaceId)) return uri;
  return (await projectSites(env, env.ACCOUNT_ID, projectId)).some(({ pattern, app, proposed }) => app && !proposed && browserOriginMatches(pattern, hostname)) ? uri : null;
}

/** Answers a request below `/pretend/`. */
export async function servePretendSignIn(request: Request, env: Env, url: URL): Promise<Response> {
  const [, encoded = '', asked, path] = PATH.exec(url.pathname) ?? [], provider = SIGN_IN_PROVIDERS.find(({ id }) => id === asked);
  if (provider === undefined || path === undefined) return gone('sign-in');
  const { id, name } = provider, missing = gone(name);
  if (request.method !== 'GET' && request.method !== 'POST' && request.method !== 'OPTIONS') return new Response(null, { status: 405, headers: { allow: 'GET, POST, OPTIONS' } });
  const workspaceId = decodeURIComponent(encoded);
  const projectId = await acrossRelease(() => accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).locateWorkspace(workspaceId, { principalId: env.ACCOUNT_ID, accountRole: 'owner' }));
  if (projectId === null) return missing;
  const authority = accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`);
  const [stored, project, workspace] = await Promise.all([acrossRelease(() => authority.testPeople()), acrossRelease(() => authority.getProject()), acrossRelease(() => authority.getWorkspace(workspaceId))]);
  if (!stored.providers.some((held) => held.id === id && held.on) || !project || !workspace || workspace.lifecycle !== 'active') return missing;

  const body = request.method === 'POST' ? await request.text() : null;
  if (body !== null && body.length > MOST_BYTES) return new Response(null, { status: 413 });
  const wanted = url.searchParams.get('redirect_uri') ?? url.searchParams.get('post_logout_redirect_uri') ?? (body === null ? null : new URLSearchParams(body).get('redirect_uri'));
  const [people, answerAt] = await Promise.all([peopleIn(env, projectId, workspaceId, stored.people), returnTo(env, projectId, workspaceId, wanted)]);
  // In a window of one person's (`browser-windows.ts`) the page is about them, unless whoever is there chose otherwise.
  const person = url.searchParams.has('person') ? undefined : new RegExp(`(?:^|;\\s*)${PRETEND_PERSON_COOKIE}=([a-z0-9-]+)`, 'u').exec(request.headers.get('cookie') ?? '')?.[1];
  if (person !== undefined) url.searchParams.set('person', person);
  const answer = await acrossRelease(() => accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${workspaceId}`).pretendSignIn(workspaceId, {
    provider: { id, name }, method: request.method, path: path + url.search, body, address: `${pretendRoot(env, workspaceId)}/${id}`, workspace: workspace.name, app: project.name, client: clientOf(workspaceId), returnTo: answerAt, people,
    toService: answerAt !== null && hostnameServesWorkspace(env, new URL(answerAt).hostname, workspaceId),
    headers: Object.fromEntries(HEADERS.flatMap((header) => { const value = request.headers.get(header); return value === null ? [] : [[header, value]]; })),
  }));
  return new Response(answer.status === 204 ? null : answer.body, { status: answer.status, headers: answer.headers });
}

/** The page that posts an answer to the service it is shown at (`PRETEND_POST_PATH`). */
export async function servePretendPost(env: Env, url: URL): Promise<Response> {
  const [, encoded = '', ticket = ''] = POST_PATH.exec(url.pathname) ?? [], workspaceId = decodeURIComponent(encoded);
  const known = ticket !== '' && hostnameServesWorkspace(env, url.hostname, workspaceId)
    && await acrossRelease(() => accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).locateWorkspace(workspaceId, { principalId: env.ACCOUNT_ID, accountRole: 'owner' })) !== null;
  const page = known ? await acrossRelease(() => accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${workspaceId}`).pretendPost(workspaceId, ticket)) : null;
  return page ? new Response(page.body, { headers: page.headers }) : new Response('This sign-in is over. Start it again in the app.', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
}
