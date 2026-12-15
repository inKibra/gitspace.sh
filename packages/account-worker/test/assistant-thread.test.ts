// The assistant's thread object (map §3, A3): one per thread and asker. A follow-up reads the subject the thread kept;
// another asker in the same Slack thread, or another person with the same MCP thread string, gets a thread of their
// own and cannot read the first one's; the ledger, answers and suggestions are bounded; a suggestion is used once
// before it expires; and every row is dropped at the thread's deadline.
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  ASSISTANT_ANSWERS_KEPT, ASSISTANT_CALLS_KEPT, ASSISTANT_SUGGESTIONS_KEPT, ASSISTANT_THREAD_TABLES, ASSISTANT_THREAD_TTL_MS,
  assistantThread, assistantThreadId, type AssistantThreadKey,
} from '../src/assistant-thread.js';
import { threadObject } from './assistant-fixtures.js';

const TABLES = ['assistant_answers', 'assistant_calls', 'assistant_suggestions', 'assistant_thread'];

/** A Slack thread in #kitchen-dev that `principalId` asked in. */
function slackKey(principalId: string, threadTs = `${Date.now()}.000100`): AssistantThreadKey {
  return { surface: 'slack', teamId: 'T0CRUMB', channelId: 'C0KITCHEN', threadTs, principalId };
}

