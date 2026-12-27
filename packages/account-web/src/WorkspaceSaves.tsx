import { useContext, useState, type ReactElement } from 'react';
import { useResultQuery } from 'result-rpc/react';
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import type { WorkspaceSave } from '@gitspace/protocol/rpc-contract';
import { Badge, Button } from '@gitspace/ui';
import { EmptyState } from './GitSpaceShell.js';
import { rpcClient } from './rpc-client.js';
import { rpcErrorMessage } from './rpc-error-message.js';
import { useLiveChanges } from './live-notices.js';
import { useEventRefresh } from './SynchronizationProvider.js';
import { AccountDirectoryContext } from './useAccountDirectory.js';
import { useRetainedRead } from './useRetainedRead.js';
import { formatRelativeTime } from './relative-time.js';

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

/** How long saving a workspace's files in the cloud takes, for every workspace the viewer sees, the slowest first. A
 * slow one is marked: commands stop waiting for its saves, so an agent's file tools can show old files. */
export function WorkspaceSaves(): ReactElement {
  const directory = useContext(AccountDirectoryContext);
  const list = useResultQuery(rpcClient.workspace.saves.list, {});
  useEventRefresh(useLiveChanges(accountLiveKey('save-speeds')), () => list.refetch());
  const read = useRetainedRead(list, 'save-speeds');
  const [opened, setOpened] = useState<string | null>(null);
  const items = read.value ?? [];
  const slow = items.filter(item => item.slow).length;
  const nameOf = (projectId: string, workspaceId: string): string => {
    const workspace = directory?.directory[projectId]?.workspaces.find(item => item.id === workspaceId)?.name ?? (projectId === workspaceId ? 'Base' : workspaceId);
    return `${directory?.projects.find(project => project.id === projectId)?.name ?? projectId} / ${workspace}`;
  };
  return <section aria-label="Saves" className="flex flex-col gap-3">
    <div className="flex flex-wrap items-end justify-between gap-2">
      <h2 className="text-subtitle font-semibold text-foreground">Saves</h2>
      <span className="text-caption tabular-nums text-muted-foreground">{slow} slow · {items.length} {items.length === 1 ? 'workspace' : 'workspaces'} in the last 7 days</span>
    </div>
    <p className="text-body text-muted-foreground">How long the cloud takes to save a workspace's files after a command or an edit. When it is slow, commands stop waiting for it, and an agent may read old files for a while.</p>
    {read.error && !read.value ? <p role="alert" className="flex flex-wrap items-center gap-2 text-caption text-destructive">{rpcErrorMessage(read.error, 'Read save times')}<Button variant="ghost" size="compact" onClick={() => void list.refetch()}>Retry</Button></p> : null}
    {items.length ? <ul aria-label="Workspaces by save time" className="flex flex-col divide-y divide-border border-y border-border">{items.map(item => <li key={item.workspaceId} className="flex flex-col gap-2 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex min-w-0 flex-wrap items-center gap-2 text-body text-foreground"><span className="min-w-0 [overflow-wrap:anywhere]">{nameOf(item.projectId, item.workspaceId)}</span>{item.slow ? <Badge size="compact" color="amber">Slow</Badge> : null}</span>
        <span className="flex flex-wrap items-center gap-3 text-caption tabular-nums text-muted-foreground">
          <span>usually {seconds(item.medianMs)}, at most {seconds(item.slowestMs)} · <span title={new Date(item.at).toLocaleString()}>{formatRelativeTime(new Date(item.at))}</span></span>
          <Button variant="ghost" size="compact" aria-expanded={opened === item.workspaceId} onClick={() => setOpened(current => current === item.workspaceId ? null : item.workspaceId)}>{opened === item.workspaceId ? 'Hide steps' : 'Show steps'}</Button>
        </span>
      </div>
      {opened === item.workspaceId ? <SaveSteps workspaceId={item.workspaceId} /> : null}
    </li>)}</ul>
      : read.error ? null : <EmptyState title={read.initialLoading ? 'Loading save times…' : 'No saves yet'} description={read.initialLoading ? undefined : 'A workspace appears here once a machine or an agent has saved a file in it.'} />}
  </section>;
}

/** A workspace's last saves, each with its steps: how long, how much of that was waiting for Cloudflare Artifacts or for
 * the workspace's busy thread, and what else ran. */
function SaveSteps({ workspaceId }: { workspaceId: string }): ReactElement {
  const saves = useResultQuery(rpcClient.workspace.saves.read, { workspaceId });
  const read = useRetainedRead(saves, `save-times:${workspaceId}`);
  if (read.error && !read.value) return <p role="alert" className="text-caption text-destructive">{rpcErrorMessage(read.error, 'Read a workspace\'s save times')}</p>;
  if (!read.value) return <p className="text-caption text-muted-foreground">Reading saves…</p>;
  const total = (save: WorkspaceSave, part: 'artifacts' | 'blocked') => save.steps.reduce((sum, step) => sum + step[part], 0);
  return <ol aria-label="Last saves" className="flex flex-col gap-1">{read.value.map(save => <li key={`${save.at}:${save.by}`}><details className="text-caption">
    <summary className="cursor-pointer tabular-nums text-foreground">{seconds(save.totalMs)} · {save.by === 'machine' ? 'from a machine' : 'by an agent'}{save.ok ? '' : ' · failed'} · {seconds(total(save, 'artifacts'))} waiting for Artifacts, {seconds(total(save, 'blocked'))} busy · {new Date(save.at).toLocaleTimeString()}</summary>
    <table className="mt-2 w-full tabular-nums text-muted-foreground">
      <thead><tr><th className="text-left font-normal">Step</th><th className="text-right font-normal">Took</th><th className="text-right font-normal">Artifacts</th><th className="text-right font-normal">Busy</th><th className="pl-4 text-left font-normal">Meanwhile</th></tr></thead>
      <tbody>{save.steps.map((step, index) => <tr key={index}>
        <td className="font-mono">{step.step}</td><td className="text-right">{seconds(step.ms)}</td><td className="text-right">{seconds(step.artifacts)}</td><td className="text-right">{seconds(step.blocked)}</td>
        <td className="pl-4 [overflow-wrap:anywhere]">{Object.entries(step.others).map(([name, ms]) => `${name} ${seconds(ms)}`).join(', ')}</td>
      </tr>)}</tbody>
    </table>
  </details></li>)}</ol>;
}
