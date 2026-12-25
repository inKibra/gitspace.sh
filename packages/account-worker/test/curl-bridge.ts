// Runs a printed command with the computer's own shell and `curl` against the Worker under test. Tests run inside
// workerd, which starts no process and opens no port, so this Node side (the `CURL` binding, `vitest.config.ts`) listens
// for `curl` and hands each request it makes to the test, which answers from the Worker (`runCommand`, `wait-link.test.ts`).
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';

let listening: Promise<string> | null = null;
/** Requests made and not yet handed to the test, and the one whose answer it owes. */
const arrived: Array<{ method: string; path: string; response: ServerResponse }> = [];
let owed: ServerResponse | null = null;
let finished: { code: number; output: string } | null = null;
/** Resolves as a request arrives or the command exits. */
let wake = Promise.withResolvers<void>();

const server = createServer((request, response) => {
  arrived.push({ method: request.method ?? '', path: request.url ?? '', response });
  wake.resolve();
});

async function listen(port = 0): Promise<string> {
  server.unref();
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('The bridge has no port');
  return `http://127.0.0.1:${address.port}`;
}

/**
 * `/run?origin=` starts the command in the body, with `origin` in it made this bridge's own address; it is stopped after
 * 30 seconds, since it would go on asking for a day. `/next` answers the next request it makes, or 204 once it has
 * exited. `/answer?status=` answers that request with the body and `retry-after` given, `/drop?ms=` drops its connection
 * and refuses every other for that long, and `/exit` tells how the command ended.
 */
export async function curlBridge(request: Request): Promise<Response> {
  const url = new URL(request.url);
  switch (url.pathname) {
    case '/run': {
      const here = await (listening ??= listen());
      const command = (await request.text()).replaceAll(url.searchParams.get('origin') ?? '', here);
      finished = null;
      // `exec`, so stopping the shell stops `curl`.
      execFile('/bin/sh', ['-c', `exec ${command}`], { timeout: 30_000 }, (error, output) => {
        finished = { code: typeof error?.code === 'number' ? error.code : error ? -1 : 0, output };
        wake.resolve();
      });
      return new Response(null, { status: 204 });
    }
    case '/next': {
      while (arrived.length === 0 && finished === null) {
        wake = Promise.withResolvers<void>();
        await wake.promise;
      }
      const next = arrived.shift();
      if (!next) return new Response(null, { status: 204 });
      owed = next.response;
      return Response.json({ method: next.method, path: next.path });
    }
    case '/answer': {
      const retryAfter = request.headers.get('retry-after');
      owed?.writeHead(Number(url.searchParams.get('status')), retryAfter ? { 'retry-after': retryAfter } : {}).end(await request.text());
      owed = null;
      return new Response(null, { status: 204 });
    }
    case '/drop': {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('The bridge is not listening');
      server.close();
      server.closeAllConnections();
      owed = null;
      setTimeout(() => { void listen(address.port); }, Number(url.searchParams.get('ms')));
      return new Response(null, { status: 204 });
    }
    default: return Response.json(finished);
  }
}
