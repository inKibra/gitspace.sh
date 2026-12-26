// Team › Inference. The list of the team's inference profiles, which project uses which, and what the GitSpace assistant
// answers with. A profile opens as a page of its own (`?item=`): the models it allows, its roles, what the team connected
// in it, its other models and its projects. A project's own settings pick its profile with the same menu
// (`ProjectProfile`).
import { Badge, Button, Switch } from '@gitspace/ui';
import { ArrowLeft, Plus } from '@untitledui/icons';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { EmptyState } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { useInference } from '../InferenceContext.js';
import type { SettingsPageProps } from './props.js';
import { PartIndex, SettingsCanvas, partId, useAddressParam, useChangeLine, useSettingsProject, type SettingsHeading } from './frame.js';
import { useAutomations } from './inference-accounts.js';
import { useDesk, type Desk, type OpenProfile } from './inference-desk.js';
import { InferenceDialogs, moveProject, profileChoices } from './inference-flows.js';
import { Choose, ModelSelect, ModelText, Warned } from './inference-kit.js';
import { allowedModels, allows, connectionFault, defaultProfile, listedProviders, mainModel, places, plural, profileFault, profileOfProject, providerOf, roleIds, runsOn } from '@gitspace/protocol/inference-model';
import { AllowedModels, ConnectionRows, RolesTable, WhoPays, ownServer, roleAnchor, useTeamConnections, type InferenceFlow } from './inference-parts.js';
import { useNeedAction } from './needs.js';
import { OtherModels, useServiceSpending } from './inference-services.js';
import { ItemList, useOpenItem, type ListColumn, type ListItem } from './list.js';
import { Callout, FlowError, Note, refusalOf, Row, Rows, Section } from './team-kit.js';
import { whyAccount } from '@gitspace/protocol/teams';
import { SETTINGS_ITEM_PARAM, SETTINGS_PART_PARAM, navigateProductUrl } from '../routes.js';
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
      <span><b className="font-medium">{desk.nameOf(project)}</b> uses</span><ProfileMenu desk={desk} projectId={project} onFlow={onFlow} />
      {desk.usedIn(at.id).length > 1 || at.id === team.defaultProfileId ? <Button variant="tertiary" size="compact" className="ml-auto max-md:ml-0" onClick={() => onFlow({ kind: 'new', from: at.id, copy: false, name: desk.nameOf(project), projectIds: [project], change: null })}>Give {desk.nameOf(project)} its own…</Button> : null}
    </div> : null}
    <ItemList label="Inference profiles" nameLabel="Profile" columns={columns} groups={[{ title: null, items }]} openId={null} onOpen={onOpen} />
    <AssistantRow desk={desk} />
  </>;
}

/** What the GitSpace assistant answers with. It runs on the team's connections only. */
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
  const warn = !open ? null : now === null ? wanted ? `It can’t answer: the team’s ${open.profile.catalog.provider(providerOf(wanted)).name} isn’t connected now.` : 'It can’t answer: that profile has nothing connected.'
    : model !== null && own === null ? `It uses ${open.profile.catalog.full(now)} until ${open.profile.catalog.full(model)} can be used.` : null;
  return <section aria-label="The GitSpace assistant" id={partId('assistant')} tabIndex={-1} className="mt-7 scroll-mt-4 outline-none"><Rows label="The GitSpace assistant"><Row title="The GitSpace assistant uses" description={<span className="flex flex-col gap-0.5">
    <span>It answers people in Slack, and in apps such as Claude or ChatGPT.{spent ? ` ${spent}.` : ''}</span>
    {warn ? <Warned>{warn}</Warned> : null}
  </span>}>
    <span className="flex w-80 flex-col gap-1.5 max-md:w-full">
      <Choose label="The assistant’s profile" disabled={busy} value={profileId ?? ''} choices={profileChoices(desk)} onChange={(next) => void set(next || null, null, `The assistant uses ${(next ? team.profiles.find((profile) => profile.id === next) : defaultProfile(team))?.name ?? 'the team’s default'}.`)} />
      {open ? <ModelSelect label="The assistant’s model" disabled={busy} value={model ?? ''} models={allowedModels(open.profile)} catalog={open.profile.catalog} can={open.on} none={`Main${main ? `: ${open.profile.catalog.full(main)}` : ''}`} first={[{ value: '', label: `Main${main ? `: ${open.profile.catalog.full(main)}` : ''}` }]}
        onChange={(next) => void set(profileId, next || null, `The assistant answers with ${next ? open.profile.catalog.full(next) : 'its profile’s Main'}.`)} /> : null}
    </span>
  </Row></Rows></section>;
}

