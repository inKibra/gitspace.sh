import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MoveRequestSchema } from '@gitspace/protocol/account-move';
import { GitCarrier } from '../src/move/git.js';
import { Install } from '../src/move/install.js';

const root = mkdtempSync(join(tmpdir(), 'gitspace-move-test-'));
const OVENS = { name: 'ovens', description: 'Riverbend Bakery', defaultBranch: 'main', readOnly: false };
const TOKENS = { read: 'read-token-of-the-test', write: 'write-token-of-the-test' };
/** Below this directory: `old/ovens.git` and `new/ovens.git`, served as an Artifacts namespace is, by token. */
const served = join(root, 'served');
const work = join(root, 'work');
let server: Bun.Server<undefined>;
let globalConfig: string | undefined;

function git(directory: string, ...args: string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(['git', ...args], { cwd: directory, env: { PATH: Bun.env.PATH ?? '', HOME: root, GIT_AUTHOR_NAME: 'Maya', GIT_AUTHOR_EMAIL: 'maya@riverbend.test', GIT_COMMITTER_NAME: 'Maya', GIT_COMMITTER_EMAIL: 'maya@riverbend.test' } });
  if (exitCode !== 0) throw new Error(stderr.toString());
  return stdout.toString().trim();
}

beforeAll(() => {
  const key = join(root, 'key.pem'), cert = join(root, 'cert.pem'), config = join(root, 'gitconfig');
  const made = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1']);
  if (made.exitCode !== 0) throw new Error(made.stderr.toString());
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', tls: { key: Bun.file(key), cert: Bun.file(cert) }, async fetch(request) {
    const url = new URL(request.url), token = request.headers.get('authorization')?.replace(/^Bearer /u, '');
    const writes = url.pathname.endsWith('/git-receive-pack') || url.searchParams.get('service') === 'git-receive-pack';
    if (token !== TOKENS.write && (writes || token !== TOKENS.read)) return new Response('Invalid or expired token', { status: 403 });
    const backend = Bun.spawn(['git', 'http-backend'], {
      env: {
        PATH: Bun.env.PATH ?? '', GIT_PROJECT_ROOT: served, GIT_HTTP_EXPORT_ALL: '1', REMOTE_USER: 'mover', REMOTE_ADDR: '127.0.0.1',
        PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers.get('content-type') ?? '', HTTP_CONTENT_ENCODING: request.headers.get('content-encoding') ?? '', GIT_PROTOCOL: request.headers.get('git-protocol') ?? '',
      },
      stdin: new Blob([await request.arrayBuffer()]), stdout: 'pipe', stderr: 'ignore',
    });
    const output = Buffer.from(await new Response(backend.stdout).arrayBuffer()), split = output.indexOf('\r\n\r\n'), headers = new Headers();
    let status = 200;
    for (const line of output.subarray(0, split).toString().split('\r\n')) {
      const [name = '', ...value] = line.split(':');
      if (name.toLowerCase() === 'status') status = Number.parseInt(value.join(':').trim(), 10);
      else headers.set(name, value.join(':').trim());
    }
    return new Response(output.subarray(split + 4), { status, headers });
  } });
  writeFileSync(config, '[http]\n\tsslVerify = false\n');
  globalConfig = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = config;
});
afterAll(() => {
  server.stop(true);
  if (globalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = globalConfig;
  rmSync(root, { recursive: true, force: true });
});

const oldCopy = join(served, 'old/ovens.git'), newCopy = join(served, 'new/ovens.git');
function commits(count: number, what: string): void {
  for (let index = 0; index < count; index++) { writeFileSync(join(work, `${what}-${index}`), `${what} ${index}`); git(work, 'add', '-A'); git(work, 'commit', '--quiet', '-m', `${what} ${index}`); }
}
beforeEach(() => {
  rmSync(served, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true });
  for (const copy of [oldCopy, newCopy]) {
    mkdirSync(copy, { recursive: true });
    git(copy, 'init', '--quiet', '--bare', '--initial-branch=main');
    git(copy, 'config', 'receive.shallowUpdate', 'true');
    git(copy, 'config', 'http.receivepack', 'true');
  }
  mkdirSync(work);
  git(work, 'init', '--quiet', '--initial-branch=main');
  commits(10, 'loaf');
  git(work, 'tag', '-a', 'spring', '-m', 'The spring menu');
  git(work, 'checkout', '--quiet', '-b', 'sourdough', 'main~4');
  commits(5, 'starter');
  git(work, 'update-ref', 'refs/gitspace/checkpoints/one', 'HEAD~1');
  git(work, 'push', '--quiet', oldCopy, '+refs/*:refs/*');
});

