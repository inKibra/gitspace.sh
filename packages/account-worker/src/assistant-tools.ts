// The GitSpace assistant's tools (map §4c, §4d, Q6). The model sees five: `find_tools` searches the asker's reviewed
// read-only catalog (`buildReadOnlyCatalog`), `call_tool` calls one of those tools as the asker (`runAssistantCalls`:
// their procedure policy, and an MCP client's grant), `read_skill` reads an assistant playbook, `find_changes` searches
// the tools of the asker's grant it may suggest (`unsuggestable`), and `suggest_change` records a change for the asker
// to make themselves. Nothing here makes a change: a tool outside the read-only catalog is never called, and a
// suggestion is only kept in the thread. Each call is kept in the thread's ledger (tool, arguments, outcome and result
// size); results reach the model cut at ASSISTANT_RESULT_BYTES.
import { parse } from 'devalue';
import { z } from 'zod';
import type { Tool, ToolCall } from '@earendil-works/pi-ai';
import { ASSISTANT_DENY, buildReadOnlyCatalog, buildToolCatalog, inputSecrets, normalizeToolInput, toolAllowed, type CatalogEntry, type CatalogGrant } from '@gitspace/mcp-server/catalog';
import { accountRpcAuthority } from '@gitspace/protocol/account-rpc';
import { ASSISTANT_SKILL_INDEX, ASSISTANT_SKILLS } from '@gitspace/protocol/assistant-skills';
import { requiresOperatorDecision, scopeAllowsProject } from '@gitspace/protocol/device-grant';
import { teamDefaults } from './vault-inference.js';
import { procedureJsonRepresentation } from '@gitspace/protocol/json-representation';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { GHOST_QUESTION_MAX } from '@gitspace/protocol-runtime';
import { runtimeToolParameters } from '@gitspace/runtime-core';
import { accountObject } from './account-objects.js';
import { assistantCaller, runAssistantCalls, type AssistantActor } from './assistant-caller.js';
import { ASSISTANT_ARGS_CHARACTERS, type AssistantCall, type AssistantSuggestion } from './assistant-thread.js';
import type { GhostAgentRequest } from './ghost.js';
import { acrossRelease } from './release-worker.js';
import { readProjectWorkspaces } from './workspace-board.js';
import { searchWorkspaces } from './workspace-search.js';
import { WORKSPACE_SEARCH_MAX } from '@gitspace/protocol/workspace-search';
/** Bytes of one tool result the model reads; past it the result is cut and says so. */
export const ASSISTANT_RESULT_BYTES = 24_576;
/** Tools one search returns. */
const FOUND_TOOLS = 8;
/** Characters of a suggestion's reason that are kept. */
const WHY_CHARACTERS = 300;

/** Where the assistant keeps what its tools did: the thread's ledger and suggestions (`AssistantThreadDO`). */
export interface AssistantLedger {
  recordCall(principalId: string, call: AssistantCall): Promise<void>;
  suggest(principalId: string, input: { tool: string; args: unknown; title: string }): Promise<AssistantSuggestion>;
}
/** A change the agent suggested: the MCP tool and its arguments (as JSON text: they cross Durable Object RPC) the asker
 * may call, why, the title GitSpace wrote for it (the procedure's step-up change, else the tool's title), and its nonce
 * in the thread. */
export interface AssistantSuggested { tool: string; argumentsJson: string; why: string; title: string; nonce: string }
/** What one tool call gives the model. */
export interface AssistantToolResult { text: string; isError: boolean }
export interface AssistantTools {
  definitions: Tool[];
  /** The suggestions recorded so far, in order. */
  suggestions: AssistantSuggested[];
  run(call: ToolCall): Promise<AssistantToolResult>;
}

