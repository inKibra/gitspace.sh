// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest';
import type { UserSettings } from '@gitspace/protocol';
import { DomainsPage } from './domains.js';
import { button, dialog, line, press, type, usePageTests } from './page-test-kit.js';

const session = vi.hoisted(() => {
  const state: { viewer: string; handle: string | null } = { viewer: 'maya', handle: null };
  return state;
});
vi.mock('../SynchronizationProvider.js', () => ({ useViewer: () => ({ principalId: session.viewer, accountRole: 'owner', owner: { principalId: 'maya', name: 'Maya' } }), useAccountHandle: () => session.handle }));

const settings: UserSettings = { version: 1, revision: 4, onboardingComplete: true, profile: { displayName: 'Maya', handle: null }, git: { authorName: '', authorEmail: '' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: '2026-11-30T00:00:00.000Z', updatedBy: 'browser' };
const onSave = vi.fn<(settings: UserSettings) => Promise<void>>();
const { show } = usePageTests('/settings?page=domains');
beforeEach(() => { onSave.mockReset().mockResolvedValue(undefined); session.viewer = 'maya'; session.handle = null; });
const open = () => show(<DomainsPage heading={{ kicker: 'Team', title: 'Domains' }} settings={settings} onSave={onSave} machines={[]} />);
const field = () => document.body.querySelector('input[placeholder="your-handle"]');

it('reserves the handle only after saying it is permanent, and keeps a refusal in the dialog', async () => {
  onSave.mockRejectedValueOnce(new Error('That handle is taken'));
  await open();
  await type(field(), 'Crumb!-');
  await press(button('Save changes'));
  expect(dialog()).toBeNull();
  expect(document.body.textContent).toContain('It starts and ends with a letter or digit.');
  await type(field(), 'crumb');
  // The addresses it makes show before it is reserved.
  expect(document.body.textContent).toContain('crumb.');
  await press(button('Save changes'));
  expect(onSave).not.toHaveBeenCalled();
  expect(dialog()?.textContent).toContain('You can’t change it later');
  await press(button('Reserve it'));
  expect(dialog()?.textContent).toContain('That handle is taken');
  await press(button('Reserve it'));
  expect(onSave).toHaveBeenLastCalledWith({ ...settings, profile: { ...settings.profile, handle: 'crumb' } });
  expect(line()).toContain('is the team’s address.');
});

it('gives anyone but the Owner nothing to reserve, and nobody anything to change once it is reserved', async () => {
  session.viewer = 'sam';
  await open();
  expect(field()).toBeNull();
  expect(button('Save changes')).toBeUndefined();
  expect(document.body.textContent).toContain('Maya reserves it.');
  session.viewer = 'maya';
  session.handle = 'crumb';
  await open();
  expect(field()).toBeNull();
  expect(button('Save changes')).toBeUndefined();
  expect(document.body.querySelector('[data-handle]')?.textContent).toMatch(/^crumb\./u);
});
