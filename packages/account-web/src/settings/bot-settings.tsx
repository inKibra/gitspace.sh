// "Settings for" a bot (TEAMS-DESIGN §10, step 10 B3): an Owner or Admin switches Settings to a bot they manage and
// sees its own pages, the viewer's own pages that a bot has too: Profile, Inference, its secrets, Machines, Approved
// scripts and Sign-ins (in place of Passkeys and devices and MCP clients, since a bot has no passkey and acts only over
// MCP). Every call for the bot goes through `botRpcClient` (`?as=<bot>`), which the cloud answers as the bot; renaming
// it, reading its projects and its approved scripts are the viewer's own calls about it (the viewer's `scripts.list`
// holds the scripts of the bots they sponsor, and every bot's for Owners and Admins).
import type { UserSettings } from '@gitspace/protocol';
import type { PersonProjectCodec, PersonView } from '@gitspace/protocol/rpc-contract';
import { whyAccount, type AccountRole } from '@gitspace/protocol/teams';
import { Button, Switch } from '@gitspace/ui';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { InputOf } from 'result-rpc';
import { navigateProductUrl, settingsItemUrl, type SettingsPageId } from '../routes.js';
import { botRpcClient, rpcClient } from '../rpc-client.js';
import type { SettingsMachineView } from './props.js';
import { PrincipalScriptsPage } from './approved-scripts.js';
import { BotSecretsPage, botSecretsApi } from './bot-secrets.js';
import { BotSignIns } from './bot-signins.js';
import { PartIndex, SettingsCanvas, useChangeLine, type SettingsHeading } from './frame.js';
import { MyInferenceSettings } from './my-inference.js';
import { AgentPreferencesPage, agentPreferencesApi } from './agent-preferences.js';
import { placement } from './machines.js';
import { AuthorRows, TokenRow, authorErrors, usePersonGitHub, type AuthorErrors } from './profile.js';
import { personName, type InviteProject } from './team-flows.js';
import { FlowError, Hint, Note, refusalOf, Row, RowField, Rows, Section } from './team-kit.js';

/** A bot's page: its nav label and its description, for the bot named `name`. */
type BotPage = (name: string) => { label: string; description: string };
/** The pages a bot has, by the id of the viewer's own page each mirrors. */
export const BOT_PAGES: Partial<Readonly<Record<SettingsPageId, BotPage>>> = {
  profile: (name) => ({ label: 'Profile', description: `${name}’s name, how its commits are signed, its GitHub and its projects.` }),
  agent: (name) => ({ label: 'Agent preferences', description: `How ${name} wants agents to work: its own, never its sponsor’s. An agent gets them as a message on the turns ${name} starts. Plain text, never a secret value.` }),
  'my-inference': (name) => ({ label: 'Inference', description: `${name}’s own provider accounts, API keys only. A profile that allows their kind pays with them while ${name} holds a workspace or starts its turn; otherwise the team’s pay.` }),
  'my-secrets': (name) => ({ label: `${name}’s secrets`, description: `${name}’s own secrets: only turns ${name} starts use them, under each one’s rule.` }),
  'my-scripts': (name) => ({ label: 'Approved scripts', description: `Scripts approved For ${name}: only ${name}’s agents run them, while it holds the workspace. Its sponsor revokes and edits them.` }),
  'my-machines': (name) => ({ label: 'Machines', description: `Where ${name}’s new work starts.` }),
  passkeys: (name) => ({ label: 'Sign-ins', description: `How ${name} signs in over MCP: connected apps and client secrets, each with its slice of ${name}’s projects and capabilities.` }),
};
/** The bot's nav, in order: Sign-ins last. */
export const BOT_PAGE_IDS: readonly SettingsPageId[] = ['profile', 'agent', 'my-inference', 'my-secrets', 'my-scripts', 'my-machines', 'passkeys'];
/** The bot page a team page with a personal half opens (an address from before the You pages, or "Settings for"
 * picked there). */
const BOT_PAGE_OF_TEAM_PAGE: Partial<Readonly<Record<SettingsPageId, SettingsPageId>>> = { inference: 'my-inference', secrets: 'my-secrets', 'approved-scripts': 'my-scripts', machines: 'my-machines' };

