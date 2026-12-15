// The assistant's calls as the person who asked (`assistant-caller.ts`): a Slack user's calls through the device no
// grant holds, an MCP client's through its own device; each meets the person's procedure policy, and a step-up call
// waits on their passkey confirmation. Slack's Web API is faked at the fetch boundary.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { http, HttpResponse } from 'msw';
import { parse } from 'devalue';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest, STEP_UP_HEADER, type DeviceCapability } from '@gitspace/protocol';
import { CONFIRM_API_PATH } from '@gitspace/protocol/confirmations';
import { runAssistantCalls, type AssistantActor, type AssistantCall, type AssistantOutcome } from '../src/assistant-caller.js';
import { invalidateDeviceAuthority } from '../src/device-authority.js';
import { browser, recoveryProof, type TestBrowser } from './fixtures/passkeys.js';
import { network } from './network.js';
import { actAs } from './principals.js';
import { tenantRootPrivateKey } from './setup.js';

const vault = () => env.CREDENTIALS.getByName(env.ACCOUNT_ID);
/** A Slack-shaped id (`T…`, `U…`) made at run time. */
const slackId = (prefix: string) => `${prefix}${crypto.randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
const hex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('');

/** The app installed for team `teamId`; `notices` collects what the bot sends people in direct messages. */
async function installSlack(): Promise<{ teamId: string; notices: Array<{ channel: string; text: string }> }> {
  const teamId = slackId('T');
  const credentials = { clientId: '1234567890.9876543210', clientSecret: hex(16), signingSecret: hex(16) };
  const botToken = ['xoxb', crypto.randomUUID()].join('-');
  const notices: Array<{ channel: string; text: string }> = [];
  network.use(
    http.post('https://slack.com/api/oauth.v2.access', () => HttpResponse.json({ ok: true, access_token: botToken, scope: 'chat:write,users:read', bot_user_id: 'U0GITSPACE', app_id: 'A0ASSIST', team: { id: teamId, name: 'Crumb & Co' } })),
    http.post('https://slack.com/api/chat.postMessage', async ({ request }) => {
      if (request.headers.get('authorization') !== `Bearer ${botToken}`) return HttpResponse.json({ ok: false, error: 'invalid_auth' });
      const form = await request.formData();
      notices.push({ channel: String(form.get('channel')), text: String(form.get('text')) });
      return HttpResponse.json({ ok: true });
    }),
  );
  await vault().setSlackCredentials(env.ACCOUNT_ID, credentials);
  const state = new URL((await vault().startSlackInstall(env.ACCOUNT_ID)).url).searchParams.get('state') ?? '';
  const callback = await SELF.fetch(`${env.ACCOUNT_URL}/slack/oauth/callback?code=slack-code&state=${state}`, { redirect: 'manual' });
  expect(new URL(callback.headers.get('location') ?? '').searchParams.get('slack')).toBe('installed');
  return { teamId, notices };
}

/** A person with `accountRole`, with a browser of theirs, known to Slack as `slackUserId` by a link they confirmed
 * (`link`) or by the email Slack confirmed (`email`). */
async function person(teamId: string, accountRole: 'admin' | 'member', mapped: 'link' | 'email'): Promise<{ principalId: string; slackUserId: string; browser: TestBrowser; actor: AssistantActor }> {
  const principalId = `p-${accountRole}-${crypto.randomUUID()}`;
  const slackUserId = slackId('U');
  const device = await browser();
  await actAs(device.deviceId, principalId, accountRole);
  const email = `${principalId}@example.invalid`;
  await runInDurableObject(vault(), (_instance, state) => {
    state.storage.sql.exec('UPDATE principals SET email = ? WHERE principal_id = ?', email, principalId);
    if (mapped === 'link') state.storage.sql.exec('INSERT INTO slack_links(slack_user_id, team_id, team_name, name, principal_id, linked_at) VALUES (?, ?, ?, ?, ?, ?)', slackUserId, teamId, 'Crumb & Co', principalId, principalId, Date.now());
    else state.storage.sql.exec('INSERT INTO slack_users(slack_user_id, name, email, checked_at) VALUES (?, ?, ?, ?)', slackUserId, principalId, email, Date.now());
  });
  return { principalId, slackUserId, browser: device, actor: { surface: 'slack', teamId, slackUserId } };
}

/** An active project, `leadId` its Lead. */
async function project(leadId: string): Promise<{ projectId: string; name: string; revision: number }> {
  const projectId = `project-${crypto.randomUUID()}`;
  const name = `Crumb ${projectId}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  const active = await authority.setProjectLifecycle(created.revision, 'active');
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(active);
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId, principalId: leadId, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  return { projectId, name, revision: active.revision };
}

