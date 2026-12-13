// Settings › People & roles: the account's people with their account role, passkeys and last passkey use, and its
// bots (`bots.tsx`); for Owners and Admins, everyone's signed-in browsers with whose each one is; the email domains
// invitations may go to and the open invitations; and the role editor (fixed account roles; Lead fixed, the other
// project roles editable, custom roles added). Every role sees the page; Owners and Admins invite and change people
// and domains and create bots, Owners change and invite Owners, and a Member reads, each refused action saying which
// role refuses it.
import { Badge, Button, Select, SelectContent, SelectItem, SelectTrigger, TabsSubtle, TabsSubtleItem, Tooltip } from '@gitspace/ui';
import { Check, Mail01, Plus, RefreshCw01, Trash01, UserPlus01, XClose } from '@untitledui/icons';
import { useEffect, useState, type ReactNode } from 'react';
import type { DeviceView } from '@gitspace/protocol';
import type { AllowedDomain, PersonView, ProjectRoleView, TeamInvite } from '@gitspace/protocol/rpc-contract';
import {
  ACCOUNT_PERMISSIONS, ACCOUNT_ROLE_ACTIONS, ACCOUNT_ROLES, PROJECT_PERMISSIONS, accountRoleName, allowedEntryLabel, isAccountRole, lastOwnerRefusal, whyAccount, whyChangeAccountRole, whyRevokeCredential, type AccountRole,
} from '@gitspace/protocol/teams';
import { glyph } from '../glyph.js';
import { formatRelativeTime } from '../relative-time.js';
import { rpcClient } from '../rpc-client.js';
import { deviceScopeName, type SettingsPageProps } from '../SettingsPage.js';
import { useViewer } from '../SynchronizationProvider.js';
import { AllowDomainDialog, DeleteRoleDialog, InviteActionDialog, InviteFlow, NewRoleFlow, RemoveDomainDialog, RemovePersonFlow, RoleChangeDialog, personName, type InviteProject } from './team-flows.js';
import { BotsSection } from './bots.js';
import { Act, FlowError, Note, Pill, Row, Rows, Section, refusalOf } from './team-kit.js';

const TABS = ['people', 'invites', 'roles'] as const;
type Tab = (typeof TABS)[number];
const TAB_LABEL: Readonly<Record<Tab, string>> = { people: 'People', invites: 'Invites', roles: 'Roles' };
/** Sent on `window` when an invitation is made from the page header, so the page reads its invitations again. */
const INVITES_CHANGED_EVENT = 'gitspace:team-invites-changed';

/** Invite people, in the page header: Owners and Admins only, hidden from everyone else; the link is signed by this
 * browser (`devices`' current one). */
export function InvitePeopleAction({ devices, projects }: Pick<SettingsPageProps, 'devices' | 'projects'>) {
  const viewer = useViewer();
  const [open, setOpen] = useState(false);
  if (viewer === null || whyAccount(viewer.accountRole, 'account.team') !== null) return null;
  return <>
    <Button variant="primary" leadingIcon={glyph(UserPlus01)} onClick={() => setOpen(true)}>Invite people</Button>
    {open ? <InviteFlow viewer={viewer} view={devices?.find((device) => device.current)} projects={projects} onClose={() => setOpen(false)}
      onSent={() => window.dispatchEvent(new Event(INVITES_CHANGED_EVENT))} /> : null}
  </>;
}

export function PeopleAndRolesPage({ devices, projects, onRevokeDevice }: Pick<SettingsPageProps, 'devices' | 'projects' | 'onRevokeDevice'>) {
  const viewer = useViewer();
  if (!viewer) return <Note>Loading people…</Note>;
  return <PeopleAndRoles viewerId={viewer.principalId} role={viewer.accountRole} projects={projects} view={devices?.find((device) => device.current)} devices={devices} onRevokeDevice={onRevokeDevice} />;
}

/** `invites`: null for a viewer who can't manage the team, who doesn't read them. */
interface TeamState { people: readonly PersonView[]; domains: readonly AllowedDomain[]; roles: readonly ProjectRoleView[]; invites: readonly TeamInvite[] | null }

/** The page for the viewer `viewerId`, whose account role is `role`; `projects`, the projects they see, and `view`, this
 * browser's device, which signs a resent invitation's link. `devices` is what `devices.list` gave the viewer: everyone's
 * for an Owner or Admin, shown on People with whose each one is; a Member's own, not shown here. */
