import { accountLiveKey } from '@gitspace/protocol/live-notice';
import { useResultQuery } from 'result-rpc/react';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { appUpdate } from './app-update.js';
import { releaseLine, type ReleaseLine } from './release.js';
import { useLiveChanges } from './live-notices.js';
import { rpcClient } from './rpc-client.js';
import { useVisibleInterval } from './RuntimeBrowserTab.js';
import { useEventRefresh } from './SynchronizationProvider.js';
import { useRetainedQueryValue } from './useRetainedRead.js';

/** The account tells a tab when a release changes (`TenantReleasesDO`). It is read besides, often while one moves, since a
 * computer's restart is told by nobody. */
const STILL_MS = 5 * 60_000;
const MOVING_MS = 5_000;

/** What goes on with the account's release, from anywhere in the app. `machines`: the account's; one that is off counts
 * for nothing. Null until read, or while not `enabled`. */
export function useReleaseLine(machines: readonly { id: string; label: string; state: string }[], enabled: boolean): ReleaseLine | null {
  const query = useResultQuery(rpcClient.deployment.status, {}, { enabled });
  const status = useRetainedQueryValue(query, 'release-line') ?? null;
  const update = useSyncExternalStore(appUpdate.subscribe, appUpdate.current);
  const line = status === null ? null : releaseLine(status, update.release !== null, machines.filter(({ state }) => state === 'online'));
  useEventRefresh(useLiveChanges(accountLiveKey('deployment')), () => query.refetch(), enabled);
  const read = useRef(Date.now());
  useVisibleInterval(() => {
    if (!enabled || Date.now() - read.current < (line?.tone === 'moving' ? MOVING_MS : STILL_MS)) return;
    read.current = Date.now();
    void query.refetch();
  }, MOVING_MS);
  // The page looks for its newer self as soon as another frontend runs.
  const frontend = status && (status.desired.frontend ?? status.defaultRelease);
  const running = status && `${frontend}:${status.releases.find(({ sha }) => sha === frontend)?.status.frontend}`;
  const known = useRef(running);
  useEffect(() => {
    if (known.current !== null && known.current !== running) appUpdate.changed();
    known.current = running;
  }, [running]);
  return line;
}
