// Settings is a full page: it replaces the app sidebar, with "← Back to work" at the top of its own nav, then a new
// person's first steps (`first-steps.tsx`), what waits for the viewer ("Needs you"), their own pages ("You · <name>"),
// then the team's ("Team · <team name>"), which only Owners and Admins see (TEAMS-DESIGN §2). An entry counts what needs
// the viewer on its page, and the page is headed by it (`needs.tsx`).
// Every page is one entry of SETTINGS_PAGES, addressed as `/settings?page=<id>`. A resource that can be the team's or a
// person's has two pages: yours (`my-*`) under You, and the team's under Team, where Owners and Admins also see what
// each person has of their own. Someone who manages a bot gets "Settings for" above them (Q-B9): picking a bot shows its
// own pages in place of yours (`bot-settings.tsx`), addressed as `/settings?page=<id>&bot=<principal id>`.
import { Button, type IconComponent } from '@gitspace/ui';
import { BookOpen01, ClipboardCheck, Code02, Flag01, GitPullRequest, Globe02, Inbox01, Key01, LayersThree01, Lock01, Mail01, MessageChatCircle, MessageTextSquare01, Monitor01, PuzzlePiece01, Rocket02, Server01, Settings02, Stars01, Terminal, User01, UserPlus01, Users01 } from '@untitledui/icons';
import { useContext, useEffect, type ComponentType, type ReactNode } from 'react';
import { EmptyState, PageCanvas } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { navigateProductUrl, ownPageUrl, SETTINGS_BOT_PARAM, SETTINGS_ITEM_PARAM, SETTINGS_PAGE_IDS, SETTINGS_PAGE_LABELS, SETTINGS_PAGE_PARAM, SETTINGS_PROJECT_PARAM, yourSettingsPage, type SettingsPageId } from '../routes.js';
import type { SettingsPageProps } from './props.js';
import { NEED_PAGES } from '@gitspace/protocol/needs-you';
import { whyAccount, type AccountAction } from '@gitspace/protocol/teams';
import { useViewer } from '../SynchronizationProvider.js';
import { useHandle } from '../handle.js';
import { AuditLogPage } from './audit.js';
import { ScriptsPage } from './approved-scripts.js';
import { BrowsersPage } from './browsers.js';
import { MachineProfilesPage } from './machine-profiles.js';
import { MachinesSettings } from './machines.js';
import { McpClientsPage } from './mcp-clients.js';
import { PasskeysPage } from './passkeys.js';
import { ReleasesPage } from './releases.js';
import { RuntimePage } from './runtime.js';
import { DomainsPage } from './domains.js';
import { GitHubPage } from './github.js';
import { BOT_PAGE_IDS, BOT_PAGES, BotSettingsPage, botPageOf, useManagedBots } from './bot-settings.js';
import { CanvasTop, FullPage, NavGroup, NavItem, SettingsCanvas, SettingsFor, Term, useAddressParam, type SettingsHeading } from './frame.js';
import { InferencePage } from './inference.js';
import { MyInferencePage } from './my-inference.js';
import { NewPeoplePage, useLeads } from './new-people.js';
import { NeedsBand, NeedsYouPage, useSettingsNeeds } from './needs.js';
import { FirstStepsContext, FirstStepsPage, StepDone, useStepsTitle } from './first-steps.js';
import { SecretsPage } from './secrets.js';
import { MyAgentPreferences } from './agent-preferences.js';
import { ProfilePage } from './profile.js';
import { PluginsSettings } from './plugins.js';
import { AccountMailPage } from './mail-contacts.js';
import { SlackPage } from './slack.js';
import { useTeamTitle, useYouTitle } from './scope.js';
import { SkillsSettings } from './skills.js';
import { PeopleSettings } from './people.js';
import { personName } from './team-flows.js';

export interface SettingsFrameProps extends SettingsPageProps {
  page: SettingsPageId;
  /** The bot whose own pages show ("Settings for"); null for the viewer's. */
  bot: string | null;
  /** The address names no page: a phone shows the menu alone. */
  atMenu: boolean;
  /** Opens `page`, or (null) the menu, for `bot` or (null) for the viewer. */
  onOpenPage(page: SettingsPageId | null, bot: string | null): void;
  /** Back to work. */
  onBack(): void;
}

