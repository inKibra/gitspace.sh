import { AgentDoc, InboxDoc, UsageDoc, defineDoc, defineExtension, type Harness, type Conversation, type ConversationId, type InputSubmissionDraft, type ModelRef, type EntryId, type Storage } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { z } from 'zod';
import { parse as parseYaml } from 'yaml';
import { AgentDefinitionSchema, SessionControlSchema, ModelSelectionIntentSchema, type AgentSetupView, type RuntimeMessageDecision, type RuntimeSessionCommand, type RuntimeSessionResult, type SessionControlView } from '@gitspace/protocol-runtime/session-controls';
import { MediaPinsDoc, PlanDoc, QuestionsDoc, TodosDoc, WorkspaceDoc, boundedReplay, type Question } from './documents.js';
import { boundSessionControl, type SessionHistoryPage, type SessionHistoryPageRequest } from '@gitspace/protocol-agent';
import type { InferenceModelAdmission, RuntimeHarnessOptions } from './harness.js';
import type { TranscriptPageRequest, TranscriptPage, TranscriptContentRequest, TranscriptContentPage } from '@gitspace/blocks';
import type { SessionUsageReport } from '@gitspace/protocol-runtime/session-controls';
import { RuntimeBrowserStatusSchema, RuntimeBrowserArtifactPageSchema, RuntimeBrowserOverviewSchema, RuntimeBrowserPreviewSchema, RuntimeBrowserCaptureViewSchema, RuntimeBrowserShareSchema, RuntimeBrowserConnectedTabSchema, type RuntimeBrowserManagement, type RuntimeBrowserStatus, type RuntimeBrowserArtifactPage, type RuntimeBrowserOverview, type RuntimeBrowserPreview, type RuntimeBrowserCaptureView, type RuntimeBrowserShare, type RuntimeBrowserConnectedTab } from '@gitspace/protocol-runtime';
import { RuntimeBrowserCommentThreadSchema, RuntimeBrowserCommentThreadViewSchema, type RuntimeBrowserCommentThread, type RuntimeBrowserCommentThreadView, type RuntimeBrowserCommentWrite } from '@gitspace/protocol-runtime';
import { isSubagentTool, questionState, SECURE_INPUT_CHOICES, TAKEOVER_ANSWERS, TAKEOVER_CHOICES } from '@gitspace/protocol-runtime';
import { RuntimeBrowserCaptureShareSchema, type RuntimeBrowserCaptureShare, type RuntimeTurnStarter } from '@gitspace/protocol-runtime';
import { BUILT_IN_AGENT_DEFINITIONS } from './builtin-agents.js';
import type { ConversationLifecycle } from './conversation-lifecycle.js';
import { answerFromMessage, closeConversationQuestions, closeRepliedQuestions, type QuestionClosure } from './questions.js';
import { answerMcpElicitation, mcpElicitationResult, type McpElicitationAnswerer } from './mcp-elicitation.js';
import { AgentDefinitionContextDoc } from './subagent-state.js';
import { modelRoleThinkingSchema, parseModelRoleSelector } from '@gitspace/protocol/inference';
import { companyProvider, namedModel, providersNamed, storedModel, storedModelProviders } from '@gitspace/protocol-runtime/model-providers';
import { answersMessage, commentsMessage } from '@gitspace/protocol-runtime/comments';
import { commentLookup, editStagedComment, stageAnswer, stageComment, stagedComments, unstageAnswer, unstageComments } from './comments.js';
import type { PlanDecision } from './plan.js';
import { runOf } from './runs.js';

const ThinkingSchema = modelRoleThinkingSchema.unwrap();
const ThinkingSelectionSchema = z.discriminatedUnion('source', [z.object({ source: z.literal('profile') }), z.object({ source: z.literal('conversation'), thinking: modelRoleThinkingSchema })]);
/** `roleNotes`: when agents use each role of the profile, as `loadDefinitions` last read them. */
const ControlsSchema = z.object({ revision: z.number(), settingsRevision: z.number(), instructionsRevision: z.number(), inferenceRevision: z.number(), selection: ModelSelectionIntentSchema, role: z.string().nullable(), thinkingSelection: ThinkingSelectionSchema.optional(), fastMode: z.boolean(), goal: SessionControlSchema.shape.goal, definitions: z.array(AgentDefinitionSchema), definitionErrors: z.array(z.object({ path: z.string(), message: z.string() })).optional(), roleNotes: z.array(z.object({ role: z.string(), when: z.string() })).optional() });
export const SessionControlsDoc = defineDoc<z.infer<typeof ControlsSchema>>({ kind: 'gitspace.session-controls', version: 1, scope: 'conversation', history: 'latest', fork: 'current', initial: () => ({ revision: 0, settingsRevision: 0, instructionsRevision: 0, inferenceRevision: 0, selection: { kind: 'default' }, role: null, thinkingSelection: { source: 'profile' }, fastMode: false, goal: null, definitions: [] }), checkpointWhen: boundedReplay });
/** An explicit session effort (including auto/null) wins until the user selects another role. */
export async function applyInferenceThinking(target: Conversation, admission: InferenceModelAdmission): Promise<void> {
  const thinking = await target.commit(async tx => {
    const controls = await tx.doc(SessionControlsDoc, target.id);
    if (!controls.thinkingSelection) {
      // Older conversations stored explicit effort only on AgentDoc.
      const thinking = (await tx.doc(AgentDoc, target.id)).thinkingLevel;
      controls.thinkingSelection = thinking === undefined ? { source: 'profile' } : { source: 'conversation', thinking };
    }
    return controls.thinkingSelection.source === 'conversation' ? controls.thinkingSelection.thinking : admission.thinking;
  }, BACKGROUND_CONTEXT);
  await target.configure({ thinkingLevel: thinking ?? null }, BACKGROUND_CONTEXT);
}
/** The conversation's role, as cycling roles or an automation starting its workspace chooses it: the profile's role
 * gives the model and effort of every admission after it. */
