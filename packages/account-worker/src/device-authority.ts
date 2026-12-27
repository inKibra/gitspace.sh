import { accountObject } from './account-objects.js';
import { waitUntil } from 'cloudflare:workers';
import {
  credentialProtocolBase64,
  decodeSignedRpcHeader,
  deviceGrantExpiresAt,
  MAX_DELEGATION_DEPTH,
  SIGNED_REQUEST_EXPIRED_CODE,
  SIGNED_REQUEST_EXPIRED_MESSAGE,
  SIGNED_REQUEST_MAX_AGE_MS,
  signedControlRequestSchema,
  verifyCredentialAuthorityGrant,
  verifyDeviceGrantRecord,
  verifyManagedDeviceGrant,
  verifyRelayAuthorization,
  verifyRpcDigestSignature,
  verifyRpcSignature,
  verifySignedControlRequest,
  type CredentialAuthorityGrant,
  type DeviceCapability,
  type DeviceGrantRecord,
  type SignedCredentialAuthorityGrant,
  type VerifiedDevice,
} from '@gitspace/protocol';
import { botSignInRefusal } from '@gitspace/protocol/bots';
import type { AccountRole } from '@gitspace/protocol/teams';
import type { AccountAuthorization, AccountRecord } from './account-state.js';
import type { CredentialVaultResult } from './application.js';
import { repeatedRead } from './release-worker.js';

/**
 * Per-request authentication runs in the isolate against one cached copy of the
 * tenant's device registry and account state. A copy older than the refresh period
 * is still served while one single-flight load replaces it; once the last
 * successful load is older than the stale limit, authentication fails closed.
 */
const DEVICE_AUTHORITY_REFRESH_MS = 30_000;
const DEVICE_AUTHORITY_MAX_STALE_MS = 120_000;
/** A load that never settled (its request context ended) stops being joined. */
const LOAD_ABANDON_MS = 10_000;
const MEMO_LIMIT = 4_096;

export const DEVICE_AUTHORITY_UNAVAILABLE = 'DEVICE_AUTHORITY_UNAVAILABLE';
export const DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE = 'Device authority is unavailable; retry shortly';

export type MachineCapability = 'storage.provision' | 'storage.access' | 'space.control' | 'credential.access';

/** One enrolled machine as the vault stores it; `grant` is the root-paired grant, null for managed machines. */
export interface MachineCredential {
  machineId: string;
  signingPublicKey: string;
  exchangePublicKey: string;
  capabilities: string[];
  generation: number;
  grant: SignedCredentialAuthorityGrant | null;
  /** When the vault registered `grant`: a browser in its issuer chain revoked by its person's removal after then still
   * vouches for it (`issuerVouching`). Absent for managed machines. */
  registeredAt?: number;
}

/** A person, bot or system the account's devices act as; the account owner's ID is the account ID. */
export interface PrincipalRecord {
  principalId: string;
  kind: 'person' | 'bot' | 'system';
  displayName: string | null;
  createdAt: number;
  /** Absent from vaults older than account roles: the principal is then an owner. */
  accountRole?: AccountRole;
  /** Absent means active. A removed principal's requests are refused. */
  status?: PrincipalStatus;
  /** The principal joined through a team invitation whose projects and onboarding are not applied yet. */
  joinPending?: true;
  /** A bot's sponsor; null while the bot is blocked (its sponsor left or lost Admin). Absent for people and systems. */
  sponsor?: string | null;
}

export type PrincipalStatus = 'invited' | 'active' | 'removed';

/** A device that acts as a principal other than the owner; devices with no row act as the owner. */
export interface DevicePrincipalRecord {
  deviceId: string;
  principalId: string;
}

/** The vault's read model for per-request authentication. */
export interface DeviceRegistrySnapshot {
  userId: string;
  rootPublicKey: string;
  machines: MachineCredential[];
  devices: DeviceGrantRecord[];
  /** Absent from vaults older than the principal tables: every device is then the owner. */
  principals?: PrincipalRecord[];
  devicePrincipals?: DevicePrincipalRecord[];
}

export interface DeviceAuthoritySnapshot {
  registry: DeviceRegistrySnapshot | null;
  account: { authorization: AccountAuthorization; record: AccountRecord | null };
}

