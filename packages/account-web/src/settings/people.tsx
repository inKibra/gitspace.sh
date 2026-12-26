// Settings › People & roles, for Owners and Admins, and You › People in your projects, for everyone: people, bots and invites
// in one list, with what someone who left still leaves to sort out. `?tab=` shows who can join and what roles can do. What
// waits for the viewer here, and who joined or left with GitHub, stands over the list. Everything about one row is in its
// panel (`people-panel.tsx`, `people-left.tsx`) and is changed in a dialog (`people-dialogs.tsx`).
import { Button, TabsSubtle, TabsSubtleItem } from '@gitspace/ui';
import { FolderPlus, Plus } from '@untitledui/icons';
import { useState, type ReactNode } from 'react';
import type { LeftBehind, TeamNews } from '@gitspace/protocol/people-contract';
import type { PersonView, TeamInvite } from '@gitspace/protocol/rpc-contract';
import { accountRoleName, whyAccount } from '@gitspace/protocol/teams';
import { EmptyState, StatusDot } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { formatRelativeTime } from '../relative-time.js';
import { NEW_BOT_PARAM, SETTINGS_ITEM_PARAM, SETTINGS_TAB_PARAM, navigateProductUrl } from '../routes.js';
import { rpcClient } from '../rpc-client.js';
import type { SettingsPageProps } from './props.js';
import { useAccountDirectorySnapshot, useViewer, type Viewer } from '../SynchronizationProvider.js';
import { SettingsCanvas, useAddressParam, useChangeLine, useSettingsProject, type SettingsHeading } from './frame.js';
import { ItemList, ListBar, ListFilter, useOpenItem, type ListColumn, type ListItem } from './list.js';
import { PeopleDialog, type PeopleFlow } from './people-dialogs.js';
import { InstallAgain, JoinTab, cameFrom } from './people-join.js';
import { LeftPanel, PausedActions, leftCount, leftWords } from './people-left.js';
import { BotPanel, InvitePanel, PersonPanel, blockedText, giveBot, lastSeen } from './people-panel.js';
import { RolesTab } from './people-roles.js';
import { askLead, askTeam, callOf, managesMembers, memberIn, ownersText, personOf, projectName, roleView, usePeopleData, usePeopleScene, type PeopleScene } from './people-scene.js';
import { LEAD, daysLeft, inviteEnds, joined, sentence } from './people-words.js';
import { JoinProjectDialog, firstName, personName, type InviteProject } from './team-flows.js';
import { FlowError, Hint, Note, Row, Rows, refusalOf } from './team-kit.js';
import { TeamName } from './team-name.js';

type Subject = { kind: 'person' | 'bot'; person: PersonView } | { kind: 'invite'; invite: TeamInvite } | { kind: 'left'; left: LeftBehind };
interface PeopleItem extends ListItem { subject: Subject; teamRole: string; held: readonly string[]; seen: string; needs: boolean; words: string; inProject(projectId: string): boolean }

type Tab = 'people' | 'join' | 'roles';
const TAB_LABEL: Readonly<Record<Tab, string>> = { people: 'People', join: 'Who can join', roles: 'What roles can do' };
/** The tab an address names; the former page had its invites and allowed domains on `invites`. */
function tabOf(named: string | null, tabs: readonly Tab[]): Tab {
  const wanted = named === 'invites' ? 'join' : named;
  return tabs.find((tab) => tab === wanted) ?? 'people';
}

/** The project roles a row shows, a line each: the picked project's, or all the viewer sees, leading first. */
function rolesHeld(scene: PeopleScene, projects: readonly { projectId: string; roleId: string }[]): string[] {
  const { picked } = scene;
  const shown = projects.filter(({ projectId }) => scene.projects.some(({ id }) => id === projectId) && (picked === null || projectId === picked));
  if (!shown.length) return ['No project yet'];
  const nameOf = (roleId: string) => roleView(scene, roleId)?.name ?? roleId;
  if (picked !== null) return shown.map(({ roleId }) => nameOf(roleId));
  const lines = shown.toSorted((left, right) => Number(right.roleId === LEAD) - Number(left.roleId === LEAD)).map(({ projectId, roleId }) => `${nameOf(roleId)} in ${projectName(scene, projectId)}`);
  return lines.length > 2 ? [lines[0] ?? '', `and ${lines.length - 1} more`] : lines;
}

