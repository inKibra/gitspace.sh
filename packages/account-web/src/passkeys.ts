import { ed25519 } from '@noble/curves/ed25519.js';
import {
  confirmedJoinOrganizations, encodeStepUpProof, joinAdmissionPayload, joinRulePayload, joinRulesProofSchema, passkeyChallengePayload, passkeyRegistrationPayload, passkeyRegistrationSchema, deviceProtocolBase64, STEP_UP_HEADER,
  type JoinAdmission, type JoinRuleStatement, type PasskeyRegistration, type SignedJoinAdmission, type SignedJoinRule, type SignedPasskeyRegistration, type StepUpAction,
} from '@gitspace/protocol/device-grant';
import type { JoinRequest } from '@gitspace/protocol/people-contract';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import { whyAccount } from '@gitspace/protocol/teams';
import { decodeBase64Url, encodeBase64Url, PASSKEY_ALGORITHMS, verifyWebAuthnRegistration, type RegisteredPasskey, type WebAuthnAssertion, type WebAuthnAttestation } from '@gitspace/protocol/passkey';
import {
  passkeyChallengeViewSchema,
  passkeyListViewSchema,
  passkeySignInOptionsSchema,
  passkeyViewSchema,
  type PasskeyChallengeView,
  type PasskeyListView,
  type PasskeyOperation,
  type PasskeyView,
} from '@gitspace/protocol/passkey-access';
import { z } from 'zod';
import { accountClock, bindDevice, createDeviceSignedFetch, DeviceEnrollmentError, generateDeviceKey, type BrowserDevice } from './device.js';
import { currentDevice, deviceRejected } from './device-session.js';
import { parseRecoveryKey } from './recovery-key.js';

/**
 * Passkeys on GitSpace browsers (docs/PASSKEYS-DESIGN.md): enroll and revoke them, sign a new browser in with one, and
 * the step-up every sensitive action asks for. WebAuthn ceremonies run only on the account's own origin, and Safari
 * runs them only inside a click: each flow fetches its challenge first, then exposes the ceremony as a function to call
 * straight from the click handler.
 */

export class PasskeyError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'PasskeyError';
  }
}

/** This browser can run WebAuthn ceremonies. */
export function passkeysSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.PublicKeyCredential === 'function' && typeof navigator.credentials?.get === 'function';
}

async function answer<T extends z.ZodType>(response: Response, schema: T): Promise<z.infer<T>> {
  const body: unknown = await response.json().catch(() => null);
  const failure = z.object({ status: z.literal('error'), error: z.object({ code: z.string(), message: z.string() }) }).safeParse(body);
  if (failure.success) throw new PasskeyError(failure.data.error.code, failure.data.error.message);
  const ok = z.object({ status: z.literal('ok'), value: z.unknown() }).safeParse(body);
  const value = ok.success ? schema.safeParse(ok.data.value) : null;
  if (!value?.success) throw new PasskeyError('PASSKEY_FAILED', `GitSpace did not answer (HTTP ${response.status}).`);
  return value.data;
}

const signedFetch = createDeviceSignedFetch(currentDevice, deviceRejected);

async function passkeyRoute<T extends z.ZodType>(operation: PasskeyOperation, body: object, schema: T, stepUp: string | null = null): Promise<z.infer<T>> {
  const device = await currentDevice();
  if (!device) throw new PasskeyError('NOT_ENROLLED', 'Reconnect this browser first.');
  const response = await signedFetch(new URL(`/v1/passkeys/${operation}`, window.location.origin), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(stepUp ? { [STEP_UP_HEADER]: stepUp } : {}) },
    body: JSON.stringify({ userId: device.userId, ...body }),
  });
  return answer(response, schema);
}

/** A WebAuthn ceremony the person cancelled, or one the browser refused (no gesture, wrong origin, timeout). */
function ceremonyError(cause: unknown): PasskeyError {
  if (cause instanceof DOMException && cause.name === 'NotAllowedError') return new PasskeyError('PASSKEY_CANCELLED', 'The passkey request was cancelled or timed out. Try again.');
  if (cause instanceof DOMException && cause.name === 'InvalidStateError') return new PasskeyError('PASSKEY_EXISTS', 'This authenticator already holds a passkey for this account.');
  if (cause instanceof DOMException && cause.name === 'SecurityError') return new PasskeyError('PASSKEY_ORIGIN', 'Passkeys work only on your account’s own address.');
  return new PasskeyError('PASSKEY_FAILED', cause instanceof Error ? cause.message : 'The passkey request failed.');
}

