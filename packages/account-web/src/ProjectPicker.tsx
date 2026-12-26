// The project dropdown in the line above a page's title, on a page whose content a project narrows: Automations, and
// Settings' pages (`useSettingsProject`).
import { DropdownContent, DropdownMenu, DropdownTrigger, MenuItem } from '@gitspace/ui';
import { ChevronDown } from '@untitledui/icons';

/** `project`: the picked one's id; null for every project. */
export function ProjectPicker({ projects, project, onPick }: { projects: readonly { id: string; name: string }[]; project: string | null; onPick(projectId: string | null): void }) {
  const label = project === null ? 'All projects' : projects.find((entry) => entry.id === project)?.name ?? project;
  return <DropdownMenu>
    <DropdownTrigger render={<button type="button" className="-ml-1 flex h-7 max-w-full items-center gap-1 rounded px-1 text-caption font-medium text-foreground hover:bg-hover" aria-label={`Project: ${label}`}><span className="truncate">{label}</span><ChevronDown className="shrink-0" width={14} height={14} strokeWidth={1.5} /></button>} />
    <DropdownContent align="start" className="w-[240px] min-w-[240px]">
      <MenuItem index={0} label="All projects" checked={project === null} onSelect={() => onPick(null)} />
      {projects.map((entry, index) => <MenuItem key={entry.id} index={index + 1} label={entry.name} checked={entry.id === project} onSelect={() => onPick(entry.id)} />)}
    </DropdownContent>
  </DropdownMenu>;
}
