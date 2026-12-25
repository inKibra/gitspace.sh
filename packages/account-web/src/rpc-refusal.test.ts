import { gitspaceContract } from '@gitspace/protocol/rpc-contract';
import { createRoutedTransport } from '@gitspace/protocol/routed-transport';
import { createBrowserClient } from 'result-rpc/client';
import { expect, it, vi } from 'vitest';
import { rpcErrorMessage } from './rpc-error-message.js';
import { readsRefusals, refusalMessage } from './rpc-refusal.js';
import { refusalOf } from './settings/team-kit.js';
import { invalidatesRead } from './useRetainedRead.js';

/** A client of an account that answers every request with `status` and `body`. */
function client(status: number, body: unknown) {
  const answer = vi.fn(async () => Response.json(body, { status }));
  // Bun's fetch type carries `preconnect`; the transport only ever calls it.
  const fetch: typeof globalThis.fetch = Object.assign(answer, { preconnect: () => {} });
  return { answer, rpc: createBrowserClient({ contract: gitspaceContract, transport: readsRefusals(createRoutedTransport({ homeUrl: 'https://crumb.test/rpc', fetch })) }) };
}
const why = 'Your project role in Crumb & Co (Engineer) can’t move into Ship';

it('tells the person why the server refused a call, in its words, and asks once', async () => {
  const { answer, rpc } = client(403, { error: { code: 'PROJECT_ROLE_FORBIDDEN', message: why } });
  const [alone, batched] = await Promise.all([
    rpc.project.create({ name: 'Riverbend Bakery', baseBranch: null, repositoryUrl: null }),
    rpc.space.view({ projectId: 'crumb', workspaceId: null }),
  ]);
  for (const result of [alone, batched]) {
    if (result.status !== 'error') throw new Error('The call was refused');
    expect(rpcErrorMessage(result.error, 'Create workspace')).toBe(`Create workspace: ${why}`);
    expect(refusalOf(result.error, 'Create workspace')).toBe(why);
    // A refused read no longer shows what it read before.
    expect(invalidatesRead(result.error)).toBe(true);
  }
  expect(answer).toHaveBeenCalledTimes(2);
});

it('leaves an answer that is no refusal as it was', async () => {
  for (const [status, body] of [[502, { error: { code: 'TUNNEL', message: 'PRIVATE gateway text' } }], [403, 'Forbidden']] as const) {
    const result = await client(status, body).rpc.space.view({ projectId: 'crumb', workspaceId: null });
    if (result.status !== 'error') throw new Error('The call failed');
    expect(refusalMessage(result.error)).toBeNull();
    expect(rpcErrorMessage(result.error, 'Open')).toBe('Open: The server returned an unsuccessful HTTP response.');
  }
});
