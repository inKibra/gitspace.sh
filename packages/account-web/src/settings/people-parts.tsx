// The small parts the dialogs and panels of People & roles draw with: a menu, project roles picked project by project, who
// takes a leaver's bots, a link shown once, and what an automation runs for whoever puts their name on it.
import { Button, InputCopy, Select, SelectContent, SelectItem, SelectTrigger } from '@gitspace/ui';
import { describeAutomationAction, describeAutomationTrigger, type AutomationView } from '@gitspace/protocol/automations-contract';
import type { PersonView, ProjectRoleView } from '@gitspace/protocol/rpc-contract';
import { accountRoleName } from '@gitspace/protocol/teams';
import { useEffect, useState, type ReactNode } from 'react';
import { conditionPhrase } from '../automations/automation-formatters.js';
import { accountBrowserStatus } from '../browser-relay-client.js';
import { isManager, type PeopleScene } from './people-scene.js';
import { personName, type InviteProject } from './team-flows.js';
import { ColouredCode } from '../code-colours.js';
import { FlowDialog, FlowError, Hint, Row, Rows, Summary, refusalOf } from './team-kit.js';

/** The choice of a menu that picks nothing. */
export const NONE = 'none';
/** `disabled`: why it can't be picked. */
export interface Option { id: string; label: string; disabled?: string | null }

export function Choose({ label, value, options, disabled = false, wide = false, onChange }: { label: string; value: string; options: readonly Option[]; disabled?: boolean; wide?: boolean; onChange(value: string): void }) {
  return <Select value={value} disabled={disabled} onValueChange={(next) => { if (next) onChange(next); }}>
    <SelectTrigger aria-label={label} className={wide ? 'w-full' : undefined} />
    <SelectContent>{options.map((option, index) => <SelectItem key={option.id} value={option.id} index={index} disabled={Boolean(option.disabled)}>{option.label}</SelectItem>)}</SelectContent>
  </Select>;
}
/** A menu with its label over it, in a dialog. */
export function PickField({ label, error, ...menu }: { label: string; value: string; options: readonly Option[]; error?: string | null; onChange(value: string): void }) {
  return <div className="flex flex-col gap-1.5"><span className="text-caption font-medium text-foreground">{label}</span><Choose wide label={label} {...menu} />{error ? <FlowError>{error}</FlowError> : null}</div>;
}
/** Rows of a dialog under a heading. */
export function DialogRows({ title, children }: { title: string; children: ReactNode }) {
  return <div className="flex flex-col gap-2"><span className="text-body font-medium text-foreground">{title}</span><Rows label={title}>{children}</Rows></div>;
}
export function Tick({ checked, onChange, children }: { checked: boolean; onChange(checked: boolean): void; children: ReactNode }) {
  return <label className="flex items-start gap-2 text-body text-foreground"><input type="checkbox" className="mt-1" checked={checked} onChange={(event) => onChange(event.target.checked)} /><span className="min-w-0 [overflow-wrap:anywhere]">{children}</span></label>;
}

/** A role in each project, or none. `picked`: the role by project id. `refused`: why a role can't be given there. */
export function ProjectRoles({ projects, roles, picked, onPick, refused }: { projects: readonly InviteProject[]; roles: readonly ProjectRoleView[]; picked: Readonly<Record<string, string>>; onPick(picked: Readonly<Record<string, string>>): void; refused?(project: InviteProject, role: ProjectRoleView): string | null }) {
  if (!projects.length) return null;
  return <div className="flex flex-col gap-1"><span className="text-body font-medium text-foreground">Projects</span><ul className="flex flex-col divide-y divide-border">{projects.map((project) => <li key={project.id} className="flex items-center justify-between gap-3 py-1.5 text-body text-foreground">
    <span className="min-w-0 [overflow-wrap:anywhere]">{project.name}</span>
    <Choose label={`Role in ${project.name}`} value={picked[project.id] ?? NONE} options={[{ id: NONE, label: 'Not in it' }, ...roles.map((role) => ({ id: role.roleId, label: role.name, disabled: refused?.(project, role) }))]}
      onChange={(roleId) => { const { [project.id]: _was, ...rest } = picked; onPick(roleId === NONE ? rest : { ...rest, [project.id]: roleId }); }} />
  </li>)}</ul></div>;
}

