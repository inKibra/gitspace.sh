// Settings is a full page: it replaces the app sidebar, with "← Back to work" at the top of its own nav, then your own
// pages ("User · You (<name>)"), then the team's ("Team · <team name>"), which only Owners and Admins see (TEAMS-DESIGN
// §2). Every page is one entry of SETTINGS_PAGES, addressed as `/settings?page=<id>`. A resource that can be the team's
// or a person's has two pages: yours (`my-*`) under You, and the team's under Team, where Owners and Admins also see
// each person's under Everyone. Someone who manages a bot gets "Settings for" above them (Q-B9): picking a bot shows
// its own pages in place of yours (`bot-settings.tsx`), addressed as `/settings?page=<id>&bot=<principal id>`.
import type { IconComponent } from '@gitspace/ui';
import { BookOpen01, ClipboardCheck, Code02, GitBranch01, GitPullRequest, Globe02, Key01, LayersThree01, Lock01, Mail01, MessageChatCircle, MessageTextSquare01, Monitor01, PuzzlePiece01, Rocket02, Server01, Settings02, Sliders01, Stars01, Terminal, User01, Users01 } from '@untitledui/icons';
import type { ComponentType, ReactNode } from 'react';
import { EmptyState, PageCanvas, PageHeader } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { SETTINGS_BOT_PARAM, SETTINGS_PAGE_IDS, SETTINGS_PAGE_LABELS, SETTINGS_PAGE_PARAM, type SettingsPageId } from '../routes.js';
import {
  DefaultsSettings, DomainsSettings, GitHubSettings, GitSettings, MachineSettings, McpAccessSettings, PasskeysAndDevicesSettings, ProfileSettings, RunSetupAgain, RuntimeSettingsEditor,
  RuntimeSyncBadge, SaveChanges, SaveState, SourceSettings, type SettingsPageProps,
} from '../SettingsPage.js';
import { whyAccount, type AccountAction } from '@gitspace/protocol/teams';
import { useViewer } from '../SynchronizationProvider.js';
import { useHandle } from '../handle.js';
import { AuditLogPage } from './audit.js';
import { PrincipalScriptsPage, TeamScriptsPage } from './approved-scripts.js';
import { MachineProfilesPage } from './machine-profiles.js';
import { BOT_PAGE_IDS, BOT_PAGES, BotSettingsPage, botPageOf, useManagedBots } from './bot-settings.js';
import { FullPage, NavGroup, NavItem, SettingsFor } from './frame.js';
import { MyInferenceSettings } from './my-inference.js';
import { MySecretsSettings } from './my-secrets.js';
import { useRefreshProviderConnected } from '../inbox/data.js';
import { MyAgentPreferences } from './agent-preferences.js';
import { SlackLinkSettings } from './slack-link.js';
import { AccountMailPage } from './mail-contacts.js';
import { useTeamTitle, useYouTitle } from './scope.js';
import { InvitePeopleAction, PeopleAndRolesPage } from './team.js';
import { personName } from './team-flows.js';

/** The pages the app renders with their own data, canvas and header (their group's title as its kicker). */
export type SettingsSurfaceId = 'my-plugins' | 'my-browsers' | 'my-skills' | 'inference' | 'plugins' | 'browsers' | 'skills' | 'secrets';

export interface SettingsFrameProps extends SettingsPageProps {
  page: SettingsPageId;
  /** The bot whose own pages show ("Settings for"); null for the viewer's. */
  bot: string | null;
  surfaces: Readonly<Record<SettingsSurfaceId, ReactNode>>;
  /** Opens `page`, for `bot` or (null) for the viewer. */
  onOpenPage(page: SettingsPageId, bot: string | null): void;
  /** Back to work. */
  onBack(): void;
}

/** `group`: the viewer's own pages (`you`) or the team's (`team`, Owners and Admins only: a Member never sees its nav
 * entries, and its address shows them who manages it in place of its controls). `action`: the account action a
 * viewer needs to see the page. */
