import type { InspectorOverview } from '@gitspace/protocol';
import type { WaitingItem, WorkspacePhase } from '@gitspace/protocol-workspace';
import { useContext, useMemo, type ReactNode } from 'react';
import { asks, waitingScripts, yours } from '../board/waits.js';
import { InboxSourcesContext } from '../inbox/data.js';
import { roleAllows, workspaceItems, type InboxSources } from '../inbox/model.js';
import { reviewAsks } from '../review-stands.js';
import { InspectorWaitsContext, type InspectorWait } from './mini-map.js';

type Place = { projectId: string; workspaceId: string; phase: WorkspacePhase | null };

/** The page that settles an open item; null for one whose card stands in the conversation, beside the closed Inspector. A
 * Space API proposal is one of those: approved on the Services page, its question would stay open. */
function pageOf(item: WaitingItem): 'goal' | 'environment' | null {
  switch (item.kind) {
    case 'plan': return 'goal';
    case 'lifecycle-approval': case 'setup-failed': return 'environment';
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
    const page = workspaceId === place.workspaceId ? pageOf(item) : null;
    return page === null || item.kind === 'lifecycle-approval' && !roleAllows(sources, place.projectId, 'environment.approve') ? [] : [{ key, text: asks(item), page, tab: page }];
  });
  // The line that approves a script stands above every page.
  const scripts = (waitingScripts(sources).byWorkspace.get(place.workspaceId) ?? []).map(({ name, n }): InspectorWait => ({ key: `script:${name}:${n}`, text: `Script to approve: ${name} v${n}`, page: 'goal', tab: 'goal' }));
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
