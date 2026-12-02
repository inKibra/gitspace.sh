import { z } from 'zod';

/**
 * GitSpace credits: chat models the platform pays for through AI Gateway Unified Billing, metered per account by the
 * platform's credit ledger. Pure: the markup, the period windows, the hold size, the ledger's wire shapes and the
 * refusal sentences. Money is integer micro-dollars (1 USD = 1_000_000 micros).
 */

/** The provider id of the GitSpace credits credential and its model rows. */
export const GITSPACE_PROVIDER = 'gitspace';
/** Price multiplier over the gateway's pass-through rates; covers Unified Billing's 5% purchase fee. */
export const GITSPACE_MARKUP = 1.1;
/** Output tokens a hold reserves at most, whatever the request's `maxTokens`. */
export const HOLD_OUTPUT_TOKENS_MAX = 32_768;

const MICROS_PER_USD = 1_000_000;

/** A pi model row's price, in USD per million tokens, marked up. Floating point, as pi's catalog prices are. */
export function markedUp(usdPerMillion: number): number {
  return usdPerMillion * GITSPACE_MARKUP;
}

/**
 * The marked-up charge for an unmarked USD cost, in micros, rounded up to the next whole micro. The cost is first
 * rounded to whole nano-dollars so float noise (0.1 × 1.1 = 0.11000000000000001) never adds a micro.
 */
export function markedUpMicros(costUsd: number): number {
  return Math.max(0, Math.ceil(Math.round(costUsd * 1e9) * 11 / 10_000));
}

/** An already marked-up USD charge (a GitSpace row's `usage.cost.total`) in micros, rounded to the nearest micro. */
export function usdToMicros(usd: number): number {
  return Math.max(0, Math.round(usd * MICROS_PER_USD));
}

export type CreditPeriod = 'day' | 'week' | 'month';
export type PeriodBounds = { start: string; end: string };

/**
 * The UTC window holding `now`: a day starts 00:00 UTC, a week Monday 00:00 UTC, a month the 1st 00:00 UTC.
 * `end` is exclusive and is the next window's `start`. Both are ISO timestamps.
 */
export function periodBounds(now: Date | number, period: CreditPeriod): PeriodBounds {
  const at = new Date(now);
  const year = at.getUTCFullYear();
  const month = at.getUTCMonth();
  const day = at.getUTCDate();
  if (period === 'month') return { start: new Date(Date.UTC(year, month, 1)).toISOString(), end: new Date(Date.UTC(year, month + 1, 1)).toISOString() };
  if (period === 'day') return { start: new Date(Date.UTC(year, month, day)).toISOString(), end: new Date(Date.UTC(year, month, day + 1)).toISOString() };
  const sinceMonday = (at.getUTCDay() + 6) % 7;
  return { start: new Date(Date.UTC(year, month, day - sinceMonday)).toISOString(), end: new Date(Date.UTC(year, month, day - sinceMonday + 7)).toISOString() };
}

/** The unmarked catalog price of a model, USD per million tokens (pi's `model.cost`). */
export type CreditModelPrice = { cost: { input: number; output: number } };

/**
 * The hold for one chat request: every estimated input token at the input rate, plus output up to
 * `min(maxTokens, 32k)` at the output rate, marked up, rounded up to the micro. Takes the catalog's unmarked price.
 */
export function chatReservationMicros(model: CreditModelPrice, inputTokens: number, maxTokens: number): number {
  const output = Math.min(Math.max(0, maxTokens), HOLD_OUTPUT_TOKENS_MAX);
  const usd = (Math.max(0, inputTokens) * model.cost.input + output * model.cost.output) / 1_000_000;
  return markedUpMicros(usd);
}

const micros = z.number().int().nonnegative();
const signedMicros = z.number().int();
const isoTime = z.iso.datetime();

/** What `/state` says about credits: `null` or absent when the platform offers none. */
export const CreditsOfferSchema = z.object({ gateway: z.string().min(1).max(64) });
export type CreditsOffer = z.infer<typeof CreditsOfferSchema>;

export const CreditServiceSchema = z.enum(['chat', 'search', 'dictation', 'images']);
export type CreditService = z.infer<typeof CreditServiceSchema>;
export const CreditCapWindowSchema = z.enum(['chat-day', 'week', 'month']);
export type CreditCapWindow = z.infer<typeof CreditCapWindowSchema>;

/** Why a request may not spend credits. The ledger answers the first four; the tenant decides the last two. */
export const CreditRefusalSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('insufficient'), availableMicros: signedMicros, neededMicros: micros }),
  z.object({ kind: z.literal('cap'), window: CreditCapWindowSchema, capMicros: micros }),
  z.object({ kind: z.literal('quarantined'), reason: z.string().max(500) }),
  z.object({ kind: z.literal('unconfigured') }),
  z.object({ kind: z.literal('unreachable') }),
  z.object({ kind: z.literal('not-offered') }),
]);
export type CreditRefusal = z.infer<typeof CreditRefusalSchema>;

