// Pending confirmations (TEAMS-DESIGN §8): a step-up procedure (`PROCEDURE_STEP_UP`) called by an MCP or API client
// does not run. The account keeps the call as a pending confirmation for the client's person and refuses it with
// `STEP_UP_CONFIRM` and the confirmation's link. The person opens `/confirm/<id>` in a signed-in GitSpace browser, sees
// the change in full, and confirms it with their passkey (`confirm.action`); the account then runs the call once, as
// that person via the client. The client's same call, sent again, reads what it answered.
import { z } from 'zod';

/** How long a confirmation waits for its person; one confirm, then it is spent. */
export const CONFIRMATION_TTL_MS = 10 * 60_000;
/** A confirmation's id: 32 random bytes, base64url. Its link carries only this. */
export const CONFIRMATION_ID = /^[A-Za-z0-9_-]{43}$/u;
/** The confirmation page: `/confirm/<id>` on the account's origin. */
export const CONFIRM_PAGE = /^\/confirm\/([A-Za-z0-9_-]{43})$/u;
/** The page's API: device-signed POSTs from a signed-in GitSpace browser (`ConfirmationPageRequestSchema`). */
export const CONFIRM_API_PATH = '/api/confirm';
/** The refusal a client's step-up call gets: the error's `confirmation` (`ConfirmationRequiredSchema`) names the link. */
export const STEP_UP_CONFIRM = 'STEP_UP_CONFIRM';

/** The page for confirmation `id` on the account at `accountUrl`. */
export function confirmationUrl(accountUrl: string, id: string): string {
  return new URL(`/confirm/${id}`, accountUrl).href;
}

const ConfirmationIdSchema = z.string().regex(CONFIRMATION_ID);
/** What the page asks: the confirmation (`view`), to run it (`confirm`, with a `confirm.action` step-up naming it, and
 * `invite` signed by the confirming browser when confirming `invites.create` or `invites.resend`), or to drop it (`cancel`). */
export const ConfirmationPageRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('view'), id: ConfirmationIdSchema }),
  z.strictObject({ op: z.literal('confirm'), id: ConfirmationIdSchema, invite: z.string().min(1).optional() }),
  z.strictObject({ op: z.literal('cancel'), id: ConfirmationIdSchema }),
]);
export type ConfirmationPageRequest = z.infer<typeof ConfirmationPageRequestSchema>;

/** `open`: it waits for its person. `running`: confirmed, and the change is running (or stopped before it answered).
 * `done`: the change ran. `failed`: it ran and was refused or failed (`outcome` says why). `cancelled`: its person
 * dropped it. `expired`: nobody confirmed it in time. */
export const ConfirmationStateSchema = z.enum(['open', 'running', 'done', 'failed', 'cancelled', 'expired']);
export type ConfirmationState = z.infer<typeof ConfirmationStateSchema>;

/** A confirmation as its person's page shows it: the procedure, the change in words, the call's input in full (JSON),
 * the client that asked, when it was asked and until when it waits, its state and, once it ran, why it failed. */
export const ConfirmationViewSchema = z.strictObject({
  id: ConfirmationIdSchema,
  procedure: z.string(),
  change: z.string(),
  input: z.string(),
  client: z.string(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  state: ConfirmationStateSchema,
  outcome: z.string().nullable(),
});
export type ConfirmationView = z.infer<typeof ConfirmationViewSchema>;

/** A `STEP_UP_CONFIRM` refusal's `confirmation`: the link its person opens, the change, and until when it waits. */
export const ConfirmationRequiredSchema = z.strictObject({
  id: ConfirmationIdSchema,
  url: z.url(),
  change: z.string(),
  expiresAt: z.iso.datetime(),
});
export type ConfirmationRequired = z.infer<typeof ConfirmationRequiredSchema>;
