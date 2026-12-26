import { useState } from 'react';
import { sessionKey } from './recent-sessions.js';

/** A workspace's view kept mounted: the project's own when `workspaceId` is null. */
export interface KeptPane {
  readonly key: string;
  readonly projectId: string;
  readonly workspaceId: string | null;
}

/** Panes mounted at once, the one on screen included. */
export const KEPT_PANES_MAX = 4;

/** The panes after visiting `target`, most recently visited first; the least recently visited goes past `max`. */
export function visitPane(panes: readonly KeptPane[], target: Omit<KeptPane, 'key'>, max = KEPT_PANES_MAX): readonly KeptPane[] {
  const key = sessionKey(target.projectId, target.workspaceId);
  if (panes[0]?.key === key) return panes;
  return [panes.find((pane) => pane.key === key) ?? { key, projectId: target.projectId, workspaceId: target.workspaceId }, ...panes.filter((pane) => pane.key !== key)].slice(0, max);
}

/** The panes to mount while `current` is on screen, or none is (null): it and the last ones visited since the caller
 * mounted, less those `gone` (archived or deleted). Always in one order: moving a pane's element would lose every scroll
 * position in it. */
export function useKeptPanes(current: Omit<KeptPane, 'key'> | null, gone: (pane: KeptPane) => boolean): readonly KeptPane[] {
  const [panes, setPanes] = useState<readonly KeptPane[]>([]);
  const visited = current ? visitPane(panes, current) : panes;
  const shown = current ? visited[0] : undefined;
  const kept = visited.some((pane) => pane !== shown && gone(pane)) ? visited.filter((pane) => pane === shown || !gone(pane)) : visited;
  if (kept !== panes) setPanes(kept);
  return kept.toSorted((left, right) => left.key < right.key ? -1 : 1);
}
