// The approved-script model (TEAMS-DESIGN §14, ENVIRONMENT-DESIGN §4–5): a script is a name in one scope with numbered
// versions; a version is a body plus its manifest (secrets by name, typed inputs, prompts, network destinations, machine
// profile). An approval covers the body and the manifest (Q-V1). Pure data and functions: the library store, the run
// path and the approval card all use them.
import { z } from 'zod';
import { accountRoleName, whyAccount, type AccountRole, type ProjectAction } from './teams.js';
import { rolesLine, secretRefusal, type SecretActor, type SecretNames, type SecretRule, type SecretSubject } from './secret-rules.js';

/** The longest script body, in bytes. */
export const SCRIPT_BODY_MAX_BYTES = 64 * 1024;
export const SCRIPT_INPUT_VALUE_MAX = 256;
export const SCRIPT_ENUM_MAX_VALUES = 32;
export const SCRIPT_PATTERN_MAX = 256;
/** The path of a script version's approval page on an account's site, `/approve/<scriptId>/<n>`. */
export const SCRIPT_APPROVAL_PAGE = /^\/approve\/([A-Za-z0-9_-]{1,64})\/([1-9]\d{0,8})\/?$/u;
/** The approval page of version `n` of script `scriptId` on the account at `accountUrl`: its card, standalone, for
 * links and MCP elicitation (approvals map §4c). */
export function scriptApprovalPage(accountUrl: string, scriptId: string, n: number): string {
  return new URL(`/approve/${encodeURIComponent(scriptId)}/${n}`, accountUrl).href;
}

const VARIABLE = /^[A-Z][A-Z0-9_]*$/u;
const variableName = z.string().regex(VARIABLE, 'must be UPPER_SNAKE_CASE: a capital letter, then capital letters, digits and underscores').max(128);
const inputValue = z.string().min(1).max(SCRIPT_INPUT_VALUE_MAX);

/** Strings a typed input must never accept: free text reaches a shell, so a pattern that takes these is refused. */
const FREE_TEXT_PROBES: readonly string[] = ['a;rm -rf ~', '$(id)', '`id`', 'a|b', 'a&b', 'a\nb', 'a>b', '"a"', '\'a\''];

/** A pattern input's value must match all of `pattern`: it is always applied anchored. */
function anchored(pattern: string): RegExp {
  return new RegExp(`^(?:${pattern})$`, 'u');
}
function compiles(pattern: string): boolean {
  try {
    anchored(pattern);
    return true;
  } catch {
    return false;
  }
}

/** A typed input: one of a list, or a value matching a pattern with an example. Never free text. */
export const ScriptInputSchema = z.discriminatedUnion('kind', [
  z.object({
    name: variableName,
    kind: z.literal('enum'),
    values: z.array(inputValue).min(1).max(SCRIPT_ENUM_MAX_VALUES),
  }).strict(),
  z.object({
    name: variableName,
    kind: z.literal('pattern'),
    pattern: z.string().min(1).max(SCRIPT_PATTERN_MAX),
    example: inputValue,
  }).strict().superRefine((input, context) => {
    if (!compiles(input.pattern)) {
      context.addIssue({ code: 'custom', message: `${input.name}’s pattern isn’t a valid regular expression` });
      return;
    }
    const pattern = anchored(input.pattern);
    if (!pattern.test(input.example)) context.addIssue({ code: 'custom', message: `${input.name}’s example doesn’t match its pattern` });
    if (FREE_TEXT_PROBES.some((probe) => pattern.test(probe))) {
      context.addIssue({ code: 'custom', message: `${input.name}’s pattern accepts free text: inputs are one of a list or a narrow pattern` });
    }
  }),
]);
export type ScriptInput = z.infer<typeof ScriptInputSchema>;

/** What a script may ask a person while it runs. `answeredBy`: the workspace's holder (a bot's sponsor in its place) or
 * anyone in the approval's scope. */
export const ScriptPromptSchema = z.discriminatedUnion('kind', [
  z.object({ name: variableName, label: z.string().min(1).max(200), kind: z.literal('code'), pattern: z.string().min(1).max(SCRIPT_PATTERN_MAX).refine(compiles).optional(), answeredBy: z.enum(['holder', 'scope']) }).strict(),
  z.object({ name: variableName, label: z.string().min(1).max(200), kind: z.literal('password'), pattern: z.string().min(1).max(SCRIPT_PATTERN_MAX).refine(compiles).optional(), answeredBy: z.enum(['holder', 'scope']) }).strict(),
  z.object({ name: variableName, label: z.string().min(1).max(200), kind: z.literal('choice'), choices: z.array(inputValue).min(2).max(8), answeredBy: z.enum(['holder', 'scope']) }).strict(),
  z.object({ name: variableName, label: z.string().min(1).max(200), kind: z.literal('link'), answeredBy: z.enum(['holder', 'scope']) }).strict(),
]);
export type ScriptPrompt = z.infer<typeof ScriptPromptSchema>;