/** The bot page `page` opens: MCP clients are part of Sign-ins, and a page a bot lacks opens its Profile. */
export function botPageOf(page: SettingsPageId): SettingsPageId {
  if (page === 'mcp') return 'passkeys';
  const own = BOT_PAGE_OF_TEAM_PAGE[page] ?? page;
  return BOT_PAGES[own] === undefined ? 'profile' : own;
}

/** The active bots a viewer with `accountRole` manages: every one for an Owner or Admin (`whyManageBot`); none for a
 * Member, who never asks (Q-B9). `bots`: null while loading. `reload`: read them again, after one changes. */
export function useManagedBots(accountRole: AccountRole | null): { bots: readonly PersonView[] | null; reload(): void } {
  const manages = accountRole !== null && whyAccount(accountRole, 'account.bots') === null;
  const [bots, setBots] = useState<readonly PersonView[] | null>(null);
  const [reads, setReads] = useState(0);
  useEffect(() => {
    if (!manages) return;
    let live = true;
    void rpcClient.people.list({}).then((listed) => {
      if (live) setBots(listed.status === 'ok' ? listed.value.filter((entry) => entry.kind === 'bot' && entry.status === 'active') : []);
    });
    return () => { live = false; };
  }, [manages, reads]);
  return { bots: manages ? bots : [], reload: () => setReads((count) => count + 1) };
}

/** A bot's page `page` (one of `BOT_PAGES`), under the header naming the bot. `onChanged`: its name or what it is for
 * changed. */
export function BotSettingsPage({ bot, page, projects, machines, onChanged }: { bot: PersonView; page: SettingsPageId; projects: readonly InviteProject[]; machines: readonly SettingsMachineView[]; onChanged(): void }) {
  const name = personName(bot);
  const client = useMemo(() => botRpcClient(bot.principalId), [bot.principalId]);
  const preferences = useMemo(() => agentPreferencesApi(client), [client]);
  const secrets = useMemo(() => botSecretsApi(client), [client]);
  const info = (BOT_PAGES[page] ?? BOT_PAGES.profile)?.(name);
  const heading: SettingsHeading = { kicker: `Settings for ${name}`, title: info?.label ?? 'Profile', description: info?.description };
  if (page === 'profile') return <BotProfile key={bot.principalId} bot={bot} client={client} heading={heading} onChanged={onChanged} />;
  if (page === 'my-machines') return <BotMachines key={bot.principalId} bot={bot} client={client} heading={heading} machines={machines} />;
  if (page === 'agent') return <div data-bot-page="agent" className="flex min-h-0 flex-1 flex-col"><AgentPreferencesPage key={bot.principalId} api={preferences} owner={name} heading={heading} /></div>;
  const body: ReactNode = page === 'my-inference' ? <MyInferenceSettings client={client} bot />
    : page === 'my-secrets' ? <BotSecretsPage api={secrets} bot={name} sponsor={bot.bot?.sponsor?.name ?? 'its sponsor'} />
    : page === 'my-scripts' ? <PrincipalScriptsPage principalId={bot.principalId} botName={name} projects={projects} />
    : <BotSignIns bot={bot} projects={projects} />;
  return <SettingsCanvas {...heading}><div data-bot-page={page} className="flex flex-col gap-8">{body}</div></SettingsCanvas>;
}

/** The bot's own settings (`settings.get`, `settings.update` as the bot); null until read. */
function useBotSettings(client: typeof rpcClient): { settings: UserSettings | null; error: string | null; keep(change: Partial<Pick<UserSettings, 'git' | 'defaults'>>): Promise<void> } {
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void client.settings.get({}).then((read) => {
      if (!live) return;
      if (read.status === 'ok') setSettings(read.value);
      else setError(refusalOf(read.error, 'Read its settings'));
    });
    return () => { live = false; };
  }, [client]);
  // A change made later, such as an Undo, saves over what was kept by then.
  const latest = useRef(settings);
  latest.current = settings;
  const keep = async (change: Partial<Pick<UserSettings, 'git' | 'defaults'>>): Promise<void> => {
    if (!latest.current) return;
    const { revision, onboardingComplete, profile, git, defaults } = { ...latest.current, ...change };
    const saved = await client.settings.update({ expectedRevision: revision, onboardingComplete, profile, git, defaults });
    if (saved.status === 'error') throw saved.error;
    setSettings(saved.value);
  };
  return { settings, error, keep };
}