const Answered = z.object({ status: z.literal('ok'), value: z.unknown() });
/** The value an answered outcome carries; anything else fails with what it was. */
async function value(outcome: AssistantOutcome): Promise<unknown> {
  if (outcome.status !== 'answered') throw new Error(JSON.stringify(outcome));
  const text = await outcome.response.text();
  const parsed = Answered.safeParse(parse(text));
  if (!parsed.success) throw new Error(text);
  return parsed.data.value;
}
const Refused = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const Failed = z.object({ status: z.literal('error'), error: z.object({ _tag: z.string(), data: z.object({ message: z.string() }) }) });
/** Why the assistant refused the calls, the account refused them before running, or the procedure answered an error. */
async function refusal(outcome: AssistantOutcome): Promise<{ code: string; message: string }> {
  if (outcome.status === 'refused') return { code: outcome.code, message: outcome.message };
  if (outcome.status === 'confirm') throw new Error('Expected a refusal, got a confirmation');
  const text = await outcome.response.text();
  if (outcome.response.headers.get('content-type')?.startsWith('application/json')) return Refused.parse(JSON.parse(text)).error;
  const { error } = Failed.parse(parse(text));
  return { code: error._tag, message: error.data.message };
}
const run = (actor: AssistantActor, path: string, input: unknown = {}) => runAssistantCalls(env, actor, [{ path, input } satisfies AssistantCall]);
const projectIds = async (actor: AssistantActor) => z.array(z.object({ id: z.string() })).parse(await value(await run(actor, 'project.list', { lifecycle: 'active' }))).map((entry) => entry.id);

/** `POST /api/confirm` signed by `from`, with a recovery-key step-up naming the confirmation when `confirm`. */
async function confirmPage(from: TestBrowser, op: 'view' | 'confirm', id: string) {
  const bytes = new TextEncoder().encode(JSON.stringify({ op, id }));
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: CONFIRM_API_PATH, body: bytes }) };
  if (op === 'confirm') headers[STEP_UP_HEADER] = await recoveryProof(from, { purpose: 'confirm.action', targets: [id] });
  const response = await SELF.fetch(new Request(new URL(CONFIRM_API_PATH, env.ACCOUNT_URL), { method: 'POST', body: bytes, headers }));
  return { status: response.status, json: z.looseObject({}).parse(await response.json()) };
}
const auditRows = async (from: string, action: string) => (await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 1_000 })).rows.filter((row) => row.action === action);