/** A host the script says it reaches, optionally with a port; `*.` allows its subdomains. Declared, not enforced (Q-V4). */
export const NetworkDestinationSchema = z.string().regex(/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{1,5})?$/u);

/** Variables a script never unlocks: they change what any command runs (a program it calls, code it loads), where its
 * traffic goes and whom it trusts there, or hold what GitSpace itself gives one. No list of these is whole: whoever
 * approves the script reads every name. */
const COMMAND_VARIABLE = new RegExp(`^(?:${[
  'PATH|HOME|SHELL|SHELLOPTS|BASHOPTS|BASH_ENV|ENV|IFS|PS4|PROMPT_COMMAND|TMPDIR|TMP|TEMP|XDG_[A-Z_]+',
  '[A-Z_]*EDITOR|VISUAL|[A-Z_]*PAGER|BROWSER|[A-Z_]*ASKPASS',
  'NODE_OPTIONS|NODE_PATH|PYTHON[A-Z]*|PERL5?[A-Z]*|RUBY[A-Z]*|JAVA_TOOL_OPTIONS|LD_[A-Z_]+|DYLD_[A-Z_]+',
  '[A-Z0-9_]*_PROXY|SSL_CERT_(?:FILE|DIR)|[A-Z0-9_]*CA_BUNDLE|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED',
  'AWS_ENDPOINT_URL[A-Z0-9_]*|AWS_CONFIG_FILE|AWS_SHARED_CREDENTIALS_FILE',
  'GIT_[A-Z0-9_]+|GITSPACE_[A-Z0-9_]+|GH_TOKEN|GITHUB_TOKEN',
].join('|')})$`, 'u');
/** The most logins one script unlocks, and the most variables of one. */
const SCRIPT_UNLOCKS_MAX = 4;
const SCRIPT_UNLOCK_VARIABLES_MAX = 16;
/** A login the script unlocks (`gitspace unlock NAME`, reading `VARIABLE=value` lines): the `variables` every command
 * in that person's turns then has, until the time in the piped value `until`, which no command gets. */
export const ScriptUnlockSchema = z.object({
  name: variableName,
  variables: z.array(variableName.refine((name) => !COMMAND_VARIABLE.test(name), 'changes what every command runs, so no script unlocks it')).min(1).max(SCRIPT_UNLOCK_VARIABLES_MAX),
  until: variableName,
}).strict().superRefine((unlock, context) => {
  if (new Set([...unlock.variables, unlock.until]).size !== unlock.variables.length + 1) context.addIssue({ code: 'custom', message: `${unlock.name} names a variable twice` });
});
export type ScriptUnlock = z.infer<typeof ScriptUnlockSchema>;

export const ScriptManifestSchema = z.object({
  secrets: z.array(variableName).max(32),
  inputs: z.array(ScriptInputSchema).max(32),
  prompts: z.array(ScriptPromptSchema).max(16),
  network: z.array(NetworkDestinationSchema).max(32),
  /** The machine profile id it runs on, or null for any. */
  profile: z.string().min(1).max(128).nullable(),
  /** The logins it unlocks for the person it runs as. Absent: none. */
  unlocks: z.array(ScriptUnlockSchema).min(1).max(SCRIPT_UNLOCKS_MAX).optional(),
}).strict().superRefine((manifest, context) => {
  const seen = new Set<string>();
  for (const name of [...manifest.secrets, ...manifest.inputs.map((input) => input.name), ...manifest.prompts.map((prompt) => prompt.name), ...(manifest.unlocks ?? []).map((unlock) => unlock.name)]) {
    if (seen.has(name)) context.addIssue({ code: 'custom', message: `${name} is declared twice` });
    seen.add(name);
  }
});
export type ScriptManifest = z.infer<typeof ScriptManifestSchema>;

/** Why script `name` can't unlock what it declares, or null: only a person's own answer in a run unlocks a login, so it
 * must ask something. */
export function unlockRefusal(name: string, { unlocks, prompts }: ScriptManifest): string | null {
  const [unlock] = unlocks ?? [];
  return unlock === undefined || prompts.length > 0 ? null : `${name} unlocks ${unlock.name} but asks nobody. Add a prompt the person answers.`;
}

