import { expect, test } from 'vitest';
import { Type } from 'typebox';
import {
  AgentDoc,
  AssistantEntry,
  CompactionEntry,
  Harness,
  MemoryStorage,
  SystemEntry,
  ToolResultEntry,
  UserEntry,
  createRegistry,
  defineExtension,
  defineTask,
  defineTool,
  type ConversationId,
  type ModelRef,
} from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createAssistantMessageEventStream, createModels, type Api, type AssistantMessage, type Model, type Models, type Tool } from '@earendil-works/pi-ai';
import { RuntimeAgentsArgumentsSchema, WorkspaceContextHandoffSchema } from '@gitspace/protocol-runtime';
import { ContextAddendaDoc } from './addenda.js';
import {
  CLONED_COMPACTION_ENTRY,
  FORK_CONTEXT_ENTRY,
  SELECTED_CONTEXT_ENTRY,
  buildSelectedContext,
  exportCloneContext,
  findLatestCompletedEntryId,
  importWorkspaceContext,
} from './context-handoff.js';
import { SessionControlsDoc, createSessionControls, sessionControlsExtension } from './session-controls.js';
import { createConversationTools } from './conversation-tools.js';
import { createConversationLifecycle, type ConversationLifecycle } from './conversation-lifecycle.js';
import { createBackgroundAgentTask, createSubagentReplyExtension } from './background-agents.js';
import { AgentDefinitionContextDoc } from './subagent-state.js';
import { resolveModelSelection, resolveProfileModel } from './inference/admission.js';
import { holdPhase } from './task-hold.test-support.js';

const context = BACKGROUND_CONTEXT;
const testModel: Model<Api> = {
  id: 'clone-model',
  name: 'Clone model',
  provider: 'test',
  api: 'test',
  baseUrl: 'https://invalid.test',
  reasoning: true,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 1_000,
};
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const assistantMsg = (content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage => ({
  role: 'assistant',
  content,
  api: testModel.api,
  provider: testModel.provider,
  model: testModel.id,
  stopReason,
  timestamp: Date.now(),
  usage,
});

function createSimpleModels(seenRequests: Array<{ systemPrompt?: string; messages: unknown[] }> = []): Models {
  const available = [testModel];
  return Object.assign(createModels(), {
    getModels: () => available,
    getAvailable: async () => available,
    getModel: () => testModel,
    streamSimple(_selected: Model<Api>, input: { systemPrompt?: string; messages: unknown[] }) {
      seenRequests.push({ systemPrompt: input.systemPrompt, messages: input.messages });
      const reply = assistantMsg([{ type: 'text', text: 'Acknowledged.' }]);
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'done', reason: 'stop', message: reply });
      stream.end(reply);
      return stream;
    },
  }) as Models;
}

test('schema accepts clone, select, and none workspace context handoffs and subagent select', () => {
  expect(WorkspaceContextHandoffSchema.parse({ mode: 'none' })).toEqual({ mode: 'none' });
  expect(WorkspaceContextHandoffSchema.parse({ mode: 'clone' })).toEqual({ mode: 'clone' });
  expect(WorkspaceContextHandoffSchema.parse({
    mode: 'select',
    compaction: true,
    lastTurns: 5,
    entries: [3, [10, 14]],
    drive: ['drive://workspace/plan.md'],
    ghostRef: true,
  })).toMatchObject({ mode: 'select', compaction: true, lastTurns: 5, entries: [3, [10, 14]] });
  expect(RuntimeAgentsArgumentsSchema.parse({
    op: 'spawn',
    name: 'worker-a',
    task: 'Do the work',
    select: { compaction: true, entries: [4, [7, 9]], drive: ['drive://workspace/spec.md'], ghostRef: true },
  })).toMatchObject({ op: 'spawn', name: 'worker-a' });
});

