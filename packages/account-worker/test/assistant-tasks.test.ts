// Tasks from the GitSpace assistant (map A9): a prompt the asker confirmed runs as a watched turn of its workspace,
// which reports its start and end to the asker's thread object; the thread posts "started" once and the outcome once,
// in a channel as a message only the asker sees with Share, in a DM as a message the outcome replaces. A run waiting on
// a person gets the link where they answer, never a form. Slack's Web API is faked at the fetch boundary; the
// workspace's run read is the thread object's `readTaskRun`.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { SLACK_ASSISTANT_SCOPES } from '@gitspace/protocol/slack';
import { RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import type { RuntimeRun } from '@gitspace/protocol-runtime/session-controls';
import type { WorkspaceRuntime } from '@gitspace/runtime-workspace-do';
import { emptyWorkspaceStatus, type WorkspaceReport } from '@gitspace/protocol-workspace';
import { assistantTaskCall, assistantTaskStarted } from '../src/assistant-tasks.js';
import { AssistantThreadDO, assistantThread, assistantThreadId, type AssistantThreadKey } from '../src/assistant-thread.js';
import { automationTurnHooks, submitWatchedTurn, type AutomationTurnHooks } from '../src/automation-turns.js';
import type { AutomationTurnReport } from '../src/project-automations.js';
import { createWorkspaceMetadataTables } from '../src/workspace-metadata.js';
import { threadObject } from './assistant-fixtures.js';
import { network } from './network.js';

const API = 'https://slack.com/api';
const TEAM = 'T0CRUMB';
const vault = () => env.CREDENTIALS.getByName(env.ACCOUNT_ID);

interface Seen {
  replies: Array<{ channel: string; user: string; threadTs: string; text: string; blocks: string }>;
  says: Array<{ channel: string; text: string }>;
  updates: Array<{ channel: string; ts: string; text: string }>;
}

/** Installs the team's Slack app with credentials and a bot token made here, and fakes Slack's Web API. */
async function slack(): Promise<Seen> {
  const seen: Seen = { replies: [], says: [], updates: [] };
  const credentials = { clientId: '1234567890.9876543210', clientSecret: crypto.randomUUID().replaceAll('-', ''), signingSecret: crypto.randomUUID().replaceAll('-', '') };
  const token = `bot-${crypto.randomUUID()}`;
  const form = async (request: { formData(): Promise<FormData> }) => Object.fromEntries([...(await request.formData()).entries()].map(([name, value]) => [name, String(value)]));
  network.use(
    http.post(`${API}/oauth.v2.access`, () => HttpResponse.json({
      ok: true, access_token: token, token_type: 'bot', app_id: 'A0CRUMB', bot_user_id: 'U0GITSPACE', team: { id: TEAM, name: 'Crumb & Co' },
      scope: ['chat:write', 'channels:read', 'groups:read', 'app_mentions:read', 'users:read', 'users:read.email', ...SLACK_ASSISTANT_SCOPES].join(','),
    })),
    http.post(`${API}/conversations.list`, () => HttpResponse.json({ ok: true, channels: [], response_metadata: { next_cursor: '' } })),
    http.post(`${API}/chat.postEphemeral`, async ({ request }) => {
      const body = await form(request);
      seen.replies.push({ channel: body.channel ?? '', user: body.user ?? '', threadTs: body.thread_ts ?? '', text: body.text ?? '', blocks: body.blocks ?? '' });
      return HttpResponse.json({ ok: true, message_ts: '1.2' });
    }),
    http.post(`${API}/chat.postMessage`, async ({ request }) => {
      const body = await form(request);
      seen.says.push({ channel: body.channel ?? '', text: body.text ?? '' });
      return HttpResponse.json({ ok: true, ts: `1764590000.00${seen.says.length}` });
    }),
    http.post(`${API}/chat.update`, async ({ request }) => {
      const body = await form(request);
      seen.updates.push({ channel: body.channel ?? '', ts: body.ts ?? '', text: body.text ?? '' });
      return HttpResponse.json({ ok: true });
    }),
  );
  await vault().bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(crypto.getRandomValues(new Uint8Array(32))) });
  await vault().setSlackCredentials('maya', credentials);
  const state = new URL((await vault().startSlackInstall('maya')).url).searchParams.get('state') ?? '';
  const installed = await SELF.fetch(`${env.ACCOUNT_URL}/slack/oauth/callback?code=slack-code&state=${state}`, { redirect: 'manual' });
  expect(new URL(installed.headers.get('location') ?? '').searchParams.get('slack')).toBe('installed');
  return seen;
}