function itemsOf(scene: PeopleScene, team: boolean): PeopleItem[] {
  const { viewer, projects, picked, data } = scene;
  const ownerHolds = [picked === null ? 'Lead in every project' : 'Lead, as Owner'];
  const wordsOf = (parts: readonly (string | null | undefined)[]) => parts.filter(Boolean).join(' ').toLowerCase();
  const here = data.people.filter((person) => person.status === 'active' && (team || projects.some(({ id }) => memberIn(scene, person.principalId, id) !== undefined)));
  const present = here.map((person): PeopleItem => {
    const { principalId, kind, email, bot, github, accountRole } = person;
    const own = principalId === viewer.principalId;
    const roles = projects.flatMap(({ id }) => { const member = memberIn(scene, principalId, id); return member ? [{ projectId: id, roleId: member.roleId }] : []; });
    const sponsor = bot?.sponsor ?? null;
    const detail = kind === 'bot' ? [bot?.description, sponsor === null ? 'nobody answers for it' : `sponsored by ${sponsor.principalId === viewer.principalId ? 'you' : sponsor.name}`].filter(Boolean).join(' · ')
      : github ? `${own ? 'You · ' : ''}With GitHub, from @${github.organization}` : `${own ? 'You · ' : ''}${email ?? 'No email'}`;
    return {
      id: principalId, name: personName(person), detail, subject: { kind, person }, teamRole: accountRoleName(accountRole), held: accountRole === 'owner' ? ownerHolds : rolesHeld(scene, roles),
      seen: kind === 'bot' ? sponsor === null ? 'Blocked' : 'Bot' : lastSeen(scene, principalId), needs: team && kind === 'bot' && sponsor === null,
      words: wordsOf([personName(person), email, detail, bot?.handle, accountRoleName(accountRole), ...rolesHeld({ ...scene, picked: null }, roles), ...roles.map(({ projectId }) => projectName(scene, projectId))]), inProject: (id) => memberIn(scene, principalId, id) !== undefined,
    };
  });
  const invited = data.invites.filter(({ status }) => status === 'pending' || status === 'expired').map((invite): PeopleItem => {
    const roles = rolesHeld(scene, invite.projects);
    return {
      id: invite.inviteId, name: invite.email, detail: `Invited by ${callOf(scene, invite.createdBy)}`, subject: { kind: 'invite', invite }, teamRole: accountRoleName(invite.accountRole), held: invite.accountRole === 'owner' ? ownerHolds : roles,
      seen: inviteEnds(invite.expiresAt), needs: daysLeft(invite.expiresAt) <= 1, words: wordsOf([invite.email, 'invited', ...roles]), inProject: (id) => invite.accountRole === 'owner' || invite.projects.some(({ projectId }) => projectId === id),
    };
  });
  const gone = data.left.map((left): PeopleItem => {
    const needs = leftCount(left) + left.withoutLead.length + left.unfinished.length > 0;
    return { id: `left-${left.principalId}`, name: left.name, detail: left.email ?? 'No email', subject: { kind: 'left', left }, teamRole: '', held: ['None'], seen: needs ? 'To sort out' : 'Removed', needs, words: wordsOf([left.name, left.email, 'removed left']), inProject: () => false };
  });
  return [...present, ...invited, ...gone];
}

// ── What waits for the viewer ──

