// Machine profiles (docs/ENVIRONMENT-DESIGN.md §4): the team's library of what a machine must have for a kind of work,
// each a numbered series of versions of checks, a setup script and a teardown script. A project's current saved
// Environment revision names the profiles its work needs. A version's checks and setup become lifecycle executions
// here, for the cloud and every machine alike, so their hashes are the same everywhere; a machine runs them only while
// the version is approved for it (`machine-profile-approvals.ts`).
import { z } from 'zod';
import { credentialMaterial, executionHash, type LifecycleExecution, type LifecycleRun } from './schema.js';

/** Library ids: lowercase words joined by hyphens, as a tool's `on: { profile }` names them. */
export const MachineProfileIdSchema = z.string().min(1).max(64).regex(/^[a-z][a-z0-9-]*$/u, 'A profile id is lowercase letters, digits and hyphens, starting with a letter');
const noCredential = (text: string) => !credentialMaterial.test(text);
const plain = { message: 'Profiles hold no secret values; setup and checks get no secrets either' };
export const ProfileCheckSchema = z.object({
  label: z.string().trim().min(1).max(80),
  /** Exits 0 when the machine has what the check names. */
  command: z.string().trim().min(1).max(4_096).refine(noCredential, plain),
  /** How to install it, shown when the check fails. */
  install: z.string().trim().max(512).refine(noCredential, plain),
}).strict();
export type ProfileCheck = z.infer<typeof ProfileCheckSchema>;
/** What a version runs: its checks, and the setup script that installs what they look for. Teardown is kept with the
 * profile; nothing runs it yet. */
export const MachineProfileContentSchema = z.object({
  checks: z.array(ProfileCheckSchema).min(1, 'A profile has at least one check').max(32),
  setup: z.string().max(65_536).refine(noCredential, plain),
  teardown: z.string().max(65_536).refine(noCredential, plain),
}).strict();
export type MachineProfileContent = z.infer<typeof MachineProfileContentSchema>;
const versionHashSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
export const MachineProfileVersionSchema = MachineProfileContentSchema.extend({
  n: z.number().int().positive(), hash: versionHashSchema, by: z.string(), at: z.number().int(), note: z.string().max(200),
}).strict();
export type MachineProfileVersion = z.infer<typeof MachineProfileVersionSchema>;
export const MachineProfileSchema = z.object({
  id: MachineProfileIdSchema, name: z.string().min(1).max(80), summary: z.string().max(200),
  /** For cloud machines: an image that already has everything; shown with the profile. */
  image: z.string().max(200).nullable(),
  createdBy: z.string(),
  /** Newest first: `versions[0]` is current. */
  versions: z.array(MachineProfileVersionSchema).min(1),
}).strict();
export type MachineProfile = z.infer<typeof MachineProfileSchema>;
/** A profile on one machine, from the last checks run there: `ready` (every check of version `versionHash` passed),
 * `missing` (the labels of the checks that failed) or `running`. Readiness of an older version is cleared. */
export const MachineProfileReadinessSchema = z.object({
  machineId: z.string().min(1), profileId: MachineProfileIdSchema, versionHash: versionHashSchema,
  state: z.enum(['ready', 'missing', 'running']), missing: z.array(z.string()), checkedAt: z.number().int(),
}).strict();
export type MachineProfileReadiness = z.infer<typeof MachineProfileReadinessSchema>;
/** A new profile (`id` absent) or a new version of profile `id`, refused when its current version is no longer
 * `expected`. Content equal to the current version's changes only the name, summary and image. */
export const MachineProfileWriteSchema = MachineProfileContentSchema.extend({
  id: MachineProfileIdSchema.optional(), expected: z.number().int().positive().optional(),
  name: z.string().trim().min(1).max(80), summary: z.string().trim().max(200), image: z.string().trim().max(200).nullable(), note: z.string().trim().max(200),
}).strict();
export type MachineProfileWrite = z.infer<typeof MachineProfileWriteSchema>;
/** A save by an Owner or Admin, which also approves the version for team machines: `hash` is `machineProfileHash` of
 * its content, which their passkey confirms. */
