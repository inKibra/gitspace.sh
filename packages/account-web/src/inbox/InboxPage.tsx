import { badgeColors, Button, DropdownContent, DropdownLabel, DropdownMenu, DropdownTrigger, MenuItem, ScrollArea } from '@gitspace/ui';
import { ChevronDown, ChevronRight, Clock } from '@untitledui/icons';
import { useEffect, useMemo, useRef, useState } from 'react';
import { putOffWorkspace, useInboxSources } from './data.js';
import { ReadRows, useReadRows } from './rows.js';
import { ProjectPicker } from '../ProjectPicker.js';
import { selectInspection } from '../routes.js';
import { GroupHeading } from '../sidebar/parts.js';
import { useStackToast } from '../sidebar/stack-toast.js';
import { LineContent } from './LineContent.js';
import { keepOrder, type InboxLine, type LineKind, type MergedLine } from './lines.js';
import { openLine, readInboxProject, storeInboxProject } from './location.js';
import { useInbox } from './useInbox.js';
import { SquareEnd } from '../square/SquareEnd.js';

const KIND: Record<LineKind, { one: string; many: string; color: string }> = {
  question: { one: 'Question', many: 'Questions', color: badgeColors.orange },
  approval: { one: 'Approval', many: 'Approvals', color: badgeColors.violet },
  review: { one: 'Review', many: 'Reviews', color: badgeColors.blue },
  stuck: { one: 'Stuck', many: 'Stuck', color: badgeColors.red },
};

