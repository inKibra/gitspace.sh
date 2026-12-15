import { expect, test } from 'bun:test';
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { MIGRATED_CHILD_CHARACTERS, linkImportedDrives, stubCodemodeChildren } from '../src/entry-migrations.js';

/** The part of a Durable Object's SqlStorage the migration uses, over one SQLite database. */
function storage(database: Database): SqlStorage {
  const exec = (query: string, ...bindings: SQLQueryBindings[]) => {
    const rows = database.query(query).all(...bindings);
    return { toArray: () => rows, one: () => rows[0] };
  };
  return Object.assign(Object.create(null), { exec });
}

test('codemode child outputs in the range a turn reads keep their head and a note; everything else stays as it was', () => {
  const database = new Database(':memory:');
  database.run('CREATE TABLE entries(id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL)');
  const add = (id: number, record: object, head: number | null = null) => database.run('INSERT INTO entries(id, conversation_id, head, commit_seq, record) VALUES(?, 1, ?, ?, ?)', [id, head, id, JSON.stringify({ id, ...record })]);
  const result = (text: string, ...rest: object[]) => ({ kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'call', toolName: 'read', content: [{ type: 'text', text }, ...rest], isError: false }] });
  const long = 'x'.repeat(5000);
  const image = { type: 'image', mimeType: 'image/png', data: 'stored:abc' };
  add(1, result(long));
  add(2, { kind: 'gitspace.codemode-context', edits: [{ target: 1, action: 'omit' }] });
  // The newest compaction keeps entries from 3 on: entry 1 is outside every turn's range.
  add(3, { kind: 'pi.compaction' }, 3);
  add(4, result(long, image));
  add(5, result('short'));
  add(6, { kind: 'gitspace.codemode-context', edits: [{ target: 4, action: 'omit' }, { target: 5, action: 'omit' }] });
  // A model-issued call's output, not hidden: the model reads it.
  add(7, result(long));
  const before = new Map(database.query<{ id: number; record: string }, []>('SELECT id, record FROM entries').all().map(row => [row.id, row.record]));
  const migrated = stubCodemodeChildren(storage(database));
  const after = new Map(database.query<{ id: number; record: string }, []>('SELECT id, record FROM entries').all().map(row => [row.id, row.record]));
  expect(migrated).toMatchObject({ rows: 1, bytesBefore: before.get(4)!.length, bytesAfter: after.get(4)!.length });
  const content = JSON.parse(after.get(4)!).model[0].content;
  expect(content[0].text.startsWith(`${long.slice(0, MIGRATED_CHILD_CHARACTERS)}\n[Codemode child output cut`)).toBe(true);
  expect(content[0].text.length).toBeLessThan(MIGRATED_CHILD_CHARACTERS + 200);
  expect(content.slice(1)).toEqual([image]);
  expect(JSON.parse(after.get(4)!)).toMatchObject({ id: 4, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'call', toolName: 'read', isError: false }] });
  for (const id of [1, 2, 3, 5, 6, 7]) expect(after.get(id)).toBe(before.get(id));
  // It runs once: a later open changes nothing.
  database.run('UPDATE entries SET record = ? WHERE id = 7', [JSON.stringify({ id: 7, ...result(long) })]);
  database.run('INSERT INTO entries(id, conversation_id, head, commit_seq, record) VALUES(8, 1, NULL, 8, ?)', [JSON.stringify({ id: 8, kind: 'gitspace.codemode-context', edits: [{ target: 7, action: 'omit' }] })]);
  expect(stubCodemodeChildren(storage(database))).toBeNull();
  expect(JSON.parse(database.query<{ record: string }, []>('SELECT record FROM entries WHERE id = 7').get()!.record).model[0].content[0].text).toBe(long);
});