/** One submitted version's content: the body and what it declares. */
export const ScriptDeclarationSchema = z.object({
  body: z.string().min(1).refine((body) => new TextEncoder().encode(body).byteLength <= SCRIPT_BODY_MAX_BYTES, `A script body is at most ${SCRIPT_BODY_MAX_BYTES / 1024} KiB`),
  manifest: ScriptManifestSchema,
}).strict();
export type ScriptDeclaration = z.infer<typeof ScriptDeclarationSchema>;

/** A refused declaration's sentence: its first problem, at the field it is in as the `script` tool names it
 * (`inputs[0].name`, without `manifest.`). */
export function scriptDeclarationRefusal(error: Pick<z.ZodError, 'issues'>): string {
  const issue = error.issues[0];
  if (issue === undefined) return 'The script is invalid';
  const path = (issue.path[0] === 'manifest' ? issue.path.slice(1) : issue.path)
    .map((key, index) => typeof key === 'number' ? `[${key}]` : `${index === 0 ? '' : '.'}${String(key)}`).join('');
  return path === '' ? `The script is invalid: ${issue.message}` : `The script is invalid at ${path}: ${issue.message}`;
}

async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** The hash the card shows and the machine checks before running: the lifecycle `executionHash` of a `script`. */
export function scriptContentHash(body: string): Promise<string> {
  return sha256(`script\n${body}`);
}

/** JSON with object keys sorted, so equal declarations hash equally whatever their key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The hash of the body, every declared field and, when it runs any, each file it runs (`captureScriptFiles`): changing
 * any of them is a new version (Q-V1). */
export function scriptVersionHash(declaration: ScriptDeclaration, files: readonly { readonly path: string; readonly hash: string }[] = []): Promise<string> {
  return sha256(canonical({ body: declaration.body, manifest: declaration.manifest, ...(files.length > 0 ? { files: files.map(({ path, hash }) => ({ path, hash })) } : {}) }));
}

/** Variables the body reads (`$NAME`, `${NAME}`) that it neither declares nor assigns. */
export function undeclaredVariables(declaration: ScriptDeclaration): readonly string[] {
  const { body, manifest } = declaration;
  const assigned = Array.from(body.matchAll(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)=/gmu), (match) => match[1] ?? '');
  const known = new Set([...manifest.secrets, ...manifest.inputs.map((input) => input.name), ...manifest.prompts.map((prompt) => prompt.name), ...assigned, 'HOME', 'PATH']);
  const read = Array.from(body.matchAll(/\$\{?([A-Z][A-Z0-9_]*)\}?/gu), (match) => match[1] ?? '');
  return [...new Set(read.filter((name) => name !== '' && !known.has(name)))];
}

// ── Scopes and versions ──

export const SCRIPT_SCOPES = ['personal', 'project', 'team'] as const;
export type ScriptScopeKind = typeof SCRIPT_SCOPES[number];
/** `personal`: a principal's own library (a bot's is the bot's, Q-V7). */
export type ScriptScope =
  | { readonly kind: 'personal'; readonly principalId: string }
  | { readonly kind: 'project'; readonly projectId: string }
  | { readonly kind: 'team' };

/** `changes`: sent back for changes. `revoked`: only ever from `approved`. */
export const SCRIPT_VERSION_STATES = ['pending', 'approved', 'declined', 'changes', 'revoked'] as const;
export type ScriptVersionState = typeof SCRIPT_VERSION_STATES[number];

export interface ScriptVersion {
  readonly n: number;
  readonly state: ScriptVersionState;
  readonly contentHash: string;
  readonly versionHash: string;
}
export interface ApprovedScript {
  readonly id: string;
  readonly name: string;
  readonly scope: ScriptScope;
  readonly revoked: boolean;
  readonly versions: readonly ScriptVersion[];
}

function sameScope(a: ScriptScope, b: ScriptScope): boolean {
  if (a.kind === 'personal') return b.kind === 'personal' && a.principalId === b.principalId;
  if (a.kind === 'project') return b.kind === 'project' && a.projectId === b.projectId;
  return b.kind === 'team';
}

/** Why `script`'s scope can't become `next`, or null. It may change until a version is approved, then it is fixed: a
 * wider scope is a promotion of the current version, a narrower one is revoke and resubmit (Q-V5). */
export function scopeChangeRefusal(script: ApprovedScript, next: ScriptScope): string | null {
  if (sameScope(script.scope, next)) return null;
  const everApproved = script.versions.some((version) => version.state === 'approved' || version.state === 'revoked');
  return everApproved ? `${script.name}’s scope is fixed once a version is approved: approve it for a wider scope, or revoke and resubmit for a narrower one` : null;
}

