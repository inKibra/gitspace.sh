// A person's own chat with GitSpace (`assistant.chat.*`, src/assistant-chat.ts), through signed `/rpc` calls of their
// browser: question and answer stay until they delete them, for them alone; what is deleted is gone from what the model is
// given; a workspace they lost is no link any more; and a change they ask for is made at once, as them.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { signRpcRequest } from '@gitspace/protocol';
import { parse, stringify } from 'devalue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
// Loaded with the file: the object loads them on its first question, which under load outlasts a test, and a load whose
// test is over never ends.
import '../src/assistant.js';
import '../src/assistant-agent.js';
import type { ChatEntry, ChatEvent, ChatHit, ChatPage, ChatPlace } from '@gitspace/protocol/assistant-chat';
import { AssistantThreadDO } from '../src/assistant-thread.js';
import { CHAT_BYTES_KEPT, withoutLostLinks } from '../src/assistant-chat.js';
import { browser } from './fixtures/passkeys.js';
import { rpc, client, project, teamModel, toolResults, workspace, type AgentReply, type TestClient } from './assistant-fixtures.js';
import { actAs } from './principals.js';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** A signed-in browser of a new Member. */
async function person(): Promise<TestClient> {
  const from = await browser();
  const principalId = `p-member-${crypto.randomUUID()}`;
  await actAs(from.deviceId, principalId, 'member');
  return { ...from, principalId };
}
async function call<T>(from: TestClient, path: string, input: unknown, schema: z.ZodType<T>): Promise<T> {
  const { body } = await rpc(from, `assistant.chat.${path}`, input);
  const answered = z.object({ status: z.literal('ok'), value: schema }).safeParse(body);
  if (!answered.success) throw new Error(`assistant.chat.${path}: ${JSON.stringify(body)}`);
  return answered.data.value;
}
const Entry = z.custom<ChatEntry>((value) => typeof value === 'object' && value !== null);
const Page = z.custom<ChatPage>((value) => typeof value === 'object' && value !== null);
const Hits = z.custom<ChatHit[]>(Array.isArray);
const read = (from: TestClient, input: object = {}) => call(from, 'read', input, Page);

