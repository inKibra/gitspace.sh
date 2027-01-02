// Team › Inference. The list of the team's inference profiles, which project uses which, what the GitSpace assistant
// answers with, and every key and sign-in the team stored. A profile opens as a page of its own (`?item=`): the projects
// that use it, its providers with their models and accounts, its roles and its other models. A project's own settings pick
// its profile with the same menu (`ProjectProfile`).
import { Badge, Button, DropdownContent, DropdownMenu, DropdownTrigger, MenuItem, Switch } from '@gitspace/ui';
import { ChevronDown, Plus } from '@untitledui/icons';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { EmptyState } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { useInference } from '../InferenceContext.js';
import type { SettingsPageProps } from './props.js';
import { PartIndex, SettingsCanvas, partId, useAddressParam, useChangeLine, useSettingsProject, type SettingsHeading } from './frame.js';
import { useAutomations } from './inference-accounts.js';
import { useDesk, type Desk, type OpenProfile } from './inference-desk.js';
import { InferenceDialogs, moveProject, profileChoices } from './inference-flows.js';
import { TeamKeys } from './inference-keys.js';
import { Choose, ModelSelect, ModelText, Warned } from './inference-kit.js';
import { allowedModels, allows, connectionFault, defaultProfile, listedProviders, mainModel, places, plural, profileFault, profileOfProject, providerOf, roleIds, runsOn } from '@gitspace/protocol/inference-model';
import type { TeamProfile } from '@gitspace/protocol/inference-profiles';
import { RolesTable, ownServer, roleAnchor, useTeamConnections, type InferenceFlow } from './inference-parts.js';
import { Providers, showAddProvider } from './inference-providers.js';
import { useNeedAction } from './needs.js';
import { OtherModels, useServiceSpending } from './inference-services.js';
import { ItemList, useOpenItem, type ListColumn, type ListItem } from './list.js';
import { Callout, FlowError, Note, refusalOf, Row, Rows, Section } from './team-kit.js';
import { whyAccount } from '@gitspace/protocol/teams';
import { SETTINGS_ITEM_PARAM, SETTINGS_PART_PARAM, navigateProductUrl, projectSettingsUrl } from '../routes.js';
import { useViewer } from '../SynchronizationProvider.js';

/** The menu of a project's profile, which asks before something in the project stops. */
function ProfileMenu({ desk, projectId, disabled, onFlow }: { desk: Desk; projectId: string; disabled?: boolean; onFlow(flow: InferenceFlow): void }) {
  const automations = useAutomations([projectId]);
  const assignment = desk.team.assignments.find((entry) => entry.projectId === projectId);
  const [busy, setBusy] = useState(false);
  if (!assignment) return <Note>Loading its profile…</Note>;
  return <Choose className="w-64 max-md:w-full" label={`Inference profile for ${desk.nameOf(projectId)}`} disabled={disabled || busy} value={assignment.followsDefault ? '' : assignment.profileId} choices={profileChoices(desk)} onChange={(id) => {
    setBusy(true);
    void (async () => {
      try { await moveProject(desk, projectId, id || null, (await automations.ready()).automations, onFlow); } finally { setBusy(false); }
    })();
  }} />;
}

/** The profile a project uses, on its own settings page. Who can't change it reads why. */
export function ProjectProfile({ project }: { project: { id: string; name: string } }) {
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const desk = useDesk({ projects: [project], said, failed });
  const [flow, setFlow] = useState<InferenceFlow | null>(null);
  const inference = useInference(), viewer = useViewer();
  const refusal = viewer === null ? null : whyAccount(viewer.accountRole, 'account.inference');
  if (!desk) return inference?.error ? <FlowError>{inference.error}</FlowError> : <Note>Loading the inference profiles…</Note>;
  const profile = profileOfProject(desk.team, project.id), open = profile ? desk.open(profile.id) : null, main = open ? runsOn(open.profile, open.on) ?? mainModel(open.profile) : null;
  return <div className="flex flex-col gap-3">
    <Rows label="Inference profile"><Row title="Inference profile" description={open ? `Main: ${main ? open.profile.catalog.full(main) : 'not chosen'}` : 'A change counts from the next message.'}><ProfileMenu desk={desk} projectId={project.id} disabled={refusal !== null} onFlow={setFlow} /></Row></Rows>
    {refusal ? <Note>{refusal}.</Note> : null}
    {line}
    <InferenceDialogs desk={desk} flow={flow} own={false} onFlow={setFlow} onOpen={() => undefined} />
  </div>;
}