const ArgumentsSchema = z.record(z.string(), z.unknown());
const FindToolsSchema = z.object({ query: z.string().min(1).describe('Words to search tool names and descriptions for, or a tool\'s exact name.') });
const CallToolSchema = z.object({
  name: z.string().min(1).describe('The tool\'s name, as find_tools gives it (gitspace_…).'),
  arguments: ArgumentsSchema.optional().describe('The tool\'s input, as its inputSchema takes it.'),
});
const ReadSkillSchema = z.object({ name: z.string().min(1).describe('The playbook\'s name.') });
const SuggestChangeSchema = z.object({
  tool: z.string().min(1).describe('The GitSpace tool that makes the change (gitspace_…), as find_changes gives it.'),
  arguments: ArgumentsSchema.optional().describe('Its input, as its inputSchema takes it.'),
  why: z.string().min(1).describe('One sentence the asker reads: why this change.'),
});
const FindWorkspacesSchema = z.object({
  projectId: z.string().min(1).optional().describe('Limit search to one project id. Omit to search every visible project.'),
  query: z.string().min(1).optional().describe('A few telling words of what the work was about, a name, branch or file, or a pull request or issue (#12, issue 12, its GitHub address), whose own workspace wins outright.'),
  prNumbers: z.array(z.number().int().positive()).max(50).optional().describe('Exact GitHub PR numbers to check (e.g. [854, 855, 856]). Returns a byPr map with every matching workspace or [] if none.'),
  phase: z.enum(['plan', 'code', 'review', 'ship']).optional().describe('Limit to workspaces in one phase.'),
  includeArchived: z.boolean().optional().describe('Include archived workspaces (default: with a query yes, else no).'),
  limit: z.number().int().positive().max(100).optional().describe('Maximum workspaces to return (default 30, max 100).'),
});
const AskGhostSchema = z.object({
  projectId: z.string().min(1).describe('Project id containing the workspace or project agent.'),
  workspaceId: z.string().min(1).optional().describe('Workspace id to ask. Omit to ask the project agent (base space) ghost.'),
  question: z.string().trim().min(1).max(GHOST_QUESTION_MAX).describe('Concrete question for the read-only ghost about its transcript, files, diff, tests, or Review Guide.'),
  ghostId: z.uuid().optional().describe('Optional ghostId returned by a previous ask_ghost call in this answer to ask a follow-up.'),
});
const SearchChatSchema = z.object({ query: z.string().trim().min(1).max(200).describe('Words to look for, all of which an exchange must have.') });

/** Asks one read-only workspace or project-agent ghost (`GhostDO.ask`) using the team's default inference profile.
 * Caller must already have verified the target project is authorized. */
export async function askSessionGhost(env: Env, input: {
  projectId: string;
  workspaceId?: string | null;
  workspaceName: string;
  archived?: boolean;
  question: string;
  askerId: string;
  ghostId?: string;
}): Promise<{ ok: true; ghostId: string; workspaceId: string; workspaceName: string; answer: string; expiresAt: string } | { ok: false; error: string }> {
  const ghostId = input.ghostId ?? crypto.randomUUID();
  const targetWorkspaceId = input.workspaceId ?? input.projectId;
  const open: GhostAgentRequest['open'] = input.ghostId !== undefined ? null : {
    workspaceId: targetWorkspaceId,
    workspace: input.workspaceName,
    conversationId: null,
    until: null,
    archived: input.archived ?? false,
    profileId: (await teamDefaults(() => accountObject(env.CREDENTIALS, env.ACCOUNT_ID))).profile.id,
  };
  const asker = { projectId: input.projectId, workspaceId: input.projectId, conversationId: input.askerId };
  const reply = await acrossRelease(async () => await accountObject(env.GHOSTS, `${env.ACCOUNT_ID}:ghost:${ghostId}`).ask({
    ghostId, asker, question: input.question.slice(0, GHOST_QUESTION_MAX), open,
  }));
  if (reply.status === 'faded') return { ok: false, error: 'That ghost has faded; call ask_ghost without ghostId to start a new one.' };
  if (reply.status === 'failed') return { ok: false, error: reply.message };
  return { ok: true, ghostId: reply.result.ghostId, workspaceId: targetWorkspaceId, workspaceName: input.workspaceName, answer: reply.result.answer, expiresAt: reply.result.expiresAt };
}
/** A model's arguments: an object, or an object sent as JSON text. */
function argumentsOf(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? {};
  try { return JSON.parse(value); } catch { return value; }
}

