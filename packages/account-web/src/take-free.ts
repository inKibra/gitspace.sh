import { useEffect, useMemo, useRef, useState } from 'react';
import { useHandle, useHandleHolders } from './handle.js';
import { useMachineRefusals } from './machine-refusals.js';
import { workspaceStatuses } from './workspace-statuses.js';

/** `take` claims a workspace nobody holds, once, before what the viewer sends goes, and rejects naming who holds it when
 * somebody else was first; null while there is nothing to take: it is held, the viewer's role may not claim, or the
 * handle is not enforced. `missed`: the last claim failed, so what the viewer wrote stays in the message box. */
export interface TakeFree { take: (() => Promise<void>) | null; missed: boolean }

/** Sending or answering in a workspace nobody holds makes it the viewer's. */
export function useTakeFree(workspaceId: string): TakeFree {
  const handle = useHandle(), holders = useHandleHolders(workspaceId);
  const free = useMachineRefusals()(workspaceId).free;
  const [missed, setMissed] = useState<string | null>(null);
  // The claim answers before the status row names the viewer: until it does, they hold it already.
  const taken = useRef<string | null>(null);
  useEffect(() => { if (holders.length) taken.current = null; }, [holders]);
  const take = useMemo(() => free && handle ? async (): Promise<void> => {
    // A send that began before the row came asks again with it.
    if (taken.current === workspaceId || workspaceStatuses.get(workspaceId)?.holders?.includes(handle.principalId)) return;
    try { await handle.claim(workspaceId); }
    catch (failure) { setMissed(workspaceId); throw failure; }
    taken.current = workspaceId;
    setMissed(null);
  } : null, [free, handle, workspaceId]);
  return { take, missed: missed === workspaceId };
}