interface ProfileItem extends ListItem { open: OpenProfile | null; allowed: number; main: string | null; badge: string | null; connected: string }

function ProfilesList({ desk, project, onOpen, onFlow }: { desk: Desk; project: string | null; onOpen(id: string): void; onFlow(flow: InferenceFlow): void }) {
  const { team } = desk, at = project === null ? undefined : profileOfProject(team, project);
  const items = team.profiles.filter(({ id }) => at === undefined || id === at.id).map((stored): ProfileItem => {
    const open = desk.open(stored.id), used = desk.usedIn(stored.id), listed = open ? listedProviders(open.profile) : [];
    const fault = !open || !used.length ? null : profileFault(open.profile) ?? listed.map(({ provider }) => connectionFault(open.profile, open.read.accounts, provider.id, [])).find((entry) => entry !== null) ?? null;
    const on = listed.filter(({ provider }) => open?.read.accounts.some((account) => account.provider === provider.id)).length;
    return {
      id: stored.id, name: stored.name, open, allowed: open ? allowedModels(open.profile).length : 0, main: open ? runsOn(open.profile, open.on) ?? mainModel(open.profile) : null, badge: fault?.badge ?? null,
      connected: listed.length ? `${on} of ${plural(listed.length, 'provider')}` : 'None',
      detail: <span className="flex min-w-0 flex-wrap items-center gap-1.5 whitespace-normal">{stored.id === team.defaultProfileId ? <Badge size="compact" color="gray">Team default</Badge> : null}<span className="min-w-0">{used.length ? `Used in ${places(used.map(desk.nameOf))}` : 'No project uses it'}</span></span>,
    };
  });
  const badge = (item: ProfileItem) => item.badge ? <Badge size="compact" color="amber">{item.badge}</Badge> : null;
  const columns: ListColumn<ProfileItem>[] = [
    { id: 'allowed', label: 'Allowed', width: 110, cell: (item) => item.open ? plural(item.allowed, 'model') : '…', by: (item) => -item.allowed },
    // A narrow list has no Connected column, so what is wrong sits under the model there.
    { id: 'main', label: 'Main', width: 180, stays: true, cell: (item) => item.open ? <>{item.main ? <ModelText catalog={item.open.profile.catalog} model={item.main} /> : 'Not chosen'}{item.badge ? <div className="hidden pt-1 @max-[620px]:block">{badge(item)}</div> : null}</> : '…' },
    { id: 'connected', label: 'Connected by the team', width: 190, cell: (item) => item.open ? <span className="flex flex-col items-start gap-1"><span>{item.connected}</span>{badge(item)}</span> : '…' },
  ];
  return <>
    {project !== null && at ? <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl bg-muted px-3 py-2 text-body">
      <span className="min-w-0 flex-[1_1_16rem]">Only the profile <b className="font-medium">{desk.nameOf(project)}</b> uses is shown. {team.assignments.find(({ projectId }) => projectId === project)?.followsDefault ? 'It follows the team default.' : 'It was given this profile.'}</span>
      <ProfileMenu desk={desk} projectId={project} onFlow={onFlow} />
      {desk.usedIn(at.id).length > 1 || at.id === team.defaultProfileId ? <Button variant="tertiary" size="compact" onClick={() => onFlow({ kind: 'new', from: at.id, copy: false, name: desk.nameOf(project), projectIds: [project], change: null })}>Give {desk.nameOf(project)} its own…</Button> : null}
    </div> : null}
    <ItemList label="Inference profiles" nameLabel="Profile" columns={columns} groups={[{ title: null, items }]} openId={null} onOpen={onOpen} />
    <AssistantRow desk={desk} />
  </>;
}

