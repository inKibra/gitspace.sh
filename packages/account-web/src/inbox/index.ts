// The Inbox: its page and button, and the sources both read under one provider (data.ts).
import type { WaitingItem } from '@gitspace/protocol-workspace';
import { useInboxSources } from './data.js';
import { useHeldActions } from './held.js';
import { workspaceItems } from './model.js';

export { InboxButton } from './InboxButton.js';
export { InboxPage } from './InboxPage.js';
export { InboxProvider, InboxSourcesContext } from './data.js';
export { LinePartContext, LineWorkspaceContext, type LinePart } from './line-part.js';
export { readOpenLine } from './location.js';

const SUMMARY_KIND: Record<WaitingItem['kind'], 'question' | 'plan' | 'problem' | 'approval'> = {
  ask: 'question', plan: 'plan', approval: 'approval', 'lifecycle-approval': 'approval', script: 'approval', takeover: 'question', 'secure-input': 'question', 'mcp-elicitation': 'question',
  failed: 'problem', 'setup-failed': 'problem', conflict: 'problem',
};

/** A compact card's line: the workspace's oldest open item and how many are open. */
export function useWaitingSummary(workspaceId: string): { text: string; kind: 'question' | 'plan' | 'problem' | 'approval'; count: number } | null {
  const sources = useInboxSources();
  const held = useHeldActions();
  const open = workspaceItems(sources, null, Date.now()).filter(entry => entry.workspaceId === workspaceId && !held.cleared(entry.key));
  const first = open[0];
  if (!first) return null;
  const title = first.item.title.replace(/\s+/gu, ' ').trim();
  return { text: open.length > 1 ? `${title} · +${open.length - 1}` : title, kind: SUMMARY_KIND[first.item.kind], count: open.length };
}
