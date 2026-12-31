// The chat with GitSpace inside Cmd+K (`CommandKModal.tsx`): every exchange the person kept, oldest first, older ones as
// they scroll up, and what can be done from an answer: open what it links or changed, start a workspace, delete.
// ↑ from the field goes into it; there ↑ and ↓ go from one exchange to the next, Tab through its links and buttons, Delete
// deletes it, and Escape or typing goes back to the field.
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { Button } from '@gitspace/ui';
import { Plus, Trash01 } from '@untitledui/icons';
import type { ChatChange, ChatEntry, ChatPlace } from '@gitspace/protocol/assistant-chat';
import { dayLabel, fullTime, shortTime } from './chat/time.js';
import type { CommandChatState, Writing } from './command-chat.js';
import { GitSpaceMarkdown } from './GitSpaceMarkdown.js';
import { glyph } from './glyph.js';
import { productLink } from './routes.js';

/** How near an end of the list more of the chat is read, and how near its end new words keep it there. */
const EDGE_PX = 120;
/** A small button of an exchange: there when a mouse is over it or the focus in it, and always where there is no mouse. */
const ROW_BUTTON = 'flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-hover hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100';

export interface CommandChatProps {
  chat: CommandChatState;
  /** What is open behind the dialog. */
  place: ChatPlace | null;
  /** The projects a workspace can be started in, for an answer that is about none. */
  projects: readonly { id: string; name: string }[];
  /** The exchange a search opened: shown in the middle, with the focus. */
  found: string | null;
  list: RefObject<HTMLDivElement | null>;
  onOpenWorkspace(projectId: string, workspaceId: string): void;
  onOpenProject(projectId: string): void;
  onStartWorkspace(projectId: string, entry: ChatEntry): void;
  onAsk(question: string): void;
  /** A link in an answer opened a page of GitSpace. */
  onLeave(): void;
  /** Back to the field. */
  onField(): void;
}

export function CommandChat({ chat, place, projects, found, list, onOpenWorkspace, onOpenProject, onStartWorkspace, onAsk, onLeave, onField }: CommandChatProps) {
  const { entries, older, newer, loading, error, writing, more } = chat;
  const atEnd = useRef(true);
  const edges = useRef<{ first: string | undefined; height: number }>({ first: undefined, height: 0 });

  // Older exchanges come in above what is read, which stays where it is; at the end, new words keep the end in view.
  useLayoutEffect(() => {
    const element = list.current;
    if (element === null) return;
    const first = entries?.[0]?.id;
    if (edges.current.first !== undefined && first !== edges.current.first && entries?.some((entry) => entry.id === edges.current.first)) element.scrollTop += element.scrollHeight - edges.current.height;
    else if (atEnd.current && !newer) element.scrollTop = element.scrollHeight;
    edges.current = { first, height: element.scrollHeight };
  }, [entries, writing, newer, list]);

  /** The found exchange that was brought into view: once, not again as more of the chat comes in around it. */
  const brought = useRef<string | null>(null);
  useEffect(() => {
    if (found === null || brought.current === found || !entries?.some((entry) => entry.id === found)) return;
    brought.current = found;
    atEnd.current = false;
    const row = entryRow(list.current, found);
    row?.scrollIntoView({ block: 'center' });
    row?.focus({ preventScroll: true });
  }, [found, entries, list]);

  /** Reads more of the chat when an end of what is there is near. */
  const reach = () => {
    const element = list.current;
    if (element === null || element.clientHeight === 0 || loading || error !== null) return;
    if (older && element.scrollTop < EDGE_PX) void more('older');
    else if (newer && element.scrollHeight - element.scrollTop - element.clientHeight < EDGE_PX) void more('newer');
  };
  // Someone may have scrolled there while the last read was still on its way.
  useEffect(reach, [loading]);
  const onScroll = () => {
    const element = list.current;
    if (element !== null) atEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < EDGE_PX / 2;
    reach();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onField(); return; }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-chat-entry]')];
    const at = rows.findIndex((row) => row.contains(document.activeElement));
    const next = rows[at + (event.key === 'ArrowUp' ? -1 : 1)];
    event.preventDefault();
    if (next) { next.focus(); next.scrollIntoView({ block: 'nearest' }); }
    else if (event.key === 'ArrowDown') onField();
    else if (older && !loading) void more('older');
  };

  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    const link = event.target instanceof Element ? event.target.closest('a') : null;
    if (link !== null && productLink(link.href) !== null && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && link.target !== '_blank') onLeave();
  };

  let day = '';
  return <div ref={list} role="log" aria-label="Your chat with GitSpace" aria-busy={loading} onScroll={onScroll} onKeyDown={onKeyDown} onClick={onClick} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 py-3">
    {error !== null ? <p role="alert" className="mb-3 text-caption text-destructive">{error}</p> : null}
    {entries === null ? <div className="py-6 text-center text-caption text-muted-foreground">{loading ? 'Opening your chat…' : error !== null ? <Button variant="secondary" size="compact" onClick={() => { void chat.open(found ?? undefined); onField(); }}>Try again</Button> : null}</div>
      : entries.length === 0 ? <div className="py-6 text-center text-caption text-muted-foreground">
        <p>Ask GitSpace about your projects, workspaces and pull requests.</p>
        <p>What you ask and its answers stay here until you delete them. Nobody else can read them.</p>
      </div>
      : <>
        {older ? <p className="pb-3 text-center text-caption text-muted-foreground">{loading ? 'Reading further back…' : 'Scroll up for more'}</p> : null}
        <ol className="flex flex-col gap-5">
          {entries.map((entry, index) => {
            const label = dayLabel(new Date(entry.askedAt));
            const divide = label !== day;
            day = label;
            return <Fragment key={entry.id}>
              {divide ? <li aria-hidden className="text-center text-caption text-muted-foreground">{label}</li> : null}
              <ChatRow entry={entry} writing={writing[entry.id]} last={index === entries.length - 1 && !newer} place={place} projects={projects} chat={chat}
                onOpenWorkspace={onOpenWorkspace} onOpenProject={onOpenProject} onStartWorkspace={onStartWorkspace} onAsk={onAsk} onField={onField} />
            </Fragment>;
          })}
        </ol>
        {newer ? <div className="pt-4 text-center"><Button variant="tertiary" size="compact" onClick={() => { atEnd.current = true; void chat.open(); onField(); }}>Go to the end</Button></div> : null}
      </>}
  </div>;
}

