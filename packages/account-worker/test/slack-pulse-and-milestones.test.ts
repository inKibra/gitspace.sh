// Tests for Layer A (Slack thread subscriptions & milestone follow-ups) and Layer B/C
// (message.channels webhook settle queue + Slack -> Project Chatter + Ghost-backed threaded updates).
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { assistantInstructions } from '../src/assistant-agent.js';
import { processSlackPulse, PULSE_COOLDOWN_MS } from '../src/slack-pulse.js';
import { network } from './network.js';

const API = 'https://slack.com/api';
const CREDENTIALS = { clientId: '1234567890.9876543210', clientSecret: 'a1'.repeat(16), signingSecret: 'b2'.repeat(16) };
const BOT_TOKEN = 'xoxb-pulse-bot-token';
const ALL_SCOPES = ['chat:write', 'reactions:write', 'channels:read', 'groups:read', 'app_mentions:read', 'users:read', 'users:read.email', 'channels:history', 'groups:history', 'im:history', 'mpim:history', 'mpim:read'];
const vault = () => env.CREDENTIALS.getByName(env.ACCOUNT_ID);

async function installAndProject(input?: {
  replies?: Array<{ ts: string; user: string; text: string }>;
  decisionAnswers?: Array<Record<string, string>>;
}) {
  const posts: Array<{ channel: string; threadTs: string | null; text: string }> = [];
  let decisionIdx = 0;
  network.use(
    http.post(`${API}/oauth.v2.access`, () => HttpResponse.json({
      ok: true, access_token: BOT_TOKEN, token_type: 'bot', app_id: 'A0PULSE',
      team: { id: 'T0PULSE', name: 'Crumb & Co' }, scope: ALL_SCOPES.join(','), bot_user_id: 'U0GITSPACE',
    })),
    http.post(`${API}/users.conversations`, () => HttpResponse.json({
      ok: true,
      channels: [
        { id: 'C0ENG', name: 'eng-core', is_member: true },
        { id: 'C0QUIET', name: 'general-quiet', is_member: true },
      ],
      response_metadata: { next_cursor: '' },
    })),
    http.post(`${API}/conversations.info`, () => HttpResponse.json({ ok: true, channel: { id: 'C0ENG', name: 'eng-core' } })),
    http.post(`${API}/conversations.replies`, () => HttpResponse.json({ ok: true, messages: input?.replies ?? [] })),
    http.post(`${API}/conversations.history`, () => HttpResponse.json({ ok: true, messages: input?.replies ?? [] })),
    http.post(`${API}/chat.postMessage`, async ({ request }) => {
      const form = await request.formData();
      posts.push({
        channel: String(form.get('channel')),
        threadTs: form.get('thread_ts') === null ? null : String(form.get('thread_ts')),
        text: String(form.get('text')),
      });
      return HttpResponse.json({ ok: true, ts: `99.${posts.length}` });
    }),
    http.get('https://pi.dev/*', () => new HttpResponse(null, { status: 404 })),
    http.get('https://api.openai.com/*', () => HttpResponse.json({ data: [] })),
    http.post('https://api.openai.com/*', async ({ request }) => {
      const body = await request.text();
      const pick = input?.decisionAnswers?.[Math.min(decisionIdx, (input?.decisionAnswers?.length ?? 1) - 1)] ?? {};
      const findQuestions = (val: unknown): Record<string, { criteria: Record<string, unknown> }> | null => {
        if (typeof val === 'string') {
          if (!val.includes('"questions"')) return null;
          try { return (JSON.parse(val) as { questions?: Record<string, { criteria: Record<string, unknown> }> }).questions ?? null; } catch { return null; }
        }
        if (Array.isArray(val)) { for (const item of val) { const f = findQuestions(item); if (f) return f; } }
        else if (val && typeof val === 'object') { for (const item of Object.values(val)) { const f = findQuestions(item); if (f) return f; } }
        return null;
      };
      const qs = findQuestions(JSON.parse(body));
      if (qs) {
        decisionIdx++;
        const choices = Object.fromEntries(Object.entries(qs).map(([k, q]) => {
          const chosen = pick[k] ?? Object.keys(q.criteria)[0]!;
          return [k, { choice: chosen, probabilities: Object.fromEntries(Object.keys(q.criteria).map((label) => [label, label === chosen ? 1 : 0])), confidence: 0.95 }];
        }));
        const events = [
          { type: 'response.created', response: { id: 'resp', status: 'in_progress', output: [] } },
          { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg', role: 'assistant', status: 'in_progress', content: [] } },
          { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg', delta: JSON.stringify(choices) },
          { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(choices), annotations: [] }] } },
          { type: 'response.completed', response: { id: 'resp', status: 'completed', output: [], usage: { input_tokens: 50, output_tokens: 15, total_tokens: 65 } } },
        ];
        return new HttpResponse(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
      }
      return HttpResponse.json({ error: { message: 'unexpected model call' } }, { status: 400 });
    }),
  );

  await vault().bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(41)) });
  await vault().setSlackCredentials(env.ACCOUNT_ID, CREDENTIALS);
  const state = new URL((await vault().startSlackInstall(env.ACCOUNT_ID)).url).searchParams.get('state') ?? '';
  const cb = await SELF.fetch(`${env.ACCOUNT_URL}/slack/oauth/callback?code=c&state=${state}`, { redirect: 'manual' });
  expect(cb.status).toBe(303);

  const projectId = `proj-${crypto.randomUUID().slice(0, 8)}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name: 'Riverbend Bakery', repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  const active = await authority.setProjectLifecycle(created.revision, 'active');
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(active);
  return { projectId, posts };
}

describe('Slack Quick win, Layer A milestones, and Layer B/C pulse', () => {
  it('documents please-review -> workspace_create and ask_ghost in Slack channel instructions', () => {
    const prompt = assistantInstructions('slack', 'https://studio.crumbco.example', true);
    expect(prompt).toContain('ask_ghost');
    expect(prompt).toContain('gitspace_workspace_create');
    expect(prompt).toContain('<private>...</private>');
  });

  it('tells the assistant that a pull request is merged by its own workspace, archived ones included', () => {
    for (const surface of ['slack', 'mcp'] as const) {
      const prompt = assistantInstructions(surface);
      expect(prompt).toContain('Merging a pull request is its own workspace\'s work');
      expect(prompt).toContain('`includeArchived: true`');
    }
  });

  it('Layer A: delivers deduped milestone follow-ups (change-guide, phase, question, merged) only to subscribed threads', async () => {
    const { projectId, posts } = await installAndProject();
    await vault().slackSubscribeThread({
      channelId: 'C0ENG',
      threadTs: '1700000001.000100',
      projectId,
      workspaceIds: ['ws-859'],
      prNumbers: [859],
    });

    // 1. Review Guide published -> posted once; duplicate revision 1 is deduped.
    expect(await vault().slackNotifyThreadMilestone({
      kind: 'change-guide', projectId, workspaceId: 'ws-859', workspaceName: 'PR #859 review', revision: 1, title: 'ORD-15820 review fixes',
    })).toBe(1);
    expect(await vault().slackNotifyThreadMilestone({
      kind: 'change-guide', projectId, workspaceId: 'ws-859', workspaceName: 'PR #859 review', revision: 1, title: 'ORD-15820 review fixes',
    })).toBe(0);

    // 2. Phase moved to Review + blocking question + PR merged -> all posted in the exact subscribed thread.
    expect(await vault().slackNotifyThreadMilestone({
      kind: 'phase', projectId, workspaceId: 'ws-859', workspaceName: 'PR #859 review', to: 'review',
    })).toBe(1);
    expect(await vault().slackNotifyThreadMilestone({
      kind: 'question', projectId, workspaceId: 'ws-859', workspaceName: 'PR #859 review', itemId: 'ask-1', question: 'Should we keep the fallback?',
    })).toBe(1);
    expect(await vault().slackNotifyThreadMilestone({
      kind: 'merged', projectId, repository: 'crumbco/riverbend-bakery', number: 859,
    })).toBe(1);
    // Unsubscribed workspace posts nothing.
    expect(await vault().slackNotifyThreadMilestone({
      kind: 'phase', projectId, workspaceId: 'ws-other', workspaceName: 'Unrelated', to: 'review',
    })).toBe(0);

    expect(posts).toHaveLength(4);
    expect(posts.every((p) => p.channel === 'C0ENG' && p.threadTs === '1700000001.000100')).toBe(true);
    expect(posts[0]?.text).toContain('Review Guide is ready for');
    expect(posts[0]?.text).toContain('ORD-15820 review fixes');
    expect(posts[1]?.text).toContain('moved into *Review*');
    expect(posts[2]?.text).toContain('Should we keep the fallback?');
    expect(posts[3]?.text).toContain('crumbco/riverbend-bakery#859');
  });

  it('Layer A: rewrites the post of a question its agent replaced or withdrew, once, and leaves every other post', async () => {
    const { projectId, posts } = await installAndProject();
    const updates: Array<{ channel: string; ts: string; text: string }> = [];
    network.use(http.post(`${API}/chat.update`, async ({ request }) => {
      const form = await request.formData();
      updates.push({ channel: String(form.get('channel')), ts: String(form.get('ts')), text: String(form.get('text')) });
      return HttpResponse.json({ ok: true });
    }));
    await vault().slackSubscribeThread({ channelId: 'C0ENG', threadTs: '1700000001.000100', projectId, workspaceIds: ['ws-214'], prNumbers: [] });
    const asked = { projectId, workspaceId: 'ws-214', workspaceName: 'Oven timers', question: 'Merge #214?' };
    const closed = (itemId: string, as: 'replaced' | 'withdrawn') => vault().slackNotifyThreadMilestone({ kind: 'question-closed', ...asked, itemId, as });
    expect(await vault().slackNotifyThreadMilestone({ kind: 'question', ...asked, itemId: 'first' })).toBe(1);
    expect(await closed('first', 'replaced')).toBe(1);
    expect(await closed('first', 'replaced')).toBe(0);
    // One never posted here has nothing to rewrite.
    expect(await closed('unseen', 'withdrawn')).toBe(0);
    expect(await vault().slackNotifyThreadMilestone({ kind: 'question', ...asked, itemId: 'second' })).toBe(1);
    expect(await closed('second', 'withdrawn')).toBe(1);
    expect(updates).toEqual([
      { channel: 'C0ENG', ts: '99.1', text: expect.stringMatching(/Oven timers> replaced this question with a newer one, so it needs no answer: “Merge #214\?”$/u) },
      { channel: 'C0ENG', ts: '99.2', text: expect.stringMatching(/Oven timers> withdrew this question, so it needs no answer: “Merge #214\?”$/u) },
    ]);
    expect(posts).toHaveLength(2);
  });

  it('Layer B/C: ignores non-opted-in channels, queues opted-in channel activity with settle cap, and records linked-user decisions to Project Chatter', async () => {
    const replies = [
      { ts: '1700000100.000100', user: 'U0MAYA', text: 'Let us hold #859 until #860 lands on staging.' },
      { ts: '1700000105.000200', user: 'U0UNLINKED', text: 'sounds good' },
    ];
    const { projectId } = await installAndProject({
      replies,
      decisionAnswers: [{ chatter: 'record', ghostCheck: 'none', target: 'none' }],
    });

    // Seed Default inference profile with an OpenAI key so profileDecider can run against mocked OpenAI.
    await vault().ensureInference();
    await vault().putBrowserApiKey('default', 'openai', ['sk', 'pulse', crypto.randomUUID()].join('-'));
    // Link U0MAYA to an active GitSpace person.
    const mayaId = `p-maya-${crypto.randomUUID().slice(0, 8)}`;
    await runInDurableObject(vault(), (_instance, state) => {
      state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status, email) VALUES (?, 'person', 'Maya', ?, 'owner', 'active', 'maya@example.invalid')", mayaId, Date.now());
      state.storage.sql.exec("INSERT INTO slack_links(slack_user_id, team_id, team_name, name, principal_id, linked_at) VALUES ('U0MAYA', 'T0PULSE', 'Crumb & Co', 'maya', ?, ?)", mayaId, Date.now());
    });

    // Configure C0ENG with chatter + pulse, C0QUIET with phase only.
    await vault().setSlackChannel(env.ACCOUNT_ID, { channel: 'eng-core', projectIds: [projectId], kinds: ['phase', 'chatter', 'pulse'] });
    await vault().setSlackChannel(env.ACCOUNT_ID, { channel: 'general-quiet', projectIds: [projectId], kinds: ['phase'] });

    // Non-opted-in channel is dropped immediately (queued: false).
    const ignored = await vault().slackQueueChannelActivity({ teamId: 'T0PULSE', channel: 'C0QUIET', threadTs: '1700000100.000100', ts: '1700000100.000100', user: 'U0MAYA' });
    expect(ignored).toEqual({ queued: false, settleAt: null });

    // Opted-in channel queues. It settles in a minute, so the vault's own alarm does not claim the thread first.
    const queued = await vault().slackQueueChannelActivity({ teamId: 'T0PULSE', channel: 'C0ENG', threadTs: '1700000100.000100', ts: '1700000105.000200', user: 'U0MAYA', settleMs: 60_000, maxWaitMs: 60_000 });
    expect(queued.queued).toBe(true);
    expect(queued.settleAt).not.toBeNull();

    // Claim due thread and run processSlackPulse -> linked user's decision lands in Project Chatter under topic pr-859-slack!
    const due = await vault().slackDuePulseThreads((queued.settleAt ?? Date.now()) + 1);
    expect(due).toHaveLength(1);
    const outcome = await processSlackPulse(env, due[0]!);
    expect(outcome).toEqual({ chatterPosted: true, slackPosted: false });

    const chatter = env.PROJECT_CHATTER.getByName(`${env.ACCOUNT_ID}:${projectId}`);
    const page = await chatter.watch({ after: 0 });
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({
      type: 'post',
      topicKey: 'pr 859 slack',
      author: { kind: 'person', id: mayaId, name: 'Maya' },
    });
    expect(page.events[0]?.type === 'post' ? page.events[0].text : '').toContain('hold #859 until #860 lands');

    // Re-processing the exact same settled thread with no newer messages is a no-op (cursor advanced).
    await vault().slackQueueChannelActivity({ teamId: 'T0PULSE', channel: 'C0ENG', threadTs: '1700000100.000100', ts: '1700000105.000200', user: 'U0MAYA', settleMs: 60_000, maxWaitMs: 60_000 });
    const dueAgain = await vault().slackDuePulseThreads(Date.now() + PULSE_COOLDOWN_MS);
    const secondOutcome = await processSlackPulse(env, dueAgain[0]!);
    expect(secondOutcome).toEqual({ chatterPosted: false, slackPosted: false, skippedReason: 'no_new_human_messages' });
  }, 15_000);

  it('prunes polluted multi-PR thread subscriptions (>= 3 PRs on one thread) during migrateSlackTables', async () => {
    const { migrateSlackTables } = await import('../src/slack-app.js');
    await runInDurableObject(vault(), (_instance, state) => {
      const now = Date.now();
      const exp = now + 72 * 60 * 60_000;
      // Remove migration sentinel so we can verify the cleanup pass directly.
      state.storage.sql.exec("DELETE FROM slack_thread_notices WHERE dedup_key = 'migration:prune-polluted-pr-subs-v1'");
      // Polluted thread with 4 PRs from channel history + clean single-PR thread.
      for (const pr of [877, 935, 936, 943]) {
        state.storage.sql.exec('INSERT OR REPLACE INTO slack_thread_subscriptions(channel_id, thread_ts, project_id, workspace_id, pr_number, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)', 'C0REV', '100.1', 'proj-1', '', pr, now, exp);
      }
      state.storage.sql.exec('INSERT OR REPLACE INTO slack_thread_subscriptions(channel_id, thread_ts, project_id, workspace_id, pr_number, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)', 'C0REV', '200.2', 'proj-1', '', 940, now, exp);
      migrateSlackTables(state.storage.sql);
      const remaining = state.storage.sql.exec<{ thread_ts: string; pr_number: number }>("SELECT thread_ts, pr_number FROM slack_thread_subscriptions WHERE channel_id = 'C0REV' ORDER BY thread_ts, pr_number").toArray();
      expect(remaining).toEqual([{ thread_ts: '200.2', pr_number: 940 }]);
    });
  });
});