/** What people's personal agents answer with. They run on the team's connections only. */
function AssistantRow({ desk }: { desk: Desk }) {
  const { team, inference } = desk, { profileId, model, then } = team.assistant, id = profileId ?? team.defaultProfileId, open = desk.open(id), spent = useServiceSpending(id)('assistant');
  const [busy, setBusy] = useState(false);
  const set = async (nextProfile: string | null, nextModel: string | null, text: string) => {
    setBusy(true);
    await desk.act(() => inference.setAssistant(nextProfile, nextModel), text, () => inference.setAssistant(profileId, model, then));
    setBusy(false);
  };
  const main = open ? runsOn(open.profile, open.on) : null, own = open && model !== null ? [model, ...then].find((name) => allows(open.profile, name) && open.on(providerOf(name))) ?? null : null, now = own ?? main;
  const wanted = open ? model ?? mainModel(open.profile) : null;
  const warn = !open ? null : now === null ? wanted ? `They can’t answer: the team’s ${open.profile.catalog.provider(providerOf(wanted)).name} isn’t connected now.` : 'They can’t answer: that profile has nothing connected.'
    : model !== null && own === null ? `They use ${open.profile.catalog.full(now)} until ${open.profile.catalog.full(model)} can be used.` : null;
  return <section aria-label="Personal agents" id={partId('assistant')} tabIndex={-1} className="mt-7 scroll-mt-4 outline-none"><Rows label="Personal agents"><Row title="Personal agents use" description={<span className="flex flex-col gap-0.5">
    <span>Everyone’s own agent answers them in ⌘K, in Slack, and through apps such as Claude or ChatGPT.{spent ? ` ${spent}.` : ''}</span>
    {warn ? <Warned>{warn}</Warned> : null}
  </span>}>
    <span className="flex w-80 flex-col gap-1.5 max-md:w-full">
      <Choose label="Personal agents’ profile" disabled={busy} value={profileId ?? ''} choices={profileChoices(desk)} onChange={(next) => void set(next || null, null, `Personal agents use ${(next ? team.profiles.find((profile) => profile.id === next) : defaultProfile(team))?.name ?? 'the team’s default'}.`)} />
      {open ? <ModelSelect label="Personal agents’ model" disabled={busy} value={model ?? ''} models={allowedModels(open.profile)} catalog={open.profile.catalog} can={open.on} none={`Main${main ? `: ${open.profile.catalog.full(main)}` : ''}`} first={[{ value: '', label: `Main${main ? `: ${open.profile.catalog.full(main)}` : ''}` }]}
        onChange={(next) => void set(profileId, next || null, `Personal agents answer with ${next ? open.profile.catalog.full(next) : 'their profile’s Main'}.`)} /> : null}
    </span>
  </Row></Rows></section>;
}

/** The path over a profile: the list, then this profile, which opens the others. */
type ProfilePath = Required<Pick<Parameters<typeof SettingsCanvas>[0], 'kicker' | 'picker'>>;
function ProfilePicker({ desk: { team }, profileId, onPick }: { desk: Desk; profileId: string; onPick(id: string): void }) {
  const name = team.profiles.find(({ id }) => id === profileId)?.name ?? '';
  return <DropdownMenu>
    <DropdownTrigger render={<button type="button" className="-ml-1 flex h-7 max-w-full items-center gap-1 rounded px-1 text-caption font-medium text-foreground hover:bg-hover" aria-label={`Profile: ${name}`}><span className="truncate">{name}</span><ChevronDown className="shrink-0" width={14} height={14} strokeWidth={1.5} /></button>} />
    <DropdownContent align="start" className="w-[240px] min-w-[240px]">
      {team.profiles.map(({ id, name: label }, index) => <MenuItem key={id} index={index} label={label} checked={id === profileId} onSelect={() => onPick(id)} />)}
    </DropdownContent>
  </DropdownMenu>;
}

