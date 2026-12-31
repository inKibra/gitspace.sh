import { SCRIPT_APPROVAL_PAGE, scriptApprovalPage } from '@gitspace/protocol/approved-scripts';
import { SLACK_LINK_PARAM } from '@gitspace/protocol/slack';
import { z } from 'zod';
import { SHOW_PARAM, showParam } from './viewer/live-view.js';

const PRODUCT_ROUTES = ['agent', 'board', 'inbox', 'projects', 'people', 'machines', 'browsers', 'usage', 'automations', 'monitoring', 'settings'] as const;
export type ProductRoute = (typeof PRODUCT_ROUTES)[number];
export type AppView = Exclude<ProductRoute, 'settings'>;

export const PRODUCT_ROUTE_LABELS: Record<ProductRoute, string> = {
  agent: 'Workspace',
  board: 'Board',
  inbox: 'Inbox',
  projects: 'Projects',
  people: 'People',
  machines: 'Machines',
  browsers: 'Browsers',
  usage: 'Usage',
  automations: 'Automations',
  monitoring: 'Monitoring',
  settings: 'Settings',
};

/** A page that leaves the workspace selection behind. Settings leaves it too; Back to work returns to the address it was opened from. */
export function isGlobalView(route: ProductRoute): route is Exclude<ProductRoute, 'agent'> {
  return route !== 'agent';
}

const PATH_BY_ROUTE: Record<ProductRoute, string> = {
  agent: '/',
  board: '/board',
  inbox: '/inbox',
  projects: '/projects',
  machines: '/machines',
  people: '/people',
  browsers: '/browsers',
  usage: '/usage',
  automations: '/automations',
  monitoring: '/monitoring',
  settings: '/settings',
};

/** Settings' pages, in the order its nav lists them: a new person's first steps, what waits for the viewer, the viewer's
 * own (`my-*` the personal half of a resource the team also has), then the team's. `/settings?page=<id>` opens one. */
export const SETTINGS_PAGE_IDS = ['start', 'needs', 'profile', 'agent', 'my-inference', 'my-plugins', 'my-browsers', 'my-skills', 'my-secrets', 'my-scripts', 'my-machines', 'my-people', 'my-new-people', 'passkeys', 'mcp', 'people', 'new-people', 'inference', 'plugins', 'browsers', 'skills', 'secrets', 'approved-scripts', 'machines', 'machine-profiles', 'team-slack', 'github', 'domains', 'source', 'runtime', 'audit', 'mail'] as const;
export type SettingsPageId = (typeof SETTINGS_PAGE_IDS)[number];
export const SETTINGS_PAGE_LABELS: Record<SettingsPageId, string> = {
  start: 'Get your agents ready',
  needs: 'Needs you',
  profile: 'Profile',
  agent: 'Agent preferences',
  'my-inference': 'Inference',
  'my-plugins': 'Plugins',
  'my-browsers': 'Browsers',
  'my-skills': 'Skills',
  'my-secrets': 'Secrets & values',
  'my-scripts': 'Approved scripts',
  'my-machines': 'Machines',
  'my-people': 'People in your projects',
  'my-new-people': 'What new people do',
  passkeys: 'Passkeys and devices',
  mcp: 'MCP clients',
  people: 'People & roles',
  'new-people': 'What new people do',
  audit: 'Audit log',
  inference: 'Inference',
  plugins: 'Plugins',
  browsers: 'Browsers',
  skills: 'Skills',
  secrets: 'Secrets & values',
  mail: 'Mail & Contacts',
  'approved-scripts': 'Approved scripts',
  machines: 'Machines',
  'machine-profiles': 'Machine profiles',
  'team-slack': 'Slack',
  runtime: 'Runtime',
  domains: 'Domains',
  source: 'Releases',
  github: 'GitHub',
};
/** The Settings page the URL shows. */
export const SETTINGS_PAGE_PARAM = 'page';
/** The bot whose own pages Settings shows ("Settings for"); absent, the viewer's own. */
export const SETTINGS_BOT_PARAM = 'bot';
/** The project picked at the top of a Settings page; absent, every project. It stays from page to page until Settings
 * closes. */
