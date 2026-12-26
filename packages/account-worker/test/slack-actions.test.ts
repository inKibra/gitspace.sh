// Clicks on GitSpace's Slack buttons (`slack-actions.ts`, A6): Do it runs the asker's own suggestion once, as them,
// only from a Slack account they linked; a step-up change answers with its confirmation link and its outcome is told
// in the Slack thread; Share to channel posts the asker's answer only on their click. Slack is faked at the fetch
// boundary, and every secret-shaped value is made at run time.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { parse } from 'devalue';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { CONFIRM_API_PATH } from '@gitspace/protocol/confirmations';
import { runAssistantCalls } from '../src/assistant-caller.js';
import { assistantThread, type AssistantThreadKey } from '../src/assistant-thread.js';
import { migrateSlackTables } from '../src/slack-app.js';
import { browser, recoveryProof, type TestBrowser } from './fixtures/passkeys.js';
import { network } from './network.js';
import { actAs } from './principals.js';

const vault = () => env.CREDENTIALS.getByName(env.ACCOUNT_ID);
const encoder = new TextEncoder();
/** A Slack-shaped id (`T…`, `U…`, `C…`) made at run time. */
const slackId = (prefix: string) => `${prefix}${crypto.randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
const hex = (bytes: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
const RESPONSE_URL = 'https://hooks.slack.com/actions/T0/1/response';
const THREAD_TS = '1764590000.000100';

interface SlackSeen {
  signingSecret: string; teamId: string;
  /** Messages for everyone (`chat.postMessage`), messages one user sees (`chat.postEphemeral`), and what replaced the
   * clicked message (`response_url`). */
  posts: Array<{ channel: string; threadTs: string | null; text: string }>;
  ephemerals: Array<{ channel: string; user: string; threadTs: string | null; text: string }>;
  responses: Array<{ replace_original: boolean; text: string; blocks?: unknown[] }>;
}

/** The app installed for a new team, with Slack's side recorded. */
async function installSlack(): Promise<SlackSeen> {
  const teamId = slackId('T');
  const signingSecret = hex(crypto.getRandomValues(new Uint8Array(16)));
  const credentials = { clientId: '1234567890.9876543210', clientSecret: hex(crypto.getRandomValues(new Uint8Array(16))), signingSecret };
  const botToken = ['xoxb', crypto.randomUUID()].join('-');
  const seen: SlackSeen = { signingSecret, teamId, posts: [], ephemerals: [], responses: [] };
  const authorized = (request: { headers: Headers }) => request.headers.get('authorization') === `Bearer ${botToken}`;
  network.use(
    http.post('https://slack.com/api/oauth.v2.access', () => HttpResponse.json({ ok: true, access_token: botToken, scope: 'chat:write,users:read', bot_user_id: 'U0GITSPACE', app_id: 'A0ASSIST', team: { id: teamId, name: 'Crumb & Co' } })),
    http.post('https://slack.com/api/users.info', async ({ request }) => {
      const id = String((await request.formData()).get('user'));
      return HttpResponse.json({ ok: true, user: { id, name: id, is_email_confirmed: false, profile: { display_name: id } } });
    }),
    http.post('https://slack.com/api/chat.postMessage', async ({ request }) => {
      if (!authorized(request)) return HttpResponse.json({ ok: false, error: 'invalid_auth' });
      const form = await request.formData();
      seen.posts.push({ channel: String(form.get('channel')), threadTs: form.get('thread_ts') === null ? null : String(form.get('thread_ts')), text: String(form.get('text')) });
      return HttpResponse.json({ ok: true });
    }),
    http.post('https://slack.com/api/chat.postEphemeral', async ({ request }) => {
      if (!authorized(request)) return HttpResponse.json({ ok: false, error: 'invalid_auth' });
      const form = await request.formData();
      seen.ephemerals.push({ channel: String(form.get('channel')), user: String(form.get('user')), threadTs: form.get('thread_ts') === null ? null : String(form.get('thread_ts')), text: String(form.get('text')) });
      return HttpResponse.json({ ok: true });
    }),
    http.post(RESPONSE_URL, async ({ request }) => {
      seen.responses.push(z.object({ replace_original: z.boolean(), text: z.string(), blocks: z.array(z.unknown()).optional() }).parse(await request.json()));
      return HttpResponse.json({ ok: true });
    }),
  );
  await vault().setSlackCredentials(env.ACCOUNT_ID, credentials);
  const state = new URL((await vault().startSlackInstall(env.ACCOUNT_ID)).url).searchParams.get('state') ?? '';
  const callback = await SELF.fetch(`${env.ACCOUNT_URL}/slack/oauth/callback?code=slack-code&state=${state}`, { redirect: 'manual' });
  expect(new URL(callback.headers.get('location') ?? '').searchParams.get('slack')).toBe('installed');
  return seen;
}

/** A person with `accountRole` and a browser, known to Slack by a link they confirmed (`link`) or by email (`email`). */
async function person(teamId: string, accountRole: 'admin' | 'member', mapped: 'link' | 'email'): Promise<{ principalId: string; slackUserId: string; browser: TestBrowser }> {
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
  return { principalId, slackUserId, browser: device };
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

/** The asker's thread in `channel`, opened, holding a suggestion of `tool` with `args`; returns the Do it value. */
async function suggestion(seen: SlackSeen, asker: { principalId: string; slackUserId: string }, channel: string, tool: string, args: unknown, expiresIn = 15 * 60_000): Promise<{ key: AssistantThreadKey; value: string }> {
  const key: AssistantThreadKey = { surface: 'slack', teamId: seen.teamId, channelId: channel, threadTs: THREAD_TS, principalId: asker.principalId };
  const thread = await assistantThread(env, key);
  await thread.open(key);
  const kept = await thread.suggest(asker.principalId, { tool, args, title: `Make ${tool}` });
  const value = await vault().slackActionValue({
    teamId: seen.teamId, channelId: channel, threadTs: THREAD_TS, principalId: asker.principalId, slackUserId: asker.slackUserId,
    nonce: kept.nonce, tool, argumentsJson: JSON.stringify(args), expiresAt: Date.now() + expiresIn,
  });
  if (value === null) throw new Error('The suggestion was not signed');
  return { key, value };
}

/** A click on `actionId` with `value` by `user`, signed as Slack signs it with `secret` at `at` (seconds). */
async function click(seen: SlackSeen, user: string, channel: string, actionId: string, value: string, options: { at?: number; secret?: string } = {}): Promise<Response> {
  const payload = { type: 'block_actions', team: { id: seen.teamId }, user: { id: user }, channel: { id: channel }, response_url: RESPONSE_URL, actions: [{ action_id: actionId, value }] };
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const timestamp = String(options.at ?? Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey('raw', encoder.encode(options.secret ?? seen.signingSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = `v0=${hex(await crypto.subtle.sign('HMAC', key, encoder.encode(`v0:${timestamp}:${body}`)))}`;
  return SELF.fetch(`${env.ACCOUNT_URL}/slack/interactivity`, { method: 'POST', body, headers: {
    'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature,
  } });
}

/** Waits until Slack has been answered `count` times through the response URL; returns the last answer's text. */
async function answered(seen: SlackSeen, count: number): Promise<string> {
  await vi.waitFor(() => expect(seen.responses).toHaveLength(count), { timeout: 5_000 });
  return seen.responses[count - 1]?.text ?? '';
}

/** The names of the secrets project `projectId` asks for, as `reader` (one of its Leads) reads them. */
async function asks(seen: SlackSeen, reader: { slackUserId: string }, projectId: string): Promise<string[]> {
  const outcome = await runAssistantCalls(env, { surface: 'slack', teamId: seen.teamId, slackUserId: reader.slackUserId }, [{ path: 'secrets.asks.list', input: { projectId } }]);
  if (outcome.status !== 'answered') throw new Error(JSON.stringify(outcome));
  return z.object({ status: z.literal('ok'), value: z.array(z.object({ name: z.string() })) }).parse(parse(await outcome.response.text())).value.map((ask) => ask.name);
}

/** `POST /api/confirm` from the person's browser, confirming with a recovery-key step-up. */
async function confirm(from: TestBrowser, id: string): Promise<number> {
  const bytes = encoder.encode(JSON.stringify({ op: 'confirm', id }));
  const response = await SELF.fetch(new Request(new URL(CONFIRM_API_PATH, env.ACCOUNT_URL), { method: 'POST', body: bytes, headers: {
    'content-type': 'application/json', 'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: CONFIRM_API_PATH, body: bytes }),
    [STEP_UP_HEADER]: await recoveryProof(from, { purpose: 'confirm.action', targets: [id] }),
  } }));
  return response.status;
}

describe('Slack buttons (A6)', () => {
  it('starts a vault holding only the pre-A6 Slack tables and secrets without an action key, then signs and records a confirmation’s thread', async () => {
    await browser();
    const seen = await installSlack();
    const lead = await person(seen.teamId, 'member', 'link');
    const channel = slackId('C');
    // The install sealed secrets without an action key; drop the table A6 added, then start the vault's Slack tables.
    const revisionBefore = await runInDurableObject(vault(), (_instance, state) => {
      state.storage.sql.exec('DROP TABLE slack_action_confirmations');
      migrateSlackTables(state.storage.sql);
      return state.storage.sql.exec<{ revision: number }>('SELECT revision FROM slack_app').one().revision;
    });
    const { value } = await suggestion(seen, lead, channel, 'secrets.asks.set', { projectId: 'any', name: 'ANY', description: 'any' });
    expect(await vault().slackVerifyAction(value)).toMatchObject({ team: seen.teamId, channel, asker: lead.principalId, user: lead.slackUserId });
    const confirmationId = crypto.randomUUID();
    await vault().slackRememberConfirmation({ confirmationId, channel, threadTs: THREAD_TS, slackUserId: lead.slackUserId, ephemeral: true, expiresAt: Date.now() + 60_000 });
    await runInDurableObject(vault(), (_instance, state) => {
      // Signing minted the key and resealed the secrets under the next revision.
      expect(state.storage.sql.exec<{ revision: number }>('SELECT revision FROM slack_app').one().revision).toBe(revisionBefore + 1);
      expect(state.storage.sql.exec('SELECT confirmation_id, channel_id, thread_ts FROM slack_action_confirmations').toArray()).toEqual([{ confirmation_id: confirmationId, channel_id: channel, thread_ts: THREAD_TS }]);
    });
  });

  it('lists the interactivity URL in the manifest', async () => {
    const state = await vault().slackState();
    const manifest = z.object({ settings: z.object({ interactivity: z.object({ is_enabled: z.boolean(), request_url: z.string() }) }) })
      .parse(JSON.parse(new URL(state.manifestUrl).searchParams.get('manifest_json') ?? ''));
    expect(manifest.settings.interactivity).toEqual({ is_enabled: true, request_url: new URL('/slack/interactivity', env.ACCOUNT_URL).href });
  });

  it('refuses a click with a bad signature or older than five minutes, and runs nothing', async () => {
    await browser();
    const seen = await installSlack();
    const lead = await person(seen.teamId, 'member', 'link');
    const { projectId } = await project(lead.principalId);
    const { value } = await suggestion(seen, lead, slackId('C'), 'secrets.asks.set', { projectId, name: 'FIGMA_TOKEN', description: 'Your Figma token' });
    expect((await click(seen, lead.slackUserId, 'C0', 'gs.do', value, { secret: hex(crypto.getRandomValues(new Uint8Array(16))) })).status).toBe(401);
    expect(await (await click(seen, lead.slackUserId, 'C0', 'gs.do', value, { at: Math.floor(Date.now() / 1000) - 6 * 60 })).text()).toBe('Slack interaction is more than 5 minutes old');
    expect(seen.responses).toEqual([]);
    expect(await asks(seen, lead, projectId)).toEqual([]);
  });

  it('runs Do it once as any authorized linked clicker in a channel, keeps it open on unauthorized refusal, and refuses forged/unlinked/expired clicks', async () => {
    await browser();
    const seen = await installSlack();
    const lead = await person(seen.teamId, 'member', 'link');
    const unauthorized = await person(seen.teamId, 'member', 'link');
    const teammateLead = await person(seen.teamId, 'member', 'link');
    const { projectId } = await project(lead.principalId);
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId, principalId: teammateLead.principalId, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    const channel = slackId('C');
    const ask = { projectId, name: 'FIGMA_TOKEN', description: 'Your Figma token' };
    const { value } = await suggestion(seen, lead, channel, 'secrets.asks.set', ask);

    // An unauthorized teammate gets an ephemeral refusal (without overwriting the public message), and the suggestion stays open!
    expect((await click(seen, unauthorized.slackUserId, channel, 'gs.do', value)).status).toBe(200);
    expect(await answered(seen, 1)).toContain('Make secrets.asks.set was not made:');
    expect(seen.responses[0]?.replace_original).toBe(false);
    expect(await asks(seen, lead, projectId)).toEqual([]);

    const [body, mac] = value.split('.');
    const changed = JSON.parse(atob(body ?? ''));
    const forged = `${btoa(JSON.stringify({ ...changed, asker: unauthorized.principalId, user: unauthorized.slackUserId }))}.${mac ?? ''}`;
    await click(seen, unauthorized.slackUserId, channel, 'gs.do', forged);
    expect(await answered(seen, 2)).toBe('This button was not signed by GitSpace, so nothing was done.');
    expect(seen.responses[1]?.replace_original).toBe(false);
    expect(await asks(seen, lead, projectId)).toEqual([]);

    // Another authorized linked teammate (e.g. a reviewer clicking on a teammate's thread) can run the public Do it button as themselves!
    await click(seen, teammateLead.slackUserId, channel, 'gs.do', value);
    expect(await answered(seen, 3)).toBe('Done: Make secrets.asks.set.');
    expect(seen.responses[2]?.replace_original).toBe(true);
    expect(await asks(seen, lead, projectId)).toEqual(['FIGMA_TOKEN']);
    await click(seen, lead.slackUserId, channel, 'gs.do', value);
    expect(await answered(seen, 4)).toBe('This suggestion expired or was already used, so nothing was done.');

    const expired = await suggestion(seen, lead, channel, 'secrets.asks.delete', { projectId, name: 'FIGMA_TOKEN' }, -1);
    await click(seen, lead.slackUserId, channel, 'gs.do', expired.value);
    expect(await answered(seen, 5)).toBe('This suggestion expired: suggestions last 15 minutes. Ask @GitSpace again.');
    expect(await asks(seen, lead, projectId)).toEqual(['FIGMA_TOKEN']);

    const emailed = await person(seen.teamId, 'member', 'email');
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId, principalId: emailed.principalId, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    const byEmail = await suggestion(seen, emailed, channel, 'secrets.asks.delete', { projectId, name: 'FIGMA_TOKEN' });
    await click(seen, emailed.slackUserId, channel, 'gs.do', byEmail.value);
    expect(await answered(seen, 6)).toMatch(/^GitSpace makes changes from Slack only for a Slack account you linked to yourself in GitSpace\. <https:\/\/[^|]+\/settings\?page=profile&amp;slack-link=[^|]+\|Link this Slack account>/u);
    expect(seen.responses[5]?.replace_original).toBe(false);
    expect(await asks(seen, lead, projectId)).toEqual(['FIGMA_TOKEN']);
    // Refused before it was taken: once linked, the same button still works.
    await runInDurableObject(vault(), (_instance, state) => {
      state.storage.sql.exec('INSERT INTO slack_links(slack_user_id, team_id, team_name, name, principal_id, linked_at) VALUES (?, ?, ?, ?, ?, ?)', emailed.slackUserId, seen.teamId, 'Crumb & Co', 'emailed', emailed.principalId, Date.now());
    });
    await click(seen, emailed.slackUserId, channel, 'gs.do', byEmail.value);
    expect(await answered(seen, 7)).toBe('Done: Make secrets.asks.delete.');
    expect(await asks(seen, lead, projectId)).toEqual([]);
  });

  it('answers a step-up change with its confirmation link ephemerally, runs nothing until confirmed, and tells the outcome in the thread', async () => {
    await browser();
    const seen = await installSlack();
    const lead = await person(seen.teamId, 'member', 'link');
    const { projectId, name, revision } = await project(lead.principalId);
    const channel = slackId('C');
    const { value } = await suggestion(seen, lead, channel, 'project.archive', { projectId, expectedRevision: revision });
    await click(seen, lead.slackUserId, channel, 'gs.do', value);
    const text = await answered(seen, 1);
    expect(seen.responses[0]?.replace_original).toBe(false);
    const id = /\/confirm\/([^|>]+)\|confirm it in GitSpace>/u.exec(text)?.[1] ?? '';
    expect(text.startsWith(`Archive project ${name} needs your passkey: <${new URL(`/confirm/${id}`, env.ACCOUNT_URL).href}|confirm it in GitSpace> by <!date^`)).toBe(true);
    expect((await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).list()).find((entry) => entry.id === projectId)).toMatchObject({ lifecycle: 'active' });

    expect(await confirm(lead.browser, id)).toBe(200);
    expect(seen.ephemerals).toEqual([{ channel, user: lead.slackUserId, threadTs: THREAD_TS, text: `Done: Archive project ${name}.` }]);
    // The archive is a queued operation: it lands after the confirmation's answer.
    await vi.waitFor(async () => expect((await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).list()).find((entry) => entry.id === projectId)).toMatchObject({ lifecycle: 'archived' }), { timeout: 10_000 });
    expect(seen.posts).toEqual([]);
  });
  it('shares an answer to the channel only on its asker’s click, once', async () => {
    await browser();
    const seen = await installSlack();
    const asker = await person(seen.teamId, 'member', 'link');
    const other = await person(seen.teamId, 'member', 'link');
    const channel = slackId('C');
    const key: AssistantThreadKey = { surface: 'slack', teamId: seen.teamId, channelId: channel, threadTs: THREAD_TS, principalId: asker.principalId };
    const thread = await assistantThread(env, key);
    await thread.open(key);
    const answerId = await thread.recordAnswer(asker.principalId, '*Kitchen*: 2 workspaces running');
    const value = JSON.stringify({ v: 1, threadTs: THREAD_TS, answerId });

    await click(seen, other.slackUserId, channel, 'gs.share', value);
    expect(await answered(seen, 1)).toBe('Only the person GitSpace answered can share this answer, once.');
    expect(seen.posts).toEqual([]);
    await click(seen, asker.slackUserId, channel, 'gs.share', value);
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 5_000 });
    expect(seen.posts).toEqual([{ channel, threadTs: THREAD_TS, text: `<@${asker.slackUserId}> shared GitSpace's answer:\n*Kitchen*: 2 workspaces running` }]);
    await click(seen, asker.slackUserId, channel, 'gs.share', value);
    expect(await answered(seen, 2)).toBe('Only the person GitSpace answered can share this answer, once.');
    expect(seen.posts).toHaveLength(1);
  });

  it('keeps remaining suggestion buttons clickable after Do it, announces in the channel, and runs Do all in one click', async () => {
    await browser();
    const seen = await installSlack();
    const lead = await person(seen.teamId, 'member', 'link');
    const { projectId } = await project(lead.principalId);
    const channel = slackId('C');
    const first = await suggestion(seen, lead, channel, 'secrets.asks.set', { projectId, name: 'FIRST_SECRET', description: 'First' });
    const second = await suggestion(seen, lead, channel, 'secrets.asks.set', { projectId, name: 'SECOND_SECRET', description: 'Second' });
    const third = await suggestion(seen, lead, channel, 'secrets.asks.set', { projectId, name: 'THIRD_SECRET', description: 'Third' });

    // Clicking #1 keeps #2 and #3 clickable in the replaced message (plus a Do all (2) button) and tells the channel.
    await click(seen, lead.slackUserId, channel, 'gs.do', first.value);
    expect(await answered(seen, 1)).toBe('Done: Make secrets.asks.set.');
    expect(await asks(seen, lead, projectId)).toEqual(['FIRST_SECRET']);
    const afterFirst = seen.responses[0]?.blocks ?? [];
    expect(afterFirst.length).toBe(4); // status section + 2 remaining suggestions + Do all (2) actions row
    const doAllBlock = afterFirst[3] as { type: string; elements: Array<{ action_id: string; text: { text: string }; value: string }> };
    expect(doAllBlock.elements[0]?.action_id).toBe('gs.do_all');
    expect(doAllBlock.elements[0]?.text.text).toBe('Do all (2)');
    expect(seen.posts).toEqual([{ channel, threadTs: THREAD_TS, text: `<@${lead.slackUserId}> ran via GitSpace: Make secrets.asks.set.` }]);

    // Clicking Do all (2) runs both remaining suggestions and posts one combined update to the channel.
    await click(seen, lead.slackUserId, channel, 'gs.do_all', doAllBlock.elements[0]!.value);
    expect(await answered(seen, 2)).toBe('Done: Make secrets.asks.set.\nDone: Make secrets.asks.set.');
    expect(seen.responses[1]?.blocks).toBeUndefined();
    expect((await asks(seen, lead, projectId)).sort()).toEqual(['FIRST_SECRET', 'SECOND_SECRET', 'THIRD_SECRET']);
    expect(seen.posts).toHaveLength(2);
    expect(seen.posts[1]).toEqual({ channel, threadTs: THREAD_TS, text: `<@${lead.slackUserId}> ran via GitSpace:\n• Make secrets.asks.set\n• Make secrets.asks.set` });
    void second; void third;
  });
});
