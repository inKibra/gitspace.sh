// The panel of a person, a bot or an invite. A person's says how they joined, their team role, their role in each project the
// viewer sees, what they have, what they are driving and what they are signed in on; anyone who doesn't run the team reads
// only their projects and what they drive there. A project role saves at once and can be undone.
import { Button } from '@gitspace/ui';
import { useEffect, useState, type ReactNode } from 'react';
import type { PersonConnections, PersonView, TeamInvite } from '@gitspace/protocol/rpc-contract';
import { botRoleRefusal, sponsorRefusal } from '@gitspace/protocol/bots';
import { ACCOUNT_ROLES, accountRoleName, isAccountRole, lastOwnerRefusal, whyAccount, whyChangeAccountRole, whyRevokeCredential } from '@gitspace/protocol/teams';
import { formatRelativeTime } from '../relative-time.js';
import { navigateProductUrl, settingsForUrl, settingsItemUrl } from '../routes.js';
import { rpcClient } from '../rpc-client.js';
import { Term } from './frame.js';
import { PanelSection, SidePanel } from './list.js';
import type { PeopleFlow } from './people-dialogs.js';
import { Choose, NONE, choiceOf, useChromesOf } from './people-parts.js';
import { activePeople, askLead, askOwner, callOf, changesRole, isManager, leadsAlone, memberIn, personOf, projectName, roleView, undone, type PeopleScene } from './people-scene.js';
import { LEAD, TEAM_ROLE_TEXT, daysLeft, inviteEnds, inviteSays, plural, projectRole, roleDoes, sentence, withArticle } from './people-words.js';
import { firstName, personName, type RevokeTarget } from './team-flows.js';
import { Act, Callout, FlowError, Hint, Pill, Summary, refusalOf } from './team-kit.js';

interface PanelProps { scene: PeopleScene; line: ReactNode; onFlow(flow: PeopleFlow): void; onClose(): void }

/** When someone was last here, as far as the viewer may know. */
export function lastSeen(scene: PeopleScene, principalId: string): string {
  const seen = scene.data.presence.get(principalId);
  if (seen?.online || principalId === scene.viewer.principalId) return 'Online now';
  if (seen?.limited) return 'Offline';
  return seen?.lastSeen ? formatRelativeTime(new Date(seen.lastSeen)) : 'Never';
}

// ── Projects ──

/** Gives someone a role in a project, or takes them out; a project's only Lead leaving it is asked about first. */
function useProjectRole(scene: PeopleScene, person: PersonView, onFlow: (flow: PeopleFlow) => void): (projectId: string, to: string) => void {
  const { principalId } = person;
  const name = firstName(person);
  return (projectId, to) => {
    const before = memberIn(scene, principalId, projectId);
    if (to === (before?.roleId ?? NONE)) return;
    if (to === NONE || (before?.roleId === LEAD && leadsAlone(scene, principalId, projectId))) { onFlow({ kind: 'off-project', person, projectId, roleId: to === NONE ? null : to }); return; }
    const role = roleView(scene, to);
    if (role === undefined) return;
    const project = projectName(scene, projectId);
    const target = { projectId, principalId, roleId: to };
    void scene.run(`${projectId}|${principalId}`, `Change ${name}’s role in ${project}`, () => before ? rpcClient.projects.members.setRole(target) : rpcClient.projects.members.add(target), () => ({
      text: `${name} is ${withArticle(role.name)} in ${project}, and can ${roleDoes(role, isManager(person.accountRole))}.`,
      undo: async () => {
        // It is pressed later: a role somebody else gave meanwhile stays.
        const now = (await undone(rpcClient.projects.members.list({ projectId }))).find((member) => member.principalId === principalId);
        if (now?.roleId !== to) throw new Error(`Someone changed ${name}’s role in ${project} since. It stays as it is now.`);
        if (before === undefined) await undone(rpcClient.projects.members.remove({ projectId, principalId }));
        else if (before.source?.follows) await undone(rpcClient.projects.members.followGitHub({ projectId, principalId }));
        else await undone(rpcClient.projects.members.setRole({ projectId, principalId, roleId: before.roleId }));
        scene.reload();
      },
    }));
  };
}