interface PageBase { group: 'you' | 'team'; icon: IconComponent; action?: AccountAction }
/** A page of settings sections, under a header with its label and description. */
interface SectionsPage extends PageBase { description: string; Page: ComponentType<SettingsPageProps>; Actions: ComponentType<SettingsPageProps> }
type SettingsPageEntry = SectionsPage | (PageBase & { surface: SettingsSurfaceId });

function RuntimeActions(props: SettingsPageProps) {
  return <><SaveState {...props} /><RuntimeSyncBadge runtimeSync={props.runtimeSync} /></>;
}
function NoActions() {
  return null;
}
function RuntimeAdvanced(props: SettingsPageProps) {
  return <><RuntimeSettingsEditor {...props} sections={['Advanced']} tab="Advanced" /><RunSetupAgain /></>;
}
/** You › Inference: the viewer's own provider accounts; each read refreshes the Inbox's "Connect a model provider"
 * row, which reads them. */
export function OwnInference() {
  const refreshProviderConnected = useRefreshProviderConnected();
  return <MyInferenceSettings onRead={() => void refreshProviderConnected()} />;
}
function AccountMailSettings() {
  const viewer = useViewer();
  const canEdit = viewer?.accountRole === 'owner' || viewer?.accountRole === 'admin';
  return <AccountMailPage canEdit={canEdit} />;
}

