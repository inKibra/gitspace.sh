import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactsGitRemote } from '../src/artifacts-git-remote.js';
import { gitBackend } from './artifacts-redirect.js';

export interface ArtifactsStand {
  readonly remote: string;
  /** The bare repository it serves. */
  readonly repository: string;
  readonly publication: ArtifactsGitRemote;
  readonly leases: readonly string[];
  /** The environment of a git that reads it. */
  readEnvironment(): Record<string, string>;
  close(): void;
}

/** A stand-in for Artifacts over HTTPS (git's own smart HTTP behind a self-signed certificate) whose write tokens each
 * allow `pushesPerToken` pushes and are then refused as Artifacts refuses an expired one. Each lease `publication` asks
 * for (`leases`) gets a new token valid for `ttlMs`. */
export async function expiringTokenRemote(pushesPerToken: number, ttlMs = 3_600_000): Promise<ArtifactsStand> {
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
    return gitBackend(served, request);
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
  }, fetcher: (input, init) => fetch(input, { ...init, tls: { rejectUnauthorized: false } }) });
  const close = () => {
    server.stop(true);
    if (verify === undefined) delete process.env.GIT_SSL_NO_VERIFY; else process.env.GIT_SSL_NO_VERIFY = verify;
    rmSync(root, { recursive: true, force: true });
  };
  const readEnvironment = () => {
    const token = `read-${pushes.size + 1}`;
    pushes.set(token, 0);
    return { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: `http.${remote}.extraHeader`, GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}`, GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: '', GIT_TERMINAL_PROMPT: '0' };
  };
  return { remote, repository, publication, leases, readEnvironment, close };
}
