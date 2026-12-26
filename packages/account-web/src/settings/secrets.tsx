// Settings › Secrets & values. Team › Secrets & values, for Owners and Admins, lists the team's secrets and plain values,
// and those of the projects they are in, with what each project asks its people for. You › Secrets & values holds what the
// viewer's projects ask them for, and, for a Member, the same list of their projects' names under it. A panel says where a
// secret is on, who can use it and what uses it (`secret-flows.tsx` changes it). No page ever shows a secret's value.
import type { PersonalSecret, PersonalSecretAsked, SecretAskTold, SecretUseView } from '@gitspace/protocol/rpc-contract';
import { ruleAdmits, SecretRuleSchema } from '@gitspace/protocol/secret-rules';
import { Badge, Button, DropdownContent, DropdownMenu, DropdownTrigger, MenuItem } from '@gitspace/ui';
import { ChevronDown, DotsHorizontal, Plus } from '@untitledui/icons';
import { useState, type FormEvent, type ReactNode } from 'react';
import { EmptyState } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { formatRelativeTime } from '../relative-time.js';
import { navigateProductUrl, projectSettingsUrl, SETTINGS_ITEM_PARAM, settingsForUrl, type SettingsPageId } from '../routes.js';
import type { SettingsPageProps } from '../SettingsPage.js';
import { SettingsCanvas, Term, useChangeLine, useSettingsProject, type SettingsHeading } from './frame.js';
import { ItemList, ListBar, ListFilter, ListTabs, PanelSection, SidePanel, useOpenItem, type ListColumn, type ListGroup } from './list.js';
import { OnIn, onInText } from './on-in.js';
import { ScopeBadge } from './scope.js';
import { useSecretFlows, wordsOf, type SecretFlow, type SecretFlows } from './secret-flows.js';
import { andList, givenText, RuleFacts, whoCanUse, type NamedRole } from './secret-rules.js';
import { itemId, useSecretAccess, useSecrets, type AskItem, type Item, type NamedProject, type SecretAccess, type SecretItem } from './secrets-data.js';
import { Callout, FlowError, Hint, Note, refusalOf, Row, RowField, Rows, Section } from './team-kit.js';

type Scope = 'all' | 'team' | 'project';
const SCOPE_LABEL: Readonly<Record<Scope, string>> = { all: 'All', team: 'Team', project: 'Projects' };

/** What the viewer is asked for that they can still act on, and what waits for somebody else. */
interface Asked { entry: PersonalSecret; asked: PersonalSecretAsked }
const answerer = ({ askedBy }: PersonalSecretAsked): string => askedBy?.name ?? 'your Leads';

/** `whose`: You › Secrets & values (`yours`) or Team › Secrets & values (`team`). */
export function SecretsPage({ whose, heading, projects }: Pick<SettingsPageProps, 'projects'> & { whose: 'yours' | 'team'; heading: SettingsHeading }) {
  const access = useSecretAccess();
  if (access === null) return <SettingsCanvas {...heading}><EmptyState title="Loading secrets and values…" /></SettingsCanvas>;
  return <Secrets whose={whose} heading={heading} projects={projects} access={access} />;
}

