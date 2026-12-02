import { describe, expect, test } from 'bun:test';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
import { classifyAuthFailure } from '../../runtime-core/src/inference/selection.js';
import {
  chatReservationMicros, CreditReserveAnswerSchema, CreditReserveRequestSchema, creditRefusalSentence, CreditSettleAnswerSchema,
  CreditSettleRequestSchema, CreditsOfferSchema, CreditsViewSchema, GITSPACE_PROVIDER, markedUp, markedUpMicros, periodBounds,
  usdToMicros, type CreditPeriod, type CreditRefusal,
} from '../src/credits.js';

describe('markup', () => {
  test.each([
    [0.1, 110_000],
    [1, 1_100_000],
    [0.000_001, 2], // 1.1 micros rounds up
    [0.000_01, 11],
    [0, 0],
    [0.123_456_7, 135_803], // 135_802.37 rounds up
  ])('%p USD is charged %p micros', (usd, charged) => {
    expect(markedUpMicros(usd)).toBe(charged);
  });
  test('row prices carry the markup', () => {
    expect(markedUp(4)).toBeCloseTo(4.4, 12);
  });
  test('a marked-up total converts to the nearest micro', () => {
    expect(usdToMicros(0.000_001_4)).toBe(1);
    expect(usdToMicros(0.11000000000000001)).toBe(110_000);
  });
});

