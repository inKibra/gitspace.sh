import { accountUrl as accountUrlOf, apiUrl, handleOfAccountHostname, isReservedAccountLabel, siteUrl } from '@gitspace/protocol-environment/domains';
import { installDomains } from './install-domains.js';
import { createRelayAuthorization, type DeviceView } from '@gitspace/protocol';
import { BROWSER_GRANT_CAPABILITIES, deviceInvitePayload, deviceProtocolBase64, decodeDeviceInviteToken, encodeDeviceInviteToken, signDeviceInvite, STEP_UP_HEADER, type DeviceInvite, type SignedDeviceInvite } from '@gitspace/protocol/device-grant';
import { accountClock, createDeviceSignedFetch, DeviceEnrollmentError, enrollDevice, type BrowserDevice } from './device.js';
import { sendSigned } from '@gitspace/protocol/server-clock';
import { currentDevice, deviceRejected } from './device-session.js';
import { requestStepUp, type StepUp } from './passkeys.js';
import { parseRecoveryKey } from './recovery-key.js';
import { TEAM_INVITE_TTL_MS } from '@gitspace/protocol/teams';
import { SIGN_IN_LINK_TTL_MS } from '@gitspace/protocol/people-contract';
import { z } from 'zod';

const INVITATION_TTL_MS = 5 * 60_000;
const HANDLE = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/u;

export interface BrowserInvitationStatus {
  inviteId: string;
  expiresAt: number;
  status: 'pending' | 'redeemed' | 'cancelled' | 'expired';
  deviceId: string | null;
}
export interface BrowserInvitation extends BrowserInvitationStatus { link: string }

export function accountHandleFromUrl(url: URL): string | null {
  const handle = handleOfAccountHostname(installDomains(), url.hostname);
  return handle !== null && HANDLE.test(handle) && !isReservedAccountLabel(handle) ? handle : null;
}

function isLoopback(url: URL): boolean {
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
}

function assertSecureUrl(url: URL): void {
  if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url)))) {
    throw new DeviceEnrollmentError('UNSAFE_ORIGIN', 'Open your account over HTTPS before connecting this browser.');
  }
}

function assertEnrollmentOrigin(enrollUrl: URL, pageUrl: URL): void {
  assertSecureUrl(pageUrl);
  assertSecureUrl(enrollUrl);
  if (enrollUrl.origin !== pageUrl.origin && enrollUrl.origin !== apiUrl(installDomains()) && enrollUrl.origin !== siteUrl(installDomains())) {
    throw new DeviceEnrollmentError('UNSAFE_ORIGIN', 'This enrollment link points to a different deployment. Open a link from your account.');
  }
}

/** Reject cross-account links before generating or storing a browser identity. */
export function enrollmentTokenForLocation(value: string, pageUrl: URL): string {
  let token = value.trim();
  if (/^[a-z][a-z\d+.-]*:/iu.test(token)) {
    const link = new URL(token);
    assertSecureUrl(link);
    if (link.origin !== pageUrl.origin) throw new DeviceEnrollmentError('ACCOUNT_MISMATCH', 'Open this link on the account hostname it was created for.');
    token = new URLSearchParams(link.hash.slice(1)).get('enroll') ?? link.searchParams.get('enroll') ?? '';
  }
  const invite = decodeDeviceInviteToken(token);
  if (!invite || invite.invite.kind !== 'browser') throw new DeviceEnrollmentError('INVALID_TOKEN', 'Enter a browser enrollment link from a connected browser.');
  assertEnrollmentOrigin(new URL(invite.invite.enrollUrl), pageUrl);
  return token;
}

export function canConnectBrowser(device: BrowserDevice | null, view: DeviceView | undefined): boolean {
  return Boolean(device?.canDelegate && view?.current && view.deviceId === device.deviceId && view.kind === 'browser' && view.active && view.scope === 'user' && BROWSER_GRANT_CAPABILITIES.every(capability => view.capabilities.includes(capability)));
}

const signedFetch = createDeviceSignedFetch(currentDevice, deviceRejected);
async function requestInvitation(action: 'create' | 'status' | 'cancel', payload: { invite: SignedDeviceInvite } | { inviteId: string }, signal?: AbortSignal, stepUp?: string | null): Promise<BrowserInvitationStatus> {
  const device = await currentDevice();
  if (!device) throw new DeviceEnrollmentError('NOT_ENROLLED', 'Reconnect this browser before creating an enrollment link.');
  // A browser enrolled through the platform stores the install's site (https://gitspace.sh) as its enrollUrl; only the account host serves these routes.
  const pageUrl = new URL(window.location.href);
  const response = await signedFetch(new URL(`/v1/devices/browser-invitations/${action}`, accountHandleFromUrl(pageUrl) ? pageUrl.origin : device.enrollUrl), {
    method: 'POST', headers: { 'content-type': 'application/json', ...(stepUp ? { [STEP_UP_HEADER]: stepUp } : {}) }, body: JSON.stringify({ userId: device.userId, ...payload }), signal,
  });
  const result = await response.json() as { status: 'ok'; value: BrowserInvitationStatus } | { status: 'error'; error: { code: string; message: string } };
  if (result.status === 'error') throw new DeviceEnrollmentError(result.error.code, result.error.message);
  if (!response.ok) throw new DeviceEnrollmentError('INVITATION_FAILED', `Could not ${action} the enrollment link (HTTP ${response.status}).`);
  return result.value;
}

