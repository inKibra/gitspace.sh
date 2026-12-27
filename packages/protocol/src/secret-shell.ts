// The cleared shell (TEAMS-DESIGN §12), which GitSpace calls an unlock: a person unlocks secrets of a project from a
// signed-in GitSpace browser with their passkey, for a time within each secret's rule. Until it ends, agent commands of
// turns whose every word is theirs get those secrets in their environment, redacted from the output, in each workspace
// of the project while they hold it. End now, the end of its minutes, and their leaving the project end it; letting go
// of a workspace does not, since only its holder's commands get them. Only a person unlocks: a bot has no passkey, and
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
/** `open`: unlocks `names` in `projectId` for `minutes`, asked in its workspace `workspaceId` and confirmed with a
 * `secret.shell.open` step-up (`secretShellStepUp`). `drop`: ends one of the person's own unlocks there now. */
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

/** The step-up an open spends: it names the project, the minutes and the secrets (sorted), so a confirmation opens only
 * what the person saw. */
export function secretShellStepUp(open: Pick<SecretShellOpen, 'projectId' | 'names' | 'minutes'>): StepUpAction {
  return { purpose: 'secret.shell.open', targets: [open.projectId, String(open.minutes), [...open.names].sort().join(',')] };
}

/** What the API answers: the ids of the unlocks an open opened, one per secret; whether a drop ended one. */
export const SecretShellAnswerSchema = z.union([z.strictObject({ opened: z.array(z.string()) }), z.strictObject({ dropped: z.boolean() })]);
export type SecretShellAnswer = z.infer<typeof SecretShellAnswerSchema>;
