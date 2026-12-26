// "On in": which projects a plugin, a skill or a secret is on in, one menu a project (All agents, Project agent only,
// Workspaces only, Off), and the words for it in a list and on the change line. The same two switches the server keeps for
// each project, the project agent's and the workspaces', are behind every menu.
import { Button, Select, SelectContent, SelectItem, SelectTrigger } from '@gitspace/ui';
import { useState, type ReactNode } from 'react';
import { Term } from './frame.js';
import { Callout, Hint } from './team-kit.js';

/** Which of a project's agents something is on for. */
export type Place = 'all' | 'project' | 'workspaces' | 'off';
const PLACES = ['all', 'project', 'workspaces', 'off'] as const satisfies readonly Place[];
export const PLACE_LABEL: Readonly<Record<Place, string>> = { all: 'All agents', project: 'Project agent only', workspaces: 'Workspaces only', off: 'Off' };

/** The two switches a project keeps. */
export interface PlaceSwitches { projectSpaceEnabled: boolean; workspacesEnabled: boolean }
export function placeOf({ projectSpaceEnabled, workspacesEnabled }: PlaceSwitches): Place {
  return projectSpaceEnabled ? workspacesEnabled ? 'all' : 'project' : workspacesEnabled ? 'workspaces' : 'off';
}
export function switchesOf(place: Place): PlaceSwitches {
  return { projectSpaceEnabled: place === 'all' || place === 'project', workspacesEnabled: place === 'all' || place === 'workspaces' };
}

interface NamedProject { id: string; name: string }

/** Where something is on, in a list's column: "Riverbend Bakery +2". `on`: the projects it is on in, among `projects`,
 * the viewer's; `none`: the word for nowhere. */
export function onInText(projects: readonly NamedProject[], on: ReadonlySet<string>, none = 'Off'): string {
  const names = projects.filter(({ id }) => on.has(id)).map(({ name }) => name);
  const [first, ...others] = names;
  if (first === undefined) return none;
  if (names.length === projects.length && others.length > 0) return 'All projects';
  return others.length ? `${first} +${others.length}` : first;
}

/** What a picked menu did, for the change line. */
export function placeSaid(name: string, project: string, place: Place): string {
  if (place === 'off') return `${name} is off in ${project}.`;
  return `${name} is on in ${project}${place === 'all' ? '' : `, only for ${place === 'project' ? 'the project agent' : 'workspaces'}`}.`;
}

function PlaceMenu({ label, value, fallback, disabled, onPick }: { label: string; value: Place | 'default'; fallback: Place | null; disabled: boolean; onPick(place: Place | null): void }) {
  return <Select value={value} disabled={disabled} onValueChange={(picked) => { if (picked === value) return; const place = PLACES.find((candidate) => candidate === picked); if (place !== undefined) onPick(place); else if (picked === 'default') onPick(null); }}>
    <SelectTrigger aria-label={label} className="w-[196px]" />
    <SelectContent>
      {fallback === null ? null : <SelectItem value="default" index={0}>{`Default (${PLACE_LABEL[fallback]})`}</SelectItem>}
      {PLACES.map((place, index) => <SelectItem key={place} value={place} index={fallback === null ? index : index + 1}>{PLACE_LABEL[place]}</SelectItem>)}
    </SelectContent>
  </Select>;
}

/** Projects shown before the rest fold. */
const PROJECTS_SHOWN = 6;
/** The projects a grid opens with: those set here, on first; the one picked at the top; then others up to
 * `PROJECTS_SHOWN`. Two that would be left over are shown too. */
function opening(projects: readonly NamedProject[], picked: string | null, setAt: (projectId: string) => Place | null): string[] {
  const set = projects.filter(({ id }) => setAt(id) !== null).map(({ id }) => id);
  const first = [...set.filter((id) => setAt(id) !== 'off'), ...set.filter((id) => setAt(id) === 'off')];
  if (picked !== null && !first.includes(picked) && projects.some(({ id }) => id === picked)) first.push(picked);
  const rest = projects.filter(({ id }) => !first.includes(id)).map(({ id }) => id);
  const room = Math.max(0, PROJECTS_SHOWN - first.length);
  return [...first, ...(rest.length <= room + 2 ? rest : rest.slice(0, room))];
}

