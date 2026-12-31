// A project's Environment (docs/ENVIRONMENT-DESIGN.md): numbered revisions, each a whole snapshot of the Instructions,
// the machine profiles the project's work needs, the browser origins it declares, the command environment and the
// routes it opens to signed callers. A saved revision is current when no saved revision has a higher number; a proposal
// names the saved revision it was made against and is re-applied to the current one when approved. Pure: the worker
// stores with it and the web renders it.
import { z } from 'zod';
import { BrowserOriginPatternSchema, BundleTerminalSectionSchema, ServiceIngressMethodSchema, ServiceIngressPathSchema, SignedCallersSchema, type ServiceIngressGroup } from '@gitspace/protocol-environment';

/** The Instructions' size limit, the instruction loader's. Base: the text every agent reads. */
export const INSTRUCTIONS_MAX_BYTES = 256 * 1024;
/** Each variant section's size limit: an agent's pinned text holds Base and at most one agent-kind section. */
export const VARIANT_MAX_BYTES = 32 * 1024;

/** The Instructions' sections: Base, then the variants, in the order they are diffed and edited. */
export const INSTRUCTION_SLOTS = ['base', 'project', 'workspace', 'plan', 'code', 'review', 'ship'] as const;
export type InstructionSlot = (typeof INSTRUCTION_SLOTS)[number];
export type VariantSlot = Exclude<InstructionSlot, 'base'>;
export const VARIANT_SLOTS: readonly VariantSlot[] = ['project', 'workspace', 'plan', 'code', 'review', 'ship'];
export const INSTRUCTION_SLOT_LABEL: Record<InstructionSlot, string> = {
  base: 'Base', project: 'Project agent only', workspace: 'Workspace agents only',
  plan: 'Phase: Plan', code: 'Phase: Work', review: 'Phase: Review', ship: 'Phase: Ship',
};

const variantText = (slot: VariantSlot) => z.string().refine((text) => new TextEncoder().encode(text).byteLength <= VARIANT_MAX_BYTES, { message: `The ${INSTRUCTION_SLOT_LABEL[slot]} section is at most 32 KiB` });
const PhaseVariantsSchema = z.object({ plan: variantText('plan').optional(), code: variantText('code').optional(), review: variantText('review').optional(), ship: variantText('ship').optional() }).strict();

/** Sections read besides Base: one per agent kind, one per workspace phase. Empty sections are dropped on parse, and
 * `variants` itself when none is left. */
export const EnvironmentVariantsSchema = z.object({
  /** The project agent only. */
  project: variantText('project').optional(),
  /** Workspace agents and their subagents. */
  workspace: variantText('workspace').optional(),
  /** While the workspace is in that phase. */
  phases: PhaseVariantsSchema.optional(),
}).strict().transform((variants) => variantsOf((slot) => variantSlotText(variants, slot)));
export type EnvironmentVariants = { project?: string; workspace?: string; phases?: { plan?: string; code?: string; review?: string; ship?: string } };

type VariantsShape = { project?: string | undefined; workspace?: string | undefined; phases?: { plan?: string | undefined; code?: string | undefined; review?: string | undefined; ship?: string | undefined } | undefined };

function variantSlotText(variants: VariantsShape | undefined, slot: VariantSlot): string {
  if (slot === 'project' || slot === 'workspace') return variants?.[slot] ?? '';
  return variants?.phases?.[slot] ?? '';
}

/** The variants holding each slot's text, without empty sections; undefined when every section is empty. */
export function variantsOf(text: (slot: VariantSlot) => string): EnvironmentVariants | undefined {
  const phases: NonNullable<EnvironmentVariants['phases']> = {};
  for (const slot of ['plan', 'code', 'review', 'ship'] as const) if (text(slot)) phases[slot] = text(slot);
  const variants: EnvironmentVariants = {
    ...(text('project') ? { project: text('project') } : {}),
    ...(text('workspace') ? { workspace: text('workspace') } : {}),
    ...(Object.keys(phases).length ? { phases } : {}),
  };
  return Object.keys(variants).length ? variants : undefined;
}

/** A section's text in `snapshot`; an absent section is empty. */
export function slotText(snapshot: { instructions: string; variants?: VariantsShape | undefined }, slot: InstructionSlot): string {
  return slot === 'base' ? snapshot.instructions : variantSlotText(snapshot.variants, slot);
}