/** Raw stored rows; verification never trusts them without checking signatures and currency. */
export interface DeviceRegistry {
  readonly userId: string;
  readonly rootPublicKey: string;
  readonly principals?: readonly PrincipalRecord[];
  /** The principal a device was admitted under; null when the device has no row. */
  devicePrincipal(deviceId: string): string | null;
  machine(machineId: string): MachineCredential | null;
  device(deviceId: string): DeviceGrantRecord | null;
}

/** `miss` marks a rejection that a newer registry (a just-enrolled credential) could overturn. */
export type DeviceVerdict<T> =
  | { status: 'ok'; value: T }
  | { status: 'error'; error: { code: string; message: string }; miss: boolean };

interface Remembered<T> { value: T; until: number }
interface VerifiedGrant { grant: CredentialAuthorityGrant; managed: boolean }
/** Verification results by credential identity; a revocation anywhere in a chain changes the key. */
interface Memo {
  machines: Map<string, Remembered<boolean>>;
  devices: Map<string, Remembered<VerifiedDevice | null>>;
  grants: Map<string, Remembered<VerifiedGrant | null>>;
}

function reject(code: string, message: string, miss = false): DeviceVerdict<never> {
  return { status: 'error', error: { code, message }, miss };
}

/**
 * The credential checks the vault used to run per request, as pure functions of a
 * registry. The vault runs them over its own rows for the requests it still owns
 * (pairing, invitations, MCP setup); the worker runs them over its cached snapshot.
 */
export class DeviceVerifier {
  private readonly rootKey: Uint8Array | null;

  constructor(readonly registry: DeviceRegistry | null, private readonly memo: Memo | null = null) {
    this.rootKey = registry ? credentialProtocolBase64.decode(registry.rootPublicKey) : null;
  }

  private readonly resolve = (deviceId: string): DeviceGrantRecord | null => {
    const record = this.registry?.device(deviceId) ?? null;
    return record?.invite.invite.userId === this.registry?.userId ? record : null;
  };

  /** Identity of the canonical issuer chain (`id:generation` per link, so a revocation changes it) and its earliest expiry. */
  private chain(deviceId: string | null): { key: string; expiresAt: number } {
    let key = '';
    let expiresAt = Infinity;
    for (let depth = 0; deviceId !== null && depth <= MAX_DELEGATION_DEPTH; depth++) {
      const record = this.resolve(deviceId);
      key += `/${deviceId}:${record?.generation ?? '-'}`;
      if (!record) break;
      expiresAt = Math.min(expiresAt, deviceGrantExpiresAt(record) ?? Infinity);
      deviceId = record.invite.issuer.kind === 'device' ? record.invite.issuer.deviceId : null;
    }
    return { key, expiresAt };
  }

  private remember<T>(memo: Map<string, Remembered<T>> | undefined, key: string, now: number, compute: () => Remembered<T>): T {
    const cached = memo?.get(key);
    if (cached && now < cached.until) return cached.value;
    const computed = compute();
    if (memo) {
      if (memo.size >= MEMO_LIMIT) memo.clear();
      memo.set(key, computed);
    }
    return computed.value;
  }

  /** An enrolled machine whose root-paired grant (if any) still verifies, including issuer revocation and expiry; an
   * issuer revoked by its person's removal after the grant was registered still vouches for it. */
  machine(machineId: string, now: number): MachineCredential | null {
    const row = this.registry?.machine(machineId) ?? null;
    const rootKey = this.rootKey;
    const grant = row?.grant;
    if (!row || !grant || !rootKey) return row;
    const chain = this.chain(grant.grant.issuerDeviceId ?? null);
    const valid = this.remember(this.memo?.machines, `${machineId}:${row.generation}${chain.key}`, now, () => {
      const verified = verifyCredentialAuthorityGrant(grant, rootKey, now, this.resolve, row.registeredAt);
      return { value: verified !== null, until: verified ? Math.min(verified.expiresAt ?? Infinity, chain.expiresAt) : Infinity };
    });
    return valid ? row : null;
  }

