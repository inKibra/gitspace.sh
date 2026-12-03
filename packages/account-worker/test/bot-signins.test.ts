import { ed25519 } from '@noble/curves/ed25519.js';
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import {
  createDeviceBinding, credentialProtocolBase64, encodeBase64Url, RPC_DEVICE_HEADER, signDeviceInvite, signRpcRequest, STEP_UP_HEADER,
  type DeviceCapability, type DeviceInviteIssuer, type DeviceScope,
} from '@gitspace/protocol';
import { MCP_OAUTH_CONSENT_API, mcpOAuthConsentViewSchema } from '@gitspace/protocol/mcp-authorization';
import { mcpAccessResultSchema, type McpAccessResult } from '@gitspace/protocol/mcp-access';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { parse, stringify } from 'devalue';
import { expect, it } from 'vitest';
import { z } from 'zod';
import worker from '../src/index.js';
import { invalidateDeviceAuthority, withDeviceAuthority } from '../src/device-authority.js';
import { actAs } from './principals.js';
import { answerSchema, auditOutbox, browser, recoveryProof, vault, type TestBrowser } from './fixtures/passkeys.js';
import { commentWindow, storedNote, storedNotes } from './fixtures/notes.js';

// A bot's sign-ins (TEAMS-DESIGN §10, step 10 B2b): a client connected as the bot from the consent page, and client
// secrets for headless clients, each a client device anchored on the bot (`principal` issuer) and signed by the
// browser of the Owner or Admin who made it.

const ORIGIN = new URL(env.ACCOUNT_URL).origin;
const fetchWorker = (input: RequestInfo | URL, init?: RequestInit) => worker.fetch(new Request(input, init), env);
type Caller = TestBrowser & { principalId: string };

/** The Owner's browser, or a browser of a new person with `accountRole`; the account's handle set for its origin. */
async function caller(accountRole: 'owner' | 'admin' | 'member' = 'owner'): Promise<Caller> {
  const from = await browser();
  await env.USER_SETTINGS.getByName(env.ACCOUNT_ID).setHandle('bootstrap', 0, env.TENANT_ID);
  if (accountRole === 'owner') return { ...from, principalId: env.ACCOUNT_ID };
  const principalId = `p-${accountRole}-${crypto.randomUUID()}`;
  await actAs(from.deviceId, principalId, accountRole);
  return { ...from, principalId };
}

const Answer = z.object({ status: z.string(), value: z.unknown().optional() });
async function rpc(from: TestBrowser, path: string, input: unknown, stepUp: string | null = null): Promise<unknown> {
  const body = stringify({ v: 1, path, input });
  const headers = new Headers({
    'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID,
    'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body) }),
  });
  if (stepUp) headers.set(STEP_UP_HEADER, stepUp);
  const text = await (await SELF.fetch(new Request(new URL('/rpc', env.ACCOUNT_URL), { method: 'POST', body, headers }))).text();
  const answer = Answer.parse(parse(text));
  if (answer.status !== 'ok') throw new Error(`${path}: ${text}`);
  return answer.value;
}