export const SETTINGS_PROJECT_PARAM = 'for';
/** The part of a long page the address opens at. */
export const SETTINGS_PART_PARAM = 'part';
/** The row of a list whose panel is open. */
export const SETTINGS_ITEM_PARAM = 'item';
/** The tab a page with tabs shows. */
export const SETTINGS_TAB_PARAM = 'tab';
/** What the page opens for its item: the word of a Needs you row's button. It never changes anything by itself. */
export const SETTINGS_DO_PARAM = 'do';
/** People & roles opens Create bot with this name (`newBotUrl`). */
export const NEW_BOT_PARAM = 'new-bot';
/** `?whose=yours` named the Yours side of a team page's old Team | Yours toggle; it opens that page's You page, and
 * `?whose=team` the team page. */
const LEGACY_SCOPE_PARAM = 'whose';
const YOUR_PAGES: Partial<Readonly<Record<SettingsPageId, SettingsPageId>>> = { people: 'my-people', 'new-people': 'my-new-people', inference: 'my-inference', plugins: 'my-plugins', browsers: 'my-browsers', skills: 'my-skills', secrets: 'my-secrets', 'approved-scripts': 'my-scripts', machines: 'my-machines' };
/** What a Settings page reads from its own URL; each leaves with its page. Any page: `part`, `item` and `do`. People &
 * roles: `tab`, and `new-bot`, a name Create bot opens with. Plugins: `tab`, `pair`, `resume`, `manage` and `setup`.
 * Slack: `slack` and `message`, its install's outcome. GitHub: `github` and `message`, its callbacks' outcome. Profile:
 * `github-sign-in`, a GitHub sign-in to finish, and `github` and `message`. Project Environment: `revision`, whose diff
 * it opens with. An old `whose`, and Inference's old `profile` and `tab`. */
const SETTINGS_PAGE_STATE = [SETTINGS_PART_PARAM, SETTINGS_ITEM_PARAM, SETTINGS_DO_PARAM, 'profile', SETTINGS_TAB_PARAM, NEW_BOT_PARAM, 'pair', 'resume', 'manage', 'setup', 'slack', 'github', 'message', 'github-sign-in', 'revision', LEGACY_SCOPE_PARAM] as const;
/** The paths these pages had before Settings held them. They open the page in Settings. */
const LEGACY_PAGE_PATHS: Readonly<Record<string, SettingsPageId>> = { '/inference': 'inference', '/plugins': 'plugins', '/skills': 'skills', '/secrets': 'secrets' };
/** The tabs a profile had on Inference before it was one page, each with the part it became. */
const INFERENCE_TABS: Readonly<Record<string, string>> = { models: 'models', providers: 'models', services: 'services' };
/** Names other pages had, in `?page=` and in `?section=`, which named Settings' tabs before its pages and still does in
 * GitHub's callbacks. The default machine, on Defaults before, is set on the machine. */
const FORMER_PAGES: Readonly<Record<string, SettingsPageId>> = { connections: 'passkeys', hostnames: 'domains', defaults: 'my-machines' };
/** The pages Profile took in, by the id their addresses still name, each with the part of Profile it became. */
const PARTS_OF_PROFILE: Readonly<Record<string, string>> = { git: 'git', slack: 'slack' };

