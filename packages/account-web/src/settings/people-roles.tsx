// What roles can do: every project role with what it allows, and the three team roles. Owners and Admins change a role in a
// dialog that says how many it changes it for before it saves; anyone else reads the roles held in their own projects.
import { Badge, Button } from '@gitspace/ui';
import { Check, ChevronDown, ChevronRight } from '@untitledui/icons';
import { useState, type ReactNode } from 'react';
import type { ProjectRoleView } from '@gitspace/protocol/rpc-contract';
import { ACCOUNT_ROLES, accountRoleName } from '@gitspace/protocol/teams';
import { rpcClient } from '../rpc-client.js';
import { valueOf } from './page-parts.js';
import type { PeopleFlow } from './people-dialogs.js';
import { PickField, Tick } from './people-parts.js';
import { activePeople, askTeam, memberIn, personOf, type PeopleScene } from './people-scene.js';
import { ABILITIES, TEAM_CAN, TEAM_ROLE_TEXT, countPeople, joined, plural, sentence, withArticle } from './people-words.js';
import { ActionDialog, Field, FlowDialog, FlowError, Hint, Row, Rows, Section } from './team-kit.js';

interface Holding { people: number; bots: number; projects: readonly string[]; memberships: number }
/** Who holds a role in the projects the viewer sees, each once. */
function holding(scene: PeopleScene, roleId: string): Holding {
  const places = scene.projects.map((project) => ({ project, held: (scene.data.members.get(project.id) ?? []).filter((member) => member.joinedVia !== 'owner' && member.roleId === roleId) })).filter(({ held }) => held.length > 0);
  const who = [...new Set(places.flatMap(({ held }) => held.map(({ principalId }) => principalId)))];
  const bots = who.filter((id) => personOf(scene, id)?.kind === 'bot').length;
  return { people: who.length - bots, bots, projects: places.map(({ project }) => project.name), memberships: places.reduce((sum, { held }) => sum + held.length, 0) };
}
/** "3 people, 1 bot"; an Admin outside some of the projects reads only how many places it is held in. */
function heldText(role: ProjectRoleView, held: Holding): string {
  if (held.memberships < role.holders) return `Held in ${plural(role.holders, 'place')}`;
  return [held.people || !held.bots ? countPeople(held.people) : '', held.bots ? plural(held.bots, 'bot') : ''].filter(Boolean).join(', ');
}

function Mark({ on }: { on: boolean }) {
  return <>{on ? <Check aria-hidden width={15} height={15} strokeWidth={2} className="mx-auto" /> : <span aria-hidden className="text-muted-foreground">–</span>}<span className="sr-only">{on ? 'Yes' : 'No'}</span></>;
}
function Matrix({ label, head, children }: { label: string; head: ReactNode; children: ReactNode }) {
  return <div className="overflow-x-auto rounded-xl shadow-[inset_0_0_0_1px_var(--border)]"><table aria-label={label} className="w-full min-w-[40rem] border-collapse text-body">
    <thead><tr className="border-b border-border">{head}</tr></thead><tbody>{children}</tbody>
  </table></div>;
}
const HEAD = 'px-2 py-2 text-center align-top font-normal';
const LABEL = 'px-3 py-1.5 text-left font-normal text-foreground';

