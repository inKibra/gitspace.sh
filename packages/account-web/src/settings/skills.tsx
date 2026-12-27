// Settings › Skills: instructions agents find when a task calls for them, GitSpace's own and those people write. You ›
// Skills lists the viewer's own list, and for a Member the team's skills that are on in their projects too, one row a
// skill; Team › Skills, for Owners and Admins, lists the team's. A person's own reach only their work, and win over the
// team's of the same name. Leads turn a team skill on and off for their project; its text is Owners' and Admins'.
import type { LibrarySkill, SkillListScope } from '@gitspace/protocol/skills-contract';
import { whyAccount } from '@gitspace/protocol/teams';
import { Button, DropdownContent, DropdownMenu, DropdownTrigger, MenuItem, Switch } from '@gitspace/ui';
import { ChevronDown, Plus } from '@untitledui/icons';
import { useEffect, useState, type ReactNode } from 'react';
import { EmptyState } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { navigateProductUrl, SETTINGS_ITEM_PARAM, settingsForUrl } from '../routes.js';
import { rpcClient } from '../rpc-client.js';
import type { SettingsPageProps } from './props.js';
import { dateText, valueOf } from './page-parts.js';
import { useDifference } from './difference.js';
import { SettingsCanvas, useChangeLine, useSettingsProject, type SettingsHeading } from './frame.js';
import { ItemList, ListBar, ListFilter, ListTabs, PanelSection, SidePanel, useOpenItem, type ListColumn, type ListItem } from './list.js';
import { OffEverywhere, OnIn, onInText, PLACE_LABEL, placeOf, placeSaid, switchesOf, type Place } from './on-in.js';
import { ScopeBadge } from './scope.js';
import { placedIn, skillOn, skillPlace, useSkills, type SkillData } from './skill-data.js';
import { DeleteSkillDialog, WriteSkillDialog, type WriteSkill } from './skill-flows.js';
import { FlowError, Hint, Pill, refusalOf } from './team-kit.js';
import { TurnOnDialog, useLedProjects } from './turn-on.js';

/** What GitSpace's own skills do, for a person; the description in the list's data is what agents read. */
const BUILT_IN: Readonly<Record<string, string>> = {
  'space-goal': 'Keeps a workspace’s goal, and what it has proved so far.',
  'space-chain': 'Knows which workspaces build on each other.',
  'live-pages': 'Checks something regularly and shows it on a page.',
  'space-review': 'Reads your comments on files and changes, and answers them.',
  'space-artifacts': 'Saves files and proof so people can open them later.',
  'phase-journal': 'Writes down what was decided and why, phase by phase.',
  'review-guide-narrator': 'Writes a guided tour of a change for whoever reviews it.',
  'workspace-services': 'Runs a workspace’s apps and servers.',
  'workspace-lifecycle': 'Sets up workspaces, and submits a script when a job needs a secret.',
  'integration-code-mode': 'Combines the tools of your plugins in one step.',
  'working-with-workspaces': 'Splits work into workspaces, and hands each what it needs to know.',
  'workspace-merge': 'Gets a workspace’s own pull requests merged, and says what is missing.',
  'gitspace-ui': 'Draws tables, charts and diagrams in replies.',
};

interface NamedProject { id: string; name: string }
/** One skill by name: the viewer's own of that name (`mine`), the team's (`team`), and the one the row is about (`main`).
 * `on`: the viewer's projects either is on in. */
interface SkillItem extends ListItem { mine: LibrarySkill | null; team: LibrarySkill | null; main: LibrarySkill; on: ReadonlySet<string>; where: string }
type Scope = 'all' | 'yours' | 'team';
const SCOPE_LABEL: Readonly<Record<Scope, string>> = { all: 'All', yours: 'Yours', team: 'Team' };
type Open = { write: WriteSkill } | { delete: SkillListScope; skill: LibrarySkill } | 'turn-on' | null;
const listed = new Intl.ListFormat('en');
const isMine = ({ mine }: SkillItem): boolean => mine !== null && (mine.source === 'user' || mine.enabled);

