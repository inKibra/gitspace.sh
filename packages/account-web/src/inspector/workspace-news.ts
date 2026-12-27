// When the workspaces an app shows have changed. The page hears every change of the board anyway (the directory and the
// status rows), so an open app asks the account again only then, and nothing is asked in between.
import { useEffect, useMemo, useRef } from 'react';
import type { AccountDirectorySnapshot } from '@gitspace/protocol/account-directory';
import { workspaceStatuses, type WorkspaceStatuses } from '../workspace-statuses.js';

/** The workspaces an answer showed: whose, and whether with the first lines of their last messages. */
export interface ShownWorkspaces { readonly projects: readonly string[]; readonly lastMessages: boolean }
export interface WorkspaceNews {
  /** Calls `listener` whenever anything on the board changed. */
  subscribe(listener: () => void): () => void;
  /** What the board has of `shown`, to compare: the same text while nothing an app shows of it changed. */
  read(shown: ShownWorkspaces): string;
}

export function useWorkspaceNews(directory: AccountDirectorySnapshot | undefined, statuses: WorkspaceStatuses = workspaceStatuses): WorkspaceNews {
  const now = useRef(directory), listeners = useRef(new Set<() => void>());
  now.current = directory;
  useEffect(() => { for (const listener of [...listeners.current]) listener(); }, [directory]);
  return useMemo(() => ({
    subscribe(listener) {
      const stop = statuses.subscribe(listener);
      listeners.current.add(listener);
      return () => { stop(); listeners.current.delete(listener); };
    },
    read: ({ projects, lastMessages }) => JSON.stringify([
      (now.current?.workspaces ?? []).filter(({ projectId }) => projects.includes(projectId)).map(({ id, name, phase, lifecycle, relations }) => [id, name, phase, lifecycle, relations?.stackedOn]),
      // A row's order in the store says nothing, and neither does how many machines or agents it counts.
      statuses.all().filter(({ projectId }) => projects.includes(projectId)).toSorted((left, right) => left.workspaceId.localeCompare(right.workspaceId))
        .map(({ workspaceId, status, waiting, goal, since, holders, preview }) => [workspaceId, status.primaryColor, waiting, goal, since, holders, lastMessages ? preview : null]),
    ]),
  }), [statuses]);
}