/** `navigator.credentials.get()` for a challenge, as the assertion the account verifies and the credential's id. */
async function getAssertion(options: { challenge: string; rpId: string; allowCredentials: ReadonlyArray<{ id: string; transports: string[] }>; timeoutMs: number }): Promise<{ credentialId: string; assertion: WebAuthnAssertion }> {
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.get({ publicKey: {
      challenge: Uint8Array.from(decodeBase64Url(options.challenge)),
      rpId: options.rpId,
      userVerification: 'required',
      timeout: options.timeoutMs,
      allowCredentials: options.allowCredentials.map((descriptor) => ({ type: 'public-key', id: Uint8Array.from(decodeBase64Url(descriptor.id)), transports: descriptor.transports.filter(isTransport) })),
    } });
  } catch (cause) {
    throw ceremonyError(cause);
  }
  if (!(credential instanceof PublicKeyCredential) || !(credential.response instanceof AuthenticatorAssertionResponse)) throw new PasskeyError('PASSKEY_FAILED', 'The browser returned no passkey.');
  return {
    credentialId: encodeBase64Url(new Uint8Array(credential.rawId)),
    assertion: {
      authenticatorData: encodeBase64Url(new Uint8Array(credential.response.authenticatorData)),
      clientDataJSON: encodeBase64Url(new Uint8Array(credential.response.clientDataJSON)),
      signature: encodeBase64Url(new Uint8Array(credential.response.signature)),
    },
  };
}

const TRANSPORTS: Readonly<Record<string, true>> = { ble: true, hybrid: true, internal: true, nfc: true, usb: true, 'smart-card': true };
function isTransport(value: string): value is AuthenticatorTransport {
  return TRANSPORTS[value] === true;
}

export function listPasskeys(): Promise<PasskeyListView> {
  return passkeyRoute('list', {}, passkeyListViewSchema);
}

/**
 * A step-up challenge for one action. `required: false` when none is due (the account has no active passkey and the
 * action may bootstrap one); `passkeyAvailable: false` when the account has no active passkey, so only the recovery
 * key can answer. Each proof function answers the `x-gitspace-step-up` header value to send with the action, or null
 * when no step-up is due.
 */
export interface StepUp {
  action: StepUpAction;
  required: boolean;
  passkeyAvailable: boolean;
  expiresAt: number | null;
  /** Runs `navigator.credentials.get()`: call it straight from a click. */
  withPasskey(): Promise<string | null>;
  /** Signs the challenge with the account's recovery key (`gsr_…`) instead; the key stays in this page. */
  withRecoveryKey(recoveryKey: string): Promise<string | null>;
}

function stepUpFor(action: StepUpAction, view: PasskeyChallengeView): StepUp {
  if (!view.required) {
    return { action, required: false, passkeyAvailable: false, expiresAt: null, withPasskey: async () => null, withRecoveryKey: async () => null };
  }
  return {
    action,
    required: true,
    passkeyAvailable: view.allowCredentials.length > 0,
    expiresAt: view.expiresAt,
    async withPasskey() {
      const { credentialId, assertion } = await getAssertion({ challenge: view.challenge, rpId: view.rpId, allowCredentials: view.allowCredentials, timeoutMs: Math.max(1_000, view.expiresAt - Date.now()) });
      return encodeStepUpProof({ challengeId: view.challengeId, proof: { kind: 'passkey', credentialId, ...assertion } });
    },
    async withRecoveryKey(recoveryKey) {
      const root = await parseRecoveryKey(recoveryKey);
      try {
        if (root.userId !== view.payload.userId) throw new PasskeyError('ACCOUNT_MISMATCH', 'That recovery key belongs to another account.');
        return encodeStepUpProof({ challengeId: view.challengeId, proof: { kind: 'root', signature: deviceProtocolBase64.encode(ed25519.sign(passkeyChallengePayload(view.payload), root.privateKey)) } });
      } finally {
        root.privateKey.fill(0);
      }
    },
  };
}

/** The one web step-up helper: asks the account for a challenge naming `action` (purpose and target ids), valid two
 * minutes and spendable once by this browser. */
export async function requestStepUp(action: StepUpAction): Promise<StepUp> {
  return stepUpFor(action, await passkeyRoute('challenge', action, passkeyChallengeViewSchema));
}

/**
 * A passkey enrollment in progress. `stepUp` is the `passkey.enroll` step-up an existing passkey (or the recovery key)
 * must give first; null when this is the account's first passkey.
 */
export interface PasskeyEnrollment {
  stepUp: StepUp | null;
  expiresAt: number;
  /** Runs `navigator.credentials.create()` (call it straight from a click), signs the registration with this browser's
   * device key, and registers it with `stepUpProof`. */
  create(label: string, stepUpProof: string | null): Promise<PasskeyView>;
}

