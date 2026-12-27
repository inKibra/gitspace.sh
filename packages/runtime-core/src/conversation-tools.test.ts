import { expect, test } from 'vitest';
import { z } from 'zod';
import { Type } from 'typebox';
import { Harness, MemoryStorage, UserEntry, createRegistry, defineExtension, defineTask, defineTool, type ConversationId, type ModelRef, type TaskId } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { holdPhase } from './task-hold.test-support.js';
import { createModels, createAssistantMessageEventStream, type Models, type Model, type Api, type AssistantMessage } from '@earendil-works/pi-ai';
import { AgentDefinitionSchema, type RuntimeSessionCommand } from '@gitspace/protocol-runtime';
import { createConversationTools } from './conversation-tools.js';
import { WorkingDirectoryDoc, type DirectoryChainService } from './working-directory.js';
import type { ToolServices } from './tools.js';
import { createConversationLifecycle, type ConversationLifecycle } from './conversation-lifecycle.js';
import { createBackgroundAgentTask, createSubagentReplyExtension } from './background-agents.js';
import { AgentDefinitionContextDoc } from './subagent-state.js';
import { SessionControlsDoc, createSessionControls, parseCloudAgentDefinition, sessionControlsExtension } from './session-controls.js';
import { PlanDoc, WorkspaceDoc } from './documents.js';
import type { RuntimeHarnessOptions } from './harness.js';
import { resolveModelSelection, resolveProfileModel } from './inference/admission.js';

const context = BACKGROUND_CONTEXT;
const model: Model<Api> = { id: 'child-fixture', name: 'Child fixture', provider: 'test', api: 'test', baseUrl: 'https://invalid.test', reasoning: true, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 };
const definition = AgentDefinitionSchema.parse({ name: 'review', description: 'Review source', source: 'cloud', path: '.agents/agents/review.md', editable: true, content: '---\nmodel: test/file-model\nthinking: low\ntools: read\n---\nOnly the saved reviewer persona.', revision: 'exact-file-revision', modelSelectors: ['test/file-model'], role: null, provider: 'test', model: 'file-model', thinking: 'low', selection: 'definition', tools: ['read'], spawns: null });
const Owner = defineTask<{ label: string }, { phase: 'hold' }, null>({ name: 'proof.SpawnOwner', version: 1, initial: () => ({ phase: 'hold' }), phases: { async hold(task, runtime, ctx) { if (task.input.label !== 'complete') await holdPhase(runtime, Date.now() + 300000, ctx); await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), ctx); } }, async abort(_task, runtime, ctx) { await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx); } });
async function fixture(ownerLabel = 'spawns', files?: Array<{ path: string; content: string }>, directoryChain?: DirectoryChainService) {
  const storage = new MemoryStorage();
  const registry = createRegistry();
  const ready = Promise.withResolvers<ConversationLifecycle>();
  const backgroundAgentTask = createBackgroundAgentTask(async event => (await ready.promise).deliver(event));
  const tools = ['read', 'write', 'agents'].map(name => defineTool({ name, description: name, parameters: Type.Object({}), async execute() { return { output: [{ type: 'text' as const, text: name }] }; } }));
  registry.install(defineExtension({ name: 'proof.agents', tasks: [Owner, backgroundAgentTask], tools }));
  registry.install(sessionControlsExtension);
  registry.install(createSubagentReplyExtension(async event => (await ready.promise).deliver(event)));
  const seen: string[] = [];
  const requests: Array<{ model: string; reasoning: NonNullable<Parameters<Models['streamSimple']>[2]>['reasoning'] }> = [];
  const backgroundReceived = Promise.withResolvers<void>();
  const available = ['file-model', 'role-model', 'default-model', 'parent-only-model'].map(id => ({ ...model, id })).concat(['claude-subscription', 'anthropic'].map(provider => ({ ...model, provider, id: 'opus' })));
  const settings = { modelRoles: { default: 'test/default-model:high', review: ['other/role-model:low', 'pi/reviewer'], reviewer: 'test/role-model:medium' } };
  const models: Models = Object.assign(createModels(), { getModels: provider => available.filter(model => provider === undefined || model.provider === provider), getAvailable: async () => available, getModel: (_provider, id) => ({ ...model, id }), streamSimple(selected, input, options) {
    seen.push(JSON.stringify({ model: selected.id, system: input.systemPrompt, messages: input.messages }));
    requests.push({ model: selected.id, reasoning: options?.reasoning });
    if (JSON.stringify(input.messages).includes('source=\\"BackgroundReviewer')) backgroundReceived.resolve();
    const reply: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'Complete.' }], api: model.api, provider: model.provider, model: selected.id, stopReason: 'stop', timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const stream = createAssistantMessageEventStream(); stream.push({ type: 'done', reason: 'stop', message: reply }); stream.end(reply); return stream;
  } } satisfies Partial<Models>);
  const harness = await Harness.open(storage, { registry, models, settings: { extensions: registry.snapshot().installed(), compaction: { enabled: false } } }, context);
  const root = await harness.root(context, { agent: { model: { provider: 'test', modelId: 'parent-only-model' }, thinkingLevel: 'max', instructions: 'PRIVATE PARENT PERSONA', tools } });
  await root.commit(async tx => { const state = await tx.doc(SessionControlsDoc, root.id); state.definitions = files ? [] : [definition]; state.fastMode = true; state.role = 'parent'; state.selection = { kind: 'explicit', provider: 'test', modelId: 'parent-only-model' }; }, context);
  const catalog = async () => ({
    models: available.map(model => ({ provider: model.provider, id: model.id, name: model.name, contextWindow: model.contextWindow, unavailable: null })),
    roles: ['review', 'reviewer'].map(id => { const role = resolveProfileModel(settings, models, id); return { id, label: id === 'review' ? 'Reviewer role' : id, provider: role.model.provider, model: role.model.id, thinking: role.thinking, current: false }; }),
  });
  const admitInference: RuntimeHarnessOptions['admitInference'] = async ({ selection }) => {
    const selected = await resolveModelSelection(settings, models, selection ?? { kind: 'default' });
    return { provider: selected.model.provider, modelId: selected.model.id, thinking: selected.thinking, ...(selected.role ? { role: selected.role } : {}) };
  };
  const configureModel = async (id: ConversationId, selected: ModelRef) => { const child = await harness.conversation(id, context); if (!child) throw new Error('Missing child'); const metadata = (await harness.snapshot(AgentDefinitionContextDoc, id, context))?.child; await child.configure({ model: { provider: selected.provider, modelId: selected.modelId }, tools: metadata ? tools.filter(tool => metadata.tools.includes(tool.name)) : tools }, context); };
  const lifecycle = createConversationLifecycle({ report: error => { throw error; }, harness, storage, admitInference, configureModel }); ready.resolve(lifecycle);
  const invoke = createConversationTools({ harness, storage, lifecycle, backgroundAgentTask, admitInference, configureModel, catalog, refreshDefinitions: target => controls.loadDefinitions(target), ...(directoryChain ? { tools: { directoryChain } } : {}) });
  const browserTargets: string[] = [];
  const unexpectedHistory = async (): Promise<never> => { throw new Error('Unexpected history mutation'); };
  const controls = createSessionControls({
    harness, storage, root, lifecycle, admitInference, configureModel, catalog,
    reload: async () => {},
    ...(files ? { loadAgentDefinitions: async () => files } : {}),
    browser: async id => { browserTargets.push(id); return { groups: [], records: [] }; },
    history: {
      async conversation(id) {
        const found = (await storage.scanConversations({}, 100, undefined, context)).items.find(item => String(item.id) === id);
        if (!found) throw new Error('Conversation not found');
        return found.id;
      },
      recent: async () => ({ anchorId: null, prompts: [], tokens: null }),
      page: unexpectedHistory, resolve: unexpectedHistory, transcriptPage: unexpectedHistory,
      transcriptContent: unexpectedHistory, usage: unexpectedHistory,
    },
  });
  const ownerId = await root.commit(tx => tx.createTask(Owner, { label: ownerLabel }, { ownership: { kind: 'conversation' }, conversationId: root.id, background: true }), context);
  async function call(args: JsonValue, attemptId: string = crypto.randomUUID(), conversationId = String(root.id)) { return invoke({ tool: 'agents', args, conversationId, taskId: String(ownerId), attemptId, requestId: attemptId, replay: 'safe' }); }
  async function spawned(args: JsonValue, attempt?: string) {
    const result = await call(args, attempt);
    const text = result.content.find(part => part.type === 'text');
    if (!text || text.type !== 'text') throw new Error('Spawn result missing');
    const output = z.object({ conversationId: z.string(), name: z.string(), submissionId: z.string() }).parse(JSON.parse(text.text));
    const records = await storage.scanConversations({}, 100, undefined, context);
    const record = records.items.find(item => String(item.id) === output.conversationId);
    if (!record) throw new Error('Spawned conversation missing');
    const child = await harness.conversation(record.id, context);
    if (!child) throw new Error('Child handle missing');
    await child.waitForIdle(context);
    return { output, child };
  }
  return { harness, root, storage, lifecycle, invoke, ownerId, call, spawned, seen, requests, controls, browserTargets, backgroundReceived: backgroundReceived.promise };
}

