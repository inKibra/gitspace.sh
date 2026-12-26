// Where a ghost opens from inside a workspace's view: "Ask a ghost about this" on each entry of its main transcript, a
// ghost from a compaction row's point in time, and a ghost of a subagent's session from its entry or Inspector card.
import { GHOST_ENTRY_ORDINALS } from '@gitspace/protocol-runtime';
import { Tooltip } from '@gitspace/ui';
import { Check, ClockRewind, Link01 } from '@untitledui/icons';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { GHOST, GhostGlyph } from './ghost-parts.js';
import { summonGhost, type GhostSubject } from './ghost-store.js';

/** The workspace on screen, its main conversation as the session: set by the workspace view. */
export const GhostWorkspace = createContext<GhostSubject | null>(null);
/** True inside the transcript of the workspace's main conversation, whose entries a ghost of it cites. */
export const GhostMainTranscript = createContext(false);

/** Builds a shareable deep link to a specific transcript entry (`?project=...&workspace=...&entry=<ordinal>`). */
export function transcriptEntryUrl(workspace: { projectId: string; workspaceId: string }, ordinal: number, origin?: string): string {
  const base = origin ?? (typeof window !== 'undefined' ? window.location.origin : '');
  const params = new URLSearchParams();
  params.set('project', workspace.projectId);
  if (workspace.workspaceId && workspace.workspaceId !== workspace.projectId) {
    params.set('workspace', workspace.workspaceId);
  }
  params.set('entry', String(ordinal));
  return `${base}/?${params.toString()}`;
}

/**
 * A transcript entry of the workspace's main conversation (at `ordinal`): while hovered it offers "Ask a ghost about
 * this", a ghost of the conversation about that entry. A compaction row also offers a ghost from that point: it reads
 * nothing after the row, and the drive as it was then.
 */
export function GhostEntry({ ordinal, compaction, children }: { ordinal: number; compaction: boolean; children: ReactNode }) {
  const workspace = useContext(GhostWorkspace);
  const main = useContext(GhostMainTranscript);
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | null>(null);
  useEffect(() => () => { if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current); }, []);
  const copyLink = useCallback(() => {
    if (!workspace) return;
    const url = transcriptEntryUrl(workspace, ordinal);
    const mark = () => {
      setCopied(true);
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), 1800);
    };
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(url).then(mark, () => {
        const area = document.createElement('textarea');
        area.value = url;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.append(area);
        area.select();
        try { document.execCommand('copy'); mark(); } finally { area.remove(); }
      });
    } else {
      mark();
    }
  }, [workspace, ordinal]);
  if (!workspace || !main) return children;
  const entry = Math.floor(ordinal / GHOST_ENTRY_ORDINALS);
  return <div className="group/ghost-entry relative min-w-0 [@media(hover:none)]:min-h-[52px]" data-ghost-entry={entry}>
    {children}
    {compaction ? <Tooltip side="left" content={<span className="block max-w-[240px] whitespace-normal leading-snug">A ghost that reads this conversation only up to here, and the drive as it was then: what did the agent know, and what did this summary leave out?</span>}>
      <button type="button" aria-label="Ask a ghost from here" onClick={() => summonGhost({ ...workspace, until: entry })}
        className="ghost-ask absolute right-0 top-0 inline-flex h-6 items-center gap-1 rounded-full px-2 text-[11px] font-medium"><ClockRewind width={12} height={12} strokeWidth={1.75} />Ghost from here</button>
    </Tooltip> : null}
    <div className="absolute -right-7 top-0.5 flex flex-col items-center gap-0.5 opacity-0 transition-opacity duration-100 [--touch-height:26px] group-hover/ghost-entry:opacity-100 group-focus-within/ghost-entry:opacity-100">
      <Tooltip side="left" content={copied ? 'Link copied' : 'Copy link to message'}>
        <button type="button" aria-label={copied ? 'Link copied' : 'Copy link to message'} onClick={copyLink}
          className={`flex size-6 items-center justify-center rounded-full hover:bg-foreground/[0.07] ${copied ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground hover:text-foreground'}`}>
          {copied ? <Check width={13} height={13} strokeWidth={2} /> : <Link01 width={13} height={13} strokeWidth={1.75} />}
        </button>
      </Tooltip>
      <Tooltip side="left" content="Ask a ghost about this">
        <button type="button" aria-label="Ask a ghost about this" onClick={() => summonGhost(workspace, { about: entry })}
          className="flex size-6 items-center justify-center rounded-full hover:bg-foreground/[0.07]" style={{ color: GHOST }}><GhostGlyph size={15} /></button>
      </Tooltip>
    </div>
  </div>;
}

/** A ghost of one session of the workspace on screen (a subagent's, by its conversation id), from its entry or card. */
export function GhostSessionButton({ conversationId, title }: { conversationId: string; title: string }) {
  const workspace = useContext(GhostWorkspace);
  if (!workspace) return null;
  return <Tooltip side="top" content={`Ask a ghost about ${title} · reads its session, changes nothing`}>
    <button type="button" aria-label={`Ask a ghost about ${title}`} data-ghost-session={conversationId} onClick={() => summonGhost({ ...workspace, conversationId, title, until: null })}
      className="ghost-ask inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium"><GhostGlyph size={14} />Ask a ghost</button>
  </Tooltip>;
}
