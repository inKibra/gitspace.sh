import { z } from 'zod';
import { RuntimeGitCheckpointSchema } from './git-checkpoint.js';

/** One repository's state in a workspace. `branch` and `head` are the checkpoint's `branch` and `headCommit`; `path` is
 * the repository's mount path, copied from the workspace's repository list. */
export const WorkspaceRepositoryStateSchema = z.object({
  path: z.string().min(1),
  branch: z.string().min(1),
  head: z.string().nullable(),
  checkpoint: RuntimeGitCheckpointSchema,
});
export type WorkspaceRepositoryState = z.infer<typeof WorkspaceRepositoryStateSchema>;

/** A workspace's state across its repositories, keyed by `repoId`. `version` increases by one on every accepted change
 * of any repository's checkpoint; a workspace with no stored state is version 0. */
export const WorkspaceStateSchema = z.object({
  version: z.number().int().nonnegative(),
  repositories: z.record(z.string(), WorkspaceRepositoryStateSchema),
});
export type WorkspaceState = z.infer<typeof WorkspaceStateSchema>;

/** What a pinned run, check or journal phase records of the workspace state: its version and every repository's entry
 * at that version, conflicts included, so the pin reads without the state history. */
export const WorkspaceStatePinSchema = z.object({
  stateVersion: WorkspaceStateSchema.shape.version,
  repositories: WorkspaceStateSchema.shape.repositories,
});
export type WorkspaceStatePin = z.infer<typeof WorkspaceStatePinSchema>;
