import { afterEach, expect, it, vi } from 'vitest';
import { STEP_UP_HEADER } from '@gitspace/protocol/device-grant';
import { rpcClient, stepUpRpcClient } from './rpc-client.js';

vi.mock('./device-session.js', () => ({ currentDevice: async () => null, deviceRejected: () => {} }));
vi.mock('./device.js', () => ({ createDeviceSignedFetch: () => (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init) }));

afterEach(() => { vi.unstubAllGlobals(); });

it('sends a step-up client’s calls with the proof in the step-up header, and ordinary calls without it', async () => {
  const sent: Array<{ url: string; stepUp: string | null }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(input), stepUp: new Headers(init?.headers).get(STEP_UP_HEADER) });
    return new Response('{}', { status: 500 });
  }));
  await stepUpRpcClient('proof-1').people.setAccountRole({ principalId: 'cleo', accountRole: 'admin' });
  await rpcClient.people.list({});
  expect(sent).toEqual([
    { url: expect.stringContaining('/rpc?p=people.setAccountRole'), stepUp: 'proof-1' },
    { url: expect.stringContaining('/rpc?p=people.list'), stepUp: null },
  ]);
});