export function selectRole(controls: z.infer<typeof ControlsSchema>, role: string): void {
  controls.role = role;
  controls.selection = role === 'default' ? { kind: 'default' } : { kind: 'role', role };
  controls.thinkingSelection = { source: 'profile' };
}
export const SessionSelectionDoc = defineDoc<{ conversationId: string | null }>({ kind: 'gitspace.session-selection', version: 1, scope: 'session', initial: () => ({ conversationId: null }), checkpointWhen: boundedReplay });
const GoalClockDoc = defineDoc<{ startedAt: number | null; elapsedSeconds: number; tokensAtStart: number }>({ kind: 'gitspace.goal-clock', version: 1, scope: 'conversation', history: 'latest', fork: 'current', initial: () => ({ startedAt: null, elapsedSeconds: 0, tokensAtStart: 0 }), checkpointWhen: boundedReplay });
const DefinitionMetadataSchema = z.object({ name: z.string().min(1).optional(), description: z.string().default(''), model: z.union([z.string(), z.array(z.string())]).optional(), thinking: ThinkingSchema.nullable().optional(), tools: z.union([z.string(), z.array(z.string())]).optional(), spawns: z.union([z.string(), z.array(z.string())]).optional() });
export function parseCloudAgentDefinition(path: string, content: string) {
  if (!/^(?:\.omp|\.agents|gitspace)\/agents\/[A-Za-z0-9._-]+\.md$/u.test(path)) throw new Error('Agent definitions must be workspace .agents/agents/*.md or .omp/agents/*.md files');
  if (new TextEncoder().encode(content).byteLength > 262144) throw new Error('Agent definition exceeds 256 KiB');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content);
  const metadata = DefinitionMetadataSchema.parse(match ? parseYaml(match[1]!) : {});
  const list = (value: string | string[] | undefined) => typeof value === 'string' ? value.split(',').map(item => item.trim()).filter(Boolean) : value ?? [];
  const tools = list(metadata.tools);
  const disallowed = tools.filter(tool => !isSubagentTool(tool));
  if (disallowed.length) throw new Error(`Agent definition requests tools subagents cannot use: ${disallowed.join(', ')}`);
  return { name: metadata.name ?? path.split('/').at(-1)!.replace(/\.md$/u, ''), description: metadata.description, modelSelectors: list(metadata.model), thinking: metadata.thinking ?? null, tools, toolsSpecified: metadata.tools !== undefined, spawns: metadata.spawns === undefined ? null : list(metadata.spawns).join(','), instructions: content.slice(match?.[0].length ?? 0).trim() };
}

/** Role names when every model selector is a `pi/role` or `@role` alias; undefined for explicit models or none. */
export function definitionRoleChain(selectors: readonly string[]): string[] | undefined {
  const roles = selectors.map(value => { const { selector } = parseModelRoleSelector(value); return selector.startsWith('pi/') ? selector.slice(3) : selector.startsWith('@') ? selector.slice(1) : undefined; });
  return roles.length && roles.every((role): role is string => role !== undefined) ? roles : undefined;
}

