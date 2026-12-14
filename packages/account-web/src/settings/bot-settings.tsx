// "Settings for" a bot (TEAMS-DESIGN §10, step 10 B3): an Owner or Admin switches Settings to a bot they manage and
// sees its own pages, the viewer's own pages that a bot has too: Profile, Git identity, Defaults, Inference, its
// secrets, Approved scripts and Sign-ins (in place of Passkeys and devices and MCP clients, since a bot has no passkey
// and acts only over MCP). Every call for the bot goes through `botRpcClient` (`?as=<bot>`), which the cloud answers as
// the bot; renaming it, reading its projects and its approved scripts are the viewer's own calls about it (the viewer's
// `scripts.list` holds the scripts of the bots they sponsor, and every bot's for Owners and Admins).
import type { UserSettings } from '@gitspace/protocol';
import type { GitHubPerson } from '@gitspace/protocol/github';
import type { PersonProjectCodec, PersonView } from '@gitspace/protocol/rpc-contract';
import { whyAccount, type AccountRole } from '@gitspace/protocol/teams';
import { Button, InputField, InputGroup, Select, SelectContent, SelectItem, SelectTrigger } from '@gitspace/ui';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { InputOf } from 'result-rpc';
import { PageCanvas, PageHeader } from '../GitSpaceShell.js';
import { formatRelativeTime } from '../relative-time.js';
import type { SettingsPageId } from '../routes.js';
import { botRpcClient, rpcClient } from '../rpc-client.js';
import { PrincipalScriptsPage } from './approved-scripts.js';
import { BotSecretsPage, botSecretsApi } from './bot-secrets.js';
import { BotSignIns } from './bot-signins.js';
import { MyInferenceSettings } from './my-inference.js';
import { AgentPreferencesEditor, agentPreferencesApi } from './agent-preferences.js';
import { personName, type InviteProject } from './team-flows.js';
import { Facts, Field, FlowError, Hint, Note, refusalOf, Row, Rows, Section } from './team-kit.js';

/** A bot's page: its nav label and its description, for the bot named `name`. */
type BotPage = (name: string) => { label: string; description: string };
/** The pages a bot has, by the id of the viewer's own page each mirrors. */
export const BOT_PAGES: Partial<Readonly<Record<SettingsPageId, BotPage>>> = {
  profile: (name) => ({ label: 'Profile', description: `${name}’s name, handle, sponsor and projects.` }),
  git: (name) => ({ label: 'Git identity', description: `The commit author of turns ${name} starts, and its own fine-grained GitHub token.` }),
  defaults: (name) => ({ label: 'Defaults', description: `What a new run ${name} starts begins with.` }),
  agent: (name) => ({ label: 'Agent preferences', description: `How ${name} wants agents to work: its own, never its sponsor’s. An agent gets them as a message on the turns ${name} starts. Plain text, never a secret value.` }),
  'my-inference': (name) => ({ label: 'Inference', description: `${name}’s own provider accounts, API keys only. A profile that allows their kind pays with them while ${name} holds a workspace or starts its turn; otherwise the team’s pay.` }),
  'my-secrets': (name) => ({ label: `${name}’s secrets`, description: `${name}’s own secrets: only turns ${name} starts use them, under each one’s rule.` }),
  'my-scripts': (name) => ({ label: 'Approved scripts', description: `Scripts approved For ${name}: only ${name}’s agents run them, while it holds the workspace. Its sponsor revokes and edits them.` }),
  passkeys: (name) => ({ label: 'Sign-ins', description: `How ${name} signs in over MCP: connected apps and client secrets, each with its slice of ${name}’s projects and capabilities.` }),
};
/** The bot's nav, in order: Sign-ins last. */
export const BOT_PAGE_IDS: readonly SettingsPageId[] = ['profile', 'git', 'defaults', 'agent', 'my-inference', 'my-secrets', 'my-scripts', 'passkeys'];
/** The bot page a team page with a personal half opens (an address from before the You pages, or "Settings for"
 * picked there). */
