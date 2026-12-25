// Settings is a full page: it replaces the app sidebar, with "← Back to work" at the top of its own nav, then your own
// pages, then the account's. Every page is one entry of SETTINGS_PAGES, addressed as `/settings?page=<id>`. Someone who
// manages a bot gets "Settings for" above them (Q-B9): picking a bot shows its own pages in place of yours
// (`bot-settings.tsx`), addressed as `/settings?page=<id>&bot=<principal id>`.
import type { IconComponent } from '@gitspace/ui';
import { BookOpen01, ClipboardCheck, Code02, GitBranch01, GitPullRequest, Globe02, Key01, LayersThree01, Lock01, Mail01, MessageTextSquare01, PuzzlePiece01, Rocket02, Server01, Settings02, Sliders01, Stars01, Terminal, User01, Users01 } from '@untitledui/icons';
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
import { PrincipalScriptsPage, TeamScriptsPage } from './approved-scripts.js';
import { MachineProfilesPage } from './machine-profiles.js';
import { BOT_PAGE_IDS, BOT_PAGES, BotSettingsPage, botPageOf, useManagedBots } from './bot-settings.js';
import { FullPage, NavGroup, NavItem, SettingsFor } from './frame.js';
import { MyInferenceSettings } from './my-inference.js';
import { useRefreshProviderConnected } from '../inbox/data.js';
import { MySecretsSettings } from './my-secrets.js';
import { MyAgentPreferences } from './agent-preferences.js';
import { SlackLinkSettings } from './slack-link.js';
import { AccountMailPage } from './mail-contacts.js';
import { InvitePeopleAction, PeopleAndRolesPage } from './team.js';
import { personName } from './team-flows.js';

/** The pages the app renders with their own data, canvas and header. */
export type SettingsSurfaceId = 'inference' | 'plugins' | 'skills' | 'secrets';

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

/** `action`: the account action a viewer needs to see the page; others never see its nav entry. */
interface PageBase { group: 'you' | 'account'; icon: IconComponent; action?: AccountAction }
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
/** The viewer's own provider accounts; each read refreshes the Inbox's "Connect a model provider" row, which reads them. */
function OwnInference() {
  const refreshProviderConnected = useRefreshProviderConnected();
  return <MyInferenceSettings onRead={() => void refreshProviderConnected()} />;
}
function AccountMailSettings() {
  const viewer = useViewer();
  const canEdit = viewer?.accountRole === 'owner' || viewer?.accountRole === 'admin';
  return <AccountMailPage canEdit={canEdit} />;
}

export const SETTINGS_PAGES: Readonly<Record<SettingsPageId, SettingsPageEntry>> = {
  profile: { group: 'you', icon: glyph(User01), description: 'Your name and appearance, shared by every machine, the account’s GitSpace handle, and the Slack users @GitSpace answers as you.', Page: (props) => <><ProfileSettings {...props} /><SlackLinkSettings /></>, Actions: SaveChanges },
  git: { group: 'you', icon: glyph(GitBranch01), description: 'One GitSpace SSH identity and commit attribution shared by your enrolled machines.', Page: GitSettings, Actions: SaveChanges },
  defaults: { group: 'you', icon: glyph(Sliders01), description: 'Cloud-owned defaults for new work.', Page: DefaultsSettings, Actions: SaveChanges },
  agent: { group: 'you', icon: glyph(MessageTextSquare01), description: 'How you like agents to work for you: tone, habits, what to ask first. An agent gets them as a message on the turns you start, not on automations’ turns; with several people, the latest message’s sender’s apply. Plain text, never a secret value.', Page: () => <MyAgentPreferences />, Actions: NoActions },
  passkeys: { group: 'you', icon: glyph(Key01), description: 'Passkeys and connected browsers; each has its own revocable key.', Page: PasskeysAndDevicesSettings, Actions: SaveState },
  mcp: { group: 'you', icon: glyph(Terminal), description: 'Apps that act as you over MCP, each limited to the projects and capabilities you give it.', Page: McpAccessSettings, Actions: SaveState },
  'my-inference': { group: 'you', icon: glyph(Stars01), description: 'Your own provider accounts: subscriptions and API keys only you see. A profile that allows their kind pays with them while you hold a workspace or start its turn; otherwise the team’s pay.', Page: OwnInference, Actions: NoActions },
  'my-secrets': { group: 'you', icon: glyph(Lock01), description: 'Your own values for what your projects ask each holder for. Only you see and set them; GitSpace uses one only in workspaces you hold, for your own runs.', Page: MySecretsSettings, Actions: NoActions },
  'my-scripts': { group: 'you', icon: glyph(Code02), description: 'Scripts approved “For me”, and the team and project scripts your agents may also run. Revoke or edit your own here.', Page: ({ projects }) => <PrincipalScriptsPage principalId={null} projects={projects} />, Actions: NoActions },
  people: { group: 'account', icon: glyph(Users01), description: 'People, allowed email domains, and the roles that decide what each may do.', Page: PeopleAndRolesPage, Actions: InvitePeopleAction },
  audit: { group: 'account', icon: glyph(ClipboardCheck), action: 'account.audit', description: 'Who did what in the account, kept for a year: team changes, prompts, phase moves, approvals, resources and settings.', Page: AuditLogPage, Actions: NoActions },
  inference: { group: 'account', icon: glyph(Stars01), surface: 'inference' },
  plugins: { group: 'account', icon: glyph(PuzzlePiece01), surface: 'plugins' },
  skills: { group: 'account', icon: glyph(BookOpen01), surface: 'skills' },
  secrets: { group: 'account', icon: glyph(Lock01), surface: 'secrets' },
  mail: { group: 'account', icon: glyph(Mail01), description: 'Inbound mailbox domain, outbound send_email transport, and account-wide default-deny Contacts inherited by every project.', Page: AccountMailSettings, Actions: NoActions },
  'approved-scripts': { group: 'account', icon: glyph(Code02), description: 'Scripts approved for agents: the team’s, and the project and personal ones you can see, each with its versions and who approved them.', Page: ({ projects }) => <TeamScriptsPage projects={projects} />, Actions: NoActions },
  machines: { group: 'account', icon: glyph(Server01), description: 'Live fleet state and placement notes from GitSpace Cloud.', Page: MachineSettings, Actions: SaveChanges },
  'machine-profiles': { group: 'account', icon: glyph(LayersThree01), description: 'What a machine needs for a kind of work: checks, a setup script and a teardown script, in numbered versions. A project’s Environment names the profiles its work needs.', Page: () => <MachineProfilesPage />, Actions: NoActions },
  runtime: { group: 'account', icon: glyph(Settings02), description: 'Shared runtime configuration for every inference profile. Models, agents and providers are under Inference.', Page: RuntimeAdvanced, Actions: RuntimeActions },
  domains: { group: 'account', icon: glyph(Globe02), description: 'Your globally reserved GitSpace namespace.', Page: HostnameSettings, Actions: SaveState },
  source: { group: 'account', icon: glyph(Rocket02), description: 'The account-owned worker, machine runtime, and frontend. Launch any target independently from the GitSpace project; return to stable here.', Page: SourceSettings, Actions: SaveState },
  github: { group: 'account', icon: glyph(GitPullRequest), description: 'An App of your own that GitHub installs on your repositories; it links your projects and sends their webhooks here.', Page: GitHubSettings, Actions: SaveState },
};