/** Since when, short: the time today, else the day. */
function when(since: string): string {
  const date = new Date(since);
  return date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** When something put off comes back, from `now`, unless something about it changes before. */
function laterChoices(now: number): { label: string; until: string | null }[] {
  const today = new Date(now), untilMonday = (8 - today.getDay()) % 7 || 7;
  const at = (days: number, hour: number): string => new Date(today.getFullYear(), today.getMonth(), today.getDate() + days, hour).toISOString();
  return [
    ...today.getHours() < 12 ? [{ label: 'This afternoon', until: at(0, 14) }] : [],
    { label: 'Tomorrow morning', until: at(1, 9) },
    ...untilMonday > 1 ? [{ label: 'Monday', until: at(untilMonday, 9) }] : [],
    { label: 'Something changes', until: null },
  ];
}

/** One thing that waits: what it is, where, and since when; opened, the thing itself. `gone`: it was dealt with, and
 * stays while it is open. `onLater`: puts its workspace off, or brings it back (null). */
function Line({ line, project, open, gone, until, onLater }: { line: InboxLine; project: string | null; open: boolean; gone: boolean; until?: string | null; onLater: ((later: { until: string | null } | null) => void) | null }) {
  const element = useRef<HTMLElement>(null), { one, color } = KIND[line.kind], { projectId, workspaceId } = line;
  useEffect(() => { if (open) element.current?.scrollIntoView({ block: 'nearest' }); }, [open]);
  const openWorkspace = (inProject: string, id: string): void => selectInspection(inProject, id === inProject ? null : id);
  return <article ref={element} data-line={line.key} className="scroll-mt-16 border-b border-border last:border-b-0">
    <button type="button" aria-expanded={open} onClick={() => openLine(open ? null : line.key)} className={`flex w-full min-w-0 items-start gap-3 px-4 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#6B97FF]/60 max-sm:flex-wrap max-sm:gap-y-1.5 ${open ? 'bg-surface-2' : 'hover:bg-hover'}`}>
      <span className="w-[88px] shrink-0 pt-px"><span className="inline-flex h-5 items-center rounded-full px-2 text-[11.5px] font-medium" style={{ color: `color-mix(in oklab, ${color} 75%, var(--foreground))`, background: `color-mix(in oklab, ${color} 12%, transparent)` }}>{line.label ?? one}</span></span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 max-sm:order-3 max-sm:basis-full">
        <span className={`flex min-w-0 items-baseline gap-2 text-foreground ${open ? 'text-[16px] font-semibold' : 'text-[14px] font-medium'}`}><span title={line.title} className="truncate">{line.title}</span>{line.more && !gone ? <span className="shrink-0 text-[12.5px] font-normal text-muted-foreground">and {line.more} more</span> : null}</span>
        <span className={`text-[12.5px] text-muted-foreground [overflow-wrap:anywhere] ${open ? '' : 'truncate'}`}>
          <span className="font-medium text-foreground/75">{[line.workspace, project].filter(Boolean).join(' · ')}</span>{[line.holdsUp.length ? `${line.holdsUp.join(', ')} ${line.holdsUp.length === 1 ? 'waits' : 'wait'} for it` : null, line.about].filter(Boolean).map((words) => `  ${words}`).join(' · ')}
        </span>
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-2 pt-px text-[12.5px] tabular-nums text-muted-foreground">
        {gone ? 'Done' : until !== undefined ? until === null ? 'Put off' : `Until ${when(until)}` : line.since === null ? '' : when(line.since)}
        {open ? <ChevronDown width={14} height={14} strokeWidth={1.75} aria-hidden /> : <ChevronRight width={14} height={14} strokeWidth={1.75} aria-hidden />}
      </span>
    </button>
    {open ? <div className="flex min-w-0 flex-col gap-4 border-t border-border px-4 py-5 sm:px-6">
      {line.bodies.map((body, index) => <LineContent key={`${body.kind}:${index}`} line={line} body={body} onOpenWorkspace={openWorkspace} />)}
      {projectId !== null && workspaceId !== null ? <div className="-mx-2 flex flex-wrap items-center gap-1">
        <Button variant="ghost" size="compact" onClick={() => openWorkspace(projectId, workspaceId)}>Open the workspace</Button>
        {!onLater || gone ? null : until !== undefined ? <Button variant="ghost" size="compact" onClick={() => onLater(null)}>Bring it back</Button> : <DropdownMenu>
          <DropdownTrigger render={<Button variant="ghost" size="compact"><Clock width={13} height={13} strokeWidth={1.5} />Put off…</Button>} />
          <DropdownContent align="start" sideOffset={4}><DropdownLabel>Until</DropdownLabel>{laterChoices(Date.now()).map((choice, index) => <MenuItem key={choice.label} index={index} label={choice.label} onSelect={() => onLater(choice)} />)}</DropdownContent>
        </DropdownMenu>}
      </div> : null}
    </div> : null}
  </article>;
}

/** Merged work, to archive one by one or all at once. */
function Merged({ rows, projectName, mayArchive, onArchive }: { rows: readonly MergedLine[]; projectName(id: string): string | null; mayArchive(projectId: string): boolean; onArchive(rows: readonly MergedLine[]): void }) {
  const [open, setOpen] = useState(false), finished = rows.filter((row) => row.archivable && mayArchive(row.projectId));
  return <section aria-label="Merged" className="flex flex-col gap-1">
    <div className="flex items-end gap-1">
      <div className="min-w-0 flex-1"><GroupHeading count={rows.length} fold={{ open, onToggle: () => setOpen(!open) }}>Merged</GroupHeading></div>
      {finished.length > 1 ? <Button variant="secondary" size="compact" onClick={() => onArchive(finished)}>Archive {finished.length === rows.length ? 'all' : finished.length}</Button> : null}
    </div>
    {open ? <ul className="flex flex-col divide-y divide-border rounded-xl border border-border bg-card">{rows.map((row) => <li key={row.key} className="flex min-w-0 items-center gap-3 px-4 py-2 text-body">
      <button type="button" className="min-w-0 flex-1 truncate text-left text-foreground hover:underline" onClick={() => selectInspection(row.projectId, row.key)}>{row.name}<span className="text-muted-foreground">{[null, projectName(row.projectId), row.left].filter((part) => part !== null).map((part) => ` · ${part}`)}</span></button>
      {mayArchive(row.projectId) ? <Button variant="ghost" size="compact" onClick={() => onArchive([row])}>Archive</Button> : null}
    </li>)}</ul> : null}
  </section>;
}

/**
 * The Inbox: everything that waits for the person looking, one line each, opening in place where it is dealt with. Over
 * it the project and the kinds with their numbers; under it what they put off, merged work, and what is only to know.
 * `open`: the open line's key.
 */
export function InboxPage({ open: openKey, projects, mayArchive, onArchive }: { open: string | null; projects: readonly { id: string; name: string }[]; mayArchive(projectId: string): boolean; onArchive(rows: readonly { key: string; name: string }[]): void }) {
  const sources = useInboxSources(), toast = useStackToast();
  const [stored, setStored] = useState(readInboxProject), [kind, setKind] = useState<LineKind | null>(null), [laterOpen, setLaterOpen] = useState(false);
  const project = projects.some(({ id }) => id === stored) ? stored : null, scope = useMemo(() => project === null ? null : new Set([project]), [project]);
  const all = useInbox(null), board = useInbox(scope), read = useReadRows(scope);
  // The lines keep their place while the page is open, and the open one stays when it is dealt with.
  const order = useRef<readonly InboxLine[]>([]), shownScope = useRef(project);
  if (shownScope.current !== project) { shownScope.current = project; order.current = []; }
  order.current = keepOrder(order.current, board.lines, openKey);
  const live = new Set(board.lines.map(({ key }) => key)), lines = order.current.filter((line) => kind === null || line.kind === kind);
  const projectName = (id: string | null) => projects.length > 1 && project === null ? projects.find((entry) => entry.id === id)?.name ?? null : null;
  const waiting = (id: string | null) => id === null ? all.count : all.lines.filter((line) => line.projectId === id).length;
  const putOff = async (line: InboxLine, later: { until: string | null } | null): Promise<void> => {
    const { workspaceId } = line;
    if (workspaceId === null) return;
    const put = (at: { until: string | null } | null) => putOffWorkspace(workspaceId, at && { until: at.until, since: sources.rows.find((row) => row.workspaceId === workspaceId)?.since ?? null });
    try {
      await put(later);
      if (later) { openLine(null); toast.applied(`${line.workspace} is put off`, () => put(null)); }
    } catch (failure) { toast.refused(failure, later ? 'Put it off' : 'Bring it back'); }
  };
  const draw = (line: InboxLine, until?: string | null) => <Line key={line.key} line={line} project={projectName(line.projectId)} open={openKey === line.key} gone={until === undefined && !live.has(line.key)} until={until}
    onLater={sources.waits !== null && line.workspaceId !== null ? (later) => void putOff(line, later) : null} />;
  const chip = (name: LineKind | null, label: string, count: number) => <button key={label} type="button" aria-pressed={kind === name} onClick={() => setKind(kind === name ? null : name)}
    className={`inline-flex h-8 shrink-0 items-center gap-2 rounded-full border px-3 text-[13px] font-medium ${kind === name ? 'border-foreground bg-foreground text-background' : 'border-border text-muted-foreground hover:bg-hover hover:text-foreground'}`}>{label}<span className={`tabular-nums ${kind === name ? '' : 'text-foreground'}`}>{count}</span></button>;
  const toKnow = read.older.length + read.issues.length + read.notices.length;
  return <ScrollArea className="min-h-0 flex-1" viewportClassName="h-full" data-return-scroll="inbox">
    <div data-inbox="" className="grid w-full grid-cols-[minmax(0,1fr)] px-3 pb-[calc(6rem+var(--square-room,0px))]">
      <div className="mx-auto flex w-full min-w-0 max-w-[820px] flex-col gap-5 pt-2">
        <header className="flex flex-col gap-3">
          <div className="flex min-w-0 items-center gap-1.5">
            <h1 className="text-[22px] font-semibold tracking-tight text-foreground">Inbox</h1>
            {projects.length > 1 ? <><ChevronRight width={16} height={16} strokeWidth={1.75} className="shrink-0 text-muted-foreground" aria-hidden /><ProjectPicker large projects={projects} project={project} waiting={waiting} onPick={(id) => { setStored(id); storeInboxProject(id); openLine(null); }} /></> : null}
          </div>
          {board.lines.length ? <div role="group" aria-label="Kinds" className="-mx-3 flex gap-1.5 overflow-x-auto px-3">
            {chip(null, 'Needs you', board.count)}
            {(['question', 'approval', 'review', 'stuck'] satisfies LineKind[]).map((name) => { const count = board.lines.filter((line) => line.kind === name).length; return count || kind === name ? chip(name, KIND[name].many, count) : null; })}
          </div> : null}
        </header>
        {sources.directory === null || sources.viewer === null ? <p className="text-body text-muted-foreground">Reading…</p>
          : lines.length ? <div className="overflow-clip rounded-2xl border border-border bg-card">{lines.map((line) => draw(line))}</div>
          : <p className="py-10 text-center text-[15px] font-medium text-foreground">{kind === null ? 'Nothing waits for you' : `No ${KIND[kind].many.toLowerCase()}`}</p>}
        {board.later.length ? <section aria-label="Put off" className="flex flex-col gap-1">
          <GroupHeading count={board.later.length} fold={{ open: laterOpen, onToggle: () => setLaterOpen(!laterOpen) }}>Put off</GroupHeading>
          {laterOpen ? <div className="overflow-clip rounded-2xl border border-border bg-card">{board.later.map((line) => draw(line, line.until))}</div> : null}
        </section> : null}
        {board.merged.length ? <Merged rows={board.merged} projectName={projectName} mayArchive={mayArchive} onArchive={onArchive} /> : null}
        {toKnow ? <section aria-label="To know" className="flex flex-col gap-1">
          <GroupHeading count={toKnow}>To know</GroupHeading>
          <ReadRows rows={read} onOpen={(inProject, id) => selectInspection(inProject, id === inProject ? null : id)} />
        </section> : null}
        <SquareEnd />
      </div>
    </div>
  </ScrollArea>;
}
