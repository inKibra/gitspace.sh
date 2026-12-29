import { expect, it } from 'bun:test';
import { runtimeSettingsView, withRuntimeDefaults } from '../src/user-settings.js';

it('fills what a team left unset with GitSpace\'s defaults, each setting by itself', () => {
  expect(withRuntimeDefaults({})).toEqual({ steeringMode: 'all', followUpMode: 'all', retry: { maxRetries: 5, baseDelayMs: 3_000 } });
  // A team that set only how often keeps our wait, and one that turned retries off keeps that.
  expect(withRuntimeDefaults({ retry: { maxRetries: 2 }, steeringMode: 'one-at-a-time' })).toEqual({ steeringMode: 'one-at-a-time', followUpMode: 'all', retry: { maxRetries: 2, baseDelayMs: 3_000 } });
  expect(withRuntimeDefaults({ retry: { enabled: false } }).retry?.enabled).toBe(false);
});

it('shows each setting\'s own value and our default, also of a nested one', () => {
  const rows = new Map(runtimeSettingsView({ retry: { baseDelayMs: 500 } }).map((row) => [row.path, row]));
  expect(rows.get('retry.baseDelayMs')).toMatchObject({ value: 500, defaultJson: '3000' });
  expect(rows.get('retry.maxRetries')).toMatchObject({ value: null, defaultJson: '5' });
  expect(rows.get('compaction.reserveTokens')?.defaultJson).toBeUndefined();
});