/** Settings: its nav beside the page the URL names, for the viewer or a bot they manage. */
export function SettingsPage({ page, bot: botId, surfaces, onOpenPage, onBack, ...props }: SettingsFrameProps) {
  // The viewer's own name, as the account's people name them.
  const viewerName = useHandle()?.viewerName?.trim() || null;
  const you = `You · ${viewerName ?? 'you'}`;
  const entry = SETTINGS_PAGES[page];
  const viewer = useViewer();
  const managed = useManagedBots(viewer?.accountRole ?? null);
  const bot = botId === null ? null : managed.bots?.find((candidate) => candidate.principalId === botId) ?? null;
  const botPage = botPageOf(page);
  const visible = (candidate: SettingsPageId) => {
    const action = SETTINGS_PAGES[candidate].action;
    return action === undefined || (viewer !== null && whyAccount(viewer.accountRole, action) === null);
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
    <NavGroup id="account" title="Account">{group('account')}</NavGroup>
  </>;
  // A bot's pages, for someone who manages it; anyone else is told why not.
  const refusal = viewer === null ? null : whyAccount(viewer.accountRole, 'account.bots');
  const botView = botId === null ? null
    : bot ? <BotSettingsPage bot={bot} page={botPage} projects={props.projects} machines={props.machines.map(({ id, label }) => ({ id, label }))} onChanged={managed.reload} />
    : <PageCanvas>{refusal !== null ? <EmptyState title="You can’t open this bot’s settings" description={`${refusal}: its sponsor, Owners and Admins manage a bot`} />
      : managed.bots === null ? <EmptyState title="Loading the bot’s settings…" />
      : <EmptyState title="No such bot is on this account" description="It may have been removed. Pick another under Settings for." />}</PageCanvas>;
  return <FullPage back="Back to work" onBack={onBack} nav={nav}>
    {botView !== null ? <div key={`${botId}:${botPage}`} data-settings-page={botPage} data-settings-for-bot={botId} className="flex min-h-0 flex-1 flex-col">{botView}</div>
      : 'surface' in entry ? <div key={page} data-settings-page={page} className="flex min-h-0 flex-1 flex-col">{surfaces[entry.surface]}</div>
      : <div key={page} data-settings-page={page} className="flex min-h-0 flex-1 flex-col"><PageCanvas>
        <PageHeader kicker={entry.group === 'you' ? you : 'Account · Settings'} title={SETTINGS_PAGE_LABELS[page]} description={entry.description} actions={<entry.Actions {...props} />} />
        <div className="flex flex-col gap-8"><entry.Page {...props} /></div>
      </PageCanvas></div>}
  </FullPage>;
}