/** A signed browser invitation not yet registered, and the step-up registering it needs (`browser-invitation.create`,
 * naming the invite). */
export interface PreparedBrowserInvitation {
  invite: SignedDeviceInvite;
  stepUp: StepUp;
}

/** Signs a delegating, account-wide browser invitation with this browser's key, living `ttlMs` and never outliving the
 * browser's own access (`view`). */
async function signBrowserInvitation(accountUrl: URL, view: DeviceView | undefined, ttlMs: number): Promise<SignedDeviceInvite> {
  const device = await currentDevice();
  if (!device || !canConnectBrowser(device, view)) throw new DeviceEnrollmentError('CANNOT_DELEGATE', 'This browser cannot grant full team access. Use your recovery key to connect another browser.');
  assertEnrollmentOrigin(new URL(device.enrollUrl), accountUrl);
  const now = Date.now();
  const expiresAt = now + ttlMs;
  const grantTtlMs = view?.expiresAt ? Date.parse(view.expiresAt) - expiresAt : null;
  if (grantTtlMs !== null && (!Number.isFinite(grantTtlMs) || grantTtlMs <= 0)) throw new DeviceEnrollmentError('EXPIRING_DEVICE', 'This browser’s access expires too soon. Connect with your recovery key instead.');
  const invite: DeviceInvite = {
    version: 1, userId: device.userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' },
    capabilities: [...BROWSER_GRANT_CAPABILITIES], canDelegate: true, issuedAt: now, expiresAt, grantTtlMs, enrollUrl: device.enrollUrl,
  };
  const signature = deviceProtocolBase64.encode(new Uint8Array(await crypto.subtle.sign('Ed25519', device.keyPair.privateKey, Uint8Array.from(deviceInvitePayload(invite)))));
  return { invite, signature, issuer: { kind: 'device', deviceId: device.deviceId } };
}

export async function prepareBrowserInvitation(accountUrl: URL, view: DeviceView | undefined): Promise<PreparedBrowserInvitation> {
  const invite = await signBrowserInvitation(accountUrl, view, INVITATION_TTL_MS);
  return { invite, stepUp: await requestStepUp({ purpose: 'browser-invitation.create', targets: [invite.invite.inviteId] }) };
}

/** A team invitation's or a sign-in link's invitation, signed by this browser and not yet sent: `token` goes with the
 * call, with a step-up naming `inviteId`. */
export interface SignedTeamInvitation { inviteId: string; token: string }

/** Signs a team invitation's link (map §4 step 1): a delegating browser invitation living `TEAM_INVITE_TTL_MS`, so the
 * browser it admits can enroll its person's passkey. */
export async function signTeamInvitation(accountUrl: URL, view: DeviceView | undefined): Promise<SignedTeamInvitation> {
  const signed = await signBrowserInvitation(accountUrl, view, TEAM_INVITE_TTL_MS);
  return { inviteId: signed.invite.inviteId, token: encodeDeviceInviteToken(signed) };
}
/** Signs the link that signs someone without a passkey in (`people.signInLink`), living `SIGN_IN_LINK_TTL_MS`. */
export async function signSignInLink(accountUrl: URL, view: DeviceView | undefined): Promise<SignedTeamInvitation> {
  const signed = await signBrowserInvitation(accountUrl, view, SIGN_IN_LINK_TTL_MS);
  return { inviteId: signed.invite.inviteId, token: encodeDeviceInviteToken(signed) };
}

/** The team invitation a `#join=` link carries: its token and the invite id the join page reads. Null for a page with
 * no `#join=`. */
export function joinTokenFromLocation(pageUrl: URL): { token: string; inviteId: string } | null {
  const token = new URLSearchParams(pageUrl.hash.slice(1)).get('join');
  if (token === null) return null;
  const invite = decodeDeviceInviteToken(token);
  if (!invite || invite.invite.kind !== 'browser') throw new DeviceEnrollmentError('INVALID_TOKEN', 'This invitation link is damaged. Ask whoever invited you for a new one.');
  return { token, inviteId: invite.invite.inviteId };
}

const teamInvitePreviewSchema = z.object({
  status: z.literal('ok'),
  value: z.object({
    team: z.string(), teamName: z.string().nullish(), email: z.string(), accountRole: z.enum(['owner', 'admin', 'member']), inviter: z.string().nullable(),
    status: z.enum(['pending', 'accepted', 'revoked', 'expired']), expiresAt: z.string(),
  }),
});
const refusalSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
/** What a team invitation is for: `team`, the account handle it joins, and `teamName`, what the team is called (null or
 * absent while nobody named it); `inviter`, its sender's name (null when unnamed). */
export type TeamInvitePreview = z.infer<typeof teamInvitePreviewSchema>['value'];