export function PeopleAndRoles({ viewerId, role, projects, view, devices, onRevokeDevice }: {
  viewerId: string; role: AccountRole; projects: readonly InviteProject[]; view: DeviceView | undefined;
  devices: readonly DeviceView[] | null; onRevokeDevice(deviceId: string): Promise<void>;
}) {
  const [tab, setTab] = useState<Tab>(() => TABS.find((entry) => entry === new URLSearchParams(window.location.search).get('tab')) ?? 'people');
  const [state, setState] = useState<TeamState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let current = true;
    const invites = whyAccount(role, 'account.team') === null ? rpcClient.invites.list({}) : Promise.resolve(null);
    void Promise.all([rpcClient.people.list({}), rpcClient.team.domains.list({}), rpcClient.projectRoles.list({}), invites]).then(([people, domains, roles, sent]) => {
      if (!current) return;
      if (people.status === 'error') setError(refusalOf(people.error, 'Read people'));
      else if (domains.status === 'error') setError(refusalOf(domains.error, 'Read allowed domains'));
      else if (roles.status === 'error') setError(refusalOf(roles.error, 'Read project roles'));
      else if (sent?.status === 'error') setError(refusalOf(sent.error, 'Read invitations'));
      else { setError(null); setState({ people: people.value.filter((person) => person.status !== 'removed'), domains: domains.value, roles: roles.value, invites: sent ? sent.value : null }); }
    });
    return () => { current = false; };
  }, [round, role]);
  const reload = () => setRound((value) => value + 1);
  useEffect(() => {
    window.addEventListener(INVITES_CHANGED_EVENT, reload);
    return () => window.removeEventListener(INVITES_CHANGED_EVENT, reload);
  }, []);
  const persons = state?.people.filter((person) => person.kind === 'person') ?? [];
  const count: Partial<Record<Tab, number>> = { people: state ? persons.length : undefined, invites: state?.invites?.filter((invite) => invite.status === 'pending' || invite.status === 'expired').length };
  return <>
    <TabsSubtle selectedIndex={TABS.indexOf(tab)} idPrefix="team-tab" onSelect={(next) => setTab(TABS[next] ?? 'people')}>
      {TABS.map((entry, position) => <TabsSubtleItem key={entry} index={position} label={count[entry] === undefined ? TAB_LABEL[entry] : `${TAB_LABEL[entry]} · ${count[entry]}`} />)}
    </TabsSubtle>
    {error ? <FlowError>{error}</FlowError> : state === null ? <Note>Loading people…</Note> : <>
      {tab === 'people' ? <div className="flex flex-col gap-8">
        <PeopleTab people={persons} everyone={state.people} viewerId={viewerId} role={role} onChanged={reload} />
        <BotsSection people={state.people} viewerId={viewerId} role={role} projects={projects} onChanged={reload} />
        {whyAccount(role, 'account.team') === null ? <SignedInBrowsers devices={devices} people={state.people} viewerId={viewerId} role={role} onRevokeDevice={onRevokeDevice} /> : null}
      </div> : null}
      {tab === 'invites' ? <InvitesTab domains={state.domains} invites={state.invites} roles={state.roles} projects={projects} view={view} role={role} onChanged={reload} /> : null}
      {tab === 'roles' ? <RolesTab people={persons} roles={state.roles} role={role} onChanged={reload} /> : null}
    </>}
  </>;
}

// ── People ──

function Initials({ name }: { name: string }) {
  const letters = name.split(/[\s@.]+/u).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? '').join('');
  return <span aria-hidden className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-surface-2 text-[10px] font-semibold text-foreground shadow-[inset_0_0_0_1px_var(--border)]">{letters || '?'}</span>;
}

