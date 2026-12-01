// Bots on Settings › People & roles (TEAMS-DESIGN §10): each bot with its handle, sponsor and what it is for, and
// Create bot for Owners and Admins: Name → Sponsor → Projects → Review, confirmed with the viewer's passkey (`bot.create`,
// naming its handle and sponsor). A bot's account role is Member; its project roles are within the creator's own. Open
// shows a bot's own pages ("Settings for", `bot-settings.tsx`), for those who manage it.
import { Button, Select, SelectContent, SelectItem, SelectTrigger } from '@gitspace/ui';
import { Fingerprint01, Plus } from '@untitledui/icons';
import { useEffect, useState } from 'react';
import type { PersonView, ProjectRoleView } from '@gitspace/protocol/rpc-contract';
import { botHandleRefusal, botRoleRefusal, handleFor, sponsorRefusal } from '@gitspace/protocol/bots';
import { isProjectAction, procedureStepUp, whyAccount, type AccountRole, type ProjectRole } from '@gitspace/protocol/teams';
import { glyph } from '../glyph.js';
import { NEW_BOT_PARAM, navigateProductUrl, settingsForUrl } from '../routes.js';
import { rpcClient, stepUpRpcClient } from '../rpc-client.js';
import { personName, useConfirmedChange, type InviteProject } from './team-flows.js';
import { Act, ChoiceCards, Facts, Field, FlowDialog, FlowError, FlowSuccess, Hint, Pill, Row, Rows, Section, refusalOf } from './team-kit.js';

const STEPS = ['Name', 'Sponsor', 'Projects', 'Review'] as const;

/** A project role as its view lists it. */
function projectRole(view: ProjectRoleView): ProjectRole {
  return { id: view.roleId, name: view.name, description: view.description, fixed: view.fixed, custom: view.custom, allowed: new Set(view.allowed.filter(isProjectAction)) };
}

/** The account's bots, and Create bot for Owners and Admins, open at once with the name `new-bot` gives (a legacy API
 * client's "Make a bot for this"). A blocked bot says why and when its sign-ins expire, and an Owner or Admin takes it
 * over: they become its sponsor and it is unblocked. */
export function BotsSection({ people, viewerId, role, projects, onChanged }: { people: readonly PersonView[]; viewerId: string; role: AccountRole; projects: readonly InviteProject[]; onChanged(): void }) {
  const manage = whyAccount(role, 'account.bots');
  /** The name Create bot opens with; null while it is closed. */
  const [creating, setCreating] = useState<string | null>(() => manage === null ? new URLSearchParams(window.location.search).get(NEW_BOT_PARAM) : null);
  const [error, setError] = useState<string | null>(null);
  const bots = people.filter((entry) => entry.kind === 'bot' && entry.status === 'active');
  const closeCreate = () => {
    setCreating(null);
    const url = new URL(window.location.href);
    if (!url.searchParams.has(NEW_BOT_PARAM)) return;
    url.searchParams.delete(NEW_BOT_PARAM);
    navigateProductUrl(url, 'replace');
  };
  const takeOver = async (bot: PersonView) => {
    setError(null);
    const result = await rpcClient.bots.reassign({ principalId: bot.principalId, sponsorId: viewerId });
    if (result.status === 'error') setError(refusalOf(result.error, `Take over ${personName(bot)}`));
    else onChanged();
  };
  return <Section title="Bots" scope="Team"
    description="Principals with account role Member and no passkey. Each has a sponsor, an Owner or Admin whose name goes on its actions. Owners and Admins create bots."
    actions={<Act reason={manage} variant="secondary" leadingIcon={glyph(Plus)} onClick={() => setCreating('')}>Create bot</Act>}>
    {error ? <FlowError>{error}</FlowError> : null}
    <Rows label="Bots">{bots.length ? bots.map((bot, index) => {
      const sponsor = bot.bot?.sponsor ?? null;
      const blocked = bot.bot?.blocked ?? null;
      const expires = blocked ? new Date(blocked.expiresAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
      const standing = sponsor ? `Sponsored by ${sponsor.principalId === viewerId ? 'you' : sponsor.name}`
        : blocked ? `Blocked: its sponsor ${blocked.formerSponsor.name} ${blocked.reason === 'left' ? 'left the team' : 'lost Admin'} · its sign-ins ${Date.parse(blocked.expiresAt) <= Date.now() ? 'expired' : 'are refused and expire'} ${expires}` : 'No sponsor';
      return <Row key={bot.principalId} index={index}
        title={<span data-bot-row={bot.principalId} className="flex flex-wrap items-center gap-2">{personName(bot)}<Pill tone="violet">Bot</Pill><Pill>{bot.bot?.handle ?? ''}</Pill>{sponsor ? null : <Pill tone="amber">Blocked</Pill>}</span>}
        description={[standing, bot.bot?.description || null].filter((part) => part !== null).join(' · ')}>
        {sponsor ? null : <Act reason={manage} variant="primary" data-bot-take-over={bot.principalId} onClick={() => void takeOver(bot)}>Take it over</Act>}
        {manage ? <Act reason={manage} variant="secondary" data-bot-open={bot.principalId}>Open</Act> : <Button variant="secondary" asChild>
          <a data-bot-open={bot.principalId} href={settingsForUrl('profile', bot.principalId).href} onClick={(event) => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            navigateProductUrl(settingsForUrl('profile', bot.principalId));
          }}>Open</a>
        </Button>}
      </Row>;
    }) : <Row title="No bots yet" description={manage ? 'An Owner or Admin creates them here.' : 'Create one for an agent or script that works on its own.'} />}</Rows>
    {creating !== null ? <CreateBotFlow viewer={{ principalId: viewerId, accountRole: role }} people={people} projects={projects} name={creating} onClose={closeCreate} onCreated={onChanged} /> : null}
  </Section>;
}

