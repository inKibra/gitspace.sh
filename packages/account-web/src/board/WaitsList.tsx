import { Button, DropdownContent, DropdownLabel, DropdownMenu, DropdownTrigger, MenuItem, ScrollArea, Tooltip } from '@gitspace/ui';
import { Archive, Clock } from '@untitledui/icons';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { StatusDot, STATUS_COLOR, WorkspaceStatusDot } from '../GitSpaceShell.js';
import { HandleChips, useHandle } from '../handle.js';
import { ActRows, ReadRows, useAccountRows, useInboxCount, waitedFor } from '../inbox/index.js';
import { GroupHeading, PhaseTag, PrChips, StackCaption } from '../sidebar/parts.js';
import type { LinkedPullRequest } from '../sidebar/project-graph.js';
import type { RowItem } from '../sidebar/rows.js';
import { stackPosition } from '../sidebar/StackChain.js';
import { useStackToast } from '../sidebar/stack-toast.js';
import { openBeside } from './location.js';
import { WaitsBar } from './WaitsBar.js';
import { laterChoices, waitingScripts, type ShownRow } from './waits.js';
import type { Waits } from './waits-context.js';

/** What the list draws a workspace with, beyond its row: as the sidebar lists it, and its pull requests. */
export type ListedWorkspace = { item: RowItem; pulls: readonly LinkedPullRequest[] };

/** A workspace that waits: its name and how long, why it is here, and where its work stands. A click opens it beside the
 * list. A project's own agent has no phase, stack or pull request. `onLater`: puts it off, or brings it back (null). */
