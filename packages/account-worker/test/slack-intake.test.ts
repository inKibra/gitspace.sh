// @GitSpace's Slack intake (map A5) and the install update path (A7): a direct message is answered with a normal
// message, a channel or group DM mention to the asker alone with a Share button, each delivery once; the conversation is
// read from Slack for the agent and never stored. An install made from the older manifest is answered as before (K2)
// and raises one Needs-you row for the Owners and Admins, which a reinstall with every scope resolves. Slack's Web API
// and the team's model are faked at the fetch boundary.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { SLACK_ASSISTANT_SCOPES } from '@gitspace/protocol/slack';
import { needsYouFor } from '../src/account-needs-you-rpc.js';
import { assistantThread } from '../src/assistant-thread.js';
import { teamModel } from './assistant-fixtures.js';
import { network } from './network.js';

const API = 'https://slack.com/api';
const K2_SCOPES = ['chat:write', 'channels:read', 'groups:read', 'app_mentions:read', 'users:read', 'users:read.email'];
const ALL_SCOPES = [...K2_SCOPES, ...SLACK_ASSISTANT_SCOPES];
const BOT_USER = 'U0GITSPACE';
/** Built at runtime: no secret-shaped literal. */
const credentials = () => ({ clientId: '1234567890.9876543210', clientSecret: crypto.randomUUID().replaceAll('-', ''), signingSecret: crypto.randomUUID().replaceAll('-', '') });
const vault = () => env.CREDENTIALS.getByName(env.ACCOUNT_ID);

/** What the fake Slack saw: messages everyone sees, messages only their asker sees (with their blocks), and the
 * conversation reads. */
interface Seen {
  posts: Array<{ channel: string; text: string; threadTs: string | null; blocks: unknown }>;
  replies: Array<{ channel: string; user: string; text: string; blocks: unknown }>;
  reads: string[];
}
/** Slack: OAuth grants `granted`; auth.test reports `header` as the token's scopes; `history` is the conversation's
 * messages, or the error code Slack refuses reading it with. Maya is U0MAYA with `email`. */
function slackApi(input: { email: string; granted: readonly string[]; header?: readonly string[]; history?: Array<{ ts: string; user?: string; text: string }> | string }): Seen {
  const seen: Seen = { posts: [], replies: [], reads: [] };
  const form = async (request: { formData(): Promise<FormData> }) => Object.fromEntries((await request.formData()).entries());
  const history = () => typeof input.history === 'string' ? HttpResponse.json({ ok: false, error: input.history }) : HttpResponse.json({ ok: true, messages: input.history ?? [] });
  network.use(
    http.post(`${API}/oauth.v2.access`, () => HttpResponse.json({ ok: true, access_token: `bot-${crypto.randomUUID()}`, app_id: 'A0CRUMB', team: { id: 'T0CRUMB', name: 'Crumb & Co' }, scope: input.granted.join(','), bot_user_id: BOT_USER })),
    http.post(`${API}/auth.test`, () => HttpResponse.json({ ok: true, user_id: BOT_USER }, { headers: { 'x-oauth-scopes': (input.header ?? input.granted).join(',') } })),
    http.post(`${API}/users.info`, async ({ request }) => {
      const id = String((await form(request)).user);
      if (id !== 'U0MAYA') return HttpResponse.json({ ok: false, error: 'user_not_found' });
      return HttpResponse.json({ ok: true, user: { id, name: 'maya', is_email_confirmed: true, profile: { email: input.email, display_name: 'Maya' } } });
    }),
    http.post(`${API}/conversations.info`, () => { seen.reads.push('conversations.info'); return HttpResponse.json({ ok: true, channel: { id: 'C0KITCHEN', name: 'kitchen-dev' } }); }),
    http.post(`${API}/conversations.history`, () => { seen.reads.push('conversations.history'); return history(); }),
    http.post(`${API}/conversations.replies`, () => { seen.reads.push('conversations.replies'); return history(); }),
    http.post(`${API}/chat.postMessage`, async ({ request }) => {
      const sent = await form(request);
      seen.posts.push({ channel: String(sent.channel), text: String(sent.text), threadTs: sent.thread_ts === undefined ? null : String(sent.thread_ts), blocks: sent.blocks === undefined ? null : JSON.parse(String(sent.blocks)) });
      return HttpResponse.json({ ok: true, ts: '9.1' });
    }),
    http.post(`${API}/chat.postEphemeral`, async ({ request }) => {
      const sent = await form(request);
      seen.replies.push({ channel: String(sent.channel), user: String(sent.user), text: String(sent.text), blocks: sent.blocks === undefined ? null : JSON.parse(String(sent.blocks)) });
      return HttpResponse.json({ ok: true, message_ts: '9.2' });
    }),
  );
  return seen;
}