/** The row of exchange `id`, or the last one. */
export function entryRow(list: HTMLElement | null, id?: string): HTMLElement | null {
  const rows = [...list?.querySelectorAll<HTMLElement>('[data-chat-entry]') ?? []];
  return (id === undefined ? rows.at(-1) : rows.find((row) => row.dataset.chatEntry === id)) ?? null;
}

function ChatRow({ entry, writing, last, place, projects, chat, onOpenWorkspace, onOpenProject, onStartWorkspace, onAsk, onField }: Pick<CommandChatProps, 'place' | 'projects' | 'chat' | 'onOpenWorkspace' | 'onOpenProject' | 'onStartWorkspace' | 'onAsk' | 'onField'> & { entry: ChatEntry; writing: Writing | undefined; last: boolean }) {
  const [deleting, setDeleting] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const row = useRef<HTMLLIElement>(null);
  const at = new Date(entry.askedAt);
  const { about, workspace } = entry;
  // Not for what is open already, nor for a workspace the answer links itself.
  const elsewhere = about !== null && (about.kind === 'workspace' ? about.id !== place?.workspaceId && !entry.answer?.includes(`workspace=${encodeURIComponent(about.id)}`) : about.id !== place?.projectId || place.workspaceId !== null);
  const startable = entry.state !== 'answering' && workspace === null && projects.length > 0;
  const actions = entry.state !== 'answering' && (elsewhere || entry.state === 'failed' || workspace !== null || (startable && last));
  const start = () => {
    const only = entry.projectId ?? (projects.length === 1 ? projects[0]?.id : undefined);
    if (only === undefined) setChoosing((now) => !now);
    else onStartWorkspace(only, entry);
  };
  return <li ref={row} data-chat-entry={entry.id} tabIndex={-1} aria-label={`You asked: ${entry.question}`} aria-busy={entry.state === 'answering'}
    onKeyDown={(event) => {
      // Deleting asks once more; its button has the focus then.
      if (event.target !== event.currentTarget) return;
      if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); setDeleting(true); }
      else if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) onField();
    }}
    className="group -mx-1.5 rounded-lg px-1.5 py-1 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-foreground/30">
    <div className="flex min-h-6 items-start gap-1">
      <p className="min-w-0 flex-1 text-[14px] font-medium text-foreground [overflow-wrap:anywhere]">{entry.question}</p>
      {startable && !last ? <button type="button" aria-label="Start a workspace for this" title="Start a workspace for this" aria-expanded={choosing || undefined} onClick={start} className={ROW_BUTTON}><Plus width={14} height={14} strokeWidth={1.6} /></button> : null}
      {deleting ? null : <button type="button" aria-label="Delete this question and its answer" title="Delete this question and its answer" onClick={() => setDeleting(true)} className={ROW_BUTTON}><Trash01 width={14} height={14} strokeWidth={1.6} /></button>}
      <time dateTime={entry.askedAt} title={fullTime(entry.askedAt)} className="ml-1 shrink-0 pt-0.5 text-caption text-muted-foreground">{shortTime(at).split(' · ').at(-1)}</time>
    </div>
    {deleting ? <SureDelete what="Delete this question and its answer for good?" onKeep={() => { setDeleting(false); row.current?.focus(); }} onDelete={() => { onField(); void chat.remove(entry.id); }} /> : null}
    <div className="mt-1 text-[14px] leading-relaxed">
      {entry.state === 'answering' ? <Unfinished writing={writing} />
        : entry.answer !== null ? <GitSpaceMarkdown>{entry.answer}</GitSpaceMarkdown>
        : <p className="text-body text-muted-foreground">{entry.failure ?? 'GitSpace restarted during this answer, so it was cut off.'}</p>}
    </div>
    {entry.changes.map((change) => <Change key={change.nonce} change={change} answering={entry.state === 'answering'} onOpenWorkspace={onOpenWorkspace} />)}
    {actions ? <div className="mt-2 flex flex-wrap items-center gap-1.5">
      {elsewhere ? <Button variant="secondary" size="compact" onClick={() => about.kind === 'workspace' ? onOpenWorkspace(about.projectId, about.id) : onOpenProject(about.id)}>Open {about.name}</Button> : null}
      {entry.state === 'failed' ? <Button variant="secondary" size="compact" disabled={chat.busy} onClick={() => onAsk(entry.question)}>Ask again</Button> : null}
      {workspace !== null ? <Button variant="secondary" size="compact" onClick={() => onOpenWorkspace(workspace.projectId, workspace.workspaceId)}>Started {workspace.name}</Button> : null}
      {startable && last ? <Button variant="ghost" size="compact" leadingIcon={glyph(Plus)} aria-expanded={choosing || undefined} onClick={start}>Start a workspace for this</Button> : null}
    </div> : null}
    {choosing ? <div role="group" aria-label="Project for the workspace" className="mt-1.5 flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
      <span className="self-center text-caption text-muted-foreground">In which project?</span>
      {projects.map((project) => <Button key={project.id} variant="secondary" size="compact" onClick={() => onStartWorkspace(project.id, entry)}>{project.name}</Button>)}
    </div> : null}
  </li>;
}

