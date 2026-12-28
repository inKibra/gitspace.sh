// The dialogs of Team › Inference: setting a profile up, renaming, deleting and moving projects between profiles, who a
// change is for, adding providers and model servers, and a profile's roles. Each says what stops before it does.
import { ROLE_NOTE_MAX, roleLabel, type ProfileForm } from '@gitspace/protocol/inference-profiles';
import { Button, InputField, InputGroup } from '@gitspace/ui';
import { useState, type ReactNode } from 'react';
import { teamAccounts, useAutomations } from './inference-accounts.js';
import { changed, type Desk, type OpenProfile } from './inference-desk.js';
import { TextArea } from './fields.js';
import { AllowList, AutomationsNote, Choose, FindModel, Labelled, LostList, ModelSelect, StopsNote } from './inference-kit.js';
import {
  all, aliasOf, allowedModels, allowing, defaultProfile, held, isBuiltInRole, listed, listedProvider, listedProviders, mainModel, paysText, percentLimit, places, plural, profileOfProject, roleIdOf, roleIds, roleNote, roleOf, roleSelector, runsOn, sameElsewhere, stopsIn,
  withRoleBack, withRoleLimit, withRoleModel, withRoleNote, withRoleThinking, type ProfileChange, type RoleAutomation, type Running, type Thinking,
} from '@gitspace/protocol/inference-model';
import { useRefreshNeedsYou } from '../inbox/data.js';
import { THINKING, backChoices, limitMenu, losing, thinkingOf, usesOf, useTeamConnections, type InferenceFlow } from './inference-parts.js';
import { ConnectionRows, DraftProviders } from './inference-providers.js';
import { SERVER_APIS, serverConfig, serverForm, serverOf, withServer, type ServerErrors, type ServerForm } from './inference-server.js';
import { ActionDialog, ChipPicker, ChoiceCards, Facts, Field, FlowDialog, FlowError, Hint, refusalOf, Row, Rows } from './team-kit.js';

type FlowOf<Kind extends InferenceFlow['kind']> = Extract<InferenceFlow, { kind: Kind }>;
interface DialogProps<Kind extends InferenceFlow['kind']> { desk: Desk; flow: FlowOf<Kind>; onClose(): void }
const EMPTY: ProfileForm = { settings: { enabledModels: [] }, roleNotes: {}, ownModels: true };
const BLANK_NAME = 'Give it a name.';
const Text = ({ children }: { children: ReactNode }) => <p className="text-body text-foreground [text-wrap:pretty]">{children}</p>;

/** Closes the dialog once `change` is made; answers its refusal. */
const closing = (change: Promise<string | null>, onClose: () => void): Promise<string | null> => change.then((refusal) => { if (refusal === null) onClose(); return refusal; });
const nameRefusal = (desk: Desk, name: string, except: string | null): string | null => !name.trim() ? BLANK_NAME
  : desk.team.profiles.some((profile) => profile.id !== except && profile.name.toLowerCase() === name.trim().toLowerCase()) ? 'Another inference profile has that name.' : null;

/** What stops in projects that move, each from the profile it uses, or (`from`) one named, to another. */
function stopping(desk: Desk, moves: readonly { projectId: string; to: Running | null; from?: Running | null }[], automations: readonly RoleAutomation[]): string[] {
  return moves.flatMap(({ projectId, to, from }) => {
    const now = from ?? desk.open(profileOfProject(desk.team, projectId)?.id ?? '');
    return now && to ? stopsIn(desk.nameOf(projectId), now, to, automations.filter((automation) => automation.projectId === projectId)) : [];
  });
}

// ── A profile's name, projects and end ──
function RenameDialog({ desk, flow: { profileId }, onClose }: DialogProps<'rename' | 'delete' | 'default' | 'allow'>) {
  const was = desk.team.profiles.find(({ id }) => id === profileId)?.name ?? '';
  const [name, setName] = useState(was);
  const act = async () => {
    const next = name.trim(), wrong = nameRefusal(desk, next, profileId);
    if (wrong) return wrong;
    if (next === was) { onClose(); return null; }
    const call = (to: string) => desk.inference.save(profileId, (form) => form, to);
    return closing(desk.act(() => call(next), `It is called ${next} now.`, async () => { await call(was); }), onClose);
  };
  return <ActionDialog id="rename-profile" title={`Rename ${was}`} description="Its projects and connections stay." label="Rename" ready={name.trim() !== ''} act={act} onClose={onClose}>
    <Field label="Name" value={name} onChange={setName} />
  </ActionDialog>;
}

function DeleteDialog({ desk, flow: { profileId }, onClose, onGone }: DialogProps<'rename' | 'delete' | 'default' | 'allow'> & { onGone(): void }) {
  const used = desk.usedIn(profileId), { read } = useAutomations(used), profile = desk.team.profiles.find(({ id }) => id === profileId), to = defaultProfile(desk.team), next = to ? desk.open(to.id) : null;
  const count = desk.reads.reads.get(profileId)?.accounts.length ?? 0, names = used.map(desk.nameOf), name = profile?.name ?? '';
  return <ActionDialog id="delete-profile" title={`Delete ${name}?`} label="Delete profile" act={async () => {
    const refusal = await closing(desk.act(() => desk.inference.remove(profileId), `${name} is deleted.`), onClose);
    if (refusal === null) onGone();
    return refusal;
  }} onClose={onClose}>
    <Text>{used.length ? `${places(names)} ${used.length === 1 ? 'uses' : 'use'} the team’s default, ${to?.name ?? ''}, from the next message.` : 'No project uses it.'}</Text>
    {count ? <Text>{count === 1 ? 'Its connection is' : `Its ${count} connections are`} turned off. Work running on {count === 1 ? 'it' : 'them'} now may fail.</Text> : null}
    {desk.team.assistant.profileId === profileId ? <Text>The GitSpace assistant uses the team’s default then.</Text> : null}
    <StopsNote lines={stopping(desk, used.map((projectId) => ({ projectId, to: next })), read?.automations ?? [])} />
    {used.length ? <AutomationsNote read={read} nameOf={desk.nameOf} /> : null}
  </ActionDialog>;
}

