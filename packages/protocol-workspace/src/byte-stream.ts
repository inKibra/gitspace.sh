/** Read with backpressure, cancelling the source on failure, early return, abort, or idle stall.
 * Races `reader.read()` against `signal` and optional `idleTimeoutMs` so a hung underlying stream
 * or non-settling `reader.cancel()` never deadlocks teardown. */
export async function* streamBytes(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  options?: { idleTimeoutMs?: number; onChunk?: () => void },
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  const idleTimeoutMs = options?.idleTimeoutMs;
  const aborted = Promise.withResolvers<{ kind: 'aborted' }>();
  const abort = () => {
    void reader.cancel(signal?.reason).catch(() => undefined);
    aborted.resolve({ kind: 'aborted' });
  };
  if (signal?.aborted) {
    abort();
    try { reader.releaseLock(); } catch { /* pending read prevents releasing lock */ }
    signal.throwIfAborted();
  }
  signal?.addEventListener('abort', abort, { once: true });
  let finished = false;
  try {
    signal?.throwIfAborted();
    while (true) {
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<never>((_, reject) => {
        if (idleTimeoutMs !== undefined && idleTimeoutMs > 0 && Number.isFinite(idleTimeoutMs)) {
          idleTimer = setTimeout(() => {
            const reason = new Error(`Byte stream idle for ${Math.max(1, Math.round(idleTimeoutMs / 1000))} s without data`);
            void reader.cancel(reason).catch(() => undefined);
            reject(reason);
          }, idleTimeoutMs);
        }
      });
      const readPromise = reader.read();
      // Swallow late rejections if we abandon a hung read on abort or idle timeout.
      void readPromise.catch(() => undefined);
      let outcome: { kind: 'read'; result: Awaited<ReturnType<typeof reader.read>> } | { kind: 'aborted' };
      try {
        outcome = await Promise.race([
          readPromise.then(result => ({ kind: 'read' as const, result })),
          aborted.promise,
          timedOut,
        ]);
      } finally {
        clearTimeout(idleTimer);
      }
      if (outcome.kind === 'aborted') {
        signal?.throwIfAborted();
        throw new Error('Byte stream aborted');
      }
      signal?.throwIfAborted();
      if (outcome.result.done) {
        finished = true;
        return;
      }
      options?.onChunk?.();
      yield outcome.result.value;
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    if (!finished) void reader.cancel(signal?.reason).catch(() => undefined);
    try { reader.releaseLock(); } catch { /* pending read prevents releasing lock */ }
  }
}

/** Only for finite metadata, encrypted chunks, or bounded tool results—not LFS payloads. */
export async function collectBytes(source: AsyncIterable<Uint8Array>, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('Invalid byte limit');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of source) {
    if (!chunk.byteLength) continue;
    if (chunk.byteLength > maxBytes - size) throw new Error('Byte stream exceeds size limit');
    chunks.push(chunk);
    size += chunk.byteLength;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
