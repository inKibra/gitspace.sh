import { gitspaceContract } from '@gitspace/protocol/rpc-contract';
import { createRoutedTransport } from '@gitspace/protocol/routed-transport';
import { partlyRefused, readRpcEnvelope } from '@gitspace/protocol/rpc-envelope';
import { NOT_IN_PROJECT } from '@gitspace/protocol/teams';
import { contractDigest, deserialize, serialize } from 'result-rpc';
import { createBrowserClient } from 'result-rpc/client';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { rpcErrorMessage } from './rpc-error-message.js';
import { readsRefusals, refusalMessage, refusedProject } from './rpc-refusal.js';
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

it('refuses one call of a batch and shows the other’s answer', async () => {
  const handle = { workspaceId: 'window', projectId: 'storefront', holders: [], requests: [] };
  const answer = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const asked = readRpcEnvelope(String(init?.body), 32), theirs = asked?.items[1];
    const parted = asked && theirs ? partlyRefused(asked, new Map([[theirs, { code: NOT_IN_PROJECT, message: 'Project does not belong to this team' }]])) : null;
    if (!parted) throw new Error('Expected a batch of two');
    const left = deserialize(parted.rest.body), { batch } = z.object({ batch: z.array(z.object({ id: z.string() })) }).parse(left.ok ? left.value : null);
    const rest = serialize({ v: 1, batch: batch.map(({ id }) => ({ id, status: 200, response: { v: 1, status: 'ok', value: handle } })) });
    if (!rest.ok) throw new Error('The answer is not serializable');
    return parted.answer(new Response(rest.value, { headers: { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-result-rpc-contract': contractDigest(gitspaceContract) } }));
  });
  const fetch: typeof globalThis.fetch = Object.assign(answer, { preconnect: () => {} });
  const rpc = createBrowserClient({ contract: gitspaceContract, transport: readsRefusals(createRoutedTransport({ homeUrl: 'https://crumb.test/rpc', fetch })) });
  const [mine, theirs] = await Promise.all([rpc.workspace.handle.read({ workspaceId: 'window' }), rpc.workspace.handle.read({ workspaceId: 'timers' })]);
  expect(answer).toHaveBeenCalledOnce();
  expect(mine).toMatchObject({ status: 'ok', value: handle });
  if (theirs.status !== 'error') throw new Error('The call was refused');
  expect(refusalMessage(theirs.error)).toBe('Project does not belong to this team');
  expect(invalidatesRead(theirs.error)).toBe(true);
  expect(refusedProject(theirs.error)).toBe(true);
});

it('leaves an answer that is no refusal as it was', async () => {
  for (const [status, body] of [[502, { error: { code: 'TUNNEL', message: 'PRIVATE gateway text' } }], [403, 'Forbidden']] as const) {
    const result = await client(status, body).rpc.space.view({ projectId: 'crumb', workspaceId: null });
    if (result.status !== 'error') throw new Error('The call failed');
    expect(refusalMessage(result.error)).toBeNull();
    expect(rpcErrorMessage(result.error, 'Open')).toBe('Open: The server returned an unsuccessful HTTP response.');
  }
});