/** `create` runs `createPasskey` before anything else: Safari needs it inside the click. */
export async function preparePasskeyEnrollment(): Promise<PasskeyEnrollment> {
  const device = await currentDevice();
  if (!device) throw new PasskeyError('NOT_ENROLLED', 'Reconnect this browser first.');
  const view = await passkeyRoute('challenge', { purpose: 'passkey.register', targets: [] }, passkeyChallengeViewSchema);
  if (!view.required || !view.registration) throw new PasskeyError('PASSKEY_FAILED', 'GitSpace did not issue a registration challenge.');
  const { registration } = view;
  const stepUp = stepUpFor({ purpose: 'passkey.enroll', targets: [view.challengeId] }, await passkeyRoute('challenge', { purpose: 'passkey.enroll', targets: [view.challengeId] }, passkeyChallengeViewSchema));
  return {
    stepUp: stepUp.required ? stepUp : null,
    expiresAt: view.expiresAt,
    async create(label, stepUpProof) {
      const { attestation, key, transports } = await createPasskey({ challenge: view.challenge, rpId: view.rpId, user: registration.user, excludeCredentials: registration.excludeCredentials, timeoutMs: Math.max(1_000, view.expiresAt - Date.now()) });
      const record: PasskeyRegistration = {
        version: 1, userId: device.userId, credentialId: key.credentialId, publicKey: key.publicKey, algorithm: key.algorithm, label: label.trim(),
        rpId: view.rpId, origin: window.location.origin, backupEligible: key.backupEligible, transports, createdAt: Date.now(),
      };
      return passkeyRoute('register', { challengeId: view.challengeId, registration: await signRegistration(device, record), attestation }, passkeyViewSchema, stepUpProof);
    },
  };
}

/** What an authenticator made: its answer, the key it holds, and how the browser reaches it. */
export interface CreatedPasskey { attestation: WebAuthnAttestation; key: RegisteredPasskey; transports: string[] }
/** Runs `navigator.credentials.create()` for a challenge and the person it names, first of all, so a click can call it. */
export async function createPasskey(options: { challenge: string; rpId: string; user: { id: string; name: string; displayName: string }; excludeCredentials: ReadonlyArray<{ id: string; transports: string[] }>; timeoutMs: number }): Promise<CreatedPasskey> {
  const challenge = decodeBase64Url(options.challenge);
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.create({ publicKey: {
      rp: { id: options.rpId, name: 'GitSpace' },
      user: { id: Uint8Array.from(decodeBase64Url(options.user.id)), name: options.user.name, displayName: options.user.displayName },
      challenge: Uint8Array.from(challenge),
      pubKeyCredParams: PASSKEY_ALGORITHMS.map((alg) => ({ type: 'public-key', alg })),
      timeout: options.timeoutMs,
      attestation: 'none',
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      excludeCredentials: options.excludeCredentials.map((descriptor) => ({ type: 'public-key', id: Uint8Array.from(decodeBase64Url(descriptor.id)), transports: descriptor.transports.filter(isTransport) })),
    } });
  } catch (cause) {
    throw ceremonyError(cause);
  }
  if (!(credential instanceof PublicKeyCredential) || !(credential.response instanceof AuthenticatorAttestationResponse)) throw new PasskeyError('PASSKEY_FAILED', 'The browser created no passkey.');
  const attestation = { attestationObject: encodeBase64Url(new Uint8Array(credential.response.attestationObject)), clientDataJSON: encodeBase64Url(new Uint8Array(credential.response.clientDataJSON)) };
  const key = verifyWebAuthnRegistration(attestation, { challenge, rpId: options.rpId, origin: window.location.origin });
  if (!key) throw new PasskeyError('PASSKEY_FAILED', 'The authenticator’s answer did not verify.');
  return { attestation, key, transports: credential.response.getTransports().slice(0, 8) };
}

/** `payload` signed with this browser's device key. */
async function signWith(device: BrowserDevice, payload: Uint8Array): Promise<string> {
  return deviceProtocolBase64.encode(new Uint8Array(await crypto.subtle.sign('Ed25519', device.keyPair.privateKey, Uint8Array.from(payload))));
}
/** A registration signed with this browser's device key. */
async function signRegistration(device: BrowserDevice, registration: PasskeyRegistration): Promise<SignedPasskeyRegistration> {
  return { registration, signer: { kind: 'device', deviceId: device.deviceId }, signature: await signWith(device, passkeyRegistrationPayload(registration)) };
}