/** `whose`: You › Skills (`yours`) or Team › Skills (`team`). */
export function SkillsSettings({ whose, heading, projects, machineViewer, machinePeople }: Pick<SettingsPageProps, 'projects' | 'machineViewer' | 'machinePeople'> & { whose: 'yours' | 'team'; heading: SettingsHeading }) {
  // Owners and Admins write the team's skills (`account.connections`).
  const manager = machineViewer === null || whyAccount(machineViewer.accountRole, 'account.connections') === null;
  const led = useLedProjects(projects, machineViewer?.accountRole ?? null);
  const { project, pick, picker } = useSettingsProject(projects);
  const { item: openId, open, close } = useOpenItem();
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const data = useSkills({ said, failed });
  const { button, answer } = useDifference(heading.learnMore);
  const [picked, setPicked] = useState<Scope>('all');
  const [filter, setFilter] = useState('');
  const [flow, setFlow] = useState<Open>(null);
  const shut = () => setFlow(null);

  const onNow = (skill: LibrarySkill | null): ReadonlySet<string> => skill === null || !skill.enabled ? new Set() : skillOn(skill, projects);
  const teamSkills = data.lists?.team ?? [];
  const mineSkills = data.lists?.personal ?? [];
  const itemOf = (mine: LibrarySkill | null, team: LibrarySkill | null): SkillItem[] => {
    const main = mine?.source === 'user' ? mine : team ?? mine;
    if (main === null) return [];
    const [own, shared] = [onNow(mine), onNow(team)];
    const on = new Set([...own, ...shared]);
    const where = whose === 'team' || !manager ? onInText(projects, on) : own.size ? onInText(projects, own) : shared.size ? 'From the team' : 'Off';
    return [{ id: main.id, name: main.id, mine, team, main, on, where, detail: main.source === 'gitspace' ? BUILT_IN[main.id] ?? main.description : main.description }];
  };
  const items = whose === 'team' ? teamSkills.flatMap((skill) => itemOf(null, skill))
    : [...new Set([...mineSkills, ...(manager ? [] : teamSkills)].map(({ id }) => id))].flatMap((id) => {
      const mine = mineSkills.find((skill) => skill.id === id) ?? null, team = teamSkills.find((skill) => skill.id === id) ?? null;
      // What the team has off is no news to a Member, unless it is open in front of them.
      return mine === null && team !== null && onNow(team).size === 0 && id !== openId ? [] : itemOf(mine, team);
    });
  const asked = filter.trim().toLowerCase();
  const found = items.filter((item) => `${item.name} ${item.main.description} ${String(item.detail)} ${item.where} ${projects.filter(({ id }) => item.on.has(id)).map(({ name }) => name).join(' ')}`.toLowerCase().includes(asked));
  const scopes: readonly Scope[] = whose === 'team' || manager ? [] : ['all', 'yours', 'team'];
  const scope = scopes.includes(picked) ? picked : 'all';
  const inScope = (which: Scope) => (item: SkillItem) => which === 'all' || (which === 'yours' ? isMine(item) : onNow(item.team).size > 0);
  // Under Yours or Team a skill counts for a project only where that list turns it on.
  const here = (which: Scope) => (item: SkillItem) => project === null || item.id === openId || (which === 'yours' ? onNow(item.mine) : which === 'team' ? onNow(item.team) : item.on).has(project);
  const sorted = found.filter(inScope(scope)).sort((left, right) => left.name.localeCompare(right.name));
  const shown = sorted.filter(here(scope));
  const off = sorted.filter((item) => !here(scope)(item) && (whose === 'team' || isMine(item)));
  const wroteIt = ({ mine }: SkillItem) => mine?.source === 'user', teamWrote = (item: SkillItem) => !wroteIt(item) && item.main.source === 'user';
  const projectName = (id: string) => projects.find((entry) => entry.id === id)?.name ?? id;
  const groups = [{ title: 'Written by you', items: shown.filter(wroteIt) }, { title: 'Written by the team', items: shown.filter(teamWrote) }, { title: 'Built into GitSpace', items: shown.filter((item) => item.main.source === 'gitspace') },
    ...(project === null ? [] : [{ title: `Off in ${projectName(project)}`, items: off }])];
  const columns: ListColumn<SkillItem>[] = [{ id: 'on', label: 'On in', width: 180, stays: true, cell: ({ where }) => where, by: ({ where }) => where }];

  const teamOff = (projectId: string) => teamSkills.filter((skill) => skill.enabled && !skillOn(skill, projects).has(projectId));
  const lead = manager ? undefined : led.find(({ id }) => id === project) ?? led[0];
  const leadOff = lead === undefined ? 0 : teamOff(lead.id).length;
  const write = (list: SkillListScope) => setFlow({ write: { mode: 'new', list } });
  const add = whose === 'team' ? <DropdownMenu>
    <DropdownTrigger render={<Button variant="primary" leadingIcon={glyph(Plus)} trailingIcon={glyph(ChevronDown)}>New skill</Button>} />
    <DropdownContent className="w-[220px]" align="end" sideOffset={4}>
      <MenuItem index={0} label="For the team…" onSelect={() => write('team')} />
      <MenuItem index={1} label="For you…" onSelect={() => write('personal')} />
    </DropdownContent>
  </DropdownMenu> : <Button variant="primary" leadingIcon={glyph(Plus)} onClick={() => write('personal')}>New skill…</Button>;
  const goTo = (page: 'skills' | 'my-skills', id: string | null) => {
    const url = settingsForUrl(page, null);
    if (id !== null) url.searchParams.set(SETTINGS_ITEM_PARAM, id);
    navigateProductUrl(url);
  };
  const actions = <>
    {whose === 'team' ? <Button variant="tertiary" aria-label="See your skills" onClick={() => goTo('my-skills', null)}>See yours</Button> : null}
    {lead !== undefined && leadOff > 0 ? <Button variant="tertiary" onClick={() => setFlow('turn-on')}>{`Turn on a team skill… · ${leadOff} off`}</Button> : null}
    {add}
  </>;
  const inProject = project === null ? '' : ` in ${projectName(project)}`;
  const empty = data.lists === null ? data.problem === null ? <EmptyState title="Loading skills…" />
      : <EmptyState title="The skills could not be read" description={data.problem} action={<Button variant="tertiary" size="compact" onClick={() => void data.reload()}>Try again</Button>} />
    : asked && !found.length ? <EmptyState title={`No skill matches “${filter.trim()}”`} action={<Button variant="tertiary" size="compact" onClick={() => setFilter('')}>Clear filter</Button>} />
    : scope === 'yours' || (whose === 'yours' && manager) ? <EmptyState title={found.some(isMine) ? `None of your own is on${inProject}.` : 'You have no skills of your own.'} description="Your agents already use the team’s. Add one for how you like to work, such as your commit message style." action={add} />
    : <EmptyState title={`No skills are on${inProject || ' in your projects'}.`} description={whose === 'team' ? 'Open one below to turn it on, or write one.' : 'A Lead of your project can turn on one of the team’s.'} />;
  const at = items.find(({ id }) => id === openId);
  const nameOf = (principalId: string) => principalId === machineViewer?.principalId ? 'you' : machinePeople.find((person) => person.principalId === principalId)?.name ?? 'someone who left';
  return <SettingsCanvas kicker={heading.kicker} title={heading.title} description={<>{heading.description} {button}</>} picker={picker} line={line} actions={actions}
    panel={at ? <SkillPanel key={at.id} item={at} projects={projects} project={project} led={led} whose={whose} manager={manager} data={data} nameOf={nameOf} line={line} onClose={close}
      onTeam={() => goTo('skills', at.id)} onWrite={(next) => setFlow({ write: next })} onDelete={(list, skill) => setFlow({ delete: list, skill })} /> : null}>
    {answer}
    {scopes.length && scope === 'all' && project === null && !asked && shown.length > 0 && !items.some(isMine) ? <div className="mb-3"><Hint>None are yours yet. Add one for how you like to work, such as your commit message style.</Hint></div> : null}
    <ListBar>
      {scopes.length && items.length ? <ListTabs<Scope> label="Belongs to" tabs={scopes.map((id) => ({ id, label: SCOPE_LABEL[id], count: found.filter(inScope(id)).filter(here(id)).length }))} current={scope} onPick={setPicked} /> : null}
      <ListFilter rows={items.length} value={filter} onChange={setFilter} label="Filter skills" />
    </ListBar>
    {shown.length ? null : empty}
    {shown.length || off.length ? <div className={shown.length ? '' : 'mt-6'}><ItemList label="Skills" columns={columns} groups={groups} openId={openId} onOpen={open} /></div> : null}
    {project !== null && !shown.length && !off.length && items.length ? <div className="mt-3"><Button variant="ghost" size="compact" onClick={() => pick(null)}>Show every project’s</Button></div> : null}

    {flow !== null && typeof flow === 'object' && 'write' in flow ? <WriteSkillDialog write={flow.write} projects={projects} picked={project} taken={new Set((flow.write.list === 'team' ? teamSkills : mineSkills).map(({ id }) => id))} onClose={shut}
      change={(work, done) => flow.write.mode === 'new' ? Promise.resolve(null) : data.change(flow.write.list, flow.write.skill.id, 'Save the skill', work, done)}
      onWritten={async (list, id, done) => {
        await data.reload();
        shut();
        said(done);
        const page = list === 'team' ? 'team' : 'yours';
        if (page !== whose) goTo(page === 'team' ? 'skills' : 'my-skills', id);
        else if (openId !== id) open(id);
      }} /> : null}
    {flow !== null && typeof flow === 'object' && 'delete' in flow ? <DeleteSkillDialog list={flow.delete} skill={flow.skill} onClose={shut} act={async () => {
      const refusal = await data.change(flow.delete, flow.skill.id, 'Delete the skill', (expectedRevision) => valueOf(rpcClient.skills.delete({ scope: flow.delete, id: flow.skill.id, expectedRevision })), `${flow.skill.id} is deleted.`);
      if (refusal !== null) return refusal;
      shut();
      close();
      return null;
    }} /> : null}
    {flow === 'turn-on' && lead ? <TurnOnDialog noun="skill" projects={led} start={lead.id} onClose={shut} off={(projectId) => teamOff(projectId).map((skill) => ({ id: skill.id, name: skill.id, detail: skill.source === 'gitspace' ? BUILT_IN[skill.id] ?? skill.description : skill.description, busy: data.busy('team', skill.id) }))}
      turnOn={(id, projectId) => data.assign(id, projectId, 'all', placeSaid(id, projectName(projectId), 'all'))} /> : null}
  </SettingsCanvas>;
}

