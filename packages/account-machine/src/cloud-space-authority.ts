import { machineDeploymentStatusSchema, machineExecutionAdmissionSchema, RELEASE_UPDATING, releaseRecordSchema, tenantDesiredSchema, type LaunchProgress, type LauncherStartedInput, type MachineDeploymentStatus, type machineProtocolInputSchema, type MachineExecutionAdmission } from '@gitspace/protocol/deployment';
import { z } from 'zod';
import type { ProjectCopyReport } from './project-lifecycle.js';
import { collectBytes, streamBytes, WorkspaceDomainError, WorkspaceFailureSchema } from '@gitspace/protocol-workspace';
import {
  createServerClock,
  createSignedControlRequest,
  DATA_PUT_MAX_BYTES,
  type HostedRouteLease,
  type HostedRoutes,
  type HostedServiceRoute,
  type CloudProjectSummary,
  type CloudWorkspaceDefinition,
  type ControlOperation,
  type ReleaseRecord,
  type ReleaseTarget,
  type StageReleaseInput,
  type TenantDesired,
  type GitIdentityDocument,
  type GitIdentityUpdate,
  type McpAuditEvent,
  type McpConnection,
  type McpConnectionStatus,
  type DeviceGrantRecord,
  type ProjectEvent,
  type ProjectMcpGrant,
  type ServerClock,
  type SignedControlRequest,
  type UserSettings,
} from '@gitspace/protocol';
import { hashBytes, verifiedBytes, type BlobHash, type DataWorkspace, type StreamingBlobStore } from './checkpoint-blobs.js';
import type { EffectiveSecretMetadata } from '@gitspace/protocol/rpc-contract';
import { EnvironmentRevisionTerminalSchema, type EnvironmentRevisionTerminal } from '@gitspace/protocol/environment-revisions';
import { ProjectHomeScriptSchema, ProjectHomeStartSchema, type ProjectHomeFinishInput, type ProjectHomeScript, type ProjectHomeStart, type ProjectHomeStartInput } from '@gitspace/protocol/project-home';
import { machineCommandsReadSchema, type MachineCommandsRead } from '@gitspace/protocol/machine-commands';
import { cloudResponseRay, withCloudRequestDiagnostics, type UploadDiagnostics } from './cloud-request-diagnostics.js';
import { EnvironmentError, EnvironmentFailureSchema, ProjectMachineProfilesSchema, ServiceTokenGrantSchema, SignedCallersSchema, type EnvironmentLifecycleAuthority, type HostedIngressRegistration, type LifecycleMutation, type LifecycleState, type LifecycleRunLog, type ProjectMachineProfile, type ServiceIngressGroup, type ServiceTokenGrant, type ServiceTokenRequest } from '@gitspace/protocol-environment';

export class CloudSpaceAuthorityError extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CloudSpaceAuthorityError';
  }
}

export interface SignedCloudRequestOptions {
  baseUrl: string;
  userId: string;
  machineId: string;
  signingPrivateKey: Uint8Array;
  fetcher?: typeof fetch;
  /** One per machine process, shared by its clients; each client otherwise keeps its own. */
  clock?: ServerClock;
}

/** A client's options with the clock all of its requests sign with and learn from. */
export type CloudControlOptions = Omit<SignedCloudRequestOptions, 'clock'> & { clock: ServerClock };

export function cloudControlOptions(options: SignedCloudRequestOptions): CloudControlOptions {
  return { ...options, clock: options.clock ?? createServerClock() };
}

function signedRequest(options: CloudControlOptions, operation: ControlOperation, payload: Record<string, unknown>): SignedControlRequest {
  return createSignedControlRequest({
    userId: options.userId,
    machineId: options.machineId,
    operation,
    payload,
    signingPrivateKey: options.signingPrivateKey,
    timestamp: options.clock.now(),
  });
}

/** Every account response corrects the clock, so a re-signed expired request carries the account's time. */
async function cloudFetch(options: CloudControlOptions, input: URL, init: RequestInit): Promise<Response> {
  const response = await (options.fetcher ?? fetch)(input, init);
  options.clock.observe(response);
  return response;
}

function encodedRequest(request: SignedControlRequest): string {
  return Buffer.from(JSON.stringify(request)).toString('base64url');
}

function objectUrl(baseUrl: string, key: string): URL {
  if (!key || key.startsWith('/') || key.includes('..')) throw new Error(`Invalid application object key ${key}`);
  return new URL(`/v1/data/${key.split('/').map(encodeURIComponent).join('/')}`, baseUrl);
}

