// Which workspace has the context (src/workspace-search.ts), through signed `/rpc` calls and the assistant's own tool: by
// goal, first message, Review Guide, pull request and files, archived ones too, and only among what the asker sees.
import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { WorkspaceFound } from '@gitspace/protocol/workspace-search';
import { spaceContextName } from '../src/account-objects.js';
import { AssistantBrowser } from '../src/assistant-browser.js';
import { createAssistantTools } from '../src/assistant-tools.js';
import { references, searchTerms } from '../src/workspace-search.js';
import { client, project, rpc, type TestClient } from './assistant-fixtures.js';

const Answered = z.object({ status: z.literal('ok'), value: z.custom<WorkspaceFound[]>(Array.isArray) });
const search = async (from: TestClient, query: string, more: object = {}) => {
  const { body } = await rpc(from, 'workspace.search', { query, ...more });
  const answered = Answered.safeParse(body);
  if (!answered.success) throw new Error(JSON.stringify(body));
  return answered.data.value;
};
const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);

async function workspace(projectId: string, name: string, lifecycle: 'active' | 'archived' = 'active'): Promise<string> {
  const id = `w-${crypto.randomUUID()}`;
  await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).putWorkspace({ id, projectId, kind: 'worktree', name, branch: name, phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle, goalId: null, expectedRevision: 0 });
  await index().putWorkspaceLocation(id, projectId);
  await vi.waitFor(async () => expect((await index().viewerDirectory({ principalId: env.ACCOUNT_ID, accountRole: 'owner' })).directory.workspaces.map((entry) => entry.id)).toContain(id));
  return id;
}
/** The first message of `workspaceId`'s conversation, as its runtime stores one. */
const said = (workspaceId: string, text: string) => runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`), (_instance, { storage: { sql } }) => {
  sql.exec('CREATE TABLE IF NOT EXISTS conversations(id INTEGER PRIMARY KEY, record TEXT NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS entries(id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL)');
  sql.exec("INSERT INTO conversations VALUES(1,'{}'),(2,?)", JSON.stringify({ parent: { conversationId: 1 } }));
  sql.exec('INSERT INTO entries VALUES(1,1,?),(2,1,?),(3,1,?)', JSON.stringify({ kind: 'gitspace.addendum', model: [{ role: 'user', content: 'House rules for agents' }] }),
    JSON.stringify({ kind: 'pi.user', model: [{ role: 'user', content: [{ type: 'text', text }] }] }), JSON.stringify({ kind: 'pi.user', model: [{ role: 'user', content: 'And the marzipan' }] }));
});
const recorded = (projectId: string, workspaceId: string, write: (sql: SqlStorage) => void) =>
  runInDurableObject(env.SPACE_CONTEXT.getByName(spaceContextName(env, env.ACCOUNT_ID, projectId, workspaceId)), (_instance, { storage: { sql } }) => { write(sql); });
const goal = (sql: SqlStorage, title: string, summary: string) =>
  sql.exec("INSERT OR REPLACE INTO inspector_goals(id,goal_id,revision,title,summary,phase,created_at,updated_at,updated_by) VALUES(1,'g',1,?,?,'code','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z','maya')", title, summary);

it('finds a workspace by its goal, first message, Review Guide, files and pull request, archived ones too, for whoever sees it', async () => {
  const [maya, theo] = [await client(), await client()];
  const { projectId } = await project(maya.principalId);
  await project(theo.principalId);
  const [oven, menu, card] = [await workspace(projectId, 'blue-fox', 'archived'), await workspace(projectId, 'red-owl'), await workspace(projectId, 'green-elk')];
  await said(oven, 'The sourdough timer rings an hour late since the clocks changed');
  await recorded(projectId, menu, (sql) => {
    goal(sql, 'Winter menu', 'Seeded loaf and stollen on the front page');
    sql.exec("INSERT INTO inspector_guide_revisions(revision,head_commit,base_ref,title,created_at,created_by) VALUES(1,'a','main','Allergens stand beside every loaf','2026-12-01T00:00:00.000Z','maya')");
    sql.exec("INSERT INTO inspector_guide_sections(revision,section_id,ordinal,value_json) VALUES(1,'s',0,?)", JSON.stringify({ exhibits: [{ path: 'shop/allergen-table.tsx' }] }));
  });
  await runInDurableObject(env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:${projectId}`), async (instance, { storage: { sql } }) => {
    await instance.pullRequestLinks(projectId);
    const url = 'https://github.com/riverbend/shop/pull/859';
    sql.exec("INSERT INTO automation_links(subject_key,subject_json,workspace_id,source,detail,linked_at) VALUES('pr:859',?,?,'person','Maya',1)", JSON.stringify({ kind: 'pullRequest', number: 859, branch: null, title: 'Refund a card payment', url }), card);
  });

  expect(await search(maya, 'why does the sourdough timer ring late?')).toMatchObject([{ workspaceId: oven, archived: true, exact: false, found: [{ in: 'message', text: 'The sourdough timer rings an hour late since the clocks changed' }] }]);
  expect(await search(maya, 'stollen')).toMatchObject([{ workspaceId: menu, archived: false, found: [{ in: 'goal' }] }]);
  expect(await search(maya, 'allergens beside loaf')).toMatchObject([{ workspaceId: menu, found: [{ in: 'goal' }, { in: 'guide', text: 'Allergens stand beside every loaf' }] }]);
  expect(await search(maya, 'allergen-table')).toMatchObject([{ workspaceId: menu, found: [{ in: 'file', text: 'shop/allergen-table.tsx' }] }]);
  expect(await search(maya, 'card refund')).toMatchObject([{ workspaceId: card, pullRequests: [859], found: [{ in: 'pullRequest', text: 'Refund a card payment' }] }]);
  // The very pull request wins outright, however well other words fit another workspace.
  for (const query of ['#859 sourdough timer', '859', 'https://github.com/riverbend/shop/pull/859/files']) expect(await search(maya, query)).toMatchObject([{ workspaceId: card, exact: true }]);
  // What the agent was told besides, and what was said later, is not what the workspace is about.
  expect(await search(maya, 'marzipan')).toEqual([]);

  // Somebody of another project finds none of it, whatever they name.
  for (const query of ['sourdough timer', 'stollen', '#859']) expect(await search(theo, query)).toEqual([]);

  // A goal changed since is found by its new words.
  await recorded(projectId, menu, (sql) => { goal(sql, 'Spring menu', 'Rhubarb instead'); });
  await index().setWorkspaceGoal({ projectId, workspaceId: menu, goal: { title: 'Spring menu', emoji: null, met: 0, ready: 0, total: 0 } });
  expect(await search(maya, 'rhubarb')).toMatchObject([{ workspaceId: menu }]);
  expect(await search(maya, 'stollen')).toEqual([]);

  // The assistant finds the same, with its words.
  const tools = createAssistantTools({ env, actor: { surface: 'mcp', deviceId: maya.deviceId }, principalId: maya.principalId, grant: { capabilities: ['rpc.read'], scope: { kind: 'user' } },
    ledger: { recordCall: async () => undefined }, browser: new AssistantBrowser() });
  const { text } = await tools.run({ type: 'toolCall', id: 'find', name: 'find_workspaces', arguments: { query: 'sourdough timer' } });
  expect(JSON.parse(text)).toMatchObject({ matched: 1, workspaces: [{ workspaceId: oven, lifecycle: 'archived', found: [{ in: 'message' }] }] });
});

it('reads what a search names, and leaves out the words every question has', () => {
  expect(references('see https://github.com/Riverbend/Shop/issues/12 and PR 7, #8')).toEqual([
    { number: 12, kind: 'issue', repository: 'riverbend/shop' }, { number: 7, kind: 'pullRequest', repository: null }, { number: 8, kind: null, repository: null },
  ]);
  expect(searchTerms('Where did we change the Oven timer?')).toEqual(['change', 'oven', 'timer']);
  expect(searchTerms('what is it')).toEqual(['what', 'is', 'it']);
});
