import { z } from 'zod';
import { RuntimeIdentitySchema, RuntimeProjectIdSchema, RuntimeWorkspaceIdSchema, RuntimeMachineIdSchema, RuntimeCacheObservationSchema, RuntimeAttachmentFailureSchema } from './base.js';
import { RuntimeExecutionObservationSchema } from './scheduling.js';
import { RuntimeScriptPromptLinkSchema } from './secure-input.js';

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
/** A checkout asks (`runtime.history.missing`) which commits of its branch's history (`head`, in repository `repoId`) the
 * cloud lacks, so that what the branch changed can't be told. None is the usual answer. */
export const RuntimeHistoryMissingInputSchema = z.object({ projectId: RuntimeProjectIdSchema, workspaceId: RuntimeWorkspaceIdSchema, repoId: z.string().min(1), head: z.string().regex(/^[0-9a-f]{40}$/u) });
export const RuntimeHistoryMissingSchema = z.object({ missing: z.array(z.string().regex(/^[0-9a-f]{40}$/u)).max(1_000) });
/** A checkout's origin access (`runtime.repository.originAccess`): `repoId` names the workspace repository whose origin
 * is meant; absent, the workspace's first (what machines from before several repositories send). */
export const RuntimeOriginAccessInputSchema = RuntimeAttachmentLeaseSchema.extend({ repoId: z.string().min(1).optional() });
/** A token for one of the checkout's GitHub origins. Git's credential protocol does not say whether it fetches or
 * pushes, so a ready checkout asks for `write` and any other for `read`. Without `attemptId` it is the App's
 * installation token for a covered origin, or, on a team machine, a holder's own token for an uncovered one
 * (`holderPush`): the person git runs for when they hold the workspace, else its first holder. That person is
 * `deviceId`, the browser or client that opened the terminal git runs in, or `principalId`, who asked for the lifecycle
 * run or approved script run it runs in; neither for git nobody's process started. With `attemptId` (a dispatch of
 * this checkout's with `github` set) it is the dispatch's person's token (`GitHubAttemptToken`): `repository`
 * (`owner/name`) names the origin when git named it, else `repoId` or the first repository's. */
export const RuntimeGitHubTokenInputSchema = RuntimeOriginAccessInputSchema.extend({
  access: z.enum(['read', 'write']), attemptId: z.string().min(1).optional(), repository: z.string().min(3).max(141).optional(),
  deviceId: z.string().min(1).max(256).optional(), principalId: z.string().min(1).max(256).optional(),
});
/** The values of a dispatch's cleared shells (`runtime.dispatch.secrets`), or of an approved script run's secrets
 * (`runtime.script.secrets`, a `script` dispatch): the dispatch this checkout was sent as `attemptId`. The answer
 * (`RuntimeDispatchSecretsSchema`) maps each secret's name to its value. */
export const RuntimeDispatchSecretsInputSchema = RuntimeAttachmentLeaseSchema.extend({ attemptId: z.string().min(1) });
export const RuntimeDispatchSecretsSchema = z.record(z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u), z.string());
/** What a terminal's person has unlocked (`runtime.terminal.secrets`), for one that device `deviceId` opens or opened on
 * this checkout: whether they hold the workspace, and by variable the values that reach a command of theirs here. */
export const RuntimeTerminalSecretsInputSchema = RuntimeAttachmentLeaseSchema.extend({ deviceId: z.string().min(1).max(256) });
export const RuntimeTerminalSecretsSchema = z.strictObject({ holds: z.boolean(), values: RuntimeDispatchSecretsSchema });
export type RuntimeTerminalSecrets = z.infer<typeof RuntimeTerminalSecretsSchema>;
/** An approved script run's prompt (`runtime.script.prompt`, ENVIRONMENT-DESIGN §5), by the attempt its `script`
 * dispatch was sent as: step `step` of the run asks `name` (`ask`, with a link prompt's page and the `token` the
 * account's answer must carry back), or that step ended on the machine: nobody answered in time (`expired`) or a link
 * prompt's command finished (`done`). Answered with null. */