export const MachineProfileSaveSchema = MachineProfileWriteSchema.extend({ hash: versionHashSchema }).strict();
export type MachineProfileSave = z.infer<typeof MachineProfileSaveSchema>;
/** A profile's current version as a machine runs it (`project.environment.profiles`). */
export const ProjectMachineProfileSchema = MachineProfileContentSchema.extend({ id: MachineProfileIdSchema, name: z.string(), hash: versionHashSchema }).strict();
export type ProjectMachineProfile = z.infer<typeof ProjectMachineProfileSchema>;
/** The profiles of the project's current saved revision; null while it has none and `.gitspace/bundle.json` says. */
export const ProjectMachineProfilesSchema = z.array(ProjectMachineProfileSchema).nullable();

/** Lifecycle execution ids of a profile start with this. */
export const PROFILE_EXECUTION_PREFIX = 'profile:';

/** The hash of a version's content: equal content, equal hash. */
export async function machineProfileHash(content: MachineProfileContent): Promise<string> {
  const canonical = JSON.stringify({ checks: content.checks.map(({ label, command, install }) => ({ label, command, install })), setup: content.setup, teardown: content.teardown });
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical)));
  return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** A profile version's checks (`kind: 'check'`) and its setup (`kind: 'script'`, phase `machine/prepare`; none when
 * empty). Their hashes are `executionHash`'s, so a hash approved on one machine approves the same content anywhere. */
export async function deriveProfileExecutions(profile: Pick<ProjectMachineProfile, 'id' | 'name' | 'checks' | 'setup'>): Promise<LifecycleExecution[]> {
  const checks = await Promise.all(profile.checks.map(async (check, index): Promise<LifecycleExecution> => ({
    id: `${PROFILE_EXECUTION_PREFIX}${profile.id}:check:${index}`, kind: 'check', label: `${profile.name}: ${check.label}`, command: check.command,
    hash: await executionHash({ kind: 'check', command: check.command }), phase: null, fileName: null, content: check.command,
  })));
  if (!profile.setup.trim()) return checks;
  return [...checks, {
    id: `${PROFILE_EXECUTION_PREFIX}${profile.id}:setup`, kind: 'script', label: `${profile.name} setup`, command: `gitspace-profile-${profile.id}-setup`,
    hash: await executionHash({ kind: 'script', command: profile.setup }), phase: 'machine/prepare', fileName: null, content: profile.setup,
  }];
}

/** The executions a workspace runs: with no revision (`profiles` null) the repository's; with one, its profiles' checks
 * and setup in place of the repository's checks and `machine/prepare` scripts, and the repository's other phases. */
export async function applyMachineProfiles(executions: readonly LifecycleExecution[], profiles: readonly ProjectMachineProfile[] | null): Promise<LifecycleExecution[]> {
  if (profiles === null) return [...executions];
  const kept = executions.filter((execution) => execution.kind !== 'check' && execution.phase !== 'machine/prepare');
  return [...(await Promise.all(profiles.map(deriveProfileExecutions))).flat(), ...kept];
}

/** What a checks run says of each profile whose current checks it ran (every check's hash among the run's): `running`
 * while it runs; after, `ready` when every check exited 0, else `missing` with the failed checks' labels. A run that
 * ended without running its checks (cancelled, interrupted, timed out) says nothing. */
export async function profileReadinessOfRun(run: Pick<LifecycleRun, 'phase' | 'status' | 'executionHashes' | 'results'>, profiles: readonly ProjectMachineProfile[]): Promise<Omit<MachineProfileReadiness, 'machineId' | 'checkedAt'>[]> {
  if (run.phase !== 'checks') return [];
  const active = run.status === 'accepted' || run.status === 'running' || run.status === 'cancelling';
  if (!active && run.status !== 'succeeded' && run.status !== 'failed') return [];
  const entries: Omit<MachineProfileReadiness, 'machineId' | 'checkedAt'>[] = [];
  for (const profile of profiles) {
    const checks = (await deriveProfileExecutions(profile)).filter((execution) => execution.kind === 'check');
    if (!checks.every((check) => run.executionHashes.includes(check.hash))) continue;
    if (active) { entries.push({ profileId: profile.id, versionHash: profile.hash, state: 'running', missing: [] }); continue; }
    const missing = profile.checks.filter((_, index) => run.results.find((result) => result.id === checks[index]!.id)?.exitCode !== 0).map((check) => check.label);
    entries.push({ profileId: profile.id, versionHash: profile.hash, state: missing.length ? 'missing' : 'ready', missing });
  }
  return entries;
}
