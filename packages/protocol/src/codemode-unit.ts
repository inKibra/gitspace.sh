/**
 * Shared protocol, static capability analysis, and visualization types for GitSpace Codemode Units:
 * - Project-level Codemode Automations (`AutomationAction` `kind: 'codemode'`, pure reducer `onEvent`)
 * - Workspace-level singleton Hosted Mini-APIs (`space_api`, `onRequest` + `onTimer`)
 *
 * Hard invariant: NO isolate nesting. A Codemode Unit's isolate only ever sees leaf capabilities
 * (`judge`, `completion`, `webSearch`, `generateImage`, `artifacts`, `github`, `board`, `state`, `timer`)
 * and never `codemode`, `space_automations`, `space_api`, `bash`, repo writes, or raw network `fetch`.
 */
import { z } from 'zod';
import { wire } from './json-wire.js';
import { WORKSPACE_ACTS } from './workspace-acts.js';

export const CODEMODE_CODE_MAX_BYTES = 32 * 1024;

/** JSON-serializable value compatible with Cloudflare Durable Object RPC boundaries. */
export type CodemodeJson = string | number | boolean | null | CodemodeJson[] | { [key: string]: CodemodeJson };
export const CodemodeJsonSchema: z.ZodType<CodemodeJson> = z.lazy(() => z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(CodemodeJsonSchema),
  z.record(z.string(), CodemodeJsonSchema),
]));
export const CODEMODE_STATE_MAX_BYTES = 64 * 1024;
export const CODEMODE_CHANNEL_MAX = 160;
export const CODEMODE_TIMER_KEY_MAX = 80;
export const CODEMODE_MIN_TIMER_MS = 1_000;
export const CODEMODE_MAX_TIMER_MS = 7 * 24 * 60 * 60_000;
export const CODEMODE_MAX_TIMERS_PER_STEP = 4;
export const CODEMODE_MAX_SUMMARY_CHARS = 400;
export const CODEMODE_MAX_TIMEOUT_MS = 120_000;

export const CODEMODE_MODES = ['plan', 'code', 'review', 'ship'] as const;

/** The name of a value a workspace keeps (`workspace-data.ts`). */
export const WorkspaceDataNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/u, 'A value\'s name starts with a letter and has letters, digits, - and _, 64 at most');
/** A route of a Space API: segments, and `:name` for one that may be anything. */
export const SpaceApiRouteSchema = z.string().regex(/^\/[A-Za-z0-9/_:-]*$/u, 'Route must start with /');
/** Which values of which workspace a script reads and writes. It may read what it writes. */
export const CodemodeDataGrantSchema = z.object({
  workspaceId: z.string().min(1).max(160).optional().describe('An automation names the one workspace whose values it uses. A Space API leaves it out: it uses its own workspace\'s.'),
  read: z.array(WorkspaceDataNameSchema).max(32).default([]).describe('Values it only reads.'),
  write: z.array(WorkspaceDataNameSchema).max(32).default([]).describe('Values it changes, and may read.'),
  show: z.record(SpaceApiRouteSchema, z.array(WorkspaceDataNameSchema).min(1).max(32)).refine((routes) => Object.keys(routes).length <= 32, 'Show values on 32 routes at most').optional()
    .describe('A Space API\'s only: routes that answer GET with values and run no script, e.g. { "/ovens": ["ovens", "tonight"] } answers { ovens, tonight }, null for one there is none of.'),
}).strict().refine(({ read, write, show }) => read.length + write.length + Object.keys(show ?? {}).length > 0, 'Name the values it reads, writes or shows');
export type CodemodeDataGrant = z.infer<typeof CodemodeDataGrantSchema>;

