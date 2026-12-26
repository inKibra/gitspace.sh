// @vitest-environment happy-dom
import { IDBFactory } from 'fake-indexeddb';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deviceBindingSchema } from '@gitspace/protocol';
import { JOIN_REFUSALS, type JoinAnswer } from '@gitspace/protocol/people-contract';
import { z } from 'zod';
import { loadDevice, loadJoiningDevice, type BrowserDevice } from './device.js';
import { refusalText, TeamDoorPage } from './TeamDoorPage.js';
import type * as Passkeys from './passkeys.js';

const helpers = vi.hoisted(() => ({ passkeysSupported: vi.fn(() => true), preparePasskeySignIn: vi.fn(), preparePasskeyEnrollment: vi.fn(), revoke: vi.fn() }));
vi.mock('./passkeys.js', async (importOriginal) => ({
  ...await importOriginal<typeof Passkeys>(),
  passkeysSupported: helpers.passkeysSupported, preparePasskeySignIn: helpers.preparePasskeySignIn, preparePasskeyEnrollment: helpers.preparePasskeyEnrollment,
}));
vi.mock('./rpc-client.js', () => ({ rpcClient: { devices: { revoke: helpers.revoke } }, stepUpRpcClient: vi.fn() }));

const START = { url: 'https://github.com/login/oauth/authorize?state=s', inviteId: '00000000-0000-4000-8000-00000000a001', userId: `u-${'a'.repeat(32)}`, enrollUrl: 'https://crumb.gitspace.sh/v1/devices/enroll' };
const IN: JoinAnswer = { status: 'in', name: 'Mina Sato', projects: [
  { projectId: 'p-1', project: 'Riverbend Bakery', role: 'Contributor', allowed: ['phase.plan', 'phase.code'] }, { projectId: 'p-2', project: 'Storefront', role: 'Viewer', allowed: ['chatter.post'] },
] };
const refused = (reason: (typeof JOIN_REFUSALS)[number], login: string | null = 'minasato'): JoinAnswer => ({ status: 'refused', reason, login, organization: 'crumbco', owners: ['Maya', 'Theo'] });

let container: HTMLDivElement;
let root: Root;
let finishes: JoinAnswer[];
let bound: string[];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('indexedDB', new IDBFactory());
  helpers.passkeysSupported.mockReset().mockReturnValue(true);
  for (const mock of [helpers.preparePasskeySignIn, helpers.preparePasskeyEnrollment, helpers.revoke]) mock.mockReset();
  finishes = [];
  bound = [];
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/start')) return Response.json({ status: 'ok', value: START });
    const { binding } = z.object({ binding: deviceBindingSchema }).parse(JSON.parse(String(init?.body)));
    bound.push(binding.deviceId);
    return Response.json({ status: 'ok', value: finishes.shift() });
  }));
  vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const title = () => container.querySelector('h1')?.textContent;
const button = (text: string) => [...container.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === text);
async function click(text: string): Promise<void> {
  const target = button(text);
  if (!target) throw new Error(`No button “${text}” in: ${container.textContent}`);
  await act(async () => target.click());
}
async function render(returned: boolean, handlers: { onSignedIn?: (device: BrowserDevice) => void; onOther?: () => void } = {}): Promise<void> {
  await act(async () => root.render(<TeamDoorPage key={String(returned)} team="crumb" returned={returned} onSignedIn={handlers.onSignedIn ?? vi.fn()} onOther={handlers.onOther ?? vi.fn()} />));
}
/** To GitHub and back, where GitSpace answers `answers` in turn. */
async function comeBack(answers: JoinAnswer[], onSignedIn: (device: BrowserDevice) => void = vi.fn()): Promise<void> {
  finishes = [...answers];
  await render(false);
  await click('Continue with GitHub');
  await vi.waitFor(() => expect(window.location.assign).toHaveBeenCalledWith(START.url));
  await render(true, { onSignedIn });
  await vi.waitFor(() => expect(title()).not.toBe('Reading what GitHub says…'));
}

