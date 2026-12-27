// Comments from review threads, which nobody writes any more since comments go with messages (docs/BLOCK-DOCUMENTS-DESIGN.md
// §4). Files lists every one never settled, whatever it was on; a file shows its own beside the comments of today.
import type { ReviewAnchor, ReviewThreadView } from '@gitspace/protocol';
import { Button, useShape } from '@gitspace/ui';
import { ChevronDown, ChevronRight } from '@untitledui/icons';
import { useContext } from 'react';
import { driveFileName } from '../comments/CommentLayer.js';
import type { CommentNote } from '../comments/context.js';
import { REPO_ENTITY } from '../comments/document-notes.js';
import { WorkspaceNotes } from '../notes-context.js';
import { formatDate } from './inspector-shared.js';

/** Who wrote a message of one: a person by name, or the agent. */
function authorOf(id: string, nameOf: ((principalId: string) => string) | undefined): string {
  return id.startsWith('conversation:') ? 'Agent' : nameOf?.(id) ?? 'Someone';
}

/** Those on the file at `path`, as its comments show. They never kept their lines' words, so they stand on their lines
 * only while the file is the very one they were written on. */
export function olderNotes(threads: readonly ReviewThreadView[], path: string, nameOf: ((principalId: string) => string) | undefined): CommentNote[] {
  return threads.flatMap(({ id, anchor, resolved, messages, createdAt }): CommentNote[] => {
    const [first, ...answers] = messages;
    if (resolved || !first || !('path' in anchor) || anchor.path !== path) return [];
    return [{
      id, state: 'sent', replies: [], written: createdAt, by: authorOf(first.authorId, nameOf),
      note: [first.body, ...answers.map((answer) => `${authorOf(answer.authorId, nameOf)}: ${answer.body}`)].join('\n\n'),
      anchor: {
        document: { kind: 'repo', path, commit: anchor.kind === 'file' ? anchor.commitId : anchor.headCommit }, quote: '',
        target: anchor.kind === 'line' ? { kind: 'lines', exhibit: REPO_ENTITY, side: anchor.side, start: anchor.startLine, end: anchor.endLine, blobId: anchor.blobId } : { kind: 'entity', ref: REPO_ENTITY },
      },
    }];
  });
}

/** What one was on, in words. */
function placeOf(anchor: ReviewAnchor): string {
  switch (anchor.kind) {
    case 'workspace': return 'The whole workspace';
    case 'plan-step': return 'A step of the plan';
    case 'artifact': return driveFileName(anchor.url);
    case 'line': return `${anchor.path} · ${anchor.startLine === anchor.endLine ? `Line ${anchor.startLine}` : `Lines ${anchor.startLine}–${anchor.endLine}`}${anchor.side === 'base' ? ' before the change' : ''}`;
    default: return anchor.path;
  }
}

/** One line in Files that opens the list of all never settled, and `named`, one some evidence names. `onOpen` shows what
 * one was on. */
export function OlderComments({ threads, named, open, onOpenList, onOpen }: { threads: readonly ReviewThreadView[]; named: string | null; open: boolean; onOpenList(open: boolean): void; onOpen(anchor: ReviewAnchor): void }) {
  const shape = useShape();
  const nameOf = useContext(WorkspaceNotes)?.nameOf;
  const unsettled = threads.filter(({ resolved }) => !resolved).length;
  const listed = threads.filter(({ id, resolved }) => !resolved || id === named);
  if (!listed.length) return null;
  const Chevron = open ? ChevronDown : ChevronRight;
  return <section aria-label="Older comments" className="flex min-h-0 flex-col gap-2 px-4 pb-3">
    <Button variant="ghost" size="compact" type="button" className="self-start" aria-expanded={open} onClick={() => onOpenList(!open)}><Chevron width={14} height={14} strokeWidth={1.5} />{unsettled ? `${unsettled} older comment${unsettled === 1 ? '' : 's'} never settled` : 'An older comment'}</Button>
    {open ? <ul className="flex max-h-80 flex-col gap-2 overflow-auto">{listed.map(({ id, anchor, messages, createdAt }) => <li key={id} data-older-comment={id} className={`${shape.container} flex flex-col items-start gap-1 border border-border bg-background p-2.5`}>
      {anchor.kind === 'workspace' ? <span className="text-caption font-medium text-foreground">{placeOf(anchor)}</span>
        : <button type="button" onClick={() => onOpen(anchor)} className="max-w-full text-left text-caption font-medium text-foreground [overflow-wrap:anywhere] hover:underline">{placeOf(anchor)}</button>}
      {messages.map((message) => <p key={message.id} className="whitespace-pre-wrap text-caption text-foreground [overflow-wrap:anywhere]"><span className="text-muted-foreground">{authorOf(message.authorId, nameOf)} · </span>{message.body}</p>)}
      <time className="text-[11px] text-muted-foreground">{formatDate(createdAt)}</time>
    </li>)}</ul> : null}
  </section>;
}