function Secrets({ whose, heading, projects, access }: { whose: 'yours' | 'team'; heading: SettingsHeading; projects: readonly NamedProject[]; access: SecretAccess }) {
  // Whoever manages the team's secrets finds the projects' on the team's page, and only their own here.
  const own = whose === 'yours', shared = whose === 'team' || !access.team;
  const { project, pick, picker } = useSettingsProject(projects);
  const { item: openId, open, close } = useOpenItem();
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const data = useSecrets(projects, access, { shared, own });
  const [scope, setScope] = useState<Scope>('all');
  const [filter, setFilter] = useState('');
  const [showOff, setShowOff] = useState(false);
  const nameOf = (id: string): string => projects.find((entry) => entry.id === id)?.name ?? id;
  const flows = useSecretFlows({
    items: data.items, roles: data.roles, access, projects, picked: project, said, failed, refresh: data.refresh, left: close,
    opened: (kind, projectId, name) => { const id = itemId(kind, projectId, name); if (id !== openId) open(id); },
  });

  /** Whether the project has its own of the name, used there in place of the team's. */
  const replacedIn = (item: Item, projectId: string) => item.projectId === null && data.items.some((other) => other.kind === item.kind && other.projectId === projectId && other.name === item.name);
  const rowsOf = (item: Item): string => {
    const swap = project === null || item.kind === 'ask' ? null : replacedIn(item, project) ? 'Not used here: the project has its own'
      : item.projectId === project && data.items.some((other) => other.kind === item.kind && other.projectId === null && other.name === item.name && inProject(other, project)) ? 'Used here instead of the team’s' : null;
    const what = item.kind === 'value' ? `Plain value · ${item.value}` : item.kind === 'ask' ? askText(item)
      : item.uses === null ? null : usedText(item.uses, access.viewerId, nameOf);
    return [swap, item.kind === 'secret' && blockedIn(item, access, projects, data.items) !== null ? 'Your agents can’t use it' : null, what].filter((part) => part !== null).join(' · ');
  };
  const items = !shared ? [] : data.items.map((item) => ({ ...item, detail: rowsOf(item) }))
    // Members see a team secret where it reaches them.
    .filter((item) => access.team || item.kind !== 'secret' || item.projectId !== null || projects.some(({ id }) => item.on.has(id)));
  const words = filter.trim().toLowerCase();
  const whoOf = (item: Item): string => item.kind === 'value' ? 'Everyone' : whoCanUse(item.rule, data.roles, item.projectId === null);
  const onOf = (item: Item): string => item.projectId !== null ? '' : item.kind === 'value' ? 'All projects' : item.kind === 'secret' ? onInText(projects, new Set(item.on.keys()), 'Not in use') : '';
  const found = items.filter((item) => [item.name, item.detail, whoOf(item), onOf(item), item.projectId === null ? 'team' : nameOf(item.projectId), item.kind === 'ask' ? item.description : ''].join(' ').toLowerCase().includes(words));
  const within = (id: Scope) => found.filter((item) => (id === 'all' || (id === 'team') === (item.projectId === null)) && (project === null || inProject(item, project)));
  const shown = within(scope);
  const off = project === null || scope === 'project' ? [] : found.filter((item) => item.projectId === null && !inProject(item, project));
  const team = shown.filter((item) => item.projectId === null);
  const byProject = projects.map(({ id, name }): ListGroup<Item & { detail: string }> => { const rows = shown.filter((item) => item.projectId === id); return { title: `${name} · ${rows.length}`, items: rows }; });
  const teamGroup = { title: `The team’s · ${team.length}`, items: team };
  const groups = [...(own ? [...byProject, teamGroup] : [teamGroup, ...byProject]), ...(showOff && project !== null ? [{ title: `Not given to ${nameOf(project)} · ${off.length}`, items: off }] : [])];
  const columns: ListColumn<Item & { detail: string }>[] = [
    { id: 'on', label: 'On in', width: 150, cell: onOf, by: onOf },
    { id: 'who', label: 'Who can use it', width: 190, cell: whoOf, by: whoOf },
  ];

  const asks = !own ? [] : data.mine.flatMap((entry): Asked[] => {
    const asked = data.asked.find((candidate) => candidate.projectId === entry.projectId && candidate.name === entry.name);
    return asked === undefined ? [] : [{ entry, asked }];
  });
  const here = (entry: { projectId: string }) => project === null || entry.projectId === project;
  const missing = asks.filter(({ entry, asked }) => entry.value === null && asked.wanted);
  const toAdd = missing.filter(({ asked }) => asked.told === null || asked.told.answer !== null), waiting = missing.filter(({ entry, asked }) => asked.told !== null && asked.told.answer === null && here(entry));
  const told = shared ? data.told : [];
  const needs = toAdd.filter(({ entry }) => here(entry)).length + told.filter(here).length, elsewhere = toAdd.length + told.length - needs;
  const mine = data.mine.filter((entry) => entry.value !== null && here(entry) && [entry.name, entry.description, nameOf(entry.projectId)].join(' ').toLowerCase().includes(words));

  const actions = <AddButton access={access} projects={projects} team={whose === 'team'} onOpen={flows.open} />;
  const at = data.items.find(({ id }) => id === openId);
  const count = items.length + (own ? data.mine.filter((entry) => entry.value !== null).length : 0);
  const list = shared && (shown.length > 0 || (showOff && off.length > 0)) ? <ItemList label="Secrets and values" mono columns={columns} groups={groups} openId={openId} onOpen={open} /> : null;
  const nothing = words ? <EmptyState title={`Nothing matches “${filter.trim()}”`} action={<Button variant="tertiary" size="compact" onClick={() => setFilter('')}>Clear filter</Button>} />
    : <EmptyState title={`No secrets or values${project === null ? '' : ` in ${nameOf(project)}`} yet.`} description={whose === 'team' ? 'Add one the team shares, one for a project, or ask each person for their own.' : 'Your projects’ secrets appear here by name.'} action={whose === 'team' ? actions : undefined} />;
  return <SettingsCanvas {...heading} picker={picker} line={line} actions={actions}
    description={own && !access.team ? 'Passwords, tokens and plain settings for agents. Nobody can view a secret after it is saved.' : heading.description}
    panel={at && shared ? <ItemPanel key={at.id} item={at} items={data.items} access={access} projects={projects} picked={project} roles={data.roles} flows={flows} line={line} onClose={close} /> : null}>
    {data.failures.length ? <div className="mb-4 flex flex-col items-start gap-2">{data.failures.map((failure) => <FlowError key={failure}>{failure}</FlowError>)}<Button variant="tertiary" size="compact" onClick={() => void data.refresh()}>Try again</Button></div> : null}
    {needs + elsewhere > 0 ? <section aria-label="Needs you" className="mb-6 flex flex-col gap-4 rounded-xl bg-[color-mix(in_oklab,var(--warning)_10%,transparent)] px-4 py-3.5 shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--warning)_45%,transparent)]">
      {needs ? <h2 className="text-body font-semibold text-foreground">Needs you · {needs}</h2> : null}
      {toAdd.filter(({ entry }) => here(entry)).map(({ entry, asked }) => <AddMine key={`${entry.projectId}:${entry.name}`} entry={entry} asked={asked} project={nameOf(entry.projectId)} viewerId={access.viewerId} flows={flows} />)}
      {told.filter(here).map((entry) => <Told key={`${entry.projectId}:${entry.name}:${entry.person.principalId}`} told={entry} project={nameOf(entry.projectId)} onAnswer={() => flows.open({ kind: 'answer', told: entry })} />)}
      {elsewhere ? <p className="text-caption text-muted-foreground">{needs ? `${elsewhere} more` : `${elsewhere} ${elsewhere === 1 ? 'needs' : 'need'} you`} in other projects. <button type="button" className="underline underline-offset-2" onClick={() => pick(null)}>Show</button></p> : null}
    </section> : null}
    {waiting.length ? <div className="mb-6"><Section title={`Waiting for others · ${waiting.length}`}><Rows label="Waiting for others">{waiting.map(({ entry, asked }, index) => <Row key={`${entry.projectId}:${entry.name}`} index={index}
      title={<>Your <span className="font-mono">{entry.name}</span></>} description={`${nameOf(entry.projectId)} · You told ${answerer(asked)} you have none · ${asked.told ? formatRelativeTime(new Date(asked.told.at)) : ''}`}>
      <Button variant="tertiary" size="compact" aria-label={`Add your ${entry.name}`} onClick={() => flows.open({ kind: 'mine', entry })}>Add it…</Button>
    </Row>)}</Rows></Section></div> : null}
    <ListBar>
      {whose === 'team' && items.length ? <ListTabs<Scope> label="Belongs to" tabs={(['all', 'team', 'project'] as const).map((id) => ({ id, label: SCOPE_LABEL[id], count: within(id).length }))} current={scope} onPick={setScope} /> : null}
      <ListFilter rows={count} value={filter} onChange={setFilter} label="Filter secrets and values" />
    </ListBar>
    {data.loading ? <EmptyState title="Loading secrets and values…" /> : <div className="flex flex-col gap-8">
      {!own ? null : mine.length || shared ? <Section title={`Your secrets · ${mine.length}`} description={<>Used instead of a shared secret with the same name, only while you’re <Term of="driving">driving</Term>. Nobody else can use them.</>}>
        {mine.length ? <Rows label="Your secrets">{mine.map((entry, index) => <Mine key={`${entry.projectId}:${entry.name}`} index={index} entry={entry} project={nameOf(entry.projectId)} roles={data.roles} flows={flows} />)}</Rows>
          : <Note>{words ? 'None match.' : project === null ? 'You haven’t saved one.' : `You haven’t saved one for ${nameOf(project)}.`}</Note>}
      </Section> : toAdd.length || waiting.length ? null : <EmptyState title="Nothing is waiting on you." description="When a project needs a secret from you, it appears here." />}
      {!shared ? null : own ? items.length === 0 ? null : <Section title={`From your projects · ${shown.length}`} description={rightsText(access, projects)}>{list ?? nothing}</Section> : list ?? nothing}
      {off.length && project !== null ? <div><Button variant="ghost" size="compact" aria-expanded={showOff} onClick={() => setShowOff((now) => !now)}>{showOff ? 'Hide' : 'Show'} {off.length} not given to {nameOf(project)}</Button></div> : null}
    </div>}
    {flows.dialogs}
  </SettingsCanvas>;
}

