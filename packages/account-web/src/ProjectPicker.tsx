// The project dropdown beside a page's title, on a page whose content a project narrows: the Inbox, Automations, and
// Settings' pages (`useSettingsProject`).
import { DropdownContent, DropdownMenu, DropdownTrigger, MenuItem } from '@gitspace/ui';
import { ChevronDown } from '@untitledui/icons';

/** `project`: the picked one's id; null for every project. `large`: as a part of the title. `waiting`: how much waits in
 * a project, or in all of them (null), named beside it. */
export function ProjectPicker({ projects, project, onPick, large = false, waiting }: { projects: readonly { id: string; name: string }[]; project: string | null; onPick(projectId: string | null): void; large?: boolean; waiting?(projectId: string | null): number }) {
  const label = project === null ? 'All projects' : projects.find((entry) => entry.id === project)?.name ?? project;
  const counted = (name: string, id: string | null) => { const count = waiting?.(id) ?? 0; return count ? `${name} · ${count}` : name; };
  return <DropdownMenu>
    <DropdownTrigger render={<button type="button" className={large ? 'flex h-9 min-w-0 items-center gap-1.5 rounded-lg px-1.5 text-[22px] font-semibold tracking-tight text-foreground hover:bg-hover' : '-ml-1 flex h-7 max-w-full items-center gap-1 rounded px-1 text-caption font-medium text-foreground hover:bg-hover'} aria-label={`Project: ${label}`}><span className="truncate">{label}</span><ChevronDown className="shrink-0" width={14} height={14} strokeWidth={1.5} /></button>} />
    <DropdownContent align="start" className="w-[240px] min-w-[240px]">
      <MenuItem index={0} label={counted('All projects', null)} checked={project === null} onSelect={() => onPick(null)} />
      {projects.map((entry, index) => <MenuItem key={entry.id} index={index + 1} label={counted(entry.name, entry.id)} checked={entry.id === project} onSelect={() => onPick(entry.id)} />)}
    </DropdownContent>
  </DropdownMenu>;
}
