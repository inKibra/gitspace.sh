import { Popover } from '@base-ui/react/popover';
import { DropdownContent, DropdownMenu, DropdownTrigger, MenuItem } from '@gitspace/ui';
import { Check, ChevronDown, DotsHorizontal, FolderPlus } from '@untitledui/icons';
import type { ReactNode } from 'react';
import { shows, WORK_FILTERS, type Work, type WorkFilter } from '../board/work.js';

/** The projects shown: all, or any set of them, each with how many (`count`) of its open workspaces the filter shows.
 * Picking every project is All projects. `menu` and `marks`: what a project can do and how it is, in its line;
 * `foot`: under them. `large`: it names the page. */
export function ProjectFilter({ projects, count, picked, onPick, menu, marks, foot, large = false }: { projects: readonly { id: string; name: string }[]; count(projectId: string | null): number; picked: readonly string[]; onPick(next: readonly string[]): void; menu?(projectId: string): ReactNode; marks?(projectId: string): ReactNode; foot?: ReactNode; large?: boolean }) {
  const [only, ...others] = projects, names = projects.filter((project) => picked.includes(project.id)).map((project) => project.name);
  const label = only && !others.length ? only.name : names.length === 0 ? 'All projects' : names.length === 1 ? names[0] : `${names.length} projects`;
  const toggle = (id: string): void => {
    const next = picked.includes(id) ? picked.filter((other) => other !== id) : [...picked, id];
    onPick(next.length === projects.length ? [] : next);
  };
  const option = (key: string, text: string, checked: boolean, shown: number, onSelect: () => void, beside: ReactNode, marked: ReactNode) => <div key={key} className="flex items-center rounded-lg hover:bg-hover">
    <button type="button" role="menuitemcheckbox" aria-checked={checked} onClick={onSelect} className="flex h-8 min-w-0 flex-1 items-center gap-2 px-2 text-left text-[12.5px] text-foreground">
      <span aria-hidden className={`flex size-4 shrink-0 items-center justify-center rounded-[5px] ${checked ? 'bg-foreground text-background' : 'shadow-[inset_0_0_0_1px_var(--border)]'}`}>{checked ? <Check width={11} height={11} strokeWidth={2.5} /> : null}</span>
      <span className="min-w-0 truncate" title={text}>{text}</span>{marked}
      <span className="ml-auto pl-2 text-[11.5px] tabular-nums text-muted-foreground">{shown}</span>
    </button>
    {beside ? <span className="relative flex size-8 shrink-0 items-center justify-center">{beside}</span> : null}
  </div>;
  return <Popover.Root modal={false}>
    <Popover.Trigger aria-label={`Project filter: ${label}`} data-project-filter=""
      className={`inline-flex min-w-0 items-center gap-1 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-[#6B97FF]/50 data-[popup-open]:bg-active ${large ? '-mx-1.5 px-1.5 py-0.5 font-semibold tracking-[-0.015em] text-foreground hover:bg-hover' : `max-w-44 px-1.5 py-0.5 ${names.length ? 'bg-active text-foreground' : 'hover:bg-hover hover:text-foreground'}`}`}>
      <span className="truncate">{label}</span><ChevronDown width={large ? 15 : 12} height={large ? 15 : 12} className="shrink-0 opacity-60" />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner side="bottom" align="start" sideOffset={6} className="z-50 outline-none">
        <Popover.Popup role="menu" aria-label="Projects" className="max-h-[70vh] w-[280px] overflow-y-auto rounded-xl border border-border bg-background p-1 shadow-[0_12px_32px_-12px_rgba(0,0,0,0.35)] outline-none">
          {option('all', 'All projects', !picked.length, count(null), () => onPick([]), menu ? ' ' : null, null)}
          <div aria-hidden className="mx-2 my-1 h-px bg-border" />
          {projects.map((project) => option(project.id, project.name, picked.includes(project.id), count(project.id), () => toggle(project.id), menu?.(project.id), marks?.(project.id)))}
          {foot}
          <p className="px-2 pb-1 pt-1.5 text-[11px] text-muted-foreground">Remembered in this browser</p>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}

/** The person's own cuts, behind the dots: the one picked stands with the others. */
const own: Partial<Record<WorkFilter, true>> = { starred: true, mine: true, free: true };

