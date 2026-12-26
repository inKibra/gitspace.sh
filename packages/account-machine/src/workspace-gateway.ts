// The machine's own services for workspaces' commands: credentials for git, SSH with the machine's key, service tokens.
// Each workspace has a socket and a secret of its own in the folder only its commands read (`CommandSandbox.handoff`),
// and a request is answered only about the workspace whose socket it came through. An id a command names never decides
// whose service answers: ids show in process lists, logs and configuration.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** `path`: what follows the service's name; `workspaceId`: whose socket the request came through. */
export type GatewayService = (input: { workspaceId: string; path: string; url: URL; request: IncomingMessage; response: ServerResponse }) => Promise<void>;
/** A connection a service takes over whole (`Upgrade`): `head` is what arrived after the request. */
export type GatewayStream = (input: { workspaceId: string; request: IncomingMessage; socket: import('node:stream').Duplex; head: Buffer }) => Promise<void>;

export class WorkspaceGateway {
  private readonly services = new Map<string, GatewayService>();
  private readonly streams = new Map<string, GatewayStream>();
  private readonly servers = new Map<string, Promise<{ directory: string; server: Server }>>();
  private constructor(private readonly key: Buffer, private readonly folder: (workspaceId: string) => Promise<string>) {}

  /** `keyFile`: the machine's secret the workspaces' secrets derive from, made once; it stays, so what a checkout's
   * configuration names keeps working across restarts. `folder`: a workspace's handoff folder. */
  static async open(keyFile: string, folder: (workspaceId: string) => Promise<string>): Promise<WorkspaceGateway> {
    let key = await readFile(keyFile).catch(() => null);
    if (key?.length !== 32) {
      key = randomBytes(32);
      await mkdir(dirname(keyFile), { recursive: true, mode: 0o700 });
      await writeFile(`${keyFile}.next`, key, { mode: 0o600 });
      await rename(`${keyFile}.next`, keyFile);
    }
    return new WorkspaceGateway(key, folder);
  }

  serve(name: string, service: GatewayService): void { this.services.set(name, service); }
  stream(name: string, service: GatewayStream): void { this.streams.set(name, service); }

  /** A secret for `workspaceId`, another for each `purpose`. */
  secret(workspaceId: string, purpose: string): string {
    return createHmac('sha256', this.key).update(JSON.stringify([purpose, workspaceId])).digest('base64url');
  }

  /** Starts the workspace's gateway, if it isn't up, and returns its folder. */
  async directory(workspaceId: string): Promise<string> {
    let opening = this.servers.get(workspaceId);
    if (!opening) {
      opening = this.listen(workspaceId);
      this.servers.set(workspaceId, opening);
      void opening.catch(() => this.servers.delete(workspaceId));
    }
    return (await opening).directory;
  }

  private async listen(workspaceId: string) {
    const directory = await this.folder(workspaceId);
    const expected = Buffer.from(`Bearer ${this.secret(workspaceId, 'gateway')}`);
    const authorized = (request: IncomingMessage) => {
      const given = Buffer.from(request.headers.authorization ?? '');
      return given.length === expected.length && timingSafeEqual(given, expected);
    };
    const target = (request: IncomingMessage) => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const [, name = '', ...rest] = url.pathname.split('/');
      return { url, name, path: rest.join('/') };
    };
    const server = createServer((request, response) => {
      const { url, name, path } = target(request);
      const service = this.services.get(name);
      if (!authorized(request)) { response.writeHead(401).end(); return; }
      if (!service) { response.writeHead(404).end(); return; }
      service({ workspaceId, path, url, request, response }).catch((error: unknown) => {
        const message = (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/gu, ' ');
        console.error(JSON.stringify({ event: 'workspace_gateway_failed', service: name, workspaceId, message }));
        if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain' });
        response.end(message);
      });
    });
    server.on('upgrade', (request, socket, head) => {
      const { name } = target(request);
      const service = this.streams.get(name);
      socket.on('error', () => undefined);
      if (!authorized(request) || !service) { socket.end(`HTTP/1.1 ${service ? 401 : 404} Refused\r\n\r\n`); return; }
      service({ workspaceId, request, socket, head }).catch((error: unknown) => {
        console.error(JSON.stringify({ event: 'workspace_gateway_failed', service: name, workspaceId, message: error instanceof Error ? error.message : String(error) }));
        socket.destroy();
      });
    });
    const socket = join(directory, 'gateway.sock');
    await rm(socket, { force: true });
    await writeFile(join(directory, 'authorization'), `authorization: ${expected}\n`, { mode: 0o600 });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, () => { server.off('error', reject); resolve(); }); });
    await chmod(socket, 0o600);
    return { directory, server };
  }

  async close(): Promise<void> {
    for (const opening of this.servers.values()) {
      const opened = await opening.catch(() => null);
      if (!opened) continue;
      opened.server.closeAllConnections();
      await new Promise<void>(resolve => { opened.server.close(() => resolve()); });
      await rm(join(opened.directory, 'gateway.sock'), { force: true });
    }
    this.servers.clear();
  }
}