function ownedBuffer(bytes: Uint8Array): ArrayBuffer {
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  return owned.buffer;
}

const DATA_SHA256_HEADER = 'x-gitspace-sha256';
const DATA_SIZE_HEADER = 'content-length';
const dataFailureCodes: Record<string, string> = {
  'data.put': 'DATA_PUT_FAILED',
  'data.multipart.create': 'DATA_MULTIPART_FAILED',
  'data.multipart.part': 'DATA_PART_FAILED',
  'data.multipart.complete': 'DATA_MULTIPART_FAILED',
  'data.multipart.abort': 'DATA_MULTIPART_FAILED',
};

const transferMaxAttempts = 10;

const transferRetryCodes: Record<string, true> = {
  ECONNRESET: true, ECONNREFUSED: true, ECONNABORTED: true, EPIPE: true,
  ETIMEDOUT: true, EAI_AGAIN: true, ENETDOWN: true, ENETUNREACH: true,
  EHOSTUNREACH: true, ERR_NETWORK: true, ERR_SOCKET_CLOSED: true,
  UND_ERR_CONNECT_TIMEOUT: true, UND_ERR_SOCKET: true,
  ConnectionClosed: true, ConnectionRefused: true, Timeout: true, FailedToOpenSocket: true,
};

/** The HTTP status or transport code that makes an upload or download failure transient; null when it is permanent. */
function transientTransferCode(error: unknown): number | string | null {
  if (error instanceof CloudSpaceAuthorityError) {
    const status = error.details.status;
    return typeof status === 'number' && (status === 408 || status === 429 || (status >= 500 && status <= 599)) ? status : null;
  }
  for (let cause = error, depth = 0; cause instanceof Error && depth < 5; cause = cause.cause, depth += 1) {
    if (cause.name === 'AbortError') return null;
    if ('code' in cause && typeof cause.code === 'string' && Object.hasOwn(transferRetryCodes, cause.code)) return cause.code;
  }
  return null;
}

/** Whether a request to the account failed without its answer: it could not be reached, failed by itself (5xx), or
 * said it is finishing an update, which releases up to rc.130 say with a 400. The same request can succeed later. */
export function accountUnanswered(error: unknown): boolean {
  if (transientTransferCode(error) !== null) return true;
  if (error instanceof CloudSpaceAuthorityError) return error.message.includes(RELEASE_UPDATING);
  return error instanceof Error && (error.name === 'TimeoutError' || ('code' in error && error.code === 'ENOTFOUND'));
}

/** The Worker checks signature age before acting, so an expired request changed nothing and may be re-signed. */
function requestExpired(error: unknown): boolean {
  return error instanceof CloudSpaceAuthorityError && error.details.code === 'REQUEST_EXPIRED';
}

const controlErrorMaxBytes = 8 * 1024;
const controlErrorResponseSchema = z.object({
  status: z.literal('error'),
  error: z.union([EnvironmentFailureSchema, z.object({
    code: z.string().min(1).max(128),
    message: z.string().min(1).max(2048),
    size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    maxBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    declaredSize: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  })]),
});