/** `projectIds`: the projects it is about; null for none in particular. */
interface Need { id: string; projectIds: readonly string[] | null; title: string; text: string; actions: ReactNode }
function needsOf(scene: PeopleScene, team: boolean, onFlow: (flow: PeopleFlow) => void): Need[] {
  const { data } = scene;
  // What someone who left the team left is one row, below: here are those of people who left just one project.
  const listed = new Set(data.left.flatMap(({ automations }) => automations.map(({ automationId }) => automationId)));
  const paused = data.paused.filter(({ id }) => !listed.has(id)).map((automation): Need => {
    const by = automation.pausedFor?.name.split(' ')[0] ?? 'someone';
    return { id: `paused-${automation.id}`, projectIds: [automation.projectId], title: `${automation.name} is paused`, text: `Paused when ${by} left.`,
      actions: <PausedActions scene={scene} onFlow={onFlow} paused={{ projectId: automation.projectId, project: projectName(scene, automation.projectId), automationId: automation.id, revision: automation.revision, name: automation.name, by }} /> };
  });
  if (!team) return paused;
  const { viewer } = scene;
  const unseen = (data.join?.organizations ?? []).filter(({ state, kept, joined: count }) => state === 'uninstalled' && !kept && count > 0).map(({ organizationId, login }): Need => {
    const names = cameFrom(scene, login).map(firstName);
    return { id: `unseen-${organizationId}`, projectIds: null, title: `GitSpace can’t see who leaves @${login}`, text: `Its GitHub App was uninstalled there. ${names.length ? `${joined(names)} joined from it, and ${names.length === 1 ? 'stays' : 'stay'} until you remove them.` : 'Who joined from it stays until you remove them.'}`, actions: <>
      <Button variant="ghost" size="compact" aria-label={`Leave @${login} as it is`} disabled={scene.busy(`keep:${organizationId}`)} onClick={() => void scene.run(`keep:${organizationId}`, 'Leave it', () => rpcClient.team.join.keepPeople({ organizationId }), () => ({ text: `People from @${login} stay, until somebody removes them.` }))}>Leave it</Button>
      <InstallAgain scene={scene} login={login} />
    </> };
  });
  const late = data.invites.filter((invite) => (invite.status === 'pending' || invite.status === 'expired') && daysLeft(invite.expiresAt) <= 1).map((invite): Need => {
    const days = daysLeft(invite.expiresAt);
    const changes = whyAccount(viewer.accountRole, invite.accountRole === 'owner' ? 'account.owners' : 'account.team') === null;
    return { id: `late-${invite.inviteId}`, projectIds: invite.projects.length ? invite.projects.map(({ projectId }) => projectId) : null, title: `${invite.email} hasn’t joined yet`, text: `The invite ${days < 0 ? 'has expired' : days === 0 ? 'expires today' : 'expires tomorrow'}. A new link works for 7 days.`, actions: changes ? <>
      <Button variant="ghost" size="compact" aria-label={`Cancel the invite for ${invite.email}…`} onClick={() => onFlow({ kind: 'cancel-invite', invite })}>Cancel it…</Button>
      <Button variant="tertiary" size="compact" aria-label={`Make a new link for ${invite.email}…`} onClick={() => onFlow({ kind: 'new-link', invite })}>Make a new link…</Button>
    </> : null };
  });
  const left = data.left.filter((entry) => leftCount(entry) > 0).map((entry): Need => ({ id: `left-${entry.principalId}`, projectIds: null, title: `Sort out what ${entry.name.split(' ')[0]} left`, text: `${sentence(leftWords(entry))}. ${entry.name.split(' ')[0]} can’t reach any of it.`,
    actions: <Button variant="tertiary" size="compact" aria-label={`Sort out what ${entry.name} left`} onClick={() => scene.openItem(`left-${entry.principalId}`)}>Sort it out</Button> }));
  const leadless = data.left.flatMap(({ principalId, withoutLead }) => withoutLead.map((project): Need => ({ id: `lead-${project.projectId}`, projectIds: [project.projectId], title: `${project.project} has no Lead`, text: `Until you choose one, only ${ownersText(scene)} can run it.`,
    actions: <Button variant="tertiary" size="compact" aria-label={`Choose a Lead for ${project.project}…`} onClick={() => onFlow({ kind: 'pick-lead', principalId, project })}>Choose a Lead…</Button> })));
  const blocked = data.people.filter((person) => person.kind === 'bot' && person.status === 'active' && person.bot?.sponsor === null).map((bot): Need => ({ id: `bot-${bot.principalId}`, projectIds: null, title: `${personName(bot)} is blocked`, text: `${blockedText(bot)} It can’t work until someone answers for it.`,
    actions: <Button variant="tertiary" size="compact" aria-label={`Take over ${personName(bot)}`} loading={scene.busy(bot.principalId)} disabled={scene.busy(bot.principalId)} onClick={() => void giveBot(scene, bot, viewer.principalId)}>Take it over</Button> }));
  return [...paused, ...unseen, ...late, ...left, ...leadless, ...blocked];
}
/** What waits, over the list. `onShowAll`: shows what waits in projects that aren't picked. */
function NeedsBand({ scene, needs, onShowAll }: { scene: PeopleScene; needs: readonly Need[]; onShowAll(): void }) {
  const here = needs.filter(({ projectIds }) => scene.picked === null || projectIds === null || projectIds.includes(scene.picked));
  const more = needs.length - here.length;
  if (!needs.length) return null;
  return <section aria-label="Needs you" className="mb-6 flex flex-col gap-3 rounded-xl bg-[color-mix(in_oklab,var(--warning)_10%,transparent)] px-4 py-3.5 shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--warning)_45%,transparent)]">
    {here.length ? <><h2 className="text-body font-semibold text-foreground">Needs you · {here.length}</h2>
      <ul className="flex flex-col gap-3">{here.map((need) => {
        const about = (need.projectIds ?? []).map((id) => projectName(scene, id));
        return <li key={need.id} className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <div className="flex min-w-0 grow basis-64 flex-col gap-0.5 text-caption text-muted-foreground [overflow-wrap:anywhere]">
            <span data-need={need.id} className="text-body font-medium text-foreground">{need.title}</span>
            {about.length > 0 && about.length < 3 && !about.every((name) => need.title.includes(name)) ? <span>{joined(about)}</span> : null}
            <span>{need.text}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">{need.actions}</div>
        </li>;
      })}</ul></> : null}
    {more ? <Hint>{more} {here.length ? 'more ' : ''}{more === 1 ? 'needs' : 'need'} you in other projects · <button type="button" className="underline underline-offset-2" onClick={onShowAll}>Show</button></Hint> : null}
  </section>;
}

