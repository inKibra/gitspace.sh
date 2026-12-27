import { AgentDoc, defineDoc, type Harness, type Storage, type Conversation, type ConversationId, type Cursor, type EntryId } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { RuntimeAgentsArgumentsSchema, RuntimeCdArgumentsSchema, RuntimeCheckpointArgumentsSchema, RuntimeRewindArgumentsSchema, RuntimeWaitArgumentsSchema, SUBAGENT_READONLY_TOOLS, WAIT_MAX_MS, type RuntimeToolResult, type ModelSelectionIntent } from '@gitspace/protocol-runtime';
import type { ToolServices } from './tools.js';
import { boundedReplay } from './documents.js';
import { SessionControlsDoc, definitionRoleChain, parseCloudAgentDefinition, resolveAgentDefinitions, type SessionControlServices } from './session-controls.js';
import { BackgroundAgentsDoc, type BackgroundAgentTask } from './background-agents.js';
import { AgentDefinitionContextDoc, SUBAGENT_QUEUED, SubagentRunQueueDoc, type SubagentMetadata } from './subagent-state.js';
import { ConversationLifecycleDoc, type ConversationLifecycle } from './conversation-lifecycle.js';
import { BUILT_IN_MODEL_ROLES, modelRoleThinkingSchema } from '@gitspace/protocol/inference';
import { namedModel } from '@gitspace/protocol-runtime/model-providers';
import { ContextAddendaDoc, type Addendum } from './addenda.js';
import { WorkingDirectoryDoc, chainAddenda, cwdChain, entering, markTold, nextEntry, resolveCwd, type DirectoryChain, type DirectoryState } from './working-directory.js';
import { SELECTED_CONTEXT_ENTRY, buildSelectedContext, type DriveTextReader } from './context-handoff.js';
/** `entries` and `children` by the attempt that made them. `states` holds, by checkpoint entry, the directory and told
 * set before it (restored by `rewind`) and the checkpoint's output (returned again on a replay); `open` the checkpoints
 * still in context, oldest first. Both are absent from anchors stored before checkpoints had a directory. */
const Anchors = defineDoc<{ entries: Record<string, string>; children: Record<string, string>; states?: Record<string, DirectoryState & { output: string }>; open?: string[] }>({ kind: 'gitspace.context-anchors', version: 1, scope: 'conversation', history: 'latest', fork: 'current', initial: () => ({ entries: {}, children: {} }), checkpointWhen: boundedReplay });
/** What `cd` and `checkpoint {cwd}` answer on entering `cwd`: the directory, a note when it isn't in the committed tree
 * (`missing`: a mistyped path, or a folder made since the last commit), and the chain files it tells. */
