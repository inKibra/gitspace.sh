import { describe, expect, it } from 'bun:test';
import { workerManifestSchema } from '../src/deployment.js';
import { createWorkerManifest, type WorkerModule } from '../src/worker-bundle.js';

/** `count` modules, the first the main one, each with the longest name the manifest allows. */
function modules(count: number): WorkerModule[] {
  return Array.from({ length: count }, (_, index) => ({
    name: index === 0 ? 'worker.mjs' : `chunk-${String(index).padStart(3, '0')}-${'x'.repeat(146)}.mjs`,
    type: 'esm',
    content: new TextEncoder().encode(`export const index = ${index};`),
  }));
}

describe('worker manifest', () => {
  it('lists up to 256 modules', () => {
    const manifest = createWorkerManifest('worker.mjs', modules(256));
    expect(manifest.modules).toHaveLength(256);
    expect(manifest.modules[255]?.name).toHaveLength(160);
    expect(workerManifestSchema.parse(JSON.parse(JSON.stringify(manifest)))).toEqual(manifest);
  });

  it('refuses a 257th module', () => {
    expect(() => createWorkerManifest('worker.mjs', modules(257))).toThrow('Too big');
    const accepted = createWorkerManifest('worker.mjs', modules(256));
    const extra = { ...accepted.modules[255], name: 'one-more.mjs' };
    const parsed = workerManifestSchema.safeParse({ ...accepted, modules: [...accepted.modules, extra] });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues).toMatchObject([{ code: 'too_big', maximum: 256, path: ['modules'] }]);
  });
});