/** What GitHub did to someone, in a sentence, and what goes with it. */
function newsText({ kind, name, organization, projects }: TeamNews): { text: string; more: string } {
  const places = joined(projects.map(({ project }) => project));
  switch (kind) {
    case 'joined': return { text: `${name} joined with GitHub, from @${organization}`, more: joined(projects.map(({ role, project }) => `${role} in ${project}`)) };
    case 'left': return { text: `${name} left @${organization} on GitHub, and is off the team`, more: '' };
    case 'stays': return { text: `${name} left @${organization} on GitHub`, more: 'Still on the team: only an Owner removes an Owner' };
    case 'lost': return { text: `${name} is out of ${places}`, more: `GitHub doesn’t let them use ${projects.length === 1 ? 'its' : 'their'} repositories any more` };
    case 'gained': return { text: `${name} is in ${places}`, more: joined(projects.map(({ role }) => `${role}, as on GitHub`)) };
  }
}
function NewsBand({ scene, openId }: { scene: PeopleScene; openId: string | null }) {
  const { news } = scene.data;
  if (!news.length) return null;
  return <section aria-label="New" className="mb-6 flex flex-col gap-2"><h2 className="text-body font-medium text-foreground">New · {news.length}</h2>
    <Rows label="New">{news.map((entry, index) => {
      const { text, more } = newsText(entry);
      return <Row key={entry.id} index={index} title={<span data-news={entry.id}>{text}</span>} description={[more, formatRelativeTime(new Date(entry.at))].filter(Boolean).join(' · ')}>
        {personOf(scene, entry.principalId)?.status === 'active' && openId !== entry.principalId ? <Button variant="ghost" size="compact" aria-label={`Open ${entry.name}`} onClick={() => scene.openItem(entry.principalId)}>Open</Button> : null}
        <Button variant="tertiary" size="compact" aria-label={`Got it: ${text}`} disabled={scene.busy(`news:${entry.id}`)} onClick={() => void scene.run(`news:${entry.id}`, 'Clear it', () => rpcClient.people.clearNews({ ids: [entry.id] }), () => ({ text: 'It is off the list.' }))}>Got it</Button>
      </Row>;
    })}</Rows>
  </section>;
}

// ── The page ──

type PageProps = Pick<SettingsPageProps, 'projects' | 'devices' | 'machines'> & { heading: SettingsHeading };
/** `whose`: Team › People & roles (`team`) or You › People in your projects (`yours`). */
export function PeopleSettings({ whose, ...props }: PageProps & { whose: 'yours' | 'team' }) {
  const viewer = useViewer();
  if (viewer === null) return <SettingsCanvas {...props.heading}><Note>Loading people…</Note></SettingsCanvas>;
  return <PeoplePage key={viewer.principalId} viewer={viewer} team={whose === 'team'} {...props} />;
}

