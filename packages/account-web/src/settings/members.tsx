// A project's members with their project roles (TEAMS-DESIGN §4). Its Leads manage them, as do Owners and Admins in
// projects they are in; a Lead can't change an Admin's or an Owner's role. Owners lead every project without a row. An
// Admin outside a project sees only Join project, which adds them as Lead.
import { Button, Select, SelectContent, SelectItem, SelectTrigger, Tooltip } from '@gitspace/ui';
import { FolderPlus, Plus, Trash01 } from '@untitledui/icons';
import type { PersonView, ProjectMember, ProjectRoleView } from '@gitspace/protocol/rpc-contract';
import { accountRoleName, PROJECT_PERMISSIONS, whyChangeMemberRole, whyMembers, type AccountRole } from '@gitspace/protocol/teams';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { PageCanvas, PageHeader } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { Act, FlowDialog, FlowError, Hint, Note, Pill, refusalOf, Row, Rows } from './team-kit.js';

/** The team RPCs the Members page and Join project call. */
export interface ProjectMembersApi {
  members(projectId: string): Promise<readonly ProjectMember[]>;
  people(): Promise<readonly PersonView[]>;
  roles(): Promise<readonly ProjectRoleView[]>;
  add(projectId: string, principalId: string, roleId: string): Promise<unknown>;
  setRole(projectId: string, principalId: string, roleId: string): Promise<unknown>;
  remove(projectId: string, principalId: string): Promise<unknown>;
  join(projectId: string): Promise<unknown>;
}

export interface MembersViewer { principalId: string; accountRole: AccountRole }
interface ProjectRef { id: string; name: string }

const PROJECT_ROWS = PROJECT_PERMISSIONS.flatMap((group) => group.rows);

function memberName(member: Pick<ProjectMember, 'displayName' | 'principalId'>): string {
  return member.displayName?.trim() || member.principalId;
}

function Summary({ rows }: { rows: ReadonlyArray<readonly [string, ReactNode]> }) {
  return <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-body">
    {rows.map(([label, value]) => <div key={label} className="contents"><dt className="text-caption text-muted-foreground">{label}</dt><dd className="text-foreground">{value}</dd></div>)}
  </dl>;
}

function Picker({ label, value, options, disabled, onChange }: { label: string; value: string; options: ReadonlyArray<{ id: string; label: string }>; disabled?: boolean; onChange(value: string): void }) {
  return <Select value={value} disabled={disabled} onValueChange={onChange}><SelectTrigger aria-label={label} />
    <SelectContent>{options.map((option, index) => <SelectItem key={option.id} value={option.id} index={index}>{option.label}</SelectItem>)}</SelectContent>
  </Select>;
}

/** A confirmation dialog whose action runs `act`; it stays open with the server's refusal when `act` fails. */
function ActionDialog({ id, title, description, action, onClose, act, children }: { id: string; title: string; description?: string; action: string; onClose(): void; act: (() => Promise<unknown>) | null; children: ReactNode }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (): Promise<void> => {
    if (!act) return;
    setPending(true);
    setError(null);
    try { await act(); onClose(); } catch (failure) { setError(refusalOf(failure, title)); setPending(false); }
  };
  return <FlowDialog id={id} title={title} description={description} onClose={onClose}
    footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!act || pending} onClick={() => void run()}>{action}</Button></>}>
    {children}
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}

function AddMemberDialog({ project, people, roles, members, onAdd, onClose }: { project: ProjectRef; people: readonly PersonView[]; roles: readonly ProjectRoleView[]; members: readonly ProjectMember[]; onAdd(principalId: string, roleId: string): Promise<unknown>; onClose(): void }) {
  const inProject = new Set(members.map((member) => member.principalId));
  const candidates = people.filter((person) => person.status === 'active' && person.accountRole !== 'owner' && !inProject.has(person.principalId));
  const [principalId, setPrincipalId] = useState(candidates[0]?.principalId ?? '');
  const [roleId, setRoleId] = useState(roles.find((role) => role.roleId === 'contributor')?.roleId ?? roles[0]?.roleId ?? '');
  const role = roles.find((entry) => entry.roleId === roleId);
  return <ActionDialog id="add-member" title={`Add to ${project.name}`} description={`Pick someone on the team and the project role they get in ${project.name}. Owners lead every project already.`}
    action="Add member" onClose={onClose} act={principalId && roleId ? () => onAdd(principalId, roleId) : null}>
    {candidates.length ? <>
      <label className="flex flex-col gap-1.5"><span className="text-caption font-medium text-foreground">Person</span>
        <Picker label="Person" value={principalId} onChange={setPrincipalId} options={candidates.map((person) => ({ id: person.principalId, label: `${memberName(person)} · ${accountRoleName(person.accountRole)}` }))} /></label>
      <label className="flex flex-col gap-1.5"><span className="text-caption font-medium text-foreground">Project role</span>
        <Picker label="Project role" value={roleId} onChange={setRoleId} options={roles.map((entry) => ({ id: entry.roleId, label: entry.name }))} /></label>
      {role ? <Hint>{role.description}</Hint> : null}
    </> : <p className="text-body text-muted-foreground">Everyone on the team is in {project.name} already.</p>}
  </ActionDialog>;
}