/** The newest approved version, or the one named if it is still approved (Q-V12). */
export function pickVersion(script: ApprovedScript, n?: number): ScriptVersion | null {
  const approved = script.versions.filter((version) => version.state === 'approved');
  if (n !== undefined) return approved.find((version) => version.n === n) ?? null;
  return approved.reduce<ScriptVersion | null>((newest, version) => (newest === null || version.n > newest.n ? version : newest), null);
}

/** Where a run looks: its project, and the acting person's own library while they hold the workspace (Q-V2). */
export interface ScriptRunContext {
  readonly projectId: string;
  readonly personalPrincipalId: string | null;
}

/** Whether a run in `context` may use `script`. */
export function visibleTo(script: ApprovedScript, context: ScriptRunContext): boolean {
  if (script.revoked) return false;
  if (script.scope.kind === 'team') return true;
  if (script.scope.kind === 'project') return script.scope.projectId === context.projectId;
  return script.scope.principalId === context.personalPrincipalId;
}

const RESOLUTION_ORDER: readonly ScriptScopeKind[] = ['personal', 'project', 'team'];

export type ScriptResolution =
  | { readonly ok: true; readonly script: ApprovedScript; readonly version: ScriptVersion }
  | { readonly ok: false; readonly reason: string };

/** The script `name` resolves to for a run: the first visible scope, personal → project → team, with an approved
 * version (Q-V8), or the one in `scope`; then the newest approved version unless `version` names one (Q-V12). */
export function resolveByName(scripts: readonly ApprovedScript[], context: ScriptRunContext, request: {
  readonly name: string;
  readonly scope?: ScriptScopeKind;
  readonly version?: number;
}): ScriptResolution {
  const candidates = scripts.filter((script) => script.name === request.name && visibleTo(script, context)
    && (request.scope === undefined || script.scope.kind === request.scope));
  const ordered = RESOLUTION_ORDER.flatMap((kind) => candidates.filter((script) => script.scope.kind === kind));
  const winner = ordered.find((script) => pickVersion(script) !== null);
  if (winner === undefined) return { ok: false, reason: `No approved script named ${request.name} is available here` };
  const version = pickVersion(winner, request.version);
  if (version === null) return { ok: false, reason: `${request.name} v${request.version ?? ''} isn’t approved` };
  return { ok: true, script: winner, version };
}

// ── Inputs ──

/** Why `values` aren't valid for `inputs`, or null: every declared input given once, nothing else, each of its type. */
export function inputRefusal(inputs: readonly ScriptInput[], values: Readonly<Record<string, string>>): string | null {
  for (const name of Object.keys(values)) {
    if (!inputs.some((input) => input.name === name)) return `${name} isn’t an input of this script`;
  }
  for (const input of inputs) {
    const value = values[input.name];
    if (value === undefined) return `${input.name} is required`;
    if (value.length > SCRIPT_INPUT_VALUE_MAX) return `${input.name} is longer than ${SCRIPT_INPUT_VALUE_MAX} characters`;
    if (input.kind === 'enum') {
      if (!input.values.includes(value)) return `${input.name} must be one of ${input.values.join(', ')}`;
    } else if (!anchored(input.pattern).test(value)) {
      return `${input.name} must match ${input.pattern}, like ${input.example}`;
    }
  }
  return null;
}

/** The answer a link prompt sends back once the person finished on its page. */
export const SCRIPT_PROMPT_LINK_DONE = 'done';
/** Why `value` doesn't answer `prompt`, or null when it does: a code or password must match its pattern (any text when
 * it has none), a choice must be one of its choices, and a link prompt takes only `SCRIPT_PROMPT_LINK_DONE`. Never
 * quotes the value. */
export function promptAnswerRefusal(prompt: ScriptPrompt, value: string): string | null {
  if (prompt.kind === 'choice') return prompt.choices.includes(value) ? null : `${prompt.name} must be one of ${prompt.choices.join(', ')}`;
  if (prompt.kind === 'link') return value === SCRIPT_PROMPT_LINK_DONE ? null : `${prompt.name} is answered by finishing on its page`;
  if (value.length === 0) return `${prompt.name} is required`;
  return prompt.pattern === undefined || anchored(prompt.pattern).test(value) ? null : `${prompt.name} doesn’t have the form it asks for`;
}

// ── Who may approve, by secret ──

/** A secret as the deciding project resolves it: its rule, and a bot's own secret's sponsor. Null: nothing by that name.
 * `whose`: the one value of the team or the project, or each person's own; left out for a bot's own. */
export interface ScriptSecretView {
  readonly secret: SecretSubject;
  readonly rule: SecretRule;
  readonly sponsor?: string;
  readonly whose?: 'team' | 'project' | 'each';
}