/** The new copy takes at most `limit` new commits a push, and refuses more in Artifacts' words. */
function limitPushes(limit: number): void {
  const hook = join(newCopy, 'hooks/pre-receive');
  writeFileSync(hook, `#!/bin/sh
while read old new ref; do
  case "$new" in 0000000000000000000000000000000000000000) continue ;; esac
  count=$(git rev-list --count "$new" --not --all)
  if [ "$count" -gt ${limit} ]; then echo "unpack artifacts_git_receive_pack_request_too_large: push carries $count commits, limit is ${limit}" >&2; exit 1; fi
done
`);
  chmodSync(hook, 0o755);
}
function install(side: 'old' | 'new'): Install {
  return new Install({ url: `https://${side}.riverbend.test`, operatorKey: new Uint8Array(32).fill(7), wait: async () => {}, fetch: async request => {
    const asked = MoveRequestSchema.parse(await request.json());
    if (asked.op === 'makeRepository') return Response.json(null);
    if (asked.op !== 'repositoryLease') throw new Error(`Not asked for in this test: ${asked.op}`);
    return Response.json({ remote: `https://127.0.0.1:${server.port}/${side}/${asked.name}.git`, token: TOKENS[asked.scope], expiresAt: new Date(Date.now() + 60 * 60_000).toISOString() });
  } });
}
const refsOf = (copy: string) => git(copy, 'for-each-ref', '--format=%(refname) %(objectname)');
async function carrying<T>(run: (carrier: GitCarrier) => Promise<T>): Promise<T> {
  const carrier = await GitCarrier.open(() => {});
  try { return await run(carrier); } finally { await carrier.close(); }
}

describe('carrying a repository to another install', () => {
  it('brings every ref with all its history, in as many pushes as the limit needs, then only what is new', async () => {
    limitPushes(3);
    const before = readdirSync(tmpdir()).filter(name => name.startsWith('gitspace-move-'));
    await carrying(async carrier => {
      expect(await carrier.difference(OVENS, install('old'), install('new'))).toContain('refs/gitspace/checkpoints/one');
      expect(await carrier.carry(OVENS, install('old'), install('new'))).toBe('carried');
      expect(refsOf(newCopy)).toBe(refsOf(oldCopy));
      expect(refsOf(newCopy)).toContain('refs/tags/spring');
      expect(git(newCopy, 'rev-list', '--count', '--all')).toBe('15');
      expect(await carrier.carry(OVENS, install('old'), install('new'))).toBe('same');

      commits(5, 'rye');
      git(work, 'push', '--quiet', oldCopy, 'sourdough', ':refs/gitspace/checkpoints/one');
      expect(await carrier.carry(OVENS, install('old'), install('new'))).toBe('carried');
      expect(refsOf(newCopy)).toBe(refsOf(oldCopy));
      expect(refsOf(newCopy)).not.toContain('refs/gitspace/checkpoints/one');
      expect(await carrier.difference(OVENS, install('old'), install('new'))).toBeNull();
    });
    // Its copies are gone with it.
    expect(readdirSync(tmpdir()).filter(name => name.startsWith('gitspace-move-'))).toEqual(before);
  }, 120_000);

  it('brings a repository whose history begins part way with the same beginning', async () => {
    rmSync(oldCopy, { recursive: true });
    git(served, 'clone', '--quiet', '--bare', '--depth', '3', '--no-single-branch', `file://${work}`, oldCopy);
    await carrying(async carrier => {
      expect(await carrier.carry(OVENS, install('old'), install('new'))).toBe('carried');
      expect(await carrier.difference(OVENS, install('old'), install('new'))).toBeNull();
    });
    expect(refsOf(newCopy)).toBe(refsOf(oldCopy));
    expect(git(newCopy, 'rev-list', '--count', '--all')).toBe(git(oldCopy, 'rev-list', '--count', '--all'));
  }, 60_000);

  it('says so when the refs are the same and the history is not', async () => {
    // A clone leaves refs outside the branches and tags out, so the shallow copy is fetched.
    git(newCopy, 'fetch', '--quiet', '--update-shallow', '--depth', '2', `file://${oldCopy}`, '+refs/*:refs/*');
    expect(refsOf(newCopy)).toBe(refsOf(oldCopy));
    expect(await carrying(carrier => carrier.difference(OVENS, install('old'), install('new')))).toBe('its history begins at other commits');
  }, 60_000);

  it('fails when a repository cannot come whole, without its token in the words', async () => {
    limitPushes(0);
    const failure = await carrying(carrier => carrier.carry(OVENS, install('old'), install('new'))).then(() => '', (error: unknown) => String(error));
    expect(failure).toContain('Error');
    expect(failure).not.toContain(TOKENS.write);
    expect(existsSync(join(newCopy, 'refs/heads/main'))).toBe(false);
  }, 60_000);

  it('brings an empty repository', async () => {
    rmSync(oldCopy, { recursive: true });
    mkdirSync(oldCopy);
    git(oldCopy, 'init', '--quiet', '--bare');
    await carrying(async carrier => {
      expect(await carrier.carry(OVENS, install('old'), install('new'))).toBe('same');
      expect(await carrier.difference(OVENS, install('old'), install('new'))).toBeNull();
    });
  }, 60_000);
});
