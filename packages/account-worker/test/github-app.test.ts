import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import type { GitHubProjectAccess } from '@gitspace/protocol/github';
import { RuntimeAttachInputSchema, RuntimeIdentitySchema, RuntimeMachineIdSchema, type RuntimeGitCheckpoint } from '@gitspace/protocol-runtime';
import { ArtifactsCodeStore, AttachmentStore } from '@gitspace/runtime-workspace-do';
import { artifactsRepositoryOf } from '@gitspace/protocol/workspace-repositories';
import { spaceContextName } from '../src/account-objects.js';
import { readInspectorContext } from '../src/account-inspector-data.js';
import { withCloudCheckout } from '../src/cloud-repository.js';
import { GitHubAppDO } from '../src/github-app.js';
import { createGuideShare } from '../src/guide-shares.js';
import { refreshProjectRemote } from '../src/project-remote.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';
import type { ProjectAuthorityDO } from '../src/project-authority.js';
import { network } from './network.js';

const API = 'https://api.github.com';
const APP_ID = 4242;
const WEBHOOK_SECRET = 'webhook-secret-from-github';
const CLIENT_SECRET = 'client-secret-from-github';
const JwtClaimsSchema = z.object({ iat: z.number(), exp: z.number(), iss: z.number() });

interface RsaKey { pem: string; publicKey: CryptoKey }

afterEach(() => { vi.restoreAllMocks(); });

const github = () => env.GITHUB_APP.getByName(env.ACCOUNT_ID);
const vault = () => env.CREDENTIALS.getByName(env.ACCOUNT_ID);
const bearer = (request: { headers: Headers }) => request.headers.get('authorization')?.replace(/^Bearer /u, '') ?? '';

/** A key as GitHub issues it (PKCS#1) or as a PKCS#8 export. */
async function rsaKey(format: 'pkcs1' | 'pkcs8'): Promise<RsaKey> {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('RSA generation returned no key pair');
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  // A 2048-bit PKCS#8 export is a fixed 26-byte envelope whose last 4 bytes head the PKCS#1 OCTET STRING.
  if (pkcs8[22] !== 0x04) throw new Error('Unexpected PKCS#8 layout');
  const der = format === 'pkcs1' ? pkcs8.subarray(26) : pkcs8;
  const label = format === 'pkcs1' ? 'RSA PRIVATE KEY' : 'PRIVATE KEY';
  const base64 = btoa(String.fromCharCode(...der)).replace(/(.{64})/gu, '$1\n');
  return { pem: `-----BEGIN ${label}-----\n${base64}\n-----END ${label}-----\n`, publicKey: pair.publicKey };
}

async function verifiedClaims(jwt: string, publicKey: CryptoKey): Promise<z.infer<typeof JwtClaimsSchema> | null> {
  const [header, payload, signature] = jwt.split('.');
  if (!header || !payload || !signature) return null;
  const decode = (part: string) => Uint8Array.from(atob(part.replaceAll('-', '+').replaceAll('_', '/')), (character) => character.charCodeAt(0));
  if (!await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, decode(signature), new TextEncoder().encode(`${header}.${payload}`))) return null;
  expect(JSON.parse(new TextDecoder().decode(decode(header)))).toEqual({ alg: 'RS256', typ: 'JWT' });
  return JwtClaimsSchema.parse(JSON.parse(new TextDecoder().decode(decode(payload))));
}

async function signature(body: string, secret = WEBHOOK_SECRET): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  return `sha256=${[...mac].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function deliver(event: string, deliveryId: string, body: string, signed: string | null): Promise<Response> {
  const headers = new Headers({ 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': deliveryId });
  if (signed !== null) headers.set('x-hub-signature-256', signed);
  return SELF.fetch(`${env.ACCOUNT_URL}/github/webhook`, { method: 'POST', headers, body });
}

/** An `installation.created` delivery: `sender` installed the App on `account`, on all repositories unless some are named. */
function createdPayload(installationId: number, account: string, sender: string, repositories: string[] = []) {
  return {
    action: 'created', sender: { login: sender }, repositories: repositories.map((full_name) => ({ full_name })),
    installation: { id: installationId, account: { login: account, type: 'Organization' }, repository_selection: repositories.length ? 'selected' : 'all' },
  };
}

/** The settings outcome a GitHub callback redirected the browser to. */
function outcome(response: Response): URLSearchParams {
  expect(response.status).toBe(303);
  const location = new URL(response.headers.get('location') ?? '');
  expect(`${location.origin}${location.pathname}`).toBe(`${env.ACCOUNT_URL}/settings`);
  expect(location.searchParams.get('section')).toBe('github');
  return location.searchParams;
}

function setupCallback(installationId: number, action: string, state: string | null): Promise<Response> {
  const url = new URL('/github/installed', env.ACCOUNT_URL);
  url.searchParams.set('installation_id', String(installationId));
  url.searchParams.set('setup_action', action);
  if (state !== null) url.searchParams.set('state', state);
  return SELF.fetch(url, { redirect: 'manual' });
}

async function bootstrapVault(): Promise<void> {
  await vault().bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(23)) });
}

/** GitHub's manifest conversion for `code`, counting how often it is asked. */
function conversionApi(key: RsaKey): { conversions: string[] } {
  const seen: { conversions: string[] } = { conversions: [] };
  network.use(http.post(`${API}/app-manifests/:code/conversions`, ({ params, request }) => {
    expect(request.headers.get('authorization')).toBeNull();
    seen.conversions.push(String(params.code));
    return HttpResponse.json({
      id: APP_ID, slug: 'gitspace-test', name: 'GitSpace test', html_url: 'https://github.com/apps/gitspace-test',
      owner: { login: 'octo', type: 'User' }, client_id: 'Iv1.client', client_secret: CLIENT_SECRET, webhook_secret: WEBHOOK_SECRET, pem: key.pem,
    }, { status: 201 });
  }));
  return seen;
}

async function createApp(key: RsaKey): Promise<void> {
  await bootstrapVault();
  conversionApi(key);
  const form = await github().startApp({ kind: 'user' });
  const created = await SELF.fetch(`${env.ACCOUNT_URL}/github/app/created?code=manifest-code&state=${new URL(form.action).searchParams.get('state')}`, { redirect: 'manual' });
  expect(outcome(created).get('github')).toBe('created');
}

/** GitHub's side of one installation: it answers only JWTs the App key signed and the token it issued. */
function installationApi(key: RsaKey, installationId: number, account: string, repositories: { names: string[]; permissions?: Record<string, string> }): void {
  network.use(
    http.get(`${API}/app/installations/${installationId}`, async ({ request }) => {
      if (!await verifiedClaims(bearer(request), key.publicKey)) return HttpResponse.json({ message: 'Bad credentials' }, { status: 401 });
      return HttpResponse.json({
        id: installationId, account: { id: 500 + installationId, login: account, type: 'Organization' }, repository_selection: 'selected',
        permissions: repositories.permissions ?? { metadata: 'read', contents: 'write' }, created_at: '2026-10-17T12:00:00Z',
      });
    }),
    http.post(`${API}/app/installations/${installationId}/access_tokens`, async ({ request }) => {
      if (!await verifiedClaims(bearer(request), key.publicKey)) return HttpResponse.json({ message: 'Bad credentials' }, { status: 401 });
      return HttpResponse.json({ token: `installation-token-${installationId}`, expires_at: '2026-10-17T13:00:00Z' }, { status: 201 });
    }),
    http.get(`${API}/installation/repositories`, ({ request }) => {
      if (bearer(request) !== `installation-token-${installationId}`) return HttpResponse.json({ message: 'Bad credentials' }, { status: 401 });
      return HttpResponse.json({ total_count: repositories.names.length, repositories: repositories.names.map((full_name) => ({ id: numberOf(full_name), full_name })) });
    }),
  );
}

/** The number GitHub has for the repository of a name here. */
function numberOf(name: string): number {
  return [...name.toLowerCase()].reduce((sum, character) => (sum * 31 + character.charCodeAt(0)) % 1_000_003, 1);
}

async function project(name: string, remote: string): Promise<{ id: string }> {
  const id = crypto.randomUUID();
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${id}`);
  const created = await authority.bootstrap({ id, name, repositoryReference: remote, baseBranch: 'main', createdBy: 'user' });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await authority.setProjectLifecycle(created.revision, 'active'));
  return { id };
}

async function installState(): Promise<string> {
  const { url } = await github().startInstall();
  expect(url).toMatch(/^https:\/\/github\.com\/apps\/gitspace-test\/installations\/new\?state=[A-Za-z0-9_-]{43}$/u);
  return new URL(url).searchParams.get('state') ?? '';
}

/** Artifacts history: each repository serves only the commits it holds, along their first-parent chain, and the refs
 * set on it. */
function artifactsHistory() {
  const commits = new Map<string, { parents: string[]; committedAt: number; repositories: Set<string> }>();
  const refs = new Map<string, string>();
  const identity = { name: 'Fixture', email: 'fixture@example.invalid' };
  const metadata = (hash: string, entry: { parents: string[]; committedAt: number }): ArtifactsCommitMetadata => ({ hash, treeHash: hash, message: hash, author: identity, committer: identity, parents: entry.parents, authoredAt: entry.committedAt, committedAt: entry.committedAt });
  vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockImplementation(async (repository, ref) => refs.get(`${repository} ${ref}`) ?? null);
  vi.spyOn(ArtifactsCodeStore.prototype, 'readCommit').mockImplementation(async (repository, hash) => {
    const entry = commits.get(hash);
    return entry?.repositories.has(repository) ? metadata(hash, entry) : null;
  });
  vi.spyOn(ArtifactsCodeStore.prototype, 'log').mockImplementation(async (repository, start, limit = 50) => {
    const page: ArtifactsCommitMetadata[] = [];
    for (let hash: string | undefined = start; hash !== undefined && page.length < limit;) {
      const entry = commits.get(hash);
      if (!entry?.repositories.has(repository)) break;
      page.push(metadata(hash, entry));
      hash = entry.parents[0];
    }
    return page;
  });
  return {
    commit(parents: string[], ...repositories: string[]) {
      const hash = (commits.size + 1).toString(16).padStart(40, '0');
      commits.set(hash, { parents, committedAt: commits.size + 1, repositories: new Set(repositories) });
      return hash;
    },
    ref(repository: string, ref: string, hash: string) { refs.set(`${repository} ${ref}`, hash); },
  };
}