/** Why `decider` may not approve a version needing `secrets` in `projectId`: the first secret they couldn't use
 * themselves, named (the mock's sentence), or null. A bot's own secret, whatever its delivery, is approvable only by its
 * sponsor, who decides for the bot (a bot never approves). Holding is not required: a decider approves from anywhere,
 * and each run is checked again. */
export function approverSecretRefusal(input: {
  readonly secrets: readonly string[];
  readonly decider: SecretActor;
  readonly projectId: string;
  readonly view: (name: string) => ScriptSecretView | null;
  readonly names: SecretNames;
}): string | null {
  const { decider, projectId, names } = input;
  const person = names.person(decider.principalId);
  const tail = 'so can’t approve a script that uses it';
  for (const name of input.secrets) {
    const found = input.view(name);
    if (found === null) return `${name} isn’t set for ${names.project(projectId)}, so nobody can approve a script that uses it`;
    const { secret, rule } = found;
    if (secret.scope === 'personal' && secret.ownerKind === 'bot') {
      if (found.sponsor !== decider.principalId) return `${name} is ${names.person(secret.scopeId)}’s own; only its sponsor approves a script that uses it`;
      continue;
    }
    const refusal = secretRefusal({
      secret, rule, names,
      actor: { ...decider, holding: true },
      use: { channel: 'script', projectId, place: 'workspace' },
    });
    if (refusal === null) continue;
    if (secret.scope === 'personal') return `${name} is ${names.person(secret.scopeId)}’s own; ${person} ${tail}`;
    const role = decider.projectRole !== null ? `${names.projectRole(decider.projectRole)} in ${names.project(projectId)}`
      : decider.accountRole !== null ? `${accountRoleName(decider.accountRole)}, not in ${names.project(projectId)}`
        : `not in ${names.project(projectId)}`;
    return `${name} is for ${rolesLine(secret, rule, names)}; ${person} is ${role}, ${tail}`;
  }
  return null;
}

// ── Who decides ──

/** How wide a scope reaches: a script approved for a scope may be promoted to a wider one only (Q-V5). */
const SCOPE_WIDTH: Readonly<Record<ScriptScopeKind, number>> = { personal: 0, project: 1, team: 2 };
/** Whether `next` reaches further than `current`. */
export function widerScope(next: ScriptScopeKind, current: ScriptScopeKind): boolean {
  return SCOPE_WIDTH[next] > SCOPE_WIDTH[current];
}

/** Someone deciding a version, as the cloud resolved them in its submitting project. `projectActions`: their project
 * role's actions there, null when not a member. `personalFor`: whose library "For me" puts it in, the decider's own
 * while they hold the submitting workspace or a bot's they sponsor while it holds it (Q-V7); null when neither. */
export interface ScriptDecider {
  readonly principalId: string;
  readonly kind: 'person' | 'bot';
  readonly accountRole: AccountRole | null;
  readonly projectActions: readonly ProjectAction[] | null;
  readonly personalFor: string | null;
}

/** Why `decider`'s roles don't let them decide a version for `scope`, or null (the mock's sentences). For me: a holder
 * of the submitting workspace, or a bot holder's sponsor. For the project: who edits its settings (its Leads), and
 * Owners and Admins in every project (`account.instructions`, Q-V6). For the team: Owners and Admins. Bots never. */
export function scopeRoleRefusal(decider: ScriptDecider, scope: ScriptScopeKind, projectName: string): string | null {
  if (decider.kind === 'bot') return 'Bots never approve scripts';
  if (scope === 'personal') return decider.personalFor !== null ? null : 'Only a holder of the workspace, or a bot holder’s sponsor, approves a script for themselves';
  if (scope === 'project') {
    if (decider.projectActions?.includes('project.settings') || whyAccount(decider.accountRole, 'account.instructions') === null) return null;
    return `Only ${projectName}’s Leads, and Owners and Admins, approve for the project`;
  }
  return whyAccount(decider.accountRole, 'account.credentials') === null ? null : 'Only Owners and Admins approve for the team';
}

/** Why `decider` may not revoke or edit a script in `scope`, or null: a personal one is its owner's, or a bot owner's
 * sponsor's (`sponsor`); a project or team one is its scope's deciders'. `owner`: the personal owner's name. */
export function revokeRefusal(input: {
  readonly decider: ScriptDecider;
  readonly scope: ScriptScope;
  readonly sponsor: string | null;
  readonly owner: string;
  readonly projectName: string;
}): string | null {
  const { decider, scope } = input;
  if (decider.kind === 'bot') return 'Bots never approve scripts';
  if (scope.kind === 'personal') {
    return scope.principalId === decider.principalId || input.sponsor === decider.principalId ? null : `Only ${input.owner} revokes or edits their own script`;
  }
  return scopeRoleRefusal({ ...decider, personalFor: null }, scope.kind, input.projectName);
}