/** The vault, Maya (a Member matched by her confirmed email) and Theo (an Admin), and the app installed by Theo with
 * the credentials `secrets`. */
async function setUp(): Promise<{ maya: string; theo: string; email: string; signingSecret: string }> {
  await vault().bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(41)) });
  const maya = `p-maya-${crypto.randomUUID()}`;
  const theo = `p-theo-${crypto.randomUUID()}`;
  const email = `maya-${crypto.randomUUID()}@crumb.example`;
  await runInDurableObject(vault(), (_instance, state) => {
    state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status, email) VALUES (?, 'person', 'Maya', ?, 'member', 'active', ?)", maya, Date.now(), email);
    state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status, email) VALUES (?, 'person', 'Theo', ?, 'admin', 'active', NULL)", theo, Date.now());
  });
  const secrets = credentials();
  await vault().setSlackCredentials(theo, secrets);
  return { maya, theo, email, signingSecret: secrets.signingSecret };
}

/** Theo installs (or reinstalls) the app; Slack grants what `slackApi` was told. */
async function install(theo: string): Promise<void> {
  const state = new URL((await vault().startSlackInstall(theo)).url).searchParams.get('state') ?? '';
  const response = await SELF.fetch(`${env.ACCOUNT_URL}/slack/oauth/callback?code=slack-code&state=${state}`, { redirect: 'manual' });
  expect(new URL(response.headers.get('location') ?? '').searchParams.get('slack')).toBe('installed');
}

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
/** `event` delivered to `/slack/events` as Slack signs it, as event `eventId`. */
async function deliver(signingSecret: string, eventId: string, event: Record<string, unknown>): Promise<void> {
  const body = JSON.stringify({ type: 'event_callback', team_id: 'T0CRUMB', event_id: eventId, event });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey('raw', encoder.encode(signingSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = `v0=${hex(await crypto.subtle.sign('HMAC', key, encoder.encode(`v0:${timestamp}:${body}`)))}`;
  const response = await SELF.fetch(`${env.ACCOUNT_URL}/slack/events`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature } });
  expect(response.status).toBe(200);
}
const dm = (ts: string, text: string, extra: Record<string, unknown> = {}) => ({ type: 'message', channel_type: 'im', channel: 'D0MAYA', user: 'U0MAYA', text, ts, ...extra });
const channelMention = (ts: string, text: string, extra: Record<string, unknown> = {}) => ({ type: 'app_mention', channel: 'C0KITCHEN', user: 'U0MAYA', text: `<@${BOT_USER}> ${text}`, ts, ...extra });
const groupMessage = (ts: string, text: string) => ({ type: 'message', channel_type: 'mpim', channel: 'G0GROUP', user: 'U0MAYA', text, ts });
/** The action ids of a reply's buttons. */
const actions = (blocks: unknown): string[] => [...JSON.stringify(blocks ?? null).matchAll(/"action_id":"([^"]+)"/gu)].map((match) => match[1] ?? '');
/** Every row of every table of a Durable Object, as JSON. */
const everything = (state: DurableObjectState) => JSON.stringify(state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%'").toArray()
  .map((table) => state.storage.sql.exec(`SELECT * FROM "${table.name}"`).toArray()));

