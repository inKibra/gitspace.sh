/**
 * Using a workspace's app as one of its project's test people. In the popup, or in the bar at the foot of the app's tabs,
 * you choose You, Maya or Theo for a workspace group; the app is then used as them in this Chrome, and each keeps their
 * own login.
 *
 * Chrome has one set of cookies for all its tabs, so a switch puts away the cookies of the app's hosts and brings back
 * those of whom you choose, and does the same with each page's `localStorage`. The app's hosts are the workspace's
 * service URLs, the sites its project marked as its app and, while the group shows one, this computer (`localhost`).
 * GitSpace's own login to a service stays, and so does every other site's. The workspace's pretend Google knows whom you
 * chose by a cookie of its own (`gitspace-pretend-person`), and asks only to continue as them.
 *
 * What is put away is kept in this extension's storage in this Chrome and goes nowhere. Closing the group, closing
 * Chrome, turning GitSpace off here or a new pairing makes you yourself again. A page that keeps its login in IndexedDB
 * keeps the same one for everybody.
 */
import { browserOriginMatches } from '@gitspace/protocol-environment/browser-origin';
import type { RuntimeBrowserGroupPeople } from '@gitspace/protocol-runtime';

/** You, where a test person's id could be. */
export const YOURSELF = '';
/** Each person's colour, in the order the project lists them. */
const COLORS = ['#a142f4', '#0f9d58', '#d93025', '#e8710a', '#12858d', '#c2185b'];
/** GitSpace's own cookies on a service's address (`service-access.ts` in protocol) start so. */
const GITSPACE_COOKIES = '__Host-gitspace-service';
/** The cookie the pretend Google knows a person by (`PRETEND_PERSON_COOKIE` in account-worker). */
const PERSON_COOKIE = 'gitspace-pretend-person';
const THIS_COMPUTER = ['localhost', '127.0.0.1', '[::1]'];
const STORED = 'test-people';
/** How long the popup shows what the account said last before it asks again. */
const FRESH_MS = 15_000;

type Partition = { topLevelSite?: string; hasCrossSiteAncestor?: boolean };
/** A cookie as `chrome.cookies` gives it. */
type Cookie = { name: string; value: string; domain: string; hostOnly: boolean; path: string; secure: boolean; httpOnly: boolean; sameSite: string; expirationDate?: number; partitionKey?: Partition };
type NewCookie = { url: string; name: string; value: string; domain?: string; path?: string; secure?: boolean; httpOnly?: boolean; sameSite?: string; expirationDate?: number; partitionKey?: Partition };
/** A page's `localStorage`. */
type Entries = [name: string, value: string][];
type Tab = { id?: number; url?: string };
/** What of Chrome this takes; `chrome` itself in the service worker. */
export type PeopleChrome = {
  cookies: { getAll(filter: { partitionKey: object }): Promise<Cookie[]>; set(cookie: NewCookie): Promise<unknown>; remove(cookie: { url: string; name: string; partitionKey?: Partition }): Promise<unknown> };
  tabs: { query(filter: object): Promise<Tab[]>; reload(tabId: number): Promise<unknown> };
  scripting: { executeScript<A extends unknown[], R>(call: { target: { tabId: number }; injectImmediately: true; func: (...args: A) => R; args: A }): Promise<{ result?: R }[]> };
};
export type PeopleHost = {
  /** This Chrome's own store, and what a group's workspace says (`people` of `RuntimeBrowserWorkspaceChromeRequest`). */
  stored(key: string): Promise<unknown>;
  persist(key: string, value: unknown): Promise<unknown>;
  ask(groupId: string): Promise<RuntimeBrowserGroupPeople>;
  /** The tabs of a workspace group. */
  tabs(groupId: string): Promise<Tab[]>;
  /** Whom a group's app is used as changed, or whom it could be: the popup and the tabs' bars show it. */
  changed(groupId: string): void;
};

type Person = RuntimeBrowserGroupPeople['people'][number];
/** The app of one workspace group: whom it is used as now, and what is put away of everybody else. */
type App = {
  who: string; hosts: string[]; people: Person[];
  /** The address of the workspace's pretend Google, which is told whom you chose. */
  google: string | null;
  /** Cookies by whose they are, and each page's `localStorage` by whose it is and its origin. */
  cookies: Record<string, Cookie[]>; pages: Record<string, Record<string, Entries>>;
  /** Origins whose `localStorage` is a test person's now, and whose. */
  shown: Record<string, string>;
  /** The group is closed: only your own storage for the origins in `shown` is still here. */
  gone: boolean;
};
/** What the popup and the bar show for a group. */
export type PeopleView = { who: string; people: (Person & { color: string })[] };