function DefaultDialog({ desk, flow: { profileId }, onClose }: DialogProps<'rename' | 'delete' | 'default' | 'allow'>) {
  const moving = desk.team.assignments.filter(({ followsDefault }) => followsDefault).map(({ projectId }) => projectId), { read } = useAutomations(moving);
  const now = defaultProfile(desk.team), open = desk.open(profileId), name = desk.team.profiles.find(({ id }) => id === profileId)?.name ?? '', runs = open ? runsOn(open.profile, open.on) : null;
  return <ActionDialog id="default-profile" title={`Make ${name} the team’s default?`} label="Make it the default" act={() => closing(desk.act(() => desk.inference.makeDefault(profileId), `${name} is the team’s default.`, now ? () => desk.inference.makeDefault(now.id) : undefined), onClose)} onClose={onClose}>
    <Text>{moving.length ? `${places(moving.map(desk.nameOf))} ${moving.length > 1 ? 'follow' : 'follows'} the default, so ${moving.length > 1 ? 'they use' : 'it uses'} ${name} from the next message.` : 'No project follows the default now.'} New projects use it too. {now?.name} stays, for projects you give it to.</Text>
    {desk.team.assistant.profileId === null && open ? <Text>The GitSpace assistant follows the default too, so it {runs ? `answers with ${open.profile.catalog.full(runs)}` : 'can’t answer until the team connects something Main uses'}.</Text> : null}
    <StopsNote lines={stopping(desk, moving.map((projectId) => ({ projectId, to: open })), read?.automations ?? [])} />
    {moving.length ? <AutomationsNote read={read} nameOf={desk.nameOf} /> : null}
  </ActionDialog>;
}

/** Gives a project a profile, or (`to` null) lets it follow the team's default, with its Undo. */
function giveProfile(desk: Desk, projectId: string, to: string | null): Promise<string | null> {
  const { team, inference } = desk, was = team.assignments.find((entry) => entry.projectId === projectId), name = team.profiles.find(({ id }) => id === to)?.name;
  return desk.act(() => inference.use(projectId, to), `${desk.nameOf(projectId)} uses ${name ?? `the team’s default, ${defaultProfile(team)?.name ?? ''}`}.`, was ? () => inference.use(projectId, was.followsDefault ? null : was.profileId) : undefined);
}
function MoveDialog({ desk, flow: { projectId, to }, onClose }: DialogProps<'move'>) {
  const { read } = useAutomations([projectId]), target = to ?? desk.team.defaultProfileId, name = desk.team.profiles.find(({ id }) => id === target)?.name ?? '';
  return <ActionDialog id="move-project" title={`Move ${desk.nameOf(projectId)} to ${name}?`} label="Move it" act={() => closing(giveProfile(desk, projectId, to), onClose)} onClose={onClose}>
    <StopsNote lines={stopping(desk, [{ projectId, to: desk.open(target) }], read?.automations ?? [])} />
    <AutomationsNote read={read} nameOf={desk.nameOf} />
  </ActionDialog>;
}
/** Moves a project at once, or asks first when something in it would stop. */
export async function moveProject(desk: Desk, projectId: string, to: string | null, automations: readonly RoleAutomation[], onFlow: (flow: InferenceFlow) => void): Promise<void> {
  const target = desk.open(to ?? desk.team.defaultProfileId), now = profileOfProject(desk.team, projectId)?.id;
  if (target && now !== target.stored.id && stopping(desk, [{ projectId, to: target }], automations).length) onFlow({ kind: 'move', projectId, to });
  else await giveProfile(desk, projectId, to);
}
/** The choices of a project's profile: the team's default, by name, then each. */
export function profileChoices(desk: Desk): { id: string; label: string }[] {
  return [{ id: '', label: `Team default (${defaultProfile(desk.team)?.name ?? ''})` }, ...desk.team.profiles.filter(({ id }) => id !== desk.team.defaultProfileId).map(({ id, name }) => ({ id, label: name }))];
}

