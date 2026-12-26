import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactsGitRemote } from '../src/artifacts-git-remote.js';

/** A stand-in for Artifacts over HTTPS (git's own smart HTTP behind a self-signed certificate) whose write tokens each
 * allow `pushesPerToken` pushes and are then refused as Artifacts refuses an expired one. Each lease `publication` asks
 * for (`leases`) gets a new token valid for `ttlMs`. */
export async function expiringTokenRemote(pushesPerToken: number, ttlMs = 3_600_000) {
  const root = mkdtempSync(join(tmpdir(), 'gitspace-lease-'));
  const run = (argv: string[]) => {
    const { exitCode, stderr } = Bun.spawnSync(argv, { cwd: root });
    if (exitCode !== 0) throw new Error(stderr.toString());
  };
  const key = join(root, 'key.pem');
  const cert = join(root, 'cert.pem');
  run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1']);
  const served = join(root, 'served');
  mkdirSync(served);
  const repository = join(served, 'project.git');
  run(['git', 'init', '--quiet', '--bare', repository]);
  run(['git', '-C', repository, 'config', 'receive.shallowUpdate', 'true']);
  run(['git', '-C', repository, 'config', 'uploadpack.allowAnySHA1InWant', 'true']);
  const pushes = new Map<string, number>();
  const refused = new Response('Invalid or expired token', { status: 403 });
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', tls: { key: Bun.file(key), cert: Bun.file(cert) }, async fetch(request) {
    const url = new URL(request.url);
    const token = request.headers.get('authorization')?.replace(/^Bearer /u, '') ?? '';
    const used = pushes.get(token);
    if (used === undefined) return refused.clone();
    // A push begins by asking for the receive-pack advertisement.
    if (url.pathname.endsWith('/info/refs') && url.searchParams.get('service') === 'git-receive-pack') {
      if (used >= pushesPerToken) return refused.clone();
      pushes.set(token, used + 1);
    }
    const backend = Bun.spawn(['git', 'http-backend'], {
      env: {
        PATH: Bun.env.PATH ?? '', GIT_PROJECT_ROOT: served, GIT_HTTP_EXPORT_ALL: '1', REMOTE_USER: 'machine', REMOTE_ADDR: '127.0.0.1',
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
  } });
  const verify = process.env.GIT_SSL_NO_VERIFY;
  process.env.GIT_SSL_NO_VERIFY = '1';
  const remote = `https://127.0.0.1:${server.port}/project.git`;
  const leases: string[] = [];
  const publication = new ArtifactsGitRemote({ credentials: async (_binding, scope) => {
    const token = `${scope}-${leases.length + 1}`;
    leases.push(token);
    pushes.set(token, 0);
    return { remote, plaintext: token, expiresAt: new Date(Date.now() + ttlMs).toISOString() };
  } });
  const close = () => {
    server.stop(true);
    if (verify === undefined) delete process.env.GIT_SSL_NO_VERIFY; else process.env.GIT_SSL_NO_VERIFY = verify;
    rmSync(root, { recursive: true, force: true });
  };
  return { repository, publication, leases, close };
}
