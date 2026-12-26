// A project home (#172): what a new workspace's home folder starts as on a machine whose commands are sandboxed. GitSpace
// makes it there by running one approved script in a sandbox of its own on the base branch; what that leaves in its home
// folder is copied for each new workspace of the project. Pure data: the account, the machine and the web share it.
import { z } from 'zod';
import type { ScriptManifest, ScriptScopeKind } from './approved-scripts.js';

/** The approved script that fills a project home: the project's own (scope `project`) by this name. */
export const PROJECT_HOME_SCRIPT = 'project-home';

/** Why a script named `project-home` can't fill a project home, or null: nobody is there to give it inputs or answer
 * it, it runs on every machine the project is used on, and only the project's own fills its home. */
export function projectHomeRefusal(script: { readonly scope: ScriptScopeKind; readonly manifest: Pick<ScriptManifest, 'inputs' | 'prompts' | 'profile'> }): string | null {
  const why = script.scope !== 'project' ? 'submit it with scope project'
    : script.manifest.inputs.length > 0 ? 'it can’t declare inputs'
    : script.manifest.prompts.length > 0 ? 'it can’t ask a person anything'
    : script.manifest.profile !== null ? 'it can’t name a machine profile'
    : null;
  return why === null ? null : `${PROJECT_HOME_SCRIPT} is the script GitSpace runs by itself to make the home folder this project’s new workspaces start with: ${why}`;
}

const id = z.string().min(1).max(160);
/** Each repository's base-branch commit, by the project's id for it. */
export const ProjectHomeCommitsSchema = z.record(z.string().min(1).max(64), z.string().regex(/^[0-9a-f]{40}$/u));

/** `project.home.get`: the version that fills the project's home now; null while none is approved, which also ends the
 * use of what earlier versions made. */
export const ProjectHomeScriptSchema = z.object({ scriptId: id, n: z.number().int().positive(), contentHash: z.string().min(1).max(80) }).strict();
export type ProjectHomeScript = z.infer<typeof ProjectHomeScriptSchema>;

/** `project.home.start`: what the machine's last run used; null for its first. */
export const ProjectHomeStartInputSchema = z.object({ projectId: id, last: z.object({ contentHash: z.string(), commits: ProjectHomeCommitsSchema }).strict().nullable() }).strict();
export type ProjectHomeStartInput = z.infer<typeof ProjectHomeStartInputSchema>;
/** One repository of the run's checkout: its folder there, the base branch's ref on `remote`, and a read token. */
export const ProjectHomeRepositorySchema = z.object({
  repoId: z.string().min(1).max(64), path: z.string().min(1), ref: z.string().min(1),
  remote: z.string().min(1), plaintext: z.string().min(1), expiresAt: z.string(),
}).strict();
export type ProjectHomeRepository = z.infer<typeof ProjectHomeRepositorySchema>;
/** `none`: no version is approved. `current`: the same version ran on the same commits. `refused`: the run was recorded
 * and can't start, `reason` saying why. `run`: the run is recorded, and the machine reports its end. */
export const ProjectHomeStartSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('none') }),
  z.object({ state: z.literal('current') }),
  z.object({ state: z.literal('refused'), reason: z.string() }),
  z.object({
    state: z.literal('run'), runId: id, script: ProjectHomeScriptSchema.extend({ body: z.string().min(1) }),
    secrets: z.record(z.string(), z.string()), repositories: z.array(ProjectHomeRepositorySchema).min(1),
  }),
]);
export type ProjectHomeStart = z.infer<typeof ProjectHomeStartSchema>;
export type ProjectHomeRun = Extract<ProjectHomeStart, { state: 'run' }>;

/** At most this many left-out files are named; `leftOutMore` counts the rest. */
export const PROJECT_HOME_LEFT_OUT_MAX = 20;
/** What a run made. `made`: the new project home's size, null when the run changed nothing (`error` says why).
 * `leftOut`: files not shared because they held a secret, or only their owner could read them in a run with secrets.
 * `output`: the end of what the script printed, its secrets redacted. */
export const ProjectHomeResultSchema = z.object({
  commits: ProjectHomeCommitsSchema,
  made: z.object({ bytes: z.number().int().nonnegative(), files: z.number().int().nonnegative() }).strict().nullable(),
  leftOut: z.array(z.string().max(1_024)).max(PROJECT_HOME_LEFT_OUT_MAX), leftOutMore: z.number().int().nonnegative(),
  error: z.string().max(2_000).nullable(),
  output: z.string().max(16_384),
}).strict();
export type ProjectHomeResult = z.infer<typeof ProjectHomeResultSchema>;
/** `project.home.finish`: how run `runId` ended; `exitCode` null when the script never finished. */
export const ProjectHomeFinishInputSchema = z.object({ projectId: id, runId: id, exitCode: z.number().int().nullable(), result: ProjectHomeResultSchema }).strict();
export type ProjectHomeFinishInput = z.infer<typeof ProjectHomeFinishInputSchema>;