const PARTS = [{ id: 'you', label: 'The bot' }, { id: 'git', label: 'On its commits' }, { id: 'github', label: 'GitHub' }, { id: 'projects', label: 'Projects' }];

/** A bot's Profile, of the same shape as a person's: its name and what it is for (`bots.update`) with its handle, team
 * role and sponsor, the author of its commits, its GitHub token, and its projects. */
function BotProfile({ bot, client, heading, onChanged }: { bot: PersonView; client: typeof rpcClient; heading: SettingsHeading; onChanged(): void }) {
  const title = personName(bot);
  const sponsor = bot.bot?.sponsor ?? null;
  const kept = { name: bot.displayName ?? '', description: bot.bot?.description ?? '' };
  const [name, setName] = useState(kept.name);
  const [description, setDescription] = useState(kept.description);
  const [git, setGit] = useState<UserSettings['git'] | null>(null);
  const [errors, setErrors] = useState<{ name: string | null; author: AuthorErrors | null }>({ name: null, author: null });
  const [saving, setSaving] = useState(false);
  const [projects, setProjects] = useState<readonly InputOf<typeof PersonProjectCodec>[] | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const own = useBotSettings(client);
  const github = usePersonGitHub(client);
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Save its profile'));
  useEffect(() => {
    let live = true;
    void rpcClient.people.get({ principalId: bot.principalId }).then((read) => {
      if (!live) return;
      if (read.status === 'ok') setProjects(read.value.projects);
      else setProjectsError(refusalOf(read.error, 'Read its projects'));
    });
    return () => { live = false; };
  }, [bot.principalId]);
  const nameChanged = name.trim() !== kept.name || description.trim() !== kept.description;
  const gitChanged = git !== null && own.settings !== null && (git.authorName.trim() !== own.settings.git.authorName || git.authorEmail.trim() !== own.settings.git.authorEmail);
  const save = async () => {
    const wrong = { name: name.trim() ? null : 'Type a name.', author: gitChanged ? authorErrors(git) : null };
    setErrors(wrong);
    if (wrong.name || wrong.author) return;
    setSaving(true);
    try {
      if (gitChanged) { await own.keep({ git: { authorName: git.authorName.trim(), authorEmail: git.authorEmail.trim() } }); setGit(null); }
      if (nameChanged) {
        const renamed = await rpcClient.bots.update({ principalId: bot.principalId, name: name.trim(), description: description.trim() });
        if (renamed.status === 'error') throw renamed.error;
        onChanged();
      }
      said(`${name.trim()} is saved.`);
    } catch (error) { failed(refusalOf(error, 'Save its profile')); }
    finally { setSaving(false); }
  };
  // Its sponsor and its projects are changed in its panel on People & roles.
  const openPanel = () => navigateProductUrl(settingsItemUrl('people', bot.principalId));
  return <SettingsCanvas {...heading} line={line}>
    <PartIndex parts={PARTS} action={<Button variant="primary" loading={saving} disabled={saving || !(nameChanged || gitChanged)} onClick={() => void save()}>Save changes</Button>} />
    <div data-bot-page="profile" className="flex flex-col gap-11">
      <Section part="you" title="The bot"><Rows label="The bot">
        <Row title="Name"><RowField label="Name" value={name} error={errors.name} onChange={(value) => { setName(value); setErrors((now) => ({ ...now, name: null })); }} /></Row>
        <Row title="What it’s for"><RowField label="What it’s for" value={description} onChange={setDescription} /></Row>
        <Row title="Handle" description="Its commits come from an address made of it."><span className="font-mono text-caption text-foreground">{bot.bot?.handle}</span></Row>
        <Row title="Team role" description="A bot is never more than a Member."><span className="text-caption text-foreground">Member</span></Row>
        <Row title="Sponsor" description="Answers for what it does. Without one, its sign-ins are blocked."><span className="flex items-center gap-2 text-caption text-foreground">{sponsor?.name ?? 'None'}<Button variant="tertiary" size="compact" aria-label="Change its sponsor" onClick={openPanel}>Change</Button></span></Row>
      </Rows></Section>
      <Section part="git" title="On its commits" description={`On commits from work ${title} starts.`}>
        {own.error ? <FlowError>{own.error}</FlowError> : own.settings === null ? <Hint>Loading…</Hint>
          : <AuthorRows git={git ?? own.settings.git} errors={errors.author} onGit={(value) => { setGit(value); setErrors((now) => ({ ...now, author: null })); }} />}
      </Section>
      <Section part="github" title="GitHub" description={`${title} reaches GitHub with this token where it covers the repository, and with the team’s App elsewhere. A bot can’t sign in with GitHub, and has no SSH key.`}>
        <Rows label="GitHub"><TokenRow github={github} client={client} whose={`${title}’s`} onSaid={said} help={`From ${title}’s own GitHub user, made for a machine. It starts with github_pat_.`} /></Rows>
        {github.error ? <FlowError>{github.error}</FlowError> : null}
      </Section>
      <Section part="projects" title="Projects" description={`A project’s Leads give ${title} its role, within their own.`} actions={<Button variant="tertiary" size="compact" aria-label="Change its projects" onClick={openPanel}>Change</Button>}>
        {projectsError ? <FlowError>{projectsError}</FlowError> : projects === null ? <Hint>Loading…</Hint>
          : projects.length ? <Rows label="Projects">{projects.map((entry) => <Row key={entry.projectId} title={entry.project}><span className="text-caption text-foreground">{entry.role}</span></Row>)}</Rows>
          : <Note>In no project you can see.</Note>}
      </Section>
    </div>
  </SettingsCanvas>;
}