export const SETTINGS_PAGES: Readonly<Record<SettingsPageId, SettingsPageEntry>> = {
  profile: { group: 'you', icon: glyph(User01), description: 'Your own name and appearance, shared by every machine.', Page: ProfileSettings, Actions: SaveChanges },
  git: { group: 'you', icon: glyph(GitBranch01), description: 'Your own commit author for turns you start, the SSH key your own machines use, and your GitHub.', Page: GitSettings, Actions: SaveChanges },
  defaults: { group: 'you', icon: glyph(Sliders01), description: 'Your own defaults for new work.', Page: DefaultsSettings, Actions: SaveChanges },
  agent: { group: 'you', icon: glyph(MessageTextSquare01), description: 'Your own preferences for how agents work for you: tone, habits, what to ask first. An agent gets them as a message on the turns you start, not on automations’ turns; with several people, the latest message’s sender’s apply. Plain text, never a secret value.', Page: () => <MyAgentPreferences />, Actions: NoActions },
  'my-inference': { group: 'you', icon: glyph(Stars01), description: 'Your own provider accounts: subscriptions and API keys only you see. A profile that allows their kind pays with them while you hold a workspace or start its turn; otherwise the team’s pay.', Page: () => <OwnInference />, Actions: NoActions },
  'my-plugins': { group: 'you', icon: glyph(PuzzlePiece01), surface: 'my-plugins' },
  'my-browsers': { group: 'you', icon: glyph(Monitor01), surface: 'my-browsers' },
  'my-skills': { group: 'you', icon: glyph(BookOpen01), surface: 'my-skills' },
  'my-secrets': { group: 'you', icon: glyph(Lock01), description: 'Your own values for what your projects ask each holder for. Only you see and set them; GitSpace uses one only in workspaces you hold, for your own runs.', Page: ({ projects }) => <MySecretsSettings projects={projects} />, Actions: NoActions },
  'my-scripts': { group: 'you', icon: glyph(Code02), description: 'Your own approved scripts: those approved for you, and the team and project ones your agents may also run.', Page: ({ projects }) => <PrincipalScriptsPage principalId={null} projects={projects} />, Actions: NoActions },
  'my-machines': { group: 'you', icon: glyph(Server01), description: 'Your own machines: they join only workspaces you hold and use your own SSH key.', Page: (props) => <MachineSettings {...props} whose="yours" />, Actions: NoActions },
  passkeys: { group: 'you', icon: glyph(Key01), description: 'Your own passkeys and signed-in browsers; each browser has its own revocable key.', Page: PasskeysAndDevicesSettings, Actions: SaveState },
  mcp: { group: 'you', icon: glyph(Terminal), description: 'Your own MCP clients: apps that act as you, each limited to the projects and capabilities you give it.', Page: McpAccessSettings, Actions: SaveState },
  slack: { group: 'you', icon: glyph(MessageChatCircle), description: 'Your own Slack links: the Slack users @GitSpace answers as you, with what you can see in GitSpace.', Page: () => <SlackLinkSettings />, Actions: NoActions },
  people: { group: 'team', icon: glyph(Users01), description: 'The team’s people, bots, allowed email domains, the roles that decide what each may do, and everyone’s signed-in browsers.', Page: PeopleAndRolesPage, Actions: InvitePeopleAction },
  inference: { group: 'team', icon: glyph(Stars01), surface: 'inference' },
  plugins: { group: 'team', icon: glyph(PuzzlePiece01), surface: 'plugins' },
  browsers: { group: 'team', icon: glyph(Monitor01), surface: 'browsers' },
  skills: { group: 'team', icon: glyph(BookOpen01), surface: 'skills' },
  secrets: { group: 'team', icon: glyph(Lock01), surface: 'secrets' },
  mail: { group: 'team', icon: glyph(Mail01), description: 'The team’s inbound mailbox domain, outbound send_email transport, and default-deny Contacts inherited by every project.', Page: AccountMailSettings, Actions: NoActions },
  'approved-scripts': { group: 'team', icon: glyph(Code02), description: 'The team’s approved scripts, each with its versions and who approved them, the project ones you can see, and everyone’s personal ones you can see.', Page: ({ projects }) => <TeamScriptsPage projects={projects} />, Actions: NoActions },
  machines: { group: 'team', icon: glyph(Server01), description: 'The team’s machines and cloud image, with live fleet state and placement notes from GitSpace Cloud, and everyone’s own machines.', Page: (props) => <MachineSettings {...props} whose="team" />, Actions: NoActions },
  'machine-profiles': { group: 'team', icon: glyph(LayersThree01), description: 'The team’s machine profiles: what a machine needs for a kind of work, as checks, a setup script and a teardown script, in numbered versions. A project’s Environment names the profiles its work needs.', Page: () => <MachineProfilesPage />, Actions: NoActions },
  github: { group: 'team', icon: glyph(GitPullRequest), description: 'The team’s GitHub App, which GitHub installs on your repositories to link your projects and send their webhooks here, and the SSH key team machines use.', Page: GitHubSettings, Actions: SaveState },
  domains: { group: 'team', icon: glyph(Globe02), description: 'The team’s GitSpace handle and the globally reserved namespace it names.', Page: DomainsSettings, Actions: SaveChanges },
  source: { group: 'team', icon: glyph(Rocket02), description: 'The team’s worker, machine runtime, and frontend. Launch any target independently from the GitSpace project; return to stable here.', Page: SourceSettings, Actions: SaveState },
  runtime: { group: 'team', icon: glyph(Settings02), description: 'The team’s runtime configuration, shared by every inference profile, and first-run setup. Models, agents and providers are under Inference.', Page: RuntimeAdvanced, Actions: RuntimeActions },
  audit: { group: 'team', icon: glyph(ClipboardCheck), action: 'account.audit', description: 'The team’s audit log: who did what in the team, kept for a year: team changes, prompts, phase moves, approvals, resources and settings.', Page: AuditLogPage, Actions: NoActions },
};

