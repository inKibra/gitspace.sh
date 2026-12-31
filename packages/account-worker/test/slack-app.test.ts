// The team's Slack bot (Teams step 13, K0, K1 and K2): its manifest, its credentials sealed in the vault, the one-time
// install state, the bot token the OAuth callback stores and disconnect revokes, the fixed posts channels receive, and
// its answers to a mention: who is asking, by email or by a link they confirmed, and only what they can see.
// Slack's Web API and the team's model are faked at the fetch boundary.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { auditEntry } from '@gitspace/protocol/audit';
import { cloudWorkspaceDefinitionSchema } from '@gitspace/protocol/project-authority';
import { threadObject } from './assistant-fixtures.js';
import { migrateSlackTables, slackManifest } from '../src/slack-app.js';
import { network } from './network.js';

const API = 'https://slack.com/api';
const CREDENTIALS = { clientId: '1234567890.9876543210', clientSecret: 'a1'.repeat(16), signingSecret: 'b2'.repeat(16) };
const BOT_TOKEN = 'xoxb-crumb-bot-token';
const CALLBACK = `${env.ACCOUNT_URL}/slack/oauth/callback`;
/** Every scope the manifest asks for, as an install from it grants them. */
const GRANTED = ['chat:write', 'reactions:write', 'channels:read', 'groups:read', 'app_mentions:read', 'users:read', 'users:read.email', 'channels:history', 'groups:history', 'im:history', 'mpim:history', 'mpim:read'];

const vault = () => env.CREDENTIALS.getByName(env.ACCOUNT_ID);

interface SlackSeen {
  exchanges: string[]; posts: Array<{ channel: string; text: string }>; attempts: number; revoked: string[];
  /** Answers only their asker sees (`chat.postEphemeral`), and the users the bot looked up. */
  replies: Array<{ channel: string; user: string; text: string }>; lookups: string[];
}
/** A Slack user as `users.info` describes them. */
interface SlackPerson { name: string; email: string; confirmed: boolean }

/** Slack's side: the code exchange answers only the app's Basic credentials, and the bot sees #kitchen-dev,
 * #ledger-dev and #kitchen-merges as a member and #lobby without being in it. `people`: the users `users.info` knows. */
function slackApi(postStatus = 200, people: Readonly<Record<string, SlackPerson>> = {}): SlackSeen {
  const seen: SlackSeen = { exchanges: [], posts: [], attempts: 0, revoked: [], replies: [], lookups: [] };
  const bearer = `Bearer ${BOT_TOKEN}`;
  network.use(
    http.post(`${API}/oauth.v2.access`, async ({ request }) => {
      if (request.headers.get('authorization') !== `Basic ${btoa(`${CREDENTIALS.clientId}:${CREDENTIALS.clientSecret}`)}`) return HttpResponse.json({ ok: false, error: 'invalid_client' });
      const form = await request.formData();
      expect(form.get('redirect_uri')).toBe(CALLBACK);
      seen.exchanges.push(String(form.get('code')));
      return HttpResponse.json({ ok: true, access_token: BOT_TOKEN, token_type: 'bot', app_id: 'A0CRUMB', team: { id: 'T0CRUMB', name: 'Crumb & Co' }, scope: GRANTED.join(','), bot_user_id: 'U0GITSPACE' });
    }),
    http.post(`${API}/conversations.list`, ({ request }) => {
      if (request.headers.get('authorization') !== bearer) return HttpResponse.json({ ok: false, error: 'invalid_auth' });
      return HttpResponse.json({ ok: true, channels: [
        { id: 'C0KITCHEN', name: 'kitchen-dev', is_member: true },
        { id: 'C0LEDGER', name: 'ledger-dev', is_member: true },
        { id: 'C0MERGES', name: 'kitchen-merges', is_member: true },
        { id: 'C0LOBBY', name: 'lobby', is_member: false },
      ], response_metadata: { next_cursor: '' } });
    }),
    http.post(`${API}/chat.postMessage`, async ({ request }) => {
      seen.attempts += 1;
      if (postStatus !== 200) return new HttpResponse('Slack is down', { status: postStatus });
      if (request.headers.get('authorization') !== bearer) return HttpResponse.json({ ok: false, error: 'invalid_auth' });
      const form = await request.formData();
      seen.posts.push({ channel: String(form.get('channel')), text: String(form.get('text')) });
      return HttpResponse.json({ ok: true });
    }),
    http.post(`${API}/auth.revoke`, ({ request }) => {
      seen.revoked.push(request.headers.get('authorization') ?? '');
      return HttpResponse.json({ ok: true, revoked: true });
    }),
    http.post(`${API}/chat.postEphemeral`, async ({ request }) => {
      if (request.headers.get('authorization') !== bearer) return HttpResponse.json({ ok: false, error: 'invalid_auth' });
      const form = await request.formData();
      seen.replies.push({ channel: String(form.get('channel')), user: String(form.get('user')), text: String(form.get('text')) });
      return HttpResponse.json({ ok: true, message_ts: '1.2' });
    }),
    http.post(`${API}/reactions.add`, () => HttpResponse.json({ ok: true })),
    http.post(`${API}/reactions.remove`, () => HttpResponse.json({ ok: true })),
    // The conversation an answer reads: no earlier messages.
    http.post(`${API}/conversations.info`, () => HttpResponse.json({ ok: true, channel: { id: 'C0KITCHEN', name: 'kitchen-dev' } })),
    http.post(`${API}/conversations.history`, () => HttpResponse.json({ ok: true, messages: [] })),
    http.post(`${API}/conversations.replies`, () => HttpResponse.json({ ok: true, messages: [] })),
    http.post(`${API}/users.info`, async ({ request }) => {
      if (request.headers.get('authorization') !== bearer) return HttpResponse.json({ ok: false, error: 'invalid_auth' });
      const id = String((await request.formData()).get('user'));
      seen.lookups.push(id);
      const person = people[id];
      if (!person) return HttpResponse.json({ ok: false, error: 'user_not_found' });
      return HttpResponse.json({ ok: true, user: { id, name: person.name, is_email_confirmed: person.confirmed, profile: { email: person.email, display_name: person.name } } });
    }),
  );
  return seen;
}

async function bootstrapVault(): Promise<void> {
  await vault().bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(41)) });
}

function callback(query: string): Promise<Response> {
  return SELF.fetch(`${CALLBACK}?${query}`, { redirect: 'manual' });
}
function outcome(response: Response): URLSearchParams {
  expect(response.status).toBe(303);
  return new URL(response.headers.get('location') ?? '').searchParams;
}