function PeoplePage({ viewer, team, heading, projects, devices, machines }: PageProps & { viewer: Viewer; team: boolean }) {
  const directory = useAccountDirectorySnapshot().value;
  // An Admin picks a project they aren't in to join it.
  const outside = team ? (directory?.joinable ?? []).map(({ projectId, name, memberCount }) => ({ id: projectId, name, memberCount })) : [];
  const { project, pick, picker } = useSettingsProject([...projects, ...outside]);
  const { item: openId, open, close } = useOpenItem();
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const read = usePeopleData({ viewer, projects, team });
  const shared = usePeopleScene({
    viewer, projects, machines, view: devices?.find((device) => device.current), picked: project, round: read.round, reload: read.reload, said, failed,
    openItem: (id) => { if (id !== openId) open(id); },
  });
  const [flow, setFlow] = useState<PeopleFlow | null>(() => {
    const bot = team && whyAccount(viewer.accountRole, 'account.bots') === null ? new URLSearchParams(window.location.search).get(NEW_BOT_PARAM) : null;
    return bot === null ? null : { kind: 'create-bot', name: bot };
  });
  const [filter, setFilter] = useState('');
  const tabs: readonly Tab[] = team ? ['people', 'join', 'roles'] : ['people', 'roles'];
  const tab = tabOf(useAddressParam(SETTINGS_TAB_PARAM), tabs);
  const showTab = (next: Tab) => {
    const url = new URL(window.location.href);
    url.searchParams.delete(SETTINGS_ITEM_PARAM);
    if (next === 'people') url.searchParams.delete(SETTINGS_TAB_PARAM);
    else url.searchParams.set(SETTINGS_TAB_PARAM, next);
    navigateProductUrl(url, 'replace');
  };
  const closeFlow = () => {
    setFlow(null);
    const url = new URL(window.location.href);
    if (!url.searchParams.has(NEW_BOT_PARAM)) return;
    url.searchParams.delete(NEW_BOT_PARAM);
    navigateProductUrl(url, 'replace');
  };
  const tabLinks = <TabsSubtle size="compact" aria-label="View" selectedIndex={tabs.indexOf(tab)} onSelect={(index) => showTab(tabs[index] ?? 'people')}>{tabs.map((id, index) => <TabsSubtleItem key={id} index={index} label={TAB_LABEL[id]} />)}</TabsSubtle>;
  const { data } = read;
  if (data === null) return <SettingsCanvas {...heading} picker={picker} line={line}>{read.error ? <FlowError>{read.error}</FlowError> : <Note>Loading people…</Note>}</SettingsCanvas>;
  const joinable = outside.find(({ id }) => id === project);

  const scene: PeopleScene = { ...shared, data };
  const items = itemsOf(scene, team);
  const found = items.filter((entry) => (project === null || entry.inProject(project)) && entry.words.includes(filter.trim().toLowerCase())).sort((left, right) => left.name.localeCompare(right.name));
  const groups = [
    { title: 'Left the team', items: found.filter(({ subject, needs }) => subject.kind === 'left' && needs) }, { title: 'People', items: found.filter(({ subject }) => subject.kind === 'person') },
    { title: 'Invites waiting', items: found.filter(({ subject }) => subject.kind === 'invite') }, { title: 'Bots', items: found.filter(({ subject }) => subject.kind === 'bot') },
    { title: 'Removed', items: found.filter(({ subject, needs }) => subject.kind === 'left' && !needs) },
  ];
  const columns: ListColumn<PeopleItem>[] = [
    ...(team ? [{ id: 'team-role', label: 'Team role', width: 96, cell: (entry: PeopleItem) => entry.teamRole, by: (entry: PeopleItem) => entry.teamRole }] : []),
    { id: 'projects', label: project === null ? 'Projects' : 'Role here', width: 208, cell: ({ held }) => held.map((text) => <div key={text} className="truncate">{text}</div>), by: ({ held }) => held.join(' ') },
    { id: 'seen', label: 'Last seen', width: 136, stays: true, cell: ({ seen, needs }) => needs ? <span className="inline-flex items-center gap-1.5"><StatusDot color="orange" />{seen}</span> : seen, by: ({ seen }) => seen },
  ];
  const at = items.find(({ id }) => id === openId);
  const led = projects.filter(({ id }) => managesMembers(scene, id));
  const actions = tab === 'roles' ? team ? <Button variant="primary" leadingIcon={glyph(Plus)} onClick={() => setFlow({ kind: 'role', role: null })}>New role…</Button> : null
    : team ? <><Button variant="secondary" onClick={() => setFlow({ kind: 'create-bot', name: '' })}>Create a bot…</Button><Button variant="primary" leadingIcon={glyph(Plus)} onClick={() => setFlow({ kind: 'invite', email: '' })}>Invite someone…</Button></>
    : led.length ? <Button variant="primary" leadingIcon={glyph(Plus)} onClick={() => setFlow({ kind: 'add-member', projectId: led.some(({ id }) => id === project) ? project : null })}>Add someone to a project…</Button> : null;
  const asked = project ?? projects[0]?.id;
  const ledHere = project === null ? led.length > 0 : led.some(({ id }) => id === project);
  const panelProps = { scene, line, onFlow: setFlow, onClose: close };
  return <SettingsCanvas {...heading} kicker={team ? <>{heading.kicker}<TeamName viewer={viewer} line={{ said, failed }} /></> : heading.kicker} picker={tab === 'people' ? picker : undefined} line={line} actions={actions} panel={at && tab === 'people' ? <Panel key={at.id} subject={at.subject} team={team} {...panelProps} /> : null}>
    {tab === 'people' ? <NeedsBand scene={scene} needs={needsOf(scene, team, setFlow)} onShowAll={() => pick(null)} /> : null}
    {tab !== 'roles' ? <NewsBand scene={{ ...scene, openItem: (id) => { if (tab !== 'people') showTab('people'); scene.openItem(id); } }} openId={openId} /> : null}
    {read.problems.map((problem) => <FlowError key={problem}>{problem}</FlowError>)}
    {tab === 'people' ? <>
      <ListBar>{tabLinks}<ListFilter rows={items.length} value={filter} onChange={setFilter} label="Filter people" /></ListBar>
      {joinable ? <OutsideProject project={joinable} onRefused={failed} onJoined={() => { said(`You are a Lead in ${joinable.name}.`); read.reload(); }} />
        : found.length ? <ItemList label="People" columns={columns} groups={groups} openId={openId} onOpen={open} />
        : filter.trim() ? <EmptyState title={`Nobody matches “${filter.trim()}”`} action={<Button variant="tertiary" size="compact" onClick={() => setFilter('')}>Clear filter</Button>} />
        : <EmptyState title={projects.length ? 'Nobody is in this project yet.' : 'You are in no project yet.'} description={projects.length ? 'Owners are Lead in every project.' : 'A project’s Lead adds you to it.'} action={actions ?? undefined} />}
      {team || asked === undefined ? null : <div className="mt-4"><Note>{ledHere ? `Someone who isn’t on the team yet needs an invite. Ask ${askTeam(scene)}.` : `To add someone or change a role, ask ${askLead(scene, asked)}.`}</Note></div>}
    </> : <><ListBar>{tabLinks}</ListBar>{tab === 'join' ? <JoinTab scene={scene} onFlow={setFlow} /> : <RolesTab scene={scene} team={team} onFlow={setFlow} />}</>}
    {flow ? <PeopleDialog key={flow.kind} scene={scene} flow={flow} onFlow={setFlow} onClose={closeFlow} /> : null}
  </SettingsCanvas>;
}