export const EnvironmentSnapshotSchema = z.object({
  /** "How to work on this project": markdown agents read. */
  instructions: z.string().refine((text) => new TextEncoder().encode(text).byteLength <= INSTRUCTIONS_MAX_BYTES, { message: 'Instructions are at most 256 KiB' }),
  /** Machine profile library ids. */
  profiles: z.array(z.string().min(1).max(128)).max(64),
  browser: z.object({ origins: z.array(BrowserOriginPatternSchema).max(256) }).strict(),
  terminal: BundleTerminalSectionSchema.optional(),
  /** The routes of each service's workspace URLs open to signed callers (`services.json` ingress, grouped by service
   * port): approved by content hash like a script; with a saved revision, `.gitspace/services.json` is not read for them. */
  signedCallers: SignedCallersSchema.optional(),
  /** Sections besides the Instructions (Base): absent when the revision has none. */
  variants: EnvironmentVariantsSchema.optional(),
}).strict();
export type EnvironmentSnapshot = z.infer<typeof EnvironmentSnapshotSchema>;

/** A snapshot's signed-caller routes, one line each: `<service> <port> <METHOD> <path>`, then ` tokens` when the route
 * admits GitSpace-signed tokens. */
export function signedCallerLines(snapshot: Pick<EnvironmentSnapshot, 'signedCallers'>): string[] {
  return (snapshot.signedCallers ?? []).flatMap((group) => group.routes.map((route) => `${group.service} ${group.port} ${route.method} ${route.path}${route.tokens ? ' tokens' : ''}`));
}

/** Route lines (`signedCallerLines`) grouped by service port in order of first appearance; a route listed twice admits
 * tokens when either line does. Lines are trusted to be well formed: `parseSignedCallers` checks typed text. */
function signedCallersFromLines(lines: readonly string[]): ServiceIngressGroup[] {
  const groups: ServiceIngressGroup[] = [];
  for (const line of lines) {
    const [service = '', port = '', method = '', path = '', tokens] = line.split(' ');
    let group = groups.find((item) => item.service === service && item.port === port);
    if (!group) { group = { service, port, routes: [] }; groups.push(group); }
    const at = group.routes.findIndex((route) => route.method === method && route.path === path);
    const route = { method: ServiceIngressMethodSchema.parse(method), path, ...(tokens === 'tokens' || group.routes[at]?.tokens ? { tokens: true as const } : {}) };
    if (at < 0) group.routes.push(route); else group.routes[at] = route;
  }
  return groups;
}

/** Signed callers from typed text, one route per line as `signedCallerLines` writes them (blank lines skipped), or why
 * the text is not valid. */
export function parseSignedCallers(text: string): { signedCallers: ServiceIngressGroup[] } | { error: string } {
  const lines: string[] = [];
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (!line) continue;
    const words = line.split(/\s+/u);
    const [service, port, method, path, tokens] = words;
    const where = `Signed callers line ${index + 1}`;
    if (words.length < 4 || words.length > 5 || (tokens !== undefined && tokens !== 'tokens')) return { error: `${where}: write <service> <port> <METHOD> <path>, then tokens to admit GitSpace-signed tokens.` };
    if (!ServiceIngressMethodSchema.safeParse(method).success) return { error: `${where}: the method is one of ${ServiceIngressMethodSchema.options.join(', ')}.` };
    if (!ServiceIngressPathSchema.safeParse(path).success) return { error: `${where}: use an exact path like /a/b or a prefix like /a/* (no .., empty segments, other wildcards, or /__gitspace paths).` };
    lines.push(`${service} ${port} ${method} ${path}${tokens ? ' tokens' : ''}`);
  }
  const parsed = SignedCallersSchema.safeParse(signedCallersFromLines(lines));
  if (!parsed.success) return { error: `Signed callers: ${parsed.error.issues[0]?.message ?? 'not valid'} (service and port names are lowercase DNS labels; at most 64 routes per port and 64 ports).` };
  return { signedCallers: parsed.data };
}

/** What a machine reads for agent commands, hub terminals and services (`project.environment.revision`): the current
 * saved revision's number and its `terminal`, whose `path` entries are relative to the workspace root. */
export const EnvironmentRevisionTerminalSchema = z.object({ n: z.number().int().positive(), terminal: BundleTerminalSectionSchema.nullable() }).strict();
export type EnvironmentRevisionTerminal = z.infer<typeof EnvironmentRevisionTerminalSchema>;
/** The same for one workspace: with it, the variables GitSpace gives its commands, which the project's own `terminal.env`
 * goes over. */
export const WorkspaceEnvironmentSchema = z.object({ revision: EnvironmentRevisionTerminalSchema.nullable(), variables: z.record(z.string(), z.string()) }).strict();
export type WorkspaceEnvironment = z.infer<typeof WorkspaceEnvironmentSchema>;