/** Settings: its nav beside the page the URL names, for the viewer or a bot they manage. */
export function SettingsPage({ page, bot: botId, surfaces, onOpenPage, onBack, ...props }: SettingsFrameProps) {
  // The viewer's own name, as the team's people name them.
  const viewerName = useHandle()?.viewerName?.trim() || null;
  const you = useYouTitle();
  const team = useTeamTitle();
  const entry = SETTINGS_PAGES[page];
  const viewer = useViewer();
  const managed = useManagedBots(viewer?.accountRole ?? null);
  const bot = botId === null ? null : managed.bots?.find((candidate) => candidate.principalId === botId) ?? null;
  const botPage = botPageOf(page);
  // Your own pages are everyone's; the team's are Owners' and Admins' (and their `action`'s).
  const visible = (candidate: SettingsPageId) => {
    const { group, action } = SETTINGS_PAGES[candidate];
    if (group === 'you') return true;
    return viewer !== null && viewer.accountRole !== 'member' && (action === undefined || whyAccount(viewer.accountRole, action) === null);
  };
  const item = (candidate: SettingsPageId, label: string, active: boolean, forBot: string | null) => <NavItem key={candidate} id={candidate} label={label} icon={SETTINGS_PAGES[candidate].icon}
    href={`/settings?${SETTINGS_PAGE_PARAM}=${candidate}${forBot === null ? '' : `&${SETTINGS_BOT_PARAM}=${encodeURIComponent(forBot)}`}`} active={active} onOpen={() => onOpenPage(candidate, forBot)} />;
  const group = (id: PageBase['group']) => SETTINGS_PAGE_IDS.filter((candidate) => SETTINGS_PAGES[candidate].group === id && visible(candidate))
    .map((candidate) => item(candidate, SETTINGS_PAGE_LABELS[candidate], botId === null && candidate === page, null));
  const teamItems = group('team');
  const botName = bot ? personName(bot) : '';
  const picker = viewer && managed.bots?.length ? <SettingsFor current={bot?.principalId ?? viewer.principalId}
    choices={[{ id: viewer.principalId, label: `${viewerName ?? 'You'} (you)` }, ...managed.bots.map((candidate) => {
      const sponsor = candidate.bot?.sponsor ?? null;
      return { id: candidate.principalId, label: `${personName(candidate)} · ${sponsor ? `sponsored by ${sponsor.principalId === viewer.principalId ? 'you' : sponsor.name}` : 'no sponsor'}` };
    })]}
    onPick={(id) => id === viewer.principalId ? onOpenPage(botId === null ? page : botPage, null) : onOpenPage(botPageOf(page), id)} /> : null;
  const nav = <>
    {picker}
    {bot ? <NavGroup id="bot" title={`Bot · ${botName}`}>{BOT_PAGE_IDS.map((candidate) =>
      item(candidate, BOT_PAGES[candidate]?.(botName).label ?? SETTINGS_PAGE_LABELS[candidate], candidate === botPage, bot.principalId))}</NavGroup>
      : <NavGroup id="you" title={you}>{group('you')}</NavGroup>}
    {teamItems.length ? <NavGroup id="team" title={team}>{teamItems}</NavGroup> : null}
  </>;
  // A bot's pages, for someone who manages it; anyone else is told why not.
  const refusal = viewer === null ? null : whyAccount(viewer.accountRole, 'account.bots');
  const botView = botId === null ? null
    : bot ? <BotSettingsPage bot={bot} page={botPage} projects={props.projects} machines={props.machines.map(({ id, label }) => ({ id, label }))} onChanged={managed.reload} />
    : <PageCanvas>{refusal !== null ? <EmptyState title="You can’t open this bot’s settings" description={`${refusal}: its sponsor, Owners and Admins manage a bot`} />
      : managed.bots === null ? <EmptyState title="Loading the bot’s settings…" />
      : <EmptyState title="No such bot is on this team" description="It may have been removed. Pick another under Settings for." />}</PageCanvas>;
  return <FullPage back="Back to work" onBack={onBack} nav={nav}>
    {botView !== null ? <div key={`${botId}:${botPage}`} data-settings-page={botPage} data-settings-for-bot={botId} className="flex min-h-0 flex-1 flex-col">{botView}</div>
      : !visible(page) ? <div key={page} data-settings-page={page} className="flex min-h-0 flex-1 flex-col"><PageCanvas>
        <PageHeader kicker={team} title={SETTINGS_PAGE_LABELS[page]} />
        <EmptyState title="Owners and Admins manage this" description={viewer === null ? 'Loading who you are…' : 'Your team role doesn’t include this page. Ask an Owner or Admin if something here needs changing.'} />
      </PageCanvas></div>
      : 'surface' in entry ? <div key={page} data-settings-page={page} className="flex min-h-0 flex-1 flex-col">{surfaces[entry.surface]}</div>
      : <div key={page} data-settings-page={page} className="flex min-h-0 flex-1 flex-col"><PageCanvas>
        <PageHeader kicker={entry.group === 'you' ? you : team} title={SETTINGS_PAGE_LABELS[page]} description={entry.description} actions={<entry.Actions {...props} />} />
        <div className="flex flex-col gap-8"><entry.Page {...props} /></div>
      </PageCanvas></div>}
  </FullPage>;
}
