// What a workspace's work is about, in a line of the Inbox: what a person last wrote there, and its Review Guide's title.
import { env, runInDurableObject } from 'cloudflare:test';
import { emptyWorkspaceStatus } from '@gitspace/protocol-workspace';
import type { RuntimeSnapshot } from '@gitspace/protocol-runtime';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import { commentsMessage } from '@gitspace/protocol-runtime/comments';
import { expect, it } from 'vitest';
import { lastWords } from '../src/last-words.js';

type Messages = RuntimeSnapshot['conversations'][number]['messages'];
const START = Date.parse('2026-12-01T10:00:00.000Z');
/** A user's message in the main conversation, `seconds` after the start. */
function said(text: string, seconds: number): Messages[number] {
  return { id: `m-${seconds}`, role: 'user', createdAt: new Date(START + seconds * 1_000).toISOString(), content: [{ type: 'text', text }] } as unknown as Messages[number];
}

it('keeps what a person last wrote themselves: no agent’s words, no client’s, and nothing a message carries beside them', async () => {
  const space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:space-${crypto.randomUUID()}`);
  await runInDurableObject(space, async (_instance, { storage }) => {
    const prompt = (id: string, principal: string, via: string | null, seconds: number) => storage.sql.exec('INSERT INTO turn_prompts(request_id,turn_id,principal_id,via,device_id,at) VALUES(?,?,?,?,NULL,?)', id, id, principal, via, START + seconds * 1_000);
    expect(lastWords(storage, [])).toBeNull();
    prompt('one', 'p-maya', null, 0);
    // Its message isn't in the conversation yet.
    expect(lastWords(storage, [])).toBeNull();
    const first = said('Show people what their\nbread costs.\n~~~gitspace\n{"answer":"prices"}\n~~~', 0);
    expect(lastWords(storage, [first])).toEqual({ by: 'p-maya', text: 'Show people what their bread costs.' });
    prompt('two', SYSTEM_ACTOR, null, 5);
    prompt('three', 'p-maya', 'mcp', 6);
    // The conversation went on, and its first message is no longer among the newest.
    expect(lastWords(storage, [said('The checks passed.', 5), said('Go on.', 6)])).toEqual({ by: 'p-maya', text: 'Show people what their bread costs.' });
    prompt('four', 'p-theo', null, 9);
    expect(lastWords(storage, [said('And the total.', 9)])).toEqual({ by: 'p-theo', text: 'And the total.' });
    // A comment they sent along is for the agent, not what they wrote here.
    prompt('comment', 'p-theo', null, 10);
    expect(lastWords(storage, [said(commentsMessage('This needs changes.', [{ id: 'cm-0641069290a1', note: 'Bigger numbers', anchor: { document: { kind: 'drive', path: 'drive://workspace/shots/order.png', hash: 'sha256:1' }, target: { kind: 'block', id: 'drive' }, quote: 'order.png' } }]), 10)])).toEqual({ by: 'p-theo', text: 'This needs changes.' });
    // What GitSpace told the agent meanwhile is nobody's words, also where an earlier release kept it as such.
    const event = '<gitspace-event kind="app" source="Oven plan">\nThe page has an error.\n</gitspace-event>';
    prompt('five', 'p-maya', null, 12);
    expect(lastWords(storage, [said(event, 12), said('Bigger numbers, please.', 13)])).toEqual({ by: 'p-maya', text: 'Bigger numbers, please.' });
    storage.sql.exec('UPDATE last_words SET text=?', event);
    expect(lastWords(storage, [said(event, 12)])).toBeNull();
    expect(lastWords(storage, [said(event, 12), said('Bigger numbers, please.', 13)])).toEqual({ by: 'p-maya', text: 'Bigger numbers, please.' });
    storage.sql.exec('UPDATE last_words SET text=?', 'Phase: Work. This workspace is in this phase now; it replaces any earlier phase line.');
    expect(lastWords(storage, [])).toBeNull();
  });
});

it('a workspace’s row says what was asked for and what its guide is called', async () => {
  const projectId = `project-${crypto.randomUUID()}`, workspaceId = `space-${crypto.randomUUID()}`;
  const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
  await index.putWorkspaceLocation(workspaceId, projectId);
  const asked = { by: 'p-maya', text: 'Show the prices.' };
  await index.setWorkspaceStatus({ projectId, workspaceId, status: { ...emptyWorkspaceStatus, primaryColor: 'blue' }, waiting: { items: [], more: 0 }, lastReply: null, asked, cursor: 1 });
  await index.setWorkspaceGuide({ projectId, workspaceId, title: 'What the bread costs' });
  const row = () => runInDurableObject(index, (instance) => instance['statusRows'](workspaceId)[0]);
  expect(await row()).toMatchObject({ asked, guide: 'What the bread costs' });
});