/** One profile, on one page. */
function ProfilePage({ desk, open, heading, picker, line, onClose, onFlow }: { desk: Desk; open: OpenProfile; heading: SettingsHeading; picker: ReactNode; line: ReactNode; onClose(): void; onFlow(flow: InferenceFlow): void }) {
  const { stored, profile, read } = open, { id: profileId, name } = stored, used = desk.usedIn(profileId), main = profileId === desk.team.defaultProfileId;
  const automations = useAutomations(used), known = automations.read?.automations ?? [];
  const connections = useTeamConnections(desk, open);
  const fault = profileFault(profile), providers = listedProviders(profile);
  const jump = (id: string) => { const target = document.getElementById(id); target?.scrollIntoView({ block: 'start' }); target?.focus({ preventScroll: true }); };
  const parts = [
    { id: 'models', label: `Allowed models · ${allowedModels(profile).length}` }, { id: 'roles', label: `Roles · ${roleIds(profile).length}` },
    { id: 'connections', label: `Connections · ${providers.filter(({ provider }) => read.accounts.some((account) => account.provider === provider.id)).length} of ${providers.length}` },
    { id: 'services', label: 'Other models · 7' }, { id: 'projects', label: `Projects · ${used.length}` },
  ];
  return <SettingsCanvas {...heading} title={name} learnMore={undefined} line={line} description={main ? 'The team’s default profile.' : used.length ? `Used in ${places(used.map(desk.nameOf))}.` : 'No project uses it.'}
    picker={<>{picker}<span aria-hidden>/</span><button type="button" className="-ml-1 flex h-7 items-center gap-1 rounded px-1 text-caption font-medium text-foreground hover:bg-hover" onClick={onClose}><ArrowLeft width={14} height={14} strokeWidth={1.5} />Profiles</button></>}
    actions={<div className="flex max-w-[calc(100vw-2rem)] flex-wrap gap-2">
      {main ? null : <Button variant="tertiary" onClick={() => onFlow({ kind: 'default', profileId })}>Make it the team default…</Button>}
      <Button variant="tertiary" onClick={() => onFlow({ kind: 'new', from: profileId, copy: true, name: `${name} copy`, projectIds: [], change: null })}>Copy…</Button>
      <Button variant="tertiary" onClick={() => onFlow({ kind: 'rename', profileId })}>Rename…</Button>
      {main ? null : <Button variant="ghost" className="text-destructive" onClick={() => onFlow({ kind: 'delete', profileId })}>Delete…</Button>}
    </div>}>
    {fault ? <div className="mb-4"><Callout warn={used.length > 0} title={fault.title} actions={fault.part === 'models' ? <Button variant="primary" size="compact" onClick={() => onFlow({ kind: 'allow', profileId })}>Add a provider…</Button> : <Button variant="primary" size="compact" onClick={() => jump(roleAnchor('default'))}>Choose one</Button>}><span>{fault.stuck}</span></Callout></div> : null}
    <PartIndex parts={parts} />
    <div className="flex flex-col gap-11">
      <Section part="models" title="Allowed models" actions={<Button variant="tertiary" leadingIcon={glyph(Plus)} onClick={() => onFlow({ kind: 'allow', profileId })}>Add a provider…</Button>}><AllowedModels desk={desk} open={open} ready={automations.ready} onFlow={onFlow} /></Section>
      <Section part="roles" title="Roles" actions={<Button variant="primary" leadingIcon={glyph(Plus)} onClick={() => onFlow({ kind: 'role', profileId, mode: 'new', role: null })}>New role…</Button>}><RolesTable desk={desk} open={open} automations={known} ready={automations.ready} onFlow={onFlow} /></Section>
      <Section part="connections" title="Connections"><ConnectionRows desk={desk} open={open} connections={connections} automations={known} onFlow={onFlow} /><WhoPays desk={desk} open={open} /></Section>
      <Section part="services" title="Other models"><OtherModels profileId={profileId} profile={profile} read={read} ai={desk.inference.ai ?? null} save={(text, change) => void desk.save(profileId, text, change)} onFast={() => jump(roleAnchor('fast'))} /></Section>
      <Section part="projects" title="Projects">
        {used.length ? <ul className="flex flex-col">{used.map((projectId) => <li key={projectId} className="flex items-center justify-between gap-4 border-t border-border py-2 text-body first:border-t-0"><span className="text-foreground">{desk.nameOf(projectId)}</span>
          <span className="text-caption text-muted-foreground">{desk.team.assignments.find((entry) => entry.projectId === projectId)?.followsDefault ? 'Follows the team default' : 'Given this profile'}</span></li>)}</ul> : <Note>No project uses it.</Note>}
        {desk.team.profiles.length > 1 ? <div><Button variant="tertiary" size="compact" onClick={() => onFlow({ kind: 'projects' })}>Choose projects…</Button></div> : null}
        <Rows label="Own models"><Row title="People may choose their own model for a role" description="For their own work, from the allowed models."><Switch label="People may choose their own model for a role" className="[&>span:last-child]:sr-only" checked={profile.ownModels}
          onToggle={() => { const on = !profile.ownModels; void desk.save(profileId, on ? `People may choose their own models in ${name}.` : `Everyone uses ${name} as it is.`, (form) => ({ ...form, ownModels: on })); }} /></Row></Rows>
      </Section>
    </div>
    {connections.dialogs}
  </SettingsCanvas>;
}