const maya = { surface: 'slack', teamId: TEAM, slackUserId: 'U0MAYA' } as const;

/** Maya's thread in `channelId`, opened. */
async function thread(channelId: string): Promise<AssistantThreadKey> {
  const key: AssistantThreadKey = { surface: 'slack', teamId: TEAM, channelId, threadTs: `${Date.now()}.000100`, principalId: `p-maya-${crypto.randomUUID()}` };
  await (await assistantThread(env, key)).open(key);
  return key;
}

/** Do it on a prompt suggestion: the call as `assistantTaskCall` makes it, answered, then `assistantTaskStarted`. */
async function doIt(key: AssistantThreadKey, nonce = crypto.randomUUID()) {
  const call = await assistantTaskCall(key, nonce, { path: 'runtime.session', input: { projectId: 'crumb', workspaceId: 'w-slot-holds', command: { type: 'prompt', text: 'Fix the slot-hold test' } } });
  await assistantTaskStarted(env, { key, actor: maya, call });
  const requestId = `assistant:${await assistantThreadId(key)}:${nonce}`;
  expect(call.input).toMatchObject({ command: { requestId } });
  return requestId;
}

/** Sets what the thread object reads of a task's run and whether its workspace is in Review phase. */
async function runReads(key: AssistantThreadKey, run: Partial<RuntimeRun> | null, options: { review?: boolean } = {}): Promise<void> {
  await runInDurableObject(await threadObject(key), (instance) => {
    instance.readTaskRun = async (_actor, task) => run === null ? null : { conversationId: 'c-main', requestId: task.requestId, state: 'finished', text: null, question: null, ...run };
    instance.readTaskReviewPhase = async () => options.review ?? false;
  });
}

const ended = (requestId: string, outcome: Extract<AutomationTurnReport, { state: 'ended' }>['outcome'], verdict?: string | null): AutomationTurnReport => ({ projectId: 'crumb', workspaceId: 'w-slot-holds', requestId, state: 'ended', outcome, text: null, ...(verdict === undefined ? {} : { verdict }) });