function ChangeRoleDialog({ project, member, to, roles, onChange, onClose }: { project: ProjectRef; member: ProjectMember; to: string; roles: readonly ProjectRoleView[]; onChange(): Promise<unknown>; onClose(): void }) {
  const target = roles.find((role) => role.roleId === to);
  const had = new Set(roles.find((role) => role.roleId === member.roleId)?.allowed ?? []);
  const has = new Set(target?.allowed ?? []);
  const gains = PROJECT_ROWS.filter((row) => has.has(row.action) && !had.has(row.action)).map((row) => row.label);
  const loses = PROJECT_ROWS.filter((row) => had.has(row.action) && !has.has(row.action)).map((row) => row.label);
  const name = memberName(member);
  return <ActionDialog id="change-role" title={`Make ${name} ${target?.name ?? to} in ${project.name}?`} action="Change role" onClose={onClose} act={onChange}>
    <Summary rows={[['Who', name], ['Project role', `${member.role} → ${target?.name ?? to}`], ['Gains', gains.length ? gains.join(', ') : 'Nothing'], ['Loses', loses.length ? loses.join(', ') : 'Nothing']]} />
    <Hint>It applies to their next request. The audit log records the change.</Hint>
  </ActionDialog>;
}

function RemoveMemberDialog({ project, member, onRemove, onClose }: { project: ProjectRef; member: ProjectMember; onRemove(): Promise<unknown>; onClose(): void }) {
  const name = memberName(member);
  return <ActionDialog id="remove-member" title={`Remove ${name} from ${project.name}?`} action={`Remove from ${project.name}`} onClose={onClose} act={onRemove}>
    <Summary rows={[['Who', name], ['Project role', member.role]]} />
    <Hint>{project.name} disappears from their sidebar and board. Work they did stays, under their name; they stay on the team.</Hint>
  </ActionDialog>;
}

/** An Admin joins a project they aren't in, as Lead. */
export function JoinProjectDialog({ project, onJoin, onJoined, onClose }: { project: ProjectRef; onJoin(): Promise<unknown>; onJoined(): void; onClose(): void }) {
  return <ActionDialog id="join-project" title={`Join ${project.name}?`} description={`You’re an Admin but not a member, so you don’t see ${project.name}. Joining adds you to its members as Lead.`}
    action="Join as Lead" onClose={onClose} act={async () => { await onJoin(); onJoined(); }}>
    <Summary rows={[['Member list', 'You · Lead · joined with Join project'], ['Audit log', `Joined ${project.name} as Lead`]]} />
  </ActionDialog>;
}

/** Members, for an Admin outside the project: what they can't see, and Join project. */
export function JoinProjectPanel({ project, memberCount, onJoin, onJoined }: { project: ProjectRef; memberCount: number; onJoin(): Promise<unknown>; onJoined(): void }) {
  const [joining, setJoining] = useState(false);
  return <PageCanvas>
    <PageHeader kicker={`${project.name} · Project settings`} title="Members" description={`As an Admin you see only the projects you’re a member of: not ${project.name}’s workspaces, conversations or members. Join project adds you as Lead; its member list marks that you joined, and the audit log records it. Environment edits its Instructions without joining.`}
      actions={<Button variant="primary" leadingIcon={glyph(FolderPlus)} onClick={() => setJoining(true)}>Join project</Button>} />
    <Rows label={`Members of ${project.name}`}><Row title={<span className="flex items-center gap-2">{project.name}<Pill>Not a member</Pill></span>} description={`${memberCount} ${memberCount === 1 ? 'member' : 'members'}`} /></Rows>
    {joining ? <JoinProjectDialog project={project} onJoin={onJoin} onJoined={onJoined} onClose={() => setJoining(false)} /> : null}
  </PageCanvas>;
}

type Dialogs = { kind: 'add' } | { kind: 'change'; member: ProjectMember; to: string } | { kind: 'remove'; member: ProjectMember } | null;