test('exportCloneContext + importWorkspaceContext preserves cache-warm post-compaction prefix, never slices mid-tool-call, strips workspace addenda, and is idempotent', async () => {
  const sourceStorage = new MemoryStorage();
  const sourceRegistry = createRegistry();
  sourceRegistry.install(sessionControlsExtension);
  const sourceHarness = await Harness.open(sourceStorage, {
    registry: sourceRegistry,
    models: createSimpleModels(),
    settings: { extensions: sourceRegistry.snapshot().installed(), compaction: { enabled: false } },
  }, context);
  const sourceRoot = await sourceHarness.root(context, {
    agent: { model: { provider: 'test', modelId: 'clone-model' }, thinkingLevel: 'medium', instructions: '' },
  });

  const sampleTools: Tool[] = [
    { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } as unknown as Tool['parameters'] },
  ];

  // Seed source conversation: system baseline, old pre-compaction turns, compaction, completed post-compaction turn + tool pair, and an IN-FLIGHT toolCall at the tail.
  let keptStartId = 0;
  let lastCompletedId = 0;
  let compactionId = 0;
  await sourceRoot.commit(async tx => {
    const controls = await tx.doc(SessionControlsDoc, sourceRoot.id);
    controls.role = 'deep';
    controls.fastMode = true;
    await tx.appendEntry(SystemEntry, sourceRoot.id, {
      model: [{
        role: 'system',
        content: '',
        sections: { 'project-instructions': 'Project instructions verbatim.', 'repository-instructions': 'Repo AGENTS.md verbatim.' },
        toolsAdded: sampleTools,
        toolsRemoved: [],
        timestamp: 100,
      }],
    });
    // Pre-compaction turn (should NOT be copied in clone)
    await tx.appendEntry(UserEntry, sourceRoot.id, { model: [{ role: 'user', content: 'Very old pre-compaction question', timestamp: 110 }] });
    await tx.appendEntry(AssistantEntry, sourceRoot.id, { model: [assistantMsg([{ type: 'text', text: 'Very old pre-compaction answer' }])] });
    // Post-compaction kept turn
    const keptUser = await tx.appendEntry(UserEntry, sourceRoot.id, { model: [{ role: 'user', content: 'Keep this post-compaction user turn', timestamp: 200 }] });
    keptStartId = Number(keptUser.id);
    // Compaction entry pointing head at keptStartId
    const compaction = await tx.appendEntry(CompactionEntry, sourceRoot.id, {
      head: keptUser.id,
      data: { reason: 'manual' },
      model: [{ role: 'user', content: '<summary>Prior decisions: use streaming parser.</summary>', timestamp: 210 }],
    });
    compactionId = Number(compaction.id);
    // Completed tool call + tool result + final reply
    await tx.appendEntry(AssistantEntry, sourceRoot.id, {
      model: [assistantMsg([{ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'src/a.ts' } }], 'toolUse')],
    });
    await tx.appendEntry(ToolResultEntry, sourceRoot.id, {
      data: { diagnostics: [] },
      model: [{ role: 'toolResult', toolCallId: 'call-1', toolName: 'read', content: [{ type: 'text', text: 'export const a = 1;' }], isError: false, timestamp: 220 }],
    });
    const finalReply = await tx.appendEntry(AssistantEntry, sourceRoot.id, {
      model: [assistantMsg([{ type: 'text', text: 'Read src/a.ts and confirmed a = 1.' }])],
    });
    lastCompletedId = Number(finalReply.id);
    // Unresolved trailing tool call (must be EXCLUDED by clone so we never slice mid-tool-call!)
    await tx.appendEntry(AssistantEntry, sourceRoot.id, {
      model: [assistantMsg([{ type: 'toolCall', id: 'call-inflight', name: 'read', arguments: { path: 'src/b.ts' } }], 'toolUse')],
    });
    // Record both a workspace-scoped addendum (must be stripped) and a kept repo/skill addendum (must be preserved)
    const addenda = await tx.doc(ContextAddendaDoc, sourceRoot.id);
    addenda.told = { workspace: 'ws-source-v1', 'workspace-base': 'main-v1', skills: 'skills-v3' };
    addenda.at = { workspace: 0, 'workspace-base': 0, skills: 0 };
  }, context);

  const exported = await exportCloneContext({
    harness: sourceHarness,
    storage: sourceStorage,
    conversationId: sourceRoot.id,
    sourceWorkspaceId: 'ws-source',
    sourceWorkspaceName: 'Parser Source',
    context,
  });

  expect(exported.kind).toBe('clone');
  expect(exported.untilEntryId).toBe(lastCompletedId);
  expect(exported.compactionEntryId).toBe(compactionId);
  expect(exported.system).toEqual({
    sections: { 'project-instructions': 'Project instructions verbatim.', 'repository-instructions': 'Repo AGENTS.md verbatim.' },
    tools: sampleTools,
  });
  const serializedEntries = JSON.stringify(exported.entries);
  expect(serializedEntries).not.toContain('Very old pre-compaction');
  expect(serializedEntries).not.toContain('call-inflight');
  expect(exported.entries[0]?.kind).toBe(CLONED_COMPACTION_ENTRY);
  expect(serializedEntries).toContain('Prior decisions: use streaming parser.');
  expect(serializedEntries).toContain('Keep this post-compaction user turn');
  expect(serializedEntries).toContain('Read src/a.ts and confirmed a = 1.');
  expect(exported.addenda.told).toEqual({ skills: 'skills-v3' });
  expect(exported.model).toMatchObject({ provider: 'test', modelId: 'clone-model', thinkingLevel: 'medium', role: 'deep', fastMode: true });

  // Import into a brand-new target workspace
  const targetStorage = new MemoryStorage();
  const targetRegistry = createRegistry();
  targetRegistry.install(sessionControlsExtension);
  const targetHarness = await Harness.open(targetStorage, {
    registry: targetRegistry,
    models: createSimpleModels(),
    settings: { extensions: targetRegistry.snapshot().installed(), compaction: { enabled: false } },
  }, context);
  const targetRoot = await targetHarness.root(context);

  const firstImport = await importWorkspaceContext({
    harness: targetHarness,
    storage: targetStorage,
    conversationId: targetRoot.id,
    payload: exported,
    context,
  });
  expect(firstImport.imported).toBe(true);
  expect(firstImport.entriesWritten).toBe(exported.entries.length + 2);

  // Idempotent on retry
  const secondImport = await importWorkspaceContext({
    harness: targetHarness,
    storage: targetStorage,
    conversationId: targetRoot.id,
    payload: exported,
    context,
  });
  expect(secondImport).toEqual({ imported: false, entriesWritten: 0 });

  const targetPage = await targetStorage.scanEntries({ conversationId: targetRoot.id, order: 'ascending' }, 64, undefined, context);
  expect(targetPage.items[0]?.kind).toBe(SystemEntry.kind);
  expect(targetPage.items[1]?.kind).toBe(CLONED_COMPACTION_ENTRY);
  expect(targetPage.items[1]?.head).toBeUndefined();
  const tail = targetPage.items.at(-1)!;
  expect(tail.kind).toBe(FORK_CONTEXT_ENTRY);
  const tailText = String(tail.model?.[0]?.content ?? '');
  expect(tailText).toContain('Cloned from workspace "Parser Source" (ws-source)');
  expect(tailText).toContain(`until: ${lastCompletedId}`);
  expect(tailText).toContain('ghost_ask(');

  const targetAgent = await targetHarness.snapshot(AgentDoc, targetRoot.id, context);
  expect(targetAgent?.model).toEqual({ provider: 'test', modelId: 'clone-model' });
  expect(targetAgent?.thinkingLevel).toBe('medium');
  const targetControls = await targetHarness.snapshot(SessionControlsDoc, targetRoot.id, context);
  expect(targetControls?.role).toBe('deep');
  expect(targetControls?.fastMode).toBe(true);
  const targetAddenda = await targetHarness.snapshot(ContextAddendaDoc, targetRoot.id, context);
  expect(targetAddenda?.told).toEqual({ skills: 'skills-v3' });
  expect(keptStartId).toBeGreaterThan(0);

  await sourceHarness.close(context);
  await targetHarness.close(context);
});

