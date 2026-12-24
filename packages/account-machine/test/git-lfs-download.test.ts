import { afterEach, expect, it, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { GitLfsObjectSchema } from '@gitspace/protocol-workspace';
import { hydrateGitLfs, sanitizeGitLfsStderr } from '../src/git-lfs.js';
import * as timeouts from '../src/timeout-signal.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const payload = new TextEncoder().encode('bounded LFS payload');
const object = GitLfsObjectSchema.parse({ oid: createHash('sha256').update(payload).digest('hex'), size: payload.byteLength });
function fixture(body: ReadableStream<Uint8Array>) {
  const root = mkdtempSync(join(tmpdir(), 'gitspace-lfs-download-')); roots.push(root);
  for (const args of [['init', '-b', 'main'], ['config', 'lfs.url', 'https://origin.invalid/lfs?token=machine-secret'], ['config', 'http.https://origin.invalid/.extraHeader', 'Authorization: Bearer machine-secret']]) {
    const result = Bun.spawnSync(['git', ...args], { cwd: root });
    if (result.exitCode) throw new Error(result.stderr.toString());
  }
  const path = join(root, '.git/lfs/objects', object.oid.slice(0, 2), object.oid.slice(2, 4), object.oid);
  const mock = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    expect(init?.redirect).toBe('error');
    if (String(input).includes('/objects/batch')) {
      if (!new URL(String(input)).search) return new Response('Not Found', { status: 404 });
      expect(new URL(String(input)).search).toBe('?token=machine-secret');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer machine-secret');
      return Response.json({ objects: [{ ...object, actions: { download: { href: 'https://cdn.invalid/payload', header: { 'x-download-token': 'action-only' } } } }] });
    }
    expect(String(input)).toBe('https://cdn.invalid/payload');
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
    expect(new Headers(init?.headers).get('x-download-token')).toBe('action-only');
    return new Response(body, { headers: { 'content-length': String(object.size) } });
  }, { preconnect: fetch.preconnect }));
  return {
    path,
    restore: (signal?: AbortSignal) => hydrateGitLfs(root, [], { objects: [{ ...object, source: 'origin', location: { origin: 'https://origin.invalid/repo.git', endpoint: 'https://origin.invalid/lfs' } }], heldBack: [] }, undefined, signal),
    reset: () => mock.mockRestore(),
    empty: () => { expect(existsSync(path)).toBe(false); expect(existsSync(dirname(path)) ? readdirSync(dirname(path)) : []).toEqual([]); },
  };
}

it('stops an oversized origin body on the first excess chunk despite a valid Content-Length', async () => {
  let pulls = 0, cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      if (pulls <= 10_000) controller.enqueue(new Uint8Array(4));
      else controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const f = fixture(body);
  try {
    expect(await f.restore()).toEqual([expect.objectContaining({ oid: object.oid, size: object.size })]);
    expect(pulls).toBe(Math.floor(object.size / 4) + 1);
    expect(cancelled).toBe(true);
    f.empty();
  } finally { f.reset(); }
});

it('rejects a short body and removes its partial cache file', async () => {
  const f = fixture(new ReadableStream({ start(controller) { controller.enqueue(payload.subarray(0, payload.length - 1)); controller.close(); } }));
  try { expect(await f.restore()).toEqual([expect.objectContaining({ oid: object.oid, size: object.size })]); f.empty(); }
  finally { f.reset(); }
});

it('rejects a complete wrong digest and removes its temporary file', async () => {
  const f = fixture(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(object.size)); controller.close(); } }));
  try { expect(await f.restore()).toEqual([expect.objectContaining({ oid: object.oid, size: object.size })]); f.empty(); }
  finally { f.reset(); }
});

it('removes the partial cache file when the source fails after a chunk', async () => {
  let pulls = 0;
  const f = fixture(new ReadableStream<Uint8Array>({ pull(controller) { if (++pulls === 1) controller.enqueue(payload.subarray(0, 3)); else controller.error(new Error('connection lost')); } }, { highWaterMark: 0 }));
  try { expect(await f.restore()).toEqual([expect.objectContaining({ oid: object.oid, size: object.size })]); f.empty(); }
  finally { f.reset(); }
});

it('cancels a stalled body on abort and removes the in-progress temporary file', async () => {
  const abort = new AbortController();
  const timeout = spyOn(timeouts, 'timeoutSignal').mockReturnValue(abort.signal);
  const stalled = Promise.withResolvers<void>();
  let pulls = 0, cancelled = false;
  const f = fixture(new ReadableStream<Uint8Array>({
    pull(controller) { if (++pulls === 1) controller.enqueue(payload.subarray(0, 3)); else { stalled.resolve(); return new Promise<void>(() => {}); } },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }));
  const restoring = f.restore(abort.signal).then(() => null, (error: unknown) => error);
  try {
    await stalled.promise;
    expect(existsSync(f.path)).toBe(false);
    expect(existsSync(dirname(f.path)) && readdirSync(dirname(f.path)).some(name => name.startsWith(`${object.oid}.tmp-`))).toBe(true);
    abort.abort(new Error('cancel download'));
    expect(await restoring).toBeInstanceOf(Error);
    expect(cancelled).toBe(true);
    f.empty();
  } finally { abort.abort(); await restoring; timeout.mockRestore(); f.reset(); }
});