/** "for the team", "for Crumb", "for Sam only". */
export function scopePhrase(scope: ScriptScope, names: Pick<SecretNames, 'person' | 'project'>): string {
  if (scope.kind === 'team') return 'for the team';
  if (scope.kind === 'project') return `for ${names.project(scope.projectId)}`;
  return `for ${names.person(scope.principalId)} only`;
}

// ── The library as procedures read it ──

/** A forward of a pending version to someone who could approve it: to whom, by whom, when (ISO). */
export const ScriptForwardSchema = z.object({ to: z.string(), by: z.string(), at: z.string() }).strict();
export const ScriptVersionViewSchema = z.object({
  n: z.number().int().positive(),
  state: z.enum(SCRIPT_VERSION_STATES),
  contentHash: z.string(),
  versionHash: z.string(),
  body: z.string(),
  manifest: ScriptManifestSchema,
  /** The scope it was submitted or forwarded for. */
  requestedScope: z.enum(SCRIPT_SCOPES),
  submittedBy: z.string(),
  submittedVia: z.string().nullable(),
  projectId: z.string(),
  workspaceId: z.string().nullable(),
  conversationId: z.string().nullable(),
  submittedAt: z.string(),
  forwardedTo: z.array(ScriptForwardSchema),
  decidedBy: z.string().nullable(),
  decidedAt: z.string().nullable(),
  /** A decline's reason, a request for changes, or why a promotion closed it. */
  note: z.string().nullable(),
}).strict();
export type ScriptVersionView = z.infer<typeof ScriptVersionViewSchema>;
/** A script in the library: `scopeId` is '' for the team's, the project id, or the principal id of a personal one.
 * Versions newest first. */
export const ApprovedScriptViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  scope: z.enum(SCRIPT_SCOPES),
  scopeId: z.string(),
  createdBy: z.string(),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
  revokedBy: z.string().nullable(),
  revokeReason: z.string().nullable(),
  versions: z.array(ScriptVersionViewSchema),
}).strict();
export type ApprovedScriptView = z.infer<typeof ApprovedScriptViewSchema>;

/** The scope a stored script is in. */
export function scopeOfView(script: Pick<ApprovedScriptView, 'scope' | 'scopeId'>): ScriptScope {
  if (script.scope === 'team') return { kind: 'team' };
  return script.scope === 'project' ? { kind: 'project', projectId: script.scopeId } : { kind: 'personal', principalId: script.scopeId };
}

/** A stored script as the pure model reads it. */
export function scriptOfView(script: ApprovedScriptView): ApprovedScript {
  return {
    id: script.id, name: script.name, scope: scopeOfView(script), revoked: script.revokedAt !== null,
    versions: script.versions.map((version) => ({ n: version.n, state: version.state, contentHash: version.contentHash, versionHash: version.versionHash })),
  };
}

/** A script's name, unique in its scope: lowercase words joined by hyphens. */
export const ScriptNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u, 'A script’s name is up to 64 lowercase letters, digits and hyphens');
export const SCRIPT_DESCRIPTION_MAX = 500;
export const SCRIPT_NOTE_MAX = 500;
export const SCRIPT_FORWARD_MAX = 16;
const note = z.string().trim().min(1).max(SCRIPT_NOTE_MAX);
/** The script a decision names and the scope it decides for; `projectId`: the submitting project, which a project-scope
 * decision names so its policy reads the decider's role there. */
const scriptTarget = {
  scriptId: z.string().min(1).max(64),
  scope: z.enum(SCRIPT_SCOPES),
  projectId: z.string().min(1).max(128).optional(),
};
const versionTarget = { ...scriptTarget, n: z.number().int().positive() };
/** Approve version `n` (its `versionHash` as the card showed it) for `scope`; `revokeOld` revokes the earlier approved
 * versions of the script it lands in. */
export const ApproveScriptInputSchema = z.object({ ...versionTarget, versionHash: z.string().min(1).max(80), revokeOld: z.boolean() }).strict();
export const DeclineScriptInputSchema = z.object({ ...versionTarget, reason: note }).strict();
export const RequestScriptChangesInputSchema = z.object({ ...versionTarget, note }).strict();
export const ForwardScriptInputSchema = z.object({ ...versionTarget, to: z.array(z.string().min(1)).min(1).max(SCRIPT_FORWARD_MAX) }).strict();
export const ScriptApproversInputSchema = z.object(versionTarget).strict();
/** Revoke version `n`, or the whole script when absent. `scope`: the script's own. */
export const RevokeScriptInputSchema = z.object({ ...scriptTarget, n: z.number().int().positive().optional(), reason: note.optional() }).strict();
/** A person's edit: a new body for the newest version; secrets, inputs and the rest stay. `scope`: the script's own. */
export const EditScriptInputSchema = z.object({ ...scriptTarget, body: ScriptDeclarationSchema.shape.body }).strict();
/** Someone who could approve a version for a scope. */
export const ScriptApproverSchema = z.object({ principalId: z.string(), name: z.string() }).strict();

