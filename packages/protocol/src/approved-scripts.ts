// The approved-script model (TEAMS-DESIGN §14, ENVIRONMENT-DESIGN §4–5): a script is a name in one scope with numbered
// versions; a version is a body plus its manifest (secrets by name, typed inputs, prompts, network destinations, machine
// profile). An approval covers the body and the manifest (Q-V1). Pure data and functions: the library store, the run
// path and the approval card all use them.
import { z } from 'zod';
import { accountRoleName } from './teams.js';
import { rolesLine, secretRefusal, type SecretActor, type SecretNames, type SecretRule, type SecretSubject } from './secret-rules.js';

/** The longest script body, in bytes. */
export const SCRIPT_BODY_MAX_BYTES = 64 * 1024;
export const SCRIPT_INPUT_VALUE_MAX = 256;
export const SCRIPT_ENUM_MAX_VALUES = 32;
export const SCRIPT_PATTERN_MAX = 256;

const VARIABLE = /^[A-Z][A-Z0-9_]*$/u;
const variableName = z.string().regex(VARIABLE).max(128);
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

export const ScriptManifestSchema = z.object({
  secrets: z.array(variableName).max(32),
  inputs: z.array(ScriptInputSchema).max(32),
  prompts: z.array(ScriptPromptSchema).max(16),
  network: z.array(NetworkDestinationSchema).max(32),
  /** The machine profile id it runs on, or null for any. */
  profile: z.string().min(1).max(128).nullable(),
}).strict().superRefine((manifest, context) => {
  const seen = new Set<string>();
  for (const name of [...manifest.secrets, ...manifest.inputs.map((input) => input.name), ...manifest.prompts.map((prompt) => prompt.name)]) {
    if (seen.has(name)) context.addIssue({ code: 'custom', message: `${name} is declared twice` });
    seen.add(name);
  }
});
export type ScriptManifest = z.infer<typeof ScriptManifestSchema>;

/** One submitted version's content: the body and what it declares. */
export const ScriptDeclarationSchema = z.object({
  body: z.string().min(1).refine((body) => new TextEncoder().encode(body).byteLength <= SCRIPT_BODY_MAX_BYTES, `A script body is at most ${SCRIPT_BODY_MAX_BYTES / 1024} KiB`),
  manifest: ScriptManifestSchema,
}).strict();
export type ScriptDeclaration = z.infer<typeof ScriptDeclarationSchema>;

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

/** The hash of the body and every declared field: changing any of them is a new version (Q-V1). */
export function scriptVersionHash(declaration: ScriptDeclaration): Promise<string> {
  return sha256(canonical({ body: declaration.body, manifest: declaration.manifest }));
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

// ── Who may approve, by secret ──

/** A secret as the deciding project resolves it: its rule, and a bot's own secret's sponsor. Null: nothing by that name. */
export interface ScriptSecretView {
  readonly secret: SecretSubject;
  readonly rule: SecretRule;
  readonly sponsor?: string;
}

/** Why `decider` may not approve a version needing `secrets` in `projectId`: the first secret they couldn't use
 * themselves, named (the mock's sentence), or null. A bot's sponsor-delivered secret is approvable only by its sponsor.
 * Holding is not required: a decider approves from anywhere, and each run is checked again. */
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
    if (secret.scope === 'personal' && secret.ownerKind === 'bot' && rule.delivery.kind === 'sponsor') {
      if (found.sponsor !== decider.principalId) return `${name} is ${names.person(secret.scopeId)}’s own; only its sponsor approves a script that uses it`;
      continue;
    }
    const refusal = secretRefusal({
      secret, rule, names,
      actor: { ...decider, holding: true },
      use: { channel: 'script', projectId, place: 'workspace', sponsorApproved: false },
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