it('publishes only the complete verified object with an atomic cache rename', async () => {
  const stalled = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let pulls = 0;
  const f = fixture(new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (++pulls === 1) controller.enqueue(payload.subarray(0, 3));
      else { stalled.resolve(); await release.promise; controller.enqueue(payload.subarray(3)); controller.close(); }
    },
  }, { highWaterMark: 0 }));
  let restoring: Promise<unknown> | undefined;
  try {
    restoring = f.restore();
    await stalled.promise;
    expect(existsSync(f.path)).toBe(false);
    expect(existsSync(dirname(f.path)) && readdirSync(dirname(f.path)).some(name => name.startsWith(`${object.oid}.tmp-`))).toBe(true);
    release.resolve();
    expect(await restoring).toEqual([]);
    expect(readFileSync(f.path)).toEqual(Buffer.from(payload));
    expect(readdirSync(dirname(f.path))).toEqual([object.oid]);
  } finally { release.resolve(); await restoring; f.reset(); }
});

it('falls back to anonymous HTTPS download when authenticated origin fails on an SSH-rewritten GitHub origin', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gitspace-lfs-anon-ok-')); roots.push(root);
  for (const args of [['init', '-b', 'main'], ['remote', 'add', 'origin', 'git@github.com:org/public-repo.git']]) {
    const result = Bun.spawnSync(['git', ...args], { cwd: root });
    if (result.exitCode) throw new Error(result.stderr.toString());
  }
  const cacheFile = join(root, '.git/lfs/objects', object.oid.slice(0, 2), object.oid.slice(2, 4), object.oid);
  const calls: Array<{ url: string; hasAuth: boolean; redirect: RequestRedirect | undefined }> = [];
  const mock = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, hasAuth: headers.has('authorization'), redirect: init?.redirect });
    expect(init?.redirect).toBe('error');
    if (url.endsWith('/objects/batch')) {
      expect(url).toBe('https://github.com/org/public-repo.git/info/lfs/objects/batch');
      expect(headers.has('authorization')).toBe(false);
      return Response.json({ objects: [{ ...object, actions: { download: { href: 'https://cdn.invalid/anon-payload' } } }] });
    }
    return new Response(payload, { headers: { 'content-length': String(object.size) } });
  }, { preconnect: fetch.preconnect }));
  try {
    const missing = await hydrateGitLfs(root, [], { objects: [{ ...object, source: 'origin' }], heldBack: [] });
    expect(missing).toEqual([]);
    expect(calls).toEqual([
      { url: 'https://github.com/org/public-repo.git/info/lfs/objects/batch', hasAuth: false, redirect: 'error' },
      { url: 'https://cdn.invalid/anon-payload', hasAuth: false, redirect: 'error' },
    ]);
    expect(readFileSync(cacheFile)).toEqual(Buffer.from(payload));
  } finally { mock.mockRestore(); }
});

it('records missing object and logs a warning without throwing when both authenticated and anonymous fetches fail', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gitspace-lfs-anon-fail-')); roots.push(root);
  for (const args of [['init', '-b', 'main'], ['remote', 'add', 'origin', 'https://github.com/org/missing-repo.git']]) {
    const result = Bun.spawnSync(['git', ...args], { cwd: root });
    if (result.exitCode) throw new Error(result.stderr.toString());
  }
  const cacheFile = join(root, '.git/lfs/objects', object.oid.slice(0, 2), object.oid.slice(2, 4), object.oid);
  const mock = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async () => new Response('Not Found', { status: 404 }), { preconnect: fetch.preconnect }));
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const missing = await hydrateGitLfs(root, [], { objects: [{ ...object, source: 'origin' }], heldBack: [] });
    expect(missing).toEqual([expect.objectContaining({ oid: object.oid, size: object.size, path: null })]);
    expect(existsSync(cacheFile)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(object.oid);
  } finally { warn.mockRestore(); mock.mockRestore(); }
});

it('does not attempt anonymous HTTPS fallback for non-HTTPS origins', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gitspace-lfs-non-https-')); roots.push(root);
  for (const args of [['init', '-b', 'main'], ['remote', 'add', 'origin', 'http://internal.invalid/repo.git']]) {
    const result = Bun.spawnSync(['git', ...args], { cwd: root });
    if (result.exitCode) throw new Error(result.stderr.toString());
  }
  const mock = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async () => new Response('should not be called', { status: 500 }), { preconnect: fetch.preconnect }));
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const missing = await hydrateGitLfs(root, [], { objects: [{ ...object, source: 'origin' }], heldBack: [] });
    expect(missing).toEqual([expect.objectContaining({ oid: object.oid, size: object.size })]);
    expect(mock).not.toHaveBeenCalled();
  } finally { warn.mockRestore(); mock.mockRestore(); }
});

it('redacts credentials and bounds git-lfs stderr messages', () => {
  const dirty = 'batch response: Bad credentials Authorization: RemoteAuth secretToken123456 Authorization: token ghp_secret999 https://alice:s3cret@github.com/org/repo?X-Amz-Signature=sig999&token=xyz999';
  const clean = sanitizeGitLfsStderr(dirty);
  expect(clean).toContain('Bad credentials');
  expect(clean).not.toContain('secretToken123456');
  expect(clean).not.toContain('ghp_secret999');
  expect(clean).not.toContain('s3cret');
  expect(clean).not.toContain('sig999');
  expect(clean).not.toContain('xyz999');
  expect(sanitizeGitLfsStderr('x'.repeat(1_000)).length).toBeLessThanOrEqual(512);
});