test('buildSelectedContext extracts compaction, exact entries/ranges, drive docs, and respects ghostRef', async () => {
  const storage = new MemoryStorage();
  const harness = await Harness.open(storage, { registry: createRegistry(), models: createSimpleModels(), settings: { compaction: { enabled: false } } }, context);
  const root = await harness.root(context);

  const ids: number[] = [];
  await root.commit(async tx => {
    const e1 = await tx.appendEntry(UserEntry, root.id, { model: [{ role: 'user', content: 'Entry one detail', timestamp: 1 }] });
    const e2 = await tx.appendEntry(AssistantEntry, root.id, { model: [assistantMsg([{ type: 'text', text: 'Entry two detail' }])] });
    const e3 = await tx.appendEntry(CompactionEntry, root.id, { head: e2.id, data: { reason: 'manual' }, model: [{ role: 'user', content: 'Compacted summary text', timestamp: 2 }] });
    const e4 = await tx.appendEntry(UserEntry, root.id, { model: [{ role: 'user', content: 'Entry four detail', timestamp: 3 }] });
    const e5 = await tx.appendEntry(AssistantEntry, root.id, { model: [assistantMsg([{ type: 'text', text: 'Entry five detail' }])] });
    ids.push(Number(e1.id), Number(e2.id), Number(e3.id), Number(e4.id), Number(e5.id));
  }, context);

  const driveFiles: Record<string, string> = {
    'drive://workspace/design.md': '# Design\nUse zero-copy buffers.',
  };

  const built = await buildSelectedContext({
    storage,
    conversationId: root.id,
    selection: {
      compaction: true,
      entries: [ids[0]!, [ids[4]!, ids[3]!]],
      drive: ['drive://workspace/design.md'],
      ghostRef: true,
    },
    sourceWorkspaceId: 'ws-main',
    sourceWorkspaceName: 'Main Space',
    isRootConversation: true,
    readDrive: async url => driveFiles[url] ?? null,
    context,
  });

  expect(built.entryCount).toBe(3);
  expect(built.driveCount).toBe(1);
  expect(built.untilEntryId).toBe(ids[4]);
  expect(built.text).toContain('Compacted summary text');
  expect(built.text).toContain('Entry one detail');
  expect(built.text).toContain('Entry four detail');
  expect(built.text).toContain('Entry five detail');
  expect(built.text).not.toContain('Entry two detail');
  expect(built.text).toContain('Use zero-copy buffers.');
  expect(built.text).toContain(`ghost_ask({ workspaceId: "ws-main", until: ${ids[4]}, question: "..." })`);

  const withoutGhost = await buildSelectedContext({
    storage,
    conversationId: root.id,
    selection: { entries: [ids[0]!], ghostRef: false },
    sourceWorkspaceId: 'ws-main',
    context,
  });
  expect(withoutGhost.text).not.toContain('ghost_ask(');

  const all = (await storage.scanEntries({ conversationId: root.id, order: 'ascending' }, 32, undefined, context)).items;
  expect(findLatestCompletedEntryId(all)).toBe(ids[4]);

  await harness.close(context);
});