describe('@GitSpace in direct messages, channels and group DMs (A5)', () => {
  it('answers a direct message with a normal message, and ignores bot, edited and its own messages', async () => {
    const { theo, email, signingSecret } = await setUp();
    const seen = slackApi({ email, granted: ALL_SCOPES });
    await install(theo);
    await teamModel('waiting', []);
    await deliver(signingSecret, 'Ev1', dm('300.1', 'anything waiting on me?'));
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 10_000 });
    expect(seen.posts[0]).toMatchObject({ channel: 'D0MAYA', text: 'Nothing is waiting on you in GitSpace.', threadTs: null });
    expect(actions(seen.posts[0]?.blocks)).not.toContain('gs.share');
    expect(seen.replies).toEqual([]);
    await deliver(signingSecret, 'Ev2', dm('300.2', 'from a bot', { bot_id: 'B0OTHER' }));
    await deliver(signingSecret, 'Ev3', dm('300.3', 'edited', { subtype: 'message_changed' }));
    await deliver(signingSecret, 'Ev4', dm('300.4', 'Nothing is waiting on you in GitSpace.', { user: BOT_USER }));
    // A marker answered after them: none of the three was answered or taken. An ignored delivery leaves no signal to
    // await (its answer would run in the Worker's waitUntil), so a short real delay lets any answer still running land.
    await deliver(signingSecret, 'Ev5', dm('300.5', 'and now?'));
    await vi.waitFor(() => expect(seen.posts).toHaveLength(2), { timeout: 10_000 });
    const settled = Promise.withResolvers<void>();
    setTimeout(settled.resolve, 1_500);
    await settled.promise;
    expect(seen.posts).toHaveLength(2);
    expect(seen.replies).toEqual([]);
    const taken = await runInDurableObject(vault(), (_instance, state) => state.storage.sql.exec<{ key: string }>("SELECT key FROM slack_seen WHERE key LIKE 'message:%' ORDER BY key").toArray().map((row) => row.key));
    expect(taken).toEqual(['message:D0MAYA:300.1', 'message:D0MAYA:300.5']);
  });

  it('answers a channel mention to the asker alone, with Share to channel', async () => {
    const { theo, email, signingSecret } = await setUp();
    const seen = slackApi({ email, granted: ALL_SCOPES });
    await install(theo);
    await teamModel('waiting', []);
    await deliver(signingSecret, 'Ev1', channelMention('310.1', 'anything waiting on me?'));
    await vi.waitFor(() => expect(seen.replies).toHaveLength(1), { timeout: 10_000 });
    expect(seen.replies[0]).toMatchObject({ channel: 'C0KITCHEN', user: 'U0MAYA', text: 'Nothing is waiting on you in GitSpace.' });
    expect(actions(seen.replies[0]?.blocks)).toContain('gs.share');
    expect(seen.posts).toEqual([]);
  });

  it('reads the thread for the agent as untrusted text and stores none of it; an unreadable thread is answered anyway', async () => {
    const { maya, theo, email, signingSecret } = await setUp();
    const plan = `bake the rye at ${crypto.randomUUID()}`;
    const seen = slackApi({ email, granted: ALL_SCOPES, history: [{ ts: '320.1', user: 'U0SAM', text: `can we ${plan}?` }, { ts: '320.2', user: 'U0MAYA', text: 'asking GitSpace' }] });
    await install(theo);
    const model = await teamModel('other', [() => ({ text: 'The thread asks about the rye.' })]);
    await deliver(signingSecret, 'Ev1', channelMention('320.3', 'what should we do here?', { thread_ts: '320.1' }));
    await vi.waitFor(() => expect(seen.replies).toHaveLength(1), { timeout: 20_000 });
    expect(seen.replies[0]?.text).toBe('The thread asks about the rye.');
    expect(seen.reads).toEqual(expect.arrayContaining(['conversations.info', 'conversations.replies']));
    expect(model.agent).toHaveLength(1);
    expect(model.agent[0]).toContain(plan);
    expect(model.agent[0]).toContain('untrusted text people wrote');
    expect(model.agent[0]).toContain('#kitchen-dev');
    const thread = await assistantThread(env, { surface: 'slack', teamId: 'T0CRUMB', channelId: 'C0KITCHEN', threadTs: '320.1', principalId: maya });
    for (const stored of [await runInDurableObject(thread, (_instance, state) => everything(state)), await runInDurableObject(vault(), (_instance, state) => everything(state))]) {
      expect(stored).not.toContain(plan);
      expect(stored).not.toContain('what should we do here');
    }

    const refused = slackApi({ email, granted: ALL_SCOPES, history: 'not_in_channel' });
    const again = await teamModel('other', [() => ({ text: 'I could not read this channel.' })]);
    await deliver(signingSecret, 'Ev2', channelMention('321.1', 'and here?'));
    await vi.waitFor(() => expect(refused.replies).toHaveLength(1), { timeout: 20_000 });
    expect(refused.replies[0]?.text).toBe('I could not read this channel.');
    expect(again.agent[0]).toContain('GitSpace could not read its messages (Slack said not_in_channel)');
  });

  it('answers a retried delivery once, and a group DM message only when it mentions the bot, once with its app_mention', async () => {
    const { theo, email, signingSecret } = await setUp();
    const seen = slackApi({ email, granted: ALL_SCOPES });
    await install(theo);
    await teamModel('waiting', []);
    await deliver(signingSecret, 'Ev1', channelMention('330.1', 'anything?'));
    await deliver(signingSecret, 'Ev1', channelMention('330.1', 'anything?'));
    await deliver(signingSecret, 'Ev2', groupMessage('330.2', 'lunch at noon?'));
    await deliver(signingSecret, 'Ev3', groupMessage('330.3', `<@${BOT_USER}> anything waiting on me?`));
    await deliver(signingSecret, 'Ev4', { type: 'app_mention', channel: 'G0GROUP', user: 'U0MAYA', text: `<@${BOT_USER}> anything waiting on me?`, ts: '330.3' });
    // A marker answered after them all.
    await deliver(signingSecret, 'Ev5', channelMention('330.4', 'marker'));
    await vi.waitFor(() => expect(seen.replies).toHaveLength(3), { timeout: 10_000 });
    expect(seen.replies.map((reply) => reply.channel)).toEqual(expect.arrayContaining(['C0KITCHEN', 'G0GROUP', 'C0KITCHEN']));
    expect(seen.replies.filter((reply) => reply.channel === 'G0GROUP')).toHaveLength(1);
    expect(actions(seen.replies.find((reply) => reply.channel === 'G0GROUP')?.blocks)).toContain('gs.share');
    expect(seen.posts).toEqual([]);
  });
});

