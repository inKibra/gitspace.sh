// The pretend Google of a workspace (`<account>/pretend-google/<workspace>`), where its project's test people sign in to
// the app it runs. `emulate`'s Google does the work (`packages/pretend-sign-in`), loaded for the workspace; the
// workspace's object holds its key and what it gave out. It is open to everybody, as Google is, and gives a code only to
// the workspace's own addresses, a person's own computer, and the sites the project marked as its app.
import type { PretendAnswer, PretendRequest, PretendSignIn, TestPerson } from '@gitspace/pretend-sign-in/worker';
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
const PATH = /^\/pretend-google\/([^/]+)(\/.*)$/u;
const MOST_BYTES = 64 * 1024;
/** Request headers the pretend Google reads. */
const HEADERS = ['authorization', 'content-type', 'accept'] as const;

/** Whose window of the cloud browser a request comes from. */
export const PRETEND_PERSON_COOKIE = 'gitspace-pretend-person';
/** The address of a workspace's pretend Google, its issuer. */
export const issuerOf = (env: Pick<Env, 'ACCOUNT_URL'>, workspaceId: string): string => new URL(`/pretend-google/${encodeURIComponent(workspaceId)}`, env.ACCOUNT_URL).href;
/** The client an app is in this workspace. The secret keeps nothing: it is the same as what a page may show. */
const clientOf = (workspaceId: string) => ({ id: `${workspaceId}.pretend`, secret: `pretend-${workspaceId}` });

/** The variables commands of workspace `workspaceId` get, so that its app asks the pretend Google. None while the project
 * has nobody to sign in as, or has turned it off. */
export function pretendVariables(env: Env, workspaceId: string, { people, google }: StoredTestPeople): Record<string, string> {
  if (!google.on || people.length === 0) return {};
  const { id, secret } = clientOf(workspaceId);
  return { [google.names.id]: id, [google.names.secret]: secret, [google.names.issuer]: issuerOf(env, workspaceId) };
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
export async function testPeopleBlock(env: Env, projectId: string, workspaceId: string, { people, google }: StoredTestPeople): Promise<string | null> {
  if (people.length === 0) return '';
  try {
    const here = await peopleIn(env, projectId, workspaceId, people);
    return [
      `Test people of this project's app, made up to try it as different users. In the cloud browser open or run with as:"<id>" works in a window of that person's own.${google.on ? ' The app\'s Google sign-in is a pretend one here (the app gets its client from its environment): in their window it asks only to continue as them.' : ''} Mail to their addresses arrives in this workspace's mailbox (space_mail with tag:"<id>").`,
      ...here.map(({ id, name, role, email }) => `- ${id}: ${name}${role ? `, ${role}` : ''}, ${email}`),
    ].join('\n');
  } catch (error) {
    console.warn(JSON.stringify({ event: 'test_people_unread', workspaceId, message: error instanceof Error ? error.message : String(error) }));
    return null;
  }
}

/** A request as the workspace's object gets it, and its answer. */
export type PretendAsked = Omit<PretendRequest, 'key' | 'kept'>;
export type PretendAnswered = Omit<PretendAnswer, 'kept'>;
/** What the workspace's object keeps of its pretend Google, and who answers with it. */
export class PretendGoogle {
  private last: Promise<unknown> = Promise.resolve();
  constructor(private readonly storage: DurableObjectStorage, private readonly loader: WorkerLoader, private readonly workspaceId: string) {
    storage.sql.exec('CREATE TABLE IF NOT EXISTS pretend_sign_in(id INTEGER PRIMARY KEY CHECK(id=1), key_json TEXT NOT NULL, kept TEXT)');
  }

  /** Requests are answered one after the other: each goes on with what the one before gave to keep. */
  answer(request: PretendAsked): Promise<PretendAnswered> {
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
      const { kept, status, headers, body } = await worker.getEntrypoint<PretendSignIn>('PretendSignIn').answer({ ...request, key, kept: row.kept });
      if (kept !== row.kept) this.storage.sql.exec('UPDATE pretend_sign_in SET kept=?', kept);
      return { status, headers: { ...headers }, body };
    });
    this.last = answered.catch(() => undefined);
    return answered;
  }
}