/** One skill. `led`: the projects the viewer turns the team's on and off in. `onTeam`: opens it on Team › Skills. */
function SkillPanel({ item, projects, project, led, whose, manager, data, nameOf, line, onTeam, onWrite, onDelete, onClose }: {
  item: SkillItem; projects: readonly NamedProject[]; project: string | null; led: readonly NamedProject[]; whose: 'yours' | 'team'; manager: boolean; data: SkillData; nameOf(principalId: string): string; line: ReactNode;
  onTeam(): void; onWrite(write: WriteSkill): void; onDelete(list: SkillListScope, skill: LibrarySkill): void; onClose(): void;
}) {
  const { mine, team, main } = item;
  const { id } = main;
  const written = main.source === 'user';
  const own = whose === 'yours' && main === mine && written;
  /** The list whose skill this panel changes as a whole: the team's on its page, the viewer's own where they wrote it. */
  const list: SkillListScope | null = whose === 'team' ? 'team' : own ? 'personal' : null;
  const from: SkillListScope = main === mine ? 'personal' : 'team';
  const teamOn = team?.enabled ? projects.filter((entry) => skillOn(team, projects).has(entry.id)).map(({ name }) => name) : [];
  const teamWhere = teamOn.length > 2 && teamOn.length === projects.length ? 'every project' : listed.format(teamOn);
  const text = useSkillText(from, id, written, main.revision);
  /** `OnIn` for a list the viewer changes whole. */
  const grid = (where: SkillListScope, skill: LibrarySkill) => <OnIn projects={projects} picked={project} own={where === 'personal'} disabled={data.busy(where, id)} may={() => true}
    setAt={(projectId) => skillPlace(skill, projectId)} fallback={placeOf(skill.standard)}
    onFallback={(place) => data.configure(where, id, { standard: switchesOf(place) }, defaultSaid(id, place))}
    onSet={(projectId, place) => data.configure(where, id, { assignments: placedIn(skill, [projectId], place) }, setSaid(id, projects, projectId, place, skill))} />;
  const offered = whose === 'team' ? team : mine?.enabled || own ? mine : null;
  return <SidePanel id={id} title={id} badge={written ? <ScopeBadge whose={own ? 'yours' : 'team'} /> : <Pill>GitSpace</Pill>} detail={<span>{item.detail}</span>} line={line} onClose={onClose}
    footer={list === null ? null : <>
      {written && text !== null && 'text' in text ? <>
        <Button variant="tertiary" size="compact" onClick={() => onWrite({ mode: 'edit', list, skill: main, text: text.text })}>Edit…</Button>
        <Button variant="tertiary" size="compact" onClick={() => onWrite({ mode: 'copy', list, skill: main, text: text.text })}>Duplicate…</Button>
      </> : null}
      {main.enabled ? <Button variant="tertiary" size="compact" disabled={data.busy(list, id)} onClick={() => data.configure(list, id, { enabled: false }, `${id} is off everywhere.`)}>Turn off everywhere</Button> : null}
      {written ? <Button variant="ghost" size="compact" className="ml-auto text-destructive" disabled={data.busy(list, id)} onClick={() => onDelete(list, main)}>Delete…</Button> : null}
    </>}>
    <PanelSection title="On in">
      {list !== null ? main.enabled ? grid(list, main) : <OffEverywhere projects={projects} back={skillOn(main, projects)} disabled={data.busy(list, id)} onTurnOn={() => data.configure(list, id, { enabled: true }, `${id} is back on where it was.`)} />
        : team !== null && led.length > 0 && !manager ? team.enabled ? <OnIn projects={projects} picked={project} disabled={data.busy('team', id)} may={(projectId) => led.some((entry) => entry.id === projectId)}
          setAt={(projectId) => skillPlace(team, projectId)} fallback={placeOf(team.standard)} onSet={(projectId, place) => void data.assign(id, projectId, place, setSaid(id, projects, projectId, place, team))} /> : <OffEverywhere projects={projects} back={new Set()} />
        : <>
          <p>{teamOn.length ? `On in ${teamWhere}, turned on by the team.` : `The team has it off${manager ? '' : ' in your projects'}.`}</p>
          {manager ? <div><Button variant="tertiary" size="compact" onClick={onTeam}>Change it for the team</Button></div> : <Hint>A Lead of a project can turn it on or off there.</Hint>}
        </>}
      {own && teamOn.length ? <Hint>The team also has one by this name, on in {teamWhere}. Yours is used.</Hint> : null}
    </PanelSection>
    {whose === 'yours' && mine !== null && !own ? <PanelSection title="For your own work">
      <Switch label="Keep it on for my work" checked={mine.enabled} disabled={data.busy('personal', id)} onToggle={() => data.configure('personal', id, { enabled: !mine.enabled }, mine.enabled ? `${id} follows the team.` : `${id} stays on for your work, whatever the team does.`)} />
      {mine.enabled ? grid('personal', mine) : <Hint>Even if the team turns it off.</Hint>}
    </PanelSection> : null}
    {written ? <PanelSection title="Instructions">
      {text === null ? <Hint>Loading…</Hint> : 'text' in text ? <pre className="max-h-[50dvh] overflow-auto whitespace-pre-wrap rounded-xl bg-muted px-3 py-2.5 font-mono text-caption text-foreground [overflow-wrap:anywhere]">{text.text}</pre> : <FlowError>{text.refusal}</FlowError>}
      {main.written ? <Hint>Last edited by {nameOf(main.written.by)}, {dateText(main.written.at.getTime())}</Hint> : null}
      {!own && !manager && led.length ? <Hint>Owners and Admins can edit this.</Hint> : null}
    </PanelSection> : <PanelSection title="What agents read about it"><p className="text-caption">{main.description}</p><Hint>Built in. Its text can’t be changed.</Hint></PanelSection>}
    <Hint>This decides which agents find the skill, not what they may do. Tools and secrets keep their own rules.</Hint>
    {offered !== null ? <PanelSection title="MCP clients">
      <Switch label={whose === 'team' ? 'Also offered to people’s MCP clients (Claude, ChatGPT)' : 'Also offered to your MCP clients (Claude, ChatGPT)'} checked={offered.offered} disabled={!offered.enabled || data.busy(whose === 'team' ? 'team' : 'personal', id)}
        onToggle={() => data.configure(whose === 'team' ? 'team' : 'personal', id, { offered: !offered.offered }, `${id} is ${offered.offered ? 'kept from' : 'offered to'} ${whose === 'team' ? 'people’s' : 'your'} MCP clients.`)} />
      {whose === 'yours' && !offered.offered && team?.enabled && team.offered ? <Hint>The team still offers its own to them.</Hint> : null}
    </PanelSection> : team?.enabled && team.offered ? <PanelSection title="MCP clients"><Hint>The team offers it to your MCP clients too (Claude, ChatGPT).</Hint></PanelSection> : null}
  </SidePanel>;
}

