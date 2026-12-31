import { ed25519 } from '@noble/curves/ed25519.js';
import { env, exports } from 'cloudflare:workers';
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import {
  RELAY_PROTOCOL_VERSION,
  createRelayAuthorization,
  decodeTunnelChunk,
  encodeTunnelChunk,
  tunnelRequestMessageSchema,
} from '@gitspace/protocol';
import { credentialProtocolBase64, signCredentialAuthorityGrant } from '@gitspace/protocol/credential-vault';
import { SERVICE_ASSERTION_HEADER, SERVICE_SHARE_COOKIE, SERVICE_STATE_COOKIE, verifyServiceAssertion, type ServiceCaller } from '@gitspace/protocol/service-access';
import { UserProjectIndexDO, type ProjectViewer } from '../src/project-authority.js';
import { CredentialVaultDO } from '../src/application.js';
import { GitHubAppDO } from '../src/github-app.js';
import { HostedRouteRegistryDO } from '../src/hosted-route-registry.js';
import { fetchInternalService } from '../src/service-access.js';
import { completeServiceGitHubSignIn, createServiceShare, revokeServiceShare, serviceSharesView, sharesOutsideTeam } from '../src/service-shares.js';
import { computer } from './machines.js';
import { network } from './network.js';
import { tenantRootPrivateKey } from './setup.js';

const PROJECT = 'shares-project';
const WORKSPACE = 'ws-shares';
const URL_HOST = `web--${WORKSPACE}--${env.TENANT_ID}-srv.gssh.dev`;
const VAULT_KEY = new Uint8Array(32).fill(53);
const machineKey = Uint8Array.from({ length: 32 }, (_, index) => 140 + index);
const OWNER: ProjectViewer = { principalId: env.ACCOUNT_ID, accountRole: 'owner' };
const LEAD: ProjectViewer = { principalId: 'p-shares-lead', accountRole: 'member' };
const ENGINEER: ProjectViewer = { principalId: 'p-shares-engineer', accountRole: 'member' };
const ADMIN: ProjectViewer = { principalId: 'p-shares-admin', accountRole: 'admin' };
const PERMISSION = 'can\'t share a running service outside the team. An Owner or Admin gives a role “Share a running service outside the team” in Settings › People & roles.';
const grant = signCredentialAuthorityGrant({
  version: 1,
  userId: env.ACCOUNT_ID,
  machineId: 'lab-shares',
  generation: 1,
  capabilities: ['storage.access', 'space.control'],
  signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(machineKey)),
  exchangePublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(machineKey)),
}, tenantRootPrivateKey);

interface Forwarded {
  method: string;
  path: string;
  headers: Headers;
  caller: ServiceCaller | undefined;
}

function extractCookie(response: Response, name: string): string | null {
  const raw = response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie') ?? ''];
  for (const line of raw) {
    const first = line.split(';', 1)[0] ?? '';
    if (first.startsWith(`${name}=`)) return first.slice(name.length + 1);
  }
  return null;
}

async function connectMachine(): Promise<Forwarded[]> {
  const target = '/ws?role=machine&id=lab-shares';
  const response = await exports.default.fetch(new Request(`https://relay.test${target}`, {
    headers: {
      upgrade: 'websocket',
      authorization: createRelayAuthorization(machineKey, target),
      'x-gitspace-machine-grant': btoa(JSON.stringify(grant)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, ''),
    },
  }));
  const socket = response.webSocket;
  if (!socket) throw new Error('Expected machine socket');
  socket.accept();
  const { publicKey } = await env.ACCOUNT_STATE.getByName(env.ACCOUNT_ID).browserTrust();
  const forwarded: Forwarded[] = [];
  const upgrades = new Set<string>();
  socket.addEventListener('message', event => {
    const message = tunnelRequestMessageSchema.parse(JSON.parse(String(event.data)));
    if (message.type === 'tunnel.request.start') {
      const headers = new Headers(message.headers);
      const caller = verifyServiceAssertion({
        header: headers.get(SERVICE_ASSERTION_HEADER),
        publicKey,
        accountId: env.ACCOUNT_ID,
        machineId: 'lab-shares',
        hostname: URL_HOST,
        method: message.method,
        target: message.path,
      })?.caller;
      forwarded.push({ method: message.method, path: message.path, headers, caller });
      if (headers.get('upgrade') === 'websocket') {
        upgrades.add(message.requestId);
        socket.send(JSON.stringify({ version: RELAY_PROTOCOL_VERSION, type: 'tunnel.websocket.open', requestId: message.requestId }));
      }
    } else if (message.type === 'tunnel.request.chunk') {
      decodeTunnelChunk(message.data);
    } else if (message.type === 'tunnel.request.end' && !upgrades.has(message.requestId)) {
      socket.send(JSON.stringify({ version: RELAY_PROTOCOL_VERSION, type: 'tunnel.response.start', requestId: message.requestId, status: 200, headers: [] }));
      socket.send(JSON.stringify({ version: RELAY_PROTOCOL_VERSION, type: 'tunnel.response.chunk', requestId: message.requestId, data: encodeTunnelChunk(new TextEncoder().encode('ok-from-service')) }));
      socket.send(JSON.stringify({ version: RELAY_PROTOCOL_VERSION, type: 'tunnel.response.end', requestId: message.requestId }));
    }
  });
  return forwarded;
}