const BOT_PAGE_OF_TEAM_PAGE: Partial<Readonly<Record<SettingsPageId, SettingsPageId>>> = { inference: 'my-inference', secrets: 'my-secrets', 'approved-scripts': 'my-scripts' };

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
export function BotSettingsPage({ bot, page, projects, machines, onChanged }: { bot: PersonView; page: SettingsPageId; projects: readonly InviteProject[]; machines: readonly { id: string; label: string }[]; onChanged(): void }) {
  const name = personName(bot);
  const client = useMemo(() => botRpcClient(bot.principalId), [bot.principalId]);
  const preferences = useMemo(() => agentPreferencesApi(client), [client]);
  const secrets = useMemo(() => botSecretsApi(client), [client]);
  const info = (BOT_PAGES[page] ?? BOT_PAGES.profile)?.(name);
  const body: ReactNode = page === 'git' || page === 'defaults' ? <BotSettingsForm key={page} client={client} page={page} bot={bot} machines={machines} />
    : page === 'agent' ? <AgentPreferencesEditor key={bot.principalId} api={preferences} owner={name} />
    : page === 'my-inference' ? <MyInferenceSettings client={client} bot />
    : page === 'my-secrets' ? <BotSecretsPage api={secrets} bot={name} sponsor={bot.bot?.sponsor?.name ?? 'its sponsor'} />
    : page === 'my-scripts' ? <PrincipalScriptsPage principalId={bot.principalId} botName={name} projects={projects} />
    : page === 'passkeys' ? <BotSignIns bot={bot} projects={projects} />
    : <BotProfile bot={bot} onChanged={onChanged} />;
  return <PageCanvas>
    <PageHeader kicker={`Settings for ${name}`} title={info?.label ?? 'Profile'} description={info?.description} />
    <div data-bot-page={page} className="flex flex-col gap-8">{body}</div>
  </PageCanvas>;
}

/** Its name and what it is for (`bots.update`), with its handle, account role, sponsor and projects. */
function BotProfile({ bot, onChanged }: { bot: PersonView; onChanged(): void }) {
  const [name, setName] = useState(bot.displayName ?? '');
  const [description, setDescription] = useState(bot.bot?.description ?? '');
  const [projects, setProjects] = useState<readonly InputOf<typeof PersonProjectCodec>[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void rpcClient.people.get({ principalId: bot.principalId }).then((read) => {
      if (!live) return;
      if (read.status === 'ok') setProjects(read.value.projects);
      else setError(refusalOf(read.error, 'Read its projects'));
    });
    return () => { live = false; };
  }, [bot.principalId]);
  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    const saved = await rpcClient.bots.update({ principalId: bot.principalId, name, description });
    setBusy(false);
    if (saved.status === 'error') { setError(refusalOf(saved.error, 'Save its profile')); return; }
    onChanged();
  };
  const sponsor = bot.bot?.sponsor ?? null;
  return <>
    <Section title="Identity" actions={<Button variant="primary" loading={busy} disabled={busy} onClick={() => void save()}>Save changes</Button>}>
      <Field label="Name" value={name} onChange={setName} />
      <Field label="What it’s for" value={description} onChange={setDescription} />
      <Facts title="The bot" items={[`Handle: ${bot.bot?.handle ?? ''}`, 'Team role: Member, never more', sponsor ? `Sponsor: ${sponsor.name}` : 'Sponsor: none, so its sign-ins are blocked']} />
      {error ? <FlowError>{error}</FlowError> : null}
    </Section>
    <Section title="Projects" description="Its project roles, given like anyone’s by each project’s Leads, within their own.">
      {projects === null ? <Hint>Loading…</Hint> : projects.length ? <Rows label="Projects">{projects.map((entry, index) => <Row key={entry.projectId} index={index} title={entry.project} description={entry.role} />)}</Rows>
        : <Note>In no project you can see.</Note>}
    </Section>
  </>;
}

