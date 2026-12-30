// Clicks on GitSpace's Slack buttons (`slack-actions.ts`, A6): Share to channel posts the asker's answer only on their
// click, and the Do it buttons an older release left in Slack do nothing. How a change that took a passkey went is told in
// the thread it was asked for in. Slack is faked at the fetch boundary, and every secret-shaped value is made at run time.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { CONFIRM_API_PATH } from '@gitspace/protocol/confirmations';
import { runAssistantCalls } from '../src/assistant-caller.js';
import { assistantThread, type AssistantThreadKey } from '../src/assistant-thread.js';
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
  responses: Array<{ replace_original: boolean; text: string }>;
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
      seen.responses.push(z.object({ replace_original: z.boolean(), text: z.string() }).parse(await request.json()));
      return HttpResponse.json({ ok: true });
    }),
  );
  await vault().setSlackCredentials(env.ACCOUNT_ID, credentials);
  const state = new URL((await vault().startSlackInstall(env.ACCOUNT_ID)).url).searchParams.get('state') ?? '';
  const callback = await SELF.fetch(`${env.ACCOUNT_URL}/slack/oauth/callback?code=slack-code&state=${state}`, { redirect: 'manual' });
  expect(new URL(callback.headers.get('location') ?? '').searchParams.get('slack')).toBe('installed');
  return seen;
}

/** A Member with a browser and a Slack account they linked. */
async function person(teamId: string): Promise<{ principalId: string; slackUserId: string; browser: TestBrowser }> {
  const principalId = `p-member-${crypto.randomUUID()}`;
  const slackUserId = slackId('U');
  const device = await browser();
  await actAs(device.deviceId, principalId, 'member');
  await runInDurableObject(vault(), (_instance, state) => {
    state.storage.sql.exec('INSERT INTO slack_links(slack_user_id, team_id, team_name, name, principal_id, linked_at) VALUES (?, ?, ?, ?, ?, ?)', slackUserId, teamId, 'Crumb & Co', principalId, principalId, Date.now());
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
  it('lists the interactivity URL in the manifest', async () => {
    const state = await vault().slackState();
    const manifest = z.object({ settings: z.object({ interactivity: z.object({ is_enabled: z.boolean(), request_url: z.string() }) }) })
      .parse(JSON.parse(new URL(state.manifestUrl).searchParams.get('manifest_json') ?? ''));
    expect(manifest.settings.interactivity).toEqual({ is_enabled: true, request_url: new URL('/slack/interactivity', env.ACCOUNT_URL).href });
  });

  it('refuses a click with a bad signature or older than five minutes, and shares nothing', async () => {
    await browser();
    const seen = await installSlack();
    const asker = await person(seen.teamId);
    const value = JSON.stringify({ v: 1, threadTs: THREAD_TS, answerId: 'a1' });
    expect((await click(seen, asker.slackUserId, 'C0', 'gs.share', value, { secret: hex(crypto.getRandomValues(new Uint8Array(16))) })).status).toBe(401);
    expect(await (await click(seen, asker.slackUserId, 'C0', 'gs.share', value, { at: Math.floor(Date.now() / 1000) - 6 * 60 })).text()).toBe('Slack interaction is more than 5 minutes old');
    expect(seen.responses).toEqual([]);
  });

  it('says that a Do it button of an older release does nothing any more, to its clicker alone', async () => {
    await browser();
    const seen = await installSlack();
    const asker = await person(seen.teamId);
    expect((await click(seen, asker.slackUserId, 'C0', 'gs.do', 'signed-by-an-older-release')).status).toBe(200);
    expect(await answered(seen, 1)).toContain('Ask @GitSpace again');
    await click(seen, asker.slackUserId, 'C0', 'gs.do_all', 'signed-by-an-older-release');
    await answered(seen, 2);
    expect(seen.responses.map((response) => response.replace_original)).toEqual([false, false]);
    expect([...seen.posts, ...seen.ephemerals]).toEqual([]);
  });

  it('tells how a confirmed change went in the thread it was asked for in, to its asker alone', async () => {
    await browser();
    const seen = await installSlack();
    const lead = await person(seen.teamId);
    const { projectId, name, revision } = await project(lead.principalId);
    const channel = slackId('C');
    const asked = await runAssistantCalls(env, { surface: 'slack', teamId: seen.teamId, slackUserId: lead.slackUserId }, [{ path: 'project.archive', input: { projectId, expectedRevision: revision } }]);
    if (asked.status !== 'confirm') throw new Error(JSON.stringify(asked));
    const { id } = asked.confirmation;
    await vault().slackRememberConfirmation({ confirmationId: id, channel, threadTs: THREAD_TS, slackUserId: lead.slackUserId, ephemeral: true, expiresAt: Date.now() + 60_000 });
    expect(await confirm(lead.browser, id)).toBe(200);
    expect(seen.ephemerals).toEqual([{ channel, user: lead.slackUserId, threadTs: THREAD_TS, text: `Done: Archive project ${name}.` }]);
    // The archive is a queued operation: it lands after the confirmation's answer.
    await vi.waitFor(async () => expect((await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).list()).find((entry) => entry.id === projectId)).toMatchObject({ lifecycle: 'archived' }), { timeout: 10_000 });
    expect(seen.posts).toEqual([]);
  });

  it('shares an answer to the channel only on its asker’s click, once', async () => {
    await browser();
    const seen = await installSlack();
    const asker = await person(seen.teamId);
    const other = await person(seen.teamId);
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
});