async function seedProjectAndRoute(): Promise<void> {
  const project = await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${PROJECT}`).bootstrap({
    id: PROJECT,
    name: 'Shares Project',
    repositoryReference: 'https://github.com/acme/crumb',
    baseBranch: 'main',
    createdBy: 'principal-1',
  });
  const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
  await index.put(project);
  await index.putWorkspaceLocation(WORKSPACE, PROJECT);
  network.use(http.get('https://api.github.com/repos/acme/crumb', () => HttpResponse.json({ id: 7 })));
  for (const [viewer, roleId] of [[LEAD, 'lead'], [ENGINEER, 'engineer'], [ADMIN, 'engineer']] as const) {
    await index.putProjectMember({ projectId: PROJECT, principalId: viewer.principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  }
  await env.HOSTED_ROUTES.getByName(URL_HOST).lease(
    env.ACCOUNT_ID,
    PROJECT,
    {
      hostname: URL_HOST,
      workspaceId: WORKSPACE,
      serviceName: 'web',
      source: 'declared',
      machineId: 'lab-shares',
      ingress: 'http://127.0.0.1:3000',
      portName: 'http',
      port: 3000,
      generation: 1,
      leaseExpiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString(),
      health: 'healthy',
      updatedAt: new Date().toISOString(),
    },
    'lab-shares',
  );
}

beforeEach(async () => {
  const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
  await vault.bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(VAULT_KEY) });
  await vault.registerDevice(grant);
  await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).putMachine({ ...computer('lab-shares'), state: 'offline' });
  hasGitHubApp();
});

const share = (viewer: ProjectViewer, mode: 'public' | 'link' | 'github', ttlSeconds: number | null = 3600) =>
  createServiceShare(env, viewer, { projectId: PROJECT, spaceId: WORKSPACE, hostname: URL_HOST, mode, ttlSeconds });
const endAll = () => env.HOSTED_ROUTES.getByName(URL_HOST).clearShares(env.ACCOUNT_ID, WORKSPACE);
/** The team's GitHub App, through which visitors sign in. */
function hasGitHubApp(clientId: string | null = 'app-client') { vi.spyOn(GitHubAppDO.prototype, 'readerClientId').mockReturnValue(clientId); }
/** What GitHub says of the project's repository, to a team with a GitHub App. */
function repositoryIs(visibility: 'private' | 'public' | 'unread') {
  hasGitHubApp();
  return vi.spyOn(GitHubAppDO.prototype, 'repositoryIsPublic')
    .mockImplementation(async () => { if (visibility === 'unread') throw new Error('GitHub could not be reached'); return visibility === 'public'; });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await runInDurableObject(env.RELAY.getByName(env.RELAY_NAME), async (_instance, state) => {
    for (const socket of state.getWebSockets()) socket.close(1000, 'test complete');
    await state.storage.deleteAlarm();
  });
});

describe('3-mode hosted service sharing', () => {
  it('Mode 1 (public open lease): admits unauthenticated GET and cross-origin POST webhooks until revoked', async () => {
    const forwarded = await connectMachine();
    await seedProjectAndRoute();

    // Without a share, bare GET redirects to /service-access.
    const before = await exports.default.fetch(new Request(`https://${URL_HOST}/hello`, { redirect: 'manual' }));
    expect(before.status).toBe(303);
    expect(before.headers.get('location')).toContain('/service-access');

    // Enforce hard 4h public cap.
    await expect(createServiceShare(env, OWNER, {
      projectId: PROJECT, spaceId: WORKSPACE, hostname: URL_HOST, mode: 'public', ttlSeconds: 5 * 3600,
    })).rejects.toThrow(/4 hours/i);

    const created = await createServiceShare(env, OWNER, {
      projectId: PROJECT, spaceId: WORKSPACE, hostname: URL_HOST, mode: 'public', ttlSeconds: 3600,
    });
    expect(created.share.mode).toBe('public');
    expect(created.share.shareUrl).toBe(`https://${URL_HOST}`);

    // Unauthenticated GET + cross-origin POST (webhook) both succeed with noindex and clean metadata headers.
    const getRes = await exports.default.fetch(new Request(`https://${URL_HOST}/hello`, {
      headers: { 'x-gitspace-share-mode': 'spoofed' },
    }));
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe('ok-from-service');
    expect(getRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(forwarded[0]?.headers.get('x-gitspace-share-mode')).toBe('public');
    expect(forwarded[0]?.caller).toMatchObject({ kind: 'ingress', workspaceId: WORKSPACE, credential: 'managed' });

    const webhookRes = await exports.default.fetch(new Request(`https://${URL_HOST}/webhooks/twilio`, {
      method: 'POST',
      headers: { origin: 'https://api.twilio.com', 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'call' }),
    }));
    expect(webhookRes.status).toBe(200);
    expect(forwarded[1]?.method).toBe('POST');

    // Revoking immediately closes public access.
    await revokeServiceShare(env, OWNER, PROJECT, WORKSPACE, URL_HOST, created.share.id);
    const after = await exports.default.fetch(new Request(`https://${URL_HOST}/hello`, { redirect: 'manual' }));
    expect(after.status).toBe(303);
    expect(after.headers.get('location')).toContain('/service-access');
  });

  it('a webhook address: everybody reaches its path, no other, for as long as nobody ends it', async () => {
    const forwarded = await connectMachine();
    await seedProjectAndRoute();
    await endAll();
    const open = (path: string, ttlSeconds?: number) => createServiceShare(env, OWNER, { projectId: PROJECT, spaceId: WORKSPACE, hostname: URL_HOST, mode: 'route', path, ttlSeconds });
    const post = (path: string) => exports.default.fetch(new Request(`https://${URL_HOST}${path}`, { method: 'POST', headers: { origin: 'https://api.stripe.com', 'stripe-signature': 't=1' }, body: '{}', redirect: 'manual' }));
    await expect(open('/webhooks/stripe', 3600)).rejects.toThrow('has no duration');
    await expect(open('/*')).rejects.toThrow('To open the whole service, use an open lease');
    await expect(open('webhooks')).rejects.toThrow('needs a path like');

    const { share: stripe } = await open('/webhooks/stripe');
    expect(stripe).toMatchObject({ mode: 'route', path: '/webhooks/stripe', expiresAt: null, shareUrl: `https://${URL_HOST}/webhooks/stripe` });
    expect((await post('/webhooks/stripe')).status).toBe(200);
    expect([forwarded[0]?.method, forwarded[0]?.headers.get('stripe-signature'), forwarded[0]?.headers.get('x-gitspace-share-mode')]).toEqual(['POST', 't=1', 'route']);
    for (const path of ['/webhooks/stripe/more', '/webhooks', '/', '/orders']) expect((await post(path)).status, path).toBe(403);
    expect(forwarded).toHaveLength(1);

    // Another path is another address; the same one again replaces the first.
    const again = await open('/webhooks/stripe'), below = await open('/hooks/*');
    expect(below.view.shares.map(({ id, path }) => [id, path]).toSorted()).toEqual([[again.share.id, '/webhooks/stripe'], [below.share.id, '/hooks/*']].toSorted());
    expect((await post('/hooks/github/push')).status).toBe(200);
    await revokeServiceShare(env, OWNER, PROJECT, WORKSPACE, URL_HOST, again.share.id);
    expect([(await post('/webhooks/stripe')).status, (await post('/hooks/github')).status]).toEqual([403, 200]);
  });

  it('Mode 2 (private share link): keeps bare URL private, redeems token onto HttpOnly cookie, strips cookie to app, and revokes live', async () => {
    const forwarded = await connectMachine();
    await seedProjectAndRoute();

    const created = await createServiceShare(env, OWNER, {
      projectId: PROJECT, spaceId: WORKSPACE, hostname: URL_HOST, mode: 'link', ttlSeconds: 7200, label: 'PM demo',
    });
    expect(created.share.shareUrl).toMatch(new RegExp(`^https://${URL_HOST}/__gitspace/share/[A-Za-z0-9_-]{43}$`));
    // Subsequent list calls never re-expose the one-time token URL.
    const listed = await serviceSharesView(env, OWNER, PROJECT, WORKSPACE, URL_HOST);
    expect(listed.shares[0]?.shareUrl).toBeNull();

    // Bare URL stays private.
    const bare = await exports.default.fetch(new Request(`https://${URL_HOST}/app`, { redirect: 'manual' }));
    expect(bare.status).toBe(303);
    expect(bare.headers.get('location')).toContain('/service-access');

    // Redeeming the share link sets __Host-gitspace-service-share cookie and redirects to /.
    const redeem = await exports.default.fetch(new Request(`${created.share.shareUrl}?returnTo=%2Fapp`, { redirect: 'manual' }));
    expect(redeem.status).toBe(303);
    expect(redeem.headers.get('location')).toBe('/app');
    const shareCookie = extractCookie(redeem, SERVICE_SHARE_COOKIE);
    expect(shareCookie).toBeTruthy();

    // Subsequent request with the share cookie succeeds, and strips the platform share cookie before reaching the app.
    const okRes = await exports.default.fetch(new Request(`https://${URL_HOST}/app`, {
      headers: { cookie: `${SERVICE_SHARE_COOKIE}=${shareCookie}; app_session=keep-me` },
    }));
    expect(okRes.status).toBe(200);
    expect(forwarded[0]?.headers.get('x-gitspace-share-mode')).toBe('link');
    expect(forwarded[0]?.headers.get('cookie')).toBe('app_session=keep-me');

    // Revoking immediately rejects the existing cookie.
    await revokeServiceShare(env, OWNER, PROJECT, WORKSPACE, URL_HOST, created.share.id);
    const afterRevoke = await exports.default.fetch(new Request(`https://${URL_HOST}/app`, {
      headers: { cookie: `${SERVICE_SHARE_COOKIE}=${shareCookie}` },
      redirect: 'manual',
    }));
    expect(afterRevoke.status).toBe(303);
    expect(afterRevoke.headers.get('location')).toContain('/service-access');
  });

  it('Mode 3 (GitHub repo access): redirects to /service-share, redeems one-time ticket once, forwards login header, and revokes live', async () => {
    const forwarded = await connectMachine();
    await seedProjectAndRoute();

    const created = await createServiceShare(env, OWNER, {
      projectId: PROJECT, spaceId: WORKSPACE, hostname: URL_HOST, mode: 'github', ttlSeconds: null,
    });
    expect(created.share.repositories).toEqual(['acme/crumb']);

    // Unauthenticated visit redirects to /service-share (not /service-access) and sets state cookie.
    const gate = await exports.default.fetch(new Request(`https://${URL_HOST}/dashboard`, { redirect: 'manual' }));
    expect(gate.status).toBe(303);
    const location = new URL(gate.headers.get('location')!);
    expect(location.pathname).toBe('/service-share');
    expect(location.searchParams.get('hostname')).toBe(URL_HOST);
    expect(location.searchParams.get('returnTo')).toBe('/dashboard');
    const state = location.searchParams.get('state')!;
    expect(extractCookie(gate, SERVICE_STATE_COOKIE)).toBe(state);
    // GitHub's sign-in opens in no frame, and whoever sees the service in GitSpace has a login there.
    const framed = await exports.default.fetch(new Request(`https://${URL_HOST}/dashboard`, { redirect: 'manual', headers: { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'cross-site', referer: new URL('/', env.ACCOUNT_URL).href } }));
    expect(new URL(framed.headers.get('location') ?? '').pathname).toBe('/service-access');

    // Issue a one-time ticket (as completeServiceGitHubSignIn does after verifying /repos/acme/crumb).
    const ticket = await env.HOSTED_ROUTES.getByName(URL_HOST).issueGitHubShareTicket({
      tenant: env.ACCOUNT_ID,
      shareId: created.share.id,
      workspaceId: WORKSPACE,
      githubLogin: 'octocat',
      state,
      returnTo: '/dashboard',
    });

    // Redeem ticket on the service hostname.
    const callback = await exports.default.fetch(new Request(`https://${URL_HOST}/__gitspace/github-share?ticket=${encodeURIComponent(ticket)}`, {
      headers: { cookie: `${SERVICE_STATE_COOKIE}=${state}` },
      redirect: 'manual',
    }));
    expect(callback.status).toBe(303);
    expect(callback.headers.get('location')).toBe('/dashboard');
    const ghCookie = extractCookie(callback, SERVICE_SHARE_COOKIE);
    expect(ghCookie).toBeTruthy();

    // Ticket cannot be replayed.
    const replay = await exports.default.fetch(new Request(`https://${URL_HOST}/__gitspace/github-share?ticket=${encodeURIComponent(ticket)}`, {
      headers: { cookie: `${SERVICE_STATE_COOKIE}=${state}` },
      redirect: 'manual',
    }));
    expect(replay.status).toBe(401);

    // Cookie grants access and forwards verified GitHub login.
    const authed = await exports.default.fetch(new Request(`https://${URL_HOST}/dashboard`, {
      headers: { cookie: `${SERVICE_SHARE_COOKIE}=${ghCookie}` },
    }));
    expect(authed.status).toBe(200);
    expect(forwarded[0]?.headers.get('x-gitspace-share-mode')).toBe('github');
    expect(forwarded[0]?.headers.get('x-gitspace-share-github-login')).toBe('octocat');

    // Revoking immediately rejects the cookie.
    await revokeServiceShare(env, OWNER, PROJECT, WORKSPACE, URL_HOST, created.share.id);
    const afterRevoke = await exports.default.fetch(new Request(`https://${URL_HOST}/dashboard`, {
      headers: { cookie: `${SERVICE_SHARE_COOKIE}=${ghCookie}` },
      redirect: 'manual',
    }));
    expect(afterRevoke.status).toBe(303);
    expect(afterRevoke.headers.get('location')).toContain('/service-access');
  });
});

