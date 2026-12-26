// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AccountConnectPage, JoinTeamPage } from './AccountConnectPage.js';
import type { TeamInvitePreview } from './browser-enrollment.js';
import { DeviceEnrollmentError, type BrowserDevice } from './device.js';

const helpers = vi.hoisted(() => ({
  accountHandleFromUrl: vi.fn((): string | null => 'example'),
  passkeysSupported: vi.fn(() => true),
  preparePasskeySignIn: vi.fn(),
  preparePasskeyEnrollment: vi.fn(),
  teamInvitePreview: vi.fn(),
  enrollDevice: vi.fn(),
  setCurrentDevice: vi.fn(),
  revokeDevice: vi.fn(),
  DeviceEnrollmentError: class extends Error { constructor(readonly code: string, message: string) { super(message); } },
}));
vi.mock('./browser-enrollment.js', () => ({ accountHandleFromUrl: helpers.accountHandleFromUrl, teamInvitePreview: helpers.teamInvitePreview }));
vi.mock('./passkeys.js', () => ({
  passkeysSupported: helpers.passkeysSupported,
  preparePasskeySignIn: helpers.preparePasskeySignIn,
  preparePasskeyEnrollment: helpers.preparePasskeyEnrollment,
  requestStepUp: vi.fn(),
  PasskeyError: class extends Error { constructor(readonly code: string, message: string) { super(message); } },
}));
vi.mock('./device.js', () => ({ enrollDevice: helpers.enrollDevice, DeviceEnrollmentError: helpers.DeviceEnrollmentError }));
vi.mock('./device-session.js', () => ({ setCurrentDevice: helpers.setCurrentDevice }));
vi.mock('./rpc-client.js', () => ({ rpcClient: { devices: { revoke: helpers.revokeDevice } } }));

const keyPair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
if (!('privateKey' in keyPair)) throw new Error('Ed25519 generates a key pair');
const device: BrowserDevice = {
  deviceId: '00000000-0000-4000-8000-0000000000e1', label: 'Browser', publicKey: '', keyPair, enrolledAt: 0, userId: `u-${'a'.repeat(32)}`, enrollUrl: 'https://example.gitspace.sh', canDelegate: true,
};
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  helpers.accountHandleFromUrl.mockReset().mockReturnValue('example');
  helpers.passkeysSupported.mockReset().mockReturnValue(true);
  for (const mock of [helpers.preparePasskeySignIn, helpers.preparePasskeyEnrollment, helpers.teamInvitePreview, helpers.enrollDevice, helpers.setCurrentDevice, helpers.revokeDevice]) mock.mockReset();
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
async function settle() { await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; }); }
function button(text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find(candidate => candidate.textContent?.trim() === text);
}
async function render(onPasskeySignIn: (signedIn: BrowserDevice) => void) {
  await act(async () => root.render(<AccountConnectPage error={null} onRecover={vi.fn()} onEnroll={vi.fn()} onPasskeySignIn={onPasskeySignIn} />));
  await settle();
}

it('signs in with a passkey prepared on load, running it in the click, and hands the browser device on', async () => {
  const signIn = vi.fn(async () => device);
  helpers.preparePasskeySignIn.mockResolvedValue({ expiresAt: Date.now() + 120_000, signIn });
  const onPasskeySignIn = vi.fn();
  await render(onPasskeySignIn);
  expect(helpers.preparePasskeySignIn).toHaveBeenCalledWith(window.location.origin);
  expect(container.textContent).toContain('Sign in with a passkey you enrolled');
  act(() => {
    button('Sign in with a passkey')!.click();
    expect(signIn).toHaveBeenCalledTimes(1);
  });
  await settle();
  expect(onPasskeySignIn).toHaveBeenCalledWith(device);
});

it('a cancelled passkey says so and prepares a fresh sign-in', async () => {
  const signIn = vi.fn(async (): Promise<BrowserDevice> => { throw Object.assign(new Error('The passkey request was cancelled or timed out. Try again.'), { code: 'PASSKEY_CANCELLED' }); });
  helpers.preparePasskeySignIn.mockResolvedValue({ expiresAt: Date.now() + 120_000, signIn });
  const onPasskeySignIn = vi.fn();
  await render(onPasskeySignIn);
  await act(async () => button('Sign in with a passkey')!.click());
  await settle();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('The passkey request was cancelled or timed out. Try again.');
  expect(onPasskeySignIn).not.toHaveBeenCalled();
  expect(helpers.preparePasskeySignIn).toHaveBeenCalledTimes(2);
});

it('offers no passkey sign-in off an account host', async () => {
  helpers.accountHandleFromUrl.mockReturnValue(null);
  await render(vi.fn());
  expect(button('Sign in with a passkey')).toBeUndefined();
  expect(helpers.preparePasskeySignIn).not.toHaveBeenCalled();
  expect(button('Connect with recovery key')).toBeDefined();
});

// ── Joining a team ──