/** Whether the item is the project's, or reaches it. */
function inProject(item: Item, projectId: string): boolean {
  return item.projectId === projectId || (item.projectId === null && (item.kind === 'value' || (item.kind === 'secret' && item.on.has(projectId))));
}
/** A project of the viewer's in which nobody lets their agents use the secret, when that is so wherever it is used; null
 * when they can use it somewhere, or it is on nowhere. */
function blockedIn(item: SecretItem, access: SecretAccess, projects: readonly NamedProject[], items: readonly Item[]): string | null {
  const places = projects.filter(({ id }) => inProject(item, id) && !(item.projectId === null && items.some((other) => other.kind === 'secret' && other.projectId === id && other.name === item.name))).map(({ id }) => id);
  return places.some((id) => ruleAdmits(item.rule, id, { accountRole: access.accountRole, projectRole: access.roleIn(id) })) ? null : places[0] ?? null;
}
/** "Set by 3 of 4 · waiting: Mina"; without the names while they can't be read. */
function askText({ who, filled }: AskItem): string {
  if (who === null) return `Set by ${filled}`;
  const people = who.people.filter(({ state }) => state !== 'excused'), left = people.filter(({ state }) => state !== 'set');
  return `Set by ${people.length - left.length} of ${people.length}${left.length ? ` · waiting: ${left.map(({ name }) => name).join(', ')}` : ''}`;
}
function usedText(uses: readonly SecretUseView[], viewerId: string, nameOf: (projectId: string) => string): string {
  const [first, ...others] = uses;
  return first === undefined ? 'Nothing uses it yet' : `Used by ${wordsOf(first, viewerId, nameOf).name}${others.length ? ` +${others.length}` : ''}`;
}
/** What a Member may do with their projects' secrets. */
function rightsText(access: SecretAccess, projects: readonly NamedProject[]): string {
  const led = projects.filter(({ id }) => access.may(id, 'secrets.rules')), edited = projects.filter(({ id }) => access.may(id, 'secrets.edit') && !access.may(id, 'secrets.rules'));
  return [led.length ? `You manage the secrets of ${andList(led.map(({ name }) => name))}.` : '', edited.length ? `You can add, replace and delete the secrets of ${andList(edited.map(({ name }) => name))}. Leads set who can use them.` : ''].filter(Boolean).join(' ') || 'Leads manage these.';
}

