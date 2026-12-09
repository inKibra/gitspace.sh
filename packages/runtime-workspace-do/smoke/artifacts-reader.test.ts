import { describe, expect, test } from 'bun:test';
import { ArtifactsCodeStore } from '../src/artifacts.js';

const sha = (fill: string) => fill.repeat(40);

class CountingBlob extends Blob {
  reads = 0;
  private failOnce: boolean;
  constructor(private readonly textValue: string, options?: { failOnce?: boolean }) {
    super([textValue]);
    this.failOnce = options?.failOnce ?? false;
  }
  override async arrayBuffer(): Promise<ArrayBuffer> {
    this.reads++;
    if (this.failOnce) {
      this.failOnce = false;
      throw new Error('transient stream drop');
    }
    return super.arrayBuffer();
  }
}

function fakeBinding(handlers: {
  getFailures?: number;
  readTree?: (oid: string) => Promise<ArtifactsTreeEntry[] | null>;
  readBlob?: (oid: string) => Promise<Blob | null>;
  readCommit?: (oid: string) => Promise<ArtifactsCommitMetadata | null>;
  log?: (options: { ref?: string; limit?: number }) => Promise<ArtifactsCommitMetadata[]>;
}) {
  let gets = 0;
  let remainingGetFailures = handlers.getFailures ?? 0;
  let disposed = 0;
  const repo = {
    readTree: async (oid: string) => handlers.readTree ? handlers.readTree(oid) : [],
    readBlob: async (oid: string) => handlers.readBlob ? handlers.readBlob(oid) : null,
    readCommit: async (oid: string) => handlers.readCommit ? handlers.readCommit(oid) : null,
    log: async (options: { ref?: string; limit?: number }) => handlers.log ? handlers.log(options) : [],
    [Symbol.dispose]: () => { disposed++; },
  } as unknown as ArtifactsRepo;

  const binding = {
    get: async () => {
      gets++;
      if (remainingGetFailures > 0) {
        remainingGetFailures--;
        throw new Error('An internal error occurred.');
      }
      return repo;
    },
  } as unknown as Artifacts;

  return {
    binding,
    stats: () => ({ gets, disposed }),
  };
}

describe('ArtifactsCodeStore.reader', () => {
  test('opens lazily once, retries transient open failures, paces readTree to 16, memoizes trees, and disposes on close', async () => {
    let active = 0;
    let peak = 0;
    let treeCalls = 0;
    const fake = fakeBinding({
      getFailures: 1,
      readTree: async () => {
        treeCalls++;
        active++;
        peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, 10));
        active--;
        return [];
      },
    });
    const store = new ArtifactsCodeStore(fake.binding);
    const reader = store.reader('workspace-demo');
    expect(fake.stats()).toEqual({ gets: 0, disposed: 0 });

    const oids = Array.from({ length: 24 }, (_, index) => `${index.toString(16).padStart(2, '0')}${'a'.repeat(38)}`);
    // Include duplicates to verify OID memoization within the reader handle.
    await Promise.all([...oids, oids[0]!, oids[1]!].map(oid => reader.readTree(oid)));
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(16);
    expect(treeCalls).toBe(24);
    // 1 failed open + 1 succeeded open = 2 binding.get calls for 26 reads.
    expect(fake.stats()).toEqual({ gets: 2, disposed: 0 });

    await reader.close();
    expect(fake.stats()).toEqual({ gets: 2, disposed: 1 });
  });

  test('readBlob honours maxBytes: retries byte reads at or below the cap and leaves larger blobs unread', async () => {
    const small = new CountingBlob('hello world', { failOnce: true });
    const large = new CountingBlob('x'.repeat(2_048));
    const smallOid = sha('1');
    const largeOid = sha('2');
    let smallFetches = 0;
    const fake = fakeBinding({
      readBlob: async oid => {
        if (oid === smallOid) {
          smallFetches++;
          return small;
        }
        if (oid === largeOid) return large;
        return null;
      },
    });
    const store = new ArtifactsCodeStore(fake.binding);
    const reader = store.reader('workspace-demo');
    try {
      const readSmall = await reader.readBlob(smallOid, 1_024);
      expect(await readSmall?.text()).toBe('hello world');
      expect(smallFetches).toBe(2);
      expect(small.reads).toBe(2);

      const readLarge = await reader.readBlob(largeOid, 1_024);
      expect(readLarge?.size).toBe(2_048);
      // Oversized blob came back unread; caller decides from .size without buffering bytes.
      expect(large.reads).toBe(0);
    } finally {
      await reader.close();
    }
  });

  test('rejects malformed commit or object ids immediately without opening the repository or retrying', async () => {
    let logCalls = 0;
    const fake = fakeBinding({
      log: async () => { logCalls++; return []; },
    });
    const store = new ArtifactsCodeStore(fake.binding);
    const reader = store.reader('workspace-demo');
    const started = Date.now();
    await expect(reader.readTree('not-a-sha')).rejects.toThrow();
    await expect(reader.readBlob('not-a-sha')).rejects.toThrow();
    await expect(reader.readCommit('not-a-sha')).rejects.toThrow();
    await expect(reader.log('not-a-sha', 5)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(200);
    expect(fake.stats()).toEqual({ gets: 0, disposed: 0 });
    expect(logCalls).toBe(0);
    await reader.close();
  });
});