  /** Who connected a computer: the person or bot whose browser signed its pairing. Null where that isn't on record: a
   * cloud machine, one paired before browsers signed, or a browser the account no longer keeps. Never guessed, unlike
   * `principal`, which answers the first Owner then. */
  machineConnectedBy(machineId: string, now: number): string | null {
    const registry = this.registry;
    let current = this.machine(machineId, now)?.grant?.grant.issuerDeviceId ?? null;
    for (let depth = 0; registry && current !== null && depth <= MAX_DELEGATION_DEPTH; depth++) {
      const mapped = registry.devicePrincipal(current);
      if (mapped !== null) return mapped;
      const issuer = this.resolve(current)?.invite.issuer;
      if (issuer?.kind === 'principal') return issuer.principalId;
      // The recovery key enrolls the first Owner's browsers.
      if (issuer?.kind === 'root') return registry.userId;
      current = issuer?.kind === 'device' ? issuer.deviceId : null;
    }
    return null;
  }

  /** A browser or client grant that verifies now, through its whole issuer chain; one anchored on a principal also needs
   * that principal to be an active bot with a sponsor (`anchorRefusal`). */
  device(deviceId: string, now: number): VerifiedDevice | null {
    const rootKey = this.rootKey;
    const record = this.resolve(deviceId);
    if (!record || !rootKey || this.anchorRefusal(record)) return null;
    const chain = this.chain(deviceId);
    return this.remember(this.memo?.devices, chain.key, now, () => {
      const verified = verifyDeviceGrantRecord(record, rootKey, now, this.resolve);
      return { value: verified, until: verified ? chain.expiresAt : Infinity };
    });
  }

  /**
   * Why a grant anchored on a principal (issuer `principal`) is refused now, or null: the principal must be an active bot
   * of this account with a sponsor. A blocked bot keeps its grants, refused until it is taken over. Read from the
   * registry on every request, never memoized: a sponsor change does not change the chain key.
   */
  private anchorRefusal(record: DeviceGrantRecord): { code: string; message: string } | null {
    const { issuer } = record.invite;
    if (issuer.kind !== 'principal') return null;
    const bot = this.registry?.principals?.find((principal) => principal.principalId === issuer.principalId);
    if (!bot || bot.kind !== 'bot' || (bot.status ?? 'active') !== 'active') return { code: 'PRINCIPAL_UNKNOWN', message: 'Device acts for no bot of this team' };
    const sponsor = bot.sponsor ? this.registry?.principals?.find((principal) => principal.principalId === bot.sponsor) : undefined;
    const refusal = botSignInRefusal({ name: bot.displayName ?? bot.principalId, sponsor: sponsor ? { principalId: sponsor.principalId, name: sponsor.displayName ?? sponsor.principalId } : null });
    return refusal === null ? null : { code: 'BOT_BLOCKED', message: refusal };
  }

  /**
   * The principal a verified device acts as: a grant anchored on a principal acts as it; otherwise the nearest device in
   * its issuer chain with a `device_principal` row, else the owner (the account ID). Read from the registry on every
   * request, never memoized: a mapping change does not change the chain key.
   */
  private principal(registry: DeviceRegistry, deviceId: string): string {
    let current: string | null = deviceId;
    for (let depth = 0; current !== null && depth <= MAX_DELEGATION_DEPTH; depth++) {
      const record = this.resolve(current);
      if (record?.invite.issuer.kind === 'principal') return record.invite.issuer.principalId;
      const mapped = registry.devicePrincipal(current);
      if (mapped !== null) return mapped;
      current = record?.invite.issuer.kind === 'device' ? record.invite.issuer.deviceId : null;
    }
    return registry.userId;
  }

  /**
   * The principal a stored person attribution names; null without a registry. Attributions written before they named
   * principals hold the acting device's ID, which resolves as `authorizeRequest` resolves it: through its issuer
   * chain's `device_principal` rows, else to the owner. Any other ID that names no principal resolves the same way.
   */
  attributedPrincipal(id: string): string | null {
    const registry = this.registry;
    if (!registry) return null;
    return id === registry.userId || registry.principals?.some((principal) => principal.principalId === id) ? id : this.principal(registry, id);
  }