function ProjectsDialog({ desk, onClose }: DialogProps<'projects'>) {
  const { team } = desk, { read } = useAutomations(desk.projectIds);
  const [picked, setPicked] = useState(() => Object.fromEntries(team.assignments.map(({ projectId, profileId, followsDefault }) => [projectId, followsDefault ? '' : profileId])));
  const moved = team.assignments.filter(({ projectId, profileId, followsDefault }) => picked[projectId] !== undefined && picked[projectId] !== (followsDefault ? '' : profileId));
  const targetOf = (projectId: string) => desk.open(picked[projectId] || team.defaultProfileId);
  const act = async () => {
    const [only] = moved;
    if (!only) { onClose(); return null; }
    const back = moved.map(({ projectId, profileId, followsDefault }) => ({ projectId, to: followsDefault ? null : profileId }));
    return closing(desk.act(async () => { for (const { projectId } of moved) await desk.inference.use(projectId, picked[projectId] || null); },
      moved.length === 1 ? `${desk.nameOf(only.projectId)} uses ${targetOf(only.projectId)?.stored.name ?? 'another profile'}.` : `${moved.length} projects changed their profile.`,
      async () => { for (const { projectId, to } of back) await desk.inference.use(projectId, to); }), onClose);
  };
  return <ActionDialog id="choose-projects" title="Which profile each project uses" description="A change counts from the next message." label="Save" ready={moved.length > 0} act={act} onClose={onClose}>
    <Rows label="Projects">{team.assignments.map(({ projectId }) => {
      const target = targetOf(projectId), main = target ? mainModel(target.profile) : null;
      return <Row key={projectId} title={desk.nameOf(projectId)} description={target ? `Main: ${main ? target.profile.catalog.full(main) : 'not chosen'}` : undefined}>
        <Choose className="w-52" label={`Profile for ${desk.nameOf(projectId)}`} value={picked[projectId] ?? ''} choices={profileChoices(desk)} onChange={(id) => setPicked((now) => ({ ...now, [projectId]: id }))} />
      </Row>;
    })}</Rows>
    <StopsNote lines={stopping(desk, moved.filter(({ projectId, profileId }) => targetOf(projectId)?.stored.id !== profileId).map(({ projectId }) => ({ projectId, to: targetOf(projectId) })), read?.automations ?? [])} />
    {moved.length ? <AutomationsNote read={read} nameOf={desk.nameOf} /> : null}
  </ActionDialog>;
}

// ── A change to a profile that stops something ──
function SplitDialog({ desk, flow: { profileId, change }, onClose, onFlow }: DialogProps<'split'> & { onFlow(flow: InferenceFlow): void }) {
  const used = desk.usedIn(profileId), { read } = useAutomations(used), open = desk.open(profileId);
  const [how, setHow] = useState(used.length > 1 ? '' : 'all');
  const [projectId, setProjectId] = useState(used[0] ?? '');
  if (!open) return null;
  const lines = stopping(desk, used.map((id) => ({ projectId: id, from: open, to: { profile: changed(open, change.change), on: open.on } })), read?.automations ?? []);
  const forAll = () => closing(desk.save(profileId, `${change.text} in ${open.stored.name}.`, change.change), onClose);
  if (used.length < 2) return <ActionDialog id="change-role" title={`${change.text}?`} label="Change" act={forAll} onClose={onClose}><StopsNote lines={lines} /><AutomationsNote read={read} nameOf={desk.nameOf} /></ActionDialog>;
  return <ActionDialog id="who-for" title="Who is this change for?" description={`${change.text}. ${used.length} projects use ${open.stored.name}.`} label={how === 'only' ? 'Next' : 'Change'} ready={how !== ''} onClose={onClose}
    act={async () => {
      if (how === 'all') return forAll();
      onFlow({ kind: 'new', from: profileId, copy: false, name: desk.nameOf(projectId), projectIds: [projectId], change });
      return null;
    }}>
    <ChoiceCards label="Who it is for" value={how} onChange={setHow} choices={[
      { id: 'all', title: `Change it for ${places(used.map(desk.nameOf))}`, detail: 'From the next message.' },
      { id: 'only', title: 'Only one project…', detail: `It gets a profile of its own, a copy with this change. The ${used.length > 2 ? 'others stay' : 'other stays'} as before.` },
    ]} />
    {how === 'only' ? <Labelled label="Which project"><Choose label="Which project" value={projectId} choices={used.map((id) => ({ id, label: desk.nameOf(id) }))} onChange={setProjectId} /></Labelled> : null}
    {how === 'all' ? <><StopsNote lines={lines} /><AutomationsNote read={read} nameOf={desk.nameOf} /></> : null}
  </ActionDialog>;
}

function UntickDialog({ desk, flow: { profileId, what, text, change, lost, gone }, onClose }: DialogProps<'untick'>) {
  const used = desk.usedIn(profileId), name = desk.team.profiles.find(({ id }) => id === profileId)?.name ?? '';
  return <ActionDialog id="stop-allowing" title={`Stop allowing ${what}?`} label="Stop allowing it" act={() => closing(desk.save(profileId, text, change), onClose)} onClose={onClose}>
    {lost.length ? <>{used.length ? <Text>{name} is used in {places(used.map(desk.nameOf))}.</Text> : null}<LostList title="What this changes" lost={lost} /></> : <Hint>No role uses it now.</Hint>}
    {gone ? <Text>The team’s connection to {gone} stays, and nothing uses it. You can remove it from the profile with its connections.</Text> : null}
  </ActionDialog>;
}
/** Takes a provider out of a profile: its models leave the list first, so that nothing starts on it any more, then its
 * connections go. Deleting a connection can't be undone, so only one that had none comes with an Undo. */