/** What a script or a route may read of GitSpace itself, each part named on the card. */
export const CodemodeGitSpaceGrantSchema = z.object({
  machines: z.literal('read').optional()
    .describe('Automations only: ctx.gitspace.machines() reads GitSpace\'s own computers, the team\'s and those of whoever switched the automation on: [{ id, label, state: "online" | "offline" | "sleeping" | …, measuredAt, cpu: { load1m, cores, percent }, memory: { totalBytes, usedBytes, availableBytes, percent }, disk: { same as memory } }]. measuredAt, cpu, memory and disk are null while a machine reports none, as an offline one.'),
  workspaces: z.object({
    projects: z.union([z.enum(['this', 'all']), z.array(z.string().min(1).max(200)).min(1).max(20)]).default('this').describe('Whose workspaces: this project\'s, those of the projects with these ids, or every project\'s.'),
    lastMessages: z.literal(true).optional().describe('Also the first lines of each workspace\'s last message.'),
  }).strict().optional()
    .describe('The open workspaces as the board has them: [{ projectId, project, workspaceId, name, phase: "plan" | "code" | "review" | "ship" | null, state, stateText, waitingOn: { kind, title }, since, heldBy: [names], goal, requirements: { met, total }, step: { index, count, title }, lastMessage: { text }, stackedOn: { workspaceId, name }, pullRequests: [{ number, state, checks }], url }]; what there is none of is left out. An automation reads them with ctx.gitspace.workspaces(), as whoever switched it on sees them, and of other projects only names, phases and states, since everybody in this project sees what it makes of them. A route shows them (show), each reader their own.'),
  show: z.record(SpaceApiRouteSchema, z.literal('workspaces')).refine((routes) => Object.keys(routes).length <= 32, 'Show workspaces on 32 routes at most').optional()
    .describe('A Space API\'s only: routes that answer GET with { workspaces, more } and run no script, e.g. { "/board": "workspaces" }. Each reader gets the workspaces they may see themselves; `more` counts those left out of a very long list.'),
  act: z.array(z.enum(WORKSPACE_ACTS)).min(1).max(WORKSPACE_ACTS.length).optional()
    .describe('What it may do to the workspaces of this project: "start" one with a first message, "message" one\'s agent, "move" one to another phase, "rename", "putOff" and "archive". An app does it with gitspace.act(name, input) from a click, as the person who clicked and with their rights; an automation with await ctx.gitspace.act(name, input), as whoever switched it on. Name only what is used: each stands on the card.'),
  scripts: z.array(z.string().min(1).max(64)).min(1).max(20).optional()
    .describe('A Space API\'s only: the approved scripts of this workspace that its app\'s buttons may run, by name, with gitspace.run(name, inputs).'),
}).strict().refine(({ machines, workspaces, act, scripts }) => (machines ?? workspaces ?? act ?? scripts) !== undefined, 'Name what it reads (machines, workspaces) or does (act, scripts)')
  .refine(({ workspaces, show }) => show === undefined || workspaces !== undefined, 'A route that shows workspaces needs gitspace.workspaces');
export type CodemodeWorkspacesGrant = NonNullable<z.infer<typeof CodemodeGitSpaceGrantSchema>['workspaces']>;

/** Explicit capability grants reviewed at proposal/approval time and enforced both statically and at runtime. */
export const CodemodeAllowSchema = z.object({
  models: z.enum(['none', 'judge', 'completion-and-judge']).default('judge')
    .describe('Model helpers exposed inside the isolate: none, judge (project Decisions service with fast fallback), or completion-and-judge (adds completion defaulting to fast).'),
  webSearch: z.boolean().default(false)
    .describe('Expose ctx.webSearch backed by the project inference profile search service (or AWS Cell Firecrawl/Exa websearch).'),
  webFetch: z.boolean().default(false)
    .describe('Expose host-mediated SSRF-safe ctx.webFetch({ url, format?, offset? }) converting public HTML/PDFs to Markdown.'),
  /** Left out when not granted, as `board`. */
  webFetchHosts: z.array(z.string().regex(/^(?:[a-z0-9-]+\.)+[a-z0-9-]{2,}$/u, 'A host is a name such as status.example.com')).min(1).max(16).optional()
    .describe('The only hosts ctx.webFetch may reach, redirects included, e.g. ["status.example.com"]. Left out, any public one. Name them: whoever approves the script reads them.'),
  generateImage: z.boolean().default(false)
    .describe('Expose ctx.generateImage backed by the project inference profile image service.'),
  artifacts: z.enum(['none', 'read', 'read-write']).default('none')
    .describe('Scoped Drive (drive://) access for the workspace/project. Never grants repo file or shell access.'),
  github: z.enum(['none', 'read']).default('none')
    .describe('Read-only GitHub PR/check/commit helpers (prSnapshot, listCommits, listCheckRuns).'),
  workspaces: z.enum(['none', 'wake', 'manage-phase-and-wake']).default('none')
    .describe('Declarative workspace actions an automation reducer may return (none, wake/notice/start, or also setPhase).'),
  /** Left out when not granted: `codemodeVersionHash` covers this object, and a grant approved without it keeps its hash. */
  board: z.enum(['none', 'read']).optional()
    .describe('Automations only: ctx.board() reads the project\'s own board rows (projectId, project, workspaceId, name, phase, state, stateText, waitingOn, since). Off unless read.'),
  /** Left out when not granted, as `board`. */
  gitspace: CodemodeGitSpaceGrantSchema.optional()
    .describe('What it reads of GitSpace itself: its machines and its open workspaces.'),
  /** Left out when not granted, as `board`. */
  data: CodemodeDataGrantSchema.optional()
    .describe('ctx.data: the named values a workspace keeps, which its agent, its apps and its Space API see. ctx.data.get(name) reads one, null when there is none. await ctx.data.update(name, now => next) changes one: fetch first, then update, since the function gets the value as it is at that moment and is called again if somebody wrote in between. update([names], ([a, b]) => [nextA, nextB]) changes several together. ctx.data.set(name, value) writes whatever is there. A null value takes it away. A value is JSON up to 64 KiB, and holds no secrets: every member of the project may see it.'),
}).strict();
export type CodemodeAllow = z.infer<typeof CodemodeAllowSchema>;
export type CodemodeAllowInput = z.input<typeof CodemodeAllowSchema>;