/** `team`: the team's page, where Owners and Admins change roles. */
export function RolesTab({ scene, team, onFlow }: { scene: PeopleScene; team: boolean; onFlow(flow: PeopleFlow): void }) {
  const [every, setEvery] = useState(false);
  const { viewer, projects, data } = scene;
  const mine = new Set(projects.flatMap(({ id }) => memberIn(scene, viewer.principalId, id)?.roleId ?? []));
  const shown = data.roles.map((role) => ({ role, held: holding(scene, role.roleId) })).filter(({ role, held }) => team || role.fixed || held.memberships > 0 || mine.has(role.roleId));
  return <div className="flex flex-col gap-8">
    <Section title="Project roles" description={`Each person has one role in each project. ${team ? 'A change here applies at once to everyone with the role, in every project.' : `${sentence(askTeam(scene))} can change what a role allows.`} Everyone can read everything in their projects.`}>
      <Matrix label="Project roles" head={<><td />{shown.map(({ role, held }) => <th key={role.roleId} scope="col" className={HEAD}><span className="flex flex-col items-center gap-1">
        <strong className="font-semibold text-foreground">{role.name}</strong>
        <span className="text-caption text-muted-foreground">{!team && mine.has(role.roleId) ? 'Your role' : heldText(role, held)}</span>
        {!team ? null : role.fixed ? <span className="text-caption text-muted-foreground">Fixed</span> : <>
          {role.custom ? <span className="text-caption text-muted-foreground">Made by your team</span> : null}
          <Button variant="tertiary" size="compact" aria-label={`Edit what ${role.name}s can do…`} onClick={() => onFlow({ kind: 'role', role })}>Edit…</Button>
        </>}
      </span></th>)}</>}>
        {ABILITIES.flatMap((group) => [
          <tr key={group.title}><th scope="colgroup" colSpan={shown.length + 1} className="px-3 pb-1 pt-4 text-left text-caption font-semibold text-muted-foreground">{group.title}</th></tr>,
          ...group.rows.map((row) => <tr key={row.action} data-ability={row.action} className="border-t border-border/60">
            <th scope="row" className={LABEL}>{row.label}{row.help ? <span className="block text-caption text-muted-foreground">{row.help}</span> : null}</th>
            {shown.map(({ role }) => <td key={role.roleId} data-role={role.roleId} className="px-2 py-1.5 text-center"><Mark on={role.fixed || role.allowed.includes(row.action)} /></td>)}
          </tr>),
        ])}
      </Matrix>
    </Section>
    <Section title="Team roles" description="These decide the team pages. They can’t be changed.">
      <Rows label="Team roles">{ACCOUNT_ROLES.map((role, index) => <Row key={role} index={index} title={accountRoleName(role)} description={TEAM_ROLE_TEXT[role]}>
        {team ? <span className="text-caption text-muted-foreground">{countPeople(activePeople(scene).filter(({ accountRole }) => accountRole === role).length)}</span> : viewer.accountRole === role ? <Badge size="compact" color="blue">Your team role</Badge> : null}
      </Row>)}</Rows>
      <div><Button variant="ghost" size="compact" aria-expanded={every} onClick={() => setEvery((now) => !now)}>{every ? <ChevronDown aria-hidden width={14} height={14} /> : <ChevronRight aria-hidden width={14} height={14} />}Everything each team role can do</Button></div>
      {every ? <Matrix label="Everything each team role can do" head={<><td />{ACCOUNT_ROLES.map((role) => <th key={role} scope="col" className={HEAD}><strong className="font-semibold text-foreground">{accountRoleName(role)}</strong></th>)}</>}>
        {TEAM_CAN.map(({ label, admin, member }) => <tr key={label} className="border-t border-border/60"><th scope="row" className={LABEL}>{label}</th>{[true, admin, member].map((on, index) => <td key={index} className="px-2 py-1.5 text-center"><Mark on={on} /></td>)}</tr>)}
      </Matrix> : null}
    </Section>
  </div>;
}