test('a workspace made with another\'s conversation gets the copied drive addresses linked to their workspaces once; its own entries keep naming its own drive', () => {
  const database = new Database(':memory:');
  // No entries yet (a workspace's first open): nothing runs, and nothing is recorded as run.
  expect(linkImportedDrives(storage(database))).toBeNull();
  expect(database.query('SELECT name FROM runtime_one_time_steps').all()).toEqual([]);

  // An object as an earlier release left it: its entries, and the codemode step already run.
  database.run('CREATE TABLE entries(id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL)');
  database.run("INSERT INTO runtime_one_time_steps(name) VALUES('stub-codemode-children')");
  const add = (id: number, conversation: number, record: object) => database.run('INSERT INTO entries(id, conversation_id, head, commit_seq, record) VALUES(?, ?, NULL, ?, ?)', [id, conversation, id, JSON.stringify({ id, conversationId: conversation, ...record })]);
  const said = (content: string) => ({ kind: 'pi.user', model: [{ role: 'user', content, timestamp: 1 }] });
  const thinking = { type: 'thinking', thinking: 'The plan is drive://workspace/plan.md.', thinkingSignature: 'signed-by-the-provider' };
  const picture = { type: 'image', mimeType: 'image/png', data: `gs-image:v1:ws-second:6:1x1:${'a'.repeat(64)}` };
  // The main conversation: cloned from ws-second, which had itself been made with a selected context of ws-first.
  add(1, 1, { kind: 'pi.system', model: [{ role: 'system', content: '', sections: { skills: 'Write files to drive://workspace/<path>.' }, timestamp: 1 }] });
  add(2, 1, { kind: 'gitspace.fork-context', data: { mode: 'select', sourceWorkspaceId: 'ws-first' }, model: [{ role: 'user', content: 'Maya\'s notes: drive://workspace/first.md and drive://base/z.md', timestamp: 1 }] });
  add(3, 1, { kind: 'pi.assistant', model: [{ role: 'assistant', content: [thinking, { type: 'text', text: 'See drive://workspace/plan.md.' }, { type: 'toolCall', id: 'call', name: 'read', arguments: { path: 'drive://workspace/plan.md' } }], stopReason: 'toolUse' }] });
  add(4, 1, { kind: 'pi.tool-result', data: { shown: 'drive://workspace/shots/oven.png' }, model: [{ role: 'toolResult', toolCallId: 'call', toolName: 'read', content: [{ type: 'text', text: 'Capture saved to drive://workspace/shots/oven.png' }, picture], details: { url: 'drive://workspace/shots/oven.png' }, isError: false }] });
  add(5, 1, said('Mina\'s file is drive://workspaces/ws-other/y.md.'));
  add(6, 1, { kind: 'gitspace.fork-context', data: { mode: 'clone', sourceWorkspaceId: 'ws-second' }, model: [{ role: 'user', content: 'Cloned from workspace "Second" (ws-second).', timestamp: 1 }] });
  // What the workspace wrote itself after its import, and a subagent's conversation.
  add(7, 1, said('I saved drive://workspace/own.png'));
  add(8, 1, { kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'own', toolName: 'web_browser', content: [{ type: 'text', text: 'Capture saved to drive://workspace/own.png' }], isError: false }] });
  add(9, 2, said('Read drive://workspace/own.png'));
  const records = () => new Map(database.query<{ id: number; record: string }, []>('SELECT id, record FROM entries').all().map(row => [row.id, row.record]));
  const before = records();

  expect(linkImportedDrives(storage(database))).toMatchObject({ imports: 2, rows: 3 });
  const after = records();
  expect(JSON.parse(after.get(2)!).model[0].content).toBe('Maya\'s notes: drive://workspaces/ws-first/first.md and drive://base/z.md');
  expect(JSON.parse(after.get(3)!)).toEqual({ id: 3, conversationId: 1, kind: 'pi.assistant', model: [{ role: 'assistant', content: [thinking, { type: 'text', text: 'See drive://workspaces/ws-second/plan.md.' }, { type: 'toolCall', id: 'call', name: 'read', arguments: { path: 'drive://workspaces/ws-second/plan.md' } }], stopReason: 'toolUse' }] });
  expect(JSON.parse(after.get(4)!)).toEqual({ id: 4, conversationId: 1, kind: 'pi.tool-result', data: { shown: 'drive://workspaces/ws-second/shots/oven.png' }, model: [{ role: 'toolResult', toolCallId: 'call', toolName: 'read', content: [{ type: 'text', text: 'Capture saved to drive://workspaces/ws-second/shots/oven.png' }, picture], details: { url: 'drive://workspaces/ws-second/shots/oven.png' }, isError: false }] });
  // The instructions, addresses that already name a drive, and everything the workspace wrote itself are as they were.
  for (const id of [1, 5, 6, 7, 8, 9]) expect(after.get(id)).toBe(before.get(id));

  // It runs once: a later open changes nothing, whatever the entries then hold.
  database.run('UPDATE entries SET record = ? WHERE id = 5', [JSON.stringify({ id: 5, conversationId: 1, ...said('Now drive://workspace/late.md') })]);
  expect(linkImportedDrives(storage(database))).toBeNull();
  expect(JSON.parse(records().get(5)!).model[0].content).toBe('Now drive://workspace/late.md');
  expect(database.query<{ name: string }, []>('SELECT name FROM runtime_one_time_steps ORDER BY name').all().map(row => row.name)).toEqual(['link-imported-drives', 'stub-codemode-children']);
});

test('linking copied drive addresses again changes nothing more', () => {
  const database = new Database(':memory:');
  database.run('CREATE TABLE entries(id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL)');
  database.run('INSERT INTO entries(id, conversation_id, head, commit_seq, record) VALUES(1, 1, NULL, 1, ?)', [JSON.stringify({ id: 1, kind: 'pi.user', model: [{ role: 'user', content: 'Plan: drive://workspace/plan.md', timestamp: 1 }] })]);
  database.run('INSERT INTO entries(id, conversation_id, head, commit_seq, record) VALUES(2, 1, NULL, 2, ?)', [JSON.stringify({ id: 2, kind: 'gitspace.fork-context', data: { mode: 'clone', sourceWorkspaceId: 'ws-source' }, model: [{ role: 'user', content: 'Cloned.', timestamp: 1 }] })]);
  expect(linkImportedDrives(storage(database))).toMatchObject({ rows: 1 });
  const linked = database.query<{ record: string }, []>('SELECT record FROM entries WHERE id = 1').get()!.record;
  expect(JSON.parse(linked).model[0].content).toBe('Plan: drive://workspaces/ws-source/plan.md');
  // A run cut off before it was recorded starts over.
  database.run("DELETE FROM runtime_one_time_steps WHERE name = 'link-imported-drives'");
  expect(linkImportedDrives(storage(database))).toMatchObject({ rows: 0 });
  expect(database.query<{ record: string }, []>('SELECT record FROM entries WHERE id = 1').get()!.record).toBe(linked);
});
