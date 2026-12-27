// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest';
import type { DeviceView } from '@gitspace/protocol';
import type { PasskeyView } from '@gitspace/protocol/passkey-access';
import type { PasskeyEnrollment, StepUp } from '../passkeys.js';
import { button, dialog, line, press, usePageTests } from './page-test-kit.js';
import { PasskeysPage } from './passkeys.js';

const passkeys = vi.hoisted(() => ({ listPasskeys: vi.fn(), revokePasskey: vi.fn(), preparePasskeyEnrollment: vi.fn(), requestStepUp: vi.fn(), passkeysSupported: vi.fn() }));
vi.mock('../passkeys.js', () => ({ ...passkeys, PasskeyError: class extends Error { constructor(readonly code: string, message: string) { super(message); } } }));
const viewer = vi.hoisted(() => ({ accountRole: 'owner' }));
vi.mock('../SynchronizationProvider.js', () => ({ useViewer: () => ({ principalId: 'maya', accountRole: viewer.accountRole, owner: { principalId: 'maya', name: 'Maya' } }), useAccountDirectorySnapshot: () => ({ value: null }) }));
const rpc = vi.hoisted(() => ({ get: vi.fn(), connections: vi.fn(), cutOff: vi.fn(), proof: vi.fn() }));
vi.mock('../rpc-client.js', () => ({ rpcClient: { people: { get: rpc.get, connections: rpc.connections } }, stepUpRpcClient: (proof: string) => { rpc.proof(proof); return { people: { cutOff: rpc.cutOff } }; } }));
vi.mock('../browser-relay-client.js', () => ({ accountBrowserStatus: async () => ({ pairings: [{ pairingId: 'chrome-phone', name: 'Phone’s Chrome', owner: { principalId: 'maya', name: 'Maya Park' } }], cloudWorkspaces: 0, teamManager: true }) }));

const device = (deviceId: string, label: string, extra: Partial<DeviceView> = {}): DeviceView => ({ deviceId, principalId: 'maya', kind: 'browser', label, scope: 'user', capabilities: [], boundAt: '2026-11-01T00:00:00.000Z', expiresAt: null, revokedAt: null, active: true, current: false, revokesAt: null, ...extra });
const laptop: PasskeyView = { credentialId: 'c'.repeat(22), label: 'Laptop', algorithm: -7, backupEligible: true, transports: ['internal', 'hybrid'], createdAt: Date.parse('2026-11-02T10:00:00.000Z'), enrolledBy: 'd-desk', lastUsedAt: null, revokedAt: null };
const key: PasskeyView = { ...laptop, credentialId: 'k'.repeat(22), label: 'Desk key', backupEligible: false, transports: ['usb', 'nfc'], revokedAt: Date.parse('2026-11-10T10:00:00.000Z') };
const onRevokeDevice = vi.fn<(id: string) => Promise<void>>();
const onSignOut = vi.fn<() => Promise<void>>();
const unused = async (): Promise<never> => { throw new Error('Not used by this scenario'); };
let challenge: StepUp;

const { show } = usePageTests('/settings?page=passkeys');
beforeEach(() => {
  for (const mock of [...Object.values(passkeys), ...Object.values(rpc), onRevokeDevice, onSignOut]) mock.mockReset();
  challenge = { action: { purpose: 'passkey.revoke', targets: [laptop.credentialId] }, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000, withPasskey: vi.fn(async () => 'passkey-proof'), withRecoveryKey: vi.fn(async () => 'recovery-proof') };
  passkeys.listPasskeys.mockResolvedValue({ passkeys: [laptop, key], rpId: 'crumb.gitspace.sh' });
  passkeys.revokePasskey.mockResolvedValue({ ...laptop, revokedAt: Date.now() });
  passkeys.requestStepUp.mockResolvedValue(challenge);
  passkeys.passkeysSupported.mockReturnValue(true);
});
const open = () => show(<PasskeysPage heading={{ kicker: 'You', title: 'Passkeys and devices' }} machines={[]} devices={[device('d-desk', 'Studio laptop', { current: true }), device('d-phone', 'Phone'), device('d-sam', 'Sam’s laptop', { principalId: 'sam' })]}
  onRevokeDevice={onRevokeDevice} onSignOut={onSignOut} canConnectBrowser={false} onPrepareBrowserInvitation={unused} onCreateBrowserInvitation={unused} onBrowserInvitationStatus={unused} onCancelBrowserInvitation={unused} onBrowserConnected={async () => undefined} />);
const text = () => document.body.textContent ?? '';

it('cuts off at once what is ticked of a device the viewer lost, never the browser they use', async () => {
  rpc.get.mockResolvedValue({ status: 'ok', value: { person: { principalId: 'maya', kind: 'person', displayName: 'Maya Park', email: null, accountRole: 'owner', status: 'active', passkeys: 1, lastPasskeyUse: null, bot: null, createdAt: '2026-11-01T00:00:00.000Z' }, projects: [] } });
  rpc.connections.mockResolvedValue({ status: 'ok', value: { mcpClients: [], pluginSignIns: [], passkeys: [{ credentialId: laptop.credentialId, label: 'Laptop', createdAt: '2026-11-02T10:00:00.000Z', lastUsedAt: null }],
    devices: ['d-desk', 'd-phone'].map((deviceId) => ({ deviceId, kind: 'browser', label: deviceId === 'd-desk' ? 'Studio laptop' : 'Phone', boundAt: '2026-11-01T00:00:00.000Z', lastUsed: null, current: deviceId === 'd-desk' })) } });
  rpc.cutOff.mockResolvedValue({ status: 'ok', value: { principalId: 'maya', passkeysLeft: 1, failed: [] } });
  await open();
  await press(button('Lost a device?'));
  await press(document.body.querySelector('[role="combobox"][aria-label="Which device?"]'));
  await press([...document.body.querySelectorAll('[role="option"]')].find((entry) => entry.textContent === 'Phone'));
  expect(dialog()?.textContent).toContain('Studio laptop: you’re using it now.');
  expect(dialog()?.textContent).toContain('Phone’s Chrome');
  await press(button('Cut it off with passkey'));
  expect(rpc.cutOff).toHaveBeenCalledExactlyOnceWith({ principalId: 'maya', devices: ['d-phone'], passkeys: [], mcpClients: [], machines: [], chromes: [] });
  expect(rpc.proof).toHaveBeenCalledWith('passkey-proof');
  expect(line()).toContain('Your device is cut off.');
  expect(passkeys.listPasskeys).toHaveBeenCalledTimes(2);
});

