import { Button } from '@gitspace/ui';
import { useResultQuery } from 'result-rpc/react';
import type { CarriedComment } from '@gitspace/protocol-runtime/comments';
import { useContext, useState, type ReactNode } from 'react';
import { CommentLayer } from '../comments/context.js';
import { reviewOnGitHub } from '../review-on-github.js';
import { rpcClient } from '../rpc-client.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import type { LinkedPullRequest } from '../sidebar/project-graph.js';

type Says = 'lgtm' | 'changes' | 'merge';

/** What a holder says of their own agent's work: a message to it, sent with the second click, and their review on GitHub.
 * That comes first, so the agent finds it there when it merges. */
function SayToAgent({ workspaceId, pull, onSay }: { workspaceId: string; pull: LinkedPullRequest | undefined; onSay(text: string, comments: readonly CarriedComment[]): Promise<void> }) {
  // The comments they made here go with it, as with a message in the chat.
  const comments = (useContext(CommentLayer)?.notes ?? []).flatMap(({ id, note, state }): CarriedComment[] => state === 'staged' && note !== null ? [{ id, note }] : []);
  const [says, setSays] = useState<Says | null>(null), [note, setNote] = useState(''), [sending, setSending] = useState(false), [error, setError] = useState<string | null>(null), [sent, setSent] = useState<string | null>(null);
  const label = { lgtm: 'LGTM…', changes: 'Needs changes…', merge: 'Merge…' };
  const empty = says === 'changes' && !note.trim() && comments.length === 0;
  const send = async (): Promise<void> => {
    if (says === null || empty) return;
    setSending(true);
    setError(null);
    try {
      const words = { lgtm: 'LGTM.', changes: 'This needs changes.', merge: pull ? `LGTM. Merge #${pull.number}.` : 'LGTM. Merge it.' }[says];
      // GitHub gets their note only: a comment says little without its place. It takes no "changes" without words.
      const onGitHub = note.trim() || (says === 'changes' ? 'My comments are in GitSpace.' : null);
      const line = pull ? await reviewOnGitHub(workspaceId, null, says === 'changes' ? 'changes' : 'lgtm', onGitHub) : null;
      await onSay(note.trim() ? `${words}\n\n${note.trim()}` : words, comments);
      setSent([{ lgtm: 'Your agent has your LGTM.', changes: 'Your agent works on it.', merge: 'Your agent merges it, or says why not.' }[says], line].filter(Boolean).join(' '));
      setSays(null);
      setNote('');
    } catch (failure) { setError(rpcErrorMessage(failure, 'Tell the agent')); }
    setSending(false);
  };
  // It stays in sight while the guide under it is read.
  return <section aria-label="Your review" className="sticky top-0 z-20 -mx-4 flex flex-col gap-3 border-b border-border bg-card px-4 py-3 sm:-mx-6 sm:px-6">
    <div className="flex flex-wrap items-center gap-2">
      {(['lgtm', 'changes', 'merge'] satisfies Says[]).map((option) => <Button key={option} variant={option === 'lgtm' ? 'primary' : 'secondary'} size="sm" active={says === option} aria-pressed={says === option} onClick={() => { setSent(null); setSays(says === option ? null : option); }}>{label[option]}</Button>)}
      {sent ? <span role="status" className="text-body text-muted-foreground">{sent}</span> : null}
    </div>
    {says ? <form data-line-says={says} className="flex flex-col gap-2" onKeyDown={(event) => { if (event.key === 'Escape') setSays(null); }} onSubmit={(event) => { event.preventDefault(); void send(); }}>
      <textarea autoFocus rows={2} value={note} aria-label={says === 'changes' ? 'What has to change' : 'Note'} placeholder={says === 'changes' ? 'What has to change?' : 'Add a note, if you like'} onChange={(event) => setNote(event.currentTarget.value)}
        onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void send(); } }}
        className="w-full resize-y rounded-md border border-border bg-background p-2 text-body text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]" />
      <span className="flex flex-wrap items-center justify-end gap-2">
        <span className="min-w-0 flex-1 basis-52 text-caption text-muted-foreground">{says === 'merge' ? `Your agent merges ${pull ? `#${pull.number}` : 'it'}.` : 'Goes to your agent, as your message.'}{comments.length ? ` Your ${comments.length === 1 ? 'comment goes' : `${comments.length} comments go`} with it.` : null}</span>
        <Button variant="ghost" size="compact" onClick={() => setSays(null)}>Cancel</Button>
        <Button variant="primary" size="compact" type="submit" loading={sending} disabled={sending || empty}>{says === 'lgtm' ? 'Send LGTM' : says === 'merge' ? 'Merge' : 'Send'}</Button>
      </span>
    </form> : null}
    {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
  </section>;
}

/**
 * A review in a line of the Inbox: what one can say of it, then its Review Guide, or the agent's last message where it
 * has none; the changed files open under it. `onSay`: tells the agent, for whoever holds the workspace; null for others,
 * whose review the bar over it takes.
 */
export function LineReview({ spaceId, generation, pull, onSay, guide, message, changes }: {
  spaceId: string; generation: number; pull: LinkedPullRequest | undefined; onSay: ((text: string, comments: readonly CarriedComment[]) => Promise<void>) | null; guide(): ReactNode; message: ReactNode; changes(): ReactNode;
}) {
  const overview = useResultQuery(rpcClient.inspector.overview, { spaceId, expectedGeneration: generation });
  const [open, setOpen] = useState<'message' | 'changes' | null>(null);
  const guided = overview.state === 'success' && Boolean(overview.value.changeGuide?.sections.length);
  const fold = (name: 'message' | 'changes', label: string) => <Button variant="ghost" size="sm" aria-expanded={open === name} onClick={() => setOpen(open === name ? null : name)}>{label}</Button>;
  return <div className="flex min-w-0 flex-col gap-5">
    {onSay ? <SayToAgent workspaceId={spaceId} pull={pull} onSay={onSay} /> : null}
    {overview.state === 'pending' ? null : guided ? guide() : message}
    <div className="flex flex-wrap items-center gap-1 border-t border-border pt-3">
      {guided ? fold('message', 'Last message') : null}
      {fold('changes', 'Changes')}
      {pull?.url ? <Button variant="ghost" size="sm" asChild><a href={pull.url} target="_blank" rel="noreferrer">#{pull.number} on GitHub</a></Button> : null}
    </div>
    {open === 'message' && guided ? message : null}
    {open === 'changes' ? <div className="flex h-[70dvh] min-h-0 flex-col overflow-hidden rounded-xl border border-border">{changes()}</div> : null}
  </div>;
}