/** Shared branching-logic visualization used identically during Approval, Live State inspection, and Replay. */
export const CodemodeFlowNodeKindSchema = z.enum(['trigger', 'logic', 'state', 'timer', 'model', 'action', 'skip']);
export const CodemodeFlowNodeSchema = z.object({
  id: z.string().min(1).max(64).describe('Unique node identifier in the branching graph.'),
  label: z.string().min(1).max(120).describe('Short human-readable node label.'),
  detail: z.string().max(240).optional().describe('Optional secondary subtitle shown inside the node.'),
  kind: CodemodeFlowNodeKindSchema.describe('Visual role of the node: trigger, logic, state, timer, model, action, or skip.'),
}).strict();
export const CodemodeFlowEdgeSchema = z.object({
  from: z.string().min(1).max(64).describe('Source node id.'),
  to: z.string().min(1).max(64).describe('Target node id.'),
  label: z.string().max(80).optional().describe('Optional branch condition label on the edge.'),
}).strict();
export const CodemodeExplanationSchema = z.object({
  summary: z.string().min(1).max(600).describe('Plain-English 1-2 sentence summary of what this script does.'),
  pseudocode: z.array(z.string().min(1).max(240)).min(1).max(16).describe('Numbered plain-English steps shown on the approval card.'),
  nodes: z.array(CodemodeFlowNodeSchema).max(24).default([]).describe('Nodes of the shared branching flow graph.'),
  edges: z.array(CodemodeFlowEdgeSchema).max(32).default([]).describe('Directed edges connecting nodes in the branching flow graph.'),
}).strict();
export type CodemodeFlowNodeKind = z.infer<typeof CodemodeFlowNodeKindSchema>;
export type CodemodeFlowNode = z.infer<typeof CodemodeFlowNodeSchema>;
export type CodemodeFlowEdge = z.infer<typeof CodemodeFlowEdgeSchema>;
export type CodemodeExplanation = z.infer<typeof CodemodeExplanationSchema>;

/** Code + declared capability manifest covered by `codemodeVersionHash`. */
export const CodemodeManifestSchema = z.object({
  code: z.string().min(1).max(CODEMODE_CODE_MAX_BYTES)
    .describe('JavaScript module body exporting onEvent / onRequest / onTimer (or a default async function).'),
  allow: CodemodeAllowSchema.default({ models: 'judge', webSearch: false, webFetch: false, generateImage: false, artifacts: 'none', github: 'none', workspaces: 'none' }).describe('Explicit capability grants reviewed at approval time and enforced statically and at runtime.'),
  maxModelCalls: z.number().int().min(0).max(16).default(4)
    .describe('Maximum judge/completion/webSearch/generateImage calls allowed in a single invocation.'),
  timeoutMs: z.number().int().min(1_000).max(CODEMODE_MAX_TIMEOUT_MS).default(15_000)
    .describe('Wall-clock limit for one isolate invocation in milliseconds (up to 120000ms).'),
  explanation: CodemodeExplanationSchema.optional()
    .describe('Human-friendly summary, numbered pseudocode, and branching graph shown during approval and live inspection.'),
}).strict();
export type CodemodeManifest = z.infer<typeof CodemodeManifestSchema>;
export type CodemodeManifestInput = z.input<typeof CodemodeManifestSchema>;

