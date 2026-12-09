// Settings is a full page: it replaces the app sidebar, with "← Back to work" at the top of its own nav, then your own
// pages ("User · You (<name>)"), then the team's ("Team · <team name>"). Every page is one entry of SETTINGS_PAGES, addressed
// as `/settings?page=<id>`. A resource that can be the team's or a person's has one page, in the team's group, with a
// Team | Yours toggle (`scope.tsx`), as Machines has it. Someone who manages a bot gets "Settings for" above them
// (Q-B9): picking a bot shows its own pages in place of yours (`bot-settings.tsx`), addressed as
// `/settings?page=<id>&bot=<principal id>`.
import type { IconComponent } from '@gitspace/ui';
import { BookOpen01, ClipboardCheck, Code02, GitBranch01, GitPullRequest, Globe02, Key01, LayersThree01, Lock01, MessageChatCircle, MessageTextSquare01, Monitor01, PuzzlePiece01, Rocket02, Server01, Settings02, Sliders01, Stars01, Terminal, User01, Users01 } from '@untitledui/icons';
import type { ComponentType, ReactNode } from 'react';
import { EmptyState, PageCanvas, PageHeader } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { SETTINGS_BOT_PARAM, SETTINGS_PAGE_IDS, SETTINGS_PAGE_LABELS, SETTINGS_PAGE_PARAM, type SettingsPageId } from '../routes.js';
import {
  DefaultsSettings, GitHubSettings, GitSettings, HostnameSettings, MachineSettings, McpAccessSettings, PasskeysAndDevicesSettings, ProfileSettings, RuntimeSettingsEditor,
  RuntimeSyncBadge, SaveChanges, SaveState, SourceSettings, type SettingsPageProps,
} from '../SettingsPage.js';
import { whyAccount, type AccountAction } from '@gitspace/protocol/teams';
import { useViewer } from '../SynchronizationProvider.js';
import { useHandle } from '../handle.js';
import { AuditLogPage } from './audit.js';
import { ApprovedScriptsSettings } from './approved-scripts.js';
import { MachineProfilesPage } from './machine-profiles.js';
import { BOT_PAGE_IDS, BOT_PAGES, BotSettingsPage, botPageOf, useManagedBots } from './bot-settings.js';
import { FullPage, NavGroup, NavItem, SettingsFor } from './frame.js';
import { MyInferenceSettings } from './my-inference.js';
import { useRefreshProviderConnected } from '../inbox/data.js';
import { MyAgentPreferences } from './agent-preferences.js';
import { SlackLinkSettings } from './slack-link.js';
import { useTeamTitle } from './scope.js';
import { InvitePeopleAction, PeopleAndRolesPage } from './team.js';
import { personName } from './team-flows.js';

/** The pages the app renders with their own data, canvas and header (the team's name as its kicker). */
export type SettingsSurfaceId = 'inference' | 'plugins' | 'browsers' | 'skills' | 'secrets';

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

/** `group`: the viewer's own pages (`you`) or the team's (`team`). `action`: the account action a viewer needs to see
 * the page. `staff`: Owners and Admins only, never a Member. Others never see its nav entry, and its address shows them
 * who manages it in place of its controls. */
interface PageBase { group: 'you' | 'team'; icon: IconComponent; action?: AccountAction; staff?: true }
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
  return <RuntimeSettingsEditor {...props} sections={['Advanced']} tab="Advanced" />;
}
/** The viewer's own provider accounts, the Yours side of Inference; each read refreshes the Inbox's "Connect a model
 * provider" row, which reads them. */
export function OwnInference() {
  const refreshProviderConnected = useRefreshProviderConnected();
  return <MyInferenceSettings onRead={() => void refreshProviderConnected()} />;
}