export const EnvironmentImportStateSchema = z.enum(['pending', 'proposed', 'done', 'nothing-found']);

/** What an import read and found besides the snapshot: inert suggestions it makes nothing from (a Lead turns them into
 * machine profiles and secret asks), and what it did not read. */
export const EnvironmentImportSchema = z.object({
  /** The repository read, the project's first, and the commit of its base branch. */
  repository: z.string(),
  branch: z.string(),
  commit: z.string(),
  /** The files that held something, repository-relative. */
  files: z.array(z.string()),
  checks: z.array(z.object({ id: z.string(), label: z.string(), command: z.string() }).strict()),
  /** Lifecycle scripts, as read-only text. */
  scripts: z.array(z.object({ phase: z.string(), fileName: z.string(), content: z.string() }).strict()),
  values: z.array(z.object({ name: z.string(), description: z.string().nullable(), required: z.boolean() }).strict()),
  secrets: z.array(z.string()),
  skipped: z.array(z.object({ what: z.string(), why: z.string() }).strict()),
}).strict();
export type EnvironmentImport = z.infer<typeof EnvironmentImportSchema>;

export const EnvironmentRevisionSchema = z.object({
  n: z.number().int().positive(),
  state: z.enum(['saved', 'proposed', 'declined']),
  /** The saved revision a proposal was made against; null for a saved revision and for a proposal made before any. */
  baseN: z.number().int().positive().nullable(),
  snapshot: EnvironmentSnapshotSchema,
  summary: z.string(),
  by: z.string(),
  /** The client it came through, when not a browser. */
  via: z.string().nullable(),
  at: z.number().int(),
  source: z.enum(['lead', 'member', 'agent', 'import', 'rollback']),
  decidedBy: z.string().nullable(),
  decidedAt: z.number().int().nullable(),
  declineReason: z.string().nullable(),
  /** An import's proposal: what it read and suggests; null otherwise, and from servers before the import. */
  imported: EnvironmentImportSchema.nullable().default(null),
}).strict();
export type EnvironmentRevision = z.infer<typeof EnvironmentRevisionSchema>;

/** A project's revisions, newest first, its current saved one, and whether its lifecycle scripts still run. */
export const EnvironmentRevisionsViewSchema = z.object({
  current: EnvironmentRevisionSchema.nullable(),
  revisions: z.array(EnvironmentRevisionSchema),
  importState: EnvironmentImportStateSchema,
  /** When the project's first revision was saved or approved with no import proposal open; null while the
   * repository's `.gitspace/` lifecycle still applies. */
  lifecycleRetiredAt: z.number().int().nullable(),
}).strict();
export type EnvironmentRevisionsView = z.infer<typeof EnvironmentRevisionsViewSchema>;

/** The full line diff (longest common subsequence): unchanged lines start with two spaces, removed with "- ", added
 * with "+ ". */
export function diffLines(before: readonly string[], after: readonly string[]): readonly string[] {
  const table: number[][] = before.map(() => after.map(() => 0));
  const at = (i: number, j: number): number => (i < before.length && j < after.length ? table[i]?.[j] ?? 0 : 0);
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      const row = table[i];
      if (row) row[j] = before[i] === after[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) { lines.push(`  ${before[i]}`); i += 1; j += 1; }
    else if (j < after.length && (i >= before.length || at(i, j + 1) >= at(i + 1, j))) { lines.push(`+ ${after[j]}`); j += 1; }
    else { lines.push(`- ${before[i]}`); i += 1; }
  }
  return lines;
}

/** `diffLines`, with runs of unchanged lines further than one line from a change folded into "  …". */
export function lineDiff(before: readonly string[], after: readonly string[]): readonly string[] {
  const lines = diffLines(before, after);
  const changed = (index: number): boolean => !(lines[index] ?? '  ').startsWith('  ');
  const near = (index: number): boolean => changed(index) || changed(index - 1) || changed(index + 1);
  return lines.flatMap((line, index) => near(index) ? [line] : near(index - 1) ? ['  …'] : []);
}

/** `current`'s list with what `proposal` added to `base` and without what it removed. */
function reapplyList(base: readonly string[], proposal: readonly string[], current: readonly string[]): string[] {
  const added = proposal.filter((id) => !base.includes(id));
  const removed = base.filter((id) => !proposal.includes(id));
  return [...current.filter((id) => !removed.includes(id)), ...added.filter((id) => !current.includes(id))];
}

/** A section's lines: Base always has one; an empty variant has none, so a section added to an empty variant applies
 * on top of the current text rather than replacing an empty line. */
