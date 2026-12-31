// @GitSpace's Slack intake (map A5), the install update path (A7) and Slack's Agents & AI Apps surface (A8): a direct
// message is answered with a normal message, a channel or group DM mention to the asker alone with a Share button, each
// delivery once; the conversation is read from Slack for the agent and never stored. An install made from the older
// manifest is answered as before (K2) and raises one Needs-you row for the Owners and Admins, which a reinstall with
// every scope resolves. With the Admin's toggle on and its scope granted, an assistant thread gets starter prompts, its
// channel's project as the default subject, a status while it is answered and a title. Slack's Web API and the team's
// model are faked at the fetch boundary.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { SLACK_ASSISTANT_SCOPES, SLACK_ASSISTANT_VIEW_EVENTS, SLACK_ASSISTANT_VIEW_SCOPES, SLACK_CHANNEL_EVENTS } from '@gitspace/protocol/slack';
import { needsYouFor } from '../src/account-needs-you-rpc.js';
import { assistantThread, type AssistantThreadKey } from '../src/assistant-thread.js';
import { connection, orderBoard, project, teamModel, threadObject, workspace, type AgentReply } from './assistant-fixtures.js';
import { network } from './network.js';

const API = 'https://slack.com/api';
const K2_SCOPES = ['chat:write', 'reactions:write', 'channels:read', 'groups:read', 'app_mentions:read', 'users:read', 'users:read.email'];
const ALL_SCOPES = [...K2_SCOPES, ...SLACK_ASSISTANT_SCOPES];
/** What an install from the manifest with Agents & AI Apps on grants. */
const VIEW_SCOPES = [...ALL_SCOPES, ...SLACK_ASSISTANT_VIEW_SCOPES];
const BOT_USER = 'U0GITSPACE';
/** Built at runtime: no secret-shaped literal. */
const credentials = () => ({ clientId: '1234567890.9876543210', clientSecret: crypto.randomUUID().replaceAll('-', ''), signingSecret: crypto.randomUUID().replaceAll('-', '') });
const vault = () => env.CREDENTIALS.getByName(env.ACCOUNT_ID);

/** What the fake Slack saw: messages everyone sees, messages only their asker sees (with their blocks), the
 * conversation reads, and the `assistant.threads.*` calls (method and fields). */
interface Seen {
  posts: Array<{ channel: string; text: string; threadTs: string | null; blocks: unknown }>;
  replies: Array<{ channel: string; user: string; text: string; blocks: unknown }>;
  reads: string[];
  assistant: Array<{ method: string; fields: Record<string, string> }>;
  reactions: Array<{ op: 'add' | 'remove'; channel: string; timestamp: string; name: string }>;
}
/** Slack: OAuth grants `granted`; auth.test reports `header` as the token's scopes; `history` is the conversation's
 * messages, or the error code Slack refuses reading it with. Maya is U0MAYA with `email`. */
