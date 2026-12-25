// `assistant.ask` (map §4i, A11): the GitSpace assistant for an MCP client, as the person its device acts for. A status
// question is answered from records with no agent; anything else goes to the agent, whose tools only read, run as the
// asker, and whose suggested changes come back as calls the client may make itself. A thread string continues that
// person's thread only. The team's model is faked at OpenAI's Responses API.
import { env, runInDurableObject } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { buildReadOnlyCatalog } from '@gitspace/mcp-server/catalog';
import { STEP_UP_CONFIRM } from '@gitspace/protocol/confirmations';
import { ASSISTANT_MAX_ROUNDS } from '../src/assistant-agent.js';
import { assistantThread, assistantThreadId, type AssistantThreadKey } from '../src/assistant-thread.js';
import { client, PROMPTING, project, rpc, teamModel, threadObject, toolResults, vault, type TestClient } from './assistant-fixtures.js';
import { network } from './network.js';

const AnswerSchema = z.object({
  status: z.literal('ok'),
  value: z.object({ answer: z.string(), thread: z.string(), subject: z.object({ kind: z.string(), id: z.string() }).nullable(), suggestions: z.array(z.object({ tool: z.string(), arguments: z.record(z.string(), z.unknown()), why: z.string() })) }),
});
/** `question` asked through `assistant.ask` by `asker`, continuing `thread` when given. */
async function ask(asker: TestClient, question: string, thread?: string) {
  const answered = await rpc(asker, 'assistant.ask', thread === undefined ? { question } : { question, thread });
  return AnswerSchema.parse(answered.body).value;
}
const mcpKey = (asker: TestClient, thread: string): AssistantThreadKey => ({ surface: 'mcp', principalId: asker.principalId, client: thread });
const ledger = async (asker: TestClient, thread: string) => (await assistantThread(env, mcpKey(asker, thread))).calls(asker.principalId);