/** Saves the credentials and finishes Slack's install; returns the state the callback consumed. */
async function install(): Promise<string> {
  await bootstrapVault();
  await vault().setSlackCredentials('maya', CREDENTIALS);
  const state = new URL((await vault().startSlackInstall('maya')).url).searchParams.get('state') ?? '';
  expect(outcome(await callback(`code=slack-code&state=${state}`)).get('slack')).toBe('installed');
  return state;
}

/** Crumb and Ledger, in the account's project index. */
async function projects(): Promise<{ crumb: string; ledger: string }> {
  const ids = { crumb: `crumb-${crypto.randomUUID()}`, ledger: `ledger-${crypto.randomUUID()}` };
  for (const [id, name] of [[ids.crumb, 'Crumb'], [ids.ledger, 'Ledger']] as const) {
    const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${id}`);
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await authority.bootstrap({ id, name, baseBranch: 'main', repositoryReference: null, createdBy: 'machine' }));
  }
  return ids;
}

const phaseMove = (uid: string, projectId: string) => auditEntry(uid, Date.now(), {
  actor: 'maya', action: 'phase.move', subject: null, projectId, workspaceId: 'w-slot-holds', detail: { workspace: 'slot-holds', from: 'code', to: 'review' },
});

describe('the team Slack app (K0)', () => {
  it('generates a manifest naming this account’s OAuth callback, its events URL, the bot’s scopes and events, and the messages tab', async () => {
    const link = new URL((await vault().slackState()).manifestUrl);
    expect(link.origin + link.pathname).toBe('https://api.slack.com/apps');
    expect(link.searchParams.get('new_app')).toBe('1');
    const manifest = z.object({
      features: z.object({ bot_user: z.object({ display_name: z.string() }), app_home: z.object({ messages_tab_enabled: z.boolean(), home_tab_enabled: z.boolean() }) }),
      oauth_config: z.object({ redirect_urls: z.array(z.string()), scopes: z.object({ bot: z.array(z.string()) }) }),
      settings: z.object({ event_subscriptions: z.object({ request_url: z.string(), bot_events: z.array(z.string()) }) }),
    }).parse(JSON.parse(link.searchParams.get('manifest_json') ?? ''));
    expect(manifest.oauth_config.redirect_urls).toEqual([CALLBACK]);
    expect(manifest.oauth_config.scopes.bot).toEqual(GRANTED);
    expect(manifest.settings.event_subscriptions).toEqual({ request_url: `${env.ACCOUNT_URL}/slack/events`, bot_events: ['app_mention', 'message.im', 'message.mpim', 'message.channels', 'message.groups'] });
    expect(manifest.features.bot_user.display_name).toBe('GitSpace');
    expect(manifest.features.app_home).toMatchObject({ messages_tab_enabled: true, home_tab_enabled: false });
    // The manifest to paste into an existing app is the same one.
    expect(JSON.parse((await vault().slackState()).manifest)).toEqual(JSON.parse(link.searchParams.get('manifest_json') ?? ''));
  });

  it('seals the credentials and the bot token, and never returns a secret', async () => {
    slackApi();
    await bootstrapVault();
    await runInDurableObject(vault(), async (instance) => {
      expect(() => instance.startSlackInstall('maya')).toThrow('Save the Slack app’s credentials first');
      await expect(instance.setSlackCredentials('maya', { ...CREDENTIALS, clientSecret: 'not-a-secret' })).rejects.toThrow('32 hexadecimal characters');
    });
    const saved = await vault().setSlackCredentials('maya', CREDENTIALS);
    expect(saved.app).toMatchObject({ clientId: CREDENTIALS.clientId, credentialsBy: 'maya', installation: null });
    await install();
    const state = await vault().slackState();
    expect(state.app?.installation).toMatchObject({ teamName: 'Crumb & Co', appId: 'A0CRUMB', installedBy: 'maya' });
    const shown = JSON.stringify(state);
    const stored = await runInDurableObject(vault(), (_instance, durable) => JSON.stringify(durable.storage.sql.exec('SELECT * FROM slack_app').toArray()));
    for (const secret of [CREDENTIALS.clientSecret, CREDENTIALS.signingSecret, BOT_TOKEN]) {
      expect(shown).not.toContain(secret);
      expect(stored).not.toContain(secret);
    }
    await runInDurableObject(vault(), async (instance) => {
      await expect(instance.setSlackCredentials('maya', CREDENTIALS)).rejects.toThrow('Disconnect the Slack app before replacing its credentials');
    });
  });

  it('accepts an install state once', async () => {
    const seen = slackApi();
    const state = await install();
    const again = outcome(await callback(`code=slack-code&state=${state}`));
    expect(again.get('slack')).toBe('error');
    expect(again.get('message')).toContain('expired or was already used');
    expect(outcome(await callback('code=slack-code&state=made-up')).get('slack')).toBe('error');
    expect(seen.exchanges).toEqual(['slack-code']);
  });

  it('revokes the bot token on disconnect and forgets the app and its channels', async () => {
    const seen = slackApi();
    const ids = await projects();
    await install();
    await vault().setSlackChannel('maya', { channel: '#kitchen-dev', projectIds: [ids.crumb], kinds: ['phase'] });
    const after = await vault().disconnectSlack();
    expect(seen.revoked).toEqual([`Bearer ${BOT_TOKEN}`]);
    expect(after.app).toBeNull();
    expect(after.channels).toEqual([]);
  });
});

describe('Slack channels and posts (K1)', () => {
  it('posts a phase move in Crumb to #kitchen-dev only', async () => {
    const seen = slackApi();
    const ids = await projects();
    await install();
    await vault().setSlackChannel('maya', { channel: '#kitchen-dev', projectIds: [ids.crumb], kinds: ['phase'] });
    await vault().setSlackChannel('maya', { channel: 'ledger-dev', projectIds: [ids.ledger], kinds: ['phase'] });
    const listed = await vault().setSlackChannel('maya', { channel: 'kitchen-merges', projectIds: [ids.crumb], kinds: ['merged'] });
    expect(listed.channels.map((channel) => [channel.name, channel.kinds])).toEqual([['kitchen-dev', ['phase']], ['kitchen-merges', ['merged']], ['ledger-dev', ['phase']]]);
    expect(await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).append([phaseMove('move-1', ids.crumb)])).toBe(1);
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1));
    expect(seen.posts).toEqual([{ channel: 'C0KITCHEN', text: `*Crumb* · <${env.ACCOUNT_URL}/?project=${ids.crumb}&amp;workspace=w-slot-holds|slot-holds> moved into Review` }]);
    // The same post sent directly says how many channels took it: Ledger's and the merges channel did not.
    expect(await vault().slackPost({ kind: 'phase', projectId: ids.crumb, workspace: 'slot-holds', to: 'review' })).toBe(1);
  });

  it('posts a failed automation run once, when its Needs-you row opens', async () => {
    const seen = slackApi();
    const ids = await projects();
    await install();
    await vault().setSlackChannel('maya', { channel: 'kitchen-dev', projectIds: [ids.crumb], kinds: ['failed'] });
    const raise = () => vault().raiseAttention({
      kind: 'automation', projectId: ids.crumb, subjectKey: `automation:${ids.crumb}:nightly`,
      automation: { automationId: 'nightly', name: 'Nightly <build>', runId: 'run-1', outcome: 'Failed: the agent said something', enabledBy: 'maya' },
      audience: { staff: true, leadsOf: ids.crumb, principals: [] },
    });
    await raise();
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1));
    await raise();
    // A post awaited after the second raise: the raise of an open row posted nothing before it.
    expect(await vault().slackPost({ kind: 'failed', projectId: ids.crumb, automation: 'marker' })).toBe(1);
    expect(seen.posts).toEqual([
      { channel: 'C0KITCHEN', text: '*Crumb* · automation “Nightly &lt;build&gt;” failed' },
      { channel: 'C0KITCHEN', text: '*Crumb* · automation “marker” failed' },
    ]);
  });

  it('refuses a channel GitSpace is not in, saying how to invite it', async () => {
    slackApi();
    const ids = await projects();
    await install();
    await runInDurableObject(vault(), async (instance) => {
      await expect(instance.setSlackChannel('maya', { channel: '#lobby', projectIds: [ids.crumb], kinds: ['phase'] })).rejects.toThrow('run /invite @GitSpace in #lobby');
      await expect(instance.setSlackChannel('maya', { channel: 'nowhere', projectIds: [ids.crumb], kinds: ['phase'] })).rejects.toThrow('GitSpace is not in #nowhere');
    });
    expect((await vault().slackState()).channels).toEqual([]);
  });

  it('keeps the audit row when Slack is down', async () => {
    const seen = slackApi(503);
    const ids = await projects();
    await install();
    await vault().setSlackChannel('maya', { channel: 'kitchen-dev', projectIds: [ids.crumb], kinds: ['phase'] });
    const log = env.AUDIT_LOG.getByName(env.ACCOUNT_ID);
    expect(await log.append([phaseMove('move-down', ids.crumb)])).toBe(1);
    await vi.waitFor(() => expect(seen.attempts).toBe(1));
    const page = await log.list({ filter: { projectId: ids.crumb }, scope: { kind: 'all' }, cursor: null, limit: 10 });
    expect(page.rows.map((row) => [row.uid, row.action])).toEqual([['move-down', 'phase.move']]);
  });
});

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/** A delivery to `/slack/events` signed as Slack signs it, with `secret` at `at` (seconds); `retry` marks Slack's retry. */
async function deliver(payload: unknown, options: { at?: number; secret?: string; retry?: boolean } = {}): Promise<Response> {
  const body = JSON.stringify(payload);
  const timestamp = String(options.at ?? Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey('raw', encoder.encode(options.secret ?? CREDENTIALS.signingSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = `v0=${hex(await crypto.subtle.sign('HMAC', key, encoder.encode(`v0:${timestamp}:${body}`)))}`;
  return SELF.fetch(`${env.ACCOUNT_URL}/slack/events`, { method: 'POST', body, headers: {
    'content-type': 'application/json', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature, ...(options.retry ? { 'x-slack-retry-num': '1' } : {}),
  } });
}
let delivered = 0;
/** `user` mentions @GitSpace in #kitchen-dev, in message `ts` (a new one each time when not given), under `threadTs` when
 * given; the event's id is `eventId`, else one for the message. */
const mention = (user: string, text: string, options: { at?: number; secret?: string; retry?: boolean; ts?: string; threadTs?: string; eventId?: string } = {}) => {
  const ts = options.ts ?? `1764590000.${String(++delivered).padStart(6, '0')}`;
  return deliver({ type: 'event_callback', team_id: 'T0CRUMB', event_id: options.eventId ?? `Ev${ts}`, event: {
    type: 'app_mention', user, channel: 'C0KITCHEN', text: `<@U0GITSPACE> ${text}`, ts, ...(options.threadTs === undefined ? {} : { thread_ts: options.threadTs }),
  } }, options);
};

const DecisionSchema = z.object({ questions: z.record(z.string(), z.object({ criteria: z.record(z.string(), z.unknown()) })) });
/** The decision a model request carries, wherever its text sits in the request. */
function decisionIn(value: unknown): z.infer<typeof DecisionSchema> | null {
  if (typeof value === 'string') {
    if (!value.includes('"questions"')) return null;
    try {
      const parsed = DecisionSchema.safeParse(JSON.parse(value));
      return parsed.success ? parsed.data : null;
    } catch { return null; }
  }
  const values = Array.isArray(value) ? value : value !== null && typeof value === 'object' ? Object.values(value) : [];
  for (const item of values) {
    const found = decisionIn(item);
    if (found) return found;
  }
  return null;
}

/** The team's model (the Default profile's OpenAI key; the Decisions service falls back to its fast role): every
 * decision answers `intent` with `choice` and every other question with none. Every request body is kept. */
async function teamModel(choice: string): Promise<string[]> {
  const bodies: string[] = [];
  network.use(
    http.get('https://pi.dev/*', () => new HttpResponse(null, { status: 404 })),
    http.get('https://api.openai.com/*', () => HttpResponse.json({ data: [] })),
    http.post('https://api.openai.com/*', async ({ request }) => {
      const body = await request.text();
      bodies.push(body);
      const asked = decisionIn(JSON.parse(body));
      if (!asked) return HttpResponse.json({ error: { message: 'No decision in the request' } }, { status: 400 });
      const text = JSON.stringify(Object.fromEntries(Object.entries(asked.questions).map(([id, question]) => {
        const pick = id === 'intent' ? choice : 'none';
        return [id, { choice: pick, probabilities: Object.fromEntries(Object.keys(question.criteria).map((label) => [label, label === pick ? 1 : 0])), confidence: 0.9 }];
      })));
      const events = [
        { type: 'response.created', response: { id: 'resp', status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg', role: 'assistant', status: 'in_progress', content: [] } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg', delta: text },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] } },
        { type: 'response.completed', response: { id: 'resp', status: 'completed', output: [], usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } } },
      ];
      return new HttpResponse(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    }),
  );
  await vault().ensureInference();
  await vault().putBrowserApiKey('default', 'openai', ['sk', 'team', crypto.randomUUID()].join('-'));
  return bodies;
}

/** Maya, a Member who leads Crumb and is not in Ledger, with her email; each project has one workspace with a question
 * waiting in it. */
async function crumbAndLedger(): Promise<{ maya: string; email: string; ids: { crumb: string; ledger: string } }> {
  const ids = await projects();
  const maya = `p-maya-${crypto.randomUUID()}`;
  const email = `maya-${crypto.randomUUID()}@crumb.example`;
  await runInDurableObject(vault(), (_instance, state) => {
    state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status, email) VALUES (?, 'person', 'Maya', ?, 'member', 'active', ?)", maya, Date.now(), email);
  });
  const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
  await index.putProjectMember({ projectId: ids.crumb, principalId: maya, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  const working = { primaryColor: 'green' as const, agents: { green: 1, blue: 0, orange: 0, red: 0 }, machines: { attached: 0, online: 0, ready: 0 }, sync: { conflicts: 0, problems: 0 } };
  for (const [projectId, name, title] of [[ids.crumb, 'slot-holds', 'Hold slots for a day?'], [ids.ledger, 'ledger-close', 'Close the books early?']] as const) {
    const publication = await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).directoryPublication();
    if (!publication) throw new Error('The project published no directory entry');
    const at = new Date().toISOString();
    const workspace = cloudWorkspaceDefinitionSchema.parse({
      id: `w-${name}-${crypto.randomUUID()}`, projectId, kind: 'worktree', name, branch: name, phase: 'code', sourceKind: 'base', sourceRef: 'main', lifecycle: 'active',
      goalId: null, revision: 1, archivedAt: null, createdAt: at, updatedAt: at,
    });
    await index.publishDirectory({ ...publication, cursor: publication.cursor + 1, workspaces: [workspace] });
    await index.setWorkspaceStatus({ projectId, workspaceId: workspace.id, status: working, lastReply: null, cursor: 1, waiting: { items: [
      { kind: 'ask', key: `q-${name}`, since: new Date().toISOString(), title, characters: title.length, conversation: { id: '1', agent: null }, choices: [] },
    ], more: 0 } });
  }
  return { maya, email, ids };
}

/** The one-time link token an answer to an unknown Slack user carries. */
function linkToken(text: string): string {
  const url = /<([^|>]+)\|Link your Slack account>/u.exec(text)?.[1];
  if (url === undefined) throw new Error(`No link in ${text}`);
  return new URL(url.replaceAll('&amp;', '&')).searchParams.get('slack-link') ?? '';
}
const STRANGER: SlackPerson = { name: 'sam', email: 'sam@elsewhere.example', confirmed: true };

describe('@GitSpace answers (K2)', () => {
  it('answers Slack’s URL check and refuses a delivery with a bad signature', async () => {
    const seen = slackApi();
    await install();
    const check = await deliver({ type: 'url_verification', challenge: 'challenge-from-slack' });
    expect(check.status).toBe(200);
    expect(await check.json()).toEqual({ challenge: 'challenge-from-slack' });
    const forged = await mention('U0SAM', 'what is waiting on me?', { secret: 'c3'.repeat(16) });
    expect(forged.status).toBe(401);
    expect(await forged.text()).toBe('Slack delivery signature rejected');
    expect(seen.lookups).toEqual([]);
    expect(seen.replies).toEqual([]);
  });

  it('refuses a signed delivery replayed more than 5 minutes later', async () => {
    const seen = slackApi(200, { U0SAM: STRANGER });
    await install();
    const replayed = await mention('U0SAM', 'what is waiting on me?', { at: Math.floor(Date.now() / 1000) - 301 });
    expect(replayed.status).toBe(401);
    expect(await replayed.text()).toBe('Slack delivery is more than 5 minutes old');
    // The same mention sent now is answered.
    expect((await mention('U0SAM', 'what is waiting on me?')).status).toBe(200);
    await vi.waitFor(() => expect(seen.posts).toHaveLength(2));
  });

  it('DMs a Slack user it cannot match with a connect link first, and posts a short note in the thread', async () => {
    const seen = slackApi(200, { U0SAM: STRANGER });
    await install();
    expect((await mention('U0SAM', 'what is waiting on me?', { ts: '200.1' })).status).toBe(200);
    await vi.waitFor(() => expect(seen.posts).toHaveLength(2));
    const dm = seen.posts.find((post) => post.channel === 'U0SAM');
    const channelPost = seen.posts.find((post) => post.channel === 'C0KITCHEN');
    expect(dm).toBeDefined();
    expect(dm?.text).toContain('GitSpace doesn\'t know who you are: no one on this team has the email sam@elsewhere.example.');
    expect(dm?.text).toContain(`or use GitSpace at <${env.ACCOUNT_URL}|`);
    expect(linkToken(dm?.text ?? '')).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(channelPost).toMatchObject({ channel: 'C0KITCHEN', text: 'I DM\'d <@U0SAM> a link to connect their Slack account to GitSpace so I can answer.' });
    // Slack's retry of the same event is acknowledged and not answered again.
    expect((await mention('U0SAM', 'what is waiting on me?', { ts: '200.1', retry: true })).status).toBe(200);
    expect((await mention('U0SAM', 'still there?')).status).toBe(200);
    await vi.waitFor(() => expect(seen.posts).toHaveLength(4));
    expect(seen.posts.filter((post) => post.channel === 'U0SAM')).toHaveLength(2);
  });

  it('answers Maya, matched by her confirmed email, with her projects only', async () => {
    const { email } = await crumbAndLedger();
    const seen = slackApi(200, { U0MAYA: { name: 'maya', email: email.toUpperCase(), confirmed: true }, U0MAYA2: { name: 'maya2', email, confirmed: false } });
    await install();
    const bodies = await teamModel('overview');
    await mention('U0MAYA', 'what am I working on?');
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 10_000 });
    expect(seen.posts[0]?.text).toBe('Your projects:\n• *Crumb*: slot-holds (Work, working)');
    // The team's model read the question and Crumb's names, never Ledger's.
    expect(bodies.join('\n')).toContain('what am I working on?');
    expect(bodies.join('\n')).toContain('slot-holds');
    expect(bodies.join('\n')).not.toContain('Ledger');
    expect(bodies.join('\n')).not.toContain('ledger-close');

    await teamModel('waiting');
    await mention('U0MAYA', 'what is waiting on me?');
    await vi.waitFor(() => expect(seen.posts).toHaveLength(2), { timeout: 10_000 });
    expect(seen.replies[0]?.text).toBe('Waiting on you:\n• *Crumb* · slot-holds: question “Hold slots for a day?”');
    expect(seen.posts[1]?.text).toBe('I sent what is waiting on you privately above (DM me anytime for private conversations).');
    // An email Slack has not confirmed matches no one.
    await mention('U0MAYA2', 'what is waiting on me?');
    await vi.waitFor(() => expect(seen.posts).toHaveLength(4));
    const maya2Dm = seen.posts.find((post) => post.channel === 'U0MAYA2');
    expect(maya2Dm?.text).toContain('Slack shares no confirmed email of yours');
  });

  it('links a Slack user only when the person confirms, once, within 10 minutes, and the link answers with their view', async () => {
    const { maya } = await crumbAndLedger();
    const seen = slackApi(200, { U0SAM: STRANGER });
    await install();
    await mention('U0SAM', 'hello');
    await vi.waitFor(() => expect(seen.posts).toHaveLength(2));
    const dms = () => seen.posts.filter((post) => post.channel === 'U0SAM');
    const token = linkToken(dms()[0]?.text ?? '');
    // Opening the link shows who it names and links nothing.
    expect(await vault().slackLinkOffer(token)).toMatchObject({ slackUserId: 'U0SAM', slackName: 'sam', teamName: 'Crumb & Co' });
    expect(await vault().slackLinks(maya)).toEqual({ links: [] });
    await mention('U0SAM', 'hello again');
    await vi.waitFor(() => expect(seen.posts).toHaveLength(4));
    expect(dms()[1]?.text).toContain('GitSpace doesn\'t know who you are');

    expect((await vault().confirmSlackLink(maya, token)).links).toMatchObject([{ slackUserId: 'U0SAM', slackName: 'sam', teamName: 'Crumb & Co' }]);
    await runInDurableObject(vault(), async (instance) => {
      expect(() => instance.confirmSlackLink(maya, token)).toThrow('expired or was already used');
    });
    const audit = await runInDurableObject(vault(), (_instance, state) => state.storage.sql.exec<{ kind: string; detail_json: string }>("SELECT kind, detail_json FROM account_audit WHERE kind LIKE 'slack.%'").toArray());
    expect(audit.map((row) => [row.kind, JSON.parse(row.detail_json)])).toEqual([['slack.link', { slackUserId: 'U0SAM', name: 'sam', team: 'Crumb & Co' }]]);

    const bodies = await teamModel('overview');
    await mention('U0SAM', 'how is everything going?');
    await vi.waitFor(() => expect(seen.posts).toHaveLength(5), { timeout: 10_000 });
    expect(seen.posts[4]?.text).toBe('Your projects:\n• *Crumb*: slot-holds (Work, working)');
    expect(bodies.join('\n')).not.toContain('Ledger');
  });

  it('refuses an expired link and a Slack user linked to someone else, and stops answering once unlinked', async () => {
    const { maya } = await crumbAndLedger();
    const seen = slackApi(200, { U0SAM: STRANGER });
    await install();
    await mention('U0SAM', 'hello');
    await vi.waitFor(() => expect(seen.posts).toHaveLength(2));
    const dms = () => seen.posts.filter((post) => post.channel === 'U0SAM');
    const stale = linkToken(dms()[0]?.text ?? '');
    await runInDurableObject(vault(), async (instance, state) => {
      state.storage.sql.exec('UPDATE slack_link_offers SET expires_at = ? WHERE token = ?', Date.now() - 1, stale);
      expect(() => instance.slackLinkOffer(stale)).toThrow('expired or was already used');
      expect(() => instance.confirmSlackLink(maya, stale)).toThrow('expired or was already used');
    });
    expect(await vault().slackLinks(maya)).toEqual({ links: [] });

    await mention('U0SAM', 'hello');
    await vi.waitFor(() => expect(seen.posts).toHaveLength(4));
    await vault().confirmSlackLink(maya, linkToken(dms()[1]?.text ?? ''));
    // Someone else cannot take the linked Slack user from Maya with a link of their own.
    const other = `p-theo-${crypto.randomUUID()}`;
    await runInDurableObject(vault(), (instance, state) => {
      state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status, email) VALUES (?, 'person', 'Theo', ?, 'member', 'active', NULL)", other, Date.now());
      state.storage.sql.exec("INSERT INTO slack_link_offers(token, team_id, slack_user_id, name, expires_at) VALUES ('theo-token', 'T0CRUMB', 'U0SAM', 'sam', ?)", Date.now() + 60_000);
      expect(() => instance.confirmSlackLink(other, 'theo-token')).toThrow('Slack user @sam is linked to someone else on this team; they must unlink it in GitSpace first');
    });

    expect(await vault().unlinkSlack(maya, 'U0SAM')).toEqual({ links: [] });
    await mention('U0SAM', 'what is waiting on me?');
    await vi.waitFor(() => expect(seen.posts).toHaveLength(6));
    expect(dms()[2]?.text).toContain('GitSpace doesn\'t know who you are');
    const audit = await runInDurableObject(vault(), (_instance, state) => state.storage.sql.exec<{ kind: string }>("SELECT kind FROM account_audit WHERE kind LIKE 'slack.%' ORDER BY rowid").toArray());
    expect(audit.map((row) => row.kind)).toEqual(['slack.link', 'slack.unlink']);
  });
  it('adds its tables and columns beside a vault that holds only the K0 Slack tables, keeping the app', async () => {
    await bootstrapVault();
    await runInDurableObject(vault(), (_instance, state) => {
      for (const table of ['slack_app', 'slack_users', 'slack_links', 'slack_link_offers', 'slack_seen', 'slack_action_confirmations']) state.storage.sql.exec(`DROP TABLE IF EXISTS ${table}`);
      state.storage.sql.exec(`CREATE TABLE slack_app (
        id INTEGER PRIMARY KEY CHECK (id = 1), client_id TEXT NOT NULL, sealed_json TEXT NOT NULL, revision INTEGER NOT NULL,
        credentials_by TEXT NOT NULL, credentials_at INTEGER NOT NULL, app_id TEXT, team_id TEXT, team_name TEXT, installed_by TEXT, installed_at INTEGER
      )`);
      state.storage.sql.exec("INSERT INTO slack_app(id, client_id, sealed_json, revision, credentials_by, credentials_at, team_id) VALUES (1, 'client', 'sealed', 2, 'maya', 1, 'T0CRUMB')");
      migrateSlackTables(state.storage.sql);
      migrateSlackTables(state.storage.sql);
      const tables = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'slack_%' ORDER BY name").toArray().map((row) => row.name);
      expect(tables).toEqual(['slack_action_confirmations', 'slack_app', 'slack_channels', 'slack_link_offers', 'slack_links', 'slack_pulse_queue', 'slack_pulse_state', 'slack_seen', 'slack_states', 'slack_thread_notices', 'slack_thread_subscriptions', 'slack_users']);
      expect(state.storage.sql.exec('SELECT client_id, team_id, scopes_json, bot_user_id, assistant_view FROM slack_app').toArray()).toEqual([{ client_id: 'client', team_id: 'T0CRUMB', scopes_json: null, bot_user_id: null, assistant_view: 0 }]);
    });
  });

  it('keeps Slack manifest descriptions within Slack’s 140-character limit', () => {
    const manifest = slackManifest('https://work.example.dev', true);
    expect(manifest.display_information.description.length).toBeLessThanOrEqual(140);
    expect((manifest.features as { assistant_view?: { assistant_description: string } }).assistant_view?.assistant_description.length).toBeLessThanOrEqual(140);
  });

  it('finds bot channels via users.conversations even when conversations.list does not return them', async () => {
    const seen = slackApi(200);
    network.use(
      http.post(`${API}/users.conversations`, () => HttpResponse.json({ ok: true, channels: [{ id: 'C0DEEP', name: 'crumb-core' }], response_metadata: { next_cursor: '' } })),
      http.post(`${API}/conversations.list`, () => HttpResponse.json({ ok: true, channels: [], response_metadata: { next_cursor: '' } })),
    );
    const ids = await projects();
    await install();
    const state = await vault().setSlackChannel(env.ACCOUNT_ID, { channel: '#crumb-core', projectIds: [ids.crumb], kinds: ['phase'] });
    expect(state.channels).toEqual([expect.objectContaining({ channelId: 'C0DEEP', name: 'crumb-core', projectIds: [ids.crumb], kinds: ['phase'] })]);
    await vault().slackPost({ kind: 'phase', projectId: ids.crumb, workspace: 'PR #42', workspaceId: 'w-42', to: 'review' });
    expect(seen.posts).toEqual([{ channel: 'C0DEEP', text: `*Crumb* · <${env.ACCOUNT_URL}/?project=${ids.crumb}&amp;workspace=w-42|PR #42> moved into Review` }]);
  });

  it('posts workspace updates with channel descriptions, disambiguates multiple channels, supports threadTs, and rate-limits', async () => {
    const posted: Array<{ channel: string; text: string; threadTs: string | null }> = [];
    slackApi(200);
    network.use(
      http.post(`${API}/users.conversations`, () => HttpResponse.json({
        ok: true,
        channels: [{ id: 'C0ENG', name: 'eng-v6' }, { id: 'C0REL', name: 'v6-releases' }],
        response_metadata: { next_cursor: '' },
      })),
      http.post(`${API}/chat.postMessage`, async ({ request }) => {
        const form = await request.formData();
        posted.push({ channel: String(form.get('channel')), text: String(form.get('text')), threadTs: form.get('thread_ts') === null ? null : String(form.get('thread_ts')) });
        return HttpResponse.json({ ok: true, ts: `1700000000.00${posted.length}` });
      }),
    );
    const ids = await projects();
    await install();
    // No channels opted into updates yet
    const none = await vault().slackPostUpdate({ projectId: ids.crumb, workspaceId: 'w-1', workspaceName: 'PR #1', text: 'Ready' });
    expect(none.status).toBe('none');

    // One opted-in channel with description: omitting channel posts directly
    await vault().setSlackChannel(env.ACCOUNT_ID, { channel: 'eng-v6', projectIds: [ids.crumb], kinds: ['phase', 'updates'], description: 'PR review guides and dev notes' });
    const single = await vault().slackPostUpdate({ projectId: ids.crumb, workspaceId: 'w-1', workspaceName: 'PR #1', text: 'Review guide ready.' });
    expect(single.status).toBe('posted');
    expect(posted).toEqual([{ channel: 'C0ENG', threadTs: null, text: `*Crumb* · <${env.ACCOUNT_URL}/?project=${ids.crumb}&amp;workspace=w-1|PR #1>\nReview guide ready.` }]);

    // Add a second opted-in channel: omitting channel returns ambiguous with both descriptions
    await vault().setSlackChannel(env.ACCOUNT_ID, { channel: 'v6-releases', projectIds: [ids.crumb], kinds: ['updates'], description: 'Deploy announcements only' });
    const ambig = await vault().slackPostUpdate({ projectId: ids.crumb, workspaceId: 'w-1', workspaceName: 'PR #1', text: 'Shipped!' });
    expect(ambig.status).toBe('ambiguous');
    expect(ambig.channels).toEqual([
      { channelId: 'C0ENG', name: 'eng-v6', description: 'PR review guides and dev notes' },
      { channelId: 'C0REL', name: 'v6-releases', description: 'Deploy announcements only' },
    ]);
    expect(ambig.message).toContain('#eng-v6 (PR review guides and dev notes)');
    expect(ambig.message).toContain('#v6-releases (Deploy announcements only)');

    // Picking a specific channel + threadTs posts there cleanly
    const targeted = await vault().slackPostUpdate({ projectId: ids.crumb, workspaceId: 'w-1', workspaceName: 'PR #1', channel: '#v6-releases', threadTs: '1700000000.001', text: 'Rollout green.' });
    expect(targeted.status).toBe('posted');
    expect(posted[1]).toMatchObject({ channel: 'C0REL', threadTs: '1700000000.001' });

    // Unknown/unsubscribed channel is refused with allowed list
    const refused = await vault().slackPostUpdate({ projectId: ids.crumb, workspaceId: 'w-1', workspaceName: 'PR #1', channel: 'random', text: 'Hi' });
    expect(refused.status).toBe('not_allowed');

    // Rate limit: 3 more posts hit 5 total, 6th is rate_limited
    for (let i = 0; i < 3; i++) {
      const ok = await vault().slackPostUpdate({ projectId: ids.crumb, workspaceId: 'w-1', workspaceName: 'PR #1', channel: 'eng-v6', text: `Update ${i}` });
      expect(ok.status).toBe('posted');
    }
    const limited = await vault().slackPostUpdate({ projectId: ids.crumb, workspaceId: 'w-1', workspaceName: 'PR #1', channel: 'eng-v6', text: 'Too many' });
    expect(limited.status).toBe('rate_limited');
  });

  it('replies in the thread that asked the workspace for work when no threadTs is given', async () => {
    const posted: Array<{ channel: string; threadTs: string | null }> = [];
    slackApi(200);
    network.use(
      http.post(`${API}/users.conversations`, () => HttpResponse.json({
        ok: true,
        channels: [{ id: 'C0ENG', name: 'eng-v6' }, { id: 'C0REL', name: 'v6-releases' }],
        response_metadata: { next_cursor: '' },
      })),
      http.post(`${API}/chat.postMessage`, async ({ request }) => {
        const form = await request.formData();
        posted.push({ channel: String(form.get('channel')), threadTs: form.get('thread_ts') === null ? null : String(form.get('thread_ts')) });
        return HttpResponse.json({ ok: true, ts: `1700000001.00${posted.length}` });
      }),
    );
    const ids = await projects();
    await install();
    await vault().setSlackChannel(env.ACCOUNT_ID, { channel: 'eng-v6', projectIds: [ids.crumb], kinds: ['updates'] });
    await vault().setSlackChannel(env.ACCOUNT_ID, { channel: 'v6-releases', projectIds: [ids.crumb], kinds: ['updates'] });
    const post = (workspaceId: string, extra: { channel?: string; threadTs?: string } = {}) =>
      vault().slackPostUpdate({ projectId: ids.crumb, workspaceId, workspaceName: 'Desk', text: 'Done.', channel: 'eng-v6', ...extra });

    // Nobody asked from Slack: the main timeline, as before.
    expect((await post('w-desk')).posted).toEqual([{ channelId: 'C0ENG', channel: 'eng-v6', ts: '1700000001.001' }]);

    // Two threads in #eng-v6 asked w-desk; the later one gets the reply.
    await vault().slackSubscribeThread({ channelId: 'C0ENG', threadTs: '1700000000.100', projectId: ids.crumb, workspaceIds: ['w-desk'] });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await vault().slackSubscribeThread({ channelId: 'C0ENG', threadTs: '1700000000.200', projectId: ids.crumb, workspaceIds: ['w-desk'] });
    expect((await post('w-desk')).posted).toEqual([{ channelId: 'C0ENG', channel: 'eng-v6', ts: '1700000001.002', threadTs: '1700000000.200' }]);

    // A threadTs the agent passes wins; another channel and another workspace are not moved.
    await post('w-desk', { threadTs: '1700000000.900' });
    await post('w-desk', { channel: 'v6-releases' });
    await post('w-other');
    expect(posted.slice(2)).toEqual([
      { channel: 'C0ENG', threadTs: '1700000000.900' },
      { channel: 'C0REL', threadTs: null },
      { channel: 'C0ENG', threadTs: null },
    ]);
  });

  it('persists and clears an explicit Slack assistant model override', async () => {
    slackApi(200);
    await install();
    const chosen = async () => (await vault().teamInference()).assistant.model;
    expect(await chosen()).toBeNull();
    const set = await vault().setSlackAssistantModel({ model: 'google-vertex/gemini-4-neon:medium' });
    expect(set.app?.assistantModel).toBe('google-vertex/gemini-4-neon:medium');
    expect(await chosen()).toBe('google-vertex/gemini-4-neon:medium');
    // Chosen on the Inference page, a former release finds it in the Slack app's row by the company's name.
    await vault().setAssistantInference({ profileId: null, model: 'claude-subscription/claude-haiku-4-5' });
    expect((await vault().slackState()).app?.assistantModel).toBe('anthropic/claude-haiku-4-5');
    const cleared = await vault().setSlackAssistantModel({ model: null });
    expect(cleared.app?.assistantModel).toBeUndefined();
    expect(await chosen()).toBeNull();
  });
});