/** Reads the invitation `inviteId` from this account host (`GET /v1/team-invites/<id>`), signed in or not. */
export async function teamInvitePreview(inviteId: string, pageUrl: URL): Promise<TeamInvitePreview> {
  const response = await fetch(new URL(`/v1/team-invites/${encodeURIComponent(inviteId)}`, pageUrl.origin), { redirect: 'error', cache: 'no-store' });
  const body: unknown = await response.json().catch(() => null);
  const parsed = teamInvitePreviewSchema.safeParse(body);
  if (parsed.success) return parsed.data.value;
  const refused = refusalSchema.safeParse(body);
  if (refused.success) throw new DeviceEnrollmentError(refused.data.error.code, refused.data.error.message);
  throw new DeviceEnrollmentError('INVITATION_FAILED', `Could not read the invitation (HTTP ${response.status}).`);
}

/** Registers a prepared invitation with its step-up proof (null when none is due) and answers the single-use link. */
export async function createBrowserInvitation(accountUrl: URL, prepared: PreparedBrowserInvitation, stepUp: string | null): Promise<BrowserInvitation> {
  const status = await requestInvitation('create', { invite: prepared.invite }, undefined, stepUp);
  const link = new URL('/', accountUrl);
  link.hash = new URLSearchParams({ enroll: encodeDeviceInviteToken(prepared.invite) }).toString();
  return { ...status, link: link.toString() };
}

export function browserInvitationStatus(inviteId: string, signal?: AbortSignal): Promise<BrowserInvitationStatus> {
  return requestInvitation('status', { inviteId }, signal);
}
export function cancelBrowserInvitation(inviteId: string): Promise<BrowserInvitationStatus> {
  return requestInvitation('cancel', { inviteId });
}

/** Root bytes exist only for the recovery request and one browser invitation. */
export async function recoverAccountBrowser(handleInput: string, recoveryInput: string, pageUrl: URL): Promise<BrowserDevice> {
  let rootPrivateKey: Uint8Array | null = null;
  let savedKey = recoveryInput.trim();
  recoveryInput = '';
  try {
    assertSecureUrl(pageUrl);
    const inferred = accountHandleFromUrl(pageUrl);
    if (!inferred && !isLoopback(pageUrl) && pageUrl.origin !== siteUrl(installDomains()) && pageUrl.origin !== apiUrl(installDomains())) throw new DeviceEnrollmentError('UNSAFE_ORIGIN', `Open your account at ${accountUrlOf(installDomains(), 'your-handle')} to use a recovery key.`);
    const handle = handleInput.trim().toLowerCase();
    if (!HANDLE.test(handle)) throw new DeviceEnrollmentError('INVALID_HANDLE', 'Use 1 to 30 lowercase letters, numbers, or hyphens for the team handle.');
    if (inferred && handle !== inferred) throw new DeviceEnrollmentError('ACCOUNT_MISMATCH', 'The recovery handle must match this account hostname.');
    const root = await parseRecoveryKey(savedKey);
    savedKey = '';
    rootPrivateKey = root.privateKey;
    const { publicKey: rootPublicKey, userId } = root;
    const path = '/v1/accounts/recover';
    const rootKey = rootPrivateKey;
    const response = await sendSigned(accountClock, timestamp => fetch(new URL(path, pageUrl), {
      method: 'POST', cache: 'no-store', redirect: 'error', headers: { authorization: createRelayAuthorization(rootKey, path, timestamp), 'content-type': 'application/json' },
      body: JSON.stringify({ handle, rootPublicKey }),
    }));
    const result = await response.json() as { status: 'ok'; value: { userId: string; handle: string; accountUrl: string; apiUrl: string } } | { status: 'error'; error: { code: string; message: string } };
    if (result.status === 'error') throw new DeviceEnrollmentError(result.error.code, result.error.message);
    if (!response.ok) throw new DeviceEnrollmentError('RECOVERY_FAILED', `Account recovery failed (HTTP ${response.status}).`);
    const accountUrl = new URL(result.value.accountUrl);
    assertSecureUrl(accountUrl);
    if (result.value.userId !== userId || result.value.handle !== handle || accountUrl.origin !== accountUrlOf(installDomains(), handle) || (inferred && accountUrl.origin !== pageUrl.origin)) {
      throw new DeviceEnrollmentError('ACCOUNT_MISMATCH', 'The recovery key does not match this account.');
    }
    assertEnrollmentOrigin(new URL(result.value.apiUrl), pageUrl);
    const now = Date.now();
    const signed = signDeviceInvite({
      version: 1, userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: [...BROWSER_GRANT_CAPABILITIES],
      canDelegate: true, issuedAt: now, expiresAt: now + INVITATION_TTL_MS, grantTtlMs: null, enrollUrl: result.value.apiUrl,
    }, rootPrivateKey);
    rootPrivateKey.fill(0);
    rootPrivateKey = null;
    return await enrollDevice(encodeDeviceInviteToken(signed), inferred ? pageUrl.origin : undefined);
  } finally {
    rootPrivateKey?.fill(0);
    savedKey = '';
    recoveryInput = '';
  }
}