/** `group`: first steps and what waits for the viewer (`top`), their own pages (`you`) or the team's (`team`, Owners and
 * Admins only: a Member never sees its nav entries, and its address shows them who manages it in place of its controls).
 * `action`: the account action a viewer needs to see the page. `membersOnly`: the team's page shows Owners and Admins all
 * of it, so only a Member's nav lists it. */
interface PageBase { group: 'top' | 'you' | 'team'; icon: IconComponent; action?: AccountAction; membersOnly?: true }
/** A page under a heading (`SettingsHeading`). `noun`: what it lists, for a page the other group has too: someone who
 * sees both reads whose it is in its title ("Your machines"). */
interface HeadedPage extends PageBase { noun?: string; description: ReactNode; learnMore?: string }
/** A page of sections, drawn here on its canvas. */
interface SectionsPage extends HeadedPage { Page: ComponentType<SettingsPageProps>; Actions: ComponentType<SettingsPageProps> }
/** A page that draws its own canvas, for a project dropdown, a side panel or a change line. */
interface CanvasPage extends HeadedPage { Canvas: ComponentType<SettingsPageProps & { heading: SettingsHeading }> }
type SettingsPageEntry = SectionsPage | CanvasPage;

function NoActions() {
  return null;
}
function AccountMailSettings() {
  const viewer = useViewer();
  const canEdit = viewer?.accountRole === 'owner' || viewer?.accountRole === 'admin';
  return <AccountMailPage canEdit={canEdit} />;
}