describe('assistant tasks in Slack (A9)', () => {
  it('posts "started" once, to the asker alone with Share, and the outcome once however often the end is reported', async () => {
    const seen = await slack();
    const key = await thread('C0KITCHEN');
    await runReads(key, { state: 'finished', text: 'The slot-hold test passes now.' });
    const requestId = await doIt(key);
    expect(seen.replies).toHaveLength(1);
    expect(seen.replies[0]).toMatchObject({ channel: 'C0KITCHEN', user: 'U0MAYA', threadTs: key.surface === 'slack' ? key.threadTs : '' });
    expect(seen.replies[0]?.text).toContain('Started');
    expect(seen.replies[0]?.blocks).toContain('gs.share');
    const object = await assistantThread(env, key);
    await object.runTurnChanged({ projectId: 'crumb', workspaceId: 'w-slot-holds', requestId, state: 'running' });
    expect(seen.replies).toHaveLength(1);
    await object.runTurnChanged(ended(requestId, 'finished'));
    await object.runTurnChanged(ended(requestId, 'finished'));
    expect(seen.replies).toHaveLength(2);
    expect(seen.replies[1]?.text).toContain('> The slot-hold test passes now.');
    expect(seen.replies[1]?.blocks).toContain('gs.share');
    expect(seen.says).toEqual([]);
  });

  it('in a DM posts a message and replaces it with the outcome', async () => {
    const seen = await slack();
    const key = await thread('D0MAYA');
    await runReads(key, { state: 'finished', text: 'Done.' });
    const requestId = await doIt(key);
    expect(seen.says).toHaveLength(1);
    await (await assistantThread(env, key)).runTurnChanged(ended(requestId, 'finished'));
    expect(seen.says).toHaveLength(1);
    expect(seen.updates).toEqual([{ channel: 'D0MAYA', ts: '1764590000.001', text: expect.stringContaining('> Done.') }]);
    expect(seen.replies).toEqual([]);
  });

  it('gives a run waiting on a secret the secure-input page, and a plain question its card, never a form', async () => {
    const seen = await slack();
    const key = await thread('C0KITCHEN');
    const secureUrl = `${env.ACCOUNT_URL}/secure-input/${'s'.repeat(43)}`;
    await runReads(key, { state: 'waiting', question: {
      id: 'q-login', conversationId: 'c-main', kind: 'secure-input', prompt: 'Enter the staging password', choices: [], answer: null,
      secureInput: {
        requestId: 's'.repeat(43), url: secureUrl, source: 'cloud', pairingId: null, browser: 'Cloud browser', groupId: crypto.randomUUID(), targetId: 'tab-1', title: 'Staging',
        workspace: 'slot-holds', origin: 'https://staging.crumb.test', kind: 'password', purpose: 'Sign in to staging', expiresAt: new Date(Date.now() + 60_000).toISOString(), callId: 'call-1', askedAt: new Date().toISOString(),
      },
    } });
    const secret = await doIt(key);
    await (await assistantThread(env, key)).runTurnChanged(ended(secret, 'asked'));
    const asked = seen.replies[1]?.text ?? '';
    expect(asked).toContain(`<${secureUrl}|Open secure input>`);
    expect(asked).toContain('password for https://staging.crumb.test: Sign in to staging');
    expect(asked).not.toContain('question=');
    expect(seen.replies[1]?.blocks).not.toContain('"input"');

    await runReads(key, { state: 'waiting', question: { id: 'q-which', conversationId: 'c-main', kind: 'ask', prompt: 'Which branch?', choices: ['main', 'next'], answer: null } });
    const plain = await doIt(key);
    await (await assistantThread(env, key)).runTurnChanged(ended(plain, 'asked'));
    const card = seen.replies[3]?.text ?? '';
    expect(card).toContain('The agent asks: Which branch?');
    expect(card).toContain('question=q-which');
    expect(card).not.toContain('secure-input');
    expect(seen.replies[3]?.blocks).not.toContain('"input"');
  });

  it('reports a failed run with why', async () => {
    const seen = await slack();
    const key = await thread('C0KITCHEN');
    await runReads(key, { state: 'failed', text: 'The model provider refused the request' });
    const requestId = await doIt(key);
    await (await assistantThread(env, key)).runTurnChanged(ended(requestId, 'failed'));
    expect(seen.replies.map((reply) => reply.text)).toEqual([expect.stringContaining('Started'), expect.stringContaining('The agent\'s turn failed: The model provider refused the request.')]);
  });

  it('after a restart, posts what is owed once: an end reported again, or one reported before the start was recorded', async () => {
    const seen = await slack();
    const key = await thread('C0KITCHEN');
    await runReads(key, { state: 'finished', text: 'Done.' });
    const first = await doIt(key);
    await (await assistantThread(env, key)).runTurnChanged(ended(first, 'finished'));
    // The end arrives before Do it's start is recorded: it waits for the start, and both post once.
    const nonce = crypto.randomUUID();
    const second = `assistant:${await assistantThreadId(key)}:${nonce}`;
    await (await assistantThread(env, key)).runTurnChanged(ended(second, 'finished'));
    expect(seen.replies).toHaveLength(2);
    await runInDurableObject(await threadObject(key), async (_instance, state) => {
      // A new instance on the same storage is the object after a reset: nothing in memory survives.
      const restarted = new AssistantThreadDO(state, env);
      restarted.readTaskRun = async (_actor, task) => ({ conversationId: 'c-main', requestId: task.requestId, state: 'finished', text: 'Done again.', question: null });
      await restarted.runTurnChanged(ended(first, 'finished'));
      expect(seen.replies).toHaveLength(2);
      await restarted.taskStarted(key.principalId, maya, { requestId: second, projectId: 'crumb', workspaceId: 'w-slot-holds' });
      await restarted.runTurnChanged(ended(second, 'finished'));
    });
    expect(seen.replies.map((reply) => reply.text)).toEqual([
      expect.stringContaining('Started'), expect.stringContaining('> Done.'), expect.stringContaining('Started'), expect.stringContaining('> Done again.'),
    ]);
  });

  it('leaves a prompt to another conversation unwatched and posts no "Started" for it', async () => {
    const seen = await slack();
    const key = await thread('C0KITCHEN');
    const input = { projectId: 'crumb', workspaceId: 'w-slot-holds', conversationId: 'c-side', command: { type: 'prompt', text: 'Fix the slot-hold test' } };
    const call = await assistantTaskCall(key, crypto.randomUUID(), { path: 'runtime.session', input });
    expect(call).toEqual({ path: 'runtime.session', input });
    await assistantTaskStarted(env, { key, actor: maya, call });
    expect(seen.replies).toEqual([]);
  });

  it('posts nothing for a report to an MCP thread', async () => {
    const seen = await slack();
    const key: AssistantThreadKey = { surface: 'mcp', principalId: `p-maya-${crypto.randomUUID()}`, client: 'release-notes' };
    await (await assistantThread(env, key)).open(key);
    await (await assistantThread(env, key)).runTurnChanged(ended(`assistant:${await assistantThreadId(key)}:n1`, 'finished'));
    expect(seen.replies).toEqual([]);
    expect(seen.says).toEqual([]);
    // The client follows its run with MCP Tasks; the thread keeps nothing of it.
    expect(await runInDurableObject(await threadObject(key), (_instance, state) => state.storage.sql.exec('SELECT request_id FROM assistant_tasks').toArray())).toEqual([]);
  });

  it('leads with *Verdict:* for long reviews (>1500 chars) so the verdict is never truncated, and posts a new reply per re-review round', async () => {
    const seen = await slack();
    const key = await thread('C0KITCHEN');
    const longReview = `### Findings\n${'x'.repeat(1_800)}\n\nVerdict: request changes (a1b2c3d) — 1 blocker, 0 major · Impl: Ratcheted (advisory) · Evidence: Acceptable`;
    await runReads(key, { state: 'finished', text: longReview }, { review: true });
    const round1 = await doIt(key);
    const object = await assistantThread(env, key);
    await object.runTurnChanged(ended(round1, 'finished', 'request changes (a1b2c3d) — 1 blocker, 0 major · Impl: Ratcheted (advisory) · Evidence: Acceptable'));
    expect(seen.replies).toHaveLength(2);
    expect(seen.replies[1]?.text.startsWith('*Verdict:* request changes (a1b2c3d) — 1 blocker, 0 major · Impl: Ratcheted (advisory) · Evidence: Acceptable\n> ')).toBe(true);
    expect(seen.replies[1]?.text).toContain('…\n<');

    // Re-review after a fix push posts a fresh reply in the thread, preserving round 1.
    await runReads(key, { state: 'finished', text: 'Re-checked fix.\n\nVerdict: ready to merge (d4e5f6a) — 0 blockers, 0 major · Impl: Holistic (advisory) · Evidence: Good' }, { review: true });
    const round2 = await doIt(key);
    await object.runTurnChanged(ended(round2, 'finished', 'ready to merge (d4e5f6a) — 0 blockers, 0 major · Impl: Holistic (advisory) · Evidence: Good'));
    expect(seen.replies).toHaveLength(4);
    expect(seen.replies[3]?.text).toContain('*Verdict:* ready to merge (d4e5f6a)');
  });

  it('notes missing verdicts on review-phase workspaces without inferring one, and falls back to stored verdict if run read fails', async () => {
    const seen = await slack();
    const key = await thread('C0KITCHEN');
    const object = await assistantThread(env, key);

    await runReads(key, { state: 'finished', text: 'Walked through the diff and tests.' }, { review: true });
    const noVerdict = await doIt(key);
    await object.runTurnChanged(ended(noVerdict, 'finished'));
    expect(seen.replies[1]?.text).toContain('The agent finished (no explicit verdict was given):');

    await runReads(key, { state: 'finished', text: '' }, { review: true });
    const emptyReply = await doIt(key);
    await object.runTurnChanged(ended(emptyReply, 'finished', null));
    expect(seen.replies[3]?.text).toContain('The agent finished with no reply (no verdict recorded).');

    await runReads(key, null, { review: true });
    const fallback = await doIt(key);
    await object.runTurnChanged(ended(fallback, 'finished', 'ready to merge (f00ba12) — 0 blockers'));
    expect(seen.replies[5]?.text).toContain('*Verdict:* ready to merge (f00ba12) — 0 blockers');
  });
});