export function resolveAgentDefinitions(definitions: readonly z.infer<typeof AgentDefinitionSchema>[]) {
  // Workspace and cloud definitions replace a shipped one of the same name.
  const ordered = [...definitions].sort((left, right) =>
    Number(left.source === 'builtin') - Number(right.source === 'builtin')
    || Number(right.path.startsWith('.agents/agents/')) - Number(left.path.startsWith('.agents/agents/'))
    || Number(right.source === 'cloud') - Number(left.source === 'cloud')
    || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const winners = new Map<string, z.infer<typeof AgentDefinitionSchema>>();
  const diagnostics: NonNullable<AgentSetupView['diagnostics']> = [];
  for (const definition of ordered) {
    const winner = winners.get(definition.name);
    if (winner) diagnostics.push({ name: definition.name, winnerPath: winner.path, ignoredPath: definition.path });
    else winners.set(definition.name, definition);
  }
  return { agents: [...winners.values()], diagnostics };
}
export const sessionControlsExtension = defineExtension({ name: 'gitspace.session-controls', sections: [{ key: 'session-controls', async render(input, context) {
  const controls = await input.read.snapshot(SessionControlsDoc, input.conversationId, context);
  if (!controls) return '';
  const roles = controls.roleNotes?.length ? `Model roles, to choose one when you spawn an agent:\n${controls.roleNotes.map(({ role, when }) => `- ${role}: ${when}`).join('\n')}` : '';
  return [controls.goal?.status === 'active' ? `Active goal: ${controls.goal.objective}` : '', roles, ...(controls.definitionErrors ?? []).map(error => `Unavailable agent definition ${error.path}: ${error.message}`), ...resolveAgentDefinitions(controls.definitions).agents.map(definition => `Available agent ${definition.name}: ${definition.description}; model ${definition.modelSelectors.join(', ') || 'role default'}; tools ${definition.tools.join(', ') || 'read-only defaults'}. Invoke agents spawn with agent: "${definition.name}" and task, plus role (a model role id such as default, deep or fast) to choose its model role; name is a separate optional address. This child uses only its saved instructions and retained repository rules.`)].filter(Boolean).join('\n\n');
} }] });
export interface SessionHistoryService {
  conversation(id: string): Promise<ConversationId>;
  recent(target: ConversationId): Promise<{ anchorId: string | null; prompts: { entryId: string; text: string }[]; tokens: number | null }>;
  page(target: ConversationId, request: SessionHistoryPageRequest): Promise<SessionHistoryPage>;
  resolve(target: ConversationId, entryId: string): Promise<{ conversationId: ConversationId; entryId: EntryId }>;
  transcriptPage(target: ConversationId, request: TranscriptPageRequest): Promise<TranscriptPage>;
  transcriptContent(target: ConversationId, request: TranscriptContentRequest): Promise<TranscriptContentPage>;
  usage(target: ConversationId, harness: Harness): Promise<SessionUsageReport>;
}
/** A passive snapshot; an unavailable profile has no displayed default to adopt. */
export type SessionCatalog = { models: SessionControlView['models']; roles: SessionControlView['roles']; inference?: SessionControlView['inference'] };
/** The model a file, a tab or a person names `<provider>/<id>`, or by its id alone. A company's name means its subscription
 * or its API, whichever is connected: names were written so before the two were told apart. */
function catalogModel(catalog: SessionCatalog, name: string): SessionCatalog['models'][number] | undefined {
  const slash = name.indexOf('/'), at = providersNamed(name.slice(0, Math.max(slash, 0)));
  return at.map(provider => catalog.models.find(model => model.provider === provider && model.id === name.slice(slash + 1))).find(model => model !== undefined)
    ?? catalog.models.find(model => model.id === name);
}
/** The decisions a person (`deviceId`) sent with a prompt whose text is `text`. */
export type HeldDecisions = { deviceId: string; text: string; decisions: RuntimeMessageDecision[] };
export type SessionControlServices = Pick<RuntimeHarnessOptions, 'admitInference' | 'setWorkspacePhase' | 'words'> & {
  harness: Harness;
  storage: Storage;
  root: Conversation;
  history: SessionHistoryService;
  lifecycle: ConversationLifecycle;
  configureModel(id: ConversationId, model: ModelRef): Promise<void>;
  catalog(viewer?: string): Promise<SessionCatalog>;
  /** Who paid the conversation's latest model request; null before any. */
  payer?(conversationId: string): Promise<NonNullable<SessionControlView['payer']> | null>;
  reload(kind: 'settings' | 'instructions' | 'inference'): Promise<void>;
  loadAgentDefinitions?(): Promise<Array<{ path: string; content: string }>>;
  /** Keeps the decisions a person's prompt carries under the prompt's request id; called before the prompt is submitted. */
  holdDecisions?(conversationId: string, requestId: string, held: HeldDecisions): void;
  /** Journals a plan's approval or rejection a person's message carried, as that person's device. */
  recordDecision?(decision: PlanDecision & { deviceId: string }): Promise<void>;
  /** The current version of each drive file a person's message embeds, by address (media-pins.ts); never throws. */
  mediaVersions?(text: string): Promise<Record<string, string>>;
  /** Answers each management command with what it returns; `stop`, `closeTab` and `focusTab` return nothing (null);
   * `tabGroup` the group's id. `by`: the principal of the person who sent the session command, when a person sent it. */
  browser?(conversationId: string, machineId: string | undefined, command: RuntimeBrowserManagement, by?: string): Promise<RuntimeBrowserStatus | RuntimeBrowserArtifactPage | RuntimeBrowserOverview | RuntimeBrowserPreview | RuntimeBrowserCaptureView | RuntimeBrowserCaptureView[] | RuntimeBrowserShare | RuntimeBrowserShare[] | RuntimeBrowserConnectedTab | RuntimeBrowserCommentThreadView[] | RuntimeBrowserCommentThread | RuntimeBrowserCaptureShare | RuntimeBrowserCaptureShare[] | string | null>;
};
/** How the answer `answers` from a question's card closes `question`. An ask_takeover card is answered only by Not now:
 * Take over is browserTakeOver, and a held tab's card ends at its handback. A secure-input request is answered here only
 * by Decline alone: its value is typed on the secure-input page, never sent as an answer, so a Decline carrying text is
 * refused. */
function askClosure(question: Question, answers: Extract<RuntimeSessionCommand, { type: 'answerAsk' }>['answers']): Exclude<QuestionClosure, { dismissed: true }> {
  if (question.kind === 'takeover') {
    if (answers[0]?.selectedOptions[0] !== TAKEOVER_CHOICES.notNow) throw new Error('A take-over request is answered only by Not now');
    if (question.takeover?.holder === 'you') throw new Error('You hold this tab: hand it back with Resume agent');
    return { answer: TAKEOVER_ANSWERS.declined };
  }
  if (question.kind === 'secure-input') {
    if (answers.length !== 1 || answers[0]?.selectedOptions.length !== 1 || answers[0].selectedOptions[0] !== SECURE_INPUT_CHOICES.decline || answers[0].customInput) throw new Error('A secure-input request takes its value only on its secure-input page; here it can only be declined');
    return { answer: { outcome: 'declined', reason: 'The person declined it' } };
  }
  if (question.kind !== 'ask') throw new Error('Approval requests require an explicit runtime approval answer');
  if (!answers.length) throw new Error('Question answer is required');
  return { answer: answers.map(answer => ({ id: answer.id, selectedOptions: [...answer.selectedOptions], customInput: answer.customInput })) };
}
export function createSessionControls(services: SessionControlServices) {
  const { harness } = services;
  const ctx = BACKGROUND_CONTEXT;
  async function conversation(id?: string) {
    if (!id) id = (await harness.snapshot(SessionSelectionDoc, ctx))?.conversationId ?? String(services.root.id);
    if (id === String(services.root.id)) return services.root;
    const value = await harness.conversation(await services.history.conversation(id), ctx);
    if (!value) throw new Error('Conversation not found');
    return value;
  }
  async function definition(path: string, content: string, source: 'workspace' | 'cloud' | 'builtin', catalog: SessionCatalog, previous?: z.infer<typeof AgentDefinitionSchema>): Promise<z.infer<typeof AgentDefinitionSchema>> {
    const parsed = parseCloudAgentDefinition(path, content);
    const revision = previous?.content === content ? previous.revision : Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content))), value => value.toString(16).padStart(2, '0')).join('');
    const chain = definitionRoleChain(parsed.modelSelectors);
    // A role chain resolves at spawn against the profile, so an unset role is not an error; show the first one set here.
    if (chain) {
      const shown = chain.map(role => catalog.roles.find(value => value.id === role)).find(value => value !== undefined);
      return { name: parsed.name, description: parsed.description, source, path, editable: source !== 'builtin', content, revision, modelSelectors: parsed.modelSelectors, role: chain[0]!, provider: shown?.provider ?? null, model: shown?.model ?? null, thinking: parsed.thinking ?? null, selection: 'definition', tools: parsed.tools, spawns: parsed.spawns };
    }
    const selections = parsed.modelSelectors.map(value => {
      const { selector, thinking } = parseModelRoleSelector(value);
      const alias = selector.startsWith('pi/') ? selector.slice(3) : selector.startsWith('@') ? selector.slice(1) : undefined;
      const role = alias === undefined ? undefined : catalog.roles.find(value => value.id === alias);
      const model = role ? catalog.models.find(value => value.provider === role.provider && value.id === role.model) : alias === undefined ? catalogModel(catalog, selector) : undefined;
      // A company's name, or none, leaves open which of its providers runs it.
      return { role, model, thinking, provider: role || !model ? model?.provider : selector.startsWith(`${model.provider}/`) ? model.provider : companyProvider(model.provider) };
    });
    const selected = selections.find(value => value.model !== undefined);
    if (parsed.modelSelectors.length && !selected) throw new Error(`Agent model selector for ${path} is not admitted by the inference profile`);
    return { name: parsed.name, description: parsed.description, source, path, editable: source !== 'builtin', content, revision, modelSelectors: parsed.modelSelectors, role: selected?.role?.id ?? null, provider: selected?.provider ?? null, model: selected?.model?.id ?? null, thinking: parsed.thinking ?? selected?.thinking ?? selected?.role?.thinking ?? null, selection: parsed.modelSelectors.length ? 'definition' : 'settings', tools: parsed.tools, spawns: parsed.spawns };
  }
  async function loadDefinitions(target: Conversation, viewer?: string) {
    if ((await harness.snapshot(AgentDefinitionContextDoc, target.id, ctx))?.child) return;
    const [workspaceFiles, catalog, state] = await Promise.all([services.loadAgentDefinitions?.() ?? [], services.catalog(viewer), harness.snapshot(SessionControlsDoc, target.id, ctx)]);
    const files = [...BUILT_IN_AGENT_DEFINITIONS.map(file => ({ ...file, source: 'builtin' as const })), ...workspaceFiles.map(file => ({ ...file, source: 'workspace' as const }))];
    const previous = state?.definitions ?? [];
    const results = await Promise.allSettled(files.map(file => definition(file.path, file.content, file.source, catalog, previous.find(item => item.path === file.path))));
    await target.commit(async tx => {
      const draft = await tx.doc(SessionControlsDoc, target.id);
      const overrides = draft.definitions.filter(item => item.source === 'cloud');
      const paths = new Set(overrides.map(item => item.path));
      const loaded: z.infer<typeof AgentDefinitionSchema>[] = [];
      const definitionErrors: NonNullable<AgentSetupView['definitionErrors']> = [];
      for (let index = 0; index < results.length; index++) {
        const path = files[index]!.path;
        if (paths.has(path)) continue;
        const result = results[index]!;
        if (result.status === 'fulfilled') loaded.push(result.value);
        else definitionErrors.push({ path, message: result.reason instanceof Error ? result.reason.message : String(result.reason) });
      }
      const merged = [...loaded, ...overrides];
      const roleNotes = catalog.roles.flatMap(({ id, when }) => when ? [{ role: id, when }] : []);
      if (JSON.stringify([draft.definitions, draft.definitionErrors ?? [], draft.roleNotes ?? []]) !== JSON.stringify([merged, definitionErrors, roleNotes])) {
        draft.definitions = merged;
        draft.definitionErrors = definitionErrors;
        draft.roleNotes = roleNotes;
        draft.revision++;
      }
    }, ctx);
  }
  async function control(target: Conversation, viewer?: string): Promise<SessionControlView> {
    await target.commit(async tx => { await tx.doc(SessionControlsDoc, target.id); }, ctx);
    const [state, agent, inbox, usage, todos, questions, history, catalog, workspace, plan] = await Promise.all([harness.snapshot(SessionControlsDoc, target.id, ctx), target.agent(ctx), harness.snapshot(InboxDoc, target.id, ctx), harness.snapshot(UsageDoc, target.id, ctx), harness.snapshot(TodosDoc, target.id, ctx), harness.snapshot(QuestionsDoc, ctx), services.history.recent(target.id), services.catalog(viewer), harness.snapshot(WorkspaceDoc, ctx), harness.snapshot(PlanDoc, target.id, ctx)]);
    if (!state) throw new Error('Session controls missing');
    const child = (await harness.snapshot(AgentDefinitionContextDoc, target.id, ctx))?.child;
    const buckets = [...Object.values(usage?.models ?? {}), ...Object.values(usage?.tools ?? {})];
    const cost = buckets.reduce((sum, value) => sum + value.cost.total, 0);
    const pending = questions?.items.find(item => item.kind === 'ask' && item.conversationId === String(target.id) && questionState(item) === 'open');
    const queueText = (mode: 'steer' | 'followUp') => (inbox?.items ?? []).flatMap(item => item.mode === mode ? [typeof item.content === 'string' ? item.content : item.content.filter(part => part.type === 'text').map(part => part.text).join('\n')] : []);
    const intendedRole = state.selection.kind === 'role' ? state.selection.role : state.selection.kind === 'default' ? 'default' : null;
    // pi names the model by its company; the provider it runs at is the one chosen, else its role's.
    const running = child?.model ?? agent.model;
    const chosen = child?.model ?? (state.selection.kind === 'explicit' ? state.selection : undefined);
    const ofRole = catalog.roles.find(role => role.id === (child?.role ?? state.role ?? intendedRole));
    const names = !running ? [] : chosen?.modelId === running.modelId && chosen.provider === running.provider ? storedModelProviders(chosen)
      : ofRole?.model === running.modelId && companyProvider(ofRole.provider) === running.provider ? [ofRole.provider] : providersNamed(running.provider);
    const currentModel = names.map(provider => catalog.models.find(model => model.provider === provider && model.id === running?.modelId)).find(model => model !== undefined);
    // A main conversation has no model before its first message is admitted, and its agent still carries the harness's
    // default effort: show the role its selection resolves to, with that role's effort or the one chosen here.
    const intended = child || agent.model ? undefined : ofRole;
    const tokens = history.tokens;
    const context = tokens !== null && currentModel?.contextWindow ? { tokens, contextWindow: currentModel.contextWindow, percent: tokens / currentModel.contextWindow * 100 } : null;
    const clock = await harness.snapshot(GoalClockDoc, target.id, ctx);
    const goal = state.goal ? { ...state.goal, tokensUsed: Math.max(0, buckets.reduce((sum, value) => sum + value.totalTokens, 0) - (clock?.tokensAtStart ?? 0)), timeUsedSeconds: (clock?.elapsedSeconds ?? 0) + (clock?.startedAt === null || clock?.startedAt === undefined ? 0 : Math.max(0, (Date.now() - clock.startedAt) / 1000)) } : null;
    // The plan in effect; before any approval, the latest proposal.
    const inEffect = plan?.status === 'approved' ? { text: plan.text, steps: plan.steps ?? [] } : plan?.approved;
    const planView: SessionControlView['plan'] = inEffect ? { status: 'approved', revision: plan?.revision ?? 0, summary: inEffect.text, steps: inEffect.steps } : plan && plan.status !== 'draft' ? { status: plan.status, revision: plan.revision ?? 0, summary: plan.text, steps: plan.steps ?? [] } : null;
    const payer = await services.payer?.(String(target.id));
    return { sessionId: String(target.id), ...(catalog.inference ? { inference: catalog.inference } : {}), role: child?.role ?? state.role ?? intended?.id ?? null, roleLabel: child ? child.role : catalog.roles.find(role => role.id === (state.role ?? intended?.id))?.label ?? null, roles: catalog.roles.map(role => ({ ...role, current: role.id === state.role })), provider: currentModel?.provider ?? names[0] ?? intended?.provider ?? null, models: catalog.models, model: running?.modelId ?? intended?.model ?? null, thinking: child ? child.thinking : intended ? (state.thinkingSelection?.source === 'conversation' ? state.thinkingSelection.thinking : intended.thinking) ?? null : agent.thinkingLevel, fastMode: state.fastMode, planMode: !child && workspace?.phase === 'plan', context, cost, todos: todos ? [{ name: 'Workspace', tasks: todos.items.map(item => ({ content: item.text, status: item.status === 'active' ? 'in_progress' : item.status, blocker: null, ...(item.planStep ? { planStep: item.planStep } : {}) })) }] : [], queue: { steering: queueText('steer'), followUp: queueText('followUp') }, historyAnchorId: history.anchorId, history: boundSessionControl({ history: history.prompts }).history, goal, pendingAsk: pending ? { id: pending.id, source: 'ask-tool', links: [], questions: [{ id: pending.id, question: pending.prompt, header: null, options: pending.choices.map(label => ({ label, description: null, preview: null })), multi: false, recommended: null, written: true }] } : null, plan: planView, ...(payer === undefined ? {} : { payer }) };
  }
  /** `deviceId`: the signed-in device that sent the command, when a person sent it; Take over records it as the tab's
   * holder. `by`: that person's principal; a comment they write names them. `starter`: who gives an answer; without one
   * it is nobody's. */
  async function execute(id: string | undefined, command: RuntimeSessionCommand, canApprove = false, deviceId?: string, by?: string, starter: RuntimeTurnStarter | null = null): Promise<RuntimeSessionResult> {
    let target = await conversation(id);
    const child = (await harness.snapshot(AgentDefinitionContextDoc, target.id, ctx))?.child;
    if (child && !['control', 'agentSetup', 'historyAnchorId', 'historyPage', 'transcriptPage', 'transcriptContent', 'usage', 'stop', 'commentLookup'].includes(command.type)) {
      throw new Error('Subagents accept inspection and scoped Stop only; target the workspace main conversation for user messages and mutations');
    }
    if (!child && ['agentSetup', 'saveAgentDefinition', 'prompt', 'reloadSettings', 'instructionsChanged', 'inferenceChanged'].includes(command.type)) await loadDefinitions(target, by);
    await target.commit(async tx => { await tx.doc(SessionControlsDoc, target.id); }, ctx);
    const mutate = (apply: (draft: z.infer<typeof ControlsSchema>) => void) => target.commit(async tx => { const draft = await tx.doc(SessionControlsDoc, target.id); apply(draft); draft.revision++; }, ctx);
    /** Admits the conversation's selected model for one request and configures it. Every model request runs on an
     * admission; it is also how a reopened runtime learns the conversation's model, which pi checks before any hook
     * binds the request: a compaction asked for after a restart failed for want of it. */
    const admitted = async (requestId: string) => {
      const selection = child?.model ? { kind: 'explicit' as const, ...child.model } : (await harness.snapshot(SessionControlsDoc, target.id, ctx))?.selection ?? { kind: 'default' as const };
      const model = await services.admitInference({ conversationId: String(target.id), requestId, selection });
      await services.configureModel(target.id, model);
      return model;
    };
    switch (command.type) {
      case 'browserStatus': case 'browserRevoke': case 'browserReconcile': case 'browserDiscard': case 'browserArtifact': {
        if (!canApprove) throw new Error('Browser management requires human capability');
        if (!services.browser) throw new Error('Browser management unavailable');
        const action = { browserStatus: 'status', browserRevoke: 'revoke', browserReconcile: 'reconcile', browserDiscard: 'discard', browserArtifact: 'artifact' }[command.type] as RuntimeBrowserManagement['action'];
        const { type: _type, machineId, ...fields } = command;
        const result = await services.browser(String(target.id), machineId, { action, ...fields });
        return { control: await control(target, by), ...(command.type === 'browserArtifact' ? { browserArtifact: RuntimeBrowserArtifactPageSchema.parse(result) } : { browserStatus: RuntimeBrowserStatusSchema.parse(result) }) };
      }
      case 'browserOverview': case 'browserPreview': {
        if (!canApprove) throw new Error('Browser management requires human capability');
        if (!services.browser) throw new Error('Browser management unavailable');
        if (command.type === 'browserOverview') return { control: await control(target, by), browserOverview: RuntimeBrowserOverviewSchema.parse(await services.browser(String(target.id), undefined, { action: 'overview' })) };
        return { control: await control(target, by), browserPreview: RuntimeBrowserPreviewSchema.parse(await services.browser(String(target.id), undefined, { action: 'preview', groupId: command.groupId, targetId: command.targetId })) };
      }
      // Captures (docs/APERTURE-DESIGN.md §11): the workspace's list, and recording a tab's screencast, which you start
      // and stop from the Browser tab.
      case 'browserCaptures': case 'browserCaptureStart': case 'browserCaptureStop': {
        if (!canApprove) throw new Error('Browser management requires human capability');
        if (!services.browser) throw new Error('Browser management unavailable');
        if (command.type === 'browserCaptures') return { control: await control(target, by), browserCaptures: RuntimeBrowserCaptureViewSchema.array().parse(await services.browser(String(target.id), undefined, { action: 'captures' })) };
        const management: RuntimeBrowserManagement = command.type === 'browserCaptureStart' ? { action: 'captureStart', groupId: command.groupId, targetId: command.targetId } : { action: 'captureStop', captureId: command.captureId };
        return { control: await control(target, by), browserCapture: RuntimeBrowserCaptureViewSchema.parse(await services.browser(String(target.id), undefined, management)) };
      }
      // Capture share links (docs/APERTURE-DESIGN.md §11): the workspace's capture shares, sharing a saved capture, ending one.
      case 'browserCaptureShares': case 'browserCaptureShareCreate': case 'browserCaptureShareRevoke': {
        if (!canApprove) throw new Error('Browser management requires human capability');
        if (!services.browser) throw new Error('Browser management unavailable');
        if (command.type === 'browserCaptureShares') return { control: await control(target, by), browserCaptureShares: RuntimeBrowserCaptureShareSchema.array().parse(await services.browser(String(target.id), undefined, { action: 'captureShares' })) };
        const management: RuntimeBrowserManagement = command.type === 'browserCaptureShareCreate' ? { action: 'captureShareCreate', captureId: command.captureId, comment: command.comment, expiresInMinutes: command.expiresInMinutes } : { action: 'captureShareRevoke', captureShareId: command.captureShareId };
        return { control: await control(target, by), browserCaptureShare: RuntimeBrowserCaptureShareSchema.parse(await services.browser(String(target.id), undefined, management)) };
      }
      // Share links (docs/APERTURE-DESIGN.md §8): the workspace's shares, sharing a tab of its Chrome group, ending a
      // share, connecting the tab of a share link you pasted.
      case 'browserShares': case 'browserShareCreate': case 'browserShareRevoke': case 'browserShareConnect': {
        if (!canApprove) throw new Error('Browser management requires human capability');
        if (!services.browser) throw new Error('Browser management unavailable');
        const id = String(target.id);
        if (command.type === 'browserShares') return { control: await control(target, by), browserShares: RuntimeBrowserShareSchema.array().parse(await services.browser(id, undefined, { action: 'shares' })) };
        if (command.type === 'browserShareConnect') return { control: await control(target, by), browserConnectedTab: RuntimeBrowserConnectedTabSchema.parse(await services.browser(id, undefined, { action: 'shareConnect', shareId: command.shareId, secret: command.secret })) };
        const management: RuntimeBrowserManagement = command.type === 'browserShareCreate' ? { action: 'shareCreate', groupId: command.groupId, targetId: command.targetId, comment: command.comment, expiresInMinutes: command.expiresInMinutes } : { action: 'shareRevoke', shareId: command.shareId };
        return { control: await control(target, by), browserShare: RuntimeBrowserShareSchema.parse(await services.browser(id, undefined, management)) };
      }
      // Comments (docs/APERTURE-DESIGN.md §9), as you: the workspace's threads, a reply, resolving or reopening one, and
      // a new thread from the capture player.
      case 'browserComments': case 'browserCommentReply': case 'browserCommentResolve': case 'browserCommentAdd': {
        if (!canApprove) throw new Error('Browser management requires human capability');
        if (!services.browser) throw new Error('Browser management unavailable');
        const id = String(target.id);
        if (command.type === 'browserComments') return { control: await control(target, by), browserComments: RuntimeBrowserCommentThreadViewSchema.array().parse(await services.browser(id, undefined, { action: 'comments', ...(command.status ? { status: command.status } : {}), ...(command.captureId ? { captureId: command.captureId } : {}), ...(command.limit ? { limit: command.limit } : {}) })) };
        const write: RuntimeBrowserCommentWrite = command.type === 'browserCommentReply' ? { op: 'reply', threadId: command.threadId, text: command.text }
          : command.type === 'browserCommentResolve' ? { op: 'resolve', threadId: command.threadId, ...(command.reopen === undefined ? {} : { reopen: command.reopen }) }
            : { op: 'comment', source: command.source, page: command.page, anchor: command.anchor, text: command.text };
        return { control: await control(target, by), browserComment: RuntimeBrowserCommentThreadSchema.parse(await services.browser(id, undefined, { action: 'commentWrite', write }, by)) };
      }
      // Your Chrome's workspace group from the Browser tab: Stop, Close tab (a cloud tab too) and Focus in Chrome.
      case 'browserStop': case 'browserCloseTab': case 'browserFocusTab': {
        if (!canApprove) throw new Error('Browser management requires human capability');
        if (!services.browser) throw new Error('Browser management unavailable');
        await services.browser(String(target.id), undefined, command.type === 'browserStop' ? { action: 'stop', groupId: command.groupId } : { action: command.type === 'browserCloseTab' ? 'closeTab' : 'focusTab', groupId: command.groupId, targetId: command.targetId });
        return { control: await control(target, by) };
      }
      // Show on page: your Chrome's tab to the front, comment mode on, the thread open.
      case 'browserCommentShow': {
        if (!canApprove) throw new Error('Browser management requires human capability');
        if (!services.browser) throw new Error('Browser management unavailable');
        await services.browser(String(target.id), undefined, { action: 'commentShow', groupId: command.groupId, targetId: command.targetId, threadId: command.threadId });
        return { control: await control(target, by) };
      }
      // Take over (docs/APERTURE-DESIGN.md §7.2) on your Chrome's or the cloud browser's tab, from this device; Resume agent hands it back.
      case 'browserTakeOver': case 'browserResume': {
        if (!canApprove) throw new Error('Browser management requires human capability');
        if (!services.browser) throw new Error('Browser management unavailable');
        await services.browser(String(target.id), undefined, command.type === 'browserTakeOver' ? { action: 'takeOver', groupId: command.groupId, targetId: command.targetId, device: deviceId ?? null } : { action: 'resume', groupId: command.groupId, targetId: command.targetId });
        return { control: await control(target, by) };
      }
      // Everything (browser-powers.ts) on the workspace's group on your Chrome, from the Browser tab: allowed for an hour, or ended now.
      case 'browserEverything': {
        if (!canApprove) throw new Error('Browser management requires human capability');
        if (!services.browser) throw new Error('Browser management unavailable');
        await services.browser(String(target.id), undefined, { action: 'everything', pairingId: command.pairingId, on: command.on });
        return { control: await control(target, by) };
      }
      // Adding a tab from your Chrome's popup: the workspace's group on that Chrome, made or renewed.
      case 'browserTabGroup': {
        if (!canApprove) throw new Error('Browser management requires human capability');
        if (!services.browser) throw new Error('Browser management unavailable');
        return { control: await control(target, by), browserGroupId: z.string().uuid().parse(await services.browser(String(target.id), undefined, { action: 'tabGroup', pairingId: command.pairingId })) };
      }
      case 'prompt': {
        // The account turns a prompt's attachments into <attachment … /> tags and its included notes into "Note from …"
        // lines in its text before it gets here.
        if (command.attachments) throw new Error('A prompt\'s attachments are resolved by the account before the workspace takes it');
        if (command.notes) throw new Error('A prompt\'s notes are resolved by the account before the workspace takes it');
        await services.lifecycle.userInput(String(target.id), async () => {
          const requestId = command.requestId ?? crypto.randomUUID();
          await applyInferenceThinking(target, await admitted(requestId));
          const comments = command.comments?.length ? await stagedComments(harness, command.comments) : [];
          const answered = command.answers?.map(answer => answer.questionId) ?? [];
          let decisions: PlanDecision[] = [];
          let approved = false;
          // The drive media its text embeds are pinned at the versions they have now, in the commit that takes it.
          const pins = await services.mediaVersions?.(command.text) ?? {};
          // A person's message (one sent from a device) replies to the conversation's open questions, in the commit that
          // takes it; a prompt with no device (an inspector's, a machine's) closes none. The staged answers it carries
          // answer their questions in that commit, and go as its lines and data after its text; the staged comments it
          // carries go after them, and leave the staged comments once it is in.
          // A prompt sent again with a request id the conversation already took finds it there and adds nothing.
          const submitted = await target.commit(async tx => {
            if (command.requestId !== undefined && await tx.submissionByRequest(target.id, command.requestId)) return false;
            if (deviceId !== undefined) await closeRepliedQuestions(tx, target.id, answered, requestId);
            const taken = command.answers?.length ? await answerFromMessage(tx, target.id, command.answers, canApprove, requestId) : { answers: [], decisions: [], approved: false };
            decisions = taken.decisions;
            approved = taken.approved;
            const content = commentsMessage(answersMessage(command.text, taken.answers), comments);
            if (deviceId !== undefined && command.decisions?.length) services.holdDecisions?.(String(target.id), requestId, { deviceId, text: content, decisions: command.decisions });
            if (Object.keys(pins).length) (await tx.doc(MediaPinsDoc, target.id)).inputs[requestId] = pins;
            await target.submit(tx, { type: 'input', requestId, content, whenBusy: command.streamingBehavior ?? 'followUp' });
            return true;
          }, ctx);
          if (!submitted) return;
          if (command.comments?.length) await unstageComments(harness, comments.map(({ id }) => id));
          if (approved) await services.setWorkspacePhase?.('code');
          if (deviceId !== undefined) for (const decision of decisions) await services.recordDecision?.({ ...decision, deviceId });
        });
        break;
      }
      case 'stageComment': await stageComment(harness, services.storage, target, command, deviceId ?? null); break;
      case 'editComment': await editStagedComment(harness, command.id, command.note); break;
      case 'unstageComment': await unstageComments(harness, [command.id]); break;
      case 'stageAnswer': await stageAnswer(harness, target, command.questionId, command.answer, canApprove, deviceId ?? null); break;
      case 'unstageAnswer': await unstageAnswer(harness, command.questionId); break;
      case 'setModel': { const { models } = await services.catalog(by), { connection } = command, chosen = connection === undefined ? catalogModel({ models, roles: [] }, `${command.provider}/${command.model}`) : models.find(model => model.provider === connection && model.id === command.model); if (!chosen) throw new Error('Model is not admitted by the inference profile'); const model = connection === undefined ? namedModel(command.provider, chosen.id) : storedModel(connection, chosen.id); await services.configureModel(target.id, { provider: model.provider, modelId: model.modelId }); await mutate(draft => { draft.role = null; draft.selection = { kind: 'explicit', ...model }; }); break; }
      case 'setThinking': { const thinking = modelRoleThinkingSchema.parse(command.thinking); await target.configure({ thinkingLevel: thinking }, ctx); await mutate(draft => { draft.thinkingSelection = { source: 'conversation', thinking }; }); break; }
      case 'cycleRole': { const catalog = await services.catalog(by); if (!catalog.roles.length) throw new Error('No configured inference roles'); const state = await harness.snapshot(SessionControlsDoc, target.id, ctx); const index = catalog.roles.findIndex(role => role.id === state?.role); const next = index < 0 ? command.direction === 'forward' ? 0 : catalog.roles.length - 1 : (index + (command.direction === 'forward' ? 1 : catalog.roles.length - 1)) % catalog.roles.length; const role = catalog.roles[next]!; await services.configureModel(target.id, { provider: companyProvider(role.provider), modelId: role.model }); await target.configure({ thinkingLevel: modelRoleThinkingSchema.parse(role.thinking) }, ctx); await mutate(draft => selectRole(draft, role.id)); break; }
      case 'setFast': await mutate(draft => { draft.fastMode = command.enabled; }); break;
      case 'setWorkspacePhase':
        await services.setWorkspacePhase?.(command.phase, command.expectedPhase);
        await harness.commit(async tx => { const workspace = await tx.doc(WorkspaceDoc); workspace.phase = command.phase; }, ctx);
        break;
      case 'setGoal': await target.commit(async tx => {
        const draft = await tx.doc(SessionControlsDoc, target.id);
        const clock = await tx.doc(GoalClockDoc, target.id);
        const usage = await tx.doc(UsageDoc, target.id);
        const now = Date.now();
        if (command.enabled) {
          const objective = command.objective?.trim() || draft.goal?.objective;
          if (!objective) throw new Error('A goal objective is required');
          if (!draft.goal || objective !== draft.goal.objective) {
            clock.elapsedSeconds = 0;
            clock.tokensAtStart = [...Object.values(usage.models), ...Object.values(usage.tools)].reduce((sum, value) => sum + value.totalTokens, 0);
            draft.goal = { id: crypto.randomUUID(), status: 'active', objective, tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0 };
          } else draft.goal.status = 'active';
          clock.startedAt ??= now;
        } else if (draft.goal) {
          draft.goal.status = 'paused';
          if (clock.startedAt !== null) clock.elapsedSeconds += Math.max(0, (now - clock.startedAt) / 1000);
          clock.startedAt = null;
        }
        draft.revision++;
      }, ctx); break;
      case 'compact': await admitted(crypto.randomUUID()); await target.compact(command.instructions, ctx); break;
      case 'clearQueue': await target.commit(async tx => {
        const inbox = await tx.doc(InboxDoc, target.id);
        for (const item of inbox.items) if (item.mode !== 'write') tx.settleSubmission(item.id, { status: 'unanswered', reason: 'withdrawn' });
        inbox.items = inbox.items.filter(item => item.mode === 'write');
      }, ctx); break;
      case 'removeQueuedMessage': {
        const { kind, index } = command;
        await target.commit(async tx => {
          const inbox = await tx.doc(InboxDoc, target.id);
          const selected = inbox.items.filter(item => item.mode === (kind === 'steering' ? 'steer' : 'followUp'))[index];
          if (!selected) throw new Error('Queued message not found');
          tx.settleSubmission(selected.id, { status: 'unanswered', reason: 'withdrawn' });
          inbox.items.splice(inbox.items.findIndex(item => item.id === selected.id), 1);
        }, ctx);
        break;
      }
      case 'promoteQueuedMessage': {
        const { index } = command;
        const queued = (await harness.snapshot(InboxDoc, target.id, ctx))?.items.filter(item => item.mode === 'followUp')[index];
        const sent = queued && await target.commit(async tx => (await tx.submission(queued.id))?.requestId, ctx);
        const refused = sent === undefined ? null : await services.words?.promotionRefusal(String(target.id), sent) ?? null;
        if (refused !== null) throw new Error(refused);
        await services.lifecycle.runWhileActive(String(target.id), () => target.commit(async tx => {
          const inbox = await tx.doc(InboxDoc, target.id);
          const selected = inbox.items.filter(item => item.mode === 'followUp')[index];
          if (!selected || selected.mode !== 'followUp' || selected.id !== queued?.id) throw new Error('Queued message not found');
          // Steered in, an answer would act with the rights of whoever started the running turn, not its sender's.
          const message = (await tx.submission(selected.id))?.requestId;
          if (message !== undefined && (await tx.doc(QuestionsDoc)).items.some(question => question.message === message)) throw new Error('This message answers a question, so it gets a turn of its own, as you, when this one ends. Stop this turn to have it sooner.');
          selected.mode = 'steer';
        }, ctx));
        break;
      }
      case 'answerAsk': await services.lifecycle.closeQuestion(command.id, starter, async (question, tx, conversationId) => {
        if (question.conversationId !== String(target.id)) throw new Error(`Question ${command.id} belongs to another conversation`);
        // An MCP server's question is answered to its server (`mcp-elicitation.ts`): by a person on a signed-in device,
        // or an MCP client they use; it replies to nothing else the conversation asked.
        if (question.kind === 'mcp-elicitation') {
          if (deviceId === undefined) throw new Error(`Question ${question.id} is answered by a person, or by their MCP client`);
          const at = new Date().toISOString();
          const answerer: McpElicitationAnswerer = command.answeredBy === 'mcp-client' ? { by: 'mcp-client', answeredBy: { by: 'mcp-client', at } } : { by: 'person' };
          return { closure: await answerMcpElicitation(tx, question, mcpElicitationResult(question, command.answers, answerer), answerer), value: undefined };
        }
        const closure = askClosure(question, command.answers);
        if (command.answeredBy === 'mcp-client') closure.answeredBy = { by: 'mcp-client', at: new Date().toISOString() };
        // A person's answer (one sent from a device) also replies to the conversation's other open questions.
        if (deviceId !== undefined) await closeRepliedQuestions(tx, conversationId, [question.id]);
        return { closure, value: undefined };
      }); break;
      // Dismissing an MCP server's question cancels its request: the server gets `cancel`.
      case 'dismissQuestion': await services.lifecycle.closeQuestion(command.id, starter, async (question, tx) => {
        if (question.conversationId !== String(target.id)) throw new Error(`Question ${command.id} belongs to another conversation`);
        if (question.takeover?.holder === 'you') throw new Error('You hold this tab: hand it back with Resume agent');
        if (question.kind === 'mcp-elicitation') return { closure: await answerMcpElicitation(tx, question, { action: 'cancel' }, { by: 'person' }), value: undefined };
        return { closure: { dismissed: true }, value: undefined };
      }); break;
      case 'stop': await services.lifecycle.stop(String(target.id)); break;
      case 'navigateTree': {
        await target.abort(ctx);
        // The conversation continues from a fork: questions it left open close as stopped.
        await harness.commit(tx => closeConversationQuestions(tx, new Map([[String(target.id), target.id]])), ctx);
        const resolved = await services.history.resolve(target.id, command.entryId);
        const source = await harness.conversation(resolved.conversationId, ctx);
        if (!source) throw new Error('History conversation not found');
        target = await source.fork(resolved.entryId, { ownership: { kind: 'ownerless' } }, ctx);
        await harness.commit(async tx => { const selection = await tx.doc(SessionSelectionDoc); selection.conversationId = String(target.id); }, ctx);
        break;
      }
      case 'saveAgentDefinition': {
        const saved = await definition(command.path, command.content, 'cloud', await services.catalog(by));
        await mutate(draft => {
          const previous = draft.definitions.find(definition => definition.path === command.path);
          if ((previous?.revision ?? null) !== command.expectedRevision) throw new Error('Agent definition revision conflict');
          if (previous) draft.definitions.splice(draft.definitions.indexOf(previous), 1, saved); else draft.definitions.push(saved);
          draft.definitionErrors = (draft.definitionErrors ?? []).filter(error => error.path !== command.path);
        });
        break;
      }
      case 'reloadSettings': case 'instructionsChanged': case 'inferenceChanged': { const kind = command.type === 'reloadSettings' ? 'settings' : command.type === 'instructionsChanged' ? 'instructions' : 'inference'; await services.reload(kind); await mutate(draft => { if (kind === 'settings') draft.settingsRevision++; else if (kind === 'instructions') draft.instructionsRevision++; else draft.inferenceRevision++; }); break; }
      case 'resume': harness.resume(); break;
      // After a run ended unanswered: it runs again on the conversation as it is, admitted like a prompt, with no message.
      case 'continue':
        await services.lifecycle.userInput(String(target.id), async () => {
          const requestId = crypto.randomUUID();
          await applyInferenceThinking(target, await admitted(requestId));
          await target.submit({ type: 'continue', requestId }, ctx);
        });
        break;
      case 'persist': case 'handoff': await mutate(draft => { draft.revision++; }); break;
      case 'control': case 'agentSetup': case 'historyAnchorId': case 'historyPage': case 'transcriptPage': case 'transcriptContent': case 'usage': case 'commentLookup': case 'run': break;
    }
    const result: RuntimeSessionResult = { control: await control(target, by) };
    if (command.type === 'agentSetup' || command.type === 'saveAgentDefinition') {
      const state = await harness.snapshot(SessionControlsDoc, target.id, ctx);
      result.setup = { sessionId: String(target.id), ...(child ? { agents: child.definition ? [{ ...child.definition, editable: false }] : [], diagnostics: [], definitionErrors: [] } : { ...resolveAgentDefinitions(state?.definitions ?? []), definitionErrors: state?.definitionErrors ?? [] }) };
    }
    if (command.type === 'historyPage') result.historyPage = await services.history.page(target.id, command.request);
    if (command.type === 'transcriptPage') result.transcriptPage = await services.history.transcriptPage(target.id, command.request);
    if (command.type === 'transcriptContent') result.transcriptContent = await services.history.transcriptContent(target.id, command.request);
    if (command.type === 'usage') result.usage = await services.history.usage(target.id, harness);
    if (command.type === 'commentLookup') result.commentLookup = await commentLookup(harness, command.turnIds, command.documents, command.drivePaths, command.repoPaths);
    if (command.type === 'run') result.run = await runOf(harness, services.storage, target, command.requestId, ctx);
    return result;
  }
  return { execute, control, conversation, loadDefinitions };
}