function DropProviderDialog({ desk, flow: { profileId, provider: id }, onClose }: DialogProps<'dropProvider'>) {
  const used = desk.usedIn(profileId), { read } = useAutomations(used), refreshNeeds = useRefreshNeedsYou(), open = desk.open(profileId);
  if (!open) return null;
  const { stored, profile } = open, { name, connect } = profile.catalog.provider(id), change = allowing(profile.catalog.providers, id, []);
  const accounts = open.read.accounts.filter((account) => account.provider === id), lost = losing(desk, open, change, read?.automations ?? []), text = `${name} is removed from ${stored.name}.`;
  const act = async (): Promise<string | null> => {
    if (!accounts.length) return closing(desk.save(profileId, text, change), onClose);
    const refusal = await desk.act(async () => {
      try {
        if (listedProviders(profile).some(({ provider }) => provider.id === id)) await desk.inference.save(profileId, change);
        const store = teamAccounts(profileId);
        for (const account of accounts) await store.remove(account);
      } finally { await Promise.all([desk.reads.refresh(profileId), desk.inference.refresh()]); void refreshNeeds(); }
    }, text);
    if (refusal === null) onClose();
    return refusal;
  };
  return <ActionDialog id="drop-provider" title={`Remove ${name} from ${stored.name}?`} label="Remove" act={act} onClose={onClose}>
    {lost.length ? <>{used.length ? <Text>{stored.name} is used in {places(used.map(desk.nameOf))}.</Text> : null}<LostList title="What this changes" lost={lost} /></> : <Hint>No role uses it now.</Hint>}
    {accounts.length ? <Text>{connect.credits ? 'The team’s credits are turned off here. The balance stays.' : `${accounts.length === 1 ? 'Its connection is' : `Its ${accounts.length} connections are`} deleted here. Other profiles keep theirs.`}</Text> : null}
    {used.length ? <AutomationsNote read={read} nameOf={desk.nameOf} /> : null}
  </ActionDialog>;
}

// ── Providers and model servers ──
function AllowDialog({ desk, flow: { profileId }, onClose, onFlow }: DialogProps<'rename' | 'delete' | 'default' | 'allow'> & { onFlow(flow: InferenceFlow): void }) {
  const open = desk.open(profileId);
  const [added, setAdded] = useState<Readonly<Record<string, readonly string[] | 'all'>>>({});
  const [find, setFind] = useState('');
  if (!open) return null;
  const { catalog } = open.profile, has = new Set(listedProviders(open.profile).map(({ provider }) => provider.id));
  const change = all(...Object.entries(added).map(([id, on]) => allowing(catalog.providers, id, on))), draft = changed(open, change);
  const groups = catalog.providers.filter(({ id }) => !has.has(id)).map(({ id }) => listedProvider(draft, id)), names = Object.keys(added).map((id) => catalog.provider(id).name);
  return <ActionDialog id="add-provider" title="Add a provider" description="Tick what agents may use. You connect it next, or people connect their own." label="Add" ready={names.length > 0}
    act={() => closing(desk.save(profileId, `${listed(names)} ${names.length > 1 ? 'are' : 'is'} on the list.`, change), onClose)} onClose={onClose}>
    <FindModel models={groups.reduce((sum, { provider }) => sum + provider.models.length, 0)} value={find} onChange={setFind} />
    <div className="max-h-[45dvh] overflow-y-auto pr-1"><AllowList tidy groups={groups} find={find} onTick={(id, _model, on) => setAdded((now) => { const { [id]: _was, ...others } = now; return on.length ? { ...others, [id]: on } : others; })} /></div>
    <div><Button variant="tertiary" size="compact" onClick={() => onFlow({ kind: 'server', profileId, provider: null })}>A model server of your own…</Button></div>
  </ActionDialog>;
}

function ServerDialog({ desk, flow: { profileId, provider: id }, own, onClose }: DialogProps<'server'> & { own: boolean }) {
  const open = desk.open(profileId), was = open && id !== null ? serverOf(open.stored, id) : null;
  const [form, setForm] = useState<ServerForm>(() => ({ ...serverForm(was), ...(was ? {} : { api: id === null ? 'openai-completions' : '' }) }));
  const [key, setKey] = useState('');
  const [errors, setErrors] = useState<ServerErrors>({});
  if (!open) return null;
  const { catalog } = open.profile, known = id !== null && !own, name = id === null ? form.name.trim() : catalog.provider(id).name;
  const set = (field: keyof ServerForm) => (value: string) => { setForm((now) => ({ ...now, [field]: value })); setErrors((now) => ({ ...now, [field]: undefined })); };
  const act = async (): Promise<string | null> => {
    const slug = id ?? roleIdOf(form.name), wrong: ServerErrors = {};
    if (id === null && !slug) wrong.name = 'Give it a name that starts with a letter or a digit.';
    else if (id === null && (serverOf(open.stored, slug) !== null || catalog.providers.some((entry) => entry.id === slug || entry.company === slug || entry.name.toLowerCase() === name.toLowerCase()))) wrong.name = 'There is one with that name.';
    const made = serverConfig(form, was, known);
    if (wrong.name || 'errors' in made) { setErrors({ ...('errors' in made ? made.errors : {}), ...wrong }); return 'Some of it needs another look.'; }
    const change = id === null ? all(withServer(slug, made.config), allowing(catalog.providers, slug, 'all')) : withServer(slug, made.config);
    const refusal = await desk.save(profileId, known ? `${name} requests go to your address.` : id === null ? `${name} is allowed in ${open.stored.name}.` : `${name} is saved.`, change);
    if (refusal !== null) return refusal;
    if (id === null && key.trim()) {
      try { await teamAccounts(profileId).setKey(slug, key.trim()); }
      catch (cause) { desk.failed(`${name} is allowed, but its key wasn’t saved: ${refusalOf(cause, 'Save the key')} Connect it under Providers and models.`); }
    }
    await desk.reads.refresh(profileId);
    onClose();
    return null;
  };
  return <ActionDialog id="model-server" title={known ? `Another address for ${name}` : id === null ? 'Add a model server of your own' : `Edit ${name}`} description={known ? 'Such as a gateway of your own that passes requests on.' : undefined} label="Save" act={act} onClose={onClose}>
    {id === null ? <Field label="Name" value={form.name} onChange={set('name')} placeholder="Bakery models" error={errors.name} /> : null}
    <Field label="Address" value={form.url} onChange={set('url')} placeholder="https://models.crumbco.example/v1" error={errors.url} />
    <Labelled label="How it is called"><Choose label="How it is called" value={form.api} choices={[...(known ? [{ id: '', label: `As ${name} is` }] : []), ...SERVER_APIS, ...(form.api && !SERVER_APIS.some((api) => api.id === form.api) ? [{ id: form.api, label: form.api }] : [])]} onChange={set('api')} /></Labelled>
    <TextArea mono rows={3} label={known ? 'Models it adds' : 'Models'} hint={`One to a line: its name, and how many thousands of tokens it reads.${known ? ' Optional.' : ''}`} placeholder="bakery-large, 128" value={form.models} onChange={set('models')} error={errors.models} />
    {id === null ? <><InputGroup className="w-full"><InputField index={0} label="Its key" type="password" autoComplete="off" value={key} onChange={setKey} /></InputGroup><Hint>Optional: you can connect it later. Nobody can view it after you save it.</Hint></> : null}
    <TextArea mono rows={3} label="Prices, headers and other options, as JSON" hint="Optional. Never put a key here." placeholder={'{ "reasoning": true }'} value={form.more} onChange={set('more')} error={errors.more} />
  </ActionDialog>;
}