export const RuntimeScriptPromptInputSchema = z.discriminatedUnion('event', [
  RuntimeDispatchSecretsInputSchema.extend({
    event: z.literal('ask'), step: z.number().int().nonnegative(), name: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/u),
    link: RuntimeScriptPromptLinkSchema.nullable(), token: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  }).strict(),
  RuntimeDispatchSecretsInputSchema.extend({ event: z.enum(['expired', 'done']), step: z.number().int().nonnegative() }).strict(),
]);
export type RuntimeScriptPromptInput = z.infer<typeof RuntimeScriptPromptInputSchema>;
/** A login an approved script unlocks (`runtime.script.unlock`), by the attempt its `script` dispatch was sent as: the
 * `values` it piped into `gitspace unlock NAME`, by variable, and when the provider ends them. The account takes only the
 * variables the version declares, and answers whose it is now and until when. */
export const RuntimeScriptUnlockInputSchema = RuntimeDispatchSecretsInputSchema.extend({
  name: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u), values: z.record(z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u), z.string().min(1).max(65_536)), expiresAt: z.iso.datetime(),
}).strict();
export const RuntimeScriptUnlockedSchema = z.strictObject({ person: z.string(), expiresAt: z.iso.datetime() });
export type RuntimeScriptUnlocked = z.infer<typeof RuntimeScriptUnlockedSchema>;
/** An answer to a run's prompt as the relay carries it to the machine's `/runtime/script-input`: the run and step, the
 * token the machine gave when it asked (which only the account holds), and the person's answer or why it was declined.
 * The machine hands an answer to the one process that asked, and drops a body whose token isn't the step's. */
export const RuntimeScriptInputSchema = z.strictObject({
  runId: z.string().min(1).max(64), step: z.number().int().nonnegative(), token: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  answer: z.union([z.strictObject({ value: z.string().min(1).max(4096) }), z.strictObject({ declined: z.string().min(1).max(500) })]),
});
export type RuntimeScriptInput = z.infer<typeof RuntimeScriptInputSchema>;
/** A call to an MCP server pinned to a machine, as the relay carries it to that machine's `/runtime/mcp`: only its id.
 * The machine claims the call by it (`runtime.mcp.call`, `RuntimeMcpHostCallInputSchema`) from the account, which
 * answers it once, to that machine, while the workspace waits on it. */
export const RuntimeMcpHostRequestSchema = RuntimeIdentitySchema.extend({ callId: z.string().min(1).max(128) }).strict();
export const RuntimeMcpHostCallInputSchema = RuntimeMcpHostRequestSchema.extend({ machineId: RuntimeMachineIdSchema }).strict();
/** A claimed call: the operation and its arguments, the person whose store holds the connection (`owner`: the account
 * id for the team's), the workspace it is for (null: the project space) and that workspace's handle holders, oldest
 * hold first, which a personal server's owner must be among. */
export const RuntimeMcpHostCallSchema = z.object({
  operation: z.enum(['discover', 'invoke']),
  args: z.object({ connectionId: z.string().min(1), name: z.string().min(1).optional(), arguments: z.record(z.string(), z.unknown()).optional() }).strict(),
  owner: z.string().min(1),
  workspaceId: RuntimeWorkspaceIdSchema.nullable(),
  holders: z.array(z.string().min(1)),
}).strict();
export type RuntimeMcpHostCall = z.infer<typeof RuntimeMcpHostCallSchema>;
/** What `/runtime/mcp` answers: the server's tools or result, redacted on the machine, or why the call failed. */
export const RuntimeMcpHostResultSchema = z.union([z.object({ value: z.json() }).strict(), z.object({ error: z.string() }).strict()]);
/** A test of a server not yet saved (`mcp.connections.test`), as the relay carries it to `/runtime/mcp/test`: only its
 * id, which the machine claims from the account once (`runtime.mcp.test`, `RuntimeMcpTestInputSchema`). */
export const RuntimeMcpTestRequestSchema = z.object({ callId: z.string().min(1).max(128) }).strict();
export const RuntimeMcpTestInputSchema = RuntimeMcpTestRequestSchema.extend({ machineId: RuntimeMachineIdSchema }).strict();
/** A claimed test: how the server starts, a command over stdio or a URL on the machine, with none of its secret
 * bindings, and how long its listing may take. It answers as `/runtime/mcp` does (`RuntimeMcpHostResultSchema`). */
export const RuntimeMcpTestCallSchema = z.object({
  start: z.union([
    z.object({ type: z.literal('stdio'), command: z.string().min(1), args: z.array(z.string()), cwd: z.string().nullable() }).strict(),
    z.object({ type: z.enum(['http', 'sse']), url: z.string().url() }).strict(),
  ]),
  timeoutMs: z.number().int().positive(),
}).strict();
export type RuntimeMcpTestCall = z.infer<typeof RuntimeMcpTestCallSchema>;