it('lists each passkey with its kind and where it was added, warns about having one, and shows only the viewer’s browsers', async () => {
  await open();
  expect(text()).toContain('Passkeys · 1');
  expect(document.body.querySelector(`[data-passkey="${laptop.credentialId}"]`)?.parentElement?.parentElement?.parentElement?.textContent).toContain('from Studio laptop · never used');
  expect(text()).toContain('You have one passkey.');
  expect(text()).toContain('GitSpace never stores it');
  expect(text()).toContain('Revoked · 1');
  expect(button('Revoke the passkey Desk key…')).toBeUndefined();
  expect(text()).toContain('Signed-in browsers · 2');
  expect(text()).not.toContain('Sam’s laptop');
});

it('tells a Member of a sign-in link, not of a recovery key they were never given', async () => {
  viewer.accountRole = 'member';
  try {
    await open();
    expect(text()).toContain('If you lose every passkey and every browser, an Owner can make you a sign-in link.');
    expect(text().toLowerCase()).not.toContain('recovery key');
  } finally { viewer.accountRole = 'owner'; }
});

it('revokes a passkey only once it is confirmed, and says it is the last one', async () => {
  await open();
  await press(button('Revoke the passkey Laptop…'));
  expect(passkeys.requestStepUp).toHaveBeenCalledWith({ purpose: 'passkey.revoke', targets: [laptop.credentialId] });
  expect(dialog()?.textContent).toContain('This is your last passkey.');
  expect(dialog()?.textContent).toContain('Browsers it already connected stay signed in until you revoke them.');
  expect(passkeys.revokePasskey).not.toHaveBeenCalled();
  await press(button('Revoke with passkey'));
  expect(passkeys.revokePasskey).toHaveBeenCalledExactlyOnceWith(laptop.credentialId, 'passkey-proof');
  expect(line()).toContain('Laptop is revoked.');
});

it('adds a passkey after confirming with one the person has', async () => {
  const create = vi.fn(async () => laptop);
  const enrollment: PasskeyEnrollment = { stepUp: { ...challenge, action: { purpose: 'passkey.enroll', targets: ['registration'] } }, expiresAt: Date.now() + 120_000, create };
  passkeys.preparePasskeyEnrollment.mockResolvedValue(enrollment);
  await open();
  await press(button('Add a passkey…'));
  await press(button('Confirm with a passkey you have'));
  expect(create).not.toHaveBeenCalled();
  await press(button('Create passkey'));
  expect(create).toHaveBeenCalledExactlyOnceWith('Passkey 2', 'passkey-proof');
  expect(line()).toContain('The passkey Passkey 2 is added.');
});

it('with no passkey, enrolls this device without a confirmation', async () => {
  passkeys.listPasskeys.mockResolvedValue({ passkeys: [key], rpId: 'crumb.gitspace.sh' });
  const create = vi.fn(async () => laptop);
  passkeys.preparePasskeyEnrollment.mockResolvedValue({ stepUp: null, expiresAt: Date.now() + 120_000, create });
  await open();
  expect(text()).toContain('You have no passkey.');
  await press(button('Enroll this device…'));
  await press(button('Create passkey'));
  expect(create).toHaveBeenCalledExactlyOnceWith('Passkey', null);
});

it('says what to do where a passkey could never sign in, and makes none', async () => {
  passkeys.preparePasskeyEnrollment.mockRejectedValue(new Error('A passkey added in this browser could never sign in. Add it in a browser you signed in earlier.'));
  await open();
  await press(button('Add a passkey…'));
  expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe('A passkey added in this browser could never sign in. Add it in a browser you signed in earlier.');
  expect(button('Create passkey')?.hasAttribute('disabled')).toBe(true);
});

it('says why a browser without passkeys can’t add one', async () => {
  passkeys.passkeysSupported.mockReturnValue(false);
  await open();
  expect(button('Add a passkey…')?.disabled).toBe(true);
  expect(text()).toContain('This browser can’t make passkeys.');
});

it('revokes another browser, and signs this one out, only after asking; a refusal stays in the dialog', async () => {
  onRevokeDevice.mockRejectedValueOnce(new Error('The vault is not answering'));
  onRevokeDevice.mockResolvedValue(undefined);
  await open();
  await press(button('Revoke Phone…'));
  expect(onRevokeDevice).not.toHaveBeenCalled();
  await press(button('Revoke'));
  expect(dialog()?.textContent).toContain('The vault is not answering');
  await press(button('Revoke'));
  expect(onRevokeDevice).toHaveBeenLastCalledWith('d-phone');
  expect(dialog()).toBeNull();
  await press(button('Sign out…'));
  expect(onSignOut).not.toHaveBeenCalled();
  await press(button('Sign out'));
  expect(onSignOut).toHaveBeenCalledOnce();
});