/** Where something is on, one menu a project.
 * - `projects`: the viewer's; `picked`: the one chosen at the top of the page.
 * - `setAt`: what a project has set, or null for one that hasn't: it follows `fallback`, or is off without one.
 * - `fallback`: where it is on in every project that sets nothing, new ones too; `onFallback` changes it, and without
 *   it the default only reads.
 * - `may`: whether the viewer may change it in a project; one they may not reads as text.
 * - `onSet`: `place` null has the project follow the default again.
 * - `everywhere`: a button that turns it on for all agents of every project the viewer may change, shown while one isn't.
 * - `own`: it is the viewer's own, which reaches only their work.
 * Projects keep their order while the grid is open, so a menu never moves from under the pointer. Give it a `key` of the
 * thing it is about, and draw it once what is set has been read. */
export function OnIn({ projects, picked = null, setAt, fallback = null, onFallback, may, disabled = false, onSet, everywhere, own = false }: {
  projects: readonly NamedProject[]; picked?: string | null; setAt(projectId: string): Place | null; fallback?: Place | null; onFallback?(place: Place): void; may(projectId: string): boolean;
  disabled?: boolean; onSet(projectId: string, place: Place | null): void; everywhere?: { label(count: number): string; onPick(projectIds: readonly string[]): void }; own?: boolean;
}) {
  const [order] = useState(() => opening(projects, picked, setAt));
  const [all, setAll] = useState(false);
  const at = (id: string): Place => setAt(id) ?? fallback ?? 'off';
  // One turned on elsewhere since is never left out.
  const shown = [...order.flatMap((id) => projects.filter((project) => project.id === id)), ...projects.filter(({ id }) => !order.includes(id) && (all || (setAt(id) ?? 'off') !== 'off'))];
  const hidden = projects.filter((project) => !shown.includes(project));
  const hiddenOn = hidden.filter(({ id }) => at(id) !== 'off').length;
  const mine = projects.filter(({ id }) => may(id)).map(({ id }) => id);
  const line = (key: string, name: ReactNode, control: ReactNode) => <li key={key} data-on-in={key} className="flex min-h-[42px] items-center justify-between gap-3 py-1"><span className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">{name}</span><span className="shrink-0">{control}</span></li>;
  return <>
    <ul aria-label="On in" className="flex flex-col divide-y divide-border border-y border-border text-caption">
      {fallback === null || (onFallback === undefined && projects.length < 2) ? null : line('default',
        <span className="flex flex-col">Default<span className="font-normal text-muted-foreground">{onFallback ? 'Every project you don’t set, new ones too' : 'For projects not set below'}</span></span>,
        onFallback ? <PlaceMenu label="Default" value={fallback} fallback={null} disabled={disabled} onPick={(place) => { if (place !== null) onFallback(place); }} /> : PLACE_LABEL[fallback])}
      {shown.map(({ id, name }) => line(id, name, may(id)
        ? <PlaceMenu label={name} value={setAt(id) ?? (fallback === null ? 'off' : 'default')} fallback={fallback} disabled={disabled} onPick={(place) => onSet(id, place)} />
        : PLACE_LABEL[at(id)]))}
    </ul>
    {hidden.length ? <div><Button variant="ghost" size="compact" onClick={() => setAll(true)}>{`Show ${hidden.length} more${hiddenOn === 0 ? ', all off' : hiddenOn === hidden.length ? ', all on by default' : ''}`}</Button></div> : null}
    <Hint>{own ? <>Used in work you start, and by anyone working in a <Term of="workspace">workspace</Term> you’re <Term of="driving">driving</Term>.</>
      : <>All agents means the <Term of="project agent">project agent</Term> and every <Term of="workspace">workspace</Term>.</>}</Hint>
    {everywhere && mine.length > 1 && mine.some((id) => at(id) !== 'all') ? <div><Button variant="tertiary" size="compact" disabled={disabled} onClick={() => everywhere.onPick(mine)}>{everywhere.label(mine.length)}</Button></div> : null}
  </>;
}

/** In place of `OnIn` while something is off everywhere. `back`: the projects it was on in before, kept while it is off;
 * turning it on puts it back in those and no other. `onTurnOn` absent: Owners and Admins turn it on. */
export function OffEverywhere({ projects, back, disabled = false, onTurnOn }: { projects: readonly NamedProject[]; back: ReadonlySet<string>; disabled?: boolean; onTurnOn?(): void }) {
  const names = projects.filter(({ id }) => back.has(id)).map(({ name }) => name);
  const again = names.length === 0 ? 'It was on in no project, so it stays on nowhere until you pick one.' : `Turning it on puts it back in ${new Intl.ListFormat('en', { type: 'conjunction' }).format(names)}.`;
  return <Callout title="Off everywhere." actions={onTurnOn ? <Button variant="tertiary" size="compact" disabled={disabled} onClick={onTurnOn}>Turn on</Button> : undefined}>
    <span>{onTurnOn ? again : 'Owners and Admins can turn it back on.'}</span>
  </Callout>;
}