/** A timer directive returned by a codemode step: arm/reset a debounce timer, or cancel one. */
export const CodemodeTimerDirectiveSchema = z.union([
  z.object({
    key: z.string().min(1).max(CODEMODE_TIMER_KEY_MAX),
    delayMs: z.number().int().min(CODEMODE_MIN_TIMER_MS).max(CODEMODE_MAX_TIMER_MS),
    channel: z.string().min(1).max(CODEMODE_CHANNEL_MAX).optional(),
    payload: z.unknown().optional(),
  }).strict(),
  z.object({
    key: z.string().min(1).max(CODEMODE_TIMER_KEY_MAX),
    channel: z.string().min(1).max(CODEMODE_CHANNEL_MAX).optional(),
    cancel: z.literal(true),
  }).strict(),
]);
export type CodemodeTimerDirective = z.infer<typeof CodemodeTimerDirectiveSchema>;

/** Declarative action a Codemode Automation reducer may return (never executed imperatively inside the isolate). */
export const CodemodeReturnedActionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('sendToLinked'),
    instruction: z.string().min(1).max(16_000),
    wake: z.boolean().default(true),
    when: z.enum(['queue', 'steer']).default('steer'),
    orProjectAgent: z.boolean().default(false),
  }).strict(),
  z.object({
    kind: z.literal('messageWorkspace'),
    workspaceId: z.string().min(1).max(200),
    instruction: z.string().min(1).max(16_000),
    when: z.enum(['queue', 'steer']).default('steer'),
  }).strict(),
  z.object({
    kind: z.literal('messageProjectAgent'),
    instruction: z.string().min(1).max(16_000),
    when: z.enum(['queue', 'steer']).default('steer'),
  }).strict(),
  z.object({
    kind: z.literal('startWorkspace'),
    mode: z.enum(CODEMODE_MODES),
    role: z.string().min(1).max(100).optional(),
    instruction: z.string().min(1).max(16_000),
  }).strict(),
  z.object({
    kind: z.literal('setPhase'),
    workspaceId: z.string().min(1).max(200).optional(),
    phase: z.enum(CODEMODE_MODES),
  }).strict(),
]);
export type CodemodeReturnedAction = z.infer<typeof CodemodeReturnedActionSchema>;

/** What an automation reducer (`onEvent` / `onTimer`) returns to `ProjectAutomationsDO`. */
export const CodemodeAutomationStepResultSchema = z.object({
  state: z.unknown().optional(),
  channel: z.string().min(1).max(CODEMODE_CHANNEL_MAX).optional(),
  timer: CodemodeTimerDirectiveSchema.nullish(),
  timers: z.array(CodemodeTimerDirectiveSchema).max(CODEMODE_MAX_TIMERS_PER_STEP).optional(),
  action: CodemodeReturnedActionSchema.nullish(),
  /** Optional synchronous HTTP response for webhook handshakes (e.g. Slack url_verification, SharePoint validationToken). */
  status: z.number().int().min(200).max(599).optional(),
  response: z.unknown().optional(),
  summary: z.string().max(CODEMODE_MAX_SUMMARY_CHARS).optional(),
  reason: z.string().max(CODEMODE_MAX_SUMMARY_CHARS).optional(),
  branchNodeId: z.string().min(1).max(64).optional(),
}).strict();
export type CodemodeAutomationStepResult = z.infer<typeof CodemodeAutomationStepResultSchema>;

/** Self-scoped declarative action a workspace Space API handler may return when `allow.workspaces` permits it.
 * Strictly bound to the Space API's own workspace (no cross-workspace targeting, and `setPhase` never allows `ship`). */
export const SpaceApiSelfActionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('messageWorkspace'),
    instruction: z.string().min(1).max(16_000),
    /** Defaults to `queue` so rapid self-wakes coalesce cleanly behind an active turn instead of interrupting. */
    when: z.enum(['queue', 'steer']).default('queue'),
  }).strict(),
  z.object({
    kind: z.literal('setPhase'),
    /** Automated self-wake can move among plan / work (`code`) / review; moving to `ship` always requires a person. */
    phase: z.enum(['plan', 'code', 'review']),
  }).strict(),
]);
export type SpaceApiSelfAction = z.infer<typeof SpaceApiSelfActionSchema>;

