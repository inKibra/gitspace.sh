// A project's Environment (docs/ENVIRONMENT-DESIGN.md): numbered revisions, each a whole snapshot of the Instructions,
// the machine profiles the project's work needs, the browser origins it declares and the command environment. A saved
// revision is current when no saved revision has a higher number; a proposal names the saved revision it was made
// against and is re-applied to the current one when approved. Pure: the worker stores with it and the web renders it.
import { z } from 'zod';
import { BrowserOriginPatternSchema, BundleTerminalSectionSchema } from '@gitspace/protocol-environment';

/** The Instructions' size limit, the instruction loader's. */
export const INSTRUCTIONS_MAX_BYTES = 256 * 1024;

export const EnvironmentSnapshotSchema = z.object({
  /** "How to work on this project": markdown agents read. */
  instructions: z.string().refine((text) => new TextEncoder().encode(text).byteLength <= INSTRUCTIONS_MAX_BYTES, { message: 'Instructions are at most 256 KiB' }),
  /** Machine profile library ids. */
  profiles: z.array(z.string().min(1).max(128)).max(64),
  browser: z.object({ origins: z.array(BrowserOriginPatternSchema).max(256) }).strict(),
  terminal: BundleTerminalSectionSchema.optional(),
}).strict();
export type EnvironmentSnapshot = z.infer<typeof EnvironmentSnapshotSchema>;

/** What a machine reads for agent commands, hub terminals and services (`project.environment.revision`): the current
 * saved revision's number and its `terminal`, whose `path` entries are relative to the workspace root. */
export const EnvironmentRevisionTerminalSchema = z.object({ n: z.number().int().positive(), terminal: BundleTerminalSectionSchema.nullable() }).strict();
export type EnvironmentRevisionTerminal = z.infer<typeof EnvironmentRevisionTerminalSchema>;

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

/** Re-applies `proposal`'s change against `base` to `current`. Each run of changed Instructions lines is found in
 * `current` by the lines it removes (a pure addition by the unchanged line before it); the profiles and origins it adds
 * and removes apply to `current`'s lists; a changed `terminal` replaces `current`'s when `current` kept `base`'s. Null
 * when a run's lines are no longer in `current`, or both changed `terminal`. */
export function rebase(base: EnvironmentSnapshot, proposal: EnvironmentSnapshot, current: EnvironmentSnapshot): EnvironmentSnapshot | null {
  const hunks: Array<{ anchor: string | null; removed: string[]; added: string[] }> = [];
  let anchor: string | null = null;
  let open: { anchor: string | null; removed: string[]; added: string[] } | null = null;
  for (const line of diffLines(base.instructions.split('\n'), proposal.instructions.split('\n'))) {
    const text = line.slice(2);
    if (line.startsWith('  ')) { open = null; anchor = text; continue; }
    if (!open) { open = { anchor, removed: [], added: [] }; hunks.push(open); }
    if (line.startsWith('- ')) open.removed.push(text); else open.added.push(text);
  }
  const lines = current.instructions.split('\n');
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
  const terminalOf = (snapshot: EnvironmentSnapshot) => JSON.stringify(snapshot.terminal ?? null);
  const proposalTerminal = terminalOf(proposal) !== terminalOf(base);
  if (proposalTerminal && terminalOf(current) !== terminalOf(base) && terminalOf(current) !== terminalOf(proposal)) return null;
  const terminal = proposalTerminal ? proposal.terminal : current.terminal;
  return {
    instructions: lines.join('\n'),
    profiles: reapplyList(base.profiles, proposal.profiles, current.profiles),
    browser: { origins: reapplyList(base.browser.origins, proposal.browser.origins, current.browser.origins) },
    ...(terminal === undefined ? {} : { terminal }),
  };
}

/** The empty snapshot a proposal made before any saved revision is re-applied from. */
export const EMPTY_ENVIRONMENT_SNAPSHOT: EnvironmentSnapshot = { instructions: '', profiles: [], browser: { origins: [] } };

/** True when a revision was saved after the proposal was made, so approving it re-applies its change. */
export function proposalStale(proposal: Pick<EnvironmentRevision, 'baseN'>, currentN: number | null): boolean {
  return proposal.baseN !== currentN;
}

/** What `after` changes against `before`: the Instructions' lines, then the machine profiles and browser origins added
 * and removed, then the command environment when it changed. `profileName` names a library id. */
export function revisionDiff(before: EnvironmentSnapshot | undefined, after: EnvironmentSnapshot, profileName: (id: string) => string = (id) => id): readonly string[] {
  const text = before ? lineDiff(before.instructions.split('\n'), after.instructions.split('\n')) : after.instructions.split('\n').map((line) => `+ ${line}`);
  const listed = (label: string, was: readonly string[], now: readonly string[], name: (id: string) => string) => [
    ...now.filter((id) => !was.includes(id)).map((id) => `+ ${label}: ${name(id)}`),
    ...was.filter((id) => !now.includes(id)).map((id) => `- ${label}: ${name(id)}`),
  ];
  const terminal = JSON.stringify(before?.terminal ?? null) === JSON.stringify(after.terminal ?? null) ? []
    : [...(before?.terminal ? [`- Command environment: ${JSON.stringify(before.terminal)}`] : []), ...(after.terminal ? [`+ Command environment: ${JSON.stringify(after.terminal)}`] : [])];
  const rest = [
    ...listed('Machine profile', before?.profiles ?? [], after.profiles, profileName),
    ...listed('Browser origin', before?.browser.origins ?? [], after.browser.origins, (origin) => origin),
    ...terminal,
  ];
  return text.some((line) => !line.startsWith('  ')) ? [...text, ...rest] : rest;
}

/** Values that look like a credential; every member reads the Instructions. */
const SECRET_VALUE = /-----BEGIN [A-Z ]*PRIVATE KEY-----|sk_(?:live|test)_[A-Za-z0-9]{8,}|sk-[A-Za-z0-9_-]{20,}|figd_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/u;

/** Why `snapshot` can't be saved or proposed over `current`, or null: the Instructions must have text, start with a
 * heading and hold no secret value (named by line), and something must change. */
export function snapshotError(snapshot: EnvironmentSnapshot, current: EnvironmentSnapshot | null): string | null {
  const text = snapshot.instructions;
  if (!text.trim()) return 'Write the instructions: agents read them before every turn.';
  if (!text.trimStart().startsWith('# ')) return 'Start with a heading, like “# How to work on this project”.';
  const leaked = SECRET_VALUE.exec(text);
  if (leaked) return `Line ${text.slice(0, leaked.index).split('\n').length} looks like a secret value (${leaked[0].slice(0, 12)}…). Every member reads the instructions: name the secret (like DATABASE_URL) and let its rule deliver it.`;
  if (current && revisionDiff(current, snapshot).length === 0) return 'Nothing changed yet.';
  return null;
}
