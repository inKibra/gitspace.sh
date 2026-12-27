import { createContext, type ReactNode } from 'react';

/** The part of a workspace's page a line of the Inbox opens: its agent's last message with the cards in it and the
 * composer, what there is to review, or its Environment. */
export type LinePart = 'message' | 'review' | 'environment';
/** Set around a workspace opened in a line: the workspace shows that part alone, without its header and Inspector. Null
 * on a workspace's own page. */
export const LinePartContext = createContext<LinePart | null>(null);
/** Mounts a workspace for a line; the account's frame provides it. */
export const LineWorkspaceContext = createContext<(props: { projectId: string; workspaceId: string; part: LinePart }) => ReactNode>(() => null);