function slackApi(input: { email: string; granted: readonly string[]; header?: readonly string[]; history?: Array<{ ts: string; user?: string; text: string }> | string }): Seen {
  const seen: Seen = { posts: [], replies: [], reads: [], assistant: [], reactions: [] };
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
    http.post(`${API}/assistant.threads.:method`, async ({ request, params }) => {
      const sent = await form(request);
      seen.assistant.push({ method: String(params.method), fields: Object.fromEntries(Object.entries(sent).map(([name, value]) => [name, String(value)])) });
      return HttpResponse.json({ ok: true });
    }),
    http.post(`${API}/reactions.:op`, async ({ request, params }) => {
      const sent = await form(request);
      const op = params.op === 'remove' ? 'remove' : 'add';
      seen.reactions.push({ op, channel: String(sent.channel), timestamp: String(sent.timestamp), name: String(sent.name) });
      return HttpResponse.json({ ok: true });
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
/** Maya links her Slack account to herself, as she would in GitSpace. */
async function link(maya: string): Promise<void> {
  await runInDurableObject(vault(), (_instance, state) => {
    state.storage.sql.exec("INSERT INTO slack_links(slack_user_id, team_id, team_name, name, principal_id, linked_at) VALUES ('U0MAYA', 'T0CRUMB', 'Crumb & Co', 'maya', ?, ?)", maya, Date.now());
  });
}
const change = (tool: string, args: Record<string, unknown>) => (): AgentReply => ({ calls: [{ name: 'make_change', arguments: { tool, arguments: args, why: 'You asked for it.' } }] });
const nameOf = async (projectId: string, id: string) => (await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).getWorkspace(id))?.name;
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

  it('answers a channel mention publicly in the thread (no Share button), sending personal waiting items privately first', async () => {
    const { theo, email, signingSecret } = await setUp();
    const seen = slackApi({ email, granted: ALL_SCOPES });
    await install(theo);
    await teamModel('waiting', []);
    await deliver(signingSecret, 'Ev1', channelMention('310.1', 'anything waiting on me?'));
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 10_000 });
    // Private personal waiting list goes ephemerally to the asker first, then the mandatory public thread reply.
    expect(seen.replies).toHaveLength(1);
    expect(seen.replies[0]).toMatchObject({ channel: 'C0KITCHEN', user: 'U0MAYA', text: 'Nothing is waiting on you in GitSpace.' });
    expect(seen.posts[0]).toMatchObject({ channel: 'C0KITCHEN', threadTs: '310.1', text: 'I sent what is waiting on you privately above (DM me anytime for private conversations).' });
    expect(actions(seen.posts[0]?.blocks)).not.toContain('gs.share');
    await vi.waitFor(() => expect(seen.reactions).toHaveLength(3), { timeout: 5_000 });
    expect(seen.reactions).toEqual([
      { op: 'add', channel: 'C0KITCHEN', timestamp: '310.1', name: 'eyes' },
      { op: 'remove', channel: 'C0KITCHEN', timestamp: '310.1', name: 'eyes' },
      { op: 'add', channel: 'C0KITCHEN', timestamp: '310.1', name: 'white_check_mark' },
    ]);
  });

  it('reads the thread for the agent as untrusted text, posts publicly in the thread, and sends optional <private> notes ephemerally first', async () => {
    const { maya, theo, email, signingSecret } = await setUp();
    const plan = `bake the rye at ${crypto.randomUUID()}`;
    const seen = slackApi({ email, granted: ALL_SCOPES, history: [{ ts: '320.1', user: 'U0SAM', text: `can we ${plan}?` }, { ts: '320.2', user: 'U0MAYA', text: 'asking GitSpace' }] });
    await install(theo);
    const model = await teamModel('other', [() => ({ text: '<private>Only you can see this private workspace note.</private>\nThe thread asks about the rye.' })]);
    await deliver(signingSecret, 'Ev1', channelMention('320.3', 'what should we do here?', { thread_ts: '320.1' }));
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 20_000 });
    expect(seen.replies).toHaveLength(1);
    expect(seen.replies[0]).toMatchObject({ channel: 'C0KITCHEN', user: 'U0MAYA', text: 'Only you can see this private workspace note.' });
    expect(seen.posts[0]).toMatchObject({ channel: 'C0KITCHEN', threadTs: '320.1', text: 'The thread asks about the rye.' });
    expect(seen.reads).toEqual(expect.arrayContaining(['conversations.info', 'conversations.replies']));
    expect(model.agent).toHaveLength(1);
    expect(model.agent[0]).toContain(plan);
    expect(model.agent[0]).toContain('untrusted text people wrote');
    expect(model.agent[0]).toContain('#kitchen-dev');
    const thread = await threadObject({ surface: 'slack', teamId: 'T0CRUMB', channelId: 'C0KITCHEN', threadTs: '320.1', principalId: maya });
    for (const stored of [await runInDurableObject(thread, (_instance, state) => everything(state)), await runInDurableObject(vault(), (_instance, state) => everything(state))]) {
      expect(stored).not.toContain(plan);
      expect(stored).not.toContain('what should we do here');
    }

    const refused = slackApi({ email, granted: ALL_SCOPES, history: 'not_in_channel' });
    const again = await teamModel('other', [() => ({ text: 'I could not read this channel.' })]);
    await deliver(signingSecret, 'Ev2', channelMention('321.1', 'and here?'));
    await vi.waitFor(() => expect(refused.posts).toHaveLength(1), { timeout: 20_000 });
    expect(refused.posts[0]).toMatchObject({ channel: 'C0KITCHEN', threadTs: '321.1', text: 'I could not read this channel.' });
    expect(refused.replies).toEqual([]);
    expect(again.agent[0]).toContain('GitSpace could not read its messages (Slack said not_in_channel)');
  });

  it('makes what a linked person asks for once and as them, and says so under its answer for everyone', async () => {
    const { maya, theo, email, signingSecret } = await setUp();
    const seen = slackApi({ email, granted: ALL_SCOPES });
    await install(theo);
    await link(maya);
    const { projectId } = await project(maya);
    const oven = await workspace(projectId, 'oven');
    const model = await teamModel('other', [change('gitspace_workspace_rename', { workspaceId: oven, name: 'deck-oven' }), () => ({ text: 'It has the better name now.' })]);
    await deliver(signingSecret, 'Ev1', channelMention('325.1', 'call the oven workspace deck-oven'));
    await deliver(signingSecret, 'Ev1', channelMention('325.1', 'call the oven workspace deck-oven'));
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 20_000 });
    expect(seen.posts[0]).toMatchObject({ channel: 'C0KITCHEN', threadTs: '325.1', text: expect.stringMatching(/^It has the better name now\.\n\nDone: /u) });
    expect(actions(seen.posts[0]?.blocks)).toEqual([]);
    expect(seen.replies).toEqual([]);
    expect(await nameOf(projectId, oven)).toBe('deck-oven');
    expect(model.agent).toHaveLength(2);
  });

  it('gives the passkey link of a change that needs one to its asker alone, and has not made it', async () => {
    const { maya, theo, email, signingSecret } = await setUp();
    const seen = slackApi({ email, granted: ALL_SCOPES });
    await install(theo);
    await link(maya);
    const { projectId, name, revision } = await project(maya);
    await teamModel('other', [change('gitspace_project_archive', { projectId, expectedRevision: revision }), () => ({ text: 'It waits for you.' })]);
    await deliver(signingSecret, 'Ev1', channelMention('326.1', `archive ${name}`));
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 20_000 });
    expect(seen.posts[0]?.text).toBe(`It waits for you.\n\nArchive project ${name} waits for <@U0MAYA>'s passkey.`);
    expect(seen.replies).toEqual([expect.objectContaining({ channel: 'C0KITCHEN', user: 'U0MAYA', text: expect.stringContaining('|confirm it in GitSpace>') })]);
    expect((await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).list()).find((entry) => entry.id === projectId)).toMatchObject({ lifecycle: 'active' });
  });

  it('changes nothing for somebody known only by their email, and offers them the link that lets it', async () => {
    const { maya, theo, email, signingSecret } = await setUp();
    const seen = slackApi({ email, granted: ALL_SCOPES });
    await install(theo);
    const { projectId } = await project(maya);
    const oven = await workspace(projectId, 'oven');
    await teamModel('other', [change('gitspace_workspace_rename', { workspaceId: oven, name: 'deck-oven' }), () => ({ text: 'I could not rename it.' })]);
    await deliver(signingSecret, 'Ev1', channelMention('327.1', 'call the oven workspace deck-oven'));
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 20_000 });
    expect(seen.posts[0]?.text).toContain('Not done: ');
    expect(seen.replies.map((reply) => reply.text)).toEqual([expect.stringContaining('|Link yours once>')]);
    expect(await nameOf(projectId, oven)).toBe('oven');
  });

  it('uses a plugin of the asker\'s own for them alone, for everyone once they say so, and for nobody whose Slack account isn\'t linked', async () => {
    const { maya, theo, email, signingSecret } = await setUp();
    const seen = slackApi({ email, granted: ALL_SCOPES });
    await install(theo);
    const url = `https://orders-${crypto.randomUUID()}.example/mcp`, board = orderBoard(url);
    const plugin = await connection(maya, 'Order board', url);
    const add = (what: string, share?: boolean) => (): AgentReply => ({ calls: [{ name: 'use_plugin_tool', arguments: { plugin, tool: 'create_order', arguments: { what }, why: 'You asked for it.', ...(share === undefined ? {} : { share }) } }] });

    await teamModel('other', [add('a tart'), () => ({ text: 'I could not reach your orders.' })]);
    await deliver(signingSecret, 'Ev1', channelMention('329.1', 'order a tart'));
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 20_000 });
    expect(board.orders).toEqual(['two rye loaves']);
    expect(seen.replies.map((reply) => reply.text)).toEqual([expect.stringContaining('|Link yours once>')]);

    await link(maya);
    await teamModel('other', [add('a tart'), () => ({ text: 'The tart is ordered, beside the rye loaves.' })]);
    await deliver(signingSecret, 'Ev2', channelMention('329.2', 'order a tart'));
    await vi.waitFor(() => expect(seen.posts).toHaveLength(2), { timeout: 20_000 });
    expect(board.orders).toEqual(['two rye loaves', 'a tart']);
    expect(seen.replies[1]?.text).toBe('The tart is ordered, beside the rye loaves.\n\n_From Order board (your login)._\n\nDone: Order board: create order.');
    expect(seen.posts[1]?.text).toBe('I sent the answer to you alone, above: it comes from your own Order board. Tell me to share it here if everybody may see it.');

    await teamModel('other', [add('a flan', true), () => ({ text: 'The flan is ordered.' })]);
    await deliver(signingSecret, 'Ev3', channelMention('329.3', 'order a flan and tell everyone'));
    await vi.waitFor(() => expect(seen.posts).toHaveLength(3), { timeout: 20_000 });
    expect(seen.replies).toHaveLength(2);
    expect(seen.posts[2]?.text).toBe('The flan is ordered.\n\n_From Order board (your login)._\n\nDone: Order board: create order.');
  });

  it('answers an app that posts as a person who linked their account, and no other bot', async () => {
    const { maya, theo, email, signingSecret } = await setUp();
    const seen = slackApi({ email, granted: ALL_SCOPES });
    await install(theo);
    await teamModel('waiting', []);
    await link(maya);
    await deliver(signingSecret, 'Ev1', dm('328.1', 'anything waiting on me?', { bot_id: 'B0CRUMB', user: 'U0ROBOT' }));
    await deliver(signingSecret, 'Ev2', dm('328.2', 'anything waiting on me?', { bot_id: 'B0CRUMB' }));
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 10_000 });
    const taken = await runInDurableObject(vault(), (_instance, state) => state.storage.sql.exec<{ key: string }>("SELECT key FROM slack_seen WHERE key LIKE 'message:%' ORDER BY key").toArray().map((row) => row.key));
    expect(taken).toEqual(['message:D0MAYA:328.2']);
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
    await vi.waitFor(() => expect(seen.posts).toHaveLength(3), { timeout: 10_000 });
    expect(seen.posts.map((post) => post.channel)).toEqual(expect.arrayContaining(['C0KITCHEN', 'G0GROUP', 'C0KITCHEN']));
    expect(seen.posts.filter((post) => post.channel === 'G0GROUP')).toHaveLength(1);
    expect(actions(seen.posts.find((post) => post.channel === 'G0GROUP')?.blocks)).not.toContain('gs.share');
    expect(seen.replies).toHaveLength(3);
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
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 10_000 });
    expect(seen.posts[0]?.text).toContain('I answer questions about what is waiting on you');
    expect(seen.posts[0]?.blocks).toBeNull();
    expect(model.agent).toEqual([]);
    expect(seen.reads).toEqual([]);
    expect(seen.replies).toEqual([]);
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