/** The bots someone answers for, and who takes each: an Owner or Admin, or `block`. */
export interface Heirs { bots: readonly PersonView[]; heirs: readonly PersonView[]; plan: Readonly<Record<string, string>>; setPlan(plan: Readonly<Record<string, string>>): void }
const BLOCK = 'block';
export function useHeirs(scene: PeopleScene, person: PersonView): Heirs {
  const me = scene.viewer.principalId;
  // Read once: the bots are handed on when the change is made, and the page reads them again before the dialog closes.
  const [bots] = useState(() => scene.data.people.filter((entry) => entry.kind === 'bot' && entry.status === 'active' && entry.bot?.sponsor?.principalId === person.principalId));
  const heirs = scene.data.people.filter((entry) => entry.kind === 'person' && entry.status === 'active' && isManager(entry.accountRole) && entry.principalId !== person.principalId)
    .toSorted((left, right) => Number(right.principalId === me) - Number(left.principalId === me));
  const [plan, setPlan] = useState<Readonly<Record<string, string>>>(() => Object.fromEntries(bots.map((bot) => [bot.principalId, heirs[0]?.principalId ?? BLOCK])));
  return { bots, heirs, plan, setPlan };
}
export function HeirRows({ scene, heirs: { bots, heirs, plan, setPlan } }: { scene: PeopleScene; heirs: Heirs }) {
  if (!bots.length) return null;
  return <DialogRows title="Who answers for their bots?">{bots.map((bot, index) => {
    const blocked = plan[bot.principalId] === BLOCK;
    return <Row key={bot.principalId} index={index} title={personName(bot)} description={blocked ? 'It can’t work until someone takes it over.' : 'A sponsor is an Owner or an Admin.'}>
      <Choose label={`Who answers for ${personName(bot)}`} value={plan[bot.principalId] ?? BLOCK} onChange={(to) => setPlan({ ...plan, [bot.principalId]: to })}
        options={[...heirs.map((heir) => ({ id: heir.principalId, label: heir.principalId === scene.viewer.principalId ? 'Me' : `${personName(heir)}, ${accountRoleName(heir.accountRole)}` })), { id: BLOCK, label: 'Nobody: block it' }]} />
    </Row>;
  })}</DialogRows>;
}

/** A link that works once, shown once. */
export function LinkShown({ id, title, link, hint, onClose }: { id: string; title: string; link: string; hint: string; onClose(): void }) {
  return <FlowDialog id={id} title={title} done description="Send it yourself. GitSpace doesn’t email it." onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
    <InputCopy value={link} label="Link" />
    <Hint>{hint}</Hint>
  </FlowDialog>;
}

/** What an automation runs, whole, for someone about to have it run in their name. */
export function AutomationReview({ automation, project }: { automation: AutomationView; project: string }) {
  const { action } = automation;
  return <div className="flex flex-col gap-2" data-automation-review={automation.id}>
    <Summary rows={[['When', describeAutomationTrigger(automation.trigger)], ...(automation.conditions.length ? [['Only', automation.conditions.map((condition) => conditionPhrase(condition, 'the bot')).join(', ')] satisfies [string, string]] : []), ['It does', describeAutomationAction(action)], ['Project', project]]} />
    <span className="text-caption text-muted-foreground">{action.kind === 'codemode' ? 'Its code' : 'What it tells the agent'}</span>
    <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-muted p-3 font-mono text-caption [overflow-wrap:anywhere]">{action.kind === 'codemode' ? <ColouredCode text={action.code} language="typescript" /> : action.instruction}</pre>
  </div>;
}
/** Whether two readings of an automation run the same. */
export function runsTheSame(left: AutomationView, right: AutomationView): boolean {
  const what = ({ trigger, conditions, action, phases }: AutomationView): string => JSON.stringify([trigger, conditions, action, phases ?? null]);
  return what(left) === what(right);
}
/** Someone in a menu: "Me", or their whole name. */
export function choiceOf(scene: PeopleScene, person: PersonView): Option {
  return { id: person.principalId, label: person.principalId === scene.viewer.principalId ? 'Me' : personName(person) };
}
/** Someone's own paired Chromes, as the relay lists them for the viewer. */
export function useChromesOf(principalId: string): { list: readonly { id: string; name: string }[]; error: string | null } {
  const [read, setRead] = useState<{ list: readonly { id: string; name: string }[]; error: string | null }>({ list: [], error: null });
  useEffect(() => {
    let live = true;
    accountBrowserStatus().then(({ pairings }) => { if (live) setRead({ list: pairings.filter(({ owner }) => owner?.principalId === principalId).map(({ pairingId, name }) => ({ id: pairingId, name })), error: null }); },
      (cause: unknown) => { if (live) setRead({ list: [], error: refusalOf(cause, 'Read their Chromes') }); });
    return () => { live = false; };
  }, [principalId]);
  return read;
}
