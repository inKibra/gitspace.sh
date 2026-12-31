// The GitSpace assistant for an app over MCP (map §4i, A11): `assistant.ask` as the person its device acts for, and
// `assistant.wait`. A status question is answered from records with no agent; anything else goes to the agent, which runs
// as the asker, makes the changes its connection may make, and goes on when the call that asked has ended. A thread
// string continues that person's thread only. The team's model is faked at OpenAI's Responses API.
import { env, runInDurableObject } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { buildReadOnlyCatalog } from '@gitspace/mcp-server/catalog';
import { ASSISTANT_MAX_ROUNDS } from '../src/assistant-agent.js';
import { assistantThread, assistantThreadId, type AssistantThreadKey } from '../src/assistant-thread.js';
import { client, PROMPTING, project, rpc, teamModel, threadObject, toolResults, vault, workspace, type TestClient } from './assistant-fixtures.js';
import { ask as boardAsk, index, report, workspaces } from './board-fixtures.js';
import { network } from './network.js';

const PlaceSchema = z.object({ projectId: z.string(), workspaceId: z.string(), name: z.string(), url: z.string() });
const AnswerSchema = z.object({
  status: z.literal('ok'),
  value: z.object({
    thread: z.string(), state: z.string(), answer: z.string().nullable(), subject: z.object({ kind: z.string(), id: z.string() }).nullable(),
    changes: z.array(z.object({ title: z.string(), state: z.string(), reason: z.string().nullable(), confirmUrl: z.string().nullable(), workspace: PlaceSchema.nullable() })),
    agents: z.array(PlaceSchema.extend({ working: z.boolean(), state: z.string(), needsYou: z.boolean(), said: z.string().nullable() })),
  }),
});
/** `question` asked through `assistant.ask` by `asker`, continuing `thread` when given. */
async function ask(asker: TestClient, question: string, thread?: string) {
  const answered = await rpc(asker, 'assistant.ask', thread === undefined ? { question } : { question, thread });
  return AnswerSchema.parse(answered.body).value;
}
const mcpKey = (asker: TestClient, thread: string): AssistantThreadKey => ({ surface: 'mcp', principalId: asker.principalId, client: thread });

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

  it('says what the asker has to do as the Board does, finished agents too, and keeps an overview of many workspaces short', async () => {
    const maya = await client();
    const { projectId } = await project(maya.principalId, 'Crumb'), finished = ['till', 'menu', 'rota', 'shop', 'crate', 'sign'];
    const id = await workspaces(projectId, ['quiet', 'baking', ...finished, 'oven']);
    for (const name of [...finished, 'oven']) await index().claimHandle({ workspaceId: id(name), principalId: maya.principalId, via: 'claim' });
    await report(projectId, id('oven'), 'orange', [boardAsk('Rye or wheat?')]);
    await report(projectId, id('baking'), 'green');
    for (const name of finished) await report(projectId, id(name), 'blue');

    const model = await teamModel('waiting', []);
    const { answer } = await ask(maya, 'what do I have to do?');
    expect(answer).toMatch(/^Waiting on you:\n- \*\*Crumb\*\* · \[oven\]\(\S+\): question “Rye or wheat\?”\n\n6 agents finished, so it is your turn: /u);
    expect(answer).toMatch(/ and 1 more\.$/u);
    await teamModel('overview', []);
    const overview = (await ask(maya, 'how is everything?')).answer ?? '';
    expect(overview).toMatch(/^Your projects:\n- \*\*Crumb\*\*: 9 workspaces, 7 need you, 1 working: .+ and 6 more$/u);
    expect(overview.match(/\]\(/gu)).toHaveLength(3);
    expect(overview).not.toContain('quiet');
    expect(model.agent).toEqual([]);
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
    expect(first).toMatchObject({ state: 'answered', answer: `You lead ${mine.name}.`, changes: [], agents: [] });
    expect(model.decisions).toBe(1);
    expect(model.agent).toHaveLength(3);
    expect(toolResults(model.agent[1] ?? '').join('')).toContain('gitspace_project_list');
    const listed = toolResults(model.agent[2] ?? '').at(-1) ?? '';
    expect(listed).toContain(mine.projectId);
    expect(listed).not.toContain(theirs.projectId);
    const again = await ask(maya, 'anyone else on it?', first.thread);
    expect(again).toMatchObject({ answer: 'Still just that one.', thread: first.thread });
    expect(model.agent.at(-1)).toContain(`You lead ${mine.name}.`);
  });

  it('leaves a change that needs a passkey to its person, with the page where they confirm it', async () => {
    const maya = await client();
    const { projectId, name, revision } = await project(maya.principalId);
    await teamModel('other', [
      () => ({ calls: [{ name: 'make_change', arguments: { tool: 'gitspace_project_archive', arguments: { projectId, expectedRevision: revision }, why: 'It is finished.' } }] }),
      () => ({ text: `Confirm it to archive ${name}.` }),
    ]);
    expect((await ask(maya, `archive ${name}`)).changes).toMatchObject([{ title: `Archive project ${name}`, state: 'confirm', confirmUrl: expect.stringContaining('/confirm') }]);
    expect((await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).list()).find((entry) => entry.id === projectId)).toMatchObject({ lifecycle: 'active' });
  });

  it('changes nothing for a connection that may only look', async () => {
    const maya = await client(['rpc.read', 'session.prompt']);
    const { projectId } = await project(maya.principalId), oven = await workspace(projectId, 'oven');
    const model = await teamModel('other', [
      () => ({ calls: [{ name: 'make_change', arguments: { tool: 'gitspace_workspace_rename', arguments: { workspaceId: oven, name: 'Ovens' }, why: 'You asked.' } }] }),
      () => ({ text: 'I may not change that.' }),
    ]);
    expect((await ask(maya, 'rename oven to Ovens')).changes).toEqual([]);
    expect(toolResults(model.agent[1] ?? '').at(-1)).toContain('There is no GitSpace tool gitspace_workspace_rename the asker may call');
    expect((await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).getWorkspace(oven))?.name).toBe('oven');
  });

  it('finds the tool that makes an asked-for change and makes it with arguments read from GitSpace', async () => {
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
        return { calls: [{ name: 'make_change', arguments: { tool: found[0]?.name ?? '', arguments: { projectId, workspaceId, expectedGeneration: placement?.generation ?? 0 }, why: 'Its work is done.' } }] };
      },
      () => ({ text: 'I archived Oven check.' }),
    ]);
    const answered = await ask(maya, 'archive the Oven check workspace');
    // Only tools that change something, never one the assistant may call; past the result limit a match comes without its
    // schema.
    const readOnly = new Set(buildReadOnlyCatalog({ capabilities: PROMPTING, scope: { kind: 'user' } }).map((entry) => entry.name));
    expect(found[0]?.name).toBe('gitspace_workspace_archive');
    expect(found[0]?.inputSchema?.required).toEqual(expect.arrayContaining(['projectId', 'workspaceId', 'expectedGeneration']));
    expect(found.filter((entry) => readOnly.has(entry.name))).toEqual([]);
    expect(answered.changes).toMatchObject([{ state: 'done', workspace: { projectId, workspaceId, name: 'Oven check' } }]);
    expect(toolResults(model.agent[3] ?? '').at(-1)).toContain('Made: ');
    expect(await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).visibleOperations()).toMatchObject([{ kind: 'workspace.archive', workspaceId }]);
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
    expect(results[1]).toBe('gitspace_project_archive changes something: use make_change.');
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
  });

  it('reports why the agent could not finish without dumping unrelated Waiting on you items', async () => {
    const maya = await client();
    await project(maya.principalId);
    await teamModel('other', [() => ({ fail: 500 })]);
    const answered = await ask(maya, 'what changed this week?');
    expect(answered.state).toBe('failed');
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
      expect(answered.answer).toBe('Your personal agent needs a model provider to answer this: the inference profile it uses has no model available. An Owner or Admin connects a provider in [Settings › Inference](https://test.gitspace.sh/settings?page=inference).');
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
      await expect(instance.threadWait(theo.principalId, 0)).rejects.toThrow('This assistant thread is someone else’s');
    });
  });

  it('refuses a client without session.prompt', async () => {
    const reader = await client(['rpc.read', 'rpc.write']);
    const model = await teamModel('waiting', []);
    expect(await rpc(reader, 'assistant.ask', { question: 'anything waiting on me?' })).toMatchObject({ status: 403, body: { error: { code: 'RPC_FORBIDDEN' } } });
    expect(model).toEqual({ decisions: 0, agent: [] });
  });

  it('refuses a prompt to a conversation of a workspace other than its main one, whichever tool sends it (A9)', async () => {
    const maya = await client();
    const { projectId } = await project(maya.principalId);
    const place = { projectId, workspaceId: 'w-slot-holds', conversationId: 'c-side' }, text = 'Fix the slot-hold test';
    const calls = [
      { tool: 'gitspace_runtime_session', arguments: { ...place, command: { type: 'prompt', text } } },
      { tool: 'gitspace_workspace_prompt', arguments: { ...place, requestId: 'made-up', text } },
    ];
    const model = await teamModel('other', [
      () => ({ calls: calls.map((call) => ({ name: 'make_change', arguments: { ...call, why: 'A side conversation.' } })) }),
      () => ({ text: 'I could not send it.' }),
    ]);
    expect((await ask(maya, 'get the slot-hold test fixed')).changes).toEqual([]);
    for (const { tool } of calls) expect(toolResults(model.agent[1] ?? '').join('')).toContain(`The assistant sends prompts to a workspace's main conversation only, whose outcome it reports: use ${tool} without conversationId.`);
  });

  it('goes on with an answer after the call that asked for it has ended, and gives it to whoever waits', async () => {
    const maya = await client();
    await project(maya.principalId);
    const slow = Promise.withResolvers<void>();
    await teamModel('other', [() => ({ text: 'The rye is out.' })], () => slow.promise);
    const key = mcpKey(maya, 'slow'), thread = await assistantThread(env, key), viewer = { principalId: maya.principalId, accountRole: 'member' } as const;
    await thread.threadAsk(key, { id: crypto.randomUUID(), question: 'is the rye out?', place: null, deviceId: maya.deviceId, viewer, mcpThread: await assistantThreadId(key) });
    expect(await thread.threadWait(maya.principalId, 0)).toMatchObject({ state: 'answering' });
    const waiting = rpc(maya, 'assistant.wait', { thread: 'slow' });
    slow.resolve();
    expect(AnswerSchema.parse((await waiting).body).value).toMatchObject({ state: 'answered', answer: 'The rye is out.', agents: [] });
  });

  it('waits for the agent of a workspace it started, until that agent has finished', async () => {
    const maya = await client();
    const { projectId } = await project(maya.principalId, 'Crumb'), id = await workspaces(projectId, ['oven']);
    await teamModel('other', [() => ({ text: 'An agent is on it.' })]);
    const { thread } = await ask(maya, 'have somebody fix the oven');
    // As a workspace it created with a prompt is kept: a runtime for one is not part of these tests.
    await runInDurableObject(await threadObject(mcpKey(maya, thread)), (_instance, state) => {
      const row = state.storage.sql.exec<{ body: ArrayBuffer }>('SELECT body FROM assistant_chat_entries').one();
      const body = z.looseObject({}).parse(JSON.parse(new TextDecoder().decode(row.body)));
      const made = { nonce: 'n', tool: 'workspace.create', argsJson: JSON.stringify({ prompt: 'Fix the oven' }), title: 'Create workspace', why: '', expiresAt: 0, state: 'done', reason: null, confirmUrl: null, workspace: { projectId, workspaceId: id('oven') } };
      state.storage.sql.exec('UPDATE assistant_chat_entries SET body = ?', new TextEncoder().encode(JSON.stringify({ ...body, suggestions: [made] })));
    });
    await report(projectId, id('oven'), 'green');
    const waiting = rpc(maya, 'assistant.wait', { thread });
    // It holds: the wait on the board is there before the workspace changes.
    await vi.waitFor(async () => expect(await runInDurableObject(index(), (_instance, state) => state.storage.sql.exec('SELECT id FROM board_waits WHERE answer_json IS NULL').toArray())).not.toEqual([]));
    await report(projectId, id('oven'), 'blue');
    const answered = AnswerSchema.parse((await waiting).body).value;
    expect(answered).toMatchObject({ state: 'answered', answer: 'An agent is on it.', changes: [{ title: 'Create workspace', state: 'done', workspace: { workspaceId: id('oven'), name: 'oven' } }] });
    expect(answered.agents).toMatchObject([{ workspaceId: id('oven'), name: 'oven', working: false }]);
  });

  it('waits for nothing in a thread that asked nothing', async () => {
    const maya = await client();
    expect((await rpc(maya, 'assistant.wait', { thread: 'never' })).body).toMatchObject({ status: 'error' });
  });

  it('asks a ghost only for a client that may spend inference', async () => {
    const reader = await client(['rpc.read', 'rpc.write']);
    const { projectId } = await project(reader.principalId);
    expect(await rpc(reader, 'ghost.ask', { projectId, question: 'Why the slot hold?' })).toMatchObject({ status: 403, body: { error: { code: 'RPC_FORBIDDEN' } } });
  });
});