/** An answer that is on its way: its words so far, or what GitSpace's records say already, and the web page it looks at. */
function Unfinished({ writing }: { writing: Writing | undefined }) {
  const page = writing?.page;
  return <>
    {writing !== undefined && writing.text !== '' ? <GitSpaceMarkdown streaming>{writing.text}</GitSpaceMarkdown> : <>
      {writing?.status ? <GitSpaceMarkdown>{writing.status}</GitSpaceMarkdown> : null}
      <p role="status" className="animate-pulse text-body text-muted-foreground motion-reduce:animate-none">{writing?.status ? 'Looking closer…' : 'Looking in GitSpace…'}</p>
    </>}
    {page ? <figure className="mt-2 flex w-72 max-w-full flex-col gap-1">
      <img src={`data:image/jpeg;base64,${page.picture}`} alt="" className="rounded-lg border border-border" />
      <figcaption className="truncate text-caption text-muted-foreground">GitSpace’s browser: {page.title || page.url}</figcaption>
    </figure> : null}
  </>;
}

/** A change GitSpace made for an answer, and how it went; `answering`: the answer that makes it is still being written. */
function Change({ change, answering, onOpenWorkspace }: { change: ChatChange; answering: boolean; onOpenWorkspace(projectId: string, workspaceId: string): void }) {
  const { state, workspace } = change;
  let end: ReactNode;
  if (state === 'confirm' && change.confirmUrl !== null) end = <a href={change.confirmUrl} target="_blank" rel="noopener noreferrer" className="text-caption underline underline-offset-2">Confirm with your passkey</a>;
  else if (state === 'done' && workspace !== null) end = <Button variant="secondary" size="compact" onClick={() => onOpenWorkspace(workspace.projectId, workspace.workspaceId)}>Done · open {workspace.name}</Button>;
  else end = <span className="text-caption text-muted-foreground">{state === 'done' ? 'Done' : state === 'making' ? answering ? 'Doing it…' : 'GitSpace restarted here. Check whether it was done.' : 'Not done'}</span>;
  return <div role="group" aria-label={`Change: ${change.title}`} className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-border bg-surface-2 px-3 py-2">
    <div className="min-w-0 flex-1 basis-56">
      <p className="text-body font-medium text-foreground">{change.title}</p>
      <p className="text-caption text-muted-foreground">{change.why}</p>
      {change.detail !== null ? <p className="mt-1 line-clamp-4 whitespace-pre-wrap border-l-2 border-border pl-2 text-caption text-foreground [overflow-wrap:anywhere]">{change.detail}</p> : null}
      {change.reason !== null ? <p role="alert" className="mt-1 text-caption text-destructive">{change.reason}</p> : null}
    </div>
    {end}
  </div>;
}

function Said({ children }: { children: ReactNode }) { return <span className="text-caption text-muted-foreground">{children}</span>; }

/** Asked once more before something is deleted for good. The way back has the focus, so Enter twice deletes nothing. */
export function SureDelete({ what, onKeep, onDelete }: { what: string; onKeep(): void; onDelete(): void }) {
  return <div role="alertdialog" aria-label={what} className="mt-1.5 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2">
    <span className="min-w-0 flex-1 basis-48 text-caption text-foreground">{what}</span>
    <Button autoFocus variant="secondary" size="compact" onClick={onKeep}>Keep</Button>
    <Button variant="tertiary" size="compact" className="text-destructive" onClick={onDelete}>Delete</Button>
  </div>;
}
