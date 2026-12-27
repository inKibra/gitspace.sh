// A comparison with the base is made with the project's copy of that branch. While the copy is older than the origin's, a
// branch that took newer commits in meets it further back, and what others changed since shows as this workspace's own.
import { Button } from '@gitspace/ui';
import { useContext, useEffect, useRef, useState } from 'react';
import { latestOperation, operationActive, useAccountOperations } from './OperationProgress.js';
import { updateProjectBase } from './project-origin.js';
import { ProjectPermissionContext } from './project-permission.js';
import { navigateProductUrl, projectSettingsUrl } from './routes.js';
import { rpcErrorMessage } from './rpc-error-message.js';
import { useAccountDirectorySnapshot } from './SynchronizationProvider.js';

const DAY_MS = 86_400_000;

/** The project's copy of its base branch, while it is older than the origin's; null while it isn't, or nobody knows.
 * `days`: how old the newest commit in it is. `rewritten`: the origin rewrote the branch, so no update brings it. */
export function useOldBase(projectId: string): { branch: string; days: number | null; rewritten: boolean } | null {
  const project = useAccountDirectorySnapshot().value?.projects.find(({ id }) => id === projectId);
  if (!project?.remote?.behind) return null;
  const { remote, baseBranch: branch, rewrite } = project;
  return { branch, days: remote.copyFrom ? Math.floor((Date.now() - Date.parse(remote.copyFrom)) / DAY_MS) : null, rewritten: rewrite?.diverged?.branch === branch };
}

/** Calls `run` once the project's copy of its base branch is no longer old: what was compared with it reads otherwise. */
export function useWhenBaseUpdated(projectId: string, run: () => void): void {
  const old = useOldBase(projectId) !== null, was = useRef(old), latest = useRef(run);
  latest.current = run;
  useEffect(() => {
    if (was.current && !old) latest.current();
    was.current = old;
  }, [old]);
}

/** Says so, beside a comparison and before anybody is asked to look at one, with the button that mends it. Nothing while
 * the copy is as new as the origin's. */
export function OldBase({ projectId }: { projectId: string }) {
  const old = useOldBase(projectId), allows = useContext(ProjectPermissionContext);
  const operation = latestOperation(useAccountOperations().filter((candidate) => candidate.projectId === projectId), null, ['project.updateBase']);
  const [sending, setSending] = useState(false), [refused, setRefused] = useState<string | null>(null);
  if (!old) return null;
  const { branch, days, rewritten } = old, running = sending || (operation !== null && operationActive(operation));
  const failed = refused ?? (!running && operation?.state === 'failed' ? operation.error : null);
  const update = async (): Promise<void> => {
    setSending(true);
    setRefused(null);
    try { await updateProjectBase(projectId); }
    catch (failure) { setRefused(rpcErrorMessage(failure, 'Update base')); }
    finally { setSending(false); }
  };
  return <div role="note" aria-label="Old base" className="flex flex-col items-start gap-1.5 text-caption">
    <p className="text-warning [overflow-wrap:anywhere]">Your copy of {branch} is {days ? `${days} ${days === 1 ? 'day' : 'days'} old` : 'older than the origin’s'}, so this can also show what others changed.{allows(projectId, 'project.settings') ? '' : ' Ask a Lead to update it.'}</p>
    {!allows(projectId, 'project.settings') ? null
      : rewritten ? <Button variant="secondary" size="compact" onClick={() => navigateProductUrl(projectSettingsUrl(projectId, 'repositories'))}>See what the origin rewrote</Button>
        : <Button variant="secondary" size="compact" loading={running} disabled={running} onClick={() => void update()}>Update base</Button>}
    {failed ? <p role="alert" className="text-destructive [overflow-wrap:anywhere]">{failed}</p> : null}
  </div>;
}