// ── Roles ──
/** Where a new role can start: its name, when agents use it, and how much it thinks. */
const IDEAS: readonly { name: string; when: string; thinking: Thinking | null }[] = [
  { name: 'Researcher', when: 'When finding something out: reading a lot, on the web or in the code.', thinking: 'high' }, { name: 'Planner', when: 'When turning a goal into steps, before any code is written.', thinking: 'high' },
  { name: 'Writer', when: 'When writing something people will read.', thinking: null }, { name: 'Translator', when: 'When turning text into another language.', thinking: 'off' },
];
function roleNameRefusal(open: OpenProfile, name: string): string | null {
  const id = roleIdOf(name);
  return !/^[a-z]/u.test(id) ? 'Give it a name that starts with a letter.' : id === 'main' || roleIds(open.profile).includes(id) ? `${open.stored.name} has a role with that name.` : null;
}

function RoleDialog({ desk, flow: { profileId, mode, role }, onClose }: DialogProps<'role'>) {
  const open = desk.open(profileId), used = desk.usedIn(profileId), { read } = useAutomations(used);
  const edit = mode === 'edit' && role !== null, was = open && role !== null ? roleOf(open.profile, role) : null, builtIn = edit && isBuiltInRole(role);
  const [name, setName] = useState(mode === 'copy' && role ? `${roleLabel(role)} copy` : '');
  const [when, setWhen] = useState(!open || role === null ? '' : builtIn ? open.profile.notes[role] ?? '' : roleNote(open.profile, role));
  const [model, setModel] = useState(was?.model ?? '');
  const [back, setBack] = useState(role === null || was?.model === null ? role === 'default' && edit ? '' : roleSelector('default') : was?.back ?? '');
  const [thinking, setThinking] = useState<Thinking | 'auto'>(was?.thinking ?? 'auto');
  const [limit, setLimit] = useState(was?.limit ?? null);
  const [errors, setErrors] = useState<{ name?: string | null; when?: string | null; model?: string | null }>({});
  if (!open) return null;
  const { profile, stored } = open, { catalog } = profile, id = edit ? role : roleIdOf(name), window = model && aliasOf(model) === null ? catalog.model(model).window : null, limits = limitMenu(window, limit);
  // A percentage is of the model chosen here, which may be another than the one it was set with.
  const kept = limit === null || limit.percent === null || window === null ? limit : percentLimit(limit.percent, window);
  const follows = model !== '' && aliasOf(model) !== null;
  // Only what was changed is changed: a role may hold more behind its fallback than the dialog shows.
  const change: ProfileChange = edit && !model ? all(withRoleModel(id, null), withRoleNote(id, when)) : all(
    ...(was === null || !edit || model !== was.model ? [withRoleModel(id, model, window)] : []),
    ...(!edit || was === null || was.model === null || back !== (was.back ?? '') ? [withRoleBack(id, back || null)] : []),
    ...(!edit || thinking !== (was?.thinking ?? 'auto') ? [withRoleThinking(id, thinkingOf(thinking))] : []),
    ...(!edit || kept?.percent !== was?.limit?.percent || kept?.tokens !== was?.limit?.tokens ? [withRoleLimit(id, kept)] : []),
    withRoleNote(id, when),
  );
  const act = async () => {
    const wrong = { name: edit ? null : roleNameRefusal(open, name), when: !when.trim() && !builtIn ? 'Say when agents should use it. That is how they choose it.' : null, model: !model && !(builtIn && id !== 'default') && !(edit && was?.model === null) ? 'Choose one.' : null };
    setErrors(wrong);
    if (wrong.name || wrong.when || wrong.model) return 'Some of it needs another look.';
    return closing(desk.save(profileId, edit ? `${roleLabel(id)} is saved.` : `${roleLabel(id)} is ready in ${stored.name}. Agents can ask for it from the next message.`, change), onClose);
  };
  const ideas = IDEAS.filter((idea) => !roleIds(profile).includes(roleIdOf(idea.name)));
  const lines = edit ? stopping(desk, used.map((projectId) => ({ projectId, from: open, to: { profile: changed(open, change), on: open.on } })), read?.automations ?? []) : [];
  const uses = edit ? [...(id === 'default' ? ['conversations and automations that name no role'] : []), ...usesOf(profile, id, read?.automations ?? []), ...(id === 'default' ? [] : [`agents that ask for “${id}”`]), 'anyone who picks it in the message box'] : [];
  return <ActionDialog id="role" title={edit ? `Edit ${roleLabel(role)}` : mode === 'copy' && role ? `Copy ${roleLabel(role)}` : `New role in ${stored.name}`} description={edit ? undefined : `Agents, automations and people in ${places(used.map(desk.nameOf)) || 'its projects'} can use it.`} label={edit ? 'Save role' : 'Create role'} act={act} onClose={onClose}>
    {mode === 'new' && ideas.length ? <div role="group" aria-label="Start from" className="flex flex-col gap-1.5"><Hint>Start from a suggestion, or fill it in.</Hint><div className="flex flex-wrap gap-1.5">{ideas.map((idea) => <Button key={idea.name} variant="tertiary" size="compact" aria-pressed={name === idea.name}
      onClick={() => { setName(idea.name); setWhen(idea.when); setThinking(idea.thinking ?? 'auto'); setErrors({}); }}>{idea.name}</Button>)}</div></div> : null}
    {edit ? null : <Field label="Name" value={name} onChange={(value) => { setName(value); setErrors((now) => ({ ...now, name: null })); }} placeholder="Researcher" error={errors.name} hint={roleIdOf(name) ? `Agents ask for it as “${roleIdOf(name)}”.` : 'One or two words.'} />}
    <TextArea label="When should agents use it?" value={when} onChange={(value) => { setWhen(value.slice(0, ROLE_NOTE_MAX)); setErrors((now) => ({ ...now, when: null })); }} placeholder={builtIn ? roleNote({ ...profile, notes: {} }, id) : 'When checking a change before it is merged.'} error={errors.when}
      hint={`Agents read this when they choose who does a job.${builtIn ? ' Leave it empty for the usual one.' : ''}`} />
    <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
      <Labelled label="Model" error={errors.model}><ModelSelect label="Model" value={model} models={allowedModels(profile)} catalog={catalog} none={builtIn && id !== 'default' ? 'Same as Main' : 'Choose a model…'} first={[...(builtIn && id !== 'default' ? [{ value: '', label: 'Same as Main' }] : []), ...(follows ? [{ value: model, label: `Same as ${roleLabel(aliasOf(model) ?? '')}` }] : [])]} onChange={(value) => { setModel(value); setErrors((now) => ({ ...now, model: null })); }} /></Labelled>
      <Labelled label="If it can’t be used, use"><ModelSelect label="If it can’t be used, use" value={back} disabled={!model} models={allowedModels(profile).filter((entry) => entry.id !== model)} catalog={catalog} none="Nothing" first={backChoices(profile, edit ? id : null)} onChange={setBack} /></Labelled>
      <Labelled label="Thinking"><Choose<Thinking | 'auto'> label="Thinking" value={thinking} disabled={!model} choices={THINKING} onChange={setThinking} /></Labelled>
      <Labelled label="Context limit"><Choose label="Context limit" value={limits.value} disabled={!model} choices={limits.choices} onChange={(value) => setLimit(limits.picked(value))} /></Labelled>
    </div>
    {uses.length ? <Hint>Used by {listed(uses)}.</Hint> : null}
    <StopsNote lines={lines} />
  </ActionDialog>;
}