const hostOf = (url: string): string | null => { const parsed = URL.parse(url); return parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.hostname : null; };
/** Whether `host` is one of `hosts`, names and `*.` patterns. */
const covers = (hosts: string[], host: string) => hosts.some(pattern => pattern === host || browserOriginMatches(pattern, host));
/** Whether one of `hosts` gets a cookie: its own, or one of a domain above it. */
function gets(hosts: string[], { domain, hostOnly, name }: Cookie): boolean {
  if (name.startsWith(GITSPACE_COOKIES)) return false;
  const at = domain.replace(/^\./u, '');
  return covers(hosts, at) || (!hostOnly && hosts.some(pattern => pattern.replace(/^\*\./u, '').endsWith(`.${at}`)));
}
/** The address Chrome sets and removes a cookie at. It takes a page's own partitioned cookie only with that page's scheme:
 * a secure one of `http://localhost` is at http. */
function urlOf({ domain, path, secure, partitionKey }: Cookie): string {
  const http = !secure || (partitionKey?.hasCrossSiteAncestor === false && partitionKey.topLevelSite?.startsWith('http:'));
  return `${http ? 'http' : 'https'}://${domain.replace(/^\./u, '')}${path}`;
}

// In the page, whose storage it is.
declare const localStorage: { clear(): void; setItem(name: string, value: string): void }, sessionStorage: { clear(): void };
const readPage = (): Entries => Object.entries(localStorage).map(([name, value]) => [name, String(value)]);
const writePage = (entries: Entries): void => { localStorage.clear(); sessionStorage.clear(); for (const [name, value] of entries) localStorage.setItem(name, value); };

export class ChromePeople {
  private changing: Promise<unknown> = Promise.resolve();
  private apps: Promise<Record<string, App>> | undefined;
  /** What the account said of each group (null until it answers), and when it was asked. */
  private readonly said = new Map<string, { at: number; people: Person[] | null }>();
  constructor(private readonly chrome: PeopleChrome, private readonly host: PeopleHost) {}

  private read(): Promise<Record<string, App>> {
    // Only this class writes there.
    return this.apps ??= this.host.stored(STORED).then(value => typeof value === 'string' ? JSON.parse(value) : {});
  }
  private async keep(): Promise<void> { await this.host.persist(STORED, JSON.stringify(await this.read())); }
  /** One change at a time. */
  private step<T>(change: (apps: Record<string, App>) => Promise<T>): Promise<T> {
    const step = this.changing.then(async () => change(await this.read()));
    this.changing = step.catch(() => {});
    return step;
  }

  /** Whom a group's app can be used as, and is. The account is asked again behind it once what it said is old. */
  async view(groupId: string): Promise<PeopleView> {
    const app = (await this.read())[groupId], said = this.said.get(groupId);
    if (!said || Date.now() - said.at > FRESH_MS) {
      this.said.set(groupId, { at: Date.now(), people: said?.people ?? null });
      void this.host.ask(groupId).then(({ people }) => {
        this.said.set(groupId, { at: Date.now(), people });
        if (JSON.stringify(people) !== JSON.stringify(said?.people ?? null)) this.host.changed(groupId);
      }, () => {});
    }
    // Before the account answered, those it named when you last switched.
    return { who: app?.who ?? YOURSELF, people: (said?.people ?? app?.people ?? []).map((person, index) => ({ ...person, color: COLORS[index % COLORS.length] ?? '' })) };
  }

  /** Uses a group's app as test person `who`, or as yourself. */
  become(groupId: string, who: string): Promise<void> {
    return this.step(async apps => {
      const { people, hosts, google } = await this.host.ask(groupId);
      this.said.set(groupId, { at: Date.now(), people });
      if (who !== YOURSELF && !people.some(({ id }) => id === who)) throw new Error('That test person is no longer in the project');
      const local = (await this.host.tabs(groupId)).some(({ url }) => THIS_COMPUTER.includes(hostOf(url ?? '') ?? ''));
      const app = apps[groupId] ??= { who: YOURSELF, hosts: [], people, google, cookies: {}, pages: {}, shown: {}, gone: false };
      Object.assign(app, { people, google: google ?? app.google, gone: false, hosts: [...new Set([...app.hosts, ...hosts, ...local ? THIS_COMPUTER : []])] });
      // A host both groups have holds one login: the other group is yours again first.
      for (const [other, theirs] of Object.entries(apps)) if (other !== groupId && (theirs.hosts.some(host => covers(app.hosts, host)) || app.hosts.some(host => covers(theirs.hosts, host)))) await this.swap(theirs, other, YOURSELF);
      await this.swap(app, groupId, who);
    });
  }