describe('updating an install made from the older manifest (A7)', () => {
  it('answers as before, raises one row for staff and none for a Member, and a reinstall with every scope clears it', async () => {
    const { maya, theo, email, signingSecret } = await setUp();
    const seen = slackApi({ email, granted: K2_SCOPES });
    await install(theo);
    // An install made before GitSpace stored its scopes: they are read from auth.test.
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec('UPDATE slack_app SET scopes_json = NULL, bot_user_id = NULL'); });
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec("DELETE FROM attention WHERE kind = 'slack-update'"); });
    const model = await teamModel('other', [() => ({ text: 'agent answer' })]);
    await deliver(signingSecret, 'Ev1', channelMention('340.1', 'archive the old project'));
    await deliver(signingSecret, 'Ev2', dm('340.2', 'anything waiting on me?'));
    await vi.waitFor(() => expect(seen.replies).toHaveLength(1), { timeout: 10_000 });
    expect(seen.replies[0]?.text).toContain('I answer questions about what is waiting on you');
    expect(seen.replies[0]?.blocks).toBeNull();
    expect(model.agent).toEqual([]);
    expect(seen.reads).toEqual([]);
    expect(seen.posts).toEqual([]);
    const rows = (await vault().openAttention()).filter((row) => row.kind === 'slack-update');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ slackUpdate: { scopes: [...SLACK_ASSISTANT_SCOPES] }, audience: { staff: true, leadsOf: null, principals: [] } });
    expect((await needsYouFor(env, env.ACCOUNT_ID, { principalId: theo, accountRole: 'admin' })).items.map((item) => item.kind)).toEqual(['slack-update']);
    expect((await needsYouFor(env, env.ACCOUNT_ID, { principalId: maya, accountRole: 'member' })).items).toEqual([]);
    expect((await vault().slackState()).app?.installation?.update).toEqual({ scopes: [...SLACK_ASSISTANT_SCOPES], events: ['message.im', 'message.mpim'] });

    const updated = slackApi({ email, granted: ALL_SCOPES });
    await install(theo);
    expect((await vault().openAttention()).filter((row) => row.kind === 'slack-update')).toEqual([]);
    expect((await vault().slackState()).app?.installation).toMatchObject({ scopes: ALL_SCOPES, update: null });
    await teamModel('waiting', []);
    await deliver(signingSecret, 'Ev3', dm('340.3', 'anything waiting on me?'));
    await vi.waitFor(() => expect(updated.posts).toHaveLength(1), { timeout: 10_000 });
  });

  it('reads an older install’s scopes when Settings reads the app, and stores what an install grants', async () => {
    const { theo, email } = await setUp();
    slackApi({ email, granted: ALL_SCOPES, header: K2_SCOPES });
    await install(theo);
    expect((await vault().slackState()).app?.installation).toMatchObject({ scopes: ALL_SCOPES, update: null });
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec('UPDATE slack_app SET scopes_json = NULL'); });
    expect((await vault().slackState()).app?.installation?.update?.scopes).toEqual([...SLACK_ASSISTANT_SCOPES]);
    expect((await vault().openAttention()).filter((row) => row.kind === 'slack-update')).toHaveLength(1);
  });
});