/** What became of the automations that named a role: how many changed with it, and where they still name it. */
function automationsSaid(desk: Desk, role: string, { automations, missed }: { automations: number; missed: readonly string[] }): string {
  return [automations ? ` ${plural(automations, 'automation')} changed with it.` : '', missed.length ? ` The automations of ${places(missed.map(desk.nameOf))} couldn’t be reached, so they still ask for “${role}”.` : ''].join('');
}
function RenameRoleDialog({ desk, flow: { profileId, role }, onClose }: DialogProps<'renameRole' | 'dropRole'>) {
  const open = desk.open(profileId), { read } = useAutomations(desk.usedIn(profileId));
  const [name, setName] = useState(roleLabel(role));
  if (!open) return null;
  const to = roleIdOf(name), named = (read?.automations ?? []).filter((automation) => automation.role === role);
  const act = async () => {
    if (to === role) { onClose(); return null; }
    const wrong = roleNameRefusal(open, name);
    if (wrong) return wrong;
    try {
      const done = await desk.inference.changeRole(profileId, role, to);
      onClose();
      desk.said(`${roleLabel(role)} is called ${roleLabel(to)} now.${automationsSaid(desk, role, done)}`, async () => { await desk.inference.changeRole(profileId, to, role); });
      return null;
    } catch (cause) { const refusal = refusalOf(cause, 'Rename the role'); desk.failed(refusal); return refusal; }
  };
  return <ActionDialog id="rename-role" title={`Rename ${roleLabel(role)}`} label="Rename" ready={name.trim() !== ''} act={act} onClose={onClose}>
    <Field label="Name" value={name} onChange={setName} hint={to ? `Agents ask for it as “${to}”.` : undefined} />
    <LostList title="What asks for it by the old name" lost={[...named.map((automation) => ({ who: automation.name, then: 'changed for you', stops: false })), { who: `Agent definitions and instructions that say “${role}”`, then: 'change these yourself', stops: false }]} />
    <AutomationsNote read={read} nameOf={desk.nameOf} />
    <Hint>Until then, an agent that asks for the old name is told which roles there are.</Hint>
  </ActionDialog>;
}
function DropRoleDialog({ desk, flow: { profileId, role }, onClose }: DialogProps<'renameRole' | 'dropRole'>) {
  const open = desk.open(profileId), { read } = useAutomations(desk.usedIn(profileId));
  if (!open) return null;
  const { profile } = open, name = roleLabel(role), leaning = roleIds(profile).filter((id) => id !== role && (profile.roles[id] ?? []).some((selector) => selector === roleSelector(role) || selector.startsWith(`${roleSelector(role)}:`)));
  const act = async () => {
    try {
      const done = await desk.inference.changeRole(profileId, role, null);
      onClose();
      desk.said(`${name} is deleted.${done.automations ? ` ${plural(done.automations, 'automation')} ${done.automations === 1 ? 'starts' : 'start'} with Main now.` : ''}${automationsSaid(desk, role, { automations: 0, missed: done.missed })}`);
      return null;
    } catch (cause) { const refusal = refusalOf(cause, 'Delete the role'); desk.failed(refusal); return refusal; }
  };
  return <ActionDialog id="delete-role" title={`Delete ${name}?`} label="Delete role" act={act} onClose={onClose}>
    <LostList title="What uses it" lost={[
      ...(read?.automations ?? []).filter((automation) => automation.role === role).map((automation) => ({ who: automation.name, then: 'starts with Main instead', stops: false })),
      ...leaning.map((id) => ({ who: roleLabel(id), then: id === 'default' ? 'has nothing in its place' : 'falls back to Main instead', stops: false })),
      ...(desk.choices.some((choice) => choice.role === role) ? [{ who: 'Your own choice', then: 'stops counting here', stops: false }] : []),
      { who: `Agents that ask for “${role}”`, then: 'are told which roles there are', stops: false },
    ]} />
    <AutomationsNote read={read} nameOf={desk.nameOf} />
  </ActionDialog>;
}