/** Maya, a Member of Crumb and Ledger, matched by her confirmed email as U0MAYA, and the worktrees each project
 * publishes (in this order), by name. */
async function mayaIn(names: { crumb: readonly string[]; ledger: readonly string[] }): Promise<{ maya: string; ids: { crumb: string; ledger: string }; crumb: Map<string, string>; ledger: Map<string, string>; seen: SlackSeen }> {
  const ids = await projects();
  const maya = `p-maya-${crypto.randomUUID()}`;
  const email = `maya-${crypto.randomUUID()}@crumb.example`;
  await runInDurableObject(vault(), (_instance, state) => {
    state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status, email) VALUES (?, 'person', 'Maya', ?, 'member', 'active', ?)", maya, Date.now(), email);
  });
  const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
  const published = new Map<string, Map<string, string>>();
  for (const projectId of [ids.crumb, ids.ledger]) {
    await index.putProjectMember({ projectId, principalId: maya, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    const publication = await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).directoryPublication();
    if (!publication) throw new Error('The project published no directory entry');
    const at = new Date().toISOString();
    const workspaces = (projectId === ids.crumb ? names.crumb : names.ledger).map((name) => cloudWorkspaceDefinitionSchema.parse({
      id: `w-${name}-${crypto.randomUUID()}`, projectId, kind: 'worktree', name, branch: name, phase: 'code', sourceKind: 'base', sourceRef: 'main', lifecycle: 'active',
      goalId: null, revision: 1, archivedAt: null, createdAt: at, updatedAt: at,
    }));
    await index.publishDirectory({ ...publication, cursor: publication.cursor + 1, workspaces });
    published.set(projectId, new Map(workspaces.map((workspace) => [workspace.name, workspace.id])));
  }
  const seen = slackApi(200, { U0MAYA: { name: 'maya', email, confirmed: true } });
  await install();
  return { maya, ids, crumb: published.get(ids.crumb) ?? new Map(), ledger: published.get(ids.ledger) ?? new Map(), seen };
}