  /**
   * The principal behind a stored ID that may name no person, such as a journal entry's author (an agent's
   * `conversation:` ID, `environment`): a registered device's ID resolves as `attributedPrincipal` resolves it; any
   * other ID is returned unchanged.
   */
  authorPrincipal(id: string): string {
    const registry = this.registry;
    return registry?.device(id) ? this.principal(registry, id) : id;
  }

  /** The principal a device acts as, resolved as `authorizeRequest` resolves it, and that principal's account role (an
   * Owner on vaults older than account roles); null without a registry. */
  devicePrincipal(deviceId: string): { principalId: string; accountRole: AccountRole } | null {
    const registry = this.registry;
    if (!registry) return null;
    const principalId = this.principal(registry, deviceId);
    return { principalId, accountRole: registry.principals?.find((record) => record.principalId === principalId)?.accountRole ?? 'owner' };
  }

  /** `maxAgeMs` is the clock window: `SIGNED_UPLOAD_MAX_AGE_MS` only for a buffered `data.put`. */
  authorizeControl(request: unknown, capability: MachineCapability, maxAgeMs: number, now: number): DeviceVerdict<{ machineId: string; generation: number }> {
    if (!this.registry) return reject('VAULT_UNCONFIGURED', 'Vault is not configured', true);
    const parsed = signedControlRequestSchema.safeParse(request);
    if (!parsed.success || parsed.data.userId !== this.registry.userId) return reject('INVALID_REQUEST', 'Control request is invalid');
    const machine = this.machine(parsed.data.machineId, now);
    if (!machine || !verifySignedControlRequest(parsed.data, credentialProtocolBase64.decode(machine.signingPublicKey))) {
      return reject('DEVICE_UNAUTHORIZED', 'Device is not authorized', true);
    }
    if (!machine.capabilities.includes(capability)) return reject('ACCESS_DENIED', `Device lacks ${capability}`);
    if (Math.abs(now - parsed.data.timestamp) > maxAgeMs) return reject(SIGNED_REQUEST_EXPIRED_CODE, SIGNED_REQUEST_EXPIRED_MESSAGE);
    return { status: 'ok', value: { machineId: machine.machineId, generation: machine.generation } };
  }

  /** A subscription admitted at `generation` stays live while that exact credential holds the capability. */
  controlSubscription(input: { userId: string; machineId: string; generation: number }, capability: MachineCapability, now: number): boolean {
    const machine = this.machine(input.machineId, now);
    return input.userId === this.registry?.userId && machine?.generation === input.generation && machine.capabilities.includes(capability);
  }

  /**
   * Signed device request (`x-gitspace-device`). `body: null` authenticates only the
   * signed digest; the receiver of the streamed body checks it.
   */
  authorizeRequest(input: {
    header: string | null;
    method: string;
    target: string;
    body: Uint8Array | null;
    capabilities: readonly DeviceCapability[];
    browserOnly?: boolean;
    accountScope: boolean;
  }, now: number): DeviceVerdict<{ device: VerifiedDevice; principalId: string; accountRole: AccountRole; joinPending: boolean; bodySha256: string }> {
    if (!this.registry) return reject('RPC_FORBIDDEN', 'The team’s credential authority does not own this tenant', true);
    const header = input.header ? decodeSignedRpcHeader(input.header) : null;
    if (!header) return reject('RPC_UNAUTHORIZED', 'Device signature is missing or invalid');
    const record = this.resolve(header.deviceId);
    const anchor = record ? this.anchorRefusal(record) : null;
    if (anchor) return reject(anchor.code, anchor.message);
    const device = this.device(header.deviceId, now);
    // Every method names a missing grant, so a browser holding a revoked key drops it on its first request.
    if (!device) return reject('RPC_DEVICE_UNKNOWN', 'Device grant is unknown, expired or revoked', this.resolve(header.deviceId) === null);
    const signed = input.body === null
      ? verifyRpcDigestSignature(header, { method: input.method, path: input.target }, device.signingPublicKey)
      : verifyRpcSignature(header, { method: input.method, path: input.target, body: input.body }, device.signingPublicKey);
    if (!signed) return reject('RPC_UNAUTHORIZED', 'Device signature does not match the request');
    if ((input.browserOnly && device.kind !== 'browser') || (input.accountScope && device.scope.kind !== 'user')
      || !input.capabilities.every((capability) => device.capabilities.includes(capability))) {
      return reject('RPC_FORBIDDEN', 'Device is out of scope or lacks permission');
    }
    if (Math.abs(now - header.timestamp) > SIGNED_REQUEST_MAX_AGE_MS) return reject(SIGNED_REQUEST_EXPIRED_CODE, SIGNED_REQUEST_EXPIRED_MESSAGE);
    const principalId = this.principal(this.registry, device.deviceId);
    // A vault older than the principal tables lists none; every device then acts as the owner.
    const principal = this.registry.principals?.find((record) => record.principalId === principalId);
    if (this.registry.principals && !principal) return reject('PRINCIPAL_UNKNOWN', 'Device acts for no person of this team');
    if (principal?.status === 'removed') return reject('PRINCIPAL_REMOVED', 'This person was removed from the team');
    return { status: 'ok', value: { device, principalId, accountRole: principal?.accountRole ?? 'owner', joinPending: principal?.joinPending === true, bodySha256: header.bodySha256 } };
  }

