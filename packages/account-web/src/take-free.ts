import { useEffect, useMemo, useRef } from 'react';
import { useHandle, useHandleHolders } from './handle.js';
import { useMachineRefusals } from './machine-refusals.js';
import { workspaceStatuses } from './workspace-statuses.js';

/** `take` runs before what the viewer sends goes: it claims a workspace nobody holds, once, and rejects, naming who holds
 * it, in one the viewer may not drive; null when they hold it, or the handle is not enforced. `free`: nobody holds it, and
 * the viewer's role may claim it. */
export interface TakeFree { take: (() => Promise<void>) | null; free: boolean }

/** Sending or answering in a workspace nobody holds makes it the viewer's. */
export function useTakeFree(workspaceId: string): TakeFree {
  const handle = useHandle(), holders = useHandleHolders(workspaceId);
  const { free, drive } = useMachineRefusals()(workspaceId);
  // The claim answers before the status row names the viewer: until it does, they hold it already.
  const taken = useRef<string | null>(null);
  useEffect(() => { if (holders.length) taken.current = null; }, [holders]);
  const take = useMemo(() => drive !== null && handle ? async (): Promise<void> => {
    // A send that began before the row came asks again with it.
    if (taken.current === workspaceId || workspaceStatuses.get(workspaceId)?.holders?.includes(handle.principalId)) return;
    if (!free) throw new Error(drive);
    await handle.claim(workspaceId);
    taken.current = workspaceId;
  } : null, [free, drive, handle, workspaceId]);
  return { take, free };
}