/** Each table's row count in the thread's object. */
async function counts(key: AssistantThreadKey): Promise<Record<string, number>> {
  return runInDurableObject(await threadObject(key), (_instance, state) => Object.fromEntries(TABLES.map((table) => [
    table, state.storage.sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`).one().count,
  ])));
}

describe('the assistant thread object (A3)', () => {
  it('keeps the subject for a follow-up in the same thread by the same asker', async () => {
    const maya = `p-maya-${crypto.randomUUID()}`;
    const key = slackKey(maya, '1764590000.000100');
    expect(await assistantThreadId(key)).toBe(await assistantThreadId(slackKey(maya, '1764590000.000100')));
    expect(await (await assistantThread(env, key)).open(key)).toEqual({ subject: null, lastAnswer: null });
    await (await assistantThread(env, key)).setSubject(maya, { kind: 'workspace', id: 'w-slot-holds' });
    await (await assistantThread(env, key)).recordAnswer(maya, '*Crumb* · slot-holds: Work, working');
    expect(await (await assistantThread(env, key)).open(key)).toEqual({ subject: { kind: 'workspace', id: 'w-slot-holds' }, lastAnswer: '*Crumb* · slot-holds: Work, working' });
  });

  it('gives a second asker in the same Slack thread a thread of their own, which cannot read the first one’s', async () => {
    const maya = `p-maya-${crypto.randomUUID()}`;
    const theo = `p-theo-${crypto.randomUUID()}`;
    const mayas = slackKey(maya, '1764590000.000100');
    const theos = slackKey(theo, '1764590000.000100');
    expect(await assistantThreadId(theos)).not.toBe(await assistantThreadId(mayas));
    await (await assistantThread(env, mayas)).open(mayas);
    await (await assistantThread(env, mayas)).setSubject(maya, { kind: 'project', id: 'crumb' });
    await (await assistantThread(env, mayas)).recordCall(maya, { tool: 'projects.list', args: {}, outcome: 'ok', resultBytes: 120, runId: null });
    expect(await (await assistantThread(env, theos)).open(theos)).toEqual({ subject: null, lastAnswer: null });
    expect(await (await assistantThread(env, theos)).calls(theo)).toEqual([]);
    // Theo cannot reach Maya's thread object with his own id.
    await runInDurableObject(await threadObject(mayas), async (instance) => {
      expect(() => instance.calls(theo)).toThrow('This assistant thread is someone else’s');
      await expect(instance.open(theos)).rejects.toThrow('This assistant thread is someone else’s');
      expect(instance.calls(maya).map((call) => call.tool)).toEqual(['projects.list']);
    });
  });

  it('refuses an MCP thread opened by another person with the same thread string', async () => {
    const maya = `p-maya-${crypto.randomUUID()}`;
    const theo = `p-theo-${crypto.randomUUID()}`;
    const mayas: AssistantThreadKey = { surface: 'mcp', principalId: maya, client: 'release-notes' };
    const theos: AssistantThreadKey = { surface: 'mcp', principalId: theo, client: 'release-notes' };
    expect(await assistantThreadId(theos)).not.toBe(await assistantThreadId(mayas));
    await (await assistantThread(env, mayas)).open(mayas);
    await (await assistantThread(env, mayas)).setSubject(maya, { kind: 'project', id: 'crumb' });
    expect(String(await (await assistantThread(env, mayas)).open(theos).catch((error: unknown) => error))).toContain('This assistant thread is someone else’s');
    expect(await (await assistantThread(env, theos)).open(theos)).toEqual({ subject: null, lastAnswer: null });
  });

  it('keeps the newest calls, answers and suggestions, and cuts long arguments', async () => {
    const maya = `p-maya-${crypto.randomUUID()}`;
    const key = slackKey(maya);
    const thread = await assistantThread(env, key);
    await thread.open(key);
    for (let index = 0; index < ASSISTANT_CALLS_KEPT + 5; index++) {
      await thread.recordCall(maya, { tool: `tool-${index}`, args: { note: 'x'.repeat(index === ASSISTANT_CALLS_KEPT + 4 ? 5_000 : 1) }, outcome: 'ok', resultBytes: index, runId: null });
    }
    for (let index = 0; index < ASSISTANT_ANSWERS_KEPT + 2; index++) await thread.recordAnswer(maya, `answer ${index}`);
    for (let index = 0; index < ASSISTANT_SUGGESTIONS_KEPT + 2; index++) await thread.suggest(maya, { tool: 'workspace.create', args: { name: `w-${index}` }, title: `Create w-${index}` });
    const calls = await thread.calls(maya);
    expect(calls).toHaveLength(ASSISTANT_CALLS_KEPT);
    expect(calls[0]?.tool).toBe('tool-5');
    expect(calls.at(-1)?.argsJson).toHaveLength(2_000);
    expect(await counts(key)).toEqual({ assistant_answers: ASSISTANT_ANSWERS_KEPT, assistant_calls: ASSISTANT_CALLS_KEPT, assistant_suggestions: ASSISTANT_SUGGESTIONS_KEPT, assistant_thread: 1 });
    expect((await thread.open(key)).lastAnswer).toBe(`answer ${ASSISTANT_ANSWERS_KEPT + 1}`);
  });

  it('uses a suggestion once, and refuses one past its expiry', async () => {
    const maya = `p-maya-${crypto.randomUUID()}`;
    const key = slackKey(maya);
    const thread = await threadObject(key);
    await thread.open(key);
    const made = await thread.suggest(maya, { tool: 'workspace.create', args: { name: 'oven-timer' }, title: 'Create oven-timer' });
    expect(await thread.useSuggestion(maya, made.nonce)).toEqual(made);
    expect(String(await thread.useSuggestion(maya, made.nonce).catch((error: unknown) => error))).toContain('This suggestion expired or was already used');
    const stale = await thread.suggest(maya, { tool: 'workspace.create', args: { name: 'proofing' }, title: 'Create proofing' });
    await runInDurableObject(thread, (_instance, state) => {
      state.storage.sql.exec('UPDATE assistant_suggestions SET expires_at = ? WHERE nonce = ?', Date.now() - 1, stale.nonce);
    });
    expect(String(await thread.useSuggestion(maya, stale.nonce).catch((error: unknown) => error))).toContain('This suggestion expired or was already used');
    const states = await runInDurableObject(thread, (_instance, state) => state.storage.sql.exec<{ nonce: string; state: string }>('SELECT nonce, state FROM assistant_suggestions ORDER BY at, rowid').toArray().map((row) => [row.nonce, row.state]));
    expect(states).toEqual([[made.nonce, 'used'], [stale.nonce, 'expired']]);
  });

  it('drops every row at the thread’s deadline, and keeps them while activity moved it', async () => {
    const maya = `p-maya-${crypto.randomUUID()}`;
    const key = slackKey(maya);
    const thread = await threadObject(key);
    await thread.open(key);
    await thread.setSubject(maya, { kind: 'project', id: 'crumb' });
    await thread.recordCall(maya, { tool: 'projects.list', args: {}, outcome: 'ok', resultBytes: 10, runId: null });
    await thread.recordAnswer(maya, 'Your projects: Crumb');
    await thread.suggest(maya, { tool: 'workspace.create', args: { name: 'oven-timer' }, title: 'Create oven-timer' });
    const deadline = await runInDurableObject(thread, async (_instance, state) => ({
      stored: state.storage.sql.exec<{ expires_at: number }>('SELECT expires_at FROM assistant_thread').one().expires_at, alarm: await state.storage.getAlarm(),
    }));
    expect(deadline.alarm).toBe(deadline.stored);
    expect(deadline.stored).toBeGreaterThan(Date.now() + ASSISTANT_THREAD_TTL_MS - 60_000);
    expect(await runDurableObjectAlarm(thread)).toBe(true);
    expect(await counts(key)).toEqual({ assistant_answers: 1, assistant_calls: 1, assistant_suggestions: 1, assistant_thread: 1 });

    await runInDurableObject(thread, (_instance, state) => { state.storage.sql.exec('UPDATE assistant_thread SET expires_at = ?', Date.now() - 1); });
    expect(await runDurableObjectAlarm(thread)).toBe(true);
    expect(await counts(key)).toEqual({ assistant_answers: 0, assistant_calls: 0, assistant_suggestions: 0, assistant_thread: 0 });
    expect(String(await thread.calls(maya).catch((error: unknown) => error))).toContain('This assistant thread is not open');
    // Asked again, the thread starts afresh.
    expect(await thread.open(key)).toEqual({ subject: null, lastAnswer: null });
  });

  it('lists its tables to inspection, and starts beside an object holding only the thread table', async () => {
    const maya = `p-maya-${crypto.randomUUID()}`;
    const key = slackKey(maya);
    const thread = await threadObject(key);
    await thread.open(key);
    expect((await thread.inspectStorage()).tables.map((table) => table.name).sort()).toEqual(expect.arrayContaining(TABLES));
    await runInDurableObject(thread, (_instance, state) => {
      for (const table of ['assistant_calls', 'assistant_answers', 'assistant_suggestions']) state.storage.sql.exec(`DROP TABLE ${table}`);
      state.storage.sql.exec(ASSISTANT_THREAD_TABLES);
    });
    await thread.setSubject(maya, { kind: 'project', id: 'crumb' });
    await thread.recordAnswer(maya, 'Your projects: Crumb');
    expect(await thread.open(key)).toEqual({ subject: { kind: 'project', id: 'crumb' }, lastAnswer: 'Your projects: Crumb' });
    expect(await counts(key)).toEqual({ assistant_answers: 1, assistant_calls: 0, assistant_suggestions: 0, assistant_thread: 1 });
  });

  it('starts beside an object from before Slack’s Agents & AI Apps surface, then keeps a thread’s channel and title until its deadline', async () => {
    const maya = `p-maya-${crypto.randomUUID()}`;
    const key = slackKey(maya);
    const thread = await threadObject(key);
    await thread.open(key);
    await thread.setSubject(maya, { kind: 'project', id: 'crumb' });
    await runInDurableObject(thread, (_instance, state) => {
      state.storage.sql.exec('DROP TABLE assistant_slack_view');
      state.storage.sql.exec(ASSISTANT_THREAD_TABLES);
    });
    expect(await thread.slackView(maya)).toBeNull();
    await thread.setSlackContext(maya, 'C0KITCHEN');
    await thread.setSlackTitled(maya, 'project:crumb');
    expect(await thread.slackView(maya)).toEqual({ contextChannel: 'C0KITCHEN', titled: 'project:crumb' });
    expect(await thread.open(key)).toEqual({ subject: { kind: 'project', id: 'crumb' }, lastAnswer: null });
    expect(String(await thread.slackView(`p-theo-${crypto.randomUUID()}`).catch((error: unknown) => error))).toContain('someone else');
    await runInDurableObject(thread, (_instance, state) => { state.storage.sql.exec('UPDATE assistant_thread SET expires_at = ?', Date.now() - 1); });
    expect(await runDurableObjectAlarm(thread)).toBe(true);
    expect(await runInDurableObject(thread, (_instance, state) => state.storage.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM assistant_slack_view').one().count)).toBe(0);
  });
});