function AddButton({ access, projects, team, onOpen }: { access: SecretAccess; projects: readonly NamedProject[]; team: boolean; onOpen(flow: SecretFlow): void }) {
  // The page of someone who manages the team's secrets under You holds only their own.
  if (!team && access.team) return null;
  const may = (action: 'secrets.edit' | 'project.settings' | 'secrets.rules') => projects.some(({ id }) => access.may(id, action));
  const choices: { label: string; flow: SecretFlow }[] = [
    ...(team ? [{ label: 'Team secret…', flow: { kind: 'add', what: 'secret', team: true } } as const, { label: 'Team value…', flow: { kind: 'add', what: 'value', team: true } } as const] : []),
    ...(may('secrets.edit') ? [{ label: 'Project secret…', flow: { kind: 'add', what: 'secret', team: false } } as const] : []),
    ...(may('project.settings') ? [{ label: 'Project value…', flow: { kind: 'add', what: 'value', team: false } } as const] : []),
    ...(may('secrets.rules') ? [{ label: 'Ask each person for their own…', flow: { kind: 'ask', item: null } } as const] : []),
  ];
  const [only, ...others] = choices;
  if (only === undefined) return null;
  if (others.length === 0) return <Button variant="primary" leadingIcon={glyph(Plus)} onClick={() => onOpen(only.flow)}>Add a project secret…</Button>;
  return <DropdownMenu>
    <DropdownTrigger render={<Button variant="primary" leadingIcon={glyph(Plus)} trailingIcon={glyph(ChevronDown)}>Add</Button>} />
    <DropdownContent className="w-[260px]" align="end" sideOffset={4}>{choices.map(({ label, flow }, index) => <MenuItem key={label} index={index} label={label} onSelect={() => onOpen(flow)} />)}</DropdownContent>
  </DropdownMenu>;
}

