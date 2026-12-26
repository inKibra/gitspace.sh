import { describe, expect, it } from 'vitest';
import { matchesModelQuery, modelOptions } from './ModelCombobox.js';

describe('model search', () => {
  const names: Readonly<Record<string, string>> = { 'amazon-bedrock': 'Amazon Bedrock', 'chatgpt-subscription': 'ChatGPT subscription' };
  const [sonnet, astra] = modelOptions([
    { provider: 'amazon-bedrock', id: 'us.anthropic.claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
    { provider: 'chatgpt-subscription', id: 'gpt-6-astra', name: 'GPT-6-Astra' },
  ], (id) => names[id] ?? id);

  it('names each model with its provider', () => {
    expect([sonnet?.label, astra?.label]).toEqual(['Claude Sonnet 4.5 · Amazon Bedrock', 'GPT-6-Astra · ChatGPT subscription']);
  });

  it('requires every word to match across name, id and provider, in any case', () => {
    expect(matchesModelQuery(sonnet!, 'BEDROCK sonnet')).toBe(true);
    expect(matchesModelQuery(sonnet!, 'us.anthropic')).toBe(true);
    expect(matchesModelQuery(astra!, 'bedrock astra')).toBe(false);
    expect(matchesModelQuery(astra!, '  chatgpt   astra ')).toBe(true);
  });
});
