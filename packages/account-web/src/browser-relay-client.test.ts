import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// What the relay answers the page's next request with.
const relay = vi.hoisted(() => ({ answer: null as unknown }));
vi.mock('./device.js', () => ({ createDeviceSignedFetch: () => async () => Response.json(relay.answer) }));
vi.mock('./device-session.js', () => ({ currentDevice: async () => ({ userId: 'user-a' }), deviceRejected: () => {} }));

const status = { pairings: [], cloudWorkspaces: 0, teamManager: false };

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('window', { location: { origin: 'https://crumbco.gitspace.test' } });
});
afterEach(() => { vi.unstubAllGlobals(); });

it('reads an answer its bundle knows, and asks for no reload', async () => {
  const [{ accountBrowserStatus }, { appUpdate }] = await Promise.all([import('./browser-relay-client.js'), import('./app-update.js')]);
  relay.answer = { status: 'ok', value: status };
  expect(await accountBrowserStatus()).toEqual(status);
  expect(appUpdate.current().unreadable).toBe(false);
});

it('takes an answer with a field its bundle does not know as a newer release: it asks for a reload instead of showing the parser\'s error', async () => {
  const [{ accountBrowserStatus }, { appUpdate }] = await Promise.all([import('./browser-relay-client.js'), import('./app-update.js')]);
  const heard = vi.fn();
  appUpdate.subscribe(heard);
  relay.answer = { status: 'ok', value: { ...status, addedLater: true } };
  await expect(accountBrowserStatus()).rejects.toThrow('GitSpace was updated since this page loaded. Reload to see your Chromes.');
  expect(appUpdate.current().unreadable).toBe(true);
  expect(heard).toHaveBeenCalledTimes(1);
  // The notice is raised once, however many answers fail after it.
  await expect(accountBrowserStatus()).rejects.toThrow('Reload');
  expect(heard).toHaveBeenCalledTimes(1);
});
