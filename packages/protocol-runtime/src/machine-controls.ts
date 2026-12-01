import { z } from 'zod';
import { RuntimeIdentitySchema, RuntimeProjectIdSchema, RuntimeWorkspaceIdSchema, RuntimeMachineIdSchema, RuntimeCacheObservationSchema, RuntimeAttachmentFailureSchema } from './base.js';
import { RuntimeExecutionObservationSchema } from './scheduling.js';

export const RuntimeAttachmentLeaseSchema = RuntimeIdentitySchema.extend({ attachmentId: z.string().min(1), generation: z.number().int().nonnegative(), machineId: RuntimeMachineIdSchema });
/** `failure: null` clears the recorded failure; omitting it keeps it. */
export const RuntimeHeartbeatInputSchema = RuntimeAttachmentLeaseSchema.extend({ executionObservation: RuntimeExecutionObservationSchema, cache: RuntimeCacheObservationSchema.optional(), browserCapabilities: z.array(z.enum(['browser', 'browser_control', 'browser.headless', 'browser.relay'])).max(4).optional(), failure: RuntimeAttachmentFailureSchema.nullable().optional() });
export type RuntimeHeartbeatInput = z.infer<typeof RuntimeHeartbeatInputSchema>;
export const RuntimeDetachInputSchema = RuntimeAttachmentLeaseSchema;
/** `repository` is a workspace repository or `project-<projectId>`, which only the open base space
 * holder may lease, to seed the imported base branch; never with workspace or attachment identity. Only the names
 * `workspace-<workspaceId>` and `project-<projectId>` say whose they are: any other (an extra repository's
 * `repo-<digest>`) is leased only with its `workspaceId`. */
export const RuntimeRepositoryCredentialsInputSchema = z.object({
  projectId: RuntimeProjectIdSchema, workspaceId: RuntimeWorkspaceIdSchema.optional(), repository: z.string().min(1).optional(),
  machineId: RuntimeMachineIdSchema.optional(), attachmentId: z.string().min(1).optional(), generation: z.number().int().nonnegative().optional(),
  scope: z.enum(['read', 'write']),
}).refine(input => input.workspaceId !== undefined || input.repository !== undefined, 'Repository identity is required')
  .refine(input => input.workspaceId !== undefined || input.repository === undefined || input.repository.startsWith('workspace-') || input.repository.startsWith('project-'),
    'Only a workspace-<id> or project-<id> repository name says whose it is: a lease of any other repository names its workspace')
  .refine(input => !input.repository?.startsWith('project-')
    || (input.repository === `project-${input.projectId}` && input.workspaceId === undefined && input.attachmentId === undefined), 'A project repository lease names only its own project');
export type RuntimeRepositoryCredentialsInput = z.infer<typeof RuntimeRepositoryCredentialsInputSchema>;
export const RuntimeRepositoryCredentialsSchema = z.object({ remote: z.url(), plaintext: z.string().min(1), expiresAt: z.iso.datetime() });
/** A checkout's origin access (`runtime.repository.originAccess`): `repoId` names the workspace repository whose origin
 * is meant; absent, the workspace's first (what machines from before several repositories send). */
export const RuntimeOriginAccessInputSchema = RuntimeAttachmentLeaseSchema.extend({ repoId: z.string().min(1).optional() });
/** A token for one of the checkout's GitHub origins. Git's credential protocol does not say whether it fetches or
 * pushes, so a ready checkout asks for `write` and any other for `read`. Without `attemptId` it is the App's
 * installation token for a covered origin. With `attemptId` (a dispatch of this checkout's with `github` set) it is the
 * dispatch's person's token (`GitHubAttemptToken`): `repository` (`owner/name`) names the origin when git named it,
 * else `repoId` or the first repository's. */
export const RuntimeGitHubTokenInputSchema = RuntimeOriginAccessInputSchema.extend({ access: z.enum(['read', 'write']), attemptId: z.string().min(1).optional(), repository: z.string().min(3).max(141).optional() });
/** The values of a dispatch's cleared shells (`runtime.dispatch.secrets`): the dispatch this checkout was sent as
 * `attemptId`. The answer (`RuntimeDispatchSecretsSchema`) maps each secret's name to its value. */
export const RuntimeDispatchSecretsInputSchema = RuntimeAttachmentLeaseSchema.extend({ attemptId: z.string().min(1) });
export const RuntimeDispatchSecretsSchema = z.record(z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u), z.string());