/** A value the viewer hasn't added: the field is right there. */
function AddMine({ entry, asked, project, viewerId, flows }: Asked & { project: string; viewerId: string; flows: SecretFlows }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const by = asked.askedBy?.principalId === viewerId ? 'you' : asked.askedBy?.name ?? 'a Lead';
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!value) { setError('Paste it here first.'); return; }
    setSaving(true);
    setError(await flows.addMine(entry, value));
    setSaving(false);
  };
  return <form className="flex flex-col gap-1 text-caption text-foreground [overflow-wrap:anywhere]" aria-label={`Add your ${entry.name}`} onSubmit={(event) => void save(event)}>
    <span className="text-body font-medium">Add your <span className="font-mono">{entry.name}</span></span>
    <span className="text-muted-foreground">{project}</span>
    {asked.told?.answer ? <span>{asked.told.answer.by} answered: “{asked.told.answer.text}”</span> : null}
    <span>{entry.description}</span>
    <span>Asked by {by} for {project}. Until you add it, your work there uses a shared {entry.name}, if there is one.</span>
    <div className="flex flex-wrap items-start gap-2 py-1">
      <RowField className="min-w-52 flex-1" type="password" label={`Your ${entry.name}`} placeholder="Paste it here" value={value} onChange={(next) => { setValue(next); setError(null); }} error={error} />
      <Button variant="tertiary" type="submit" loading={saving} disabled={saving}>Save</Button>
      {by === 'you' ? null : <Button variant="ghost" type="button" disabled={saving} onClick={() => flows.open({ kind: 'none', entry, to: answerer(asked) })}>I don’t have one: ask {answerer(asked)}…</Button>}
    </div>
    <span className="text-muted-foreground">Nobody can view it after you save it, including you. It is used only in <Term of="workspace">workspaces</Term> you’re <Term of="driving">driving</Term>.</span>
  </form>;
}
/** Someone who told the viewer they have none. */
function Told({ told, project, onAnswer }: { told: SecretAskTold; project: string; onAnswer(): void }) {
  return <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-caption text-foreground [overflow-wrap:anywhere]">
    <span className="flex min-w-52 flex-1 flex-col gap-1"><span className="text-body font-medium">{told.person.name} has no <span className="font-mono">{told.name}</span></span><span className="text-muted-foreground">{project}</span>
      <span>{told.note ? `“${told.note}”` : 'They left no note.'} They wait to hear where to get one, or that they don’t need it.</span></span>
    <Button variant="tertiary" aria-label={`Answer ${told.person.name} about ${told.name}…`} onClick={onAnswer}>Answer…</Button>
  </div>;
}