function PeopleTab({ people, everyone, viewerId, role, onChanged }: { people: readonly PersonView[]; everyone: readonly PersonView[]; viewerId: string; role: AccountRole; onChanged(): void }) {
  const [changing, setChanging] = useState<{ person: PersonView; to: AccountRole } | null>(null);
  const [removing, setRemoving] = useState<PersonView | null>(null);
  const manage = whyAccount(role, 'account.team');
  const activeOwners = people.filter((person) => person.status === 'active' && person.accountRole === 'owner').length;
  return <Section title="People" scope="Team" readOnly={manage ? `${manage}: only Owners and Admins change team roles and remove people` : null}
    description="Everyone with a login to this team. The team role decides team pages; the project role decides what they may do in each project.">
    <Rows label="People">{people.map((person, index) => {
      const name = personName(person);
      const current = person.accountRole;
      const demotion = current === 'owner' ? whyChangeAccountRole({ actor: role, current, next: 'admin' }) ?? lastOwnerRefusal({ activeOwners, current, next: 'admin' }) : null;
      const selectReason = manage ?? demotion;
      // Only an Owner removes an Owner, so the last Owner is the viewer, whom the viewer can't remove.
      const removeReason = manage ?? whyChangeAccountRole({ actor: role, current, next: 'removed' }) ?? (person.principalId === viewerId ? 'You can’t remove yourself' : null);
      const passkeys = `${person.passkeys} ${person.passkeys === 1 ? 'passkey' : 'passkeys'}`;
      const used = person.lastPasskeyUse ? `last used ${formatRelativeTime(new Date(person.lastPasskeyUse))}` : 'never used';
      return <Row key={person.principalId} index={index}
        title={<span data-person-row={person.principalId} className="flex flex-wrap items-center gap-2"><Initials name={name} />{name}{person.principalId === viewerId ? <Pill tone="blue">You</Pill> : null}<Pill>{accountRoleName(current)}</Pill>{person.status === 'invited' ? <Pill tone="amber">Invited</Pill> : null}</span>}
        description={`${person.email ?? 'No email'} · ${passkeys} · ${used}`}>
        {manage ? null : <>
          <Select value={current} disabled={selectReason !== null} onValueChange={(value) => { if (isAccountRole(value) && value !== current) setChanging({ person, to: value }); }}>
            <Tooltip content={selectReason ?? 'Team role'}><span data-refused={selectReason ?? undefined}><SelectTrigger aria-label={`Team role for ${name}`} /></span></Tooltip>
            <SelectContent>{ACCOUNT_ROLES.map((entry, position) => <SelectItem key={entry} value={entry} index={position} disabled={whyChangeAccountRole({ actor: role, current, next: entry }) !== null}>{accountRoleName(entry)}</SelectItem>)}</SelectContent>
          </Select>
          <Act reason={removeReason} variant="tertiary" size="icon-compact" aria-label={`Remove ${name}`} onClick={() => setRemoving(person)}><Trash01 width={16} height={16} strokeWidth={1.5} /></Act>
        </>}
      </Row>;
    })}</Rows>
    {changing ? <RoleChangeDialog person={changing.person} to={changing.to} people={everyone} viewerId={viewerId} onClose={() => setChanging(null)} onChanged={onChanged} /> : null}
    {removing ? <RemovePersonFlow person={removing} people={everyone} viewerId={viewerId} onClose={() => setRemoving(null)} onChanged={onChanged} /> : null}
  </Section>;
}

/** Everyone's signed-in browsers, for Owners and Admins: whose each one is, its label, scope, when it was enrolled and
 * its state. Revoke follows `whyRevokeCredential`; the viewer's current browser signs out from Passkeys and devices. */