/** How many projects a panel shows before the rest fold. */
const PROJECTS_SHOWN = 6;
function ProjectsGrid({ scene, person, onFlow }: { scene: PeopleScene; person: PersonView; onFlow(flow: PeopleFlow): void }) {
  const { principalId } = person;
  const { viewer, projects, data } = scene;
  const own = principalId === viewer.principalId;
  const name = firstName(person);
  const setRole = useProjectRole(scene, person, onFlow);
  const [all, setAll] = useState(false);
  const [keptOut, setKeptOut] = useState<readonly { projectId: string; by: string }[]>([]);
  const readsWhole = person.github !== undefined && (own || isManager(viewer.accountRole));
  useEffect(() => {
    if (!readsWhole) return;
    let live = true;
    void rpcClient.people.get({ principalId }).then((answer) => { if (live && answer.status === 'ok') setKeptOut(answer.value.keptOut ?? []); });
    return () => { live = false; };
  }, [principalId, readsWhole, scene.round]);
  // The order they had when the panel opened: a row doesn't move while its role changes.
  const [order] = useState(() => {
    const first = projects.filter(({ id }) => memberIn(scene, principalId, id) !== undefined || id === scene.picked).map(({ id }) => id);
    return [...first, ...projects.filter(({ id }) => !first.includes(id)).map(({ id }) => id)];
  });
  if (person.accountRole === 'owner') return <p>Lead in every project, as Owner.</p>;
  const known = [...order.filter((id) => projects.some((project) => project.id === id)), ...projects.filter(({ id }) => !order.includes(id)).map(({ id }) => id)];
  const matters = (id: string) => memberIn(scene, principalId, id) !== undefined || id === scene.picked || keptOut.some(({ projectId }) => projectId === id);
  const room = known.length <= PROJECTS_SHOWN + 2 ? known.length : PROJECTS_SHOWN;
  const shown = all ? known : known.filter((id, index) => index < room || matters(id));
  // GitHub still says who may use a project's repositories while the App is on their organization.
  const seesGitHub = person.github !== undefined && !(data.join?.organizations.some((organization) => organization.login === person.github?.organization && organization.state === 'uninstalled') ?? false);
  const followGitHub = (projectId: string) => void scene.run(`${projectId}|${principalId}`, 'Use GitHub’s role again', () => rpcClient.projects.members.followGitHub({ projectId, principalId }), ({ role }) => ({ text: role === null ? `${name} is out of ${projectName(scene, projectId)}, as on GitHub.` : `${name} is ${withArticle(role)} in ${projectName(scene, projectId)}, as on GitHub.` }));
  const source = (projectId: string, can: boolean): ReactNode => {
    if (person.github === undefined) return null;
    const member = memberIn(scene, principalId, projectId);
    const by = member ? member.source?.by ?? null : keptOut.find((entry) => entry.projectId === projectId)?.by ?? null;
    if (by !== null) return <span className="block text-caption text-muted-foreground">Set by {callOf(scene, by)}{can && seesGitHub ? <> · <button type="button" className="underline underline-offset-2" aria-label={`Use GitHub’s again in ${projectName(scene, projectId)}`} onClick={() => followGitHub(projectId)}>Use GitHub’s again</button></> : null}</span>;
    return member?.source?.follows ? <span className="block text-caption text-muted-foreground">From GitHub{seesGitHub ? '' : ', which no longer changes it'}</span> : null;
  };
  /** A bot gets a role within the viewer's own. */
  const refused = (projectId: string, roleId: string): string | null => {
    if (person.kind !== 'bot') return null;
    const role = roleView(scene, roleId);
    const mine = roleView(scene, memberIn(scene, viewer.principalId, projectId)?.roleId ?? '');
    return role ? botRoleRefusal({ accountRole: viewer.accountRole, projectRole: mine ? projectRole(mine) : null }, projectName(scene, projectId), projectRole(role)) : null;
  };
  const held = projects.flatMap(({ id }) => memberIn(scene, principalId, id) ?? []);
  const roles = data.roles.filter((role) => held.some((member) => member.roleId === role.roleId));
  const changes = projects.some(({ id }) => changesRole(scene, person, id));
  const asked = held.length ? projects.find(({ id }) => memberIn(scene, principalId, id) !== undefined)?.id : projects[0]?.id;
  return <>
    <ul className="flex flex-col divide-y divide-border">{shown.map((id) => {
      const member = memberIn(scene, principalId, id);
      const can = changesRole(scene, person, id);
      const key = `${id}|${principalId}`;
      return <li key={id} data-project={id} className="flex items-center justify-between gap-3 py-1.5"><span className="min-w-0 [overflow-wrap:anywhere]">{projectName(scene, id)}{source(id, can)}</span>
        {can ? <Choose label={`Role in ${projectName(scene, id)}`} value={member?.roleId ?? NONE} disabled={scene.busy(key)} onChange={(to) => setRole(id, to)}
          options={[{ id: NONE, label: 'Not in it' }, ...data.roles.map((role) => ({ id: role.roleId, label: role.name, disabled: refused(id, role.roleId) }))]} />
          : <span className="shrink-0">{member?.role ?? 'Not in it'}</span>}
      </li>;
    })}</ul>
    {shown.length < known.length ? <div><Button variant="ghost" size="compact" onClick={() => setAll(true)}>Show {known.length - shown.length} more, not in them</Button></div> : null}
    {roles.map((role) => <Hint key={role.roleId}>{sentence(withArticle(role.name))} can {roleDoes(role, isManager(person.accountRole))}.</Hint>)}
    {isManager(person.accountRole) && roles.some((role) => !role.fixed && !role.allowed.includes('phase.ship')) ? <Hint>{own ? 'You are' : `${name} is`} an Admin, so can also move work into Ship.</Hint> : null}
    {changes || asked === undefined ? null : <Hint>To change {own ? 'yours' : 'it'}, ask {askLead(scene, asked)}.</Hint>}
  </>;
}