describe('the assistant acting as the person who asked', () => {
  it('sees only the person’s view, and meets their account and project policy', async () => {
    await browser();
    const { teamId } = await installSlack();
    const lead = await person(teamId, 'member', 'link');
    const member = await person(teamId, 'member', 'link');
    const admin = await person(teamId, 'admin', 'link');
    const { projectId } = await project(lead.principalId);
    expect(await projectIds(lead.actor)).toContain(projectId);
    expect(await projectIds(member.actor)).not.toContain(projectId);
    // A Member may not read another person; an Admin may.
    expect(await refusal(await run(member.actor, 'people.get', { principalId: lead.principalId }))).toMatchObject({ message: 'Your account role (Member) can\'t manage the team' });
    expect(await value(await run(admin.actor, 'people.get', { principalId: lead.principalId }))).toMatchObject({ person: { principalId: lead.principalId } });
    // An Engineer's change is refused where the project's Lead's is allowed.
    const engineer = await person(teamId, 'member', 'link');
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId, principalId: engineer.principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    const ask = { projectId, name: 'FIGMA_TOKEN', description: 'Your Figma token' };
    expect(await refusal(await run(engineer.actor, 'secrets.asks.set', ask))).toMatchObject({ code: 'PROJECT_ROLE_FORBIDDEN' });
    expect(await value(await run(lead.actor, 'secrets.asks.set', ask))).toMatchObject({ name: 'FIGMA_TOKEN' });
  });

  it('refuses a removed person, and refuses account administration through Slack even to an Owner', async () => {
    await browser();
    const { teamId } = await installSlack();
    const removed = await person(teamId, 'member', 'link');
    const owner = slackId('U');
    await runInDurableObject(vault(), (_instance, state) => {
      state.storage.sql.exec("UPDATE principals SET status = 'removed' WHERE principal_id = ?", removed.principalId);
      // Slack shares no email of the removed person's user, so no one else matches them.
      state.storage.sql.exec('INSERT INTO slack_users(slack_user_id, name, email, checked_at) VALUES (?, ?, NULL, ?)', removed.slackUserId, 'gone', Date.now());
      state.storage.sql.exec('INSERT INTO slack_links(slack_user_id, team_id, team_name, name, principal_id, linked_at) VALUES (?, ?, ?, ?, ?, ?)', owner, teamId, 'Crumb & Co', 'owner', env.ACCOUNT_ID, Date.now());
    });
    invalidateDeviceAuthority();
    expect(await refusal(await run(removed.actor, 'project.list'))).toMatchObject({ code: 'SLACK_USER_UNKNOWN' });
    expect(await refusal(await run(removed.actor, 'secrets.asks.delete', { projectId: 'any', name: 'ANY' }))).toMatchObject({ code: 'SLACK_LINK_REQUIRED' });
    const ownerActor: AssistantActor = { surface: 'slack', teamId, slackUserId: owner };
    expect(await refusal(await run(ownerActor, 'people.setAccountRole', { principalId: removed.principalId, accountRole: 'admin' }))).toEqual({ code: 'RPC_FORBIDDEN', message: 'people.setAccountRole requires account-scoped account.admin' });
    expect(await refusal(await run(ownerActor, 'invites.revoke', { inviteId: 'any' }))).toMatchObject({ code: 'RPC_FORBIDDEN' });
  });

  it('lets an email-matched Slack user read as their person but not make a change', async () => {
    await browser();
    const { teamId } = await installSlack();
    const lead = await person(teamId, 'member', 'email');
    const { projectId } = await project(lead.principalId);
    expect(await projectIds(lead.actor)).toContain(projectId);
    expect(await refusal(await run(lead.actor, 'secrets.asks.set', { projectId, name: 'FIGMA_TOKEN', description: 'Your Figma token' }))).toMatchObject({ code: 'SLACK_LINK_REQUIRED' });
    expect(await value(await run(lead.actor, 'secrets.asks.list', { projectId }))).toEqual([]);
  });

  it('keeps a step-up change as a confirmation link; confirmed in the person’s browser, it runs once as them via GitSpace in Slack and tells them', async () => {
    await browser();
    const { teamId, notices } = await installSlack();
    const lead = await person(teamId, 'member', 'link');
    const { projectId, name, revision } = await project(lead.principalId);
    const from = new Date().toISOString();
    const archive = { projectId, expectedRevision: revision };

    const asked = await run(lead.actor, 'project.archive', archive);
    if (asked.status !== 'confirm') throw new Error(JSON.stringify(asked));
    const { id, url } = asked.confirmation;
    expect(asked.confirmation.change).toBe(`Archive project ${name}`);
    expect(url).toBe(new URL(`/confirm/${id}`, env.ACCOUNT_URL).href);
    // Asked again, it waits on the same confirmation, and nothing changed.
    expect(await run(lead.actor, 'project.archive', archive)).toMatchObject({ status: 'confirm', confirmation: { id } });
    expect((await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).list()).find((entry) => entry.id === projectId)).toMatchObject({ lifecycle: 'active' });
    expect(await auditRows(from, 'project.archive')).toEqual([]);

    expect(await confirmPage(lead.browser, 'view', id)).toMatchObject({ status: 200, json: { value: { client: 'GitSpace in Slack', state: 'open' } } });
    expect(await confirmPage(lead.browser, 'confirm', id)).toMatchObject({ status: 200, json: { value: { state: 'done', outcome: null } } });
    expect(await confirmPage(lead.browser, 'confirm', id)).toMatchObject({ status: 409 });
    expect((await auditRows(from, 'project.archive')).map((row) => [row.actor, row.via, row.viaDevice, row.confirmedWith])).toEqual([[lead.principalId, 'GitSpace in Slack', `slack:${teamId}:${lead.slackUserId}`, 'root']]);
    expect((await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).list()).find((entry) => entry.id === projectId)).toMatchObject({ lifecycle: 'archived' });
    expect(notices).toEqual([{ channel: lead.slackUserId, text: `Done: Archive project ${name}.` }]);
  });

  it('does not run a confirmed change once its Slack user is no longer linked to the person', async () => {
    await browser();
    const { teamId, notices } = await installSlack();
    const lead = await person(teamId, 'member', 'link');
    const { projectId, revision } = await project(lead.principalId);
    const asked = await run(lead.actor, 'project.archive', { projectId, expectedRevision: revision });
    if (asked.status !== 'confirm') throw new Error(JSON.stringify(asked));
    await vault().unlinkSlack(lead.principalId, lead.slackUserId);
    expect(await confirmPage(lead.browser, 'confirm', asked.confirmation.id)).toMatchObject({ status: 200, json: { value: { state: 'failed', outcome: 'The Slack account that asked for this change is no longer linked to you' } } });
    expect((await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).list()).find((entry) => entry.id === projectId)).toMatchObject({ lifecycle: 'active' });
    expect(notices).toHaveLength(1);
  });

  it('acts over MCP through the client’s own device, and refuses it once revoked', async () => {
    await browser();
    const principalId = `p-member-${crypto.randomUUID()}`;
    const key = crypto.getRandomValues(new Uint8Array(32));
    const capabilities: DeviceCapability[] = ['rpc.read', 'rpc.write', 'session.prompt'];
    const invite = signDeviceInvite({ version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'client', label: 'Claude Code', scope: { kind: 'user' }, capabilities, canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL }, tenantRootPrivateKey);
    const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Claude Code', boundAt: Date.now(), signingPrivateKey: key });
    expect(await vault().enrollDevice({ invite, binding })).toMatchObject({ status: 'ok' });
    await actAs(binding.deviceId, principalId, 'member');
    const { projectId } = await project(principalId);
    const actor: AssistantActor = { surface: 'mcp', deviceId: binding.deviceId };
    expect(await projectIds(actor)).toContain(projectId);
    expect(await refusal(await run(actor, 'people.get', { principalId: env.ACCOUNT_ID }))).toMatchObject({ message: 'Your account role (Member) can\'t manage the team' });
    expect(await vault().revokeDeviceGrant(binding.deviceId)).toMatchObject({ status: 'ok' });
    invalidateDeviceAuthority();
    expect(await refusal(await run(actor, 'project.list'))).toEqual({ code: 'RPC_DEVICE_UNKNOWN', message: 'The client this call came through is revoked or expired' });
  });

  it('admits a linked Slack user through requireRuntimeAccess for runtime.submit instead of rejecting their synthetic device', async () => {
    await browser();
    const { teamId } = await installSlack();
    const lead = await person(teamId, 'member', 'link');
    const { projectId } = await project(lead.principalId);
    const outcome = await run(lead.actor, 'runtime.submit', {
      projectId,
      workspaceId: 'ws-nonexistent-check',
      requestId: crypto.randomUUID(),
      text: 'Pull latest commits and update Review Guide.',
    });
    expect(outcome.status).toBe('answered');
    if (outcome.status !== 'answered') return;
    const body = await outcome.response.text();
    // Must clear device authorization (no "Runtime authorization has expired or lacks permission") and reach workspace visibility check.
    expect(body).not.toContain('Runtime authorization has expired or lacks permission');
    expect(body).toContain('Workspace does not belong to the requested project');
  });
});