/** Creates a bot: its name (`name` to start with) and handle, its sponsor (an Owner or Admin, the viewer first), its
 * projects with roles within the viewer's own, then the viewer's passkey. */
export function CreateBotFlow({ viewer, people, projects, name: initialName, onClose, onCreated }: {
  viewer: { principalId: string; accountRole: AccountRole }; people: readonly PersonView[]; projects: readonly InviteProject[]; name: string; onClose(): void; onCreated(): void;
}) {
  const [context, setContext] = useState<{ roles: readonly ProjectRoleView[]; own: Readonly<Record<string, ProjectRole>> } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [step, setStep] = useState(0);
  const [name, setName] = useState(initialName);
  const [handle, setHandle] = useState<string | null>(null);
  const [description, setDescription] = useState('');
  const [sponsorId, setSponsorId] = useState(viewer.principalId);
  const [picked, setPicked] = useState<Readonly<Record<string, string>>>({});
  const [created, setCreated] = useState<PersonView | null>(null);
  useEffect(() => {
    let live = true;
    void Promise.all([rpcClient.projectRoles.list({}), rpcClient.people.get({ principalId: viewer.principalId })]).then(([roles, self]) => {
      if (!live) return;
      if (roles.status === 'error') { setProblem(refusalOf(roles.error, 'Read project roles')); return; }
      if (self.status === 'error') { setProblem(refusalOf(self.error, 'Read your projects')); return; }
      const lead = roles.value.find((entry) => entry.fixed);
      const own = Object.fromEntries(projects.flatMap((project) => {
        const view = viewer.accountRole === 'owner' ? lead : roles.value.find((entry) => entry.roleId === self.value.projects.find((held) => held.projectId === project.id)?.roleId);
        return view ? [[project.id, projectRole(view)]] : [];
      }));
      setContext({ roles: roles.value, own });
    });
    return () => { live = false; };
  }, [viewer.principalId, viewer.accountRole, projects]);
  const shownHandle = handle ?? handleFor(name);
  const taken = people.flatMap((entry) => entry.bot ? [entry.bot.handle] : []);
  const joined = Object.entries(picked).map(([projectId, roleId]) => ({ projectId, roleId }));
  const input = { name: name.trim(), handle: shownHandle, description: description.trim(), sponsorId, projects: joined };
  const change = useConfirmedChange(step === 3 ? procedureStepUp('bots.create', input)?.action ?? null : null, async (proof) => {
    const result = await (proof ? stepUpRpcClient(proof) : rpcClient).bots.create(input);
    if (result.status === 'error') return refusalOf(result.error, 'Create bot');
    setCreated(result.value);
    onCreated();
    return null;
  });
  const sponsors = people.filter((entry) => entry.kind === 'person' && entry.status !== 'removed');
  const sponsorWhy = new Map(sponsors.map((entry) => [entry.principalId, sponsorRefusal({ name: personName(entry), kind: entry.kind, accountRole: entry.accountRole, status: entry.status === 'invited' ? 'invited' : 'active' })]));
  const sponsor = sponsors.find((entry) => entry.principalId === sponsorId);
  const listed = projects.filter((project) => context?.own[project.id] !== undefined);
  const next = () => {
    change.setError(null);
    if (step === 0) {
      const refusal = !name.trim() ? 'Give it a name' : botHandleRefusal(shownHandle, taken);
      if (refusal) { change.setError(refusal); return; }
    }
    if (step === 3) { change.confirm(); return; }
    setStep(step + 1);
  };
  const error = change.error ?? problem;
  return <FlowDialog id="create-bot" steps={STEPS} step={step} done={created !== null} onClose={onClose}
    title={created ? `${personName(created)} is created` : 'Create bot'}
    description={created ? undefined : 'A bot has no passkey: its sponsor answers for it, and their name goes on what it does.'}
    footer={created ? <Button variant="primary" onClick={onClose}>Done</Button> : <>
      {step > 0 ? <Button variant="ghost" onClick={() => { change.setError(null); setStep(step - 1); }} disabled={change.busy}>Back</Button> : <Button variant="secondary" onClick={onClose}>Cancel</Button>}
      <Button variant="primary" leadingIcon={step === 3 ? glyph(Fingerprint01) : undefined} loading={change.busy} disabled={change.busy || context === null || (step === 1 && (sponsorWhy.get(sponsorId) ?? null) !== null) || (step === 3 && !change.ready)} onClick={next}>{step === 3 ? 'Create bot with passkey' : 'Next'}</Button>
    </>}>
    {created ? <FlowSuccess title={`${personName(created)} (${created.bot?.handle ?? ''}) is on the team`}>
      Its account role is Member and {created.bot?.sponsor ? `${created.bot.sponsor.name} sponsors it` : 'it has no sponsor'}. It commits as {created.bot?.handle ?? ''}@bots.{window.location.host}.
    </FlowSuccess> : null}
    {!created && step === 0 ? <>
      <Field label="Name" placeholder="Release bot" value={name} onChange={(value) => { setName(value); change.setError(null); }} onEnter={next} />
      <Field label="Handle" placeholder="release-bot" value={shownHandle} onChange={(value) => { setHandle(value); change.setError(null); }} onEnter={next}
        hint={`Lowercase, ending in “-bot”. Its commits are authored ${shownHandle || '<handle>'}@bots.${window.location.host}.`} />
      <Field label="What it’s for" placeholder="Cuts releases and bumps versions" value={description} onChange={setDescription} onEnter={next} />
    </> : null}
    {!created && step === 1 ? <>
      <Hint>Its sponsor’s name goes on everything it does. A sponsor is an Owner or Admin who has joined.</Hint>
      <ChoiceCards label="Sponsor" value={sponsorId} onChange={setSponsorId} choices={sponsors.map((entry) => ({
        id: entry.principalId, title: `${personName(entry)}${entry.principalId === viewer.principalId ? ' (you)' : ''}`, detail: entry.email ?? 'No email', disabled: sponsorWhy.get(entry.principalId) ?? null,
      }))} />
    </> : null}
    {!created && step === 2 ? <div className="flex flex-col gap-2">
      <Hint>It sees only the projects you give it a role in, with roles within your own there.</Hint>
      {listed.map((project) => {
        const own = context?.own[project.id] ?? null;
        return <div key={project.id} data-project-pick={project.id} className="flex items-center justify-between gap-3 rounded-xl px-3 py-2 shadow-[inset_0_0_0_1px_var(--border)]">
          <span className="text-body font-medium text-foreground">{project.name}</span>
          <Select value={picked[project.id] ?? 'none'} onValueChange={(value) => { const map = { ...picked }; if (value === 'none') delete map[project.id]; else map[project.id] = value; setPicked(map); }}>
            <SelectTrigger aria-label={`Project role in ${project.name}`} />
            <SelectContent><SelectItem value="none" index={0}>Not a member</SelectItem>{(context?.roles ?? []).map((entry, position) => <SelectItem key={entry.roleId} value={entry.roleId} index={position + 1}
              disabled={botRoleRefusal({ accountRole: viewer.accountRole, projectRole: own }, project.name, projectRole(entry)) !== null}>{entry.name}</SelectItem>)}</SelectContent>
          </Select>
        </div>;
      })}
      {listed.length === 0 ? <Hint>You’re in no project, so it starts in none: a project’s Lead adds it later.</Hint> : null}
    </div> : null}
    {!created && step === 3 ? <>
      <Facts title="The bot" items={[
        `${input.name} (${input.handle})`, 'Account role: Member', `Sponsor: ${sponsor ? personName(sponsor) : sponsorId}`,
        `Projects: ${joined.length ? joined.map((entry) => `${context?.roles.find((role) => role.roleId === entry.roleId)?.name ?? entry.roleId} in ${projects.find((project) => project.id === entry.projectId)?.name ?? entry.projectId}`).join(' · ') : 'None yet'}`,
        `Commits as ${input.handle}@bots.${window.location.host}`,
      ]} />
      <Hint>Creating a bot needs your passkey.</Hint>
      {change.prompt}
    </> : null}
    {!created && error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}