describe('the workspace watch of assistant tasks (A9)', () => {
  /** A workspace's watch tables and hooks in a scratch object's storage, its reports collected. */
  async function watch(run: (storage: DurableObjectStorage, hooks: AutomationTurnHooks, reports: AutomationTurnReport[], settle: () => Promise<unknown>) => Promise<void>) {
    const stub = env.ASSISTANT_THREADS.getByName(`${env.ACCOUNT_ID}:watch:${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (_instance, state) => {
      createWorkspaceMetadataTables(state.storage);
      const reports: AutomationTurnReport[] = [];
      const waits: Promise<unknown>[] = [];
      const hooks = automationTurnHooks(state.storage, RuntimeIdentitySchema.parse({ projectId: 'crumb', workspaceId: 'w-slot-holds' }), async (report) => { reports.push(report); }, (_label, promise) => { waits.push(promise); });
      await run(state.storage, hooks, reports, () => Promise.all(waits));
    });
  }
  const runtime: Pick<WorkspaceRuntime, 'turn'> = { turn: async () => null };
  const waiting: WorkspaceReport = {
    summary: emptyWorkspaceStatus, phase: null, planStep: null, failure: null, lastReply: null, lastReplySource: null, lastActivityAt: null, model: null, code: null,
    waiting: { items: [{ kind: 'ask', key: 'q-which', since: null, title: 'Which branch?', characters: 13, conversation: { id: 'c-main', agent: null }, choices: ['main', 'next'] }], more: 0 },
  };

  it('reports an assistant task\'s start and end, and its stop to ask, and the automation runs\' as before; a person\'s turn is not reported', async () => {
    await watch(async (storage, hooks, reports, settle) => {
      // Even armed, a turn whose request id has neither prefix (a person's prompt) is not reported.
      for (const requestId of ['assistant:t1:n1', 'automation:run-1', 'person-prompt-1', 'assistant:t1:n2']) await submitWatchedTurn(storage, runtime, requestId, async () => undefined);
      hooks.turnChanged('assistant:t1:n1', { state: 'running' });
      hooks.turnChanged('assistant:t1:n1', { state: 'ended', outcome: 'finished', text: 'Done.', source: null });
      hooks.turnChanged('automation:run-1', { state: 'ended', outcome: 'failed', text: 'No reply', source: null });
      hooks.turnChanged('person-prompt-1', { state: 'running' });
      hooks.turnChanged('person-prompt-1', { state: 'ended', outcome: 'finished', text: 'Hi', source: null });
      hooks.turnChanged('assistant:t1:n2', { state: 'running' });
      // The ended turns' reports are delivered first, which ends their watches.
      await settle();
      hooks.published(waiting);
      await settle();
      expect(reports.map((report) => [report.requestId, report.state === 'ended' ? report.outcome : 'running'])).toEqual([
        ['assistant:t1:n1', 'running'], ['assistant:t1:n1', 'finished'], ['automation:run-1', 'failed'], ['assistant:t1:n2', 'running'], ['assistant:t1:n2', 'asked'],
      ]);
      expect(storage.sql.exec('SELECT request_id FROM workspace_automation_turns').toArray()).toEqual([{ request_id: 'person-prompt-1' }]);
    });
  });

  it('starts an assistant thread object that already holds the earlier tables', async () => {
    const key = await thread('C0KITCHEN');
    await runInDurableObject(await threadObject(key), (_instance, state) => {
      state.storage.sql.exec('DROP TABLE assistant_tasks');
      const restarted = new AssistantThreadDO(state, env);
      expect(restarted).toBeInstanceOf(AssistantThreadDO);
      expect(state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'assistant_tasks'").toArray()).toHaveLength(1);
    });
  });
});