/** A project's own settings pages, in the order its nav lists them. `/settings?project=<id>&page=<id>` opens one. */
export const PROJECT_SETTINGS_PAGE_IDS = ['repositories', 'inference', 'contacts', 'sites', 'environment', 'automations'] as const;
export type ProjectSettingsPageId = (typeof PROJECT_SETTINGS_PAGE_IDS)[number];
export const PROJECT_SETTINGS_PAGE_LABELS: Record<ProjectSettingsPageId, string> = {
  repositories: 'Repositories',
  inference: 'Inference',
  contacts: 'Contacts',
  sites: 'Sites & test people',
  environment: 'Environment',
  automations: 'Automations',
};
/** The pages a project's settings had that Settings shows for every project now, by the id their addresses still name.
 * They open that page with the project picked. */
const FORMER_PROJECT_PAGES: Readonly<Record<string, SettingsPageId>> = { plugins: 'plugins', secrets: 'secrets', members: 'people' };

/** The project chosen on the Automations page; absent, it shows every project. */
export const AUTOMATIONS_PROJECT_PARAM = SETTINGS_PROJECT_PARAM;
/** The run whose detail the Automations page opens. */
export const AUTOMATIONS_RUN_PARAM = 'run';
/** The person whose page the People page opens; absent, it lists everyone. */
export const PEOPLE_PERSON_PARAM = 'person';
/** How the board groups its columns: `state`, `phase` or `project`; absent, as this browser grouped them last. */
export const BOARD_GROUP_PARAM = 'group';
/** The projects the board's Project filter picked, comma-separated; absent, this browser's last pick. */
export const BOARD_PROJECTS_PARAM = 'projects';
/** Written while the board had a graph (`graph`); the next address drops it. */
export const BOARD_VIEW_PARAM = 'show';
/** The Inbox's open line. */
export const INBOX_LINE_PARAM = 'line';