/** The rule by which this browser's person, an Owner or Admin, lets an organization's members join (`team.join.set`), signed
 * once they confirmed it: the browsers of the others let nobody in without it. */
export async function signJoinRule({ organizationId, writers, principalId }: { organizationId: number; writers: boolean; principalId: string }): Promise<string> {
  const device = await currentDevice();
  if (!device) throw new PasskeyError('NOT_ENROLLED', 'Reconnect this browser first.');
  const rule: JoinRuleStatement = { version: 1, statement: 'github-join-rule', userId: device.userId, organizationId, writers, principalId, issuedAt: accountClock.now() };
  return JSON.stringify({ rule, signer: { kind: 'device', deviceId: device.deviceId }, signature: await signWith(device, joinRulePayload(rule)) } satisfies SignedJoinRule);
}

/**
 * What this browser signs to let in somebody who asked to join with GitHub (`team.join.admit`); null, with nothing signed,
 * unless one of the team's Owners or Admins (`people`) signed that their organization's members join, which this browser
 * checks itself (`proof`, as `team.join.waiting` answers it): nobody has to click for this signature. It writes all of it
 * itself: the passkey they made, for this account at this page's own address, and that a person whose id it makes up here
 * has it, with team role Member. So nothing GitSpace answers can have it sign for anybody who is on the team, or for more.
 */
export async function signJoinAdmission(asked: JoinRequest, proof: string, people: readonly PersonView[]): Promise<string | null> {
  const device = await currentDevice();
  if (!device) throw new PasskeyError('NOT_ENROLLED', 'Reconnect this browser first.');
  const managers = new Set(people.flatMap((person) => person.kind === 'person' && person.status === 'active' && whyAccount(person.accountRole, 'account.team') === null ? [person.principalId] : []));
  const rules = joinRulesProofSchema.safeParse(JSON.parse(proof));
  if (!rules.success || !confirmedJoinOrganizations(rules.data, device.userId, managers).has(asked.organizationId)) return null;
  const now = accountClock.now();
  const { credentialId, publicKey, algorithm, backupEligible, transports } = asked.passkey;
  const registration = passkeyRegistrationSchema.parse({
    version: 1, userId: device.userId, credentialId, publicKey, algorithm, label: 'Passkey', rpId: window.location.hostname, origin: window.location.origin, backupEligible, transports, createdAt: now,
  });
  const admission: JoinAdmission = {
    version: 1, statement: 'github-join', userId: device.userId, requestId: asked.requestId, githubId: asked.githubId, principalId: `p-${crypto.randomUUID()}`, accountRole: 'member', credentialId, issuedAt: now,
  };
  return JSON.stringify({ admission, registration: await signRegistration(device, registration), signature: await signWith(device, joinAdmissionPayload(admission)) } satisfies SignedJoinAdmission);
}

/** Revokes a passkey with its `passkey.revoke` step-up proof. Devices it certified keep working until revoked themselves. */
export function revokePasskey(credentialId: string, stepUpProof: string | null): Promise<PasskeyView> {
  return passkeyRoute('revoke', { credentialId }, passkeyViewSchema, stepUpProof);
}

/** Passkey sign-in on a new browser, prepared: this browser's device key and the invite naming it. */
export interface PasskeySignIn {
  expiresAt: number;
  /** Runs `navigator.credentials.get()` (call it straight from a click), then enrolls this browser. */
  signIn(): Promise<BrowserDevice>;
}

/** Makes this browser's device key and asks the account (`accountOrigin`) for the invite a passkey will sign. */
export async function preparePasskeySignIn(accountOrigin: string): Promise<PasskeySignIn> {
  const key = await generateDeviceKey();
  const options = await answer(await fetch(new URL('/v1/passkeys/sign-in/options', accountOrigin), {
    method: 'POST', redirect: 'error', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceSigningPublicKey: key.publicKey }),
  }), passkeySignInOptionsSchema);
  return {
    expiresAt: options.invite.expiresAt,
    async signIn() {
      const { credentialId, assertion } = await getAssertion({ challenge: options.challenge, rpId: options.rpId, allowCredentials: [], timeoutMs: options.timeoutMs });
      try {
        return await bindDevice(key, options.invite, (binding) => fetch(new URL('/v1/passkeys/sign-in/complete', accountOrigin), {
          method: 'POST', redirect: 'error', cache: 'no-store', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ invite: options.invite, ticket: options.ticket, credentialId, assertion, binding }),
        }));
      } catch (cause) {
        if (cause instanceof DeviceEnrollmentError) throw new PasskeyError(cause.code, cause.message);
        throw cause;
      }
    },
  };
}