/**
 * Over the list and the Board: the projects shown and New workspace, and the filters by what the work is doing, each with
 * how many of `works` it shows. `everyWork`: every active project's, for the projects' counts. `page`: the Board, which
 * names itself. While the list is a picker they rest (`resting`).
 */
export function FilterBar({ page, projects, works, everyWork, filter, onFilter, picked, onPick, resting, menu, marks, onNewProject, add }: {
  page: boolean; projects: readonly { id: string; name: string }[]; works: readonly Work[]; everyWork: readonly Work[]; filter: WorkFilter; onFilter(filter: WorkFilter): void;
  picked: readonly string[]; onPick(next: readonly string[]): void; resting: boolean; menu(projectId: string): ReactNode; marks(projectId: string): ReactNode; onNewProject?: (() => void) | undefined; add: ReactNode;
}) {
  const pill = (id: WorkFilter, label: string): ReactNode => {
    const pressed = id === filter, count = works.filter((work) => shows(work, id)).length;
    return <button type="button" key={id} aria-pressed={pressed} onClick={() => onFilter(pressed ? 'all' : id)}
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[#6B97FF]/50 ${page ? 'h-8 px-3 text-[13px]' : 'h-6 gap-1 px-2 text-[12px]'} ${pressed ? 'bg-foreground text-background' : `${page ? 'shadow-[inset_0_0_0_1px_var(--border)]' : ''} hover:bg-hover ${id === 'needs' && count ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'}`}`}>
      {label}<span className={`tabular-nums ${pressed ? 'opacity-70' : id === 'needs' && count ? 'font-semibold text-[#c2570c] dark:text-[#fb923c]' : 'opacity-70'}`}>{count}</span>
    </button>;
  };
  const cuts = WORK_FILTERS.filter(({ id }) => own[id]);
  return <div className={`flex min-w-0 transition-opacity duration-200 ${page ? 'flex-wrap items-center gap-x-5 gap-y-2.5 px-3.5 pb-3 pt-1' : 'flex-col gap-2 px-2 pb-1.5 pt-1'} ${resting ? 'pointer-events-none opacity-35' : ''}`}>
    <div className={`flex min-w-0 items-center gap-2 ${page ? 'text-[20px] max-md:w-full' : 'text-[15px]'}`}>
      {page ? <h1 className="shrink-0 font-semibold tracking-[-0.02em] text-foreground">Board<span aria-hidden className="ml-2 font-normal text-muted-foreground/60">›</span></h1> : null}
      <ProjectFilter large projects={projects} count={(id) => everyWork.filter((work) => (id === null || work.item.workspace.projectId === id) && shows(work, filter)).length} picked={picked} onPick={onPick} menu={menu} marks={marks}
        foot={onNewProject ? <button type="button" onClick={onNewProject} className="mt-1 flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[12.5px] text-foreground hover:bg-hover"><FolderPlus width={16} height={16} strokeWidth={1.5} className="text-muted-foreground" />New project</button> : null} />
      <span className={`ml-auto flex shrink-0 ${page ? 'md:hidden' : ''}`}>{add}</span>
    </div>
    <div role="group" aria-label="Filter workspaces" className={`flex min-w-0 flex-wrap items-center ${page ? 'gap-1' : '-mx-1 gap-y-0.5'}`}>
      {WORK_FILTERS.map(({ id, label }) => own[id] && id !== filter ? null : pill(id, label))}
      <DropdownMenu>
        <DropdownTrigger render={<button type="button" aria-label="More filters" title="Starred, Mine, Free" className={`inline-flex shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-[#6B97FF]/50 ${page ? 'size-8' : 'size-6'}`} />}><DotsHorizontal width={14} height={14} /></DropdownTrigger>
        <DropdownContent align="start" className="w-[190px]">{cuts.map(({ id, label }, index) => <MenuItem key={id} index={index} checked={id === filter} label={`${label} · ${works.filter((work) => shows(work, id)).length}`} onSelect={() => onFilter(id === filter ? 'all' : id)} />)}</DropdownContent>
      </DropdownMenu>
    </div>
    {page ? <span className="ml-auto max-md:hidden">{add}</span> : null}
  </div>;
}