function slotLines(snapshot: EnvironmentSnapshot, slot: InstructionSlot): string[] {
  const text = slotText(snapshot, slot);
  return slot !== 'base' && text === '' ? [] : text.split('\n');
}

/** `current` with the runs of lines `proposal` changed against `base`. Each run is found in `current` by the lines it
 * removes (a pure addition by the unchanged line before it). Null when a run's lines are no longer in `current`. */
export function rebaseText(base: readonly string[], proposal: readonly string[], current: readonly string[]): string[] | null {
  const hunks: Array<{ anchor: string | null; removed: string[]; added: string[] }> = [];
  let anchor: string | null = null;
  let open: { anchor: string | null; removed: string[]; added: string[] } | null = null;
  for (const line of diffLines(base, proposal)) {
    const text = line.slice(2);
    if (line.startsWith('  ')) { open = null; anchor = text; continue; }
    if (!open) { open = { anchor, removed: [], added: [] }; hunks.push(open); }
    if (line.startsWith('- ')) open.removed.push(text); else open.added.push(text);
  }
  const lines = [...current];
  let cursor = 0;
  for (const hunk of hunks) {
    let at = -1;
    if (hunk.removed.length) {
      for (let index = cursor; index + hunk.removed.length <= lines.length && at < 0; index += 1) if (hunk.removed.every((text, offset) => lines[index + offset] === text)) at = index;
    } else if (hunk.anchor === null) at = 0;
    else { const found = lines.indexOf(hunk.anchor, Math.max(0, cursor - 1)); at = found < 0 ? -1 : found + 1; }
    if (at < 0) return null;
    lines.splice(at, hunk.removed.length, ...hunk.added);
    cursor = at + hunk.added.length;
  }
  return lines;
}

/** Re-applies `proposal`'s change against `base` to `current`. Each section (Base and every variant; an absent one is
 * empty) is re-applied on its own with `rebaseText`; the profiles, origins and signed-caller routes it adds and removes
 * apply to `current`'s lists; a changed `terminal` replaces `current`'s when `current` kept `base`'s. Null when a run's
 * lines are no longer in `current`'s section, or both changed `terminal`. */
export function rebase(base: EnvironmentSnapshot, proposal: EnvironmentSnapshot, current: EnvironmentSnapshot): EnvironmentSnapshot | null {
  const sections = new Map<InstructionSlot, string>();
  for (const slot of INSTRUCTION_SLOTS) {
    const lines = rebaseText(slotLines(base, slot), slotLines(proposal, slot), slotLines(current, slot));
    if (!lines) return null;
    sections.set(slot, lines.join('\n'));
  }
  const variants = variantsOf((slot) => sections.get(slot) ?? '');
  const terminalOf = (snapshot: EnvironmentSnapshot) => JSON.stringify(snapshot.terminal ?? null);
  const proposalTerminal = terminalOf(proposal) !== terminalOf(base);
  if (proposalTerminal && terminalOf(current) !== terminalOf(base) && terminalOf(current) !== terminalOf(proposal)) return null;
  const terminal = proposalTerminal ? proposal.terminal : current.terminal;
  const signedCallers = signedCallersFromLines(reapplyList(signedCallerLines(base), signedCallerLines(proposal), signedCallerLines(current)));
  return {
    instructions: sections.get('base') ?? '',
    profiles: reapplyList(base.profiles, proposal.profiles, current.profiles),
    browser: { origins: reapplyList(base.browser.origins, proposal.browser.origins, current.browser.origins) },
    ...(terminal === undefined ? {} : { terminal }),
    ...(signedCallers.length ? { signedCallers } : {}),
    ...(variants ? { variants } : {}),
  };
}

/** The empty snapshot a proposal made before any saved revision is re-applied from. */
export const EMPTY_ENVIRONMENT_SNAPSHOT: EnvironmentSnapshot = { instructions: '', profiles: [], browser: { origins: [] } };

/** True when a revision was saved after the proposal was made, so approving it re-applies its change. */
export function proposalStale(proposal: Pick<EnvironmentRevision, 'baseN'>, currentN: number | null): boolean {
  return proposal.baseN !== currentN;
}

/** What `after` changes against `before`: the Instructions' lines (Base, then each changed variant under a label line
 * `@ <section>`), then the machine profiles, browser origins and signed-caller routes added and removed, then the
 * command environment when it changed. `profileName` names a library id. */