const join = { token: 'the-token', inviteId: '00000000-0000-4000-8000-00000000a001' };
const preview = (extra: Partial<TeamInvitePreview> = {}): TeamInvitePreview => ({
  team: 'example', email: 'kim@studio.example.com', accountRole: 'member', inviter: 'Ada Vance', status: 'pending', expiresAt: '2026-12-07T00:00:00.000Z', ...extra,
});
async function renderJoin(onJoined: (signedIn: BrowserDevice) => void = vi.fn()) {
  await act(async () => root.render(<JoinTeamPage join={join} onJoined={onJoined} />));
  await settle();
}

/** Each closed status: its title, a line of its detail, and whether it offers passkey sign-in (a used link's person). */
const CLOSED: ReadonlyArray<readonly [TeamInvitePreview['status'], string, string, boolean]> = [
  ['expired', 'This invitation expired', 'Ask Ada Vance to resend it', false],
  ['accepted', 'This invitation was already used', 'Each link works once', true],
  ['revoked', 'This invitation was revoked', 'Its link no longer works', false],
];
it.each(CLOSED)('a %s invitation says so and redeems nothing', async (status, title, detail, signIn) => {
  helpers.teamInvitePreview.mockResolvedValue(preview({ status }));
  helpers.preparePasskeySignIn.mockResolvedValue({ expiresAt: Date.now() + 120_000, signIn: vi.fn() });
  await renderJoin();
  expect(helpers.teamInvitePreview).toHaveBeenCalledWith(join.inviteId, expect.any(URL));
  expect(container.querySelector('h1')?.textContent).toBe(title);
  expect(container.textContent).toContain(detail);
  expect(button('Join example')).toBeUndefined();
  expect(button('Sign in with a passkey') !== undefined).toBe(signIn);
  expect(helpers.enrollDevice).not.toHaveBeenCalled();
});

it('an invitation for another team’s host sends the person to that host, and the server’s host refusal reads the same', async () => {
  helpers.teamInvitePreview.mockResolvedValue(preview({ team: 'crumbco' }));
  await renderJoin();
  expect(container.querySelector('h1')?.textContent).toBe('Open this link on your team’s address');
  expect(container.textContent).toContain('This invitation is for crumbco. Open it at https://crumbco.');
  await act(async () => root.unmount());
  root = createRoot(container);
  helpers.teamInvitePreview.mockRejectedValue(new DeviceEnrollmentError('ACCOUNT_HOST_MISMATCH', 'Request does not belong to this account hostname'));
  await renderJoin();
  expect(container.querySelector('h1')?.textContent).toBe('Open this link on your team’s address');
  expect(helpers.enrollDevice).not.toHaveBeenCalled();
});

it('names the team an invitation is to, once it has a name', async () => {
  helpers.teamInvitePreview.mockResolvedValue(preview({ teamName: 'Crumb & Co' }));
  await renderJoin();
  expect(container.querySelector('h1')?.textContent).toBe('Join Crumb & Co');
  expect(container.querySelector('[data-join-summary]')?.textContent).toContain('Crumb & Co');
  expect(button('Join Crumb & Co')).toBeDefined();
});

it('joins: shows the invitation, redeems it, creates a passkey, signs in with it and revokes the browser the link connected', async () => {
  helpers.teamInvitePreview.mockResolvedValue(preview());
  const first: BrowserDevice = { ...device, deviceId: '00000000-0000-4000-8000-0000000000f1' };
  helpers.enrollDevice.mockResolvedValue(first);
  const create = vi.fn(async () => ({}));
  helpers.preparePasskeyEnrollment.mockResolvedValue({ stepUp: null, expiresAt: Date.now() + 120_000, create });
  const signIn = vi.fn(async () => device);
  helpers.preparePasskeySignIn.mockResolvedValue({ expiresAt: Date.now() + 120_000, signIn });
  helpers.revokeDevice.mockResolvedValue({ status: 'ok', value: { deviceId: first.deviceId, revokedAt: '2026-12-01T00:00:00.000Z' } });
  const onJoined = vi.fn();
  await renderJoin(onJoined);
  expect(container.querySelector('h1')?.textContent).toBe('Join example');
  const summary = container.querySelector('[data-join-summary]')?.textContent;
  for (const fact of ['kim@studio.example.com', 'Member', 'Ada Vance']) expect(summary).toContain(fact);

  await act(async () => button('Join example')!.click());
  await settle();
  expect(helpers.enrollDevice).toHaveBeenCalledWith(join.token, window.location.origin);
  expect(helpers.setCurrentDevice).toHaveBeenLastCalledWith(first);
  expect(helpers.preparePasskeySignIn).not.toHaveBeenCalled();

  act(() => { button('Create passkey')!.click(); });
  expect(create).toHaveBeenCalledWith('Passkey', null);
  await settle();
  await settle();
  act(() => { button('Sign in with a passkey')!.click(); });
  expect(signIn).toHaveBeenCalledOnce();
  await settle();
  expect(create.mock.invocationCallOrder[0]).toBeLessThan(signIn.mock.invocationCallOrder[0]!);
  expect(helpers.setCurrentDevice).toHaveBeenLastCalledWith(device);
  expect(helpers.revokeDevice).toHaveBeenCalledWith({ deviceId: first.deviceId });
  expect(onJoined).toHaveBeenCalledWith(device);
});
