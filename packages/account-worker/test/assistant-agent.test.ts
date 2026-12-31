// The GitSpace assistant's agent (map §4b-§4d, A4): it answers from what GitSpace's records already say, calls only
// read-only tools and make_change as the asker (never with a secret value), cuts long results,
// stops calling tools after ASSISTANT_MAX_ROUNDS, fails with its reason, records what it spent under `assistant`, and
// runs one answer at a time per thread. The model is a scripted fixture, or the team's model faked at OpenAI.
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { AssistantMessage, Context, ToolCall } from '@earendil-works/pi-ai';
import { ASSISTANT_MAX_ROUNDS, assistantInstructions, runAssistantAgent, type AssistantModel } from '../src/assistant-agent.js';
import { AssistantBrowser } from '../src/assistant-browser.js';
import { ASSISTANT_RESULT_BYTES, createAssistantTools, rankTools, type AssistantTools } from '../src/assistant-tools.js';
import { buildReadOnlyCatalog, type CatalogEntry } from '@gitspace/mcp-server/catalog';
import { assistantThread, type AssistantThreadKey } from '../src/assistant-thread.js';
import { client, project, PROMPTING, teamModel, threadObject, vault, workspace, type TestClient } from './assistant-fixtures.js';
import type { DeviceCapability } from '@gitspace/protocol';
import type { McpWay } from '@gitspace/protocol/mcp-way';

const usage = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 } };
function reply(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): AssistantMessage {
  return { role: 'assistant', content, api: 'openai-responses', provider: 'openai', model: 'fake', usage, stopReason, timestamp: Date.now() };
}
const call = (id: string, name: string, args: ToolCall['arguments']): ToolCall => ({ type: 'toolCall', id, name, arguments: args });

/** A model that answers each request with the next scripted reply (the last one again past the end); every request's
 * context is kept. */
function scripted(replies: Array<(context: Context) => AssistantMessage>) {
  const contexts: Context[] = [];
  const model: AssistantModel = {
    name: 'openai/fake', profileId: 'default', seesPictures: false,
    async respond(context) {
      contexts.push(structuredClone(context));
      const next = replies[Math.min(contexts.length, replies.length) - 1];
      if (!next) throw new Error('No scripted reply');
      return next(context);
    },
  };
  return { model, contexts };
}
const toolText = (context: Context | undefined) => (context?.messages ?? []).flatMap((message) => message.role === 'toolResult' ? message.content.flatMap((part) => part.type === 'text' ? [part.text] : []) : []);
const NO_PLUGINS = { used: [], keepPrivate: false };

/** `asker`'s thread `thread`, opened, and an answer to `prompt` with `model`; its usage recorded in the vault. */
async function answer(asker: TestClient, model: AssistantModel, prompt = 'The question:\nhow is it going?') {
  const key: AssistantThreadKey = { surface: 'mcp', principalId: asker.principalId, client: crypto.randomUUID() };
  const thread = await assistantThread(env, key);
  await thread.open(key);
  const tools = createAssistantTools({
    env, actor: { surface: 'mcp', deviceId: asker.deviceId }, principalId: asker.principalId, grant: { capabilities: PROMPTING, scope: { kind: 'user' } },
    ledger: { recordCall: (principalId, recorded) => thread.recordCall(principalId, recorded) }, browser: new AssistantBrowser(),
  });
  const result = await runAssistantAgent({ model, tools, system: assistantInstructions('mcp'), prompt, signal: new AbortController().signal, recordUsage: async (spent) => vault().recordServiceUsage(spent) });
  return { result, thread, key };
}