const DRIVING = <Term of="driving">driving</Term>;
const BROWSERS = { noun: 'browsers', description: 'Browsers agents can use. A Chrome works only in projects where it is on.', learnMore: '/remote-access' };
const SCRIPTS = { noun: 'approved scripts', description: 'Commands agents may run once a person approves them. They can use secrets without seeing them.', learnMore: '/approvals' };
export const SETTINGS_PAGES: Readonly<Record<SettingsPageId, SettingsPageEntry>> = {
  start: { group: 'top', icon: glyph(Flag01), description: 'What helps your agents work.', Canvas: FirstStepsPage },
  needs: { group: 'top', icon: glyph(Inbox01), description: 'What waits for you in Settings, from every page. What waits in your workspaces is on the board.', Canvas: NeedsYouPage },
  profile: { group: 'you', icon: glyph(User01), description: 'Who you are here, on your commits, on GitHub and on Slack.', Canvas: ProfilePage },
  agent: { group: 'you', icon: glyph(MessageTextSquare01), description: 'How you want agents to work for you: tone, habits, what to ask first. They get it as a message on turns you start, not on automations’ turns. Never put a password here.', Canvas: MyAgentPreferences },
  'my-inference': { group: 'you', noun: 'inference', icon: glyph(Stars01), description: 'Your own connections, and the models your agents use.', learnMore: '/teams#team-and-personal-resources', Canvas: MyInferencePage },
  'my-plugins': { group: 'you', noun: 'plugins', icon: glyph(PuzzlePiece01), description: 'Apps your agents can use. If you and the team connect the same one, yours is used.', learnMore: '/teams#team-and-personal-resources', Canvas: (props) => <PluginsSettings {...props} whose="yours" /> },
  'my-browsers': { group: 'you', icon: glyph(Monitor01), ...BROWSERS, description: 'Browsers agents can use, and the sites they may open in your own Chromes.', Canvas: (props) => <BrowsersPage {...props} whose="yours" /> },
  'my-skills': { group: 'you', noun: 'skills', icon: glyph(BookOpen01), description: <>Instructions your agents follow. Your own apply only to work you start or are {DRIVING}.</>, learnMore: '/agent-workflow#configure-team-and-project-access', Canvas: (props) => <SkillsSettings {...props} whose="yours" /> },
  'my-secrets': { group: 'you', noun: 'secrets', icon: glyph(Lock01), description: 'Secrets your projects ask you for. Only your agents use them.', learnMore: '/environment#secrets', Canvas: (props) => <SecretsPage {...props} whose="yours" /> },
  'my-scripts': { group: 'you', icon: glyph(Code02), ...SCRIPTS, Canvas: (props) => <ScriptsPage {...props} whose="yours" /> },
  'my-machines': { group: 'you', noun: 'machines', icon: glyph(Server01), description: <>Your own computers. They run only <Term of="workspace">workspaces</Term> you’re {DRIVING}.</>, learnMore: '/remote-access#connect-a-machine', Canvas: (props) => <MachinesSettings {...props} whose="yours" /> },
  'my-people': { group: 'you', membersOnly: true, icon: glyph(Users01), description: 'Who works on your projects, and what each of them can do there.', learnMore: '/teams#people', Canvas: (props) => <PeopleSettings {...props} whose="yours" /> },
  'my-new-people': { group: 'you', membersOnly: true, icon: glyph(UserPlus01), description: 'What the team asks of somebody new, and what you add for the projects you lead.', Canvas: NewPeoplePage },
  passkeys: { group: 'you', icon: glyph(Key01), description: 'How you sign in, and the browsers you’re signed in on. Each browser has its own key, which you can revoke.', learnMore: '/remote-access#with-a-passkey', Canvas: PasskeysPage },
  mcp: { group: 'you', icon: glyph(Terminal), description: 'Apps that act as you, such as Claude or ChatGPT. Each gets only the projects and permissions you give it.', learnMore: '/assistant#connect-an-mcp-client', Canvas: McpClientsPage },
  people: { group: 'team', icon: glyph(Users01), description: 'Who is on the team, and what each person can do.', learnMore: '/teams#people', Canvas: (props) => <PeopleSettings {...props} whose="team" /> },
  'new-people': { group: 'team', icon: glyph(UserPlus01), description: 'What somebody new is asked, in this order. You don’t have to change anything.', Canvas: NewPeoplePage },
  inference: { group: 'team', noun: 'inference', icon: glyph(Stars01), description: 'The models each project’s agents may use.', learnMore: '/teams#team-and-personal-resources', Canvas: InferencePage },
  plugins: { group: 'team', noun: 'plugins', icon: glyph(PuzzlePiece01), description: 'Apps and tools agents can use, such as GitHub or Linear.', learnMore: '/teams#team-and-personal-resources', Canvas: (props) => <PluginsSettings {...props} whose="team" /> },
  browsers: { group: 'team', icon: glyph(Monitor01), ...BROWSERS, Canvas: (props) => <BrowsersPage {...props} whose="team" /> },
  skills: { group: 'team', noun: 'skills', icon: glyph(BookOpen01), description: 'Instructions agents follow when a task calls for them.', learnMore: '/agent-workflow#configure-team-and-project-access', Canvas: (props) => <SkillsSettings {...props} whose="team" /> },
  secrets: { group: 'team', noun: 'secrets & values', icon: glyph(Lock01), description: 'Passwords, tokens and plain settings for agents. Nobody can view a secret after it is saved.', learnMore: '/environment#secrets', Canvas: (props) => <SecretsPage {...props} whose="team" /> },
  'approved-scripts': { group: 'team', icon: glyph(Code02), ...SCRIPTS, Canvas: (props) => <ScriptsPage {...props} whose="team" /> },
  machines: { group: 'team', noun: 'machines', icon: glyph(Server01), description: <>Where <Term of="workspace">workspaces</Term> run. A person’s own machine runs only workspaces they’re {DRIVING}.</>, learnMore: '/remote-access#connect-a-machine', Canvas: (props) => <MachinesSettings {...props} whose="team" /> },
  'machine-profiles': { group: 'team', icon: glyph(LayersThree01), description: 'What a machine needs for a kind of work: checks, and a script that sets it up. A project’s Environment names the profiles its work needs.', learnMore: '/environment#machine-profiles', Canvas: MachineProfilesPage },
  'team-slack': { group: 'team', icon: glyph(MessageChatCircle), description: 'Where GitSpace posts in Slack, and what it reads.', learnMore: '/slack', Canvas: SlackPage },
  github: { group: 'team', icon: glyph(GitPullRequest), description: 'How GitSpace reads your repositories, hears about changes, and pushes. The team has one GitHub App, which you install on each organization.', learnMore: '/multi-repo#github-access', Canvas: GitHubPage },
  domains: { group: 'team', icon: glyph(Globe02), description: 'The team’s address on GitSpace, and the ones made from it.', Canvas: DomainsPage },
  source: { group: 'team', icon: glyph(Rocket02), description: 'The release of GitSpace the team runs: what runs now, what you can launch, and how to go back.', learnMore: '/concepts#team-releases', Canvas: ReleasesPage },
  runtime: { group: 'team', icon: glyph(Settings02), description: 'How every agent in the team runs, whichever inference profile it uses. Models and accounts are under Inference.', Canvas: RuntimePage },
  audit: { group: 'team', icon: glyph(ClipboardCheck), action: 'account.audit', description: 'Who did what in the team, newest first. Kept for a year.', learnMore: '/teams#audit-log', Canvas: AuditLogPage },
  mail: { group: 'team', icon: glyph(Mail01), description: 'The team’s inbound mailbox domain, outbound send_email transport, and default-deny Contacts inherited by every project.', Page: AccountMailSettings, Actions: NoActions },
};