// ── Setting a profile up ──
const STEPS = ['Name', 'Providers and models', 'Roles', 'Connections', 'Projects'] as const;
const BUILT_IN: readonly string[] = ['default', 'deep', 'fast', 'taste'];

/** The profile just made, connecting for it. */
function ConnectStep({ desk, open }: { desk: Desk; open: OpenProfile }) {
  const connections = useTeamConnections(desk, open);
  return <><Hint>{paysText(open.profile)}</Hint><ConnectionRows open={open} connections={connections} />{connections.dialogs}</>;
}
/** A profile in five steps. It is made after the third, so that something can be connected in it, and its projects move
 * last, once what they need is there. */
function NewDialog({ desk, flow, onClose, onMade }: DialogProps<'new'> & { onMade(profileId: string): void }) {
  const { read } = useAutomations(desk.projectIds);
  const [step, setStep] = useState(0);
  const [name, setName] = useState(flow.name);
  const [from, setFrom] = useState(flow.from ?? '');
  const startOf = (id: string): ProfileForm => { const source = desk.open(id)?.stored; const form = source ? { settings: source.settings, roleNotes: source.roleNotes, ownModels: source.ownModels } : EMPTY; return flow.change ? flow.change.change(form) : form; };
  const [form, setForm] = useState<ProfileForm>(() => startOf(flow.from ?? ''));
  const [made, setMade] = useState<string | null>(null);
  const [projects, setProjects] = useState<ReadonlySet<string>>(new Set(flow.projectIds));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const source = desk.open(from) ?? desk.open(desk.team.defaultProfileId), open = made === null ? null : desk.open(made);
  if (!source) return null;
  const { catalog } = source.profile, draft = held(name.trim() || 'The new profile', form, catalog), models = allowedModels(draft), last = step === STEPS.length - 1;
  const extra = roleIds(draft).filter((role) => !BUILT_IN.includes(role));
  const finish = (id: string) => { onClose(); onMade(id); };
  const next = async () => {
    setError(null);
    if (step === 0) { const wrong = nameRefusal(desk, name, null); if (wrong) { setError(wrong); return; } }
    if (step === 1 && !models.length) { setError('Tick what agents may use.'); return; }
    if (step === 2) {
      if (!mainModel(draft)) { setError('Choose the main model.'); return; }
      setBusy(true);
      try { const id = await desk.inference.create(name.trim(), form, []); await desk.reads.refresh(id); setMade(id); }
      catch (cause) { setError(refusalOf(cause, 'Make the profile')); return; }
      finally { setBusy(false); }
    }
    if (last && made !== null) {
      setBusy(true);
      const picked = [...projects];
      const refusal = await desk.act(async () => { for (const projectId of picked) await desk.inference.use(projectId, made); }, `${name.trim()} is ready. ${picked.length ? `${places(picked.map(desk.nameOf))} ${picked.length > 1 ? 'use' : 'uses'} it from the next message.` : 'No project uses it yet.'}`);
      setBusy(false);
      if (refusal) setError(refusal); else finish(made);
      return;
    }
    setStep(step + 1);
  };
  const leave = () => { if (made === null) { onClose(); return; } desk.said(`${name.trim()} is made. No project uses it yet.`); finish(made); };
  return <FlowDialog id="new-profile" wide title={flow.copy ? `Copy ${desk.open(from)?.stored.name ?? ''}` : 'New profile'} steps={STEPS} step={step} onClose={leave} footer={<>
    {step > 0 && made === null ? <Button variant="ghost" className="mr-auto" disabled={busy} onClick={() => { setError(null); setStep(step - 1); }}>Back</Button> : null}
    <Button variant="ghost" onClick={leave}>{made === null ? 'Cancel' : 'Close'}</Button>
    <Button variant="primary" loading={busy} disabled={busy} onClick={() => void next()}>{step === 2 ? 'Create profile' : last ? 'Finish' : 'Next'}</Button>
  </>}>
    {step === 0 ? <>
      <Field label="Name" value={name} onChange={setName} placeholder="Storefront" onEnter={() => void next()} />
      {flow.change ? <Hint>A copy of {desk.open(from)?.stored.name}, where {flow.change.text}.</Hint> : flow.copy ? null : <Labelled label="Start from"><Choose label="Start from" value={from} choices={[{ id: '', label: 'Nothing' }, ...desk.team.profiles.map((profile) => ({ id: profile.id, label: `A copy of ${profile.name}` }))]} onChange={(id) => { setFrom(id); setForm(startOf(id)); }} /></Labelled>}
      {from ? <Hint>A copy has the same models and roles, but no connections.</Hint> : null}
    </> : null}
    {step === 1 ? <DraftProviders profile={draft} onChange={(change) => { setError(null); setForm(change); }} /> : null}
    {step === 2 ? <>
      {BUILT_IN.map((role) => {
        const now = roleOf(draft, role), twin = now.back !== null && aliasOf(now.back) === null ? now.back : null, alias = now.model !== null && aliasOf(now.model) !== null ? [{ value: now.model, label: `Same as ${roleLabel(aliasOf(now.model) ?? '')}` }] : [];
        return <Labelled key={role} label={roleLabel(role)} hint={`${roleNote(draft, role)}${twin ? ` Falls back to ${catalog.full(twin)}.` : ''}`}><ModelSelect label={`Model for ${roleLabel(role)}`} value={now.model ?? ''} models={models} catalog={catalog} none={role === 'default' ? 'Choose a model…' : 'Same as Main'} first={[...(role === 'default' ? [] : [{ value: '', label: 'Same as Main' }]), ...alias]} onChange={(value) => {
          setError(null);
          // The same model at another provider is what stands in best, where the role had nothing of its own yet.
          const stand = value && (now.back === null || now.model === null) ? sameElsewhere(draft, value) : null;
          setForm(all(withRoleModel(role, value || null, catalog.model(value).window), ...(stand ? [withRoleBack(role, stand)] : [])));
        }} /></Labelled>;
      })}
      {extra.length ? <Hint>Also {listed(extra.map(roleLabel))}, from {desk.open(from)?.stored.name}.</Hint> : null}
    </> : null}
    {step === 3 ? open ? <ConnectStep desk={desk} open={open} /> : <Hint>{desk.reads.error ?? 'Loading its connections…'}</Hint> : null}
    {step === 4 ? <>
      <ChipPicker label="Projects that use it" options={desk.projectIds.map((id) => ({ id, label: desk.nameOf(id) }))} picked={projects} onChange={setProjects} />
      {projects.size ? <Facts title="They use it from the next message" items={[...projects].map((id) => `${desk.nameOf(id)}, instead of ${profileOfProject(desk.team, id)?.name ?? 'another profile'}`)} /> : <Hint>None for now. You can choose them later.</Hint>}
      <StopsNote lines={stopping(desk, [...projects].map((projectId) => ({ projectId, to: open })), read?.automations ?? [])} />
      {projects.size ? <AutomationsNote read={read} nameOf={desk.nameOf} /> : null}
    </> : null}
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}