/** A project named `name` in the account's index. */
async function project(name = 'Crumb'): Promise<string> {
  const projectId = `project-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await authority.setProjectLifecycle(created.revision, 'active'));
  return projectId;
}

/** Release bot, made by the Owner, sponsored by `sponsorId`, with `roleId` in `projectId`. */
async function releaseBot(owner: Caller, sponsorId: string, projectId: string, roleId: string): Promise<string> {
  const input = { name: 'Release bot', handle: `r${crypto.randomUUID().slice(0, 8)}-bot`, description: 'Cuts releases', sponsorId, projects: [{ projectId, roleId }] };
  const stepUp = procedureStepUp('bots.create', input);
  if (!stepUp) throw new Error('bots.create takes a step-up');
  return z.object({ principalId: z.string() }).parse(await rpc(owner, 'bots.create', input, await recoveryProof(owner, stepUp.action))).principalId;
}

/** A client invitation `from` signs: anchored on the bot `bot` (signed by `from` as its signer), or `from`'s own. Its
 * grant lasts `days`. */
function invitation(from: TestBrowser, bot: string | null, scope: DeviceScope, capabilities: DeviceCapability[], label = 'Agent', days = 7) {
  const issuer: DeviceInviteIssuer = bot === null ? { kind: 'device', deviceId: from.deviceId } : { kind: 'principal', principalId: bot, signer: { kind: 'device', deviceId: from.deviceId } };
  return signDeviceInvite({
    version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'client', label, scope, capabilities, canDelegate: false,
    issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: days * 86_400_000, enrollUrl: env.ACCOUNT_URL,
  }, from.key, issuer);
}

/** `POST /v1/mcp-oauth/consent/<operation>` from the consent page in `from`. */
async function consent(from: TestBrowser, operation: 'view' | 'decide', payload: object) {
  const path = `${MCP_OAUTH_CONSENT_API}/${operation}`;
  const body = new TextEncoder().encode(JSON.stringify({ userId: env.ACCOUNT_ID, ...payload }));
  const response = await fetchWorker(`${ORIGIN}${path}`, { method: 'POST', body, headers: { 'content-type': 'application/json', origin: ORIGIN, [RPC_DEVICE_HEADER]: signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path, body }) } });
  return { status: response.status, json: answerSchema.parse(await response.json()) };
}

/** A client named Claude Code registered dynamically, and an authorization request for it waiting on the consent page. */
async function connectionRequest() {
  const registered = z.object({ client_id: z.string() }).parse(await (await fetchWorker(`${ORIGIN}/oauth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude Code', redirect_uris: ['https://app.example/cb'], token_endpoint_auth_method: 'none' }),
  })).json());
  const verifier = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = encodeBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const authorized = await fetchWorker(`${ORIGIN}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: registered.client_id, redirect_uri: 'https://app.example/cb', code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: `${ORIGIN}/mcp` })}`);
  return { clientId: registered.client_id, verifier, requestId: new URL(authorized.headers.get('location') ?? '', ORIGIN).searchParams.get('request') ?? '' };
}

