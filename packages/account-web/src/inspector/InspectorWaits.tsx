import type { InspectorOverview } from '@gitspace/protocol';
import type { WaitingItem, WorkspacePhase } from '@gitspace/protocol-workspace';
import { useContext, useMemo, type ReactNode } from 'react';
import { InboxSourcesContext } from '../inbox/data.js';
import { plain, waitingScripts, yours } from '../inbox/lines.js';
import { roleAllows, workspaceItems, type InboxSources } from '../inbox/model.js';
import { reviewAsks } from '../review-stands.js';
import { InspectorWaitsContext, type InspectorWait } from './mini-map.js';

type Place = { projectId: string; workspaceId: string; phase: WorkspacePhase | null };

/** The page that settles an open item, and what the item asks; null for one whose card stands in the conversation,
 * beside the closed Inspector, as a Space API proposal's does. */
function pageOf(item: WaitingItem): { page: 'goal' | 'environment'; text: string } | null {
  switch (item.kind) {
    // A plan's title is its text, whose first line is its own title.
    case 'plan': return { page: 'goal', text: `Plan to approve: ${plain(item.title.trim().split('\n')[0] ?? '')}` };
    case 'lifecycle-approval': return { page: 'environment', text: `Waits for approval: ${plain(item.title)}` };
    case 'setup-failed': return { page: 'environment', text: `Setup failed: ${plain(item.lastLine) || plain(item.title)}` };
    case 'ask': case 'approval': case 'script': case 'takeover': case 'secure-input': case 'mcp-elicitation': case 'failed': case 'conflict': return null;
  }
}

/** Whether the goal's requirements are no longer as `overview` has them, by the count the workspace's status row carries. */
function goalChanged(sources: InboxSources, { workspaceId }: Place, { goal }: InspectorOverview): boolean {
  const live = sources.rows.find((row) => row.workspaceId === workspaceId)?.goal;
  return !!live && (live.total !== (goal?.requirements.length ?? 0) || live.met !== (goal?.requirements.filter(({ status }) => status === 'accepted').length ?? 0));
}

/** What waits for the viewer in the Inspector of one workspace, from what the page already holds: the Inbox's sources and
 * the overview it opened with. What was asked first comes first. */
export function inspectorWaits(sources: InboxSources, place: Place, overview: InspectorOverview, now: number): InspectorWait[] {
  const { viewer } = sources, row = sources.rows.find(({ workspaceId }) => workspaceId === place.workspaceId);
  if (viewer === null || !row) return [];
  const items = workspaceItems(sources, new Set([place.projectId]), now).flatMap(({ key, workspaceId, item }): InspectorWait[] => {
    const waits = workspaceId === place.workspaceId ? pageOf(item) : null;
    return waits === null || item.kind === 'lifecycle-approval' && !roleAllows(sources, place.projectId, 'environment.approve') ? [] : [{ key, ...waits, tab: waits.page }];
  });
  // The line that approves a script stands above every page.
  const scripts = waitingScripts(sources).filter(({ workspaceId }) => workspaceId === place.workspaceId).map(({ name, n }): InspectorWait => ({ key: `script:${name}:${n}`, text: `Script to approve: ${name} v${n}`, page: 'goal', tab: 'goal' }));
  const review = place.phase === 'ship' ? undefined : sources.reviews.find(({ workspaceId }) => workspaceId === place.workspaceId), me = review?.people.find(({ principalId }) => principalId === viewer);
  const toAccept = yours(sources, row) && !goalChanged(sources, place, overview) ? overview.goal?.requirements.filter(({ status }) => status === 'review') ?? [] : [];
  return [
    ...items, ...scripts,
    ...review && me?.said === null ? [{ key: 'review', text: reviewAsks(review.askedBy, me), page: 'review', tab: overview.changeGuide ? 'guide' : 'files' } satisfies InspectorWait] : [],
    ...toAccept[0] ? [{ key: 'accept', text: toAccept.length === 1 ? `To accept: ${toAccept[0].title}` : `${toAccept.length} requirements to accept`, page: 'goal', tab: 'goal' } satisfies InspectorWait] : [],
  ];
}

/** Tells the workspace page what waits in its Inspector. Nothing outside the account's frame, and in an archived
 * workspace. A change in another workspace draws nothing here again. */
export function InspectorWaitsProvider({ place, overview, archived, children }: { place: Place; overview: InspectorOverview; archived: boolean; children: ReactNode }) {
  const inbox = useContext(InboxSourcesContext), sources = archived ? null : inbox;
  const waits = sources ? inspectorWaits(sources, place, overview, Date.now()) : [];
  const outdated = sources !== null && goalChanged(sources, place, overview);
  const value = useMemo(() => ({ waits, outdated }), [JSON.stringify(waits), outdated]);
  return <InspectorWaitsContext.Provider value={value}>{children}</InspectorWaitsContext.Provider>;
}