/** What a workspace Space API handler (`onRequest` / `onTimer`) returns. */
export const CodemodeApiStepResultSchema = z.object({
  state: z.unknown().optional(),
  channel: z.string().min(1).max(CODEMODE_CHANNEL_MAX).optional(),
  timer: CodemodeTimerDirectiveSchema.nullish(),
  timers: z.array(CodemodeTimerDirectiveSchema).max(CODEMODE_MAX_TIMERS_PER_STEP).optional(),
  status: z.number().int().min(200).max(599).default(200),
  headers: z.record(z.string(), z.string()).optional(),
  response: z.unknown().optional(),
  /** Optional loop-guarded self-action (opt-in via `allow.workspaces`, defaults to disabled). */
  action: SpaceApiSelfActionSchema.nullish(),
  summary: z.string().max(CODEMODE_MAX_SUMMARY_CHARS).optional(),
  branchNodeId: z.string().min(1).max(64).optional(),
}).strict();
export type CodemodeApiStepResult = z.infer<typeof CodemodeApiStepResultSchema>;

/** Trace of one host capability call made inside a codemode step (recorded in receipts). */
export const CodemodeCallTraceSchema = z.object({
  capability: z.string(),
  detail: z.string().max(240),
  durationMs: z.number().nonnegative(),
  ok: z.boolean(),
}).strict();
export type CodemodeCallTrace = z.infer<typeof CodemodeCallTraceSchema>;

export const CodemodeStepOutcomeSchema = z.enum(['acted', 'debounced', 'skipped', 'responded', 'failed']);
export type CodemodeStepOutcome = z.infer<typeof CodemodeStepOutcomeSchema>;

/** Compact receipt persisted for each codemode invocation (automation or space_api). */
export const CodemodeStepReceiptSchema = z.object({
  id: z.string(),
  unitId: z.string(),
  channel: z.string(),
  trigger: z.string(),
  outcome: CodemodeStepOutcomeSchema,
  summary: z.string(),
  durationMs: z.number().nonnegative(),
  modelCalls: z.number().int().nonnegative(),
  stateChanged: z.boolean(),
  timerKey: z.string().nullable(),
  actionKind: z.string().nullable(),
  branchNodeId: z.string().nullable(),
  calls: z.array(CodemodeCallTraceSchema),
  at: z.number().int(),
}).strict();
export type CodemodeStepReceipt = z.infer<typeof CodemodeStepReceiptSchema>;

export const CodemodeTimerViewSchema = z.object({
  key: z.string(),
  channel: z.string(),
  fireAt: z.number().int(),
  payload: CodemodeJsonSchema.nullable(),
}).strict();
export type CodemodeTimerView = z.infer<typeof CodemodeTimerViewSchema>;

export const CodemodeChannelViewSchema = z.object({
  channel: z.string(),
  summary: z.string().nullable(),
  state: CodemodeJsonSchema,
  updatedAt: z.number().int(),
  timers: z.array(CodemodeTimerViewSchema),
}).strict();
export type CodemodeChannelView = z.infer<typeof CodemodeChannelViewSchema>;

/** Singleton per-workspace Hosted Codemode API (`space_api`) draft and view. */
export const SpaceApiVisibilitySchema = z.enum(['workspace', 'project']);
export type SpaceApiVisibility = z.infer<typeof SpaceApiVisibilitySchema>;

export const SpaceApiDraftSchema = CodemodeManifestSchema.extend({
  description: z.string().min(1).max(500).describe('Short description of what this workspace API serves.'),
  code: z.string().max(CODEMODE_CODE_MAX_BYTES).default('')
    .describe('JavaScript module body exporting onRequest / onTimer. Left out when every route only shows values (allow.data.show). onRequest gets { route, matchedRoute, params, method, channel, query, body, caller }; caller is { kind: "person", principalId, name, app, subject }, app being the workspace\'s app they called from and subject their device, or { kind: "oidc", sub, scopes, … } for a service.'),
  routes: z.array(SpaceApiRouteSchema).max(32).default([])
    .describe('Route paths the script answers (e.g. ["/score-source", "/status"]). One that only shows values goes in allow.data.show.'),
  visibility: SpaceApiVisibilitySchema.default('workspace')
    .describe('Who may call this API with a valid GitSpace session or service token: workspace (default) or project.'),
  enabled: z.boolean().default(true).describe('Whether the Space API should serve traffic immediately upon approval.'),
  timeoutMs: z.number().int().min(1_000).max(CODEMODE_MAX_TIMEOUT_MS).default(60_000)
    .describe('Wall-clock limit for one Space API HTTP request in milliseconds (default 60000ms, up to 120000ms).'),
}).strict();
export type SpaceApiDraft = z.infer<typeof SpaceApiDraftSchema>;
export type SpaceApiDraftInput = z.input<typeof SpaceApiDraftSchema>;

