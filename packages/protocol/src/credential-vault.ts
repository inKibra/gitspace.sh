import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { z } from 'zod';
import { deviceGrantRecordSchema, issuerVouching, MAX_DELEGATION_DEPTH, verifyDeviceGrantRecord, type DeviceGrantResolver } from './device-grant.js';

const keySchema = z.string().min(40).max(64);
const idSchema = z.string().min(1).max(160);

export const credentialAuthorityGrantSchema = z.object({
  version: z.literal(1),
  userId: idSchema,
  machineId: idSchema,
  signingPublicKey: keySchema,
  exchangePublicKey: keySchema,
  capabilities: z.array(z.enum(['credential.access', 'credential.refresh', 'credential.manage', 'storage.provision', 'storage.access', 'space.control'])).min(1),
  generation: z.number().int().positive(),
  /** Present only for browser-delegated machine enrollment; covered by the signature. */
  issuerDeviceId: z.uuid().optional(),
  expiresAt: z.number().int().positive().optional(),
});
export type CredentialAuthorityGrant = z.infer<typeof credentialAuthorityGrantSchema>;

export const signedCredentialAuthorityGrantSchema = z.object({
  grant: credentialAuthorityGrantSchema,
  signature: z.string().min(64).max(128),
  /** Offline root-to-device proof. Online authority MUST resolve canonical records instead. */
  issuerChain: z.array(deviceGrantRecordSchema).min(1).max(MAX_DELEGATION_DEPTH).optional(),
});
export type SignedCredentialAuthorityGrant = z.infer<typeof signedCredentialAuthorityGrantSchema>;

export const credentialAccessRequestSchema = z.object({
  version: z.literal(1),
  userId: idSchema,
  machineId: idSchema,
  credentialId: idSchema,
  timestamp: z.number().int().nonnegative(),
  nonce: z.uuid(),
  signature: z.string().min(64).max(128),
});
export type CredentialAccessRequest = z.infer<typeof credentialAccessRequestSchema>;

/** Operations a machine signs with its own key. Agent commands share the machine's OS user and can read that key,
 * so this is only the machine's own duties: never account administration or fleet power, which signed-in devices
 * perform through the account's `/rpc`. */