function Panel({ subject, team, ...panel }: { subject: Subject; team: boolean; scene: PeopleScene; line: ReactNode; onFlow(flow: PeopleFlow): void; onClose(): void }) {
  switch (subject.kind) {
    case 'person': return <PersonPanel {...panel} person={subject.person} team={team} />;
    case 'bot': return <BotPanel {...panel} bot={subject.person} team={team} />;
    case 'invite': return <InvitePanel {...panel} invite={subject.invite} />;
    case 'left': return <LeftPanel {...panel} left={subject.left} />;
  }
}

/** A project an Admin isn't in, picked at the top: how many are in it, and Join project. */
function OutsideProject({ project, onRefused, onJoined }: { project: InviteProject & { memberCount: number }; onRefused(text: string): void; onJoined(): void }) {
  const [joining, setJoining] = useState(false);
  return <>
    <EmptyState title={`You’re not in ${project.name}`} description={`${project.memberCount} ${project.memberCount === 1 ? 'person is' : 'people are'} in it. As an Admin you see only the projects you’re in, and can join any of them as Lead.`}
      action={<Button variant="primary" leadingIcon={glyph(FolderPlus)} onClick={() => setJoining(true)}>Join project…</Button>} />
    {joining ? <JoinProjectDialog project={project} onClose={() => setJoining(false)} onJoined={onJoined} onJoin={async () => {
      const answer = await rpcClient.projects.members.join({ projectId: project.id });
      if (answer.status === 'ok') return null;
      const refusal = refusalOf(answer.error, `Join ${project.name}`);
      onRefused(refusal);
      return refusal;
    }} /> : null}
  </>;
}