export function revisionDiff(before: EnvironmentSnapshot | undefined, after: EnvironmentSnapshot, profileName: (id: string) => string = (id) => id): readonly string[] {
  const base = before ? lineDiff(before.instructions.split('\n'), after.instructions.split('\n')) : after.instructions.split('\n').map((line) => `+ ${line}`);
  const text = [
    ...(base.some((line) => !line.startsWith('  ')) ? base : []),
    ...VARIANT_SLOTS.flatMap((slot) => {
      const was = before ? slotLines(before, slot) : [];
      const now = slotLines(after, slot);
      const lines = lineDiff(was, now);
      return lines.some((line) => !line.startsWith('  ')) ? [`@ ${INSTRUCTION_SLOT_LABEL[slot]}`, ...lines] : [];
    }),
  ];
  const listed = (label: string, was: readonly string[], now: readonly string[], name: (id: string) => string) => [
    ...now.filter((id) => !was.includes(id)).map((id) => `+ ${label}: ${name(id)}`),
    ...was.filter((id) => !now.includes(id)).map((id) => `- ${label}: ${name(id)}`),
  ];
  const terminal = JSON.stringify(before?.terminal ?? null) === JSON.stringify(after.terminal ?? null) ? []
    : [...(before?.terminal ? [`- Command environment: ${JSON.stringify(before.terminal)}`] : []), ...(after.terminal ? [`+ Command environment: ${JSON.stringify(after.terminal)}`] : [])];
  const rest = [
    ...listed('Machine profile', before?.profiles ?? [], after.profiles, profileName),
    ...listed('Browser origin', before?.browser.origins ?? [], after.browser.origins, (origin) => origin),
    ...listed('Signed caller', before ? signedCallerLines(before) : [], signedCallerLines(after), (line) => line),
    ...terminal,
  ];
  return [...text, ...rest];
}

/** The sections `after` changes against `before` (an absent `before` is the empty Environment), in page order: each
 * Instructions section by its label, then `Machine profiles`, `Browser origins`, `Signed callers` and `Command
 * environment`. */
export function changedSections(before: EnvironmentSnapshot | undefined, after: EnvironmentSnapshot): string[] {
  const was = before ?? EMPTY_ENVIRONMENT_SNAPSHOT;
  const lists: [string, readonly string[], readonly string[]][] = [
    ['Machine profiles', was.profiles, after.profiles],
    ['Browser origins', was.browser.origins, after.browser.origins],
    ['Signed callers', signedCallerLines(was), signedCallerLines(after)],
  ];
  return [
    ...INSTRUCTION_SLOTS.filter((slot) => slotText(was, slot) !== slotText(after, slot)).map((slot) => INSTRUCTION_SLOT_LABEL[slot]),
    ...lists.filter(([, a, b]) => a.length !== b.length || a.some((item) => !b.includes(item))).map(([label]) => label),
    ...(JSON.stringify(was.terminal ?? null) === JSON.stringify(after.terminal ?? null) ? [] : ['Command environment']),
  ];
}

/** Values that look like a credential; every member reads the Instructions. */
const SECRET_VALUE = /-----BEGIN [A-Z ]*PRIVATE KEY-----|sk_(?:live|test)_[A-Za-z0-9]{8,}|sk-[A-Za-z0-9_-]{20,}|figd_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/u;

/** The first value in `text` that looks like a credential (`SECRET_VALUE`): its 1-based line and its first 12
 * characters; null when there is none. Personal agent preferences refuse such text. */
export function credentialLooking(text: string): { line: number; excerpt: string } | null {
  const leaked = SECRET_VALUE.exec(text);
  return leaked ? { line: text.slice(0, leaked.index).split('\n').length, excerpt: leaked[0].slice(0, 12) } : null;
}

/** Why `snapshot` can't be saved or proposed over `current`, or null: Base must have text and start with a heading, no
 * section may hold a secret value (named by section and line), and something must change. */
export function snapshotError(snapshot: EnvironmentSnapshot, current: EnvironmentSnapshot | null): string | null {
  const text = snapshot.instructions;
  if (!text.trim()) return 'Write the instructions: agents read them before every turn.';
  if (!text.trimStart().startsWith('# ')) return 'Start with a heading, like “# How to work on this project”.';
  for (const slot of INSTRUCTION_SLOTS) {
    const leaked = credentialLooking(slotText(snapshot, slot));
    if (leaked) return `${slot === 'base' ? 'Line' : `${INSTRUCTION_SLOT_LABEL[slot]} section, line`} ${leaked.line} looks like a secret value (${leaked.excerpt}…). Every member reads the instructions: name the secret (like DATABASE_URL) and let its rule deliver it.`;
  }
  if (current && revisionDiff(current, snapshot).length === 0) return 'Nothing changed yet.';
  return null;
}