  /**
   * A machine grant is current when it verifies (root-paired, or a self-signed claim
   * matching a managed row exactly) and names the stored keys, generation and capability.
   */
  authorizeRelayGrant(input: SignedCredentialAuthorityGrant, capability: 'space.control' | 'storage.access', now: number): DeviceVerdict<{ grant: CredentialAuthorityGrant }> {
    const rootKey = this.rootKey;
    if (!this.registry || !rootKey) return reject('VAULT_UNCONFIGURED', 'Vault is not configured', true);
    const chain = this.chain(input.grant.issuerDeviceId ?? null);
    // Only the very grant the vault registered is vouched for by an issuer its person's removal revoked since.
    const stored = this.registry.machine(input.grant.machineId);
    const registeredAt = stored?.grant?.signature === input.signature ? stored.registeredAt : undefined;
    const verified = this.remember(this.memo?.grants, `${JSON.stringify(input)}${chain.key}:${registeredAt ?? ''}`, now, () => {
      const rooted = verifyCredentialAuthorityGrant(input, rootKey, now, this.resolve, registeredAt);
      const managed = rooted ? null : verifyManagedDeviceGrant(input, now);
      const grant = rooted ?? managed;
      return { value: grant ? { grant, managed: managed !== null } : null, until: grant ? Math.min(grant.expiresAt ?? Infinity, rooted ? chain.expiresAt : Infinity) : Infinity };
    });
    if (!verified || verified.grant.userId !== this.registry.userId) return reject('DEVICE_UNAUTHORIZED', 'Device grant is invalid');
    const { grant } = verified;
    const row = this.registry.machine(grant.machineId);
    const superseded = row === null || row.generation < grant.generation;
    if (verified.managed && (!row || row.grant !== null || JSON.stringify(row.capabilities) !== JSON.stringify(grant.capabilities))) {
      return reject('DEVICE_UNAUTHORIZED', 'Device grant is not a current managed device credential', superseded);
    }
    const machine = this.machine(grant.machineId, now);
    if (!machine || machine.generation !== grant.generation
      || machine.signingPublicKey !== grant.signingPublicKey
      || machine.exchangePublicKey !== grant.exchangePublicKey
      || !grant.capabilities.includes(capability)
      || !machine.capabilities.includes(capability)) {
      return reject('DEVICE_UNAUTHORIZED', 'Device grant is revoked, superseded, or lacks the required capability', superseded);
    }
    return { status: 'ok', value: { grant } };
  }

  /** `GitSpace` relay authorization signed by an enrolled machine's own key. */
  authorizeMachineRelay(header: string | null, target: string, machineId: string, now: number): DeviceVerdict<{ machineId: string }> {
    const machine = this.machine(machineId, now);
    if (!machine || machine.capabilities.length === 0) return reject('DEVICE_UNAUTHORIZED', 'Machine is not enrolled', machine === null);
    const verified = verifyRelayAuthorization({ header, signingPublicKey: machine.signingPublicKey, target, now, maxSkewMs: SIGNED_REQUEST_MAX_AGE_MS });
    if (verified.status === 'error') return verified.error.expired ? reject(SIGNED_REQUEST_EXPIRED_CODE, SIGNED_REQUEST_EXPIRED_MESSAGE) : reject('DEVICE_UNAUTHORIZED', verified.error.message, true);
    return { status: 'ok', value: { machineId } };
  }