/** Git identity or Defaults: the bot's own settings (`settings.get`, `settings.update` as the bot). */
function BotSettingsForm({ client, page, bot, machines }: { client: typeof rpcClient; page: 'git' | 'defaults'; bot: PersonView; machines: readonly { id: string; label: string }[] }) {
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void client.settings.get({}).then((read) => {
      if (!live) return;
      if (read.status === 'ok') setSettings(read.value);
      else setError(refusalOf(read.error, 'Read its settings'));
    });
    return () => { live = false; };
  }, [client]);
  const save = async (): Promise<void> => {
    if (!settings) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const saved = await client.settings.update({ expectedRevision: settings.revision, onboardingComplete: settings.onboardingComplete, profile: settings.profile, git: settings.git, defaults: settings.defaults });
    setBusy(false);
    if (saved.status === 'error') { setError(refusalOf(saved.error, 'Save its settings')); return; }
    setSettings(saved.value);
    setNotice('Saved');
  };
  const actions = <Button variant="primary" loading={busy} disabled={busy || settings === null} onClick={() => void save()}>Save changes</Button>;
  const status = <>{error ? <FlowError>{error}</FlowError> : null}{notice ? <p role="status" className="text-caption text-foreground">{notice}</p> : null}</>;
  if (settings === null) return error ? <FlowError>{error}</FlowError> : <Hint>Loading…</Hint>;
  if (page === 'defaults') {
    return <Section title="Placement" actions={actions}>
      <div className="flex items-center justify-between gap-3">
        <span className="text-body text-foreground">Default machine: new spaces it opens go here when available</span>
        <Select value={settings.defaults.machineId ?? ''} onValueChange={(value) => setSettings({ ...settings, defaults: { ...settings.defaults, machineId: value || null } })}>
          <SelectTrigger aria-label="Default machine" />
          <SelectContent>{[{ id: '', label: 'Automatic' }, ...machines].map((machine, index) => <SelectItem key={machine.id} value={machine.id} index={index}>{machine.label}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      {status}
    </Section>;
  }
  return <>
    <Section title="Commit identity" description={`The author of commits in turns ${personName(bot)} starts.`} actions={actions}>
      <Field label="Author name" value={settings.git.authorName} onChange={(authorName) => setSettings({ ...settings, git: { ...settings.git, authorName } })} />
      <Field label="Author email" value={settings.git.authorEmail} onChange={(authorEmail) => setSettings({ ...settings, git: { ...settings.git, authorEmail } })} />
      {status}
    </Section>
    <BotGitHubToken client={client} name={personName(bot)} />
  </>;
}

/** The bot's own fine-grained GitHub token (`github.person.token.set`, as the bot), for its machine-user account. */
function BotGitHubToken({ client, name }: { client: typeof rpcClient; name: string }) {
  const [person, setPerson] = useState<GitHubPerson | null>(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (operation: string, call: () => Promise<{ status: 'ok'; value: GitHubPerson } | { status: 'error'; error: unknown }>): Promise<void> => {
    setBusy(true);
    setError(null);
    const result = await call();
    setBusy(false);
    if (result.status === 'error') { setError(refusalOf(result.error, operation)); return; }
    setPerson(result.value);
    setToken('');
  };
  useEffect(() => { void run('Read its GitHub', () => client.github.person.get({})); }, [client]);
  const fineGrained = person?.tokens.find((entry) => entry.kind === 'fine-grained');
  return <Section title="GitHub" description={`Agent commands in turns ${name} starts reach GitHub with this token where it reaches the repository, and with the team’s GitHub App elsewhere; it is also their GH_TOKEN, for gh. Once it is set, a push the App would make for ${name} is refused where its login can’t push.`}>
    <Rows label="GitHub">
      <Row title="Fine-grained token" description={fineGrained ? `@${fineGrained.login} · connected ${formatRelativeTime(new Date(fineGrained.connectedAt))}` : `A fine-grained personal access token (github_pat_…) of ${name}’s own GitHub machine-user account.`}>
        {fineGrained
          ? <Button variant="secondary" size="compact" loading={busy} disabled={busy} onClick={() => void run('Disconnect its token', () => client.github.person.disconnect({ kind: 'fine-grained' }))}>Disconnect</Button>
          : <span className="flex flex-wrap items-center gap-2">
            <InputGroup><InputField index={0} label="Fine-grained token" type="password" autoComplete="off" placeholder="github_pat_…" value={token} onChange={setToken} /></InputGroup>
            <Button variant="secondary" size="compact" loading={busy} disabled={busy || token.trim() === ''} onClick={() => void run('Save its token', () => client.github.person.token.set({ token }))}>Save</Button>
          </span>}
      </Row>
    </Rows>
    {error ? <FlowError>{error}</FlowError> : null}
  </Section>;
}