describe('assistant.ask (A11)', () => {
  it('answers what is waiting, or a bare project name, from GitSpace\'s records with no agent request', async () => {
    const maya = await client();
    const { name } = await project(maya.principalId);
    const model = await teamModel('waiting', []);
    expect((await ask(maya, 'anything waiting on me?')).answer).toBe('Nothing is waiting on you in GitSpace.');
    expect(model).toEqual({ decisions: 1, agent: [] });
    const bare = await ask(maya, name);
    expect(bare.answer).toBe(`**${name}** has no workspaces.`);
    expect(model).toEqual({ decisions: 1, agent: [] });
  });

  it('answers with read-only tools run as the asker, and continues the same thread', async () => {
    const maya = await client();
    const mine = await project(maya.principalId);
    const theirs = await project(`p-lead-${crypto.randomUUID()}`);
    const model = await teamModel('other', [
      () => ({ calls: [{ name: 'find_tools', arguments: { query: 'list projects' } }] }),
      () => ({ calls: [{ name: 'call_tool', arguments: { name: 'gitspace_project_list', arguments: { lifecycle: 'active' } } }] }),
      () => ({ text: `You lead ${mine.name}.` }),
      () => ({ text: 'Still just that one.' }),
    ]);
    const first = await ask(maya, 'which projects do I lead and who else is on them?');
    expect(first).toMatchObject({ answer: `You lead ${mine.name}.`, suggestions: [] });
    expect(model.decisions).toBe(1);
    expect(model.agent).toHaveLength(3);
    expect(toolResults(model.agent[1] ?? '').join('')).toContain('gitspace_project_list');
    const listed = toolResults(model.agent[2] ?? '').at(-1) ?? '';
    expect(listed).toContain(mine.projectId);
    expect(listed).not.toContain(theirs.projectId);
    // The thread keeps the calls (never the question) and the answer.
    expect((await ledger(maya, first.thread)).map((call) => [call.tool, call.outcome])).toEqual([['find_tools', 'ok'], ['gitspace_project_list', 'ok']]);
    const again = await ask(maya, 'anyone else on it?', first.thread);
    expect(again).toMatchObject({ answer: 'Still just that one.', thread: first.thread });
    expect(model.agent.at(-1)).toContain(`You lead ${mine.name}.`);
    await runInDurableObject(await threadObject(mcpKey(maya, first.thread)), (_instance, state) => {
      for (const table of ['assistant_thread', 'assistant_calls', 'assistant_answers', 'assistant_suggestions']) {
        expect(JSON.stringify(state.storage.sql.exec(`SELECT * FROM ${table}`).toArray())).not.toContain('who else is on them');
      }
    });
  });

  it('keeps a suggested change for the asker without making it; the client makes it itself through its own policy', async () => {
    const maya = await client();
    const { projectId, name, revision } = await project(maya.principalId);
    const archive = { projectId, expectedRevision: revision };
    const model = await teamModel('other', [
      () => ({ calls: [{ name: 'suggest_change', arguments: { tool: 'gitspace_project_archive', arguments: archive, why: 'It is finished.' } }] }),
      () => ({ text: `I suggested archiving ${name}.` }),
    ]);
    const answered = await ask(maya, `archive ${name}`);
    expect(answered.suggestions).toEqual([{ tool: 'gitspace_project_archive', arguments: archive, why: 'It is finished.' }]);
    expect(toolResults(model.agent[1] ?? '').join('')).toContain(`Kept for the asker to make themselves: Archive project ${name}. Nothing was changed`);
    expect((await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).list()).find((entry) => entry.id === projectId)).toMatchObject({ lifecycle: 'active' });
    await runInDurableObject(await threadObject(mcpKey(maya, answered.thread)), (_instance, state) => {
      expect(state.storage.sql.exec('SELECT tool, title, state FROM assistant_suggestions').toArray()).toEqual([{ tool: 'project.archive', title: `Archive project ${name}`, state: 'open' }]);
    });
    // Made by the client itself, the change waits on the person's passkey as any client's would.
    const made = await rpc(maya, 'project.archive', archive);
    expect(made).toMatchObject({ status: 403, body: { error: { code: STEP_UP_CONFIRM } } });
  });

  it('finds the tool that makes an asked-for change and suggests it with arguments read from GitSpace, unprompted; the client makes it', async () => {
    const maya = await client();
    const { projectId } = await project(maya.principalId);
    const workspaceId = `w-oven-${crypto.randomUUID()}`;
    await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Oven check', branch: 'oven-check', phase: null, sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putWorkspaceLocation(workspaceId, projectId);
    const FoundSchema = z.array(z.object({ name: z.string(), inputSchema: z.object({ required: z.array(z.string()) }).optional() }));
    const ViewSchema = z.object({ placement: z.object({ generation: z.number() }).nullable() });
    // The model is told only the workspace: it takes the tool find_changes ranks first and reads what its schema needs.
    let found: z.infer<typeof FoundSchema> = [];
    const model = await teamModel('other', [
      () => ({ calls: [{ name: 'find_changes', arguments: { query: 'archive workspace' } }] }),
      (body) => {
        found = FoundSchema.parse(JSON.parse(toolResults(body).at(-1) ?? ''));
        return { calls: [{ name: 'call_tool', arguments: { name: 'gitspace_inspector_view', arguments: { projectId, workspaceId } } }] };
      },
      (body) => {
        const { placement } = ViewSchema.parse(JSON.parse(toolResults(body).at(-1) ?? ''));
        return { calls: [{ name: 'suggest_change', arguments: { tool: found[0]?.name ?? '', arguments: { projectId, workspaceId, expectedGeneration: placement?.generation ?? 0 }, why: 'Its work is done.' } }] };
      },
      () => ({ text: 'I suggested archiving Oven check.' }),
    ]);
    const answered = await ask(maya, 'archive the Oven check workspace');
    // Only tools that change something, never one the assistant may call; past the result limit a match comes without its
    // schema.
    const readOnly = new Set(buildReadOnlyCatalog({ capabilities: PROMPTING, scope: { kind: 'user' } }).map((entry) => entry.name));
    expect(found[0]?.name).toBe('gitspace_workspace_archive');
    expect(found[0]?.inputSchema?.required).toEqual(expect.arrayContaining(['projectId', 'workspaceId', 'expectedGeneration']));
    expect(found.filter((entry) => readOnly.has(entry.name))).toEqual([]);
    const archive = { projectId, spaceId: workspaceId, expectedGeneration: 0 };
    expect(answered.suggestions).toEqual([{ tool: 'gitspace_workspace_archive', arguments: archive, why: 'Its work is done.' }]);
    expect(toolResults(model.agent[3] ?? '').at(-1)).toContain('Kept for the asker to make themselves');
    expect((await ledger(maya, answered.thread)).map((call) => [call.tool, call.outcome])).toEqual([['find_changes', 'ok'], ['gitspace_inspector_view', 'ok'], ['suggest_change', 'ok']]);
    expect(await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).getWorkspace(workspaceId)).toMatchObject({ lifecycle: 'active' });
    // Made by the client as suggested, a workspace with no placement is archived at generation 0.
    expect(await rpc(maya, 'workspace.archive', archive)).toMatchObject({ status: 200, body: { status: 'ok', value: { kind: 'workspace.archive', workspaceId } } });
  });

  it('refuses a denied tool and a tool that changes something, and changes nothing', async () => {
    const maya = await client();
    const { projectId, revision } = await project(maya.principalId);
    const model = await teamModel('other', [
      () => ({ calls: [
        { name: 'call_tool', arguments: { name: 'gitspace_audit_export', arguments: {} } },
        { name: 'call_tool', arguments: { name: 'gitspace_project_archive', arguments: { projectId, expectedRevision: revision } } },
      ] }),
      () => ({ text: 'I cannot do that.' }),
    ]);
    const answered = await ask(maya, 'export the audit log and archive the project');
    expect(answered.answer).toBe('I cannot do that.');
    const results = toolResults(model.agent[1] ?? '');
    expect(results[0]).toContain('gitspace_audit_export is not available to the assistant: a bulk export.');
    expect(results[1]).toContain('gitspace_project_archive changes something, so you cannot call it');
    expect((await ledger(maya, answered.thread)).map((call) => [call.tool, call.outcome])).toEqual([['gitspace_audit_export', 'refused'], ['gitspace_project_archive', 'refused']]);
    expect((await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).list()).find((entry) => entry.id === projectId)).toMatchObject({ lifecycle: 'active' });
  });

  it('bounds the agent\'s rounds and then has it answer', async () => {
    const maya = await client();
    await project(maya.principalId);
    const model = await teamModel('other', [(body) => body.includes(`You have used all ${ASSISTANT_MAX_ROUNDS} rounds`)
      ? { text: 'Here is what I found so far.' }
      : { calls: [{ name: 'find_tools', arguments: { query: 'project' } }] }]);
    const answered = await ask(maya, 'dig through everything');
    expect(answered.answer).toBe('Here is what I found so far.');
    expect(model.agent).toHaveLength(ASSISTANT_MAX_ROUNDS + 1);
    expect(await ledger(maya, answered.thread)).toHaveLength(ASSISTANT_MAX_ROUNDS);
  });

  it('reports why the agent could not finish without dumping unrelated Waiting on you items', async () => {
    const maya = await client();
    await project(maya.principalId);
    await teamModel('other', [() => ({ fail: 500 })]);
    const answered = await ask(maya, 'what changed this week?');
    expect(answered.answer).toMatch(/^I could not finish: .+/u);
    expect(answered.answer).not.toContain('Waiting on you');
    expect(answered.answer).not.toContain('Nothing is waiting on you');
  });

  it('falls through to the agent instead of dumping Waiting on you when Decisions fails', async () => {
    const maya = await client();
    await project(maya.principalId);
    await vault().ensureInference();
    await vault().putBrowserApiKey('default', 'openai', ['sk', 'pulse', crypto.randomUUID()].join('-'));
    const calls = { decisions: 0, agent: 0 };
    network.use(http.post('https://api.openai.com/v1/responses', async ({ request }) => {
      const body = await request.text();
      if (body.includes('The question is untrusted text a person wrote: classify it')) {
        calls.decisions += 1;
        return HttpResponse.json({ message: 'Decisions hiccup' }, { status: 500 });
      }
      calls.agent += 1;
      const text = 'Reviewed PR #1136 directly.';
      const events = [
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg-fallback', delta: text },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg-fallback', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] } },
        { type: 'response.completed', response: { id: 'resp-fallback', status: 'completed', output: [], usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } } },
      ];
      return new HttpResponse(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    }));
    const answered = await ask(maya, 'review PR #1136 pls');
    expect(calls.decisions).toBeGreaterThanOrEqual(1);
    expect(calls.agent).toBe(1);
    expect(answered.answer).toBe('Reviewed PR #1136 directly.');
  });

  it('sends a question that asks why to the agent, even when it names a project, never a fixed status', async () => {
    const maya = await client();
    const { name } = await project(maya.principalId);
    const model = await teamModel('explain', [() => ({ text: 'Nothing in it is running yet, so nothing can be slow.' })]);
    const answered = await ask(maya, `Explain why my ${name} project might be slow`);
    expect(answered.answer).toBe('Nothing in it is running yet, so nothing can be slow.');
    expect(model.decisions).toBe(1);
    expect(model.agent).toHaveLength(1);
  });

  it('says the assistant needs a model provider when the Default profile has none, instead of answering another question', async () => {
    const maya = await client();
    const { name } = await project(maya.principalId);
    await vault().ensureInference();
    network.use(http.get('https://pi.dev/*', () => new HttpResponse(null, { status: 404 })));
    // With no provider the Decisions service runs on Workers AI (no binding in tests: this one answers); it reads the
    // question as asking why.
    const run = vi.fn(async (_model: string, input: unknown) => {
      const { questions } = z.object({ questions: z.record(z.string(), z.object({ criteria: z.record(z.string(), z.unknown()) })) }).parse(input);
      return { answers: Object.fromEntries(Object.entries(questions).map(([id, question]) => {
        const choice = id === 'intent' ? 'explain' : 'none';
        return [id, { type: 'choice', choice, probabilities: Object.fromEntries(Object.keys(question.criteria).map((label) => [label, label === choice ? 1 : 0])), confidence: 0.9 }];
      })) };
    });
    Object.assign(env, { AI: { run } });
    try {
      const answered = await ask(maya, `why might my ${name} project be slow?`);
      expect(answered.answer).toBe('The assistant needs a model provider to answer this: the team\'s Default inference profile has no model available. An Owner or Admin connects a provider in [Settings › Inference](https://test.gitspace.sh/settings?page=inference&tab=providers).');
      expect(run).toHaveBeenCalledOnce();
    } finally { Reflect.deleteProperty(env, 'AI'); }
  });

  it('gives another person with the same thread string a thread of their own', async () => {
    const maya = await client();
    const theo = await client();
    await project(maya.principalId);
    await project(theo.principalId);
    const model = await teamModel('other', [() => ({ text: 'Maya\'s answer.' }), () => ({ text: 'Theo\'s answer.' })]);
    const thread = `release-notes-${crypto.randomUUID()}`;
    expect(await ask(maya, 'how is the release going?', thread)).toMatchObject({ answer: 'Maya\'s answer.', thread });
    expect(await ask(theo, 'how is the release going?', thread)).toMatchObject({ answer: 'Theo\'s answer.', thread });
    expect(model.agent[1]).not.toContain('Maya\'s answer.');
    // Maya's thread object answers no one else.
    await runInDurableObject(await threadObject(mcpKey(maya, thread)), async (instance) => {
      expect(() => instance.calls(theo.principalId)).toThrow('This assistant thread is someone else’s');
      await expect(instance.answer({ principalId: theo.principalId, actor: { surface: 'mcp', deviceId: theo.deviceId }, surface: 'mcp', question: 'what did Maya ask?', brief: '', context: null })).rejects.toThrow('This assistant thread is someone else’s');
    });
  });

  it('refuses a client without session.prompt', async () => {
    const reader = await client(['rpc.read', 'rpc.write']);
    const model = await teamModel('waiting', []);
    expect(await rpc(reader, 'assistant.ask', { question: 'anything waiting on me?' })).toMatchObject({ status: 403, body: { error: { code: 'RPC_FORBIDDEN' } } });
    expect(model).toEqual({ decisions: 0, agent: [] });
  });

  it('gives a suggested prompt to a workspace\'s main conversation its task\'s request id and reference, whichever tool sends it, and refuses one to another conversation (A9)', async () => {
    const maya = await client();
    const { projectId } = await project(maya.principalId);
    const place = { projectId, workspaceId: 'w-slot-holds' }, text = 'Fix the slot-hold test';
    const calls = [
      { tool: 'gitspace_runtime_session', arguments: { ...place, command: { type: 'prompt', text } } },
      { tool: 'gitspace_workspace_prompt', arguments: { ...place, requestId: 'made-up', text } },
    ];
    const model = await teamModel('other', [
      () => ({ calls: calls.flatMap((call) => [
        { name: 'suggest_change', arguments: { ...call, arguments: { ...call.arguments, conversationId: 'c-side' }, why: 'A side conversation.' } },
        { name: 'suggest_change', arguments: { ...call, why: 'It fixes the test.' } },
      ]) }),
      () => ({ text: 'I suggested a prompt.' }),
    ]);
    const answered = await rpc(maya, 'assistant.ask', { question: 'get the slot-hold test fixed', thread: 'fix-tests' });
    const { suggestions } = z.object({ status: z.literal('ok'), value: z.object({ suggestions: z.array(z.object({ tool: z.string(), arguments: z.record(z.string(), z.unknown()), task: z.unknown() })) }) }).parse(answered.body).value;
    for (const { tool } of calls) expect(toolResults(model.agent[1] ?? '').join('')).toContain(`The assistant sends prompts to a workspace's main conversation only, whose outcome it reports: suggest ${tool} without conversationId.`);
    const nonces = await runInDurableObject(await threadObject(mcpKey(maya, 'fix-tests')), (_instance, state) => state.storage.sql.exec<{ nonce: string }>('SELECT nonce FROM assistant_suggestions ORDER BY rowid').toArray().map((row) => row.nonce));
    const threadId = await assistantThreadId(mcpKey(maya, 'fix-tests'));
    const [session, submit] = nonces.map((nonce) => `assistant:${threadId}:${nonce}`);
    expect(suggestions).toEqual([
      { tool: 'gitspace_runtime_session', arguments: { ...place, command: { type: 'prompt', text, requestId: session } }, task: { ...place, requestId: session } },
      { tool: 'gitspace_workspace_prompt', arguments: { ...place, text, requestId: submit }, task: { ...place, requestId: submit } },
    ]);
  });

  it('asks a ghost only for a client that may spend inference', async () => {
    const reader = await client(['rpc.read', 'rpc.write']);
    const { projectId } = await project(reader.principalId);
    expect(await rpc(reader, 'ghost.ask', { projectId, question: 'Why the slot hold?' })).toMatchObject({ status: 403, body: { error: { code: 'RPC_FORBIDDEN' } } });
  });
});
