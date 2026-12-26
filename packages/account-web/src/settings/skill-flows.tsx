// The dialogs of Settings › Skills: writing a skill, changing or copying one, and deleting one.
import { newSkillSchema, SKILL_LIMITS, skillTextSchema, type LibrarySkill, type SkillListScope } from '@gitspace/protocol/skills-contract';
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import { useState } from 'react';
import { rpcClient } from '../rpc-client.js';
import { valueOf } from './page-parts.js';
import { PickOne, TextArea } from './fields.js';
import { PLACE_LABEL, switchesOf, type Place } from './on-in.js';
import { ActionDialog, ChipPicker, ChoiceCards, Field, Hint, refusalOf } from './team-kit.js';

/** What a skill's dialog is for. `text`: the instructions of the one it changes or copies. */
export type WriteSkill = { mode: 'new'; list: SkillListScope } | { mode: 'edit' | 'copy'; list: SkillListScope; skill: LibrarySkill; text: string };
type FieldName = 'id' | 'description' | 'text';
const AGENTS: readonly { id: Exclude<Place, 'off'>; label: string }[] = [{ id: 'all', label: PLACE_LABEL.all }, { id: 'project', label: PLACE_LABEL.project }, { id: 'workspaces', label: PLACE_LABEL.workspaces }];

/** A skill's name as it is saved: small letters, digits and single hyphens. */
export function skillName(typed: string): string {
  return typed.trim().toLowerCase().replace(/[’']/gu, '').replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, SKILL_LIMITS.name).replace(/-$/u, '');
}

/** `projects`: the viewer's; `picked`: the one chosen at the top of the page. `taken`: the names the list has.
 * `onWritten`: a new one was made; `change` saves an edit. */
export function WriteSkillDialog({ write, projects, picked, taken, onWritten, change, onClose }: {
  write: WriteSkill; projects: readonly { id: string; name: string }[]; picked: string | null; taken: ReadonlySet<string>;
  onWritten(list: SkillListScope, id: string, done: string): Promise<void>; change(work: (revision: number) => Promise<unknown>, done: string): Promise<string | null>; onClose(): void;
}) {
  const { mode, list } = write;
  const source = write.mode === 'new' ? null : write;
  const [name, setName] = useState(source ? `${source.skill.id.slice(0, SKILL_LIMITS.name - 5)}-copy` : '');
  const [description, setDescription] = useState(source?.skill.description ?? '');
  const [text, setText] = useState(source?.text ?? '');
  // A person's own is for everything they do; the team's, and a copy, start where they are chosen.
  const [where, setWhere] = useState(list === 'personal' && mode !== 'copy' ? 'every' : 'some');
  const [on, setOn] = useState<ReadonlySet<string>>(() => new Set(mode === 'copy' ? [] : projects.length === 1 ? projects.map(({ id }) => id) : picked === null ? [] : [picked]));
  const [agents, setAgents] = useState<Exclude<Place, 'off'>>('all');
  const [wrong, setWrong] = useState<{ field: FieldName; text: string } | null>(null);
  const at = (field: FieldName) => wrong?.field === field ? wrong.text : null;
  const team = list === 'team';
  const every = where === 'every';
  const id = skillName(name);
  const save = async (): Promise<string | null> => {
    const parsed = mode === 'edit' ? skillTextSchema.safeParse({ description, text }) : newSkillSchema.safeParse({ id, description, text });
    const issue = parsed.error?.issues[0];
    const field = issue?.path[0];
    const found: { field: FieldName; text: string } | null = mode !== 'edit' && taken.has(id) ? { field: 'id', text: `${team ? 'The team already has' : 'You already have'} a skill called ${id}.` }
      : issue ? { field: field === 'id' || field === 'description' ? field : 'text', text: issue.message } : null;
    setWrong(found);
    if (found) return 'Something here needs fixing.';
    if (source && mode === 'edit') {
      const refusal = await change((expectedRevision) => valueOf(rpcClient.skills.edit({ scope: list, id: source.skill.id, expectedRevision, description: description.trim(), text })), `${source.skill.id} is saved.`);
      if (refusal === null) onClose();
      return refusal;
    }
    const switches = switchesOf(agents);
    try {
      await valueOf(rpcClient.skills.create({
        scope: list, id, description: description.trim(), text,
        standard: every ? switches : switchesOf('off'), assignments: every ? [] : [...on].map((projectId) => ({ projectId, ...switches })),
      }));
      const names = projects.filter((project) => on.has(project.id)).map((project) => project.name);
      await onWritten(list, id, `${id} is ${every ? 'on in every project, new ones too' : names.length > 2 ? `on in ${names.length} projects` : names.length ? `on in ${names.join(' and ')}` : 'off until you turn it on'}.`);
      return null;
    } catch (error) {
      if (rpcErrors.skillInvalid.is(error) && (error.data.field === 'id' || error.data.field === 'description' || error.data.field === 'text')) setWrong({ field: error.data.field, text: error.data.message });
      return refusalOf(error, 'Create the skill');
    }
  };
  const fresh = (set: (value: string) => void) => (value: string) => { set(value); setWrong(null); };
  return <ActionDialog id="write-skill" title={source && mode === 'edit' ? `Edit ${source.skill.id}` : team ? 'New skill for the team' : 'New skill for you'} description={team ? 'Agents read it when a task calls for it.' : 'Used only for work you start or are driving.'}
    label={mode === 'edit' ? 'Save skill' : !every && on.size === 0 ? 'Create skill, off for now' : 'Create skill'} act={save} onClose={onClose}>
    {mode === 'edit' ? null : <Field label="Name" value={name} placeholder="Commit style" onChange={fresh(setName)} error={at('id')} hint={id ? `Saved as ${id}. The name can’t change later.` : 'Type it as you like. It is saved with small letters and hyphens.'} />}
    <Field label="When should an agent use it?" value={description} placeholder="When writing a commit message." onChange={fresh(setDescription)} error={at('description')} />
    <TextArea mono label="Instructions, in Markdown" value={text} rows={8} onChange={fresh(setText)} error={at('text')} hint="Never put a password here." />
    {mode === 'edit' ? null : <>
      <div className="flex flex-col gap-2"><span className="text-body font-medium text-foreground">Where is it on?</span>
        <ChoiceCards label="Where is it on?" value={where} onChange={setWhere} choices={[
          { id: 'some', title: 'Projects I choose', detail: 'Off everywhere else.' }, { id: 'every', title: team ? 'Every project, new ones too' : 'Every project I’m in, new ones too', detail: 'You can turn it off in one later.' },
        ]} />
        {every ? null : <ChipPicker label="Projects" options={projects.map((project) => ({ id: project.id, label: project.name }))} picked={on} onChange={setOn} />}
      </div>
      <PickOne label="Which agents" value={agents} options={AGENTS} onPick={setAgents} />
    </>}
    {mode === 'edit' && team ? <Hint>Agents in every project it is on in read the new text from their next turn.</Hint> : null}
  </ActionDialog>;
}

export function DeleteSkillDialog({ list, skill, act, onClose }: { list: SkillListScope; skill: LibrarySkill; act(): Promise<string | null>; onClose(): void }) {
  return <ActionDialog id="delete-skill" title={`Delete ${skill.id}?`} label="Delete skill" act={act} onClose={onClose}>
    <p className="text-body text-foreground">{list === 'team' ? 'Agents in every project' : 'Your agents'} stop finding it. Agents that already read it keep what they read.</p>
  </ActionDialog>;
}