  /** Account-scoped browser write authority, bounded by the earliest expiry in its issuer chain. */
  serviceDeviceAuthority(deviceId: string, now: number): { expiresAt: number | null } | null {
    const device = this.device(deviceId, now);
    if (!device || device.kind !== 'browser' || device.scope.kind !== 'user' || !device.capabilities.includes('rpc.write')) return null;
    const expiresAt = Math.min(device.expiresAt ?? Infinity, this.chain(deviceId).expiresAt);
    return { expiresAt: expiresAt === Infinity ? null : expiresAt };
  }
}

/** One loaded snapshot: verification plus the account state read with it. */
export class DeviceAuthorityView extends DeviceVerifier {
  constructor(registry: DeviceRegistry | null, memo: Memo, readonly account: DeviceAuthoritySnapshot['account']) {
    super(registry, memo);
  }
}

export function snapshotRegistry(snapshot: DeviceRegistrySnapshot): DeviceRegistry {
  const machines = new Map(snapshot.machines.map((machine) => [machine.machineId, machine]));
  const devices = new Map(snapshot.devices.map((record) => [record.binding.deviceId, record]));
  const devicePrincipals = new Map((snapshot.devicePrincipals ?? []).map((row) => [row.deviceId, row.principalId]));
  return {
    userId: snapshot.userId,
    rootPublicKey: snapshot.rootPublicKey,
    principals: snapshot.principals,
    machine: (machineId) => machines.get(machineId) ?? null,
    device: (deviceId) => devices.get(deviceId) ?? null,
    devicePrincipal: (deviceId) => devicePrincipals.get(deviceId) ?? null,
  };
}

interface Entry { id: number; startedAt: number; view: DeviceAuthorityView }

export class DeviceAuthorityCache {
  private entry: Entry | null = null;
  private started = 0;
  private invalidatedThrough = 0;
  private inflight: { id: number; startedAt: number; promise: Promise<void> } | null = null;
  private queued: Promise<void> | null = null;
  private readonly memo: Memo = { machines: new Map(), devices: new Map(), grants: new Map() };
  private readonly now: () => number;
  private readonly keepAlive: (promise: Promise<unknown>) => void;

  constructor(private readonly load: () => Promise<DeviceAuthoritySnapshot>, options: { now?: () => number; keepAlive?: (promise: Promise<unknown>) => void } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.keepAlive = options.keepAlive ?? (() => {});
  }

  /** Neither invalidated by a credential change nor older than the stale limit. */
  private usable(entry: Entry): boolean {
    return entry.id > this.invalidatedThrough && this.now() - entry.startedAt < DEVICE_AUTHORITY_MAX_STALE_MS;
  }

  /** The current view, refreshed in the background once it is older than the refresh period; null when none is usable. */
  async current(): Promise<DeviceAuthorityView | null> {
    const entry = this.entry;
    if (!entry || !this.usable(entry)) return this.refreshed(Math.max(entry?.id ?? 0, this.invalidatedThrough));
    if (this.now() - entry.startedAt >= DEVICE_AUTHORITY_REFRESH_MS) this.refresh(entry.id).catch(() => {});
    return entry.view;
  }

  /**
   * A view loaded after this call began, or the current usable view if that load
   * fails. Used when a credential is missing: it may have just enrolled.
   */
  async refreshed(after = this.started): Promise<DeviceAuthorityView | null> {
    await this.refresh(after).catch(() => {});
    const entry = this.entry;
    return entry && this.usable(entry) ? entry.view : null;
  }

  /** The vault changed a credential: views loaded before now are never served again. */
  invalidate(): void {
    this.invalidatedThrough = this.started;
  }