function trimmedPath(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

function isSettingsPageId(value: string | null): value is SettingsPageId {
  return SETTINGS_PAGE_IDS.some((id) => id === value);
}

export function productRouteFromLocation(location: Pick<Location, 'pathname' | 'search'>): ProductRoute {
  const pathname = trimmedPath(location.pathname);
  const params = new URLSearchParams(location.search);
  if (pathname === '/' && (params.get('view') === 'settings' || params.get('gallery') === 'settings')) return 'settings';
  if (Object.hasOwn(LEGACY_PAGE_PATHS, pathname)) return 'settings';
  return PRODUCT_ROUTES.find((route) => PATH_BY_ROUTE[route] === pathname) ?? 'agent';
}

/** The Settings page a Settings address opens: Profile for a Slack link, `?page=`, an old `?section=` tab, or an old
 * path; Profile otherwise. An old `?whose=yours` opens the page's You page. Plugins on its old Browsers tab (the
 * extension's links) opens You › Browsers, or Team › Browsers with `?whose=team`. */
export function settingsPageFromLocation(location: Pick<Location, 'pathname' | 'search'>): SettingsPageId {
  const params = new URLSearchParams(location.search);
  const named = namedSettingsPage(trimmedPath(location.pathname), params);
  const browsersTab = named === 'plugins' && params.get('tab') === 'browsers';
  const page = browsersTab ? 'browsers' : named;
  const whose = params.get(LEGACY_SCOPE_PARAM);
  return whose === 'yours' || (browsersTab && whose !== 'team') ? YOUR_PAGES[page] ?? page : page;
}
function namedSettingsPage(pathname: string, params: URLSearchParams): SettingsPageId {
  const legacyPath = LEGACY_PAGE_PATHS[pathname];
  if (legacyPath) return legacyPath;
  // The link @GitSpace sends a Slack user it doesn't know.
  if (params.has(SLACK_LINK_PARAM)) return 'profile';
  const named = params.get(SETTINGS_PAGE_PARAM) ?? params.get('section');
  // Slack's install came back to Plugins while the app was set up there; an account that isn't updated yet still does.
  if (named === 'plugins' && params.has('slack')) return 'team-slack';
  if (named !== null && Object.hasOwn(FORMER_PAGES, named)) return FORMER_PAGES[named]!;
  return isSettingsPageId(named) ? named : 'profile';
}

/** The part of its page a Settings address opens at: Profile's for a Slack link and for a page Profile took in, else
 * `?part=`; null for none. */
export function settingsPartFromLocation(location: Pick<Location, 'search'>): string | null {
  const params = new URLSearchParams(location.search);
  if (params.has(SLACK_LINK_PARAM)) return 'slack';
  const named = params.get(SETTINGS_PAGE_PARAM) ?? params.get('section') ?? '';
  return Object.hasOwn(PARTS_OF_PROFILE, named) ? PARTS_OF_PROFILE[named] ?? null : params.get(SETTINGS_PART_PARAM);
}

/** The viewer's own page of the resource a team page is about; null for a page only the team has. */
export function yourSettingsPage(page: SettingsPageId): SettingsPageId | null {
  return YOUR_PAGES[page] ?? null;
}

/** Whether a settings address names no page, a project's settings included: a phone then shows the menu alone, a wider
 * screen the first page beside it. */
export function settingsAtMenu(location: Pick<Location, 'pathname' | 'search'>): boolean {
  const params = new URLSearchParams(location.search);
  return trimmedPath(location.pathname) === PATH_BY_ROUTE.settings && ![SETTINGS_PAGE_PARAM, 'section', SLACK_LINK_PARAM].some((name) => params.has(name));
}

export function setProductRoute(url: URL, route: ProductRoute): URL {
  const staysInSettings = route === 'settings' && productRouteFromLocation(url) === 'settings';
  url.pathname = PATH_BY_ROUTE[route];
  url.searchParams.delete('view');
  url.searchParams.delete('gallery');
  if (route !== 'settings') {
    for (const name of [SETTINGS_PAGE_PARAM, SETTINGS_BOT_PARAM, 'section', 'mode', ...SETTINGS_PAGE_STATE]) url.searchParams.delete(name);
  }
  if (route !== 'automations') url.searchParams.delete(AUTOMATIONS_RUN_PARAM);
  if (route !== 'automations' && !staysInSettings) url.searchParams.delete(AUTOMATIONS_PROJECT_PARAM);
  if (route !== 'people') url.searchParams.delete(PEOPLE_PERSON_PARAM);
  if (route !== 'board') { url.searchParams.delete(BOARD_GROUP_PARAM); url.searchParams.delete(BOARD_PROJECTS_PARAM); url.searchParams.delete(BOARD_VIEW_PARAM); }
  if (route !== 'inbox') url.searchParams.delete(INBOX_LINE_PARAM);
  if (isGlobalView(route)) {
    url.searchParams.delete('project');
    url.searchParams.delete('workspace');
  }
  return url;
}

/** `page` in Settings, or its menu (null), from the address `url` shows. Another page's own parameters leave; the same
 * page keeps them. */
export function settingsUrl(page: SettingsPageId | null, url: URL = new URL(window.location.href)): URL {
  const samePage = productRouteFromLocation(url) === 'settings' && settingsPageFromLocation(url) === page;
  const inferenceTab = trimmedPath(url.pathname) === '/inference' ? url.searchParams.get('section') : null;
  setProductRoute(url, 'settings');
  url.searchParams.delete('section');
  if (!samePage) for (const name of SETTINGS_PAGE_STATE) url.searchParams.delete(name);
  // `/inference?section=providers` opened Inference on Providers.
  if (inferenceTab === 'providers') url.searchParams.set('tab', 'providers');
  if (page === null) url.searchParams.delete(SETTINGS_PAGE_PARAM);
  else url.searchParams.set(SETTINGS_PAGE_PARAM, page);
  return url;
}

/** `page` in Settings, or its menu (null), for the bot `bot` ("Settings for"), or for the viewer (null), from the
 * address `url` shows. */
export function settingsForUrl(page: SettingsPageId | null, bot: string | null, url: URL = new URL(window.location.href)): URL {
  const next = settingsUrl(page, url);
  if (bot === null) next.searchParams.delete(SETTINGS_BOT_PARAM);
  else next.searchParams.set(SETTINGS_BOT_PARAM, bot);
  return next;
}

/** `page` in Settings with the panel of its row `item` open. */
export function settingsItemUrl(page: SettingsPageId, item: string, url: URL = new URL(window.location.href)): URL {
  const next = settingsForUrl(page, null, url);
  next.searchParams.set(SETTINGS_ITEM_PARAM, item);
  return next;
}

/** People & roles with Create bot open, named `name`: a legacy API client's "Make a bot for this". */
export function newBotUrl(name: string, url: URL = new URL(window.location.href)): URL {
  const next = settingsForUrl('people', null, url);
  next.searchParams.set(NEW_BOT_PARAM, name);
  return next;
}

/** The team page or your own page `page` with `projectId` picked at its top, from the address `url` shows. */
export function settingsOfProjectUrl(page: SettingsPageId, projectId: string, url: URL = new URL(window.location.href)): URL {
  const next = settingsForUrl(page, null, url);
  next.searchParams.set(SETTINGS_PROJECT_PARAM, projectId);
  return next;
}

/** For someone who never sees the team's pages: their own page of the resource a team page's address shows a project or a
 * row of, with the same picked; null for any other address. */
export function ownPageUrl(url: URL): URL | null {
  const yours = yourSettingsPage(settingsPageFromLocation(url));
  if (yours === null || ![SETTINGS_PROJECT_PARAM, SETTINGS_ITEM_PARAM].some((name) => url.searchParams.has(name))) return null;
  const next = new URL(url);
  next.searchParams.set(SETTINGS_PAGE_PARAM, yours);
  return next;
}

/** The `/settings?page=` address of a Settings address in an older form (`/inference`, `?section=`, `?view=settings`,
 * `?whose=`, Plugins on its Browsers tab, a page Profile took in, a Slack link that doesn't name its part, a page a
 * project's settings had); null when `url` is not Settings, is its menu, or already has that form. */
export function canonicalSettingsUrl(url: URL): URL | null {
  if (productRouteFromLocation(url) !== 'settings' || projectSettingsFromLocation(url) || settingsAtMenu(url)) return null;
  const projectId = url.searchParams.get('project');
  const moved = FORMER_PROJECT_PAGES[url.searchParams.get(SETTINGS_PAGE_PARAM) ?? ''];
  // A project's Plugins had a Browsers tab, with that project's approvals of each Chrome.
  if (projectId && moved !== undefined) return settingsOfProjectUrl(moved === 'plugins' && url.searchParams.get('tab') === 'browsers' ? 'browsers' : moved, projectId, new URL(url));
  const page = url.searchParams.get(SETTINGS_PAGE_PARAM);
  const opens = settingsPageFromLocation(url);
  const part = settingsPartFromLocation(url);
  // `profile` and `tab` were Inference's own names for what is open.
  const former = opens === 'inference' && (url.searchParams.has('profile') || url.searchParams.has('tab'));
  if (url.pathname === PATH_BY_ROUTE.settings && page === opens && part === url.searchParams.get(SETTINGS_PART_PARAM) && !url.searchParams.has('section') && !url.searchParams.has(LEGACY_SCOPE_PARAM) && !former) return null;
  const next = settingsUrl(opens, new URL(url));
  if (part !== null) next.searchParams.set(SETTINGS_PART_PARAM, part);
  next.searchParams.delete(LEGACY_SCOPE_PARAM);
  if (opens === 'browsers' || opens === 'my-browsers') next.searchParams.delete('tab');
  if (opens === 'inference') {
    const profile = next.searchParams.get('profile'), tab = next.searchParams.get('tab');
    if (profile) next.searchParams.set(SETTINGS_ITEM_PARAM, profile);
    if (tab !== null && Object.hasOwn(INFERENCE_TABS, tab)) next.searchParams.set(SETTINGS_PART_PARAM, INFERENCE_TABS[tab] ?? 'models');
    next.searchParams.delete('profile');
    next.searchParams.delete('tab');
  }
  return next;
}

/** The project and page a project settings address (`/settings?project=<id>&page=<id>`) opens, Repositories for an
 * unknown page; null for any other address, one of a page Settings shows for every project now included. */
export function projectSettingsFromLocation(location: Pick<Location, 'pathname' | 'search'>): { projectId: string; page: ProjectSettingsPageId } | null {
  if (trimmedPath(location.pathname) !== PATH_BY_ROUTE.settings) return null;
  const params = new URLSearchParams(location.search);
  const projectId = params.get('project');
  if (!projectId) return null;
  const page = params.get(SETTINGS_PAGE_PARAM);
  if (page !== null && Object.hasOwn(FORMER_PROJECT_PAGES, page)) return null;
  return { projectId, page: PROJECT_SETTINGS_PAGE_IDS.find((id) => id === page) ?? 'repositories' };
}

/** `page` of `projectId`'s settings, or their menu (null), from the address `url` shows. */
export function projectSettingsUrl(projectId: string, page: ProjectSettingsPageId | null, url: URL = new URL(window.location.href)): URL {
  setProductRoute(url, 'settings');
  for (const name of ['section', SETTINGS_BOT_PARAM, ...SETTINGS_PAGE_STATE]) url.searchParams.delete(name);
  url.searchParams.set('project', projectId);
  if (page === null) url.searchParams.delete(SETTINGS_PAGE_PARAM);
  else url.searchParams.set(SETTINGS_PAGE_PARAM, page);
  return url;
}

/** `projectId`'s Environment page, opened on revision `n`'s diff. */
export function environmentRevisionUrl(projectId: string, n: number): URL {
  const url = projectSettingsUrl(projectId, 'environment');
  url.searchParams.set('revision', String(n));
  return url;
}

/** The revision whose diff the Environment page at `url` opens with; null for none. */
export function environmentRevisionFromUrl(url: URL): number | null {
  const n = Number(url.searchParams.get('revision'));
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** The approval page of version `n` of an approved script, `/approve/<scriptId>/<n>` (`scriptApprovalPage`), on this
 * site. */
export function scriptApprovalUrl(scriptId: string, n: number, url: URL = new URL(window.location.href)): URL {
  return new URL(scriptApprovalPage(url.origin, scriptId, n));
}

/** The script version the approval page at `pathname` shows; null when it isn't one. */
export function scriptApprovalFromPath(pathname: string): { scriptId: string; n: number } | null {
  const match = SCRIPT_APPROVAL_PAGE.exec(pathname);
  return match?.[1] === undefined || match[2] === undefined ? null : { scriptId: match[1], n: Number(match[2]) };
}

/** You › Browsers, where the viewer pairs Chromes and approves them per project; `pairFor` opens the pairing dialog
 * with that project chosen. */
export function browserPluginsUrl(pairFor?: string): URL {
  const url = settingsUrl('my-browsers');
  if (pairFor) url.searchParams.set('pair', pairFor);
  return url;
}

/** The People page, or `principalId`'s page on it. */
export function peopleUrl(principalId: string | null): URL {
  const url = setProductRoute(new URL(window.location.href), 'people');
  if (principalId) url.searchParams.set(PEOPLE_PERSON_PARAM, principalId);
  else url.searchParams.delete(PEOPLE_PERSON_PARAM);
  return url;
}

/** Automations with `projectId` chosen in its header, or every project when null; `runId` opens that run's detail. */
export function automationsUrl(projectId: string | null, runId: string | null = null): URL {
  const url = setProductRoute(new URL(window.location.href), 'automations');
  if (projectId) url.searchParams.set(AUTOMATIONS_PROJECT_PARAM, projectId);
  else url.searchParams.delete(AUTOMATIONS_PROJECT_PARAM);
  if (runId) url.searchParams.set(AUTOMATIONS_RUN_PARAM, runId);
  else url.searchParams.delete(AUTOMATIONS_RUN_PARAM);
  return url;
}

/** The part of Your browsers that lists the viewer's own sites (`SETTINGS_PART_PARAM`). */
export const OWN_SITES_PART = 'sites';
/** Your browsers, on the viewer's own sites. */
export function ownSitesUrl(): URL {
  const url = settingsForUrl('my-browsers', null);
  url.searchParams.delete(SETTINGS_ITEM_PARAM);
  url.searchParams.set(SETTINGS_PART_PARAM, OWN_SITES_PART);
  return url;
}

export function productPath(route: ProductRoute): string {
  return PATH_BY_ROUTE[route];
}

/** A scrolling region of the work screen that Back to work scrolls back, by its `data-return-scroll` key: the element
 * itself, the viewport of a ScrollArea it is, or the ScrollArea viewport it sits in. */
const RETURN_SCROLL_ATTRIBUTE = 'data-return-scroll';
/** How many frames Back to work waits for the work screen to lay its regions out again. */
const RETURN_SCROLL_FRAMES = 60;
const ScrollPositionSchema = z.object({ top: z.number(), left: z.number() });
/** A Settings entry's `history.state`: the address Back to work returns to, and where its scrolling regions were. */
const SettingsReturnSchema = z.object({ settingsReturn: z.string(), settingsScroll: z.record(z.string(), ScrollPositionSchema) });
type SettingsReturn = z.infer<typeof SettingsReturnSchema>;

function returnScroller(element: Element): Element {
  return element.querySelector(':scope > [data-slot="scroll-area-viewport"]') ?? element.closest('[data-slot="scroll-area-viewport"]') ?? element;
}

function scrollPositions(): SettingsReturn['settingsScroll'] {
  const positions: SettingsReturn['settingsScroll'] = {};
  for (const element of document.querySelectorAll(`[${RETURN_SCROLL_ATTRIBUTE}]`)) {
    const scroller = returnScroller(element);
    if (scroller.scrollTop || scroller.scrollLeft) positions[element.getAttribute(RETURN_SCROLL_ATTRIBUTE) ?? ''] = { top: scroller.scrollTop, left: scroller.scrollLeft };
  }
  return positions;
}

/** Scrolls each region back once it is on screen with room for the position, for up to `RETURN_SCROLL_FRAMES` frames. */
function restoreScroll(positions: SettingsReturn['settingsScroll']): void {
  const pending = new Map(Object.entries(positions));
  const attempt = (frame: number): void => {
    for (const [key, position] of pending) {
      const element = document.querySelector(`[${RETURN_SCROLL_ATTRIBUTE}="${CSS.escape(key)}"]`);
      if (!element) continue;
      const scroller = returnScroller(element);
      if (scroller.scrollHeight - scroller.clientHeight < position.top || scroller.scrollWidth - scroller.clientWidth < position.left) continue;
      scroller.scrollTop = position.top;
      scroller.scrollLeft = position.left;
      pending.delete(key);
    }
    if (pending.size && frame < RETURN_SCROLL_FRAMES) window.requestAnimationFrame(() => attempt(frame + 1));
  };
  window.requestAnimationFrame(() => attempt(0));
}

function heldSettingsReturn(): SettingsReturn | null {
  const parsed = SettingsReturnSchema.safeParse(window.history.state);
  return parsed.success ? parsed.data : null;
}

/** The `history.state` of an entry for `next`: entering Settings holds the address it left and its scroll, moving
 * between Settings pages carries that on, and any other entry holds nothing. */
function entryState(next: URL): SettingsReturn | null {
  if (productRouteFromLocation(next) !== 'settings') return null;
  if (productRouteFromLocation(window.location) === 'settings') return heldSettingsReturn();
  return { settingsReturn: window.location.href, settingsScroll: scrollPositions() };
}

/** Same-document navigation; subscribers also handle the browser's Back/Forward. */
export function navigateProductUrl(url: URL, mode: 'push' | 'replace' = 'push'): void {
  if (mode === 'push' && url.href === window.location.href) return;
  window.history[mode === 'push' ? 'pushState' : 'replaceState'](entryState(url), '', url);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

function returnFromSettings(held: SettingsReturn | null, fallback: URL): void {
  navigateProductUrl(held ? new URL(held.settingsReturn) : fallback);
  if (held) restoreScroll(held.settingsScroll);
}

/** Back to work: the address Settings was opened from, scrolled as it was; the board when Settings was opened directly. */
export function leaveSettings(): void {
  returnFromSettings(heldSettingsReturn(), setProductRoute(new URL(window.location.href), 'board'));
}

/** Back to <project>: the address its settings were opened from, scrolled as it was, unless that shows another project
 * (the picker switched); the project's own view otherwise. */
export function leaveProjectSettings(projectId: string): void {
  const held = heldSettingsReturn();
  const shown = held ? new URL(held.settingsReturn).searchParams.get('project') : null;
  returnFromSettings(shown === null || shown === projectId ? held : null, inspectionUrl(projectId, null));
}

/** What a link into one workspace asks to see there: a message, a question's card, a note, an Inspector panel, a capture,
 * or one thing alone in a window of its own. */
const WORKSPACE_LINK_PARAMS = ['entry', 'question', 'note', 'panel', 'capture', SHOW_PARAM];

/** `url` asking nothing in particular of the workspace it opens. */
export function withoutWorkspaceLink(url: URL): URL {
  for (const name of WORKSPACE_LINK_PARAMS) url.searchParams.delete(name);
  return url;
}

/** The address of a project's agent view: one of its workspaces, or the project agent's when `workspaceId` is null; . */
export function inspectionUrl(projectId: string, workspaceId: string | null): URL {
  const url = withoutWorkspaceLink(new URL(window.location.href));
  url.searchParams.set('project', projectId);
  if (workspaceId) url.searchParams.set('workspace', workspaceId);
  else url.searchParams.delete('workspace');
  return setProductRoute(url, 'agent');
}

/** Shows a project's agent view: one of its workspaces, or the project agent's when `workspaceId` is null. */
export function selectInspection(projectId: string, workspaceId: string | null): void {
  navigateProductUrl(inspectionUrl(projectId, workspaceId));
}

/** The address of a window that shows one thing of a workspace and nothing else. The project page's space is its own. */
export function viewWindowUrl(projectId: string, spaceId: string, shown: Parameters<typeof showParam>[0]): URL {
  const url = inspectionUrl(projectId, spaceId === projectId ? null : spaceId);
  url.searchParams.set(SHOW_PARAM, showParam(shown));
  return url;
}

/** The address of a note in a workspace: what it is on opens there, with the note and what was answered beside it. */
export function workspaceNoteUrl(projectId: string, spaceId: string, noteId: string): URL {
  const url = inspectionUrl(projectId, spaceId === projectId ? null : spaceId);
  url.searchParams.set('note', noteId);
  return url;
}

/** `href` as an address this page opens in place: a project or one of its workspaces in this account, the board, Settings
 * or another of the app's pages. Null for any other, such as another account or a page outside the app's frame. */
export function productLink(href: string): URL | null {
  if (typeof window === 'undefined') return null;
  let url: URL;
  try { url = new URL(href, window.location.href); } catch { return null; }
  if (url.origin !== window.location.origin) return null;
  if (productRouteFromLocation(url) !== 'agent') return url;
  return url.pathname === productPath('agent') && url.searchParams.has('project') ? url : null;
}

export const ACCOUNT_DIRECTORY_CHANGED = 'gitspace:account-directory-changed';