/** One of the viewer's own, with the rule it follows. */
function Mine({ entry, project, roles, flows, index }: { entry: PersonalSecret; project: string; roles: readonly NamedRole[]; flows: SecretFlows; index: number }) {
  const rule = SecretRuleSchema.parse(entry.narrowed ?? entry.bound);
  const applies = rule.projectRoles.find(({ projectId }) => projectId === entry.projectId)?.applies;
  const only = applies === undefined || (applies.base && applies.workspaces) ? '' : applies.base ? ', only for the project agent' : ', only for workspaces';
  const changes: { label: string; run(): void }[] = [
    { label: 'Limit where it’s used…', run: () => flows.open({ kind: 'limit', entry }) },
    ...(entry.narrowed ? [{ label: `Use ${project}’s rule`, run: () => flows.unlimit(entry) }] : []),
    { label: 'Delete…', run: () => flows.open({ kind: 'forget', entry }) },
  ];
  return <Row index={index} title={<span className="flex flex-wrap items-center gap-x-1.5"><span className="font-mono">{entry.name}</span><span className="font-normal text-muted-foreground">· {project}</span></span>} description={entry.description}
    extra={<span className="text-caption text-muted-foreground">{entry.narrowed ? 'Limited by you' : `${project}’s rule`}: {whoCanUse(rule, roles, false)}{rule.whileHolding ? ', while you’re driving' : ''}. {givenText(rule.delivery)}{only}. {entry.value ? `Saved ${formatRelativeTime(new Date(entry.value.updatedAt))}.` : ''}</span>}>
    <Button variant="tertiary" size="compact" aria-label={`Replace your ${entry.name}…`} onClick={() => flows.open({ kind: 'mine', entry })}>Replace…</Button>
    <DropdownMenu>
      <DropdownTrigger render={<Button variant="tertiary" size="icon-compact" aria-label={`More for your ${entry.name}`}><DotsHorizontal width={16} height={16} strokeWidth={1.5} /></Button>} />
      <DropdownContent className="w-[240px]" align="end" sideOffset={4}>{changes.map(({ label, run }, at) => <MenuItem key={label} index={at} label={label} onSelect={run} />)}</DropdownContent>
    </DropdownMenu>
  </Row>;
}

/** Where a use opens, on the page of it the viewer has. */
function addressOf(use: SecretUseView, team: boolean, viewerId: string): URL {
  if (use.projectId !== null && (use.kind === 'automation' || use.kind === 'environment')) return projectSettingsUrl(use.projectId, use.kind === 'automation' ? 'automations' : 'environment');
  const mine = use.owner?.principalId === viewerId;
  const page: SettingsPageId = use.kind === 'script' ? team && !mine ? 'approved-scripts' : 'my-scripts' : team && !mine ? 'plugins' : 'my-plugins';
  const url = settingsForUrl(page, null);
  url.searchParams.set(SETTINGS_ITEM_PARAM, use.id);
  return url;
}
function UsedBy({ item, access, projects }: { item: SecretItem | AskItem; access: SecretAccess; projects: readonly NamedProject[] }) {
  const nameOf = (id: string): string => projects.find((project) => project.id === id)?.name ?? id;
  const { uses } = item;
  // Someone who builds may start a script everyone in the project shares, and its run fails when they can't use this.
  const engineer = item.projectId ?? projects.find(({ id }) => inProject(item, id))?.id ?? null;
  const shut = engineer === null || ruleAdmits(item.rule, engineer, { accountRole: 'member', projectRole: 'engineer' }) ? [] : (uses ?? []).filter((use) => use.kind === 'script' && use.owner === null);
  return <PanelSection title={uses === null ? 'Used by' : `Used by · ${uses.length}`}>
    {uses === null ? <Hint>GitSpace couldn’t read what uses it.</Hint> : uses.length === 0 ? <Hint>Nothing you can see.</Hint> : <ul className="flex flex-col gap-1.5">{uses.map((use) => {
      const { name, where } = wordsOf(use, access.viewerId, nameOf), url = addressOf(use, access.team, access.viewerId);
      return <li key={`${use.kind}:${use.id}`} className="flex items-baseline justify-between gap-3">
        <a href={`${url.pathname}${url.search}`} className={`min-w-0 underline underline-offset-2 [overflow-wrap:anywhere] ${use.kind === 'script' ? 'font-mono' : ''}`}
          onClick={(event) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); navigateProductUrl(url); }}>{name}</a>
        <span className="shrink-0 text-caption text-muted-foreground">{where}{use.ranAt === null ? '' : `, ran ${formatRelativeTime(new Date(use.ranAt))}`}</span>
      </li>;
    })}</ul>}
    {shut.length ? <Hint>Engineers can start {andList(shut.map(({ name }) => name))}, but their runs fail: they can’t use this secret.</Hint> : null}
    <Hint>Other people’s own scripts aren’t listed here.</Hint>
  </PanelSection>;
}

