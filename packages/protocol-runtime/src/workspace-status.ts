import { z } from 'zod';
import { WorkspaceStatusSummarySchema } from '@gitspace/protocol-workspace';
import { RuntimeCacheObservationSchema, RuntimeKeptFilesSchema, RuntimeMachineIdSchema, RuntimeOnlyHereFilesSchema, RuntimeWaitingFilesSchema, RuntimeWorkspaceHomeSchema, type RuntimeAttachment } from './base.js';

/** A machine's copy of the workspace that fails to sync, so the two differ until it works again. `since`: when it began
 * failing. `direction`: `sending`, the machine's changes do not reach the cloud; `receiving`, the cloud's do not reach
 * the machine; null when the machine's release does not say. `message`: the machine's own words. */
export const RuntimeOutOfStepSchema = z.object({ since: z.iso.datetime(), direction: z.enum(['sending', 'receiving']).nullable(), message: z.string() });
export type RuntimeOutOfStep = z.infer<typeof RuntimeOutOfStepSchema>;
/** One machine's, as the account directory lists it beside a workspace. */
export const RuntimeMachineOutOfStepSchema = RuntimeOutOfStepSchema.extend({ machineId: z.string().min(1) });
/** Why an attachment is out of step, from the failure its machine reports; null while it syncs, or once detached. A
 * failure of its setup or of making the checkout is not one: there is no synced copy to differ yet. */
export function attachmentOutOfStep({ state, failure }: Pick<RuntimeAttachment, 'state' | 'failure'>): RuntimeOutOfStep | null {
  if (state === 'detached' || failure === null || (failure.operation !== 'sync' && failure.operation !== 'publish')) return null;
  const direction = failure.since === undefined ? null : failure.operation === 'publish' ? 'sending' : 'receiving';
  return { since: failure.since ?? failure.at, direction, message: failure.message };
}

/** The one status summary of a workspace. UI, agent and CLI all read it; nothing else derives status. */
export const RuntimeWorkspaceStatusSchema = z.object({
  /** What every surface shows for this workspace: agents from live tasks, plus machine and sync state below. */
  summary: WorkspaceStatusSummarySchema,
  cloud: z.object({ version: z.string().nullable(), conflicts: z.array(z.string()) }),
  machines: z.array(z.object({
    machineId: RuntimeMachineIdSchema, attachmentId: z.string().min(1), generation: z.number().int().nonnegative(),
    online: z.boolean(),
    /** Online, checkout exists and sync is running. */
    ready: z.boolean(),
    setup: RuntimeCacheObservationSchema.shape.setup,
    sync: z.object({
      lastSyncAt: z.iso.datetime().nullable(),
      /** Local changes the machine has not sent; `null` until it reports them. */
      unsent: z.number().int().nonnegative().nullable(),
      /** The cloud has changes the machine has not applied yet. */
      unapplied: z.boolean(),
      problem: z.string().nullable(),
      outOfStep: RuntimeOutOfStepSchema.nullable().default(null),
      conflicts: z.array(z.string()),
    }),
    kept: RuntimeKeptFilesSchema.nullable().default(null),
    waiting: RuntimeWaitingFilesSchema.nullable().default(null),
    home: RuntimeWorkspaceHomeSchema.nullable().default(null),
    onlyHere: RuntimeOnlyHereFilesSchema.nullable().default(null),
  })),
});
export type RuntimeWorkspaceStatus = z.infer<typeof RuntimeWorkspaceStatusSchema>;