  /** Coalesces onto a load started after `after`; at most one more is queued behind a running one. */
  private refresh(after: number): Promise<void> {
    if (this.inflight && this.now() - this.inflight.startedAt > LOAD_ABANDON_MS) {
      this.inflight = null;
      this.queued = null;
    }
    const inflight = this.inflight;
    if (!inflight) return this.start();
    if (inflight.id > after) return inflight.promise;
    this.queued ??= inflight.promise.catch(() => {}).then(() => {
      this.queued = null;
      return this.start();
    });
    return this.queued;
  }

  private start(): Promise<void> {
    const id = ++this.started;
    const startedAt = this.now();
    const promise = this.load().then((snapshot) => {
      if (this.entry && this.entry.id > id) return;
      this.entry = { id, startedAt, view: new DeviceAuthorityView(snapshot.registry ? snapshotRegistry(snapshot.registry) : null, this.memo, snapshot.account) };
    }).finally(() => {
      if (this.inflight?.id === id) this.inflight = null;
    });
    this.inflight = { id, startedAt, promise };
    this.keepAlive(promise.catch(() => {}));
    return promise;
  }
}

async function loadDeviceAuthority(env: Env): Promise<DeviceAuthoritySnapshot> {
  const [registry, authorization, record] = await Promise.all([
    repeatedRead(() => accountObject(env.CREDENTIALS, env.ACCOUNT_ID).deviceRegistrySnapshot()),
    repeatedRead<AccountAuthorization>(async () => accountObject(env.ACCOUNT_STATE, 'account').authorization(env.ACCOUNT_ID)),
    repeatedRead(() => accountObject(env.ACCOUNT_STATE, 'account').get(env.ACCOUNT_ID)),
  ]);
  // A vault that does not own this tenant authorizes nothing here.
  const owned = registry?.userId === env.ACCOUNT_ID && registry.rootPublicKey === env.AUTH_PUBLIC_KEY;
  return { registry: owned ? registry : null, account: { authorization, record } };
}

let shared: DeviceAuthorityCache | null = null;

/** The isolate's cache. Worker requests and Durable Objects of this tenant share it. */
export function deviceAuthority(env: Env): DeviceAuthorityCache {
  shared ??= new DeviceAuthorityCache(() => loadDeviceAuthority(env), { keepAlive: waitUntil });
  return shared;
}

/** The MCP client a device is, by its label (Q-A8), as notes, prompts and Chatter posts keep it; null for a browser. */
export function clientLabel(device: VerifiedDevice | null): string | null {
  return device?.kind === 'client' ? device.label : null;
}

/** Called by the vault after it changes a credential; other isolates converge within one refresh. */
export function invalidateDeviceAuthority(): void {
  shared?.invalidate();
}

export function deviceAuthorityUnavailable(): CredentialVaultResult<never> {
  return { status: 'error', error: { code: DEVICE_AUTHORITY_UNAVAILABLE, message: DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE } };
}

/** Runs `check` on the cached view, once more on a fresh load when the credential may have just enrolled. */
export async function withDeviceAuthority<T>(env: Env, check: (view: DeviceAuthorityView, now: number) => DeviceVerdict<T>): Promise<CredentialVaultResult<T>> {
  const cache = deviceAuthority(env);
  const view = await cache.current();
  if (!view) return deviceAuthorityUnavailable();
  let verdict = check(view, Date.now());
  if (verdict.status === 'error' && verdict.miss) {
    const fresh = await cache.refreshed();
    if (fresh) verdict = check(fresh, Date.now());
  }
  return verdict.status === 'ok' ? verdict : { status: 'error', error: verdict.error };
}

/**
 * Folds stored person attributions (`DeviceVerifier.attributedPrincipal`) through the isolate's cached registry. A
 * tenant whose vault has no registry maps no device to another principal, so every ID is then the owner's.
 */
export async function attributedPrincipals(env: Env): Promise<(id: string) => string> {
  const view = await deviceAuthority(env).current();
  if (!view) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
  return (id) => view.attributedPrincipal(id) ?? env.ACCOUNT_ID;
}

/** Folds stored IDs that may name no person (`DeviceVerifier.authorPrincipal`) through the isolate's cached registry. */
export async function authorPrincipals(env: Env): Promise<(id: string) => string> {
  const view = await deviceAuthority(env).current();
  if (!view) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
  return (id) => view.authorPrincipal(id);
}