/** The projects that use a profile and why each does, as links to their settings. One the viewer isn't in has no page to
 * open for them, so it is named only. */
function UsedBy({ desk, profileId, projects, onFlow }: { desk: Desk; profileId: string; projects: readonly { id: string }[]; onFlow(flow: InferenceFlow): void }) {
  const used = desk.team.assignments.filter((assignment) => assignment.profileId === profileId);
  const groups = [{ why: 'follows the team default', whys: 'follow the team default', of: used.filter(({ followsDefault }) => followsDefault) }, { why: 'given this profile', whys: 'given this profile', of: used.filter(({ followsDefault }) => !followsDefault) }].filter(({ of }) => of.length);
  const link = (projectId: string) => {
    const name = desk.nameOf(projectId);
    if (!projects.some(({ id }) => id === projectId)) return name;
    const url = projectSettingsUrl(projectId, 'inference');
    return <a href={`${url.pathname}${url.search}`} data-project={projectId} className="text-foreground underline decoration-border underline-offset-[3px] hover:decoration-current"
      onClick={(event) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); navigateProductUrl(url); }}>{name}</a>;
  };
  return <span data-used-by="" className="flex flex-col gap-0.5 [overflow-wrap:anywhere]">
    {profileId === desk.team.defaultProfileId ? <span>The team’s default profile.</span> : null}
    {groups.length ? groups.map(({ why, whys, of }, group) => <span key={why}>{group === 0 ? 'Used by ' : 'and by '}{of.map(({ projectId }, index) => <Fragment key={projectId}>{index ? ', ' : ''}{link(projectId)}</Fragment>)} · {of.length > 1 ? whys : why}</span>) : <span>No project uses it.</span>}
    {desk.team.profiles.length > 1 ? <span><Button variant="tertiary" size="compact" className="mt-1.5" onClick={() => onFlow({ kind: 'projects' })}>Choose projects…</Button></span> : null}
  </span>;
}

/** One profile, on one page. */
function ProfilePage({ desk, open, projects, path, line, onFlow }: { desk: Desk; open: OpenProfile; projects: readonly { id: string }[]; path: ProfilePath; line: ReactNode; onFlow(flow: InferenceFlow): void }) {
  const { stored, profile, read } = open, { id: profileId, name } = stored, used = desk.usedIn(profileId), main = profileId === desk.team.defaultProfileId;
  const automations = useAutomations(used), known = automations.read?.automations ?? [];
  const connections = useTeamConnections(desk, open);
  const fault = profileFault(profile);
  const jump = (id: string) => { const target = document.getElementById(id); target?.scrollIntoView({ block: 'start' }); target?.focus({ preventScroll: true }); };
  const parts = [{ id: 'models', label: 'Providers and models' }, { id: 'roles', label: `Roles · ${roleIds(profile).length}` }, { id: 'services', label: 'Other models · 7' }];
  return <SettingsCanvas {...path} title={name} line={line} description={<UsedBy desk={desk} profileId={profileId} projects={projects} onFlow={onFlow} />}
    actions={<div className="flex max-w-[calc(100vw-2rem)] flex-wrap gap-2">
      {main ? null : <Button variant="tertiary" onClick={() => onFlow({ kind: 'default', profileId })}>Make it the team default…</Button>}
      <Button variant="tertiary" onClick={() => onFlow({ kind: 'new', from: profileId, copy: true, name: `${name} copy`, projectIds: [], change: null })}>Copy…</Button>
      <Button variant="tertiary" onClick={() => onFlow({ kind: 'rename', profileId })}>Rename…</Button>
      {main ? null : <Button variant="ghost" className="text-destructive" onClick={() => onFlow({ kind: 'delete', profileId })}>Delete…</Button>}
    </div>}>
    {fault ? <div className="mb-4"><Callout warn={used.length > 0} title={fault.title} actions={fault.part === 'models' ? <Button variant="primary" size="compact" onClick={showAddProvider}>Add a provider</Button> : <Button variant="primary" size="compact" onClick={() => jump(roleAnchor('default'))}>Choose one</Button>}><span>{fault.stuck}</span></Callout></div> : null}
    <PartIndex parts={parts} />
    <div className="flex flex-col gap-11">
      <Section part="models" title="Providers and models" description="What agents in this profile may use."><Providers desk={desk} open={open} connections={connections} automations={known} ready={automations.ready} onFlow={onFlow} /></Section>
      <Section part="roles" title="Roles" actions={<Button variant="primary" leadingIcon={glyph(Plus)} onClick={() => onFlow({ kind: 'role', profileId, mode: 'new', role: null })}>New role…</Button>}>
        <RolesTable desk={desk} open={open} automations={known} ready={automations.ready} onFlow={onFlow} />
        <Rows label="Own models"><Row title="People may choose their own model for a role" description="For their own work, from the allowed models."><Switch label="People may choose their own model for a role" className="[&>span:last-child]:sr-only" checked={profile.ownModels}
          onToggle={() => { const on = !profile.ownModels; void desk.save(profileId, on ? `People may choose their own models in ${name}.` : `Everyone uses ${name} as it is.`, (form) => ({ ...form, ownModels: on })); }} /></Row></Rows>
      </Section>
      <Section part="services" title="Other models"><OtherModels profileId={profileId} profile={profile} read={read} ai={desk.inference.ai ?? null} save={(text, change) => void desk.save(profileId, text, change)} onFast={() => jump(roleAnchor('fast'))} /></Section>
    </div>
    {connections.dialogs}
  </SettingsCanvas>;
}