export const SpaceApiProposalSchema = z.object({
  draft: SpaceApiDraftSchema,
  versionHash: z.string(),
  proposedBy: z.string(),
  reason: z.string().max(1_000),
  proposedAt: z.number().int(),
}).strict();
export type SpaceApiProposal = z.infer<typeof SpaceApiProposalSchema>;

export const SpaceApiViewSchema = z.object({
  workspaceId: z.string(),
  projectId: z.string(),
  revision: z.number().int().nonnegative(),
  enabled: z.boolean(),
  versionHash: z.string().nullable(),
  active: SpaceApiDraftSchema.nullable(),
  proposal: SpaceApiProposalSchema.nullable(),
  approvedBy: z.string().nullable(),
  approvedAt: z.number().int().nullable(),
  channels: z.array(CodemodeChannelViewSchema),
  updatedAt: z.number().int(),
}).strict();
export type SpaceApiView = z.infer<typeof SpaceApiViewSchema>;

export const CodemodeStepReceiptCodec = wire.serializable(
  (value): value is CodemodeStepReceipt => CodemodeStepReceiptSchema.safeParse(value).success,
  { id: 'gitspace/codemode-step-receipt/v1', jsonSchema: CodemodeStepReceiptSchema },
);
export const CodemodeChannelViewCodec = wire.serializable(
  (value): value is CodemodeChannelView => CodemodeChannelViewSchema.safeParse(value).success,
  { id: 'gitspace/codemode-channel-view/v1', jsonSchema: CodemodeChannelViewSchema },
);

// ── Canonical version hash (mirrors approved-scripts.ts) ──

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`;
}

/** Content hash covering code, capability grants, and limits (changing any requires re-approval). */
export async function codemodeVersionHash(manifest: Pick<CodemodeManifest, 'code' | 'allow' | 'maxModelCalls' | 'timeoutMs'>): Promise<string> {
  const payload = canonical({
    code: manifest.code,
    allow: manifest.allow,
    maxModelCalls: manifest.maxModelCalls,
    timeoutMs: manifest.timeoutMs,
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`codemode-unit\n${payload}`));
  return `sha256:${Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')}`;
}

// ── Static capability & no-nesting analyzer ──

export interface CodemodeStaticViolation {
  readonly code: 'FORBIDDEN_API' | 'UNDECLARED_CAPABILITY' | 'NESTED_CODEMODE';
  readonly message: string;
}

export interface CodemodeStaticAnalysis {
  readonly ok: boolean;
  readonly violations: readonly CodemodeStaticViolation[];
  readonly usedCapabilities: readonly string[];
}

/** Strip JS comments and string/template contents so static identifier checks don't false-positive on prompt prose. */
export function stripCommentsAndStrings(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    // Single or double quoted string
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === quote) { i += 1; break; }
        i += 1;
      }
      out += quote;
      continue;
    }
    // Template literal: blank static text, keep `${ ... }` expressions intact so code inside interpolations is still checked!
    if (ch === '`') {
      out += '`';
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '`') { i += 1; break; }
        if (source[i] === '$' && source[i + 1] === '{') {
          out += '${';
          i += 2;
          let depth = 1;
          let expr = '';
          while (i < source.length && depth > 0) {
            const c = source[i]!;
            if (c === '{') depth += 1;
            else if (c === '}') { depth -= 1; if (depth === 0) { i += 1; break; } }
            expr += c;
            i += 1;
          }
          out += stripCommentsAndStrings(expr) + '}';
          continue;
        }
        i += 1;
      }
      out += '`';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const FORBIDDEN_NESTING: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\bspace_automations\b/u, label: 'space_automations' },
  { pattern: /\bspace_api\b/u, label: 'space_api' },
  { pattern: /\bspace_codemode\b/u, label: 'space_codemode' },
  { pattern: /\bcodemode\s*\(/u, label: 'codemode()' },
];