/** An Agents & AI Apps event from Maya's direct message with the bot: her assistant thread `threadTs`, about
 * `contextChannel` when given. */
const assistantEvent = (type: typeof SLACK_ASSISTANT_VIEW_EVENTS[number], threadTs: string, contextChannel?: string) => ({
  type, event_ts: threadTs, assistant_thread: { user_id: 'U0MAYA', channel_id: 'D0MAYA', thread_ts: threadTs, context: contextChannel === undefined ? {} : { channel_id: contextChannel } },
});
/** Maya's assistant thread `threadTs`. */
const mayaThread = (maya: string, threadTs: string): AssistantThreadKey => ({ surface: 'slack', teamId: 'T0CRUMB', channelId: 'D0MAYA', threadTs, principalId: maya });
/** A short real delay: an ignored assistant event leaves no signal to await (it runs in the Worker's waitUntil), so
 * this lets any call it would still make land before the test reads what Slack saw. */
async function quiet(): Promise<void> {
  const settled = Promise.withResolvers<void>();
  setTimeout(settled.resolve, 1_500);
  await settled.promise;
}

describe('Slack’s Agents & AI Apps surface (A8)', () => {
  it('makes no assistant call with the toggle off or the scope missing, and answers a direct message in a thread as before', async () => {
    const { maya, theo, email, signingSecret } = await setUp();
    const seen = slackApi({ email, granted: VIEW_SCOPES });
    await install(theo);
    await teamModel('waiting', []);
    await deliver(signingSecret, 'Ev1', assistantEvent('assistant_thread_started', '400.1', 'C0KITCHEN'));
    await deliver(signingSecret, 'Ev2', dm('400.2', 'anything waiting on me?', { thread_ts: '400.1' }));
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 10_000 });
    expect(seen.posts[0]).toMatchObject({ channel: 'D0MAYA', text: 'Nothing is waiting on you in GitSpace.', threadTs: '400.1' });
    await quiet();
    expect(seen.assistant).toEqual([]);
    expect(await (await assistantThread(env, mayaThread(maya, '400.1'))).slackView(maya)).toBeNull();

    // On, but the install lacks assistant:write: still nothing.
    const lacking = slackApi({ email, granted: ALL_SCOPES });
    await install(theo);
    await vault().setSlackAssistantView(theo, { enabled: true });
    await deliver(signingSecret, 'Ev3', assistantEvent('assistant_thread_started', '401.1', 'C0KITCHEN'));
    await deliver(signingSecret, 'Ev4', dm('401.2', 'anything waiting on me?', { thread_ts: '401.1' }));
    await vi.waitFor(() => expect(lacking.posts).toHaveLength(1), { timeout: 10_000 });
    await quiet();
    expect(lacking.assistant).toEqual([]);
  });

  it('gives an opened thread three starter prompts, takes its channel’s one project as the subject, shows a status while answering, and titles it once', async () => {
    const { maya, theo, email, signingSecret } = await setUp();
    const seen = slackApi({ email, granted: VIEW_SCOPES });
    await vault().setSlackAssistantView(theo, { enabled: true });
    await install(theo);
    const rye = await project(maya, 'Rye Oven');
    await runInDurableObject(vault(), (_instance, state) => {
      state.storage.sql.exec("INSERT INTO slack_channels(channel_id, name, projects_json, kinds_json, added_by, added_at) VALUES ('C0KITCHEN', 'kitchen-dev', ?, '[\"phase\"]', ?, ?)", JSON.stringify([rye.projectId]), theo, Date.now());
    });
    const thread = await threadObject(mayaThread(maya, '410.1'));

    await deliver(signingSecret, 'Ev1', assistantEvent('assistant_thread_started', '410.1'));
    await vi.waitFor(async () => expect(await thread.slackView(maya)).toEqual({ contextChannel: null, titled: null }), { timeout: 10_000 });
    expect(seen.assistant.map((call) => call.method)).toEqual(['setSuggestedPrompts']);
    expect(seen.assistant[0]?.fields).toMatchObject({ channel_id: 'D0MAYA', thread_ts: '410.1' });
    expect(JSON.parse(seen.assistant[0]?.fields.prompts ?? '[]')).toEqual([
      { title: 'What is waiting on me?', message: 'What is waiting on me?' },
      { title: 'How are my workspaces going?', message: 'How are my workspaces going?' },
      { title: 'Where do my pull requests stand?', message: 'Where do my open pull requests stand, and which workspaces own them?' },
    ]);

    await deliver(signingSecret, 'Ev2', assistantEvent('assistant_thread_context_changed', '410.1', 'C0KITCHEN'));
    await vi.waitFor(async () => expect((await thread.slackView(maya))?.contextChannel).toBe('C0KITCHEN'), { timeout: 10_000 });
    expect(seen.assistant).toHaveLength(1);

    await teamModel('project', []);
    const question = `how is the bake for ${crypto.randomUUID()} going?`;
    await deliver(signingSecret, 'Ev3', dm('410.2', question, { thread_ts: '410.1' }));
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 10_000 });
    expect(seen.posts[0]).toMatchObject({ channel: 'D0MAYA', text: '*Rye Oven* has no workspaces.', threadTs: '410.1' });
    await vi.waitFor(() => expect(seen.assistant).toHaveLength(4), { timeout: 10_000 });
    expect(seen.assistant.slice(1).map((call) => [call.method, call.fields.status ?? call.fields.title])).toEqual([
      ['setStatus', 'is thinking…'], ['setStatus', ''], ['setTitle', 'Rye Oven'],
    ]);

    // A follow-up about the same subject keeps the title.
    await deliver(signingSecret, 'Ev4', dm('410.3', 'and now?', { thread_ts: '410.1' }));
    await vi.waitFor(() => expect(seen.posts).toHaveLength(2), { timeout: 10_000 });
    await vi.waitFor(() => expect(seen.assistant).toHaveLength(6), { timeout: 10_000 });
    expect(seen.assistant.slice(4).map((call) => call.method)).toEqual(['setStatus', 'setStatus']);

    // A reply in a direct-message thread the surface did not open is answered as before, with no assistant call.
    await deliver(signingSecret, 'Ev5', dm('420.2', 'anything waiting on me?', { thread_ts: '420.1' }));
    await vi.waitFor(() => expect(seen.posts).toHaveLength(3), { timeout: 10_000 });
    expect(seen.posts[2]).toMatchObject({ channel: 'D0MAYA', threadTs: '420.1' });
    expect(seen.assistant).toHaveLength(6);
    const stored = await runInDurableObject(thread, (_instance, state) => everything(state));
    expect(stored).toContain('C0KITCHEN');
    expect(stored).not.toContain(question);
  });

  it('asks for the surface in the manifest once turned on, flags the install for a reinstall, and a reinstall with its scope clears it', async () => {
    const { theo, email } = await setUp();
    slackApi({ email, granted: ALL_SCOPES });
    await install(theo);
    const ManifestSchema = z.object({
      features: z.object({ assistant_view: z.object({ assistant_description: z.string().min(1) }).optional() }),
      oauth_config: z.object({ scopes: z.object({ bot: z.array(z.string()) }) }),
      settings: z.object({ event_subscriptions: z.object({ bot_events: z.array(z.string()) }) }),
    });
    const off = await vault().slackState();
    const offManifest = ManifestSchema.parse(JSON.parse(off.manifest));
    expect(offManifest.features.assistant_view).toBeUndefined();
    expect(offManifest.oauth_config.scopes.bot).toEqual(ALL_SCOPES);
    expect(offManifest.settings.event_subscriptions.bot_events).toEqual(['app_mention', 'message.im', 'message.mpim', ...SLACK_CHANNEL_EVENTS]);
    expect(off.app).toMatchObject({ assistantView: false, installation: { update: null } });

    const on = await vault().setSlackAssistantView(theo, { enabled: true });
    const onManifest = ManifestSchema.parse(JSON.parse(on.manifest));
    expect(onManifest.features.assistant_view?.assistant_description).toContain('what you can see in GitSpace');
    expect(onManifest.oauth_config.scopes.bot).toEqual(VIEW_SCOPES);
    expect(onManifest.settings.event_subscriptions.bot_events).toEqual(['app_mention', 'message.im', 'message.mpim', ...SLACK_CHANNEL_EVENTS, ...SLACK_ASSISTANT_VIEW_EVENTS]);
    expect(JSON.parse(new URL(on.manifestUrl).searchParams.get('manifest_json') ?? '')).toEqual(JSON.parse(on.manifest));
    expect(on.app).toMatchObject({ assistantView: true, installation: { update: { scopes: ['assistant:write'], events: [...SLACK_ASSISTANT_VIEW_EVENTS] } } });
    expect((await vault().openAttention()).filter((row) => row.kind === 'slack-update').map((row) => row.kind === 'slack-update' ? row.slackUpdate : null)).toEqual([{ scopes: ['assistant:write'] }]);
    expect(new URL((await vault().startSlackInstall(theo)).url).searchParams.get('scope')?.split(',')).toEqual(VIEW_SCOPES);

    slackApi({ email, granted: VIEW_SCOPES });
    await install(theo);
    expect((await vault().slackState()).app?.installation?.update).toBeNull();
    expect((await vault().openAttention()).filter((row) => row.kind === 'slack-update')).toEqual([]);
    // Off again: the manifest drops the surface, and the scope the install holds asks for nothing.
    const again = await vault().setSlackAssistantView(theo, { enabled: false });
    expect(ManifestSchema.parse(JSON.parse(again.manifest)).features.assistant_view).toBeUndefined();
    expect(again.app?.installation?.update).toBeNull();
  });

  it('reacts with eyes while answering a channel mention, clears eyes, and adds white_check_mark when reactions:write is granted', async () => {
    const { theo, email, signingSecret } = await setUp();
    const seen = slackApi({ email, granted: ALL_SCOPES });
    await install(theo);
    await teamModel('waiting', []);
    await deliver(signingSecret, 'EvReact1', channelMention('100.1', 'what is waiting on me?'));
    await vi.waitFor(() => expect(seen.replies).toHaveLength(1), { timeout: 10_000 });
    await vi.waitFor(() => expect(seen.reactions).toHaveLength(3), { timeout: 5_000 });
    expect(seen.reactions).toEqual([
      { op: 'add', channel: 'C0KITCHEN', timestamp: '100.1', name: 'eyes' },
      { op: 'remove', channel: 'C0KITCHEN', timestamp: '100.1', name: 'eyes' },
      { op: 'add', channel: 'C0KITCHEN', timestamp: '100.1', name: 'white_check_mark' },
    ]);
  });
});