/** One secret, value or ask. */
function ItemPanel({ item, items, access, projects, picked, roles, flows, line, onClose }: {
  item: Item; items: readonly Item[]; access: SecretAccess; projects: readonly NamedProject[]; picked: string | null; roles: readonly NamedRole[]; flows: SecretFlows; line: ReactNode; onClose(): void;
}) {
  const nameOf = (id: string): string => projects.find((project) => project.id === id)?.name ?? 'Another project';
  const { projectId, name } = item;
  const team = projectId === null;
  const busy = flows.busy(item.id);
  const may = (action: 'secrets.edit' | 'secrets.rules' | 'project.settings') => team ? access.team : access.may(projectId, action);
  const badge = team ? <ScopeBadge whose="team" /> : <Badge color="teal">{nameOf(projectId)}</Badge>;
  const button = (label: string, flow: SecretFlow, className?: string) => <Button key={label} variant={className ? 'ghost' : 'tertiary'} size="compact" className={className} disabled={busy} onClick={() => flows.open(flow)}>{label}</Button>;
  const danger = 'ml-auto text-destructive';
  // The other one of the name: the team's, or the projects' that have their own.
  const twins = items.filter((other) => other.kind === item.kind && other.name === name && (team ? other.projectId !== null && inProject(item, other.projectId) : other.projectId === null && inProject(other, projectId)));
  const replaced = twins.length === 0 || item.kind === 'ask' ? null
    : <Callout title={team ? `${andList(twins.flatMap((twin) => twin.projectId === null ? [] : [nameOf(twin.projectId)]))} ${twins.length > 1 ? 'have their' : 'has its'} own ${name}, used there instead of this one.` : `Used in ${nameOf(projectId)} instead of the team’s ${name}.`} />;
  const shared = { id: item.id, title: name, mono: true, badge, line, onClose };
  if (item.kind === 'value') return <SidePanel {...shared} detail="Plain value, not a secret" footer={may('project.settings') ? <>{button('Edit…', { kind: 'edit', item })}{button('Delete…', { kind: 'delete', item }, danger)}</> : null}>
    {replaced}
    <PanelSection title="Value"><code className="whitespace-pre-wrap rounded-lg bg-muted px-3 py-2 font-mono text-caption [overflow-wrap:anywhere]">{item.value}</code>
      <Hint>{team ? 'Every project’s agents see it, unless a project sets its own.' : `Agents in ${nameOf(projectId)} see it.`}{may('project.settings') ? '' : ` ${team ? 'Owners and Admins' : 'Leads'} can change it.`}</Hint></PanelSection>
  </SidePanel>;
  const who = <PanelSection title="Who can use it"><RuleFacts rule={item.rule} roles={roles} team={team} nameOf={nameOf} />
    {team ? <Hint>Turning it on in another project lets nobody new use it.</Hint> : null}
    {may('secrets.rules') ? null : <Hint>{team ? 'Owners and Admins set this.' : 'Leads set this.'}</Hint>}
  </PanelSection>;
  const uses = <UsedBy item={item} access={access} projects={projects} />;
  if (item.kind === 'ask') return <SidePanel {...shared} detail="Each person adds their own" footer={<>{button('Edit…', { kind: 'ask', item })}{button('Change who can use it…', { kind: 'ask-who', item })}{button('Stop asking…', { kind: 'stop', item }, danger)}</>}>
    <AskPeople item={item} project={nameOf(item.projectId)} flows={flows} busy={busy} />{who}{uses}
  </SidePanel>;
  const blocked = blockedIn(item, access, projects, items), role = blocked === null ? null : access.roleIn(blocked);
  const hidden = [...item.on.keys()].filter((id) => !projects.some((project) => project.id === id)).length;
  const footer = [
    may('secrets.edit') ? button('Replace…', { kind: 'replace', item }) : null,
    may('secrets.rules') ? button('Change who can use it…', { kind: 'who', item }) : access.team ? button(item.rule.shellForbidden ? 'Allow a shell…' : 'Never in a shell…', { kind: 'shell', item }) : null,
    team && access.team && item.on.size > hidden ? <Button key="off" variant="tertiary" size="compact" disabled={busy} onClick={() => flows.turnOff(item)}>{hidden ? 'Turn off in your projects' : 'Turn off everywhere'}</Button> : null,
    may('secrets.edit') ? button('Delete…', { kind: 'delete', item }, danger) : null,
  ].filter((entry) => entry !== null);
  return <SidePanel {...shared} detail={`Secret · saved ${formatRelativeTime(new Date(item.updatedAt))} · revision ${item.revision}`} footer={footer.length ? <>{footer}</> : null}>
    {blocked === null ? null : <Callout title="Your agents can’t use it."><span>It is for {whoCanUse(item.rule, roles, team)}{role === null ? '' : `, and your role in ${nameOf(blocked)} is ${roles.find((entry) => entry.roleId === role)?.name ?? role}`}. {may('secrets.rules') ? 'You can change that below.' : `Ask ${team ? 'an Owner or Admin' : 'a Lead'} to change that.`}</span></Callout>}
    {replaced}
    {team ? <PanelSection title="On in">
      {item.on.size === 0 ? <p>Not in use.{access.team ? ' Choose a project to give it to.' : ''}</p> : null}
      <OnIn key={item.id} projects={projects} picked={picked} setAt={(id) => item.on.get(id) ?? null} may={() => access.team} disabled={busy} onSet={(id, place) => flows.setPlace(item, id, place ?? 'off')}
        everywhere={{ label: (count) => `Give it to all ${count} projects…`, onPick: () => flows.open({ kind: 'give', item }) }} />
      {hidden ? <Hint>Also on in {hidden} {hidden === 1 ? 'project' : 'projects'} you’re not in.</Hint> : null}
      {access.team ? null : <Hint>Owners and Admins choose the projects.</Hint>}
    </PanelSection> : null}
    {who}{uses}
  </SidePanel>;
}

