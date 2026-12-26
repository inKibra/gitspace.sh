// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useChatter } from './useChatter.js';

/** Reads that answer nothing until they are cancelled, as the client then rejects them. */
const calls = vi.hoisted((): { cancelled: number } => ({ cancelled: 0 }));
vi.mock('../rpc-client.js', () => {
  const read = (_input: unknown, { signal }: { signal: AbortSignal }) => {
    const { promise, reject } = Promise.withResolvers<never>();
    signal.addEventListener('abort', () => { calls.cancelled += 1; reject({ _tag: 'control/cancelled', data: {} }); });
    return promise;
  };
  return { rpcClient: { chatter: { topics: read, watch: read } } };
});
afterEach(() => { vi.unstubAllGlobals(); });

it('leaves no rejection uncaught when its reads are cancelled', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const uncaught = vi.fn();
  process.on('unhandledRejection', uncaught);
  function Chatter() { return <p>{useChatter('crumb').state.events.length}</p>; }
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(<Chatter />));
  await act(async () => root.unmount());
  expect(calls.cancelled).toBe(2);
  // Node reports a rejection once the microtasks that could have caught it have run.
  const reported = Promise.withResolvers<void>();
  setTimeout(reported.resolve, 0);
  await reported.promise;
  process.off('unhandledRejection', uncaught);
  expect(uncaught).not.toHaveBeenCalled();
});
