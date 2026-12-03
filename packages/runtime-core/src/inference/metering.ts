/**
 * What a GitSpace attempt holds on the platform's credit ledger before it is sent, and what it is charged as it ended
 * (map slice A2). GitSpace rows carry the marked-up price (`gitspace.ts`); the hold is C0's over the catalog's unmarked
 * price, and a charge is the row's marked-up cost.
 */
import type { Context } from '@earendil-works/pi-ai';
import { estimateContextTokens, estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { GITSPACE_MARKUP, chatReservationMicros, usdToMicros, type CreditSettleRequest, type CreditUsage } from '@gitspace/protocol/credits';

/** A model row's price, USD per million tokens. */
type RowPrice = { id: string; cost: { input: number; output: number } };
/** Characters per output token when output is estimated from the text received, as pi's estimate counts. */
const CHARACTERS_PER_TOKEN = 3.5;

/** The input tokens a request is estimated to send: its messages, system prompt and tools. */
export function estimatedInputTokens(context: Context): number {
  return estimateContextTokens(context.messages).tokens + estimateTextTokens(context.systemPrompt ?? '') + (context.tools?.length ? estimateTextTokens(JSON.stringify(context.tools)) : 0);
}

/** The hold for one request on a GitSpace row: C0's chat hold over the row's unmarked catalog price. */
export function holdMicros(model: RowPrice, inputTokens: number, maxTokens: number): number {
  return chatReservationMicros({ cost: { input: model.cost.input / GITSPACE_MARKUP, output: model.cost.output / GITSPACE_MARKUP } }, inputTokens, maxTokens);
}

/** pi's usage report of an attempt, as far as a charge reads it. */
export type ReportedUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: { total: number } };

/**
 * The settle of a GitSpace attempt that ended: `done` when it finished, with pi's `usage` when it reported any.
 * - usage reported: its marked-up cost;
 * - none reported, output received: the input estimate and `outputCharacters` as tokens, at the row's marked-up rates;
 * - none reported, no output: nothing.
 * Anything but a finished attempt with reported usage is `partial`. `gatewayLogId` names the Gateway's log of it.
 */
export function settlement(input: { id: string; model: RowPrice; done: boolean; usage: ReportedUsage | undefined; inputTokens: number; outputCharacters: number; gatewayLogId: string | null }): CreditSettleRequest {
  const { usage } = input;
  const reported = usage !== undefined && usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0;
  const tokens = (count: number) => Math.max(0, Math.round(count));
  let charged: CreditUsage;
  let debitMicros: number;
  if (reported) {
    charged = { input: tokens(usage.input), output: tokens(usage.output), cacheRead: tokens(usage.cacheRead), cacheWrite: tokens(usage.cacheWrite) };
    debitMicros = usdToMicros(usage.cost.total);
  } else if (input.outputCharacters > 0) {
    charged = { input: tokens(input.inputTokens), output: Math.ceil(input.outputCharacters / CHARACTERS_PER_TOKEN), cacheRead: 0, cacheWrite: 0 };
    debitMicros = usdToMicros((charged.input * input.model.cost.input + charged.output * input.model.cost.output) / 1_000_000);
  } else {
    charged = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    debitMicros = 0;
  }
  return { id: input.id, model: input.model.id, debitMicros, usage: charged, gatewayLogId: input.gatewayLogId, partial: !input.done || !reported };
}