/** Who a project's ask waits for, and who said they have none. */
function AskPeople({ item, project, flows, busy }: { item: AskItem; project: string; flows: SecretFlows; busy: boolean }) {
  const { who } = item;
  const people = who?.people ?? [];
  const names = (...states: string[]) => people.filter(({ state }) => states.includes(state)).map(({ name }) => name).join(', ');
  const wanted = people.filter(({ state }) => state !== 'excused').length, set = people.filter(({ state }) => state === 'set').length;
  const told = people.filter(({ state }) => state === 'told'), answered = people.filter(({ state }) => state === 'answered'), excused = people.filter(({ state }) => state === 'excused');
  const line = (label: string, content: ReactNode) => <div key={label} className="grid grid-cols-[7rem_1fr] gap-x-4"><dt className="text-caption text-muted-foreground">{label}</dt><dd className="min-w-0 break-words">{content}</dd></div>;
  return <PanelSection title="What each person adds">
    <p className="[overflow-wrap:anywhere]">{item.description}</p>
    {who === null ? <Hint>{item.filled} added theirs. GitSpace couldn’t read who.</Hint> : <dl className="flex flex-col gap-1.5">
      {line('Set by', `${set} of ${wanted}${set ? `: ${names('set')}` : ''}`)}
      {names('waiting') ? line('Waiting for', names('waiting')) : null}
      {answered.map((person) => line(person.name, `Told: “${person.answer}”`))}
      {told.map((person) => line(person.name, <span className="flex flex-col items-start gap-1">{person.note ? `Has none: “${person.note}”` : 'Has none.'}
        <Button variant="tertiary" size="compact" aria-label={`Answer ${person.name}…`} disabled={busy} onClick={() => flows.open({ kind: 'answer', told: { projectId: item.projectId, name: item.name, description: item.description, person: { principalId: person.principalId, name: person.name }, note: person.note, at: '' } })}>Answer…</Button></span>))}
      {excused.map((person) => line(person.name, <span className="flex flex-col items-start gap-1">Doesn’t need one.<Button variant="tertiary" size="compact" aria-label={`Ask ${person.name} again`} disabled={busy} onClick={() => flows.askAgain(item, person)}>Ask again</Button></span>))}
    </dl>}
    <Hint>Nobody sees what another person saved. {project} asks whoever can use it.</Hint>
  </PanelSection>;
}
