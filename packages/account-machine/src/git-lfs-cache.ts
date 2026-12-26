import { createHash } from 'node:crypto';
import { GitLfsObjectSchema, type GitLfsObject } from '@gitspace/protocol-workspace';
import { whenNoFile, type GitFolderFile } from './checkout-files.js';

/** Consumers must exhaust the source before publishing any bytes as an object. */
export async function* verifiedLfsSource(object: GitLfsObject, source: AsyncIterable<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  GitLfsObjectSchema.parse(object);
  const hash = createHash('sha256');
  let received = 0;
  for await (const chunk of source) {
    signal?.throwIfAborted();
    if (chunk.byteLength > object.size - received) throw new Error(`Git LFS object ${object.oid} exceeds declared size`);
    received += chunk.byteLength;
    hash.update(chunk);
    yield chunk;
  }
  signal?.throwIfAborted();
  if (received !== object.size || hash.digest('hex') !== object.oid) throw new Error(`Git LFS object ${object.oid} failed integrity verification`);
}

/** The bytes of the object at `cached`, verified again: the workspace can change its cache at any time. */
export async function* cachedLfsPayload(cached: GitFolderFile, object: GitLfsObject, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const file = await cached.files.open(cached.path);
  try { yield* verifiedLfsSource(object, file.createReadStream({ autoClose: false }), signal); }
  finally { await file.close(); }
}

/** Whether the cache has the object. A link in the cache counts as absent: the object is then fetched as any other. */
export async function cachedLfsObject(cached: GitFolderFile, object: GitLfsObject): Promise<boolean> {
  const entry = await cached.files.lstat(cached.path).catch(whenNoFile);
  if (!entry || entry.isSymbolicLink()) return false;
  if (entry.size !== object.size) throw new Error(`Git LFS object ${object.oid} failed integrity verification`);
  for await (const _chunk of cachedLfsPayload(cached, object)) { /* Verify without retaining the payload. */ }
  return true;
}

/** The object appears in the cache whole or not at all. */
export async function installLfsObject(cached: GitFolderFile, object: GitLfsObject, source: AsyncIterable<Uint8Array>, signal?: AbortSignal): Promise<void> {
  await cached.files.write(cached.path, verifiedLfsSource(object, source, signal), { mode: 0o600 });
}