async function readControlError(response: Response): Promise<z.infer<typeof controlErrorResponseSchema>['error'] | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  // A server that sends headers but stalls its body must not block the failure or retry.
  const deadline = setTimeout(() => { void reader.cancel().catch(() => undefined); }, 1_000);
  try {
    if (Number(response.headers.get('content-length')) > controlErrorMaxBytes) return null;
    const bytes = new Uint8Array(controlErrorMaxBytes);
    let length = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value.byteLength > controlErrorMaxBytes - length) return null;
      bytes.set(chunk.value, length);
      length += chunk.value.byteLength;
    }
    const parsed = controlErrorResponseSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes.subarray(0, length))));
    return parsed.success ? parsed.data.error : null;
  } catch {
    // A broken error body must not replace the HTTP status or change its retry policy.
    return null;
  } finally {
    clearTimeout(deadline);
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Plaintext tenant objects through the signed data endpoint; the account encrypts them at rest under their scope. */
export class CloudDataCheckpointBlobStore implements StreamingBlobStore {
  private readonly options: CloudControlOptions;

  constructor(options: SignedCloudRequestOptions) {
    this.options = cloudControlOptions(options);
  }

  async put(key: string, bytes: Uint8Array, workspace?: DataWorkspace): Promise<BlobHash> {
    const hash = hashBytes(bytes);
    if (bytes.byteLength > DATA_PUT_MAX_BYTES) {
      return this.putStream(key, (async function* () { yield bytes; })(), { size: bytes.byteLength, hash }, workspace);
    }
    const url = objectUrl(this.options.baseUrl, key);
    const scoped = { ...workspace };
    // Snapshot once so every attempt verifies and uploads the same immutable content.
    const body = ownedBuffer(bytes);
    return this.withUploadRetries(key, body.byteLength, url, async (uploadDiagnostics) => {
      // A prior PUT may have committed even when its response was lost.
      const head = signedRequest(this.options, 'data.head', { key, hash, ...scoped });
      const exists = await withCloudRequestDiagnostics(head, async (diagnostics) => {
        const fetchStarted = performance.now();
        const response = await cloudFetch(this.options, url, {
          method: 'HEAD',
          headers: { 'x-gitspace-control': encodedRequest(head), ...diagnostics.headers },
        });
        diagnostics.responseHeadersMs = performance.now() - fetchStarted;
        diagnostics.response = response;
        diagnostics.stage = 'http';
        if (response.status === 404) {
          void response.body?.cancel().catch(() => undefined);
          return false;
        }
        if (response.status !== 200) {
          const serverError = await readControlError(response);
          throw new CloudSpaceAuthorityError(
            'DATA_HEAD_FAILED',
            `Application object metadata ${key} failed with ${response.status}${serverError ? `: ${serverError.code}: ${serverError.message}` : ''}`,
            { ...serverError, key, status: response.status },
          );
        }
        void response.body?.cancel().catch(() => undefined);
        diagnostics.stage = 'integrity';
        if (response.headers.get(DATA_SHA256_HEADER) !== hash || response.headers.get(DATA_SIZE_HEADER) !== String(body.byteLength)) {
          throw new CloudSpaceAuthorityError('DATA_INTEGRITY_FAILED', `Application object ${key} metadata does not match the upload`, { key, status: response.status });
        }
        return true;
      }, uploadDiagnostics);
      if (exists) return hash;
      // PUT signs its own operation, plaintext hash and size; the account refuses a body that does not match them.
      const request = signedRequest(this.options, 'data.put', { key, hash, size: body.byteLength, ...scoped });
      const response = await this.send(request, url, 'PUT', body, uploadDiagnostics);
      await response.body?.cancel().catch(() => undefined);
      return hash;
    });
  }

  async putStream(key: string, source: AsyncIterable<Uint8Array>, expected: { size: number; hash: string }, workspace?: DataWorkspace): Promise<BlobHash> {
    const { size } = expected;
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('Application object size is invalid');
    if (size <= DATA_PUT_MAX_BYTES) {
      const bytes = await collectBytes(source, size);
      if (bytes.byteLength !== size) throw new Error(`Application object ${key} source has an unexpected size`);
      if (hashBytes(bytes) !== expected.hash) throw new Error(`Application object ${key} source failed integrity verification`);
      return this.put(key, bytes, workspace);
    }
    const scoped = { ...workspace };
    // The account records the declared hash and size at creation; complete refuses an object that does not match them.
    const created = z.object({ uploadId: z.string().min(1), partBytes: z.number().int().positive() })
      .parse(await this.dataCall('data.multipart.create', 'POST', key, { hash: expected.hash, size, ...scoped }));
    try {
      const hasher = new Bun.CryptoHasher('sha256');
      const parts: Array<{ partNumber: number; etag: string }> = [];
      let buffer = new Uint8Array(Math.min(created.partBytes, size));
      let filled = 0;
      let total = 0;
      for await (const input of source) {
        if (input.byteLength > size - total) throw new Error(`Application object ${key} source exceeds its size`);
        total += input.byteLength;
        hasher.update(input);
        for (let offset = 0; offset < input.byteLength;) {
          const count = Math.min(buffer.byteLength - filled, input.byteLength - offset);
          buffer.set(input.subarray(offset, offset + count), filled);
          filled += count;
          offset += count;
          if (filled === buffer.byteLength) {
            // Every part but the last has exactly partBytes; the source's own chunking does not matter.
            parts.push(await this.uploadPart(key, created.uploadId, parts.length + 1, buffer, scoped));
            buffer = new Uint8Array(Math.min(created.partBytes, size - total + (input.byteLength - offset)));
            filled = 0;
          }
        }
      }
      const hash: BlobHash = `sha256:${hasher.digest('hex')}`;
      if (total !== size) throw new Error(`Application object ${key} source has an unexpected size`);
      if (hash !== expected.hash) throw new Error(`Application object ${key} source failed integrity verification`);
      const completed = z.object({ hash: z.string(), size: z.number() })
        .parse(await this.dataCall('data.multipart.complete', 'POST', key, { uploadId: created.uploadId, parts, ...scoped }));
      if (completed.hash !== hash || completed.size !== size) throw new CloudSpaceAuthorityError('DATA_INTEGRITY_FAILED', `Application object ${key} completed with different content`, { key });
      return hash;
    } catch (error) {
      // An unfinished upload never becomes an object; aborting only frees its parts sooner.
      await this.dataCall('data.multipart.abort', 'DELETE', key, { uploadId: created.uploadId, ...scoped }).catch(() => undefined);
      throw error;
    }
  }

  /** Bounded retries of transient failures; every attempt verifies its bytes, so a mismatch or missing object is final. */
  async get(key: string, expectedHash?: string, maxBytes = 64 * 1024 * 1024, workspace?: DataWorkspace): Promise<Uint8Array | null> {
    for (let index = 0; ; index += 1) {
      try {
        const source = await this.download(key, { maxBytes, ...(expectedHash === undefined ? {} : { hash: expectedHash }), ...(workspace === undefined ? {} : { workspace }) });
        return source === null ? null : await collectBytes(source, maxBytes);
      } catch (error) {
        const code = transientTransferCode(error);
        // The last attempt's error is the one reported.
        if (index + 1 >= transferMaxAttempts || code === null) throw error;
        console.warn(JSON.stringify({ event: 'data_get_retry', key, attempt: index + 1, maxAttempts: transferMaxAttempts, code }));
        await Bun.sleep(Math.min(250 * 2 ** index, 5_000));
      }
    }
  }

  getStream(key: string, expected: { hash?: string; size: number }, workspace?: DataWorkspace): Promise<AsyncIterable<Uint8Array> | null> {
    return this.download(key, { ...expected, maxBytes: expected.size, ...(workspace === undefined ? {} : { workspace }) });
  }

  /**
   * Plaintext whose recorded hash and size match the expected ones; the last pull fails unless the bytes match too.
   * Drive objects name the workspace whose attachment authorizes the read.
   */
  private async download(key: string, expected: { hash?: string; size?: number; maxBytes: number; workspace?: DataWorkspace }): Promise<AsyncIterable<Uint8Array> | null> {
    const { maxBytes, workspace } = expected;
    for (let resigned = false; ; resigned = true) {
      const request = signedRequest(this.options, 'data.get', {
        key, ...(expected.hash === undefined ? {} : { hash: expected.hash }),
        ...(workspace === undefined ? {} : { projectId: workspace.projectId, workspaceId: workspace.workspaceId }),
      });
      try {
        return await withCloudRequestDiagnostics(request, async (diagnostics) => {
          const response = await cloudFetch(this.options, objectUrl(this.options.baseUrl, key), {
            headers: { 'x-gitspace-control': encodedRequest(request), ...diagnostics.headers },
          });
          diagnostics.response = response;
          diagnostics.stage = 'http';
          if (response.status === 404) {
            void response.body?.cancel().catch(() => undefined);
            return null;
          }
          if (!response.ok) {
            const serverError = await readControlError(response);
            const cfRay = cloudResponseRay(response);
            // Carry safe correlation in the Error message too: release reports retain only that string.
            throw new CloudSpaceAuthorityError(
              'DATA_GET_FAILED',
              `Application object download ${key} failed with ${response.status}${serverError ? `: ${serverError.code}: ${serverError.message}` : ''}`
                + ` (machine=${request.machineId} operation=${request.operation} request=${request.nonce}${cfRay ? ` cf-ray=${cfRay}` : ''})`,
              { ...serverError, key, status: response.status, machineId: request.machineId, operation: request.operation, requestId: request.nonce, ...(cfRay ? { cfRay } : {}) },
            );
          }
          diagnostics.stage = 'integrity';
          const recorded = { hash: response.headers.get(DATA_SHA256_HEADER) ?? '', size: Number(response.headers.get(DATA_SIZE_HEADER) ?? Number.NaN) };
          const mismatch = !/^sha256:[a-f0-9]{64}$/u.test(recorded.hash) || !Number.isSafeInteger(recorded.size) || recorded.size < 0
            || (expected.hash !== undefined && recorded.hash !== expected.hash) || (expected.size !== undefined && recorded.size !== expected.size);
          if (mismatch || recorded.size > maxBytes) {
            void response.body?.cancel().catch(() => undefined);
            if (mismatch) throw new CloudSpaceAuthorityError('DATA_INTEGRITY_FAILED', `Application object ${key} does not carry the expected hash and size`, { key, status: response.status });
            throw new CloudSpaceAuthorityError('DATA_OBJECT_TOO_LARGE', `Application object ${key} exceeds ${maxBytes} bytes`, { key, size: recorded.size, maxBytes });
          }
          diagnostics.stage = 'response-body';
          return verifiedBytes(response.body ? streamBytes(response.body) : (async function* () { /* Empty object. */ })(), recorded, `Application object ${key}`);
        });
      } catch (error) {
        if (resigned || !requestExpired(error)) throw error;
      }
    }
  }

  private async uploadPart(key: string, uploadId: string, partNumber: number, bytes: Uint8Array, scoped: Partial<DataWorkspace>): Promise<{ partNumber: number; etag: string }> {
    const url = objectUrl(this.options.baseUrl, key);
    const body = ownedBuffer(bytes);
    const hash = hashBytes(bytes);
    return this.withUploadRetries(key, body.byteLength, url, async (uploadDiagnostics) => {
      const request = signedRequest(this.options, 'data.multipart.part', { key, uploadId, partNumber, hash, size: body.byteLength, ...scoped });
      const response = await this.send(request, url, 'PUT', body, uploadDiagnostics);
      const part = z.object({ status: z.literal('ok'), value: z.object({ partNumber: z.literal(partNumber), etag: z.string().min(1) }) }).parse(await response.json());
      return part.value;
    });
  }

  /** Sends one signed data request and fails on a non-success status; the caller owns the successful response. */
  private send(request: SignedControlRequest, url: URL, method: 'PUT' | 'POST' | 'DELETE', body: ArrayBuffer | null, uploadDiagnostics?: UploadDiagnostics): Promise<Response> {
    return withCloudRequestDiagnostics(request, async (diagnostics) => {
      const fetchStarted = performance.now();
      const response = await cloudFetch(this.options, url, {
        method,
        headers: {
          ...(body === null ? {} : { 'content-length': String(body.byteLength), 'content-type': 'application/octet-stream' }),
          'x-gitspace-control': encodedRequest(request),
          ...diagnostics.headers,
        },
        ...(body === null ? {} : { body }),
      });
      diagnostics.responseHeadersMs = performance.now() - fetchStarted;
      diagnostics.response = response;
      diagnostics.stage = 'http';
      if (!response.ok) {
        const serverError = await readControlError(response);
        throw new CloudSpaceAuthorityError(
          dataFailureCodes[request.operation] ?? 'DATA_REQUEST_FAILED',
          `Application object ${request.operation} ${String(request.payload.key)} failed with ${response.status}${serverError ? `: ${serverError.code}: ${serverError.message}` : ''}`,
          { ...serverError, key: request.payload.key, status: response.status },
        );
      }
      return response;
    }, uploadDiagnostics);
  }

  /** Bounded retries of one immutable upload: transient failures back off, one expired signature is re-signed. */
  private async withUploadRetries<T>(key: string, byteCount: number, url: URL, attempt: (diagnostics: UploadDiagnostics) => Promise<T>): Promise<T> {
    const uploadId = crypto.randomUUID();
    let resigned = false;
    for (let index = 0; ; index += 1) {
      try {
        return await attempt({ uploadId, objectKey: key, byteCount, attempt: index + 1, maxAttempts: transferMaxAttempts, targetOrigin: url.origin });
      } catch (error) {
        // A slow upload can outlive its signature; one fresh signature is enough, a second expiry is not transient.
        const expired = !resigned && requestExpired(error);
        if (index + 1 >= transferMaxAttempts || !(expired || transientTransferCode(error) !== null)) throw error;
        if (expired) {
          resigned = true;
          continue;
        }
        // Bound retries and preserve the last transport or HTTP error.
        await Bun.sleep(Math.min(250 * 2 ** index, 5_000));
      }
    }
  }

  /** A bodiless multipart request; its JSON value, or null for 204. */
  private async dataCall(operation: 'data.multipart.create' | 'data.multipart.complete' | 'data.multipart.abort', method: 'POST' | 'DELETE', key: string, payload: Record<string, unknown>): Promise<unknown> {
    for (let resigned = false; ; resigned = true) {
      const request = signedRequest(this.options, operation, { key, ...payload });
      try {
        const response = await this.send(request, objectUrl(this.options.baseUrl, key), method, null);
        if (response.status === 204) {
          await response.body?.cancel().catch(() => undefined);
          return null;
        }
        return z.object({ status: z.literal('ok'), value: z.unknown() }).parse(await response.json()).value;
      } catch (error) {
        // Rejected before the operation ran, so a freshly signed repeat cannot apply it twice.
        if (resigned || !requestExpired(error)) throw error;
      }
    }
  }
}

/** What a secret delivery is for (TEAMS-DESIGN §7): the person a run's scripts or a connection's bindings use the
 * secrets as (null: the account, for a run no person asked for), the channel (`team`: the connection is the team's,
 * which has no holder), and the lifecycle phase or connection its audit row names. */
export type SecretUse =
  | { readonly principalId: string | null; readonly channel: 'script'; readonly purpose: string }
  | { readonly principalId: string | null; readonly channel: 'connection'; readonly team: boolean; readonly purpose: string };

export interface FleetMachineDefinition {
  id: string;
  label: string;
  state: 'provisioning' | 'online' | 'sleeping' | 'offline' | 'resuming' | 'deleting' | 'error';
  rpcEndpoint: string | null;
  kind: 'physical' | 'sandbox';
  notes: string;
  provider: 'physical' | 'cloudflare-sandbox';
  desiredState: 'online' | 'offline' | 'removed';
  lifecycleRevision: number;
  operationId: string | null;
  error: string | null;
}


export class CloudSpaceCheckpointAuthority implements EnvironmentLifecycleAuthority {
  private readonly options: CloudControlOptions;

  constructor(options: SignedCloudRequestOptions) {
    this.options = cloudControlOptions(options);
  }

  getProject(projectId: string): Promise<CloudProjectSummary | null> {
    return this.call('project.get', { projectId });
  }

  /** Reports this machine's copy of the base branch to the account (`project.base.update`): Update base with a copy
   * that moved, was reset (`reset.kept` keeps the replaced head) or was current, returning the queued operation's id; or
   * a copy that diverged and was left (`diverged`), which is recorded and queues nothing (null). */
  updateProjectBase(projectId: string, copied: ProjectCopyReport): Promise<{ operationId: string | null }> {
    return this.call('project.base.update', { projectId, copied });
  }


  getLifecycleState(projectId: string, spaceId: string): Promise<LifecycleState> {
    return this.call('project.environment.get', { projectId, spaceId });
  }

  mutateLifecycleState(projectId: string, spaceId: string, input: LifecycleMutation): Promise<LifecycleState> {
    return this.call('project.environment.mutate', { projectId, spaceId, input });
  }

  getLifecycleRunLog(projectId: string, spaceId: string, runId: string, offset = 0): Promise<LifecycleRunLog> {
    return this.call('project.environment.runLog', { projectId, spaceId, runId, offset });
  }

  /** The project's current saved Environment revision's command environment; null while the project has none. */
  async environmentRevision(projectId: string): Promise<EnvironmentRevisionTerminal | null> {
    return EnvironmentRevisionTerminalSchema.nullable().parse(await this.call('project.environment.revision', { projectId }));
  }

  /** The current versions of the machine profiles the project's current saved revision names; null while it has none. */
  async machineProfiles(projectId: string): Promise<ProjectMachineProfile[] | null> {
    return ProjectMachineProfilesSchema.parse(await this.call('project.environment.profiles', { projectId }));
  }

  /** The Signed callers of the project's current saved Environment revision; null while it has none. */
  async signedCallers(projectId: string): Promise<ServiceIngressGroup[] | null> {
    return SignedCallersSchema.nullable().parse(await this.call('project.environment.signedCallers', { projectId }));
  }

  /** When the project's lifecycle was retired (its first saved or approved Environment revision); null until then. */
  async lifecycleRetiredAt(projectId: string): Promise<number | null> {
    return z.number().int().nullable().parse(await this.call('project.environment.retired', { projectId }));
  }

  /** The approved script version that fills the project's home now; null while there is none. */
  async projectHomeScript(projectId: string): Promise<ProjectHomeScript | null> {
    return ProjectHomeScriptSchema.nullable().parse(await this.call('project.home.get', { projectId }));
  }

  /** Records a run of it on this machine when one is due, and answers what the run needs. */
  async startProjectHome(input: ProjectHomeStartInput): Promise<ProjectHomeStart> {
    return ProjectHomeStartSchema.parse(await this.call('project.home.start', { ...input }));
  }

  /** Reports how that run ended and what it made. */
  async finishProjectHome(input: ProjectHomeFinishInput): Promise<void> {
    await this.call('project.home.finish', { ...input });
  }

  listProjectWorkspaces(projectId: string): Promise<CloudWorkspaceDefinition[]> {
    return this.call('project.workspaces.list', { projectId });
  }

  appendProjectEvent(input: Omit<ProjectEvent, 'offset' | 'createdAt'> & { projectId: string }): Promise<ProjectEvent> {
    const { projectId, ...event } = input;
    return this.call('project.events.append', { projectId, event });
  }

  listDeviceGrants(): Promise<DeviceGrantRecord[]> {
    return this.call('devices.list', {});
  }

  listHostedRoutes(projectId: string): Promise<HostedRoutes> {
    return this.call('project.routes.list', { projectId });
  }

  leaseHostedRoute(projectId: string, route: Omit<HostedServiceRoute, 'updatedAt'>): Promise<HostedRouteLease> {
    return this.call('project.routes.lease', { projectId, route });
  }

  /** Points the route's workspace URL at this machine's service and port, and leases it. */
  pinHostedRoute(projectId: string, route: Omit<HostedServiceRoute, 'updatedAt'>): Promise<HostedRouteLease> {
    return this.call('project.routes.pin', { projectId, route });
  }

  releaseHostedRoute(projectId: string, hostname: string, generation: number): Promise<boolean> {
    return this.call('project.routes.release', { projectId, hostname, generation });
  }

  /** Replaces the workspace's signed-caller registrations, from its running `cloud/provision` or `workspace/materialize` run. */
  registerHostedIngress(input: HostedIngressRegistration): Promise<{ hostnames: string[] }> {
    return this.call('project.routes.ingress', input);
  }

  async mintServiceToken(projectId: string, workspaceId: string, request: ServiceTokenRequest): Promise<ServiceTokenGrant> {
    return ServiceTokenGrantSchema.parse(await this.call('project.services.token', { projectId, workspaceId, request }));
  }

  listMachineDefinitions(): Promise<FleetMachineDefinition[]> {
    return this.call('catalog.machine.list', {});
  }

  /** What people set for the commands on this machine and of the projects it holds; null from an account on a release that
   * keeps none. */
  async getMachineCommands(): Promise<MachineCommandsRead | null> {
    try { return machineCommandsReadSchema.parse(await this.call('catalog.machine.commands', {})); }
    catch (error) {
      if (error instanceof CloudSpaceAuthorityError && error.code === 'BAD_REQUEST') return null;
      throw error;
    }
  }

  getUserSettings(): Promise<UserSettings> {
    return this.call('settings.get', {});
  }

  getGitIdentity(): Promise<GitIdentityDocument | null> {
    return this.call('settings.git.get', {});
  }

  updateGitIdentity(input: GitIdentityUpdate): Promise<GitIdentityDocument> {
    return this.call('settings.git.update', { ...input });
  }

  /** The values of `names` for `use`; the account checks each against its secret's rule and refuses naming why. */
  materializeProjectSecrets(projectId: string, names: string[], workspaceId: string | null, use: SecretUse): Promise<Record<string, string>> {
    return this.call('secrets.materialize', { projectId, names, workspaceId, ...(use.principalId === null ? {} : { principalId: use.principalId }), channel: use.channel, ...(use.channel === 'connection' ? { team: use.team } : {}), purpose: use.purpose });
  }

  listEffectiveSecrets(projectId: string, workspaceId: string | null): Promise<EffectiveSecretMetadata[]> {
    return this.call('secrets.effective.list', { projectId, workspaceId });
  }

  /** `owner`: the person whose store holds a connection pinned to this machine; absent, the account's store. */
  getMcpConnectionStatus(connectionId: string, owner?: string): Promise<McpConnection | null> {
    return this.call('mcp.connections.status', { connectionId, ...(owner === undefined ? {} : { owner }) });
  }

  recordMcpConnectionStatus(input: {
    connectionId: string;
    owner?: string;
    observedRevision: number;
    status: McpConnectionStatus;
    message?: string | null;
    serverFingerprint?: string | null;
    serverVersion?: string | null;
  }): Promise<McpConnection> {
    return this.call('mcp.connections.status', input);
  }

  listProjectMcpGrants(projectId: string): Promise<ProjectMcpGrant[]> {
    return this.call('project.mcp.grants.list', { projectId });
  }

  appendMcpAudit(event: Omit<McpAuditEvent, 'id' | 'principalId' | 'machineId' | 'createdAt'> & { owner?: string }): Promise<McpAuditEvent> {
    return this.call('mcp.audit.append', event);
  }

  async stageRelease(input: StageReleaseInput): Promise<ReleaseRecord> {
    return releaseRecordSchema.parse(await this.call('deploy.stage', input));
  }

  async launchRelease(sha: string, targets: ReleaseTarget[]): Promise<{ record: ReleaseRecord; desired: TenantDesired }> {
    try {
      return z.object({ record: releaseRecordSchema, desired: tenantDesiredSchema }).parse(await this.call('deploy.launch', { sha, targets }));
    } catch (error) {
      // Updating the Worker can reset its own response after selecting the release.
      // Read the outcome instead of repeating a deployment with external effects.
      const status = await this.deploymentStatus().catch(() => null);
      const record = status?.releases.find((release) => release.sha === sha);
      if (!status || !record || record.error !== null || targets.length === 0
        || !targets.every((target) => status.desired[target] === sha)
        || (targets.includes('worker') && (status.current.worker.sha !== sha || record.status.worker === 'failed'))) {
        throw error;
      }
      return { record, desired: status.desired };
    }
  }

  async deploymentStatus(): Promise<MachineDeploymentStatus> {
    return machineDeploymentStatusSchema.parse(await this.call('deploy.status', {}));
  }

  async reportLaunchProgress(progress: LaunchProgress): Promise<void> {
    await this.call('deploy.launchProgress', progress);
  }

  /** This process builds nothing yet: a launch it left running before `startedAt` is finished or interrupted. */
  async launcherStarted(input: LauncherStartedInput): Promise<void> {
    await this.call('deploy.launcherStarted', input);
  }

  async machineProtocol(input: z.input<typeof machineProtocolInputSchema>): Promise<MachineExecutionAdmission> {
    return machineExecutionAdmissionSchema.parse(await this.call('deploy.machineProtocol', input));
  }

  async reportMachineApplied(input: { sha: string; target: 'machine'; generation: string; status: 'applied' | 'failed'; error?: string }): Promise<ReleaseRecord> {
    return releaseRecordSchema.parse(await this.call('deploy.machineApplied', input));
  }

  /** Clear only the target that this healthy machine confirmed running from its channel artifact. */
  async reportMachineChannelApplied(input: { target: 'machine'; generation: string }): Promise<void> {
    await this.call('deploy.machineChannelApplied', input);
  }

  private async call<T = unknown>(operation: ControlOperation, payload: Record<string, unknown>): Promise<T> {
    for (let resigned = false; ; resigned = true) {
      const request = signedRequest(this.options, operation, payload);
      try {
        return await withCloudRequestDiagnostics(request, async (diagnostics) => {
          const response = await cloudFetch(this.options, new URL('/v1/control', this.options.baseUrl), {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...diagnostics.headers },
            body: JSON.stringify(request),
          });
          diagnostics.response = response;
          diagnostics.stage = 'response-body';
          // A failure in front of the account answers a page, not JSON.
          const body = await response.json().catch((error: unknown) => { if (response.ok) throw error; return {}; }) as { status?: unknown; value?: unknown; error?: { code?: unknown; message?: unknown; [key: string]: unknown } };
          diagnostics.stage = response.ok ? 'application' : 'http';
          if (!response.ok || body.status !== 'ok') {
            const environment = EnvironmentFailureSchema.safeParse(body.error);
            if (environment.success) throw new EnvironmentError(environment.data.code, environment.data.message, environment.data.context);
            const domainFailure = WorkspaceFailureSchema.safeParse(body.error);
            if (domainFailure.success) throw new WorkspaceDomainError(domainFailure.data);
            throw new CloudSpaceAuthorityError(
              typeof body.error?.code === 'string' ? body.error.code : 'CONTROL_FAILED',
              typeof body.error?.message === 'string' ? body.error.message : `Control operation failed with ${response.status}`,
              { ...body.error, status: response.status },
            );
          }
          return body.value as T;
        });
      } catch (error) {
        // Rejected before the operation ran, so a freshly signed repeat cannot apply it twice.
        if (resigned || !requestExpired(error)) throw error;
      }
    }
  }
}