describe('the assistant\'s agent (A4)', () => {
  it('answers from what the records already say without a tool call, and records its spend under assistant', async () => {
    const maya = await client();
    const spentBefore = (await vault().serviceUsage('default', 1)).filter((row) => row.service === 'assistant').reduce((sum, row) => sum + row.requests, 0);
    const { model, contexts } = scripted([() => reply([{ type: 'text', text: 'Nothing is waiting on you.' }], 'stop')]);
    const { result } = await answer(maya, model, 'What GitSpace\'s records say now:\nNothing is waiting on you in GitSpace.\n\nThe question:\nanything for me?');
    expect(result).toEqual({ status: 'answered', text: 'Nothing is waiting on you.', rounds: 0, changes: [], plugins: NO_PLUGINS });
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.tools?.map((tool) => tool.name)).toEqual(['find_tools', 'call_tool', 'find_workspaces', 'ask_ghost', 'read_skill', 'find_changes', 'make_change', 'browse']);
    const rows = (await vault().serviceUsage('default', 1)).filter((row) => row.service === 'assistant');
    expect(rows.reduce((sum, row) => sum + row.requests, 0)).toBe(spentBefore + 1);
    expect(rows.find((row) => row.model === 'openai/fake')).toMatchObject({ workspaceId: '' });
  });

  it('makes a change only with make_change, which leaves one that needs a passkey to the asker; one carrying a secret value is refused', async () => {
    const maya = await client();
    const { projectId, name, revision } = await project(maya.principalId);
    const secret = ['figma', crypto.randomUUID()].join('-');
    const { model, contexts } = scripted([
      () => reply([
        call('direct', 'call_tool', { name: 'gitspace_project_archive', arguments: { projectId, expectedRevision: revision } }),
        call('secret', 'make_change', { tool: 'gitspace_secrets_personal_set', arguments: { projectId, name: 'FIGMA_TOKEN', value: secret }, why: 'You need it.' }),
        call('change', 'make_change', { tool: 'gitspace_project_archive', arguments: { projectId, expectedRevision: revision }, why: 'It is done.' }),
      ], 'toolUse'),
      () => reply([{ type: 'text', text: 'It waits for your passkey.' }], 'stop'),
    ]);
    const { result, key } = await answer(maya, model);
    const results = toolText(contexts[1]);
    expect(results[0]).toBe('gitspace_project_archive changes something: use make_change.');
    expect(results[1]).toBe('gitspace_secrets_personal_set carries a secret value, which never passes through the assistant: the asker enters it in GitSpace themselves.');
    expect(results[2]).toContain(`Not made yet: Archive project ${name} waits for the asker's passkey.`);
    expect(result).toMatchObject({ status: 'answered', changes: [{ tool: 'project.archive', argsJson: JSON.stringify({ projectId, expectedRevision: revision }), why: 'It is done.', outcome: { status: 'confirm' } }] });
    expect((await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).list()).find((entry) => entry.id === projectId)).toMatchObject({ lifecycle: 'active' });
    await runInDurableObject(await threadObject(key), (_instance, state) => {
      expect(JSON.stringify(state.storage.sql.exec('SELECT * FROM assistant_calls').toArray())).not.toContain(secret);
    });
  });

  it('cuts a result past ASSISTANT_RESULT_BYTES and says so', async () => {
    const maya = await client();
    await runInDurableObject(vault(), (_instance, state) => {
      for (let index = 0; index < 320; index++) {
        state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status) VALUES (?, 'person', ?, ?, 'member', 'active')", `p-crowd-${crypto.randomUUID()}`, `Crowd member ${index} ${'x'.repeat(40)}`, Date.now());
      }
    });
    const { model, contexts } = scripted([
      () => reply([call('people', 'call_tool', { name: 'gitspace_people_list', arguments: {} })], 'toolUse'),
      () => reply([{ type: 'text', text: 'Many people.' }], 'stop'),
    ]);
    const { thread } = await answer(maya, model);
    const [listed] = toolText(contexts[1]);
    expect(listed).toMatch(new RegExp(`\\n\\[Cut at ${ASSISTANT_RESULT_BYTES} of [0-9]+ bytes: ask for less, with a narrower input or a page\\.\\]$`, 'u'));
    expect(new TextEncoder().encode(listed).byteLength).toBeLessThan(ASSISTANT_RESULT_BYTES + 200);
    const [recorded] = await thread.calls(maya.principalId);
    expect(recorded).toMatchObject({ tool: 'gitspace_people_list', outcome: 'ok' });
    expect(recorded?.resultBytes).toBeGreaterThan(ASSISTANT_RESULT_BYTES);
  });

  it('stops calling tools after the round cap, refuses the calls past it, then ends with what it wrote', async () => {
    const maya = await client();
    const { model, contexts } = scripted([() => reply([{ type: 'text', text: 'Still looking.' }, call(crypto.randomUUID(), 'find_tools', { query: 'project' })], 'toolUse')]);
    const { result, thread } = await answer(maya, model);
    // Every round of calls, the request told to answer, and one more after its calls were refused.
    expect(contexts).toHaveLength(ASSISTANT_MAX_ROUNDS + 2);
    expect(JSON.stringify(contexts[ASSISTANT_MAX_ROUNDS]?.messages.at(-1))).toContain(`You have used all ${ASSISTANT_MAX_ROUNDS} rounds of tool calls`);
    expect(toolText(contexts.at(-1)).at(-1)).toBe(`No tool calls left: all ${ASSISTANT_MAX_ROUNDS} rounds are used. Answer from what you read.`);
    expect(result).toEqual({ status: 'answered', text: 'Still looking.', rounds: ASSISTANT_MAX_ROUNDS, changes: [], plugins: NO_PLUGINS });
    expect(await thread.calls(maya.principalId)).toHaveLength(ASSISTANT_MAX_ROUNDS);
  });

  it('searches workspaces and linked PRs via find_workspaces without truncating on large projects', async () => {
    const maya = await client();
    const { projectId } = await project(maya.principalId);
    const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
    const baseRev = (await authority.directoryPublication())!.cursor;
    for (let i = 1; i <= 35; i++) {
      const name = i === 32 ? 'PR #854: ORD-15819' : i === 34 ? 'Review PR 856' : `worktree-item-${i}`;
      const branch = i === 32 ? 'port/ord-15819' : i === 34 ? 'pr-856-fix' : `feat/item-${i}`;
      await authority.putWorkspace({
        id: `ws-${i}-${crypto.randomUUID().slice(0, 6)}`,
        projectId,
        kind: 'worktree',
        name,
        branch,
        phase: i >= 32 ? 'review' : 'code',
        sourceKind: 'base',
        sourceRef: 'main',
        lifecycle: 'active',
        goalId: null,
        sourceCommit: null,
        expectedRevision: 0,
      });
    }
    const pub = (await authority.directoryPublication())!;
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).publishDirectory({ ...pub, cursor: baseRev + 100 });
    const { model, contexts } = scripted([
      () => reply([call('search', 'find_workspaces', { projectId, prNumbers: [854, 855, 856] })], 'toolUse'),
      () => reply([{ type: 'text', text: '#854 and #856 have review workspaces; #855 does not.' }], 'stop'),
    ]);
    const { result } = await answer(maya, model, 'Do we have review workspaces for #854, #855, #856?');
    expect(result.status).toBe('answered');
    const [foundRaw] = toolText(contexts[1]);
    const found = JSON.parse(foundRaw ?? '{}') as { totalInScope: number; matched: number; byPr: Record<string, Array<{ name: string; phase: string }>> };
    expect(found.totalInScope).toBe(35);
    expect(found.matched).toBe(2);
    expect(found.byPr['854']?.map((w) => w.name)).toEqual(['PR #854: ORD-15819']);
    expect(found.byPr['855']).toEqual([]);
    expect(found.byPr['856']?.map((w) => w.name)).toEqual(['Review PR 856']);
  });

  it('fails with the model\'s error', async () => {
    const maya = await client();
    const { model } = scripted([() => { throw new Error('The provider is down'); }]);
    expect((await answer(maya, model)).result).toEqual({ status: 'failed', reason: 'The provider is down', changes: [], plugins: NO_PLUGINS });
  });

  it('has no tool to change anything, or for plugins, when the app its person speaks through was not given that', async () => {
    const maya = await client();
    const { projectId } = await project(maya.principalId), oven = await workspace(projectId, 'oven');
    const speaking = (capabilities: DeviceCapability[], way: McpWay) => createAssistantTools({
      env, actor: { surface: 'mcp', deviceId: maya.deviceId }, principalId: maya.principalId, grant: { capabilities, scope: { kind: 'user' }, way }, ledger: { async recordCall() {} }, browser: new AssistantBrowser(),
    });
    const names = (tools: AssistantTools) => tools.definitions.map(({ name }) => name).filter((name) => /change|plugin/u.test(name));
    expect(names(speaking(PROMPTING, { kind: 'agent', plugins: true }))).toEqual(['find_changes', 'make_change', 'find_plugin_tools', 'use_plugin_tool']);
    const looking = speaking(['rpc.read', 'session.prompt'], { kind: 'agent', plugins: false });
    expect(names(looking)).toEqual([]);
    // It may ask, which takes the permission to write to agents: the assistant writes to none for it all the same.
    expect(await looking.run(call('write', 'make_change', { tool: 'gitspace_workspace_prompt', arguments: { projectId, workspaceId: oven, text: 'Stop' }, why: 'You asked.' }))).toMatchObject({ isError: true });
    expect(looking.changes).toEqual([]);
    const told = assistantInstructions('mcp', undefined, false, looking.gives);
    expect(told).toContain('You may only look');
    expect(told).not.toMatch(/make_change|use_plugin_tool/u);
  });
  it('answers one question at a time in a thread', async () => {
    const maya = await client();
    let active = 0;
    let most = 0;
    await teamModel('other', [() => ({ text: 'Done.' })], async () => {
      active += 1;
      most = Math.max(most, active);
      // A real wait: a second run's request would arrive through the network fake meanwhile, and its absence has no
      // event to await.
      await scheduler.wait(50);
      active -= 1;
    });
    const key: AssistantThreadKey = { surface: 'mcp', principalId: maya.principalId, client: crypto.randomUUID() };
    const thread = await assistantThread(env, key);
    await thread.open(key);
    const request = { principalId: maya.principalId, actor: { surface: 'mcp' as const, deviceId: maya.deviceId }, surface: 'mcp' as const, question: 'how is it going?', brief: '', context: null };
    const answers = await Promise.all([thread.answer(request), thread.answer(request)]);
    expect(answers.map((answered) => answered.status)).toEqual(['answered', 'answered']);
    expect(most).toBe(1);
  });

  it('finds the tool named for a word before tools that only mention it, in the real catalog too', () => {
    const entry = (name: string, description: string): CatalogEntry => ({ name, path: name, tool: { name, description, inputSchema: { type: 'object' } } });
    const entries = [
      entry('gitspace_scripts_list', 'List the scripts of your projects waiting for approval.'),
      entry('gitspace_people_list', 'List the people of the team and the projects each is in.'),
      entry('gitspace_audit_list', 'Read the audit log of your projects.'),
      entry('gitspace_project_list', 'Read what you can see.'),
      entry('gitspace_needs_you_list', 'List what needs you.'),
    ];
    expect(rankTools(entries, 'list projects', 8).map((found) => found.name)).toEqual(['gitspace_project_list', 'gitspace_scripts_list', 'gitspace_people_list', 'gitspace_audit_list', 'gitspace_needs_you_list']);
    expect(rankTools(entries, 'projects', 2).map((found) => found.name)).toEqual(['gitspace_project_list', 'gitspace_scripts_list']);
    expect(rankTools(entries, 'deploy', 8)).toEqual([]);
    // The catalog the agent searches: its project list first for the same question.
    expect(rankTools(buildReadOnlyCatalog({ capabilities: PROMPTING, scope: { kind: 'user' } }), 'list projects', 8)[0]?.name).toBe('gitspace_project_list');
  });

  it('returns a compact pruned inputSchema for exact-name find_changes matches larger than ASSISTANT_RESULT_BYTES (gitspace_runtime_session)', async () => {
    const { createAssistantTools } = await import('../src/assistant-tools.js');
    const tools = createAssistantTools({
      env,
      actor: { surface: 'slack', teamId: 'T1', slackUserId: 'U1' },
      principalId: env.ACCOUNT_ID,
      grant: { capabilities: ['rpc.read', 'rpc.write', 'session.prompt'], scope: { kind: 'user' } },
      ledger: { async recordCall() {} }, browser: new AssistantBrowser(),
    });
    const res = await tools.run({ type: 'toolCall', id: 'c1', name: 'find_changes', arguments: { query: 'gitspace_runtime_session' } });
    expect(res.isError).toBe(false);
    const parsed = JSON.parse(res.text) as Array<{ name: string; inputSchema?: { properties?: Record<string, unknown>; note?: string } }>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.name).toBe('gitspace_runtime_session');
    expect(parsed[0]?.inputSchema).toBeDefined();
    expect(parsed[0]?.inputSchema?.note).toContain('gitspace_workspace_prompt');
  });
});
