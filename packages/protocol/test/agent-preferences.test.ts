import { describe, expect, it } from 'bun:test';
import { AGENT_PREFERENCES_MAX_BYTES, agentPreferencesError } from '../src/user-settings.js';

describe('agent preferences text', () => {
  it('takes plain text and empty text', () => {
    expect(agentPreferencesError('Answer tersely.\nAsk before renaming files.')).toBeNull();
    expect(agentPreferencesError('')).toBeNull();
  });

  it('refuses a secret-looking value, naming its line', () => {
    const leaked = `Deploy with\nthe key ${['AKIA', 'Z'.repeat(16)].join('')}`;
    expect(agentPreferencesError(leaked)).toStartWith('Line 2 looks like a secret value (AKIAZZZZZZZZ…)');
  });

  it('counts bytes, not characters, against the limit', () => {
    expect(agentPreferencesError('a'.repeat(AGENT_PREFERENCES_MAX_BYTES))).toBeNull();
    // Each é is two bytes in UTF-8.
    expect(agentPreferencesError('é'.repeat(AGENT_PREFERENCES_MAX_BYTES / 2 + 1))).toBe('Agent preferences hold at most 4,096 bytes; this text has 4,098.');
  });
});