const ledgerId = z.string().min(1).max(200);
const modelId = z.string().min(1).max(200);

/** `POST /credits/reserve`. `id` is the attempt's ledger id; the hold and its settle share it. */
export const CreditReserveRequestSchema = z.object({
  id: ledgerId,
  model: modelId,
  service: CreditServiceSchema,
  workspaceId: z.string().min(1).max(200).nullable(),
  amountMicros: micros,
}).strict();
export type CreditReserveRequest = z.infer<typeof CreditReserveRequestSchema>;

export const CreditReserveAnswerSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), id: ledgerId, expiresAt: isoTime }),
  z.object({ ok: z.literal(false), refusal: CreditRefusalSchema }),
]);
export type CreditReserveAnswer = z.infer<typeof CreditReserveAnswerSchema>;

export const CreditUsageSchema = z.object({ input: micros, output: micros, cacheRead: micros, cacheWrite: micros }).strict();
export type CreditUsage = z.infer<typeof CreditUsageSchema>;

/** `POST /credits/settle`. Idempotent by `id`; `partial` marks an estimate or a stream that ended early. */
export const CreditSettleRequestSchema = z.object({
  id: ledgerId,
  model: modelId,
  debitMicros: micros,
  usage: CreditUsageSchema,
  gatewayLogId: z.string().min(1).max(200).nullable(),
  partial: z.boolean(),
}).strict();
export type CreditSettleRequest = z.infer<typeof CreditSettleRequestSchema>;

/** `balanceMicros` may be negative: a settle can debit more than its hold. `duplicate` is true for a repeated id. */
export const CreditSettleAnswerSchema = z.object({ ok: z.literal(true), id: ledgerId, balanceMicros: signedMicros, duplicate: z.boolean() });
export type CreditSettleAnswer = z.infer<typeof CreditSettleAnswerSchema>;

/** `GET /credits`: the account, its allowance, its caps and 30 days of spend. */
export const CreditsViewSchema = z.object({
  account: z.object({
    status: z.enum(['active', 'quarantined']),
    balanceMicros: signedMicros,
    reservedMicros: micros,
    quarantineReason: z.string().max(500).nullable(),
  }).nullable(),
  allowance: z.object({ amountMicros: micros, period: z.enum(['week', 'month']), leftMicros: micros, endsAt: isoTime }).nullable(),
  caps: z.array(z.object({ window: CreditCapWindowSchema, capMicros: micros, usedMicros: micros, resetsAt: isoTime })),
  spend: z.array(z.object({ service: CreditServiceSchema, model: modelId.nullable(), micros })),
  since: isoTime,
});
export type CreditsView = z.infer<typeof CreditsViewSchema>;

/** Dollars to the cent. `up` rounds a needed amount up and a left amount down, so neither overstates. */
function dollars(amount: number, up: boolean): string {
  const cents = up ? Math.ceil(amount / 10_000) : Math.floor(Math.max(0, amount) / 10_000);
  return `$${(cents / 100).toFixed(2)}`;
}

/** The sentence shown as the request's error. Its words avoid pi's retry list and the account-rotation list. */
export function creditRefusalSentence(refusal: CreditRefusal): string {
  switch (refusal.kind) {
    case 'insufficient':
      return `GitSpace credits are used up for now: ${dollars(refusal.availableMicros, false)} left, and this request needs up to ${dollars(refusal.neededMicros, true)}. Ask the GitSpace operator for more, or choose a model from another provider.`;
    case 'cap':
      if (refusal.window === 'chat-day') return `This account reached today's cap for chat on GitSpace credits (${dollars(refusal.capMicros, false)}). It resets at 00:00 UTC; until then choose a model from another provider.`;
      if (refusal.window === 'week') return `This account reached its weekly cap on GitSpace credits (${dollars(refusal.capMicros, false)}). It resets Monday 00:00 UTC.`;
      return `This account reached its monthly cap on GitSpace credits (${dollars(refusal.capMicros, false)}). It resets on the 1st, 00:00 UTC.`;
    case 'quarantined':
      return `GitSpace credits are paused for this account: ${refusal.reason.replace(/[.\s]+$/u, '')}.`;
    case 'unconfigured':
      return 'This account has no GitSpace credits yet. Ask the GitSpace operator for some.';
    case 'unreachable':
      return 'GitSpace credits could not be checked just now; send the message again in a minute.';
    case 'not-offered':
      return "GitSpace's models aren't offered here: this install's platform keeps no GitSpace credits. Connect a provider under Inference → Providers.";
  }
}