function SignedInBrowsers({ devices, people, viewerId, role, onRevokeDevice }: {
  devices: readonly DeviceView[] | null; people: readonly PersonView[]; viewerId: string; role: AccountRole; onRevokeDevice(deviceId: string): Promise<void>;
}) {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const byId = new Map(people.map((person) => [person.principalId, person]));
  const browsers = devices?.filter((device) => device.kind === 'browser') ?? null;
  const revoke = async (device: DeviceView, subject: string) => {
    if (!window.confirm(`Revoke ${subject} ${device.label}? It and the signed-in browsers or clients it authorized lose access within seconds.`)) return;
    setPending(device.deviceId);
    try { await onRevokeDevice(device.deviceId); setError(null); }
    catch (cause) { setError(refusalOf(cause, 'Revoke the signed-in browser')); }
    finally { setPending(null); }
  };
  return <Section title="Signed-in browsers" scope="Team"
    description="Each person’s browsers signed in to GitSpace with a passkey or a link, each with its own key. Paired Chromes, which agents use, are under Browsers.">
    {error ? <FlowError>{error}</FlowError> : null}
    <Rows label="Signed-in browsers">{browsers === null ? <Row title="Loading signed-in browsers…" /> : browsers.length === 0 ? <Row title="No signed-in browser" /> : browsers.map((device, index) => {
      const owner = byId.get(device.principalId);
      const own = device.principalId === viewerId;
      const name = owner ? personName(owner) : 'Someone no longer on the team';
      const subject = own ? 'your signed-in browser' : `${name}’s signed-in browser`;
      // A principal missing from the people list is refused as an Owner's would be; the server decides by its role.
      const reason = device.current ? 'This is the browser you’re using: sign out under You › Passkeys and devices'
        : whyRevokeCredential({ actor: role, target: owner?.accountRole ?? 'owner', own });
      const state = device.revokedAt ? `revoked ${formatRelativeTime(new Date(device.revokedAt))}` : device.active ? 'active' : 'inactive';
      return <Row key={device.deviceId} index={index}
        title={<span data-signed-in-browser={device.deviceId} className="flex flex-wrap items-center gap-2"><Initials name={name} />{name}{own ? <Pill tone="blue">You</Pill> : null}<span className="text-muted-foreground">·</span>{device.label}{device.current ? <Pill tone="blue">This browser</Pill> : null}</span>}
        description={`${deviceScopeName(device.scope)} · enrolled ${formatRelativeTime(new Date(device.boundAt))} · ${state}`}>
        {device.revokedAt ? <Pill>Revoked</Pill> : <Act reason={reason} variant="tertiary" size="compact" aria-label={`Revoke ${device.label}`} loading={pending === device.deviceId}
          disabled={pending !== null} onClick={() => void revoke(device, subject)}>Revoke</Act>}
      </Row>;
    })}</Rows>
  </Section>;
}

// ── Invites ──

function InvitesTab({ domains, invites, roles, projects, view, role, onChanged }: {
  domains: readonly AllowedDomain[]; invites: readonly TeamInvite[] | null; roles: readonly ProjectRoleView[]; projects: readonly InviteProject[]; view: DeviceView | undefined; role: AccountRole; onChanged(): void;
}) {
  const [allowing, setAllowing] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [acting, setActing] = useState<{ invite: TeamInvite; action: 'resend' | 'revoke' } | null>(null);
  const manage = whyAccount(role, 'account.team');
  const open = (invites ?? []).filter((invite) => invite.status === 'pending' || invite.status === 'expired');
  return <>
    <Section title="Allowed email domains and addresses" scope="Team" readOnly={manage ? `${manage}: Owners and Admins change the list` : null}
      description="Invites go only to addresses at these domains. Everyone signs in with their own passkeys. Owners and Admins change the list.">
      <Rows label="Allowed email domains">
        <Row title="Domains" description={domains.length
          ? <span className="flex flex-wrap items-center gap-1.5 pt-1">{domains.map(({ domain }) => <span key={domain} data-domain={domain} className="inline-flex h-6 items-center gap-1 rounded-full bg-surface-2 pl-2.5 pr-1 font-mono text-[12px] text-foreground shadow-[inset_0_0_0_1px_var(--border)]">{allowedEntryLabel(domain)}
            {manage ? null : <Tooltip content={`Stop allowing ${allowedEntryLabel(domain)}`}><button type="button" aria-label={`Remove ${domain}`} className="flex size-5 items-center justify-center rounded-full text-muted-foreground hover:bg-hover"
              onClick={() => setRemoving(domain)}><XClose width={12} height={12} /></button></Tooltip>}
          </span>)}</span>
          : 'No domain is allowed yet, so no one can be invited. An Owner or Admin adds one here.'}>
          {manage ? null : <Button variant="secondary" leadingIcon={glyph(Plus)} onClick={() => setAllowing(true)}>Add domain or address</Button>}
        </Row>
      </Rows>
    </Section>
    <Section title="Pending invites" scope="Team" readOnly={manage ? `${manage}: Owners and Admins see and send invitations` : null}
      description="An invite names the team role and a project role in each project. Its link works once, for 7 days; accepting creates a new user with their own passkey. Resend makes a new link and stops the old one.">
      <Rows label="Pending invites">{open.length ? open.map((invite, index) => {
        // An Owner invitation, its resend and its revocation need an Owner.
        const reason = whyAccount(role, invite.accountRole === 'owner' ? 'account.owners' : 'account.team');
        const places = invite.projects.map((entry) => `${roles.find((entry_) => entry_.roleId === entry.roleId)?.name ?? entry.roleId} in ${projects.find((project) => project.id === entry.projectId)?.name ?? entry.projectId}`);
        const expires = invite.status === 'expired' ? 'expired' : `expires ${formatRelativeTime(new Date(invite.expiresAt))}`;
        return <Row key={invite.inviteId} index={index}
          title={<span data-invite-row={invite.inviteId} className="flex flex-wrap items-center gap-2">{invite.email}<Pill>{accountRoleName(invite.accountRole)}</Pill>{invite.status === 'expired' ? <Pill tone="amber">Expired</Pill> : <Pill tone="blue">Pending</Pill>}</span>}
          description={`${invite.accountRole === 'owner' ? 'Lead in every project' : places.join(' · ') || 'No projects'} · ${expires}`}>
          {manage ? null : <>
            <Act reason={reason} variant="secondary" size="compact" leadingIcon={glyph(RefreshCw01)} onClick={() => setActing({ invite, action: 'resend' })}>Resend</Act>
            <Act reason={reason} variant="tertiary" size="compact" onClick={() => setActing({ invite, action: 'revoke' })}>Revoke</Act>
          </>}
        </Row>;
      }) : <Row title={<span className="inline-flex items-center gap-2"><Mail01 width={16} height={16} strokeWidth={1.5} />No pending invites</span>}
        description={manage ? 'Owners and Admins see the invitations here.' : 'Invite people from the button at the top of this page.'} />}</Rows>
    </Section>
    {acting ? <InviteActionDialog invite={acting.invite} action={acting.action} view={view} onClose={() => setActing(null)} onChanged={onChanged} /> : null}
    {allowing ? <AllowDomainDialog domains={domains} onClose={() => setAllowing(false)} onChanged={onChanged} /> : null}
    {removing ? <RemoveDomainDialog domain={removing} onClose={() => setRemoving(null)} onChanged={onChanged} /> : null}
  </>;
}