/** The dialog `flow` names. `own`: whether the provider of a server's dialog is a server of the team's own. `onOpen`:
 * shows a profile, or (null) the list. */
export function InferenceDialogs({ desk, flow, own, onFlow, onOpen }: { desk: Desk; flow: InferenceFlow | null; own: boolean; onFlow(flow: InferenceFlow | null): void; onOpen(profileId: string | null): void }) {
  if (flow === null) return null;
  const onClose = () => onFlow(null);
  switch (flow.kind) {
    case 'new': return <NewDialog key={flow.name} desk={desk} flow={flow} onClose={onClose} onMade={onOpen} />;
    case 'rename': return <RenameDialog desk={desk} flow={flow} onClose={onClose} />;
    case 'delete': return <DeleteDialog desk={desk} flow={flow} onClose={onClose} onGone={() => onOpen(null)} />;
    case 'default': return <DefaultDialog desk={desk} flow={flow} onClose={onClose} />;
    case 'allow': return <AllowDialog desk={desk} flow={flow} onClose={onClose} onFlow={onFlow} />;
    case 'move': return <MoveDialog desk={desk} flow={flow} onClose={onClose} />;
    case 'projects': return <ProjectsDialog desk={desk} flow={flow} onClose={onClose} />;
    case 'split': return <SplitDialog desk={desk} flow={flow} onClose={onClose} onFlow={onFlow} />;
    case 'untick': return <UntickDialog desk={desk} flow={flow} onClose={onClose} />;
    case 'dropProvider': return <DropProviderDialog desk={desk} flow={flow} onClose={onClose} />;
    case 'server': return <ServerDialog key={flow.provider} desk={desk} flow={flow} own={own} onClose={onClose} />;
    case 'role': return <RoleDialog desk={desk} flow={flow} onClose={onClose} />;
    case 'renameRole': return <RenameRoleDialog desk={desk} flow={{ ...flow, kind: 'renameRole' }} onClose={onClose} />;
    case 'dropRole': return <DropRoleDialog desk={desk} flow={{ ...flow, kind: 'dropRole' }} onClose={onClose} />;
  }
}
