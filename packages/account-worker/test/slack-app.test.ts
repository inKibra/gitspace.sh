// The team's Slack bot (Teams step 13, K0 and K1): its manifest, its credentials sealed in the vault, the one-time
// install state, the bot token the OAuth callback stores and disconnect revokes, and the fixed posts channels receive.
// Slack's Web API is faked at the fetch boundary.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { auditEntry } from '@gitspace/protocol/audit';
import { network } from './network.js';

const API = 'https://slack.com/api';
const CREDENTIALS = { clientId: '1234567890.9876543210', clientSecret: 'a1'.repeat(16), signingSecret: 'b2'.repeat(16) };
const BOT_TOKEN = 'xoxb-crumb-bot-token';
const CALLBACK = `${env.ACCOUNT_URL}/slack/oauth/callback`;

const vault = () => env.CREDENTIALS.getByName(env.ACCOUNT_ID);

interface SlackSeen { exchanges: string[]; posts: Array<{ channel: string; text: string }>; attempts: number; revoked: string[] }

/** Slack's side: the code exchange answers only the app's Basic credentials, and the bot sees #kitchen-dev,
 * #ledger-dev and #kitchen-merges as a member and #lobby without being in it. */
function slackApi(postStatus = 200): SlackSeen {
  const seen: SlackSeen = { exchanges: [], posts: [], attempts: 0, revoked: [] };
  const bearer = (request: Request) => request.headers.get('authorization') === `Bearer ${BOT_TOKEN}`;
  network.use(
    http.post(`${API}/oauth.v2.access`, async ({ request }) => {
      if (request.headers.get('authorization') !== `Basic ${btoa(`${CREDENTIALS.clientId}:${CREDENTIALS.clientSecret}`)}`) return HttpResponse.json({ ok: false, error: 'invalid_client' });
      const form = await request.formData();
      expect(form.get('redirect_uri')).toBe(CALLBACK);
      seen.exchanges.push(String(form.get('code')));
      return HttpResponse.json({ ok: true, access_token: BOT_TOKEN, token_type: 'bot', app_id: 'A0CRUMB', team: { id: 'T0CRUMB', name: 'Crumb & Co' } });
    }),
    http.post(`${API}/conversations.list`, ({ request }) => {
      if (!bearer(request)) return HttpResponse.json({ ok: false, error: 'invalid_auth' });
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
      if (!bearer(request)) return HttpResponse.json({ ok: false, error: 'invalid_auth' });
      const form = await request.formData();
      seen.posts.push({ channel: String(form.get('channel')), text: String(form.get('text')) });
      return HttpResponse.json({ ok: true });
    }),
    http.post(`${API}/auth.revoke`, ({ request }) => {
      seen.revoked.push(request.headers.get('authorization') ?? '');
      return HttpResponse.json({ ok: true, revoked: true });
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
  it('generates a manifest naming this account’s OAuth callback and the bot’s scopes', async () => {
    const link = new URL((await vault().slackState()).manifestUrl);
    expect(link.origin + link.pathname).toBe('https://api.slack.com/apps');
    expect(link.searchParams.get('new_app')).toBe('1');
    const manifest = z.object({
      features: z.object({ bot_user: z.object({ display_name: z.string() }) }),
      oauth_config: z.object({ redirect_urls: z.array(z.string()), scopes: z.object({ bot: z.array(z.string()) }) }),
    }).parse(JSON.parse(link.searchParams.get('manifest_json') ?? ''));
    expect(manifest.oauth_config.redirect_urls).toEqual([CALLBACK]);
    expect(manifest.oauth_config.scopes.bot).toEqual(['chat:write', 'channels:read', 'groups:read']);
    expect(manifest.features.bot_user.display_name).toBe('GitSpace');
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
    expect(seen.posts).toEqual([{ channel: 'C0KITCHEN', text: '*Crumb* · slot-holds moved into Review' }]);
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