export const controlOperationSchema = z.enum([
  'secrets.materialize',
  'secrets.effective.list',
  'mcp.connections.status',
  'mcp.audit.append',
  'project.get',
  /** Update base with the copy of the base branch this machine just brought to the origin's tip (`project.seed` with
   *  `then: 'updateBase'`): fast-forward only, and only for the machine with a ready checkout of the base workspace. */
  'project.base.update',
  'project.environment.get',
  'project.environment.mutate',
  'project.environment.runLog',
  /** The project's current saved Environment revision's command environment; null while it has none. */
  'project.environment.revision',
  /** The current versions of the machine profiles the project's current saved revision names; null while it has none. */
  'project.environment.profiles',
  /** The Signed callers of the project's current saved revision; null while it has none. */
  'project.environment.signedCallers',
  /** When the project's lifecycle was retired (its first saved or approved Environment revision); null until then. */
  'project.environment.retired',
  'project.workspaces.list',
  'project.mcp.grants.list',
  'project.routes.list',
  'project.routes.lease',
  'project.routes.pin',
  'project.routes.release',
  /** Replaces a workspace's signed-caller credentials, during this machine's approved provision or materialize run. */
  'project.routes.ingress',
  /** Signs a service token for a workspace service whose routes admit them (`gitspace service token`). */
  'project.services.token',
  'project.events.append',
  'devices.list',
  /** Starts pairing a Chrome for `gitspace browser install`: the short code Pair a Chrome makes, one waiting per
   *  machine. It confirms nothing: the Chrome stays unconfirmed until you compare its fingerprint on a signed-in device. */
  'browser.pair',
  /** Issues people filed with GitSpace from their workspaces, read and resolved by the GitSpace agent. */
  'account.issues.list',
  'account.issues.resolve',
  'deploy.stage',
  'deploy.launch',
  'deploy.status',
  'deploy.launchProgress',
  'deploy.machineApplied',
  'deploy.launcherStarted',
  'deploy.machineChannelApplied',
  'deploy.machineProtocol',
  'data.head',
  'data.get',
  'data.put',
  /** Tenant objects above `DATA_PUT_MAX_BYTES`: uniform `TENANT_OBJECT_PART_BYTES` parts, on the data endpoint. */
  'data.multipart.create',
  'data.multipart.part',
  'data.multipart.complete',
  'data.multipart.abort',
  /** The one-time move of this account's objects to the tenant store, run by hand (`ops/storage-migration.ts`). */
  'storage.migration.start',
  'storage.migration.status',
  'storage.migration.verify',
  'storage.migration.purge',
  'lfs.pin',
  'lfs.release',
  /** Makes room in the cloud for a checkout's large files that no commit holds (`GitLfsKeepInputSchema`). */
  'lfs.keep',
  'catalog.machine.put',
  'catalog.machine.list',
  'settings.get',
  'settings.git.get',
  'settings.git.update',
  'settings.subscribe',
  'runtime.detach',
  'runtime.heartbeat',
  'runtime.repository.credentials',
  'runtime.history.missing',
  'runtime.repository.originAccess',
  'runtime.repository.githubToken',
  /** The values of a dispatch's cleared shells (`shells`), by its attempt: answered only for a dispatch the workspace
   *  sent this machine's attachment, while each shell is open and its person holds the workspace. `credential.access`. */
  'runtime.dispatch.secrets',
  /** The values of an approved script run's secrets, by the attempt its `script` dispatch was sent as: answered only for
   *  a dispatch the workspace sent this machine's attachment, while the version is approved and the run's person may use
   *  each secret. `credential.access`. */
  'runtime.script.secrets',
  /** An approved script run's prompt, by the attempt its `script` dispatch was sent as (`RuntimeScriptPromptInputSchema`):
   *  asked only for a prompt its version declares, by a dispatch the workspace sent this machine's attachment.
   *  `space.control`. */
  'runtime.script.prompt',
  /** A login an approved script unlocks for the person it runs as, by the attempt its `script` dispatch was sent as
   *  (`RuntimeScriptUnlockInputSchema`): taken only from a running, approved version that declares it, in a run that
   *  person answered. It carries plaintext values. `credential.access`. */
  'runtime.script.unlock',
  /** What the person who opens a terminal has unlocked, by their device (`RuntimeTerminalSecretsInputSchema`), and whether
   *  they still hold the workspace. It carries plaintext values. `credential.access`. */
  'runtime.terminal.secrets',
  /** A program in a workspace wants its person to sign in on a page, or the command that did ended
   *  (`MachineSignInInputSchema`): the person is read from the attempt or terminal it names. `space.control`. */
  'runtime.signIn',
  /** A call to an MCP server pinned to this machine, by its id (`RuntimeMcpHostCallInputSchema`): answered once, only
   *  to the machine the workspace sent it to. `space.control`. */
  'runtime.mcp.call',
  /** A test of a server not yet saved, by its id (`RuntimeMcpTestInputSchema`): answered once, only to the machine it
   *  was queued for. `space.control`. */
  'runtime.mcp.test',
  'runtime.browser.authority',
  'runtime.snapshot',
  'runtime.submit',
  'runtime.cancel',
  'runtime.answer',
  'runtime.session',
  'runtime.snapshot.commit',
  'runtime.assignments',
  'runtime.checkouts.retired',
  'runtime.attachment.cache.request',
  'runtime.attachment.ready',
  'runtime.process.exited',
]);
export type ControlOperation = z.infer<typeof controlOperationSchema>;

export const signedControlRequestSchema = z.object({
  version: z.literal(1),
  userId: idSchema,
  machineId: idSchema,
  operation: controlOperationSchema,
  timestamp: z.number().int().nonnegative(),
  nonce: z.uuid(),
  payload: z.record(z.string(), z.unknown()),
  signature: z.string().min(64).max(128),
});
export type SignedControlRequest = z.infer<typeof signedControlRequestSchema>;
/**
 * Maximum clock distance of every signed control, credential, relay, RPC and root
 * request from the verifier. Signers correct their clock from the account's `Date`
 * header (`createServerClock`), so the window only absorbs latency and that header's
 * one-second resolution.
 */
export const SIGNED_REQUEST_MAX_AGE_MS = 60_000;
/**
 * Maximum age of a signed `data.put`. Edges buffer whole bodies before the Worker
 * runs, so large uploads arrive long after signing. The signature binds key, hash
 * and size, so a replay can only rewrite identical bytes.
 */
export const SIGNED_UPLOAD_MAX_AGE_MS = 30 * 60_000;

export const sealedMachineCredentialSchema = z.object({
  version: z.literal(1),
  ephemeralPublicKey: keySchema,
  sealed: z.string().min(32),
});
export type SealedMachineCredential = z.infer<typeof sealedMachineCredentialSchema>;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => [key, canonical(child)]));
}

