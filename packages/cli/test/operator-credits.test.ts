import { afterAll, afterEach, beforeAll, expect, it } from 'bun:test';
import { join } from 'node:path';
import type { Server } from 'bun';
import { ed25519 } from '@noble/curves/ed25519.js';
import { credentialProtocolBase64 } from '@gitspace/protocol/credential-vault';
import { verifyRelayAuthorization } from '@gitspace/protocol/relay';

const CLI = join(import.meta.dir, '..', 'src', 'index.ts');
const { secretKey, publicKey } = ed25519.keygen();
const received: Array<{ path: string; verified: boolean; body: unknown }> = [];
let server: Server<undefined>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const url = new URL(request.url);
      const verified = verifyRelayAuthorization({ header: request.headers.get('authorization'), signingPublicKey: credentialProtocolBase64.encode(publicKey), target: url.pathname, maxSkewMs: 60_000 });
      received.push({ path: url.pathname, verified: verified.status === 'ok', body: await request.json() });
      return Response.json({ status: 'ok', value: { balanceMicros: 12_500_000 } });
    },
  });
});
afterAll(() => server.stop(true));
afterEach(() => { received.splice(0); });

async function cli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(['bun', CLI, ...args], { env: { ...process.env, GITSPACE_ADMIN_PRIVATE_KEY: credentialProtocolBase64.encode(secretKey) }, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

it('grants dollars as micros with the reason and granter, signed with the admin key', async () => {
  const result = await cli(['operator', 'credits', 'grant', 'acme', '12.50', '--reason', 'Trial top-up', '--by', 'operator@example.test', '--platform', `http://127.0.0.1:${server.port}`]);
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({ path: '/__platform/credits/acme', verified: true, body: { action: 'grant', amountMicros: 12_500_000, reason: 'Trial top-up', grantedBy: 'operator@example.test' } });
  expect(JSON.parse(result.stdout)).toEqual({ status: 'ok', value: { balanceMicros: 12_500_000 } });
});

it('refuses an amount that is not dollars without calling the platform', async () => {
  const result = await cli(['operator', 'credits', 'grant', 'acme', '12.5x', '--reason', 'Trial', '--by', 'operator@example.test', '--platform', `http://127.0.0.1:${server.port}`]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('Amount must be dollars');
  expect(received).toHaveLength(0);
});