const Frame = z.object({ response: z.object({ status: z.string(), value: z.custom<ChatEvent>().optional() }).optional() });
/** Every event of the answer to `id`, to its end; `began` is called with the first. */
async function follow(from: TestClient, id: string, began?: () => void): Promise<ChatEvent[]> {
  const body = stringify({ v: 1, path: 'assistant.chat.follow', input: { id } });
  const headers = { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID, 'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body) }) };
  const answered = await SELF.fetch(new Request(new URL('/rpc', env.ACCOUNT_URL), { method: 'POST', body, headers }));
  let text = '';
  const decoder = new TextDecoder();
  for await (const chunk of answered.body ?? []) {
    text += decoder.decode(chunk, { stream: true });
    if (text.includes('\n')) began?.();
  }
  return text.split('\n').filter(Boolean).flatMap((line) => Frame.parse(parse(line)).response?.value ?? []);
}

/** `question` asked by `from`, and its exchange once the answer is there. */
async function ask(from: TestClient, question: string, place: ChatPlace | null = null): Promise<ChatEntry> {
  const id = crypto.randomUUID();
  expect(await call(from, 'ask', { id, question, place }, Entry)).toMatchObject({ id, question, state: 'answering', answer: null });
  const last = (await follow(from, id)).at(-1);
  if (last?.type !== 'entry') throw new Error('The answer did not end with its exchange');
  return last.entry;
}
const says = (text: string): (() => AgentReply) => () => ({ text });
/** Holds the model's answers back until `release`; `asked` waits until it was asked. (Flags, not promises: workerd ends a
 * process in which one request settles another's promise.) */
function held() {
  let asked = false, open = false;
  return {
    hold: async () => { asked = true; while (!open) await scheduler.wait(10); },
    asked: () => vi.waitFor(() => expect(asked).toBe(true), 10_000),
    release: () => { open = true; },
  };
}

const address = (projectId: string, workspaceId: string) => `${env.ACCOUNT_URL}/?project=${projectId}&workspace=${workspaceId}`;
const chatOf = (principalId: string) => env.ASSISTANT_THREADS.getByName(`${env.ACCOUNT_ID}:assistant-chat:${principalId}`);

describe('a person’s own chat with GitSpace', () => {
  it('keeps question and answer for them alone: not for another person, an Owner, their own MCP client, or whoever looks into its storage', async () => {
    const [maya, theo, app] = [await person(), await person(), await client()];
    await actAs(crypto.randomUUID(), maya.principalId, 'member');
    await teamModel('other', [says('The sourdough timer is the slow one.')]);
    const asked = await ask(maya, 'Which timer is slow?');
    expect(asked).toMatchObject({ state: 'answered', answer: 'The sourdough timer is the slow one.' });
    // What a reload reads.
    expect(await read(maya)).toEqual({ entries: [asked], older: false, newer: false });
    expect(await read(theo)).toEqual({ entries: [], older: false, newer: false });
    expect(await follow(theo, asked.id)).toEqual([]);
    expect(await call(theo, 'search', { query: 'timer' }, Hits)).toEqual([]);
    // Theo's own object answers him; Maya's refuses him whoever calls it.
    await runInDurableObject(chatOf(maya.principalId), (instance) => { expect(() => instance.chatPage(theo.principalId, {})).toThrow('someone else’s'); });
    // An MCP client that acts as a person reads none of their chat.
    expect(JSON.stringify((await rpc(app, 'assistant.chat.read', {})).body)).toContain('signed-in browser');
    // What an Admin sees of any object: sizes, no words, and no deadline that would end the chat.
    const inspected = JSON.stringify(await chatOf(maya.principalId).inspectStorage());
    expect(inspected).toContain('assistant_chat_entries');
    expect(inspected).toMatch(/<\d+ bytes>/u);
    expect(inspected.toLowerCase()).not.toContain('timer');
    await runInDurableObject(chatOf(maya.principalId), async (_instance, state) => { expect(await state.storage.getAlarm()).toBeNull(); });
  });

  it('gives the model the last exchanges and what is open, and nothing that was deleted, by itself or by its search', async () => {
    const maya = await person();
    const { projectId, name } = await project(maya.principalId);
    const oven = await workspace(projectId, 'oven');
    const model = await teamModel('other', [
      says('Rye goes in at five.'), says('Mina ordered the flour.'), says('Noted.'),
      () => ({ calls: [{ name: 'search_chat', arguments: { query: 'rye five' } }, { name: 'search_chat', arguments: { query: 'mina flour' } }] }), says('Flour, by Mina.'),
    ]);
    const rye = await ask(maya, 'When does the rye go in?');
    await ask(maya, 'Who ordered flour?');
    await ask(maya, 'Thanks', { projectId, workspaceId: oven });
    expect(model.agent[2]).toContain('Rye goes in at five.');
    expect(model.agent[2]).toContain('Who ordered flour?');
    expect(model.agent[2]).toContain(`Open on the asker's screen: workspace \\"oven\\" (workspaceId ${oven}) in project \\"${name}\\"`);

    await call(maya, 'delete', { id: rye.id }, z.unknown());
    expect((await read(maya)).entries.map((entry) => entry.question)).toEqual(['Who ordered flour?', 'Thanks']);
    await ask(maya, 'What did we say about supplies?');
    expect(model.agent[3]).not.toContain('Rye goes in at five.');
    expect(model.agent[3]).not.toContain('When does the rye go in?');
    const [gone, kept] = toolResults(model.agent[4] ?? '');
    expect(gone).toContain('Nothing in this chat has all of these words.');
    expect(kept).toContain('Mina ordered the flour.');

    await call(maya, 'clear', {}, z.unknown());
    expect(await read(maya)).toEqual({ entries: [], older: false, newer: false });
    await ask(maya, 'And now?');
    expect(model.agent.at(-1)).not.toContain('Mina ordered the flour.');
  });

  it('shows a workspace the person lost as words, to them and to the model, and links it again when they are back', async () => {
    const maya = await person();
    const { projectId } = await project(maya.principalId);
    const oven = await workspace(projectId, 'oven');
    const model = await teamModel('other', [says(`Ask [the oven one](${address(projectId, oven)}), see ${address(projectId, oven)}.`), says('Yes.')]);
    const linked = await ask(maya, 'Where is the oven work?', { projectId, workspaceId: oven });
    expect(linked).toMatchObject({ projectId, about: { kind: 'workspace', id: oven, name: 'oven' } });
    expect(linked.answer).toContain(address(projectId, oven));
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    await index.removeProjectMember(projectId, maya.principalId);
    const [lost] = (await read(maya)).entries;
    expect(lost).toMatchObject({ question: 'Where is the oven work?', answer: 'Ask the oven one, see a workspace you can’t open.', about: null, projectId: null });
    // Standing where they lost their way in tells the model nothing of it either.
    await ask(maya, 'Is it done?', { projectId, workspaceId: oven });
    expect(model.agent[1]).toContain('Ask the oven one');
    expect(model.agent[1]).not.toContain(oven);
    await index.putProjectMember({ projectId, principalId: maya.principalId, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    expect((await read(maya)).entries[0]?.answer).toBe(linked.answer);
  });

  it('writes the answer as it comes, to whoever opens the chat meanwhile, and finishes it with nobody there', async () => {
    const maya = await person();
    const answer = held();
    await teamModel('other', [says('Two loaves are left.')], answer.hold);
    const id = crypto.randomUUID();
    await call(maya, 'ask', { id, question: 'How many loaves?', place: null }, Entry);
    // Asked twice with one id, as a repeated request is, it is one question.
    await call(maya, 'ask', { id, question: 'How many loaves?', place: null }, Entry);
    await answer.asked();
    expect((await read(maya)).entries).toMatchObject([{ id, state: 'answering', answer: null }]);
    const events = await follow(maya, id, answer.release);
    expect(events.flatMap((event) => event.type === 'text' ? [event.delta] : [])).toEqual(['', 'Two loaves are left.']);
    expect(events.at(-1)).toMatchObject({ type: 'entry', entry: { id, state: 'answered', answer: 'Two loaves are left.' } });
    expect((await read(maya)).entries).toHaveLength(1);
  });

  it('drops an answer whose question is deleted while it is written', async () => {
    const maya = await person();
    const answer = held();
    const model = await teamModel('other', [says('Too late.'), says('Here.')], answer.hold);
    const id = crypto.randomUUID();
    await call(maya, 'ask', { id, question: 'Never mind this', place: null }, Entry);
    await answer.asked();
    await call(maya, 'delete', { id }, z.unknown());
    answer.release();
    // The next question waits for the one before, so its answer comes after whatever became of that.
    await ask(maya, 'And this?');
    expect((await read(maya)).entries.map((entry) => entry.question)).toEqual(['And this?']);
    expect(model.agent.at(-1)).not.toContain('Never mind this');
  });

  it('says so when GitSpace restarted during an answer', async () => {
    const maya = await person();
    await teamModel('other', [says('Fine.')]);
    const { id } = await ask(maya, 'All well?');
    await runInDurableObject(chatOf(maya.principalId), (_instance, state) => {
      state.storage.sql.exec("UPDATE assistant_chat_entries SET state = 'answering'");
      expect(new AssistantThreadDO(state, env).chatEntry(maya.principalId, id)).toMatchObject({ state: 'failed', body: { failure: null } });
    });
  });

  it('makes a change that was asked for at once, as the person: done, waiting for their passkey, or not made and why', async () => {
    const [maya, theo] = [await person(), await person()];
    const mine = await project(maya.principalId), theirs = await project(theo.principalId);
    const oven = await workspace(mine.projectId, 'oven'), till = await workspace(theirs.projectId, 'till');
    const change = (tool: string, args: Record<string, unknown>) => (): AgentReply => ({ calls: [{ name: 'make_change', arguments: { tool, arguments: args, why: 'You asked for it.' } }] });
    const model = await teamModel('other', [
      change('gitspace_workspace_rename', { workspaceId: oven, name: 'deck-oven' }), says('It is called deck-oven now.'),
      change('gitspace_project_archive', { projectId: mine.projectId, expectedRevision: mine.revision }), says('It waits for you.'),
      change('gitspace_workspace_rename', { workspaceId: till, name: 'deck-till' }), says('You cannot rename that one.'),
    ]);
    const nameOf = async (projectId: string, id: string) => (await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).getWorkspace(id))?.name;
    const renamed = await ask(maya, 'Call the oven deck-oven');
    expect(renamed.changes).toMatchObject([{ state: 'done', why: 'You asked for it.', reason: null, confirmUrl: null }]);
    expect(await nameOf(mine.projectId, oven)).toBe('deck-oven');

    const archived = await ask(maya, 'Archive the project');
    expect(archived.changes).toMatchObject([{ state: 'confirm', title: `Archive project ${mine.name}`, confirmUrl: expect.stringContaining(env.ACCOUNT_URL) }]);
    expect((await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).list()).find((entry) => entry.id === mine.projectId)).toMatchObject({ lifecycle: 'active' });
    // The next question tells the agent what came of the ones before.
    expect(model.agent[2]).toContain('You made the change');

    const refused = await ask(maya, 'Call the till deck-till');
    expect(refused.changes).toMatchObject([{ state: 'failed', reason: expect.stringMatching(/\w/u) }]);
    expect(await nameOf(theirs.projectId, till)).toBe('till');
  });

  it('shows a change GitSpace restarted during as not known, and one an older release only suggested as not made', async () => {
    const maya = await person();
    await teamModel('other', [says('Fine.')]);
    const { id } = await ask(maya, 'All well?');
    await runInDurableObject(chatOf(maya.principalId), (_instance, state) => {
      const row = state.storage.sql.exec<{ body: ArrayBuffer }>('SELECT body FROM assistant_chat_entries WHERE entry_id = ?', id).one();
      const body = z.record(z.string(), z.unknown()).parse(JSON.parse(new TextDecoder().decode(row.body)));
      const kept = (nonce: string, was: string) => ({ nonce, tool: 'workspace.rename', argsJson: '{}', title: 'Rename workspace', why: 'You asked.', expiresAt: 0, state: was, reason: null, confirmUrl: null, workspace: null });
      state.storage.sql.exec('UPDATE assistant_chat_entries SET body = ? WHERE entry_id = ?', new TextEncoder().encode(JSON.stringify({ ...body, suggestions: [kept('n1', 'pressed'), kept('n2', 'open')] })), id);
    });
    expect((await read(maya)).entries.at(-1)?.changes.map((change) => change.state)).toEqual(['making', 'expired']);
  });

  it('remembers the workspace started from an answer', async () => {
    const maya = await person();
    const { projectId } = await project(maya.principalId);
    await teamModel('other', [says('That is a day of work.')]);
    const { id } = await ask(maya, 'Can the shop take card payments?', { projectId, workspaceId: null });
    const cards = await workspace(projectId, 'cards');
    await call(maya, 'started', { id, projectId, workspaceId: cards }, Entry);
    expect((await read(maya)).entries).toMatchObject([{ id, workspace: { projectId, workspaceId: cards, name: 'cards' } }]);
  });

  it('reads back in pages, finds an old exchange with what is around it, and drops the oldest past its size', async () => {
    const maya = await person();
    await teamModel('other', [says('Ready.')]);
    await ask(maya, 'Ready?');
    const question = (n: number) => n === 7 ? 'Where is the Rhubarb recipe?' : `Question ${n}`;
    await runInDurableObject(chatOf(maya.principalId), (_instance, state) => {
      for (let n = 1; n <= 50; n++) {
        const body = { at: Date.now() + n, question: question(n), answer: n === 7 ? 'In the **drawer**, under [desserts](https://recipes.example/r).' : 'Yes.', failure: null, place: null, subject: null, workspace: null, suggestions: [] };
        state.storage.sql.exec("INSERT INTO assistant_chat_entries(entry_id, state, body) VALUES (?, 'answered', ?)", `e${n}`, new TextEncoder().encode(JSON.stringify(body)));
      }
    });
    const newest = await read(maya);
    expect(newest).toMatchObject({ older: true, newer: false });
    expect(newest.entries.map((entry) => entry.id)).toEqual(Array.from({ length: 20 }, (_, index) => `e${index + 31}`));
    expect((await read(maya, { before: 'e31' })).entries.map((entry) => entry.id)).toEqual(Array.from({ length: 20 }, (_, index) => `e${index + 11}`));
    expect(await call(maya, 'search', { query: 'DRAWER rhubarb' }, Hits)).toMatchObject([{ id: 'e7', question: question(7), excerpt: 'In the drawer, under desserts.' }]);
    const around = await read(maya, { around: 'e7' });
    expect(around).toMatchObject({ older: false, newer: true });
    expect(around.entries.map((entry) => entry.id)).toContain('e17');

    await runInDurableObject(chatOf(maya.principalId), (_instance, state) => {
      state.storage.sql.exec("UPDATE assistant_chat_entries SET body = CAST(json_set(CAST(body AS TEXT), '$.answer', ?) AS BLOB) WHERE entry_id IN ('e1','e2','e3')", 'x'.repeat(1_900_000));
      for (let n = 0; n < 12; n++) state.storage.sql.exec("INSERT INTO assistant_chat_entries(entry_id, state, body) SELECT ?, state, body FROM assistant_chat_entries WHERE entry_id = 'e1'", `big${n}`);
    });
    await ask(maya, 'Still there?');
    const left = await runInDurableObject(chatOf(maya.principalId), (_instance, state) => state.storage.sql.exec<{ bytes: number; first: string }>('SELECT SUM(LENGTH(body)) AS bytes, (SELECT entry_id FROM assistant_chat_entries ORDER BY seq LIMIT 1) AS first FROM assistant_chat_entries').one());
    expect(left.bytes).toBeLessThanOrEqual(CHAT_BYTES_KEPT);
    expect(left.first).toMatch(/^big/u);
    expect((await read(maya)).entries.at(-1)?.question).toBe('Still there?');
  }, 60_000);
});

it('leaves every address but those of places the person can’t see as it is', () => {
  const places = { projects: new Map([['shop', { name: 'Shop', active: true }]]), workspaces: new Map([['w1', { projectId: 'shop', name: 'oven' }]]) };
  const at = (query: string) => `https://studio.riverbend.example/${query}`;
  const shown = (text: string) => withoutLostLinks(text, 'https://studio.riverbend.example', places);
  for (const kept of [`[oven](${at('?project=shop&workspace=w1')}).`, `[Shop](${at('?project=shop')})`, `See ${at('?project=shop&workspace=w1')}.`, '[docs](https://docs.example/?project=other)', at('settings?page=inference')]) expect(shown(kept)).toBe(kept);
  expect(shown(`[old](${at('?project=shop&workspace=w2')}), <${at('?project=gone')}>`)).toBe('old, a workspace you can’t open');
  expect(shown('[old](/?project=gone&workspace=w1)')).toBe('old');
});
