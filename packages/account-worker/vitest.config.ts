import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { createHash } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { writeBrowserRunner } from '@gitspace/browser-runner';
import { writeInferenceWorker } from '@gitspace/inference-worker';
import { curlBridge } from './test/curl-bridge.js';

const rootPublicKey = ed25519.getPublicKey(Uint8Array.from({ length: 32 }, (_, index) => index + 1));
const accountId = `u-${createHash('sha256').update(rootPublicKey).digest('hex').slice(0, 32)}`;

// The browser runner module is generated, not committed; the session object imports it when a script runs.
await writeBrowserRunner(new URL('./src/generated/browser-runner.js', import.meta.url));
await writeInferenceWorker(new URL('./src/generated/inference-worker.js', import.meta.url));

/** The account Worker under test, with `platform` bound in addition to the account's own bindings. */
function account(platform: Record<string, string>) {
  return cloudflareTest({
    remoteBindings: false,
    wrangler: { configPath: './wrangler.jsonc' },
    miniflare: {
      serviceBindings: {
        ASSETS: async () => new Response(null, { status: 404 }),
        // A test that reads published releases passes its own channel in the environment it calls with.
        RELEASE_CHANNEL: async () => new Response(null, { status: 404 }),
        CURL: curlBridge,
      },
      bindings: {
        AUTH_PUBLIC_KEY: Buffer.from(rootPublicKey).toString('base64'),
        ACCOUNT_ID: accountId,
        TENANT_ID: 'test',
        ACCOUNT_URL: 'https://test.gitspace.sh',
        RELAY_URL: 'https://test.gitspace.sh',
        RELAY_NAME: 'test',
        ...platform,
      },
    },
  });
}

/** The direct install's suites: no `PLATFORM_TOKEN`, so the account runs under the direct host (`host.ts`). */
const DIRECT = ['test/direct-host.test.ts'];

export default defineConfig({
  // A commit, as a release build stamps it: a pin (`<commit>:<hash>`) can name the Worker under test.
  define: { GITSPACE_WORKER_SHA: JSON.stringify('7e57000000000000000000000000000000000000') },
  test: {
    // Each file boots an isolated workerd; bound fan-out so streaming and lease checks retain CPU time.
    maxWorkers: 4,
    setupFiles: ['./test/setup.ts'],
    projects: [
      {
        extends: true,
        plugins: [account({ PLATFORM_URL: 'https://platform.test', PLATFORM_TOKEN: 'test-platform-token' })],
        test: { name: 'hosted', include: ['test/**/*.test.ts'], exclude: DIRECT },
      },
      {
        extends: true,
        plugins: [account({})],
        test: { name: 'direct', include: DIRECT },
      },
    ],
  },
});