function described(cwd: string | null, entered: DirectoryChain, told: readonly Addendum[]): string {
  const working = `Working directory: ${cwd ?? 'the workspace root'}. bash and proc start run there when a call names no cwd; a cwd a call names is relative to the workspace root.`;
  const note = entered.missing && cwd !== null ? `\nNote: ${cwd} isn't in the committed tree (fine if you created it since the last commit); check the path if not.` : '';
  return [`${working}${note}`, ...told.map(item => item.text)].join('\n\n');
}
export type ConversationToolOptions = { harness: Harness; storage: Storage; lifecycle: ConversationLifecycle; backgroundAgentTask: BackgroundAgentTask; workspaceId?: string; readDrive?: DriveTextReader; refreshDefinitions?(target: Conversation): Promise<void>; tools?: Pick<ToolServices, 'directoryChain'> } & Pick<SessionControlServices, 'admitInference' | 'configureModel' | 'catalog'>;
export function createConversationTools(options: ConversationToolOptions) {
  const { harness, storage } = options;
  const directoryOf = (cwd: string | null) => cwdChain(options.tools?.directoryChain, cwd, context);
  /** The repository folder a conversation's cwd is in: as recorded, or the root's before it ever moved. */
  async function folderOf(id: ConversationId): Promise<string | null> {
    const state = await harness.snapshot(WorkingDirectoryDoc, id, context);
    return state ? state.folder : (await directoryOf(null)).folder;
  }
  const context = BACKGROUND_CONTEXT;
  async function records() {
    const result = []; let cursor: Cursor | undefined;
    do { const page = await storage.scanConversations({}, 128, cursor, context); result.push(...page.items); cursor = page.next; } while (cursor);
    return result;
  }
  async function resolve(id: string) {
    const record = (await records()).find(item => String(item.id) === id);
    const conversation = record && await harness.conversation(record.id, context);
    if (!conversation) throw new Error('Conversation not found');
    return conversation;
  }
  async function family(id: ConversationId) {
    const self = (await harness.snapshot(AgentDefinitionContextDoc, id, context))?.child;
    const parentId = self?.parentId ?? String(id);
    const members = [{ id: parentId, name: 'parent', child: null as SubagentMetadata | null }];
    for (const record of await records()) {
      const child = (await harness.snapshot(AgentDefinitionContextDoc, record.id, context))?.child;
      if (child?.parentId === parentId) members.push({ id: String(record.id), name: child.name, child });
    }
    return { self, members };
  }
  /** The entries after a checkpoint, scanned newest first only back to it (one page held at a time); null when `checkpoint`
   * is not one of this conversation's checkpoints. */
  async function since(id: ConversationId, checkpoint: string): Promise<EntryId[] | null> {
    const after: EntryId[] = []; let cursor: Cursor | undefined;
    do {
      const page = await storage.scanEntries({ conversationId: id, order: 'descending' }, 128, cursor, context);
      for (const entry of page.items) {
        if (String(entry.id) === checkpoint) return entry.kind === 'gitspace.checkpoint' ? after : null;
        after.push(entry.id);
      }
      cursor = page.next;
    } while (cursor);
    return null;
  }
  return async (input: Parameters<ToolServices['invoke']>[0]): Promise<RuntimeToolResult> => {
    const target = await resolve(input.conversationId);
    let output: string;
    if (input.tool === 'agents') {
      const args = RuntimeAgentsArgumentsSchema.parse(input.args);
      const group = await family(target.id);
      if (args.op === 'spawn') {
        if (group.self) throw new Error('Subagents cannot spawn nested agents');
        await options.refreshDefinitions?.(target);
        const previousId = (await harness.snapshot(Anchors, target.id, context))?.children[input.attemptId];
        // Checked before the child exists: a cwd that leaves the workspace or lies in no repository fails the spawn.
        const childCwd = previousId || args.cwd === undefined ? undefined : resolveCwd(args.cwd, (await harness.snapshot(WorkingDirectoryDoc, target.id, context))?.cwd ?? null);
        const childDirectory: DirectoryChain | null = childCwd === undefined ? null : await directoryOf(childCwd);
        const previous = previousId ? (await harness.snapshot(AgentDefinitionContextDoc, (await resolve(previousId)).id, context))?.child : null;
        const definitions = await harness.snapshot(SessionControlsDoc, target.id, context);
        const definition = previous ? previous.definition : args.agent ? resolveAgentDefinitions(definitions?.definitions ?? []).agents.find(value => value.name === args.agent || value.path === args.agent) : undefined;
        if (!previous && args.agent && !definition) throw new Error('Requested agent definition not found');
        const parsed = definition ? parseCloudAgentDefinition(definition.path, definition.content) : null;
        // A named role wins; a definition's roles are tried in order; a worker (no definition) prefers Fast. Admission
        // resolves the chain against the profile and fails for an unknown or unavailable role.
        const chain = args.role ? [args.role] : parsed ? definitionRoleChain(parsed.modelSelectors) : ['fast', 'default'];
        const selection: ModelSelectionIntent = previous?.selection ?? (chain ? { kind: 'role', role: chain[0]!, ...(chain.length > 1 ? { fallback: chain.slice(1) } : {}) } : definition?.role ? { kind: 'role', role: definition.role } : definition?.provider && definition.model ? { kind: 'explicit', ...namedModel(definition.provider, definition.model) } : { kind: 'default' });
        const roleId = selection.kind === 'role' ? selection.role : null;
        const thinking = previous ? previous.thinking : modelRoleThinkingSchema.parse(parsed?.thinking ?? definition?.thinking ?? null);
        const narrowedTools = parsed?.toolsSpecified ? parsed.tools : [...SUBAGENT_READONLY_TOOLS];
        const tools = previous?.tools ?? (narrowedTools.includes('agents') ? narrowedTools : [...narrowedTools, 'agents']);
        // Checked before the child exists: a failed admission after creation would leave an empty child holding its name.
        if (!previous && args.role) {
          const roles = [...new Set([...BUILT_IN_MODEL_ROLES, ...(await options.catalog()).roles.map(role => role.id)])];
          if (!roles.includes(args.role)) throw new Error(`Model role ${args.role} is not defined in this profile; its roles are ${roles.join(', ')}`);
        }
        const name = previous?.name ?? args.name ?? `${definition?.name ?? 'worker'}-${input.attemptId}`;
        if (name === 'parent') throw new Error('The parent address is reserved');
        const selectedContext = !previous && args.select
          ? await buildSelectedContext({ storage, conversationId: target.id, selection: args.select, ...(options.workspaceId ? { sourceWorkspaceId: options.workspaceId } : {}), isRootConversation: !group.self, ...(options.readDrive ? { readDrive: options.readDrive } : {}), context })
          : null;
        const childId = await target.commit(async tx => {
          if ((await tx.doc(ConversationLifecycleDoc, target.id)).stopped) throw new Error('Conversation is stopped; only an explicit user message may resume it');
          const anchors = await tx.doc(Anchors, target.id);
          const existing = anchors.children[input.attemptId];
          if (existing) return existing;
          let siblingsCursor: Cursor | undefined;
          do {
            const page = await tx.scanConversations({}, 128, siblingsCursor);
            for (const sibling of page.items) {
              const metadata = (await tx.doc(AgentDefinitionContextDoc, sibling.id)).child;
              if (metadata?.parentId === input.conversationId && metadata.name === name) throw new Error('Agent name is already in use by a sibling');
            }
            siblingsCursor = page.next;
          } while (siblingsCursor);
          let cursor: Cursor | undefined;
          let owner;
          do { const page = await tx.scanTasks({ conversationId: target.id }, 128, cursor); owner = page.items.find(task => String(task.id) === input.taskId); cursor = page.next; } while (!owner && cursor);
          if (!owner) throw new Error('Subagent spawning task not found');
          const anchorTask = args.background ? await tx.createTask(options.backgroundAgentTask, { spawningTask: owner.id, attemptId: input.attemptId }, { ownership: { kind: 'conversation' }, conversationId: target.id, background: true }) : owner.id;
          const created = await tx.createConversation({ ownership: { kind: 'task', taskId: anchorTask } });
          if (args.background) (await tx.doc(BackgroundAgentsDoc, target.id)).children[input.attemptId] = { conversationId: created.id, owner: anchorTask };
          const childControls = await tx.doc(SessionControlsDoc, created.id);
          childControls.role = roleId;
          childControls.selection = selection;
          const definitionContext = await tx.doc(AgentDefinitionContextDoc, created.id);
          definitionContext.child = { parentId: input.conversationId, name, requestedName: args.name ?? null, attemptId: input.attemptId, definition: definition ?? null, selection, role: roleId, thinking, tools, model: null };
          anchors.children[input.attemptId] = String(created.id);
          // The child starts in its directory, told its chain: its instructions carry it for the whole conversation.
          if (childCwd !== undefined && childDirectory) {
            Object.assign(await tx.doc(WorkingDirectoryDoc, created.id), { cwd: childCwd, folder: childDirectory.folder, lastCd: null });
            markTold(await tx.doc(ContextAddendaDoc, created.id), chainAddenda(childDirectory.chain), Number.MAX_SAFE_INTEGER);
          }
          if (selectedContext) {
            await tx.appendEntry(created.id, {
              kind: SELECTED_CONTEXT_ENTRY,
              data: { parentConversationId: input.conversationId, untilEntryId: selectedContext.untilEntryId, entryCount: selectedContext.entryCount, driveCount: selectedContext.driveCount },
              model: [{ role: 'user', content: selectedContext.text, timestamp: Date.now() }],
            });
          }
          return String(created.id);
        }, context);
        const child = await resolve(childId);
        const metadata = (await harness.snapshot(AgentDefinitionContextDoc, child.id, context))?.child;
        if (!metadata) throw new Error('Child metadata missing');
        const started = await options.lifecycle.startSubagent(childId, { requestId: input.attemptId, content: args.task }, async () => {
          input.signal?.throwIfAborted();
          const model = await options.admitInference({ conversationId: childId, requestId: input.attemptId, parentConversationId: input.conversationId, selection: metadata.model ? { kind: 'explicit', ...metadata.model } : metadata.selection });
          // The definition's effort, else its role's; with neither, the parent's current effort.
          const thinking = metadata.thinking ?? model.thinking ?? (await harness.snapshot(AgentDoc, target.id, context))?.thinkingLevel ?? null;
          await child.commit(async tx => { const childState = await tx.doc(AgentDefinitionContextDoc, child.id); if (childState.child && !childState.child.model) { childState.child.model = { provider: model.provider, modelId: model.modelId, ...(model.connection === undefined ? {} : { connection: model.connection }) }; childState.child.thinking = thinking; if (model.role) { childState.child.role = model.role; (await tx.doc(SessionControlsDoc, child.id)).role = model.role; } } }, context);
          await options.configureModel(child.id, model);
          const instructions = metadata.definition ? parseCloudAgentDefinition(metadata.definition.path, metadata.definition.content).instructions : '';
          const cwd = (await harness.snapshot(WorkingDirectoryDoc, child.id, context))?.cwd ?? null;
          const directory = cwd === null ? [] : [`Your working directory is ${cwd}: bash and proc start run there when a call names no cwd.`, ...chainAddenda((await directoryOf(cwd)).chain).map(item => item.text)];
          await child.configure({ thinkingLevel: thinking, instructions: `${[instructions, ...directory].join('\n\n')}\n\nYou are ${metadata.name} (${childId}), ${metadata.tools.every(tool => SUBAGENT_READONLY_TOOLS.some(readOnly => readOnly === tool)) ? 'a read-only' : 'a'} subagent. Your parent is available at parent (${metadata.parentId}). Use agents list to discover sibling names and ids, agents send to message parent or siblings, and agents wait for events. You cannot spawn or stop agents. Your last reply goes to your parent, not to a person: never put a question card (ask=required) in it. Say in words what a person has to decide; your parent asks them.` }, context);
          input.signal?.throwIfAborted();
        });
        output = JSON.stringify({ conversationId: childId, name: metadata.name, ...(started.kind === 'submitted' ? { submissionId: started.submissionId } : { queued: SUBAGENT_QUEUED }) });
      } else if (args.op === 'send') {
        const recipient = group.members.find(member => member.id === args.to || member.name === args.to);
        if (!recipient) throw new Error('Agent address is not a parent or sibling in this conversation family');
        await options.lifecycle.deliver({ conversationId: recipient.id, requestId: input.attemptId, kind: 'agent-message', sender: { id: input.conversationId, name: group.self?.name ?? 'parent' }, text: args.message });
        const queued = (await harness.snapshot(SubagentRunQueueDoc, context))?.queue.some(item => item.conversationId === recipient.id);
        output = queued ? `Message durably admitted; ${SUBAGENT_QUEUED}` : 'Message durably admitted';
      } else if (args.op === 'wait') {
        // A message from the user ends the wait, as it ends the wait tool's: the round would otherwise hold it back.
        output = JSON.stringify(await options.lifecycle.wait(input.conversationId, { timeoutMs: args.timeoutMs, untilMessage: true, ...(input.signal ? { signal: input.signal } : {}) }));
      } else if (args.op === 'stop') {
        if (group.self) throw new Error('Subagents cannot stop agents');
        const child = group.members.find(member => member.id === args.id && member.child);
        if (!child) throw new Error('Child agent not found');
        await options.lifecycle.stop(child.id); output = 'Agent stopped';
      } else {
        const inspection = await harness.inspect(context);
        const queue = (await harness.snapshot(SubagentRunQueueDoc, context))?.queue ?? [];
        output = JSON.stringify(group.members.map(member => ({ id: member.id, name: member.name, parentId: member.child?.parentId ?? null, ...(queue.some(item => item.conversationId === member.id) ? { queued: SUBAGENT_QUEUED } : {}), tasks: inspection.tasks.filter(task => String(task.record.conversationId) === member.id).map(task => ({ id: String(task.record.id), kind: task.record.kind, state: task.record.state.status })) })));
      }
    } else if (input.tool === 'cd') {
      const args = RuntimeCdArgumentsSchema.parse(input.args);
      const state = await harness.snapshot(WorkingDirectoryDoc, target.id, context);
      if (state?.lastCd?.attemptId === input.attemptId) output = state.lastCd.output;
      else {
        const cwd = args.path === undefined ? null : resolveCwd(args.path, state?.cwd ?? null);
        const entered = await directoryOf(cwd);
        const previous = await folderOf(target.id);
        const entry = await nextEntry(storage, target.id, context);
        output = await target.commit(async tx => {
          const doc = await tx.doc(WorkingDirectoryDoc, target.id);
          if (doc.lastCd?.attemptId === input.attemptId) return doc.lastCd.output;
          const addenda = await tx.doc(ContextAddendaDoc, target.id);
          const told = entering(entered, previous, ((await tx.doc(Anchors, target.id)).open ?? []).length > 0, addenda.told);
          markTold(addenda, told, entry);
          const text = described(cwd, entered, told);
          Object.assign(doc, { cwd, folder: entered.folder, lastCd: { attemptId: input.attemptId, output: text } });
          return text;
        }, context);
      }
    } else if (input.tool === 'checkpoint') {
      const args = RuntimeCheckpointArgumentsSchema.parse(input.args);
      const cwd = args.cwd === undefined ? undefined : resolveCwd(args.cwd, (await harness.snapshot(WorkingDirectoryDoc, target.id, context))?.cwd ?? null);
      const entered = cwd === undefined ? null : await directoryOf(cwd);
      output = await target.commit(async tx => {
        const anchors = await tx.doc(Anchors, target.id);
        const existing = anchors.entries[input.attemptId];
        if (existing) return anchors.states?.[existing]?.output ?? JSON.stringify({ checkpoint: existing });
        const doc = await tx.doc(WorkingDirectoryDoc, target.id);
        const addenda = await tx.doc(ContextAddendaDoc, target.id);
        const saved: DirectoryState = { cwd: doc.cwd, folder: doc.folder, told: { ...addenda.told }, at: { ...addenda.at } };
        const entry = await tx.appendEntry(target.id, { kind: 'gitspace.checkpoint', data: { goal: args.goal, ...(cwd === undefined ? {} : { cwd }) } });
        const anchor = String(entry.id);
        anchors.entries[input.attemptId] = anchor;
        anchors.open = [...anchors.open ?? [], anchor];
        // The chain goes in this call's result, after the anchor, so the rewind that ends the stretch drops it.
        let text = JSON.stringify({ checkpoint: anchor });
        if (cwd !== undefined && entered) {
          const told = entering(entered, doc.folder, true, addenda.told);
          markTold(addenda, told, Number(entry.id) + 1);
          Object.assign(doc, { cwd, folder: entered.folder });
          text = `${text}\n\n${described(cwd, entered, told)}`;
        }
        anchors.states = { ...anchors.states, [anchor]: { ...saved, output: text } };
        return text;
      }, context);
    } else if (input.tool === 'rewind') {
      const args = RuntimeRewindArgumentsSchema.parse(input.args);
      const omitted = await since(target.id, args.checkpoint);
      if (!omitted) throw new Error('Context checkpoint not found');
      await target.commit(async tx => {
        await tx.appendEntry(target.id, { kind: 'gitspace.rewind', edits: omitted.map(entry => ({ target: entry, action: 'omit' as const })), model: [{ role: 'user', content: args.report, timestamp: Date.now() }] });
        // The stretch's entries are gone from context, so the directory and what it was told are as they were before it.
        const anchors = await tx.doc(Anchors, target.id);
        const saved = anchors.states?.[args.checkpoint];
        if (saved) {
          Object.assign(await tx.doc(WorkingDirectoryDoc, target.id), { cwd: saved.cwd, folder: saved.folder });
          Object.assign(await tx.doc(ContextAddendaDoc, target.id), { told: { ...saved.told }, at: { ...saved.at } });
        }
        anchors.open = (anchors.open ?? []).filter(open => Number(open) < Number(args.checkpoint));
      }, context);
      output = 'Context rewound; immutable history retained.';
    } else if (input.tool === 'wait') {
      const args = RuntimeWaitArgumentsSchema.parse(input.args);
      output = JSON.stringify(await options.lifecycle.wait(input.conversationId, {
        timeoutMs: args.timeoutMs ?? WAIT_MAX_MS,
        untilMessage: true,
        ...(args.timeoutMs === undefined ? { returnWhenIdle: true } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      }));
    } else throw new Error('Not a conversation tool');
    return { requestId: input.requestId, attemptId: input.attemptId, status: 'completed', content: [{ type: 'text', text: output }] };
  };
}