const FORBIDDEN_ESCAPES: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /(?<![.\w$])fetch\s*\(/u, label: 'fetch()' },
  { pattern: /\bXMLHttpRequest\b/u, label: 'XMLHttpRequest' },
  { pattern: /\bWebSocket\b/u, label: 'WebSocket' },
  { pattern: /(?<![.\w$])eval\s*\(/u, label: 'eval()' },
  { pattern: /\bnew\s+Function\b/u, label: 'new Function()' },
  { pattern: /(?<![.\w$])import\s*\(/u, label: 'dynamic import()' },
];

/**
 * Statically verifies a Codemode Unit script before saving/proposing or executing:
 * 1. Enforces max isolate depth = 1 (forbids nested codemode/automation/space_api calls).
 * 2. Refuses raw network / dynamic-eval escapes (`fetch`, `WebSocket`, `eval`, `new Function`, dynamic `import()`).
 * 3. Verifies every `ctx.<capability>` reference is declared in `allow`.
 */
export function analyzeCodemodeScript(code: string, allow: CodemodeAllow): CodemodeStaticAnalysis {
  const scrubbed = stripCommentsAndStrings(code);
  const violations: CodemodeStaticViolation[] = [];
  const used = new Set<string>();

  for (const rule of FORBIDDEN_NESTING) {
    if (rule.pattern.test(scrubbed)) {
      violations.push({
        code: 'NESTED_CODEMODE',
        message: `Nested codemode is forbidden: script references ${rule.label}. Isolates may only invoke leaf capabilities.`,
      });
    }
  }

  for (const rule of FORBIDDEN_ESCAPES) {
    if (rule.pattern.test(scrubbed)) {
      violations.push({
        code: 'FORBIDDEN_API',
        message: `Forbidden API in codemode unit: ${rule.label}. Network and dynamic evaluation are disabled in codemode isolates.`,
      });
    }
  }

  const checkCtx = (pattern: RegExp, capability: string, permitted: boolean, needed: string) => {
    if (!pattern.test(scrubbed)) return;
    used.add(capability);
    if (!permitted) {
      violations.push({
        code: 'UNDECLARED_CAPABILITY',
        message: `Script calls ${capability} without declaring ${needed} in allow.`,
      });
    }
  };

  checkCtx(/\bctx\s*\.\s*judge(?:Batch)?\b/u, 'ctx.judge', allow.models === 'judge' || allow.models === 'completion-and-judge', 'allow.models = "judge" or "completion-and-judge"');
  checkCtx(/\bctx\s*\.\s*completion\b/u, 'ctx.completion', allow.models === 'completion-and-judge', 'allow.models = "completion-and-judge"');
  checkCtx(/\bctx\s*\.\s*webSearch\b/u, 'ctx.webSearch', allow.webSearch, 'allow.webSearch = true');
  checkCtx(/\bctx\s*\.\s*webFetch\b/u, 'ctx.webFetch', allow.webFetch, 'allow.webFetch = true');
  checkCtx(/\bctx\s*\.\s*generateImage\b/u, 'ctx.generateImage', allow.generateImage, 'allow.generateImage = true');
  checkCtx(/\bctx\s*\.\s*artifacts\s*\.\s*read\b/u, 'ctx.artifacts.read', allow.artifacts === 'read' || allow.artifacts === 'read-write', 'allow.artifacts = "read" or "read-write"');
  checkCtx(/\bctx\s*\.\s*artifacts\s*\.\s*write\b/u, 'ctx.artifacts.write', allow.artifacts === 'read-write', 'allow.artifacts = "read-write"');
  checkCtx(/\bctx\s*\.\s*github\b/u, 'ctx.github', allow.github === 'read', 'allow.github = "read"');
  checkCtx(/\bctx\s*\.\s*board\b/u, 'ctx.board', allow.board === 'read', 'allow.board = "read"');
  checkCtx(/\bctx\s*\.\s*gitspace\s*\.\s*machines\b/u, 'ctx.gitspace.machines', allow.gitspace?.machines === 'read', 'allow.gitspace.machines = "read"');
  checkCtx(/\bctx\s*\.\s*gitspace\s*\.\s*workspaces\b/u, 'ctx.gitspace.workspaces', allow.gitspace?.workspaces !== undefined, 'allow.gitspace.workspaces');
  checkCtx(/\bctx\s*\.\s*gitspace\s*\.\s*act\b/u, 'ctx.gitspace.act', allow.gitspace?.act !== undefined, 'what it does in allow.gitspace.act');
  checkCtx(/\bctx\s*\.\s*data\s*\.\s*get\b/u, 'ctx.data.get', allow.data !== undefined, 'the values it reads in allow.data.read');
  checkCtx(/\bctx\s*\.\s*data\s*\.\s*(?:update|set)\b/u, 'ctx.data.update', (allow.data?.write.length ?? 0) > 0, 'the values it writes in allow.data.write');

  return {
    ok: violations.length === 0,
    violations,
    usedCapabilities: [...used].sort(),
  };
}

/** Why no automation, script or Space API moves a workspace into Ship or starts one there: a person decides that. */
export const AUTOMATION_SHIP_REFUSAL = 'Automations can\'t start a workspace in Ship or move one there: that takes a person';

/** Validates whether a returned declarative action is permitted by `allow.workspaces`. */
export function codemodeActionPermitted(action: CodemodeReturnedAction | SpaceApiSelfAction | null | undefined, allow: CodemodeAllow): string | null {
  if (!action) return null;
  if ((action.kind === 'setPhase' && (action.phase as string) === 'ship') || (action.kind === 'startWorkspace' && action.mode === 'ship')) return AUTOMATION_SHIP_REFUSAL;
  if (action.kind === 'setPhase') {
    return allow.workspaces === 'manage-phase-and-wake'
      ? null
      : 'Returning setPhase requires allow.workspaces = "manage-phase-and-wake"';
  }
  return allow.workspaces === 'wake' || allow.workspaces === 'manage-phase-and-wake'
    ? null
    : `Returning ${action.kind} requires allow.workspaces = "wake" or "manage-phase-and-wake"`;
}

// ── Result-RPC Wire Codecs ──
export const CodemodeJsonCodec = wire.serializable((value): value is CodemodeJson => CodemodeJsonSchema.safeParse(value).success, { id: 'gitspace/codemode-json/v1', jsonSchema: CodemodeJsonSchema });
export const SpaceApiDraftCodec = wire.serializable((value): value is SpaceApiDraftInput => SpaceApiDraftSchema.safeParse(value).success, { id: 'gitspace/space-api-draft/v1', jsonSchema: SpaceApiDraftSchema });
export const SpaceApiViewCodec = wire.serializable((value): value is SpaceApiView => SpaceApiViewSchema.safeParse(value).success, { id: 'gitspace/space-api-view/v1', jsonSchema: SpaceApiViewSchema });
export const SpaceApiDryRunRequestSchema = z.object({
  route: z.string().min(1).max(200),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('POST'),
  channel: z.string().min(1).max(CODEMODE_CHANNEL_MAX).optional(),
  query: z.record(z.string(), z.string()).optional(),
  body: CodemodeJsonSchema.optional(),
}).strict();
export type SpaceApiDryRunRequest = z.infer<typeof SpaceApiDryRunRequestSchema>;
export const SpaceApiDryRunRequestCodec = wire.serializable((value): value is SpaceApiDryRunRequest => SpaceApiDryRunRequestSchema.safeParse(value).success, { id: 'gitspace/space-api-dry-run-request/v1', jsonSchema: SpaceApiDryRunRequestSchema });

export const SpaceApiDryRunResponseSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  status: z.number().int(),
  response: CodemodeJsonSchema.nullable(),
  state: CodemodeJsonSchema.nullable(),
  summary: z.string(),
  timerKey: z.string().nullable(),
  calls: z.array(CodemodeCallTraceSchema),
  modelCalls: z.number().int().min(0),
  durationMs: z.number().min(0),
}).strict();
export type SpaceApiDryRunResponse = z.infer<typeof SpaceApiDryRunResponseSchema>;
export const SpaceApiDryRunResponseCodec = wire.serializable((value): value is SpaceApiDryRunResponse => SpaceApiDryRunResponseSchema.safeParse(value).success, { id: 'gitspace/space-api-dry-run-response/v1', jsonSchema: SpaceApiDryRunResponseSchema });

export const SpaceApiOidcTokenGrantSchema = z.object({
  token: z.string(),
  jti: z.string(),
  issuer: z.string(),
  audience: z.string(),
  subject: z.string(),
  issuedAt: z.number().int(),
  expiresAt: z.number().int(),
  apiUrl: z.string(),
  oidcDiscoveryUrl: z.string(),
}).strict();
export type SpaceApiOidcTokenGrant = z.infer<typeof SpaceApiOidcTokenGrantSchema>;
export const SpaceApiOidcTokenGrantCodec = wire.serializable((value): value is SpaceApiOidcTokenGrant => SpaceApiOidcTokenGrantSchema.safeParse(value).success, { id: 'gitspace/space-api-oidc-token-grant/v1', jsonSchema: SpaceApiOidcTokenGrantSchema });
