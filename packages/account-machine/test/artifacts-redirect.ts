// Sends requests for an Artifacts address to a repository on this computer: git's, by its configuration, and the pushes
// the machine sends itself, through git's own HTTP backend.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

/** Answers a request of git's smart HTTP for a repository under `root`, as its URL's path names it. */
export async function gitBackend(root: string, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const backend = Bun.spawn(['git', 'http-backend'], {
    env: {
      PATH: Bun.env.PATH ?? '', HOME: Bun.env.HOME ?? '', GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', REMOTE_USER: 'machine', REMOTE_ADDR: '127.0.0.1',
      PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers.get('content-type') ?? '', HTTP_CONTENT_ENCODING: request.headers.get('content-encoding') ?? '', GIT_PROTOCOL: request.headers.get('git-protocol') ?? '',
    },
    stdin: new Blob([await request.arrayBuffer()]), stdout: 'pipe', stderr: 'ignore',
  });
  const output = Buffer.from(await new Response(backend.stdout).arrayBuffer());
  await backend.exited;
  // CGI: headers, a blank line, the body.
  const split = output.indexOf('\r\n\r\n');
  const headers = new Headers();
  let status = 200;
  for (const line of output.subarray(0, split).toString().split('\r\n')) {
    const [name = '', ...value] = line.split(':');
    if (name.toLowerCase() === 'status') status = Number.parseInt(value.join(':').trim(), 10);
    else headers.set(name, value.join(':').trim());
  }
  return new Response(output.subarray(split + 4), { status, headers });
}

let applied: { folder: string; before: string | undefined; fetch: typeof fetch; url: string; to: string } | null = null;

/** From here on `url` is `to`, for every git this process starts, over the configuration it would read, and for this
 * process itself. */
export function redirectArtifacts(to: string, url = 'https://artifacts.invalid/repository'): void {
  if (!applied) {
    const original = fetch;
    applied = { folder: mkdtempSync(join(tmpdir(), 'artifacts-redirect-')), before: process.env.GIT_CONFIG_GLOBAL, fetch: original, url, to };
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const asked = input instanceof Request ? input.url : String(input);
      if (!applied || !asked.startsWith(`${applied.url}/`)) return original(input, init);
      const rest = asked.slice(applied.url.length), path = applied.to.replace(/^file:\/\//u, '');
      if (/^http/u.test(path)) return original(`${path}${rest}`, init);
      if (!existsSync(path)) return new Response('no such repository', { status: 404 });
      return gitBackend(dirname(path), new Request(`https://artifacts.invalid/${basename(path)}${rest}`, init));
    }, { preconnect: original.preconnect });
  }
  Object.assign(applied, { url, to });
  const config = join(applied.folder, 'gitconfig');
  writeFileSync(config, `[include]\n\tpath = ${JSON.stringify(applied.before ?? join(homedir(), '.gitconfig'))}\n[url ${JSON.stringify(to)}]\n\tinsteadOf = ${url}\n`);
  process.env.GIT_CONFIG_GLOBAL = config;
}

/** For the end of a test. */
export function restoreGitConfiguration(): void {
  if (!applied) return;
  rmSync(applied.folder, { recursive: true, force: true });
  if (applied.before === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = applied.before;
  globalThis.fetch = applied.fetch;
  applied = null;
}
