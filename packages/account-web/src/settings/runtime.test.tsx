// @vitest-environment happy-dom
import { act } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { RuntimeSettingValue } from '@gitspace/protocol';
import type { RuntimeSettingView } from '../SettingsPage.js';
import { button, line, press, settle, type, usePageTests } from './page-test-kit.js';
import { RuntimePage } from './runtime.js';

const setting = (path: string, label: string, kind: RuntimeSettingView['kind'], value: RuntimeSettingValue, extra: Partial<RuntimeSettingView> = {}): RuntimeSettingView => ({ path, label, tab: 'runtime', description: null, kind, valueJson: JSON.stringify(value), options: [], credential: false, ...extra });
const items = [setting('modelRoles', 'Profile model roles', 'record', {}), setting('providers.custom', 'Profile provider control', 'boolean', true), setting('compaction.enabled', 'Automatic compaction', 'boolean', true), setting('compaction.reserveTokens', 'Reserved tokens', 'number', 16000), setting('retry.maxRetries', 'Tries', 'number', 3)];
const onSet = vi.fn<(path: string, value: RuntimeSettingValue) => Promise<void>>();
const { show } = usePageTests('/settings?page=runtime');
beforeEach(() => { onSet.mockReset().mockResolvedValue(undefined); });
const open = (runtimeSettings: readonly RuntimeSettingView[] = items) => show(<RuntimePage heading={{ kicker: 'Team', title: 'Runtime' }} runtimeSettings={runtimeSettings} runtimeGeneration={7} runtimeSync={{ status: 'synced', message: null }} onSetRuntimeSetting={onSet} />);
const field = (label: string) => [...document.body.querySelectorAll('label')].find((entry) => entry.lastElementChild?.textContent === label)?.parentElement?.querySelector('input');
async function enter(label: string, value: string) {
  await type(field(label), value);
  await act(() => { field(label)?.closest('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await settle();
}

it('shows what every agent shares, and nothing an inference profile owns', async () => {
  await open();
  expect(document.body.textContent).toContain('Automatic compaction');
  expect(document.body.textContent).toContain('generation 7');
  expect(document.body.textContent).not.toContain('Profile model roles');
  expect(document.body.textContent).not.toContain('Profile provider control');
});

it('saves a number once it is entered, empty as the runtime’s own default, and undoes over what is saved then', async () => {
  await open();
  await enter('Tries', 'many');
  expect(onSet).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('Type a whole number');
  await enter('Tries', '5');
  expect(onSet).toHaveBeenLastCalledWith('retry.maxRetries', 5);
  expect(line()).toContain('Tries is saved.');
  await press(button('Undo'));
  expect(onSet).toHaveBeenLastCalledWith('retry.maxRetries', 3);
  await enter('Reserved tokens', '');
  expect(onSet).toHaveBeenLastCalledWith('compaction.reserveTokens', null);
});

it('keeps a refused number in its field with the reason, and saves nothing', async () => {
  onSet.mockRejectedValue(new Error('Tries go from 0 to 10'));
  await open();
  await enter('Tries', '50');
  expect(field('Tries')?.value).toBe('50');
  expect(document.body.textContent).toContain('Tries go from 0 to 10');
});