function payload(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(canonical(value)));
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.byteLength; offset += 32 * 1024) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32 * 1024));
  }
  return btoa(binary);
}

function fromBase64(encoded: string): Uint8Array {
  return Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
}

function ownedBuffer(bytes: Uint8Array): ArrayBuffer {
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  return owned.buffer;
}

/** Canonical signed bytes, also used by WebCrypto browser approvers. */
export function credentialAuthorityGrantPayload(grant: CredentialAuthorityGrant): Uint8Array {
  return payload(credentialAuthorityGrantSchema.parse(grant));
}

export function signCredentialAuthorityGrant(
  grant: CredentialAuthorityGrant,
  rootSigningPrivateKey: Uint8Array,
): SignedCredentialAuthorityGrant {
  const parsed = credentialAuthorityGrantSchema.parse(grant);
  return { grant: parsed, signature: toBase64(ed25519.sign(payload(parsed), rootSigningPrivateKey)) };
}

/** `registeredAt`: when the vault registered this exact grant. A browser issuer revoked by its person's removal after
 * then still vouches for it (`issuerVouching`); without it, the issuer must be unrevoked. */
export function verifyCredentialAuthorityGrant(
  input: SignedCredentialAuthorityGrant,
  rootSigningPublicKey: Uint8Array,
  now = Date.now(),
  resolveCanonicalIssuer?: DeviceGrantResolver,
  registeredAt?: number,
): CredentialAuthorityGrant | null {
  const parsed = signedCredentialAuthorityGrantSchema.safeParse(input);
  if (!parsed.success) return null;
  try {
    const { grant, issuerChain } = parsed.data;
    if (grant.expiresAt !== undefined && grant.expiresAt <= now) return null;
    let signingPublicKey = rootSigningPublicKey;
    if (grant.issuerDeviceId) {
      if (!issuerChain || !grant.expiresAt) return null;
      const embedded = new Map(issuerChain.map((record) => [record.binding.deviceId, record]));
      if (embedded.size !== issuerChain.length) return null;
      const resolve: DeviceGrantResolver = (deviceId) => {
        const record = resolveCanonicalIssuer ? resolveCanonicalIssuer(deviceId) : embedded.get(deviceId) ?? null;
        return record?.invite.invite.userId === grant.userId ? record : null;
      };
      const record = resolve(grant.issuerDeviceId);
      const issuer = record ? verifyDeviceGrantRecord(registeredAt === undefined ? record : issuerVouching(record, registeredAt), rootSigningPublicKey, now, resolve) : null;
      // A machine controls account data, credentials and release execution. Only an
      // account-wide delegator with those powers may mint its credential.
      if (!issuer || issuer.kind !== 'browser' || !issuer.canDelegate || issuer.scope.kind !== 'user'
        || !['devices.manage', 'fleet.control', 'rpc.write', 'session.prompt', 'deployment.control'].every((capability) => issuer.capabilities.includes(capability as typeof issuer.capabilities[number]))
        || (issuer.expiresAt !== null && grant.expiresAt > issuer.expiresAt)
        || grant.capabilities.includes('storage.provision')) return null;
      signingPublicKey = issuer.signingPublicKey;
    } else if (issuerChain) {
      return null;
    }
    return ed25519.verify(fromBase64(parsed.data.signature), payload(grant), signingPublicKey) ? grant : null;
  } catch {
    return null;
  }
}

/**
 * Managed (account-provisioned) machines hold no root-issued grant: their grant is
 * self-signed with the device key. The signature proves only possession, never
 * authority; the credential vault's managed-device row is the sole authority.
 */
export function verifyManagedDeviceGrant(input: SignedCredentialAuthorityGrant, now = Date.now()): CredentialAuthorityGrant | null {
  const parsed = signedCredentialAuthorityGrantSchema.safeParse(input);
  if (!parsed.success || parsed.data.issuerChain || parsed.data.grant.issuerDeviceId) return null;
  try {
    return verifyCredentialAuthorityGrant(parsed.data, fromBase64(parsed.data.grant.signingPublicKey), now);
  } catch {
    return null;
  }
}

function accessRequestPayload(input: Omit<CredentialAccessRequest, 'signature'>): Uint8Array {
  return payload(input);
}