  /** The app of a group goes over to `who`: its cookies, then each of its pages. */
  private async swap(app: App, groupId: string, who: string): Promise<void> {
    if (app.who === who) return;
    const before = (await this.chrome.cookies.getAll({ partitionKey: {} })).filter(cookie => gets(app.hosts, cookie));
    app.cookies[app.who] = before;
    app.who = who;
    // What is put away is kept before anything leaves Chrome, so this worker stopping halfway loses no login.
    await this.keep();
    if (app.google !== null) {
      const cookie = { url: `${app.google}/`, name: PERSON_COOKIE };
      await (who === YOURSELF ? this.chrome.cookies.remove(cookie) : this.chrome.cookies.set({ ...cookie, value: who, path: new URL(app.google).pathname, secure: app.google.startsWith('https:'), httpOnly: true, sameSite: 'lax' }));
    }
    for (const cookie of before) await this.chrome.cookies.remove({ url: urlOf(cookie), name: cookie.name, ...cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {} });
    for (const cookie of app.cookies[who] ?? []) {
      const { name, value, domain, hostOnly, path, secure, httpOnly, sameSite, expirationDate, partitionKey } = cookie;
      // Chrome refuses one that has run out since.
      await this.chrome.cookies.set({ url: urlOf(cookie), name, value, path, secure, httpOnly, sameSite, ...hostOnly ? {} : { domain }, ...expirationDate === undefined ? {} : { expirationDate }, ...partitionKey ? { partitionKey } : {} }).catch(() => {});
    }
    for (const { id, url } of await this.chrome.tabs.query({})) {
      if (id === undefined || !covers(app.hosts, hostOf(url ?? '') ?? '')) continue;
      await this.fit(app, id, url ?? '');
      await this.chrome.tabs.reload(id).catch(() => {});
    }
    this.host.changed(groupId);
  }
  /** Gives the page in a tab the `localStorage` of whom its app is used as; says whether it had somebody else's. */
  private async fit(app: App, tabId: number, url: string): Promise<boolean> {
    const { origin } = new URL(url), whose = app.shown[origin] ?? YOURSELF;
    if (whose === app.who) return false;
    const [page] = await this.chrome.scripting.executeScript({ target: { tabId }, injectImmediately: true, func: readPage, args: [] }).catch(() => []);
    // A page without storage (an error page, a sandboxed one) has nobody's.
    if (!page?.result) return false;
    (app.pages[whose] ??= {})[origin] = page.result;
    if (app.who === YOURSELF) delete app.shown[origin]; else app.shown[origin] = app.who;
    await this.keep();
    await this.chrome.scripting.executeScript({ target: { tabId }, injectImmediately: true, func: writePage, args: [app.pages[app.who]?.[origin] ?? []] });
    return true;
  }

  /** A tab opened a page: one of an app whose storage is still somebody else's gets the right one, and loads again. */
  async navigated(tabId: number, url: string): Promise<void> {
    const host = hostOf(url);
    if (host === null || !Object.values(await this.read()).some(app => covers(app.hosts, host))) return;
    await this.step(async apps => {
      for (const [groupId, app] of Object.entries(apps)) {
        if (!covers(app.hosts, host) || !await this.fit(app, tabId, url)) continue;
        await this.chrome.tabs.reload(tabId).catch(() => {});
        if (app.gone) await this.forget(apps, groupId);
      }
    });
  }
  /** Makes you yourself in every group but those of `groupIds`, whose people's logins are forgotten. */
  only(groupIds: string[]): Promise<void> {
    return this.step(async apps => {
      for (const [groupId, app] of Object.entries(apps)) if (!app.gone && !groupIds.includes(groupId)) { await this.swap(app, groupId, YOURSELF); await this.forget(apps, groupId); }
    });
  }
  /** Drops what is kept of a group that is gone. While an origin you haven't opened since still has a person's storage,
   * yours for it stays here. */
  private async forget(apps: Record<string, App>, groupId: string): Promise<void> {
    this.said.delete(groupId);
    const app = apps[groupId], origins = Object.keys(app?.shown ?? {});
    if (!app || origins.length === 0) delete apps[groupId];
    else Object.assign(app, { gone: true, people: [], cookies: {}, pages: { [YOURSELF]: Object.fromEntries(origins.map(origin => [origin, app.pages[YOURSELF]?.[origin] ?? []])) } });
    await this.keep();
  }
}