/** `text` cut at ASSISTANT_RESULT_BYTES of UTF-8, saying how much there was. */
export function cutResult(text: string): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= ASSISTANT_RESULT_BYTES) return text;
  return `${new TextDecoder().decode(bytes.slice(0, ASSISTANT_RESULT_BYTES))}\n[Cut at ${ASSISTANT_RESULT_BYTES} of ${bytes.byteLength} bytes: ask for less, with a narrower input or a page.]`;
}

/** What a query word matching a tool's name counts for, against one matching its description. */
const NAME_WEIGHT = 3;
/** Whether query word `word` names name part `part`: the same word, or, when both have at least 4 letters, one a
 * prefix of the other ("projects" names `project`). */
function names(word: string, part: string): boolean {
  return word === part || (Math.min(word.length, part.length) >= 4 && (word.startsWith(part) || part.startsWith(word)));
}

/** The at most `limit` entries that match `query` best: a word naming a part of a tool's name (`gitspace_project_list`
 * has `project` and `list`) counts NAME_WEIGHT, a word only in its description 1; ties go to the shorter name, the more
 * specific tool, then catalog order. Entries matching no word are left out. */
export function rankTools(entries: readonly CatalogEntry[], query: string, limit: number): CatalogEntry[] {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1);
  return entries.map((entry, index) => {
    const parts = entry.name.split('_').slice(1);
    const description = (entry.tool.description ?? '').toLowerCase();
    const score = words.reduce((sum, word) => sum + (parts.some((part) => names(word, part)) ? NAME_WEIGHT : description.includes(word) ? 1 : 0), 0);
    return { entry, index, score, parts: parts.length };
  }).filter((match) => match.score > 0)
    .sort((left, right) => right.score - left.score || left.parts - right.parts || left.index - right.index)
    .slice(0, limit).map((match) => match.entry);
}

const RefusedSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const AnsweredSchema = z.discriminatedUnion('status', [z.object({ status: z.literal('ok'), value: z.unknown() }), z.object({ status: z.literal('error'), error: z.unknown() })]);
/** A prompt that names a conversation: its workspace reports only the main conversation's turns (`automation-turns.ts`),
 * so the assistant could not follow it (`assistant-tasks.ts`). */
const ConversationPromptSchema = z.object({ conversationId: z.string(), command: z.object({ type: z.literal('prompt') }) });
const ConversationSubmitSchema = z.object({ conversationId: z.string() });

/** Why the assistant never suggests `entry`, whatever its arguments, or null when it may: it is not the assistant
 * itself, changes something, runs in the cloud and does not decide as the person. `suggest_change`'s other checks read
 * the arguments. */
function unsuggestable(entry: CatalogEntry, readable: ReadonlyMap<string, CatalogEntry>): string | null {
  if (entry.path === 'assistant.ask') return 'The assistant does not suggest asking itself.';
  if (readable.has(entry.name) || entry.tool.annotations?.readOnlyHint === true) return `${entry.name} only reads: call it with call_tool.`;
  if (accountRpcAuthority(entry.path) !== 'cloud') return `${entry.name} runs on a machine the asker chooses; they make it in GitSpace.`;
  if (requiresOperatorDecision(entry.path)) return `${entry.name} decides as the person: they do it in GitSpace.`;
  return null;
}

/** The assistant's tools for `actor`, the person `principalId`, whose device grants `grant`; with `searchChat`, also the
 * search of their own chat. */
