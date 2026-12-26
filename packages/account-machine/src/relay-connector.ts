import { MACHINE_EXECUTION_PROTOCOL_VERSION, machineNativePlatformSchema } from '@gitspace/protocol/deployment';
import { reportedMachineFeatures } from './command-sandbox.js';
import {
  RELAY_HEARTBEAT_INTERVAL_MS,
  RELAY_HEARTBEAT_MODE,
  RELAY_HEARTBEAT_TIMEOUT_MS,
  RELAY_NOTICE_MODE,
  RELAY_NOTICE_TOPICS,
  RELAY_PING_MESSAGE,
  RELAY_PONG_MESSAGE,
  RELAY_PROTOCOL_VERSION,
  TUNNEL_CHUNK_BYTES,
  createRelayAuthorization,
  createServerClock,
  decodeTunnelChunk,
  encodeTunnelChunk,
  parseMachineRelayMessage,
  type MachineLiveNotice,
  RELAY_TELEMETRY_INTERVAL_MS,
  type MachineTelemetrySample,
  type RelayNotice,
  type RelayNoticeTopic,
  type RelaySocketMessage,
} from '@gitspace/protocol';
import { coalesced } from './coalesced.js';
import { signedCredentialAuthorityGrantSchema, type SignedCredentialAuthorityGrant } from '@gitspace/protocol/credential-vault';
import { SERVICE_ASSERTION_HEADER, stripGitSpaceCredentials } from '@gitspace/protocol/service-access';

interface PendingRequest {
  method: string;
  path: string;
  headers: Array<[string, string]>;
  chunks: Uint8Array[];
}

export interface MachineRelayConnectorOptions {
  relayUrl: string;
  machineId: string;
  machineGrant: SignedCredentialAuthorityGrant;
  signingPrivateKey: Uint8Array;
  localOrigin: string;
  /** What the machine reports in `machineFeatures`, read for each connection; this process's own when absent. */
  features?: () => string[];
  /** Receives coalesced notices; the next batch waits for this one. Every opened connection first delivers all topics,
   * the catch-up for anything missed while disconnected. */
  onNotice?: (notices: RelayNotice[]) => Promise<void>;
  /** The relay found no tab watching a `liveNotice`; the observer of that resource may stop. */
  onUnwatched?: (notice: MachineLiveNotice) => void;
  /** Optional host telemetry sampler; when supplied, sends a snapshot on connect and every `RELAY_TELEMETRY_INTERVAL_MS`. */
  sampleTelemetry?: () => MachineTelemetrySample | null;
  onError?: (error: unknown) => void;
}

function encodedGrant(grant: SignedCredentialAuthorityGrant): string {
  const bytes = new TextEncoder().encode(JSON.stringify(signedCredentialAuthorityGrantSchema.parse(grant)));
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}
type BunWebSocket = WebSocket & { terminate(): void };
type BunWebSocketConstructor = new (url: string | URL, options: { headers: Record<string, string> }) => BunWebSocket;
const CONNECT_TIMEOUT_MS = 15_000;

/** Why the current socket was torn down; `code`/`reason` are the relay's close frame. */
interface RelayDisconnect {
  cause: 'close' | 'error' | 'connect-timeout' | 'heartbeat-timeout' | 'protocol' | 'send' | 'connect' | 'stop';
  error?: unknown;
  code?: number;
  reason?: string;
}