/** How many machines the bot's page lists before the rest fold. */
const MACHINES_SHOWN = 6;
/** Where the bot's new work starts: a switch on each machine it may use, the team's and its own. */
function BotMachines({ bot, client, heading, machines }: { bot: PersonView; client: typeof rpcClient; heading: SettingsHeading; machines: readonly SettingsMachineView[] }) {
  const name = personName(bot);
  const { settings, error, keep } = useBotSettings(client);
  const { line, said, failed } = useChangeLine((failure) => refusalOf(failure, 'Save its settings'));
  const [saving, setSaving] = useState(false);
  const [all, setAll] = useState(false);
  const home = settings?.defaults.machineId ?? null;
  const usable = machines.filter(({ owner }) => owner === undefined || owner === bot.principalId)
    .sort((left, right) => Number(right.id === home) - Number(left.id === home) || Number(right.state === 'online') - Number(left.state === 'online') || left.label.localeCompare(right.label));
  const toggle = async (machine: SettingsMachineView, defaults: UserSettings['defaults']) => {
    const off = machine.id === home;
    setSaving(true);
    try {
      await keep({ defaults: { ...defaults, machineId: off ? null : machine.id } });
      said(off ? `GitSpace chooses where ${name}’s new work starts.` : `${name}’s new work starts on ${machine.label}.`, () => keep({ defaults }));
    } catch (failure) { failed(refusalOf(failure, 'Save its settings')); }
    finally { setSaving(false); }
  };
  return <SettingsCanvas {...heading} line={line}><div data-bot-page="my-machines" className="flex flex-col gap-3">
    {error ? <FlowError>{error}</FlowError> : settings === null ? <Hint>Loading…</Hint> : usable.length === 0 ? <Note>The team has no machine yet. Its work starts on the first one you add.</Note> : <>
      <Rows label="Machines">{(all ? usable : usable.slice(0, MACHINES_SHOWN)).map((machine, index) => <Row key={machine.id} index={index} title={machine.label} description={`${machine.owner === undefined ? 'The team’s' : `${name}’s own`} · ${machine.state === 'online' ? 'Online' : 'Not online'}`}
        extra={<Switch label="Start its new work here when it’s online" checked={machine.id === home} disabled={saving} onToggle={() => void toggle(machine, settings.defaults)} />} />)}</Rows>
      {usable.length > MACHINES_SHOWN ? <div><Button variant="ghost" size="compact" aria-expanded={all} onClick={() => setAll((now) => !now)}>{all ? 'Show fewer' : `Show all ${usable.length}`}</Button></div> : null}
    </>}
    <Note>{placement('the one chosen here')}</Note>
    <Note>To give {name} a machine of its own, open one under Machines and choose “Give to…”.</Note>
  </div></SettingsCanvas>;
}