it('offers GitHub, an invitation and signing in, and goes to GitHub with a key kept for the way back', async () => {
  const onOther = vi.fn();
  await render(false, { onOther });
  expect(title()).toBe('Join crumb');
  await click('I have an invitation');
  expect(title()).toBe('Open your invitation');
  await click('Back');
  await click('Sign in');
  expect(onOther).toHaveBeenCalledOnce();
  await click('Continue with GitHub');
  await vi.waitFor(() => expect(window.location.assign).toHaveBeenCalledWith(START.url));
  expect(await loadJoiningDevice()).toMatchObject({ inviteId: START.inviteId });
  // The key is no sign-in yet.
  expect(await loadDevice()).toBeNull();
});

it('lets nobody start in a browser that can’t make the passkey they need', async () => {
  helpers.passkeysSupported.mockReturnValue(false);
  await render(false);
  expect(button('Continue with GitHub')).toBeUndefined();
  expect(container.textContent).toContain('this browser can’t make');
});

it('says what they got, makes the passkey, and goes in with it, ending the browser they came in with', async () => {
  const device: BrowserDevice = { deviceId: 'device-passkey', label: 'Browser', publicKey: '', keyPair: await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']).then((pair) => { if (!('privateKey' in pair)) throw new Error('no pair'); return pair; }), enrolledAt: 0, userId: START.userId, enrollUrl: START.enrollUrl, canDelegate: true };
  const create = vi.fn(async () => ({}));
  helpers.preparePasskeyEnrollment.mockResolvedValue({ stepUp: null, expiresAt: Date.now() + 120_000, create });
  helpers.preparePasskeySignIn.mockResolvedValue({ expiresAt: Date.now() + 120_000, signIn: vi.fn(async () => device) });
  helpers.revoke.mockResolvedValueOnce({ status: 'error', error: new Error('No answer') }).mockResolvedValue({ status: 'ok', value: {} });
  const onSignedIn = vi.fn();
  await comeBack([IN], onSignedIn);
  expect(title()).toBe('You’re in');
  expect(container.textContent).toContain('Riverbend BakeryYou can plan and build, but not ship.');
  expect(container.textContent).toContain('You can read everything and post in Chatter, but not start work.');
  const first = await loadDevice();
  expect(first?.deviceId).toBe(bound[0]);
  expect(await loadJoiningDevice()).toBeNull();
  await vi.waitFor(() => expect(button('Create passkey')?.disabled).toBe(false));
  await click('Create passkey');
  await vi.waitFor(() => expect(title()).toBe('You’re ready'));
  await vi.waitFor(() => expect(button('Open GitSpace')?.disabled).toBe(false));
  await click('Open GitSpace');
  await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
  expect(onSignedIn).not.toHaveBeenCalled();
  await click('Open GitSpace');
  await vi.waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(device));
  expect(helpers.revoke).toHaveBeenLastCalledWith({ deviceId: first?.deviceId });
});

it('asks again with the same key when GitHub did not answer, and keeps no key once refused', async () => {
  await comeBack([refused('unreachable'), refused('no-project')]);
  expect(title()).toBe('GitHub didn’t answer');
  await click('Try again');
  await vi.waitFor(() => expect(title()).toBe('No project is open to you yet'));
  expect(container.textContent).toContain('You’re in @crumbco');
  expect(container.textContent).toContain('Ask Maya or Theo');
  expect(bound[1]).toBe(bound[0]);
  expect(await loadJoiningDevice()).toBeNull();
  expect(await loadDevice()).toBeNull();
  await click('Use another GitHub account');
  await vi.waitFor(() => expect(window.location.assign).toHaveBeenCalledTimes(2));
});

it('sends somebody on the team to their passkey, and a browser that did not start to the start', async () => {
  helpers.preparePasskeySignIn.mockResolvedValue({ expiresAt: Date.now() + 120_000, signIn: vi.fn() });
  await comeBack([refused('member')]);
  expect(title()).toBe('You’re on the team already');
  expect(button('Sign in with a passkey')).toBeDefined();
  expect(button('I have an invitation')).toBeUndefined();
  vi.stubGlobal('indexedDB', new IDBFactory());
  await act(async () => root.unmount());
  root = createRoot(container);
  await render(true);
  await vi.waitFor(() => expect(title()).toBe('That took too long'));
  expect(button('Continue with GitHub')).toBeDefined();
});

it('says each refusal in its own words', () => {
  const titles = JOIN_REFUSALS.map((reason) => { const answer = refused(reason); if (answer.status !== 'refused') throw new Error('refused'); return refusalText(answer).title; });
  expect(new Set(titles).size).toBe(JOIN_REFUSALS.length);
});
