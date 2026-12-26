// What a Lead turns on for their project: which projects those are, and the dialog that names the team's plugins or skills
// that are off in one. A Member's list never shows what is off, so a Lead who is a Member finds them here.
import type { AccountRole } from '@gitspace/protocol/teams';
import { Button } from '@gitspace/ui';
import { useState } from 'react';
import { useAccountDirectorySnapshot } from '../SynchronizationProvider.js';
import { PickOne } from './fields.js';
import { Field, FlowDialog, FlowError, refusalOf } from './team-kit.js';

interface NamedProject { id: string; name: string }

/** Of `projects`, those where the viewer turns the team's plugins and skills on and off (`connections.edit`): every one for
 * an Owner, else those whose project role allows it, as a Lead's does. */
export function useLedProjects(projects: readonly NamedProject[], role: AccountRole | null): readonly NamedProject[] {
  const directory = useAccountDirectorySnapshot().value;
  return projects.filter(({ id }) => role === 'owner' || directory?.projects.find((project) => project.id === id)?.viewerRole?.allowed.includes('connections.edit') === true);
}

export interface TurnOnRow { id: string; name: string; detail: string; busy: boolean }
/** `projects`: those the viewer leads; `start`: the one it opens on. `off`: what the team has that is off in one. `turnOn`
 * answers its refusal, or null. */
export function TurnOnDialog({ noun, projects, start, off, turnOn, onClose }: { noun: 'plugin' | 'skill'; projects: readonly NamedProject[]; start: string; off(projectId: string): readonly TurnOnRow[]; turnOn(id: string, projectId: string): Promise<string | null>; onClose(): void }) {
  const [projectId, setProjectId] = useState(start);
  const [filter, setFilter] = useState('');
  const [refusal, setRefusal] = useState<string | null>(null);
  const project = projects.find(({ id }) => id === projectId)?.name ?? projectId;
  const all = off(projectId);
  const asked = filter.trim();
  const found = all.filter(({ name, detail }) => `${name} ${detail}`.toLowerCase().includes(asked.toLowerCase()));
  const turn = async (id: string) => {
    setRefusal(null);
    try { setRefusal(await turnOn(id, projectId)); } catch (error) { setRefusal(refusalOf(error, 'Turn it on')); }
  };
  return <FlowDialog id={`turn-on-${noun}`} title={`Turn on a team ${noun}`} description={`${all.length} ${all.length === 1 ? 'is' : 'are'} off in ${project}. Its agents can use one as soon as you turn it on.`} onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
    {projects.length > 1 ? <PickOne label="Project" value={projectId} options={projects.map(({ id, name }) => ({ id, label: name }))} onPick={setProjectId} /> : null}
    {all.length > 6 ? <Field label="Filter" value={filter} onChange={setFilter} /> : null}
    {found.length ? <ul aria-label={`Team ${noun}s that are off`} className="flex max-h-[45dvh] flex-col divide-y divide-border overflow-y-auto">{found.map((row) => <li key={row.id} className="flex items-center justify-between gap-3 py-2">
      <span className="flex min-w-0 flex-col text-body"><span className="font-medium text-foreground">{row.name}</span><span className="line-clamp-2 text-caption text-muted-foreground">{row.detail}</span></span>
      <Button variant="tertiary" size="compact" aria-label={`Turn on ${row.name} in ${project}`} loading={row.busy} disabled={row.busy} onClick={() => void turn(row.id)}>Turn on</Button>
    </li>)}</ul> : <p className="text-body text-foreground">{asked ? `Nothing matches “${asked}”.` : `Every team ${noun} is on in ${project}.`}</p>}
    {refusal ? <FlowError>{refusal}</FlowError> : null}
  </FlowDialog>;
}