/** The version a card shows, by its script id and number. */
export const ScriptReviewInputSchema = z.object({ scriptId: z.string().min(1).max(64), n: z.number().int().positive() }).strict();
/** One scope as the viewer may decide it: `refusal` is why they can't (their role's sentence, or the first secret they
 * couldn't use), null when they can; `secretBlock`: the refusal is a secret's, so they may forward it. */
export const ScriptScopeReviewSchema = z.object({ scope: z.enum(SCRIPT_SCOPES), refusal: z.string().nullable(), secretBlock: z.boolean() }).strict();
/** One secret the version needs, as its rule reads in the submitting project: `refusal` is why the viewer couldn't use
 * it themselves (null: they may), `rule` its rule in one line (null: nothing by that name is set), `whose` as in
 * `ScriptSecretView`. */
export const ScriptSecretReviewSchema = z.object({ name: z.string(), refusal: z.string().nullable(), rule: z.string().nullable(), whose: z.enum(['team', 'project', 'each']).optional() }).strict();
/** What the approval card shows the viewer for version `n`: the script, the names it needs (the viewer's own, project,
 * workspace, submitter, whose library "For me" puts it in), each scope and secret as the viewer may decide or use it, and the
 * newest other approved version to diff against. `canForward`: they may forward it (a secret refused them, or they hold
 * the submitting workspace). */
export const ScriptReviewSchema = z.object({
  script: ApprovedScriptViewSchema,
  n: z.number().int().positive(),
  viewer: z.string(),
  projectName: z.string(),
  workspaceName: z.string().nullable(),
  submittedBy: z.string(),
  personalFor: ScriptApproverSchema.nullable(),
  scopes: z.array(ScriptScopeReviewSchema),
  secrets: z.array(ScriptSecretReviewSchema),
  previous: z.object({ n: z.number().int().positive(), body: z.string() }).nullable(),
  canForward: z.boolean(),
}).strict();
export type ScriptReview = z.infer<typeof ScriptReviewSchema>;

// ── What people ask each other about a version ──

/** The most people one request goes to. */
export const SCRIPT_ASK_MAX = 8;
/** `check`: read it and say whether it looks right, before the asker decides. `help`: the asker's agent waits for a
 * version they can't approve. `value`: the asker doesn't have a value the script asks for (`about`: a secret or prompt
 * it names). */
export const SCRIPT_ASK_KINDS = ['check', 'help', 'value'] as const;
/** `yes`: it looks right, or here is where to get the value (`answer`); `no`: a problem, or no, with why (`answer`). A
 * request for a version nobody waits for any more is closed: it is listed no longer. */
export const SCRIPT_ASK_STATES = ['open', 'yes', 'no'] as const;
export const ScriptAskSchema = z.object({
  id: z.string(), kind: z.enum(SCRIPT_ASK_KINDS), scriptId: z.string(), n: z.number().int().positive(), script: z.string(), about: z.string().nullable(),
  projectId: z.string(), projectName: z.string(), workspaceName: z.string().nullable(),
  from: ScriptApproverSchema, to: z.array(ScriptApproverSchema), note: z.string().nullable(), at: z.string(),
  state: z.enum(SCRIPT_ASK_STATES), by: ScriptApproverSchema.nullable(), answer: z.string().nullable(),
}).strict();
export type ScriptAsk = z.infer<typeof ScriptAskSchema>;
/** The viewer can't approve a version for any scope, and their own agent waits for it or only a secret keeps them from
 * it: `why`, and who could (`helpers`). */
const stuck = { why: z.string(), helpers: z.array(ScriptApproverSchema) };
export const ScriptStuckSchema = z.object({ scriptId: z.string(), n: z.number().int().positive(), ...stuck }).strict();
/** Every open or answered request about a waiting version the viewer sent or got, the versions their agents are stuck
 * on, and the approved scripts a secret keeps them from running in the script's project (`blocked`, script ids). */
export const ScriptAsksSchema = z.object({ asks: z.array(ScriptAskSchema), stuck: z.array(ScriptStuckSchema), blocked: z.array(z.string()) }).strict();
export type ScriptAsks = z.infer<typeof ScriptAsksSchema>;
/** A file version `n` runs: its path from the directory it was submitted in, and whether the viewer has opened what it
 * holds, which approving needs. `change`: against the version in use before it; null when there is none, or its files
 * weren't kept. */