const PROFILE_PARTS: readonly string[] = ['models', 'roles', 'connections', 'services', 'projects'];

/** Team › Inference. */
export function InferencePage({ heading, projects }: Pick<SettingsPageProps, 'projects'> & { heading: SettingsHeading }) {
  const { project, picker } = useSettingsProject(projects);
  const { item, open, close } = useOpenItem();
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const desk = useDesk({ projects, said, failed });
  const inference = useInference();
  const [flow, setFlow] = useState<InferenceFlow | null>(null);
  const part = useAddressParam(SETTINGS_PART_PARAM), shown = useRef(false), listed = desk !== null && item === null, defaultId = desk?.team.defaultProfileId ?? null;
  // A row of Needs you names the part of the profile that fixes it.
  useNeedAction((does) => {
    if (!PROFILE_PARTS.includes(does)) return false;
    const url = new URL(window.location.href);
    url.searchParams.set(SETTINGS_PART_PARAM, does);
    navigateProductUrl(url, 'replace');
    return true;
  });
  useEffect(() => {
    if (!listed || part === null) return;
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
  const reading = desk.reads.error ? <div className="mb-3 flex flex-wrap items-center gap-2"><FlowError>{desk.reads.error}</FlowError><Button variant="ghost" size="compact" onClick={() => { for (const { id } of desk.team.profiles) if (!desk.reads.reads.has(id)) void desk.reads.refresh(id); }}>Try again</Button></div> : null;
  const team = defaultProfile(desk.team), blank = team ? desk.open(team.id) : null, unset = blank !== null && !listedProviders(blank.profile).length;
  const dialogs = <InferenceDialogs desk={desk} flow={flow} own={flow?.kind === 'server' && flow.provider !== null && opened !== null && ownServer(opened, flow.provider)} onFlow={setFlow} onOpen={show} />;
  if (profile) return <>
    {opened ? <ProfilePage key={profile.id} desk={desk} open={opened} heading={heading} picker={picker} line={line} onClose={() => show(null)} onFlow={setFlow} />
      : <SettingsCanvas {...heading} title={profile.name} picker={picker} line={line}>{reading ?? <EmptyState title="Loading its models and connections…" />}</SettingsCanvas>}
    {dialogs}
  </>;
  return <SettingsCanvas {...heading} picker={picker} line={line} actions={unset && team ? <Button variant="primary" onClick={() => { show(team.id); setFlow({ kind: 'allow', profileId: team.id }); }}>Set up the default profile…</Button> : <div className="flex max-w-[calc(100vw-2rem)] flex-wrap gap-2">
    {desk.team.profiles.length > 1 && desk.projectIds.length > 1 ? <Button variant="tertiary" onClick={() => setFlow({ kind: 'projects' })}>Choose projects…</Button> : null}
    <Button variant="primary" leadingIcon={glyph(Plus)} onClick={() => setFlow({ kind: 'new', from: null, copy: false, name: '', projectIds: project === null ? [] : [project], change: null })}>New profile…</Button>
  </div>}>
    {item !== null ? <div className="mb-3"><Note>That profile isn’t there any more. These are the team’s.</Note></div> : null}
    {reading}
    <ProfilesList desk={desk} project={project} onOpen={show} onFlow={setFlow} />
    {dialogs}
  </SettingsCanvas>;
}