/** The workspaces one model request offered, in order. */
function offeredWorkspaces(body: string): unknown[] {
  return Object.values(decisionIn(JSON.parse(body))?.questions.workspace?.criteria ?? {});
}

describe('@GitSpace finds what a question is about (A2)', () => {
  const ovens = Array.from({ length: 45 }, (_, index) => `ws-${index + 1}`);

  it('names a workspace beyond the 40th exactly with no model request, and an empty question makes none', async () => {
    const { seen } = await mayaIn({ crumb: ovens, ledger: [] });
    const bodies = await teamModel('overview');
    await mention('U0MAYA', 'WS 45', { ts: '100.1' });
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 10_000 });
    expect(seen.posts[0]?.text).toBe('*Crumb* · ws-45: Work, nothing has run yet');
    await mention('U0MAYA', '', { ts: '100.2' });
    await vi.waitFor(() => expect(seen.posts).toHaveLength(2), { timeout: 10_000 });
    expect(seen.replies[0]?.text).toBe('Nothing is waiting on you in GitSpace.');
    expect(seen.posts[1]?.text).toBe('I sent what is waiting on you privately above (DM me anytime for private conversations).');
    expect(bodies).toEqual([]);
  });

  it('offers the workspaces the asker holds first, even when they are later in directory order', async () => {
    const { maya, crumb, seen } = await mayaIn({ crumb: ovens, ledger: [] });
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).claimHandle({ workspaceId: crumb.get('ws-45') ?? '', principalId: maya, via: 'claim' });
    const bodies = await teamModel('workspace');
    await mention('U0MAYA', 'anything new with the oven timer?', { ts: '100.1' });
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 10_000 });
    expect(bodies).toHaveLength(1);
    const offer = offeredWorkspaces(bodies[0] ?? '{}');
    expect(offer.slice(0, 2)).toEqual(['Workspace ws-45 in project Crumb', 'Workspace ws-1 in project Crumb']);
    expect(offer).toHaveLength(41);
  });

  it('resolves a name two projects share by the one the asker holds, then the channel’s project, then the model', async () => {
    const { maya, ids, ledger, seen } = await mayaIn({ crumb: ['oven'], ledger: ['oven'] });
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    await index.claimHandle({ workspaceId: ledger.get('oven') ?? '', principalId: maya, via: 'claim' });
    const bodies = await teamModel('workspace');
    await mention('U0MAYA', 'oven', { ts: '100.1' });
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 10_000 });
    expect(seen.posts[0]?.text).toBe('*Ledger* · oven: Work, nothing has run yet');

    await index.releaseHandle({ workspaceId: ledger.get('oven') ?? '', principalId: maya });
    await vault().setSlackChannel('maya', { channel: 'kitchen-dev', projectIds: [ids.crumb], kinds: ['phase'] });
    await mention('U0MAYA', 'oven', { ts: '100.2' });
    await vi.waitFor(() => expect(seen.posts).toHaveLength(2), { timeout: 10_000 });
    expect(seen.posts[1]?.text).toBe('*Crumb* · oven: Work, nothing has run yet');
    expect(bodies).toEqual([]);

    await vault().setSlackChannel('maya', { channel: 'kitchen-dev', projectIds: [ids.crumb, ids.ledger], kinds: ['phase'] });
    await mention('U0MAYA', 'oven', { ts: '100.3' });
    await vi.waitFor(() => expect(seen.posts).toHaveLength(3), { timeout: 10_000 });
    expect(bodies).toHaveLength(1);
    expect(offeredWorkspaces(bodies[0] ?? '{}')).toEqual(['Workspace oven in project Crumb', 'Workspace oven in project Ledger', 'None of the offered workspaces.']);
  });

  it('takes the subject of a channel that posts one project, and none from a channel that posts two', async () => {
    const { ids, seen } = await mayaIn({ crumb: ['oven'], ledger: ['ledger-close'] });
    await vault().setSlackChannel('maya', { channel: 'kitchen-dev', projectIds: [ids.crumb], kinds: ['phase'] });
    await teamModel('project');
    await mention('U0MAYA', 'how is the project going?', { ts: '100.1' });
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 10_000 });
    expect(seen.posts[0]?.text).toBe('• *Crumb* · oven: Work, nothing has run yet');

    await vault().setSlackChannel('maya', { channel: 'kitchen-dev', projectIds: [ids.crumb, ids.ledger], kinds: ['phase'] });
    await mention('U0MAYA', 'how is the project going?', { ts: '100.2' });
    await vi.waitFor(() => expect(seen.posts).toHaveLength(2), { timeout: 10_000 });
    expect(seen.posts[1]?.text).toBe('Your projects:\n• *Crumb*: oven (Work, nothing has run yet)\n• *Ledger*: ledger-close (Work, nothing has run yet)');
  });

  it('keeps a thread’s subject for its follow-ups over the channel’s project, and stores no question', async () => {
    const { maya, ids, seen } = await mayaIn({ crumb: ['oven'], ledger: ['ledger-close'] });
    await vault().setSlackChannel('maya', { channel: 'kitchen-dev', projectIds: [ids.crumb], kinds: ['phase'] });
    await mention('U0MAYA', 'ledger-close', { ts: '100.1' });
    await vi.waitFor(() => expect(seen.posts).toHaveLength(1), { timeout: 10_000 });
    expect(seen.posts[0]?.text).toBe('*Ledger* · ledger-close: Work, nothing has run yet');
    const bodies = await teamModel('workspace');
    await mention('U0MAYA', 'and how is it going now?', { ts: '100.2', threadTs: '100.1' });
    await vi.waitFor(() => expect(seen.posts).toHaveLength(2), { timeout: 10_000 });
    expect(seen.posts[1]?.text).toBe('*Ledger* · ledger-close: Work, nothing has run yet');
    expect(bodies).toHaveLength(1);
    // A new thread in the channel starts from the channel's project.
    await mention('U0MAYA', 'and how is it going now?', { ts: '100.3' });
    await vi.waitFor(() => expect(seen.posts).toHaveLength(3), { timeout: 10_000 });
    expect(seen.posts[2]?.text).toBe('• *Crumb* · oven: Work, nothing has run yet');

    const thread = await threadObject({ surface: 'slack', teamId: 'T0CRUMB', channelId: 'C0KITCHEN', threadTs: '100.1', principalId: maya });
    const stored = await runInDurableObject(thread, (_instance, state) => JSON.stringify(state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'assistant_%'").toArray()
      .map((table) => state.storage.sql.exec(`SELECT * FROM ${table.name}`).toArray())));
    expect(stored).toContain('ledger-close-');
    expect(stored).not.toContain('going now');
  });
});