function defaultSaid(id: string, place: Place): string {
  return place === 'off' ? `${id} is off in projects you don’t set.` : `${id} is on in every project you don’t set${place === 'all' ? '' : `, only for ${place === 'project' ? 'the project agent' : 'workspaces'}`}.`;
}
/** What a project's menu did. `place` null: it follows the default again. */
function setSaid(id: string, projects: readonly NamedProject[], projectId: string, place: Place | null, skill: LibrarySkill): string {
  const name = projects.find((entry) => entry.id === projectId)?.name ?? projectId;
  return place === null ? `${id} follows its default in ${name}: ${PLACE_LABEL[placeOf(skill.standard)].toLowerCase()}.` : placeSaid(id, name, place);
}

/** A written skill's instructions, read again when it changes; null while they are read. */
function useSkillText(scope: SkillListScope, id: string, written: boolean, revision: number): { text: string } | { refusal: string } | null {
  const [read, setRead] = useState<{ text: string } | { refusal: string } | null>(null);
  useEffect(() => {
    if (!written) return;
    let live = true;
    void rpcClient.skills.read({ scope, id }).then((answer) => { if (live) setRead(answer.status === 'ok' ? { text: answer.value.text } : { refusal: refusalOf(answer.error, 'Read its instructions') }); });
    return () => { live = false; };
  }, [scope, id, written, revision]);
  return read;
}
