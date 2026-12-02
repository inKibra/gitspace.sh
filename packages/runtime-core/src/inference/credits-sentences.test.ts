import { expect, it } from 'vitest';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
import { creditRefusalSentence, GITSPACE_PROVIDER, type CreditRefusal } from '@gitspace/protocol/credits';
import { classifyAuthFailure } from './selection';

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

it.each(refusals)('the credits refusal %o is neither retried by pi nor rotated to another account', (refusal) => {
  const sentence = creditRefusalSentence(refusal);
  expect(isRetryableAssistantError(failed(sentence))).toBe(false);
  expect(classifyAuthFailure(sentence)).toBe('none');
});
