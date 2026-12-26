import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, ReadBuffer, SSEClientTransport, StreamableHTTPClientTransport, serializeMessage, type JSONRPCMessage, type Transport } from '@modelcontextprotocol/client';
import { homedir } from 'node:os';
import { descendants, sameProcess, signalIdentity } from './process-identity.js';
import type { ProcessIdentity } from './protocol.js';
import { commandSandbox, confinedCommand, isBehind, type BoundaryStrength } from './command-sandbox.js';

/** One discovery or invocation on a server: `authorize` runs before it starts and again before a tool is called. */
export interface McpOperation {
  timeoutMs: number;
  signal?: AbortSignal;
  operation: 'discover' | 'invoke';
  name?: string;
  arguments?: Record<string, unknown>;
  authorize(): Promise<void>;
}

interface McpStdioRun extends McpOperation {
  command: string;
  args: string[];
  env: Record<string, string>;
}
/** A server in the boundary of the workspace whose checkout holds `cwd`. With `server`, one of no checkout: in a
 * boundary of its own named for that id, and in a folder of its own where `cwd` is null. */
export type McpStdioOperation = McpStdioRun & ({ cwd: string; server?: undefined } | { cwd: string | null; server: string });

/** A server this machine reaches over HTTP (`http`: Streamable HTTP; `sse`: HTTP+SSE), such as one on its loopback. */
export interface McpNetworkOperation extends McpOperation {
  type: 'http' | 'sse';
  url: string;
  headers: Record<string, string>;
}

/** The servers running now. Each lives for one operation. */
const running = new Set<McpPipe>();
/** Those started in less of a boundary than `wanted`. */
export const mcpServersBehind = (wanted: BoundaryStrength): Pick<McpPipe, 'close'>[] => [...running].filter(server => isBehind(server.strength, wanted));

/** Private duplex pipes, never a terminal or a shared supervisor output log. */
class McpPipe implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  /** Of the boundary it was started in. */
  strength: BoundaryStrength | null = null;
  private child?: ChildProcessWithoutNullStreams;
  private readonly buffer = new ReadBuffer({ maxBufferSize: 16 * 1024 * 1024 });
  private identities = new Map<number, ProcessIdentity>();
  private monitoring?: NodeJS.Timeout;
  private scan: Promise<void> = Promise.resolve();
  private closing?: Promise<void>;
  constructor(private readonly options: McpStdioOperation) {}
  async start(): Promise<void> {
    if (this.child) throw new Error('MCP pipe is already started');
    const { command, args, cwd, env, server } = this.options;
    const sandbox = commandSandbox();
    this.strength = sandbox?.strength ?? null;
    const own = server === undefined ? null : await sandbox?.confineServer(server, [command, ...args], cwd);
    const [program = command, ...words] = own?.argv ?? (server === undefined ? await confinedCommand(cwd, [command, ...args]) : [command, ...args]);
    const confined = own ? own.env : server === undefined ? await sandbox?.environment(cwd) ?? {} : {};
    // Inside a boundary the program is looked up there, on the machine's `PATH`.
    const path = Object.keys(confined).length && process.env.PATH !== undefined ? { PATH: process.env.PATH } : {};
    const child = spawn(program, words, { cwd: own?.cwd ?? cwd ?? homedir(), env: { ...path, ...confined, ...env }, stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: true });
    this.child = child;
    running.add(this);
    child.stderr.resume();
    child.stdout.on('data', chunk => {
      try {
        this.buffer.append(chunk);
        for (let message = this.buffer.readMessage(); message; message = this.buffer.readMessage()) this.onmessage?.(message);
      } catch (error) { this.onerror?.(error instanceof Error ? error : new Error(String(error))); }
    });
    child.stdout.on('error', error => this.onerror?.(error));
    child.stdin.on('error', error => this.onerror?.(error));
    child.on('close', () => this.onclose?.());
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    const collect = async () => {
      if (!child.pid) return;
      for (const identity of await descendants(child.pid)) this.identities.set(identity.pid, identity);
    };
    await collect();
    this.monitoring = setInterval(() => { this.scan = this.scan.then(collect).catch(error => this.onerror?.(error)); }, 100);
    this.monitoring.unref();
  }
  async send(message: JSONRPCMessage): Promise<void> {
    const child = this.child;
    if (!child || this.closing) throw new Error('MCP pipe is closed');
    await new Promise<void>((resolve, reject) => child.stdin.write(serializeMessage(message), error => error ? reject(error) : resolve()));
  }
  close(): Promise<void> {
    this.closing ??= this.stop().finally(() => running.delete(this));
    return this.closing;
  }
  private async stop(): Promise<void> {
    clearInterval(this.monitoring);
    await this.scan;
    const child = this.child;
    if (!child) return;
    if (child.pid) for (const identity of await descendants(child.pid)) this.identities.set(identity.pid, identity);
    child.stdin.end();
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      for (const identity of [...this.identities.values()].reverse()) await signalIdentity(identity, signal);
      const until = Date.now() + 2000;
      do {
        const alive = await Promise.all([...this.identities.values()].map(sameProcess));
        if (!alive.some(Boolean)) { this.buffer.clear(); this.child = undefined; return; }
        await delay(20);
      } while (Date.now() < until);
    }
    throw new Error('MCP process cleanup could not be confirmed');
  }
}