// ── A person ──

/** A line of a panel's list: what it is, and at the right what it is called or what can be done with it. */
function Thing({ name, detail, children }: { name: ReactNode; detail?: ReactNode; children?: ReactNode }) {
  return <li className="flex items-baseline justify-between gap-3"><span className="min-w-0 [overflow-wrap:anywhere]">{name}{detail ? <span className="block text-caption text-muted-foreground">{detail}</span> : null}</span><span className="shrink-0 text-caption text-muted-foreground">{children}</span></li>;
}
const DRIVEN_SHOWN = 4;
function Driving({ scene, principalId, of }: { scene: PeopleScene; principalId: string; of: 'section' | 'line' }) {
  const [all, setAll] = useState(false);
  const spaces = scene.driven(principalId).filter(({ projectId }) => scene.projects.some(({ id }) => id === projectId));
  const shown = spaces.length <= DRIVEN_SHOWN + 1 || all ? spaces : spaces.slice(0, DRIVEN_SHOWN);
  return <>
    {of === 'line' ? <p className="text-caption"><Term of="driving">Driving</Term> {spaces.length ? plural(spaces.length, 'workspace') : 'no workspace'}</p> : null}
    {spaces.length ? <ul className="flex flex-col gap-1.5">{shown.map((workspace) => <Thing key={workspace.id} name={workspace.name}>{projectName(scene, workspace.projectId)}</Thing>)}</ul> : of === 'section' ? <Hint>No workspace now.</Hint> : null}
    {spaces.length > DRIVEN_SHOWN + 1 ? <div><Button variant="ghost" size="compact" aria-expanded={all} onClick={() => setAll((now) => !now)}>{all ? 'Show fewer' : `Show all ${spaces.length}`}</Button></div> : null}
  </>;
}

