// What the panel beside a card reads, from the cloud: no computer is asked, and nothing starts in the workspace.
import type { WorkspacePeek } from '@gitspace/protocol/rpc-contract';
import { useState, type ReactNode } from 'react';
import { rpcClient } from '../rpc-client.js';
import { knownOf, PeekDetailsContext, stampOf, type PeekSource } from './WorkPeek.js';
import type { Work } from './work.js';

/** What was read of a workspace stands this long while nothing about its card changes. */
const KEPT_MS = 60_000;

/** What `read` answers of a workspace, kept. One that failed is read again the next time. */
function kept<T>(read: (work: Work) => Promise<T>): (work: Work) => Promise<T> {
  const answers = new Map<string, { stamp: string; at: number; answer: Promise<T> }>();
  return (work) => {
    const { id } = work.item, stamp = stampOf(work), before = answers.get(id);
    if (before && before.stamp === stamp && Date.now() - before.at < KEPT_MS) return before.answer;
    const next = { stamp, at: Date.now(), answer: read(work) };
    answers.set(id, next);
    next.answer.catch(() => { if (answers.get(id) === next) answers.delete(id); });
    return next.answer;
  };
}

/** `peek`: reads one workspace, with its pull request's files or without. */
export function peekSource(peek: (projectId: string, workspaceId: string, files: boolean) => Promise<WorkspacePeek>): PeekSource {
  return {
    read: kept(async (work) => {
      const { item } = work, { message, question, requirements, computer } = await peek(item.workspace.projectId, item.id, false);
      const read = { requirements, computer, question, message: message && { text: message.text, at: message.at === null ? null : new Date(message.at) } };
      // A workspace still on the release before answers neither, right after an update: what the card has stays.
      return message || question ? read : { ...knownOf(work), requirements, computer };
    }),
    // GitHub answers later than the rest, and only an open pull request has files to show.
    files: kept(async ({ item, pulls }) => pulls.some(({ state }) => state === 'open' || state === 'draft') ? (await peek(item.workspace.projectId, item.id, true)).files : []),
  };
}

async function peekWorkspace(projectId: string, workspaceId: string, files: boolean): Promise<WorkspacePeek> {
  const read = await rpcClient.workspace.peek({ projectId, workspaceId, files });
  if (read.status === 'error') throw read.error;
  return read.value;
}

export function LivePeekDetails({ children }: { children: ReactNode }) {
  const [source] = useState(() => peekSource(peekWorkspace));
  return <PeekDetailsContext.Provider value={source}>{children}</PeekDetailsContext.Provider>;
}