const PROFILE_PARTS: readonly string[] = ['models', 'roles', 'services'];

/** Team › Inference. */
export function InferencePage({ heading, projects }: Pick<SettingsPageProps, 'projects'> & { heading: SettingsHeading }) {
  const { project, picker } = useSettingsProject(projects);
  const { item, open, close } = useOpenItem();
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const desk = useDesk({ projects, said, failed });
  const inference = useInference(), viewer = useViewer();
  const [flow, setFlow] = useState<InferenceFlow | null>(null);
  // Setting up the default profile begins with its first provider, once its page stands.
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    if (!adding || item === null) return;
    setAdding(false);
    showAddProvider();
  }, [adding, item]);
  const part = useAddressParam(SETTINGS_PART_PARAM), shown = useRef(false), listed = desk !== null && item === null, defaultId = desk?.team.defaultProfileId ?? null;
  // A row of Needs you names the part of the profile that fixes it.
  useNeedAction((does) => {
    if (!PROFILE_PARTS.includes(does) && does !== 'connections') return false;
    const url = new URL(window.location.href);
    url.searchParams.set(SETTINGS_PART_PARAM, does);
    navigateProductUrl(url, 'replace');
    return true;
  });
  useEffect(() => {
    if (part === null) return;
    // Connections were a part of their own before they stood with their models.
    if (part === 'connections') {
      const url = new URL(window.location.href);
      url.searchParams.set(SETTINGS_PART_PARAM, 'models');
      navigateProductUrl(url, 'replace');
      return;
    }
    if (!listed) return;
    // A part without a profile (an old `?tab=providers`) is the default profile's.
    if (PROFILE_PARTS.includes(part) && defaultId !== null) {
      const url = new URL(window.location.href);
      url.searchParams.set(SETTINGS_ITEM_PARAM, defaultId);
      navigateProductUrl(url, 'replace');
      return;
    }
    // Slack's page links to the assistant's row, which is there once the profiles are.
    if (part !== 'assistant' || shown.current) return;
    shown.current = true;
    const row = document.getElementById(partId('assistant'));
    row?.scrollIntoView({ block: 'center' });
    row?.focus({ preventScroll: true });
  }, [listed, part, defaultId]);
  const leavePart = () => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(SETTINGS_PART_PARAM)) return;
    url.searchParams.delete(SETTINGS_PART_PARAM);
    navigateProductUrl(url, 'replace');
  };
  if (!desk) return <SettingsCanvas {...heading} picker={picker}><EmptyState title={inference?.error ? 'The inference profiles can’t be read' : 'Loading the inference profiles…'} description={inference?.error ?? undefined} action={inference?.error ? <Button variant="tertiary" size="compact" onClick={() => void inference.refresh()}>Try again</Button> : undefined} /></SettingsCanvas>;
  const profile = item === null ? undefined : desk.team.profiles.find(({ id }) => id === item), opened = profile ? desk.open(profile.id) : null;
  const show = (id: string | null) => {
    if (id === null) {
      if (item === null) return;
      // The part belongs to the profile: without it, the list's own address is left.
      leavePart();
      close();
      return;
    }
    if (id === item) return;
    const url = new URL(window.location.href);
    url.searchParams.delete(SETTINGS_PART_PARAM);
    if (url.href !== window.location.href) navigateProductUrl(url, 'replace');
    open(id);
  };
  // A profile is the team's, not a project's: inside one the path goes on to the other profiles, and picks no project.
  const path = ({ id }: TeamProfile): ProfilePath => ({
    kicker: <button type="button" className="-mx-1 flex h-7 items-center rounded px-1 text-caption hover:bg-hover hover:text-foreground" onClick={() => show(null)}>{heading.title}</button>,
    picker: <ProfilePicker desk={desk} profileId={id} onPick={show} />,
  });
  const reading = desk.reads.error ? <div className="mb-3 flex flex-wrap items-center gap-2"><FlowError>{desk.reads.error}</FlowError><Button variant="ghost" size="compact" onClick={() => { for (const { id } of desk.team.profiles) if (!desk.reads.reads.has(id)) void desk.reads.refresh(id); }}>Try again</Button></div> : null;
  const team = defaultProfile(desk.team), blank = team ? desk.open(team.id) : null, unset = blank !== null && !listedProviders(blank.profile).length;
  const dialogs = <InferenceDialogs desk={desk} flow={flow} own={flow?.kind === 'server' && flow.provider !== null && opened !== null && ownServer(opened, flow.provider)} onFlow={setFlow} onOpen={show} />;
  if (profile) return <>
    {opened ? <ProfilePage key={profile.id} desk={desk} open={opened} projects={projects} path={path(profile)} line={line} onFlow={setFlow} />
      : <SettingsCanvas {...path(profile)} title={profile.name} line={line}>{reading ?? <EmptyState title="Loading its models and connections…" />}</SettingsCanvas>}
    {dialogs}
  </>;
  return <SettingsCanvas {...heading} picker={picker} line={line} actions={unset && team ? <Button variant="primary" onClick={() => { show(team.id); setAdding(true); }}>Set up the default profile…</Button> : <div className="flex max-w-[calc(100vw-2rem)] flex-wrap gap-2">
    {desk.team.profiles.length > 1 && desk.projectIds.length > 1 ? <Button variant="tertiary" onClick={() => setFlow({ kind: 'projects' })}>Choose projects…</Button> : null}
    <Button variant="primary" leadingIcon={glyph(Plus)} onClick={() => setFlow({ kind: 'new', from: null, copy: false, name: '', projectIds: project === null ? [] : [project], change: null })}>New profile…</Button>
  </div>}>
    {item !== null ? <div className="mb-3"><Note>That profile isn’t there any more. These are the team’s.</Note></div> : null}
    {reading}
    <ProfilesList desk={desk} project={project} onOpen={show} onFlow={setFlow} />
    {viewer !== null && whyAccount(viewer.accountRole, 'account.inference') === null ? <TeamKeys desk={desk} busy={flow !== null} /> : null}
    {dialogs}
  </SettingsCanvas>;
}