/** Settings: its nav beside the page the URL names, for the viewer or a bot they manage. */
export function SettingsPage({ page: named, bot: botId, atMenu, onOpenPage, onBack, ...props }: SettingsFrameProps) {
  const steps = useContext(FirstStepsContext)?.view;
  const stepsTitle = useStepsTitle();
  // An address that names no page opens somebody's first steps, while they have some.
  const page = atMenu && steps != null ? 'start' : named;
  // The viewer's own name, as the team's people name them.
  const viewerName = useHandle()?.viewerName?.trim() || null;
  const you = useYouTitle();
  const team = useTeamTitle();
  const entry = SETTINGS_PAGES[page];
  const viewer = useViewer();
  // An address of a team page that names a project or a row, such as one from a project's former settings page or one
  // somebody shared, opens a Member's own page of it.
  const picked = useAddressParam(SETTINGS_PROJECT_PARAM), row = useAddressParam(SETTINGS_ITEM_PARAM);
  const away = botId === null && viewer?.accountRole === 'member' && entry.group === 'team';
  useEffect(() => {
    const own = away ? ownPageUrl(new URL(window.location.href)) : null;
    if (own !== null) navigateProductUrl(own, 'replace');
  }, [away, page, picked, row]);
  const leads = useLeads();
  const managed = useManagedBots(viewer?.accountRole ?? null);
  const bot = botId === null ? null : managed.bots?.find((candidate) => candidate.principalId === botId) ?? null;
  const botPage = botPageOf(page);
  // Your own pages are everyone's; the team's are Owners' and Admins' (and their `action`'s).
  const visible = (candidate: SettingsPageId) => {
    const { group, action } = SETTINGS_PAGES[candidate];
    if (group !== 'team') return true;
    return viewer !== null && viewer.accountRole !== 'member' && (action === undefined || whyAccount(viewer.accountRole, action) === null);
  };
  const href = (candidate: SettingsPageId, forBot: string | null) => `/settings?${SETTINGS_PAGE_PARAM}=${candidate}${forBot === null ? '' : `&${SETTINGS_BOT_PARAM}=${encodeURIComponent(forBot)}`}`;
  const { rows: needs } = useSettingsNeeds();
  // What needs the viewer is never a bot's to deal with, so its entries count nothing.
  const item = (candidate: SettingsPageId, label: string, active: boolean, forBot: string | null) => <NavItem key={candidate} id={candidate} label={label} icon={SETTINGS_PAGES[candidate].icon}
    href={href(candidate, forBot)} active={active} note={candidate === 'start' && steps ? `${steps.steps.filter(({ done }) => done).length} of ${steps.steps.length}` : undefined}
    count={forBot !== null ? 0 : candidate === 'needs' ? needs.length : needs.filter((need) => need.page === candidate).length} onOpen={() => onOpenPage(candidate, forBot)} />;
  // First steps are listed while the viewer has some.
  const listed = (candidate: SettingsPageId) => visible(candidate) && (!SETTINGS_PAGES[candidate].membersOnly || viewer?.accountRole === 'member') && (candidate !== 'start' || steps != null) && (candidate !== 'my-new-people' || leads);
  const group = (id: PageBase['group']) => SETTINGS_PAGE_IDS.filter((candidate) => SETTINGS_PAGES[candidate].group === id && listed(candidate))
    .map((candidate) => item(candidate, candidate === 'start' ? stepsTitle : SETTINGS_PAGE_LABELS[candidate], botId === null && candidate === page, null));
  const teamItems = group('team');
  const botName = bot ? personName(bot) : '';
  const picker = viewer && managed.bots?.length ? <SettingsFor current={bot?.principalId ?? viewer.principalId}
    choices={[{ id: viewer.principalId, label: `${viewerName ?? 'You'} (you)` }, ...managed.bots.map((candidate) => {
      const sponsor = candidate.bot?.sponsor ?? null;
      const whose = sponsor === null ? 'a bot with no sponsor' : sponsor.principalId === viewer.principalId ? 'a bot of yours' : `a bot of ${sponsor.name}’s`;
      return { id: candidate.principalId, label: `${personName(candidate)}, ${whose}` };
    })]}
    onPick={(id) => id === viewer.principalId ? onOpenPage(botId === null ? page : botPage, null) : onOpenPage(botPageOf(page), id)} /> : null;
  const nav = <>
    {picker}
    <div data-settings-group="top" className="flex flex-col gap-0.5">{group('top')}</div>
    {bot ? <NavGroup id="bot" title={`Bot · ${botName}`}>{BOT_PAGE_IDS.map((candidate) =>
      item(candidate, BOT_PAGES[candidate]?.(botName).label ?? SETTINGS_PAGE_LABELS[candidate], candidate === botPage, bot.principalId))}</NavGroup>
      : <NavGroup id="you" title={you}>{group('you')}</NavGroup>}
    {teamItems.length ? <NavGroup id="team" title={team}>{teamItems}</NavGroup> : null}
  </>;
  // A bot's pages, for someone who manages it; anyone else is told why not.
  const refusal = viewer === null ? null : whyAccount(viewer.accountRole, 'account.bots');
  const botView = botId === null ? null
    : bot ? <BotSettingsPage bot={bot} page={botPage} projects={props.projects} machines={props.machines} onChanged={managed.reload} />
    : <PageCanvas>{refusal !== null ? <EmptyState title="You can’t open this bot’s settings" description={`${refusal}: its sponsor, Owners and Admins manage a bot`} />
      : managed.bots === null ? <EmptyState title="Loading the bot’s settings…" />
      : <EmptyState title="No such bot is on this team" description="It may have been removed. Pick another under Settings for." />}</PageCanvas>;
  // A Member's address of a team page: who manages it, and their own page of the same resource.
  const yours = yourSettingsPage(page);
  const refused = <SettingsCanvas kicker={team} title={SETTINGS_PAGE_LABELS[page]}>
    <EmptyState title="Owners and Admins manage this" description={viewer === null ? 'Loading who you are…' : `Ask one of them if something here needs changing.${yours ? ' What reaches your agents is on your own page.' : ''}`}
      action={viewer !== null && yours ? <Button variant="tertiary" size="compact" asChild><a href={href(yours, null)} onClick={(event) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); onOpenPage(yours, null); }}>Open {SETTINGS_PAGE_LABELS[yours]}</a></Button> : undefined} />
  </SettingsCanvas>;
  const own = () => {
    const seesBoth = viewer !== null && viewer.accountRole !== 'member';
    const heading: SettingsHeading = {
      kicker: entry.group === 'top' ? 'Settings' : entry.group === 'you' ? you : team, description: entry.description, learnMore: entry.learnMore,
      title: entry.noun && seesBoth ? `${entry.group === 'you' ? 'Your' : 'Team'} ${entry.noun}` : SETTINGS_PAGE_LABELS[page],
    };
    return 'Canvas' in entry ? <entry.Canvas {...props} heading={heading} />
      : <SettingsCanvas {...heading} actions={<entry.Actions {...props} />}><div className="flex flex-col gap-8"><entry.Page {...props} /></div></SettingsCanvas>;
  };
  const needPage = NEED_PAGES.find((candidate) => candidate === page);
  return <FullPage back="Back to work" onBack={onBack} atMenu={atMenu} onMenu={() => onOpenPage(null, botId)} nav={nav}>
    {botView !== null ? <div key={`${botId}:${botPage}`} data-settings-page={botPage} data-settings-for-bot={botId} className="flex min-h-0 flex-1 flex-col">{botView}</div>
      : <div key={page} data-settings-page={page} className="flex min-h-0 flex-1 flex-col">
        <CanvasTop.Provider value={<><StepDone page={page} />{needPage === undefined ? null : <NeedsBand page={needPage} projects={props.projects} />}</>}>{visible(page) ? own() : refused}</CanvasTop.Provider>
      </div>}
  </FullPage>;
}