/** Whom a Chrome can use the app of a workspace as, for the workspace's group there. */
export async function groupPeople(env: Env, { projectId, workspaceId }: { projectId: string; workspaceId: string }): Promise<RuntimeBrowserGroupPeople> {
  const authority = accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`);
  const { people, google } = await acrossRelease(() => authority.testPeople());
  if (people.length === 0) return { people: [], hosts: [], google: null };
  const mailbox = accountObject(env.WORKSPACE_MAILBOX, workspaceMailboxName(env.ACCOUNT_ID, projectId, workspaceId));
  const [here, services, sites, inbox] = await Promise.all([
    peopleIn(env, projectId, workspaceId, people), acrossRelease(() => authority.workspaceServices(workspaceId)), projectSites(env, env.ACCOUNT_ID, projectId), acrossRelease(() => mailbox.listMessages({ folder: 'inbox', limit: 200 })),
  ]);
  return {
    people: here.map((person) => ({ ...person, unread: inbox.filter(({ unread, tag }) => unread && tag === person.id).length })),
    hosts: [...services.map(({ url }) => new URL(url).hostname), ...sites.filter(({ app, proposed }) => app && !proposed).map(({ pattern }) => pattern)],
    google: google.on ? issuerOf(env, workspaceId) : null,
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

/** Answers a request to a workspace's pretend Google; null for any other address. */
export async function servePretendGoogle(request: Request, env: Env, url: URL): Promise<Response | null> {
  const [, encoded, path] = PATH.exec(url.pathname) ?? [];
  if (encoded === undefined || path === undefined) return null;
  const missing = () => new Response('There is no pretend Google here: the workspace is gone, or its project has turned it off.', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
  if (request.method !== 'GET' && request.method !== 'POST' && request.method !== 'OPTIONS') return new Response(null, { status: 405, headers: { allow: 'GET, POST, OPTIONS' } });
  const workspaceId = decodeURIComponent(encoded);
  const projectId = await acrossRelease(() => accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).locateWorkspace(workspaceId, { principalId: env.ACCOUNT_ID, accountRole: 'owner' }));
  if (projectId === null) return missing();
  const authority = accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`);
  const [stored, project, workspace] = await Promise.all([acrossRelease(() => authority.testPeople()), acrossRelease(() => authority.getProject()), acrossRelease(() => authority.getWorkspace(workspaceId))]);
  if (!stored.google.on || !project || !workspace || workspace.lifecycle !== 'active') return missing();

  const body = request.method === 'POST' ? await request.text() : null;
  if (body !== null && body.length > MOST_BYTES) return new Response(null, { status: 413 });
  const asked = url.searchParams.get('redirect_uri') ?? (body === null ? null : new URLSearchParams(body).get('redirect_uri'));
  const [people, answerAt] = await Promise.all([peopleIn(env, projectId, workspaceId, stored.people), returnTo(env, projectId, workspaceId, asked)]);
  // In a window of one person's (`browser-windows.ts`) the page is about them, unless whoever is there chose otherwise.
  const person = url.searchParams.has('person') ? undefined : new RegExp(`(?:^|;\\s*)${PRETEND_PERSON_COOKIE}=([a-z0-9-]+)`, 'u').exec(request.headers.get('cookie') ?? '')?.[1];
  if (person !== undefined) url.searchParams.set('person', person);
  const answer = await acrossRelease(() => accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${workspaceId}`).pretendGoogle(workspaceId, {
    method: request.method, path: path + url.search, body, issuer: issuerOf(env, workspaceId), workspace: workspace.name, app: project.name, client: clientOf(workspaceId), returnTo: answerAt, people,
    headers: Object.fromEntries(HEADERS.flatMap((name) => { const value = request.headers.get(name); return value === null ? [] : [[name, value]]; })),
  }));
  return new Response(answer.status === 204 ? null : answer.body, { status: answer.status, headers: answer.headers });
}
