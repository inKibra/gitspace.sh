import { useContext, useMemo } from 'react';
import { useInboxSources } from './data.js';
import { useHeldActions } from './held.js';
import type { Scope } from './model.js';
import { useNow } from '../pane.js';
import { ProjectGraphsContext } from '../sidebar/project-graph.js';
import { inboxOf, type Inbox, type InboxLine } from './lines.js';

/** The Inbox of `scope` (null: every project), and `count`: how many lines wait. A line dealt with in this tab whose
 * call went is gone at once; one still held for Undo stays, but counts no more. */
export function useInbox(scope: Scope): Inbox & { count: number } {
  const sources = useInboxSources(), graphs = useContext(ProjectGraphsContext), held = useHeldActions(), now = useNow(60_000);
  const board = useMemo(() => inboxOf(sources, (id) => graphs[id]?.pullRequests ?? null, scope, now), [sources, graphs, scope, now]);
  const keys = ({ bodies }: InboxLine) => bodies.flatMap((body) => body.kind === 'account' ? [body.item.key] : body.kind === 'scripts' ? body.group.entries.map(({ key }) => key) : []);
  const left = (line: InboxLine, dealtWith: (key: string) => boolean) => { const all = keys(line); return !all.length || !all.every(dealtWith); };
  const lines = board.lines.filter((line) => left(line, (key) => held.state(key)?.kind === 'sent'));
  return { ...board, lines, count: lines.filter((line) => left(line, (key) => held.cleared(key))).length };
}