function socketUrl(relayUrl: string, machineId: string, features: readonly string[]): URL {
  const url = new URL(relayUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/+$/u, '')}/ws`;
  url.search = new URLSearchParams({ role: 'machine', id: machineId, heartbeat: RELAY_HEARTBEAT_MODE, notices: RELAY_NOTICE_MODE, machineProtocol: String(MACHINE_EXECUTION_PROTOCOL_VERSION), machinePlatform: machineNativePlatformSchema.parse(`${process.platform}-${process.arch}`), machineFeatures: features.join(',') }).toString();
  return url;
}

export class MachineRelayConnector {
  private socket: BunWebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private livenessTimer: ReturnType<typeof setTimeout> | null = null;
  private telemetryTimer: ReturnType<typeof setInterval> | null = null;
  private awaitingPong = false;
  private reconnectDelayMs = 500;
  private openedAt: number | null = null;
  private stopped = false;
  private readonly clock = createServerClock();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly forwarding = new Map<string, { controller: AbortController; path: string }>();
  private readonly serviceSockets = new Map<string, WebSocket>();
  /** Notices not yet delivered, one per topic and workspace. */
  private readonly notices = new Map<string, { topic: RelayNoticeTopic; workspaceId: string | undefined; projectId: string | undefined }>();
  private readonly deliver = coalesced(async () => {
    const pending = [...this.notices.values()];
    this.notices.clear();
    const byWorkspace = new Map<string | undefined, { topics: RelayNoticeTopic[]; projectId: string | undefined }>();
    for (const { topic, workspaceId, projectId } of pending) {
      const entry = byWorkspace.get(workspaceId);
      byWorkspace.set(workspaceId, { topics: [...entry?.topics ?? [], topic], projectId: projectId ?? entry?.projectId });
    }
    const batch = [...byWorkspace].map(([workspaceId, { topics, projectId }]): RelayNotice => ({ topics, ...(workspaceId === undefined ? {} : { workspaceId }), ...(projectId === undefined ? {} : { projectId }) }));
    if (batch.length) await this.options.onNotice?.(batch);
  });

  constructor(private readonly options: MachineRelayConnectorOptions) {}

  start(): void {
    if (this.socket || this.reconnectTimer) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnectTimer ?? undefined);
    this.reconnectTimer = null;
    if (this.socket) this.reconnect(this.socket, { cause: 'stop' });
  }

  private connect(): void {
    if (this.stopped) return;
    try {
      const url = socketUrl(this.options.relayUrl, this.options.machineId, this.options.features?.() ?? reportedMachineFeatures());
      const target = `${url.pathname}${url.search}`;
      const headers = {
        authorization: createRelayAuthorization(this.options.signingPrivateKey, target, this.clock.now()),
        'x-gitspace-machine-grant': encodedGrant(this.options.machineGrant),
      };
      const Socket = WebSocket as unknown as BunWebSocketConstructor;
      const socket = new Socket(url, { headers });
      this.socket = socket;
      this.livenessTimer = setTimeout(() => {
        this.reconnect(socket, { cause: 'connect-timeout', error: new Error('Machine relay connection timed out; reconnecting') });
      }, CONNECT_TIMEOUT_MS);
      socket.addEventListener('open', () => {
        if (this.socket !== socket) return;
        this.openedAt = Date.now();
        console.log(JSON.stringify({ event: 'relay_connected', at: new Date(this.openedAt).toISOString(), origin: url.origin }));
        this.heartbeat(socket);
        this.notice({ topics: [...RELAY_NOTICE_TOPICS] });
        this.startTelemetry(socket);
      });
      socket.addEventListener('message', (event) => {
        if (this.socket !== socket) return;
        void this.handleMessage(socket, typeof event.data === 'string' ? event.data : '')
          .catch((error) => this.reconnect(socket, { cause: 'protocol', error }));
      });
      socket.addEventListener('close', (event) => {
        this.reconnect(socket, {
          cause: 'close', code: event.code, reason: event.reason,
          error: new Error(`Machine relay closed (${event.code}: ${event.reason || 'no reason'}); reconnecting`),
        });
      });
      socket.addEventListener('error', () => {
        this.reconnect(socket, { cause: 'error', error: new Error('Machine relay socket failed; reconnecting') });
      });
    } catch (error) {
      if (this.socket) this.reconnect(this.socket, { cause: 'connect', error });
      else {
        this.options.onError?.(error);
        this.scheduleReconnect();
      }
    }
  }

  private reconnect(socket: BunWebSocket, disconnect: RelayDisconnect): void {
    if (this.socket !== socket) return;
    const now = Date.now();
    // Aborting transport does not roll back mutations. Never replay them on a new socket. A command keeps running: the
    // cloud sends its dispatch again and the executor answers with the command's result.
    const abortedRequests = this.forwarding.size;
    const discardedRequests = this.pending.size;
    const connectionAgeMs = this.openedAt === null ? null : now - this.openedAt;
    this.socket = null;
    const opened = this.openedAt !== null;
    this.openedAt = null;
    clearTimeout(this.livenessTimer ?? undefined);
    this.livenessTimer = null;
    clearInterval(this.telemetryTimer ?? undefined);
    this.telemetryTimer = null;
    this.awaitingPong = false;
    this.pending.clear();
    for (const forwarded of this.forwarding.values()) if (new URL(forwarded.path, this.options.localOrigin).pathname !== '/runtime/execute') forwarded.controller.abort();
    this.forwarding.clear();
    for (const service of this.serviceSockets.values()) service.close(1011, 'Machine relay disconnected');
    this.serviceSockets.clear();
    socket.terminate();
    const { cause, error, code, reason } = disconnect;
    console.warn(JSON.stringify({
      event: 'relay_closed', at: new Date(now).toISOString(), cause,
      ...(code === undefined ? {} : { code, reason: reason ?? '' }),
      connectionAgeMs, abortedRequests, discardedRequests,
      ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }),
    }));
    if (this.stopped) return;
    // A WebSocket client cannot see why its upgrade was refused, so a socket that never opened
    // re-reads the relay's clock from a plain response for the attempts that follow.
    if (!opened) void fetch(this.options.relayUrl, { method: 'HEAD', signal: AbortSignal.timeout(5_000) }).then((response) => this.clock.observe(response), () => undefined);
    this.scheduleReconnect();
    if (error) this.options.onError?.(error);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 30_000);
    console.log(JSON.stringify({ event: 'relay_reconnect', at: new Date().toISOString(), delayMs: delay }));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  /** The relay answers the fixed ping itself (WebSocket auto-response), without waking. */
  private heartbeat(socket: BunWebSocket): void {
    if (this.socket !== socket) return;
    clearTimeout(this.livenessTimer ?? undefined);
    this.awaitingPong = true;
    this.livenessTimer = setTimeout(() => {
      this.reconnect(socket, { cause: 'heartbeat-timeout', error: new Error('Machine relay heartbeat timed out; reconnecting (in-flight request outcomes may be unknown)') });
    }, RELAY_HEARTBEAT_TIMEOUT_MS);
    try {
      if (socket.readyState !== WebSocket.OPEN) throw new Error('Machine relay is disconnected');
      socket.send(RELAY_PING_MESSAGE);
    } catch (error) { this.reconnect(socket, { cause: 'send', error }); }
  }

  /** Queues one notice per topic and workspace; one already pending absorbs a repeat. */
  private notice(notice: RelayNotice): void {
    for (const topic of notice.topics) {
      const key = `${topic}\n${notice.workspaceId ?? ''}`;
      this.notices.set(key, { topic, workspaceId: notice.workspaceId, projectId: notice.projectId ?? this.notices.get(key)?.projectId });
    }
    void this.deliver().catch((error: unknown) => this.options.onError?.(error));
  }

  /** Tells the relay a resource this machine observes changed. Without an open connection the notice is dropped: the
   * relay announces each connection of this machine, and the tabs watching its terminals read them again. */
  liveNotice(notice: MachineLiveNotice): void {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return;
    this.send(socket, { version: RELAY_PROTOCOL_VERSION, type: 'live.notice', ...notice });
  }

  private sendTelemetry(socket: BunWebSocket): void {
    if (this.socket !== socket || socket.readyState !== WebSocket.OPEN || !this.options.sampleTelemetry) return;
    try {
      const telemetry = this.options.sampleTelemetry();
      if (telemetry) this.send(socket, { version: RELAY_PROTOCOL_VERSION, type: 'machine.telemetry', telemetry });
    } catch { /* Telemetry is best-effort and must never disrupt the relay socket. */ }
  }

  private startTelemetry(socket: BunWebSocket): void {
    clearInterval(this.telemetryTimer ?? undefined);
    this.telemetryTimer = null;
    if (!this.options.sampleTelemetry) return;
    this.sendTelemetry(socket);
    this.telemetryTimer = setInterval(() => this.sendTelemetry(socket), RELAY_TELEMETRY_INTERVAL_MS);
  }

  private async handleMessage(socket: BunWebSocket, input: string): Promise<void> {
    if (input === RELAY_PONG_MESSAGE) {
      if (!this.awaitingPong) return;
      this.awaitingPong = false;
      this.reconnectDelayMs = 500;
      clearTimeout(this.livenessTimer ?? undefined);
      this.livenessTimer = setTimeout(() => this.heartbeat(socket), RELAY_HEARTBEAT_INTERVAL_MS);
      return;
    }
    const parsed = parseMachineRelayMessage(input);
    if (parsed.status === 'error') throw new Error(parsed.error.message);
    const message = parsed.value;
    if (message.type === 'frame') return;
    if (message.type === 'notice') {
      this.notice(message);
      return;
    }
    if (message.type === 'live.unwatched') {
      this.options.onUnwatched?.({ workspace: message.workspace, resource: message.resource, cursor: message.cursor });
      return;
    }
    if (message.type === 'tunnel.websocket.data') {
      this.serviceSockets.get(message.requestId)?.send(message.binary ? Uint8Array.from(decodeTunnelChunk(message.data)) : message.data);
      return;
    }
    if (message.type === 'tunnel.websocket.close') {
      this.serviceSockets.get(message.requestId)?.close(1000, message.reason);
      this.serviceSockets.delete(message.requestId);
      return;
    }
    if (message.type === 'tunnel.request.cancel') {
      this.pending.delete(message.requestId);
      this.forwarding.get(message.requestId)?.controller.abort();
      this.serviceSockets.get(message.requestId)?.close();
      this.serviceSockets.delete(message.requestId);
      return;
    }
    if (message.type === 'tunnel.request.start') {
      if (this.pending.has(message.requestId) || this.forwarding.has(message.requestId)) {
        throw new Error('Duplicate tunnel request');
      }
      this.pending.set(message.requestId, { method: message.method, path: message.path, headers: message.headers, chunks: [] });
      return;
    }
    if (message.type === 'tunnel.request.chunk') {
      this.pending.get(message.requestId)?.chunks.push(decodeTunnelChunk(message.data));
      return;
    }
    if (message.type !== 'tunnel.request.end') return;
    const pending = this.pending.get(message.requestId);
    this.pending.delete(message.requestId);
    if (!pending) return;
    await this.forward(socket, message.requestId, pending);
  }

  private async forward(socket: BunWebSocket, requestId: string, pending: PendingRequest): Promise<void> {
    const controller = new AbortController();
    const forwarded = { controller, path: pending.path };
    this.forwarding.set(requestId, forwarded);
    try {
      const websocket = new Headers(pending.headers).get('upgrade')?.toLowerCase() === 'websocket';
      if (websocket) {
        const headers = new Headers(pending.headers);
        headers.delete('upgrade'); headers.delete('connection');
        headers.set('x-gitspace-websocket-probe', '1');
        const admitted = await fetch(new URL(pending.path, this.options.localOrigin), { headers, redirect: 'manual', signal: controller.signal });
        if (!admitted.ok) throw new Error('Service WebSocket authorization rejected');
        const raw: unknown = await admitted.json();
        if (!raw || typeof raw !== 'object' || !('url' in raw) || typeof raw.url !== 'string') throw new Error('Invalid service WebSocket target');
        const target = new URL(raw.url);
        if (target.protocol !== 'ws:' || target.hostname !== '127.0.0.1') throw new Error('Invalid service WebSocket target');
        headers.delete('host');
        headers.delete('x-gitspace-websocket-probe');
        headers.delete(SERVICE_ASSERTION_HEADER);
        stripGitSpaceCredentials(headers);
        const service: unknown = Reflect.construct(WebSocket, [target, { headers: Object.fromEntries(headers) } satisfies Bun.WebSocketOptions]);
        if (!(service instanceof WebSocket)) throw new Error('Bun WebSocket construction failed');
        this.serviceSockets.set(requestId, service);
        service.binaryType = 'arraybuffer';
        service.addEventListener('open', () => this.send(socket, { version: RELAY_PROTOCOL_VERSION, type: 'tunnel.websocket.open', requestId }));
        service.addEventListener('message', event => this.send(socket, { version: RELAY_PROTOCOL_VERSION, type: 'tunnel.websocket.data', requestId, binary: typeof event.data !== 'string', data: typeof event.data === 'string' ? event.data : encodeTunnelChunk(new Uint8Array(event.data)) }));
        service.addEventListener('close', event => {
          this.serviceSockets.delete(requestId);
          if (this.socket === socket) this.send(socket, { version: RELAY_PROTOCOL_VERSION, type: 'tunnel.websocket.close', requestId, code: event.code, reason: event.reason.slice(0, 123) });
        });
        service.addEventListener('error', () => {
          if (this.socket === socket) this.send(socket, { version: RELAY_PROTOCOL_VERSION, type: 'tunnel.response.error', requestId, message: 'Service WebSocket failed' });
        });
        return;
      }
      const bodyLength = pending.chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
      const body = bodyLength === 0
        ? undefined
        : new Blob(pending.chunks.map((chunk) => Uint8Array.from(chunk).buffer)).stream();
      // The tunnel carries the body as the service encoded it, with its Content-Encoding; the account sends it unchanged.
      // `timeout: false`: Bun's fetch otherwise gives up after 300 s, and a long command's reply comes when it ends.
      const response = await fetch(new URL(pending.path, this.options.localOrigin), {
        method: pending.method,
        headers: pending.headers,
        body,
        redirect: 'manual',
        signal: controller.signal,
        decompress: false,
        timeout: false,
        ...(body ? { duplex: 'half' } : {}),
      } as RequestInit);
      this.send(socket, {
        version: RELAY_PROTOCOL_VERSION,
        type: 'tunnel.response.start',
        requestId,
        status: response.status,
        headers: [...response.headers],
      });
      if (response.body) {
        const reader = response.body.getReader();
        try {
          while (true) {
            const result = await reader.read();
            if (result.done) break;
            for (let offset = 0; offset < result.value.byteLength; offset += TUNNEL_CHUNK_BYTES) {
              this.send(socket, {
                version: RELAY_PROTOCOL_VERSION,
                type: 'tunnel.response.chunk',
                requestId,
                data: encodeTunnelChunk(result.value.subarray(offset, offset + TUNNEL_CHUNK_BYTES)),
              });
            }
          }
        } finally {
          reader.releaseLock();
        }
      }
      this.send(socket, { version: RELAY_PROTOCOL_VERSION, type: 'tunnel.response.end', requestId });
    } catch (error) {
      if (this.socket !== socket || controller.signal.aborted) return;
      this.send(socket, {
        version: RELAY_PROTOCOL_VERSION,
        type: 'tunnel.response.error',
        requestId,
        message: (error instanceof Error ? error.message : String(error)).slice(0, 2_000) || 'Local request failed',
      });
    } finally {
      if (this.forwarding.get(requestId) === forwarded) this.forwarding.delete(requestId);
    }
  }

  private send(socket: BunWebSocket, message: RelaySocketMessage): void {
    if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) throw new Error('Machine relay is disconnected');
    socket.send(JSON.stringify(message));
  }
}