// ── Roles ──

function Mark({ on }: { on: boolean }) {
  return on ? <Check width={15} height={15} strokeWidth={2} /> : <span className="text-muted-foreground">—</span>;
}
function MatrixFrame({ label, head, children }: { label: string; head: ReactNode; children: ReactNode }) {
  return <div className="overflow-x-auto rounded-xl shadow-[inset_0_0_0_1px_var(--border)]">
    <table aria-label={label} className="w-full min-w-[46rem] border-collapse text-body">
      <thead className="bg-surface-2"><tr className="border-b border-border">{head}</tr></thead>
      <tbody>{children}</tbody>
    </table>
  </div>;
}
const HEAD = 'px-3 py-2 text-left text-caption font-medium text-muted-foreground';

function RolesTab({ people, roles, role, onChanged }: { people: readonly PersonView[]; roles: readonly ProjectRoleView[]; role: AccountRole; onChanged(): void }) {
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<ProjectRoleView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const edit = whyAccount(role, 'account.roles');
  const toggle = async (target: ProjectRoleView, action: string) => {
    setError(null);
    const allowed = target.allowed.includes(action) ? target.allowed.filter((entry) => entry !== action) : [...target.allowed, action];
    const result = await rpcClient.projectRoles.update({ roleId: target.roleId, name: target.name, description: target.description, allowed });
    if (result.status === 'error') setError(refusalOf(result.error, `Edit ${target.name}`));
    else onChanged();
  };
  return <>
    <Section title="Team roles" scope="Team" readOnly="Team roles are fixed"
      description="Decide only the team pages. Nothing inside a project: there, everyone acts with their project role. Owners are the one exception, Lead in every project.">
      <MatrixFrame label="Team roles" head={<>
        <th className={HEAD}>Team permission</th>
        {ACCOUNT_ROLES.map((entry) => {
          const count = people.filter((person) => person.accountRole === entry).length;
          return <th key={entry} className="px-2 py-2 text-center align-bottom"><span className="flex flex-col items-center gap-1">
            <span className="text-body font-semibold text-foreground">{accountRoleName(entry)}</span><Badge size="compact" color="gray">Fixed</Badge>
            <span className="text-caption tabular-nums text-muted-foreground">{count} {count === 1 ? 'user' : 'users'}</span>
          </span></th>;
        })}
      </>}>
        {ACCOUNT_PERMISSIONS.rows.map((row) => <tr key={row.action} className="border-t border-border/60"><td className="px-3 py-1.5 text-body text-foreground">{row.label}</td>
          {ACCOUNT_ROLES.map((entry) => <td key={entry} className="px-2 py-1.5 text-center"><span className={`inline-flex size-7 items-center justify-center rounded-md ${ACCOUNT_ROLE_ACTIONS[entry].has(row.action) ? 'bg-active text-foreground' : ''}`}><Mark on={ACCOUNT_ROLE_ACTIONS[entry].has(row.action)} /></span></td>)}
        </tr>)}
      </MatrixFrame>
    </Section>
    <Section title="Project roles" scope="Team" readOnly={edit}
      description="Given per project membership; they decide everything inside the project. Lead is fixed with every permission, including Manage members, so a project’s Leads run its membership. The rest are yours to edit, and changes apply at once to everyone holding the role in any project."
      actions={edit ? null : <Button variant="secondary" leadingIcon={glyph(Plus)} onClick={() => setCreating(true)}>New role</Button>}>
      {error ? <FlowError>{error}</FlowError> : null}
      <MatrixFrame label="Project roles" head={<>
        <th className={HEAD}>Project permission</th>
        {roles.map((entry) => <th key={entry.roleId} className="px-2 py-2 text-center align-bottom"><Tooltip content={entry.description}><span className="flex flex-col items-center gap-1">
          <span className="text-body font-semibold text-foreground">{entry.name}</span>
          {entry.fixed ? <Badge size="compact" color="gray">Fixed · all</Badge> : entry.custom ? <Badge size="compact" color="violet">Custom</Badge> : <Badge size="compact" color="blue">Default</Badge>}
          <span className="text-caption tabular-nums text-muted-foreground">{entry.holders} {entry.holders === 1 ? 'member' : 'members'}</span>
          {entry.custom && edit === null ? <Button variant="ghost" size="compact" aria-label={`Delete ${entry.name}`} onClick={() => setDeleting(entry)}>Delete</Button> : null}
        </span></Tooltip></th>)}
      </>}>
        {PROJECT_PERMISSIONS.flatMap((group) => [
          <tr key={group.title} className="bg-surface-1"><td colSpan={roles.length + 1} className="px-3 pb-1 pt-3"><span className="text-caption font-semibold uppercase tracking-wide text-muted-foreground">{group.title}</span><span className="ml-2 text-caption text-muted-foreground">{group.description}</span></td></tr>,
          ...group.rows.map((row) => <tr key={row.action} data-permission={row.action} className="border-t border-border/60"><td className="px-3 py-1.5 text-body text-foreground">{row.label}</td>
            {roles.map((entry) => {
              const on = entry.allowed.includes(row.action);
              const reason = entry.fixed ? 'Lead is fixed: it has every permission' : edit;
              return <td key={entry.roleId} className="px-2 py-1.5 text-center">{reason === null ? <Tooltip content={`${on ? 'Remove from' : 'Allow for'} ${entry.name}`}>
                <button type="button" aria-pressed={on} aria-label={`${entry.name}: ${row.label}`}
                  className={`inline-flex size-7 items-center justify-center rounded-md hover:bg-hover ${on ? 'bg-active text-foreground' : ''}`}
                  onClick={() => void toggle(entry, row.action)}><Mark on={on} /></button></Tooltip>
                : <span aria-label={`${entry.name}: ${row.label}`} data-allowed={on} className={`inline-flex size-7 items-center justify-center rounded-md ${on ? 'bg-active text-foreground' : ''}`}><Mark on={on} /></span>}</td>;
            })}
          </tr>),
        ])}
      </MatrixFrame>
    </Section>
    {creating ? <NewRoleFlow roles={roles} onClose={() => setCreating(false)} onChanged={onChanged} /> : null}
    {deleting ? <DeleteRoleDialog role={deleting} onClose={() => setDeleting(null)} onChanged={onChanged} /> : null}
  </>;
}