function WaitingRow({ row, listed, parent, selected, project, now, onOpen, onArchive, onLater }: {
  row: ShownRow; listed: ListedWorkspace | undefined; parent: RowItem | undefined; selected: boolean; project: string | null; now: number; onOpen(): void; onArchive: (() => void) | null; onLater: ((later: { until: string | null } | null) => void) | null;
}) {
  const viewer = useHandle();
  const element = useRef<HTMLElement>(null);
  useEffect(() => { if (selected) element.current?.scrollIntoView({ block: 'nearest' }); }, [selected]);
  const item = listed?.item;
  const shared = item !== undefined && viewer !== null && item.handleHolders.some((holder) => holder !== viewer.principalId);
  const waited = row.group === 'later' ? row.until === null ? null : `until ${new Date(row.until).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : waitedFor(row.since, now);
  return <article ref={element} data-waits-row={row.key} aria-current={selected || undefined} className={`group/row relative flex min-w-0 flex-col gap-1 rounded-xl px-3 py-2 ${selected ? 'bg-active' : 'hover:bg-hover'}`}>
    <button type="button" aria-label={row.name} aria-describedby={`why-${row.key}`} onClick={onOpen} className="absolute inset-0 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#6B97FF]/60" />
    <div className="pointer-events-none flex min-w-0 items-center gap-2">
      {item?.summary ? <WorkspaceStatusDot space={item.summary} /> : <StatusDot color={row.group === 'needs' ? 'orange' : 'blue'} />}
      <span className={`min-w-0 flex-1 truncate text-[13.5px] font-medium ${row.gone ? 'text-muted-foreground' : 'text-foreground'}`}>{row.name}</span>
      {waited && !row.gone ? <span className="shrink-0 text-[11.5px] tabular-nums text-muted-foreground">{waited}</span> : null}
    </div>
    <p id={`why-${row.key}`} className={`pointer-events-none line-clamp-2 pl-4 text-[12.5px] leading-snug [overflow-wrap:anywhere] ${row.quoted || row.gone ? 'text-muted-foreground' : 'text-foreground/85'}`}>{row.gone ? 'Waits no longer' : row.why}</p>
    {row.automation && !row.gone ? <p className="pointer-events-none pl-4 text-[11.5px] leading-snug text-muted-foreground">Started by “{row.automation}”, not by a person</p> : null}
    <div className="pointer-events-none relative flex min-w-0 items-center gap-2 overflow-hidden pl-4 text-[11.5px] text-muted-foreground [&_a]:pointer-events-auto [&_button]:pointer-events-auto">
      {row.more && !row.gone ? <span className="shrink-0">and {row.more} more</span> : null}
      {project ? <span className="min-w-0 truncate">{project}</span> : null}
      {item ? <PhaseTag phase={item.phase} /> : null}
      {listed ? <PrChips pulls={listed.pulls} /> : null}
      {parent && item ? <StackCaption parent={parent.name} position={stackPosition(item.position, parent)} /> : null}
      {row.holdsUp.length ? <span className="shrink-0" title={row.holdsUp.join(', ')}>{row.holdsUp.length === 1 ? '1 waits on it' : `${row.holdsUp.length} wait on it`}</span> : null}
      {shared ? <HandleChips holders={item.handleHolders} size={16} /> : null}
      {onArchive ? <span className="ml-auto shrink-0 md:opacity-0 md:group-focus-within/row:opacity-100 md:group-hover/row:opacity-100"><Tooltip content="Archive" side="left"><Button variant="ghost" size="icon-compact" aria-label={`Archive ${row.name}`} onClick={onArchive}><Archive width={14} height={14} strokeWidth={1.5} /></Button></Tooltip></span> : null}
      {onLater && row.group === 'later' ? <Button variant="ghost" size="compact" className="ml-auto shrink-0" aria-label={`Bring ${row.name} back`} onClick={() => onLater(null)}>Bring back</Button>
        : onLater ? <span className="ml-auto shrink-0 has-[[aria-expanded=true]]:opacity-100 md:opacity-0 md:group-focus-within/row:opacity-100 md:group-hover/row:opacity-100"><DropdownMenu>
          <DropdownTrigger render={<Button variant="ghost" size="icon-compact" aria-label={`Put ${row.name} off`}><Clock width={14} height={14} strokeWidth={1.5} /></Button>} />
          <DropdownContent align="end" sideOffset={4}><DropdownLabel>Put off until</DropdownLabel>{laterChoices(Date.now()).map((choice, index) => <MenuItem key={choice.label} index={index} label={choice.label} onSelect={() => onLater(choice)} />)}</DropdownContent>
        </DropdownMenu></span> : null}
    </div>
  </article>;
}

/** A list with nothing in it: how many agents work meanwhile, and the way to the rest. `onEveryProject`: the list shows
 * only the picked projects; null when it shows all. */
export function NothingWaits({ working, workspaces, onAll, onEveryProject }: { working: number; workspaces: number; onAll(): void; onEveryProject: (() => void) | null }) {
  return <div className="flex flex-col items-center gap-3 px-6 py-16 text-center">
    <p className="text-[15px] font-medium text-foreground">Nothing waits for you{onEveryProject ? ' here' : ''}</p>
    <p className="text-[12.5px] text-muted-foreground">{working ? `${working} ${working === 1 ? 'agent is' : 'agents are'} working.` : workspaces ? 'No agent is working.' : 'No workspaces yet.'}</p>
    {onEveryProject ? <Button variant="secondary" size="compact" onClick={onEveryProject}>Show all projects</Button> : <Button variant="secondary" size="compact" onClick={onAll}>All work</Button>}
  </div>;
}

/**
 * "Waits for you": the workspaces that wait for the person looking, in groups, each opening beside the list where it is
 * dealt with; and, in the same list, what waits without being a workspace, with what is only to know at the end. Merged
 * work is archived in one go. `workspaces` draws them as the sidebar has them; `mayArchive`: whether the viewer's role
 * in a project archives; `empty` stands in for a list with nothing in it.
 */
export function WaitsList({ waits, workspaces, projectNames, mayArchive, onArchive, onArchiveAll, empty }: {
  waits: Waits; workspaces: ReadonlyMap<string, ListedWorkspace>; projectNames: ReadonlyMap<string, string>;
  mayArchive(projectId: string): boolean; onArchive(row: ShownRow): void; onArchiveAll(rows: readonly ShownRow[]): void; empty: ReactNode;
}) {
  const { rows, scope, sources, now, open } = waits;
  const toast = useStackToast();
  const [olderOpen, setOlderOpen] = useState(false);
  const [laterOpen, setLaterOpen] = useState(false);
  const scripts = useMemo(() => waitingScripts(sources).needs, [sources]);
  const latest = useAccountRows(scope, scripts);
  const kept = useRef(latest);
  if (!waits.still) kept.current = latest;
  const account = kept.current;
  const count = useInboxCount(scope);
  const openPlace = (projectId: string, workspaceId: string): void => openBeside(projectId, workspaceId === projectId ? null : workspaceId);
  const putOff = async (row: ShownRow, later: { until: string | null } | null): Promise<void> => {
    try {
      await waits.putOff(row, later);
      if (later) toast.applied(`${row.name} is put off`, () => waits.putOff(row, null));
    } catch (failure) { toast.refused(failure, later ? 'Put it off' : 'Bring it back'); }
  };
  const draw = (row: ShownRow): ReactNode => {
    const listed = workspaces.get(row.key), ended = row.group === 'merged' || row.group === 'older';
    return <WaitingRow key={row.key} row={row} listed={listed} parent={listed?.item.stackedOn ? workspaces.get(listed.item.stackedOn)?.item : undefined} selected={open === row.key} now={now}
      project={projectNames.size > 1 ? projectNames.get(row.projectId) ?? null : null} onOpen={() => waits.openRow(row)}
      onArchive={ended && !row.gone && mayArchive(row.projectId) ? () => onArchive(row) : null}
      onLater={sources.waits !== null && !ended && !row.gone ? (later) => void putOff(row, later) : null} />;
  };
  const needs = rows.filter((row) => row.group === 'needs' && !row.stale), stale = rows.filter((row) => row.group === 'needs' && row.stale);
  const review = rows.filter((row) => row.group === 'review'), turn = rows.filter((row) => row.group === 'turn');
  const merged = rows.filter((row) => row.group === 'merged'), older = rows.filter((row) => row.group === 'older'), later = rows.filter((row) => row.group === 'later');
  const finished = merged.filter((row) => row.archivable && !row.gone && mayArchive(row.projectId));
  const acts = account.act.account.length + account.act.groups.length;
  const reads = account.read.older.length + account.read.issues.length + account.read.notices.length;
  const section = (label: string, tone: string | undefined, shown: readonly ShownRow[]): ReactNode => shown.length ? <section aria-label={label} className="flex flex-col gap-0.5">
    <GroupHeading tone={tone} count={shown.length}>{label}</GroupHeading>
    {shown.map(draw)}
  </section> : null;
  return <div data-waits="" className="flex min-h-0 flex-1 flex-col">
    <div className="flex px-3 empty:hidden max-md:hidden"><WaitsBar /></div>
    <ScrollArea className="min-h-0 flex-1" viewportClassName="h-full" data-return-scroll="waits" {...waits.reading}>
      <div className="mx-auto flex w-full max-w-[680px] flex-col gap-1 px-1 pb-24">
        {!waits.read ? <p className="px-3 py-6 text-[12.5px] text-muted-foreground">Reading…</p> : rows.length === later.length && !acts ? empty : null}
        {needs.length || acts ? <section aria-label="Needs you" className="flex flex-col gap-0.5">
          <GroupHeading tone={STATUS_COLOR.orange} count={count}>Needs you</GroupHeading>
          {needs.map(draw)}
          <ActRows rows={account.act} onOpen={openPlace} />
        </section> : null}
        {section('Waiting for more than two days', STATUS_COLOR.orange, stale)}
        {section('Review', undefined, review)}
        {section('Your turn', undefined, turn)}
        {merged.length ? <section aria-label="Merged" className="flex flex-col gap-0.5">
          <div className="flex items-end gap-1">
            <div className="min-w-0 flex-1"><GroupHeading count={merged.length}>Merged</GroupHeading></div>
            {finished.length > 1 ? <Button variant="secondary" size="compact" className="mr-1 mt-1 shrink-0" onClick={() => onArchiveAll(finished)}>{finished.length === merged.length ? 'Archive all' : `Archive ${finished.length}`}</Button> : null}
          </div>
          {merged.map(draw)}
        </section> : null}
        {older.length ? <section aria-label="Older than two weeks" className="flex flex-col gap-0.5">
          <GroupHeading count={older.length} fold={{ open: olderOpen, onToggle: () => setOlderOpen((value) => !value) }}>Older than two weeks</GroupHeading>
          {olderOpen ? older.map(draw) : null}
        </section> : null}
        {later.length ? <section aria-label="Put off" className="flex flex-col gap-0.5">
          <GroupHeading count={later.length} fold={{ open: laterOpen, onToggle: () => setLaterOpen((value) => !value) }}>Put off</GroupHeading>
          {laterOpen ? later.map(draw) : null}
        </section> : null}
        {reads ? <section aria-label="To know" className="flex flex-col gap-0.5">
          <GroupHeading count={reads}>To know</GroupHeading>
          <ReadRows rows={account.read} onOpen={openPlace} />
        </section> : null}
      </div>
    </ScrollArea>
  </div>;
}