describe('who may share a service outside the team', () => {
  beforeEach(async () => { await seedProjectAndRoute(); await endAll(); });

  it('is one rule: a public link, a private link, and GitHub access unless a repository is known to be private', () => {
    expect([sharesOutsideTeam('public', 'private'), sharesOutsideTeam('link', 'private'), sharesOutsideTeam('github', 'private'), sharesOutsideTeam('github', 'public'), sharesOutsideTeam('github', 'unknown')])
      .toEqual([true, true, false, true, true]);
  });

  it('a public or private link takes the permission, which a Lead has and an Engineer lacks; an Admin goes by their role in the project', async () => {
    for (const mode of ['public', 'link'] as const) {
      expect((await share(LEAD, mode)).share).toMatchObject({ mode, createdBy: LEAD.principalId, revocable: true });
      for (const viewer of [ENGINEER, ADMIN]) await expect(share(viewer, mode)).rejects.toThrow(`Your project role in Shares Project (Engineer) ${PERMISSION}`);
      await expect(createServiceShare(env, ENGINEER, { projectId: PROJECT, spaceId: WORKSPACE, hostname: URL_HOST, mode: 'route', path: '/webhooks/stripe' })).rejects.toThrow(PERMISSION);
    }
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId: PROJECT, principalId: ADMIN.principalId, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    for (const mode of ['public', 'link'] as const) expect((await share(ADMIN, mode)).share.mode).toBe(mode);
    expect((await serviceSharesView(env, ENGINEER, PROJECT, WORKSPACE, URL_HOST)).refusals.public).toContain(PERMISSION);
    expect((await serviceSharesView(env, LEAD, PROJECT, WORKSPACE, URL_HOST)).refusals).toEqual({ public: null, link: null, github: null, route: null });
  });

  it('GitHub access takes it only when no repository is known to be private; one GitHub could not be asked about counts as public', async () => {
    repositoryIs('private');
    for (const viewer of [ENGINEER, LEAD, ADMIN]) {
      await endAll();
      expect((await share(viewer, 'github', null)).share).toMatchObject({ mode: 'github', expiresAt: null });
    }
    for (const visibility of ['public', 'unread'] as const) {
      vi.restoreAllMocks();
      repositoryIs(visibility);
      await endAll();
      for (const viewer of [ENGINEER, ADMIN]) await expect(share(viewer, 'github')).rejects.toThrow(PERMISSION);
      expect((await share(LEAD, 'github')).share.mode).toBe('github');
    }
  });

  it('a role gets it in the role editor', async () => {
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    const role = await index.createProjectRole({ name: `Presenter ${crypto.randomUUID()}`, description: 'Shows work', allowed: ['workspace.claim', 'services.share'] });
    await index.putProjectMember({ projectId: PROJECT, principalId: ENGINEER.principalId, roleId: role.roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    expect((await share(ENGINEER, 'link')).share.mode).toBe('link');
  });

  it('whoever made a share ends it, and so does anyone with the permission; everyone in the project sees who made it', async () => {
    repositoryIs('private');
    const leads = await share(LEAD, 'link');
    await expect(revokeServiceShare(env, ENGINEER, PROJECT, WORKSPACE, URL_HOST, leads.share.id)).rejects.toThrow('Someone else made this share.');
    const engineers = await share(ENGINEER, 'github');
    expect((await serviceSharesView(env, ENGINEER, PROJECT, WORKSPACE, URL_HOST)).shares.map(entry => [entry.createdBy, entry.revocable]).sort())
      .toEqual([[ENGINEER.principalId, true], [LEAD.principalId, false]]);
    expect((await revokeServiceShare(env, OWNER, PROJECT, WORKSPACE, URL_HOST, engineers.share.id)).shares.map(entry => entry.id)).toEqual([leads.share.id]);
    expect((await revokeServiceShare(env, LEAD, PROJECT, WORKSPACE, URL_HOST, leads.share.id)).shares).toEqual([]);
  });

  /** Whose shares of which kind are left, `[mode, maker]`. */
  const left = async () => (await serviceSharesView(env, OWNER, PROJECT, WORKSPACE, URL_HOST)).shares.map(entry => [entry.mode, entry.createdBy]).sort();
  const PEOPLE = [OWNER, LEAD, ENGINEER, ADMIN];

  it.each(['their project role', 'what their role allows', 'their team role'] as const)('someone who loses the permission by %s loses the links that need it, and nobody else’s end', async (by) => {
    repositoryIs('private');
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    const maker: ProjectViewer = by === 'their team role' ? { principalId: 'p-theo', accountRole: 'owner' } : LEAD;
    const other = by === 'their team role' ? LEAD : OWNER;
    const engineer = { projectId: PROJECT, principalId: maker.principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID } as const;
    if (by === 'what their role allows') await index.updateProjectRole({ roleId: 'engineer', name: 'Engineer', description: 'Builds', allowed: ['services.share'] });
    if (by !== 'their project role') await index.putProjectMember(engineer);
    await share(maker, 'link');
    await share(maker, 'github', null);
    await share(other, 'link');
    await share(maker, 'public');
    if (by === 'their project role') await index.putProjectMember(engineer);
    else if (by === 'what their role allows') await index.updateProjectRole({ roleId: 'engineer', name: 'Engineer', description: 'Builds', allowed: ['phase.code'] });
    else await index.doubtShares(maker.principalId);
    const people: ProjectViewer[] = [...PEOPLE.filter(({ principalId }) => principalId !== maker.principalId), { ...maker, accountRole: 'member' }];
    // The URL's object can't be reached now: the next change or read of the team's people ends them.
    const ending = vi.spyOn(HostedRouteRegistryDO.prototype, 'endOutsideSharesOf').mockRejectedValueOnce(new Error('unreachable'));
    await index.endLostShares(people);
    expect(ending).toHaveBeenCalledOnce();
    expect(await left()).toHaveLength(4);
    await index.endLostShares(people);
    // GitHub access to a private repository takes no permission.
    expect(await left()).toEqual([['github', maker.principalId], ['link', other.principalId]].sort());
  });

  it('someone who loses the permission loses GitHub access too where the repositories are public', async () => {
    repositoryIs('public');
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    await share(LEAD, 'github', null);
    await index.putProjectMember({ projectId: PROJECT, principalId: LEAD.principalId, roleId: 'viewer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    await index.endLostShares(PEOPLE);
    expect(await left()).toEqual([]);
  });

  it('a change of role that keeps the permission keeps the links', async () => {
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    await share(LEAD, 'link');
    await index.putProjectMember({ projectId: PROJECT, principalId: LEAD.principalId, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    await index.endLostShares(PEOPLE);
    expect(await left()).toEqual([['link', LEAD.principalId]]);
  });

  it('a role changed while a link is made ends the link', async () => {
    const recorded = UserProjectIndexDO.prototype.recordSharer;
    vi.spyOn(UserProjectIndexDO.prototype, 'recordSharer').mockImplementationOnce(function (this: UserProjectIndexDO, sharer) {
      this.putProjectMember({ projectId: PROJECT, principalId: LEAD.principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
      recorded.call(this, sharer);
    });
    await expect(share(LEAD, 'link')).rejects.toThrow(PERMISSION);
    expect(await left()).toEqual([]);
  });

  it('without a GitHub App, GitHub access is refused with what to do, and the view says so before anyone asks', async () => {
    repositoryIs('private');
    hasGitHubApp(null);
    const reason = 'Visitors sign in through the team’s GitHub App, and this team has none. An Owner sets it up in Settings › GitHub.';
    for (const viewer of [OWNER, ENGINEER]) await expect(share(viewer, 'github')).rejects.toThrow(reason);
    const view = await serviceSharesView(env, OWNER, PROJECT, WORKSPACE, URL_HOST);
    expect(view.refusals).toEqual({ public: null, link: null, github: reason, route: null });
    expect(view.shares).toEqual([]);
  });

  it('a visitor whose GitHub sign-in can’t work is told so on the share’s page', async () => {
    repositoryIs('private');
    await share(ENGINEER, 'github', null);
    const state = crypto.randomUUID();
    const api = (path: string) => exports.default.fetch(new Request(`${env.ACCOUNT_URL}/v1/service-share/${path}`, { redirect: 'manual', headers: { cookie: '__Host-gitspace-guide-reader=sealed' } }));
    const signIn = (more = '') => api(`sign-in?hostname=${URL_HOST}&state=${state}&returnTo=%2Fmenu${more}`);
    const page = `${env.ACCOUNT_URL}/service-share?hostname=${encodeURIComponent(URL_HOST)}&state=${state}&returnTo=%2Fmenu`;
    const answered = async (response: Response) => ({ status: response.status, body: await response.json() });
    // GitHub does not answer.
    vi.spyOn(CredentialVaultDO.prototype, 'openGitHubReader').mockResolvedValue({ token: 'reader-token', login: 'octocat' });
    network.use(http.get('https://api.github.com/repos/acme/crumb', () => HttpResponse.json({ message: 'Bad gateway' }, { status: 502 })));
    expect(await answered(await api(`info?hostname=${URL_HOST}`))).toEqual({ status: 503, body: { error: 'GitHub did not answer, so GitSpace could not check that you may open this. Try again in a minute.' } });
    const unanswered = await signIn();
    expect([unanswered.status, unanswered.headers.get('location')]).toEqual([303, page]);
    // The team's App is gone since the share was made.
    hasGitHubApp(null);
    expect(await answered(await api(`info?hostname=${URL_HOST}`))).toEqual({ status: 503, body: { error: expect.stringContaining('the team that shared this has no GitHub App') } });
    // `force`: signing in anew, whatever the browser's earlier sign-in still opens.
    const appless = await signIn('&force=1');
    expect([appless.status, appless.headers.get('location')]).toEqual([303, page]);
  });

  it.each(['project', 'team'] as const)('the shares of someone who leaves the %s end, and nobody else’s', async (left) => {
    repositoryIs('private');
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    await share(LEAD, 'link');
    await share(ENGINEER, 'github');
    const makers = async () => (await serviceSharesView(env, OWNER, PROJECT, WORKSPACE, URL_HOST)).shares.map(entry => entry.createdBy).sort();
    // The URL's object can't be reached as they leave: the next removal ends the share.
    const ending = vi.spyOn(HostedRouteRegistryDO.prototype, 'endSharesOf').mockRejectedValueOnce(new Error('unreachable'));
    if (left === 'project') await index.removeProjectMember(PROJECT, LEAD.principalId);
    else await index.releaseHandles([LEAD.principalId]);
    expect(ending).toHaveBeenCalledOnce();
    expect(await makers()).toEqual([ENGINEER.principalId, LEAD.principalId]);
    await index.removeProjectMember(PROJECT, ADMIN.principalId);
    expect(await makers()).toEqual([ENGINEER.principalId]);
  });

  it('an index of an earlier release, without who shares what, starts and records it', async () => {
    const recorded = await runInDurableObject(env.USER_PROJECTS.getByName(env.ACCOUNT_ID), async (_instance, state) => {
      state.storage.sql.exec('DROP TABLE service_sharers');
      const restarted = new UserProjectIndexDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      restarted.recordSharer({ hostname: URL_HOST, workspaceId: WORKSPACE, projectId: PROJECT, principalId: LEAD.principalId });
      return state.storage.sql.exec<{ principal_id: string }>('SELECT principal_id FROM service_sharers').toArray();
    });
    expect(recorded).toEqual([{ principal_id: LEAD.principalId }]);
  });

  it('names the project’s repositories only to a visitor GitHub lets read them', async () => {
    repositoryIs('private');
    await share(ENGINEER, 'github', null);
    const info = async (cookie = '') => (await exports.default.fetch(new Request(`${env.ACCOUNT_URL}/v1/service-share/info?hostname=${URL_HOST}`, { headers: { cookie } }))).text();
    const signedOut = await info();
    expect(JSON.parse(signedOut)).toMatchObject({ access: 'sign-in', repositories: [] });
    vi.spyOn(CredentialVaultDO.prototype, 'openGitHubReader').mockResolvedValue({ token: 'reader-token', login: 'octocat' });
    network.use(http.get('https://api.github.com/repos/acme/crumb', () => HttpResponse.json({ message: 'Not Found' }, { status: 404 })));
    const stranger = await info('__Host-gitspace-guide-reader=sealed');
    expect(JSON.parse(stranger)).toMatchObject({ access: 'no-access', login: 'octocat' });
    for (const answer of [signedOut, stranger]) expect(answer).not.toContain('acme/crumb');
    network.use(http.get('https://api.github.com/repos/acme/crumb', () => HttpResponse.json({ id: 7 })));
    expect(JSON.parse(await info('__Host-gitspace-guide-reader=sealed'))).toMatchObject({ access: 'allowed', repositories: ['acme/crumb'] });
  });

  it('goes by the repository a project was connected to: another one that has its name lets nobody in, and makes no new GitHub access', async () => {
    repositoryIs('private');
    vi.spyOn(CredentialVaultDO.prototype, 'openGitHubReader').mockResolvedValue({ token: 'reader-token', login: 'samode' });
    const answers = (id: number) => network.use(http.get('https://api.github.com/repos/acme/crumb', () => HttpResponse.json({ id })));
    const ask = (path: string) => exports.default.fetch(new Request(`${env.ACCOUNT_URL}/v1/service-share/${path}`, { redirect: 'manual', headers: { cookie: '__Host-gitspace-guide-reader=sealed' } }));
    const signIn = async () => new URL((await ask(`sign-in?hostname=${URL_HOST}&state=${crypto.randomUUID()}&returnTo=%2F`)).headers.get('location') ?? '').pathname;
    answers(7);
    // The share learns the number at its making, as one from before does when it is first used.
    await share(LEAD, 'github', null);
    expect(await signIn()).toBe('/__gitspace/github-share');
    answers(8);
    expect(await signIn()).toBe('/service-share');
    const info = await ask(`info?hostname=${URL_HOST}`);
    expect([info.status, await info.json()]).toEqual([403, { error: expect.stringContaining('lets nobody in now') }]);
    expect((await serviceSharesView(env, LEAD, PROJECT, WORKSPACE, URL_HOST)).refusals.github).toContain('is a different repository now');
    await expect(share(LEAD, 'github', null)).rejects.toThrow('is a different repository now');
    answers(7);
    expect(await signIn()).toBe('/__gitspace/github-share');
    expect((await serviceSharesView(env, LEAD, PROJECT, WORKSPACE, URL_HOST)).refusals.github).toBeNull();
  });

  it('lets nobody in while GitSpace can’t tell which repository the project’s is, and one from before goes on once it can', async () => {
    repositoryIs('private');
    vi.spyOn(CredentialVaultDO.prototype, 'openGitHubReader').mockResolvedValue({ token: 'reader-token', login: 'samode' });
    const ask = (path: string) => exports.default.fetch(new Request(`${env.ACCOUNT_URL}/v1/service-share/${path}`, { redirect: 'manual', headers: { cookie: '__Host-gitspace-guide-reader=sealed' } }));
    const signIn = async () => new URL((await ask(`sign-in?hostname=${URL_HOST}&state=${crypto.randomUUID()}&returnTo=%2F`)).headers.get('location') ?? '').pathname;
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    const forget = () => runInDurableObject(index, (_instance, state) => { state.storage.sql.exec('DELETE FROM project_repository_numbers'); });
    await share(LEAD, 'github', null);
    // A share from before GitSpace kept numbers: the first visit learns it, where GitSpace can see the repository.
    await forget();
    expect(await signIn()).toBe('/__gitspace/github-share');
    expect(await index.repositoryNumber(PROJECT, 'acme/crumb')).toBe(7);
    // GitHub shows it to the visitor, and not to GitSpace.
    await forget();
    network.use(http.get('https://api.github.com/repos/acme/crumb', ({ request }) => request.headers.get('authorization') === 'Bearer reader-token' ? HttpResponse.json({ id: 7 }) : HttpResponse.json({ message: 'Not Found' }, { status: 404 })));
    expect(await signIn()).toBe('/service-share');
    const info = await ask(`info?hostname=${URL_HOST}`);
    expect([info.status, await info.json()]).toEqual([403, { error: expect.stringContaining('can’t check which repository on GitHub it goes by. Ask whoever sent it') }]);
    await expect(share(LEAD, 'github', null)).rejects.toThrow('The team’s GitHub App has to cover it');
    expect(await index.repositoryNumber(PROJECT, 'acme/crumb')).toBeNull();
  });

  it('new GitHub access, which replaces what there is, does not end someone else’s without the permission', async () => {
    repositoryIs('private');
    const leads = await share(LEAD, 'github', null);
    await expect(share(ENGINEER, 'github')).rejects.toThrow('Someone else already set up GitHub access');
    expect((await serviceSharesView(env, LEAD, PROJECT, WORKSPACE, URL_HOST)).shares.map(entry => entry.id)).toEqual([leads.share.id]);
  });

  it('a repository that turns public ends an Engineer’s GitHub share at the next sign-in, and leaves a Lead’s; one that can’t be read lets nobody new in', async () => {
    vi.spyOn(CredentialVaultDO.prototype, 'openGitHubReader').mockResolvedValue({ token: 'reader-token', login: 'octocat' });
    network.use(http.get('https://api.github.com/repos/acme/crumb', () => HttpResponse.json({ id: 7 })));
    const signIn = () => exports.default.fetch(new Request(`${env.ACCOUNT_URL}/v1/service-share/sign-in?hostname=${URL_HOST}&state=${crypto.randomUUID()}&returnTo=%2F`, { redirect: 'manual', headers: { cookie: '__Host-gitspace-guide-reader=sealed' } }));
    const visibility = repositoryIs('private');
    await share(ENGINEER, 'github', null);
    expect((await signIn()).status).toBe(303);
    visibility.mockRejectedValue(new Error('GitHub could not be reached'));
    expect((await signIn()).status).toBe(403);
    expect((await serviceSharesView(env, OWNER, PROJECT, WORKSPACE, URL_HOST)).shares).toHaveLength(1);
    visibility.mockResolvedValue(true);
    const refused = await signIn();
    expect([refused.status, await refused.text()]).toEqual([403, 'This share has ended: the project’s repositories are public now. Ask whoever sent it for a new one.']);
    expect((await serviceSharesView(env, OWNER, PROJECT, WORKSPACE, URL_HOST)).shares).toEqual([]);
    await share(LEAD, 'github', null);
    expect((await signIn()).status).toBe(303);
  });
});

describe('a share as an attacker meets it', () => {
  beforeEach(async () => { await seedProjectAndRoute(); await endAll(); });
  const redeem = async (url: string | null) => extractCookie(await exports.default.fetch(new Request(url ?? '', { redirect: 'manual' })), SERVICE_SHARE_COOKIE) ?? '';

  /** A visitor's open WebSocket to the service: `closed` settles with the code it closes with. */
  const visit = async (cookie: string | null) => {
    const response = await exports.default.fetch(new Request(`https://${URL_HOST}/socket`, {
      headers: { origin: `https://${URL_HOST}`, upgrade: 'websocket', ...cookie === null ? {} : { cookie: `${SERVICE_SHARE_COOKIE}=${cookie}` } },
    }));
    expect(response.status).toBe(101);
    const client = response.webSocket;
    if (!client) throw new Error('Missing service WebSocket');
    client.accept();
    const { promise: closed, resolve } = Promise.withResolvers<number>();
    client.addEventListener('close', event => { resolve(event.code); }, { once: true });
    return { closed };
  };

  it.each(['revoked', 'expired'] as const)('closes a visitor’s open WebSocket once the share is %s, not only the next request', async (ending) => {
    await connectMachine();
    const created = await share(OWNER, 'link');
    const { closed } = await visit(await redeem(created.share.shareUrl));
    if (ending === 'revoked') await revokeServiceShare(env, OWNER, PROJECT, WORKSPACE, URL_HOST, created.share.id);
    else {
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_001);
      await runDurableObjectAlarm(env.RELAY.getByName(env.RELAY_NAME));
    }
    expect(await closed).toBe(1008);
  });

  it('ending a public link leaves the visitors of a private one connected', async () => {
    await connectMachine();
    const link = await share(OWNER, 'link');
    const cookie = await redeem(link.share.shareUrl);
    const open = await share(OWNER, 'public');
    // The invited visitor connects first, so a close of both would reach it first.
    const invited = await visit(cookie), passing = await visit(null);
    const closed: string[] = [];
    const both = Promise.all([invited.closed.then(() => closed.push('invited')), passing.closed.then(() => closed.push('passing'))]);
    await revokeServiceShare(env, OWNER, PROJECT, WORKSPACE, URL_HOST, open.share.id);
    expect(await passing.closed).toBe(1008);
    expect(closed).toEqual(['passing']);
    await revokeServiceShare(env, OWNER, PROJECT, WORKSPACE, URL_HOST, link.share.id);
    await both;
    expect(closed).toEqual(['passing', 'invited']);
  });

  it('a cookie works on its own URL only, not altered, and not on another service of the workspace', async () => {
    await connectMachine();
    const cookie = await redeem((await share(OWNER, 'link')).share.shareUrl);
    const visit = (host: string, value: string) => exports.default.fetch(new Request(`https://${host}/app`, { redirect: 'manual', headers: { cookie: `${SERVICE_SHARE_COOKIE}=${value}` } }));
    expect((await visit(URL_HOST, cookie)).status).toBe(200);
    const [payload = '', signature = ''] = cookie.split('.');
    const longer = btoa(JSON.stringify({ ...JSON.parse(atob(payload.replaceAll('-', '+').replaceAll('_', '/'))), exp: Date.now() + 1e12 })).replace(/=+$/u, '');
    expect((await visit(URL_HOST, `${longer}.${signature}`)).status).toBe(303);
    const other = URL_HOST.replace(/^web--/u, 'admin--');
    const registry = env.HOSTED_ROUTES.getByName(other);
    await registry.lease(env.ACCOUNT_ID, PROJECT, { hostname: other, workspaceId: WORKSPACE, serviceName: 'admin', source: 'declared', machineId: 'lab-shares', ingress: 'http://127.0.0.1:4000', portName: 'http', port: 4000, generation: 1, leaseExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), health: 'healthy', updatedAt: new Date().toISOString() }, 'lab-shares');
    expect((await visit(other, cookie)).status).toBe(303);
  });

  it('nobody but GitSpace says who a visitor is: the share headers of any other request never reach the service', async () => {
    const forwarded = await connectMachine();
    const response = await fetchInternalService(env, { kind: 'cloud', accountId: env.ACCOUNT_ID, projectId: PROJECT, workspaceId: WORKSPACE },
      new Request(`https://${URL_HOST}/`, { headers: { 'x-gitspace-share-mode': 'github', 'x-gitspace-share-github-login': 'octocat' } }));
    expect(response.status).toBe(200);
    expect([forwarded[0]?.headers.get('x-gitspace-share-mode'), forwarded[0]?.headers.get('x-gitspace-share-github-login')]).toEqual([null, null]);
  });

  it('an unfinished service sign-in does not take another GitHub sign-in’s callback', async () => {
    const pending = btoa(JSON.stringify({ oauthState: 'ours', hostname: URL_HOST, state: crypto.randomUUID(), returnTo: '/' }));
    const url = new URL('/github/callback?state=theirs&code=abc', env.ACCOUNT_URL);
    expect(await completeServiceGitHubSignIn(new Request(url, { headers: { cookie: `__Host-gitspace-service-github-sign-in=${pending}` } }), env, url)).toBeNull();
  });
});

it('an install that ran the first version of shares keeps them, made without the permission', async () => {
  const registry = env.HOSTED_ROUTES.getByName(`old--${WORKSPACE}--${env.TENANT_ID}-srv.gssh.dev`);
  const row = { id: 'share-1', expires_at: new Date(Date.now() + 3_600_000).toISOString() };
  await runInDurableObject(registry, (_instance, state) => {
    state.storage.sql.exec('DROP TABLE service_shares');
    state.storage.sql.exec(`CREATE TABLE service_shares (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, workspace_id TEXT NOT NULL, mode TEXT NOT NULL, token_hash TEXT, repositories_json TEXT NOT NULL DEFAULT '[]',
      label TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT, revoked_at TEXT)`);
    state.storage.sql.exec("INSERT INTO service_shares VALUES(?,?,?,'github',NULL,'[\"acme/crumb\"]',NULL,'p-1','2026-12-20T00:00:00.000Z',?,NULL)", row.id, env.ACCOUNT_ID, WORKSPACE, row.expires_at);
  });
  // The abort rejects the call that made it; the next call starts the object again on what it stored.
  await runInDurableObject(env.HOSTED_ROUTES.get(registry.id), (_instance, state) => { state.abort('restart'); }).catch(() => undefined);
  expect(await runInDurableObject(env.HOSTED_ROUTES.get(registry.id), (_instance, state) => state.storage.sql.exec('SELECT id, expires_at, outside FROM service_shares').toArray())).toEqual([{ ...row, outside: 0 }]);
});