/** A cloud workspace's committed checkout, as its runtime stores it. */
async function seedCheckpoint(workspaceId: string, branch: string, head: string): Promise<void> {
  const checkpoint: RuntimeGitCheckpoint = { checkpointRef: `refs/gitspace/spaces/${workspaceId}/checkpoints`, headCommit: head, branch, indexCommit: head, trackedWorktreeCommit: head, worktreeCommit: head, indexTree: 'e'.repeat(40), worktreeTree: 'e'.repeat(40) };
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`), (_instance, state) => {
    state.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_code_snapshot(singleton INTEGER PRIMARY KEY CHECK(singleton=1), checkpoint TEXT NOT NULL)');
    state.storage.sql.exec('INSERT OR REPLACE INTO runtime_code_snapshot(singleton,checkpoint) VALUES(1,?)', JSON.stringify(checkpoint));
  });
}

describe('GitHub App', () => {
  it('creates the App only through a fresh one-time state and keeps its secrets in the vault', async () => {
    await bootstrapVault();
    const key = await rsaKey('pkcs1');
    const seen = conversionApi(key);
    const created = (state: string) => SELF.fetch(`${env.ACCOUNT_URL}/github/app/created?code=manifest-code&state=${encodeURIComponent(state)}`, { redirect: 'manual' });

    expect(outcome(await created('forged-state')).get('github')).toBe('error');
    const expiring = await github().startApp({ kind: 'user' });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 15 * 60_000 + 1);
    await runInDurableObject(github(), async (instance) => {
      await expect(instance.appCreated('manifest-code', new URL(expiring.action).searchParams.get('state') ?? '')).rejects.toThrow('expired or was already used');
    });
    vi.restoreAllMocks();
    expect(seen.conversions).toEqual([]);
    expect((await github().state()).app).toBeNull();

    const form = await github().startApp({ kind: 'organization', login: 'inKibra' });
    expect(form.action).toMatch(/^https:\/\/github\.com\/organizations\/inKibra\/settings\/apps\/new\?state=[A-Za-z0-9_-]{43}$/u);
    expect(JSON.parse(form.manifest)).toMatchObject({
      name: `GitSpace ${env.TENANT_ID}`, public: true,
      hook_attributes: { url: `${env.ACCOUNT_URL}/github/webhook`, active: true },
      redirect_url: `${env.ACCOUNT_URL}/github/app/created`, setup_url: `${env.ACCOUNT_URL}/github/installed`, setup_on_update: true,
      default_permissions: { contents: 'write', workflows: 'write', pull_requests: 'write' },
    });
    const state = new URL(form.action).searchParams.get('state') ?? '';
    expect(outcome(await created(state)).get('github')).toBe('created');
    const reused = outcome(await created(state));
    expect(reused.get('github')).toBe('error');
    expect(reused.get('message')).toContain('expired or was already used');
    expect(seen.conversions).toEqual(['manifest-code']);
    await runInDurableObject(github(), (instance) => {
      expect(() => instance.startApp({ kind: 'user' })).toThrow('already has a GitHub App');
    });

    const view = await github().state();
    expect(view.app).toMatchObject({ id: APP_ID, slug: 'gitspace-test', name: 'GitSpace test', owner: { login: 'octo', kind: 'user' } });
    const visible = JSON.stringify(view);
    for (const secret of [WEBHOOK_SECRET, CLIENT_SECRET, key.pem.split('\n')[1] ?? '']) expect(visible).not.toContain(secret);
    // The PKCS#1 key GitHub issued signs the App JWT inside the vault.
    const claims = await verifiedClaims(await vault().githubAppJwt(), key.publicKey);
    expect(claims?.iss).toBe(APP_ID);
    expect((claims?.exp ?? 0) - (claims?.iat ?? 0)).toBe(600);
    expect(claims?.iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) - 60);
  });

  it('rejects deliveries without a valid signature and records none', async () => {
    const body = JSON.stringify({ zen: 'Design for failure.', hook_id: 1 });
    await bootstrapVault();
    // Before an App exists nothing can verify a delivery.
    expect((await deliver('ping', 'delivery-before-app', body, await signature(body))).status).toBe(401);
    await createApp(await rsaKey('pkcs1'));
    expect((await deliver('ping', 'delivery-unsigned', body, null)).status).toBe(400);
    expect((await deliver('ping', 'delivery-wrong-secret', body, await signature(body, 'another-secret'))).status).toBe(401);
    expect((await deliver('ping', 'delivery-tampered', `${body} `, await signature(body))).status).toBe(401);
    expect((await deliver('ping', 'delivery-garbled', body, 'sha256=not-hex')).status).toBe(401);
    expect((await github().state()).deliveries).toEqual([]);
  });

  it('records a delivery once by its id', async () => {
    await createApp(await rsaKey('pkcs1'));
    const body = JSON.stringify({ action: 'opened', installation: { id: 77 }, repository: { full_name: 'octo/hello' } });
    const signed = await signature(body);
    expect((await deliver('pull_request', 'delivery-1', body, signed)).status).toBe(202);
    expect((await deliver('pull_request', 'delivery-1', body, signed)).status).toBe(202);
    expect((await github().state()).deliveries).toEqual([{
      id: 'delivery-1', event: 'pull_request', action: 'opened', installationId: 77, repository: 'octo/hello',
      receivedAt: expect.any(String), outcome: 'dropped: unknown installation',
    }]);
  });

  it('claims an installation started from GitSpace and links projects using its repositories, with notices', async () => {
    const key = await rsaKey('pkcs1');
    await createApp(key);
    const notices = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
    const pantry = await project('Pantry', 'git@github.com:inKibra/Pantry.git');
    await project('Elsewhere', 'https://github.com/someone/else.git');
    const repositories = { names: ['inKibra/pantry', 'inKibra/tools'] };
    installationApi(key, 91, 'inKibra', repositories);

    // A setup callback without GitSpace's state claims nothing: the installation webhook decides.
    const stray = outcome(await setupCallback(91, 'install', null));
    expect(stray.get('github')).toBe('received');
    expect((await github().state()).installations).toEqual([]);

    const state = await installState();
    expect(outcome(await setupCallback(91, 'install', state)).get('github')).toBe('installed');
    expect((await github().state()).installations).toEqual([{
      id: 91, account: { login: 'inKibra', kind: 'organization' }, repositorySelection: 'selected',
      repositories: ['inKibra/pantry', 'inKibra/tools'], permissions: { metadata: 'read', contents: 'write' },
      installedAt: '2026-10-17T12:00:00.000Z', projects: [{ id: pantry.id, name: 'Pantry', repository: 'inKibra/pantry' }],
    }]);
    await vi.waitFor(() => expect(notices).toHaveBeenCalledWith({ projectId: pantry.id, workspaceId: pantry.id }, 'Linked to GitHub: GitSpace test on inKibra covers inKibra/pantry.'));
    expect(notices).toHaveBeenCalledTimes(1);
    // The state was spent by that install.
    expect(outcome(await setupCallback(92, 'install', state)).get('github')).toBe('received');
    expect((await github().state()).installations.map((installation) => installation.id)).toEqual([91]);

    // GitHub reports the selection changed; the project unlinks.
    repositories.names = ['inKibra/tools'];
    const body = JSON.stringify({ action: 'removed', installation: { id: 91 }, repositories_removed: [{ full_name: 'inKibra/pantry' }] });
    expect((await deliver('installation_repositories', 'selection-changed', body, await signature(body))).status).toBe(202);
    const after = await github().state();
    expect(after.installations[0]).toMatchObject({ repositories: ['inKibra/tools'], projects: [] });
    expect(after.deliveries[0]).toMatchObject({ id: 'selection-changed', outcome: 'repositories refreshed' });
    await vi.waitFor(() => expect(notices).toHaveBeenCalledWith({ projectId: pantry.id, workspaceId: pantry.id }, 'Unlinked from GitHub: inKibra no longer covers inKibra/pantry.'));
  });

  it('uninstalls an installation GitSpace did not start once its grace period ends, and keeps claimed ones', async () => {
    const key = await rsaKey('pkcs1');
    await createApp(key);
    installationApi(key, 92, 'inKibra', { names: [] });
    const uninstalled: string[] = [];
    network.use(http.delete(`${API}/app/installations/:id`, async ({ params, request }) => {
      if (!await verifiedClaims(bearer(request), key.publicKey)) return HttpResponse.json({ message: 'Bad credentials' }, { status: 401 });
      uninstalled.push(String(params.id));
      return new HttpResponse(null, { status: 204 });
    }));
    const installationCreated = async (installationId: number, deliveryId: string) => {
      const body = JSON.stringify(createdPayload(installationId, 'inKibra', 'stranger'));
      expect((await deliver('installation', deliveryId, body, await signature(body))).status).toBe(202);
    };
    await installationCreated(91, 'stranger-installed');
    // GitHub may deliver the webhook before the browser reaches the setup callback; the claim still wins.
    await installationCreated(92, 'ours-installed');
    expect(outcome(await setupCallback(92, 'install', await installState())).get('github')).toBe('installed');

    expect(await runDurableObjectAlarm(github())).toBe(true);
    expect(uninstalled).toEqual([]);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000 + 1);
    expect(await runDurableObjectAlarm(github())).toBe(true);
    expect(uninstalled).toEqual(['91']);
    expect(await runDurableObjectAlarm(github())).toBe(false);
    const view = await github().state();
    expect(view.installations.map((installation) => installation.id)).toEqual([92]);
    expect(view.deliveries.find((delivery) => delivery.id === 'stranger-installed')?.outcome).toContain('not expected');
    expect(view.removed).toEqual([{ account: 'inKibra', installedBy: 'stranger', removedAt: expect.any(String) }]);
  });

  it('removes the App: uninstalled everywhere, sign-ins through it ended, its keys gone, and says where GitHub didn’t answer', async () => {
    const key = await rsaKey('pkcs1');
    await createApp(key);
    installationApi(key, 92, 'crumb', { names: [] });
    const waiting = JSON.stringify(createdPayload(91, 'riverbend', 'stranger'));
    expect((await deliver('installation', 'waiting', waiting, await signature(waiting))).status).toBe(202);
    expect(outcome(await setupCallback(92, 'install', await installState())).get('github')).toBe('installed');
    await runInDurableObject(vault(), async (instance) => {
      await instance['storeGitHubPersonToken']('p-theo', 'app-user', 'theo', { access_token: 'ghu_theo' });
      await instance['storeGitHubPersonToken']('p-theo', 'fine-grained', 'theo', { access_token: 'github_pat_theo' });
    });
    const uninstalled: string[] = [], ended: unknown[] = [];
    network.use(
      http.delete(`${API}/app/installations/:id`, ({ params }) => {
        if (params.id === '92') return HttpResponse.json({ message: 'Server Error' }, { status: 500 });
        uninstalled.push(String(params.id));
        return new HttpResponse(null, { status: 204 });
      }),
      http.delete(`${API}/applications/:client/grant`, async ({ params, request }) => {
        ended.push([params.client, request.headers.get('authorization'), await request.json()]);
        return new HttpResponse(null, { status: 204 });
      }),
    );

    const removed = await github().removeApp();
    expect(removed).toMatchObject({ deleteUrl: 'https://github.com/settings/apps/gitspace-test/advanced', left: ['crumb'], people: 1, state: { app: null, installations: [], unconfirmed: [], requests: [], deliveries: [] } });
    expect(uninstalled).toEqual(['91']);
    expect(ended).toEqual([['Iv1.client', `Basic ${btoa(`Iv1.client:${CLIENT_SECRET}`)}`, { access_token: 'ghu_theo' }]]);
    await runInDurableObject(vault(), (_instance, state) => {
      expect(state.storage.sql.exec('SELECT app_id FROM github_app_secrets').toArray()).toEqual([]);
      // A token somebody made themselves is not the App's.
      expect(state.storage.sql.exec('SELECT kind FROM github_person_tokens').toArray()).toEqual([{ kind: 'fine-grained' }]);
    });
    expect((await deliver('installation', 'after', waiting, await signature(waiting))).ok).toBe(false);
    // The next App starts from nothing.
    await createApp(await rsaKey('pkcs1'));
    expect(await github().state()).toMatchObject({ app: { slug: 'gitspace-test' }, installations: [] });
  });

  it('names the machine attached to the base workspace as the bridge to a private repository the App does not cover', async () => {
    const app = await project('Octo App', 'git@github.com:octo-labs/private-app.git');
    network.use(http.get('https://github.com/octo-labs/private-app.git/info/refs', () => new HttpResponse('Repository not found', { status: 401 })));
    await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).putMachine({
      id: 'desktop', label: 'Desktop', state: 'online', rpcEndpoint: '/tunnel/desktop/rpc', kind: 'physical', provider: 'physical',
      notes: '', desiredState: 'online', lifecycleRevision: 1, operationId: null, error: null,
    });
    vi.spyOn(ArtifactsCodeStore.prototype, 'awaitsMachineSeed').mockResolvedValue(false);
    // The bridge reads the base branch and live workspaces' branches; a workspace being deleted is not read.
    const workspaces = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${app.id}`);
    for (const [branch, lifecycle] of [['sparkle', 'active'], ['retired', 'deleting']] as const) {
      await workspaces.putWorkspace({ id: `space-${crypto.randomUUID()}`, projectId: app.id, kind: 'worktree', name: branch, branch, phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle, goalId: null, expectedRevision: 0 });
    }
    const needsApp = { state: 'needs-app', repository: 'octo-labs/private-app', organization: 'octo-labs', appName: null, branches: ['main', 'sparkle'], awaitsCopy: false };
    expect(await github().projectAccess(app.id)).toEqual({ ...needsApp, bridge: null });

    const base = RuntimeIdentitySchema.parse({ projectId: app.id, workspaceId: app.id });
    const attachments = (change: (store: AttachmentStore) => Promise<unknown>) => runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${app.id}`), async (_instance: SpaceAuthorityDO, state) => {
      await state.storage.put('runtime.identity', base);
      await change(new AttachmentStore(state.storage, { seal: async () => 'sealed', open: async () => 'secret', dispatch: async () => { throw new Error('No dispatch in access tests'); } }));
    });
    // Attached while its relay connection is down.
    await attachments(store => store.attach(RuntimeAttachInputSchema.parse({ ...base, machineId: 'desktop', generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), false));
    expect(await github().projectAccess(app.id)).toEqual({ ...needsApp, bridge: { machineId: 'desktop', label: 'Desktop', online: false } });
    await attachments(async store => store.presence(RuntimeMachineIdSchema.parse('desktop'), true));
    expect(await github().projectAccess(app.id)).toEqual({ ...needsApp, bridge: { machineId: 'desktop', label: 'Desktop', online: true } });
    // A detached checkout bridges nothing.
    await attachments(async store => store.remove(RuntimeMachineIdSchema.parse('desktop')));
    expect(await github().projectAccess(app.id)).toEqual({ ...needsApp, bridge: null });
  });

  it('lists each repository of a project with the access projectAccess reports for it', async () => {
    vi.spyOn(ArtifactsCodeStore.prototype, 'awaitsMachineSeed').mockResolvedValue(false);
    vi.spyOn(GitHubAppDO.prototype, 'coverage').mockImplementation((repository) => repository === 'acme-labs/covered' ? 91 : null);
    network.use(
      http.get('https://github.com/acme-labs/open.git/info/refs', () => new HttpResponse('# service=git-upload-pack\n', { status: 200 })),
      http.get('https://github.com/acme-labs/closed.git/info/refs', () => new HttpResponse('Repository not found', { status: 401 })),
    );
    const cases: Array<[string, GitHubProjectAccess]> = [
      ['https://github.com/acme-labs/covered.git', { state: 'ready' }],
      ['https://github.com/acme-labs/open.git', { state: 'ready' }],
      ['https://github.com/acme-labs/closed.git', { state: 'needs-app', repository: 'acme-labs/closed', organization: 'acme-labs', appName: null, bridge: null, branches: ['main'], awaitsCopy: false }],
    ];
    for (const [remote, access] of cases) {
      const { id } = await project(`Acme ${remote}`, remote);
      expect(await github().projectRepositoryAccess(id)).toEqual([{ id: 'origin', url: remote, access }]);
      expect(await github().projectAccess(id)).toEqual(access);
    }
  });

  it('reads an SSH origin off GitHub only through the machine attached to the base workspace', async () => {
    const awaits = vi.spyOn(ArtifactsCodeStore.prototype, 'awaitsMachineSeed').mockResolvedValue(false);
    await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).putMachine({
      id: 'desktop', label: 'Desktop', state: 'online', rpcEndpoint: '/tunnel/desktop/rpc', kind: 'physical', provider: 'physical',
      notes: '', desiredState: 'online', lifecycleRevision: 1, operationId: null, error: null,
    });
    const origin = 'git@git.example.org:acme/tools.git';
    const tools = await project('Acme Tools', origin);
    const needsMachine = { state: 'needs-machine', origin, branches: ['main'], awaitsCopy: false };
    expect(await github().projectAccess(tools.id)).toEqual({ ...needsMachine, bridge: null });
    expect(await github().projectRepositoryAccess(tools.id)).toEqual([{ id: 'origin', url: origin, access: { ...needsMachine, bridge: null } }]);
    // Not yet copied in, it still needs the machine, never the cloud.
    awaits.mockResolvedValue(true);
    expect(await github().projectAccess(tools.id)).toEqual({ ...needsMachine, bridge: null, awaitsCopy: true });
    awaits.mockResolvedValue(false);

    const base = RuntimeIdentitySchema.parse({ projectId: tools.id, workspaceId: tools.id });
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${tools.id}`), async (_instance: SpaceAuthorityDO, state) => {
      await state.storage.put('runtime.identity', base);
      const store = new AttachmentStore(state.storage, { seal: async () => 'sealed', open: async () => 'secret', dispatch: async () => { throw new Error('No dispatch in access tests'); } });
      await store.attach(RuntimeAttachInputSchema.parse({ ...base, machineId: 'desktop', generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), true);
    });
    expect(await github().projectAccess(tools.id)).toEqual({ ...needsMachine, bridge: { machineId: 'desktop', label: 'Desktop', online: true } });

    // An ssh:// remote needs the machine too; an HTTPS one off GitHub the cloud reads itself.
    const scheme = await project('Acme Scheme', 'ssh://git@git.example.org/acme/tools.git');
    expect(await github().projectAccess(scheme.id)).toEqual({ ...needsMachine, origin: 'ssh://git@git.example.org/acme/tools.git', bridge: null });
    const https = await project('Acme HTTPS', 'https://git.example.org/acme/tools.git');
    expect(await github().projectAccess(https.id)).toEqual({ state: 'ready' });
  });

  it('says when a refused import left the project repository waiting for a machine to copy it in', async () => {
    const awaits = vi.spyOn(ArtifactsCodeStore.prototype, 'awaitsMachineSeed').mockResolvedValue(true);
    const app = await project('Acme Widgets', 'https://github.com/acme-labs/widgets.git');
    network.use(http.get('https://github.com/acme-labs/widgets.git/info/refs', () => new HttpResponse('Repository not found', { status: 401 })));
    expect(await github().projectAccess(app.id)).toEqual({ state: 'needs-app', repository: 'acme-labs/widgets', organization: 'acme-labs', appName: null, bridge: null, branches: ['main'], awaitsCopy: true });
    // An origin GitSpace reads without the App whose import was still refused (outside GitHub here) waits for the copy too.
    const assets = await project('Acme Assets', 'https://git.example.org/acme/assets.git');
    expect(await github().projectAccess(assets.id)).toEqual({ state: 'awaits-copy', origin: 'https://git.example.org/acme/assets.git' });
    // A repository the App covers whose copy Artifacts refused as too large waits for the copy as well.
    vi.spyOn(GitHubAppDO.prototype, 'coverage').mockReturnValue(91);
    expect(await github().projectAccess(app.id)).toEqual({ state: 'awaits-copy', origin: 'https://github.com/acme-labs/widgets.git' });
    awaits.mockResolvedValue(false);
    expect(await github().projectAccess(assets.id)).toEqual({ state: 'ready' });
    expect(await github().projectAccess(app.id)).toEqual({ state: 'ready' });
  });

  it("keeps an installation that answers a project's request for its organization, and one the App's owner made", async () => {
    const key = await rsaKey('pkcs1');
    await createApp(key);
    vi.spyOn(ArtifactsCodeStore.prototype, 'awaitsMachineSeed').mockResolvedValue(false);
    const portal = await project('Garden Portal', 'https://github.com/Meadowlark/garden-portal.git');
    network.use(
      http.get(`${API}/users/Meadowlark`, () => HttpResponse.json({ id: 1000001, login: 'Meadowlark' })),
      http.get('https://github.com/Meadowlark/garden-portal.git/info/refs', () => new HttpResponse('Repository not found', { status: 401 })),
    );
    expect(await github().projectAccess(portal.id)).toEqual({ state: 'needs-app', repository: 'Meadowlark/garden-portal', organization: 'Meadowlark', appName: 'GitSpace test', bridge: null, branches: ['main'], awaitsCopy: false });

    // Started from the project, GitHub opens with the repository's owner chosen, and the request names it.
    for (let attempt = 0; attempt < 2; attempt++) {
      const { url } = await github().startInstall(portal.id);
      expect(url).toMatch(/^https:\/\/github\.com\/apps\/gitspace-test\/installations\/new\/permissions\?target_id=1000001&state=[A-Za-z0-9_-]{43}$/u);
      expect(outcome(await setupCallback(0, 'request', new URL(url).searchParams.get('state'))).get('github')).toBe('requested');
    }
    const requested = await github().projectAccess(portal.id);
    expect(requested).toMatchObject({ state: 'requested', branches: ['main'], request: { organization: 'Meadowlark', project: { id: portal.id, name: 'Garden Portal' }, repository: 'Meadowlark/garden-portal', times: 2 } });
    expect((await github().state()).requests).toHaveLength(1);
    // GitHub drops the state on its own pages (a request already pending sends the install to its target picker): the
    // redirect records nothing, and the account's own browser records what it started.
    expect(outcome(await setupCallback(0, 'request', null)).get('github')).toBe('request-unrecorded');
    expect((await github().state()).requests).toMatchObject([{ times: 2 }]);
    expect((await github().recordStartedRequest(portal.id)).requests).toMatchObject([{ organization: 'Meadowlark', project: { id: portal.id }, times: 3 }]);

    // An owner of Meadowlark approves it elsewhere: no state reaches GitSpace, only the webhook.
    installationApi(key, 95, 'Meadowlark', { names: ['Meadowlark/garden-portal'] });
    const approved = JSON.stringify(createdPayload(95, 'Meadowlark', 'meadow-owner'));
    expect((await deliver('installation', 'meadowlark-approved', approved, await signature(approved))).status).toBe(202);
    const kept = await github().state();
    expect(kept.installations.map((installation) => installation.account.login)).toEqual(['Meadowlark']);
    expect(kept.requests).toEqual([]);
    expect(kept.deliveries[0]?.outcome).toBe('kept: answers the request for Meadowlark');
    expect(await github().projectAccess(portal.id)).toEqual({ state: 'ready' });

    // The App's owner installs it straight from GitHub, with no request at all.
    installationApi(key, 96, 'octo-labs', { names: [] });
    const own = JSON.stringify(createdPayload(96, 'octo-labs', 'octo'));
    expect((await deliver('installation', 'owner-installed', own, await signature(own))).status).toBe(202);
    expect((await github().state()).installations.map((installation) => installation.id)).toEqual([95, 96]);
  });

  it('waits for confirmation while a request of unknown organization is pending, and uninstalls one never confirmed', async () => {
    const key = await rsaKey('pkcs1');
    await createApp(key);
    const uninstalled: string[] = [];
    network.use(http.delete(`${API}/app/installations/:id`, ({ params }) => { uninstalled.push(String(params.id)); return new HttpResponse(null, { status: 204 }); }));
    for (let attempt = 0; attempt < 2; attempt++) expect(outcome(await setupCallback(0, 'request', await installState())).get('github')).toBe('requested');
    expect((await github().state()).requests).toMatchObject([{ organization: null, project: null, times: 2 }]);

    const arrivals: Array<[number, string]> = [[97, 'acme-labs'], [98, 'other-org']];
    for (const [id, account] of arrivals) {
      const body = JSON.stringify(createdPayload(id, account, 'someone', ['acme-labs/site']));
      expect((await deliver('installation', `installed-${id}`, body, await signature(body))).status).toBe(202);
    }
    const waiting = await github().state();
    expect(waiting.installations).toEqual([]);
    expect(waiting.unconfirmed.map((installation) => [installation.id, installation.account.login, installation.installedBy])).toEqual([[97, 'acme-labs', 'someone'], [98, 'other-org', 'someone']]);
    expect(Date.parse(waiting.unconfirmed[0]!.removeAt) - Date.now()).toBeGreaterThan(6 * 24 * 60 * 60_000);
    expect(await github().coverage('acme-labs/site')).toBeNull();
    // Nothing an unconfirmed installation sends reaches automations or projects.
    const push = JSON.stringify({ installation: { id: 97 }, repository: { full_name: 'acme-labs/site' }, ref: 'refs/heads/main', after: 'a'.repeat(40) });
    await deliver('push', 'unconfirmed-push', push, await signature(push));
    expect((await github().state()).deliveries[0]?.outcome).toBe('recorded: installation not kept');

    installationApi(key, 97, 'acme-labs', { names: ['acme-labs/site'] });
    const confirmed = await github().confirmInstallation(97);
    expect(confirmed.installations.map((installation) => installation.id)).toEqual([97]);
    expect(confirmed.requests).toMatchObject([{ organization: null, times: 1 }]);
    expect(confirmed.unconfirmed.map((installation) => installation.id)).toEqual([98]);

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 7 * 24 * 60 * 60_000 + 1);
    expect(await runDurableObjectAlarm(github())).toBe(true);
    expect(uninstalled).toEqual(['98']);
    const after = await github().state();
    expect(after.unconfirmed).toEqual([]);
    expect(after.removed).toMatchObject([{ account: 'other-org', installedBy: 'someone' }]);
  });

  it('lists a kept installation someone uninstalled on GitHub with the projects it served, and uninstalls one from GitSpace without listing it', async () => {
    const key = await rsaKey('pkcs1');
    await createApp(key);
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
    const pantry = await project('Pantry', 'git@github.com:inKibra/pantry.git');
    const deleted: string[] = [];
    network.use(http.delete(`${API}/app/installations/:id`, ({ params }) => { deleted.push(String(params.id)); return new HttpResponse(null, { status: 204 }); }));
    installationApi(key, 91, 'inKibra', { names: ['inKibra/pantry'] });
    expect(outcome(await setupCallback(91, 'install', await installState())).get('github')).toBe('installed');
    const removedOnGitHub = JSON.stringify({ action: 'deleted', installation: { id: 91 }, sender: { login: 'meadow-owner' } });
    await deliver('installation', 'removed-on-github', removedOnGitHub, await signature(removedOnGitHub));
    const lost = await github().state();
    expect(lost.installations).toEqual([]);
    expect(lost.uninstalled).toEqual([{ id: 91, account: { login: 'inKibra', kind: 'organization' }, uninstalledBy: 'meadow-owner', uninstalledAt: expect.any(String), projects: [{ id: pantry.id, name: 'Pantry', repository: 'inKibra/pantry' }] }]);
    expect((await github().dismissUninstalled(91)).uninstalled).toEqual([]);

    installationApi(key, 93, 'inKibra', { names: ['inKibra/pantry'] });
    expect(outcome(await setupCallback(93, 'install', await installState())).get('github')).toBe('installed');
    const after = await github().uninstall(93);
    expect(deleted).toEqual(['93']);
    expect(after.installations).toEqual([]);
    // GitHub's deletion webhook follows; GitSpace already let go, so nothing is listed.
    const ours = JSON.stringify({ action: 'deleted', installation: { id: 93 }, sender: { login: 'octo' } });
    await deliver('installation', 'removed-by-gitspace', ours, await signature(ours));
    expect((await github().state()).uninstalled).toEqual([]);
  });

  it('replaces the private key only after GitHub accepts the new one for this App', async () => {
    const original = await rsaKey('pkcs1');
    await createApp(original);
    const rejected = await rsaKey('pkcs8');
    const accepted = await rsaKey('pkcs8');
    network.use(http.get(`${API}/app`, async ({ request }) => {
      if (await verifiedClaims(bearer(request), accepted.publicKey)) return HttpResponse.json({ id: APP_ID, slug: 'gitspace-test' });
      return HttpResponse.json({ message: 'A JSON web token could not be decoded' }, { status: 401 });
    }));

    await runInDurableObject(github(), async (instance) => {
      await expect(instance.rotateKey(rejected.pem)).rejects.toThrow('GitHub did not accept this private key');
      await expect(instance.rotateKey('-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----')).rejects.toThrow('not an RSA key');
    });
    expect(await verifiedClaims(await vault().githubAppJwt(), original.publicKey)).toMatchObject({ iss: APP_ID });

    await github().rotateKey(accepted.pem);
    const jwt = await vault().githubAppJwt();
    expect(await verifiedClaims(jwt, accepted.publicKey)).toMatchObject({ iss: APP_ID });
    expect(await verifiedClaims(jwt, original.publicKey)).toBeNull();
    // The webhook secret survives the key change.
    const body = JSON.stringify({ zen: 'Keep it logically awesome.' });
    expect((await deliver('ping', 'after-rotation', body, await signature(body))).status).toBe(202);
  });

  it('moves a pushed branch in every project using the repository, behind only where GitSpace lacks the head', async () => {
    const key = await rsaKey('pkcs1');
    await createApp(key);
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
    const stale = await project('Pantry', 'git@github.com:inKibra/Pantry.git');
    const current = await project('Pantry mirror', 'https://github.com/inkibra/pantry');
    const other = await project('Elsewhere', 'https://github.com/someone/else.git');
    installationApi(key, 91, 'inKibra', { names: ['inKibra/pantry'] });
    expect(outcome(await setupCallback(91, 'install', await installState())).get('github')).toBe('installed');
    const authority = (id: string) => env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${id}`);
    const workspaceId = `space-${crypto.randomUUID()}`;
    await authority(stale.id).putWorkspace({ id: workspaceId, projectId: stale.id, kind: 'worktree', name: 'Feature', branch: 'feature', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    const history = artifactsHistory();
    const root = history.commit([], `project-${stale.id}`, `project-${current.id}`);
    const pushed = history.commit([root], `project-${current.id}`);
    const ahead = history.commit([pushed], `project-${current.id}`);
    history.ref(`project-${stale.id}`, 'refs/heads/main', root);
    history.ref(`project-${current.id}`, 'refs/heads/main', ahead);
    const feature = history.commit([root], `workspace-${workspaceId}`);
    await seedCheckpoint(workspaceId, 'feature', feature);
    const push = async (deliveryId: string, change: { ref: string; after: string; deleted: boolean }) => {
      const body = JSON.stringify({ installation: { id: 91 }, repository: { full_name: 'inKibra/pantry' }, ...change });
      expect((await deliver('push', deliveryId, body, await signature(body))).status).toBe(202);
      return (await github().state()).deliveries.find((delivery) => delivery.id === deliveryId)?.outcome;
    };

    expect(await push('push-main', { ref: 'refs/heads/main', after: pushed, deleted: false })).toBe(`main → ${pushed.slice(0, 7)} for 2 projects`);
    // The origin is ahead of one project's copy; the other's copy already contains the pushed head.
    // Behind, it says how old the copy is, which a comparison with the base shows.
    expect((await authority(stale.id).getProject())?.remote).toMatchObject({ head: pushed, behind: true, copyFrom: expect.stringMatching(/^\d{4}-/u) });
    expect((await authority(current.id).getProject())?.remote).toEqual({ head: pushed, behind: false, checkedAt: expect.any(String) });
    expect((await authority(other.id).getProject())?.remote).toBeNull();
    const listed = await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).list();
    expect(listed.find((entry) => entry.id === stale.id)?.remote).toMatchObject({ head: pushed, behind: true, copyFrom: expect.stringMatching(/^\d{4}-/u) });
    expect(listed.find((entry) => entry.id === current.id)?.remote).toMatchObject({ head: pushed, behind: false });

    // GitHub redelivering the same delivery changes nothing, not even when the origin was checked.
    const recorded = (await authority(stale.id).getProject())?.remote;
    await push('push-main', { ref: 'refs/heads/main', after: pushed, deleted: false });
    expect((await authority(stale.id).getProject())?.remote).toEqual(recorded);

    // The workspace on the pushed branch compares its own checkout.
    expect(await push('push-feature', { ref: 'refs/heads/feature', after: feature, deleted: false })).toBe(`feature → ${feature.slice(0, 7)} for 2 projects`);
    expect((await authority(stale.id).getWorkspace(workspaceId))?.remote).toMatchObject({ head: feature, behind: false });
    const elsewhere = history.commit([feature]);
    await push('push-feature-again', { ref: 'refs/heads/feature', after: elsewhere, deleted: false });
    expect((await authority(stale.id).getWorkspace(workspaceId))?.remote).toMatchObject({ head: elsewhere, behind: true });
    expect(await push('delete-feature', { ref: 'refs/heads/feature', after: '0'.repeat(40), deleted: true })).toBe('feature → deleted for 2 projects');
    expect((await authority(stale.id).getWorkspace(workspaceId))?.remote).toMatchObject({ head: null, behind: false });
    expect((await authority(stale.id).getProject())?.remote).toEqual(recorded);

    expect(await push('push-tag', { ref: 'refs/tags/v1', after: pushed, deleted: false })).toBe('recorded');
    expect((await authority(current.id).getProject())?.remote?.head).toBe(pushed);
  });

  it('queues Update base to read a force-push to a project\'s base branch, and nothing for an ordinary push or another branch', async () => {
    const key = await rsaKey('pkcs1');
    await createApp(key);
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
    const pantry = await project('Pantry', 'https://github.com/inkibra/pantry');
    installationApi(key, 91, 'inKibra', { names: ['inKibra/pantry'] });
    expect(outcome(await setupCallback(91, 'install', await installState())).get('github')).toBe('installed');
    const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${pantry.id}`);
    const history = artifactsHistory();
    const root = history.commit([], `project-${pantry.id}`);
    history.ref(`project-${pantry.id}`, 'refs/heads/main', root);
    const rewritten = history.commit([]);
    const push = async (deliveryId: string, change: { ref: string; after: string; forced: boolean }) => {
      const body = JSON.stringify({ installation: { id: 91 }, repository: { full_name: 'inKibra/pantry' }, deleted: false, ...change });
      expect((await deliver('push', deliveryId, body, await signature(body))).status).toBe(202);
      return (await github().state()).deliveries.find((delivery) => delivery.id === deliveryId)?.outcome;
    };
    const checks = async () => (await authority.visibleOperations()).filter((operation) => operation.kind === 'project.updateBase');

    expect(await push('push-feature', { ref: 'refs/heads/feature', after: rewritten, forced: true })).toBe(`feature → ${rewritten.slice(0, 7)} for 1 project`);
    expect(await push('push-plain', { ref: 'refs/heads/main', after: rewritten, forced: false })).toBe(`main → ${rewritten.slice(0, 7)} for 1 project`);
    expect(await checks()).toEqual([]);
    expect(await push('push-forced', { ref: 'refs/heads/main', after: rewritten, forced: true })).toBe(`main → ${rewritten.slice(0, 7)} for 1 project; rewrite checked in 1 project`);
    const [queued] = await checks();
    expect(queued).toMatchObject({ kind: 'project.updateBase', summary: 'main: origin rewrote it' });
    expect(await authority.operationRequest(queued?.id ?? '')).toEqual({ detect: 'push' });
  });

  it('queues automatic Update base on ordinary pushes to base branch only when autoUpdate is enabled', async () => {
    const key = await rsaKey('pkcs1');
    await createApp(key);
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
    const pantry = await project('Pantry auto', 'https://github.com/inkibra/pantry');
    installationApi(key, 92, 'inKibra', { names: ['inKibra/pantry'] });
    expect(outcome(await setupCallback(92, 'install', await installState())).get('github')).toBe('installed');
    const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${pantry.id}`);
    const history = artifactsHistory();
    const root = history.commit([], `project-${pantry.id}`);
    history.ref(`project-${pantry.id}`, 'refs/heads/main', root);
    const next = history.commit([root]);
    const push = async (deliveryId: string, change: { ref: string; after: string; forced: boolean }) => {
      const body = JSON.stringify({ installation: { id: 92 }, repository: { full_name: 'inKibra/pantry' }, deleted: false, ...change });
      expect((await deliver('push', deliveryId, body, await signature(body))).status).toBe(202);
      return (await github().state()).deliveries.find((delivery) => delivery.id === deliveryId)?.outcome;
    };
    const ops = async () => (await authority.visibleOperations()).filter((operation) => operation.kind === 'project.updateBase');

    await authority.updateBaseRewrite({ autoUpdate: true });
    expect(await push('push-other-branch', { ref: 'refs/heads/feature', after: next, forced: false })).toBe(`feature → ${next.slice(0, 7)} for 1 project`);
    expect(await ops()).toEqual([]);

    expect(await push('push-main-auto', { ref: 'refs/heads/main', after: next, forced: false })).toBe(`main → ${next.slice(0, 7)} for 1 project; base update queued in 1 project`);
    const [queued] = await ops();
    expect(queued).toMatchObject({ kind: 'project.updateBase', summary: 'main from origin (auto)' });
    expect(await authority.operationRequest(queued?.id ?? '')).toEqual({ auto: 'push' });
  });

  it('checks a covered origin only with an installation token, recording tracked branches it lacks as absent', async () => {
    const key = await rsaKey('pkcs1');
    await createApp(key);
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
    const pantry = await project('Pantry', 'git@github.com:inKibra/Pantry.git');
    installationApi(key, 91, 'inKibra', { names: ['inKibra/pantry'] });
    expect(outcome(await setupCallback(91, 'install', await installState())).get('github')).toBe('installed');
    const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${pantry.id}`);
    const gone = `space-${crypto.randomUUID()}`;
    await authority.putWorkspace({ id: gone, projectId: pantry.id, kind: 'worktree', name: 'Gone', branch: 'gone', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    artifactsHistory();
    const main = 'c'.repeat(40);
    const packet = (line: string) => (line.length + 4).toString(16).padStart(4, '0') + line;
    const authorizations: Array<string | null> = [];
    network.use(http.get('https://github.com/inKibra/Pantry.git/info/refs', ({ request }) => {
      authorizations.push(request.headers.get('authorization'));
      return new HttpResponse(packet('# service=git-upload-pack\n') + '0000' + packet(`${main} refs/heads/main\n`) + packet(`${'d'.repeat(40)} refs/heads/unrelated\n`) + '0000');
    }));

    await refreshProjectRemote(env, env.ACCOUNT_ID, pantry.id);
    expect(authorizations).toEqual([`Basic ${btoa('x-access-token:installation-token-91')}`]);
    expect((await authority.getProject())?.remote).toMatchObject({ head: main, behind: true });
    expect((await authority.getWorkspace(gone))?.remote).toMatchObject({ head: null, behind: false });

    // A project without a remote has no origin to read.
    const localId = crypto.randomUUID();
    const local = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${localId}`);
    await local.bootstrap({ id: localId, name: 'Local', repositoryReference: null, baseBranch: 'main', createdBy: 'user' });
    await refreshProjectRemote(env, env.ACCOUNT_ID, localId);
    expect((await local.getProject())?.remote).toBeNull();
    expect(authorizations).toHaveLength(1);
  });

  it('checks a project origin on its own once per interval from its last read, and never when checked only on request', async () => {
    const pantry = await project('Pantry', 'https://github.com/inKibra/Pantry.git');
    const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${pantry.id}`);
    artifactsHistory();
    const main = 'c'.repeat(40);
    const packet = (line: string) => (line.length + 4).toString(16).padStart(4, '0') + line;
    let reads = 0;
    network.use(http.get('https://github.com/inKibra/Pantry.git/info/refs', () => {
      reads += 1;
      return new HttpResponse(packet('# service=git-upload-pack\n') + '0000' + packet(`${main} refs/heads/main\n`) + '0000');
    }));
    const alarm = () => runInDurableObject(authority, (_instance, state) => state.storage.getAlarm());
    const hour = 60 * 60_000;

    // Never read: due now.
    expect(await alarm()).toBeLessThanOrEqual(Date.now() + 1_000);
    expect(await runDurableObjectAlarm(authority)).toBe(true);
    expect(reads).toBe(1);
    expect((await authority.getProject())?.remote).toMatchObject({ head: main });
    expect(await alarm()).toBeGreaterThan(Date.now() + 23 * hour);
    // Woken before it is due, it reads nothing.
    await runInDurableObject(authority, (instance: ProjectAuthorityDO) => instance.alarm());
    expect(reads).toBe(1);

    expect(await authority.setOriginCheck('hourly')).toBe('hourly');
    expect(await alarm()).toBeLessThanOrEqual(Date.now() + hour);
    expect(await alarm()).toBeGreaterThan(Date.now() + hour - 60_000);
    expect(await authority.setOriginCheck('manual')).toBe('manual');
    expect(await alarm()).toBeNull();
  });

  it('records the origin a machine read for a repository only it reads, and skips it on schedule rather than failing', async () => {
    const vault = await project('Vault', 'https://github.com/acme/vault.git');
    const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${vault.id}`);
    const history = artifactsHistory();
    const copied = history.commit([], `project-${vault.id}`);
    history.ref(`project-${vault.id}`, 'refs/heads/main', copied);
    const ahead = history.commit([copied]);
    let reads = 0;
    network.use(http.get('https://github.com/acme/vault.git/info/refs', () => { reads += 1; return new HttpResponse('Authentication required', { status: 401 }); }));
    const logged = vi.spyOn(console, 'log');
    const warned = vi.spyOn(console, 'warn');

    // The scheduled check cannot call a machine: GitHub refusing the cloud is a skip with the reason, not a failure.
    expect(await runDurableObjectAlarm(authority)).toBe(true);
    expect(reads).toBe(1);
    // Logged events about this project, as [logged, warned].
    expect([logged, warned].map(spy => spy.mock.calls.flatMap(([line]) => typeof line === 'string' && line.includes(vault.id) ? [JSON.parse(line).event] : []))).toEqual([['origin_check_skipped'], []]);
    expect((await authority.getProject())?.remote).toBeNull();

    // Check origin from the cloud says who reads it.
    await expect(refreshProjectRemote(env, env.ACCOUNT_ID, vault.id)).rejects.toThrow('only through a machine, with that machine\'s SSH key');
    // The branches a machine read are recorded without the cloud reading the origin; tracked ones it lacks are absent.
    const gone = `space-${crypto.randomUUID()}`;
    await authority.putWorkspace({ id: gone, projectId: vault.id, kind: 'worktree', name: 'Gone', branch: 'gone', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    const before = reads;
    await refreshProjectRemote(env, env.ACCOUNT_ID, vault.id, [{ branch: 'main', commit: ahead }, { branch: 'unrelated', commit: copied }]);
    expect(reads).toBe(before);
    expect((await authority.getProject())?.remote).toMatchObject({ head: ahead, behind: true });
    expect((await authority.getWorkspace(gone))?.remote).toMatchObject({ head: null, behind: false });
  });

  it('reuses an installation token per repository and access until shortly before it expires, and mints afresh after a delivery', async () => {
    const key = await rsaKey('pkcs1');
    await createApp(key);
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
    installationApi(key, 91, 'inKibra', { names: ['inKibra/pantry'] });
    expect(outcome(await setupCallback(91, 'install', await installState())).get('github')).toBe('installed');
    const minted: string[] = [];
    let expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    network.use(http.post(`${API}/app/installations/91/access_tokens`, async ({ request }) => {
      const body: unknown = await request.json();
      minted.push(JSON.stringify(body));
      return HttpResponse.json({ token: `token-${minted.length}`, expires_at: expiresAt }, { status: 201 });
    }));
    expect((await github().repositoryToken('inKibra/pantry', 'read', null)).token).toBe('token-1');
    expect((await github().repositoryToken('inKibra/Pantry', 'read', null)).token).toBe('token-1');
    expect((await github().repositoryToken('inKibra/pantry', 'write', null)).token).toBe('token-2');
    expect(minted).toHaveLength(2);
    // A delivery can change coverage: the next request mints again.
    const body = JSON.stringify({ action: 'added', installation: { id: 91 }, repositories_added: [] });
    expect((await deliver('installation_repositories', 'coverage-changed', body, await signature(body))).status).toBe(202);
    expect((await github().repositoryToken('inKibra/pantry', 'read', null)).token).toBe('token-3');
    // A token with less than five minutes left is not reused.
    expiresAt = new Date(Date.now() + 60_000).toISOString();
    await deliver('installation_repositories', 'coverage-changed-again', body, await signature(body));
    expect((await github().repositoryToken('inKibra/pantry', 'read', null)).token).toBe('token-4');
    expect((await github().repositoryToken('inKibra/pantry', 'read', null)).token).toBe('token-5');
  });

  it('includes actions, checks, pull_requests, and issues in repositoryToken only when granted on the installation', async () => {
    const key = await rsaKey('pkcs1');
    await createApp(key);
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
    installationApi(key, 92, 'inKibra', {
      names: ['inKibra/pantry'],
      permissions: { metadata: 'read', contents: 'write', workflows: 'write', actions: 'write', checks: 'write', statuses: 'write', pull_requests: 'write', issues: 'write' },
    });
    expect(outcome(await setupCallback(92, 'install', await installState())).get('github')).toBe('installed');
    const minted: Array<Record<string, unknown>> = [];
    network.use(http.post(`${API}/app/installations/92/access_tokens`, async ({ request }) => {
      minted.push(await request.json() as Record<string, unknown>);
      return HttpResponse.json({ token: `tok-${minted.length}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
    }));
    await github().repositoryToken('inKibra/pantry', 'read', null);
    await github().repositoryToken('inKibra/pantry', 'write', null);
    expect(minted[0]?.permissions).toEqual({ contents: 'read', metadata: 'read', actions: 'read', checks: 'read', statuses: 'read', pull_requests: 'read', issues: 'read' });
    expect(minted[1]?.permissions).toEqual({ contents: 'write', workflows: 'write', metadata: 'read', actions: 'write', checks: 'read', statuses: 'read', pull_requests: 'write', issues: 'write' });
  });

  const read = (url: string, cookie?: string) => SELF.fetch(`${env.ACCOUNT_URL}/v1${url}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });
  const cookieOf = (response: Response, name: string) => response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`))?.split(';')[0] ?? '';
  /** A reader's GitHub sign-in from a shared guide's page with OAuth `code`: the sealed reader cookie it ends with. */
  const signIn = async (url: string, code: string) => {
    const started = await read(`${url}/sign-in`);
    expect(started.status).toBe(303);
    const authorize = new URL(started.headers.get('location') ?? '');
    expect(`${authorize.origin}${authorize.pathname}`).toBe('https://github.com/login/oauth/authorize');
    expect(authorize.searchParams.get('client_id')).toBe('Iv1.client');
    const state = authorize.searchParams.get('state') ?? '';
    const pending = cookieOf(started, '__Host-gitspace-guide-sign-in');
    // A callback whose state is not the one this browser started is refused.
    expect((await SELF.fetch(`${env.ACCOUNT_URL}/github/callback?code=${code}&state=forged`, { redirect: 'manual', headers: { cookie: pending } })).status).toBe(400);
    const returned = await SELF.fetch(`${env.ACCOUNT_URL}/github/callback?code=${code}&state=${state}`, { redirect: 'manual', headers: { cookie: pending } });
    expect(returned.status).toBe(303);
    expect(returned.headers.get('location')).toBe(`${env.ACCOUNT_URL}${url}`);
    return cookieOf(returned, '__Host-gitspace-guide-reader');
  };

  it('shares a private repository’s guide only with GitHub readers who can read the repository', async () => {
    const tour = { root: 'tour', elements: { tour: { type: 'Sequence', props: { title: 'Search', frames: [{ content: { ref: 'section:search' }, say: 'Search arrives.' }, { content: { ref: 'exhibit:search:src/search.ts' }, say: 'Here it is.' }] }, children: [] } } };
    const key = await rsaKey('pkcs1');
    await createApp(key);
    const pantry = await project('Pantry', 'git@github.com:inKibra/Pantry.git');
    const open = await project('Open', 'https://github.com/inKibra/open');
    const uncovered = await project('Elsewhere', 'https://github.com/someone/private');
    installationApi(key, 91, 'inKibra', { names: ['inKibra/pantry'] });
    expect(outcome(await setupCallback(91, 'install', await installState())).get('github')).toBe('installed');
    const history = artifactsHistory();
    // Each commit's tree is keyed by the commit itself, as the history fixture reports it; `src/search.ts` changes.
    const trees: Record<string, ArtifactsTreeEntry[]> = {};
    const blobs: Record<string, string> = { ['a'.repeat(40)]: 'export const search = null;\n', ['b'.repeat(40)]: 'export const search = (query: string) => query;\n' };
    const snapshot = (commit: string, blob: string) => {
      trees[commit] = [{ name: 'src', hash: `${commit}:src`, mode: '40000', type: 'tree' }];
      trees[`${commit}:src`] = [{ name: 'search.ts', hash: blob, mode: '100644', type: 'blob' }];
    };
    vi.spyOn(ArtifactsCodeStore.prototype, 'reader').mockImplementation(function (this: ArtifactsCodeStore, repository: string) {
      return {
        readTree: async (oid: string) => trees[oid] ?? null,
        readBlob: async (oid: string) => blobs[oid] === undefined ? null : new Blob([blobs[oid]]),
        readCommit: (hash: string) => this.readCommit(repository, hash),
        log: (start: string, limit?: number) => this.log(repository, start, limit),
        close: async () => {},
      };
    });
    const repositoryReads: Array<{ repository: string; token: string }> = [];
    const readers: Record<string, { token: string; login: string }> = { 'code-member': { token: 'user-token-member', login: 'member' }, 'code-outsider': { token: 'user-token-outsider', login: 'outsider' } };
    network.use(
      // Git serves a public repository's refs to anyone and asks for credentials on a private one.
      http.get('https://github.com/:owner/:name/info/refs', ({ params }) => `${String(params.owner)}/${String(params.name)}` === 'inKibra/open.git'
        ? new HttpResponse('001e# service=git-upload-pack\n0000')
        : new HttpResponse('Authentication required', { status: 401 })),
      http.get(`${API}/repos/:owner/:name`, ({ params, request }) => {
        const repository = `${String(params.owner)}/${String(params.name)}`;
        repositoryReads.push({ repository, token: bearer(request) });
        // GitHub shows a private repository only to users who can read it.
        if (bearer(request) === 'user-token-member') return HttpResponse.json({ id: numberOf(repository), private: true });
        return HttpResponse.json({ message: 'Not Found' }, { status: 404 });
      }),
      http.post('https://github.com/login/oauth/access_token', async ({ request }) => {
        const body = z.object({ client_id: z.string(), client_secret: z.string(), code: z.string(), redirect_uri: z.string() }).parse(await request.json());
        const reader = readers[body.code];
        if (body.client_id !== 'Iv1.client' || body.client_secret !== CLIENT_SECRET || body.redirect_uri !== `${env.ACCOUNT_URL}/github/callback` || !reader) {
          return HttpResponse.json({ error: 'bad_verification_code' });
        }
        return HttpResponse.json({ access_token: reader.token, expires_in: 28_800 });
      }),
      http.get(`${API}/user`, ({ request }) => HttpResponse.json({ login: Object.values(readers).find((reader) => reader.token === bearer(request))?.login })),
    );
    const share = async (projectId: string) => {
      const workspaceId = `space-${crypto.randomUUID()}`;
      await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Feature', branch: 'feature', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
      const base = history.commit([], `workspace-${workspaceId}`, `project-${projectId}`);
      const head = history.commit([base], `workspace-${workspaceId}`);
      snapshot(base, 'a'.repeat(40));
      snapshot(head, 'b'.repeat(40));
      // The narrator recorded the merge base; origin's `staging` moved on since.
      history.ref(`project-${projectId}`, 'staging', history.commit([base], `project-${projectId}`));
      const source = await readInspectorContext(env, env.ACCOUNT_ID, workspaceId, projectId);
      await source.context.putChangeGuide({ ...source.identity, expectedRevision: 0, guide: {
        headCommit: head, baseRef: 'origin/staging', baseCommit: base, title: 'Pantry search', createdBy: 'narrator',
        sections: [{ id: 'search', title: 'Search', kind: 'behavior', explanation: 'Adds search.', why: '', exhibits: [{ path: 'src/search.ts', blobId: null, note: '', slowRead: false }], requirementIds: [] }],
        walkthrough: tour,
      } }, null);
      return { ...await createGuideShare(env, source, null, env.ACCOUNT_ID), base, head, workspaceId, source };
    };

    const shared = await share(pantry.id);
    expect(shared).toMatchObject({ access: 'github', repository: 'inKibra/Pantry', guideRevision: 1, headCommit: shared.head, expiresAt: null });
    // The link is absolute on the account origin; the reads below address its path.
    const link = new URL(shared.url).pathname;
    expect(shared.url).toBe(`${env.ACCOUNT_URL}${link}`);
    const anonymous = await read(link);
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toEqual({ denied: 'sign-in', repository: shared.repository, repositories: ['inKibra/Pantry'], signIn: `/v1${link}/sign-in`, login: null });

    const member = await signIn(link, 'code-member');
    expect(member).not.toContain('user-token-member');
    const guide = await read(link, member);
    expect(guide.status).toBe(200);
    expect(await guide.json()).toMatchObject({ repository: 'inKibra/Pantry', title: 'Pantry search', baseRef: 'origin/staging', baseCommit: shared.base, headCommit: shared.head });
    expect(repositoryReads.filter((entry) => entry.token === 'user-token-member')).toHaveLength(1);
    const diff = await read(`${link}/diff?path=${encodeURIComponent('src/search.ts')}`, member);
    expect(diff.status).toBe(200);
    const patch = z.object({ patch: z.string(), baseCommit: z.string(), headCommit: z.string() }).parse(await diff.json());
    expect(patch).toMatchObject({ baseCommit: shared.base, headCommit: shared.head });
    expect(patch.patch).toContain('-export const search = null;\n+export const search = (query: string) => query;');
    const notExhibit = await read(`${link}/diff?path=${encodeURIComponent('src/other.ts')}`, member);
    expect(notExhibit.status).toBe(404);

    const outsider = await read(link, await signIn(link, 'code-outsider'));
    expect(outsider.status).toBe(403);
    expect(await outsider.json()).toMatchObject({ denied: 'no-access', login: 'outsider' });
    // Another repository that has the name now lets none of its readers in.
    network.use(http.get(`${API}/repos/:owner/:name`, () => HttpResponse.json({ id: 1, private: true }), { once: true }));
    const elsewhere = await read(link, member);
    expect([elsewhere.status, await elsewhere.json()]).toEqual([403, { error: expect.stringContaining('lets nobody in now') }]);
    // A tampered cookie is no session.
    expect((await read(link, `${member}x`)).status).toBe(401);
    // GitHub not answering, or the App gone since the guide was shared, is said on the guide's own page.
    const again = await signIn(link, 'code-member');
    network.use(http.get(`${API}/repos/:owner/:name`, () => HttpResponse.json({ message: 'Bad gateway' }, { status: 502 }), { once: true }));
    const unanswered = await read(link, again);
    expect([unanswered.status, await unanswered.json()]).toEqual([503, { error: expect.stringContaining('GitHub did not answer') }]);
    const appless = vi.spyOn(GitHubAppDO.prototype, 'readerClientId').mockReturnValue(null);
    const closed = await read(link, member);
    expect([closed.status, await closed.json()]).toEqual([503, { error: expect.stringContaining('has no GitHub App') }]);
    const started = await read(`${link}/sign-in`);
    expect([started.status, started.headers.get('location')]).toEqual([303, shared.url]);
    appless.mockRestore();

    expect(await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${pantry.id}`).revokeGuideShare(shared.id, shared.workspaceId)).toBe(true);
    expect((await read(link, member)).status).toBe(404);

    // The Inspector's own base comparison reads origin's `staging` from the project repository: the workspace
    // repository holds only the branches it pushed.
    await seedCheckpoint(shared.workspaceId, 'feature', shared.head);
    expect(await withCloudCheckout(env, env.ACCOUNT_ID, shared.source, 'base', 'origin/staging', async (checkout) => checkout.repositories[0]!.baseCommit)).toBe(shared.base);

    // A guide written before guides recorded their base commit is not shared: its diffs cannot be pinned.
    const older = await share(pantry.id).then(async ({ source }) => {
      const context = env.SPACE_CONTEXT.getByName(spaceContextName(env, env.ACCOUNT_ID, source.identity.projectId, source.identity.spaceId));
      await runInDurableObject(context, (_instance, state) => { state.storage.sql.exec('UPDATE inspector_guide_revisions SET base_commit = NULL'); });
      return source;
    });
    await expect(createGuideShare(env, older, null, env.ACCOUNT_ID)).rejects.toThrow('Regenerate it to share it');

    // A private repository the App is not installed on cannot check its readers, so it is not shared.
    await expect(share(uncovered.id)).rejects.toThrow('someone/private is private and the GitHub App is not installed on it');

    // Anyone with the link reads a public repository's guide.
    const opened = await share(open.id);
    expect(opened.access).toBe('public');
    const publicGuide = await read(new URL(opened.url).pathname);
    expect(publicGuide.status).toBe(200);
    // The guide's walkthrough travels with its share; its comments do not.
    expect(await publicGuide.json()).toMatchObject({ title: 'Pantry search', walkthrough: tour });
    // No guide is shared by a repository that only has the name.
    network.use(http.get(`${API}/repos/:owner/:name`, () => HttpResponse.json({ id: 1, private: true }), { once: true }));
    await expect(share(pantry.id)).rejects.toThrow('is a different repository now');
    // While GitSpace can't tell which repository the project's is, its name lets no reader in.
    const kept = await share(pantry.id);
    await runInDurableObject(env.USER_PROJECTS.getByName(env.ACCOUNT_ID), (_instance, state) => { state.storage.sql.exec('DELETE FROM project_repository_numbers'); });
    await runInDurableObject(github(), (_instance, state) => { state.storage.sql.exec('UPDATE installation_repositories SET repository_number = NULL'); });
    network.use(http.get(`${API}/repos/:owner/:name`, ({ request }) => bearer(request).startsWith('user-token') ? undefined : HttpResponse.json({ message: 'Not Found' }, { status: 404 })));
    const unchecked = await read(new URL(kept.url).pathname, member);
    expect([unchecked.status, await unchecked.json()]).toEqual([403, { error: expect.stringContaining('can’t check which repository on GitHub it goes by') }]);
    vi.spyOn(GitHubAppDO.prototype, 'readerClientId').mockReturnValue(null);
    await expect(share(pantry.id)).rejects.toThrow('Readers of a private repository’s guide sign in through the team’s GitHub App, and this team has none');
  });

  it('shares a guide of several repositories publicly only when every one is public, else with GitHub readers of all of them', async () => {
    const key = await rsaKey('pkcs1');
    await createApp(key);
    installationApi(key, 91, 'inKibra', { names: ['inKibra/pantry'] });
    expect(outcome(await setupCallback(91, 'install', await installState())).get('github')).toBe('installed');
    const history = artifactsHistory();
    // Each commit's tree is keyed by the commit itself; each repository's `src/search.ts` changes.
    const trees: Record<string, ArtifactsTreeEntry[]> = {};
    const blobs: Record<string, string> = { ['a'.repeat(40)]: 'export const app = 1;\n', ['b'.repeat(40)]: 'export const app = 2;\n', ['c'.repeat(40)]: 'export const lib = 1;\n', ['d'.repeat(40)]: 'export const lib = 2;\n' };
    const snapshot = (commit: string, blob: string) => {
      trees[commit] = [{ name: 'src', hash: `${commit}:src`, mode: '40000', type: 'tree' }];
      trees[`${commit}:src`] = [{ name: 'search.ts', hash: blob, mode: '100644', type: 'blob' }];
    };
    vi.spyOn(ArtifactsCodeStore.prototype, 'reader').mockImplementation(function (this: ArtifactsCodeStore, repository: string) {
      return {
        readTree: async (oid: string) => trees[oid] ?? null,
        readBlob: async (oid: string) => blobs[oid] === undefined ? null : new Blob([blobs[oid]]),
        readCommit: (hash: string) => this.readCommit(repository, hash),
        log: (start: string, limit?: number) => this.log(repository, start, limit),
        close: async () => {},
      };
    });
    // `open` and `docs` are public, so GitHub shows them to anyone; it shows `pantry` only to a reader it lets read it.
    const publicRepositories: Record<string, true> = { 'inkibra/open': true, 'inkibra/docs': true };
    const readers: Record<string, { token: string; login: string; reads: string[] }> = {
      'code-both': { token: 'user-token-both', login: 'both', reads: ['inkibra/pantry'] },
      'code-open': { token: 'user-token-open', login: 'open-only', reads: [] },
    };
    network.use(
      http.get('https://github.com/:owner/:name/info/refs', ({ params }) => Object.hasOwn(publicRepositories, `${String(params.owner)}/${String(params.name)}`.toLowerCase().replace(/\.git$/u, ''))
        ? new HttpResponse('001e# service=git-upload-pack\n0000')
        : new HttpResponse('Authentication required', { status: 401 })),
      http.get(`${API}/repos/:owner/:name`, ({ params, request }) => {
        const repository = `${String(params.owner)}/${String(params.name)}`.toLowerCase();
        const reader = Object.values(readers).find((candidate) => candidate.token === bearer(request));
        return Object.hasOwn(publicRepositories, repository) || reader?.reads.includes(repository)
          ? HttpResponse.json({ id: numberOf(repository), private: !Object.hasOwn(publicRepositories, repository) })
          : HttpResponse.json({ message: 'Not Found' }, { status: 404 });
      }),
      http.post('https://github.com/login/oauth/access_token', async ({ request }) => {
        const reader = readers[z.object({ code: z.string() }).passthrough().parse(await request.json()).code];
        return reader ? HttpResponse.json({ access_token: reader.token, expires_in: 28_800 }) : HttpResponse.json({ error: 'bad_verification_code' });
      }),
      http.get(`${API}/user`, ({ request }) => HttpResponse.json({ login: Object.values(readers).find((reader) => reader.token === bearer(request))?.login })),
    );
    /** A project of two repositories, `app` at `appUrl` and `lib` at `libUrl`, and a workspace whose guide shows a change in each. */
    const share = async (appUrl: string, libUrl: string) => {
      const projectId = crypto.randomUUID();
      const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
      const created = await authority.bootstrap({ id: projectId, name: `Two ${projectId}`, repositoryReference: appUrl, baseBranch: 'main', createdBy: 'user',
        repositories: [{ id: 'origin', url: appUrl, path: 'app', baseBranch: 'main' }, { id: 'lib', url: libUrl, path: 'lib', baseBranch: 'main' }] });
      await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await authority.setProjectLifecycle(created.revision, 'active'));
      const workspaceId = `space-${crypto.randomUUID()}`;
      const layout = [{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'lib' }];
      await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Feature', branch: 'feature', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, repositories: layout, expectedRevision: 0 });
      const [appRepository, libRepository] = [`workspace-${workspaceId}`, artifactsRepositoryOf(layout, workspaceId, 'lib')];
      const appBase = history.commit([], appRepository);
      const appHead = history.commit([appBase], appRepository);
      const libBase = history.commit([], libRepository);
      const libHead = history.commit([libBase], libRepository);
      snapshot(appBase, 'a'.repeat(40)); snapshot(appHead, 'b'.repeat(40)); snapshot(libBase, 'c'.repeat(40)); snapshot(libHead, 'd'.repeat(40));
      const source = await readInspectorContext(env, env.ACCOUNT_ID, workspaceId, projectId);
      await source.context.putChangeGuide({ ...source.identity, expectedRevision: 0, guide: {
        headCommit: appHead, baseRef: 'main', baseCommit: appBase, title: 'Two searches', createdBy: 'narrator',
        sections: [{ id: 'search', title: 'Search', kind: 'behavior', explanation: 'Adds search.', why: '', requirementIds: [],
          exhibits: ['app/src/search.ts', 'lib/src/search.ts'].map((path) => ({ path, blobId: null, note: '', slowRead: false })) }],
      } }, { version: 1, repositories: { origin: { head: appHead, base: appBase, baseRef: 'main' }, lib: { head: libHead, base: libBase, baseRef: 'main' } } });
      const shared = await createGuideShare(env, source, null, env.ACCOUNT_ID);
      return { ...shared, link: new URL(shared.url).pathname, projectId, libBase, libHead };
    };
    const exhibit = (link: string, path: string, cookie?: string) => read(`${link}/diff?path=${encodeURIComponent(path)}`, cookie);

    // Both public: anyone with the link reads the guide and both exhibits.
    const open = await share('https://github.com/inKibra/open', 'https://github.com/inKibra/docs');
    expect(open).toMatchObject({ access: 'public', repository: 'inKibra/open', repositories: ['inKibra/open', 'inKibra/docs'] });
    expect((await read(open.link)).status).toBe(200);
    expect((await exhibit(open.link, 'lib/src/search.ts')).status).toBe(200);

    // The first public and the second private: readers sign in, and must be able to read both.
    const mixed = await share('https://github.com/inKibra/open', 'git@github.com:inKibra/Pantry.git');
    expect(mixed).toMatchObject({ access: 'github', repository: 'inKibra/open', repositories: ['inKibra/open', 'inKibra/Pantry'] });
    expect(await (await read(mixed.link)).json()).toEqual({ denied: 'sign-in', repository: 'inKibra/open', repositories: ['inKibra/open', 'inKibra/Pantry'], signIn: `/v1${mixed.link}/sign-in`, login: null });
    expect((await exhibit(mixed.link, 'app/src/search.ts')).status).toBe(401);
    const openOnly = await signIn(mixed.link, 'code-open');
    const refused = await read(mixed.link, openOnly);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ denied: 'no-access', repository: 'inKibra/Pantry', login: 'open-only' });
    expect((await exhibit(mixed.link, 'app/src/search.ts', openOnly)).status).toBe(403);
    expect((await exhibit(mixed.link, 'lib/src/search.ts', openOnly)).status).toBe(403);

    // A reader of both reads the guide and each exhibit, each diffed at its own repository's commits.
    const both = await signIn(mixed.link, 'code-both');
    expect((await read(mixed.link, both)).status).toBe(200);
    const diff = z.object({ patch: z.string(), files: z.array(z.object({ repoId: z.string(), baseCommit: z.string(), headCommit: z.string() })) });
    const app = await exhibit(mixed.link, 'app/src/search.ts', both);
    expect(app.status).toBe(200);
    expect(diff.parse(await app.json()).patch).toContain('-export const app = 1;\n+export const app = 2;');
    const lib = await exhibit(mixed.link, 'lib/src/search.ts', both);
    expect(lib.status).toBe(200);
    const libDiff = diff.parse(await lib.json());
    expect(libDiff.patch).toContain('-export const lib = 1;\n+export const lib = 2;');
    expect(libDiff.files).toEqual([{ repoId: 'lib', baseCommit: mixed.libBase, headCommit: mixed.libHead }]);

    // A share stored before shares recorded every repository covers its first only: the second's exhibit is refused.
    await runInDurableObject(env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${mixed.projectId}`), (_instance, state) => {
      const [row] = state.storage.sql.exec<{ record_json: string }>('SELECT record_json FROM guide_shares WHERE token = ?', mixed.id).toArray();
      const { guide: { repositories, ...guide }, ...record } = z.object({ guide: z.object({ repositories: z.array(z.string()) }).passthrough() }).passthrough().parse(JSON.parse(row!.record_json));
      expect(repositories).toEqual(['inKibra/open', 'inKibra/Pantry']);
      state.storage.sql.exec('UPDATE guide_shares SET record_json = ? WHERE token = ?', JSON.stringify({ ...record, guide }), mixed.id);
    });
    expect((await exhibit(mixed.link, 'app/src/search.ts', both)).status).toBe(200);
    const uncovered = await exhibit(mixed.link, 'lib/src/search.ts', both);
    expect(uncovered.status).toBe(403);
    expect(await uncovered.json()).toEqual({ error: 'This file\'s repository is not covered by this link. Regenerate the share to include it.' });
  });
});