const used = (at: string | null): string => at === null ? 'not used yet' : `used ${formatRelativeTime(new Date(at))}`;
const since = (at: string): string => `since ${new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;

/** What someone has and is signed in on, for Owners and Admins (`people.connections`). */
function Connected({ scene, person, onFlow }: { scene: PeopleScene; person: PersonView; onFlow(flow: PeopleFlow): void }) {
  const { principalId } = person;
  const own = principalId === scene.viewer.principalId;
  const name = firstName(person);
  const [connections, setConnections] = useState<PersonConnections | null>(null);
  const [error, setError] = useState<string | null>(null);
  const chromes = useChromesOf(principalId);
  useEffect(() => {
    let live = true;
    void rpcClient.people.connections({ principalId }).then((answer) => {
      if (!live) return;
      if (answer.status === 'ok') { setConnections(answer.value); setError(null); }
      else setError(refusalOf(answer.error, `Read what ${name} is signed in on`));
    });
    return () => { live = false; };
  }, [principalId, scene.round]);
  const machines = scene.machines.filter(({ owner }) => owner === principalId);
  const plugins = connections?.pluginSignIns ?? [];
  const reason = whyRevokeCredential({ actor: scene.viewer.accountRole, target: person.accountRole, own });
  const revoke = (target: RevokeTarget) => onFlow({ kind: 'revoke', person, target, last: target.kind === 'passkey' && connections?.passkeys.length === 1 });
  const signedIn = connections === null ? [] : [
    ...connections.devices.map((device) => ({ id: device.deviceId, kind: 'device' as const, label: device.label, detail: `${device.kind === 'browser' ? 'Browser' : 'App'}, ${since(device.boundAt)}, ${used(device.lastUsed)}`, current: device.current })),
    ...connections.passkeys.map((passkey) => ({ id: passkey.credentialId, kind: 'passkey' as const, label: passkey.label, detail: `Passkey, ${since(passkey.createdAt)}, ${used(passkey.lastUsedAt)}`, current: false })),
    ...connections.mcpClients.map((client) => ({ id: client.connectionId, kind: 'mcp-client' as const, label: client.label, detail: `App, ${since(client.createdAt)}. ${client.projectIds === null ? 'The whole team' : client.projectIds.map((id) => projectName(scene, id)).join(', ')}`, current: false })),
  ];
  const makesLinks = whyAccount(scene.viewer.accountRole, 'account.owners') === null;
  return <>
    <PanelSection title={own ? 'What you have' : `What ${name} has`}>
      {machines.length + chromes.list.length + plugins.length ? <ul className="flex flex-col gap-1.5">
        {machines.map((machine) => <Thing key={machine.id} name={<button type="button" className="text-left underline underline-offset-2" onClick={() => navigateProductUrl(settingsItemUrl('machines', machine.id))}>{machine.label}</button>}>Machine{machine.state === 'offline' ? ', offline' : ''}</Thing>)}
        {chromes.list.map((chrome) => <Thing key={chrome.id} name={chrome.name}>Chrome</Thing>)}
        {plugins.map((plugin) => <Thing key={plugin.connectionId} name={plugin.label} detail="Plugin">{own ? null : <Act reason={reason} variant="ghost" size="compact" aria-label={`Sign ${name} out of ${plugin.label}…`} onClick={() => revoke({ kind: 'plugin', id: plugin.connectionId, label: plugin.label })}>Sign out…</Act>}</Thing>)}
      </ul> : <Hint>No machine, Chrome or plugin of their own.</Hint>}
      {chromes.error ? <Hint>{chromes.error}</Hint> : null}
      <Driving scene={scene} principalId={principalId} of="line" />
    </PanelSection>
    <PanelSection title="Signed in on">
      {person.passkeys === 0 && !own ? <Callout warn={makesLinks} title={`${name} has no passkey.`} actions={makesLinks ? <Button variant="tertiary" size="compact" onClick={() => onFlow({ kind: 'sign-in-link', person })}>Make a sign-in link…</Button> : undefined}>
        <span>Without one, {name} can’t sign in on a new browser. An invite doesn’t work for someone who is on the team.{makesLinks ? '' : ` ${sentence(askOwner(scene))} can make them a sign-in link.`}</span>
      </Callout> : null}
      {error ? <FlowError>{error}</FlowError> : connections === null ? <Hint>Loading…</Hint> : signedIn.length ? <ul className="flex flex-col gap-2">{signedIn.map(({ id, kind, label, detail, current }) => <Thing key={`${kind}:${id}`} name={label} detail={detail}>
        {current ? 'This browser' : <Act reason={reason} variant="ghost" size="compact" aria-label={`Revoke ${label}…`} onClick={() => revoke({ kind, id, label })}>Revoke…</Act>}
      </Thing>)}</ul> : <Hint>Not signed in anywhere.</Hint>}
      {connections !== null && signedIn.some(({ current }) => !current) ? <div><Act reason={reason} variant="tertiary" size="compact" onClick={() => onFlow({ kind: 'lost', person, connections })}>Lost a device…</Act></div> : null}
    </PanelSection>
  </>;
}

/** `team`: the team's page, which says everything about someone; the viewer's own page says only what their projects do. */
export function PersonPanel({ scene, person, team, line, onFlow, onClose }: PanelProps & { person: PersonView; team: boolean }) {
  const { viewer } = scene;
  const { principalId, accountRole, github } = person;
  const own = principalId === viewer.principalId;
  const name = firstName(person);
  const activeOwners = activePeople(scene).filter((entry) => entry.accountRole === 'owner').length;
  const changesTeamRole = team && !own && whyChangeAccountRole({ actor: viewer.accountRole, current: accountRole, next: accountRole === 'owner' ? 'admin' : accountRole }) === null && lastOwnerRefusal({ activeOwners, current: accountRole, next: 'admin' }) === null;
  const removes = team && !own && whyChangeAccountRole({ actor: viewer.accountRole, current: accountRole, next: 'removed' }) === null;
  return <SidePanel id={principalId} title={personName(person)} badge={<Pill tone={accountRole === 'member' ? 'gray' : 'blue'}>{accountRoleName(accountRole)}</Pill>} detail={<span>{[lastSeen(scene, principalId), person.email].filter(Boolean).join(' · ')}</span>} line={line} onClose={onClose}
    footer={removes ? <Button variant="ghost" size="compact" className="ml-auto text-destructive" onClick={() => onFlow({ kind: 'remove', person })}>Remove {name} from the team…</Button> : null}>
    {github ? <p className="text-body">Joined with GitHub, from <strong className="font-medium">@{github.organization}</strong>, as <span className="font-mono text-caption">{github.login}</span>.</p> : null}
    {team ? <PanelSection title="Team role">
      {changesTeamRole ? <div><Choose label="Team role" value={accountRole} onChange={(to) => { if (isAccountRole(to) && to !== accountRole) onFlow({ kind: 'team-role', person, to }); }}
        options={ACCOUNT_ROLES.map((role) => ({ id: role, label: accountRoleName(role), disabled: whyChangeAccountRole({ actor: viewer.accountRole, current: accountRole, next: role }) }))} /></div> : null}
      <p>{changesTeamRole ? null : <strong className="font-medium">{accountRoleName(accountRole)}. </strong>}{TEAM_ROLE_TEXT[accountRole]}</p>
      {own ? <Hint>Only another {accountRole === 'owner' ? 'Owner' : 'Owner or Admin'} can change yours.</Hint> : null}
    </PanelSection> : null}
    <PanelSection title={team ? 'Projects' : 'In your projects'}><ProjectsGrid scene={scene} person={person} onFlow={onFlow} /></PanelSection>
    {team ? <Connected scene={scene} person={person} onFlow={onFlow} /> : <PanelSection title={`Driving · ${scene.driven(principalId).filter(({ projectId }) => scene.projects.some(({ id }) => id === projectId)).length}`}><Driving scene={scene} principalId={principalId} of="section" /></PanelSection>}
  </SidePanel>;
}

// ── A bot ──

/** Makes someone a bot's sponsor; Undo gives it back to the sponsor it had. */
export function giveBot(scene: PeopleScene, bot: PersonView, sponsorId: string): Promise<string | null> {
  const name = personName(bot);
  const before = bot.bot?.sponsor?.principalId ?? null;
  const own = sponsorId === scene.viewer.principalId;
  const reassign = (to: string) => rpcClient.bots.reassign({ principalId: bot.principalId, sponsorId: to });
  return scene.run(bot.principalId, before === null ? `Take over ${name}` : `Give ${name} to somebody else`, () => reassign(sponsorId), () => ({
    text: `${sentence(callOf(scene, sponsorId))} ${own ? 'answer' : 'answers'} for ${name} now.${before === null ? ' It can work again.' : ''}`,
    ...(before === null ? {} : { undo: async () => {
      const now = (await undone(rpcClient.people.list({}))).find(({ principalId }) => principalId === bot.principalId);
      if (now?.bot?.sponsor?.principalId !== sponsorId) throw new Error(`Someone gave ${name} to somebody else since. It stays as it is now.`);
      await undone(reassign(before));
      scene.reload();
    } }),
  }));
}
export function blockedText(bot: PersonView): string {
  const blocked = bot.bot?.blocked;
  return blocked ? `${blocked.formerSponsor.name}, who answered for it, ${blocked.reason === 'left' ? 'left the team' : 'is no longer an Owner or Admin'}.` : 'Nobody answers for it.';
}
export function BotPanel({ scene, bot, team, line, onFlow, onClose }: PanelProps & { bot: PersonView; team: boolean }) {
  const facts = bot.bot;
  const sponsor = facts?.sponsor ?? null;
  const blocked = facts?.blocked ?? null;
  const busy = scene.busy(bot.principalId);
  const url = settingsForUrl('profile', bot.principalId);
  const sponsors = activePeople(scene).filter((person) => sponsorRefusal({ name: personName(person), kind: person.kind, accountRole: person.accountRole, status: 'active' }) === null);
  const expired = blocked !== null && Date.parse(blocked.expiresAt) <= Date.now();
  return <SidePanel id={bot.principalId} title={personName(bot)} badge={sponsor === null ? <Pill tone={team ? 'amber' : 'gray'}>Blocked</Pill> : <Pill tone="violet">Bot</Pill>} detail={<><span className="font-mono">{facts?.handle}</span>{facts?.description ? <span>{facts.description}</span> : null}</>} line={line} onClose={onClose}
    footer={team ? <Button variant="tertiary" size="compact" asChild><a data-bot-open={bot.principalId} href={url.href} onClick={(event) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); navigateProductUrl(url); }}>Open its settings</a></Button> : null}>
    {sponsor === null ? <Callout warn={team} title="Nobody answers for it." actions={team ? <Button variant="primary" size="compact" loading={busy} disabled={busy} onClick={() => void giveBot(scene, bot, scene.viewer.principalId)}>Take it over</Button> : undefined}>
      <span>{blockedText(bot)} {blocked === null ? 'Its sign-ins are refused, so it can’t work.' : expired ? 'Its sign-ins expired. Take it over and make new ones.' : `Its sign-ins are refused, so it can’t work. They expire on ${new Date(blocked.expiresAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} unless someone takes it over.`}</span>
    </Callout> : null}
    <PanelSection title={team ? 'Projects' : 'In your projects'}><ProjectsGrid scene={scene} person={bot} onFlow={onFlow} /></PanelSection>
    <PanelSection title="Sponsor">
      {team ? <div><Choose label="Sponsor" value={sponsor?.principalId ?? NONE} disabled={busy} onChange={(to) => { if (to !== NONE && to !== sponsor?.principalId) void giveBot(scene, bot, to); }}
        options={[...(sponsor === null ? [{ id: NONE, label: 'Nobody' }] : []), ...sponsors.map((person) => choiceOf(scene, person))]} /></div>
        : <p>{sponsor === null ? 'Nobody' : personOf(scene, sponsor.principalId) ? sentence(callOf(scene, sponsor.principalId)) : sponsor.name}</p>}
      <Hint>Answers for what the bot does, and approves its scripts. A sponsor is an Owner or an Admin.</Hint>
    </PanelSection>
  </SidePanel>;
}

// ── An invite ──

export function InvitePanel({ scene, invite, line, onFlow, onClose }: PanelProps & { invite: TeamInvite }) {
  const { accountRole, email, expiresAt } = invite;
  const days = daysLeft(expiresAt);
  const late = days <= 1;
  const reason = whyAccount(scene.viewer.accountRole, accountRole === 'owner' ? 'account.owners' : 'account.team');
  const roles = invite.projects.flatMap(({ projectId, roleId }) => { const role = roleView(scene, roleId); return role ? [{ project: projectName(scene, projectId), role }] : []; });
  const again = <Act reason={reason} variant={late ? 'primary' : 'tertiary'} size="compact" onClick={() => onFlow({ kind: 'new-link', invite })}>Make a new link…</Act>;
  return <SidePanel id={invite.inviteId} title={email} badge={<Pill>{accountRoleName(accountRole)}</Pill>} detail={<span>{inviteEnds(expiresAt)} · invited by {callOf(scene, invite.createdBy)}</span>} line={line} onClose={onClose}
    footer={<>{late ? null : again}<Act reason={reason} variant="ghost" size="compact" className="ml-auto text-destructive" onClick={() => onFlow({ kind: 'cancel-invite', invite })}>Cancel invite…</Act></>}>
    {late ? <Callout warn title={days < 0 ? 'This invite has expired.' : days === 0 ? 'This invite expires today.' : 'This invite expires tomorrow.'} actions={again}><span>A new link works for 7 days, and stops the old one.</span></Callout> : null}
    <PanelSection title="What they will be able to do">
      <p>{inviteSays(accountRole, roles)}</p>
      {roles.length ? <Summary rows={roles.map(({ project, role }) => [project, role.name])} /> : null}
    </PanelSection>
    <Hint>The link shows once, when you make it. If they lost it, make a new one. To change a role, cancel this invite and send another.</Hint>
  </SidePanel>;
}
