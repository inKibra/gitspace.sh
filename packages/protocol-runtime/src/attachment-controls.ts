import { z } from 'zod';
import { GitLfsRestoredSchema } from '@gitspace/protocol-workspace';
import { RuntimeAttachmentSchema, RuntimeAttachResultSchema, RuntimeIdentitySchema, RuntimeMachineIdSchema } from './base.js';
import { RuntimeGitCheckpointSchema } from './workspace-controls.js';

const commit = z.string().regex(/^[0-9a-f]{40}$/u);
export const RuntimeAttachmentSourceSchema = z.object({ ref: z.union([commit, z.string().regex(/^refs\/[A-Za-z0-9._/-]+$/u).refine(ref => !ref.includes('..'))]), commit, requiresFiltersOrSubmodules: z.boolean(), checkpoint: RuntimeGitCheckpointSchema.optional() });
/** One of a workspace's repositories and its folder in the workspace (`@gitspace/protocol/workspace-repositories`). */
export const WorkspaceRepositorySchema = z.object({ repoId: z.string().min(1).max(160), path: z.string().min(1).max(1_024) });
export const RuntimeCacheAttachmentRequestInputSchema = RuntimeIdentitySchema.extend({ machineId: RuntimeMachineIdSchema });
export const RuntimeAttachmentDetachRequestInputSchema = RuntimeIdentitySchema.extend({
  machineId: RuntimeMachineIdSchema, attachmentId: z.string().min(1), generation: z.number().int().nonnegative(),
});
export const RuntimeAssignmentsInputSchema = z.object({ machineId: RuntimeMachineIdSchema, workspace: RuntimeIdentitySchema.optional() });
/** Where a machine checks out one of the workspace's repositories from: its Artifacts repository (`remote`), the
 * repository's checkpoint (`checkpoint`, whose `checkpointRef` is `ref`) and its origin URL (`origin`). */
export const RuntimeRepositoryCheckoutSchema = RuntimeAttachmentSourceSchema.extend({ repoId: WorkspaceRepositorySchema.shape.repoId, remote: z.url(), origin: z.string().nullable(), checkpoint: RuntimeGitCheckpointSchema });
export const RuntimeAssignmentSchema = z.object({
  grant: RuntimeAttachResultSchema,
  /** `repositories`: the workspace's repositories; absent from releases before it was sent, and ignored by machines
   * before it was read. `checkouts`: one per repository, in the list's order, sent only for a workspace whose layout
   * needs `repositories`; the other fields describe the first repository, which is all a machine before it reads. */
  source: RuntimeAttachmentSourceSchema.extend({ remote: z.url().optional(), origin: z.string().nullable(), repositories: z.array(WorkspaceRepositorySchema).max(64).optional(), checkouts: z.array(RuntimeRepositoryCheckoutSchema).max(64).optional() }).nullable(),
  checkpoint: RuntimeGitCheckpointSchema.nullable().default(null),
});
export type RuntimeRepositoryCheckout = z.infer<typeof RuntimeRepositoryCheckoutSchema>;
/** `unavailable` names workspaces whose assignments could not be read; a machine keeps its local attachments there. */
export const RuntimeAssignmentsResultSchema = z.object({ assignments: z.array(RuntimeAssignmentSchema), unavailable: z.array(z.string()).default([]) });
/** Checkouts a machine still holds on disk for attachments the cloud released. */
export const RuntimeRetiredCheckoutsInputSchema = z.object({ machineId: RuntimeMachineIdSchema, checkouts: z.array(RuntimeIdentitySchema).max(1000) });
/** The workspaces among them that are archived or deleted, or whose project is: their checkouts are no longer needed. */
export const RuntimeRetiredCheckoutsResultSchema = z.object({ retired: z.array(z.string()) });
export const RuntimeAttachmentReadyInputSchema = RuntimeIdentitySchema.extend({
  machineId: RuntimeMachineIdSchema, attachmentId: z.string().min(1), generation: z.number().int().nonnegative(),
  commit, prerequisitesComplete: z.literal(true), capabilities: z.array(z.string()),
  lfsRestored: z.array(GitLfsRestoredSchema).optional(),
});
export const RuntimeAttachmentReadyResultSchema = z.object({ attachment: RuntimeAttachmentSchema });
export type RuntimeAttachmentSource = z.infer<typeof RuntimeAttachmentSourceSchema>;
export type RuntimeAttachmentReadyInput = z.infer<typeof RuntimeAttachmentReadyInputSchema>;