test('rewind drops what came after its checkpoint from the model context and keeps what came before', async () => {
  const f = await fixture();
  try {
    const tool = async (name: 'checkpoint' | 'rewind', args: JsonValue) => {
      const result = await f.invoke({ tool: name, args, conversationId: String(f.root.id), taskId: String(f.ownerId), attemptId: crypto.randomUUID(), requestId: crypto.randomUUID(), replay: 'safe' });
      const text = result.content.find(part => part.type === 'text');
      return text?.type === 'text' ? text.text : '';
    };
    const say = (content: string) => f.root.commit(tx => tx.appendEntry(UserEntry, f.root.id, { model: [{ role: 'user', content, timestamp: Date.now() }] }), context);
    await say('EARLY DECISION');
    const { checkpoint } = z.object({ checkpoint: z.string() }).parse(JSON.parse(await tool('checkpoint', { goal: 'Inspect' })));
    await say('EXPLORATION ONE');
    await say('EXPLORATION TWO');
    expect(await tool('rewind', { checkpoint, report: 'FINDINGS REPORT' })).toBe('Context rewound; immutable history retained.');
    await f.root.submit({ type: 'input', content: 'continue', requestId: 'after-rewind' }, context);
    await f.root.waitForIdle(context);
    const sent = f.seen.at(-1) ?? '';
    expect(sent).toContain('EARLY DECISION');
    expect(sent).toContain('FINDINGS REPORT');
    expect(sent).not.toContain('EXPLORATION ONE');
    expect(sent).not.toContain('EXPLORATION TWO');
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test('both agent directories accept declared names and invalid paths explain both choices', () => {
  for (const directory of ['.omp', '.agents']) {
    expect(parseCloudAgentDefinition(`${directory}/agents/file.md`, '---\nname: reviewer\n---\nInspect').name).toBe('reviewer');
    expect(parseCloudAgentDefinition(`${directory}/agents/file.md`, 'Inspect').name).toBe('file');
  }
  expect(() => parseCloudAgentDefinition('agents/file.md', 'Inspect')).toThrow(/\.agents\/agents\/\*\.md.*\.omp\/agents\/\*\.md/u);
});

test.each([false, true])('canonical agent name wins discovery and spawn regardless of order (reverse=%s)', async reverse => {
  const canonical = { path: '.agents/agents/canonical-file.md', content: '---\nname: reviewer\ntools: read\n---\nCANONICAL PERSONA' };
  const legacy = { path: '.omp/agents/legacy-file.md', content: '---\nname: reviewer\ntools: read\n---\nLEGACY PERSONA' };
  const files = reverse ? [canonical, legacy] : [legacy, canonical];
  const f = await fixture('spawns', files);
  try {
    const report = (await f.controls.execute(String(f.root.id), { type: 'agentSetup' })).setup;
    expect(report?.agents.map(agent => agent.path)).toEqual([canonical.path, 'gitspace/agents/tester.md']);
    // The repository's reviewer replaces both the legacy file and the shipped Reviewer.
    expect(report?.diagnostics).toEqual(expect.arrayContaining([{ name: 'reviewer', winnerPath: canonical.path, ignoredPath: legacy.path }, { name: 'reviewer', winnerPath: canonical.path, ignoredPath: 'gitspace/agents/reviewer.md' }]));
    const { child } = await f.spawned({ op: 'spawn', agent: 'reviewer', task: 'Inspect' });
    expect((await child.agent(context)).instructions).toContain('CANONICAL PERSONA');
    expect((await child.agent(context)).instructions).not.toContain('LEGACY PERSONA');
    expect((await child.agent(context)).instructions).toContain('never put a question card (ask=required) in it');
    const winner = report!.agents[0]!;
    const saved = (await f.controls.execute(String(f.root.id), { type: 'saveAgentDefinition', path: winner.path, expectedRevision: winner.revision, content: canonical.content.replace('CANONICAL PERSONA', 'CLOUD PERSONA') })).setup;
    expect(saved?.agents[0]?.source).toBe('cloud');
    const cloud = await f.spawned({ op: 'spawn', agent: 'reviewer', task: 'Inspect saved override' });
    expect((await cloud.child.agent(context)).instructions).toContain('CLOUD PERSONA');
    files.splice(0, files.length, legacy);
    expect((await f.controls.execute(String(f.root.id), { type: 'agentSetup' })).setup?.agents[0]?.source).toBe('cloud');
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test.each([
  { metadata: 'tools: read, write', error: /subagents cannot use: write/u },
  { metadata: 'model: test/unadmitted-model', error: /not admitted/u },
  { metadata: 'tools: [', error: /sequence/iu },
])('invalid repository definitions do not block root prompts and clear on correction or removal ($metadata)', async ({ metadata, error }) => {
  const invalidContent = `---\nname: unavailable\n${metadata}\n---\nUNAVAILABLE PERSONA`;
  const invalid = { path: '.omp/agents/legacy.md', content: invalidContent };
  const valid = { path: '.agents/agents/reviewer.md', content: '---\nname: reviewer\ntools: read\n---\nVALID PERSONA' };
  const files = [invalid, valid];
  const f = await fixture('spawns', files);
  try {
    await f.controls.execute(String(f.root.id), { type: 'prompt', text: 'Proceed despite unavailable definitions' });
    await f.root.waitForIdle(context);
    const report = (await f.controls.execute(String(f.root.id), { type: 'agentSetup' })).setup!;
    expect(report.agents.filter(agent => agent.source !== 'builtin').map(agent => agent.path)).toEqual([valid.path]);
    expect(report.definitionErrors).toEqual([{ path: invalid.path, message: expect.stringMatching(error) }]);
    expect((await f.harness.snapshot(SessionControlsDoc, f.root.id, context))?.definitionErrors).toEqual(report.definitionErrors);
    const rootTurn = JSON.parse(f.seen[0]!);
    const systemText = (turn: { messages: Array<{ role: string; sections?: Record<string, string | null> }> }) => turn.messages.filter(message => message.role === 'system' && message.sections && 'session-controls' in message.sections).at(-1)?.sections?.['session-controls'] ?? '';
    expect(JSON.stringify(rootTurn.messages)).toContain('Proceed despite unavailable definitions');
    expect(systemText(rootTurn)).toContain(invalid.path);
    expect(systemText(rootTurn)).toContain(report.definitionErrors![0]!.message);
    expect(systemText(rootTurn)).not.toContain('UNAVAILABLE PERSONA');
    for (const agent of ['unavailable', invalid.path]) await expect(f.call({ op: 'spawn', agent, task: 'Must not run' })).rejects.toThrow('Requested agent definition not found');
    const available = await f.spawned({ op: 'spawn', agent: 'reviewer', task: 'Inspect' });
    expect((await available.child.agent(context)).instructions).toContain('VALID PERSONA');
    expect((await f.controls.execute(String(available.child.id), { type: 'agentSetup' })).setup?.definitionErrors).toEqual([]);

    invalid.content = '---\nname: unavailable\ntools: read\n---\nCORRECTED PERSONA';
    const corrected = (await f.controls.execute(String(f.root.id), { type: 'agentSetup' })).setup!;
    expect(corrected.definitionErrors).toEqual([]);
    const restored = await f.spawned({ op: 'spawn', agent: 'unavailable', task: 'Inspect corrected definition' });
    expect((await restored.child.agent(context)).instructions).toContain('CORRECTED PERSONA');
    expect((await restored.child.agent(context)).tools.map(tool => tool.name)).toEqual(['read', 'agents']);

    invalid.content = invalidContent;
    await expect(f.call({ op: 'spawn', agent: 'unavailable', task: 'Do not reuse the previous valid definition' })).rejects.toThrow('Requested agent definition not found');
    expect((await f.harness.snapshot(SessionControlsDoc, f.root.id, context))?.definitionErrors).toEqual(report.definitionErrors);
    files.splice(0, 1);
    const removed = (await f.controls.execute(String(f.root.id), { type: 'agentSetup' })).setup!;
    expect(removed.agents.filter(agent => agent.source !== 'builtin').map(agent => agent.path)).toEqual([valid.path]);
    expect(removed.definitionErrors).toEqual([]);
    expect((await f.harness.snapshot(SessionControlsDoc, f.root.id, context))?.definitionErrors).toEqual([]);
    await f.controls.execute(String(f.root.id), { type: 'prompt', text: 'Proceed after removal' });
    await f.root.waitForIdle(context);
    expect(systemText(JSON.parse(f.seen.at(-1)!))).not.toContain(invalid.path);
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test('strict cloud saves replace unavailable repository definitions and mask same-path errors', async () => {
  const file = { path: '.omp/agents/reviewer.md', content: '---\nname: reviewer\ntools: write\n---\nINVALID PERSONA' };
  const f = await fixture('spawns', [file]);
  try {
    await expect(f.controls.execute(String(f.root.id), { type: 'saveAgentDefinition', path: file.path, expectedRevision: null, content: file.content })).rejects.toThrow(/subagents cannot use: write/u);
    await expect(f.controls.execute(String(f.root.id), { type: 'saveAgentDefinition', path: file.path, expectedRevision: null, content: '---\nmodel: test/unadmitted-model\n---\nInspect' })).rejects.toThrow(/not admitted/u);
    const saved = (await f.controls.execute(String(f.root.id), { type: 'saveAgentDefinition', path: file.path, expectedRevision: null, content: '---\nname: reviewer\ntools: read\n---\nCLOUD PERSONA' })).setup!;
    expect(saved.definitionErrors).toEqual([]);
    expect(saved.agents.filter(agent => agent.source !== 'builtin')).toEqual([expect.objectContaining({ path: file.path, source: 'cloud', tools: ['read'] })]);
    file.content = '---\nmodel: test/unadmitted-model\n---\nCHANGED INVALID PERSONA';
    const refreshed = (await f.controls.execute(String(f.root.id), { type: 'agentSetup' })).setup!;
    expect(refreshed.definitionErrors).toEqual([]);
    expect(refreshed.agents).toEqual(saved.agents);
    const { child } = await f.spawned({ op: 'spawn', agent: 'reviewer', task: 'Use saved override' });
    expect((await child.agent(context)).instructions).toContain('CLOUD PERSONA');
    expect((await child.agent(context)).tools.map(tool => tool.name)).toEqual(['read', 'agents']);
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test('legacy-only discovery refreshes before spawn when canonical files appear', async () => {
  const files = [{ path: '.omp/agents/reviewer.md', content: 'Legacy instructions' }];
  const f = await fixture('spawns', files);
  try {
    const legacy = await f.spawned({ op: 'spawn', agent: 'reviewer', task: 'Inspect legacy' });
    expect((await legacy.child.agent(context)).instructions).toContain('Legacy instructions');
    files.push({ path: '.agents/agents/other.md', content: '---\nname: reviewer\n---\nFresh canonical instructions' });
    const fresh = await f.spawned({ op: 'spawn', agent: 'reviewer', task: 'Inspect refreshed' });
    expect((await fresh.child.agent(context)).instructions).toContain('Fresh canonical instructions');
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test('a child whose definition and role set no effort runs at its parent\'s effort', async () => {
  const f = await fixture('spawns', [{ path: '.agents/agents/plain.md', content: '---\nname: plain\nmodel: test/file-model\ntools: read\n---\nPlain persona.' }]);
  try {
    const plain = await f.spawned({ op: 'spawn', agent: 'plain', name: 'Plain', task: 'Inspect' });
    expect((await plain.child.agent(context)).thinkingLevel).toBe('max');
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test('role and file children independently resolve selection, persona, thinking and readonly tools', async () => {
  const f = await fixture();
  try {
    const role = await f.spawned({ op: 'spawn', role: 'review', name: 'RoleReviewer', task: 'Inspect source' });
    const file = await f.spawned({ op: 'spawn', agent: 'review', name: 'FileReviewer', task: 'Inspect file' });
    expect((await role.child.agent(context)).model?.modelId).toBe('role-model');
    expect((await role.child.agent(context)).thinkingLevel).toBe('medium');
    expect((await file.child.agent(context)).model?.modelId).toBe('file-model');
    expect((await file.child.agent(context)).thinkingLevel).toBe('low');
    // The parent's own requests (it wakes to read each child's reply) are not part of this contract.
    expect(f.requests.filter(value => value.model !== 'parent-only-model').map(value => value.reasoning)).toEqual(['medium', 'low']);
    expect((await file.child.agent(context)).tools.map(tool => tool.name)).toEqual(['read', 'agents']);
    expect((await role.child.agent(context)).tools.map(tool => tool.name)).not.toContain('write');
    expect(f.seen.filter(entry => !entry.includes('"model":"parent-only-model"')).join('\n')).not.toContain('PRIVATE PARENT PERSONA');
    expect((await file.child.agent(context)).instructions).toContain('Only the saved reviewer persona.');
    for (const child of [role.child, file.child]) {
      const controls = await f.harness.snapshot(SessionControlsDoc, child.id, context);
      expect(controls?.fastMode).toBe(false);
      expect(controls?.goal).toBe(null);
      expect(await f.harness.snapshot(PlanDoc, child.id, context)).toBeUndefined();
    }
    await f.root.commit(async tx => { (await tx.doc(SessionControlsDoc, f.root.id)).definitions = [{ ...definition, content: 'Changed later', revision: 'next' }]; }, context);
    expect((await f.harness.snapshot(AgentDefinitionContextDoc, file.child.id, context))?.child?.definition).toEqual(definition);
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test('shipped agents and workers take their roles unless a role is named', async () => {
  const f = await fixture('spawns', []);
  try {
    // Taste and Fast are unset in this profile, so the Tester's chain and a worker both end at Default.
    const tester = await f.spawned({ op: 'spawn', agent: 'tester', task: 'Use the product' });
    const worker = await f.spawned({ op: 'spawn', task: 'Summarize the logs' });
    const named = await f.spawned({ op: 'spawn', agent: 'tester', role: 'reviewer', task: 'Judge the layout' });
    expect((await tester.child.agent(context)).model?.modelId).toBe('default-model');
    expect((await worker.child.agent(context)).model?.modelId).toBe('default-model');
    expect((await named.child.agent(context)).model?.modelId).toBe('role-model');
    // The role shown for a child is the one its model came from, not the head of its chain.
    expect((await f.harness.snapshot(AgentDefinitionContextDoc, tester.child.id, context))?.child?.role).toBe('default');
    expect((await f.harness.snapshot(AgentDefinitionContextDoc, named.child.id, context))?.child?.role).toBe('reviewer');
    expect((await f.harness.snapshot(AgentDefinitionContextDoc, tester.child.id, context))?.child?.tools).toEqual(expect.arrayContaining(['bash', 'proc', 'mcp_discover', 'mcp_invoke']));
    expect((await f.harness.snapshot(AgentDefinitionContextDoc, worker.child.id, context))?.child?.tools).not.toContain('bash');
    // An unknown role fails before the child exists, naming the roles; its name stays free for the corrected spawn.
    await expect(f.call({ op: 'spawn', agent: 'tester', role: 'Default', name: 'Judge', task: 'Typo' })).rejects.toThrow('Model role Default is not defined in this profile; its roles are default, deep, fast, taste, review, reviewer');
    const corrected = await f.spawned({ op: 'spawn', agent: 'tester', role: 'default', name: 'Judge', task: 'Judge the layout' });
    expect(corrected.output.name).toBe('Judge');
    const children = await Promise.all((await f.storage.scanConversations({}, 100, undefined, context)).items.map(record => f.harness.snapshot(AgentDefinitionContextDoc, record.id, context)));
    expect(children.filter(state => state?.child?.name === 'Judge')).toHaveLength(1);
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test('spawn retries are idempotent, sibling names unique, and forged child spawn/stop fail', async () => {
  const f = await fixture();
  try {
    const args = { op: 'spawn', role: 'review', name: 'Reviewer', task: 'Inspect' };
    const first = await f.spawned(args, 'stable-attempt');
    const retried = await f.spawned(args, 'stable-attempt');
    expect(retried.output).toEqual(first.output);
    await expect(f.call(args)).rejects.toThrow('already in use');
    await expect(f.call({ op: 'spawn', role: 'review', task: 'Nested' }, 'nested', String(first.child.id))).rejects.toThrow('cannot spawn');
    await expect(f.call({ op: 'stop', id: String(f.root.id) }, 'stop-parent', String(first.child.id))).rejects.toThrow('cannot stop');
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test('children address parent and siblings by name or id and reject unrelated conversations', async () => {
  const f = await fixture();
  try {
    const first = await f.spawned({ op: 'spawn', role: 'review', name: 'First', task: 'Inspect' });
    const second = await f.spawned({ op: 'spawn', role: 'review', name: 'Second', task: 'Inspect' });
    await f.call({ op: 'send', to: 'Second', message: 'Named sibling message' }, 'to-sibling', String(first.child.id));
    await second.child.waitForIdle(context);
    await f.call({ op: 'send', to: 'parent', message: 'Parent result' }, 'to-parent', String(first.child.id));
    await f.root.waitForIdle(context);
    // A reply that arrives while the parent runs goes in when that run ends, which can be after `waitForIdle` returns;
    // a recovery drive delivers whatever is still pending.
    for (let attempt = 0; attempt < 5 && !f.seen.join('\n').includes('Parent result'); attempt++) { await f.lifecycle.recover(); await f.root.waitForIdle(context); }
    expect(f.seen.join('\n')).toContain('source=\\"First');
    expect(f.seen.join('\n')).toContain('Named sibling message');
    expect(f.seen.join('\n')).toContain('Parent result');
    const stranger = await f.harness.createConversation({ ownership: { kind: 'ownerless' } }, context);
    await expect(f.call({ op: 'send', to: String(stranger.id), message: 'No cross-family delivery' }, 'stranger', String(first.child.id))).rejects.toThrow('not a parent or sibling');
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test('background agent completion uses its durable address and wakes the idle parent', async () => {
  const f = await fixture('complete');
  try {
    await f.spawned({ op: 'spawn', role: 'review', name: 'BackgroundReviewer', task: 'Inspect', background: true });
    await f.backgroundReceived;
    await f.root.waitForIdle(context);
    expect(f.seen.join('\n')).toMatch(/source=\\"BackgroundReviewer \([^)]+\)\\">\\nComplete\.\\n<\/gitspace-event>/);
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
}, 5000);

test('a foreground child\'s answer reaches an idle parent once', async () => {
  const f = await fixture();
  try {
    await f.spawned({ op: 'spawn', role: 'review', name: 'ForegroundReviewer', task: 'Inspect' });
    await f.root.waitForIdle(context);
    // An idle parent gets the answer as a message (in a turn, agents wait returns it instead), and only once.
    expect(f.seen.join('\n').split('kind=\\"agent-message\\" source=\\"ForegroundReviewer').length - 1).toBeGreaterThanOrEqual(1);
    const latest = f.seen.at(-1)!;
    expect(latest.match(/source=\\"ForegroundReviewer \([^)]+\)\\">\\nComplete\.\\n<\/gitspace-event>/g)).toHaveLength(1);
    const waited = await f.call({ op: 'wait', timeoutMs: 50 });
    const text = waited.content.find(part => part.type === 'text');
    expect(text?.type === 'text' ? JSON.parse(text.text) : null).toEqual({ kind: 'timeout' });
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
}, 5000);

test('a child session cannot change workspace phase while root controls remain usable', async () => {
  const f = await fixture();
  try {
    const { child } = await f.spawned({ op: 'spawn', role: 'review', task: 'Inspect' });
    await f.harness.commit(async tx => { (await tx.doc(WorkspaceDoc)).phase = 'code'; }, context);
    await expect(f.controls.execute(String(child.id), { type: 'setWorkspacePhase', phase: 'ship' }, true)).rejects.toThrow();
    expect((await f.harness.snapshot(WorkspaceDoc, context))?.phase).toBe('code');
    const view = await f.controls.execute(String(child.id), { type: 'control' }, true);
    expect(view.control.sessionId).toBe(String(child.id));
    await f.controls.execute(String(f.root.id), { type: 'setWorkspacePhase', phase: 'ship' }, true);
    expect((await f.harness.snapshot(WorkspaceDoc, context))?.phase).toBe('ship');
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

const childMutations = [
  { type: 'browserRevoke', machineId: 'machine', groupId: '11111111-1111-4111-8111-111111111111' },
  { type: 'browserReconcile', machineId: 'machine', recordId: 'record' },
  { type: 'browserDiscard', machineId: 'machine', recordId: 'record' },
  { type: 'reloadSettings' }, { type: 'clearQueue' }, { type: 'resume' },
] satisfies RuntimeSessionCommand[];
test.each(childMutations)('a child session rejects $type before workspace or browser effects', async command => {
  const f = await fixture();
  try {
    const { child } = await f.spawned({ op: 'spawn', role: 'review', task: 'Inspect' });
    await expect(f.controls.execute(String(child.id), command, true)).rejects.toThrow();
    expect(f.browserTargets).toEqual([]);
    if (command.type.startsWith('browser')) {
      await f.controls.execute(String(f.root.id), command, true);
      expect(f.browserTargets).toEqual([String(f.root.id)]);
    }
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test('default and named admissions apply effort while explicit conversation thinking wins until cycling roles', async () => {
  const f = await fixture();
  try {
    await f.root.commit(async tx => { const controls = await tx.doc(SessionControlsDoc, f.root.id); controls.selection = { kind: 'default' }; controls.role = null; }, context);
    await f.controls.execute(String(f.root.id), { type: 'prompt', text: 'Use the default role.' });
    await f.root.waitForIdle(context);
    for (const thinking of ['low', null] as const) {
      await f.controls.execute(String(f.root.id), { type: 'setThinking', thinking });
      await f.controls.execute(String(f.root.id), { type: 'prompt', text: 'Keep my explicit thinking.' });
      await f.root.waitForIdle(context);
      expect((await f.root.agent(context)).thinkingLevel).toBe(thinking ?? 'off');
    }
    await f.controls.execute(String(f.root.id), { type: 'cycleRole', direction: 'forward' });
    await f.controls.execute(String(f.root.id), { type: 'prompt', text: 'Use the named role.' });
    await f.root.waitForIdle(context);
    await f.controls.execute(String(f.root.id), { type: 'setModel', provider: 'test', model: 'file-model' });
    await f.controls.execute(String(f.root.id), { type: 'prompt', text: 'Use the selected model without inheriting the previous role effort.' });
    await f.root.waitForIdle(context);
    expect(f.requests.map(value => value.reasoning)).toEqual(['high', 'low', undefined, 'medium', undefined]);
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test('file alternatives retain only the selected suffix and explicit frontmatter overrides it', async () => {
  const files = [
    { path: '.agents/agents/suffixed.md', content: '---\nmodel: [test/missing:low, test/file-model:high]\n---\nInspect suffix' },
    { path: '.agents/agents/override.md', content: '---\nmodel: pi/review:high\nthinking: low\n---\nInspect override' },
    { path: '.agents/agents/default.md', content: 'Inspect using profile default' },
  ];
  const f = await fixture('spawns', files);
  try {
    for (const agent of ['suffixed', 'override', 'default']) await f.spawned({ op: 'spawn', agent, task: 'Inspect' });
    expect(f.requests.filter(value => value.model !== 'parent-only-model')).toEqual([
      { model: 'file-model', reasoning: 'high' }, { model: 'role-model', reasoning: 'low' }, { model: 'default-model', reasoning: 'high' },
    ]);
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test('a company’s name in an agent’s file or an old tab leaves open which of its providers runs it; a pick in this release’s picker does not', async () => {
  const files = [
    { path: '.agents/agents/taster.md', content: '---\nmodel: anthropic/opus\n---\nTaste.' },
    { path: '.agents/agents/reader.md', content: '---\nmodel: claude-subscription/opus\n---\nRead.' },
  ];
  const f = await fixture('spawns', files);
  try {
    const selections: unknown[] = [];
    for (const agent of ['taster', 'reader']) {
      const { child } = await f.spawned({ op: 'spawn', agent, task: 'Look' });
      selections.push((await f.harness.snapshot(AgentDefinitionContextDoc, child.id, context))?.child?.selection);
    }
    const either = { kind: 'explicit', provider: 'anthropic', modelId: 'opus' }, subscription = { ...either, connection: 'claude-subscription' };
    expect(selections).toEqual([either, subscription]);
    const picked = async (command: { provider: string; connection?: string }) => { await f.controls.execute(String(f.root.id), { type: 'setModel', model: 'opus', ...command }); return (await f.harness.snapshot(SessionControlsDoc, f.root.id, context))?.selection; };
    expect(await picked({ provider: 'anthropic' })).toEqual(either);
    expect(await picked({ provider: 'anthropic', connection: 'anthropic' })).toEqual({ ...either, connection: 'anthropic' });
    expect(await picked({ provider: 'claude-subscription', connection: 'claude-subscription' })).toEqual(subscription);
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test('persisted conversation effort predating role effort remains an explicit override', async () => {
  const f = await fixture();
  try {
    await f.root.configure({ thinkingLevel: 'low' }, context);
    await f.root.commit(async tx => { const controls = await tx.doc(SessionControlsDoc, f.root.id); controls.selection = { kind: 'default' }; delete controls.thinkingSelection; }, context);
    await f.controls.execute(String(f.root.id), { type: 'prompt', text: 'Keep my saved thinking override.' });
    await f.root.waitForIdle(context);
    expect(f.requests).toEqual([{ model: 'default-model', reasoning: 'low' }]);
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

/** Three repositories, app/, lib/ and web/, each in its folder; their nested AGENTS.md files by directory. */
const AGENTS: Readonly<Record<string, string>> = { 'app/src': 'APP SRC RULES', 'app/src/ui': 'UI RULES', 'lib/core': 'LIB CORE RULES', 'web/pages': 'WEB PAGES RULES' };
/** Each repository's committed directories, by workspace path. */
const COMMITTED: Readonly<Record<string, true>> = { app: true, 'app/src': true, 'app/src/ui': true, lib: true, 'lib/core': true, web: true, 'web/pages': true };
const chains: DirectoryChainService = async cwd => {
  if (cwd === '.') return { folder: null, chain: [], missing: false };
  const [folder, ...rest] = cwd.split('/');
  if (!folder || !['app', 'lib', 'web'].includes(folder)) throw new Error(`${cwd} is in no repository of the workspace`);
  const dirs = rest.map((_, index) => [folder, ...rest.slice(0, index + 1)].join('/'));
  return { folder, chain: dirs.flatMap(dir => AGENTS[dir] ? [{ dir, text: AGENTS[dir] }] : []), missing: COMMITTED[cwd] === undefined };
};
const NOTE = 'isn\'t in the committed tree (fine if you created it since the last commit); check the path if not.';
/** A conversation tool's text result, called as the root conversation's owner task. */
async function textOf(f: { invoke: ToolServices['invoke']; ownerId: TaskId; root: { id: ConversationId } }, tool: string, args: JsonValue, attemptId: string = crypto.randomUUID(), conversationId = String(f.root.id)) {
  const result = await f.invoke({ tool, args, conversationId, taskId: String(f.ownerId), attemptId, requestId: crypto.randomUUID(), replay: 'safe' });
  const text = result.content.find(part => part.type === 'text');
  return text?.type === 'text' ? text.text : '';
}

test('cd tells a directory\'s AGENTS.md chain once, replays its output, resolves .. and refuses an escape', async () => {
  const f = await fixture('spawns', undefined, chains);
  try {
    const entered = await textOf(f, 'cd', { path: 'app/src/ui' }, 'cd-ui');
    expect(entered).toContain('Working directory: app/src/ui.');
    expect(entered).toContain('APP SRC RULES');
    expect(entered).toContain('UI RULES');
    // A replay of the attempt returns its output, chain included.
    expect(await textOf(f, 'cd', { path: 'app/src/ui' }, 'cd-ui')).toBe(entered);
    const up = await textOf(f, 'cd', { path: '..' });
    expect(up).toContain('Working directory: app/src.');
    expect(up).not.toContain('RULES');
    expect(await textOf(f, 'cd', { path: 'ui' })).not.toContain('UI RULES');
    await expect(textOf(f, 'cd', { path: '../../../..' })).rejects.toThrow('leaves the workspace');
    await expect(textOf(f, 'cd', { path: '../../../docs' })).rejects.toThrow('docs is in no repository');
    const scratch = await textOf(f, 'cd', { path: '/tmp/scratch' });
    expect(scratch).toBe('Working directory: /tmp/scratch. bash and proc start run there when a call names no cwd; a cwd a call names is relative to the workspace root.');
    expect((await f.harness.snapshot(WorkingDirectoryDoc, f.root.id, context))?.cwd).toBe('/tmp/scratch');
    // A directory missing from the committed tree is entered, with a note; one in it has none.
    expect(entered).not.toContain(NOTE);
    await textOf(f, 'cd', {});
    expect(await textOf(f, 'cd', { path: 'app/src/ui' })).not.toContain(NOTE);
    const doubled = await textOf(f, 'cd', { path: 'app/src/ui' });
    expect(doubled).toContain(`Working directory: app/src/ui/app/src/ui. bash and proc start run there when a call names no cwd; a cwd a call names is relative to the workspace root.\nNote: app/src/ui/app/src/ui ${NOTE}`);
    expect((await f.harness.snapshot(WorkingDirectoryDoc, f.root.id, context))?.cwd).toBe('app/src/ui/app/src/ui');
    // A subagent has its own working directory and its own record of what it was told.
    const { output } = await f.spawned({ op: 'spawn', task: 'Look around', name: 'looker' });
    expect(await textOf(f, 'cd', { path: 'app/src' }, undefined, output.conversationId)).toContain('APP SRC RULES');
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test('checkpoint {cwd} moves there and tells its chain; rewind drops it, restores the directory and what was told, nested ones each to their own', async () => {
  const f = await fixture('spawns', undefined, chains);
  try {
    const cwd = async () => (await f.harness.snapshot(WorkingDirectoryDoc, f.root.id, context))?.cwd ?? null;
    const opened = await textOf(f, 'checkpoint', { goal: 'Fix the UI', cwd: 'app/src/ui' });
    const { checkpoint } = z.object({ checkpoint: z.string() }).parse(JSON.parse(opened.split('\n\n')[0]!));
    expect(opened).toContain('Working directory: app/src/ui.');
    expect(opened).toContain('UI RULES');
    expect(await cwd()).toBe('app/src/ui');
    expect(opened).not.toContain(NOTE);
    const unseen = await textOf(f, 'checkpoint', { goal: 'New folder', cwd: 'new' });
    expect(unseen).toContain(`Note: app/src/ui/new ${NOTE}`);
    expect(await cwd()).toBe('app/src/ui/new');
    await textOf(f, 'rewind', { checkpoint: z.object({ checkpoint: z.string() }).parse(JSON.parse(unseen.split('\n\n')[0]!)).checkpoint, report: 'New folder done' });
    expect(await textOf(f, 'rewind', { checkpoint, report: 'UI FIXED REPORT' })).toBe('Context rewound; immutable history retained.');
    expect(await cwd()).toBeNull();
    await f.root.submit({ type: 'input', content: 'continue', requestId: 'after-rewind' }, context);
    await f.root.waitForIdle(context);
    expect(f.seen.at(-1)).toContain('UI FIXED REPORT');
    expect(f.seen.at(-1)).not.toContain('UI RULES');
    // What the stretch told is untold again: entering the directory tells its chain once more.
    expect(await textOf(f, 'cd', { path: 'app/src/ui' })).toContain('UI RULES');

    await textOf(f, 'cd', { path: '..' });
    const outer = z.object({ checkpoint: z.string() }).parse(JSON.parse((await textOf(f, 'checkpoint', { goal: 'Outer', cwd: '../../lib/core' })).split('\n\n')[0]!)).checkpoint;
    expect(await cwd()).toBe('lib/core');
    const inner = z.object({ checkpoint: z.string() }).parse(JSON.parse((await textOf(f, 'checkpoint', { goal: 'Inner', cwd: '/tmp/scratch' })).split('\n\n')[0]!)).checkpoint;
    expect(await cwd()).toBe('/tmp/scratch');
    await textOf(f, 'rewind', { checkpoint: inner, report: 'Inner done' });
    expect(await cwd()).toBe('lib/core');
    expect(await textOf(f, 'cd', { path: '.' })).not.toContain('LIB CORE RULES');
    await textOf(f, 'rewind', { checkpoint: outer, report: 'Outer done' });
    expect(await cwd()).toBe('app/src');
    expect(await textOf(f, 'cd', { path: '../../lib/core' })).toContain('LIB CORE RULES');
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test('cd into another repository with no checkpoint open nudges once per repository, and not while one is open', async () => {
  const f = await fixture('spawns', undefined, chains);
  try {
    expect(await textOf(f, 'cd', { path: 'app' })).toContain('You moved into app/ without a checkpoint');
    expect(await textOf(f, 'cd', { path: '../lib' })).toContain('You moved into lib/ without a checkpoint');
    expect(await textOf(f, 'cd', { path: '../app' })).not.toContain('without a checkpoint');
    await textOf(f, 'checkpoint', { goal: 'Web work' });
    expect(await textOf(f, 'cd', { path: '../web' })).not.toContain('without a checkpoint');
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});

test('a spawn with cwd starts the child there with that chain in its instructions; an invalid cwd fails before the child exists', async () => {
  const f = await fixture('spawns', undefined, chains);
  try {
    const { child, output } = await f.spawned({ op: 'spawn', task: 'Fix the button', name: 'ui', cwd: 'app/src/ui' });
    const instructions = (await child.agent(context)).instructions ?? '';
    expect(instructions).toContain('Your working directory is app/src/ui');
    expect(instructions.indexOf('UI RULES')).toBeGreaterThan(instructions.indexOf('APP SRC RULES'));
    expect(instructions.indexOf('UI RULES')).toBeLessThan(instructions.indexOf('You are ui'));
    expect((await f.harness.snapshot(WorkingDirectoryDoc, child.id, context))?.cwd).toBe('app/src/ui');
    // Its chain is told already: cd within it adds none.
    expect(await textOf(f, 'cd', { path: '.' }, undefined, output.conversationId)).not.toContain('RULES');
    const count = async () => (await f.storage.scanConversations({}, 100, undefined, context)).items.length;
    const before = await count();
    await expect(f.call({ op: 'spawn', task: 'Escape', cwd: '../..' })).rejects.toThrow('leaves the workspace');
    await expect(f.call({ op: 'spawn', task: 'Nowhere', cwd: 'docs' })).rejects.toThrow('docs is in no repository');
    expect(await count()).toBe(before);
    const plain = await f.spawned({ op: 'spawn', task: 'Summarize', name: 'plain' });
    expect((await plain.child.agent(context)).instructions).not.toContain('working directory');
  } finally { await f.lifecycle.stop(String(f.root.id)); await f.harness.close(context); }
});
