// Settings is a full page: it replaces the app sidebar, with "← Back to work" at the top of its own nav, then your own
// pages, then the account's. Every page is one entry of SETTINGS_PAGES, addressed as `/settings?page=<id>`.
import type { IconComponent } from '@gitspace/ui';
import { BookOpen01, ClipboardCheck, GitBranch01, GitPullRequest, Globe02, Key01, Lock01, PuzzlePiece01, Rocket02, Server01, Settings02, Sliders01, Stars01, Terminal, User01, Users01 } from '@untitledui/icons';
import type { ComponentType, ReactNode } from 'react';
import { PageCanvas, PageHeader } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { SETTINGS_PAGE_IDS, SETTINGS_PAGE_LABELS, SETTINGS_PAGE_PARAM, type SettingsPageId } from '../routes.js';
import {
  DefaultsSettings, GitHubSettings, GitSettings, HostnameSettings, MachineSettings, McpAccessSettings, PasskeysAndDevicesSettings, ProfileSettings, RuntimeSettingsEditor,
  RuntimeSyncBadge, SaveChanges, SaveState, SourceSettings, type SettingsPageProps,
} from '../SettingsPage.js';
import { whyAccount, type AccountAction } from '@gitspace/protocol/teams';
import { useViewer } from '../SynchronizationProvider.js';
import { AuditLogPage } from './audit.js';
import { FullPage, NavGroup, NavItem } from './frame.js';
import { MyInferenceSettings } from './my-inference.js';
import { MySecretsSettings } from './my-secrets.js';
import { InvitePeopleAction, PeopleAndRolesPage } from './team.js';

/** The pages the app renders with their own data, canvas and header. */
export type SettingsSurfaceId = 'inference' | 'plugins' | 'skills' | 'secrets';

export interface SettingsFrameProps extends SettingsPageProps {
  page: SettingsPageId;
  surfaces: Readonly<Record<SettingsSurfaceId, ReactNode>>;
  onOpenPage(page: SettingsPageId): void;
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

export const SETTINGS_PAGES: Readonly<Record<SettingsPageId, SettingsPageEntry>> = {
  profile: { group: 'you', icon: glyph(User01), description: 'Your name, GitSpace handle and appearance, shared by every machine.', Page: ProfileSettings, Actions: SaveChanges },
  git: { group: 'you', icon: glyph(GitBranch01), description: 'One GitSpace SSH identity and commit attribution shared by your enrolled machines.', Page: GitSettings, Actions: SaveChanges },
  defaults: { group: 'you', icon: glyph(Sliders01), description: 'Cloud-owned defaults for new work.', Page: DefaultsSettings, Actions: SaveChanges },
  passkeys: { group: 'you', icon: glyph(Key01), description: 'Passkeys, connected browsers and API clients; each has its own revocable key.', Page: PasskeysAndDevicesSettings, Actions: SaveState },
  mcp: { group: 'you', icon: glyph(Terminal), description: 'Apps that act as you over MCP, each limited to the projects and capabilities you give it.', Page: McpAccessSettings, Actions: SaveState },
  'my-inference': { group: 'you', icon: glyph(Stars01), description: 'Your own provider accounts: subscriptions and API keys only you see. A profile that allows their kind pays with them while you hold a workspace or start its turn; otherwise the team’s pay.', Page: MyInferenceSettings, Actions: NoActions },
  'my-secrets': { group: 'you', icon: glyph(Lock01), description: 'Your own values for what your projects ask each holder for. Only you see and set them; GitSpace uses one only in workspaces you hold, for your own runs.', Page: MySecretsSettings, Actions: NoActions },
  people: { group: 'account', icon: glyph(Users01), description: 'People, allowed email domains, and the roles that decide what each may do.', Page: PeopleAndRolesPage, Actions: InvitePeopleAction },
  audit: { group: 'account', icon: glyph(ClipboardCheck), action: 'account.audit', description: 'Who did what in the account, kept for a year: team changes, prompts, phase moves, approvals, resources and settings.', Page: AuditLogPage, Actions: NoActions },
  inference: { group: 'account', icon: glyph(Stars01), surface: 'inference' },
  plugins: { group: 'account', icon: glyph(PuzzlePiece01), surface: 'plugins' },
  skills: { group: 'account', icon: glyph(BookOpen01), surface: 'skills' },
  secrets: { group: 'account', icon: glyph(Lock01), surface: 'secrets' },
  machines: { group: 'account', icon: glyph(Server01), description: 'Live fleet state and placement notes from GitSpace Cloud.', Page: MachineSettings, Actions: SaveChanges },
  runtime: { group: 'account', icon: glyph(Settings02), description: 'Shared runtime configuration for every inference profile. Models, agents and providers are under Inference.', Page: RuntimeAdvanced, Actions: RuntimeActions },
  domains: { group: 'account', icon: glyph(Globe02), description: 'Your globally reserved GitSpace namespace.', Page: HostnameSettings, Actions: SaveState },
  source: { group: 'account', icon: glyph(Rocket02), description: 'The account-owned worker, machine runtime, and frontend. Launch any target independently from the GitSpace project; return to stable here.', Page: SourceSettings, Actions: SaveState },
  github: { group: 'account', icon: glyph(GitPullRequest), description: 'An App of your own that GitHub installs on your repositories; it links your projects and sends their webhooks here.', Page: GitHubSettings, Actions: SaveState },
};

/** Settings: its nav beside the page the URL names. */
export function SettingsPage({ page, surfaces, onOpenPage, onBack, ...props }: SettingsFrameProps) {
  const you = `You · ${props.settings.profile.displayName.trim() || 'you'}`;
  const entry = SETTINGS_PAGES[page];
  const viewer = useViewer();
  const visible = (candidate: SettingsPageId) => {
    const action = SETTINGS_PAGES[candidate].action;
    return action === undefined || (viewer !== null && whyAccount(viewer.accountRole, action) === null);
  };
  const group = (id: PageBase['group']) => SETTINGS_PAGE_IDS.filter((candidate) => SETTINGS_PAGES[candidate].group === id && visible(candidate)).map((candidate) =>
    <NavItem key={candidate} id={candidate} label={SETTINGS_PAGE_LABELS[candidate]} icon={SETTINGS_PAGES[candidate].icon} href={`/settings?${SETTINGS_PAGE_PARAM}=${candidate}`} active={candidate === page} onOpen={() => onOpenPage(candidate)} />);
  const nav = <>
    <NavGroup id="you" title={you}>{group('you')}</NavGroup>
    <NavGroup id="account" title="Account">{group('account')}</NavGroup>
  </>;
  return <FullPage back="Back to work" onBack={onBack} nav={nav}>
    {'surface' in entry ? <div key={page} data-settings-page={page} className="flex min-h-0 flex-1 flex-col">{surfaces[entry.surface]}</div>
      : <div key={page} data-settings-page={page} className="flex min-h-0 flex-1 flex-col"><PageCanvas>
        <PageHeader kicker={entry.group === 'you' ? you : 'Account · Settings'} title={SETTINGS_PAGE_LABELS[page]} description={entry.description} actions={<entry.Actions {...props} />} />
        <div className="flex flex-col gap-8"><entry.Page {...props} /></div>
      </PageCanvas></div>}
  </FullPage>;
}