const NEW_ROLE_NAME_MAX = 24;
const ACTIONS = ABILITIES.flatMap(({ rows }) => rows.map(({ action }) => action));
/** Makes a role from another (`role` null), or changes what one allows. Nothing changes before Save. */
export function RoleDialog({ scene, role, onFlow, onClose }: { scene: PeopleScene; role: ProjectRoleView | null; onFlow(flow: PeopleFlow): void; onClose(): void }) {
  const { roles } = scene.data;
  const [name, setName] = useState('');
  const [from, setFrom] = useState(roles.find(({ roleId }) => roleId === 'contributor')?.roleId ?? roles[0]?.roleId ?? '');
  const [allowed, setAllowed] = useState<ReadonlySet<string>>(() => new Set(role?.allowed));
  const [step, setStep] = useState(role === null ? 0 : 1);
  const [error, setError] = useState<string | null>(null);
  const source = roles.find(({ roleId }) => roleId === from);
  const title = name.trim();
  if (step === 0) {
    const next = () => {
      const taken = [...roles.map((entry) => entry.name), ...ACCOUNT_ROLES.map(accountRoleName)].some((entry) => entry.toLowerCase() === title.toLowerCase());
      const wrong = !title || title.length > NEW_ROLE_NAME_MAX ? `Give it a name of up to ${NEW_ROLE_NAME_MAX} letters.` : taken ? 'Choose a name no other role has.' : null;
      setError(wrong);
      if (wrong) return;
      setAllowed(new Set(source?.allowed));
      setStep(1);
    };
    return <FlowDialog id="role-name" title="New project role" onClose={onClose} footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" onClick={next}>Next</Button></>}>
      <Field label="Name" placeholder="Release manager" value={name} error={error} onChange={(value) => { setName(value); setError(null); }} onEnter={next} />
      <PickField label="Start from" value={from} onChange={setFrom} options={roles.map((entry) => ({ id: entry.roleId, label: entry.name }))} />
      {source ? <Hint>{source.description}</Hint> : null}
    </FlowDialog>;
  }
  const held = role ? holding(scene, role.roleId) : null;
  const holders = held ? held.people + held.bots : 0;
  const everyone = role !== null && held !== null && held.memberships < role.holders;
  const key = `role:${role?.roleId ?? 'new'}`;
  const busy = scene.busy(key);
  const save = async () => {
    // A permission this page doesn't know, from a later release, stays as it was.
    const next = [...allowed];
    const refusal = role === null
      ? await scene.run(key, 'Create the role', () => rpcClient.projectRoles.create({ name: title, description: `Started from ${source?.name ?? 'no role'}.`, allowed: next }), (made) => { onClose(); return { text: `${made.name} is a role now. Give it to someone from their panel.` }; })
      : await scene.run(key, `Change ${role.name}`, () => rpcClient.projectRoles.update({ roleId: role.roleId, name: role.name, description: role.description, allowed: next }), () => {
        onClose();
        return { text: `${role.name}s can do what you chose.`, undo: async () => {
          const now = (await valueOf(rpcClient.projectRoles.list({}))).find(({ roleId }) => roleId === role.roleId);
          if (now === undefined || now.allowed.toSorted().join() !== next.toSorted().join()) throw new Error(`Someone changed ${role.name} since. Open it to see what it allows now.`);
          await valueOf(rpcClient.projectRoles.update({ roleId: now.roleId, name: now.name, description: now.description, allowed: role.allowed }));
          scene.reload();
        } };
      });
    setError(refusal);
  };
  const same = role !== null && ACTIONS.every((action) => allowed.has(action) === role.allowed.includes(action));
  return <FlowDialog id="role" wide title={`What can ${withArticle(role?.name ?? title)} do?`} onClose={onClose}
    description={role === null ? 'Nobody has it until you give it to them.' : everyone ? 'This changes at once for everyone with the role, in every project.' : holders ? `This changes at once for ${countPeople(holders)}, in ${joined(held?.projects ?? [])}.` : 'Nobody has this role now.'}
    footer={<>
      {role === null ? <Button variant="ghost" onClick={() => setStep(0)}>Back</Button> : <Button variant="ghost" onClick={onClose}>{busy ? 'Close' : 'Cancel'}</Button>}
      <Button variant="primary" loading={busy} disabled={busy || same} onClick={() => void save()}>{role === null ? 'Create role' : 'Save role'}</Button>
    </>}>
    {ABILITIES.map((group) => <fieldset key={group.title} className="flex flex-col gap-1.5"><legend className="pb-1.5 text-body font-medium text-foreground">{group.title}</legend>
      {group.rows.map((row) => <Tick key={row.action} checked={allowed.has(row.action)} onChange={(on) => { const next = new Set(allowed); if (on) next.add(row.action); else next.delete(row.action); setAllowed(next); }}>
        {row.label}{row.help ? <span className="block text-caption text-muted-foreground">{row.help}</span> : null}
      </Tick>)}
    </fieldset>)}
    {role?.custom ? role.holders ? <Hint>To delete this role, give the people who have it another one first.</Hint> : <div><Button variant="tertiary" size="compact" onClick={() => onFlow({ kind: 'delete-role', role })}>Delete this role…</Button></div> : null}
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}

export function DeleteRoleDialog({ scene, role, onClose }: { scene: PeopleScene; role: ProjectRoleView; onClose(): void }) {
  return <ActionDialog id="delete-role" title={`Delete the role ${role.name}?`} label="Delete role" onClose={onClose}
    act={() => scene.run(`role:${role.roleId}`, `Delete ${role.name}`, () => rpcClient.projectRoles.delete({ roleId: role.roleId }), () => { onClose(); return { text: `The role ${role.name} is deleted.` }; })}>
    <p className="text-body text-foreground">Nobody has it. Secrets that name it stop naming it.</p>
  </ActionDialog>;
}