describe('periodBounds', () => {
  // UTC+14: reading the local calendar here would move every edge by a day.
  process.env.TZ = 'Pacific/Kiritimati';
  const cases: Array<[string, CreditPeriod, string, string]> = [
    // Sunday 2026-01-04 belongs to the week that started Monday 2025-12-29, across the year end.
    ['2026-01-04T23:59:59.999Z', 'week', '2025-12-29T00:00:00.000Z', '2026-01-05T00:00:00.000Z'],
    ['2026-01-05T00:00:00.000Z', 'week', '2026-01-05T00:00:00.000Z', '2026-01-12T00:00:00.000Z'],
    ['2025-12-31T23:59:59.999Z', 'month', '2025-12-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'],
    ['2026-01-01T00:00:00.000Z', 'month', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'],
    ['2028-02-29T12:00:00.000Z', 'month', '2028-02-01T00:00:00.000Z', '2028-03-01T00:00:00.000Z'],
    ['2026-03-31T23:00:00.000Z', 'day', '2026-03-31T00:00:00.000Z', '2026-04-01T00:00:00.000Z'],
    // Local offsets are read as the UTC instant: Monday 00:30 in Berlin is still Sunday in UTC.
    ['2026-01-05T00:30:00+01:00', 'week', '2025-12-29T00:00:00.000Z', '2026-01-05T00:00:00.000Z'],
    // Sunday 20:00 in New York is Monday 01:00 UTC.
    ['2026-01-04T20:00:00-05:00', 'week', '2026-01-05T00:00:00.000Z', '2026-01-12T00:00:00.000Z'],
    ['2026-01-31T20:00:00-05:00', 'month', '2026-02-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'],
    ['2026-01-31T20:00:00-05:00', 'day', '2026-02-01T00:00:00.000Z', '2026-02-02T00:00:00.000Z'],
  ];
  test.each(cases)('%s %s', (now, period, start, end) => {
    expect(periodBounds(Date.parse(now), period)).toEqual({ start, end });
    expect(periodBounds(new Date(now), period)).toEqual({ start, end });
  });
});

describe('chatReservationMicros', () => {
  const opus = { cost: { input: 4, output: 20 } }; // claude-opus-5-5's catalog price, USD per million tokens
  test('a 200k context on claude-opus-5-5 holds at least its input × 1.10', () => {
    expect(chatReservationMicros(opus, 200_000, 128_000)).toBeGreaterThanOrEqual(880_000);
  });
  test('output is held up to 32k tokens, marked up', () => {
    // (200_000 × 4 + 32_768 × 20) / 1e6 = 1.45536 USD; × 1.1 = 1.600896
    expect(chatReservationMicros(opus, 200_000, 128_000)).toBe(1_600_896);
    // a smaller maxTokens holds less: (200_000 × 4 + 1_000 × 20) / 1e6 × 1.1 = 0.902
    expect(chatReservationMicros(opus, 200_000, 1_000)).toBe(902_000);
  });
});

describe('codecs', () => {
  const round = <T>(schema: { parse(value: unknown): T }, value: T) => expect(schema.parse(JSON.parse(JSON.stringify(value)))).toEqual(value);
  test('reserve, settle, view and offer round-trip through JSON', () => {
    round(CreditsOfferSchema, { gateway: 'test-gateway' });
    round(CreditReserveRequestSchema, { id: 'gitspace:ws-1:abc', model: 'claude-haiku-5-5', service: 'chat', workspaceId: 'ws-1', amountMicros: 902_000 });
    round(CreditReserveAnswerSchema, { ok: true, id: 'gitspace:ws-1:abc', expiresAt: '2026-01-05T00:10:00.000Z' });
    round(CreditReserveAnswerSchema, { ok: false, refusal: { kind: 'cap', window: 'chat-day', capMicros: 20_000_000 } });
    round(CreditSettleRequestSchema, { id: 'gitspace:ws-1:abc', model: 'claude-haiku-5-5', debitMicros: 1_234, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, gatewayLogId: null, partial: true });
    round(CreditSettleAnswerSchema, { ok: true, id: 'gitspace:ws-1:abc', balanceMicros: -500, duplicate: false });
    round(CreditsViewSchema, {
      account: { status: 'active', balanceMicros: 5_000_000, reservedMicros: 0, quarantineReason: null },
      allowance: { amountMicros: 5_000_000, period: 'month', leftMicros: 4_000_000, endsAt: '2026-02-01T00:00:00.000Z' },
      caps: [{ window: 'week', capMicros: 50_000_000, usedMicros: 1_000_000, resetsAt: '2026-01-12T00:00:00.000Z' }],
      spend: [{ service: 'chat', model: 'claude-haiku-5-5', micros: 1_000_000 }, { service: 'search', model: null, micros: 10 }],
      since: '2025-12-06T00:00:00.000Z',
    });
  });
  test('malformed answers are refused', () => {
    expect(CreditReserveRequestSchema.safeParse({ id: 'x', model: 'm', service: 'chat', workspaceId: null, amountMicros: 1.5 }).success).toBe(false);
    expect(CreditSettleRequestSchema.safeParse({ id: 'x', model: 'm', debitMicros: -1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, gatewayLogId: null, partial: false }).success).toBe(false);
    expect(CreditReserveAnswerSchema.safeParse({ ok: false, refusal: { kind: 'billing' } }).success).toBe(false);
    expect(GITSPACE_PROVIDER).toBe('gitspace');
  });
});

describe('refusal sentences', () => {
  const refusals: CreditRefusal[] = [
    { kind: 'insufficient', availableMicros: 420_000, neededMicros: 945_001 },
    { kind: 'cap', window: 'chat-day', capMicros: 20_000_000 },
    { kind: 'cap', window: 'week', capMicros: 50_000_000 },
    { kind: 'cap', window: 'month', capMicros: 150_000_000 },
    { kind: 'quarantined', reason: 'Unusual spend under review.' },
    { kind: 'unconfigured' },
    { kind: 'unreachable' },
    { kind: 'not-offered' },
  ];
  const failed = (errorMessage: string): AssistantMessage => ({
    role: 'assistant', content: [], api: 'anthropic-messages', provider: GITSPACE_PROVIDER, model: 'claude-haiku-5-5', stopReason: 'error', timestamp: 0, errorMessage,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  test.each(refusals)('%o is neither retried nor rotated', (refusal) => {
    const sentence = creditRefusalSentence(refusal);
    expect(isRetryableAssistantError(failed(sentence))).toBe(false);
    expect(classifyAuthFailure(sentence)).toBe('none');
  });
  test('amounts are shown in dollars, left rounded down and needed rounded up', () => {
    expect(creditRefusalSentence(refusals[0]!)).toBe('GitSpace credits are used up for now: $0.42 left, and this request needs up to $0.95. Ask the GitSpace operator for more, or choose a model from another provider.');
    expect(creditRefusalSentence({ kind: 'insufficient', availableMicros: -3_000_000, neededMicros: 10 })).toContain('$0.00 left');
    expect(creditRefusalSentence(refusals[1]!)).toBe("This account reached today's cap for chat on GitSpace credits ($20.00). It resets at 00:00 UTC; until then choose a model from another provider.");
    expect(creditRefusalSentence(refusals[2]!)).toContain('weekly cap on GitSpace credits ($50.00). It resets Monday 00:00 UTC.');
    expect(creditRefusalSentence(refusals[3]!)).toContain('($150.00). It resets on the 1st, 00:00 UTC.');
    expect(creditRefusalSentence(refusals[4]!)).toBe('GitSpace credits are paused for this account: Unusual spend under review.');
  });
});