/** A project's members and their project roles; read-only, with the viewer's role named, for whoever can't manage them. */
export function ProjectMembers({ project, viewer, api }: { project: ProjectRef; viewer: MembersViewer; api: ProjectMembersApi }) {
  const [members, setMembers] = useState<readonly ProjectMember[] | null>(null);
  const [people, setPeople] = useState<readonly PersonView[]>([]);
  const [roles, setRoles] = useState<readonly ProjectRoleView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialogs>(null);
  const reload = useCallback(async () => {
    try { setMembers(await api.members(project.id)); setError(null); } catch (failure) { setError(refusalOf(failure, 'List members')); }
  }, [api, project.id]);
  useEffect(() => {
    void reload();
    api.roles().then(setRoles, (failure: unknown) => setError(refusalOf(failure, 'List project roles')));
    api.people().then(setPeople, () => setPeople([]));
  }, [api, reload]);
  const mine = members?.find((member) => member.principalId === viewer.principalId) ?? null;
  const myRole = mine ? roles.find((role) => role.roleId === mine.roleId) : undefined;
  const manage = members === null ? null : whyMembers({
    accountRole: viewer.accountRole,
    projectRole: myRole ? { id: myRole.roleId, name: myRole.name, description: myRole.description, fixed: myRole.fixed, custom: myRole.custom, allowed: new Set(PROJECT_ROWS.filter((row) => myRole.allowed.includes(row.action)).map((row) => row.action)) } : null,
  }, project.name);
  const emails = new Map(people.map((person) => [person.principalId, person.email]));
  const after = (act: () => Promise<unknown>) => async () => { await act(); await reload(); };
  const leads = (members ?? []).filter((member) => member.roleId === 'lead' && member.joinedVia !== 'owner').map(memberName);
  return <PageCanvas>
    <PageHeader kicker={`${project.name} · Project settings`} title="Members"
      description={`Who sees ${project.name} and with which project role. Lead is fixed with every permission, including Manage members, so a project’s Leads add and remove its members and set their roles. Owners and Admins can too in projects they’re in.${leads.length ? ` Leads here: ${leads.join(', ')}.` : ''}`}
      actions={members === null ? null : <Act reason={manage} variant="primary" leadingIcon={glyph(Plus)} onClick={() => setDialog({ kind: 'add' })}>Add member</Act>} />
    <div className="flex flex-col gap-3">
      {manage && mine ? <p data-read-only="" className="text-body text-muted-foreground">Your project role here is <strong className="font-semibold text-foreground">{mine.role}</strong>. {manage}.</p> : null}
      {error ? <FlowError>{error}</FlowError> : null}
      {members === null ? (error ? null : <p className="text-body text-muted-foreground">Loading members…</p>) : <Rows label={`Members of ${project.name}`}>
        {members.map((member) => {
          const name = memberName(member);
          const owner = member.joinedVia === 'owner';
          const rank = whyChangeMemberRole({ actor: viewer.accountRole, target: member.accountRole, targetName: name });
          const email = emails.get(member.principalId);
          return <Row key={member.principalId}
            title={<span className="flex flex-wrap items-center gap-2">{name}{member.principalId === viewer.principalId ? <Pill tone="blue">You</Pill> : null}{member.accountRole === 'member' ? null : <Pill>{accountRoleName(member.accountRole)}</Pill>}
              {member.joinedVia === 'join' ? <Pill tone="amber">Joined with Join project</Pill> : null}</span>}
            description={[email, owner ? 'Lead in every project as an Owner' : roles.find((role) => role.roleId === member.roleId)?.description].filter(Boolean).join(' · ')}>
            {manage === null && rank !== null ? <Pill tone="amber">Lead can’t change</Pill> : null}
            {owner || manage !== null ? <Tooltip content={owner ? 'Owners are Lead in every project' : manage}><span data-role={member.roleId}><Pill>{member.role}</Pill></span></Tooltip>
              : <Tooltip content={rank ?? `Project role for ${name}`}><span><Picker label={`Project role for ${name}`} value={member.roleId} disabled={rank !== null}
                options={roles.length ? roles.map((role) => ({ id: role.roleId, label: role.name })) : [{ id: member.roleId, label: member.role }]}
                onChange={(to) => { if (to !== member.roleId) setDialog({ kind: 'change', member, to }); }} /></span></Tooltip>}
            {owner || manage !== null ? null : <Act reason={rank} variant="tertiary" size="icon-compact" aria-label={`Remove ${name} from ${project.name}`} onClick={() => setDialog({ kind: 'remove', member })}><Trash01 width={16} height={16} strokeWidth={1.5} /></Act>}
          </Row>;
        })}
      </Rows>}
      <Note>Every change is in the audit log, under who made it.</Note>
    </div>
    {dialog?.kind === 'add' && members ? <AddMemberDialog project={project} people={people} roles={roles} members={members} onAdd={(principalId, roleId) => after(() => api.add(project.id, principalId, roleId))()} onClose={() => setDialog(null)} /> : null}
    {dialog?.kind === 'change' ? <ChangeRoleDialog project={project} member={dialog.member} to={dialog.to} roles={roles} onChange={after(() => api.setRole(project.id, dialog.member.principalId, dialog.to))} onClose={() => setDialog(null)} /> : null}
    {dialog?.kind === 'remove' ? <RemoveMemberDialog project={project} member={dialog.member} onRemove={after(() => api.remove(project.id, dialog.member.principalId))} onClose={() => setDialog(null)} /> : null}
  </PageCanvas>;
}