export function createCredentialAccessRequest(input: {
  userId: string;
  machineId: string;
  credentialId: string;
  signingPrivateKey: Uint8Array;
  timestamp?: number;
  nonce?: string;
}): CredentialAccessRequest {
  const unsigned = {
    version: 1 as const,
    userId: input.userId,
    machineId: input.machineId,
    credentialId: input.credentialId,
    timestamp: input.timestamp ?? Date.now(),
    nonce: input.nonce ?? crypto.randomUUID(),
  };
  return credentialAccessRequestSchema.parse({
    ...unsigned,
    signature: toBase64(ed25519.sign(accessRequestPayload(unsigned), input.signingPrivateKey)),
  });
}

export function verifyCredentialAccessRequest(input: CredentialAccessRequest, signingPublicKey: Uint8Array): boolean {
  const parsed = credentialAccessRequestSchema.safeParse(input);
  if (!parsed.success) return false;
  const { signature, ...unsigned } = parsed.data;
  try {
    return ed25519.verify(fromBase64(signature), accessRequestPayload(unsigned), signingPublicKey);
  } catch {
    return false;
  }
}

export function createSignedControlRequest(input: {
  userId: string;
  machineId: string;
  operation: ControlOperation;
  payload: Record<string, unknown>;
  signingPrivateKey: Uint8Array;
  timestamp?: number;
  nonce?: string;
}): SignedControlRequest {
  const unsigned = {
    version: 1 as const,
    userId: input.userId,
    machineId: input.machineId,
    operation: input.operation,
    timestamp: input.timestamp ?? Date.now(),
    nonce: input.nonce ?? crypto.randomUUID(),
    payload: input.payload,
  };
  return signedControlRequestSchema.parse({
    ...unsigned,
    signature: toBase64(ed25519.sign(payload(unsigned), input.signingPrivateKey)),
  });
}

export function verifySignedControlRequest(input: SignedControlRequest, signingPublicKey: Uint8Array): boolean {
  const parsed = signedControlRequestSchema.safeParse(input);
  if (!parsed.success) return false;
  const { signature, ...unsigned } = parsed.data;
  try {
    return ed25519.verify(fromBase64(signature), payload(unsigned), signingPublicKey);
  } catch {
    return false;
  }
}

async function recordKey(sharedSecret: Uint8Array, context: string): Promise<CryptoKey> {
  const bytes = hkdf(sha256, sharedSecret, new TextEncoder().encode('gitspace-credential-vault-v1'), new TextEncoder().encode(context), 32);
  return crypto.subtle.importKey('raw', ownedBuffer(bytes), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function sealCredentialForMachine(input: {
  plaintext: Uint8Array;
  machineExchangePublicKey: Uint8Array;
  context: string;
  ephemeralPrivateKey?: Uint8Array;
}): Promise<SealedMachineCredential> {
  const privateKey = input.ephemeralPrivateKey ?? crypto.getRandomValues(new Uint8Array(32));
  const publicKey = x25519.getPublicKey(privateKey);
  const shared = x25519.getSharedSecret(privateKey, input.machineExchangePublicKey);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM',
    iv: ownedBuffer(nonce),
    additionalData: ownedBuffer(new TextEncoder().encode(input.context)),
  }, await recordKey(shared, input.context), ownedBuffer(input.plaintext));
  const sealed = new Uint8Array(nonce.byteLength + ciphertext.byteLength);
  sealed.set(nonce);
  sealed.set(new Uint8Array(ciphertext), nonce.byteLength);
  return { version: 1, ephemeralPublicKey: toBase64(publicKey), sealed: toBase64(sealed) };
}

export async function openCredentialFromVault(input: {
  envelope: SealedMachineCredential;
  machineExchangePrivateKey: Uint8Array;
  context: string;
}): Promise<Uint8Array> {
  const envelope = sealedMachineCredentialSchema.parse(input.envelope);
  const sealed = fromBase64(envelope.sealed);
  if (sealed.byteLength <= 12) throw new Error('Sealed credential is malformed');
  const shared = x25519.getSharedSecret(input.machineExchangePrivateKey, fromBase64(envelope.ephemeralPublicKey));
  const plaintext = await crypto.subtle.decrypt({
    name: 'AES-GCM',
    iv: ownedBuffer(sealed.subarray(0, 12)),
    additionalData: ownedBuffer(new TextEncoder().encode(input.context)),
  }, await recordKey(shared, input.context), ownedBuffer(sealed.subarray(12)));
  return new Uint8Array(plaintext);
}

export const credentialProtocolBase64 = { encode: toBase64, decode: fromBase64 } as const;
