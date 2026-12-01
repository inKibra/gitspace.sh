import { afterEach, expect, it, vi } from 'vitest';
import { accountLiveKey, workspaceLiveKey } from '@gitspace/protocol/live-notice';
import type { StreamEvent } from '@gitspace/protocol-sync';
import { LiveNotices, liveSource, liveState, liveTicks } from './live-notices.js';
import { SynchronizationOwner } from './synchronization.js';

const key = workspaceLiveKey('workspace', 'environment');
type Read = { after: number | null; resolve(events: StreamEvent<string>[]): void };
const owners: SynchronizationOwner[] = [];
afterEach(() => { for (const owner of owners.splice(0)) owner.dispose(); });

function scene() {
  const notices = new LiveNotices();
  const reads: Read[] = [];
  const read = vi.fn((after: number | null) => {
    const { promise, resolve } = Promise.withResolvers<{ status: 'ok'; value: StreamEvent<string>[] }>();
    reads.push({ after, resolve: (events) => resolve({ status: 'ok', value: events }) });
    return promise;
  });
  const owner = new SynchronizationOwner();
  owners.push(owner);
  const channel = owner.channel('environment:workspace', liveSource([key], read, notices));
  channel.subscribe(() => {});
  return { notices, reads, read, channel };
}
const change = (previous: number, cursor: number, value: string): StreamEvent<string> => ({ type: 'change', resource: 'environment:workspace', cursor, revision: cursor, previous, value });
/** Lets every queued continuation run, so a refetch that would happen has happened. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
}
it('refetches once per notice with its cursor, and a burst during a read queues exactly one more', async () => {
  const { notices, reads, read, channel } = scene();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  expect(reads[0]!.after).toBeNull();
  reads[0]!.resolve([{ type: 'snapshot', resource: 'environment:workspace', cursor: 1, revision: 1, previous: null, value: 'first' }]);
  await vi.waitFor(() => expect(channel.snapshot()).toMatchObject({ cursor: 1, value: 'first', connection: 'open' }));

  notices.receive({ ...key, version: 2 });
  await vi.waitFor(() => expect(reads).toHaveLength(2));
  expect(reads[1]!.after).toBe(1);
  for (let version = 3; version < 8; version++) notices.receive({ ...key, version });
  reads[1]!.resolve([change(1, 2, 'second')]);
  await vi.waitFor(() => expect(reads).toHaveLength(3));
  expect(reads[2]!.after).toBe(2);
  reads[2]!.resolve([change(2, 3, 'third')]);
  await vi.waitFor(() => expect(channel.snapshot()).toMatchObject({ cursor: 3, value: 'third' }));
  await settle();
  expect(read).toHaveBeenCalledTimes(3);
});

it('ignores notices for keys it does not watch, and stops watching when unobserved', async () => {
  const { notices, reads, read, channel } = scene();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  reads[0]!.resolve([{ type: 'snapshot', resource: 'environment:workspace', cursor: 1, revision: 1, previous: null, value: 'first' }]);
  await vi.waitFor(() => expect(channel.snapshot().cursor).toBe(1));
  notices.receive({ ...workspaceLiveKey('other', 'environment'), version: 2 });
  notices.receive({ ...accountLiveKey('environment'), version: 2 });
  await settle();
  expect(read).toHaveBeenCalledTimes(1);
  owners.splice(0).forEach((owner) => owner.dispose());
  notices.receive({ ...key, version: 2 });
  await settle();
  expect(read).toHaveBeenCalledTimes(1);
});

it('refuses a key the account rejects before it reaches the socket, so other subscriptions keep their notices', () => {
  const notices = new LiveNotices();
  const sent: string[] = [];
  notices.attach({ readyState: 1, send: (message: string) => sent.push(message) });
  notices.watch(key, () => {});
  expect(() => notices.watch(workspaceLiveKey('', 'runtime', 'project'), () => {})).toThrow();
  expect(sent.map(message => JSON.parse(message))).toEqual([{ type: 'subscribe', keys: [key] }]);
});

it('reports the workspace the tab shows once per change, and again on every socket it opens', () => {
  const notices = new LiveNotices();
  const first: string[] = [];
  notices.reportWhere('workspace-a');
  notices.attach({ readyState: 1, send: (message: string) => first.push(message) });
  notices.reportWhere('workspace-a');
  notices.reportWhere(null);
  expect(first.map(message => JSON.parse(message))).toEqual([{ type: 'presence', workspace: 'workspace-a' }, { type: 'presence', workspace: null }]);
  notices.reportWhere('workspace-b');
  const second: string[] = [];
  notices.attach({ readyState: 1, send: (message: string) => second.push(message) });
  expect(second.map(message => JSON.parse(message))).toEqual([{ type: 'presence', workspace: 'workspace-b' }]);
});

it('reports the channel open after a reconnect read finds nothing new', async () => {
  const { notices, reads, channel } = scene();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  reads[0]!.resolve([{ type: 'snapshot', resource: 'environment:workspace', cursor: 1, revision: 1, previous: null, value: 'first' }]);
  await vi.waitFor(() => expect(channel.snapshot().cursor).toBe(1));
  const socket = { readyState: 1, send: vi.fn((_message: string) => {}) };
  notices.attach(socket);
  expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', keys: [key] }));
  await vi.waitFor(() => expect(reads).toHaveLength(2));
  expect(reads[1]!.after).toBe(1);
  reads[1]!.resolve([]);
  await settle();
  expect(channel.snapshot()).toMatchObject({ cursor: 1, value: 'first', connection: 'open', transportError: null });
});

it('reads again after its fallback wait when no notice comes; without one it waits for a notice', async () => {
  vi.useFakeTimers();
  try {
    const notices = new LiveNotices();
    const fallback = new AbortController();
    const ticks = liveTicks([key], fallback.signal, notices, () => 20);
    await ticks.next();
    let read = false;
    void ticks.next().then(() => { read = true; });
    vi.advanceTimersByTime(19);
    await settle();
    expect(read).toBe(false);
    vi.advanceTimersByTime(1);
    await settle();
    expect(read).toBe(true);
    fallback.abort();

    const quiet = new AbortController();
    const notified = liveTicks([key], quiet.signal, notices);
    await notified.next();
    let quietRead = false;
    void notified.next().then(() => { quietRead = true; });
    vi.advanceTimersByTime(3_600_000);
    await settle();
    expect(quietRead).toBe(false);
    quiet.abort();
  } finally { vi.useRealTimers(); }
});

it('reads an account-wide state once on load: the tab’s first socket does not read it again, a reconnect does', async () => {
  const notices = new LiveNotices();
  const read = vi.fn(async () => ({ status: 'ok' as const, value: 'settings' }));
  const owner = new SynchronizationOwner();
  owners.push(owner);
  const channel = owner.channel('settings', liveState('settings', [accountLiveKey('settings')], read, notices, false));
  channel.subscribe(() => {});
  await vi.waitFor(() => expect(channel.snapshot()).toMatchObject({ value: 'settings', connection: 'open' }));
  notices.attach({ readyState: 1, send: () => {} });
  await settle();
  expect(read).toHaveBeenCalledTimes(1);
  // A later socket follows a disconnect, during which notices were lost.
  notices.attach({ readyState: 1, send: () => {} });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  notices.receive({ ...accountLiveKey('settings'), version: 5 });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
});