async function token(form: Record<string, string>) {
  const response = await fetchWorker(`${ORIGIN}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
  return { status: response.status, json: z.record(z.string(), z.unknown()).parse(await response.json()) };
}

/** `POST /v1/mcp-access/<operation>` from Settings in `from`, for the bot `bot`. */
async function signIns(from: TestBrowser, operation: 'status' | 'create' | 'rotate' | 'disable' | 'regrant', bot: string, payload: object = {}, stepUp: string | null = null) {
  const path = `/v1/mcp-access/${operation}`;
  const body = new TextEncoder().encode(JSON.stringify({ userId: env.ACCOUNT_ID, principalId: bot, ...payload }));
  const response = await fetchWorker(`${ORIGIN}${path}`, { method: 'POST', body, headers: {
    'content-type': 'application/json', 'x-gitspace-user': env.ACCOUNT_ID, [RPC_DEVICE_HEADER]: signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path, body }),
    ...(stepUp ? { [STEP_UP_HEADER]: stepUp } : {}),
  } });
  return mcpAccessResultSchema.parse(await response.json());
}
/** An accepted answer's view; a refusal throws. */
function accepted(result: McpAccessResult) {
  if (result.status !== 'ok') throw new Error(JSON.stringify(result));
  return result.value;
}

/** A tool call on `/mcp` with a bearer: the JSON-RPC answer. */
async function callTool(bearer: string, name: string, args: Record<string, unknown>) {
  const response = await fetchWorker(`${ORIGIN}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  return { status: response.status, text: await response.text() };
}

it('lets a sponsor connect a client as the bot within the bot’s ceiling, refuses above it naming the bot’s role, and refuses a Member', async () => {
  const [owner, admin, member] = await Promise.all([caller('owner'), caller('admin'), caller('member')]);
  const projectId = await project();
  const bot = await releaseBot(owner, admin.principalId, projectId, 'viewer');
  const request = await connectionRequest();
  // The consent page offers the bots its viewer manages, each with its own ceiling; a Member manages none.
  const offered = mcpOAuthConsentViewSchema.parse((await consent(admin, 'view', { requestId: request.requestId })).json.value).bots ?? [];
  expect(offered.find((entry) => entry.principalId === bot)).toMatchObject({ name: 'Release bot', ceiling: { accountRole: 'member', holder: 'Release bot', projects: [{ id: projectId, name: 'Crumb', roleName: 'Viewer' }] } });
  expect(mcpOAuthConsentViewSchema.parse((await consent(member, 'view', { requestId: request.requestId })).json.value).bots).toEqual([]);

  const scope: DeviceScope = { kind: 'project', projectId };
  expect(await consent(member, 'decide', { requestId: request.requestId, decision: 'allow', invite: invitation(member, bot, scope, ['rpc.read']), principalId: bot }))
    .toMatchObject({ status: 403, json: { error: { message: 'Your account role (Member) can\'t manage bots' } } });
  // Above the bot's own roles: a Viewer in Crumb can't take workspaces, so its client gets no Write there.
  expect(await consent(admin, 'decide', { requestId: request.requestId, decision: 'allow', invite: invitation(admin, bot, scope, ['rpc.read', 'rpc.write']), principalId: bot }))
    .toMatchObject({ status: 403, json: { error: { code: 'MCP_SLICE_REFUSED', message: expect.stringContaining('Release bot’s project role in Crumb (Viewer) can\'t') } } });
  // The invitation must name the bot: one issued as the Admin's own is refused.
  expect(await consent(admin, 'decide', { requestId: request.requestId, decision: 'allow', invite: invitation(admin, null, scope, ['rpc.read']), principalId: bot }))
    .toMatchObject({ status: 403, json: { error: { code: 'RPC_FORBIDDEN' } } });

  const allowed = await consent(admin, 'decide', { requestId: request.requestId, decision: 'allow', invite: invitation(admin, bot, scope, ['rpc.read']), principalId: bot });
  expect(allowed.status).toBe(200);
  const code = new URL(z.object({ redirectUrl: z.string() }).parse(allowed.json.value).redirectUrl).searchParams.get('code') ?? '';
  const exchanged = await token({ grant_type: 'authorization_code', code, client_id: request.clientId, redirect_uri: 'https://app.example/cb', code_verifier: request.verifier });
  expect(exchanged).toMatchObject({ status: 200, json: { scope: 'rpc.read' } });
  // The connection is the bot's: listed on its sign-ins, not the Admin's own.
  expect(accepted(await signIns(admin, 'status', bot)).connections).toEqual([expect.objectContaining({ label: 'Claude Code', kind: 'oauth', clientId: null, active: true, scope })]);
  expect(accepted(await signIns(admin, 'status', admin.principalId)).connections).toEqual([]);
  expect((await auditOutbox()).filter((row) => row.action === 'mcp-oauth.grant')).toEqual([
    { action: 'mcp-oauth.grant', actor: admin.principalId, subject: bot, detail: expect.objectContaining({ label: 'Claude Code', capabilities: ['rpc.read'] }), confirmedWith: null },
  ]);
});

it('attributes a bot client’s calls to the bot and its sponsor, via the client', async () => {
  const [owner, admin] = await Promise.all([caller('owner'), caller('admin')]);
  const projectId = await project();
  const bot = await releaseBot(owner, admin.principalId, projectId, 'lead');
  const request = await connectionRequest();
  const allowed = await consent(admin, 'decide', { requestId: request.requestId, decision: 'allow', invite: invitation(admin, bot, { kind: 'project', projectId }, ['rpc.read', 'rpc.write']), principalId: bot });
  const code = new URL(z.object({ redirectUrl: z.string() }).parse(allowed.json.value).redirectUrl).searchParams.get('code') ?? '';
  const access = z.string().parse((await token({ grant_type: 'authorization_code', code, client_id: request.clientId, redirect_uri: 'https://app.example/cb', code_verifier: request.verifier })).json.access_token);
  // `/mcp` resolves the bearer to the client device, which the RPC layer's verifier resolves to the bot it is anchored on.
  const resolved = await vault().resolveMcpAccess(access);
  if (!resolved) throw new Error('The bot’s access token did not resolve');
  expect(resolved.device).toMatchObject({ kind: 'client', label: 'Claude Code', scope: { kind: 'project', projectId } });
  const acting = await withDeviceAuthority(env, (view) => ({ status: 'ok', value: view.devicePrincipal(resolved.device.deviceId) }));
  expect(acting).toEqual({ status: 'ok', value: { principalId: bot, accountRole: 'member' } });
  if (acting.status !== 'ok' || !acting.value) throw new Error('No acting principal');
  // What the RPC layer records for a client's call: the acting principal, and the client's label as `via`.
  await vault().appendAccountAudit({ actor: acting.value.principalId, action: 'configuration.values.put', subject: null, via: resolved.device.label, detail: {} });
  await vault().forwardAudit();
  const page = z.object({ entries: z.array(z.object({ action: z.string(), actor: z.string() }).loose()) }).parse(await rpc(owner, 'audit.list', { filter: { actor: bot } }));
  expect(page.entries.map((row) => [row.action, row.actor])).toEqual([['configuration.values.put', `Release bot (sponsored by ${admin.principalId}) via Claude Code`]]);
});

it('makes a client secret with a passkey naming the bot; client_credentials gives one-hour tokens whose slice follows an edit; widening and rotating take a passkey, narrowing and revoking don’t', async () => {
  const [owner, admin, member] = await Promise.all([caller('owner'), caller('admin'), caller('member')]);
  const projectId = await project();
  const bot = await releaseBot(owner, admin.principalId, projectId, 'engineer');
  const scope: DeviceScope = { kind: 'project', projectId };
  const first = invitation(admin, bot, scope, ['rpc.read', 'rpc.write'], 'release-ci');
  const create = { expectedRevision: accepted(await signIns(admin, 'status', bot)).revision, label: 'release-ci', invite: first, kind: 'client-secret' };
  // Only Owners and Admins, with a passkey naming the bot and the invitation; a bot's client is never a bare token.
  expect(await signIns(member, 'create', bot, create)).toMatchObject({ status: 'error', error: { message: 'Your account role (Member) can\'t manage bots' } });
  expect(await signIns(admin, 'create', bot, { ...create, kind: 'token' })).toMatchObject({ status: 'error', error: { code: 'MCP_BOT_CLIENT' } });
  expect(await signIns(admin, 'create', bot, create)).toMatchObject({ status: 'error', error: { code: expect.stringMatching(/^STEP_UP_/u) } });
  const created = accepted(await signIns(admin, 'create', bot, create, await recoveryProof(admin, { purpose: 'bot.client-secret', targets: [bot, first.invite.inviteId] })));
  const secret = created.connections.find((connection) => connection.connectionId === created.connectionId);
  const clientId = secret?.clientId ?? '';
  expect(secret).toMatchObject({ kind: 'client-secret', clientId: expect.stringMatching(/^gsc_/u), label: 'release-ci', capabilities: ['rpc.read', 'rpc.write'] });
  expect(created.token).toMatch(/^gscs_/u);

  const credentials = (secretValue: string) => token({ grant_type: 'client_credentials', client_id: clientId, client_secret: secretValue });
  const issued = await credentials(created.token ?? '');
  expect(issued).toMatchObject({ status: 200, json: { token_type: 'Bearer', expires_in: 3600, scope: 'rpc.read rpc.write' } });
  expect(issued.json.refresh_token).toBeUndefined();
  expect(await credentials('gscs_wrong')).toMatchObject({ status: 401, json: { error: 'invalid_client' } });
  // client_credentials is for client secrets only.
  expect(await token({ grant_type: 'client_credentials', client_id: 'gsdc_other', client_secret: 'x' })).toMatchObject({ status: 400, json: { error: 'unauthorized_client' } });

  // Narrowing takes no passkey; the next token carries the new slice.
  const narrowed = invitation(admin, bot, scope, ['rpc.read'], 'release-ci', 6);
  accepted(await signIns(admin, 'regrant', bot, { expectedRevision: created.revision, connectionId: created.connectionId, invite: narrowed }));
  const after = await credentials(created.token ?? '');
  expect(after).toMatchObject({ status: 200, json: { scope: 'rpc.read' } });
  // Widening again does.
  const widened = invitation(admin, bot, scope, ['rpc.read', 'rpc.write'], 'release-ci');
  const revision = accepted(await signIns(admin, 'status', bot)).revision;
  expect(await signIns(admin, 'regrant', bot, { expectedRevision: revision, connectionId: created.connectionId, invite: widened })).toMatchObject({ status: 'error', error: { code: expect.stringMatching(/^STEP_UP_/u) } });
  accepted(await signIns(admin, 'regrant', bot, { expectedRevision: revision, connectionId: created.connectionId, invite: widened }, await recoveryProof(admin, { purpose: 'bot.client-secret', targets: [bot, widened.invite.inviteId] })));

  // Rotating takes one too, and the old secret and its tokens stop at once.
  const beforeRotate = accepted(await signIns(admin, 'status', bot)).revision;
  expect(await signIns(admin, 'rotate', bot, { expectedRevision: beforeRotate, connectionId: created.connectionId })).toMatchObject({ status: 'error', error: { code: expect.stringMatching(/^STEP_UP_/u) } });
  const rotated = accepted(await signIns(admin, 'rotate', bot, { expectedRevision: beforeRotate, connectionId: created.connectionId }, await recoveryProof(admin, { purpose: 'bot.client-secret', targets: [bot, created.connectionId ?? ''] })));
  expect(await credentials(created.token ?? '')).toMatchObject({ status: 401 });
  expect((await callTool(z.string().parse(after.json.access_token), 'gitspace_settings_state', {})).status).toBe(401);
  const fresh = await credentials(rotated.token ?? '');
  expect(fresh).toMatchObject({ status: 200, json: { scope: 'rpc.read rpc.write' } });
  const access = z.string().parse(fresh.json.access_token);
  expect((await callTool(access, 'gitspace_settings_state', {})).status).toBe(200);

  // Revoking takes none; its tokens stop working.
  accepted(await signIns(admin, 'disable', bot, { expectedRevision: rotated.revision, connectionId: created.connectionId }));
  expect((await callTool(access, 'gitspace_settings_state', {})).status).toBe(401);
  expect(await credentials(rotated.token ?? '')).toMatchObject({ status: 401 });
  expect((await auditOutbox()).filter((row) => row.action.startsWith('bot.client-secret') || row.action === 'bot.signin.revoke').map((row) => [row.action, row.actor, row.subject, row.confirmedWith])).toEqual([
    ['bot.client-secret.create', admin.principalId, bot, 'root'],
    ['bot.client-secret.slice', admin.principalId, bot, null],
    ['bot.client-secret.slice', admin.principalId, bot, 'root'],
    ['bot.client-secret.rotate', admin.principalId, bot, 'root'],
    ['bot.signin.revoke', admin.principalId, bot, null],
  ]);
});

it('keeps a bot’s client working when its sponsor is removed and hands it over, blocks it when they don’t, and lists it until it is taken over', async () => {
  const [owner, admin, heir] = await Promise.all([caller('owner'), caller('admin'), caller('admin')]);
  const projectId = await project();
  const bot = await releaseBot(owner, admin.principalId, projectId, 'engineer');
  const invite = invitation(admin, bot, { kind: 'project', projectId }, ['rpc.read'], 'release-ci');
  const created = accepted(await signIns(admin, 'create', bot, { expectedRevision: accepted(await signIns(admin, 'status', bot)).revision, label: 'release-ci', invite, kind: 'client-secret' },
    await recoveryProof(admin, { purpose: 'bot.client-secret', targets: [bot, invite.invite.inviteId] })));
  const clientId = created.connections[0]?.clientId ?? '';
  const credentials = () => token({ grant_type: 'client_credentials', client_id: clientId, client_secret: created.token ?? '' });
  const remove = async (principalId: string, handBotsTo: Record<string, string>) => vault().removePrincipal({
    principalId, handBotsTo, actor: { principalId: owner.principalId, deviceId: owner.deviceId, stepUp: await recoveryProof(owner, { purpose: 'team.person.remove', targets: [principalId] }) },
  });

  // The Admin who signed it is removed, handing it to another Admin, and their browsers revoked: the bot's client is
  // anchored on the bot, not on them.
  expect(await remove(admin.principalId, { [bot]: heir.principalId })).toMatchObject({ status: 'ok', value: { revokedDevices: 1 } });
  expect(await credentials()).toMatchObject({ status: 200, json: { scope: 'rpc.read' } });

  // Its new sponsor is removed without handing it on: it is blocked. No token, nothing new made, and no "Connect as";
  // its sign-ins stay listed.
  expect(await remove(heir.principalId, {})).toMatchObject({ status: 'ok' });
  invalidateDeviceAuthority();
  expect(await credentials()).toMatchObject({ status: 400, json: { error: 'invalid_grant' } });
  const listed = accepted(await signIns(owner, 'status', bot));
  expect(listed.connections).toEqual([expect.objectContaining({ connectionId: created.connectionId, active: false })]);
  const again = invitation(owner, bot, { kind: 'project', projectId }, ['rpc.read'], 'release-ci-2');
  expect(await signIns(owner, 'create', bot, { expectedRevision: listed.revision, label: 'release-ci-2', invite: again, kind: 'client-secret' }, await recoveryProof(owner, { purpose: 'bot.client-secret', targets: [bot, again.invite.inviteId] })))
    .toMatchObject({ status: 'error', error: { code: 'BOT_BLOCKED', message: 'Release bot’s sign-ins are blocked until an Admin or Owner takes it over' } });
  const request = await connectionRequest();
  expect(mcpOAuthConsentViewSchema.parse((await consent(owner, 'view', { requestId: request.requestId })).json.value).bots?.map((entry) => entry.principalId)).not.toContain(bot);

  // The Owner takes it over: the same client works again.
  await rpc(owner, 'bots.reassign', { principalId: bot, sponsorId: owner.principalId });
  invalidateDeviceAuthority();
  expect(await credentials()).toMatchObject({ status: 200, json: { scope: 'rpc.read' } });
});

it('admits a bot-anchored client only through the vault’s own sign-in paths, and only for a manager', async () => {
  const [owner, member] = await Promise.all([caller('owner'), caller('member')]);
  const projectId = await project();
  const bot = await releaseBot(owner, env.ACCOUNT_ID, projectId, 'engineer');
  // Device enrollment (`/v1/devices/enroll`) admits no bot client, even one an Owner signed: a bot's clients are made
  // by the vault, which keeps their keys.
  const invite = invitation(owner, bot, { kind: 'project', projectId }, ['rpc.read']);
  const key = crypto.getRandomValues(new Uint8Array(32));
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Stray', boundAt: Date.now(), signingPrivateKey: key });
  expect(await vault().enrollDevice({ invite, binding })).toEqual({ status: 'error', error: { code: 'INVALID_DEVICE_INVITE', message: 'A bot’s client must be signed by a current browser of an Owner or Admin, for an active bot with a sponsor' } });
  // A Member's browser can't sign one even through Settings.
  const memberInvite = invitation(member, bot, { kind: 'project', projectId }, ['rpc.read']);
  expect(await signIns(member, 'create', bot, { expectedRevision: 0, label: 'x', invite: memberInvite, kind: 'client-secret' })).toMatchObject({ status: 'error', error: { code: 'ACCOUNT_ROLE_FORBIDDEN' } });
});

it('lets a bot’s project sign-in create a workspace in its project, and nothing outside it', async () => {
  const [owner, admin] = await Promise.all([caller('owner'), caller('admin')]);
  const projectId = await project();
  const otherId = `project-${crypto.randomUUID()}`;
  const otherAuthority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${otherId}`);
  const other = await otherAuthority.bootstrap({ id: otherId, name: `Elsewhere ${otherId.slice(8, 16)}`, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await otherAuthority.setProjectLifecycle(other.revision, 'active'));
  const bot = await releaseBot(owner, admin.principalId, projectId, 'engineer');
  // The bot is an Engineer in both projects; only its sign-in's slice keeps it to the first.
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId: otherId, principalId: bot, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  const invite = invitation(admin, bot, { kind: 'project', projectId }, ['rpc.read', 'rpc.write'], 'release-ci');
  const create = { expectedRevision: accepted(await signIns(admin, 'status', bot)).revision, label: 'release-ci', invite, kind: 'client-secret' };
  const created = accepted(await signIns(admin, 'create', bot, create, await recoveryProof(admin, { purpose: 'bot.client-secret', targets: [bot, invite.invite.inviteId] })));
  const clientId = created.connections.find((connection) => connection.connectionId === created.connectionId)?.clientId ?? '';
  const access = z.string().parse((await token({ grant_type: 'client_credentials', client_id: clientId, client_secret: created.token ?? '' })).json.access_token);
  const workspace = (into: string) => callTool(access, 'gitspace_workspace_create', { projectId: into, name: `Release ${crypto.randomUUID().slice(0, 6)}`, branch: `release-${crypto.randomUUID().slice(0, 6)}`, sourceKind: 'base', sourceRef: '' });
  const made = await workspace(projectId);
  expect(made.text).not.toContain('RPC_FORBIDDEN');
  expect(made.text).toContain(`\\"projectId\\":\\"${projectId}\\"`);
  expect(made.text).toContain('\\"workspace\\":{\\"id\\"');
  expect((await workspace(otherId)).text).toContain('RPC_FORBIDDEN');
  const listed = await callTool(access, 'gitspace_project_list', { lifecycle: 'all' });
  expect(listed.text).toContain(projectId);
  expect(listed.text).not.toContain(otherId);
});

it('lets a bot holding a workspace read and dismiss its notes over its project sign-in, and no notes of another project', async () => {
  const [owner, admin] = await Promise.all([caller('owner'), caller('admin')]);
  const [projectId, otherId] = await Promise.all([project(), project('Elsewhere')]);
  const bot = await releaseBot(owner, admin.principalId, projectId, 'engineer');
  const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
  // The bot is an Engineer in both projects and holds a workspace in each; only its sign-in's slice keeps it to the first.
  await index.putProjectMember({ projectId: otherId, principalId: bot, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  const held = async (id: string) => {
    const workspaceId = `${id}-ws`;
    await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${id}`).putWorkspace({ id: workspaceId, projectId: id, kind: 'worktree', name: 'Release', branch: 'release', phase: 'plan', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await index.putWorkspaceLocation(workspaceId, id);
    await commentWindow(workspaceId);
    await index.assignHandle({ workspaceId, principalId: bot, by: env.ACCOUNT_ID });
    return { projectId: id, workspaceId };
  };
  const [own, other] = await Promise.all([held(projectId), held(otherId)]);
  const [mine, theirs] = await Promise.all([storedNote(own, admin.principalId, 'Tag it rc.94'), storedNote(other, admin.principalId, 'Tag it rc.95')]);
  const invite = invitation(admin, bot, { kind: 'project', projectId }, ['rpc.read', 'rpc.write'], 'release-ci');
  const create = { expectedRevision: accepted(await signIns(admin, 'status', bot)).revision, label: 'release-ci', invite, kind: 'client-secret' };
  const created = accepted(await signIns(admin, 'create', bot, create, await recoveryProof(admin, { purpose: 'bot.client-secret', targets: [bot, invite.invite.inviteId] })));
  const clientId = created.connections.find((connection) => connection.connectionId === created.connectionId)?.clientId ?? '';
  const access = z.string().parse((await token({ grant_type: 'client_credentials', client_id: clientId, client_secret: created.token ?? '' })).json.access_token);
  const listed = await callTool(access, 'gitspace_workspace_notes_list', { workspaceId: own.workspaceId });
  expect(listed.text).not.toContain('RPC_FORBIDDEN');
  expect(listed.text).toContain(mine.noteId);
  const dismissed = await callTool(access, 'gitspace_workspace_notes_dismiss', { workspaceId: own.workspaceId, noteId: mine.noteId });
  expect(dismissed.text).toContain('\\"state\\":\\"dismissed\\"');
  for (const [name, args] of [
    ['gitspace_workspace_notes_list', { workspaceId: other.workspaceId }],
    ['gitspace_workspace_notes_dismiss', { workspaceId: other.workspaceId, noteId: theirs.noteId }],
    ['gitspace_workspace_notes_include', { workspaceId: other.workspaceId, noteId: theirs.noteId }],
    ['gitspace_workspace_notes_take_back', { workspaceId: other.workspaceId, noteId: theirs.noteId }],
    ['gitspace_workspace_notes_delete', { workspaceId: other.workspaceId, noteId: theirs.noteId }],
  ] as const) {
    expect((await callTool(access, name, args)).text, name).toContain('RPC_FORBIDDEN');
  }
  expect((await storedNotes(own)).map((note) => [note.noteId, note.state, note.decidedBy])).toEqual([[mine.noteId, 'dismissed', bot]]);
  expect((await storedNotes(other)).map((note) => [note.noteId, note.state, note.decidedBy])).toEqual([[theirs.noteId, 'open', null]]);
});