export const ScriptFileViewSchema = z.object({ path: z.string(), hash: z.string(), bytes: z.number().int().nonnegative(), opened: z.boolean(), change: z.enum(['same', 'changed', 'new']).nullable() }).strict();
export type ScriptFileView = z.infer<typeof ScriptFileViewSchema>;
/** What surrounds version `n` for the viewer. `files`: the files it runs, null for a version submitted before GitSpace
 * kept them, whose `unkept` names those its body does. `colleagues`: whom the viewer may ask to check it. `viewer`:
 * their principal id, which tells the requests they sent from those they got. */
export const ScriptStandingSchema = z.object({
  viewer: z.string(), files: z.array(ScriptFileViewSchema).nullable(), unkept: z.array(z.string()), asks: z.array(ScriptAskSchema),
  colleagues: z.array(ScriptApproverSchema), stuck: z.object(stuck).strict().nullable(),
}).strict();
export type ScriptStanding = z.infer<typeof ScriptStandingSchema>;
/** Opens file `path` of version `n`: what it holds, and what the version in use before it holds (null: it has none). */
export const OpenScriptFileInputSchema = z.object({ scriptId: z.string().min(1).max(64), n: z.number().int().positive(), path: z.string().min(1).max(4096) }).strict();
export const OpenedScriptFileSchema = z.object({ path: z.string(), hash: z.string(), text: z.string(), before: z.string().nullable() }).strict();
export type OpenedScriptFile = z.infer<typeof OpenedScriptFileSchema>;
export const AskAboutScriptInputSchema = z.object({
  scriptId: z.string().min(1).max(64), n: z.number().int().positive(), kind: z.enum(SCRIPT_ASK_KINDS), about: z.string().min(1).max(128).optional(),
  to: z.array(z.string().min(1)).min(1).max(SCRIPT_ASK_MAX), note: note.optional(),
}).strict();
/** An answer to request `askId`: `no` says why, and so does `yes` to a request for a value. */
export const AnswerScriptAskInputSchema = z.object({ askId: z.string().min(1).max(64), answer: z.enum(['yes', 'no']), note: note.optional() }).strict();

// ── Runs ──

/** A run's state: `running`, `paused` while a prompt waits for a person's answer (ENVIRONMENT-DESIGN §5), then `ended`
 * with an exit code or `failed` (refused on the machine, cut off, or a prompt declined or unanswered in time).
 * `waiting-sponsor` and `refused` are for a bot's sponsor's approval, which runs don't wait for yet. */
export const SCRIPT_RUN_STATES = ['waiting-sponsor', 'running', 'paused', 'ended', 'failed', 'refused'] as const;
/** One run of an approved version, for its usage history: who ran it (the person a turn acted as, an automation's
 * enabler, or `system`), where, which version, its typed inputs (never a secret) and how it ended. Times are ISO. */
export const ScriptRunViewSchema = z.object({
  runId: z.string(),
  scriptId: z.string(),
  n: z.number().int().positive(),
  contentHash: z.string(),
  projectId: z.string(),
  workspaceId: z.string(),
  principalId: z.string(),
  machineId: z.string().nullable(),
  inputs: z.record(z.string(), z.string()),
  state: z.enum(SCRIPT_RUN_STATES),
  exitCode: z.number().int().nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
}).strict();
export type ScriptRunView = z.infer<typeof ScriptRunViewSchema>;
/** The most runs `scripts.get` shows of one script, newest first. */
export const SCRIPT_USAGE_MAX = 50;
/** One run as a script's usage history shows it: who ran it and the workspace by name (the id when it is gone), the
 * version, its state and exit code, and when it started and ended (ISO). */
export const ScriptUsageSchema = z.object({
  runId: z.string(),
  n: z.number().int().positive(),
  by: z.object({ principalId: z.string(), name: z.string() }).strict(),
  projectId: z.string(),
  workspace: z.object({ id: z.string(), name: z.string() }).strict(),
  state: z.enum(SCRIPT_RUN_STATES),
  exitCode: z.number().int().nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
}).strict();
export type ScriptUsage = z.infer<typeof ScriptUsageSchema>;
/** A script as `scripts.get` answers it: its versions and its last `SCRIPT_USAGE_MAX` runs in projects the viewer
 * sees, newest first. */
export const ApprovedScriptDetailSchema = ApprovedScriptViewSchema.extend({ runs: z.array(ScriptUsageSchema) }).strict();
export type ApprovedScriptDetail = z.infer<typeof ApprovedScriptDetailSchema>;