/** What one run (stdio or network) answered: the tool list or the tool's result, and the server's identity and protocol version as
 * the connection status records them. */
export interface McpStdioResult { value: unknown; serverVersion: string }

export function executeMcpStdio(options: McpStdioOperation): Promise<McpStdioResult> {
  return executeMcp(options, () => new McpPipe(options));
}

/** Redirects are followed only within the server's origin, so its headers never leave it. */
export function executeMcpNetwork(options: McpNetworkOperation): Promise<McpStdioResult> {
  const init = { redirectPolicy: 'same-origin' as const, requestInit: { headers: options.headers } };
  return executeMcp(options, () => options.type === 'http'
    ? new StreamableHTTPClientTransport(new URL(options.url), init)
    : new SSEClientTransport(new URL(options.url), { ...init, eventSourceInit: { fetch: (url, request) => fetch(url, { ...request, headers: { ...Object.fromEntries(new Headers(request?.headers)), ...options.headers } }) } }));
}

async function executeMcp(options: McpOperation, open: () => Transport): Promise<McpStdioResult> {
  options.signal?.throwIfAborted();
  await options.authorize();
  options.signal?.throwIfAborted();
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]) : AbortSignal.timeout(options.timeoutMs);
  const transport = open();
  // The 2025 `initialize` handshake, without a `server/discover` probe: every operation spawns its own server process,
  // and the SDK's sibling-process probe is only for its own `StdioClientTransport`. Probing in place here would spend the
  // one child on a request some servers (rmcp's) exit on, and stall servers that never answer it for the probe timeout.
  // A server on a machine may ask for input; nobody is asked yet: each request is declined, and the result says so.
  const client = new Client({ name: 'gitspace-machine', version: '1.0.0' }, { capabilities: { elicitation: { form: {}, url: {} } } });
  const declined: string[] = [];
  client.setRequestHandler('elicitation/create', async request => {
    declined.push(request.params.message);
    return { action: 'decline' };
  });
  try {
    await client.connect(transport, { timeout: options.timeoutMs, signal });
    const server = client.getServerVersion();
    const serverVersion = `${server ? `${server.name} ${server.version}` : 'unnamed server'} · MCP ${client.getNegotiatedProtocolVersion() ?? 'unknown'} (legacy era)`;
    const tools = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {}, { signal, timeout: options.timeoutMs });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    if (options.operation === 'discover') return { value: tools, serverVersion };
    if (!options.name || !tools.some(tool => tool.name === options.name)) throw new Error('MCP tool is unavailable');
    await options.authorize();
    signal.throwIfAborted();
    const result = await client.callTool({ name: options.name, arguments: options.arguments ?? {} }, { signal, timeout: options.timeoutMs });
    const note = `GitSpace declined this server's request${declined.length === 1 ? '' : 's'} for input (${declined.map(message => `"${message.slice(0, 200)}"`).join(', ')}): requests for input from MCP servers on a machine are not shown to people yet. A network (cloud) connection to the server asks the person.`;
    return { value: declined.length ? { ...result, content: [...result.content, { type: 'text', text: note }] } : result, serverVersion };
  } finally {
    try { await client.close(); } finally { await transport.close(); }
  }
}