export const SETTINGS_PAGES: Readonly<Record<SettingsPageId, SettingsPageEntry>> = {
  profile: { group: 'you', icon: glyph(User01), description: 'Your name and appearance, shared by every machine, and the team’s GitSpace handle.', Page: ProfileSettings, Actions: SaveChanges },
  git: { group: 'you', icon: glyph(GitBranch01), description: 'How commits from turns you start are authored, the SSH key your own machines use, and your GitHub.', Page: GitSettings, Actions: SaveChanges },
  defaults: { group: 'you', icon: glyph(Sliders01), description: 'Cloud-owned defaults for new work.', Page: DefaultsSettings, Actions: SaveChanges },
  agent: { group: 'you', icon: glyph(MessageTextSquare01), description: 'How you like agents to work for you: tone, habits, what to ask first. An agent gets them as a message on the turns you start, not on automations’ turns; with several people, the latest message’s sender’s apply. Plain text, never a secret value.', Page: () => <MyAgentPreferences />, Actions: NoActions },
  passkeys: { group: 'you', icon: glyph(Key01), description: 'Your passkeys and your signed-in browsers; each browser has its own revocable key.', Page: PasskeysAndDevicesSettings, Actions: SaveState },
  mcp: { group: 'you', icon: glyph(Terminal), description: 'Apps that act as you over MCP, each limited to the projects and capabilities you give it.', Page: McpAccessSettings, Actions: SaveState },
  slack: { group: 'you', icon: glyph(MessageChatCircle), description: 'The Slack users @GitSpace answers as you, with what you can see in GitSpace.', Page: () => <SlackLinkSettings />, Actions: NoActions },
  people: { group: 'team', icon: glyph(Users01), description: 'People, bots, allowed email domains, the roles that decide what each may do, and everyone’s signed-in browsers.', Page: PeopleAndRolesPage, Actions: InvitePeopleAction },
  inference: { group: 'team', icon: glyph(Stars01), surface: 'inference' },
  plugins: { group: 'team', icon: glyph(PuzzlePiece01), surface: 'plugins' },
  browsers: { group: 'team', icon: glyph(Monitor01), surface: 'browsers' },
  skills: { group: 'team', icon: glyph(BookOpen01), surface: 'skills' },
  secrets: { group: 'team', icon: glyph(Lock01), surface: 'secrets' },
  'approved-scripts': { group: 'team', icon: glyph(Code02), description: 'Scripts approved for agents, each with its versions and who approved them. Team: the team’s, and the project and personal ones you can see. Yours: those approved for you, and the team and project ones your agents may also run.', Page: ({ projects }) => <ApprovedScriptsSettings projects={projects} />, Actions: NoActions },
  machines: { group: 'team', icon: glyph(Server01), description: 'Live fleet state and placement notes from GitSpace Cloud.', Page: MachineSettings, Actions: SaveChanges },
  'machine-profiles': { group: 'team', icon: glyph(LayersThree01), description: 'What a machine needs for a kind of work: checks, a setup script and a teardown script, in numbered versions. A project’s Environment names the profiles its work needs.', Page: () => <MachineProfilesPage />, Actions: NoActions },
  github: { group: 'team', icon: glyph(GitPullRequest), staff: true, description: 'The team’s GitHub App, which GitHub installs on your repositories to link your projects and send their webhooks here, and the SSH key team machines use.', Page: GitHubSettings, Actions: SaveState },
  domains: { group: 'team', icon: glyph(Globe02), staff: true, description: 'Your globally reserved GitSpace namespace.', Page: HostnameSettings, Actions: SaveState },
  source: { group: 'team', icon: glyph(Rocket02), staff: true, description: 'The team-owned worker, machine runtime, and frontend. Launch any target independently from the GitSpace project; return to stable here.', Page: SourceSettings, Actions: SaveState },
  runtime: { group: 'team', icon: glyph(Settings02), staff: true, description: 'Shared runtime configuration for every inference profile. Models, agents and providers are under Inference.', Page: RuntimeAdvanced, Actions: RuntimeActions },
  audit: { group: 'team', icon: glyph(ClipboardCheck), action: 'account.audit', description: 'Who did what in the team, kept for a year: team changes, prompts, phase moves, approvals, resources and settings.', Page: AuditLogPage, Actions: NoActions },
};

/** Settings: its nav beside the page the URL names, for the viewer or a bot they manage. */
export function SettingsPage({ page, bot: botId, surfaces, onOpenPage, onBack, ...props }: SettingsFrameProps) {
  // The viewer's own name, as the team's people name them.
  const viewerName = useHandle()?.viewerName?.trim() || null;
  const you = viewerName === null ? 'User · You' : `User · You (${viewerName})`;
  const team = useTeamTitle();
  const entry = SETTINGS_PAGES[page];
  const viewer = useViewer();
  const managed = useManagedBots(viewer?.accountRole ?? null);
  const bot = botId === null ? null : managed.bots?.find((candidate) => candidate.principalId === botId) ?? null;
  const botPage = botPageOf(page);
  const visible = (candidate: SettingsPageId) => {
    const { action, staff } = SETTINGS_PAGES[candidate];
    if (action === undefined && staff === undefined) return true;
    return viewer !== null && (action === undefined || whyAccount(viewer.accountRole, action) === null) && (staff === undefined || viewer.accountRole !== 'member');
  };
  const item = (candidate: SettingsPageId, label: string, active: boolean, forBot: string | null) => <NavItem key={candidate} id={candidate} label={label} icon={SETTINGS_PAGES[candidate].icon}
    href={`/settings?${SETTINGS_PAGE_PARAM}=${candidate}${forBot === null ? '' : `&${SETTINGS_BOT_PARAM}=${encodeURIComponent(forBot)}`}`} active={active} onOpen={() => onOpenPage(candidate, forBot)} />;
  const group = (id: PageBase['group']) => SETTINGS_PAGE_IDS.filter((candidate) => SETTINGS_PAGES[candidate].group === id && visible(candidate))
    .map((candidate) => item(candidate, SETTINGS_PAGE_LABELS[candidate], botId === null && candidate === page, null));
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
    <NavGroup id="team" title={team}>{group('team')}</NavGroup>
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
