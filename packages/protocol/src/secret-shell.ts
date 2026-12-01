// The cleared shell (TEAMS-DESIGN §12): a person who holds a workspace opens it from a signed-in GitSpace browser with
// their passkey, naming secrets whose rule delivers them in a shell and a duration within the rule's. Until it closes,
// agent commands of turns they start there get those secrets in their environment, redacted from the output. Drop, the
// end of its minutes, and their letting go of the workspace close it. Only a person opens one: a bot has no passkey, and
// an MCP client is not a browser.
import { z } from 'zod';
import type { StepUpAction } from './device-grant.js';
import { SHELL_MAX_MINUTES } from './secret-rules.js';

/** The workspace's Environment panel's API: device-signed POSTs from a signed-in GitSpace browser
 * (`SecretShellRequestSchema`). */
export const SECRET_SHELL_API_PATH = '/api/secret-shell';
/** The most secrets one open names. */
export const SECRET_SHELL_MAX_NAMES = 8;

const IdSchema = z.string().min(1).max(128);
/** `open`: a shell with `names` in `workspaceId` for `minutes`, confirmed with a `secret.shell.open` step-up
 * (`secretShellStepUp`). `drop`: closes one of the person's own shells there now. */
export const SecretShellRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('open'), projectId: IdSchema, workspaceId: IdSchema,
    names: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u)).min(1).max(SECRET_SHELL_MAX_NAMES),
    minutes: z.number().int().min(1).max(SHELL_MAX_MINUTES),
  }),
  z.strictObject({ op: z.literal('drop'), projectId: IdSchema, workspaceId: IdSchema, id: IdSchema }),
]);
export type SecretShellRequest = z.infer<typeof SecretShellRequestSchema>;
export type SecretShellOpen = Extract<SecretShellRequest, { op: 'open' }>;

/** The step-up an open spends: it names the workspace, the minutes and the secrets (sorted), so a confirmation opens only
 * what the person saw. */
export function secretShellStepUp(open: Pick<SecretShellOpen, 'workspaceId' | 'names' | 'minutes'>): StepUpAction {
  return { purpose: 'secret.shell.open', targets: [open.workspaceId, String(open.minutes), [...open.names].sort().join(',')] };
}

/** What the API answers: the ids of the shells an open opened, one per secret; whether a drop closed one. */
export const SecretShellAnswerSchema = z.union([z.strictObject({ opened: z.array(z.string()) }), z.strictObject({ dropped: z.boolean() })]);
export type SecretShellAnswer = z.infer<typeof SecretShellAnswerSchema>;