test('agents spawn with select seeds child conversation with SELECTED_CONTEXT_ENTRY before its task', async () => {
  const Owner = defineTask<{ label: string }, { phase: 'hold' }, null>({
    name: 'proof.SelectOwner',
    version: 1,
    initial: () => ({ phase: 'hold' }),
    phases: {
      async hold(_task, runtime, ctx) {
        await holdPhase(runtime, Date.now() + 300_000, ctx);
        await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), ctx);
      },
    },
    async abort(_task, runtime, ctx) {
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
    },
  });

  const storage = new MemoryStorage();
  const registry = createRegistry();
  const ready = Promise.withResolvers<ConversationLifecycle>();
  const backgroundAgentTask = createBackgroundAgentTask(async event => (await ready.promise).deliver(event));
  const tools = ['read', 'agents'].map(name => defineTool({ name, description: name, parameters: Type.Object({}), async execute() { return { output: [{ type: 'text' as const, text: name }] }; } }));
  registry.install(defineExtension({ name: 'proof.select-agents', tasks: [Owner, backgroundAgentTask], tools }));
  registry.install(sessionControlsExtension);
  registry.install(createSubagentReplyExtension(async event => (await ready.promise).deliver(event)));

  const seenRequests: Array<{ systemPrompt?: string; messages: unknown[] }> = [];
  const models = createSimpleModels(seenRequests);
  const settings = { modelRoles: { default: 'test/clone-model:medium', fast: 'test/clone-model:low' } };

  const harness = await Harness.open(storage, {
    registry,
    models,
    settings: { extensions: registry.snapshot().installed(), compaction: { enabled: false } },
  }, context);
  const root = await harness.root(context, {
    agent: { model: { provider: 'test', modelId: 'clone-model' }, thinkingLevel: 'medium', instructions: '', tools },
  });

  let pickedEntryId = 0;
  await root.commit(async tx => {
    const e1 = await tx.appendEntry(UserEntry, root.id, { model: [{ role: 'user', content: 'Crucial root finding: token budget is 8192.', timestamp: 10 }] });
    pickedEntryId = Number(e1.id);
    await tx.appendEntry(AssistantEntry, root.id, { model: [assistantMsg([{ type: 'text', text: 'Noted.' }])] });
  }, context);

  const ownerTask = await root.commit(async tx => tx.createTask(Owner, { label: 'hold' }, { ownership: { kind: 'conversation' }, conversationId: root.id }), context);
  const catalog = async () => ({
    models: [{ provider: 'test', id: 'clone-model', name: 'Clone model', contextWindow: 100_000, unavailable: null }],
    roles: ['default', 'fast'].map(id => {
      const role = resolveProfileModel(settings, models, id);
      return { id, label: id, provider: role.model.provider, model: role.model.id, thinking: role.thinking, current: false };
    }),
  });
  const admitInference = async ({ selection }: { selection?: Parameters<typeof resolveModelSelection>[2] }) => {
    const selected = await resolveModelSelection(settings, models, selection ?? { kind: 'default' });
    return { provider: selected.model.provider, modelId: selected.model.id, thinking: selected.thinking, ...(selected.role ? { role: selected.role } : {}) };
  };
  const configureModel = async (id: ConversationId, selected: ModelRef) => {
    const child = await harness.conversation(id, context);
    if (!child) throw new Error('Missing child');
    const metadata = (await harness.snapshot(AgentDefinitionContextDoc, id, context))?.child;
    await child.configure({ model: { provider: selected.provider, modelId: selected.modelId }, tools: metadata ? tools.filter(tool => metadata.tools.includes(tool.name)) : tools }, context);
  };
  const lifecycle = createConversationLifecycle({ report: error => { throw error; }, harness, storage, admitInference, configureModel });
  ready.resolve(lifecycle);
  const controls = createSessionControls({
    harness, storage, root, lifecycle, admitInference, configureModel, catalog,
    reload: async () => {},
    history: {
      async conversation() { throw new Error('unused'); },
      recent: async () => ({ anchorId: null, prompts: [], tokens: null }),
      page: async () => { throw new Error('unused'); },
      resolve: async () => { throw new Error('unused'); },
      transcriptPage: async () => { throw new Error('unused'); },
      transcriptContent: async () => { throw new Error('unused'); },
      usage: async () => { throw new Error('unused'); },
    },
  });
  const invoke = createConversationTools({
    harness,
    storage,
    lifecycle,
    backgroundAgentTask,
    workspaceId: 'ws-parent',
    readDrive: async url => (url === 'drive://workspace/notes.md' ? 'Pinned note: keep backwards compatibility.' : null),
    admitInference,
    configureModel,
    catalog,
    refreshDefinitions: target => controls.loadDefinitions(target),
  });

  const result = await invoke({
    tool: 'agents',
    args: {
      op: 'spawn',
      name: 'picker-child',
      task: 'Implement the fix using the selected context.',
      select: { entries: [pickedEntryId], drive: ['drive://workspace/notes.md'], ghostRef: true },
    },
    conversationId: String(root.id),
    taskId: String(ownerTask),
    requestId: 'req-select-spawn',
    attemptId: 'att-select-spawn',
    replay: 'safe',
  });

  expect(result.status).toBe('completed');
  const parsed = JSON.parse((result.content[0] as { text: string }).text) as { conversationId: string; name: string };
  expect(parsed.name).toBe('picker-child');

  const childEntries = (await storage.scanEntries({ conversationId: Number(parsed.conversationId) as ConversationId, order: 'ascending' }, 32, undefined, context)).items;
  const selectedEntry = childEntries.find(entry => entry.kind === SELECTED_CONTEXT_ENTRY);
  expect(selectedEntry).toBeDefined();
  const selectedText = String(selectedEntry?.model?.[0]?.content ?? '');
  expect(selectedText).toContain('Crucial root finding: token budget is 8192.');
  expect(selectedText).toContain('Pinned note: keep backwards compatibility.');
  expect(selectedText).toContain('ghost_ask({ workspaceId: "ws-parent"');

  await harness.close(context);
});