export function createAssistantTools(input: { env: Env; actor: AssistantActor; principalId: string; grant: CatalogGrant; ledger: AssistantLedger; searchChat?: (query: string) => string }): AssistantTools {
  const { env, actor, principalId, grant, ledger, searchChat } = input;
  const readable = new Map(buildReadOnlyCatalog(grant).map((entry) => [entry.name, entry]));
  let catalog: Map<string, CatalogEntry> | null = null;
  /** Every tool the asker's grant may call, read on first use. */
  const everything = () => catalog ??= new Map(buildToolCatalog(grant).map((entry) => [entry.name, entry]));
  let changeable: Map<string, CatalogEntry> | null = null;
  /** The tools of `everything` the assistant may suggest (`unsuggestable`), read on the first search for one. */
  const changes = () => changeable ??= new Map([...everything()].filter(([, entry]) => unsuggestable(entry, readable) === null));
  const suggestions: AssistantSuggested[] = [];
  const record = async (tool: string, args: unknown, outcome: AssistantCall['outcome'], text: string): Promise<AssistantToolResult> => {
    await ledger.recordCall(principalId, { tool, args, outcome, resultBytes: new TextEncoder().encode(text).byteLength, runId: null });
    return { text: cutResult(text), isError: outcome !== 'ok' };
  };
  const skills = ASSISTANT_SKILL_INDEX.map((skill) => `${skill.id} (${skill.description})`).join('; ');
  const definitions: Tool[] = [
    { name: 'find_tools', description: 'Search the GitSpace tools you may call (all read-only) by words, or name one exactly. Returns each match\'s name, description and inputSchema; past the result limit, later matches come without their schema: search again for one by its exact name.', parameters: runtimeToolParameters(FindToolsSchema) },
    { name: 'call_tool', description: `Call one read-only GitSpace tool found with find_tools, as the asker, with their permissions. Returns its result as JSON, cut at ${ASSISTANT_RESULT_BYTES} bytes. A tool that changes anything is refused: suggest it with suggest_change.`, parameters: runtimeToolParameters(CallToolSchema) },
    { name: 'find_workspaces', description: 'Find workspaces and linked GitHub PRs across the projects the asker can see. query finds the workspace that has the context: it looks in the goal, first message, Review Guide, changed files, pull request and issue titles, name and branch, archived workspaces too, and gives the best first with found (where, and the words around it). prNumbers gives an exact byPr map; phase limits. Returns compact rows (id, name, phase, branch, lifecycle, pullRequests, url) — use this instead of dumping an entire project\'s workspace list.', parameters: runtimeToolParameters(FindWorkspacesSchema) },
    { name: 'ask_ghost', description: 'Ask a read-only ghost of a workspace (or of the project agent when workspaceId is omitted) a technical question about its actual transcript, code, diff, tests, or Review Guide. Never disturbs the live agent. Use this when answering technical questions instead of stopping at surface status rows.', parameters: runtimeToolParameters(AskGhostSchema) },
    { name: 'read_skill', description: `Read a GitSpace assistant playbook: which tools answer a kind of question and how to answer it. Playbooks: ${skills}.`, parameters: runtimeToolParameters(ReadSkillSchema) },
    { name: 'find_changes', description: 'Search the GitSpace tools that change something, which you may suggest with suggest_change and never call, by words, or name one exactly. Returns each match\'s name, description and inputSchema; past the result limit, later matches come without their schema: search again for one by its exact name.', parameters: runtimeToolParameters(FindToolsSchema) },
    { name: 'suggest_change', description: 'Suggest a change for the asker to make themselves: a GitSpace tool found with find_changes, and its arguments, each read with call_tool rather than guessed. It is checked and kept for the asker, and never made by you. Never put a secret value in a suggestion.', parameters: runtimeToolParameters(SuggestChangeSchema) },
    ...(searchChat === undefined ? [] : [{ name: 'search_chat', description: 'Search the whole of this person\'s chat with you, for older questions and answers than the ones you were given. Returns the newest exchanges that have every word of the query, with their dates.', parameters: runtimeToolParameters(SearchChatSchema) }]),
  ];
  /** Builds a compact pruned schema when an exact-name match's full JSON Schema exceeds ASSISTANT_RESULT_BYTES (e.g. the 131 KiB gitspace_runtime_session union). */
  function compactSchemaSummary(entry: CatalogEntry): Record<string, unknown> {
    const schema = entry.tool.inputSchema as { type?: string; properties?: Record<string, unknown>; required?: string[] } | undefined;
    const props = schema?.properties ?? {};
    const compactProps: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(props)) {
      const serialized = JSON.stringify(value);
      if (serialized.length <= 1_500) {
        compactProps[key] = value;
      } else if (value && typeof value === 'object') {
        const variants = (value as { anyOf?: unknown[]; oneOf?: unknown[] }).anyOf ?? (value as { oneOf?: unknown[] }).oneOf;
        if (Array.isArray(variants)) {
          const variantTypes = variants
            .map((v) => (v && typeof v === 'object' && 'properties' in v ? ((v as { properties?: Record<string, { const?: unknown }> }).properties?.type?.const ?? null) : null))
            .filter((t): t is string => typeof t === 'string');
          const promptVariant = variants.find((v) => v && typeof v === 'object' && 'properties' in v && (v as { properties?: Record<string, { const?: unknown }> }).properties?.type?.const === 'prompt');
          compactProps[key] = {
            description: `Discriminated union (${variants.length} variants; full schema omitted for size).`,
            ...(variantTypes.length > 0 ? { variantTypes } : {}),
            ...(promptVariant ? { promptVariant } : {}),
          };
        } else {
          compactProps[key] = { description: `Complex object (${serialized.length} bytes; omitted for size).` };
        }
      }
    }
    return {
      type: schema?.type ?? 'object',
      ...(schema?.required ? { required: schema.required } : {}),
      properties: compactProps,
      ...(entry.name === 'gitspace_runtime_session' ? { note: 'For sending a prompt to an existing workspace, prefer gitspace_workspace_prompt (projectId, workspaceId, text; requestId optional) which has a compact schema.' } : {}),
    };
  }
  /** `tool`'s search of `entries`: an exact name, else the best matches of its words, each with its inputSchema while
   * the result stays under ASSISTANT_RESULT_BYTES. */
  async function search(tool: 'find_tools' | 'find_changes', entries: ReadonlyMap<string, CatalogEntry>, raw: unknown): Promise<AssistantToolResult> {
    const { query } = FindToolsSchema.parse(raw);
    const exact = entries.get(query.trim());
    const ranked = exact !== undefined ? [exact] : rankTools([...entries.values()], query, FOUND_TOOLS);
    if (ranked.length === 0) return record(tool, { query }, 'ok', `No GitSpace tool you may ${tool === 'find_tools' ? 'call' : 'suggest'} matches "${query}". Try other words.`);
    const found: unknown[] = [];
    let bytes = 0;
    for (const entry of ranked) {
      const whole = JSON.stringify({ name: entry.name, description: entry.tool.description, inputSchema: entry.tool.inputSchema });
      bytes += whole.length;
      if (bytes <= ASSISTANT_RESULT_BYTES - 512) {
        found.push(JSON.parse(whole));
      } else if (exact !== undefined) {
        found.push({ name: entry.name, description: entry.tool.description, inputSchema: compactSchemaSummary(entry) });
      } else {
        found.push({ name: entry.name, description: entry.tool.description });
      }
    }
    return record(tool, { query }, 'ok', JSON.stringify(found));
  }

  async function callTool(raw: unknown): Promise<AssistantToolResult> {
    const parsed = CallToolSchema.safeParse(raw);
    if (!parsed.success) return { text: 'call_tool takes name and arguments.', isError: true };
    const { name } = parsed.data;
    const args = parsed.data.arguments ?? {};
    const entry = readable.get(name);
    if (entry === undefined) {
      const known = everything().get(name);
      const denied = known === undefined ? undefined : ASSISTANT_DENY[known.path];
      const why = denied !== undefined ? `${name} is not available to the assistant: ${denied}.`
        : known !== undefined ? `${name} changes something, so you cannot call it: suggest it with suggest_change.`
          : `There is no GitSpace tool ${name} you may call. Find one with find_tools.`;
      return record(name, args, 'refused', why);
    }
    const representation = procedureJsonRepresentation(entry.path);
    const normalized = normalizeToolInput(entry.path, args, representation.inputSchema);
    let decoded: unknown;
    try { decoded = representation.decodeInput(normalized); } catch { return record(name, args, 'refused', `These arguments do not match ${name}'s inputSchema.`); }
    const outcome = await runAssistantCalls(env, actor, [{ path: entry.path, input: decoded }]);
    if (outcome.status === 'refused') return record(name, args, 'refused', `${outcome.code}: ${outcome.message}`);
    if (outcome.status === 'confirm') return record(name, args, 'refused', `${name} waits for a passkey confirmation, so the assistant does not call it.`);
    const body = await outcome.response.text();
    if (outcome.response.headers.get('content-type')?.startsWith('application/json')) {
      const refused = RefusedSchema.safeParse(JSON.parse(body));
      return record(name, args, 'refused', refused.success ? `${refused.data.error.code}: ${refused.data.error.message}` : body);
    }
    const answered = AnsweredSchema.parse(parse(body));
    if (answered.status === 'error') {
      let detail: unknown;
      try { detail = representation.encodeError(answered.error); } catch { detail = String(answered.error); }
      return record(name, args, 'failed', JSON.stringify(detail));
    }
    return record(name, args, 'ok', JSON.stringify(representation.encodeOutput(answered.value)));
  }

  async function findWorkspaces(raw: unknown): Promise<AssistantToolResult> {
    const parsed = FindWorkspacesSchema.safeParse(raw ?? {});
    if (!parsed.success) return record('find_workspaces', raw, 'refused', 'Invalid find_workspaces arguments.');
    const { projectId, query, prNumbers, phase, includeArchived = query !== undefined, limit = 30 } = parsed.data;
    const admitted = await assistantCaller(env, actor, false);
    if (admitted.status === 'refused') return record('find_workspaces', parsed.data, 'refused', `${admitted.code}: ${admitted.message}`);
    const viewer = { principalId: admitted.caller.principalId, accountRole: admitted.caller.accountRole };
    const { directory } = await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).viewerDirectory(viewer);
    const allowedProjects = directory.projects.filter((project) =>
      project.archivedAt === null && project.lifecycle !== 'deleting' && scopeAllowsProject(grant.scope, project.id),
    );
    const ranked = query === undefined ? null : await searchWorkspaces(env, viewer, grant.scope, query.slice(0, WORKSPACE_SEARCH_MAX), projectId);
    const rank = new Map(ranked?.map((found, index) => [found.workspaceId, index]));
    const targetProjects = projectId !== undefined
      ? allowedProjects.filter((project) => project.id === projectId)
      : allowedProjects.filter((project) => ranked === null || ranked.some((found) => found.projectId === project.id)).slice(0, 10);
    if (projectId !== undefined && targetProjects.length === 0) {
      return record('find_workspaces', parsed.data, 'refused', `Project ${projectId} is not visible to the asker.`);
    }
    const perProject = await Promise.all(targetProjects.map(async (project) => ({
      project,
      entries: await readProjectWorkspaces(env, project.id),
    })));
    const prSet = prNumbers && prNumbers.length > 0 ? new Set(prNumbers) : null;
    const matchesPrNumber = (num: number, name: string, branch: string, prs: ReadonlyArray<{ number: number }>): boolean => {
      if (prs.some((pr) => pr.number === num)) return true;
      const pattern = new RegExp(`(?:^|[^0-9])(?:pr[\\s#_/-]*|#)${num}(?:[^0-9]|$)`, 'iu');
      return pattern.test(name) || pattern.test(branch);
    };
    const toCompact = (project: { id: string; name: string }, entry: Awaited<ReturnType<typeof readProjectWorkspaces>>[number]) => {
      const url = new URL('/', env.ACCOUNT_URL);
      url.searchParams.set('project', project.id);
      url.searchParams.set('workspace', entry.definition.id);
      return {
        projectId: project.id,
        projectName: project.name,
        workspaceId: entry.definition.id,
        name: entry.definition.name,
        phase: entry.definition.phase ?? null,
        branch: entry.definition.branch,
        lifecycle: entry.definition.lifecycle,
        waitingOn: entry.board.waitingOn,
        pullRequests: entry.board.pullRequests,
        url: url.href,
      };
    };
    type CompactWorkspace = ReturnType<typeof toCompact>;
    let totalInScope = 0;
    const allMatches: CompactWorkspace[] = [];
    const byPr: Record<string, CompactWorkspace[]> | undefined = prSet ? Object.fromEntries([...prSet].map((num) => [String(num), [] as CompactWorkspace[]])) : undefined;
    for (const { project, entries } of perProject) {
      for (const entry of entries) {
        if (entry.definition.kind !== 'worktree') continue;
        if (!includeArchived && ['archiving', 'archived', 'deleting'].includes(entry.definition.lifecycle)) continue;
        totalInScope++;
        if (phase !== undefined && entry.definition.phase !== phase) continue;
        const compact = toCompact(project, entry);
        let matched = ranked === null || rank.has(compact.workspaceId);
        if (prSet !== null) {
          let anyPr = false;
          for (const num of prSet) {
            if (matchesPrNumber(num, compact.name, compact.branch, compact.pullRequests)) {
              anyPr = true;
              byPr![String(num)]!.push(compact);
            }
          }
          if (!anyPr) matched = false;
        }
        if (matched) allMatches.push(compact);
      }
    }
    return record('find_workspaces', parsed.data, 'ok', JSON.stringify({
      totalInScope,
      matched: allMatches.length,
      truncated: allMatches.length > limit,
      workspaces: (ranked === null ? allMatches : allMatches.toSorted((left, right) => (rank.get(left.workspaceId) ?? 0) - (rank.get(right.workspaceId) ?? 0))).slice(0, limit)
        .map((workspace) => ranked === null ? workspace : { ...workspace, found: ranked[rank.get(workspace.workspaceId) ?? 0]?.found ?? [] }),
      ...(byPr !== undefined ? { byPr } : {}),
    }));
  }
  async function askGhostTool(raw: unknown): Promise<AssistantToolResult> {
    const parsed = AskGhostSchema.safeParse(raw ?? {});
    if (!parsed.success) return record('ask_ghost', raw, 'refused', 'Invalid ask_ghost arguments: provide projectId and question (plus optional workspaceId, ghostId).');
    const { projectId, workspaceId, question, ghostId } = parsed.data;
    const admitted = await assistantCaller(env, actor, false);
    if (admitted.status === 'refused') return record('ask_ghost', parsed.data, 'refused', `${admitted.code}: ${admitted.message}`);
    const viewer = { principalId: admitted.caller.principalId, accountRole: admitted.caller.accountRole };
    const { directory } = await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).viewerDirectory(viewer);
    const project = directory.projects.find((candidate) => candidate.id === projectId && candidate.archivedAt === null && candidate.lifecycle !== 'deleting');
    if (!project || !scopeAllowsProject(grant.scope, projectId)) {
      return record('ask_ghost', parsed.data, 'refused', `Project ${projectId} is not visible to the asker.`);
    }
    let workspaceName = project.name;
    let archived = false;
    if (workspaceId !== undefined && workspaceId !== projectId) {
      const authority = accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`);
      const ws = await authority.getWorkspace(workspaceId);
      if (!ws) return record('ask_ghost', parsed.data, 'refused', `Workspace ${workspaceId} was not found in project ${project.name}.`);
      workspaceName = ws.name;
      archived = ws.lifecycle !== 'active';
    }
    const res = await askSessionGhost(env, {
      projectId,
      workspaceId: workspaceId ?? projectId,
      workspaceName,
      archived,
      question,
      askerId: `assistant:${principalId}`,
      ...(ghostId !== undefined ? { ghostId } : {}),
    });
    if (!res.ok) return record('ask_ghost', parsed.data, 'failed', res.error);
    return record('ask_ghost', parsed.data, 'ok', JSON.stringify({
      ghostId: res.ghostId, projectId, workspaceId: res.workspaceId, workspaceName: res.workspaceName, answer: res.answer,
    }));
  }

  async function readSkill(raw: unknown): Promise<AssistantToolResult> {
    const name = ReadSkillSchema.safeParse(raw).data?.name ?? '';
    const body = Object.hasOwn(ASSISTANT_SKILLS, name) ? ASSISTANT_SKILLS[name] : undefined;
    if (body === undefined) return record('read_skill', raw, 'refused', `There is no playbook ${name}. Playbooks: ${Object.keys(ASSISTANT_SKILLS).join(', ')}.`);
    return record('read_skill', { name }, 'ok', body);
  }
  async function suggestChange(raw: unknown): Promise<AssistantToolResult> {
    const parsed = SuggestChangeSchema.safeParse(raw);
    if (!parsed.success) return { text: 'suggest_change takes tool, arguments and why.', isError: true };
    const { tool } = parsed.data;
    const args = parsed.data.arguments ?? {};
    // The ledger keeps the suggested tool alone: refused arguments may hold a secret value, and kept ones are in the
    // thread's suggestions.
    const refuse = (why: string) => record('suggest_change', { tool }, 'refused', why);
    const entry = everything().get(tool);
    if (entry === undefined) return refuse(`There is no GitSpace tool ${tool} the asker may call. Find one with find_changes.`);
    const never = unsuggestable(entry, readable);
    if (never !== null) return refuse(never);
    if (JSON.stringify(args).length > ASSISTANT_ARGS_CHARACTERS) return refuse(`These arguments are longer than ${ASSISTANT_ARGS_CHARACTERS} characters; the asker makes this change in GitSpace.`);
    const representation = procedureJsonRepresentation(entry.path);
    const normalized = normalizeToolInput(entry.path, args, representation.inputSchema);
    let decoded: unknown;
    try { decoded = representation.decodeInput(normalized); } catch { return refuse(`These arguments do not match ${tool}'s inputSchema.`); }
    if (entry.path === 'runtime.session' ? ConversationPromptSchema.safeParse(decoded).success : entry.path === 'runtime.submit' && ConversationSubmitSchema.safeParse(decoded).success) return refuse(`The assistant sends prompts to a workspace's main conversation only, whose outcome it reports: suggest ${tool} without conversationId.`);
    if (requiresOperatorDecision(entry.path, decoded)) return refuse(`${tool} decides as the person: they do it in GitSpace.`);
    if (!toolAllowed(grant, entry.path, decoded)) return refuse(`The asker's ${actor.surface === 'slack' ? 'Slack account' : actor.surface === 'mcp' ? 'connection' : 'browser'} may not make this change.`);
    if (inputSecrets(entry.path, decoded).length > 0) return refuse(`${tool} carries a secret value, which a suggestion never holds: the asker enters it in GitSpace themselves.`);
    const stepUp = procedureStepUp(entry.path, decoded);
    const project = stepUp?.projectId == null ? undefined : (await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).list()).find((candidate) => candidate.id === stepUp.projectId);
    const title = stepUp === null ? entry.tool.title ?? tool : stepUp.change(project?.name ?? stepUp.projectId ?? '');
    const kept = await ledger.suggest(principalId, { tool: entry.path, args: normalized, title });
    suggestions.push({ tool, argumentsJson: JSON.stringify(normalized), why: parsed.data.why.slice(0, WHY_CHARACTERS), title, nonce: kept.nonce });
    return record('suggest_change', { tool }, 'ok', `Kept for the asker to make themselves: ${title}. Nothing was changed; say in your answer what you suggested.`);
  }

  return {
    definitions,
    suggestions,
    async run(call) {
      const args = argumentsOf(call.arguments);
      if (call.name === 'find_tools') return search('find_tools', readable, args);
      if (call.name === 'call_tool') return callTool(args);
      if (call.name === 'find_workspaces') return findWorkspaces(args);
      if (call.name === 'ask_ghost') return askGhostTool(args);
      if (call.name === 'read_skill') return readSkill(args);
      if (call.name === 'find_changes') return search('find_changes', changes(), args);
      if (call.name === 'suggest_change') return suggestChange(args);
      if (call.name === 'search_chat' && searchChat !== undefined) {
        const parsed = SearchChatSchema.safeParse(args);
        return parsed.success ? record('search_chat', {}, 'ok', searchChat(parsed.data.query)) : { text: 'search_chat takes a query.', isError: true };
      }
      return { text: `There is no tool ${call.name}: use ${definitions.map((tool) => tool.name).join(', ')}.`, isError: true };
    },
  };
}
